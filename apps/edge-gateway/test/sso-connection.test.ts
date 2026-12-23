import * as client from 'openid-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { discover, issuerAllowed } from '../src/sso/oidc';
import { ownHosts, publicFetch, publicHttpsUrl } from '../src/sso/public-fetch';
import { openSecret, sealSecret, usableSecretsKey } from '../src/sso/secret';
import { registerAccount, type Account } from './support/auth';
import { httpEnv, testEnv } from './support/bindings';
import { fakeIdp, type FakeIdp } from './support/fake-idp';

/** A Team's identity provider connection. Every provider is a stub: no request leaves the test Worker. */

const OWN = ['api.gitvise.com', 'web.gitvise.com'];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a customer URL', () => {
  it.each([
    'http://idp.example.com', 'ftp://idp.example.com', 'idp.example.com', '',
    'https://127.0.0.1', 'https://[::1]', 'https://2130706433', 'https://0x7f.1', 'https://169.254.169.254', 'https://127.0.0.1.',
    'https://localhost', 'https://localhost..', 'https://intranet', 'https://x.internal', 'https://x.local', 'https://x.localhost',
    'https://router.home.arpa', 'https://idp.lan', 'https://idp.example.com:8443', 'https://u:p@idp.example.com',
    'https://u@idp.example.com', 'https://api.gitvise.com', 'https://web.gitvise.com./', 'https://gitvise.com',
    'https://anything.GITVISE.com',
  ])('refuses %s', (url) => {
    expect(() => publicHttpsUrl(url, OWN)).toThrow('url_not_allowed');
  });

  it('accepts a public https URL, without its trailing dot', () => {
    expect(publicHttpsUrl('https://IDP.example.com./tenant', OWN).href).toBe('https://idp.example.com/tenant');
    expect(publicHttpsUrl('https://idp.example.com:443', OWN).href).toBe('https://idp.example.com/');
    expect(publicHttpsUrl('https://notgitvise.com', OWN).href).toBe('https://notgitvise.com/');
  });
});

describe('the safe fetch', () => {
  const URL_X = 'https://idp.example.com/x';
  const safe = (base: unknown) => publicFetch(OWN, base as typeof fetch);

  it('never follows a redirect', async () => {
    const base = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/' } }));
    await expect(safe(base)(URL_X)).rejects.toThrow('redirected');
    expect(base).toHaveBeenCalledTimes(1);
    expect(base).toHaveBeenCalledWith(URL_X, expect.objectContaining({ redirect: 'manual' }));
  });

  it('asks nothing of a URL it refuses, or of a Request object', async () => {
    const base = vi.fn(async () => new Response('ok'));
    await expect(safe(base)('https://127.0.0.1/x')).rejects.toThrow('url_not_allowed');
    await expect(safe(base)(new Request(URL_X))).rejects.toThrow('url_not_allowed');
    expect(base).not.toHaveBeenCalled();
  });

  it('passes the request on and hands back the answer', async () => {
    const base = vi.fn(async () => Response.json({ a: 1 }, { status: 401, headers: { 'x-a': 'b' } }));
    const response = await safe(base)(URL_X, { method: 'POST', body: 'q=1' });
    expect([response.status, response.headers.get('x-a'), await response.json()]).toEqual([401, 'b', { a: 1 }]);
    expect(base).toHaveBeenCalledWith(URL_X, expect.objectContaining({ method: 'POST', body: 'q=1' }));
  });

  it('stops reading a body over 256 KB', async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    await expect(safe(async () => new Response(endless))(URL_X)).rejects.toThrow('too_large');
    expect(pulled).toBeLessThan(10);
    const exact = await safe(async () => new Response(new Uint8Array(256 * 1024)))(URL_X);
    expect((await exact.arrayBuffer()).byteLength).toBe(256 * 1024);
    const declared = async () => new Response('x', { headers: { 'content-length': '300000' } });
    await expect(safe(declared)(URL_X)).rejects.toThrow('too_large');
  });

  it.each([
    ['no answer', () => new Promise<Response>(() => undefined)],
    ['a body that stalls', async () => new Response(new ReadableStream())],
  ])('gives up after 10 seconds on %s', async (_name, base) => {
    vi.useFakeTimers();
    const outcome = expect(safe(base)(URL_X)).rejects.toThrow('timeout');
    await vi.advanceTimersByTimeAsync(10_000);
    await outcome;
  });

  it('says nothing about the URL when the request fails', async () => {
    const base = async () => {
      throw new Error(`could not reach ${URL_X}?code=abc`);
    };
    await expect(safe(base)(URL_X)).rejects.toThrow(/^unreachable$/);
  });
});

describe('the sealed client secret', () => {
  // Test keys: 32 bytes of one letter.
  const key = btoa('k'.repeat(32));
  const bind = { orgId: 'org-a', connectionId: 'con-1' };

  it('seals as sso1 and opens only with the same key, organization and connection', async () => {
    const sealed = await sealSecret(key, 's3cret-value', bind);
    expect(sealed).toMatch(/^sso1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/);
    expect(await sealSecret(key, 's3cret-value', bind)).not.toBe(sealed);
    expect(await openSecret(key, sealed, bind)).toBe('s3cret-value');
    await expect(openSecret(key, sealed, { ...bind, orgId: 'org-b' })).rejects.toThrow();
    await expect(openSecret(key, sealed, { ...bind, connectionId: 'con-2' })).rejects.toThrow();
    await expect(openSecret(btoa('j'.repeat(32)), sealed, bind)).rejects.toThrow();
    await expect(openSecret(key, sealed.replace('sso1.', 'v1.'), bind)).rejects.toThrow();
    await expect(openSecret(key, `${sealed}.x`, bind)).rejects.toThrow();
  });

  it('refuses a shortened tag', async () => {
    const [version, iv, tag, data] = (await sealSecret(key, 's3cret-value', bind)).split('.');
    await expect(openSecret(key, [version, iv, tag!.slice(0, 16), data].join('.'), bind)).rejects.toThrow();
  });

  it.each([undefined, '', btoa('k'.repeat(16)), 'not base64!'])('takes no key but 32 bytes of base64: %s', async (bad) => {
    expect(usableSecretsKey(bad)).toBe(false);
    await expect(sealSecret(bad!, 'x', bind)).rejects.toThrow();
  });
});

const ISSUER = 'https://idp.example.com';
const connect = (idp: FakeIdp, issuer = ISSUER) => discover({ issuer, clientId: 'c', clientSecret: 's3cret-value' }, publicFetch(OWN, idp.fetch));

/** Signs in against the fake provider as far as the ID token, which is what checks its signature. */
async function exchange(idp: FakeIdp) {
  const configuration = await connect(idp);
  return client.authorizationCodeGrant(configuration, new URL('https://app.example.com/callback?code=abc&state=s1'), {
    expectedState: 's1',
    expectedNonce: 'n1',
    pkceCodeVerifier: client.randomPKCECodeVerifier(),
  });
}

describe('discovering a provider', () => {
  it('reads the metadata and checks an ID token against the published keys, all through the safe fetch', async () => {
    const idp = await fakeIdp({ issuer: ISSUER });
    idp.claims = { nonce: 'n1' };
    expect((await exchange(idp)).claims()?.sub).toBe('subject-1');
    expect(idp.calls.map((call) => call.url)).toEqual([`${ISSUER}/.well-known/openid-configuration`, `${ISSUER}/token`, `${ISSUER}/keys`]);
  });

  it('refuses an ID token signed by another key', async () => {
    const idp = await fakeIdp({ issuer: ISSUER });
    const other = await fakeIdp({ issuer: ISSUER });
    other.claims = { nonce: 'n1' };
    const mixed: FakeIdp = {
      ...idp,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
        (String(input).endsWith('/token') ? other : idp).fetch(input, init)) as typeof fetch,
    };
    await expect(exchange(mixed)).rejects.toThrow();
    expect(idp.calls.map((call) => call.url)).toContain(`${ISSUER}/keys`);
  });

  it('takes no fetch but the safe one', async () => {
    const idp = await fakeIdp({ issuer: ISSUER });
    await expect(discover({ issuer: ISSUER, clientId: 'c', clientSecret: 's' }, idp.fetch)).rejects.toMatchObject({ code: 'unsafe_fetch' });
    expect(idp.calls).toEqual([]);
  });

  it.each(['token_endpoint', 'jwks_uri', 'authorization_endpoint'])('refuses metadata whose %s points inward', async (endpoint) => {
    for (const value of ['https://127.0.0.1/x', 'https://idp.internal/x', 'https://api.gitvise.com/x', 'http://idp.example.com/x', undefined]) {
      const idp = await fakeIdp({ issuer: ISSUER });
      idp.metadata = { [endpoint]: value };
      await expect(connect(idp)).rejects.toThrow(/url_not_allowed|endpoint_missing/);
      expect(idp.calls).toHaveLength(1);
    }
  });

  it('refuses a redirect at discovery and at the keys', async () => {
    const redirect = async () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/' } });
    const asked: string[] = [];
    await expect(
      discover({ issuer: ISSUER, clientId: 'c', clientSecret: 's' }, publicFetch(OWN, (async (url: string) => (asked.push(url), redirect())) as typeof fetch)),
    ).rejects.toMatchObject({ code: 'redirected' });
    expect(asked).toHaveLength(1);
    const idp = await fakeIdp({ issuer: ISSUER });
    idp.claims = { nonce: 'n1' };
    const moved: FakeIdp = {
      ...idp,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith('/keys') ? redirect() : idp.fetch(input, init)) as typeof fetch,
    };
    await expect(exchange(moved)).rejects.toThrow();
    expect(idp.calls.map((call) => call.url)).not.toContain('https://127.0.0.1/');
  });

  it.each(['common', 'organizations', 'consumers', '9188040d-6c67-4c5b-b112-36a304b66dad'])('refuses the Microsoft %s issuer', async (tenant) => {
    const issuer = `https://login.microsoftonline.com/${tenant}/v2.0`;
    expect(issuerAllowed(new URL(issuer))).toBe(false);
    const idp = await fakeIdp({ issuer });
    await expect(connect(idp, issuer)).rejects.toMatchObject({ code: 'issuer_not_allowed' });
    expect(idp.calls).toEqual([]);
  });

  it('refuses sts.windows.net and the other shared Microsoft hosts, and takes one tenant', () => {
    const tenant = '6f1c2d3e-1111-4222-8333-444455556666';
    for (const issuer of [
      `https://sts.windows.net/${tenant}/`,
      `https://login.windows.net/${tenant}/v2.0`,
      'https://login.microsoftonline.us/common/v2.0',
      `https://login.microsoftonline.com/${tenant}`,
      `https://login.microsoftonline.com/${tenant}/v2.0/extra`,
      'https://login.microsoftonline.com./common/v2.0',
      'https://idp.example.com/.well-known/openid-configuration',
      'https://idp.example.com/?x=1',
      'https://idp.example.com/#x',
    ]) {
      expect(issuerAllowed(new URL(issuer)), issuer).toBe(false);
    }
    expect(issuerAllowed(new URL(`https://login.microsoftonline.com/${tenant}/v2.0`))).toBe(true);
    expect(issuerAllowed(new URL('https://accounts.google.com'))).toBe(true);
  });

  it('refuses metadata that names another issuer, even where the library allows it', async () => {
    const issuer = 'https://login.microsoftonline.com/6f1c2d3e-1111-4222-8333-444455556666/v2.0';
    for (const [asked, named] of [
      [issuer, 'https://login.microsoftonline.com/{tenantid}/v2.0'],
      [ISSUER, 'https://other.example.com'],
    ] as const) {
      const idp = await fakeIdp({ issuer: asked });
      idp.metadata = { issuer: named };
      await expect(connect(idp, asked)).rejects.toThrow();
    }
  });

  it('refuses a provider that cannot answer with a form POST', async () => {
    for (const modes of [['query', 'fragment'], undefined, 'form_post']) {
      const idp = await fakeIdp({ issuer: ISSUER });
      idp.metadata = { response_modes_supported: modes };
      await expect(connect(idp)).rejects.toMatchObject({ code: 'no_form_post' });
    }
  });

  it.each([
    [['client_secret_basic'], 'basic'],
    [['client_secret_post'], 'post'],
    [['client_secret_post', 'client_secret_basic'], 'basic'],
    [undefined, 'basic'],
  ])('sends the secret by %s', async (methods, sent) => {
    const idp = await fakeIdp({ issuer: ISSUER });
    idp.metadata = { token_endpoint_auth_methods_supported: methods };
    idp.claims = { nonce: 'n1' };
    await exchange(idp);
    const token = idp.calls.find((call) => call.url.endsWith('/token'))!;
    const inBody = new URLSearchParams(token.body).get('client_secret');
    if (sent === 'basic') {
      expect(token.headers.get('authorization')).toBe(`Basic ${btoa('c:s3cret%2Dvalue')}`);
      expect(inBody).toBeNull();
    } else {
      expect(token.headers.get('authorization')).toBeNull();
      expect(inBody).toBe('s3cret-value');
    }
  });

  it('refuses a provider that offers neither', async () => {
    for (const methods of [['private_key_jwt'], [], 'client_secret_basic']) {
      const idp = await fakeIdp({ issuer: ISSUER });
      idp.metadata = { token_endpoint_auth_methods_supported: methods };
      await expect(connect(idp)).rejects.toMatchObject({ code: 'no_client_auth' });
    }
  });
});

// Test keys: 32 bytes of one letter.
const SECRETS_KEY = btoa('k'.repeat(32));
const WEB = 'https://web.example.test';
const env: GatewayEnv = httpEnv({ PUBLIC_APP_URL: WEB, SECRETS_ENCRYPTION_KEY: SECRETS_KEY });

type Person = Account & { send(method: string, path: string, body?: unknown, withEnv?: GatewayEnv): Promise<Response> };

const person = (account: Account): Person => ({
  ...account,
  send: (method, path, body, withEnv = env) =>
    Promise.resolve(
      app.request(
        path,
        { method, headers: { 'content-type': 'application/json', cookie: account.cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
        withEnv,
      ),
    ),
});

async function join(orgId: string, role: 'owner' | 'admin' | 'member'): Promise<Person> {
  const account = await registerAccount(env);
  await testEnv.D1.prepare('INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, ?3)').bind(orgId, account.userId, role).run();
  return person(account);
}

/** A business organization, its owner and, when `team`, an active Team. */
async function sharedOrg({ team = true } = {}): Promise<{ orgId: string; owner: Person }> {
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

async function provider(issuer = ISSUER): Promise<FakeIdp> {
  const idp = await fakeIdp({ issuer });
  vi.stubGlobal('fetch', idp.fetch);
  return idp;
}

const connectionPath = (orgId: string) => `/api/sso/orgs/${orgId}/connection`;
const body = (over: Record<string, unknown> = {}) => ({ issuer: ISSUER, clientId: 'c', clientSecret: 's3cret-value', enabled: true, ...over });
const save = (orgId: string, who: Person, over: Record<string, unknown> = {}) => who.send('PUT', connectionPath(orgId), body(over));
const row = (orgId: string) =>
  testEnv.D1.prepare('SELECT id, issuer, client_id, client_secret_sealed AS sealed, enabled, updated_by FROM sso_connections WHERE organization_id = ?1')
    .bind(orgId)
    .first<{ id: string; issuer: string; client_id: string; sealed: string; enabled: number; updated_by: string }>();

async function identities(orgId: string): Promise<string[]> {
  const rows = await testEnv.D1.prepare('SELECT subject FROM sso_identities WHERE organization_id = ?1 ORDER BY subject').bind(orgId).all<{ subject: string }>();
  return rows.results.map((found) => found.subject);
}

async function addIdentities(orgId: string, issuer: string): Promise<void> {
  await testEnv.D1.prepare(
    `INSERT INTO sso_identities (organization_id, issuer, subject, user_id, linked_by, removed_at, created_at)
     VALUES (?1, ?2, 'kept', 'usr-1', 'jit', 2, 1), (?1, ?2, 'live', 'usr-2', 'self', NULL, 1)`,
  )
    .bind(orgId, issuer)
    .run();
}

describe('saving a connection', () => {
  it('seals the secret and never returns it', async () => {
    await provider();
    const { orgId, owner } = await sharedOrg();
    const saved = await save(orgId, owner);
    expect(saved.status).toBe(200);
    const answer = await saved.text();
    expect(JSON.parse(answer)).toEqual({ issuer: ISSUER, clientId: 'c', hasSecret: true, enabled: true });
    const stored = (await row(orgId))!;
    expect(stored).toMatchObject({ issuer: ISSUER, client_id: 'c', enabled: 1, updated_by: owner.userId });
    expect(stored.sealed).toMatch(/^sso1\./);
    expect(await openSecret(SECRETS_KEY, stored.sealed, { orgId, connectionId: stored.id })).toBe('s3cret-value');
    const view = await (await owner.send('GET', `/api/sso/orgs/${orgId}`)).text();
    for (const text of [answer, view]) {
      expect(text).not.toContain('s3cret-value');
      expect(text).not.toContain(stored.sealed);
    }
  });

  it('does not open a secret moved to another organization or connection', async () => {
    await provider();
    const first = await sharedOrg();
    const second = await sharedOrg();
    await save(first.orgId, first.owner);
    await save(second.orgId, second.owner);
    const a = (await row(first.orgId))!;
    const b = (await row(second.orgId))!;
    await testEnv.D1.prepare('UPDATE sso_connections SET client_secret_sealed = ?2 WHERE organization_id = ?1').bind(second.orgId, a.sealed).run();
    // Saving without a secret has to open the saved one, which was sealed for the other row.
    const response = await second.owner.send('PUT', connectionPath(second.orgId), body({ clientSecret: undefined }));
    expect(response.status).toBe(409);
    await expect(openSecret(SECRETS_KEY, a.sealed, { orgId: second.orgId, connectionId: b.id })).rejects.toThrow();
  });

  it('keeps the saved secret for the same issuer, and asks again for a new one', async () => {
    await provider();
    const { orgId, owner } = await sharedOrg();
    expect((await save(orgId, owner, { clientSecret: undefined })).status).toBe(400);
    await save(orgId, owner);
    const first = (await row(orgId))!;
    const again = await save(orgId, owner, { issuer: `${ISSUER}/`, clientSecret: undefined, clientId: 'c2', enabled: false });
    expect(again.status).toBe(200);
    const second = (await row(orgId))!;
    expect(second).toMatchObject({ id: first.id, client_id: 'c2', enabled: 0 });
    expect(await openSecret(SECRETS_KEY, second.sealed, { orgId, connectionId: second.id })).toBe('s3cret-value');

    const other = await provider('https://other.example.com');
    const refusedSave = await save(orgId, owner, { issuer: 'https://other.example.com', clientSecret: undefined });
    expect(refusedSave.status).toBe(400);
    // The saved secret is never sent towards a provider it was not given for: nothing is even asked of it.
    expect(other.calls).toEqual([]);
    expect(await row(orgId)).toEqual(second);

    expect((await save(orgId, owner, { issuer: 'https://other.example.com', clientSecret: 'another' })).status).toBe(200);
    expect((await row(orgId))!.id).not.toBe(first.id);
  });

  it('keeps removed identities when the issuer changes or the connection is deleted', async () => {
    await provider();
    const { orgId, owner } = await sharedOrg();
    const bystander = await sharedOrg();
    await addIdentities(bystander.orgId, ISSUER);
    await save(orgId, owner);
    await addIdentities(orgId, ISSUER);
    await save(orgId, owner, { clientSecret: undefined });
    expect(await identities(orgId)).toEqual(['kept', 'live']);

    await provider('https://other.example.com');
    await save(orgId, owner, { issuer: 'https://other.example.com' });
    expect(await identities(orgId)).toEqual(['kept']);

    await testEnv.D1.prepare('DELETE FROM sso_identities WHERE organization_id = ?1').bind(orgId).run();
    await addIdentities(orgId, 'https://other.example.com');
    expect((await owner.send('DELETE', connectionPath(orgId))).status).toBe(204);
    expect(await row(orgId)).toBeNull();
    expect(await identities(orgId)).toEqual(['kept']);
    expect(await identities(bystander.orgId)).toEqual(['kept', 'live']);
  });

  it('writes nothing over a connection that changed while the provider was asked', async () => {
    const idp = await provider();
    const { orgId, owner } = await sharedOrg();
    await save(orgId, owner);
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
      await testEnv.D1.prepare("UPDATE sso_connections SET id = 'con-newer', issuer = 'https://newer.example.com' WHERE organization_id = ?1").bind(orgId).run();
      return idp.fetch(input, init);
    }) as typeof fetch);
    expect((await save(orgId, owner, { clientSecret: undefined })).status).toBe(409);
    expect(await row(orgId)).toMatchObject({ id: 'con-newer', issuer: 'https://newer.example.com' });
  });

  it.each([
    ['an inward issuer', { issuer: 'https://127.0.0.1' }],
    ['our own host', { issuer: 'https://web.example.test' }],
    ['a shared Microsoft issuer', { issuer: 'https://login.microsoftonline.com/common/v2.0' }],
    ['no issuer', { issuer: undefined }],
    ['no client id', { clientId: '' }],
    ['a client id that is not text', { clientId: 7 }],
    ['an empty secret', { clientSecret: '' }],
    ['a secret that is far too long', { clientSecret: 'x'.repeat(5000) }],
    ['enabled left out', { enabled: undefined }],
  ])('refuses %s without asking anything', async (_label, over) => {
    const idp = await provider();
    const { orgId, owner } = await sharedOrg();
    expect((await save(orgId, owner, over)).status).toBe(400);
    expect(idp.calls).toEqual([]);
    expect(await row(orgId)).toBeNull();
  });

  it.each(['PUBLIC_APP_URL', 'CLOUDFLARE_GATEWAY_URL', 'PREVIEW_PUBLIC_ORIGIN', 'SCREENSHOT_WORKER_URL'])(
    'refuses an issuer beside the host of %s',
    async (name) => {
      const idp = await provider('https://idp.ourcompany.com');
      const { orgId, owner } = await sharedOrg();
      const ours = httpEnv({ PUBLIC_APP_URL: WEB, SECRETS_ENCRYPTION_KEY: SECRETS_KEY, [name]: 'https://app.ourcompany.com' });
      const response = await owner.send('PUT', connectionPath(orgId), body({ issuer: 'https://idp.ourcompany.com' }), ours);
      expect(response.status).toBe(400);
      expect(idp.calls).toEqual([]);
    },
  );

  it('logs a code and nothing else when discovery fails', async () => {
    const { orgId, owner } = await sharedOrg();
    const logged = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    vi.stubGlobal('fetch', (async () => {
      throw new Error('could not reach https://idp.example.com/?code=abc with s3cret-value for a@b.com');
    }) as typeof fetch);
    const response = await save(orgId, owner);
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).toContain('unreachable');
    for (const secret of ['s3cret-value', 'code=abc', 'a@b.com']) expect(text).not.toContain(secret);
    expect(logged.flatMap((spy) => spy.mock.calls)).toEqual([[{ event: 'sso.refused', code: 'unreachable' }]]);
    expect(await row(orgId)).toBeNull();
  });

  it('answers 503 with no SECRETS_ENCRYPTION_KEY', async () => {
    const idp = await provider();
    const { orgId, owner } = await sharedOrg();
    for (const SECRETS_ENCRYPTION_KEY of [undefined, '', btoa('short')]) {
      const unset = httpEnv({ PUBLIC_APP_URL: WEB, SECRETS_ENCRYPTION_KEY });
      const response = await owner.send('PUT', connectionPath(orgId), body(), unset);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: 'UNCONFIGURED' } });
    }
    expect(idp.calls).toEqual([]);
    expect(await row(orgId)).toBeNull();
  });

  it('lets only an owner save or delete, and only a Team save', async () => {
    await provider();
    const { orgId, owner } = await sharedOrg();
    await save(orgId, owner);
    const admin = await join(orgId, 'admin');
    const stranger = person(await registerAccount(env));
    for (const [who, status] of [
      [admin, 403],
      [stranger, 404],
    ] as const) {
      expect((await save(orgId, who)).status).toBe(status);
      expect((await who.send('DELETE', connectionPath(orgId))).status).toBe(status);
    }
    expect((await app.request(connectionPath(orgId), { method: 'DELETE' }, env)).status).toBe(401);
    expect(await row(orgId)).not.toBeNull();

    await testEnv.D1.prepare("UPDATE team_subscriptions SET status = 'canceled' WHERE org_id = ?1").bind(orgId).run();
    expect((await save(orgId, owner)).status).toBe(402);
    expect((await owner.send('DELETE', connectionPath(orgId))).status).toBe(204);
    expect(await row(orgId)).toBeNull();
  });
});

interface Owed {
  id: string;
  organization_id: string;
  repo_id: string;
  kind: string;
  source_id: string;
  data: string;
  waiting: number;
  occurred_at: number;
  attempted_at: number;
}

/** What the gateway has owed the organization's signed log, oldest first, with each row's data read. */
async function owed(orgId: string): Promise<(Omit<Owed, 'data'> & { data: Record<string, unknown> })[]> {
  const rows = await testEnv.D1.prepare('SELECT * FROM audit_pending_records WHERE organization_id = ?1 ORDER BY rowid').bind(orgId).all<Owed>();
  return rows.results.map((found) => ({ ...found, data: JSON.parse(found.data) as Record<string, unknown> }));
}

const said = async (orgId: string) => (await owed(orgId)).map(({ kind, data }) => [kind, data]);

describe("the organization's signed activity log", () => {
  it('is owed a record for a saved and a removed connection, in the outbox shape, with no secret', async () => {
    await provider();
    const { orgId, owner } = await sharedOrg();
    const before = Date.now();
    await save(orgId, owner);
    await save(orgId, owner, { clientSecret: undefined, enabled: false });
    expect((await owner.send('DELETE', connectionPath(orgId))).status).toBe(204);
    expect(await said(orgId)).toEqual([
      ['sso.connection_saved', { actorId: owner.userId, issuer: ISSUER, enabled: true }],
      ['sso.connection_saved', { actorId: owner.userId, issuer: ISSUER, enabled: false }],
      ['sso.connection_removed', { actorId: owner.userId, issuer: ISSUER }],
    ]);
    const rows = await owed(orgId);
    for (const found of rows) {
      expect(found).toMatchObject({ repo_id: '', waiting: 0, attempted_at: found.occurred_at });
      expect(found.occurred_at).toBeGreaterThanOrEqual(before);
    }
    expect(new Set(rows.flatMap((found) => [found.id, found.source_id])).size).toBe(6);
    expect(JSON.stringify(rows)).not.toContain('s3cret-value');
    expect(JSON.stringify(rows)).not.toContain('sso1.');
  });

  it('is owed nothing for a change that did not happen', async () => {
    const idp = await provider();
    const { orgId, owner } = await sharedOrg();
    expect((await owner.send('DELETE', connectionPath(orgId))).status).toBe(204);
    idp.metadata = { response_modes_supported: ['query'] };
    expect((await save(orgId, owner)).status).toBe(400);
    expect((await owner.send('DELETE', `/api/sso/orgs/${orgId}/domains/acme.com`)).status).toBe(404);
    expect(await owed(orgId)).toEqual([]);
  });

  it('is owed a record for a verified and a deleted domain', async () => {
    const { orgId, owner } = await sharedOrg();
    const domain = `d${crypto.randomUUID().slice(0, 12)}.com`;
    const added = await owner.send('POST', `/api/sso/orgs/${orgId}/domains`, { domain });
    const { record } = (await added.json()) as { record: { value: string } };
    vi.stubGlobal('fetch', (async () => Response.json({ Status: 3 })) as typeof fetch);
    expect((await owner.send('POST', `/api/sso/orgs/${orgId}/domains/${domain}/verify`, {})).status).toBe(409);
    expect(await owed(orgId)).toEqual([]);
    vi.stubGlobal('fetch', (async () => Response.json({ Status: 0, Answer: [{ type: 16, data: `"${record.value}"` }] })) as typeof fetch);
    expect((await owner.send('POST', `/api/sso/orgs/${orgId}/domains/${domain}/verify`, {})).status).toBe(200);
    expect((await owner.send('DELETE', `/api/sso/orgs/${orgId}/domains/${domain}`)).status).toBe(204);
    expect(await said(orgId)).toEqual([
      ['sso.domain_verified', { actorId: owner.userId, domain }],
      ['sso.domain_removed', { actorId: owner.userId, domain }],
    ]);
  });
});

describe('saving, held to its limits', () => {
  it('allows 10 saves a minute for an organization, counted before the provider is asked', async () => {
    const idp = await provider();
    const { orgId, owner } = await sharedOrg();
    for (let i = 0; i < 10; i += 1) expect((await save(orgId, owner)).status).toBe(200);
    const asked = idp.calls.length;
    const over = await save(orgId, owner);
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(idp.calls).toHaveLength(asked);
    const other = await sharedOrg();
    expect((await save(other.orgId, other.owner)).status).toBe(200);
  });

  it('does not bring back an old secret over one saved while the provider was asked', async () => {
    const idp = await provider();
    const { orgId, owner } = await sharedOrg();
    await save(orgId, owner);
    let newer: { sealed: string } | null = null;
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
      // Another save of the same issuer, with a new secret, lands during this one's discovery.
      vi.stubGlobal('fetch', idp.fetch);
      expect((await save(orgId, owner, { clientSecret: 'the-new-secret' })).status).toBe(200);
      newer = await row(orgId);
      return idp.fetch(input, init);
    }) as typeof fetch);
    expect((await save(orgId, owner, { clientSecret: undefined })).status).toBe(409);
    const stored = (await row(orgId))!;
    expect(stored.sealed).toBe(newer!.sealed);
    expect(await openSecret(SECRETS_KEY, stored.sealed, { orgId, connectionId: stored.id })).toBe('the-new-secret');
  });

  it.each([
    'https://login.microsoftonline.com/common/v2.0',
    'https://login.microsoftonline.com/organizations/v2.0',
    'https://sts.windows.net/6f1c2d3e-1111-4222-8333-444455556666/',
  ])('says which address to use instead of %s', async (issuer) => {
    const { orgId, owner } = await sharedOrg();
    const response = await save(orgId, owner, { issuer });
    expect(await response.json()).toMatchObject({
      error: { message: expect.stringContaining('use https://login.microsoftonline.com/<directory ID>/v2.0') },
    });
  });
});

describe('our own workers.dev hosts', () => {
  const refuses = (from: Partial<GatewayEnv>, url: string, requestUrl = 'https://api.gitvise.com/x') => {
    try {
      publicHttpsUrl(url, ownHosts(httpEnv(from), requestUrl));
      return false;
    } catch {
      return true;
    }
  };

  it('are all of workers.dev while the account subdomain is not known', () => {
    expect(refuses({}, 'https://idp.anyone.workers.dev')).toBe(true);
    expect(refuses({}, 'https://idp.example.com')).toBe(false);
  });

  it.each<[string, Partial<GatewayEnv>, string?]>([
    ['WORKERS_DEV_SUBDOMAIN', { WORKERS_DEV_SUBDOMAIN: 'ours' }],
    ['a configured URL', { CLOUDFLARE_GATEWAY_URL: 'https://gateway.ours.workers.dev' }],
    ["the request's own host", {}, 'https://gateway.ours.workers.dev/x'],
  ])('are only the account subdomain, known from %s', (_label, from, requestUrl) => {
    expect(refuses(from, 'https://anything.ours.workers.dev', requestUrl)).toBe(true);
    expect(refuses(from, 'https://ours.workers.dev', requestUrl)).toBe(true);
    expect(refuses(from, 'https://idp.theirs.workers.dev', requestUrl)).toBe(false);
  });
});

describe('the sessions of a connection that changes', () => {
  /** An SSO session row, a password session row and a sign-in on its way, for an organization. */
  async function inUse(orgId: string, userId: string) {
    const hex = crypto.randomUUID().slice(0, 12);
    const session = (id: string) =>
      testEnv.D1.prepare("INSERT INTO sessions (id, user_id, org_id, role, expires_at) VALUES (?1, ?2, ?3, 'member', 9999999999)").bind(id, userId, orgId);
    await testEnv.D1.batch([
      session(`sso-${hex}`),
      session(`pw-${hex}`),
      testEnv.D1.prepare("INSERT INTO sso_sessions (session_id, organization_id, connection_id) VALUES (?1, ?2, 'c')").bind(`sso-${hex}`, orgId),
      testEnv.D1.prepare(
        "INSERT INTO sso_logins (state_hash, organization_id, connection_id, verifier, nonce, return_to, expires_at) VALUES (?1, ?2, 'c', 'v', 'n', '/', 9999999999999)",
      ).bind(`state-${hex}`, orgId),
    ]);
    return async () => {
      const revoked = async (id: string) =>
        (await testEnv.D1.prepare('SELECT revoked_at FROM sessions WHERE id = ?1').bind(id).first<{ revoked_at: number | null }>())!.revoked_at !== null;
      const count = async (table: string) =>
        (await testEnv.D1.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE organization_id = ?1`).bind(orgId).first<{ n: number }>())!.n;
      return {
        sso: await revoked(`sso-${hex}`),
        password: await revoked(`pw-${hex}`),
        logins: await count('sso_logins'),
        marks: await count('sso_sessions'),
      };
    };
  }

  const ENDED = { sso: true, password: false, logins: 0, marks: 1 };
  const KEPT = { sso: false, password: false, logins: 1, marks: 1 };

  it('ends them when it is turned off', async () => {
    await provider();
    const { orgId, owner } = await sharedOrg();
    await save(orgId, owner);
    const state = await inUse(orgId, owner.userId);
    expect((await save(orgId, owner, { clientSecret: undefined })).status).toBe(200);
    expect(await state()).toEqual(KEPT);
    expect((await save(orgId, owner, { clientSecret: undefined, enabled: false })).status).toBe(200);
    expect(await state()).toEqual(ENDED);
  });

  it('ends them when it gets a new issuer', async () => {
    await provider();
    const { orgId, owner } = await sharedOrg();
    await save(orgId, owner);
    const state = await inUse(orgId, owner.userId);
    await provider('https://other.example.com');
    expect((await save(orgId, owner, { issuer: 'https://other.example.com' })).status).toBe(200);
    expect(await state()).toEqual(ENDED);
  });

  it('ends them when it is deleted', async () => {
    await provider();
    const { orgId, owner } = await sharedOrg();
    await save(orgId, owner);
    const state = await inUse(orgId, owner.userId);
    expect((await owner.send('DELETE', connectionPath(orgId))).status).toBe(204);
    expect(await state()).toEqual(ENDED);
  });

  it('keeps them over a save that was refused', async () => {
    const idp = await provider();
    const { orgId, owner } = await sharedOrg();
    await save(orgId, owner);
    const state = await inUse(orgId, owner.userId);
    idp.metadata = { response_modes_supported: ['query'] };
    expect((await save(orgId, owner, { enabled: false })).status).toBe(400);
    expect(await state()).toEqual(KEPT);
  });
});
