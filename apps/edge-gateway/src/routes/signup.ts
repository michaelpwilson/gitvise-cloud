import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { GalelightError } from '@galelight/core';
import type { AppEnv } from '../app-env';
import { base64url, randomBytes, randomHex, sha256Hex } from '../crypto';
import { emailValue, isUniqueViolation, readJson } from '../http';
import { sendConfirmationEmail, sendExistingAccountEmail } from '../email/transactional';
import { sessionSecret, startSession, unconfigured } from '../auth/session-issue';
import { nameValue, planValue, seatsFor, termsAccepted, usernameValue } from '../signup/validate';
import { limitPerClient, tooManyRequests } from '../rate-limit';

/**
 * The signup wizard's account creation. A registration is held in `pending_signups` until the emailed link is
 * opened. Only then does the gateway create the user, the personal organisation, and a session.
 *
 * The pending row is found by an HttpOnly cookie that holds its id. The emailed link carries a random token, and only
 * its SHA-256 is stored, so a leaked database does not expose a usable link.
 *
 * None of these routes says whether an email address has an account. `/start` answers a registration for an address
 * that has one exactly as it answers a new one: the same checks in the same order, the same
 * status, body and cookie. What differs is out of the caller's sight. No `pending_signups` row is made, so there
 * is nothing to confirm, and the email sent says the address already has an account and how to sign in. The cookie then names a short note in KV_ENTRIES (see waitingSignupEntry), so `/status` and `/resend`
 * answer as they would for a real registration. Only `/confirm`, which needs the emailed token, tells its holder
 * that the email or username has since been taken.
 *
 * A username is different. It is public, in every profile link, so `/start` does say when one is taken. That answer
 * is worked out from the username alone, before the email is looked at.
 */
export const signupRoutes = new Hono<AppEnv>();

export const SIGNUP_COOKIE = 'gv_signup';
const SIGNUP_COOKIE_PATH = '/api/auth/signup';
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const LIMIT_WINDOW_MS = 15 * 60 * 1000;
/** Registrations one client address may start in 15 minutes, and, counted apart, times it may ask for the email again. */
export const MAX_SIGNUP_REQUESTS_PER_IP = 10;
/** Confirmation emails `/start` sends to one email address in 15 minutes, whoever asks. */
export const MAX_SIGNUPS_PER_EMAIL = 3;
const TOO_MANY = 'Too many sign-up attempts. Try again in a few minutes.';
const USERNAME_HELD = 'that username is already being registered';
const RESEND_TOO_SOON = 'wait a minute before asking for another email';

/** The limit on sign-up for each client address (see ../client-address.ts). */
function limitSignupForClient(c: Context<AppEnv>, step: 'start' | 'resend'): Promise<Response | undefined> {
  return limitPerClient(c, { name: `signup:${step}`, max: MAX_SIGNUP_REQUESTS_PER_IP, windowMs: LIMIT_WINDOW_MS, message: TOO_MANY });
}

/**
 * The limit on the email address a registration names. Each `/start` sends that address an email, so without it
 * someone with many client addresses could fill a stranger's inbox. It is counted the same whether or not the
 * address has an account.
 */
async function limitSignupForEmail(c: Context<AppEnv>, email: string): Promise<Response | undefined> {
  const counter = c.env.KV_ENTRIES.getByName(`gateway:signup:address:${(await sha256Hex(email)).slice(0, 40)}`);
  if ((await counter.increment(1, LIMIT_WINDOW_MS)) <= MAX_SIGNUPS_PER_EMAIL) return undefined;
  return tooManyRequests(c, TOO_MANY, Math.min(LIMIT_WINDOW_MS, await counter.remainingMs()));
}

/**
 * There are no passwords. `pending_signups.password_hash` cannot be null, so it holds this, which no password matches,
 * also in an older build of this gateway. An account is made with no hash at all.
 */
const NO_PASSWORD = 'none';

const DEFAULT_FROM = 'Galelight <no-reply@mail.gitvise.com>';

interface PendingRow {
  readonly id: string;
  readonly email: string;
  readonly username: string;
  readonly first_name: string;
  readonly last_name: string;
  readonly password_hash: string;
  readonly plan: string;
  readonly seats: number;
  readonly token_hash: string;
  readonly expires_at: number;
  readonly last_sent_at: number;
}

interface StartBody {
  readonly email?: unknown;
  readonly firstName?: unknown;
  readonly lastName?: unknown;
  readonly username?: unknown;
  readonly termsAccepted?: unknown;
  readonly plan?: unknown;
  readonly seats?: unknown;
}

signupRoutes.post('/start', async (c) => {
  const secret = sessionSecret(c);
  if (secret === undefined) return unconfigured(c);
  requireJsonBody(c);
  const limited = await limitSignupForClient(c, 'start');
  if (limited !== undefined) return limited;
  const body = await readJson<StartBody>(c.req.raw);
  const email = emailValue(body.email);
  const firstName = nameValue(body.firstName, 'first name');
  const lastName = nameValue(body.lastName, 'last name');
  const username = usernameValue(body.username);
  termsAccepted(body.termsAccepted);
  const plan = planValue(body.plan);
  const seats = seatsFor(plan, body.seats);

  // Counted once the request is one that could send an email, and before the lookup that says whether the address
  // has an account.
  const tooManyForEmail = await limitSignupForEmail(c, email);
  if (tooManyForEmail !== undefined) return tooManyForEmail;

  // A username is public, so this refusal is allowed. It reads nothing about the email.
  if ((await usernameHasAccount(c, username)) || (await usernameHeldBack(c, username))) {
    throw new GalelightError('CONFLICT', 'that username is already taken');
  }

  const id = `sgn-${randomHex(12)}`;
  const token = base64url(randomBytes(32));
  const now = Date.now();
  const tokenHash = await sha256Hex(token);
  const hasAccount = await emailHasAccount(c, email);

  // A new registration for the same email replaces the earlier pending one, so the newest link is the only live one.
  await c.env.D1.prepare('DELETE FROM pending_signups WHERE lower(email) = lower(?1)').bind(email).run();

  if (hasAccount) {
    // The refusal the INSERT below gives a new email, when somebody else's registration holds the username.
    const held = await c.env.D1.prepare('SELECT id FROM pending_signups WHERE lower(username) = lower(?1)').bind(username).first();
    if (held !== null) throw new GalelightError('CONFLICT', USERNAME_HELD);
    const note = c.env.KV_ENTRIES.getByName(waitingSignupEntry(id));
    await note.put(JSON.stringify({ email, plan, seats, lastSentAt: now } satisfies AccountNote), { ttlMs: TOKEN_TTL_MS });
    try {
      await sendExistingAccountEmail(mailer(c), fromAddress(c), existingAccountLinks(c, email));
    } catch (error) {
      await note.delete();
      throw error;
    }
  } else {
    try {
      await c.env.D1.prepare(
        `INSERT INTO pending_signups
           (id, email, username, first_name, last_name, password_hash, plan, seats, token_hash, expires_at, last_sent_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      )
        .bind(id, email, username, firstName, lastName, NO_PASSWORD, plan, seats, tokenHash, now + TOKEN_TTL_MS, now)
        .run();
    } catch (error) {
      if (isUniqueViolation(error)) throw new GalelightError('CONFLICT', USERNAME_HELD);
      throw error;
    }

    try {
      await sendConfirmationEmail(mailer(c), fromAddress(c), {
        to: email,
        firstName,
        link: confirmationLink(c, token),
        expiresInHours: TOKEN_TTL_MS / 3_600_000,
      });
    } catch (error) {
      await c.env.D1.prepare('DELETE FROM pending_signups WHERE id = ?1').bind(id).run();
      throw error;
    }
  }

  setCookie(c, SIGNUP_COOKIE, id, signupCookieAttributes());
  c.header('cache-control', 'no-store');
  return c.json({ status: 'confirm-email', email, resendAvailableAt: now + RESEND_COOLDOWN_MS }, 202);
});

/** The wizard asks this on load, so a refresh or a new tab resumes at the confirm-email screen. */
signupRoutes.get('/status', async (c) => {
  const waiting = await waitingFromCookie(c);
  c.header('cache-control', 'no-store');
  if (waiting === undefined) return c.json({ status: 'none' });
  return c.json({
    status: 'confirm-email',
    email: waiting.email,
    plan: waiting.plan,
    seats: waiting.seats,
    resendAvailableAt: waiting.lastSentAt + RESEND_COOLDOWN_MS,
  });
});

signupRoutes.post('/resend', async (c) => {
  requireJsonBody(c);
  const limited = await limitSignupForClient(c, 'resend');
  if (limited !== undefined) return limited;
  const waiting = await waitingFromCookie(c);
  if (waiting === undefined) throw new GalelightError('NOT_FOUND', 'no registration is waiting for confirmation');

  const now = Date.now();
  const readyAt = waiting.lastSentAt + RESEND_COOLDOWN_MS;
  if (now < readyAt) {
    c.header('retry-after', String(Math.ceil((readyAt - now) / 1000)));
    return c.json({ error: { code: 'RATE_LIMITED', message: RESEND_TOO_SOON } }, 429);
  }

  if (waiting.pending === undefined) {
    // The address has an account. The note it was sent is sent again, and there is still nothing to confirm.
    const note = c.env.KV_ENTRIES.getByName(waitingSignupEntry(waiting.id));
    const remaining = await note.remainingMs();
    await note.put(
      JSON.stringify({ email: waiting.email, plan: waiting.plan, seats: waiting.seats, lastSentAt: now } satisfies AccountNote),
      { ttlMs: remaining > 0 ? remaining : RESEND_COOLDOWN_MS },
    );
    await sendExistingAccountEmail(mailer(c), fromAddress(c), existingAccountLinks(c, waiting.email));
  } else {
    const pending = waiting.pending;
    const token = base64url(randomBytes(32));
    // The `last_sent_at` check makes two rapid resends race to one winner, so only one link is live.
    const updated = await c.env.D1.prepare(
      'UPDATE pending_signups SET token_hash = ?1, expires_at = ?2, last_sent_at = ?3 WHERE id = ?4 AND last_sent_at = ?5',
    )
      .bind(await sha256Hex(token), now + TOKEN_TTL_MS, now, pending.id, pending.last_sent_at)
      .run();
    if (updated.meta.changes === 0) {
      return c.json({ error: { code: 'RATE_LIMITED', message: RESEND_TOO_SOON } }, 429);
    }

    await sendConfirmationEmail(mailer(c), fromAddress(c), {
      to: pending.email,
      firstName: pending.first_name,
      link: confirmationLink(c, token),
      expiresInHours: TOKEN_TTL_MS / 3_600_000,
    });
  }
  c.header('cache-control', 'no-store');
  return c.json({ status: 'confirm-email', email: waiting.email, resendAvailableAt: now + RESEND_COOLDOWN_MS }, 202);
});

/**
 * The link in the email. It is a GET, because email clients open links that way. It creates the account and sets the
 * session, then sends the browser into the app, where the onboarding steps take over.
 */
signupRoutes.get('/confirm', async (c) => {
  const appUrl = publicAppUrl(c);
  const token = c.req.query('token') ?? '';
  if (token.length < 20 || token.length > 200) return c.redirect(`${appUrl}/register?confirm=invalid`, 303);

  const pending = await c.env.D1.prepare(
    `SELECT id, email, username, first_name, last_name, password_hash, plan, seats, token_hash, expires_at, last_sent_at
       FROM pending_signups WHERE token_hash = ?1`,
  )
    .bind(await sha256Hex(token))
    .first<PendingRow>();
  if (pending === null) return c.redirect(`${appUrl}/register?confirm=invalid`, 303);
  if (pending.expires_at <= Date.now()) return c.redirect(`${appUrl}/register?confirm=expired`, 303);

  const secret = sessionSecret(c);
  if (secret === undefined) return unconfigured(c);

  const taken = await findTaken(c, pending.email, pending.username);
  if (taken !== undefined) return c.redirect(`${appUrl}/register?confirm=taken`, 303);

  const orgId = `org-${randomHex(8)}`;
  const userId = `usr-${randomHex(8)}`;
  const now = Date.now();
  try {
    await c.env.D1.batch([
      c.env.D1.prepare(
        `INSERT INTO organizations (id, name, slug, tier, is_personal, plan, max_members, subscription_status, has_used_pro_trial)
         VALUES (?1, ?2, ?2, 'pro', 1, 'free', 1, 'none', 0)`,
      ).bind(orgId, pending.username),
      c.env.D1.prepare(
        `INSERT INTO users (id, org_id, email, username, role, password_hash, first_name, last_name,
                            email_verified_at, terms_accepted_at, plan_choice, seat_choice, passkey_required,
                            created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'owner', NULL, ?5, ?6, ?7, ?7, ?8, ?9, 1, ?7, ?7)`,
      ).bind(
        userId,
        orgId,
        pending.email,
        pending.username,
        pending.first_name,
        pending.last_name,
        now,
        pending.plan,
        pending.seats,
      ),
      // apps/api bills a personal repository through this row (see loadPersonalOwnerBilling). Without it, chat is refused.
      c.env.D1.prepare(
        "INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'owner')",
      ).bind(orgId, userId),
      c.env.D1.prepare('DELETE FROM pending_signups WHERE id = ?1').bind(pending.id),
    ]);
  } catch (error) {
    if (isUniqueViolation(error)) return c.redirect(`${appUrl}/register?confirm=taken`, 303);
    throw error;
  }

  // Opening a link from an email is not a sign-in, so no time of one is kept.
  await startSession(c, secret, { userId, orgId, role: 'owner' }, false);
  deleteCookie(c, SIGNUP_COOKIE, { path: SIGNUP_COOKIE_PATH });
  return c.redirect(`${appUrl}/`, 303);
});

/**
 * The name of the KV_ENTRIES note kept for a registration whose email already has an account. It holds what `/status`
 * and `/resend` show, and no token or username: nothing in it can become an account. It expires when a
 * confirmation link would. Exported for tests, which move its clock through it.
 */
export function waitingSignupEntry(id: string): string {
  return `gateway:signup:has-account:${id}`;
}

interface AccountNote {
  readonly email: string;
  readonly plan: string;
  readonly seats: number;
  readonly lastSentAt: number;
}

/** What the signup cookie names: a registration waiting for its link (`pending` is set), or a note for an address that has an account. */
interface Waiting extends AccountNote {
  readonly id: string;
  readonly pending?: PendingRow;
}

/** Reads both places the cookie can point at, every time, so the work done does not say which one it was. */
async function waitingFromCookie(c: Context<AppEnv>): Promise<Waiting | undefined> {
  const id = getCookie(c, SIGNUP_COOKIE);
  if (id === undefined || !/^sgn-[0-9a-f]{24}$/.test(id)) return undefined;
  const [row, note] = await Promise.all([
    c.env.D1.prepare(
      `SELECT id, email, username, first_name, last_name, password_hash, plan, seats, token_hash, expires_at, last_sent_at
         FROM pending_signups WHERE id = ?1 AND expires_at > ?2`,
    )
      .bind(id, Date.now())
      .first<PendingRow>(),
    c.env.KV_ENTRIES.getByName(waitingSignupEntry(id)).get(),
  ]);
  if (row !== null) {
    return { id, email: row.email, plan: row.plan, seats: row.seats, lastSentAt: row.last_sent_at, pending: row };
  }
  if (note === undefined) return undefined;
  const held = JSON.parse(note) as AccountNote;
  return { id, email: held.email, plan: held.plan, seats: held.seats, lastSentAt: held.lastSentAt };
}

async function emailHasAccount(c: Context<AppEnv>, email: string): Promise<boolean> {
  return (await c.env.D1.prepare('SELECT id FROM users WHERE lower(email) = lower(?1)').bind(email).first()) !== null;
}

async function usernameHasAccount(c: Context<AppEnv>, username: string): Promise<boolean> {
  return (await c.env.D1.prepare('SELECT id FROM users WHERE lower(username) = lower(?1)').bind(username).first()) !== null;
}

/**
 * A deleted account's name is held back for a while, so that nobody takes it over. `deleted-...` is the name a deleted
 * account is left with, which the web app shows as "Deleted user", so nobody registers one.
 */
async function usernameHeldBack(c: Context<AppEnv>, username: string): Promise<boolean> {
  if (username.toLowerCase().startsWith('deleted-')) return true;
  const row = await c.env.D1.prepare('SELECT 1 FROM blocked_usernames WHERE username_hash = ?1 AND expires_at > ?2')
    .bind(await sha256Hex(username.toLowerCase()), Date.now())
    .first();
  return row !== null;
}

/** Checked again when the link is opened, since either may have been taken while the registration waited. */
async function findTaken(c: Context<AppEnv>, email: string, username: string): Promise<'email' | 'username' | undefined> {
  if (await emailHasAccount(c, email)) return 'email';
  if ((await usernameHasAccount(c, username)) || (await usernameHeldBack(c, username))) return 'username';
  return undefined;
}

function existingAccountLinks(c: Context<AppEnv>, email: string): { to: string; signInLink: string } {
  return { to: email, signInLink: `${publicAppUrl(c)}/login` };
}

function requireJsonBody(c: Context<AppEnv>): void {
  const type = c.req.header('content-type') ?? '';
  if (!type.toLowerCase().startsWith('application/json')) {
    throw new GalelightError('INVALID_REQUEST', 'this request must be JSON');
  }
}

export function mailer(c: Context<AppEnv>): { send(message: { to: string; from: string; subject: string; text: string; html: string }): Promise<unknown> } | undefined {
  const binding = c.env.EMAIL;
  if (binding === undefined) return undefined;
  return { send: (message) => binding.send(message) };
}

export function fromAddress(c: Context<AppEnv>): string {
  const configured = (c.env.SIGNUP_FROM_ADDRESS ?? '').trim();
  return configured === '' ? DEFAULT_FROM : configured;
}

/**
 * The public origin the web app is served from. The email link and the post-confirm redirect both use it, so they land
 * on the app and not on the API's own hostname.
 */
export function publicAppUrl(c: Context<AppEnv>): string {
  const configured = (c.env.PUBLIC_APP_URL ?? '').trim();
  return (configured === '' ? new URL(c.req.url).origin : configured).replace(/\/$/, '');
}

function confirmationLink(c: Context<AppEnv>, token: string): string {
  return `${publicAppUrl(c)}/api/auth/signup/confirm?token=${encodeURIComponent(token)}`;
}

function signupCookieAttributes() {
  return {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax' as const,
    path: SIGNUP_COOKIE_PATH,
    maxAge: TOKEN_TTL_MS / 1000,
  };
}
