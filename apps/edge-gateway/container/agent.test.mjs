// Runs the real sandbox agent as a child process, against real git and tar. It cannot run in the Workers test pool,
// because that pool has no child processes. Run it with: node --test container/agent.test.mjs
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const AGENT = join(dirname(fileURLToPath(import.meta.url)), 'agent.mjs');
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

let root;
let child;
let base;
let commit;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth() {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return;
    } catch {
      // The agent is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('the agent did not start');
}

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function exec(argv, timeoutMs = 10_000) {
  const response = await fetch(`${base}/exec`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ argv, env: {}, timeoutMs }),
  });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'gitvise-agent-'));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [AGENT], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      GITVISE_WORKSPACE: join(root, 'workspace'),
      GITVISE_REPO: join(root, 'repo.git'),
      // Stands in for /proc, which this machine may not have. A process that leaves its group writes itself here.
      GITVISE_PROC: join(root, 'proc'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));
  await waitForHealth();

  // A real commit, packed the way the gateway's snapshot store holds it.
  const source = join(root, 'source');
  await mkdir(source);
  execFileSync('git', ['init', '--quiet'], { cwd: source, env: GIT_ENV });
  await writeFile(join(source, 'README.md'), 'hello from the commit\n');
  execFileSync('git', ['add', '.'], { cwd: source, env: GIT_ENV });
  execFileSync('git', ['commit', '--quiet', '-m', 'init'], { cwd: source, env: GIT_ENV });
  commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, env: GIT_ENV, encoding: 'utf8' }).trim();
  const pack = execFileSync('git', ['pack-objects', '--stdout', '--revs'], { cwd: source, env: GIT_ENV, input: `${commit}\n` });

  const hydrated = await fetch(`${base}/hydrate`, {
    method: 'POST',
    headers: { 'x-gitvise-commit': commit, 'x-gitvise-encoding': 'identity' },
    body: pack,
  });
  assert.equal(hydrated.status, 200, await hydrated.clone().text());
});

after(async () => {
  child?.kill('SIGTERM');
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

test('hydrate checks out the commit into the workspace', async () => {
  const { status, body } = await exec(['cat', 'README.md']);
  assert.equal(status, 200);
  assert.equal(body.exitCode, 0);
  assert.equal(body.stdout, 'hello from the commit\n');
});

test('unpack puts installed packages in the workspace before a command runs', async () => {
  const packages = join(root, 'packages');
  await mkdir(join(packages, 'node_modules', 'left-pad'), { recursive: true });
  await writeFile(join(packages, 'node_modules', 'left-pad', 'index.js'), 'module.exports = "padded";\n');
  execFileSync('tar', ['-czf', join(root, 'deps.tgz'), '-C', packages, 'node_modules']);
  const archive = await readFile(join(root, 'deps.tgz'));

  const unpacked = await fetch(`${base}/unpack`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-gitvise-archive-sha256': sha256Hex(archive) },
    body: archive,
  });
  assert.equal(unpacked.status, 200, await unpacked.clone().text());

  const ran = await exec(['cat', 'node_modules/left-pad/index.js']);
  assert.equal(ran.body.exitCode, 0);
  assert.equal(ran.body.stdout, 'module.exports = "padded";\n');
  // The packages sit beside the commit's files and do not replace them.
  assert.equal((await exec(['cat', 'README.md'])).body.stdout, 'hello from the commit\n');
});

test('unpack refuses a body whose digest does not match the header', async () => {
  const archive = await readFile(join(root, 'deps.tgz'));
  const response = await fetch(`${base}/unpack`, {
    method: 'POST',
    headers: { 'x-gitvise-archive-sha256': 'f'.repeat(64) },
    body: archive,
  });
  assert.equal(response.status, 422);
  assert.match((await response.json()).error, /digest/);
});

test('unpack refuses a body that is not a gzipped tar', async () => {
  const garbage = Buffer.from('not an archive at all');
  const response = await fetch(`${base}/unpack`, {
    method: 'POST',
    headers: { 'x-gitvise-archive-sha256': sha256Hex(garbage) },
    body: garbage,
  });
  assert.equal(response.status, 422);
});

test('unpack refuses a request without a sha256 header', async () => {
  const response = await fetch(`${base}/unpack`, { method: 'POST', body: Buffer.from('x') });
  assert.equal(response.status, 400);
});

/** A server that listens, says its port, and never closes: what a test that forgets to stop one leaves behind. */
const SERVER = `
  const server = require('node:net').createServer();
  server.listen(0, '127.0.0.1', () => console.log('port ' + server.address().port));
`;
/** Starts SERVER as a child that stays in the command's process group, and prints what it prints. */
const inGroup = (then) => `
  const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(SERVER)}], { stdio: ['ignore', 'pipe', 'inherit'] });
  child.stdout.once('data', (said) => { process.stdout.write(said); child.stdout.destroy(); child.unref(); ${then} });
`;
/** Starts SERVER in a group of its own, holding the command's output, and listed in the stand-in /proc or not. */
const escaped = (listed, then) => `
  const fs = require('node:fs');
  const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(SERVER)}], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  child.stdout.once('data', (said) => {
    process.stdout.write(said + 'pid ' + child.pid + '\\n');
    child.stdout.destroy();
    if (${listed}) {
      const dir = ${JSON.stringify('PROC')} + '/' + child.pid;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(dir + '/environ', Object.entries(process.env).map(([k, v]) => k + '=' + v).join('\\0'));
    }
    child.unref();
    ${then}
  });
`;
const script = (text) => [process.execPath, '-e', text.replaceAll('"PROC"', JSON.stringify(join(root, 'proc')))];

const portOf = (output) => Number(/port (\d+)/.exec(output)?.[1]);
async function listening(port) {
  for (let tries = 0; tries < 40; tries += 1) {
    const open = await new Promise((resolve) => {
      const socket = connect({ host: '127.0.0.1', port }, () => resolve(true));
      socket.on('error', () => resolve(false));
      socket.on('connect', () => socket.destroy());
    });
    if (!open) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

test('a command past its time is ended with its children, and answered with what it wrote', async () => {
  const { status, body } = await exec(script(inGroup("console.error('still going'); setInterval(() => {}, 1000);")), 2_000);
  assert.equal(status, 200);
  assert.equal(body.timedOut, true);
  assert.equal(body.exitCode, 124);
  assert.match(body.stdout, /port \d+/);
  assert.match(body.stderr, /still going/);
  assert.match(body.stderr, /ended after 2 s, its time limit/);
  assert.equal(await listening(portOf(body.stdout)), false);
  assert.equal((await exec(['cat', 'README.md'])).body.stdout, 'hello from the commit\n');
});

test('a server left behind by a command that ended is stopped, and does not hold up the answer', async () => {
  const { body } = await exec(script(inGroup('process.exit(0);')), 8_000);
  assert.equal(body.timedOut, false);
  assert.equal(body.exitCode, 0);
  assert.ok(body.durationMs < 5_000, `answered after ${body.durationMs} ms`);
  assert.equal(await listening(portOf(body.stdout)), false);
});

test('a child that left the command’s process group is found and stopped too', async () => {
  const { body } = await exec(script(escaped(true, 'setInterval(() => {}, 1000);')), 2_000);
  assert.equal(body.exitCode, 124);
  assert.equal(await listening(portOf(body.stdout)), false);
});

test('a process that cannot be found holds no answer back', async () => {
  const { body } = await exec(script(escaped(false, 'process.exit(0);')), 8_000);
  try {
    assert.equal(body.exitCode, 0);
    assert.equal(body.timedOut, false);
    assert.ok(body.durationMs < 5_000, `answered after ${body.durationMs} ms`);
  } finally {
    process.kill(Number(/pid (\d+)/.exec(body.stdout)[1]), 'SIGKILL');
  }
});
