import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commitVarArgs } from './commit-vars.mjs';

const APP = '3663ccc5a1b2c3d4e5f60718293a4b5c6d7e8f90';
const GATEWAY = 'f50ec85aa1b2c3d4e5f60718293a4b5c6d7e8f90';

test('passes both commits to wrangler deploy as plain vars', () => {
  assert.deepEqual(commitVarArgs({ GALELIGHT_APP_COMMIT: APP, GALELIGHT_GATEWAY_COMMIT: GATEWAY }), [
    '--var',
    `APP_COMMIT:${APP}`,
    '--var',
    `GATEWAY_COMMIT:${GATEWAY}`,
  ]);
});

test('keeps the -dirty mark of a checkout with uncommitted changes', () => {
  assert.deepEqual(commitVarArgs({ GALELIGHT_APP_COMMIT: `${APP}-dirty`, GALELIGHT_GATEWAY_COMMIT: GATEWAY }), [
    '--var',
    `APP_COMMIT:${APP}-dirty`,
    '--var',
    `GATEWAY_COMMIT:${GATEWAY}`,
  ]);
});

test('passes nothing for a commit that is unset, so the gateway reports it as unknown', () => {
  assert.deepEqual(commitVarArgs({}), []);
  assert.deepEqual(commitVarArgs({ GALELIGHT_APP_COMMIT: '', GALELIGHT_GATEWAY_COMMIT: GATEWAY }), ['--var', `GATEWAY_COMMIT:${GATEWAY}`]);
});

test('refuses anything that is not a commit, so no other text reaches the command line', () => {
  assert.throws(() => commitVarArgs({ GALELIGHT_APP_COMMIT: 'main' }), /GALELIGHT_APP_COMMIT is not a commit/);
  assert.throws(() => commitVarArgs({ GALELIGHT_GATEWAY_COMMIT: `${GATEWAY} --env production` }), /GALELIGHT_GATEWAY_COMMIT is not a commit/);
});
