import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { CLIENT_ADDRESS_HEADER, FORWARDED_CLIENT_ADDRESS_HEADER, WORKER_SUBREQUEST_ADDRESS } from '../src/client-address';
import type { GatewayEnv } from '../src/env';
import { fetchFromWebWorker } from '../src/web-entry';
import { registerAccount } from './support/auth';
import { httpEnv } from './support/bindings';

const ORIGIN = 'https://api.gitvise.com';

/** Stands in for the apps/api container, and keeps the headers of the last request it got. */
function container(): { headers: Headers | undefined; binding: GatewayEnv['GitViseApiContainer'] } {
  const seen = {
    headers: undefined as Headers | undefined,
    binding: {
      getByName: () => ({
        fetch: async (request: Request) => {
          seen.headers = request.headers;
          return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
        },
      }),
    } as unknown as GatewayEnv['GitViseApiContainer'],
  };
  return seen;
}

function get(headers: Record<string, string>): Request {
  return new Request(`${ORIGIN}/api/v1/public/repositories/someone/something`, { headers });
}

describe('the client address apps/api counts a signed-out caller by', () => {
  it('is the header apps/api reads', () => {
    expect(FORWARDED_CLIENT_ADDRESS_HEADER).toBe('x-gitvise-client-address');
  });

  it('is the browser’s address for a request through the web Worker', async () => {
    const api = container();
    await fetchFromWebWorker(get({ [CLIENT_ADDRESS_HEADER]: '203.0.113.20' }), httpEnv({ GitViseApiContainer: api.binding }));
    expect(api.headers?.get(FORWARDED_CLIENT_ADDRESS_HEADER)).toBe('203.0.113.20');
  });

  it('is the address Cloudflare reports for a request from the internet, whatever the caller sent', async () => {
    const api = container();
    await app.fetch(
      get({ 'cf-connecting-ip': '198.51.100.4', [CLIENT_ADDRESS_HEADER]: '203.0.113.99', [FORWARDED_CLIENT_ADDRESS_HEADER]: '203.0.113.99' }),
      httpEnv({ GitViseApiContainer: api.binding }),
    );
    expect(api.headers?.get(FORWARDED_CLIENT_ADDRESS_HEADER)).toBe('198.51.100.4');
    expect(api.headers?.get(CLIENT_ADDRESS_HEADER)).toBeNull();
  });

  it('is sent with a signed-in request too, beside the identity', async () => {
    const api = container();
    const env = httpEnv({ GitViseApiContainer: api.binding });
    const account = await registerAccount(env);
    await app.fetch(get({ 'cf-connecting-ip': '198.51.100.5', cookie: account.cookie }), env);
    expect(api.headers?.get('x-gitvise-user-id')).toBe(account.userId);
    expect(api.headers?.get(FORWARDED_CLIENT_ADDRESS_HEADER)).toBe('198.51.100.5');
  });

  it('is left out, and the caller’s own removed, when the address names no one client', async () => {
    const api = container();
    const env = httpEnv({ GitViseApiContainer: api.binding });
    // Every Worker's subrequest arrives from this one address.
    await app.fetch(get({ 'cf-connecting-ip': WORKER_SUBREQUEST_ADDRESS, [FORWARDED_CLIENT_ADDRESS_HEADER]: '203.0.113.99' }), env);
    expect(api.headers).toBeDefined();
    expect(api.headers?.get(FORWARDED_CLIENT_ADDRESS_HEADER)).toBeNull();

    // No address at all.
    await app.fetch(get({ [FORWARDED_CLIENT_ADDRESS_HEADER]: '203.0.113.99' }), env);
    expect(api.headers?.get(FORWARDED_CLIENT_ADDRESS_HEADER)).toBeNull();

    // A web Worker request that named nothing usable.
    await fetchFromWebWorker(get({ [CLIENT_ADDRESS_HEADER]: 'user:usr-someone', [FORWARDED_CLIENT_ADDRESS_HEADER]: '203.0.113.99' }), env);
    expect(api.headers?.get(FORWARDED_CLIENT_ADDRESS_HEADER)).toBeNull();
  });
});
