import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { packagePreview, previewFrom } from './package-preview.mjs';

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

/**
 * The workflows file a new app really gets, read from the app's own source so the two cannot drift apart. The app
 * checkout sits beside this one, or where GITVISE_APP says.
 */
function scaffoldWorkflow() {
  const app = process.env.GITVISE_APP === undefined ? new URL('../../../../gitvise/', import.meta.url) : new URL(`file://${process.env.GITVISE_APP}/`);
  const source = readFileSync(new URL('apps/api/src/chat/chat-forge.adapter.ts', app), 'utf8');
  const template = /function workflowYaml\([^]*?return `([^`]*)`;/.exec(source)?.[1];
  assert.ok(template, 'apps/api no longer writes its workflows file in workflowYaml');
  const yaml = template.replaceAll('${name}', 'my-app').replaceAll('${image}', 'node:22').replaceAll('\\n', '\n');
  assert.equal(yaml.includes('${'), false, 'the template has a value this test does not fill in');
  return yaml;
}

const PATH = '.gitvise/workflows.yml';
const STARTS = pkg({ start: 'node server.js' });
const PACKAGE_COMMAND = 'npm install --no-audit --no-fund && npm run build --if-present && npm start';
/** `manifest` left out is one with a start script; passed as undefined, the commit has none. */
const from = (workflow, ...rest) =>
  previewFrom({ workflow, manifest: rest.length === 0 ? STARTS : rest[0], packageScripts: rest[1] ?? true, path: PATH });

test('the workflows file a new app gets declares no preview, so package.json is started', () => {
  assert.deepEqual(from(scaffoldWorkflow()), { command: PACKAGE_COMMAND, port: 3000 });
});

test('jobs and keys the supervisor does not know declare no preview', () => {
  for (const workflow of [
    'name: ci\non: [push]\njobs:\n  format:\n    runs-on: node:22\n    steps:\n      - uses: checkout\n      - run: npm run format\n',
    'jobs:\n  preview:\n    steps:\n      - run: echo not-a-preview\n',
    'image: node:22\nrun: npm test\n',
    'image: node:22\nrun: npm test\nport: 3000\n',
    '- a list\njust words\n',
    '',
  ]) {
    assert.deepEqual(from(workflow), { command: PACKAGE_COMMAND, port: 3000 }, workflow);
  }
});

test('a preview part is used, whatever else the file holds', () => {
  const workflow = 'image: node:22\nrun: npm test\npreview: "node app.js"\nport: 3000\njobs:\n  format:\n    steps:\n      - run: x\n';
  assert.deepEqual(from(workflow), { command: 'node app.js', port: 3000 });
});

test('a preview part that is wrong is an error with its reason, and package.json is not tried instead', () => {
  for (const [workflow, error] of [
    ['preview: node app.js\nport: 8000\n', 'preview port must be 3000'],
    ['preview: node app.js\n', 'preview port must be 3000'],
    ['preview:\nport: 3000\n', 'preview must be one command'],
    ['preview: a\npreview: b\nport: 3000\n', 'workflow repeats preview'],
  ]) {
    assert.deepEqual(from(workflow), { error }, workflow);
  }
});

test('without package scripts, or without a package.json, a file with no preview says so', () => {
  assert.deepEqual(from(scaffoldWorkflow(), STARTS, false), { error: 'the workflow file has no preview' });
  assert.deepEqual(from(scaffoldWorkflow(), undefined), { error: 'the workflow file has no preview' });
  assert.deepEqual(from(undefined, undefined), { error: `no ${PATH} in the commit` });
  assert.deepEqual(from(undefined), { command: PACKAGE_COMMAND, port: 3000 });
  assert.deepEqual(from(scaffoldWorkflow(), pkg({ test: 'node --test' })), { error: 'package.json has no start script' });
});

test('a plain Vite build is built with a relative base, because a preview is served under a path', () => {
  for (const build of ['vite build', 'tsc -b && vite build', 'tsc && vite build', 'tsc --noEmit && vite build']) {
    assert.equal(
      packagePreview(pkg({ start: 'vite preview --port 3000', build })).command,
      'npm install --no-audit --no-fund && npm run build -- --base=./ && npm start',
      build,
    );
  }
});

test('any other build command is run as it is written', () => {
  for (const build of ['vite build --base=/app/', 'vite build && node ssr.js', 'next build', 'vite-ssg build']) {
    assert.equal(packagePreview(pkg({ start: 'node server.js', build })).command, 'npm install --no-audit --no-fund && npm run build --if-present && npm start', build);
  }
});
