import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { API_CONTAINER_INSTANCE } from '../src/api-container';
import type { GatewayEnv } from '../src/env';
import { INTERNAL_HEADERS, verifyInternalSignature } from '../src/internal/signature';
import { GITHUB_EXCHANGE_PATH, PASSKEY_VERIFY_PATH } from '../src/routes/hosted-sign-in';
import { registerAccount, sessionCookie } from './support/auth';
import { httpEnv, testEnv, TEST_SECRETS } from './support/bindings';

interface Seen {
  readonly instance: string;
  readonly path: string;
  readonly headers: Headers;
  readonly body: Uint8Array;
  readonly signed: boolean;
}

/** Stands in for the apps/api container. Records each request, checks its signature, then answers with `reply`. */
function container(seen: Seen[], reply: () => Response): GatewayEnv['GitViseApiContainer'] {
  return {
    getByName: (name: string) => ({
      fetch: async (request: Request): Promise<Response> => {
        const url = new URL(request.url);
        const body = new Uint8Array(await request.arrayBuffer());
        const signed = await verifyInternalSignature({
          secret: TEST_SECRETS.INTERNAL_GATEWAY_SECRET,
          method: request.method,
          pathAndQuery: url.pathname + url.search,
          headers: request.headers,
          body,
        });
        seen.push({ instance: name, path: url.pathname, headers: request.headers, body, signed });
        return reply();
      },
    }),
  } as unknown as GatewayEnv['GitViseApiContainer'];
}

const json = (status: number, body: unknown) => () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const ASSERTION = { response: { id: 'cred-1', rawId: 'cred-1', type: 'public-key', response: { clientDataJSON: 'a', authenticatorData: 'b', signature: 'c' } } };

let nextAddress = 0;
/** A client address no other request in this file has used. Sign-in is limited per address, and these tests are not about that. */
function freshIp(): string {
  nextAddress += 1;
  return `203.0.${Math.floor(nextAddress / 250)}.${(nextAddress % 250) + 1}`;
}

async function post(path: string, body: unknown, env: GatewayEnv, headers: Record<string, string> = {}): Promise<Response> {
  return await app.request(
    `https://api.gitvise.com${path}`,
    { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': freshIp(), ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) },
    env,
  );
}

async function whoAmI(env: GatewayEnv, response: Response): Promise<{ userId: string; orgId: string } | undefined> {
  const me = await app.request('/api/auth/me', { headers: { cookie: sessionCookie(response) } }, env);
  return me.status === 200 ? ((await me.json()) as { userId: string; orgId: string }) : undefined;
}

async function verifyEmail(userId: string): Promise<void> {
  await testEnv.D1.prepare('UPDATE users SET email_verified_at = unixepoch() * 1000 WHERE id = ?1').bind(userId).run();
}

describe('passkey sign-in on the hosted gateway', () => {
  it('starts a session for the account apps/api says the passkey belongs to, the way password sign-in does', async () => {
    const account = await registerAccount(httpEnv());
    const seen: Seen[] = [];
    const env = httpEnv({ GitViseApiContainer: container(seen, json(200, { userId: account.userId })) });

    const response = await post('/api/auth/passkey/verify', ASSERTION, env);

    expect(response.status).toBe(200);
    expect(await response.clone().json()).toEqual({ orgId: account.orgId, userId: account.userId, role: 'owner' });
    expect(response.headers.get('set-cookie')).toMatch(/^gv_session=[^;]+;.*HttpOnly/i);
    expect(response.headers.get('set-cookie')).toMatch(/Secure/i);
    expect(response.headers.get('set-cookie')).toMatch(/SameSite=Lax/i);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await whoAmI(env, response)).toMatchObject({ userId: account.userId, orgId: account.orgId });
    expect(response.headers.getSetCookie().some((cookie) => cookie.startsWith('gv_device='))).toBe(true);
  });

  it('asks the one container instance on its signed internal route, with the assertion and nothing of the caller’s', async () => {
    const account = await registerAccount(httpEnv());
    const seen: Seen[] = [];
    const env = httpEnv({ GitViseApiContainer: container(seen, json(200, { userId: account.userId })) });

    await post('/api/auth/passkey/verify', { ...ASSERTION, username: 'ada', extra: 'dropped' }, env, {
      'idempotency-key': 'chosen-by-the-caller',
      'x-gitvise-user-id': 'usr-forged',
      cookie: 'gv_session=forged',
    });

    expect(seen).toHaveLength(1);
    const [call] = seen;
    expect(call?.instance).toBe(API_CONTAINER_INSTANCE);
    expect(call?.path).toBe(PASSKEY_VERIFY_PATH);
    expect(PASSKEY_VERIFY_PATH).toBe('/internal/auth/passkey/verify');
    expect(call?.signed).toBe(true);
    expect(call?.headers.get(INTERNAL_HEADERS.nonce)).toMatch(/^gw-/);
    expect(JSON.parse(new TextDecoder().decode(call!.body))).toEqual({ ...ASSERTION, username: 'ada' });
    expect(call?.headers.get('idempotency-key')).toBeNull();
    expect(call?.headers.get('x-gitvise-user-id')).toBeNull();
    expect(call?.headers.get('cookie')).toBeNull();
  });

  it('refuses with 401 and no cookie when apps/api rejects the passkey', async () => {
    const seen: Seen[] = [];
    const env = httpEnv({ GitViseApiContainer: container(seen, json(401, { message: 'Unknown credential' })) });
    const response = await post('/api/auth/passkey/verify', ASSERTION, env);
    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await response.text()).not.toContain('Unknown credential');
  });

  it.each([
    ['an account that does not exist', { userId: 'usr-nobody' }],
    ['a reply with no account', { ok: true }],
    ['a reply whose account is not text', { userId: 7 }],
  ])('starts no session for %s', async (_name, reply) => {
    const env = httpEnv({ GitViseApiContainer: container([], json(200, reply)) });
    const response = await post('/api/auth/passkey/verify', ASSERTION, env);
    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('starts no session for an agent account or one outside every organisation', async () => {
    const bot = await registerAccount(httpEnv());
    await testEnv.D1.prepare('UPDATE users SET is_bot = 1 WHERE id = ?1').bind(bot.userId).run();
    const orphan = await registerAccount(httpEnv());
    await testEnv.D1.prepare('UPDATE users SET org_id = NULL WHERE id = ?1').bind(orphan.userId).run();
    for (const userId of [bot.userId, orphan.userId]) {
      const env = httpEnv({ GitViseApiContainer: container([], json(200, { userId })) });
      const response = await post('/api/auth/passkey/verify', ASSERTION, env);
      expect(response.status).toBe(401);
      expect(response.headers.get('set-cookie')).toBeNull();
    }
  });

  it('answers 502 and starts no session when apps/api fails or answers something unreadable', async () => {
    for (const reply of [json(500, { message: 'boom' }), () => new Response('not json', { status: 200 })]) {
      const env = httpEnv({ GitViseApiContainer: container([], reply) });
      const response = await post('/api/auth/passkey/verify', ASSERTION, env);
      expect(response.status).toBe(502);
      expect(response.headers.get('set-cookie')).toBeNull();
    }
  });

  it('refuses before asking apps/api when it could not start a session or sign the call, so no challenge is spent', async () => {
    for (const missing of ['SESSION_SECRET', 'INTERNAL_GATEWAY_SECRET'] as const) {
      const seen: Seen[] = [];
      const env = httpEnv({ GitViseApiContainer: container(seen, json(200, { userId: 'usr-x' })), [missing]: '' });
      const response = await post('/api/auth/passkey/verify', ASSERTION, env);
      expect(response.status).toBe(503);
      expect(seen).toHaveLength(0);
    }
  });

  it('refuses a body that is not a JSON assertion, or is too large, without asking apps/api', async () => {
    const seen: Seen[] = [];
    const env = httpEnv({ GitViseApiContainer: container(seen, json(200, { userId: 'usr-x' })) });
    expect((await post('/api/auth/passkey/verify', 'not json', env)).status).toBe(400);
    expect((await post('/api/auth/passkey/verify', { username: 'ada' }, env)).status).toBe(400);
    expect((await post('/api/auth/passkey/verify', { response: { id: 'x'.repeat(40_000) } }, env)).status).toBe(400);
    expect((await post('/api/auth/passkey/verify', ASSERTION, env, { 'content-type': 'text/plain' })).status).toBe(415);
    expect(seen).toHaveLength(0);
  });

  it('never lets a caller reach the internal routes through the gateway', async () => {
    const seen: Seen[] = [];
    const env = httpEnv({ GitViseApiContainer: container(seen, json(200, { userId: 'usr-x' })) });
    for (const path of [PASSKEY_VERIFY_PATH, GITHUB_EXCHANGE_PATH]) {
      const response = await post(path, ASSERTION, env);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.headers.get('set-cookie')).toBeNull();
    }
    expect(seen).toHaveLength(0);
  });
});

describe('GitHub sign-in on the hosted gateway', () => {
  const EXCHANGE = { code: 'github-code', state: 'state-0123456789abcdef' };

  it('starts a session for the account apps/api matched, and passes the return path on', async () => {
    const account = await registerAccount(httpEnv());
    await verifyEmail(account.userId);
    const seen: Seen[] = [];
    const env = httpEnv({ GitViseApiContainer: container(seen, json(200, { userId: account.userId, callbackUrl: '/repositories?tab=mine' })) });

    const response = await post('/api/auth/github/exchange', { ...EXCHANGE, extra: 'dropped' }, env);

    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie().some((cookie) => cookie.startsWith('gv_device='))).toBe(true);
    expect(await response.clone().json()).toEqual({ callbackUrl: '/repositories?tab=mine' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await whoAmI(env, response)).toMatchObject({ userId: account.userId, orgId: account.orgId });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toBe(GITHUB_EXCHANGE_PATH);
    expect(GITHUB_EXCHANGE_PATH).toBe('/internal/auth/github/exchange');
    expect(seen[0]?.signed).toBe(true);
    expect(JSON.parse(new TextDecoder().decode(seen[0]!.body))).toEqual(EXCHANGE);
  });

  it.each(['https://evil.example/', '//evil.example', '/\\evil.example', 'repositories', 7, undefined])(
    'sends the visitor home when the return path is %s',
    async (callbackUrl) => {
      const account = await registerAccount(httpEnv());
      await verifyEmail(account.userId);
      const env = httpEnv({ GitViseApiContainer: container([], json(200, { userId: account.userId, callbackUrl })) });
      const response = await post('/api/auth/github/exchange', EXCHANGE, env);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ callbackUrl: '/' });
    },
  );

  it('starts no session for an account whose own email was never confirmed, since anyone could have made it', async () => {
    const account = await registerAccount(httpEnv());
    await testEnv.D1.prepare('UPDATE users SET email_verified_at = NULL WHERE id = ?1').bind(account.userId).run();
    const env = httpEnv({ GitViseApiContainer: container([], json(200, { userId: account.userId, callbackUrl: '/' })) });
    const response = await post('/api/auth/github/exchange', EXCHANGE, env);
    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await response.json()).toEqual({ ...REFUSED, reason: 'unconfirmed' });
  });

  const REFUSED = {
    error: { code: 'INVALID_CREDENTIALS', message: 'GitHub sign-in did not finish. Try again, or sign in another way.' },
    detail: 'GitHub sign-in did not finish. Try again, or sign in another way.',
  };
  const exchangeAgainst = (reply: ReturnType<typeof json>) => post('/api/auth/github/exchange', EXCHANGE, httpEnv({ GitViseApiContainer: container([], reply) }));

  it.each(['expired', 'no_account', 'no_email', 'unreachable'])('passes on the reason %s and nothing else apps/api said', async (reason) => {
    const response = await exchangeAgainst(
      json(401, { reason, message: 'No account uses ada@example.test', email: 'ada@example.test', userId: 'usr-x', detail: 'ada@example.test' }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await response.json()).toEqual({ ...REFUSED, reason });
  });

  it.each(['cancelled', 'unconfirmed', 'ada@example.test', 'EXPIRED', 7, ['expired'], undefined])(
    'leaves out the reason %s from apps/api',
    async (reason) => {
      expect(await (await exchangeAgainst(json(401, { reason }))).json()).toEqual(REFUSED);
    },
  );

  it('gives no reason for an account id that opens no account', async () => {
    const response = await exchangeAgainst(json(200, { userId: 'usr-nobody', callbackUrl: '/' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(REFUSED);
  });

  it('refuses with 401 and no cookie when apps/api refuses the exchange, and 503 when GitHub is not configured', async () => {
    const refused = await post('/api/auth/github/exchange', EXCHANGE, httpEnv({ GitViseApiContainer: container([], json(401, { message: 'GitHub sign-in expired. Try again.' })) }));
    expect(refused.status).toBe(401);
    expect(refused.headers.get('set-cookie')).toBeNull();
    const off = await post('/api/auth/github/exchange', EXCHANGE, httpEnv({ GitViseApiContainer: container([], json(503, { message: 'GitHub sign-in is not configured' })) }));
    expect(off.status).toBe(503);
    expect(off.headers.get('set-cookie')).toBeNull();
  });

  it('refuses a body without a code and a state, without asking apps/api', async () => {
    const seen: Seen[] = [];
    const env = httpEnv({ GitViseApiContainer: container(seen, json(200, { userId: 'usr-x' })) });
    expect((await post('/api/auth/github/exchange', { code: 'c' }, env)).status).toBe(400);
    expect((await post('/api/auth/github/exchange', { code: '', state: 'state-0123456789abcdef' }, env)).status).toBe(400);
    expect((await post('/api/auth/github/exchange', { code: 'c', state: 'short' }, env)).status).toBe(400);
    expect(seen).toHaveLength(0);
  });

  it('writes neither the code nor the state to a log when apps/api fails', async () => {
    const lines: string[] = [];
    const original = { log: console.log, error: console.error, warn: console.warn };
    console.log = console.error = console.warn = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
    try {
      const env = httpEnv({ GitViseApiContainer: container([], json(500, { message: 'boom' })) });
      expect((await post('/api/auth/github/exchange', EXCHANGE, env)).status).toBe(502);
    } finally {
      Object.assign(console, original);
    }
    expect(lines.join('\n')).not.toContain(EXCHANGE.code);
    expect(lines.join('\n')).not.toContain(EXCHANGE.state);
  });
});

// apps/api's own passkey sign-up makes an account before anything confirms the address. The hosted product signs
// people up through /api/auth/signup, so this gateway does not forward it.
describe('the unconfirmed sign-up of apps/api', () => {
  it.each(['/api/v1/auth/registration/options', '/api/v1/auth/registration/verify', '//api/v1//auth/registration/verify', '/API/v1/auth/Registration/options', '/api/v1/auth/registr%61tion/verify'])(
    'is not forwarded: %s',
    async (path) => {
      const seen: Seen[] = [];
      const env = httpEnv({ GitViseApiContainer: container(seen, json(200, {})) });
      const response = await post(path, { username: 'ada', email: 'ada@example.test' }, env);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(seen).toHaveLength(0);
    },
  );
});
