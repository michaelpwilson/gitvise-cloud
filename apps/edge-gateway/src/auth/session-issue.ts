import type { Context } from 'hono';
import { setCookie } from 'hono/cookie';
import type { AppEnv } from '../app-env';
import { randomHex, signToken } from '../crypto';
import { isAlive } from './being-deleted';
import { rememberDevice } from './known-device';
import { SESSION_COOKIE, SESSION_COOKIE_ATTRIBUTES, SESSION_TTL_SECONDS } from './principal';
import type { Role } from './types';

/** The HMAC key for sessions. Undefined when unset, so sign-in refuses rather than issuing unverifiable tokens. */
export function sessionSecret(c: Context<AppEnv>): string | undefined {
  const secret = c.env.SESSION_SECRET ?? '';
  return secret === '' ? undefined : secret;
}

export function unconfigured(c: Context<AppEnv>): Response {
  return c.json({ error: { code: 'UNCONFIGURED', message: 'SESSION_SECRET is not set' } }, 503);
}

/**
 * Records a session row, then sets a cookie that points at it. The row is what makes the session valid.
 *
 * `signedIn` is true only where the person has just proved who they are: a passkey, an emailed code, GitHub or single
 * sign-on. Only then is the time kept, which is what lets a sensitive action ask for a recent sign-in.
 *
 * With `sso`, the session is one single sign-on made: its mark is written in the same batch, so it never exists without
 * what says what kind it is, and only while that connection is still the organization's and on. Answers false, with
 * nothing written and no cookie, when it is not, and for an account that is being deleted.
 */
export async function startSession(
  c: Context<AppEnv>,
  secret: string,
  claims: { readonly userId: string; readonly orgId: string; readonly role: Role },
  signedIn: boolean,
  sso?: { readonly connectionId: string },
): Promise<boolean> {
  const sid = `ses-${randomHex(16)}`;
  const now = Math.floor(Date.now() / 1000);
  const exp = now + SESSION_TTL_SECONDS;
  const db = c.env.D1;
  const insert = 'INSERT INTO sessions (id, user_id, org_id, role, expires_at, authenticated_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6';
  const values = [sid, claims.userId, claims.orgId, claims.role, exp, signedIn ? now : null] as const;
  if (sso === undefined) {
    const made = await db.prepare(`${insert} WHERE ${isAlive('?2')}`).bind(...values).run();
    if (made.meta.changes !== 1) return false;
  } else {
    const [, made] = await db.batch([
      db
        .prepare(
          `INSERT INTO sso_sessions (session_id, organization_id, connection_id)
           SELECT ?1, organization_id, id FROM sso_connections
            WHERE organization_id = ?2 AND id = ?3 AND enabled = 1 AND ${isAlive('?4')}`,
        )
        .bind(sid, claims.orgId, sso.connectionId, claims.userId),
      db.prepare(`${insert} WHERE EXISTS(SELECT 1 FROM sso_sessions WHERE session_id = ?1)`).bind(...values),
    ]);
    if (made?.meta.changes !== 1) return false;
  }
  const token = await signToken({ sid, sub: claims.userId, org: claims.orgId, role: claims.role, exp }, secret);
  setCookie(c, SESSION_COOKIE, token, { ...SESSION_COOKIE_ATTRIBUTES, maxAge: SESSION_TTL_SECONDS });
  // After the session cookie, which stays the first one an answer sets.
  await rememberDevice(c, secret, claims.userId);
  return true;
}
