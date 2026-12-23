import { GalelightError } from '@galelight/core';
import { Hono, type MiddlewareHandler } from 'hono';
import type { AppEnv } from '../app-env';
import { requireOwner } from '../auth/principal';
import { accountFor } from '../billing/credit-routes';
import { findTeam, hasTeam } from '../billing/credit-checkout';
import { base64url, randomBytes } from '../crypto';
import { isUniqueViolation, readJson } from '../http';
import { tooManyRequests } from '../rate-limit';
import { publicAppUrl } from '../routes/signup';
import { challengeRecord, checkDomainRecord, claimableDomain, unprove, type DomainClaim } from './domain-proof';

/**
 * A Team organization's single sign-on settings. Mounted under `/api/sso`, behind `requireSession`. The role is read
 * from `organization_members` on every request. Anyone outside the organization, and every request about a personal
 * one, gets the answer an organization that does not exist gets.
 */
export const ssoSettingsRoutes = new Hono<AppEnv>();

/** Each claim can be verified, and each verification asks DNS up to twice. */
const MAX_DOMAINS = 20;
const VERIFIES_PER_MINUTE = 10;

const member = accountFor(true, (c) => c.req.param('orgId') ?? '');

const shared: MiddlewareHandler<AppEnv> = async (c, next) => {
  const org = await c.env.D1.prepare('SELECT is_personal FROM organizations WHERE id = ?1')
    .bind(c.get('principal').orgId)
    .first<{ is_personal: number }>();
  if (org === null || org.is_personal !== 0) return c.json({ error: { code: 'NOT_FOUND', message: 'no such organization' } }, 404);
  return next();
};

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
  const { orgId } = c.get('principal');
  const counter = c.env.KV_ENTRIES.getByName(`gateway:sso-verify:${orgId}`);
  if ((await counter.increment(1, 60_000)) > VERIFIES_PER_MINUTE) {
    return tooManyRequests(c, 'Too many domain checks. Wait a minute and try again.', await counter.remainingMs());
  }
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
    proved = (await db.batch(holder === null ? [prove] : [unprove(db, holder, now), prove])).at(-1);
  } catch (error) {
    if (isUniqueViolation(error)) throw new GalelightError('CONFLICT', taken);
    throw error;
  }
  if (proved?.meta.changes !== 1) throw new GalelightError('CONFLICT', 'the domain was removed while it was being checked: add it again');
  return c.json({ domain: claim.domain, verified: true });
});

ssoSettingsRoutes.delete('/orgs/:orgId/domains/:domain', member, shared, requireOwner, async (c) => {
  const removed = await c.env.D1.prepare('DELETE FROM sso_domains WHERE organization_id = ?1 AND domain = ?2')
    .bind(c.get('principal').orgId, c.req.param('domain').toLowerCase())
    .run();
  if (removed.meta.changes === 0) return c.json({ error: { code: 'NOT_FOUND', message: 'no such domain' } }, 404);
  return c.body(null, 204);
});
