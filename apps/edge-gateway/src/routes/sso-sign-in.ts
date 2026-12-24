import * as client from 'openid-client';
import { isAlive } from '../auth/being-deleted';
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../app-env';
import { sessionIdFromCookie, SESSION_COOKIE } from '../auth/principal';
import { sessionSecret, startSession, unconfigured } from '../auth/session-issue';
import { countMembers, findTeam, hasTeam } from '../billing/credit-checkout';
import { randomHex, sha256Hex, timingSafeEqualText } from '../crypto';
import { isUniqueViolation, readJson } from '../http';
import { limitSignIn } from '../rate-limit';
import { decideSso, provenEmail, type SsoDecision, type SsoRefusal, type Standing } from '../sso/decide';
import { stillProved } from '../sso/domain-proof';
import { discover, refused, SsoRefused } from '../sso/oidc';
import { ownHosts, publicFetch } from '../sso/public-fetch';
import { inOtherSharedOrg, ownsOutside } from '../sso/reach';
import { openSecret, usableSecretsKey } from '../sso/secret';
import { sameSitePath } from './hosted-sign-in';
import { publicAppUrl } from './signup';

/**
 * Signing in through a Team's own provider. Mounted under `/api/auth/sso`, public. The provider is asked to post its
 * answer, so no code or state is ever in a URL. Every failure says the same, and nothing is logged but a code.
 */
export const ssoSignInRoutes = new Hono<AppEnv>();

const STATE_COOKIE = 'gv_sso';
const STATE_SECONDS = 10 * 60;
/** `SameSite=None`, since the provider's post comes from another site. */
const STATE_COOKIE_ATTRIBUTES = { httpOnly: true, secure: true, sameSite: 'None', path: '/api/auth/sso' } as const;

const NO_SSO = 'Single sign-on is not available for that address. Sign in another way.';

interface Connection {
  readonly id: string;
  readonly issuer: string;
  readonly client_id: string;
  readonly client_secret_sealed: string;
  readonly enabled: number;
}

/** The hosted settings without which no sign-in can finish. */
function configured(c: Context<AppEnv>): boolean {
  return (c.env.PUBLIC_APP_URL ?? '').trim() !== '' && usableSecretsKey(c.env.SECRETS_ENCRYPTION_KEY?.trim());
}

const notConfigured = (c: Context<AppEnv>) =>
  c.json({ error: { code: 'UNCONFIGURED', message: 'single sign-on is not configured on this server' } }, 503);

const redirectUri = (c: Context<AppEnv>, orgId: string) =>
  `${publicAppUrl(c)}/api/auth/sso/callback/${encodeURIComponent(orgId)}`;

/** The organization's connection, while it is on and the Team is live. */
async function liveConnection(db: D1Database, orgId: string): Promise<Connection> {
  const connection = await db
    .prepare('SELECT id, issuer, client_id, client_secret_sealed, enabled FROM sso_connections WHERE organization_id = ?1')
    .bind(orgId)
    .first<Connection>();
  if (connection === null || connection.enabled !== 1) throw new SsoRefused('not_enabled');
  if (!hasTeam(await findTeam(db, orgId), Date.now())) throw new SsoRefused('no_team');
  return connection;
}

async function provider(c: Context<AppEnv>, orgId: string, connection: Connection): Promise<client.Configuration> {
  const secret = await openSecret(c.env.SECRETS_ENCRYPTION_KEY?.trim() ?? '', connection.client_secret_sealed, {
    orgId,
    connectionId: connection.id,
  });
  return discover(
    { issuer: connection.issuer, clientId: connection.client_id, clientSecret: secret },
    publicFetch(ownHosts(c.env, c.req.url)),
  );
}

export interface Linking {
  readonly userId: string;
  readonly sessionId: string;
}

/** Keeps what the callback needs, sets the state cookie and answers where the browser goes. */
export async function beginSsoSignIn(
  c: Context<AppEnv>,
  orgId: string,
  callbackUrl: unknown,
  linking?: Linking,
): Promise<Response> {
  if (!configured(c)) return notConfigured(c);
  const db = c.env.D1;
  const connection = await liveConnection(db, orgId);
  const configuration = await provider(c, orgId, connection);
  const state = client.randomState();
  const nonce = client.randomNonce();
  const verifier = client.randomPKCECodeVerifier();
  const now = Date.now();
  await db.batch([
    db.prepare('DELETE FROM sso_logins WHERE expires_at <= ?1').bind(now),
    db
      .prepare(
        `INSERT INTO sso_logins (state_hash, organization_id, connection_id, verifier, nonce, return_to, link_user_id,
                                 link_session_id, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      )
      .bind(
        await sha256Hex(state),
        orgId,
        connection.id,
        verifier,
        nonce,
        sameSitePath(callbackUrl),
        linking?.userId ?? null,
        linking?.sessionId ?? null,
        now + STATE_SECONDS * 1000,
      ),
  ]);
  const url = client.buildAuthorizationUrl(configuration, {
    redirect_uri: redirectUri(c, orgId),
    scope: 'openid email',
    response_mode: 'form_post',
    state,
    nonce,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
  });
  setCookie(c, STATE_COOKIE, state, { ...STATE_COOKIE_ATTRIBUTES, maxAge: STATE_SECONDS });
  c.header('cache-control', 'no-store');
  return c.json({ url: url.href });
}

/** Logs a code for a failure that has not logged its own. Never a message, which could carry what must not be kept. */
function noted(error: unknown): void {
  if (!(error instanceof SsoRefused)) refused('failed');
}

ssoSignInRoutes.post('/start', async (c) => {
  if (!configured(c)) return notConfigured(c);
  const limited = await limitSignIn(c, 'sso-start');
  if (limited !== undefined) return limited;
  if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
    return c.json({ error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'send JSON' } }, 415);
  }
  try {
    const body = await readJson<{ email?: unknown; callbackUrl?: unknown } | null>(c.req.raw);
    const email = typeof body?.email === 'string' && body.email.length <= 254 ? body.email.trim().toLowerCase() : '';
    const domain = email.slice(email.lastIndexOf('@') + 1);
    const holder = email.includes('@')
      ? await c.env.D1.prepare('SELECT organization_id FROM sso_domains WHERE domain = ?1 AND verified_at IS NOT NULL')
          .bind(domain)
          .first<{ organization_id: string }>()
      : null;
    if (holder === null) throw refused('no_domain');
    // Before DNS or the provider is asked anything.
    await liveConnection(c.env.D1, holder.organization_id);
    if (!(await stillProved(c.env.D1, holder.organization_id, domain, fetch, Date.now()))) throw refused('unproved');
    return await beginSsoSignIn(c, holder.organization_id, body?.callbackUrl);
  } catch (error) {
    noted(error);
    return c.json({ error: { code: 'NO_SSO', message: NO_SSO }, detail: NO_SSO }, 404);
  }
});

interface Login {
  readonly connection_id: string;
  readonly verifier: string;
  readonly nonce: string;
  readonly return_to: string;
  readonly link_user_id: string | null;
  readonly link_session_id: string | null;
}

/** Why the login page is told no. Everything else is `sso`, which says nothing about who or what exists. */
const PAGES: Partial<Record<SsoRefusal, string>> = {
  link_first: 'sso_link',
  other_organization: 'sso_other',
  seats: 'sso_seats',
};

class Refused extends SsoRefused {
  constructor(readonly reason: SsoRefusal) {
    super(reason);
    console.warn({ event: 'sso.refused', code: reason });
  }
}

ssoSignInRoutes.post('/callback/:orgId', async (c) => {
  if (!configured(c)) return notConfigured(c);
  const secret = sessionSecret(c);
  if (secret === undefined) return unconfigured(c);
  const limited = await limitSignIn(c, 'sso-callback');
  if (limited !== undefined) return limited;
  const appUrl = publicAppUrl(c);
  c.header('cache-control', 'no-store');
  try {
    const returnTo = await finish(c, secret, c.req.param('orgId'));
    return c.redirect(`${appUrl}${returnTo}`, 303);
  } catch (error) {
    noted(error);
    const page = (error instanceof Refused ? PAGES[error.reason] : undefined) ?? 'sso';
    return c.redirect(`${appUrl}/login?error=${page}`, 303);
  }
});

/** Answers the path to go on to, with the session cookie set, or throws. */
async function finish(c: Context<AppEnv>, secret: string, orgId: string): Promise<string> {
  const db = c.env.D1;
  const contentType = c.req.header('content-type') ?? '';
  if (!contentType.toLowerCase().startsWith('application/x-www-form-urlencoded')) throw refused('not_a_form');
  const body = await c.req.text();
  if (body.length > 16_384) throw refused('too_large');
  const state = new URLSearchParams(body).get('state') ?? '';
  const cookie = getCookie(c, STATE_COOKIE) ?? '';
  if (state === '' || !timingSafeEqualText(cookie, state)) throw refused('wrong_browser');
  deleteCookie(c, STATE_COOKIE, STATE_COOKIE_ATTRIBUTES);
  // Spent before anything in the answer is read, so a state works once whatever it brings.
  const login = await db
    .prepare('DELETE FROM sso_logins WHERE state_hash = ?1 AND organization_id = ?2 AND expires_at > ?3 RETURNING *')
    .bind(await sha256Hex(state), orgId, Date.now())
    .first<Login>();
  if (login === null) throw refused('unknown_state');

  const connection = await liveConnection(db, orgId);
  if (connection.id !== login.connection_id) throw refused('connection_changed');
  const domains = await db
    .prepare('SELECT domain FROM sso_domains WHERE organization_id = ?1 AND verified_at IS NOT NULL')
    .bind(orgId)
    .all<{ domain: string }>();
  const configuration = await provider(c, orgId, connection);
  const tokens = await client.authorizationCodeGrant(
    configuration,
    new Request(redirectUri(c, orgId), { method: 'POST', headers: { 'content-type': contentType }, body }),
    { pkceCodeVerifier: login.verifier, expectedState: state, expectedNonce: login.nonce, idTokenExpected: true },
  );
  const claims = tokens.claims();
  if (claims === undefined || claims.sub === '') throw refused('no_id_token');

  const proven = provenEmail(connection.issuer, claims, domains.results.map((row) => row.domain));
  if ('refuse' in proven) throw new Refused(proven.refuse);
  // The one domain this address is on is asked about again when its proof is old.
  const domain = proven.email.slice(proven.email.indexOf('@') + 1);
  if (!(await stillProved(db, orgId, domain, fetch, Date.now()))) throw refused('unproved');

  const signIn: SignIn = { orgId, connection, subject: claims.sub, email: proven.email, login };
  let userId: string;
  try {
    userId = await enter(c, signIn);
  } catch (error) {
    // Another sign-in wrote the same person or identity first: what is there now is decided on, once.
    if (!isUniqueViolation(error)) throw error;
    userId = await enter(c, signIn);
  }

  const member = await db
    .prepare('SELECT role FROM organization_members WHERE organization_id = ?1 AND user_id = ?2')
    .bind(orgId, userId)
    .first<{ role: string }>();
  if (member === null) throw new Refused('not_member');
  const role = member.role === 'owner' ? 'owner' : 'member';
  const started = await startSession(c, secret, { userId, orgId, role }, true, { connectionId: connection.id });
  if (!started) throw refused('connection_changed');
  return login.return_to;
}

interface SignIn {
  readonly orgId: string;
  readonly connection: Connection;
  readonly subject: string;
  readonly email: string;
  readonly login: Login;
}

async function standing(db: D1Database, orgId: string, userId: string, removed: boolean): Promise<Standing> {
  const member = await db
    .prepare('SELECT 1 FROM organization_members WHERE organization_id = ?1 AND user_id = ?2')
    .bind(orgId, userId)
    .first();
  return { userId, removed, isMember: member !== null, inOtherSharedOrg: await inOtherSharedOrg(db, userId, orgId) };
}

/** The person linking, while the session that asked is still theirs and live. */
async function linkingPerson(c: Context<AppEnv>, signIn: SignIn): Promise<(Standing & { email: string }) | null> {
  const { link_user_id: userId, link_session_id: sessionId } = signIn.login;
  if (userId === null) return null;
  const db = c.env.D1;
  const row = await db
    .prepare(
      `SELECT u.email FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = ?1 AND s.user_id = ?2 AND s.revoked_at IS NULL AND s.expires_at > unixepoch()
          AND NOT EXISTS(SELECT 1 FROM sso_sessions x WHERE x.session_id = s.id)`,
    )
    .bind(sessionId, userId)
    .first<{ email: string }>();
  if (row === null) throw refused('session_ended');
  const removed = await db
    .prepare('SELECT 1 FROM sso_identities WHERE organization_id = ?1 AND user_id = ?2 AND removed_at IS NOT NULL')
    .bind(signIn.orgId, userId)
    .first();
  const who = await standing(db, signIn.orgId, userId, removed !== null);
  // What they hold of their own elsewhere: the provider was never trusted with it.
  const outside = await ownsOutside(db, userId, signIn.orgId);
  return { ...who, inOtherSharedOrg: who.inOtherSharedOrg || outside !== undefined, email: row.email.toLowerCase() };
}

async function alive(db: D1Database, userId: string): Promise<boolean> {
  const row = await db.prepare(`SELECT ${isAlive('?1')} AS alive`).bind(userId).first<{ alive: number }>();
  return row?.alive === 1;
}

/** Decides who this is and writes what that takes. Answers the user to sign in, or throws. */
async function enter(c: Context<AppEnv>, signIn: SignIn): Promise<string> {
  const db = c.env.D1;
  const { orgId, connection, subject, email } = signIn;
  const known = await db
    .prepare(
      `SELECT i.user_id, i.removed_at, u.id AS account FROM sso_identities i LEFT JOIN users u ON u.id = i.user_id
        WHERE i.organization_id = ?1 AND i.issuer = ?2 AND i.subject = ?3`,
    )
    .bind(orgId, connection.issuer, subject)
    .first<{ user_id: string; removed_at: number | null; account: string | null }>();
  let identity: Standing | null = null;
  if (known !== null && (known.account !== null || known.removed_at !== null)) {
    identity = await standing(db, orgId, known.user_id, known.removed_at !== null);
  } else if (known !== null) {
    await db.prepare('DELETE FROM sso_identities WHERE organization_id = ?1 AND user_id = ?2').bind(orgId, known.user_id).run();
  }
  const account = await db.prepare('SELECT id FROM users WHERE lower(email) = ?1').bind(email).first<{ id: string }>();
  // Before anything is written for them: nobody being deleted signs in, or is linked or joined to anything.
  for (const userId of [identity?.userId, account?.id]) {
    if (userId !== undefined && !(await alive(db, userId))) throw new Refused('removed');
  }
  if (identity === null && account !== null) {
    // A removed person is known by their account too, whatever subject or issuer the provider now gives them.
    const removed = await db
      .prepare('SELECT 1 FROM sso_identities WHERE organization_id = ?1 AND user_id = ?2 AND removed_at IS NOT NULL')
      .bind(orgId, account.id)
      .first();
    if (removed !== null) throw new Refused('removed');
  }
  const team = await findTeam(db, orgId);
  const seats = Math.max(team?.seats ?? 1, 1);
  const decision: SsoDecision = decideSso({
    identity,
    accountWithEmail: account?.id ?? null,
    linking: await linkingPerson(c, signIn),
    email,
    members: await countMembers(db, orgId),
    seats,
  });
  if (decision.kind === 'refuse') throw new Refused(decision.reason);
  if (decision.kind === 'sign_in') return decision.userId;
  if (decision.kind === 'link') {
    await linkAccount(db, signIn, decision.userId);
    return decision.userId;
  }
  return createAccount(db, signIn);
}

/** True in the statement only while the connection read at the start is still the organization's, and on. */
const STILL_ON = 'EXISTS(SELECT 1 FROM sso_connections WHERE organization_id = ?1 AND id = ?2 AND enabled = 1)';

/** Connects an existing account, in place of any identity it had here. A removal is never replaced. */
async function linkAccount(db: D1Database, signIn: SignIn, userId: string): Promise<void> {
  const { orgId, connection, subject } = signIn;
  await db.batch([
    db
      .prepare(`DELETE FROM sso_identities WHERE organization_id = ?1 AND user_id = ?3 AND removed_at IS NULL AND ${STILL_ON}`)
      .bind(orgId, connection.id, userId),
    db
      .prepare(
        `INSERT INTO sso_identities (organization_id, issuer, subject, user_id, linked_by, created_at)
         SELECT ?1, ?3, ?4, ?5, 'self', ?6 WHERE ${STILL_ON}`,
      )
      .bind(orgId, connection.id, connection.issuer, subject, userId, Date.now()),
  ]);
}

/** A free username from the address: its first part, and a few characters that make it nobody else's. */
function usernameFor(email: string): string {
  const base = email
    .slice(0, email.indexOf('@'))
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 30);
  // `deleted-...` is what a deleted account is left with.
  return `${base === '' || `${base}-`.startsWith('deleted-') ? 'member' : base}-${randomHex(4)}`;
}

/**
 * A new account and its own workspace, then its place in the team, in one transaction. Every insert asks for the seat
 * the last one takes, so nothing at all is written when there is none. The seat rule is the one billing holds: every
 * member counts against the seats bought.
 */
async function createAccount(db: D1Database, signIn: SignIn): Promise<string> {
  const { orgId, connection, subject, email } = signIn;
  const personalId = `org-${randomHex(8)}`;
  const userId = `usr-${randomHex(8)}`;
  const username = usernameFor(email);
  const now = Date.now();
  const room = `${STILL_ON}
    AND (SELECT COUNT(*) FROM organization_members WHERE organization_id = ?1)
        < coalesce((SELECT max(seats, 1) FROM team_subscriptions WHERE org_id = ?1), 1)`;
  const insert = (sql: string, ...values: (string | number)[]) =>
    db.prepare(`${sql} WHERE ${room}`).bind(orgId, connection.id, ...values);
  const results = await db.batch([
    insert(
      `INSERT INTO organizations (id, name, slug, tier, is_personal, plan, max_members, subscription_status, has_used_pro_trial)
       SELECT ?3, ?4, ?4, 'pro', 1, 'free', 1, 'none', 0`,
      personalId,
      username,
    ),
    insert(
      `INSERT INTO users (id, org_id, email, username, role, password_hash, email_verified_at, terms_accepted_at,
                          passkey_required, created_at, updated_at)
       SELECT ?3, ?4, ?5, ?6, 'owner', NULL, ?7, ?7, 0, ?7, ?7`,
      userId,
      personalId,
      email,
      username,
      now,
    ),
    insert("INSERT INTO organization_members (organization_id, user_id, role) SELECT ?3, ?4, 'owner'", personalId, userId),
    insert(
      `INSERT INTO sso_identities (organization_id, issuer, subject, user_id, linked_by, created_at)
       SELECT ?1, ?3, ?4, ?5, 'jit', ?6`,
      connection.issuer,
      subject,
      userId,
      now,
    ),
    insert("INSERT INTO organization_members (organization_id, user_id, role) SELECT ?1, ?3, 'member'", userId),
  ]);
  if (results.at(-1)?.meta.changes !== 1) {
    if ((await countMembers(db, orgId)) >= Math.max((await findTeam(db, orgId))?.seats ?? 1, 1)) throw new Refused('seats');
    throw refused('connection_changed');
  }
  return userId;
}
