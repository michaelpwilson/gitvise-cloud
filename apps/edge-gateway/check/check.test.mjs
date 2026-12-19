import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandsFor, planOf, COULD_NOT_RUN_EXIT } from './check.mjs';

const exists = (...present) => (path) => present.includes(path);

test('a plan must be exactly the two lists, of plain paths', () => {
  assert.deepEqual(planOf('{"typecheck":["apps/api"],"tests":["apps/api/src/a.spec.ts"]}'), {
    typecheck: ['apps/api'],
    tests: ['apps/api/src/a.spec.ts'],
  });
  for (const bad of [
    'not json',
    '{"typecheck":["apps/api"]}',
    '{"typecheck":"apps/api","tests":[]}',
    '{"typecheck":["../x"],"tests":[]}',
    '{"typecheck":["/etc"],"tests":[]}',
    '{"typecheck":[],"tests":["apps/api/--config=x"]}',
    '{"typecheck":[],"tests":["apps/api/a b.spec.ts"]}',
    '{"typecheck":[],"tests":["README.md"]}',
    '{"typecheck":[],"tests":[],"run":"rm -rf /"}',
  ]) {
    assert.throws(() => planOf(bad), /plan/, bad);
  }
});

test('typecheck uses the project’s own tsconfig, preferring the app or library one', () => {
  const commands = commandsFor(
    { typecheck: ['apps/api', 'libs/flow', 'apps/web'], tests: [] },
    exists('apps/api/tsconfig.app.json', 'apps/api/tsconfig.json', 'libs/flow/tsconfig.lib.json', 'apps/web/tsconfig.json'),
  );
  assert.deepEqual(
    commands.map((command) => [command.name, command.argv.slice(-2)]),
    [
      ['typecheck apps/api', ['-p', 'apps/api/tsconfig.app.json']],
      ['typecheck libs/flow', ['-p', 'libs/flow/tsconfig.lib.json']],
      ['typecheck apps/web', ['-p', 'apps/web/tsconfig.json']],
    ],
  );
  assert.ok(commands.every((command) => command.argv.includes('--noEmit')));
});

test('tests are grouped by project and run with that project’s jest config', () => {
  const commands = commandsFor(
    { typecheck: [], tests: ['apps/api/src/a.spec.ts', 'apps/api/src/b.spec.ts', 'libs/flow', 'apps/api/src/self-host'] },
    exists('apps/api/jest.config.cts', 'libs/flow/jest.config.cts'),
  );
  assert.equal(commands.length, 3);
  assert.equal(commands[0].name, 'test apps/api (2 files)');
  assert.deepEqual(commands[0].argv.slice(-3), ['--runTestsByPath', 'apps/api/src/a.spec.ts', 'apps/api/src/b.spec.ts']);
  assert.equal(commands[1].name, 'test apps/api/src/self-host');
  assert.equal(commands[1].argv.at(-1), 'apps/api/src/self-host/');
  assert.equal(commands[2].name, 'test libs/flow');
  assert.ok(commands.every((command) => command.argv.includes('--runInBand')));
});

test('a whole project swallows its own files, so nothing runs twice', () => {
  const commands = commandsFor({ typecheck: [], tests: ['apps/api', 'apps/api/src/a.spec.ts'] }, exists('apps/api/jest.config.cts'));
  assert.deepEqual(commands.map((command) => command.name), ['test apps/api']);
});

test('a project with no tsconfig or no jest config cannot be checked, which is reported and never skipped', () => {
  assert.throws(() => commandsFor({ typecheck: ['apps/ghost'], tests: [] }, exists()), /apps\/ghost has no tsconfig/);
  assert.throws(() => commandsFor({ typecheck: [], tests: ['apps/ghost/a.spec.ts'] }, exists()), /apps\/ghost has no jest config/);
});

test('the could-not-run exit code is not one a failing test produces', () => {
  assert.equal(COULD_NOT_RUN_EXIT, 78);
});

test('a plan may name one part of a whole project’s tests, as "2/4", and nothing else extra', () => {
  assert.deepEqual(planOf('{"typecheck":[],"tests":["apps/api"],"part":"2/4"}'), {
    typecheck: [],
    tests: ['apps/api'],
    part: { index: 2, of: 4 },
  });
  for (const bad of ['"0/4"', '"5/4"', '"2"', '"2/40"', '"x/y"', '2', '"1/4 --config=x"']) {
    assert.throws(() => planOf(`{"typecheck":[],"tests":["apps/api"],"part":${bad}}`), /plan/, bad);
  }
});

test('part 1 runs everything, with the first share of a whole project; a later part runs only its share', () => {
  const plan = { typecheck: ['apps/api'], tests: ['apps/api', 'libs/flow/src/a.spec.ts'] };
  const present = exists('apps/api/tsconfig.app.json', 'apps/api/jest.config.cts', 'libs/flow/jest.config.cts');
  const first = commandsFor({ ...plan, part: { index: 1, of: 4 } }, present);
  assert.deepEqual(first.map((command) => command.name), ['typecheck apps/api', 'test apps/api (part 1 of 4)', 'test libs/flow (1 files)']);
  assert.ok(first[1].argv.includes('--shard=1/4'));
  assert.ok(!first[2].argv.some((arg) => arg.startsWith('--shard')));
  const third = commandsFor({ ...plan, part: { index: 3, of: 4 } }, present);
  assert.deepEqual(third.map((command) => command.name), ['test apps/api (part 3 of 4)']);
  assert.ok(third[0].argv.includes('--shard=3/4'));
});
