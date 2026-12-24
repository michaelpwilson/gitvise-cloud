import { Hono } from 'hono';
import { deleteCookie, getCookie } from 'hono/cookie';
import type { AppEnv } from '../app-env';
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
import { signupRoutes } from './signup';
import { onboardingRoutes } from './onboarding';
import { emailCodeRoutes } from './email-code';
import { hostedSignInRoutes } from './hosted-sign-in';

/**
 * Dashboard sign-up and sign-in. Both are public, since they are how a caller gets a session. Sign-up is the wizard
 * at `/signup/*`, which confirms the email before it creates the account, its personal organisation and its owner.
 * See ./signup.ts. There are no passwords: a passkey, an emailed code, GitHub or single sign-on signs a person in.
 */
export const authRoutes = new Hono<AppEnv>();
authRoutes.route('/sso', ssoSignInRoutes);

authRoutes.route('/signup', signupRoutes);
authRoutes.route('/onboarding', onboardingRoutes);
authRoutes.route('/email', emailCodeRoutes);
// Passkey and GitHub sign-in: `/passkey/verify` and `/github/exchange`. See ./hosted-sign-in.ts.
authRoutes.route('/', hostedSignInRoutes);

/**
 * There are no passwords. These answer 410 to every request before reading it, so they say nothing about any address.
 * Stored hashes are left unread, for the way back to the older gateway.
 */
const GONE_PASSWORDS = 'Passwords are gone. Sign in with a code by email.';
for (const path of ['/login', '/recovery/request', '/recovery/redeem'] as const) {
  authRoutes.post(path, (c) => {
    c.header('cache-control', 'no-store');
    return c.json({ error: { code: 'GONE', message: GONE_PASSWORDS }, detail: GONE_PASSWORDS }, 410);
  });
}

/** The one-step sign-up that predated the wizard. It made an account without confirming the email. */
authRoutes.post('/register', (c) => {
  c.header('cache-control', 'no-store');
  return c.json(
    { error: { code: 'GONE', message: 'This sign-up route has been removed. Create an account at /signup, which confirms your email.' } },
    410,
  );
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

