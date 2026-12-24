import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configFor, optionsOf, parseJsonc } from './replay-deletions.mjs';

test('needs a config and a time, and changes nothing unless told to', () => {
  assert.throws(() => optionsOf(['--since', '2026-12-01T00:00:00Z']), /--config/);
  assert.throws(() => optionsOf(['--config', 'w.jsonc']), /--since/);
  assert.throws(() => optionsOf(['--config', 'w.jsonc', '--since', 'yesterday']), /--since/);
  assert.throws(() => optionsOf(['--config', 'w.jsonc', '--since', '2026-12-01T00:00:00Z', '--aply']), /unknown option/);
  assert.equal(optionsOf(['--config', 'w.jsonc', '--since', '2026-12-01T00:00:00Z']).apply, false);
  assert.equal(optionsOf(['--config', 'w.jsonc', '--since', '2026-12-01T00:00:00Z', '--apply']).apply, true);
});

test('reaches only the database and the bucket of the given config', () => {
  const config = parseJsonc(`{
    // a comment
    "name": "x", "compatibility_date": "2026-01-01", /* and another */
    "vars": { "URL": "https://example.test/a,}" },
    "d1_databases": [{ "binding": "D1", "database_name": "db", "database_id": "id" }],
    "r2_buckets": [{ "binding": "R2", "bucket_name": "b" },],
  }`);
  assert.equal(config.vars.URL, 'https://example.test/a,}');
  const reduced = configFor(config, false);
  assert.deepEqual(Object.keys(reduced).sort(), ['compatibility_date', 'd1_databases', 'name', 'r2_buckets']);
  assert.equal(reduced.d1_databases[0].remote, true);
  assert.equal(configFor(config, true).r2_buckets[0].remote, false);
  assert.throws(() => configFor({ name: 'x' }, false), /D1 binding/);
});
