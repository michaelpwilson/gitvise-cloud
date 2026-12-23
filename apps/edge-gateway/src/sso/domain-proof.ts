import { getDomain } from 'tldts';

/**
 * Proving that an organization owns an email domain: a DNS TXT record at `_galelight-challenge.<domain>` that carries
 * the claim's token. DNS is asked over HTTPS. A proof is looked at again once it is a day old, and ends only on a
 * clear answer that the record is gone, so a DNS outage locks nobody out.
 */

export type RecordState = 'present' | 'missing' | 'unknown';

const DNS_QUERY_URL = 'https://cloudflare-dns.com/dns-query';
const DNS_TIMEOUT_MS = 5_000;
const NOERROR = 0;
const NXDOMAIN = 3;
const TXT = 16;
const RECHECK_AFTER_MS = 24 * 60 * 60 * 1000;

export function challengeRecord(domain: string, token: string): { name: string; value: string } {
  return { name: `_galelight-challenge.${domain}`, value: `galelight-domain-verification=${token}` };
}

export async function checkDomainRecord(domain: string, token: string, fetchImpl: typeof fetch): Promise<RecordState> {
  const { name, value } = challengeRecord(domain, token);
  try {
    const response = await fetchImpl(`${DNS_QUERY_URL}?name=${encodeURIComponent(name)}&type=TXT`, {
      headers: { accept: 'application/dns-json' },
      signal: AbortSignal.timeout(DNS_TIMEOUT_MS),
    });
    if (!response.ok) return 'unknown';
    const body = (await response.json()) as { Status?: unknown; TC?: unknown; Answer?: { type?: unknown; data?: unknown }[] };
    if (body.Status === NXDOMAIN) return 'missing';
    if (body.Status !== NOERROR) return 'unknown';
    const found = (body.Answer ?? []).some((answer) => answer.type === TXT && txtValue(answer.data) === value);
    if (found) return 'present';
    // A truncated answer may have left the record out.
    return body.TC === true ? 'unknown' : 'missing';
  } catch {
    // A timeout, a network failure or a body that is not the answer's shape says nothing about the record.
    return 'unknown';
  }
}

/** A TXT record arrives as one or more quoted strings, which together are its value. */
function txtValue(data: unknown): string | undefined {
  if (typeof data !== 'string') return undefined;
  const strings = [...data.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => match[1]);
  return strings.length === 0 ? data : strings.join('');
}

/** Mail anyone can get an address at: nobody owns these for their organization. */
const PUBLIC_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'outlook.co.uk', 'hotmail.co.uk',
  'live.co.uk', 'yahoo.com', 'yahoo.co.uk', 'ymail.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me',
  'protonmail.com', 'pm.me', 'gmx.com', 'gmx.de', 'gmx.net', 'web.de', 'mail.com', 'zoho.com', 'yandex.com', 'yandex.ru',
  'mail.ru', 'qq.com', '163.com', '126.com', 'fastmail.com', 'hey.com', 'tuta.com', 'tutanota.com', 'btinternet.com',
  'comcast.net', 'verizon.net',
]);

/** ASCII labels and a top level that is not a number. An international name is given in its `xn--` form. */
const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/i;
/** A DNS name is at most 253 characters, and the record's own name has to fit. */
const MAX_DOMAIN = 253 - '_galelight-challenge.'.length;

/** The domain as it is stored and compared, or undefined for one that nobody may claim. */
export function claimableDomain(raw: string): string | undefined {
  // Tested before lower-casing, which would turn some non-ASCII letters into ASCII ones.
  if (raw.length > MAX_DOMAIN || !HOSTNAME.test(raw)) return undefined;
  const domain = raw.toLowerCase();
  if (PUBLIC_MAIL.has(domain) || getDomain(domain, { allowPrivateDomains: true }) === null) return undefined;
  return domain;
}

export interface DomainClaim {
  readonly organization_id: string;
  readonly domain: string;
  readonly token: string;
}

/**
 * Records that DNS no longer holds the claim's record. Matched on the token, so a claim made anew is left alone. With
 * `seen`, the `checked_at` read before DNS was asked, a claim proved or checked since then is left alone too.
 */
export function unprove(db: D1Database, claim: DomainClaim, now: number, seen?: number | null): D1PreparedStatement {
  const update = 'UPDATE sso_domains SET verified_at = NULL, checked_at = ?4 WHERE organization_id = ?1 AND domain = ?2 AND token = ?3';
  const values = [claim.organization_id, claim.domain, claim.token, now] as const;
  return seen === undefined
    ? db.prepare(update).bind(...values)
    : db.prepare(`${update} AND (checked_at IS NULL OR checked_at <= ?5)`).bind(...values, seen);
}

/** True while the proof holds. Re-checks DNS when checked_at is older than 24 hours. */
export async function stillProved(db: D1Database, orgId: string, domain: string, fetchImpl: typeof fetch, now: number): Promise<boolean> {
  const claim = await db
    .prepare(
      `SELECT organization_id, domain, token, checked_at FROM sso_domains
        WHERE organization_id = ?1 AND domain = ?2 AND verified_at IS NOT NULL`,
    )
    .bind(orgId, domain.toLowerCase())
    .first<DomainClaim & { checked_at: number | null }>();
  if (claim === null) return false;
  if (claim.checked_at !== null && now - claim.checked_at <= RECHECK_AFTER_MS) return true;
  const state = await checkDomainRecord(claim.domain, claim.token, fetchImpl);
  if (state === 'missing') await unprove(db, claim, now, claim.checked_at).run();
  if (state === 'present') {
    await db
      .prepare('UPDATE sso_domains SET checked_at = ?4 WHERE organization_id = ?1 AND domain = ?2 AND token = ?3')
      .bind(claim.organization_id, claim.domain, claim.token, now)
      .run();
  }
  return state !== 'missing';
}
