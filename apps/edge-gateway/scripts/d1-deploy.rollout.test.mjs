// Runs d1-deploy.mjs itself with a stand-in `npx` first on PATH, so no Wrangler call leaves this machine.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'd1-deploy.mjs');
const dir = mkdtempSync(path.join(tmpdir(), 'd1-rollout-'));
after(() => rmSync(dir, { recursive: true, force: true }));

writeFileSync(path.join(dir, '0001_t.sql'), 'CREATE TABLE t (id text);');
writeFileSync(
  path.join(dir, 'npx'),
  `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.CALLS, JSON.stringify(args) + '\\n');
if (args[1] === 'd1') {
  const sql = args[args.indexOf('--command') + 1];
  const results = sql.startsWith('PRAGMA') ? [{ name: 'id' }] : [{ type: 'table', name: 't' }, { type: 'table', name: 'd1_migrations' }];
  console.log(JSON.stringify([{ results }]));
}
`,
);
chmodSync(path.join(dir, 'npx'), 0o755);

let runs = 0;
function deploy(extra, flags = []) {
  const calls = path.join(dir, `calls-${(runs += 1)}`);
  const env = { PATH: `${dir}:/usr/bin:/bin`, CALLS: calls, GITVISE_API_DRIZZLE_D1: dir, ...extra };
  const result = spawnSync(process.execPath, [script, ...flags], { env, encoding: 'utf8' });
  const made = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
  return { status: result.status, stderr: result.stderr, calls: made, deploy: made.find((args) => args[1] === 'deploy') };
}

test('production keeps the gradual rollout when nothing is set', () => {
  assert.deepEqual(deploy({}).deploy, ['wrangler', 'deploy']);
});

test('the deploy plan option alone does not change production', () => {
  assert.deepEqual(deploy({}, ['--containers-rollout=immediate']).deploy, ['wrangler', 'deploy']);
});

test('GITVISE_CONTAINERS_ROLLOUT=immediate replaces production containers at once', () => {
  assert.deepEqual(deploy({ GITVISE_CONTAINERS_ROLLOUT: 'immediate' }).deploy, ['wrangler', 'deploy', '--containers-rollout=immediate']);
});

for (const value of ['', 'Immediate', 'gradual', 'none', 'true']) {
  test(`GITVISE_CONTAINERS_ROLLOUT="${value}" is refused before any Wrangler call`, () => {
    const run = deploy({ GITVISE_CONTAINERS_ROLLOUT: value });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /GITVISE_CONTAINERS_ROLLOUT/);
    assert.deepEqual(run.calls, []);
  });
}
