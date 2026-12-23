/**
 * What the test sandbox runs while its network is open, and to prove it closed. It imports nothing, so
 * `apps/edge-gateway/scripts/install-argv.test.mjs` can load it and run it for real with node and npm.
 */

/** Where the platform puts the CA its TLS egress proxy signs with. */
export const EGRESS_CA_FILE = '/etc/cloudflare/certs/cloudflare-containers-ca.crt';

/** Set, with the value `closed`, on the refusal of the handler that denies everything, and on nothing else. */
export const EGRESS_CLOSED_HEADER = 'x-gitvise-egress';

/** Carries the nonce of one close, so the deny handler can say it was reached after it. */
export const PROBE_HEADER = 'x-gitvise-probe';

/** The proxy's CA, and node's headers for native add-ons. */
export const INSTALL_ENV = {
  NODE_EXTRA_CA_CERTS: EGRESS_CA_FILE,
  PIP_CERT: EGRESS_CA_FILE,
  npm_config_nodedir: '/usr/local',
} as const;

/** The most argv an install command may have, so that what is wrapped around it stays within the agent's 64. */
export const MAX_INSTALL_ARGS = 40;

/** Neither file exists. */
const NO_GLOBAL_CONFIG = '/nonexistent/npmrc';

/**
 * The whole environment of the install command. Nothing from the workflow is in it: its `PATH` alone would choose
 * which `npm` runs. The last three stop yarn and pnpm running a copy of themselves that the project names, and keep
 * npm's global config away from the project.
 */
const CLEAN_ENV: Readonly<Record<string, string>> = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/home/node',
  ...INSTALL_ENV,
  YARN_IGNORE_PATH: '1',
  npm_config_manage_package_manager_versions: 'false',
  // With the flag below, and not instead of it: npm lets a project's `globalconfig=` beat either one on its own.
  npm_config_globalconfig: NO_GLOBAL_CONFIG,
};

/**
 * A repository's `.npmrc` is read by `npm ci`, and can name programs for npm to run and another registry. A command
 * line option wins over it.
 */
const NPM_SETTINGS: readonly string[] = [
  '--ignore-scripts=true',
  '--audit=false',
  '--fund=false',
  '--update-notifier=false',
  '--userconfig=/dev/null',
  `--globalconfig=${NO_GLOBAL_CONFIG}`,
  '--registry=https://registry.npmjs.org/',
  '--replace-registry-host=never',
  '--git=/bin/false',
  '--shell=/bin/sh',
  '--script-shell=/bin/sh',
  '--node-options=',
  '--proxy=null',
  '--https-proxy=null',
];

/**
 * The other managers' `install.command`, each exactly this. It names the manager and nothing more: what runs is the
 * image's `container/install.mjs`, which downloads outside the repository and installs offline after the close.
 */
export const DOWNLOAD_COMMANDS = {
  pnpm: ['pnpm', 'fetch'],
  yarn: ['yarn', 'install', '--frozen-lockfile'],
  pip: ['pip', 'download'],
} as const;

export type StagedManager = keyof typeof DOWNLOAD_COMMANDS;

const INSTALL_SCRIPT = ['/usr/local/bin/node', '/opt/gitvise/install.mjs'];

/** The manager `command` names, when it is one of the fixed ones. npm's commands are not. */
export function stagedManager(command: readonly string[]): StagedManager | undefined {
  const names = Object.keys(DOWNLOAD_COMMANDS) as StagedManager[];
  return names.find((name) => {
    const fixed: readonly string[] = DOWNLOAD_COMMANDS[name];
    return fixed.length === command.length && fixed.every((arg, index) => command[index] === arg);
  });
}

/** The install command as it runs, with the network open. */
export function installArgv(command: readonly string[]): string[] {
  const env = Object.entries(CLEAN_ENV).map(([name, value]) => `${name}=${value}`);
  const manager = stagedManager(command);
  const run = manager === undefined ? [...command, ...(command[0] === 'npm' ? NPM_SETTINGS : [])] : [...INSTALL_SCRIPT, 'fetch', manager];
  return ['/usr/bin/env', '-i', ...env, ...run];
}

/** The second half of such an install, run once the network is closed: from what was downloaded, scripts and all. */
export function offlineArgv(manager: StagedManager): string[] {
  return [...INSTALL_SCRIPT, 'install', manager];
}

/**
 * Exits 0 only when a listed URL is answered by the deny handler. A 403 alone is not enough: the registry can send one
 * through a proxy that is still open.
 */
export const CLOSED_PROBE =
  `fetch(process.argv[1],{headers:{'${PROBE_HEADER}':process.argv[2]},redirect:'manual',signal:AbortSignal.timeout(10000)})` +
  `.then((r)=>process.exit(r.status===403&&r.headers.get('${EGRESS_CLOSED_HEADER}')==='closed'?0:1),()=>process.exit(1))`;

/**
 * The probe's argv. `env -i` and the absolute path keep the run's own environment away from it: a `PATH`, a proxy
 * variable, or a certificate from the workflow cannot answer in the platform's place.
 */
export function probeArgv(url: string, nonce: string): string[] {
  return ['/usr/bin/env', '-i', `NODE_EXTRA_CA_CERTS=${EGRESS_CA_FILE}`, '/usr/local/bin/node', '-e', CLOSED_PROBE, url, nonce];
}
