import type { Context } from 'hono';
import type { AppEnv } from './app-env';
import type { Principal } from './auth/types';
import { clientAddress, NO_ADDRESS } from './client-address';

/**
 * Rate-limits a request the gateway is about to forward to apps/api. A signed-in caller is counted per user. A signed-out
 * caller is counted per client address (see ./client-address.ts). The check runs in the Worker's own location, so it
 * adds no round trip to the container.
 *
 * Returns a 429 response when the caller is over the limit, and undefined when the request may go on.
 */
export async function limitForwardedRequest(
  c: Context<AppEnv>,
  principal: Principal | undefined,
): Promise<Response | undefined> {
  const limiter = principal === undefined ? c.env.API_RATE_LIMIT : (c.env.API_RATE_LIMIT_USER ?? c.env.API_RATE_LIMIT);
  if (limiter === undefined) return undefined;

  const key = principal !== undefined ? `user:${principal.userId}` : `ip:${clientAddress(c).address}`;
  const { success } = await limiter.limit({ key });
  if (success) return undefined;

  return c.json(
    { error: { code: 'RATE_LIMITED', message: 'too many requests. Wait a minute and try again.' } },
    429,
    { 'retry-after': '60' },
  );
}

/** Sign-in attempts one client address may make on one sign-in route in a window. */
export const SIGN_IN_ATTEMPTS_PER_MINUTE = 10;
const SSO_ATTEMPTS_PER_MINUTE = 60;
const SIGN_IN_WINDOW_MS = 60_000;

/** The sign-in routes that are counted. Each has its own counter, so one GitHub sign-in (a start and an exchange) costs one of each. */
export type SignInRoute = 'email-code-verify' | 'passkey-verify' | 'github-start' | 'github-exchange' | 'sso-start' | 'sso-callback';

/**
 * The tighter limit on sign-in attempts: ten a minute for each client address on each sign-in route (60 for single
 * sign-on, which an office behind one address shares and which has nothing to guess here). It is counted
 * before anything single-use (a passkey challenge, a GitHub state) is spent, before a code is compared, and before
 * apps/api is asked.
 *
 * Returns a 429 response with `Retry-After` when the client is over the limit, and undefined otherwise.
 */
export function limitSignIn(c: Context<AppEnv>, route: SignInRoute): Promise<Response | undefined> {
  return limitPerClient(c, {
    name: `sign-in:${route}`,
    // A whole office can be behind one address, and single sign-on has no secret here to guess.
    max: route === 'sso-start' || route === 'sso-callback' ? SSO_ATTEMPTS_PER_MINUTE : SIGN_IN_ATTEMPTS_PER_MINUTE,
    windowMs: SIGN_IN_WINDOW_MS,
    message: 'Too many sign-in attempts. Wait a minute and try again.',
  });
}

export interface ClientLimit {
  /** Names the counter, with the client address. A caller chooses neither. */
  readonly name: string;
  /** Requests one client address may make in a window. */
  readonly max: number;
  readonly windowMs: number;
  readonly message: string;
}

/**
 * Counts a request against its client address (see ./client-address.ts), in a window that starts at the client's
 * first request and is not moved by later ones.
 *
 * The counter is the atomic one sign-up uses for each address (see GatewayKvEntry).
 *
 * A request from the address every Worker subrequest shares is not counted here, because that would be one allowance
 * for everybody behind it. Neither is a request with no address at all, which on Cloudflare is only a web Worker call
 * that named none. The web Worker does not arrive from the shared address: it comes through its binding, with the
 * browser's address.
 *
 * Returns a 429 response with `Retry-After` when the client is over the limit, and undefined otherwise.
 */
export async function limitPerClient(c: Context<AppEnv>, limit: ClientLimit): Promise<Response | undefined> {
  const client = clientAddress(c);
  if (client.shared || client.address === NO_ADDRESS) return undefined;
  const counter = c.env.KV_ENTRIES.getByName(`gateway:${limit.name}:${client.address}`);
  const attempts = await counter.increment(1, limit.windowMs);
  if (attempts <= limit.max) return undefined;
  return tooManyRequests(c, limit.message, Math.min(limit.windowMs, await counter.remainingMs()));
}

/** A 429 in the gateway's shape, with the `detail` field the web app's auth pages read. `Retry-After` is at least one second. */
export function tooManyRequests(c: Context<AppEnv>, message: string, retryAfterMs: number): Response {
  return c.json({ error: { code: 'RATE_LIMITED', message }, detail: message }, 429, {
    'retry-after': String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
    'cache-control': 'no-store',
  });
}
