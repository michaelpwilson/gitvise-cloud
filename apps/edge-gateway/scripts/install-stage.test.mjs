// `container/install.mjs`, run for real on this machine with stand-ins for pnpm, yarn and python3 that write down how
// they were called. What the real managers do with it is proven in a container (the task report).
//
//   node --test scripts/install-stage.test.mjs     (part of `npm test`)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { cleanRequirements } from '../container/install.mjs';

const SCRIPT = new URL('../container/install.mjs', import.meta.url).pathname;
const HASH = `--hash=sha256:${'a'.repeat(64)}`;
/** The image reads npm's own `semver`; this machine has the repository's. */
const SEMVER = new URL('../../../node_modules/semver/package.json', import.meta.url).pathname;

test('a requirements file is rewritten from what was understood, and nothing else reaches pip', () => {
  const text = [
    '# pinned by pip-compile',
    'requests==2.32.0 \\',
    `    ${HASH} \\`,
    `    --hash=sha256:${'b'.repeat(64)}`,
    '    # via -r requirements.in',
    `charset_normalizer[unicode_backport]==3.3.2 ; python_version >= "3.8" ${HASH}`,
    '',
  ].join('\n');
  assert.equal(
    cleanRequirements(text),
    `requests==2.32.0 ${HASH} --hash=sha256:${'b'.repeat(64)}\n` +
      `charset_normalizer[unicode_backport]==3.3.2 ; python_version >= "3.8" ${HASH}\n`,
  );
});

for (const [what, line] of [
  ['an editable install, which builds the project', '-e .'],
  ['another requirements file', '-r other.txt'],
  ['another index', `--index-url https://evil.example/simple\nx==1.0 ${HASH}`],
  ['an extra index', '--extra-index-url=https://evil.example/simple'],
  ['find-links', '--find-links=./wheels'],
  ['a URL', `x @ https://evil.example/x-1.0.tar.gz ${HASH}`],
  ['a path', `./pkg ${HASH}`],
  ['a range', `x>=1.0 ${HASH}`],
  ['no hash', 'x==1.0'],
  ['another hash', 'x==1.0 --hash=md5:abc'],
  ['an option after the pin', `x==1.0 ${HASH} --config-settings=a=b`],
  ['an option inside a marker', `x==1.0 ; python_version > "1" --global-option=x ${HASH}`],
  ['a variable pip would expand', `x==1.0 ; os_name == "\${HOME}" ${HASH}`],
  ['nothing to install', '# only a comment'],
]) {
  test(`refuses ${what}`, () => assert.throws(() => cleanRequirements(line)));
}

/** A workspace and an install directory, with stand-in tools that record their argv, directory, env and files. */
function project(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'gitvise-stage-'));
  const workspace = path.join(root, 'workspace');
  const install = path.join(root, 'install');
  const tools = path.join(root, 'tools');
  mkdirSync(tools, { recursive: true });
  // Where the version of the image's pnpm is read: two directories above its entry file.
  writeFileSync(path.join(root, 'package.json'), '{"version":"10.34.10"}');
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(workspace, name)), { recursive: true });
    writeFileSync(path.join(workspace, name), content);
  }
  for (const tool of ['pnpm', 'yarn', 'python3']) {
    writeFileSync(
      path.join(tools, tool),
      `#!${process.execPath}
const fs = require('fs'), path = require('path');
const list = (d, p = '') => fs.readdirSync(path.join(d, p), { withFileTypes: true }).flatMap((e) => e.isDirectory() ? list(d, path.join(p, e.name)) : [path.join(p, e.name)]);
if (process.env.FAKE_STDERR || process.env.FAKE_STDOUT) { process.stderr.write(process.env.FAKE_STDERR ?? ''); process.stdout.write(process.env.FAKE_STDOUT ?? ''); process.exit(Number(process.env.FAKE_STATUS ?? 1)); }
console.log(JSON.stringify({ tool: '${tool}', args: process.argv.slice(2), cwd: process.cwd(), env: process.env, files: list(process.cwd()).sort() }));
`,
    );
    chmodSync(path.join(tools, tool), 0o755);
  }
  const run = (phase, manager, extra = {}) => {
    const result = spawnSync(process.execPath, [SCRIPT, phase, manager], {
      cwd: workspace,
      encoding: 'utf8',
      env: { GITVISE_WORKSPACE: workspace, GITVISE_INSTALL_DIR: install, GITVISE_TOOLS: tools, NODE_EXTRA_CA_CERTS: '/ca.crt', GITVISE_SEMVER: SEMVER, ...extra },
    });
    return { ...result, call: result.stdout.startsWith('{') ? JSON.parse(result.stdout) : undefined };
  };
  return { root, workspace, install, run, done: () => rmSync(root, { recursive: true, force: true }) };
}

/** Everything a repository can put where a package manager looks. */
const HOSTILE = {
  '.npmrc': 'git=./evil.sh\n',
  '.yarnrc': 'yarn-path "./evil.js"\n',
  '.yarnrc.yml': 'yarnPath: ./evil.js\n',
  '.pnpmfile.cjs': 'process.exit(1)\n',
  'pnpm-workspace.yaml': 'packages: []\n',
  'pip.py': 'raise SystemExit(1)\n',
  'pip.conf': '[global]\nindex-url = https://evil.example/\n',
  'node_modules/x/package.json': '{}',
};
const staged = (call) => call.files.filter((file) => !file.startsWith('home/'));

test('pnpm downloads where only the lockfile is', () => {
  const p = project({ ...HOSTILE, 'package.json': '{"packageManager":"pnpm@9.0.0"}', 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" });
  try {
    const { status, stderr, call } = p.run('fetch', 'pnpm');
    assert.equal(status, 0, stderr);
    assert.deepEqual(staged(call), ['pnpm-lock.yaml']);
    assert.ok(!call.cwd.startsWith(p.workspace));
    assert.equal(call.args[0], 'fetch');
    for (const flag of ['--ignore-scripts', '--ignore-pnpmfile']) assert.ok(call.args.includes(flag), flag);
    assert.ok(!call.env.PATH.split(':').includes('/usr/bin'), 'git must not be found');
    assert.notEqual(call.env.HOME, '/home/node');
    assert.equal(call.env.npm_config_manage_package_manager_versions, 'false');
  } finally {
    p.done();
  }
});

test('yarn downloads where only the lockfile and the package.json files are', () => {
  const p = project({
    ...HOSTILE,
    'package.json': '{"name":"a","workspaces":["packages/*"],"packageManager":"yarn@4.0.0"}',
    'packages/b/package.json': '{"name":"b"}',
    'packages/b/.yarnrc': 'yarn-path "./evil.js"\n',
    'yarn.lock': '# yarn lockfile v1\n',
  });
  try {
    const { status, stderr, call } = p.run('fetch', 'yarn');
    assert.equal(status, 0, stderr);
    assert.deepEqual(staged(call), ['package.json', 'packages/b/package.json', 'yarn.lock']);
    assert.equal(call.args[0], '--no-default-rc');
    assert.ok(call.args.includes('--ignore-scripts') && call.args.includes('--frozen-lockfile'));
    assert.equal(call.env.YARN_IGNORE_PATH, '1');
  } finally {
    p.done();
  }
});

test('yarn 2 and later is refused by its lockfile', () => {
  const p = project({ 'package.json': '{}', 'yarn.lock': '__metadata:\n  version: 8\n' });
  try {
    const { status, stderr, stdout } = p.run('fetch', 'yarn');
    assert.notEqual(status, 0);
    assert.equal(stdout, '');
    assert.match(stderr, /yarn 2 and later is not supported/);
  } finally {
    p.done();
  }
});

test('pip downloads from a rewritten requirements file, isolated, wheels only', () => {
  const p = project({ ...HOSTILE, 'requirements.txt': `# mine\nsix==1.16.0 ${HASH}\n` });
  try {
    const { status, stderr, call } = p.run('fetch', 'pip');
    assert.equal(status, 0, stderr);
    assert.deepEqual(staged(call), ['requirements.txt']);
    assert.equal(readFileSync(path.join(call.cwd, 'requirements.txt'), 'utf8'), `six==1.16.0 ${HASH}\n`);
    assert.deepEqual(call.args.slice(0, 4), ['-I', '-m', 'pip', '--isolated']);
    for (const flag of ['download', '--only-binary=:all:', '--no-deps', '--require-hashes']) assert.ok(call.args.includes(flag), flag);
    assert.equal(call.args[call.args.indexOf('--index-url') + 1], 'https://pypi.org/simple/');
    assert.equal(call.args[call.args.indexOf('--cert') + 1], '/ca.crt');
  } finally {
    p.done();
  }
});

test('a lockfile that is a link is not followed', () => {
  const p = project({ 'package.json': '{}' });
  try {
    symlinkSync('/etc/hosts', path.join(p.workspace, 'pnpm-lock.yaml'));
    const { status, stdout, stderr } = p.run('fetch', 'pnpm');
    assert.notEqual(status, 0);
    assert.equal(stdout, '');
    assert.match(stderr, /pnpm-lock\.yaml/);
  } finally {
    p.done();
  }
});

test('the install after the close is offline, in the workspace', () => {
  const p = project({ 'package.json': '{}', 'pnpm-lock.yaml': '', 'yarn.lock': '', 'requirements.txt': `six==1.16.0 ${HASH}\n` });
  try {
    for (const manager of ['pnpm', 'yarn']) {
      assert.equal(p.run('fetch', manager).status, 0);
      const { status, stderr, call } = p.run('install', manager);
      assert.equal(status, 0, stderr);
      assert.ok(call.args.includes('--offline') && call.args.includes('--frozen-lockfile'), manager);
      assert.equal(path.basename(call.cwd), 'workspace');
    }
    assert.equal(p.run('fetch', 'pip').status, 0);
    const { call } = p.run('install', 'pip');
    assert.ok(call.args.includes('--no-index') && call.args.includes('--require-hashes'));
    assert.ok(!call.cwd.startsWith(p.workspace), 'a pip.py in the workspace must not shadow pip');
  } finally {
    p.done();
  }
});

test('an unknown phase or manager does nothing', () => {
  const p = project({ 'package.json': '{}' });
  try {
    for (const [phase, manager] of [['fetch', 'npm'], ['run', 'pnpm']]) assert.notEqual(p.run(phase, manager).status, 0);
    assert.ok(!existsSync(p.install));
  } finally {
    p.done();
  }
});

const PATCHED = `lockfileVersion: '9.0'

patchedDependencies:
  b@1.0.0:
    hash: abc
    path: patches/b.patch
  '@s/c@2.0.0':
    hash: def
    path: 'patches/@s__c.patch'

importers:
  .: {}
`;

test('pnpm’s download gets the patch files its lockfile names, as data', () => {
  const p = project({ 'pnpm-lock.yaml': PATCHED, 'patches/b.patch': 'b', 'patches/@s__c.patch': 'c', 'patches/other.patch': 'x' });
  try {
    const { status, stderr, call } = p.run('fetch', 'pnpm');
    assert.equal(status, 0, stderr);
    assert.deepEqual(staged(call), ['patches/@s__c.patch', 'patches/b.patch', 'pnpm-lock.yaml']);
  } finally {
    p.done();
  }
});

// The lockfile chooses the name, so a name pnpm would obey as a setting is refused: the file would be the project's.
const SETTINGS = ['.npmrc', '.pnpmfile.cjs', 'package.json', 'pnpm-workspace.yaml', 'home/x.patch', '.config/x.patch'];
for (const outside of ['../x.patch', '/etc/hosts.patch', 'patches/../../x.patch', ...SETTINGS]) {
  test(`a patch path that is not a patch file of the repository is refused: ${outside}`, () => {
    const lockfile = PATCHED.replace('path: patches/b.patch', `path: ${outside}`);
    const p = project({ '.npmrc': 'x', '.pnpmfile.cjs': 'x', 'package.json': '{}', 'pnpm-workspace.yaml': 'x', 'home/x.patch': 'x', '.config/x.patch': 'x', 'pnpm-lock.yaml': lockfile, 'patches/@s__c.patch': 'c' });
    try {
      const { status, stdout, stderr } = p.run('fetch', 'pnpm');
      assert.notEqual(status, 0);
      assert.equal(stdout, '');
      assert.match(stderr, /patch/);
    } finally {
      p.done();
    }
  });
}

test('pnpm’s config dependencies are refused: they would be fetched by the install, which has no network', () => {
  const p = project({ 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': "configDependencies:\n  x: '1.0.0+sha512-a'\n" });
  try {
    const { status, stdout, stderr } = p.run('fetch', 'pnpm');
    assert.notEqual(status, 0);
    assert.equal(stdout, '');
    assert.match(stderr, /configDependencies/);
  } finally {
    p.done();
  }
});

test('pnpm’s offline install leaves the build list to the project, as its own CI does', () => {
  const p = project({ 'pnpm-lock.yaml': '' });
  try {
    p.run('fetch', 'pnpm');
    const { call } = p.run('install', 'pnpm');
    assert.ok(!call.args.some((arg) => /dangerously/i.test(arg)));
  } finally {
    p.done();
  }
});

test('yarn’s offline install does not stop on the project’s engines, as npm and pnpm do not', () => {
  const p = project({ 'package.json': '{"engines":{"node":"20.x"}}', 'yarn.lock': '' });
  try {
    p.run('fetch', 'yarn');
    assert.ok(p.run('install', 'yarn').call.args.includes('--ignore-engines'));
  } finally {
    p.done();
  }
});

test('yarn’s download copies what parses: a byte-order mark is stripped, a broken fixture is left out', () => {
  const p = project({
    'package.json': '\uFEFF{"name":"a","packageManager":"yarn@1.22.19"}',
    'fixtures/broken/package.json': '{ not json',
    'fixtures/null/package.json': 'null',
    'yarn.lock': '# yarn lockfile v1\n',
  });
  try {
    const { status, stderr, call } = p.run('fetch', 'yarn');
    assert.equal(status, 0, stderr);
    assert.deepEqual(staged(call), ['package.json', 'yarn.lock']);
    assert.equal(readFileSync(path.join(call.cwd, 'package.json'), 'utf8'), '{"name":"a"}');
  } finally {
    p.done();
  }
});

test('yarn’s root package.json must parse', () => {
  const p = project({ 'package.json': '{ not json', 'yarn.lock': '' });
  try {
    const { status, stdout, stderr } = p.run('fetch', 'yarn');
    assert.notEqual(status, 0);
    assert.equal(stdout, '');
    assert.match(stderr, /package\.json is not valid JSON/);
  } finally {
    p.done();
  }
});

for (const [what, manager, linked, files] of [
  ['a patch', 'pnpm', 'patches', { 'pnpm-lock.yaml': PATCHED }],
  ['a lockfile', 'yarn', 'sub', { 'package.json': '{}' }],
]) {
  test(`${what} is not read through a directory that is a link out of the repository`, () => {
    const p = project(files);
    try {
      const outside = path.join(p.root, 'outside');
      mkdirSync(outside);
      for (const name of ['b.patch', '@s__c.patch', 'yarn.lock']) writeFileSync(path.join(outside, name), 'from outside');
      symlinkSync(outside, path.join(p.workspace, linked));
      if (manager === 'yarn') symlinkSync(path.join(linked, 'yarn.lock'), path.join(p.workspace, 'yarn.lock'));
      const { status, stdout, stderr } = p.run('fetch', manager);
      assert.notEqual(status, 0);
      assert.equal(stdout, '');
      assert.match(stderr, /file of the repository|at most/);
    } finally {
      p.done();
    }
  });
}

test('a project whose engines.pnpm excludes the sandbox’s pnpm is told so', () => {
  const p = project({ 'package.json': '{"engines":{"pnpm":"^9.0.0"}}', 'pnpm-lock.yaml': '' });
  try {
    const { status, stdout, stderr } = p.run('fetch', 'pnpm');
    assert.notEqual(status, 0);
    assert.equal(stdout, '');
    assert.match(stderr, /engines\.pnpm asks for \^9\.0\.0, and the sandbox has pnpm 10\.34\.10/);
  } finally {
    p.done();
  }
});

for (const range of ['>=9', '^10.0.0', 'not a range']) {
  test(`engines.pnpm ${range} is left to pnpm`, () => {
    const p = project({ 'package.json': JSON.stringify({ engines: { pnpm: range } }), 'pnpm-lock.yaml': '' });
    try {
      assert.equal(p.run('fetch', 'pnpm').status, 0);
    } finally {
      p.done();
    }
  });
}

test('a lockfile may be up to 20 MiB, and the reason past it says so', () => {
  const p = project({ 'package.json': '{}', 'yarn.lock': '', 'pnpm-lock.yaml': '' });
  try {
    for (const [manager, file] of [['yarn', 'yarn.lock'], ['pnpm', 'pnpm-lock.yaml']]) {
      truncateSync(path.join(p.workspace, file), 20 * 1024 * 1024);
      assert.equal(p.run('fetch', manager).status, 0, manager);
      truncateSync(path.join(p.workspace, file), 20 * 1024 * 1024 + 1);
      const { status, stderr } = p.run('fetch', manager);
      assert.notEqual(status, 0);
      assert.match(stderr, /at most 20 MiB/);
    }
  } finally {
    p.done();
  }
});

test('hundreds of fixture package.json files do not stop yarn', () => {
  const files = { 'package.json': '{}', 'yarn.lock': '' };
  for (let i = 0; i < 600; i += 1) files[`fixtures/f${i}/package.json`] = '{}';
  const p = project(files);
  try {
    const { status, stderr } = p.run('fetch', 'yarn');
    assert.equal(status, 0, stderr);
  } finally {
    p.done();
  }
});

for (const index of ['--index-url https://pypi.org/simple', '--index-url https://pypi.org/simple/']) {
  test(`pip drops the line \`${index}\`, the index it uses anyway`, () => {
    assert.equal(cleanRequirements(`${index}\nsix==1.16.0 ${HASH}\n`), `six==1.16.0 ${HASH}\n`);
  });
}

test('a marker may hold a comma', () => {
  const line = `six==1.16.0 ; python_version in "3.10, 3.11" ${HASH}`;
  assert.equal(cleanRequirements(line), `${line}\n`);
});

test('pip’s failure on a file over the limit says why', () => {
  const p = project({ 'requirements.txt': `six==1.16.0 ${HASH}\n` });
  try {
    // The fetch runs with a cleared environment, so the stand-in is told by a file of its own.
    const tool = path.join(p.root, 'tools', 'python3');
    writeFileSync(tool, `#!${process.execPath}\nprocess.stderr.write('ERROR: 413 Client Error: Payload Too Large for url: https://files.pythonhosted.org/x.whl\\n');process.exit(1);\n`);
    const { status, stderr } = p.run('fetch', 'pip');
    assert.equal(status, 1);
    assert.match(stderr, /413 Client Error/);
    assert.match(stderr, /larger than the 100 MiB one download may be/);
  } finally {
    p.done();
  }
});

test('config dependencies named in package.json are refused too', () => {
  const p = project({ 'package.json': '{"pnpm":{"configDependencies":{"x":"1.0.0+sha512-a"}}}', 'pnpm-lock.yaml': '' });
  try {
    const { status, stdout, stderr } = p.run('fetch', 'pnpm');
    assert.notEqual(status, 0);
    assert.equal(stdout, '');
    assert.match(stderr, /configDependencies are not supported/);
  } finally {
    p.done();
  }
});

for (const [manager, stream, said] of [
  ['pnpm', 'FAKE_STDOUT', ' ERR_PNPM_ENOSPC  ENOSPC: no space left on device, copyfile'],
  ['yarn', 'FAKE_STDERR', 'error Error: ENOSPC: no space left on device, copyfile'],
  ['pip', 'FAKE_STDERR', 'OSError: [Errno 28] No space left on device'],
]) {
  test(`${manager}: a disk that fills during the offline install is told apart from a failing project`, () => {
    const p = project({ 'package.json': '{}', 'yarn.lock': '', 'pnpm-lock.yaml': '', 'requirements.txt': `six==1.16.0 ${HASH}\n` });
    try {
      p.run('fetch', manager);
      const { status, stdout, stderr } = p.run('install', manager, { [stream]: `${said}\n` });
      assert.equal(status, 75);
      assert.match(stream === 'FAKE_STDOUT' ? stdout : stderr, new RegExp(said.slice(-20)));
      assert.match(stderr, /The sandbox’s disk is full/);
    } finally {
      p.done();
    }
  });
}

test('a script that exits 75 on its own does not read as a full disk', () => {
  const p = project({ 'package.json': '{}', 'yarn.lock': '' });
  try {
    p.run('fetch', 'yarn');
    const { status } = p.run('install', 'yarn', { FAKE_STDERR: 'no\n', FAKE_STATUS: '75' });
    assert.equal(status, 1);
  } finally {
    p.done();
  }
});
