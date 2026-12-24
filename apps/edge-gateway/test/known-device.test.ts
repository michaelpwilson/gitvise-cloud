import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { registerAccount, signInByCode } from './support/auth';
import { httpEnv, uniqueId } from './support/bindings';

function world() {
  const env = httpEnv({
    EMAIL: { send: async () => ({ messageId: uniqueId('msg') }) } as unknown as GatewayEnv['EMAIL'],
    PUBLIC_APP_URL: 'https://gitvise.test',
  });
  return env;
}

let next = 0;
const start = (env: GatewayEnv, email: string, cookie = '') =>
  app.request(
    '/api/auth/email/start',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': `192.0.2.${(next += 1)}`, cookie },
      body: JSON.stringify({ email }),
    },
    env,
  );

const deviceHeader = (response: Response) => response.headers.getSetCookie().find((cookie) => cookie.startsWith('gv_device=')) ?? '';
const deviceOf = (response: Response) => deviceHeader(response).split(';')[0] ?? '';

/** An account and the cookie its browser was given when it signed in. */
async function known(env: GatewayEnv) {
  const account = await registerAccount(env);
  const response = await signInByCode(env, account.email);
  expect(response.status).toBe(200);
  return { ...account, response, device: deviceOf(response) };
}

/** Somebody else asks until the address is sent no more. */
async function exhaust(env: GatewayEnv, email: string): Promise<Response> {
  let response = await start(env, email);
  for (let i = 0; i < 5 && response.status !== 429; i += 1) response = await start(env, email);
  expect(response.status).toBe(429);
  return response;
}

const answer = async (response: Response) => {
  const { resendAvailableAt: _, ...body } = (await response.json()) as Record<string, unknown>;
  return [response.status, body];
};

describe('the cookie a sign-in leaves', () => {
  it('lasts a year, is kept from scripts and names no address', async () => {
    const env = world();
    const { response, email } = await known(env);
    const header = deviceHeader(response);
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/api/auth', 'Max-Age=31536000']) {
      expect(header).toContain(attribute);
    }
    expect(deviceOf(response)).toMatch(/^gv_device=[0-9a-f]{32}\.[0-9a-f]{64}$/);
    expect(header).not.toContain(email);
  });

  it('gives no access', async () => {
    const env = world();
    const { device } = await known(env);
    const value = device.slice('gv_device='.length);
    for (const cookie of [device, `gv_session=${value}`]) {
      expect((await app.request('/api/auth/me', { headers: { cookie } }, env)).status).toBe(401);
    }
  });

  it('is left alone by signing out', async () => {
    const env = world();
    const account = await known(env);
    const response = await app.request('/api/auth/logout', { method: 'POST', headers: { cookie: account.cookie } }, env);
    expect(response.headers.get('set-cookie')).not.toContain('gv_device');
  });
});

describe('asking for a code with it', () => {
  it('still gets one when somebody else has used up the address', async () => {
    const env = world();
    const account = await known(env);
    await exhaust(env, account.email);
    expect((await start(env, account.email.toUpperCase(), account.device)).status).toBe(202);
  });

  it('counts for that device only, 3 in 15 minutes, and uses none of the address', async () => {
    const env = world();
    const account = await known(env);
    // signInByCode used one of the three the address has.
    for (let i = 0; i < 3; i += 1) expect((await start(env, account.email, account.device)).status).toBe(202);
    expect((await start(env, account.email, account.device)).status).toBe(429);
    for (let i = 0; i < 2; i += 1) expect((await start(env, account.email)).status).toBe(202);
    expect((await start(env, account.email)).status).toBe(429);
  });

  it('counts a changed, made-up or foreign cookie with everybody else, and answers it alike', async () => {
    const env = world();
    const account = await known(env);
    const other = await known(env);
    const changed = account.device.replace(/.$/, (last) => (last === '0' ? '1' : '0'));
    const bad = [changed, other.device, 'gv_device=nonsense', `gv_device=${'0'.repeat(32)}.${'0'.repeat(64)}`];

    const anyone = () => `${uniqueId('nobody')}@example.test`;
    for (const cookie of bad) expect(await answer(await start(env, anyone(), cookie))).toEqual(await answer(await start(env, anyone())));

    const refused = await answer(await exhaust(env, account.email));
    for (const cookie of bad) expect(await answer(await start(env, account.email, cookie))).toEqual(refused);
  });

  it('remembers more than one account in a browser', async () => {
    const env = world();
    const first = await known(env);
    const second = await registerAccount(env);
    const response = await signInByCode(env, second.email, first.device);
    const both = deviceOf(response);
    expect(both.split('.')).toHaveLength(3);
    for (const email of [first.email, second.email]) {
      await exhaust(env, email);
      expect((await start(env, email, both)).status).toBe(202);
    }
  });

  it('is not left by a sign-in that failed', async () => {
    const env = world();
    const account = await registerAccount(env);
    const started = await start(env, account.email);
    const cookie = (started.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const response = await app.request(
      '/api/auth/email/verify',
      { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ code: 'x' }) },
      env,
    );
    expect(response.status).toBe(401);
    expect(deviceHeader(response)).toBe('');
  });
});
