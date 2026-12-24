import { Hono, type Context } from 'hono';
import type { AppEnv } from '../app-env';
import { clientAddress } from '../client-address';
import { homeOrg } from '../auth/current-org';
import { sessionSecret, startSession } from '../auth/session-issue';
import { base64url, hashPassword, randomBytes, randomHex, sha256Hex } from '../crypto';
import { sendRecoveryEmail } from '../email/transactional';
import { emailValue, passwordValue } from '../http';
import { fromAddress, mailer } from './signup';

/**
 * Account recovery for hosted accounts, which sign in here with an email and a password. apps/api refuses its own
 * recovery routes on the hosted runtime, because it holds no passwords and does not issue this gateway's sessions.
 *
 * `POST /request` emails a one-time link to `<PUBLIC_APP_URL>/reset-password#token=...`. It answers the same way for
 * every address, and the account lookup, the token and the email all happen after the answer is built, so neither the
 * body nor the timing says whether an account exists.
 *
 * `POST /redeem` spends the link and sets the new password it must carry, checked by the sign-up policy. It ends every
 * browser session of the account and signs the caller in, as `/login` does, so a recovery always ends with a password
 * the person knows. The account's API keys are not revoked: recovery ends browser sessions only. An account that has
 * no password yet can be recovered too, and gets its first one here.
 *
 * Tokens live in `account_recovery_tokens`, the table apps/api's migration 0055 created in the shared database and
 * that apps/api never touches on the hosted runtime. The link carries 256 random bits. Only a SHA-256 of it is
 * stored, hashed the way apps/api hashes its own, it works once, it expires after 30 minutes, and asking again voids
 * the earlier links. No token and no address is written to a log.
 */
export const recoveryRoutes = new Hono<AppEnv>();

export const RECOVERY_TTL_MS = 30 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;
/** Links one address may ask for in a window. The same count apps/api allows. */
export const MAX_REQUESTS_PER_ADDRESS = 3;
/** Requests one client address may make in a window, whatever email addresses it names. */
export const MAX_REQUESTS_PER_IP = 10;
/** Redeem attempts one client address may make in a window. A token cannot be guessed; this only bounds the load. */
export const MAX_REDEEMS_PER_IP = 20;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const INVALID_LINK = 'This recovery link is invalid or has expired. Ask for a new one.';

recoveryRoutes.post('/request', async (c) => {
  const notJson = requireJson(c);
  if (notJson !== undefined) return notJson;
  const sender = mailer(c);
  const appUrl = configuredAppUrl(c);
  if (sender === undefined || appUrl === undefined) {
    return refuse(c, 503, 'UNCONFIGURED', 'Account recovery by email is not configured on this server.');
  }

  const body = await jsonBody(c);
  let email: string;
  try {
    email = emailValue(body.email);
  } catch {
    return refuse(c, 400, 'INVALID_REQUEST', 'Enter a valid email address.');
  }

  // Both counters are taken before any refusal, and neither depends on whether the address has an account.
  const perIp = await countForClient(c, 'ip');
  const perAddress = await count(c, `address:${(await sha256Hex(email)).slice(0, 40)}`);
  if (perIp > MAX_REQUESTS_PER_IP || perAddress > MAX_REQUESTS_PER_ADDRESS) return tooMany(c);

  const from = fromAddress(c);
  const delivery = deliver(c.env.D1, sender, from, appUrl, email).catch((error: unknown) => {
    // The error's own message may quote the address, so only its kind is logged.
    console.error(`a recovery email was not sent: ${error instanceof Error ? error.name : 'unknown error'}`);
  });
  try {
    c.executionCtx.waitUntil(delivery);
  } catch {
    // No execution context, as in a direct `app.request` call. The work is awaited so it is not lost.
    await delivery;
  }

  c.header('cache-control', 'no-store');
  return c.json({ status: 'sent' }, 202);
});

recoveryRoutes.post('/redeem', async (c) => {
  const notJson = requireJson(c);
  if (notJson !== undefined) return notJson;
  const secret = sessionSecret(c);
  if (secret === undefined) return refuse(c, 503, 'UNCONFIGURED', 'SESSION_SECRET is not set');

  if ((await countForClient(c, 'redeem-ip')) > MAX_REDEEMS_PER_IP) return tooMany(c);

  const body = await jsonBody(c);
  const token = typeof body.token === 'string' && TOKEN_PATTERN.test(body.token) ? body.token : undefined;
  if (token === undefined) return refuse(c, 400, 'INVALID_REQUEST', INVALID_LINK);

  // A missing password, or one that fails the policy, is refused before the link is spent, so the person can try again.
  let password: string;
  try {
    password = passwordValue(body.password);
  } catch (error) {
    return refuse(c, 400, 'INVALID_REQUEST', error instanceof Error ? error.message : 'password is not valid');
  }
  const passwordHash = await hashPassword(password);

  // One statement, so of two callers racing with the same link exactly one gets a row back.
  const now = Date.now();
  const spent = await c.env.D1.prepare(
    `UPDATE account_recovery_tokens SET used_at = ?1
      WHERE token_hash = ?2 AND used_at IS NULL AND expires_at > ?1
      RETURNING user_id`,
  )
    .bind(now, await hashRecoveryToken(token))
    .first<{ user_id: string }>();
  if (spent === null) return refuse(c, 400, 'INVALID_REQUEST', INVALID_LINK);

  const user = await c.env.D1.prepare('SELECT id, org_id, role FROM users WHERE id = ?1')
    .bind(spent.user_id)
    .first<{ id: string; org_id: string | null; role: string | null }>();
  if (user === null || user.org_id === null) return refuse(c, 400, 'INVALID_REQUEST', INVALID_LINK);

  // The old sessions end, and the password changes, before the new session exists. A failure here leaves nobody
  // signed in on a stale credential, and the spent link cannot be replayed.
  await c.env.D1.batch([
    // First, while the address still reads as unconfirmed.
    ...dropWhatCameBeforeConfirmation(c.env.D1, user.id, now),
    // The link was read in the account's inbox, so it also confirms the address, if nothing had yet.
    c.env.D1.prepare(
      'UPDATE users SET password_hash = ?1, updated_at = ?2, email_verified_at = COALESCE(email_verified_at, ?2) WHERE id = ?3',
    ).bind(passwordHash, now, user.id),
    c.env.D1.prepare('UPDATE sessions SET revoked_at = unixepoch() WHERE user_id = ?1 AND revoked_at IS NULL').bind(user.id),
    // An account a provider made is now the person's who reads its mail: that provider's link goes with the old way in.
    // A link the person made themselves stays, and so does a removal.
    c.env.D1.prepare("DELETE FROM sso_identities WHERE user_id = ?1 AND linked_by = 'jit' AND removed_at IS NULL").bind(user.id),
  ]);

  const home = await homeOrg(c.env.D1, { id: user.id, org_id: user.org_id, role: user.role });
  await startSession(c, secret, { userId: user.id, ...home });
  c.header('cache-control', 'no-store');
  return c.json({ orgId: home.orgId, userId: user.id, role: home.role });
});

/**
 * Anyone can make an account for an address that is not theirs. The first link read in that address's inbox confirms
 * it, and nothing made before may open the account or act for it afterwards: passkeys, keys, tokens, SSH keys,
 * webhooks and single sign-on links go. Each statement does nothing for an address already confirmed. Sessions are
 * ended for every reset, and a mark of a removal by a provider stays.
 */
function dropWhatCameBeforeConfirmation(db: D1Database, userId: string, now: number): D1PreparedStatement[] {
  const unconfirmed = 'EXISTS (SELECT 1 FROM users WHERE id = ?1 AND email_verified_at IS NULL)';
  return [
    db.prepare(`UPDATE api_keys SET revoked_at = unixepoch() WHERE user_id = ?1 AND revoked_at IS NULL AND ${unconfirmed}`).bind(userId),
    db
      .prepare(`UPDATE personal_access_tokens SET revoked_at = ?2 WHERE user_id = ?1 AND revoked_at IS NULL AND ${unconfirmed}`)
      .bind(userId, now),
    db.prepare(`DELETE FROM ssh_keys WHERE user_id = ?1 AND ${unconfirmed}`).bind(userId),
    db.prepare(`DELETE FROM user_webhooks WHERE user_id = ?1 AND ${unconfirmed}`).bind(userId),
    db.prepare(`DELETE FROM sso_identities WHERE user_id = ?1 AND removed_at IS NULL AND ${unconfirmed}`).bind(userId),
    db
      .prepare("UPDATE users SET webauthn_credentials = '[]', public_key = NULL WHERE id = ?1 AND email_verified_at IS NULL")
      .bind(userId),
  ];
}

/** Looks the address up, and for an account, voids its earlier links, stores the new one and emails it. */
async function deliver(
  db: D1Database,
  sender: NonNullable<ReturnType<typeof mailer>>,
  from: string,
  appUrl: string,
  email: string,
): Promise<void> {
  const user = await db
    .prepare('SELECT id FROM users WHERE lower(email) = lower(?1) AND org_id IS NOT NULL')
    .bind(email)
    .first<{ id: string }>();
  if (user === null) return;

  const token = base64url(randomBytes(32));
  const now = Date.now();
  await db.batch([
    db.prepare('UPDATE account_recovery_tokens SET used_at = ?1 WHERE user_id = ?2 AND used_at IS NULL').bind(now, user.id),
    db
      .prepare('INSERT INTO account_recovery_tokens (id, user_id, token_hash, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5)')
      .bind(`rcv-${randomHex(12)}`, user.id, await hashRecoveryToken(token), now + RECOVERY_TTL_MS, now),
  ]);
  await sendRecoveryEmail(sender, from, {
    to: email,
    link: `${appUrl}/reset-password#token=${token}`,
    expiresInMinutes: RECOVERY_TTL_MS / 60_000,
  });
}

/** The same digest apps/api stores for its own recovery links, so the table holds one kind of value. */
export function hashRecoveryToken(token: string): Promise<string> {
  return sha256Hex(`galelight-account-recovery:${token}`);
}

/**
 * The configured web origin. Unlike the sign-up link there is no fallback to the request's own address: a recovery
 * link built from a header the caller controls could point the account's owner at another site.
 */
function configuredAppUrl(c: Context<AppEnv>): string | undefined {
  const configured = (c.env.PUBLIC_APP_URL ?? '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^/]+$/.test(configured) ? configured : undefined;
}

/**
 * Counts a request against its client address (see ../client-address.ts). Callers without one share a bucket.
 *
 * A request from the address every Worker subrequest shares names no client: a per-client limit on it would be one
 * limit for everybody, and ten requests would stop recovery for every account. Those requests are not counted here.
 * They are still held by the per-address limit, which is the protection that does not depend on the client address.
 * The web app's own requests come through its service binding with the browser's address, and are counted.
 */
async function countForClient(c: Context<AppEnv>, bucket: 'ip' | 'redeem-ip'): Promise<number> {
  const client = clientAddress(c);
  if (client.shared) return 0;
  return count(c, `${bucket}:${client.address}`);
}

/** Adds one to a counter that starts a 15-minute window on its first use. Atomic: see GatewayKvEntry. */
function count(c: Context<AppEnv>, key: string): Promise<number> {
  return c.env.KV_ENTRIES.getByName(`gateway:recovery:${key}`).increment(1, WINDOW_MS);
}

interface RecoveryBody {
  readonly email?: unknown;
  readonly token?: unknown;
  readonly password?: unknown;
}

async function jsonBody(c: Context<AppEnv>): Promise<RecoveryBody> {
  const parsed: unknown = await c.req.raw.json().catch(() => null);
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as RecoveryBody) : {};
}

/** A cross-site form cannot send JSON, so these public writes cannot be made from another site's page. */
function requireJson(c: Context<AppEnv>): Response | undefined {
  const type = c.req.header('content-type') ?? '';
  return type.toLowerCase().startsWith('application/json') ? undefined : refuse(c, 415, 'UNSUPPORTED_MEDIA_TYPE', 'this request must be JSON');
}

function tooMany(c: Context<AppEnv>): Response {
  c.header('retry-after', String(WINDOW_MS / 1000));
  return refuse(c, 429, 'RATE_LIMITED', 'Too many recovery requests. Try again in a few minutes.');
}

/** A refusal in the gateway's shape, with the `detail` field the web app's auth pages read their message from. */
function refuse(c: Context<AppEnv>, status: 400 | 415 | 429 | 503, code: string, message: string): Response {
  c.header('cache-control', 'no-store');
  return c.json({ error: { code, message }, detail: message }, status);
}
