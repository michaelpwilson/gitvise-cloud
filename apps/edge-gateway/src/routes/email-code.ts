import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../app-env';
import { confirmAddress } from '../auth/confirm-address';
import { isAlive } from '../auth/being-deleted';
import { homeOrg } from '../auth/current-org';
import { knownDevice } from '../auth/known-device';
import { sessionSecret, startSession } from '../auth/session-issue';
import { pruneSsoRows } from '../auth/sso-prune';
import { hmacHex, randomBytes, randomHex, sha256Hex, timingSafeEqualText } from '../crypto';
import { sendNoAccountEmail, sendSignInCodeEmail } from '../email/transactional';
import { emailValue } from '../http';
import { limitPerClient, limitSignIn, tooManyRequests } from '../rate-limit';
import { fromAddress, mailer } from './signup';

/**
 * Sign-in with a code sent by email. There are no passwords: this is the way in that every account with an email
 * address has.
 *
 * `POST /start` sends an 8-digit code and sets a cookie holding a random id. The code is kept under that id, so it
 * works only in the browser that asked, and another person's request never cancels or replaces it. Only an HMAC of the
 * code is stored, for ten minutes. An address with no account gets the same answer, cookie and work; its email says
 * that no account uses the address.
 *
 * `POST /verify` takes the code. Five tries for each code, and it works once. An account whose address was never
 * confirmed is confirmed by it, after everything made before is removed (see ../auth/confirm-address.ts).
 *
 * No code and no address is written to a log.
 */
export const emailCodeRoutes = new Hono<AppEnv>();

export const EMAIL_CODE_COOKIE = 'gv_email_code';
const COOKIE_ATTRIBUTES = { httpOnly: true, secure: true, sameSite: 'Lax' as const, path: '/api/auth/email' };
export const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
export const EMAIL_CODE_RESEND_MS = 60 * 1000;
export const EMAIL_CODE_TRIES = 5;
const WINDOW_MS = 15 * 60 * 1000;
/** Codes one email address may be sent in 15 minutes, whoever asks, and apart from that each browser it knows. */
export const MAX_CODES_PER_EMAIL = 3;
/** Codes one client address may ask for in 15 minutes, whatever email addresses it names. */
export const MAX_CODES_PER_IP = 10;
const TOO_MANY = 'Too many codes were asked for. Try again in a few minutes.';
const WRONG = 'That code is not right. Check it, or ask for a new one.';
const EXPIRED = 'That code can no longer be used. Ask for a new one.';

interface Held {
  readonly email: string;
  readonly codeHash: string;
  readonly sentAt: number;
}

/** Where the code asked for by the browser holding `id` is kept. Exported for tests, which move its clock. */
export function emailCodeEntry(id: string): string {
  return `gateway:email-code:${id}`;
}

emailCodeRoutes.post('/start', async (c) => {
  const notJson = requireJson(c);
  if (notJson !== undefined) return notJson;
  const secret = sessionSecret(c);
  if (secret === undefined) return refuse(c, 503, 'UNCONFIGURED', 'SESSION_SECRET is not set');
  const sender = mailer(c);
  const appUrl = (c.env.PUBLIC_APP_URL ?? '').trim().replace(/\/+$/, '');
  // No fallback to the request's own address: a link built from it could point the reader at another site.
  if (sender === undefined || !/^https?:\/\/[^/]+$/.test(appUrl)) {
    return refuse(c, 503, 'UNCONFIGURED', 'Sign-in by email is not configured on this server.');
  }
  const limited = await limitPerClient(c, { name: 'email-code:start', max: MAX_CODES_PER_IP, windowMs: WINDOW_MS, message: TOO_MANY });
  if (limited !== undefined) return limited;

  let email: string;
  try {
    email = emailValue((await jsonBody(c))['email']);
  } catch {
    return refuse(c, 400, 'INVALID_REQUEST', 'Enter a valid email address.');
  }
  const address = email.toLowerCase();

  // A minute between codes for this browser. It reads only what this browser asked for itself.
  const now = Date.now();
  const earlier = await heldFor(c, cookieId(c));
  if (earlier !== undefined && earlier.held.email === address && now < earlier.held.sentAt + EMAIL_CODE_RESEND_MS) {
    return tooManyRequests(c, 'Wait a minute before asking for another code.', earlier.held.sentAt + EMAIL_CODE_RESEND_MS - now);
  }

  // Counted the same whether or not the address has an account. A browser that signed in to it before is counted on
  // its own, so strangers asking for this address do not keep its owner out.
  const device = await knownDevice(c, secret, address);
  const counted = device === undefined ? `address:${address}` : `device:${device}:${address}`;
  const perEmail = c.env.KV_ENTRIES.getByName(`gateway:email-code:sent:${(await sha256Hex(counted)).slice(0, 40)}`);
  if ((await perEmail.increment(1, WINDOW_MS)) > MAX_CODES_PER_EMAIL) {
    return tooManyRequests(c, TOO_MANY, Math.min(WINDOW_MS, await perEmail.remainingMs()));
  }

  const id = randomHex(16);
  const code = newCode();
  const held: Held = { email: address, codeHash: await codeHash(secret, id, code), sentAt: now };
  await c.env.KV_ENTRIES.getByName(emailCodeEntry(id)).put(JSON.stringify(held), { ttlMs: EMAIL_CODE_TTL_MS });
  // This browser's earlier code is over. Nobody else's is touched.
  if (earlier !== undefined) await c.env.KV_ENTRIES.getByName(emailCodeEntry(earlier.id)).delete();

  // The account is looked up and the email sent after the answer is built, so neither says which addresses have one.
  const from = fromAddress(c);
  const delivery = (async () => {
    const account = await accountFor(c.env.D1, address);
    if (account === null) await sendNoAccountEmail(sender, from, { to: email, signUpLink: `${appUrl}/register` });
    else await sendSignInCodeEmail(sender, from, { to: email, code, expiresInMinutes: EMAIL_CODE_TTL_MS / 60_000 });
  })().catch((error: unknown) => {
    // The error's own message may quote the address, so only its kind is logged.
    console.error(`a sign-in email was not sent: ${error instanceof Error ? error.name : 'unknown error'}`);
  });
  try {
    c.executionCtx.waitUntil(delivery);
  } catch {
    // No execution context, as in a direct `app.request` call. The work is awaited so it is not lost.
    await delivery;
  }

  setCookie(c, EMAIL_CODE_COOKIE, id, { ...COOKIE_ATTRIBUTES, maxAge: EMAIL_CODE_TTL_MS / 1000 });
  c.header('cache-control', 'no-store');
  return c.json({ status: 'code-sent', resendAvailableAt: now + EMAIL_CODE_RESEND_MS }, 202);
});

emailCodeRoutes.post('/verify', async (c) => {
  const notJson = requireJson(c);
  if (notJson !== undefined) return notJson;
  const secret = sessionSecret(c);
  if (secret === undefined) return refuse(c, 503, 'UNCONFIGURED', 'SESSION_SECRET is not set');
  const limited = await limitSignIn(c, 'email-code-verify');
  if (limited !== undefined) return limited;

  const typed = (await jsonBody(c))['code'];
  const code = typeof typed === 'string' && typed.length <= 32 ? typed.replace(/\s/g, '') : '';
  if (!/^\d{8}$/.test(code)) return refused(c, 'wrong');
  const found = await heldFor(c, cookieId(c));
  if (found === undefined) return refused(c, 'expired');

  const entry = c.env.KV_ENTRIES.getByName(emailCodeEntry(found.id));
  // Counted before the comparison, and atomically, so guesses sent at once get no more tries than guesses in turn.
  const tries = await c.env.KV_ENTRIES.getByName(`${emailCodeEntry(found.id)}:tries`).increment(1, EMAIL_CODE_TTL_MS);
  if (tries > EMAIL_CODE_TRIES) return refused(c, 'expired');
  if (!timingSafeEqualText(await codeHash(secret, found.id, code), found.held.codeHash)) {
    if (tries === EMAIL_CODE_TRIES) await entry.delete();
    return refused(c, 'wrong');
  }
  // One step, so of two callers with the right code exactly one goes on.
  if (!(await entry.swap(found.value, undefined))) return refused(c, 'expired');

  const user = await accountFor(c.env.D1, found.held.email);
  if (user === null) return refused(c, 'wrong');
  if (user.email_verified_at === null) await c.env.D1.batch(confirmAddress(c.env.D1, user.id, Date.now()));

  const home = await homeOrg(c.env.D1, { id: user.id, org_id: user.org_id, role: user.role });
  if (!(await startSession(c, secret, { userId: user.id, ...home }, true))) return refused(c, 'wrong');
  await pruneSsoRows(c.env.D1);
  deleteCookie(c, EMAIL_CODE_COOKIE, COOKIE_ATTRIBUTES);
  c.header('cache-control', 'no-store');
  return c.json({ orgId: home.orgId, userId: user.id, role: home.role });
});

interface Account {
  readonly id: string;
  readonly org_id: string;
  readonly role: string;
  readonly email_verified_at: number | null;
}

/** A person in an organisation. An agent account, and one without an organisation, never signs in. */
function accountFor(db: D1Database, address: string): Promise<Account | null> {
  return db
    .prepare(
      `SELECT id, org_id, role, email_verified_at FROM users
        WHERE lower(email) = ?1 AND is_bot = 0 AND org_id IS NOT NULL AND ${isAlive('users.id')}`,
    )
    .bind(address)
    .first<Account>();
}

/** Eight digits, each value as likely as any other. */
function newCode(): string {
  const span = 100_000_000;
  const fair = Math.floor(2 ** 32 / span) * span;
  for (;;) {
    const bytes = randomBytes(4);
    const value = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
    if (value < fair) return String(value % span).padStart(8, '0');
  }
}

function codeHash(secret: string, id: string, code: string): Promise<string> {
  return hmacHex(secret, `email-code:${id}:${code}`);
}

function cookieId(c: Context<AppEnv>): string | undefined {
  const id = getCookie(c, EMAIL_CODE_COOKIE);
  return id !== undefined && /^[0-9a-f]{32}$/.test(id) ? id : undefined;
}

async function heldFor(c: Context<AppEnv>, id: string | undefined): Promise<{ id: string; value: string; held: Held } | undefined> {
  if (id === undefined) return undefined;
  const value = await c.env.KV_ENTRIES.getByName(emailCodeEntry(id)).get();
  return value === undefined ? undefined : { id, value, held: JSON.parse(value) as Held };
}

async function jsonBody(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const parsed: unknown = await c.req.raw.json().catch(() => null);
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

/** A cross-site form cannot send JSON, so these public writes cannot be made from another site's page. */
function requireJson(c: Context<AppEnv>): Response | undefined {
  const type = c.req.header('content-type') ?? '';
  return type.toLowerCase().startsWith('application/json') ? undefined : refuse(c, 415, 'UNSUPPORTED_MEDIA_TYPE', 'this request must be JSON');
}

function refused(c: Context<AppEnv>, reason: 'wrong' | 'expired'): Response {
  const message = reason === 'wrong' ? WRONG : EXPIRED;
  c.header('cache-control', 'no-store');
  return c.json({ error: { code: 'INVALID_CREDENTIALS', message }, detail: message, reason }, 401);
}

/** A refusal in the gateway's shape, with the `detail` field the web app's auth pages read their message from. */
function refuse(c: Context<AppEnv>, status: 400 | 415 | 503, code: string, message: string): Response {
  c.header('cache-control', 'no-store');
  return c.json({ error: { code, message }, detail: message }, status);
}
