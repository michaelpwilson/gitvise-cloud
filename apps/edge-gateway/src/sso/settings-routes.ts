import { GalelightError } from '@galelight/core';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { AppEnv } from '../app-env';
import { requireOwner, SESSION_COOKIE, sessionIdFromCookie } from '../auth/principal';
import { accountFor } from '../billing/credit-routes';
import { findTeam, hasTeam } from '../billing/credit-checkout';
import { base64url, randomBytes } from '../crypto';
import { isUniqueViolation, readJson } from '../http';
import { limitSignIn, tooManyRequests } from '../rate-limit';
import { beginSsoSignIn } from '../routes/sso-sign-in';
import { publicAppUrl } from '../routes/signup';
import { owedAudit } from './audit';
import { challengeRecord, checkDomainRecord, claimableDomain, unprove, type DomainClaim } from './domain-proof';
import { discover, issuerAllowed, microsoftSignIn, refused, SsoRefused } from './oidc';
import { ownHosts, publicFetch, publicHttpsUrl } from './public-fetch';
import type { GatewayEnv } from '../env';
import { inOtherSharedOrg, ownsOutside } from './reach';
import { openSecret, sealSecret, usableSecretsKey } from './secret';

/**
 * A Team organization's single sign-on settings. Mounted under `/api/sso`, behind `requireSession`. The role is read
 * from `organization_members` on every request. Anyone outside the organization, and every request about a personal
 * one, gets the answer an organization that does not exist gets.
 */
export const ssoSettingsRoutes = new Hono<AppEnv>();

/** Each claim can be verified, and each verification asks DNS up to twice. */
const MAX_DOMAINS = 20;
const VERIFIES_PER_MINUTE = 10;
/** Each save asks the provider, and may wait ten seconds for it. */
const SAVES_PER_MINUTE = 10;

/** Counts against the organization, on an atomic KV entry. A 429 when it is over, and undefined otherwise. */
async function overLimit(c: Context<AppEnv>, name: string, max: number, message: string): Promise<Response | undefined> {
  const counter = c.env.KV_ENTRIES.getByName(`gateway:${name}:${c.get('principal').orgId}`);
  if ((await counter.increment(1, 60_000)) <= max) return undefined;
  return tooManyRequests(c, message, await counter.remainingMs());
}

/**
 * Ends the sessions an organization's connection made, and its sign-ins on their way, when `when` holds (`?1` is the
 * organization, `values` are bound from `?2`). The marks in `sso_sessions` stay: a session without its mark would be
 * an unrestricted one.
 */
function endSessions(db: D1Database, orgId: string, when = '1', ...values: readonly string[]): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE sessions SET revoked_at = unixepoch()
          WHERE revoked_at IS NULL AND id IN (SELECT session_id FROM sso_sessions WHERE organization_id = ?1) AND ${when}`,
      )
      .bind(orgId, ...values),
    db.prepare(`DELETE FROM sso_logins WHERE organization_id = ?1 AND ${when}`).bind(orgId, ...values),
  ];
}

/** Who has a live session that the organization's connection made. Asked before `endSessions`. */
async function signedInBy(db: D1Database, orgId: string): Promise<string[]> {
  const rows = await db
    .prepare(
      `SELECT DISTINCT s.user_id FROM sso_sessions x JOIN sessions s ON s.id = x.session_id
        WHERE x.organization_id = ?1 AND s.revoked_at IS NULL AND s.expires_at > unixepoch()`,
    )
    .bind(orgId)
    .all<{ user_id: string }>();
  return rows.results.map((row) => row.user_id);
}

/**
 * Closes their notification sockets once their sessions are ended. Chat and editor sockets cannot be listed: their
 * rooms ask again before anything more is sent (`ssoEndedBefore`).
 */
async function closeSockets(env: GatewayEnv, userIds: readonly string[]): Promise<void> {
  await Promise.allSettled(
    userIds.map((id) => env.USER_NOTIFICATIONS.getByName(id).fetch('https://user-notifications.internal/close', { method: 'POST' })),
  );
}

const member = accountFor(true, (c) => c.req.param('orgId') ?? '');

const shared: MiddlewareHandler<AppEnv> = async (c, next) => {
  const org = await c.env.D1.prepare('SELECT is_personal FROM organizations WHERE id = ?1')
    .bind(c.get('principal').orgId)
    .first<{ is_personal: number }>();
  if (org === null || org.is_personal !== 0) return c.json({ error: { code: 'NOT_FOUND', message: 'no such organization' } }, 404);
  return next();
};

const NO_PASSWORD_WARNING =
  'People whose account was created by single sign-on have no password. They use Forgot password on the sign-in page, then connect again.';

/** Whether single sign-on has made an account here that still signs in only that way. */
async function madeAccounts(db: D1Database, orgId: string): Promise<boolean> {
  return (
    (await db
      .prepare("SELECT 1 FROM sso_identities WHERE organization_id = ?1 AND linked_by = 'jit' AND removed_at IS NULL LIMIT 1")
      .bind(orgId)
      .first()) !== null
  );
}

async function teamActive(db: D1Database, orgId: string): Promise<boolean> {
  return hasTeam(await findTeam(db, orgId), Date.now());
}

const requireTeam: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!(await teamActive(c.env.D1, c.get('principal').orgId))) {
    return c.json({ error: { code: 'TEAM_REQUIRED', message: 'single sign-on needs a Team: buy seats on the billing page' } }, 402);
  }
  return next();
};

ssoSettingsRoutes.get('/orgs/:orgId', member, shared, async (c) => {
  const { orgId, userId, role } = c.get('principal');
  const db = c.env.D1;
  const active = await teamActive(db, orgId);
  const connection = await db
    .prepare('SELECT issuer, client_id, client_secret_sealed, enabled FROM sso_connections WHERE organization_id = ?1')
    .bind(orgId)
    .first<{ issuer: string; client_id: string; client_secret_sealed: string; enabled: number }>();
  const linked =
    (await db
      .prepare('SELECT 1 FROM sso_identities WHERE organization_id = ?1 AND user_id = ?2 AND removed_at IS NULL')
      .bind(orgId, userId)
      .first()) !== null;
  if (role !== 'owner') return c.json({ enabled: active && connection?.enabled === 1, linked });
  // The provider posts codes to the callback, so it is never built from the origin a request happened to use.
  if ((c.env.PUBLIC_APP_URL ?? '').trim() === '') {
    return c.json({ error: { code: 'UNCONFIGURED', message: 'single sign-on is not configured on this server' } }, 503);
  }

  const domains = await db
    .prepare('SELECT domain, token, verified_at FROM sso_domains WHERE organization_id = ?1 ORDER BY domain')
    .bind(orgId)
    .all<{ domain: string; token: string; verified_at: number | null }>();
  const removed = await db
    .prepare(
      `SELECT i.user_id AS userId, u.username FROM sso_identities i LEFT JOIN users u ON u.id = i.user_id
        WHERE i.organization_id = ?1 AND i.removed_at IS NOT NULL ORDER BY i.removed_at`,
    )
    .bind(orgId)
    .all<{ userId: string; username: string | null }>();
  return c.json({
    teamActive: active,
    callbackUrl: `${publicAppUrl(c)}/api/auth/sso/callback/${encodeURIComponent(orgId)}`,
    domains: domains.results.map((row) => ({
      domain: row.domain,
      verified: row.verified_at !== null,
      record: challengeRecord(row.domain, row.token),
    })),
    connection:
      connection === null
        ? null
        : {
            issuer: connection.issuer,
            clientId: connection.client_id,
            hasSecret: connection.client_secret_sealed !== '',
            enabled: connection.enabled === 1,
          },
    linked,
    removed: removed.results,
    ...((await madeAccounts(db, orgId)) ? { warning: NO_PASSWORD_WARNING } : {}),
  });
});

/** Claims a domain, unproved. Claiming it again gives back the same record to publish. */
ssoSettingsRoutes.post('/orgs/:orgId/domains', member, shared, requireOwner, requireTeam, async (c) => {
  const { orgId } = c.get('principal');
  const body = await readJson<{ domain?: unknown } | null>(c.req.raw);
  const domain = typeof body?.domain === 'string' ? claimableDomain(body.domain) : undefined;
  if (domain === undefined) {
    throw new GalelightError('INVALID_REQUEST', 'domain must be one your organization owns, such as example.com: public mail domains cannot be claimed');
  }
  const added = await c.env.D1.prepare(
    `INSERT INTO sso_domains (organization_id, domain, token, created_at)
     SELECT ?1, ?2, ?3, ?4
      WHERE (SELECT count(*) FROM sso_domains WHERE organization_id = ?1) < ?5
         OR EXISTS (SELECT 1 FROM sso_domains WHERE organization_id = ?1 AND domain = ?2)
       ON CONFLICT (organization_id, domain) DO NOTHING`,
  )
    .bind(orgId, domain, base64url(randomBytes(32)), Date.now(), MAX_DOMAINS)
    .run();
  const row = await c.env.D1.prepare('SELECT token, verified_at FROM sso_domains WHERE organization_id = ?1 AND domain = ?2')
    .bind(orgId, domain)
    .first<{ token: string; verified_at: number | null }>();
  if (row === null) {
    throw new GalelightError('CONFLICT', `an organization can hold ${MAX_DOMAINS} domains: remove one before adding another`);
  }
  return c.json(
    { domain, verified: row.verified_at !== null, record: challengeRecord(domain, row.token) },
    added.meta.changes > 0 ? 201 : 200,
  );
});

/**
 * Looks for the record now. A domain another organization holds moves here only when DNS clearly says the holder's
 * record is gone, however recently it was last seen.
 */
ssoSettingsRoutes.post('/orgs/:orgId/domains/:domain/verify', member, shared, requireOwner, requireTeam, async (c) => {
  const { orgId, userId } = c.get('principal');
  const over = await overLimit(c, 'sso-verify', VERIFIES_PER_MINUTE, 'Too many domain checks. Wait a minute and try again.');
  if (over !== undefined) return over;
  const db = c.env.D1;
  const claim = await db
    .prepare('SELECT organization_id, domain, token FROM sso_domains WHERE organization_id = ?1 AND domain = ?2')
    .bind(orgId, c.req.param('domain').toLowerCase())
    .first<DomainClaim>();
  if (claim === null) return c.json({ error: { code: 'NOT_FOUND', message: 'no such domain' } }, 404);

  const now = Date.now();
  const state = await checkDomainRecord(claim.domain, claim.token, fetch);
  if (state === 'unknown') throw new GalelightError('CONFLICT', 'DNS did not give a clear answer: try again in a few minutes');
  if (state === 'missing') {
    await unprove(db, claim, now).run();
    const { name } = challengeRecord(claim.domain, claim.token);
    throw new GalelightError('CONFLICT', `the TXT record was not found at ${name}: a new DNS record can take some minutes to appear`);
  }

  const holder = await db
    .prepare('SELECT organization_id, domain, token FROM sso_domains WHERE domain = ?1 AND organization_id <> ?2 AND verified_at IS NOT NULL')
    .bind(claim.domain, orgId)
    .first<DomainClaim>();
  const taken = 'another organization has proved this domain';
  if (holder !== null && (await checkDomainRecord(holder.domain, holder.token, fetch)) !== 'missing') {
    throw new GalelightError('CONFLICT', taken);
  }
  const prove = db
    .prepare('UPDATE sso_domains SET verified_at = ?4, checked_at = ?4 WHERE organization_id = ?1 AND domain = ?2 AND token = ?3')
    .bind(orgId, claim.domain, claim.token, now);
  let proved: D1Result | undefined;
  try {
    // One transaction, so the domain is never held by two, and the holder is not unproved unless this one is proved.
    const recorded = owedAudit(
      db,
      orgId,
      'sso.domain_verified',
      `SELECT json_object('actorId', ?6, 'domain', domain) AS data FROM sso_domains
        WHERE organization_id = ?2 AND domain = ?7 AND verified_at = ?8`,
      userId,
      claim.domain,
      now,
    );
    // The organization that loses the domain has it on its own log. Who took it is not named there.
    const moved =
      holder === null
        ? []
        : [
            unprove(db, holder, now),
            prove,
            recorded,
            owedAudit(
              db,
              holder.organization_id,
              'sso.domain_lost',
              `SELECT json_object('domain', ?6) AS data FROM sso_domains
                WHERE organization_id = ?7 AND domain = ?6 AND verified_at = ?8`,
              claim.domain,
              orgId,
              now,
            ),
          ];
    proved = (await db.batch(holder === null ? [prove, recorded] : moved))[holder === null ? 0 : 1];
  } catch (error) {
    if (isUniqueViolation(error)) throw new GalelightError('CONFLICT', taken);
    throw error;
  }
  if (proved?.meta.changes !== 1) throw new GalelightError('CONFLICT', 'the domain was removed while it was being checked: add it again');
  return c.json({ domain: claim.domain, verified: true });
});

ssoSettingsRoutes.delete('/orgs/:orgId/domains/:domain', member, shared, requireOwner, async (c) => {
  const { orgId, userId } = c.get('principal');
  const db = c.env.D1;
  const domain = c.req.param('domain').toLowerCase();
  const [, removed] = await db.batch([
    owedAudit(
      db,
      orgId,
      'sso.domain_removed',
      `SELECT json_object('actorId', ?6, 'domain', domain) AS data FROM sso_domains WHERE organization_id = ?2 AND domain = ?7`,
      userId,
      domain,
    ),
    db.prepare('DELETE FROM sso_domains WHERE organization_id = ?1 AND domain = ?2').bind(orgId, domain),
  ]);
  if (removed?.meta.changes === 0) return c.json({ error: { code: 'NOT_FOUND', message: 'no such domain' } }, 404);
  return c.body(null, 204);
});

const invalid = (message: string) => new GalelightError('INVALID_REQUEST', message);

/** A required piece of text from the body, of a sensible length. */
function textField(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value === '' || value.length > max) throw invalid(`${name} must be text of at most ${max} characters`);
  return value;
}

/** The issuer as a URL we may ask, or a refusal. Checked before anything is opened or sent. */
function issuerUrl(raw: string, own: readonly string[]): URL {
  let microsoft = false;
  try {
    const url = publicHttpsUrl(raw, own);
    if (issuerAllowed(url)) return url;
    microsoft = microsoftSignIn(url.hostname);
  } catch {
    // Refused below, with the same code.
  }
  refused('issuer_not_allowed');
  const hint = microsoft
    ? 'use https://login.microsoftonline.com/<directory ID>/v2.0'
    : 'issuer must be the public https address of your own identity provider';
  throw invalid(`${hint} (issuer_not_allowed)`);
}

/**
 * Saves the provider, once discovery against it succeeds. Without a `clientSecret` the saved one is kept, and only for
 * the saved issuer: it is never sent to a provider it was not given for.
 */
ssoSettingsRoutes.put('/orgs/:orgId/connection', member, shared, requireOwner, requireTeam, async (c) => {
  const { orgId, userId } = c.get('principal');
  const over = await overLimit(c, 'sso-save', SAVES_PER_MINUTE, 'Too many saves. Wait a minute and try again.');
  if (over !== undefined) return over;
  const key = c.env.SECRETS_ENCRYPTION_KEY?.trim();
  if (!usableSecretsKey(key)) {
    return c.json({ error: { code: 'UNCONFIGURED', message: 'single sign-on is not configured on this server' } }, 503);
  }
  const body = await readJson<{ issuer?: unknown; clientId?: unknown; clientSecret?: unknown; enabled?: unknown } | null>(c.req.raw);
  const clientId = textField(body?.clientId, 'clientId', 512);
  const given = body?.clientSecret === undefined ? undefined : textField(body.clientSecret, 'clientSecret', 4096);
  const enabled = body?.enabled;
  if (typeof enabled !== 'boolean') throw invalid('enabled must be true or false');
  const own = ownHosts(c.env, c.req.url);
  const issuer = issuerUrl(textField(body?.issuer, 'issuer', 2048), own);

  const db = c.env.D1;
  const current = await db
    .prepare('SELECT id, issuer, client_secret_sealed, updated_at FROM sso_connections WHERE organization_id = ?1')
    .bind(orgId)
    .first<{ id: string; issuer: string; client_secret_sealed: string; updated_at: number }>();
  const kept = current !== null && new URL(current.issuer).href === issuer.href ? current : undefined;

  let secret = given;
  if (secret === undefined) {
    if (kept === undefined) throw invalid('clientSecret is needed for a new issuer');
    try {
      secret = await openSecret(key, kept.client_secret_sealed, { orgId, connectionId: kept.id });
    } catch {
      refused('secret_unreadable');
      throw new GalelightError('CONFLICT', 'the saved client secret could not be read: enter it again');
    }
  }

  let found: string;
  try {
    const configuration = await discover({ issuer: issuer.href, clientId, clientSecret: secret }, publicFetch(own));
    // Kept as the provider writes it, which is what its ID tokens will carry.
    found = configuration.serverMetadata().issuer;
  } catch (error) {
    if (!(error instanceof SsoRefused)) throw error;
    throw invalid(`the identity provider could not be used (${error.code}): check the issuer`);
  }

  const connectionId = kept?.id ?? crypto.randomUUID();
  const sealed = await sealSecret(key, secret, { orgId, connectionId });
  // Later than the row read, even within one millisecond, so a save that read the same row no longer matches it.
  const savedAt = Math.max(Date.now(), (current?.updated_at ?? 0) + 1);
  const values = [orgId, connectionId, found, clientId, sealed, enabled ? 1 : 0, userId, savedAt] as const;
  // Written only over the connection read above, so a save that raced this one is not half replaced.
  const write =
    current === null
      ? db
          .prepare(
            `INSERT INTO sso_connections (organization_id, id, issuer, client_id, client_secret_sealed, enabled, updated_by, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT (organization_id) DO NOTHING`,
          )
          .bind(...values)
      : db
          .prepare(
            `UPDATE sso_connections SET id = ?2, issuer = ?3, client_id = ?4, client_secret_sealed = ?5, enabled = ?6,
                    updated_by = ?7, updated_at = ?8
              WHERE organization_id = ?1 AND id = ?9 AND updated_at = ?10`,
          )
          .bind(...values, current.id, current.updated_at);
  // Read before the write, which drops the identities of the issuer being left.
  const strands = current !== null && current.issuer !== found && (await madeAccounts(db, orgId));
  const ends = !enabled || current?.issuer !== found;
  const signedIn = ends ? await signedInBy(db, orgId) : [];
  // In one transaction: the identities of any other issuer than the one now saved go, but for the removed ones.
  const [written] = await db.batch([
    write,
    db
      .prepare(
        `DELETE FROM sso_identities WHERE organization_id = ?1 AND removed_at IS NULL
            AND issuer IS NOT (SELECT issuer FROM sso_connections WHERE organization_id = ?1)`,
      )
      .bind(orgId),
    // Only the save that wrote holds this sealed value, which no other save makes again.
    owedAudit(
      db,
      orgId,
      'sso.connection_saved',
      `SELECT json_object('actorId', ?6, 'issuer', issuer, 'enabled', json(CASE enabled WHEN 1 THEN 'true' ELSE 'false' END)) AS data
         FROM sso_connections WHERE organization_id = ?2 AND client_secret_sealed = ?7`,
      userId,
      sealed,
    ),
    // Turned off, or another provider: what the old connection signed in is signed out. Only by the save that wrote.
    ...(!ends
      ? []
      : endSessions(db, orgId, 'EXISTS (SELECT 1 FROM sso_connections WHERE organization_id = ?1 AND client_secret_sealed = ?2)', sealed)),
  ]);
  if (written?.meta.changes !== 1) throw new GalelightError('CONFLICT', 'the connection changed while it was being saved: try again');
  await closeSockets(c.env, signedIn);
  // A new provider names people differently, so a removal is then known only by the person's account and address.
  const stale = await db
    .prepare('SELECT 1 FROM sso_identities WHERE organization_id = ?1 AND removed_at IS NOT NULL AND issuer <> ?2 LIMIT 1')
    .bind(orgId, found)
    .first();
  const warnings = [
    ...(strands ? [NO_PASSWORD_WARNING] : []),
    ...(stale === null ? [] : ['People removed earlier stay out while this provider gives the same email address for them.']),
  ];
  return c.json({ issuer: found, clientId, hasSecret: true, enabled, ...(warnings.length === 0 ? {} : { warning: warnings.join(' ') }) });
});

/** Removes the provider, with or without a Team. People an owner removed stay removed. */
ssoSettingsRoutes.delete('/orgs/:orgId/connection', member, shared, requireOwner, async (c) => {
  const { orgId, userId } = c.get('principal');
  const db = c.env.D1;
  const signedIn = await signedInBy(db, orgId);
  await db.batch([
    owedAudit(
      db,
      orgId,
      'sso.connection_removed',
      `SELECT json_object('actorId', ?6, 'issuer', issuer) AS data FROM sso_connections WHERE organization_id = ?2`,
      userId,
    ),
    db.prepare('DELETE FROM sso_connections WHERE organization_id = ?1').bind(orgId),
    ...endSessions(db, orgId),
    db.prepare('DELETE FROM sso_identities WHERE organization_id = ?1 AND removed_at IS NULL').bind(orgId),
  ]);
  await closeSockets(c.env, signedIn);
  return c.body(null, 204);
});

/**
 * Starts connecting the caller's own account to the provider. Refused here, with the reason, for a person single sign-on
 * would never let in: whoever runs the provider must not reach what is theirs or another organization's.
 */
ssoSettingsRoutes.post('/orgs/:orgId/link', member, shared, requireTeam, async (c) => {
  const { orgId, userId } = c.get('principal');
  const limited = await limitSignIn(c, 'sso-start');
  if (limited !== undefined) return limited;
  const db = c.env.D1;
  const body = await readJson<{ callbackUrl?: unknown } | null>(c.req.raw);
  const held = await ownsOutside(db, userId, orgId);
  if (held !== undefined) {
    throw new GalelightError(
      'CONFLICT',
      `You have ${held}, which your company\u2019s identity provider must not reach, so keep signing in with your password or passkey, or remove or move these things first.`,
    );
  }
  if (await inOtherSharedOrg(db, userId, orgId)) {
    throw new GalelightError('CONFLICT', 'You also have access outside this organization, so keep signing in with your password or passkey.');
  }
  const sessionId = await sessionIdFromCookie(c.env, getCookie(c, SESSION_COOKIE));
  if (sessionId === undefined) throw new GalelightError('CONFLICT', 'sign in again, then connect single sign-on');
  try {
    return await beginSsoSignIn(c, orgId, body?.callbackUrl, { userId, sessionId });
  } catch (error) {
    if (!(error instanceof SsoRefused)) refused('failed');
    throw new GalelightError('CONFLICT', 'single sign-on could not be started: ask an owner to check the settings');
  }
});

/**
 * Disconnects the caller's own single sign-on, and ends the sessions it made for them. Only with a password or a
 * passkey on the account, so nobody is left with no way in. A removal by an owner is not a link and stays.
 *
 * No membership is asked for: it touches only the caller's own rows, and a person who has left the organization must
 * still be able to take its provider off their account.
 */
ssoSettingsRoutes.delete('/orgs/:orgId/link', async (c) => {
  const orgId = c.req.param('orgId');
  const { userId } = c.get('principal');
  const db = c.env.D1;
  const other = await db
    .prepare('SELECT 1 FROM users WHERE id = ?1 AND (password_hash IS NOT NULL OR json_array_length(webauthn_credentials) > 0)')
    .bind(userId)
    .first();
  if (other === null) {
    throw new GalelightError('CONFLICT', 'set a password or add a passkey first, or you could not sign in again');
  }
  const [, removed] = await db.batch([
    owedAudit(
      db,
      orgId,
      'sso.account_unlinked',
      `SELECT json_object('actorId', ?6) AS data FROM sso_identities
        WHERE organization_id = ?2 AND user_id = ?6 AND removed_at IS NULL`,
      userId,
    ),
    db.prepare('DELETE FROM sso_identities WHERE organization_id = ?1 AND user_id = ?2 AND removed_at IS NULL').bind(orgId, userId),
    db
      .prepare(
        `UPDATE sessions SET revoked_at = unixepoch()
          WHERE user_id = ?2 AND revoked_at IS NULL AND id IN (SELECT session_id FROM sso_sessions WHERE organization_id = ?1)`,
      )
      .bind(orgId, userId),
  ]);
  if (removed?.meta.changes === 0) return c.json({ error: { code: 'NOT_FOUND', message: 'your account is not connected' } }, 404);
  return c.body(null, 204);
});

/** Clears a removal, whichever provider it names, so that person may sign in with single sign-on again. */
ssoSettingsRoutes.delete('/orgs/:orgId/removed/:userId', member, shared, requireOwner, async (c) => {
  const { orgId, userId } = c.get('principal');
  const db = c.env.D1;
  const person = c.req.param('userId');
  const saved = '(SELECT issuer FROM sso_connections WHERE organization_id = ?1)';
  const [, forgotten, restored] = await db.batch([
    owedAudit(
      db,
      orgId,
      'sso.removal_cleared',
      `SELECT json_object('actorId', ?6, 'userId', user_id) AS data FROM sso_identities
        WHERE organization_id = ?2 AND user_id = ?7 AND removed_at IS NOT NULL`,
      userId,
      person,
    ),
    // Only an account single sign-on made gets its identity back: it has no password, so this is how it is let back in.
    // A connection the person made themselves goes, or apps/api would keep them from joining anyone else; they connect
    // again from their own session. So does anyone who has since set a password or a passkey: the account is theirs now,
    // and nothing is to tie it back to the provider. An identity from a provider that is no longer saved goes too.
    db
      .prepare(
        `DELETE FROM sso_identities WHERE organization_id = ?1 AND user_id = ?2 AND removed_at IS NOT NULL
            AND (issuer IS NOT ${saved} OR linked_by <> 'jit'
              OR EXISTS(SELECT 1 FROM users u WHERE u.id = sso_identities.user_id
                         AND (u.password_hash IS NOT NULL OR json_array_length(u.webauthn_credentials) > 0)))`,
      )
      .bind(orgId, person),
    db
      .prepare('UPDATE sso_identities SET removed_at = NULL WHERE organization_id = ?1 AND user_id = ?2 AND removed_at IS NOT NULL')
      .bind(orgId, person),
  ]);
  if (forgotten?.meta.changes === 0 && restored?.meta.changes === 0) return c.json({ error: { code: 'NOT_FOUND', message: 'no such removed person' } }, 404);
  return c.body(null, 204);
});
