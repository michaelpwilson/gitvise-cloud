import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { checkDomainRecord, claimableDomain, stillProved } from '../src/sso/domain-proof';
import { httpEnv, testEnv } from './support/bindings';
import { mintKey, bearer, registerAccount, type Account } from './support/auth';

/** Proving that a Team owns an email domain. DNS is stubbed: no request leaves the test Worker. */

const WEB = 'https://web.example.test';
const DAY = 24 * 60 * 60 * 1000;
const env: GatewayEnv = httpEnv({ PUBLIC_APP_URL: `${WEB}/` });

afterEach(() => {
  vi.unstubAllGlobals();
});

type Answer = string | { status: number } | 'timeout';

/** Stubs DNS over HTTPS. A string is the one TXT value found. Returns the names asked for. */
function stubDns(answer: Answer | ((name: string) => Answer)): string[] {
  const asked: string[] = [];
  vi.stubGlobal('fetch', (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (`${url.origin}${url.pathname}` !== 'https://cloudflare-dns.com/dns-query') throw new Error(`unexpected request: ${url.href}`);
    expect(url.searchParams.get('type')).toBe('TXT');
    const name = url.searchParams.get('name') ?? '';
    asked.push(name);
    const found = typeof answer === 'function' ? answer(name) : answer;
    if (found === 'timeout') throw new DOMException('timed out', 'TimeoutError');
    if (typeof found === 'string') return Response.json({ Status: 0, Answer: [{ name, type: 16, data: `"${found}"` }] });
    return Response.json({ Status: found.status });
  }) as typeof fetch);
  return asked;
}

interface Person extends Account {
  get(path: string): Promise<Response>;
  post(path: string, body: unknown): Promise<Response>;
  del(path: string): Promise<Response>;
}

function person(account: Account): Person {
  const send = (method: string, path: string, body?: unknown) =>
    Promise.resolve(
      app.request(
        path,
        { method, headers: { 'content-type': 'application/json', cookie: account.cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
        env,
      ),
    );
  return { ...account, get: (path) => send('GET', path), post: (path, body) => send('POST', path, body), del: (path) => send('DELETE', path) };
}

async function join(orgId: string, role: 'owner' | 'admin' | 'member'): Promise<Person> {
  const account = await registerAccount(env);
  await testEnv.D1.prepare('INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, ?3)').bind(orgId, account.userId, role).run();
  return person(account);
}

/** A business organization, its owner and, when `team`, an active Team with 3 seats. */
async function sharedOrg({ team }: { team: boolean }): Promise<{ orgId: string; owner: Person }> {
  const orgId = `org-${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  await testEnv.D1.prepare(
    `INSERT INTO organizations (id, name, slug, tier, is_personal, plan, max_members, subscription_status, has_used_pro_trial)
     VALUES (?1, ?1, ?1, 'pro', 0, 'business', 50, 'none', 0)`,
  )
    .bind(orgId)
    .run();
  const owner = await join(orgId, 'owner');
  if (team) {
    await testEnv.D1.prepare(
      `INSERT INTO team_subscriptions (org_id, stripe_subscription_id, status, seats, event_created, created_at, updated_at)
       VALUES (?1, ?2, 'active', 3, 1, 1, 1)`,
    )
      .bind(orgId, `sub_${orgId}`)
      .run();
  }
  return { orgId, owner };
}

const freshDomain = () => `d${crypto.randomUUID().slice(0, 12)}.com`;

async function addDomain(orgId: string, owner: Person, domain: string): Promise<{ name: string; value: string }> {
  const response = await owner.post(`/api/sso/orgs/${orgId}/domains`, { domain });
  expect(response.status).toBe(201);
  return ((await response.json()) as { record: { name: string; value: string } }).record;
}

const verify = (orgId: string, owner: Person, domain: string) => owner.post(`/api/sso/orgs/${orgId}/domains/${domain}/verify`, {});

async function provedDomain(): Promise<{ orgId: string; owner: Person; domain: string; record: { name: string; value: string } }> {
  const { orgId, owner } = await sharedOrg({ team: true });
  const domain = freshDomain();
  const record = await addDomain(orgId, owner, domain);
  stubDns(record.value);
  expect((await verify(orgId, owner, domain)).status).toBe(200);
  return { orgId, owner, domain, record };
}

const domainRow = (orgId: string, domain: string) =>
  testEnv.D1.prepare('SELECT token, verified_at, checked_at FROM sso_domains WHERE organization_id = ?1 AND domain = ?2')
    .bind(orgId, domain)
    .first<{ token: string; verified_at: number | null; checked_at: number | null }>();

describe('proving a domain', () => {
  it('verifies a domain only when the TXT record holds its token', async () => {
    const { orgId, owner } = await sharedOrg({ team: true });
    const record = await addDomain(orgId, owner, 'Acme.com');
    expect(record.name).toBe('_galelight-challenge.acme.com');
    expect(record.value).toMatch(/^galelight-domain-verification=[A-Za-z0-9_-]{43}$/);
    stubDns('galelight-domain-verification=wrong');
    expect((await verify(orgId, owner, 'acme.com')).status).toBe(409);
    expect((await domainRow(orgId, 'acme.com'))?.verified_at).toBeNull();
    const asked = stubDns(record.value);
    expect((await verify(orgId, owner, 'ACME.com')).status).toBe(200);
    expect(asked).toEqual(['_galelight-challenge.acme.com']);
    expect((await domainRow(orgId, 'acme.com'))?.verified_at).toBeGreaterThan(0);
  });

  it('keeps the same record when a domain is added again', async () => {
    const { orgId, owner } = await sharedOrg({ team: true });
    const domain = freshDomain();
    const first = await addDomain(orgId, owner, domain);
    const again = await owner.post(`/api/sso/orgs/${orgId}/domains`, { domain });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ domain, verified: false, record: first });
  });

  it('does not ask DNS again within 24 hours', async () => {
    const { orgId, domain } = await provedDomain();
    const asked = stubDns({ status: 3 });
    const checked = (await domainRow(orgId, domain))!.checked_at!;
    expect(await stillProved(testEnv.D1, orgId, domain.toUpperCase(), fetch, checked + DAY)).toBe(true);
    expect(asked).toEqual([]);
    expect(await stillProved(testEnv.D1, orgId, domain, fetch, checked + DAY + 1)).toBe(false);
    expect(asked).toHaveLength(1);
  });

  it('does not count a domain that was never proved', async () => {
    const { orgId, owner } = await sharedOrg({ team: true });
    const domain = freshDomain();
    const record = await addDomain(orgId, owner, domain);
    const asked = stubDns(record.value);
    expect(await stillProved(testEnv.D1, orgId, domain, fetch, Date.now())).toBe(false);
    expect(asked).toEqual([]);
  });

  it.each([
    ['NXDOMAIN', { status: 3 }],
    ['an empty answer', { status: 0 }],
    ['another value', 'x'],
  ] as const)('unverifies an old proof on %s', async (_label, answer) => {
    const { orgId, domain } = await provedDomain();
    stubDns(answer);
    const later = Date.now() + 2 * DAY;
    expect(await stillProved(testEnv.D1, orgId, domain, fetch, later)).toBe(false);
    expect(await domainRow(orgId, domain)).toMatchObject({ verified_at: null, checked_at: later });
  });

  it.each([
    ['SERVFAIL', { status: 2 }],
    ['a timeout', 'timeout'],
  ] as const)('keeps an old proof on %s', async (_label, answer) => {
    const { orgId, domain } = await provedDomain();
    const before = await domainRow(orgId, domain);
    stubDns(answer);
    expect(await stillProved(testEnv.D1, orgId, domain, fetch, Date.now() + 2 * DAY)).toBe(true);
    expect(await domainRow(orgId, domain)).toEqual(before);
  });

  it('reads only a clear answer as a missing record', async () => {
    const reply = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
    const check = (fetchImpl: typeof fetch) => checkDomainRecord('acme.com', 'tok', fetchImpl);
    const txt = (data: string) => ({ Status: 0, Answer: [{ type: 5, data: 'elsewhere.' }, { type: 16, data }] });
    expect(await check(reply(txt('"galelight-domain-" "verification=tok"')))).toBe('present');
    expect(await check(reply(txt('"galelight-domain-verification=tok-and-more"')))).toBe('missing');
    expect(await check(reply({ Status: 3 }, 500))).toBe('unknown');
    expect(await check(reply({ Status: 5 }))).toBe('unknown');
    expect(await check(reply({}))).toBe('unknown');
    expect(await check(reply(null))).toBe('unknown');
    expect(await check(reply({ Status: 0, Answer: 'no' }))).toBe('unknown');
    expect(await check((async () => new Response('<html>')) as unknown as typeof fetch)).toBe('unknown');
  });

  it('shows the callback on the web app origin', async () => {
    const { orgId, owner, domain, record } = await provedDomain();
    const response = await owner.get(`/api/sso/orgs/${orgId}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      teamActive: true,
      callbackUrl: `${WEB}/api/auth/sso/callback/${orgId}`,
      domains: [{ domain, verified: true, record }],
      connection: null,
      linked: false,
      removed: [],
    });
  });

  it('never returns the client secret, and lists removed people', async () => {
    const { orgId, owner } = await sharedOrg({ team: true });
    const member = await join(orgId, 'member');
    await testEnv.D1.batch([
      testEnv.D1.prepare(
        `INSERT INTO sso_connections (organization_id, id, issuer, client_id, client_secret_sealed, enabled, updated_by, updated_at)
         VALUES (?1, ?2, 'https://idp.example.test', 'client', 'v1.sealed.secret.value', 1, ?3, 1)`,
      ).bind(orgId, `con-${orgId}`, owner.userId),
      testEnv.D1.prepare(
        `INSERT INTO sso_identities (organization_id, issuer, subject, user_id, linked_by, removed_at, created_at)
         VALUES (?1, 'https://idp.example.test', 'sub-owner', ?2, 'self', NULL, 1), (?1, 'https://idp.example.test', 'sub-gone', ?3, 'jit', 2, 1)`,
      ).bind(orgId, owner.userId, member.userId),
    ]);
    const user = await testEnv.D1.prepare('SELECT username FROM users WHERE id = ?1').bind(member.userId).first<{ username: string | null }>();

    const text = await (await owner.get(`/api/sso/orgs/${orgId}`)).text();
    expect(text).not.toContain('sealed');
    expect(JSON.parse(text)).toMatchObject({
      connection: { issuer: 'https://idp.example.test', clientId: 'client', hasSecret: true, enabled: true },
      linked: true,
      removed: [{ userId: member.userId, username: user?.username ?? null }],
    });
    expect(await (await member.get(`/api/sso/orgs/${orgId}`)).json()).toEqual({ enabled: true, linked: false });

    await testEnv.D1.prepare("UPDATE team_subscriptions SET status = 'canceled' WHERE org_id = ?1").bind(orgId).run();
    expect(await (await member.get(`/api/sso/orgs/${orgId}`)).json()).toEqual({ enabled: false, linked: false });
    expect(await (await owner.get(`/api/sso/orgs/${orgId}`)).json()).toMatchObject({ teamActive: false });
  });

  it('refuses a domain another organization still proves', async () => {
    const holder = await provedDomain();
    const other = await sharedOrg({ team: true });
    const record = await addDomain(other.orgId, other.owner, holder.domain);
    // Both records are published under the one name.
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', (async () =>
      Response.json({ Status: 0, Answer: [holder.record.value, record.value].map((data) => ({ type: 16, data: `"${data}"` })) })) as typeof fetch);
    expect((await verify(other.orgId, other.owner, holder.domain)).status).toBe(409);
    stubDns((() => {
      let calls = 0;
      // The claimant's record is there, and DNS fails when asked about the holder.
      return () => (calls++ === 0 ? record.value : { status: 2 });
    })());
    expect((await verify(other.orgId, other.owner, holder.domain)).status).toBe(409);
    expect((await domainRow(other.orgId, holder.domain))?.verified_at).toBeNull();
    expect((await domainRow(holder.orgId, holder.domain))?.verified_at).toBeGreaterThan(0);
  });

  it('moves a domain to a new valid proof when the holder record is gone', async () => {
    const holder = await provedDomain();
    const other = await sharedOrg({ team: true });
    const record = await addDomain(other.orgId, other.owner, holder.domain);
    stubDns(record.value);
    expect((await verify(other.orgId, other.owner, holder.domain)).status).toBe(200);
    expect((await domainRow(holder.orgId, holder.domain))?.verified_at).toBeNull();
    expect((await domainRow(other.orgId, holder.domain))?.verified_at).toBeGreaterThan(0);
    // The organization that lost it has that on its own log, without the name of the one that took it.
    const lost = await testEnv.D1.prepare(
      "SELECT organization_id, data FROM audit_pending_records WHERE kind = 'sso.domain_lost' AND organization_id IN (?1, ?2)",
    )
      .bind(holder.orgId, other.orgId)
      .all<{ organization_id: string; data: string }>();
    expect(lost.results.map((row) => [row.organization_id, JSON.parse(row.data)])).toEqual([[holder.orgId, { domain: holder.domain }]]);
  });

  it('unverifies its own proof when asked to verify and the record is gone', async () => {
    const { orgId, owner, domain } = await provedDomain();
    stubDns({ status: 2 });
    expect((await verify(orgId, owner, domain)).status).toBe(409);
    expect((await domainRow(orgId, domain))?.verified_at).toBeGreaterThan(0);
    stubDns({ status: 3 });
    expect((await verify(orgId, owner, domain)).status).toBe(409);
    expect((await domainRow(orgId, domain))?.verified_at).toBeNull();
  });

  it('deletes a domain', async () => {
    const { orgId, owner, domain } = await provedDomain();
    expect((await owner.del(`/api/sso/orgs/${orgId}/domains/${domain.toUpperCase()}`)).status).toBe(204);
    expect(await domainRow(orgId, domain)).toBeNull();
    expect((await owner.del(`/api/sso/orgs/${orgId}/domains/${domain}`)).status).toBe(404);
    expect((await verify(orgId, owner, domain)).status).toBe(404);
  });

  it.each(['gmail.com', 'GMail.com', 'outlook.com', 'yahoo.co.uk', 'icloud.com', 'co.uk', 'github.io', 'com', 'localhost',
    '10.0.0.1', 'a b.com', 'acme.com/x', '*.acme.com', 'acme.com.', ' acme.com', 'ac_me.com', '\u212Aacme.com'])('refuses %s', async (domain) => {
    const { orgId, owner } = await sharedOrg({ team: true });
    expect(claimableDomain(domain)).toBeUndefined();
    expect((await owner.post(`/api/sso/orgs/${orgId}/domains`, { domain })).status).toBe(400);
  });

  it('claims a domain and a subdomain in lower case', () => {
    expect(claimableDomain('Acme.CO.UK')).toBe('acme.co.uk');
    expect(claimableDomain('mail.acme.com')).toBe('mail.acme.com');
  });

  it('needs an owner and a Team', async () => {
    const { orgId, owner } = await sharedOrg({ team: true });
    const domain = freshDomain();
    await addDomain(orgId, owner, domain);
    const admin = await join(orgId, 'admin');
    const stranger = person(await registerAccount(env));
    const asked = stubDns({ status: 3 });

    const writes = (who: Person) => [
      who.post(`/api/sso/orgs/${orgId}/domains`, { domain: freshDomain() }),
      verify(orgId, who, domain),
      who.del(`/api/sso/orgs/${orgId}/domains/${domain}`),
    ];
    for (const response of await Promise.all(writes(admin))) expect(response.status).toBe(403);
    for (const response of await Promise.all([...writes(stranger), stranger.get(`/api/sso/orgs/${orgId}`)])) expect(response.status).toBe(404);
    expect(await (await admin.get(`/api/sso/orgs/${orgId}`)).json()).toEqual({ enabled: false, linked: false });

    const unpaid = await sharedOrg({ team: false });
    const add = await unpaid.owner.post(`/api/sso/orgs/${unpaid.orgId}/domains`, { domain });
    expect(add.status).toBe(402);
    expect(await add.json()).toMatchObject({ error: { code: 'TEAM_REQUIRED' } });
    expect((await verify(unpaid.orgId, unpaid.owner, domain)).status).toBe(402);
    expect(asked).toEqual([]);
  });

  it('refuses someone removed from the organization their session is for, an API key and no session', async () => {
    const { orgId, owner } = await sharedOrg({ team: true });
    const key = await mintKey(env, owner);
    expect((await app.request(`/api/sso/orgs/${owner.orgId}`, { headers: bearer(key.key) }, env)).status).toBe(401);
    expect((await app.request(`/api/sso/orgs/${orgId}`, {}, env)).status).toBe(401);

    // A session signed for the shared organization, whose membership is then removed.
    const member = await join(orgId, 'member');
    await testEnv.D1.prepare('UPDATE users SET org_id = ?1 WHERE id = ?2').bind(orgId, member.userId).run();
    const login = await app.request(
      '/api/auth/login',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: member.email, password: 'correct horse battery staple' }) },
      env,
    );
    const signedIn = person({ ...member, cookie: (login.headers.get('set-cookie') ?? '').split(';')[0]! });
    expect((await signedIn.get(`/api/sso/orgs/${orgId}`)).status).toBe(200);
    await testEnv.D1.prepare('DELETE FROM organization_members WHERE organization_id = ?1 AND user_id = ?2').bind(orgId, member.userId).run();
    expect((await signedIn.get(`/api/sso/orgs/${orgId}`)).status).toBe(404);
  });

  it('refuses a personal organization', async () => {
    const account = person(await registerAccount(env));
    const base = `/api/sso/orgs/${account.orgId}`;
    expect((await account.get(base)).status).toBe(404);
    expect((await account.post(`${base}/domains`, { domain: freshDomain() })).status).toBe(404);
    expect((await account.post(`${base}/domains/acme.com/verify`, {})).status).toBe(404);
    expect((await account.del(`${base}/domains/acme.com`)).status).toBe(404);
  });

  it('keeps an SSO session row when its organization is deleted', async () => {
    const { orgId, owner } = await sharedOrg({ team: true });
    const domain = freshDomain();
    await addDomain(orgId, owner, domain);
    const sessionId = `ses-${orgId}`;
    await testEnv.D1.prepare("INSERT INTO sso_sessions (session_id, organization_id, connection_id) VALUES (?1, ?2, 'con')").bind(sessionId, orgId).run();
    await testEnv.D1.prepare('DELETE FROM organizations WHERE id = ?1').bind(orgId).run();
    expect(await testEnv.D1.prepare('SELECT session_id FROM sso_sessions WHERE session_id = ?1').bind(sessionId).first()).not.toBeNull();
    expect(await domainRow(orgId, domain)).toBeNull();
  });

  it('proves a domain only for the organization that proved it', async () => {
    const { domain } = await provedDomain();
    const other = await sharedOrg({ team: true });
    expect(await stillProved(testEnv.D1, other.orgId, domain, fetch, Date.now())).toBe(false);
    // Their own record is published too: it is the claim that was never verified.
    stubDns((await addDomain(other.orgId, other.owner, domain)).value);
    expect(await stillProved(testEnv.D1, other.orgId, domain, fetch, Date.now())).toBe(false);
  });

  it('gives a domain to one of two organizations that verify at once', async () => {
    const first = await sharedOrg({ team: true });
    const second = await sharedOrg({ team: true });
    const domain = freshDomain();
    const values = [(await addDomain(first.orgId, first.owner, domain)).value, (await addDomain(second.orgId, second.owner, domain)).value];
    // Both records are published, and DNS answers neither request until both have asked.
    let asked = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal('fetch', (async () => {
      if (++asked === 2) release();
      await both;
      return Response.json({ Status: 0, Answer: values.map((data) => ({ type: 16, data: `"${data}"` })) });
    }) as typeof fetch);
    const responses = await Promise.all([verify(first.orgId, first.owner, domain), verify(second.orgId, second.owner, domain)]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const rows = await testEnv.D1.prepare('SELECT count(*) AS n FROM sso_domains WHERE domain = ?1 AND verified_at IS NOT NULL')
      .bind(domain)
      .first<{ n: number }>();
    expect(rows?.n).toBe(1);
  });

  it('deletes only the claim of the organization that asks', async () => {
    const holder = await provedDomain();
    const other = await sharedOrg({ team: true });
    await addDomain(other.orgId, other.owner, holder.domain);
    expect((await other.owner.del(`/api/sso/orgs/${other.orgId}/domains/${holder.domain}`)).status).toBe(204);
    expect((await domainRow(holder.orgId, holder.domain))?.verified_at).toBeGreaterThan(0);
  });

  it('notes when an old proof was last seen', async () => {
    const { orgId, domain, record } = await provedDomain();
    const before = await domainRow(orgId, domain);
    stubDns(record.value);
    const later = Date.now() + 2 * DAY;
    expect(await stillProved(testEnv.D1, orgId, domain, fetch, later)).toBe(true);
    expect(await domainRow(orgId, domain)).toEqual({ ...before, checked_at: later });
  });

  it('holds at most 20 domains for an organization', async () => {
    const { orgId, owner } = await sharedOrg({ team: true });
    await testEnv.D1.batch(
      Array.from({ length: 19 }, (_, i) =>
        testEnv.D1.prepare("INSERT INTO sso_domains (organization_id, domain, token, created_at) VALUES (?1, ?2, 't', 1)").bind(orgId, `n${i}.com`),
      ),
    );
    const last = freshDomain();
    await addDomain(orgId, owner, last);
    const over = await owner.post(`/api/sso/orgs/${orgId}/domains`, { domain: freshDomain() });
    expect(over.status).toBe(409);
    expect(await over.json()).toMatchObject({ error: { code: 'CONFLICT', message: expect.stringContaining('20') } });
    expect((await owner.post(`/api/sso/orgs/${orgId}/domains`, { domain: last })).status).toBe(200);
    const rows = await testEnv.D1.prepare('SELECT count(*) AS n FROM sso_domains WHERE organization_id = ?1').bind(orgId).first<{ n: number }>();
    expect(rows?.n).toBe(20);
  });

  it('allows 10 verifications a minute for an organization', async () => {
    const { orgId, owner } = await sharedOrg({ team: true });
    const domain = freshDomain();
    await addDomain(orgId, owner, domain);
    const asked = stubDns({ status: 3 });
    for (let i = 0; i < 10; i += 1) expect((await verify(orgId, owner, domain)).status).toBe(409);
    const over = await verify(orgId, owner, domain);
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(asked).toHaveLength(10);
    // Another organization has its own allowance.
    const other = await sharedOrg({ team: true });
    await addDomain(other.orgId, other.owner, domain);
    expect((await verify(other.orgId, other.owner, domain)).status).toBe(409);
  });

  it('gives no callback without the web app origin', async () => {
    const { orgId, owner } = await sharedOrg({ team: true });
    for (const PUBLIC_APP_URL of ['', ' ', undefined]) {
      const response = await app.request(`/api/sso/orgs/${orgId}`, { headers: { cookie: owner.cookie } }, httpEnv({ PUBLIC_APP_URL }));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: 'UNCONFIGURED' } });
    }
  });

  it('does not read a truncated answer as a missing record', async () => {
    const reply = (body: unknown) => (async () => Response.json(body)) as unknown as typeof fetch;
    expect(await checkDomainRecord('acme.com', 'tok', reply({ Status: 0, TC: true }))).toBe('unknown');
    expect(await checkDomainRecord('acme.com', 'tok', reply({ Status: 0, TC: true, Answer: [{ type: 16, data: '"x"' }] }))).toBe('unknown');
    const found = { type: 16, data: '"galelight-domain-verification=tok"' };
    expect(await checkDomainRecord('acme.com', 'tok', reply({ Status: 0, TC: true, Answer: [found] }))).toBe('present');
  });

  it('does not undo a proof made while it was looking', async () => {
    const { orgId, domain } = await provedDomain();
    const later = Date.now() + 2 * DAY;
    const newer = later + 1;
    const dns = (async () => {
      await testEnv.D1.prepare('UPDATE sso_domains SET verified_at = ?3, checked_at = ?3 WHERE organization_id = ?1 AND domain = ?2')
        .bind(orgId, domain, newer)
        .run();
      return Response.json({ Status: 3 });
    }) as typeof fetch;
    await stillProved(testEnv.D1, orgId, domain, dns, later);
    expect(await domainRow(orgId, domain)).toMatchObject({ verified_at: newer, checked_at: newer });
  });

  it('stores a domain only in lower case', async () => {
    const { orgId } = await sharedOrg({ team: true });
    const insert = testEnv.D1.prepare("INSERT INTO sso_domains (organization_id, domain, token, created_at) VALUES (?1, 'Acme.com', 't', 1)").bind(orgId);
    await expect(insert.run()).rejects.toThrow(/CHECK constraint failed/);
  });

  it('lists a removed identity whose account is gone', async () => {
    const { orgId, owner } = await sharedOrg({ team: true });
    await testEnv.D1.prepare(
      `INSERT INTO sso_identities (organization_id, issuer, subject, user_id, linked_by, removed_at, created_at)
       VALUES (?1, 'https://idp.example.com', 's', 'usr-gone', 'jit', 2, 1)`,
    )
      .bind(orgId)
      .run();
    expect(await (await owner.get(`/api/sso/orgs/${orgId}`)).json()).toMatchObject({ removed: [{ userId: 'usr-gone', username: null }] });
  });
});
