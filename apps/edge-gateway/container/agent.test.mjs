// Runs the real sandbox agent as a child process, against real git and tar. It cannot run in the Workers test pool,
// because that pool has no child processes. Run it with: node --test container/agent.test.mjs
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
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

async function exec(argv) {
  const response = await fetch(`${base}/exec`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ argv, env: {}, timeoutMs: 10_000 }),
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
