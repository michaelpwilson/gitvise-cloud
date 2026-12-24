import { Hono, type Context } from 'hono';
import { apiContainer } from '../api-container';
import type { AppEnv } from '../app-env';
import { isAlive } from '../auth/being-deleted';
import { homeOrg } from '../auth/current-org';
import { sessionSecret, startSession } from '../auth/session-issue';
import { signedInternalHeaders } from '../internal/outbound';
import { limitForwardedRequest, limitSignIn, type SignInRoute } from '../rate-limit';

/** The apps/api routes that check a sign-in for this gateway. They must match `gateway-sign-in.controller.ts` there. */
export const PASSKEY_VERIFY_PATH = '/internal/auth/passkey/verify';
export const GITHUB_EXCHANGE_PATH = '/internal/auth/github/exchange';

const CONTAINER_ORIGIN = 'http://api-container';
const CONTAINER_TIMEOUT_MS = 20_000;
/** A WebAuthn assertion is a few hundred bytes of base64url. This bounds what is parsed and sent on. */
const MAX_BODY_BYTES = 16 * 1024;

/**
 * Passkey and GitHub sign-in for hosted accounts. The session is this gateway's, as for an emailed code: the same
 * `sessions` row and the same `gv_session` cookie, set by `startSession`.
 *
 * The gateway cannot check a passkey or talk to GitHub itself. apps/api can, but on the hosted runtime it issues no
 * sessions. So each route asks apps/api, on a route that only this gateway's `gitvise-internal-v1` signature opens,
 * which account the caller proved, and then starts a session for that account. The account id is read only from the
 * reply to the gateway's own call to its container. Nothing a caller sends can name an account, and the public
 * catch-all never forwards a caller to `/internal`.
 *
 * `POST /passkey/verify` takes the browser's assertion. The challenge came from apps/api's public
 * `POST /api/v1/auth/assertion/options` and is spent by the check, so an assertion works once.
 *
 * `POST /github/exchange` takes the `code` and `state` GitHub sent back. The web app's callback calls it, server to
 * server over its service binding, with the browser's address (see ../client-address.ts), and passes the cookie on
 * to the browser. apps/api spends the single-use state, exchanges the code and
 * matches GitHub's verified primary email to an account. GitHub never creates an account.
 *
 * No assertion, code, state or email is written to a log.
 */
export const hostedSignInRoutes = new Hono<AppEnv>();

hostedSignInRoutes.post('/passkey/verify', async (c) => {
  const input = await signInInput(c, 'passkey-verify');
  if (input instanceof Response) return input;
  const { secret, body } = input;
  if (typeof body['response'] !== 'object' || body['response'] === null || Array.isArray(body['response'])) {
    return refuse(c, 400, 'INVALID_REQUEST', 'The passkey response was not valid.');
  }
  if (body['username'] !== undefined && typeof body['username'] !== 'string') {
    return refuse(c, 400, 'INVALID_REQUEST', 'The passkey response was not valid.');
  }

  const reply = await askContainer(c, PASSKEY_VERIFY_PATH, {
    ...(body['username'] === undefined ? {} : { username: body['username'] }),
    response: body['response'],
  });
  if (reply instanceof Response) return reply;
  if (reply.status !== 200) return refuse(c, 401, 'INVALID_CREDENTIALS', PASSKEY_REFUSED);

  const user = await signInAccount(c, reply.body['userId']);
  if (user === undefined) return refuse(c, 401, 'INVALID_CREDENTIALS', PASSKEY_REFUSED);

  const home = await homeOrg(c.env.D1, user);
  if (!(await startSession(c, secret, { userId: user.id, ...home }, true))) return refuse(c, 401, 'INVALID_CREDENTIALS', PASSKEY_REFUSED);
  c.header('cache-control', 'no-store');
  return c.json({ orgId: home.orgId, userId: user.id, role: home.role });
});

hostedSignInRoutes.post('/github/exchange', async (c) => {
  const input = await signInInput(c, 'github-exchange');
  if (input instanceof Response) return input;
  const { secret, body } = input;
  const { code, state } = body;
  // The same bounds apps/api puts on them (`githubExchangeSchema`).
  if (typeof code !== 'string' || code.length < 1 || code.length > 512 || typeof state !== 'string' || state.length < 16 || state.length > 256) {
    return refuse(c, 400, 'INVALID_REQUEST', GITHUB_REFUSED);
  }

  const reply = await askContainer(c, GITHUB_EXCHANGE_PATH, { code, state });
  if (reply instanceof Response) return reply;
  if (reply.status === 503) return refuse(c, 503, 'UNCONFIGURED', 'GitHub sign-in is not configured on this server.');
  if (reply.status !== 200) {
    return refuse(c, 401, 'INVALID_CREDENTIALS', GITHUB_REFUSED, API_REASONS.find((reason) => reason === reply.body['reason']));
  }

  const user = await signInAccount(c, reply.body['userId']);
  if (user === undefined) return refuse(c, 401, 'INVALID_CREDENTIALS', GITHUB_REFUSED);
  // GitHub vouches for the email, not for who made the Galelight account. An account whose own email was never
  // confirmed could have been made by anyone who typed that address, so GitHub's word does not open it.
  if (user.email_verified_at === null) return refuse(c, 401, 'INVALID_CREDENTIALS', GITHUB_REFUSED, 'unconfirmed');

  const started = await startSession(c, secret, { userId: user.id, ...(await homeOrg(c.env.D1, user)) }, true);
  if (!started) return refuse(c, 401, 'INVALID_CREDENTIALS', GITHUB_REFUSED);
  c.header('cache-control', 'no-store');
  return c.json({ callbackUrl: sameSitePath(reply.body['callbackUrl']) });
});

const PASSKEY_REFUSED = 'That passkey was not accepted. Try again, or sign in another way.';
const GITHUB_REFUSED = 'GitHub sign-in did not finish. Try again, or sign in another way.';

/** Why apps/api may say it refused a GitHub sign-in. Anything else it says stays here. */
const API_REASONS = ['expired', 'no_account', 'no_email', 'unreachable'] as const;
type GithubReason = (typeof API_REASONS)[number] | 'unconfirmed';

type Refusal = 400 | 401 | 415 | 502 | 503;

interface SignInAccount {
  readonly id: string;
  readonly org_id: string;
  readonly role: string;
  readonly email_verified_at: number | null;
}

/**
 * Everything that can be refused before apps/api is asked: the session key, the content type, the rate limits (the
 * general one, then ten attempts a minute for each client address on this route) and the body. A passkey challenge and a GitHub state are both single-use, so nothing is spent on a request the gateway
 * could not finish.
 */
async function signInInput(
  c: Context<AppEnv>,
  route: SignInRoute,
): Promise<{ secret: string; body: Record<string, unknown> } | Response> {
  const secret = sessionSecret(c);
  if (secret === undefined) return refuse(c, 503, 'UNCONFIGURED', 'SESSION_SECRET is not set');
  if ((c.env.INTERNAL_GATEWAY_SECRET ?? '') === '') return refuse(c, 503, 'UNCONFIGURED', 'INTERNAL_GATEWAY_SECRET is not set');
  if (c.env.GitViseApiContainer === undefined) return refuse(c, 503, 'UNCONFIGURED', 'the apps/api container is not bound');
  // A cross-site form cannot send JSON, so another site's page cannot sign a visitor in to an account of its choosing.
  if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
    return refuse(c, 415, 'UNSUPPORTED_MEDIA_TYPE', 'this request must be JSON');
  }
  const limited = (await limitForwardedRequest(c, undefined)) ?? (await limitSignIn(c, route));
  if (limited !== undefined) return limited;

  const bytes = new Uint8Array(await c.req.raw.arrayBuffer().catch(() => new ArrayBuffer(0)));
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_BODY_BYTES) {
    return refuse(c, 400, 'INVALID_REQUEST', 'The request was not valid.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return refuse(c, 400, 'INVALID_REQUEST', 'The request was not valid.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return refuse(c, 400, 'INVALID_REQUEST', 'The request was not valid.');
  }
  return { secret, body: parsed as Record<string, unknown> };
}

/**
 * One signed call to the apps/api container. Resolves to the status and the JSON object it answered with. A reply
 * the gateway cannot act on (a server error, a timeout, a body that is not a JSON object) is a 502 for the caller.
 * Only the status is logged.
 */
async function askContainer(
  c: Context<AppEnv>,
  path: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> } | Response> {
  const body = new TextEncoder().encode(JSON.stringify(payload));
  const headers = await signedInternalHeaders(c.env.INTERNAL_GATEWAY_SECRET ?? '', 'POST', path, body);
  const request = new Request(`${CONTAINER_ORIGIN}${path}`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body,
  });
  let response: Response;
  try {
    const container = apiContainer(c.env);
    response = await c.get('timer').time('upstream', () => withTimeout(container.fetch(request), CONTAINER_TIMEOUT_MS));
  } catch {
    console.error(JSON.stringify({ event: 'hosted_sign_in.unreachable', path }));
    return refuse(c, 502, 'UPSTREAM_FAILURE', 'Sign-in is not available right now. Try again shortly.');
  }
  const parsed: unknown = await response.json().catch(() => null);
  const unreadable = typeof parsed !== 'object' || parsed === null || Array.isArray(parsed);
  // 503 is apps/api saying a sign-in method is not configured, which the caller is told. Any other 5xx is a failure.
  if ((response.status >= 500 && response.status !== 503) || unreadable) {
    console.error(JSON.stringify({ event: 'hosted_sign_in.failed', path, status: response.status }));
    return refuse(c, 502, 'UPSTREAM_FAILURE', 'Sign-in is not available right now. Try again shortly.');
  }
  return { status: response.status, body: parsed as Record<string, unknown> };
}

/**
 * The account a session may be started for: a person, in an organisation. The same row an emailed code signs in.
 * Undefined for an id that is not text, names no one, names an agent account, or names an account with no organisation.
 */
async function signInAccount(c: Context<AppEnv>, userId: unknown): Promise<SignInAccount | undefined> {
  if (typeof userId !== 'string' || userId === '') return undefined;
  const row = await c.env.D1.prepare(`SELECT id, org_id, role, email_verified_at FROM users WHERE id = ?1 AND is_bot = 0 AND ${isAlive('?1')}`)
    .bind(userId)
    .first<{ id: string; org_id: string | null; role: string; email_verified_at: number | null }>();
  if (row === null || row.org_id === null) return undefined;
  return { id: row.id, org_id: row.org_id, role: row.role, email_verified_at: row.email_verified_at };
}

/**
 * A return path on this site, or `/`. apps/api stored it at the start of the sign-in and the web app checks it once
 * more before it redirects. This keeps the gateway from ever handing on an address on another site.
 */
export function sameSitePath(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) return '/';
  if (!value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f]/.test(value)) return '/';
  return value;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

/**
 * A refusal in the gateway's shape, with the `detail` field the web app's auth pages read their message from. `reason`
 * is what the sign-in page picks its sentence by: one of a fixed list, never an address or other text.
 */
function refuse(c: Context<AppEnv>, status: Refusal, code: string, message: string, reason?: GithubReason): Response {
  c.header('cache-control', 'no-store');
  return c.json({ error: { code, message }, detail: message, ...(reason === undefined ? {} : { reason }) }, status);
}
