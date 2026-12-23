import { EGRESS_CLOSED_HEADER, type SandboxInstall } from '@galelight/adapter-cloudflare';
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
/** The programs an install may run. */
const INSTALL_PROGRAMS: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'python3']);

const MAX_URLS = 2_500;
const MAX_URL_CHARS = 2_048;
/** All the URLs together. They are kept in the Durable Object, whose values stop at 2 MB. */
const MAX_URLS_CHARS = 1_048_576;
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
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

/** The closed network. Its mark is what the probe looks for, so no other answer carries it. */
export function denyEgress(): Response {
  return new Response('the network is closed', { status: 403, headers: { [EGRESS_CLOSED_HEADER]: 'closed' } });
}

/** The install's handler: a listed URL is fetched afresh with only its `accept` header, and no redirect is followed. */
export async function lockfileEgress(request: Request, _env: unknown, context: { params?: unknown }): Promise<Response> {
  const rules = context.params as EgressRules | undefined;
  if (rules === undefined || !allowed(request, rules)) return refused('not listed in the lockfile');

  const accept = request.headers.get('accept');
  const response = await fetch(new Request(request.url, { headers: accept === null ? {} : { accept }, redirect: 'manual' }));
  if (response.status >= 300 && response.status < 400) return discard(response, 'redirects are not followed');
  if (Number(response.headers.get('content-length') ?? 0) > MAX_DOWNLOAD_BYTES) return discard(response, 'the download is too large');

  const headers = new Headers(response.headers);
  headers.delete(EGRESS_CLOSED_HEADER);
  return new Response(response.body?.pipeThrough(capped(MAX_DOWNLOAD_BYTES)) ?? null, { status: response.status, headers });
}

function refused(why: string): Response {
  return new Response(why, { status: 403 });
}

async function discard(response: Response, why: string): Promise<Response> {
  await response.body?.cancel();
  return refused(why);
}

/** Breaks a body that runs past `limit`, whatever its headers said. */
function capped(limit: number): TransformStream<Uint8Array, Uint8Array> {
  let total = 0;
  return new TransformStream({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > limit) controller.error(new Error('the download is too large'));
      else controller.enqueue(chunk);
    },
  });
}

/** The `install` of an exec request, every field checked before a container is started. Absent means none. */
export function installOf(value: unknown): SandboxInstall | undefined {
  if (value === undefined) return undefined;
  const body = objectBody(value, 'install');
  return {
    command: installArgv(body['command'], 'install.command'),
    ...(body['rebuild'] === undefined ? {} : { rebuild: installArgv(body['rebuild'], 'install.rebuild') }),
    urls: urlsOf(body['urls']),
    prefixes: prefixesOf(body['prefixes']),
    timeoutMs: intField(body['timeoutMs'], 'install.timeoutMs', MIN_INSTALL_MS, MAX_INSTALL_MS),
  };
}

function installArgv(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ARGV) {
    throw invalid(`${label} must be an array of 1 to ${MAX_ARGV} strings`);
  }
  const argv = value.map((arg: unknown) => stringField(arg, `${label} entry`, MAX_ARG_CHARS, 0));
  if (!INSTALL_PROGRAMS.has(argv[0] ?? '')) throw invalid(`${label} must run npm, pnpm, yarn or python3`);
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
