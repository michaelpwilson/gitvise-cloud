import { afterEach, describe, expect, it, vi } from 'vitest';
import { publicFetch, publicHttpsUrl } from '../src/sso/public-fetch';
import { openSecret, sealSecret, usableSecretsKey } from '../src/sso/secret';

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
