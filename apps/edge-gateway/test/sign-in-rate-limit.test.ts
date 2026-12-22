import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { CLIENT_ADDRESS_HEADER, WORKER_SUBREQUEST_ADDRESS } from '../src/client-address';
import type { GatewayEnv } from '../src/env';
import { SIGN_IN_ATTEMPTS_PER_MINUTE } from '../src/rate-limit';
import { fetchFromWebWorker } from '../src/web-entry';
import { registerAccount } from './support/auth';
import { httpEnv } from './support/bindings';

const ORIGIN = 'https://api.gitvise.com';
const ASSERTION = { response: { id: 'cred-1', rawId: 'cred-1', type: 'public-key', response: { clientDataJSON: 'a', authenticatorData: 'b', signature: 'c' } } };
const EXCHANGE = { code: 'code-from-github', state: 'state-0123456789abcdef' };

let next = 0;
/** An address no other test has used, so no two tests share a counter. */
function freshIp(): string {
  next += 1;
  return `198.51.${Math.floor(next / 250)}.${(next % 250) + 1}`;
}

/** Stands in for the apps/api container. Counts the calls it gets, and keeps the headers of the last one. */
function container(reply: () => Response): { calls: number; headers: Headers | undefined; binding: GatewayEnv['GitViseApiContainer'] } {
  const seen = {
    calls: 0,
    headers: undefined as Headers | undefined,
    binding: {
      getByName: () => ({
        fetch: async (request: Request) => {
          seen.calls += 1;
          seen.headers = request.headers;
          return reply();
        },
      }),
    } as unknown as GatewayEnv['GitViseApiContainer'],
  };
  return seen;
}

const refused = () => new Response('{"message":"no"}', { status: 401, headers: { 'content-type': 'application/json' } });

/** Records every key the general limiter is asked about. */
function generalLimiter(): { keys: string[]; binding: NonNullable<GatewayEnv['API_RATE_LIMIT']> } {
  const keys: string[] = [];
  return {
    keys,
    binding: {
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        return { success: true };
      },
    } as unknown as NonNullable<GatewayEnv['API_RATE_LIMIT']>,
  };
}

function request(path: string, body: unknown, headers: Record<string, string>): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

/** A request the web Worker makes over its service binding, for the browser at `client`. */
function throughWeb(path: string, body: unknown, client: string, env: GatewayEnv): Promise<Response> {
  return fetchFromWebWorker(request(path, body, { [CLIENT_ADDRESS_HEADER]: client }), env);
}

/** A request that reaches the gateway's public address. Cloudflare sets `cf-connecting-ip`; the caller sets the rest. */
async function fromInternet(path: string, body: unknown, connectingIp: string, env: GatewayEnv, headers: Record<string, string> = {}): Promise<Response> {
  return await app.fetch(request(path, body, { 'cf-connecting-ip': connectingIp, ...headers }), env);
}

async function exhaust(send: () => Promise<Response>): Promise<void> {
  for (let attempt = 0; attempt < SIGN_IN_ATTEMPTS_PER_MINUTE; attempt += 1) {
    expect((await send()).status).not.toBe(429);
  }
}

describe('sign-in is limited per end client', () => {
  it('allows ten attempts a minute', () => {
    expect(SIGN_IN_ATTEMPTS_PER_MINUTE).toBe(10);
  });

  it.each([
    ['passkey verify', '/api/auth/passkey/verify', ASSERTION],
    ['GitHub exchange', '/api/auth/github/exchange', EXCHANGE],
    ['GitHub start', '/api/v1/auth/github/start', { callbackUrl: '/' }],
  ])('%s: two browsers behind the web Worker have separate allowances, and the limit answers 429 with Retry-After', async (_name, path, body) => {
    const api = container(refused);
    const env = httpEnv({ GitViseApiContainer: api.binding });
    const a = freshIp();
    const b = freshIp();

    await exhaust(() => throughWeb(path, body, a, env));
    const callsBefore = api.calls;
    const limited = await throughWeb(path, body, a, env);

    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(Number(limited.headers.get('retry-after'))).toBeLessThanOrEqual(60);
    expect(await limited.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
    // Nothing single-use (a challenge, a GitHub state) is spent on a refused attempt.
    expect(api.calls).toBe(callsBefore);

    expect((await throughWeb(path, body, b, env)).status).not.toBe(429);
  });

  it('counts each sign-in route on its own, so a GitHub sign-in is not refused for passkey attempts', async () => {
    const env = httpEnv({ GitViseApiContainer: container(refused).binding });
    const client = freshIp();
    await exhaust(() => throughWeb('/api/auth/passkey/verify', ASSERTION, client, env));
    expect((await throughWeb('/api/auth/passkey/verify', ASSERTION, client, env)).status).toBe(429);
    expect((await throughWeb('/api/auth/github/exchange', EXCHANGE, client, env)).status).not.toBe(429);
  });

  it('does not believe a client address sent straight from the internet', async () => {
    const env = httpEnv({ GitViseApiContainer: container(refused).binding });
    const attacker = freshIp();
    const victim = freshIp();

    // The attacker names a new address each time, and is still counted as the one address Cloudflare reports.
    await exhaust(() => fromInternet('/api/auth/passkey/verify', ASSERTION, attacker, env, { [CLIENT_ADDRESS_HEADER]: freshIp() }));
    const limited = await fromInternet('/api/auth/passkey/verify', ASSERTION, attacker, env, { [CLIENT_ADDRESS_HEADER]: freshIp() });
    expect(limited.status).toBe(429);

    // Naming the victim's address spends nothing of the victim's.
    const other = freshIp();
    for (let attempt = 0; attempt < SIGN_IN_ATTEMPTS_PER_MINUTE + 5; attempt += 1) {
      await fromInternet('/api/auth/passkey/verify', ASSERTION, other, env, { [CLIENT_ADDRESS_HEADER]: victim });
    }
    expect((await throughWeb('/api/auth/passkey/verify', ASSERTION, victim, env)).status).not.toBe(429);
  });

  it('does not believe a client address sent by some other Worker', async () => {
    const env = httpEnv({ GitViseApiContainer: container(refused).binding });
    const victim = freshIp();
    for (let attempt = 0; attempt < SIGN_IN_ATTEMPTS_PER_MINUTE + 5; attempt += 1) {
      await fromInternet('/api/auth/passkey/verify', ASSERTION, WORKER_SUBREQUEST_ADDRESS, env, { [CLIENT_ADDRESS_HEADER]: victim });
    }
    expect((await throughWeb('/api/auth/passkey/verify', ASSERTION, victim, env)).status).not.toBe(429);
  });

  it('keys the general limit by the browser for a request through the web Worker, and by Cloudflare’s address otherwise', async () => {
    const limit = generalLimiter();
    const env = httpEnv({ GitViseApiContainer: container(refused).binding, API_RATE_LIMIT: limit.binding });
    const browser = freshIp();
    const direct = freshIp();

    await throughWeb('/api/auth/passkey/verify', ASSERTION, browser, env);
    await throughWeb('/api/v1/repositories', {}, browser, env);
    await fromInternet('/api/auth/passkey/verify', ASSERTION, direct, env, { [CLIENT_ADDRESS_HEADER]: browser });
    await fromInternet('/api/v1/repositories', {}, direct, env, { [CLIENT_ADDRESS_HEADER]: browser });

    expect(limit.keys).toEqual([`ip:${browser}`, `ip:${browser}`, `ip:${direct}`, `ip:${direct}`]);
  });

  it('gives a web Worker request with no usable client address one shared bucket, never a key of the caller’s choosing', async () => {
    const limit = generalLimiter();
    const env = httpEnv({ GitViseApiContainer: container(refused).binding, API_RATE_LIMIT: limit.binding });
    await fetchFromWebWorker(request('/api/v1/repositories', {}, {}), env);
    await throughWeb('/api/v1/repositories', {}, 'not an address', env);
    await throughWeb('/api/v1/repositories', {}, 'user:usr-someone', env);
    expect(new Set(limit.keys)).toEqual(new Set(['ip:unknown']));
  });

  it('leaves a request that names no client to the general limit, so a missing address is never one allowance for all', async () => {
    const limit = generalLimiter();
    const env = httpEnv({ GitViseApiContainer: container(refused).binding, API_RATE_LIMIT: limit.binding });
    for (let attempt = 0; attempt < SIGN_IN_ATTEMPTS_PER_MINUTE + 2; attempt += 1) {
      const response = await fetchFromWebWorker(request('/api/auth/passkey/verify', ASSERTION, {}), env);
      expect(response.status).not.toBe(429);
    }
    expect(new Set(limit.keys)).toEqual(new Set(['ip:unknown']));
  });

  it('does not pass the client address header on to apps/api', async () => {
    const api = container(refused);
    const env = httpEnv({ GitViseApiContainer: api.binding });
    await throughWeb('/api/v1/repositories', {}, freshIp(), env);
    expect(api.calls).toBe(1);
    expect(api.headers?.get(CLIENT_ADDRESS_HEADER)).toBeNull();
  });

  it('still signs a person in through the web Worker', async () => {
    const account = await registerAccount(httpEnv());
    const env = httpEnv({
      GitViseApiContainer: container(() => new Response(JSON.stringify({ userId: account.userId }), { status: 200, headers: { 'content-type': 'application/json' } })).binding,
    });
    const response = await throughWeb('/api/auth/passkey/verify', ASSERTION, freshIp(), env);
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toMatch(/^gv_session=/);
  });
});
