import {
  EGRESS_CLOSED_HEADER,
  MAX_INSTALL_ARGS,
  PROBE_HEADER,
  stagedManager,
  type GitViseSandbox,
  type SandboxInstall,
} from '@galelight/adapter-cloudflare';
import { intField, invalid, objectBody, stringField } from '../internal/validate';

/**
 * The one way out of a test sandbox. A dependency install may GET the URLs its lockfile lists, from the public
 * registries, and nothing else. Every limit here is applied in this Worker, never in the container.
 */

const REGISTRY_HOSTS: ReadonlySet<string> = new Set([
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
]);
/** Python's files are not listed by name in a requirements file, so this one directory is allowed whole. */
const PYTHON_FILES_PREFIX = 'https://files.pythonhosted.org/packages/';
/**
 * `npm ci` here, with its flags below. pnpm, yarn and pip are not given a command line at all: their `install.command`
 * is one fixed list that names them (`DOWNLOAD_COMMANDS`), and the image's `container/install.mjs` runs them.
 */
const DOWNLOAD_PROGRAMS: ReadonlySet<string> = new Set(['npm']);
/** The programs that may run install scripts, after the close. */
const REBUILD_PROGRAMS: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'python3']);

/**
 * `npm ci` and nothing else: `npm run` and `npm install` run or choose code from the project. After it, only these
 * flags. `installArgv` adds its settings after them, and an argument can undo that: after `--` npm reads them as words,
 * and a flag that takes a value (`--registry`) takes the next one, which would turn install scripts back on.
 */
const DOWNLOAD_FLAG =
  /^--(ignore-scripts|no-audit|no-fund|no-update-notifier|no-optional|legacy-peer-deps|strict-peer-deps|omit=(dev|optional|peer)|include=(dev|optional|peer|prod))$/;

/** Large projects list a few thousand packages. The total length below is what bounds the memory and the storage. */
const MAX_URLS = 10_000;
const MAX_URL_CHARS = 2_048;
/** All the URLs together. They are kept in the Durable Object, whose values stop at 2 MB. */
const MAX_URLS_CHARS = 1_048_576;
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
/**
 * One install's downloads together, and its fetches. There is no limit per URL: npm asks for a tarball once for every
 * place the package is installed.
 */
const MAX_INSTALL_BYTES = 1024 * 1024 * 1024;
const MAX_FETCHES = 20_000;
/** Where the handlers put the URL, for the sandbox's object to fetch. */
export const URL_HEADER = 'x-gitvise-url';
const MAX_INSTALL_MS = 300_000;
const MIN_INSTALL_MS = 1_000;
const MAX_ARGV = 64;
const MAX_ARG_CHARS = 4_096;

export interface EgressRules {
  readonly urls: readonly string[];
  readonly prefixes: readonly string[];
}

/** A plain HTTPS URL on a registry, written the one way the URL parser writes it: no port, login, query or fragment. */
function onRegistry(url: string): boolean {
  if (url.includes('?') || url.includes('#') || !URL.canParse(url)) return false;
  const parsed = new URL(url);
  return (
    parsed.href === url &&
    parsed.protocol === 'https:' &&
    REGISTRY_HOSTS.has(parsed.hostname) &&
    parsed.port === '' &&
    parsed.username === '' &&
    parsed.password === ''
  );
}

export function allowed(request: Request, rules: EgressRules): boolean {
  const { url, method } = request;
  if (method !== 'GET' || !onRegistry(url)) return false;
  return rules.urls.includes(url) || rules.prefixes.some((prefix) => prefix === PYTHON_FILES_PREFIX && url.startsWith(prefix));
}

/** What the handlers need of the Worker: the namespace of the sandboxes they serve. */
interface EgressEnv {
  readonly TEST_SANDBOXES?: DurableObjectNamespace<GitViseSandbox> | undefined;
}

interface EgressContext {
  readonly containerId: string;
  readonly params?: unknown;
}

/** The library types a handler's env as the empty `Cloudflare.Env`, so it arrives here as unknown. */
function sandboxOf(env: unknown, context: EgressContext): DurableObjectStub<GitViseSandbox> | undefined {
  const namespace = (env as EgressEnv).TEST_SANDBOXES;
  return namespace?.get(namespace.idFromString(context.containerId));
}

/**
 * The closed network. Its mark is what the probe looks for, so no other answer carries it. A request with a probe's
 * nonce is also reported to the sandbox's object: that record is the proof the container cannot forge.
 */
export async function denyEgress(request: Request, env: unknown, context: EgressContext): Promise<Response> {
  const nonce = request.headers.get(PROBE_HEADER);
  if (nonce !== null && nonce.length <= 64 && request.method === 'GET') {
    try {
      // With the URL as it was asked for, scheme included: the object records only the one the probe was given.
      await sandboxOf(env, context)?.fetch('https://sandbox.internal/egress/probed', {
        method: 'PUT',
        headers: { [PROBE_HEADER]: nonce, [URL_HEADER]: request.url },
      });
    } catch (error) {
      // Unrecorded is unproven, and the run stops there.
      console.error(`the probe was not recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return new Response('the network is closed', { status: 403, headers: { [EGRESS_CLOSED_HEADER]: 'closed' } });
}

/**
 * The install's handler. A listed URL is handed to the sandbox's object, which counts and fetches it: nothing the
 * container sent goes on, and the limits are kept in one place outside it.
 */
export async function lockfileEgress(request: Request, env: unknown, context: EgressContext): Promise<Response> {
  const rules = context.params as EgressRules | undefined;
  if (rules === undefined || !allowed(request, rules)) return refused('not listed in the lockfile');
  const sandbox = sandboxOf(env, context);
  if (sandbox === undefined) return refused('there is no sandbox to fetch for');
  return sandbox.fetch('https://sandbox.internal/egress/download', { headers: { [URL_HEADER]: request.url } });
}

/** What one install has asked for and received. */
export class DownloadBudget {
  private fetches = 0;
  private bytes = 0;

  /** Counts a fetch, or refuses it. */
  admit(): boolean {
    if (this.fetches >= MAX_FETCHES || this.bytes >= MAX_INSTALL_BYTES) return false;
    this.fetches += 1;
    return true;
  }

  /** Counts bytes received. False once the install has had too many. */
  spend(bytes: number): boolean {
    this.bytes += bytes;
    return this.bytes <= MAX_INSTALL_BYTES;
  }
}

/** One GET of a listed URL: a fixed `accept`, no redirect followed, and a body cut off where a limit is passed. */
export async function fetchListed(url: string, spend: (bytes: number) => boolean): Promise<Response> {
  const response = await fetch(new Request(url, { headers: { accept: '*/*' }, redirect: 'manual' }));
  if (response.status >= 300 && response.status < 400) return discard(response, 'redirects are not followed');
  if (Number(response.headers.get('content-length') ?? 0) > MAX_DOWNLOAD_BYTES) return discard(response, 'the download is too large', 413);

  const headers = new Headers(response.headers);
  headers.delete(EGRESS_CLOSED_HEADER);
  return new Response(response.body?.pipeThrough(capped(spend)) ?? null, { status: response.status, headers });
}

function refused(why: string, status = 403): Response {
  return new Response(why, { status });
}

async function discard(response: Response, why: string, status = 403): Promise<Response> {
  await response.body?.cancel();
  return refused(why, status);
}

/** Breaks a body that passes the limit of one download, or of the install, whatever its headers said. */
function capped(spend: (bytes: number) => boolean): TransformStream<Uint8Array, Uint8Array> {
  let total = 0;
  return new TransformStream({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > MAX_DOWNLOAD_BYTES || !spend(chunk.byteLength)) controller.error(new Error('the download is too large'));
      else controller.enqueue(chunk);
    },
  });
}

/** The `install` of an exec request, every field checked before a container is started. Absent means none. */
export function installOf(value: unknown): SandboxInstall | undefined {
  if (value === undefined) return undefined;
  const body = objectBody(value, 'install');
  const command = downloadOf(body['command']);
  const manager = stagedManager(command);
  if (manager !== undefined && body['rebuild'] !== undefined) {
    throw invalid('install.rebuild is for npm: the platform installs for the others');
  }
  const prefixes = prefixesOf(body['prefixes']);
  if (manager !== 'pip' && prefixes.length > 0) throw invalid('install.prefixes is for pip');
  return {
    command,
    ...(body['rebuild'] === undefined ? {} : { rebuild: programOf(body['rebuild'], 'install.rebuild', MAX_ARGV, REBUILD_PROGRAMS) }),
    urls: urlsOf(body['urls']),
    prefixes,
    timeoutMs: intField(body['timeoutMs'], 'install.timeoutMs', MIN_INSTALL_MS, MAX_INSTALL_MS),
  };
}

function programOf(value: unknown, label: string, most: number, programs: ReadonlySet<string>): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > most) {
    throw invalid(`${label} must be an array of 1 to ${most} strings`);
  }
  const argv = value.map((arg: unknown) => stringField(arg, `${label} entry`, MAX_ARG_CHARS, 0));
  if (!programs.has(argv[0] ?? '')) throw invalid(`${label} must run ${[...programs].join(', ')}`);
  return argv;
}

function downloadOf(value: unknown): string[] {
  if (Array.isArray(value) && value.every((arg) => typeof arg === 'string') && stagedManager(value) !== undefined) {
    return value;
  }
  const argv = programOf(value, 'install.command', MAX_INSTALL_ARGS, DOWNLOAD_PROGRAMS);
  if (argv[1] !== 'ci' || !argv.slice(2).every((flag) => DOWNLOAD_FLAG.test(flag))) {
    throw invalid('install.command must be npm ci, followed by no flags but the ones that choose what is downloaded');
  }
  return argv;
}

/** At least one, because the probe that proves the network closed asks for the first. */
function urlsOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_URLS) {
    throw invalid(`install.urls must be an array of 1 to ${MAX_URLS} URLs`);
  }
  let total = 0;
  return value.map((entry: unknown) => {
    const url = stringField(entry, 'install.urls entry', MAX_URL_CHARS);
    total += url.length;
    if (total > MAX_URLS_CHARS) throw invalid('install.urls is too long altogether');
    if (!onRegistry(url)) throw invalid('install.urls must hold plain https URLs on the package registries');
    return url;
  });
}

function prefixesOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 1 || value.some((entry) => entry !== PYTHON_FILES_PREFIX)) {
    throw invalid(`install.prefixes may hold only ${PYTHON_FILES_PREFIX}`);
  }
  return value as string[];
}
