// `container/install.mjs`, run for real on this machine with stand-ins for pnpm, yarn and python3 that write down how
// they were called. What the real managers do with it is proven in a container (the task report).
//
//   node --test scripts/install-stage.test.mjs     (part of `npm test`)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { cleanRequirements } from '../container/install.mjs';

const SCRIPT = new URL('../container/install.mjs', import.meta.url).pathname;
const HASH = `--hash=sha256:${'a'.repeat(64)}`;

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
console.log(JSON.stringify({ tool: '${tool}', args: process.argv.slice(2), cwd: process.cwd(), env: process.env, files: list(process.cwd()).sort() }));
`,
    );
    chmodSync(path.join(tools, tool), 0o755);
  }
  const run = (phase, manager) => {
    const result = spawnSync(process.execPath, [SCRIPT, phase, manager], {
      cwd: workspace,
      encoding: 'utf8',
      env: { GITVISE_WORKSPACE: workspace, GITVISE_INSTALL_DIR: install, GITVISE_TOOLS: tools, NODE_EXTRA_CA_CERTS: '/ca.crt' },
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
