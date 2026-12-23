import { Hono } from 'hono';
import { deleteCookie, getCookie } from 'hono/cookie';
import type { AppEnv } from '../app-env';
import { hashPassword, verifyPassword } from '../crypto';
import { emailValue, readJson } from '../http';
import {
  requirePrincipal,
  roleFor,
  SESSION_COOKIE,
  SESSION_COOKIE_ATTRIBUTES,
  sessionIdFromCookie,
} from '../auth/principal';
import { ssoSignInRoutes } from './sso-sign-in';
import { homeOrg } from '../auth/current-org';
import { sessionSecret, startSession, unconfigured } from '../auth/session-issue';
import { beginPasswordAttempt } from '../auth/password-attempts';
import { limitSignIn } from '../rate-limit';
import { signupRoutes } from './signup';
import { onboardingRoutes } from './onboarding';
import { recoveryRoutes } from './recovery';
import { hostedSignInRoutes } from './hosted-sign-in';

/**
 * Dashboard sign-up and sign-in. Both are public, since they are how a caller gets a session. Sign-up is the wizard
 * at `/signup/*`, which confirms the email before it creates the account, its personal organisation and its owner.
 * See ./signup.ts. It is the only way a password account is made.
 */
export const authRoutes = new Hono<AppEnv>();
authRoutes.route('/sso', ssoSignInRoutes);

authRoutes.route('/signup', signupRoutes);
authRoutes.route('/onboarding', onboardingRoutes);
authRoutes.route('/recovery', recoveryRoutes);
// Passkey and GitHub sign-in: `/passkey/verify` and `/github/exchange`. See ./hosted-sign-in.ts.
authRoutes.route('/', hostedSignInRoutes);

/**
 * The one-step password sign-up that predated the wizard. It made an account without confirming the email, so anyone
 * could hold an address that was not theirs. Nothing calls it any more. It answers 410 for every request, before it
 * reads the body, so it says nothing about any address.
 */
authRoutes.post('/register', (c) => {
  c.header('cache-control', 'no-store');
  return c.json(
    { error: { code: 'GONE', message: 'This sign-up route has been removed. Create an account at /signup, which confirms your email.' } },
    410,
  );
});

/**
 * Password sign-in. Two limits hold it, and both are taken before the password is hashed:
 * - ten attempts a minute for each client address (see limitSignIn);
 * - a growing pause on each email address after five attempts that did not sign in, from any addresses (see
 *   ../auth/password-attempts.ts).
 *
 * An email address with no account gets the same counters, the same hashing work and the same answers as one with an
 * account, so neither the answer nor its timing says which addresses have accounts.
 *
 * An account whose email was never confirmed is answered as a wrong password is. Sign-up confirms every address, so
 * that is only an account the removed one-step route made. Account recovery confirms the address and lets it in.
 */
authRoutes.post('/login', async (c) => {
  const secret = sessionSecret(c);
  if (secret === undefined) return unconfigured(c);
  const limited = await limitSignIn(c, 'password');
  if (limited !== undefined) return limited;
  const body = await readJson<{ email?: unknown; password?: unknown }>(c.req.raw);
  const email = emailValue(body.email);
  const password = typeof body.password === 'string' ? body.password : '';

  const attempt = await beginPasswordAttempt(c, email);
  if (attempt.refusal !== undefined) return attempt.refusal;

  const user = await c.env.D1.prepare('SELECT id, org_id, role, password_hash, email_verified_at FROM users WHERE email = ?1')
    .bind(email)
    .first<{ id: string; org_id: string; role: string; password_hash: string | null; email_verified_at: number | null }>();

  // Run the hash either way, so the response time does not reveal whether the email exists.
  const stored = user?.password_hash ?? (await decoyHash());
  const matches = await verifyPassword(password, stored);
  if (user === null || user.password_hash === null || !matches || user.email_verified_at === null) {
    return c.json({ error: { code: 'INVALID_CREDENTIALS', message: 'email or password is incorrect' } }, 401);
  }

  await attempt.succeeded();
  const home = await homeOrg(c.env.D1, user);
  await startSession(c, secret, { userId: user.id, ...home });
  await pruneSsoRows(c.env.D1);
  return c.json({ orgId: home.orgId, userId: user.id, role: home.role });
});

/**
 * Who the caller is. Accepts a session cookie or an API key, so the dashboard's auth guard and the CLI can both
 * ask. The email comes from the users row, because sessions and keys carry only ids.
 */
authRoutes.get('/me', requirePrincipal, async (c) => {
  const principal = c.get('principal');
  const row = await c.env.D1.prepare('SELECT email FROM users WHERE id = ?1')
    .bind(principal.userId)
    .first<{ email: string }>();
  // A valid session for a user who no longer exists is not a signed-in user.
  if (row === null) return c.json({ error: { code: 'UNAUTHORIZED', message: 'sign in or present a valid API key' } }, 401);

  c.header('cache-control', 'no-store');
  return c.json({
    userId: principal.userId,
    orgId: principal.orgId,
    email: row.email,
    role: principal.role,
    // The web starts a single sign-on session in the organization that signed it in.
    ...(principal.sso === undefined ? {} : { sso: { organizationId: principal.sso.orgId } }),
  });
});

/**
 * Ends the caller's dashboard session on the server, then clears the cookie. Public and idempotent: it succeeds with
 * or without a session, so a stale browser can always sign out. Only a correctly signed cookie can revoke anything,
 * so a stranger cannot sign out someone else.
 */
authRoutes.post('/logout', async (c) => {
  const sid = await sessionIdFromCookie(c.env, getCookie(c, SESSION_COOKIE));
  if (sid !== undefined) {
    await c.env.D1.prepare('UPDATE sessions SET revoked_at = unixepoch() WHERE id = ?1 AND revoked_at IS NULL').bind(sid).run();
  }
  deleteCookie(c, SESSION_COOKIE, SESSION_COOKIE_ATTRIBUTES);
  c.header('cache-control', 'no-store');
  return c.body(null, 204);
});

/**
 * Removes single sign-ons that never came back, and marks of sessions whose row is gone. A mark is never removed while
 * its session row is there: without it that session would be an unrestricted one. A failure waits for the next sign-in.
 */
async function pruneSsoRows(db: D1Database): Promise<void> {
  try {
    await db.batch([
      db.prepare('DELETE FROM sso_logins WHERE expires_at <= ?1').bind(Date.now()),
      db.prepare('DELETE FROM sso_sessions WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE sessions.id = sso_sessions.session_id)'),
    ]);
  } catch (error) {
    console.error(`sso pruning failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

let decoy: Promise<string> | undefined;
function decoyHash(): Promise<string> {
  decoy ??= hashPassword('decoy-password-never-matches');
  return decoy;
}
