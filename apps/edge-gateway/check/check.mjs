// Runs inside the check container, in /workspace, after the agent has checked a commit out over the dependencies
// the image was built with. It typechecks and tests what the plan names and nothing else. There is no network.
//
//   node /opt/gitvise/check/check.mjs '{"typecheck":["apps/api"],"tests":["apps/api/src/x.spec.ts"]}'
//
// Output lines the API reads:
//   ::step <exit code> <name>        one per command that ran
//   ::could-not-run <reason>         the check did not happen; exit code 78
// Exit 0 when every command passed, 1 when one failed, 78 when the check could not run.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const COULD_NOT_RUN_EXIT = 78;
/** The whole check must finish inside the sandbox's own limit, with room to report. */
const DEADLINE_MS = 7.5 * 60_000;
const LOCK_DIGEST = '/opt/gitvise/check/lock.sha256';
const NATIVE_ENGINE = '/opt/gitvise/native/git-engine.linux-x64-gnu.node';
const NATIVE_ENGINE_HOME = 'packages/core-native/git-engine/git-engine.linux-x64-gnu.node';

const PROJECT = /^((?:apps|libs|packages)\/[a-z0-9][a-z0-9-]*)(?:\/|$)/;
const PLAIN = /^[A-Za-z0-9_@()[\]][A-Za-z0-9_.@()[\]-]*(\/[A-Za-z0-9_.@()[\]][A-Za-z0-9_.@()[\]-]*)*$/;

/** `part` is "2/4": the second of four shares of a whole project's tests. One digit each, so at most nine. */
const PART = /^([1-9])\/([1-9])$/;

/**
 * Reads the plan argument. Anything but two lists of plain paths inside a project, and at most a part, is refused.
 */
export function planOf(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('the plan is not JSON');
  }
  const keys = value === null || typeof value !== 'object' ? [] : Object.keys(value).sort();
  const lists = keys.filter((key) => key !== 'part');
  if (lists.length !== 2 || lists[0] !== 'tests' || lists[1] !== 'typecheck' || keys.length > 3) {
    throw new Error('the plan must have exactly "typecheck" and "tests", and at most a "part"');
  }
  let part;
  if (keys.includes('part')) {
    const match = typeof value.part === 'string' ? PART.exec(value.part) : null;
    if (match === null || Number(match[1]) > Number(match[2])) {
      throw new Error('plan.part must be like "2/4"');
    }
    part = { index: Number(match[1]), of: Number(match[2]) };
  }
  for (const key of lists) {
    const list = value[key];
    if (!Array.isArray(list) || list.length > 100) {
      throw new Error(`plan.${key} must be a list of at most 100 paths`);
    }
    for (const path of list) {
      const plain =
        typeof path === 'string' &&
        PLAIN.test(path) &&
        PROJECT.test(path) &&
        !path.split('/').some((part) => part === '.' || part === '..' || part.startsWith('-'));
      if (!plain) {
        throw new Error(`plan.${key} has a path that cannot be checked: ${String(path).slice(0, 120)}`);
      }
    }
  }
  return { typecheck: [...value.typecheck], tests: [...value.tests], ...(part === undefined ? {} : { part }) };
}

/**
 * The commands a plan runs, in order. `exists` says whether a file is in the workspace.
 *
 * A whole project's tests can take longer than one run is allowed, so the API may ask for them in parts. Part 1
 * runs everything else too. A later part runs only its share of each whole project.
 */
export function commandsFor(plan, exists) {
  const commands = [];
  const later = plan.part !== undefined && plan.part.index > 1;
  for (const project of later ? [] : plan.typecheck) {
    const tsconfig = ['tsconfig.app.json', 'tsconfig.lib.json', 'tsconfig.json'].map((name) => `${project}/${name}`).find(exists);
    if (tsconfig === undefined) {
      throw new Error(`${project} has no tsconfig, so it cannot be typechecked`);
    }
    commands.push({
      name: `typecheck ${project}`,
      argv: [process.execPath, 'node_modules/typescript/bin/tsc', '--noEmit', '--pretty', 'false', '-p', tsconfig],
    });
  }
  const byProject = new Map();
  for (const path of plan.tests) {
    const project = PROJECT.exec(path)[1];
    const group = byProject.get(project) ?? { whole: false, files: [], folders: [] };
    if (path === project) group.whole = true;
    else if (/\.spec\.tsx?$/.test(path)) group.files.push(path);
    else group.folders.push(path);
    byProject.set(project, group);
  }
  for (const [project, group] of byProject) {
    const config = ['cts', 'ts', 'js', 'mjs'].map((extension) => `${project}/jest.config.${extension}`).find(exists);
    if (config === undefined) {
      throw new Error(`${project} has no jest config, so its tests cannot run`);
    }
    const jest = [process.execPath, 'node_modules/jest/bin/jest.js', '-c', config, '--ci', '--runInBand', '--watchman=false'];
    if (group.whole) {
      commands.push(
        plan.part === undefined
          ? { name: `test ${project}`, argv: jest }
          : { name: `test ${project} (part ${plan.part.index} of ${plan.part.of})`, argv: [...jest, `--shard=${plan.part.index}/${plan.part.of}`] },
      );
      continue;
    }
    if (later) {
      continue;
    }
    if (group.files.length > 0) {
      commands.push({ name: `test ${project} (${group.files.length} files)`, argv: [...jest, '--runTestsByPath', ...group.files] });
    }
    for (const folder of group.folders) {
      commands.push({ name: `test ${folder}`, argv: [...jest, `${folder}/`] });
    }
  }
  return commands;
}

function run(command, deadline) {
  return new Promise((resolve) => {
    const child = spawn(command.argv[0], command.argv.slice(1), { stdio: 'inherit', env: { ...process.env, CI: 'true', FORCE_COLOR: '0' } });
    const timer = setTimeout(() => {
      console.log(`${command.name} was stopped: the check ran out of time.`);
      child.kill('SIGKILL');
    }, Math.max(1_000, deadline - Date.now()));
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(1);
    });
  });
}

function couldNotRun(reason) {
  console.log(`::could-not-run ${reason}`);
  process.exit(COULD_NOT_RUN_EXIT);
}

async function main() {
  let commands;
  try {
    if (!existsSync(LOCK_DIGEST) || !existsSync('package-lock.json')) {
      couldNotRun('this is not the check image, or the commit has no package-lock.json');
    }
    const built = readFileSync(LOCK_DIGEST, 'utf8').trim().split(/\s+/)[0];
    const checked = createHash('sha256').update(readFileSync('package-lock.json')).digest('hex');
    if (built !== checked) {
      couldNotRun('dependencies changed; the check image must be rebuilt');
    }
    commands = commandsFor(planOf(process.argv[2] ?? ''), existsSync);
  } catch (error) {
    couldNotRun(error instanceof Error ? error.message : 'the plan could not be read');
  }
  // The engine's compiled addon is built into the image, not kept in git.
  if (existsSync(NATIVE_ENGINE) && existsSync('packages/core-native/git-engine') && !existsSync(NATIVE_ENGINE_HOME)) {
    copyFileSync(NATIVE_ENGINE, NATIVE_ENGINE_HOME);
  }
  const deadline = Date.now() + DEADLINE_MS;
  for (const command of commands) {
    console.log(`\n--- ${command.name}`);
    const code = await run(command, deadline);
    console.log(`::step ${code} ${command.name}`);
    if (code !== 0) {
      process.exit(1);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main();
}
