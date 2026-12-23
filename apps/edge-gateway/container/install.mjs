// The test sandbox's installs for pnpm, yarn 1 and pip, in two halves:
//
//   node install.mjs fetch   <manager>   with the registries open: download only
//   node install.mjs install <manager>   after the network is closed: install from what was downloaded
//
// `fetch` never runs a manager inside the repository, where its settings files name programs to run, other registries
// and hooks. It runs in a directory of its own that holds only data copied from the repository: the lockfile, for yarn
// the package.json files, and for Python a requirements file rewritten from what was understood. No `git` is on its
// PATH. `install` runs where the project is: by then nothing can leave the container. The lockfile's URLs are enforced
// by the Worker, not here. npm does not come through this file (see `installArgv`).

import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const WORKSPACE = process.env.GITVISE_WORKSPACE ?? '/workspace';
const ROOT = process.env.GITVISE_INSTALL_DIR ?? '/tmp/gitvise-install';
/** Set by the tests of this file only. The fetch runs with a cleared environment, so nothing else can set it there. */
const TOOLS = process.env.GITVISE_TOOLS;
const STAGE = path.join(ROOT, 'stage');
const CACHE = path.join(ROOT, 'cache');

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_LOCKFILE_BYTES = 20 * 1024 * 1024;
const MAX_MANIFESTS = 5_000;
const MAX_MANIFESTS_BYTES = 50 * 1024 * 1024;
/** npm's own, which the image has. Set by the tests of this file, on machines that keep it elsewhere. */
const SEMVER = process.env.GITVISE_SEMVER ?? '/usr/local/lib/node_modules/npm/package.json';
/** The index pip uses anyway: naming it changes nothing, so the line is dropped. */
const DEFAULT_INDEX = /^--index-url https:\/\/pypi\.org\/simple\/?$/;

const tool = (name) => (TOOLS === undefined ? `${name === 'python3' ? '/usr/bin' : '/usr/local/bin'}/${name}` : path.join(TOOLS, name));

/** The base image's `yarn` is a shell script that needs `sed` and `dirname`, so node runs the file beside it. */
function yarn(args) {
  if (TOOLS !== undefined) return { file: tool('yarn'), args };
  return { file: process.execPath, args: [path.join(path.dirname(realpathSync(tool('yarn'))), 'yarn.js'), ...args] };
}

/**
 * The patch files a pnpm lockfile names. `pnpm fetch` applies them as it unpacks, so they go with the lockfile: they
 * are diffs, not programs.
 */
function patchFiles(lockfile) {
  const section = /^patchedDependencies:\r?\n((?:(?:[ \t].*)?\r?\n)*)/m.exec(lockfile)?.[1] ?? '';
  return [...section.matchAll(/^[ \t]+path:[ \t]*(.+?)[ \t]*\r?$/gm)].map(([, written]) => {
    const relative = written.replace(/^(['"])(.*)\1$/, '$2');
    // The lockfile chooses this name and the file is copied beside it: `.npmrc` or `package.json` here would be a
    // setting of the project's in the download's directory.
    const parts = relative.split(/[\\/]/);
    if (path.isAbsolute(relative) || !/\.(patch|diff)$/.test(relative) || parts[0] === 'home' || parts.some((part) => part.startsWith('.'))) {
      throw new Error(`a patch must be a .patch file in the repository, not ${relative.slice(0, 120)}`);
    }
    return relative;
  });
}

/** One `name==version` with its hashes, and at most a marker. No `-`, `$`, `#` or `\` can be in a marker. */
const REQUIREMENT =
  /^([A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9._,-]+\])?) *== *([A-Za-z0-9.+!]+)( *; *[A-Za-z0-9_ .<>=!~,'"()]+?)?((?:\s+--hash=sha256:[0-9a-f]{64})+)$/;

/**
 * The requirements file pip is given. Only pinned, hashed packages: an option (`-e`, `-r`, `--index-url`), a URL or a
 * path refuses the whole file. It is written again from the parts, so pip cannot read it differently (pip honours a
 * `# coding:` line, for one).
 */
export function cleanRequirements(text) {
  const lines = text
    .replace(/\\\r?\n/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|\s)#.*$/, '').trim())
    .filter((line) => line !== '' && !DEFAULT_INDEX.test(line));
  if (lines.length === 0) throw new Error('requirements.txt lists no package');
  return lines
    .map((line) => {
      const found = REQUIREMENT.exec(line);
      if (found === null) {
        throw new Error(`requirements.txt may hold only name==version lines with --hash=sha256:, not: ${line.slice(0, 120)}`);
      }
      const [, name, version, marker, hashes] = found;
      const when = marker === undefined ? '' : ` ; ${marker.replace(/^ *; */, '').trim()}`;
      return `${name}==${version}${when} ${hashes.trim().split(/\s+/).join(' ')}\n`;
    })
    .join('');
}

/** A file of the repository, as data: no link is followed, neither the file's nor one of a directory above it. */
function repositoryFile(relative, most = MAX_FILE_BYTES) {
  const file = path.join(WORKSPACE, relative);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile() || stat.size > most) {
    throw new Error(`${relative} must be a file of at most ${most / 1024 / 1024} MiB`);
  }
  if (realpathSync(file) !== path.join(realpathSync(WORKSPACE), relative)) {
    throw new Error(`${relative} must be a file of the repository, not one reached through a link`);
  }
  return readFileSync(file, 'utf8');
}

/** A package.json's contents, or nothing for one that is not a JSON object. A byte-order mark is allowed. */
function manifestOf(text) {
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ''));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Two things a pnpm project can ask for that the offline install cannot give. Said here, before anything is downloaded:
 * after the close they would read as an install script failing.
 */
function refuseUnsupportedPnpm() {
  const settings = lstatSync(path.join(WORKSPACE, 'pnpm-workspace.yaml'), { throwIfNoEntry: false });
  const inYaml = settings !== undefined && /^\s*["']?configDependencies["']?\s*:/m.test(repositoryFile('pnpm-workspace.yaml'));
  const exists = lstatSync(path.join(WORKSPACE, 'package.json'), { throwIfNoEntry: false }) !== undefined;
  const manifest = exists ? manifestOf(repositoryFile('package.json')) : undefined;
  if (inYaml || manifest?.pnpm?.configDependencies !== undefined) throw new Error('pnpm configDependencies are not supported');

  const range = manifest?.engines?.pnpm;
  if (typeof range !== 'string') return;
  const semver = createRequire(SEMVER)('semver');
  // The entry file is `pnpm/bin/pnpm.cjs`; the version is in `pnpm/package.json`.
  const { version } = JSON.parse(readFileSync(path.join(path.dirname(realpathSync(tool('pnpm'))), '..', 'package.json'), 'utf8'));
  if (semver.validRange(range) !== null && !semver.satisfies(version, range)) {
    throw new Error(`this project's engines.pnpm asks for ${range.slice(0, 80)}, and the sandbox has pnpm ${version}`);
  }
}

function manifests(directory = '', found = []) {
  for (const entry of readdirSync(path.join(WORKSPACE, directory), { withFileTypes: true })) {
    const relative = path.join(directory, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') manifests(relative, found);
    else if (entry.name === 'package.json' && entry.isFile()) found.push(relative);
    if (found.length > MAX_MANIFESTS) throw new Error(`more than ${MAX_MANIFESTS} package.json files`);
  }
  return found;
}

function stage(relative, content) {
  mkdirSync(path.dirname(path.join(STAGE, relative)), { recursive: true });
  writeFileSync(path.join(STAGE, relative), content);
}

/** The environment of a download: nothing of the project's, an empty home, and no directory with git in it. */
function fetchEnv() {
  const ca = process.env.NODE_EXTRA_CA_CERTS;
  return {
    PATH: TOOLS === undefined ? '/usr/local/bin' : `${TOOLS}:${path.dirname(process.execPath)}`,
    HOME: path.join(STAGE, 'home'),
    ...(ca === undefined ? {} : { NODE_EXTRA_CA_CERTS: ca }),
    npm_config_userconfig: '/dev/null',
    npm_config_globalconfig: '/nonexistent/npmrc',
    npm_config_manage_package_manager_versions: 'false',
    YARN_IGNORE_PATH: '1',
  };
}

const PIP = ['-m', 'pip', '--isolated', '--disable-pip-version-check'];
const WHEELS_ONLY = ['--only-binary=:all:', '--no-deps', '--require-hashes'];

const MANAGERS = {
  pnpm: {
    prepare() {
      refuseUnsupportedPnpm();
      const lockfile = repositoryFile('pnpm-lock.yaml', MAX_LOCKFILE_BYTES);
      stage('pnpm-lock.yaml', lockfile);
      for (const relative of patchFiles(lockfile)) stage(relative, repositoryFile(relative));
    },
    fetch: () => ({
      file: tool('pnpm'),
      args: ['fetch', '--ignore-scripts', '--ignore-pnpmfile', '--store-dir', CACHE, '--registry=https://registry.npmjs.org/', '--reporter=append-only'],
    }),
    install: () => ({
      file: tool('pnpm'),
      // Which packages may run their build scripts is the project's own list, as in its own CI.
      args: ['install', '--offline', '--frozen-lockfile', '--store-dir', CACHE, '--reporter=append-only'],
      cwd: WORKSPACE,
      env: { npm_config_manage_package_manager_versions: 'false', CI: 'true' },
    }),
  },
  yarn: {
    prepare() {
      const lockfile = repositoryFile('yarn.lock', MAX_LOCKFILE_BYTES);
      if (/^__metadata:/m.test(lockfile)) throw new Error('yarn 2 and later is not supported: only a yarn 1 yarn.lock is installed');
      stage('yarn.lock', lockfile);
      let bytes = 0;
      for (const relative of manifests()) {
        const text = repositoryFile(relative);
        bytes += Buffer.byteLength(text);
        if (bytes > MAX_MANIFESTS_BYTES) throw new Error('the package.json files are more than 50 MiB together');
        const manifest = manifestOf(text);
        if (manifest === undefined) {
          // A broken fixture is not a package of the project's. The project's own must be read.
          if (relative === 'package.json') throw new Error('package.json is not valid JSON');
          continue;
        }
        // It names a package manager to switch to. Nothing about what is downloaded depends on it.
        delete manifest.packageManager;
        stage(relative, JSON.stringify(manifest));
      }
    },
    fetch: () =>
      yarn(['--no-default-rc', 'install', '--frozen-lockfile', '--ignore-scripts', '--ignore-engines', '--ignore-platform', '--non-interactive', '--cache-folder', CACHE]),
    install: () => ({
      ...yarn(['--no-default-rc', 'install', '--frozen-lockfile', '--offline', '--ignore-engines', '--non-interactive', '--cache-folder', CACHE]),
      cwd: WORKSPACE,
      env: { YARN_IGNORE_PATH: '1' },
    }),
  },
  pip: {
    prepare() {
      stage('requirements.txt', cleanRequirements(repositoryFile('requirements.txt')));
    },
    fetch: () => ({
      file: tool('python3'),
      args: [
        '-I', ...PIP, 'download', '--no-cache-dir', ...WHEELS_ONLY, '--index-url', 'https://pypi.org/simple/',
        // `--isolated` ignores PIP_CERT, and the image's own certificates do not include the platform's.
        ...(process.env.NODE_EXTRA_CA_CERTS === undefined ? [] : ['--cert', process.env.NODE_EXTRA_CA_CERTS]),
        '-d', CACHE, '-r', path.join(STAGE, 'requirements.txt'),
      ],
    }),
    // Without `-I`, which would refuse `--user`. It runs in the stage directory, so no `pip.py` of the project's is found.
    install: () => ({
      file: tool('python3'),
      args: [...PIP, 'install', '--user', '--break-system-packages', '--no-index', '--find-links', CACHE, ...WHEELS_ONLY, '-r', path.join(STAGE, 'requirements.txt')],
      cwd: STAGE,
    }),
  },
};

/** The offline install's exit status when the disk filled. The adapter reports it as not run, not as a failure. */
const EXIT_DISK_FULL = 75;
const DISK_FULL = /ENOSPC|No space left on device/;

/** Runs the offline install, passing its output on as it comes and watching it for a full disk. */
function offline(file, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { ...options, stdio: ['inherit', 'pipe', 'pipe'] });
    let full = false;
    for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      let carry = '';
      from.on('data', (chunk) => {
        const text = carry + chunk;
        full ||= DISK_FULL.test(text);
        carry = text.slice(-64);
      });
      from.pipe(to, { end: false });
    }
    child.on('error', reject);
    child.on('close', (status) => {
      if (status === 0) return resolve(0);
      if (full) {
        process.stderr.write('\nThe sandbox’s disk is full, so this did not run.\n');
        return resolve(EXIT_DISK_FULL);
      }
      // A script's own exit status is passed on, except the one that means something here.
      resolve(status === null || status === EXIT_DISK_FULL ? 1 : status);
    });
  });
}

async function main(phase, name) {
  const manager = Object.hasOwn(MANAGERS, name) ? MANAGERS[name] : undefined;
  if (manager === undefined || (phase !== 'fetch' && phase !== 'install')) {
    throw new Error('usage: install.mjs fetch|install pnpm|yarn|pip');
  }
  if (phase === 'fetch') {
    rmSync(ROOT, { recursive: true, force: true });
    mkdirSync(path.join(STAGE, 'home'), { recursive: true });
    manager.prepare();
  }
  const { file, args, cwd = STAGE, env } = manager[phase]();
  if (phase === 'install') {
    process.exitCode = await offline(file, args, { cwd, env: { ...process.env, ...env } });
    return;
  }
  // pip's errors are read, to add what its own do not say.
  const read = name === 'pip';
  const result = spawnSync(file, args, {
    cwd,
    env: fetchEnv(),
    stdio: read ? ['ignore', 'inherit', 'pipe'] : 'inherit',
    ...(read ? { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 } : {}),
  });
  if (result.error !== undefined) throw result.error;
  if (read) {
    process.stderr.write(result.stderr);
    if (result.status !== 0 && /\b413 Client Error\b/.test(result.stderr)) {
      process.stderr.write('\nA file this install needs is larger than the 100 MiB one download may be.\n');
    }
  }
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv[2], process.argv[3]);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
