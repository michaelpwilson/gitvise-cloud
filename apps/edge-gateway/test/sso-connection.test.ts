import * as client from 'openid-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discover, issuerAllowed } from '../src/sso/oidc';
import { publicFetch, publicHttpsUrl } from '../src/sso/public-fetch';
import { openSecret, sealSecret, usableSecretsKey } from '../src/sso/secret';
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
