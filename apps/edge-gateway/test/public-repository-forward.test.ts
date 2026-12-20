import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { GATEWAY_IDENTITY_HEADERS } from '../src/auth/gateway-identity';
import type { GatewayEnv } from '../src/env';
import { registerAccount } from './support/auth';
import { httpEnv } from './support/bindings';

/**
 * apps/api serves two anonymous, read-only summaries of a PUBLIC repository for signed-out visitors and link-preview
 * crawlers. The gateway has no route of its own for them: they reach the container through the forwarding fallback,
 * which attaches no identity to a caller it does not know and counts the caller against the per-address limit.
 * `/api/v1/*` is apps/api's surface and is never gated here; the container decides what a caller with no identity may
 * read. These tests pin that for the two public paths.
 */
const ORIGIN = 'https://api.gitvise.com';
const REPOSITORY = '/api/v1/public/repositories/ada/engine';
const ITEM = `${REPOSITORY}/pulls/7b0f8f0e-6c1d-4a55-9d2e-1f3a5b7c9d11`;

interface Forwarded {
  readonly method: string;
  readonly path: string;
  readonly headers: Headers;
}

function recording(seen: Forwarded[]): GatewayEnv['GitViseApiContainer'] {
  return {
    getByName: () => ({
      fetch: (request: Request): Promise<Response> => {
        seen.push({ method: request.method, path: new URL(request.url).pathname, headers: request.headers });
        return Promise.resolve(new Response('{"owner":"ada","name":"engine"}', { status: 200, headers: { 'content-type': 'application/json' } }));
      },
    }),
  } as unknown as GatewayEnv['GitViseApiContainer'];
}

function limiter(success: boolean): { keys: string[]; binding: NonNullable<GatewayEnv['API_RATE_LIMIT']> } {
  const keys: string[] = [];
  const binding = {
    limit: ({ key }: { key: string }) => {
      keys.push(key);
      return Promise.resolve({ success });
    },
  } as unknown as NonNullable<GatewayEnv['API_RATE_LIMIT']>;
  return { keys, binding };
}

describe('public repository summaries reach apps/api without a session', () => {
  it('forwards an anonymous GET of each public path with no identity headers', async () => {
    for (const path of [REPOSITORY, ITEM]) {
      const seen: Forwarded[] = [];
      const response = await app.request(`${ORIGIN}${path}`, { method: 'GET' }, httpEnv({ GitViseApiContainer: recording(seen) }));

      expect(response.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.method).toBe('GET');
      expect(seen[0]?.path).toBe(path);
      for (const name of GATEWAY_IDENTITY_HEADERS) expect(seen[0]?.headers.get(name)).toBeNull();
    }
  });

  it('does not forward identity headers a caller sends, with or without a session cookie that is not valid', async () => {
    const forged = {
      'x-gitvise-user-id': '11111111-1111-4111-8111-111111111111',
      'x-gitvise-org-id': '22222222-2222-4222-8222-222222222222',
      'x-gitvise-user-email': 'forged@example.test',
      'x-gitvise-timestamp': String(Date.now()),
      'x-gitvise-signature': 'a'.repeat(64),
    };
    for (const extra of [{}, { cookie: 'gv_session=v1.bm90LWEtc2Vzc2lvbg.bm90LWEtc2lnbmF0dXJl' }]) {
      const seen: Forwarded[] = [];
      await app.request(`${ORIGIN}${ITEM}`, { method: 'GET', headers: { ...forged, ...extra } }, httpEnv({ GitViseApiContainer: recording(seen) }));

      expect(seen).toHaveLength(1);
      for (const name of GATEWAY_IDENTITY_HEADERS) expect(seen[0]?.headers.get(name)).toBeNull();
    }
  });

  it('counts an anonymous caller against the limit for its client address, and forwards nothing once over it', async () => {
    const allowed = limiter(true);
    const seen: Forwarded[] = [];
    const ok = await app.request(
      `${ORIGIN}${REPOSITORY}`,
      { method: 'GET', headers: { 'cf-connecting-ip': '203.0.113.9' } },
      httpEnv({ GitViseApiContainer: recording(seen), API_RATE_LIMIT: allowed.binding }),
    );
    expect(ok.status).toBe(200);
    expect(allowed.keys).toEqual(['ip:203.0.113.9']);

    const refused = limiter(false);
    const blocked: Forwarded[] = [];
    const over = await app.request(
      `${ORIGIN}${ITEM}`,
      { method: 'GET', headers: { 'cf-connecting-ip': '203.0.113.9' } },
      httpEnv({ GitViseApiContainer: recording(blocked), API_RATE_LIMIT: refused.binding }),
    );
    expect(over.status).toBe(429);
    expect(blocked).toHaveLength(0);
  });

  it('gives an anonymous write, or any other anonymous /api/v1 path, no identity either: the container refuses those itself', async () => {
    const calls: [string, string][] = [
      ['POST', REPOSITORY],
      ['DELETE', ITEM],
      ['GET', '/api/v1/repositories/ada/engine'],
      ['GET', '/api/v1/public/other'],
    ];
    for (const [method, path] of calls) {
      const seen: Forwarded[] = [];
      await app.request(`${ORIGIN}${path}`, { method }, httpEnv({ GitViseApiContainer: recording(seen) }));
      expect(seen).toHaveLength(1);
      for (const name of GATEWAY_IDENTITY_HEADERS) expect(seen[0]?.headers.get(name)).toBeNull();
    }
  });

  it('still attaches the signed identity for a visitor who is signed in', async () => {
    const seen: Forwarded[] = [];
    const env = httpEnv({ GitViseApiContainer: recording(seen) });
    const account = await registerAccount(env);
    await app.request(`${ORIGIN}${REPOSITORY}`, { method: 'GET', headers: { cookie: account.cookie } }, env);
    expect(seen[0]?.headers.get('x-gitvise-user-id')).toBe(account.userId);
    expect(seen[0]?.headers.get('x-gitvise-signature')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps the gateway\'s own /v1 surface behind a principal', async () => {
    const seen: Forwarded[] = [];
    const response = await app.request(`${ORIGIN}/v1/public/repositories/ada/engine`, { method: 'GET' }, httpEnv({ GitViseApiContainer: recording(seen) }));
    expect(response.status).toBe(401);
    expect(seen).toHaveLength(0);
  });
});
