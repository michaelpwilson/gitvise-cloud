import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { mintKey, registerAccount } from './support/auth';
import { httpEnv, testEnv } from './support/bindings';

/** Stands in for the apps/api container and records what reaches it. */
function world() {
  const seen: { method: string; path: string; cookie: string | null }[] = [];
  const env = httpEnv({
    GitViseApiContainer: {
      getByName: () => ({
        fetch: async (request: Request) => {
          seen.push({ method: request.method, path: new URL(request.url).pathname, cookie: request.headers.get('cookie') });
          return new Response(null, { status: 204 });
        },
      }),
    } as unknown as GatewayEnv['GitViseApiContainer'],
  });
  return { env, seen };
}

const send = (env: GatewayEnv, method: string, path: string, headers: Record<string, string>) =>
  app.request(`https://api.gitvise.com${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: method === 'GET' ? null : '{}' }, env);

const WRITES: [string, string][] = [
  ['DELETE', '/api/v1/auth/passkeys/Y3JlZC0x'],
  ['POST', '/api/v1/auth/passkeys/options'],
  ['POST', '/api/v1/auth/passkeys/verify'],
  ['POST', '/api/v1/auth/sessions/end-others'],
  ['DELETE', '//api/v1//auth/passkeys/Y3JlZC0x'],
  ['DELETE', '/API/v1/Auth/Passkeys/Y3JlZC0x'],
];

describe('passkeys and other sessions, which apps/api keeps', () => {
  it.each(WRITES)('forwards %s %s with the session cookie, which apps/api reads the session from', async (method, path) => {
    const { env, seen } = world();
    const account = await registerAccount(env);
    expect((await send(env, method, path, { cookie: account.cookie })).status).toBe(204);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.cookie).toContain(account.cookie);
  });

  it.each(WRITES)('lets no API key or access token %s %s', async (method, path) => {
    const { env, seen } = world();
    const account = await registerAccount(env);
    const key = await mintKey(env, account);
    const callers: Record<string, string>[] = [
      { authorization: `Bearer ${key.key}` },
      { authorization: 'Bearer gvp_a-personal-access-token' },
      { authorization: 'Basic dXNlcjp0b2tlbg==' },
      // A token beside a session cookie counts as the token.
      { authorization: 'Bearer gvp_a-personal-access-token', cookie: account.cookie },
      {},
    ];
    for (const headers of callers) expect((await send(env, method, path, headers)).status).toBe(401);
    expect(seen).toHaveLength(0);
  });
});

describe('POST /api/auth/onboarding/passkey/skip', () => {
  const skip = (env: GatewayEnv, headers: Record<string, string>) => send(env, 'POST', '/api/auth/onboarding/passkey/skip', headers);
  const required = async (userId: string) =>
    (await testEnv.D1.prepare('SELECT passkey_required FROM users WHERE id = ?1').bind(userId).first<{ passkey_required: number }>())?.passkey_required;
  const atThePasskeyStep = async (env: GatewayEnv) => {
    const account = await registerAccount(env);
    await testEnv.D1.prepare('UPDATE users SET passkey_required = 1 WHERE id = ?1').bind(account.userId).run();
    return account;
  };

  it('ends the passkey step for the signed-in person only, and may be repeated', async () => {
    const env = httpEnv();
    const account = await atThePasskeyStep(env);
    const other = await atThePasskeyStep(env);
    const read = async () => (await app.request('/api/auth/onboarding', { headers: { cookie: account.cookie } }, env)).json() as Promise<{ step: string }>;
    expect((await read()).step).toBe('passkey');

    for (let i = 0; i < 2; i += 1) {
      const response = await skip(env, { cookie: account.cookie });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(await read());
    }
    expect((await read()).step).toBe('done');
    expect(await required(account.userId)).toBe(0);
    expect(await required(other.userId)).toBe(1);
  });

  it('takes a signed-in browser sending JSON, and nothing else', async () => {
    const env = httpEnv();
    const account = await atThePasskeyStep(env);
    const key = await mintKey(env, account);
    expect((await skip(env, {})).status).toBe(401);
    expect((await skip(env, { authorization: `Bearer ${key.key}` })).status).toBe(401);
    expect((await skip(env, { authorization: 'Bearer gvp_a-token' })).status).toBe(401);
    expect((await skip(env, { cookie: account.cookie, 'content-type': 'text/plain' })).status).toBe(415);
    expect(await required(account.userId)).toBe(1);
  });

  it('is refused while the address is unconfirmed', async () => {
    const env = httpEnv();
    const account = await atThePasskeyStep(env);
    await testEnv.D1.prepare('UPDATE users SET email_verified_at = NULL WHERE id = ?1').bind(account.userId).run();
    expect((await skip(env, { cookie: account.cookie })).status).toBe(403);
    expect(await required(account.userId)).toBe(1);
  });
});

describe('which of apps/api’s sign-in routes reach the container', () => {
  it.each([
    ['POST', '/api/v1/auth/assertion/options'],
    ['POST', '/api/v1/auth/github/start'],
    ['GET', '/api/v1/auth/session'],
    ['DELETE', '/api/v1/auth/session'],
    ['POST', '/api/v1/auth/git-credential'],
    ['GET', '/api/v1/auth/passkeys'],
  ])('forwards %s %s', async (method, path) => {
    const { env, seen } = world();
    await send(env, method, path, {});
    expect(seen.map((request) => request.path)).toEqual([path]);
  });

  it.each([
    '/api/v1/auth/registration/options',
    '/api/v1/auth/registration/verify',
    '/api/v1/auth/email-code/request',
    '/api/v1/auth/email-code/verify',
    '/api/v1/auth/recovery/request',
    '/api/v1/auth/recovery/redeem',
    '/api/v1/auth/assertion/verify',
    '/api/v1/auth/github/exchange',
    '/api/v1/auth/sso/exchange',
    '/api/v1/auth/sso/saml/acs',
    '/api/v1/auth/sso/saml/login',
    '/api/v1/auth/sso/oidc/login',
    '/api/v1/auth/something-new',
    '/API/V1/Auth/Email-Code/request',
    '//api/v1//auth/recovery/request',
    '/api/v1%2Fauth%2Femail-code%2Frequest',
    '/api/v1/auth;x/email-code/request',
    '/api/v1/auth/passkeys/..%2Frecovery;x',
  ])('answers 404 for %s', async (path) => {
    const { env, seen } = world();
    const account = await registerAccount(env);
    for (const headers of [{}, { cookie: account.cookie }] as Record<string, string>[]) {
      expect((await send(env, 'POST', path, headers)).status).toBe(404);
    }
    expect(seen).toHaveLength(0);
  });

  it('refuses a percent-encoded letter before anything is forwarded', async () => {
    const { env, seen } = world();
    expect((await send(env, 'POST', '/api/v1/auth/email%2Dcode/request', {})).status).toBe(400);
    expect(seen).toHaveLength(0);
  });
});
