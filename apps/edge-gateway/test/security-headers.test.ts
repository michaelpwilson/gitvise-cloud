import { describe, expect, it } from 'vitest';
import { app, withApiSecurityHeaders } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { httpEnv } from './support/bindings';

const ORIGIN = 'https://api.gitvise.com';

const EXPECTED = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
};

function expectHeaders(response: Response): void {
  for (const [name, value] of Object.entries(EXPECTED)) {
    expect(response.headers.get(name)).toBe(value);
  }
}

function container(headers: Record<string, string>): GatewayEnv['GitViseApiContainer'] {
  return {
    getByName: () => ({ fetch: async () => new Response('{"forwarded":true}', { status: 201, headers }) }),
  } as unknown as GatewayEnv['GitViseApiContainer'];
}

describe('gateway security headers', () => {
  it('are on /api/health', async () => {
    const response = await app.request('/api/health', {}, httpEnv());
    expect(response.status).toBe(200);
    expectHeaders(response);
    expect(response.headers.get('server-timing')).toMatch(/^edge;dur=/);
  });

  it('are on a 401 the gateway writes itself', async () => {
    const response = await app.request('/notifications/socket', { method: 'GET' }, httpEnv());
    expect(response.status).toBe(401);
    expectHeaders(response);
  });

  it('are on a 404', async () => {
    const response = await app.request('/internal/not-a-real-route', { method: 'POST', body: '{}' }, httpEnv());
    expect(response.status).toBeGreaterThanOrEqual(400);
    expectHeaders(response);
  });

  it('are on a 429', async () => {
    const limiter = { limit: async () => ({ success: false }) } as unknown as NonNullable<GatewayEnv['API_RATE_LIMIT']>;
    const response = await app.request(
      `${ORIGIN}/api/v1/repositories`,
      { method: 'GET' },
      httpEnv({ GitViseApiContainer: container({}), API_RATE_LIMIT: limiter }),
    );
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('60');
    expectHeaders(response);
  });

  it('are added to a forwarded response, keeping the values the upstream already set', async () => {
    const response = await app.request(
      `${ORIGIN}/api/v1/repositories`,
      { method: 'GET' },
      httpEnv({
        GitViseApiContainer: container({
          'content-security-policy': "frame-ancestors 'none'",
          'x-content-type-options': 'nosniff',
          'x-custom': 'kept',
        }),
        API_RATE_LIMIT: undefined,
      }),
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
    expect(response.headers.get('x-custom')).toBe('kept');
    expect(response.headers.get('strict-transport-security')).toBe(EXPECTED['strict-transport-security']);
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await response.json()).toEqual({ forwarded: true });
  });

  it('leave a WebSocket upgrade response untouched', () => {
    const upgrade = new Response(null, { status: 200 });
    Object.defineProperty(upgrade, 'webSocket', { value: {} });
    expect(withApiSecurityHeaders(upgrade)).toBe(upgrade);
    expect(upgrade.headers.get('strict-transport-security')).toBeNull();
  });

  it('copy a response whose headers are immutable', () => {
    const immutable = new Response('x', { status: 200 });
    Object.defineProperty(immutable, 'headers', {
      value: new Proxy(immutable.headers, {
        get(target, prop) {
          if (prop === 'set' || prop === 'append' || prop === 'delete') {
            return () => {
              throw new TypeError('immutable');
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }),
    });
    const secured = withApiSecurityHeaders(immutable);
    expectHeaders(secured);
  });
});
