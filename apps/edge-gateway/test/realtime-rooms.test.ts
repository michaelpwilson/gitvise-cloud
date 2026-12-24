import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { bearer, mintKey, registerAccount } from './support/auth';
import { httpEnv } from './support/bindings';

/** The public realtime rooms are closed. apps/api's own port for agent events is not. */
describe('the public realtime rooms', () => {
  const ROUTES: [string, string, Record<string, string>][] = [
    ['GET', '/v1/realtime/rooms/w/r', { upgrade: 'websocket' }],
    ['GET', '/v1/realtime/rooms/w/r', {}],
    ['POST', '/v1/realtime/rooms/w/r/updates', { 'x-gitvise-origin': 'a', 'content-type': 'application/octet-stream' }],
    ['POST', '/v1/realtime/rooms/w/r/presence', { 'content-type': 'application/json' }],
    ['POST', '/v1/realtime/rooms/w/r/updates/', {}],
  ];

  it.each(ROUTES)('answer 410 to %s %s for everyone, and reach no room', async (method, path, headers) => {
    const reached: string[] = [];
    const env = httpEnv({
      REALTIME_ROOMS: new Proxy({}, { get: (_target, name) => (reached.push(String(name)), () => undefined) }) as unknown as GatewayEnv['REALTIME_ROOMS'],
    });
    const account = await registerAccount(env);
    const { key } = await mintKey(env, account);
    for (const who of [{}, bearer(key), { cookie: account.cookie }, bearer(env.GATEWAY_API_TOKEN ?? 'x')]) {
      const response = await app.request(path, { method, headers: { ...headers, ...who }, ...(method === 'POST' ? { body: 'x' } : {}) }, env);
      expect(response.status).toBe(410);
    }
    expect(reached).toEqual([]);
  });
});
