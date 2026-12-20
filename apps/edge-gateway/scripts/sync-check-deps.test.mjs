import assert from 'node:assert/strict';
import { test } from 'node:test';
import { manifestsOf } from './sync-check-deps.mjs';

test('copies the root manifest, the lockfile, and the manifest of each linked package', () => {
  const lock = {
    packages: {
      '': {},
      'node_modules/left-pad': { version: '1.0.0' },
      'node_modules/@galelight/git-engine': { resolved: 'packages/core-native/git-engine', link: true },
      'packages/core-native/git-engine': { version: '0.0.0' },
    },
  };
  assert.deepEqual(manifestsOf(lock), ['package.json', 'package-lock.json', 'packages/core-native/git-engine/package.json']);
});

test('refuses a lockfile that links a package outside the repository', () => {
  for (const resolved of ['../elsewhere', '/etc', 'packages/../../x']) {
    assert.throws(() => manifestsOf({ packages: { 'node_modules/x': { resolved, link: true } } }), /outside the repository/);
  }
});
