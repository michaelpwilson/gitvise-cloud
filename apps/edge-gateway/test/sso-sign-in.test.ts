import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { decideSso, provenEmail, type SsoRefusal } from '../src/sso/decide';
import { sealSecret } from '../src/sso/secret';
import { registerAccount, sessionCookie, sessionFor, signInByCode } from './support/auth';
import { httpEnv, testEnv } from './support/bindings';
import { fakeIdp, type FakeIdp } from './support/fake-idp';

/** Signing in through a Team's own provider. The provider and DNS are stubbed: no request leaves the test Worker. */

const WEB = 'https://web.example.test';
const ISSUER = 'https://login.acme-idp.com';
const KEY = btoa('k'.repeat(32));
const DAY = 24 * 60 * 60 * 1000;
const env: GatewayEnv = httpEnv({ PUBLIC_APP_URL: `${WEB}/`, SECRETS_ENCRYPTION_KEY: KEY });
const db = () => testEnv.D1;

let idp: FakeIdp;
/** The claims the provider answers each code with, so two sign-ins at once do not share them. */
const byCode = new Map<string, Record<string, unknown>>();
let tokenFetch: typeof fetch | undefined;

beforeEach(async () => {
  idp = await fakeIdp({ issuer: ISSUER });
  tokenFetch = undefined;
  byCode.clear();
  vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
    const code = String(input) === `${ISSUER}/token` ? new URLSearchParams(String(init?.body)).get('code') : null;
    if (code === null) return idp.fetch(input, init);
    idp.claims = byCode.get(code) ?? {};
    return (tokenFetch ?? idp.fetch)(input, init);
  }) as typeof fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const hex = () => crypto.randomUUID().replaceAll('-', '').slice(0, 16);

interface Team {
  readonly orgId: string;
  readonly domain: string;
  readonly connectionId: string;
  readonly ownerId: string;
  readonly ownerEmail: string;
  readonly ownerCookie: string;
}

/** A shared organization with a Team, a proved domain, a saved connection and an owner. */
async function team(options: { seats?: number; issuer?: string } = {}): Promise<Team> {
  const owner = await registerAccount(env);
  const orgId = `org-${hex()}`;
  const domain = `d${hex().slice(0, 12)}.com`;
  const connectionId = crypto.randomUUID();
  const sealed = await sealSecret(KEY, 'client-secret', { orgId, connectionId });
  await db().batch([
    db().prepare(
      `INSERT INTO organizations (id, name, slug, tier, is_personal, plan, max_members) VALUES (?1, ?1, ?1, 'business', 0, 'business', 50)`,
    ).bind(orgId),
    db().prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'owner')").bind(orgId, owner.userId),
    db().prepare(
      `INSERT INTO team_subscriptions (org_id, stripe_subscription_id, status, seats, event_created, created_at, updated_at)
       VALUES (?1, ?2, 'active', ?3, 1, 1, 1)`,
    ).bind(orgId, `sub_${orgId}`, options.seats ?? 3),
    db().prepare(
      'INSERT INTO sso_domains (organization_id, domain, token, verified_at, checked_at, created_at) VALUES (?1, ?2, ?3, ?4, ?4, ?4)',
    ).bind(orgId, domain, hex(), Date.now()),
    db().prepare(
      `INSERT INTO sso_connections (organization_id, id, issuer, client_id, client_secret_sealed, enabled, updated_by, updated_at)
       VALUES (?1, ?2, ?3, 'c', ?4, 1, ?5, 1)`,
    ).bind(orgId, connectionId, options.issuer ?? ISSUER, sealed, owner.userId),
  ]);
  return { orgId, domain, connectionId, ownerId: owner.userId, ownerEmail: owner.email, ownerCookie: owner.cookie };
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  Promise.resolve(
    app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }, env),
  );

const cookieOf = (response: Response, name: string) =>
  new RegExp(`${name}=[^;,]+`).exec(response.headers.get('set-cookie') ?? '')?.[0];

interface Started {
  readonly url: URL;
  readonly state: string;
  readonly nonce: string;
  readonly cookie: string;
}

async function started(response: Response): Promise<Started> {
  expect(response.status).toBe(200);
  const url = new URL(((await response.json()) as { url: string }).url);
  return {
    url,
    state: url.searchParams.get('state') ?? '',
    nonce: url.searchParams.get('nonce') ?? '',
    cookie: cookieOf(response, 'gv_sso') ?? '',
  };
}

const start = async (email: string, callbackUrl?: string) => started(await post('/api/auth/sso/start', { email, callbackUrl }));

function callback(orgId: string, form: Record<string, string>, cookie: string | undefined): Promise<Response> {
  return Promise.resolve(
    app.request(
      `/api/auth/sso/callback/${orgId}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie === undefined ? {} : { cookie }) },
        body: new URLSearchParams(form).toString(),
      },
      env,
    ),
  );
}

/** The provider's answer to a started sign-in: `claims` over the nonce asked for. */
function answer(orgId: string, begun: Started, claims: Record<string, unknown>): Promise<Response> {
  const code = `code-${hex()}`;
  byCode.set(code, { nonce: begun.nonce, ...claims });
  return callback(orgId, { state: begun.state, code }, begun.cookie);
}

async function signInAs(t: Team, claims: Record<string, unknown>, options: { startAs?: string; callbackUrl?: string } = {}) {
  return answer(t.orgId, await start(options.startAs ?? `someone@${t.domain}`, options.callbackUrl), claims);
}

const landed = (response: Response) => response.headers.get('location');
const signedIn = (response: Response) => cookieOf(response, 'gv_session');
const me = async (cookie: string) => {
  const response = await app.request('/api/auth/me', { headers: { cookie } }, env);
  return { status: response.status, body: (await response.json()) as { userId: string; orgId: string; email: string; role: string } };
};

async function refusedWith(response: Response, error = 'sso'): Promise<void> {
  expect(response.status).toBe(303);
  expect(landed(response)).toBe(`${WEB}/login?error=${error}`);
  expect(signedIn(response)).toBeUndefined();
}

const counts = async () =>
  db()
    .prepare(
      `SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM organizations) AS orgs,
              (SELECT COUNT(*) FROM organization_members) AS members, (SELECT COUNT(*) FROM sso_identities) AS identities,
              (SELECT COUNT(*) FROM sessions) AS sessions`,
    )
    .first();

async function writesNothing(act: () => Promise<void>): Promise<void> {
  const before = await counts();
  await act();
  expect(await counts()).toEqual(before);
}

async function inTeam(t: Team, email = `p${hex()}@${t.domain}`, role = 'member') {
  const account = await registerAccount(env, email);
  await db().prepare('INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, ?3)').bind(t.orgId, account.userId, role).run();
  return account;
}

const link = async (t: Team, cookie: string) => post(`/api/sso/orgs/${t.orgId}/link`, {}, { cookie });

async function connected(t: Team, sub = `s-${hex()}`) {
  const account = await inTeam(t);
  const begun = await started(await link(t, account.cookie));
  const response = await answer(t.orgId, begun, { sub, email: account.email });
  expect(landed(response)).toBe(`${WEB}/`);
  return { ...account, sub };
}

const identityOf = (orgId: string, userId: string) =>
  db()
    .prepare('SELECT issuer, subject, linked_by, removed_at FROM sso_identities WHERE organization_id = ?1 AND user_id = ?2')
    .bind(orgId, userId)
    .first<{ issuer: string; subject: string; linked_by: string; removed_at: number | null }>();

describe('the address a token proves', () => {
  const domains = ['acme.com'];
  const tenant = 'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0';
  const tid = '11111111-2222-3333-4444-555555555555';

  it.each([
    ['https://idp.test', { email: 'Ann@ACME.com' }, { email: 'ann@acme.com' }],
    ['https://idp.test', { email: 'ann@acme.com', email_verified: true }, { email: 'ann@acme.com' }],
    ['https://idp.test', { email: 'ann@acme.com', email_verified: false }, { refuse: 'no_email' }],
    ['https://idp.test', { email: 'ann@acme.com', email_verified: 'true' }, { refuse: 'no_email' }],
    ['https://idp.test', { email: 'ann@mail.acme.com' }, { refuse: 'domain' }],
    ['https://idp.test', { email: 'ann@other.com@acme.com' }, { refuse: 'no_email' }],
    ['https://idp.test', { email: 'ann@ac\u212Ae.com' }, { refuse: 'no_email' }],
    ['https://idp.test', { email: ['ann@acme.com'] }, { refuse: 'no_email' }],
    ['https://idp.test', { email: '' }, { refuse: 'no_email' }],
    ['https://idp.test', {}, { refuse: 'no_email' }],
    ['https://accounts.google.com', { email: 'ann@acme.com', email_verified: true, hd: 'acme.com' }, { email: 'ann@acme.com' }],
    ['https://accounts.google.com', { email: 'ann@acme.com', email_verified: true }, { refuse: 'domain' }],
    ['https://accounts.google.com', { email: 'ann@acme.com', email_verified: true, hd: 'else.com' }, { refuse: 'domain' }],
    ['https://accounts.google.com', { email: 'ann@acme.com', hd: 'acme.com' }, { refuse: 'no_email' }],
    ['https://accounts.google.com', { email: 'ann@acme.com', email_verified: 'true', hd: 'acme.com' }, { refuse: 'no_email' }],
    [tenant, { email: 'ann@acme.com', tid, xms_edov: true }, { email: 'ann@acme.com' }],
    [tenant, { email: 'ann@acme.com', tid, xms_edov: '1' }, { email: 'ann@acme.com' }],
    [tenant, { email: 'ann@acme.com', xms_edov: true }, { refuse: 'no_email' }],
    [tenant, { email: 'ann@acme.com', tid: 'other', xms_edov: true }, { refuse: 'no_email' }],
    [tenant, { email: 'ann@acme.com', tid }, { refuse: 'no_email' }],
    [tenant, { email: 'ann@acme.com', tid, xms_edov: false }, { refuse: 'no_email' }],
  ])('%s %o', (issuer, claims, expected) => {
    expect(provenEmail(issuer, claims, domains)).toEqual(expected);
  });
});

describe('who may be signed in', () => {
  const identity = { userId: 'u', removed: false, isMember: true, inOtherSharedOrg: false };
  const linking = { userId: 'u', email: 'a@acme.com', removed: false, isMember: true, inOtherSharedOrg: false };
  const base = { identity: null, accountWithEmail: null, linking: null, email: 'a@acme.com', members: 1, seats: 3 };
  const no = (reason: SsoRefusal) => ({ kind: 'refuse', reason });

  it.each([
    [{}, { kind: 'create' }],
    [{ members: 3 }, no('seats')],
    [{ accountWithEmail: 'u' }, no('link_first')],
    [{ identity }, { kind: 'sign_in', userId: 'u' }],
    [{ identity: { ...identity, removed: true } }, no('removed')],
    [{ identity: { ...identity, removed: true }, linking }, no('removed')],
    [{ identity: { ...identity, isMember: false } }, no('not_member')],
    [{ identity: { ...identity, inOtherSharedOrg: true } }, no('other_organization')],
    [{ linking }, { kind: 'link', userId: 'u' }],
    [{ linking: { ...linking, removed: true } }, no('removed')],
    [{ linking: { ...linking, isMember: false } }, no('not_member')],
    [{ linking: { ...linking, inOtherSharedOrg: true } }, no('other_organization')],
    [{ linking: { ...linking, email: 'b@acme.com' } }, no('link_mismatch')],
    [{ linking, identity: { ...identity, userId: 'someone-else' } }, no('link_mismatch')],
  ])('%o', (input, expected) => {
    expect(decideSso({ ...base, ...input })).toEqual(expected);
  });
});

describe('signing in', () => {
  it('creates a member of the team with a personal account of their own', async () => {
    const t = await team();
    const response = await signInAs(t, { sub: 'new', email: `New.Person@${t.domain}` });
    expect(response.status).toBe(303);
    expect(landed(response)).toBe(`${WEB}/`);
    const who = await me(signedIn(response) ?? '');
    expect(who.body).toMatchObject({ orgId: t.orgId, email: `new.person@${t.domain}`, role: 'member' });

    // The web app asks this at every page: it is about the account, whose own organization is not the team.
    const onboarding = await app.request('/api/auth/onboarding', { headers: { cookie: signedIn(response) ?? '' } }, env);
    expect([onboarding.status, ((await onboarding.json()) as { step?: string }).step]).toEqual([200, 'done']);

    const user = await db()
      .prepare(
        `SELECT org_id, username, role, password_hash, email_verified_at, terms_accepted_at, passkey_required
           FROM users WHERE id = ?1`,
      )
      .bind(who.body.userId)
      .first<Record<string, unknown>>();
    expect(user).toMatchObject({ role: 'owner', password_hash: null, passkey_required: 0 });
    expect(user?.['email_verified_at']).toBeGreaterThan(0);
    expect(user?.['terms_accepted_at']).toBeGreaterThan(0);
    expect(user?.['username']).toMatch(/^new\.person-[0-9a-f]+$/);
    const orgs = await db()
      .prepare(
        `SELECT o.id, o.is_personal, m.role FROM organization_members m JOIN organizations o ON o.id = m.organization_id
          WHERE m.user_id = ?1 ORDER BY o.is_personal`,
      )
      .bind(who.body.userId)
      .all();
    expect(orgs.results).toEqual([
      { id: t.orgId, is_personal: 0, role: 'member' },
      { id: user?.['org_id'], is_personal: 1, role: 'owner' },
    ]);
    expect(await identityOf(t.orgId, who.body.userId)).toEqual({ issuer: ISSUER, subject: 'new', linked_by: 'jit', removed_at: null });
    const mark = await db()
      .prepare('SELECT connection_id FROM sso_sessions x JOIN sessions s ON s.id = x.session_id WHERE s.user_id = ?1')
      .bind(who.body.userId)
      .first();
    expect(mark).toEqual({ connection_id: t.connectionId });

    const again = await signInAs(t, { sub: 'new', email: `new.person@${t.domain}` });
    expect((await me(signedIn(again) ?? '')).body.userId).toBe(who.body.userId);
  });

  it('asks for openid email, a form post, state, nonce and an S256 challenge', async () => {
    const t = await team();
    const response = await post('/api/auth/sso/start', { email: `a@${t.domain}` });
    const attributes = response.headers.get('set-cookie') ?? '';
    const begun = await started(response);
    expect(attributes).toMatch(/HttpOnly/);
    expect(attributes).toMatch(/Secure/);
    expect(attributes).toMatch(/SameSite=None/);
    expect(attributes).toMatch(/Path=\/api\/auth\/sso/);
    expect(attributes).toMatch(/Max-Age=600/);
    expect(begun.cookie).toBe(`gv_sso=${begun.state}`);
    expect(`${begun.url.origin}${begun.url.pathname}`).toBe(`${ISSUER}/authorize`);
    expect(Object.fromEntries(begun.url.searchParams)).toMatchObject({
      scope: 'openid email',
      response_mode: 'form_post',
      response_type: 'code',
      client_id: 'c',
      redirect_uri: `${WEB}/api/auth/sso/callback/${t.orgId}`,
      code_challenge_method: 'S256',
    });
    expect(begun.state.length).toBeGreaterThan(20);
    expect(begun.nonce.length).toBeGreaterThan(20);
    await answer(t.orgId, begun, { sub: 's', email: `a@${t.domain}` });
    const token = idp.calls.find((call) => call.url === `${ISSUER}/token`);
    expect(new URLSearchParams(token?.body).get('code_verifier')).toBeTruthy();
  });

  it.each([['client_secret_basic'], ['client_secret_post']])('completes with %s', async (method) => {
    const t = await team();
    idp.metadata = { token_endpoint_auth_methods_supported: [method] };
    const response = await signInAs(t, { sub: 's', email: `a@${t.domain}` });
    expect(signedIn(response)).toBeDefined();
    const token = idp.calls.find((call) => call.url === `${ISSUER}/token`);
    expect(token?.headers.has('authorization')).toBe(method === 'client_secret_basic');
    expect(new URLSearchParams(token?.body).has('client_secret')).toBe(method === 'client_secret_post');
  });

  it('answers NO_SSO, in one sentence, for every reason there is no sign-in', async () => {
    const off = await team();
    await db().prepare('UPDATE sso_connections SET enabled = 0 WHERE organization_id = ?1').bind(off.orgId).run();
    const lapsed = await team();
    await db().prepare("UPDATE team_subscriptions SET status = 'canceled' WHERE org_id = ?1").bind(lapsed.orgId).run();
    const down = await team({ issuer: 'https://down.acme-idp.com' });
    const answers = new Set<string>();
    for (const email of [`a@${off.domain}`, `a@${lapsed.domain}`, `a@${down.domain}`, 'a@nobody.com', `a@mail.${off.domain}`, 'junk']) {
      const response = await post('/api/auth/sso/start', { email });
      expect(response.status).toBe(404);
      expect(response.headers.get('set-cookie')).toBeNull();
      answers.add(await response.text());
    }
    expect(answers.size).toBe(1);
    expect([...answers][0]).toContain('NO_SSO');
  });

  it('takes JSON only at start', async () => {
    const t = await team();
    const response = await app.request(
      '/api/auth/sso/start',
      { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `email=a@${t.domain}` },
      env,
    );
    expect(response.status).toBe(415);
  });

  it('answers 503 without PUBLIC_APP_URL', async () => {
    const response = await app.request(
      '/api/auth/sso/start',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":"a@acme.com"}' },
      httpEnv({ PUBLIC_APP_URL: '', SECRETS_ENCRYPTION_KEY: KEY }),
    );
    expect(response.status).toBe(503);
  });

  it.each(['no cookie', 'another browser state', 'a second use of the state', 'an expired state', 'another organization callback'])(
    'refuses %s',
    async (how) => {
      const t = await team();
      const begun = await start(`a@${t.domain}`);
      const claims = { nonce: begun.nonce, sub: 's', email: `a@${t.domain}` };
      byCode.set('c1', claims);
      const form = { state: begun.state, code: 'c1' };
      let response: Response;
      if (how === 'no cookie') response = await callback(t.orgId, form, undefined);
      else if (how === 'another browser state') response = await callback(t.orgId, form, (await start(`b@${t.domain}`)).cookie);
      else if (how === 'a second use of the state') {
        expect(signedIn(await callback(t.orgId, form, begun.cookie))).toBeDefined();
        response = await callback(t.orgId, form, begun.cookie);
      } else if (how === 'an expired state') {
        await db().prepare('UPDATE sso_logins SET expires_at = ?2 WHERE organization_id = ?1').bind(t.orgId, Date.now() - 1).run();
        response = await callback(t.orgId, form, begun.cookie);
      } else response = await callback((await team()).orgId, form, begun.cookie);
      await refusedWith(response);
    },
  );

  it.each([
    ['nonce', { nonce: 'another' }],
    ['issuer', { iss: 'https://evil.com' }],
    ['audience', { aud: 'another' }],
    ['expiry', { exp: 1 }],
    ['unverified email', { email_verified: false }],
    ['unproved domain', { email: 'a@unproved.com' }],
    ['a subdomain', { email: 'subdomain' }],
    ['no email', { email: undefined }],
    ['an email that is not a string', { email: ['x'] }],
  ])('refuses a wrong %s and writes nothing', async (_what, wrong) => {
    const t = await team();
    const claims = { sub: 's', email: `a@${t.domain}`, ...wrong };
    if (claims.email === 'subdomain') claims.email = `a@mail.${t.domain}`;
    await writesNothing(async () => refusedWith(await signInAs(t, claims)));
  });

  it('refuses a wrong signature and writes nothing', async () => {
    const t = await team();
    const begun = await start(`a@${t.domain}`);
    // The other provider signs with its own key, under the claims asked for.
    const wrapped = await fakeIdp({ issuer: ISSUER });
    wrapped.claims = { nonce: begun.nonce, sub: 's', email: `a@${t.domain}` };
    tokenFetch = wrapped.fetch;
    await writesNothing(async () => refusedWith(await answer(t.orgId, begun, {})));
  });

  it('rechecks a proof older than 24 hours at start and at callback', async () => {
    const t = await team();
    const stale = () =>
      db().prepare('UPDATE sso_domains SET checked_at = ?2 WHERE organization_id = ?1').bind(t.orgId, Date.now() - 2 * DAY).run();
    const gone = () => {
      const providers = fetch;
      vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).startsWith('https://cloudflare-dns.com/') ? Response.json({ Status: 3 }) : providers(input, init)) as typeof fetch);
    };
    const begun = await start(`a@${t.domain}`);
    await stale();
    gone();
    await refusedWith(await answer(t.orgId, begun, { sub: 's', email: `a@${t.domain}` }));
    expect((await post('/api/auth/sso/start', { email: `a@${t.domain}` })).status).toBe(404);
  });

  it('never signs in a person of another organization', async () => {
    const acme = await team();
    const globex = await team();
    const theirs = await inTeam(globex);
    await writesNothing(async () => refusedWith(await signInAs(acme, { sub: 's', email: theirs.email })));
  });

  it('never takes over an existing account', async () => {
    const t = await team();
    const account = await registerAccount(env, `ann@${t.domain}`);
    await writesNothing(async () => refusedWith(await signInAs(t, { sub: 'ann', email: account.email }), 'sso_link'));
  });

  it('lets a signed-in member connect their own account, then use it', async () => {
    const t = await team();
    const account = await connected(t, 'mine');
    expect(await identityOf(t.orgId, account.userId)).toMatchObject({ subject: 'mine', linked_by: 'self' });
    const response = await signInAs(t, { sub: 'mine', email: account.email });
    expect((await me(signedIn(response) ?? '')).body).toMatchObject({ userId: account.userId, orgId: t.orgId });
  });

  it('refuses to connect once the session that asked has signed out', async () => {
    const t = await team();
    const account = await inTeam(t);
    const begun = await started(await link(t, account.cookie));
    await post('/api/auth/logout', {}, { cookie: account.cookie });
    await writesNothing(async () => refusedWith(await answer(t.orgId, begun, { sub: 's', email: account.email })));
  });

  it('refuses to connect a different email address', async () => {
    const t = await team();
    const account = await inTeam(t);
    const begun = await started(await link(t, account.cookie));
    await writesNothing(async () => refusedWith(await answer(t.orgId, begun, { sub: 's', email: `other@${t.domain}` })));
  });

  it('tells a person with repositories of their own, when they connect, to keep signing in as before', async () => {
    const t = await team();
    const account = await inTeam(t);
    await db().prepare("INSERT INTO repositories (id, owner_id, organization_id, name) VALUES (?1, ?2, ?3, 'mine')")
      .bind(crypto.randomUUID(), account.userId, account.orgId).run();
    const response = await link(t, account.cookie);
    expect(response.status).toBe(409);
    expect(await response.text()).toContain('keep signing in with your passkey or a code by email');
  });

  it('replaces an older identity of the same person when they connect again', async () => {
    const t = await team();
    const account = await connected(t, 'old');
    const begun = await started(await link(t, account.cookie));
    await answer(t.orgId, begun, { sub: 'new', email: account.email });
    expect(await identityOf(t.orgId, account.userId)).toMatchObject({ subject: 'new' });
  });

  it.each(['another shared membership', 'an outside repository grant'])('refuses %s, pointing to a code by email', async (how) => {
    const t = await team();
    const account = await connected(t, 'mine');
    const other = await team();
    if (how === 'another shared membership') {
      await db().prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'member')")
        .bind(other.orgId, account.userId).run();
    } else {
      const repo = crypto.randomUUID();
      await db().batch([
        db().prepare("INSERT INTO repositories (id, owner_id, organization_id, name) VALUES (?1, ?2, ?3, 'r')").bind(repo, other.ownerId, other.orgId),
        db().prepare("INSERT INTO repository_access (user_id, repo_id, role) VALUES (?1, ?2, 'READ')").bind(account.userId, repo),
      ]);
    }
    await refusedWith(await signInAs(t, { sub: 'mine', email: account.email }), 'sso_other');
  });

  it('refuses a removed member, also under a new email from the provider, and by their account after an issuer change', async () => {
    const t = await team();
    const account = await connected(t, 'mine');
    await db().batch([
      db().prepare('UPDATE sso_identities SET removed_at = 1 WHERE organization_id = ?1 AND user_id = ?2').bind(t.orgId, account.userId),
      db().prepare('DELETE FROM organization_members WHERE organization_id = ?1 AND user_id = ?2').bind(t.orgId, account.userId),
    ]);
    await writesNothing(async () => refusedWith(await signInAs(t, { sub: 'mine', email: `renamed@${t.domain}` })));
    await writesNothing(async () => refusedWith(await signInAs(t, { sub: 'another-subject', email: account.email })));
  });

  it('lets them back after an owner clears the removal and adds them', async () => {
    const t = await team();
    const first = await signInAs(t, { sub: 'jit', email: `jit@${t.domain}` });
    const { userId } = (await me(signedIn(first) ?? '')).body;
    await db().batch([
      db().prepare('UPDATE sso_identities SET removed_at = 1 WHERE organization_id = ?1 AND user_id = ?2').bind(t.orgId, userId),
      db().prepare('DELETE FROM organization_members WHERE organization_id = ?1 AND user_id = ?2').bind(t.orgId, userId),
    ]);
    const owner = await db().prepare('SELECT id FROM users WHERE email = ?1').bind(t.ownerEmail).first<{ id: string }>();
    // The owner's own session is their home organization: the settings route names the team.
    const cleared = await app.request(
      `/api/sso/orgs/${t.orgId}/removed/${userId}`,
      { method: 'DELETE', headers: { 'content-type': 'application/json', cookie: await sessionFor(env, owner?.id ?? '') } },
      env,
    );
    expect(cleared.status).toBe(204);
    await db().prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'member')").bind(t.orgId, userId).run();
    const back = await signInAs(t, { sub: 'jit', email: `jit@${t.domain}` });
    expect((await me(signedIn(back) ?? '')).body.userId).toBe(userId);
  });

  it('treats an identity whose account is gone as no identity', async () => {
    const t = await team();
    await db().prepare(
      "INSERT INTO sso_identities (organization_id, issuer, subject, user_id, linked_by, created_at) VALUES (?1, ?2, 's', 'usr-gone', 'jit', 1)",
    ).bind(t.orgId, ISSUER).run();
    expect(signedIn(await signInAs(t, { sub: 's', email: `a@${t.domain}` }))).toBeDefined();
  });

  it('refuses new sign-ins once the Team lapses past its grace', async () => {
    const t = await team();
    const begun = await start(`a@${t.domain}`);
    await db().prepare("UPDATE team_subscriptions SET status = 'past_due', past_due_since = ?2 WHERE org_id = ?1")
      .bind(t.orgId, Date.now() - 30 * DAY).run();
    await writesNothing(async () => refusedWith(await answer(t.orgId, begun, { sub: 's', email: `a@${t.domain}` })));
  });

  it('does not come back to life when it races a disable', async () => {
    const t = await team();
    const account = await connected(t, 'mine');
    const begun = await start(account.email);
    // The connection is turned off after the callback has read it: while the provider is being asked for the token.
    tokenFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      await db().prepare('UPDATE sso_connections SET enabled = 0 WHERE organization_id = ?1').bind(t.orgId).run();
      return idp.fetch(input, init);
    }) as typeof fetch;
    await writesNothing(async () => refusedWith(await answer(t.orgId, begun, { sub: 'mine', email: account.email })));
  });

  it('creates the last seat in full, team membership included', async () => {
    const t = await team({ seats: 2 });
    const response = await signInAs(t, { sub: 's', email: `a@${t.domain}` });
    expect((await me(signedIn(response) ?? '')).body.orgId).toBe(t.orgId);
    expect(cookieOf(response, 'gv_device')).toBeDefined();
  });

  it('creates nothing past the seats, and says to ask an owner', async () => {
    const t = await team({ seats: 1 });
    await writesNothing(async () => refusedWith(await signInAs(t, { sub: 's', email: `a@${t.domain}` }), 'sso_seats'));
  });

  it('creates no account past the seats for two at once', async () => {
    const t = await team({ seats: 2 });
    const [one, two] = [await start(`a@${t.domain}`), await start(`b@${t.domain}`)];
    const responses = await Promise.all([
      answer(t.orgId, one, { sub: 'a', email: `a@${t.domain}` }),
      answer(t.orgId, two, { sub: 'b', email: `b@${t.domain}` }),
    ]);
    expect(responses.filter((response) => signedIn(response) !== undefined)).toHaveLength(1);
    const made = await db().prepare('SELECT COUNT(*) AS n FROM users WHERE email LIKE ?1').bind(`%@${t.domain}`).first<{ n: number }>();
    expect(made?.n).toBe(1);
  });

  it('returns a refusal for a provider error, and spends the state', async () => {
    const t = await team();
    const begun = await start(`a@${t.domain}`);
    await refusedWith(await callback(t.orgId, { state: begun.state, error: 'access_denied' }, begun.cookie));
    const left = await db().prepare('SELECT COUNT(*) AS n FROM sso_logins WHERE organization_id = ?1').bind(t.orgId).first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it.each(['https://evil.com', '//evil.com', '/\\evil.com'])('returns to / instead of %s', async (callbackUrl) => {
    const t = await team();
    const response = await signInAs(t, { sub: 's', email: `a@${t.domain}` }, { callbackUrl });
    expect(landed(response)).toBe(`${WEB}/`);
  });

  it('returns to a path on this site', async () => {
    const t = await team();
    const response = await signInAs(t, { sub: 's', email: `a@${t.domain}` }, { callbackUrl: '/repos?tab=1' });
    expect(landed(response)).toBe(`${WEB}/repos?tab=1`);
  });

  it('has no GET callback', async () => {
    const response = await app.request('/api/auth/sso/callback/org-1?code=x&state=y', {}, env);
    expect(response.status).toBeGreaterThanOrEqual(400);
  });

  it('logs a code and nothing else when anything fails', async () => {
    const t = await team();
    const logged: unknown[][] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args));
    }
    const begun = await start(`secretperson@${t.domain}`);
    byCode.set('secretcode', { nonce: 'wrong', sub: 'secretsubject', email: `secretperson@${t.domain}` });
    await refusedWith(await callback(t.orgId, { state: begun.state, code: 'secretcode' }, begun.cookie));
    const text = JSON.stringify(logged, (_key, value: unknown) => (value instanceof Error ? `${value.message} ${value.stack}` : value));
    expect(text).toContain('sso.refused');
    for (const private_ of ['secretperson', 'secretcode', 'secretsubject', 'client-secret', begun.state, begun.nonce, 'eyJ']) {
      expect(text).not.toContain(private_);
    }
  });

  it('lets an owner sign in with an emailed code while the provider is unreachable', async () => {
    const t = await team();
    vi.stubGlobal('fetch', (async () => {
      throw new Error('down');
    }) as typeof fetch);
    const response = await signInByCode(env, t.ownerEmail);
    expect(response.status).toBe(200);
  });
});

describe('an office behind one address', () => {
  let next = 0;
  const from = (ip: string, path: string, type: string, body: string) =>
    Promise.resolve(app.fetch(new Request(`https://api.gitvise.com${path}`, { method: 'POST', headers: { 'content-type': type, 'cf-connecting-ip': ip }, body }), env));

  it.each([
    ['start', '/api/auth/sso/start', 'application/json', '{"email":"a@nobody.com"}'],
    ['callback', '/api/auth/sso/callback/org-1', 'application/x-www-form-urlencoded', 'state=x'],
  ])('gets 60 attempts a minute at %s', async (_name, path, type, body) => {
    next += 1;
    const ip = `203.0.113.${next}`;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      expect((await from(ip, path, type, body)).status).not.toBe(429);
    }
    expect((await from(ip, path, type, body)).status).toBe(429);
  });
});

describe('what an owner is warned of', () => {
  const WARNING =
    'People whose account was created by single sign-on sign in with a code by email, then connect again.';
  const settings = async (t: Team, method = 'GET', body?: unknown) => {
    const response = await app.request(
      `/api/sso/orgs/${t.orgId}${method === 'GET' ? '' : '/connection'}`,
      { method, headers: { 'content-type': 'application/json', cookie: t.ownerCookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      env,
    );
    expect(response.status).toBe(200);
    return (await response.json()) as { warning?: string };
  };
  const moveTo = async (t: Team, issuer: string) => {
    const other = await fakeIdp({ issuer });
    vi.stubGlobal('fetch', other.fetch);
    return settings(t, 'PUT', { issuer, clientId: 'c', clientSecret: 'another', enabled: true });
  };

  it('before a change or removal, only when single sign-on has made accounts', async () => {
    const t = await team();
    await connected(t);
    expect((await settings(t)).warning).toBeUndefined();
    await signInAs(t, { sub: 'made', email: `made@${t.domain}` });
    expect((await settings(t)).warning).toBe(WARNING);
  });

  it('when the issuer changes, and not when it stays', async () => {
    const t = await team();
    await signInAs(t, { sub: 'made', email: `made@${t.domain}` });
    expect((await settings(t, 'PUT', { issuer: ISSUER, clientId: 'c', enabled: true })).warning).toBeUndefined();
    expect((await moveTo(t, 'https://login.another-idp.com')).warning).toBe(WARNING);
  });

  it('of removed people, once the issuer has changed', async () => {
    const t = await team();
    const gone = await registerAccount(env);
    await db()
      .prepare(
        "INSERT INTO sso_identities (organization_id, issuer, subject, user_id, linked_by, removed_at, created_at) VALUES (?1, ?2, 'g', ?3, 'self', 1, 1)",
      )
      .bind(t.orgId, ISSUER, gone.userId)
      .run();
    expect((await moveTo(t, 'https://login.another-idp.com')).warning).toBe(
      'People removed earlier stay out while this provider gives the same email address for them.',
    );
  });
});

describe('single sign-on and account deletion', () => {
  const beingDeleted = (userId: string) =>
    db().prepare("INSERT INTO deletion_jobs (id, subject_type, subject_id, requested_by, step) VALUES (?1, 'user', ?2, ?2, 'lock')").bind(`job-${hex()}`, userId).run();

  it('keeps the time of the sign-in on the session', async () => {
    const t = await team();
    const sub = `s-${hex()}`;
    const response = await signInAs(t, { sub, email: `new-${hex()}@${t.domain}` });
    const who = (await me(signedIn(response)!)).body;
    const row = await db().prepare('SELECT authenticated_at FROM sessions WHERE user_id = ?1').bind(who.userId).first<{ authenticated_at: number | null }>();
    expect(Math.abs((row?.authenticated_at ?? 0) - Date.now() / 1000)).toBeLessThan(30);
  });

  it('refuses a person who is being deleted, whether known by identity or by address, and writes nothing', async () => {
    const t = await team();
    const known = await connected(t);
    const unlinked = await inTeam(t);
    await beingDeleted(known.userId);
    await beingDeleted(unlinked.userId);
    await writesNothing(async () => {
      await refusedWith(await signInAs(t, { sub: known.sub, email: known.email }), 'sso');
      await refusedWith(await signInAs(t, { sub: `s-${hex()}`, email: unlinked.email }), 'sso');
    });
  });
});
