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
  const limiter = c.env.API_RATE_LIMIT;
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
const SIGN_IN_WINDOW_MS = 60_000;

/** The sign-in routes that are counted. Each has its own counter, so one GitHub sign-in (a start and an exchange) costs one of each. */
export type SignInRoute = 'passkey-verify' | 'github-start' | 'github-exchange';

/**
 * The tighter limit on sign-in attempts: ten a minute for each client address on each sign-in route. It is counted
 * before anything single-use (a passkey challenge, a GitHub state) is spent, and before apps/api is asked.
 *
 * The counter is the atomic one account recovery uses (see GatewayKvEntry). Its name holds only the route and the
 * client address, and a caller chooses neither.
 *
 * A request from the address every Worker subrequest shares is not counted here, because that would be one allowance
 * for everybody behind it. Neither is a request with no address at all, which on Cloudflare is only a web Worker call
 * that named none. Both are still held by the general limit above, each in its own bucket. The web Worker does not
 * arrive from the shared address: it comes through its binding, with the browser's address.
 *
 * Returns a 429 response with `Retry-After` when the client is over the limit, and undefined otherwise.
 */
export async function limitSignIn(c: Context<AppEnv>, route: SignInRoute): Promise<Response | undefined> {
  const client = clientAddress(c);
  if (client.shared || client.address === NO_ADDRESS) return undefined;
  const counter = c.env.KV_ENTRIES.getByName(`gateway:sign-in:${route}:${client.address}`);
  const attempts = await counter.increment(1, SIGN_IN_WINDOW_MS);
  if (attempts <= SIGN_IN_ATTEMPTS_PER_MINUTE) return undefined;

  const remainingMs = await counter.remainingMs();
  const retryAfter = Math.min(SIGN_IN_WINDOW_MS / 1000, Math.max(1, Math.ceil(remainingMs / 1000)));
  const message = 'Too many sign-in attempts. Wait a minute and try again.';
  return c.json({ error: { code: 'RATE_LIMITED', message }, detail: message }, 429, {
    'retry-after': String(retryAfter),
    'cache-control': 'no-store',
  });
}
