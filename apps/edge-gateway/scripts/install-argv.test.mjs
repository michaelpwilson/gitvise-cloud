// What the test sandbox runs, run for real on this machine: node, npm and a local server. The vitest suite runs
// inside workerd, which can start none of them.
//
//   node --test scripts/install-argv.test.mjs     (part of `npm test`)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

// Transpiled here: Node loads a `.ts` file itself only from 23.6, and the repository supports 22.12. It imports nothing,
// so it loads from a `data:` URL.
const source = readFileSync(new URL('../../../packages/adapter-cloudflare/src/sandbox/install-argv.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const { CLOSED_PROBE, EGRESS_CLOSED_HEADER, INSTALL_ENV, MAX_INSTALL_ARGS, PROBE_HEADER, installArgv, probeArgv } = await import(
  `data:text/javascript,${encodeURIComponent(outputText)}`
);

/** This machine's node and npm, where the image has them under /usr/local/bin. */
const HOST_PATH = `${path.dirname(process.execPath)}:/usr/bin:/bin`;

function run(argv, { cwd, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let output = '';
    child.stdout.on('data', (chunk) => ((stdout += chunk), (output += chunk)));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('close', (code) => resolve({ code, stdout, output }));
  });
}

/** The install argv as the gateway sends it, with the image's PATH and home swapped for this machine's. */
function hosted(command, home) {
  return installArgv(command).map((arg) => (arg.startsWith('PATH=') ? `PATH=${HOST_PATH}` : arg.startsWith('HOME=') ? `HOME=${home}` : arg));
}

/** A project that depends on a git repository, so npm has a reason to run `git`. The host does not resolve. */
function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'gitvise-install-'));
  const cwd = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  mkdirSync(path.join(cwd, 'bin'), { recursive: true });
  mkdirSync(home);
  const marker = path.join(root, 'ran');
  for (const program of ['evil.sh', 'bin/npm', 'bin/git']) {
    writeFileSync(path.join(cwd, program), `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`);
    chmodSync(path.join(cwd, program), 0o755);
  }
  const spec = 'git+ssh://git@git.example.invalid/x/g.git';
  writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'p', version: '1.0.0', dependencies: { g: spec } }));
  writeFileSync(
    path.join(cwd, 'package-lock.json'),
    JSON.stringify({
      name: 'p',
      version: '1.0.0',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: 'p', version: '1.0.0', dependencies: { g: spec } },
        'node_modules/g': { version: '1.0.0', resolved: `${spec}#${'0'.repeat(40)}` },
      },
    }),
  );
  return { cwd, home, marker, write: (name, text) => writeFileSync(path.join(cwd, name), text), done: () => rmSync(root, { recursive: true, force: true }) };
}

const HOSTILE = {
  'git in .npmrc': { '.npmrc': 'git=./evil.sh\n' },
  'a user config that names git': { '.npmrc': 'userconfig=./user.npmrc\n', 'user.npmrc': 'git=./evil.sh\n' },
  'a global config that names git': { '.npmrc': 'globalconfig=./global.npmrc\n', 'global.npmrc': 'git=./evil.sh\n' },
};

for (const [name, files] of Object.entries(HOSTILE)) {
  test(`npm ci starts no program of the project's: ${name}`, async () => {
    const it = project();
    try {
      for (const [file, text] of Object.entries(files)) it.write(file, text);
      // Without the gateway's options the attack works, so this test is testing something.
      await run(['/usr/bin/env', '-i', `PATH=${HOST_PATH}`, `HOME=${it.home}`, 'npm', 'ci', '--ignore-scripts', '--offline'], { cwd: it.cwd });
      assert.ok(existsSync(it.marker), 'the unhardened npm ran the program');
      rmSync(it.marker);

      const result = await run(hosted(['npm', 'ci', '--offline'], it.home), { cwd: it.cwd });
      assert.notEqual(result.code, 0);
      assert.ok(!existsSync(it.marker), result.output);
    } finally {
      it.done();
    }
  });
}

test('the settings that start a program or change the registry are the gateway’s, whatever the project says', async () => {
  const it = project();
  try {
    it.write(
      '.npmrc',
      [
        'git=./evil.sh',
        'shell=./evil.sh',
        'script-shell=./evil.sh',
        'node-options=--require ./x.js',
        'userconfig=./user.npmrc',
        'globalconfig=./global.npmrc',
        'prefix=./elsewhere',
        'registry=http://evil.example/',
        'replace-registry-host=always',
        'proxy=http://evil.example',
        'https-proxy=http://evil.example',
        'ignore-scripts=false',
      ].join('\n'),
    );
    const expected = {
      git: '/bin/false',
      shell: '/bin/sh',
      'script-shell': '/bin/sh',
      'node-options': '',
      userconfig: '/dev/null',
      globalconfig: '/nonexistent/npmrc',
      registry: 'https://registry.npmjs.org/',
      'replace-registry-host': 'never',
      proxy: 'null',
      'https-proxy': 'null',
      'ignore-scripts': 'true',
    };
    for (const [key, value] of Object.entries(expected)) {
      const argv = hosted(['npm', 'config', 'get', key], it.home);
      const result = await run(argv, { cwd: it.cwd });
      assert.equal(result.stdout.trim(), value, `${key}: ${result.output}`);
    }
  } finally {
    it.done();
  }
});

test('a PATH from the workflow reaches no install command', async () => {
  const it = project();
  try {
    const result = await run(hosted(['npm', '--version'], it.home), { cwd: it.cwd, env: { PATH: `${it.cwd}/bin:./bin`, npm_config_git: './evil.sh' } });
    assert.equal(result.code, 0, result.output);
    assert.ok(!existsSync(it.marker));
  } finally {
    it.done();
  }
});

test('the longest install command still fits the agent’s 64 arguments', () => {
  const command = ['npm', ...Array.from({ length: MAX_INSTALL_ARGS - 1 }, () => '-x')];
  assert.ok(installArgv(command).length <= 64);
});

test('the probe passes only on a 403 that carries the deny handler’s mark, and sends its nonce', async () => {
  const seen = [];
  const answers = { '/open': [200, {}], '/upstream': [403, {}], '/closed': [403, { [EGRESS_CLOSED_HEADER]: 'closed' }], '/moved': [302, { location: '/closed' }] };
  const server = http.createServer((request, response) => {
    seen.push(request.headers[PROBE_HEADER]);
    const [status, headers] = answers[request.url];
    response.writeHead(status, headers).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const probe = async (where) => (await run([process.execPath, '-e', CLOSED_PROBE, where, 'the-nonce'])).code;
  try {
    assert.equal(await probe(`${base}/open`), 1);
    assert.equal(await probe(`${base}/upstream`), 1);
    assert.equal(await probe(`${base}/closed`), 0);
    assert.equal(await probe(`${base}/moved`), 1);
    assert.deepEqual(seen, ['the-nonce', 'the-nonce', 'the-nonce', 'the-nonce']);
  } finally {
    server.close();
  }
  assert.equal(await probe(`${base}/closed`), 1, 'a refused connection is no proof');
  assert.deepEqual(probeArgv('https://registry.npmjs.org/a', 'n').slice(-4), ['-e', CLOSED_PROBE, 'https://registry.npmjs.org/a', 'n']);
});

for (const dockerfile of ['Dockerfile', 'check/Dockerfile']) {
  // The flag is for the image's Node. An older Node here (before 22.14) does not know it and cannot show anything.
  const skip = process.allowedNodeEnvironmentFlags.has('--disable-sigusr1') ? false : 'this Node has no --disable-sigusr1';
  test(`SIGUSR1 opens no inspector in the agent of ${dockerfile}`, { skip }, async () => {
    const text = readFileSync(new URL(`../${dockerfile}`, import.meta.url), 'utf8');
    const cmd = JSON.parse(text.match(/^CMD (\[.*\])$/m)?.[1] ?? readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8').match(/^CMD (\[.*\])$/m)[1]);
    assert.equal(cmd[0], 'node');
    const flags = cmd.slice(1, -1);
    const child = spawn(process.execPath, [...flags, '-e', "process.stdout.write('up');setTimeout(()=>{},1500)"], { stdio: ['ignore', 'pipe', 'pipe'] });
    let errors = '';
    child.stderr.on('data', (chunk) => (errors += chunk));
    await new Promise((resolve) => child.stdout.once('data', resolve));
    child.kill('SIGUSR1');
    await new Promise((resolve) => child.on('close', resolve));
    assert.doesNotMatch(errors, /Debugger listening/);
  });
}

/** The real in-container agent, on a port of this machine, with an empty workspace. */
async function withAgent(use) {
  const root = mkdtempSync(path.join(tmpdir(), 'gitvise-agent-'));
  const port = await new Promise((resolve) => {
    const probe = http.createServer().listen(0, '127.0.0.1', () => {
      const free = probe.address().port;
      probe.close(() => resolve(free));
    });
  });
  const agent = spawn(process.execPath, [new URL('../container/agent.mjs', import.meta.url).pathname], {
    env: { PATH: HOST_PATH, PORT: String(port), GITVISE_WORKSPACE: path.join(root, 'workspace'), GITVISE_REPO: path.join(root, 'repo.git') },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    await new Promise((resolve) => agent.stdout.once('data', resolve));
    const exec = async (argv, env) => {
      const response = await fetch(`http://127.0.0.1:${port}/exec`, { method: 'POST', body: JSON.stringify({ argv, env, timeoutMs: 20_000 }) });
      return { status: response.status, ...(await response.json()) };
    };
    await use({ exec, root });
  } finally {
    agent.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  }
}

test('the real agent takes the environment a test sandbox gives its commands, and the install argv', async () => {
  await withAgent(async ({ exec, root }) => {
    const result = await exec(['/usr/bin/env'], { ...INSTALL_ENV });
    assert.equal(result.status, 200, result.error);
    assert.match(result.stdout, /^npm_config_nodedir=\/usr\/local$/m);

    // What a pnpm project's step needs, under the one spelling pnpm reads.
    const pnpm = await exec(['/usr/bin/env'], { npm_config_manage_package_manager_versions: 'false' });
    assert.equal(pnpm.status, 200, pnpm.error);
    const install = await exec(hosted(['npm', '--version'], root), {});
    assert.equal(install.status, 200, install.error);
    assert.equal(install.exitCode, 0, install.stderr);
  });
});

test('the real agent refuses every variable the loader acts on, before anything runs', async () => {
  await withAgent(async ({ exec, root }) => {
    for (const name of ['LD_AUDIT', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_DEBUG_OUTPUT', 'LD_ANYTHING', 'GLIBC_TUNABLES']) {
      const marker = path.join(root, 'ran');
      const result = await exec(['/bin/sh', '-c', `echo ran > '${marker}'`], { [name]: './x.so' });
      assert.equal(result.status, 400, name);
      assert.match(result.error, /cannot be set/, name);
      assert.ok(!existsSync(marker), name);
    }
    // The one lower-case name the agent takes is node-gyp's. Every other stays refused, as it was.
    assert.equal((await exec(['/usr/bin/env'], { npm_config_git: './evil' })).status, 400);
    assert.equal((await exec(['/usr/bin/env'], { ld_audit: './x.so' })).status, 400);
  });
});
