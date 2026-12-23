import { getDomain, parse } from 'tldts';
import type { GatewayEnv } from '../env';

/**
 * The only way single sign-on reaches a URL a customer gave: the issuer, and whatever its metadata names.
 *
 * https on the default port, no user and password, a public name that is not ours, no redirect followed, and a bounded
 * time and size. A Worker cannot see which address a name resolves to. Cloudflare refuses a global `fetch()` whose
 * name resolves to a private, loopback or link-local address:
 * https://developers.cloudflare.com/workers/runtime-apis/fetch/#outbound-fetch-ip-protections
 */

export type SsoUrlCode = 'url_not_allowed' | 'redirected' | 'too_large' | 'timeout' | 'unreachable';

/** The message is the code and nothing else: a URL can carry what must not be logged. */
export class SsoUrlError extends Error {
  constructor(readonly code: SsoUrlCode) {
    super(code);
    this.name = 'SsoUrlError';
  }
}

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 256 * 1024;
/** Labels and a top level that is not a number, so no IP address and no single label passes. */
const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const INTERNAL_SUFFIXES = ['localhost', 'local', 'internal', 'home.arpa'];

const within = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

export function publicHttpsUrl(raw: string, ownHosts: readonly string[]): URL {
  const refused = new SsoUrlError('url_not_allowed');
  if (!URL.canParse(raw)) throw refused;
  // The parser lower-cases the name and writes every spelling of an IPv4 address in dotted form.
  const url = new URL(raw);
  const host = url.hostname.replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') throw refused;
  if (!HOSTNAME.test(host) || INTERNAL_SUFFIXES.some((suffix) => within(host, suffix))) throw refused;
  // A name under no registered top level (`.lan`, `.corp`) only means something inside somebody's network.
  if (parse(host).isIcann !== true) throw refused;
  for (const own of ownHosts) {
    const name = own.toLowerCase().replace(/\.$/, '');
    // With private suffixes counted, a workers.dev name belongs to its account's subdomain and not to all of workers.dev.
    if (within(host, getDomain(name, { allowPrivateDomains: true }) ?? name)) throw refused;
  }
  url.hostname = host;
  return url;
}

type OwnOrigins = Pick<
  GatewayEnv,
  'PUBLIC_APP_URL' | 'CLOUDFLARE_GATEWAY_URL' | 'PREVIEW_PUBLIC_ORIGIN' | 'SCREENSHOT_WORKER_URL' | 'WORKERS_DEV_SUBDOMAIN'
>;

/**
 * The hosts that are ours, which no customer URL may name, or name a neighbour of: the request's own, every configured
 * origin and our workers.dev account subdomain. While that subdomain is not known from any of them, all of workers.dev
 * is taken to be ours.
 */
export function ownHosts(env: OwnOrigins, requestUrl: string): string[] {
  const urls = [requestUrl, env.PUBLIC_APP_URL, env.CLOUDFLARE_GATEWAY_URL, env.PREVIEW_PUBLIC_ORIGIN, env.SCREENSHOT_WORKER_URL];
  const hosts = urls.flatMap((url) => (url !== undefined && URL.canParse(url) ? [new URL(url).hostname] : []));
  const subdomain = env.WORKERS_DEV_SUBDOMAIN?.trim().toLowerCase();
  if (subdomain) hosts.push(`${subdomain}.workers.dev`);
  if (!hosts.some((host) => host.endsWith('.workers.dev'))) hosts.push('workers.dev');
  return hosts;
}

const made = new WeakMap<typeof fetch, readonly string[]>();

/** The own hosts of a fetch that `publicFetch` made, or undefined for any other fetch. */
export function ownHostsOf(fetchImpl: typeof fetch): readonly string[] | undefined {
  return made.get(fetchImpl);
}

export function publicFetch(own: readonly string[], base: typeof fetch = fetch): typeof fetch {
  const safe = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // A Request carries its own redirect and other settings, so only a URL is taken.
    if (input instanceof Request) throw new SsoUrlError('url_not_allowed');
    const url = publicHttpsUrl(String(input), own);

    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), TIMEOUT_MS);
    const expired = new Promise<never>((_, reject) =>
      deadline.signal.addEventListener('abort', () => reject(new SsoUrlError('timeout'))),
    );
    /** Waits no longer than the deadline, whether or not what is waited for heeds the signal. */
    const inTime = async <T>(work: Promise<T>): Promise<T> => {
      try {
        return await Promise.race([work, expired]);
      } catch (error) {
        if (error instanceof SsoUrlError) throw error;
        throw new SsoUrlError(deadline.signal.aborted ? 'timeout' : 'unreachable');
      }
    };
    try {
      const signal = init?.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal;
      const response = await inTime(base(url.href, { ...init, redirect: 'manual', signal }));
      // In workerd a manual redirect comes back as the 3xx itself.
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel();
        throw new SsoUrlError('redirected');
      }
      const body = await readBounded(response, inTime);
      const headers = new Headers(response.headers);
      // The body here is already decoded and whole.
      for (const name of ['content-encoding', 'content-length', 'transfer-encoding']) headers.delete(name);
      return new Response(body, { status: response.status, statusText: response.statusText, headers });
    } finally {
      clearTimeout(timer);
    }
  }) as typeof fetch;
  made.set(safe, own);
  return safe;
}

/** The whole body, refused as soon as it passes the limit, so a provider cannot fill the Worker's memory. */
async function readBounded(response: Response, inTime: <T>(work: Promise<T>) => Promise<T>): Promise<Uint8Array | null> {
  if (response.body === null) return null;
  const reader = response.body.getReader();
  try {
    if (Number(response.headers.get('content-length') ?? 0) > MAX_BYTES) throw new SsoUrlError('too_large');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await inTime(reader.read());
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new SsoUrlError('too_large');
      chunks.push(value);
    }
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return body;
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  }
}
