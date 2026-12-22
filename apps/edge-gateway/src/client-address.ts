import type { Context } from 'hono';
import type { AppEnv } from './app-env';

/**
 * Who a signed-out request is counted against: the address of the browser or program that made it.
 *
 * A request from the internet is counted by `cf-connecting-ip`. Cloudflare sets that header at its edge and a caller
 * cannot override it.
 *
 * The web app's requests are made by its Worker, not by the browser, so that header does not name the browser. The
 * web Worker reads the browser's address from its own `cf-connecting-ip` and sends it in `x-gitvise-client-ip`.
 * The gateway believes that header only on a request that arrived through `WebWorkerEntry` (./web-entry.ts). That
 * entrypoint has no address on the internet: only a Worker on this Cloudflare account, bound to it by name in its
 * Wrangler config, can call it. No secret is involved. On every other request the header is ignored, whatever it says.
 */
export const CLIENT_ADDRESS_HEADER = 'x-gitvise-client-ip';

/**
 * The header the gateway tells apps/api the client address in, on a request it forwards. apps/api keeps its own
 * limits on some routes, and every request it gets comes from this gateway, so without this it could only count
 * all its signed-out callers as one. The gateway removes whatever a caller sent under this name and sets its own
 * answer (see `forwardedClientAddress`). It is a different name from CLIENT_ADDRESS_HEADER so that what a caller or
 * the web Worker sent is never what apps/api reads.
 */
export const FORWARDED_CLIENT_ADDRESS_HEADER = 'x-gitvise-client-address';

/**
 * The address Cloudflare reports for a request one Worker makes to another zone's Worker over the internet. It is
 * the same for every such request, from anybody's Worker, so it names no client.
 */
export const WORKER_SUBREQUEST_ADDRESS = '2a06:98c0:3600::103';

/** An IPv4 or IPv6 address, loosely. It keeps anything else out of a counter's name. */
const ADDRESS_PATTERN = /^[0-9A-Fa-f:.]{2,45}$/;

/** Requests that arrived through `WebWorkerEntry`. A request object cannot be put here by anything a caller sends. */
const fromWebWorker = new WeakSet<Request>();

/** Marks a request as made by the web Worker over its service binding. Only ./web-entry.ts calls this. */
export function markFromWebWorker(request: Request): void {
  fromWebWorker.add(request);
}

export interface ClientAddress {
  /** The address to count against, or `unknown` when there is none. */
  readonly address: string;
  /**
   * True when the address is one many unrelated callers share: Cloudflare's address for Worker subrequests, on a
   * request that did not come through the web Worker's binding. A per-client limit on it would be one limit for all.
   */
  readonly shared: boolean;
}

/** The address of a request that has none. On Cloudflare every request from the internet has one. */
export const NO_ADDRESS = 'unknown';

export function clientAddress(c: Context<AppEnv>): ClientAddress {
  if (fromWebWorker.has(c.req.raw)) {
    const sent = c.req.header(CLIENT_ADDRESS_HEADER) ?? '';
    return { address: ADDRESS_PATTERN.test(sent) ? sent : NO_ADDRESS, shared: false };
  }
  const address = c.req.header('cf-connecting-ip') ?? NO_ADDRESS;
  return { address, shared: address === WORKER_SUBREQUEST_ADDRESS };
}

/**
 * The address to tell apps/api, or undefined when there is none that names one client: the address every Worker
 * subrequest shares, or no address at all. apps/api does not count such a request per client, and it is still held
 * by the gateway's general limit.
 */
export function forwardedClientAddress(c: Context<AppEnv>): string | undefined {
  const client = clientAddress(c);
  if (client.shared || client.address === NO_ADDRESS || !ADDRESS_PATTERN.test(client.address)) return undefined;
  return client.address;
}
