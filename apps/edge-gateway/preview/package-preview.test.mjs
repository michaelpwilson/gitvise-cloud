import assert from 'node:assert/strict';
import { test } from 'node:test';
import { packagePreview } from './package-preview.mjs';

const pkg = (scripts) => JSON.stringify({ name: 'app', private: true, scripts });

test('a package with a start script installs, builds when there is a build script, and starts on port 3000', () => {
  assert.deepEqual(packagePreview(pkg({ start: 'npx --yes serve .', build: 'true' })), {
    command: 'npm install --no-audit --no-fund && npm run build --if-present && npm start',
    port: 3000,
  });
});

test('a package with no build script still starts', () => {
  assert.equal(packagePreview(pkg({ start: 'node server.js' })).port, 3000);
});

test('a package with no start script cannot be previewed', () => {
  assert.deepEqual(packagePreview(pkg({ build: 'tsc' })), { error: 'package.json has no start script' });
  assert.deepEqual(packagePreview(pkg({ start: '   ' })), { error: 'package.json has no start script' });
  assert.deepEqual(packagePreview(JSON.stringify({ name: 'lib' })), { error: 'package.json has no start script' });
});

test('a package.json that is not a JSON object cannot be previewed', () => {
  assert.deepEqual(packagePreview('{ not json'), { error: 'package.json is not valid JSON' });
  assert.deepEqual(packagePreview('[]'), { error: 'package.json has no start script' });
  assert.deepEqual(packagePreview('null'), { error: 'package.json has no start script' });
});

test('the command never contains text from the package, so a script name cannot inject one', () => {
  const { command } = packagePreview(pkg({ start: 'echo hi; rm -rf /' }));
  assert.equal(command.includes('rm -rf'), false);
});
