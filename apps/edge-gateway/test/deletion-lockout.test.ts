import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import type { GatewayEnv } from '../src/env';
import { addMember, bearer, mintKey, registerAccount, sessionCookie, sessionFor, signInByCode, type Account } from './support/auth';
import { httpEnv, testEnv, TEST_SECRETS, uniqueId } from './support/bindings';

/** Who may sign in, and what a session says about its sign-in, once accounts can be deleted. */

interface Forwarded {
  readonly path: string;
  readonly headers: Headers;
}

const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** Stands in for apps/api: records what is forwarded, and answers sign-in checks with `userId`. */
function world(userId?: string): { env: GatewayEnv; seen: Forwarded[] } {
  const seen: Forwarded[] = [];
  const container = {
    getByName: () => ({
      fetch: async (request: Request) => {
        seen.push({ path: new URL(request.url).pathname, headers: request.headers });
        return reply({ userId, callbackUrl: '/' });
      },
    }),
  } as unknown as GatewayEnv['GitViseApiContainer'];
  return { env: httpEnv({ GitViseApiContainer: container }), seen };
}

let address = 0;
const post = async (env: GatewayEnv, path: string, body: unknown, headers: Record<string, string> = {}) =>
  await app.request(
    `https://api.gitvise.com${path}`,
    { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': `198.51.100.${(address += 1) % 250}`, ...headers }, body: JSON.stringify(body) },
    env,
  );
const me = async (env: GatewayEnv, cookie: string) => (await app.request('/api/auth/me', { headers: { cookie } }, env)).status;
const run = (sql: string, ...values: unknown[]) => testEnv.D1.prepare(sql).bind(...values).run();
const beingDeleted = (type: 'user' | 'organization', id: string) =>
  run("INSERT INTO deletion_jobs (id, subject_type, subject_id, requested_by, step) VALUES (?1, ?2, ?3, ?3, 'lock')", uniqueId('job'), type, id);
const times = async (userId: string) =>
  (await testEnv.D1.prepare('SELECT authenticated_at FROM sessions WHERE user_id = ?1 ORDER BY rowid').bind(userId).all<{ authenticated_at: number | null }>()).results.map(
    (row) => row.authenticated_at,
  );
const recent = (value: number | null | undefined) => Math.abs((value ?? 0) - Date.now() / 1000) < 30;

const PASSKEY = { response: { id: 'cred-1', rawId: 'cred-1', type: 'public-key', response: {} } };
const GITHUB = { code: 'code-1', state: 'a-state-of-sixteen-or-more' };

const SIGN_INS: [string, (account: Account) => Promise<Response>][] = [
  ['a passkey', (account) => post(world(account.userId).env, '/api/auth/passkey/verify', PASSKEY)],
  ['GitHub', (account) => post(world(account.userId).env, '/api/auth/github/exchange', GITHUB)],
  ['an emailed code', (account) => signInByCode(httpEnv(), account.email)],
];

describe('the time of a sign-in', () => {
  it.each(SIGN_INS)('is kept for %s', async (_name, signIn) => {
    const account = await registerAccount(httpEnv());
    expect((await signIn(account)).status).toBe(200);
    const all = await times(account.userId);
    expect(all).toHaveLength(2);
    expect(recent(all[1])).toBe(true);
  });

  it('stays as it was when the session moves to the person’s own workspace', async () => {
    const env = httpEnv();
    const owner = await registerAccount(env);
    const member = await addMember(env, owner);
    const personal = uniqueId('org');
    await run("INSERT INTO organizations (id, name, slug, tier, is_personal, plan, max_members) VALUES (?1, ?1, ?1, 'pro', 1, 'free', 1)", personal);
    await run("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'owner')", personal, member.userId);
    await run('UPDATE sessions SET authenticated_at = 1000 WHERE user_id = ?1', member.userId);
    await run('DELETE FROM organization_members WHERE organization_id = ?1 AND user_id = ?2', owner.orgId, member.userId);
    expect(await me(env, member.cookie)).toBe(200);
    expect(await times(member.userId)).toEqual([1000]);
  });
});

describe('an account being deleted', () => {
  const states: [string, (userId: string) => Promise<unknown>][] = [
    ['has a deletion job', (userId) => beingDeleted('user', userId)],
    ['is deleted', (userId) => run('UPDATE users SET deleted_at = ?2 WHERE id = ?1', userId, Date.now())],
  ];

  describe.each(states)('%s', (_name, mark) => {
    it.each(SIGN_INS.slice(0, 2))('gets no session by %s', async (_way, signIn) => {
      const account = await registerAccount(httpEnv());
      await mark(account.userId);
      const response = await signIn(account);
      expect(response.status).toBe(401);
      expect(response.headers.get('set-cookie') ?? '').not.toContain('gv_session=');
      expect(await times(account.userId)).toHaveLength(1);
    });

    it('is sent no sign-in code', async () => {
      const account = await registerAccount(httpEnv());
      await mark(account.userId);
      await expect(signInByCode(httpEnv(), account.email)).rejects.toThrow('no sign-in code');
    });

    it('has no use of the session or the key it already holds', async () => {
      const env = httpEnv();
      const account = await registerAccount(env);
      const { key } = await mintKey(env, account);
      await mark(account.userId);
      expect(await me(env, account.cookie)).toBe(401);
      expect((await app.request('/api/auth/me', { headers: bearer(key) }, env)).status).toBe(401);
    });
  });

  it('gets no session from a code sent before the job began', async () => {
    const env = httpEnv();
    const account = await registerAccount(env);
    let code = '';
    const mailing = httpEnv({
      PUBLIC_APP_URL: 'https://gitvise.test',
      EMAIL: { send: async (message: { text: string }) => ((code = message.text.match(/^\d{8}$/m)?.[0] ?? ''), {}) } as unknown as GatewayEnv['EMAIL'],
    });
    const started = await post(mailing, '/api/auth/email/start', { email: account.email });
    await beingDeleted('user', account.userId);
    const response = await post(mailing, '/api/auth/email/verify', { code }, { cookie: (started.headers.get('set-cookie') ?? '').split(';')[0] ?? '' });
    expect(response.headers.get('set-cookie') ?? '').not.toContain('gv_session=');
    expect(await times(account.userId)).toHaveLength(1);
  });
});

describe('an organization being deleted', () => {
  it('is left by its members’ sessions and refused to its keys', async () => {
    const env = httpEnv();
    const owner = await registerAccount(env);
    const org = uniqueId('org');
    await run("INSERT INTO organizations (id, name, slug, tier, is_personal, plan, max_members) VALUES (?1, ?1, ?1, 'pro', 0, 'business', 5)", org);
    await run("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'owner')", org, owner.userId);
    await run('UPDATE users SET org_id = ?1 WHERE id = ?2', org, owner.userId);
    const inOrg = await sessionFor(env, owner.userId);
    const { key } = await mintKey(env, { ...owner, cookie: inOrg });
    await beingDeleted('organization', org);

    expect((await app.request('/api/auth/me', { headers: bearer(key) }, env)).status).toBe(401);
    const response = await app.request('/api/auth/me', { headers: { cookie: inOrg } }, env);
    // The person goes on in their own workspace, on the next request.
    const home = response.status === 200 ? ((await response.json()) as { orgId: string }).orgId : undefined;
    expect(home === undefined || home === owner.orgId).toBe(true);
    const next = await signInByCode(env, owner.email);
    expect(((await next.json()) as { orgId: string }).orgId).toBe(owner.orgId);
  });
});

describe('the sign-in time apps/api is told', () => {
  const hmac = async (message: string) => {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(TEST_SECRETS.INTERNAL_GATEWAY_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
    return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  };
  const forged = { 'x-gitvise-authenticated-at': '9999999999', 'x-gitvise-authenticated-signature': 'f'.repeat(64) };
  const forward = async (headers: Record<string, string>, env: GatewayEnv, seen: Forwarded[]) => {
    await app.request('https://api.gitvise.com/api/v1/repositories', { headers: { ...forged, ...headers } }, env);
    return seen.at(-1)!.headers;
  };

  it('is signed over the identity’s own signature', async () => {
    const { env, seen } = world();
    const account = await registerAccount(env);
    await run('UPDATE sessions SET authenticated_at = 1234 WHERE user_id = ?1', account.userId);
    const headers = await forward({ cookie: account.cookie }, env, seen);
    expect(headers.get('x-gitvise-authenticated-at')).toBe('1234');
    expect(headers.get('x-gitvise-authenticated-signature')).toBe(
      await hmac(`gitvise-gateway-authenticated-v1\n${headers.get('x-gitvise-signature')}\n1234`),
    );
  });

  it('is absent, whatever the caller sends, for an older session, a key and nobody', async () => {
    const { env, seen } = world();
    const account = await registerAccount(env);
    const { key } = await mintKey(env, account);
    for (const who of [{ cookie: account.cookie }, bearer(key), {}]) {
      const headers = await forward(who, env, seen);
      expect(headers.get('x-gitvise-authenticated-at')).toBeNull();
      expect(headers.get('x-gitvise-authenticated-signature')).toBeNull();
    }
  });
});

describe('deleting and exporting', () => {
  const ROUTES: [string, string][] = [
    ['POST', '/api/v1/account/deletion'],
    ['POST', '/api/v1/organizations/org-1/deletion'],
    ['GET', '/api/v1/account/deletion'],
    ['GET', '/api/v1/account/export'],
    ['GET', '/API//v1/account/export/'],
  ];

  it.each(ROUTES)('%s %s takes a signed-in browser and nothing else', async (method, path) => {
    const { env, seen } = world();
    const account = await registerAccount(env);
    const { key } = await mintKey(env, account);
    const send = async (headers: Record<string, string>) =>
      (await app.request(path, { method, headers: { 'content-type': 'application/json', ...headers }, ...(method === 'GET' ? {} : { body: '{}' }) }, env)).status;
    for (const who of [bearer(key), bearer('gvpat_something'), {}]) expect(await send(who)).toBe(401);
    expect(seen).toHaveLength(0);
    expect(await send({ cookie: account.cookie })).toBe(200);
    expect(seen).toHaveLength(1);
  });
});

describe('a deleted account’s username', () => {
  const details = (username: string) => ({
    firstName: 'Ada',
    lastName: 'Lovelace',
    username,
    email: `${uniqueId('new')}@example.test`,
    termsAccepted: true,
    plan: 'pro',
    seats: 1,
  });
  const block = async (name: string, expires: number) =>
    run('INSERT INTO blocked_usernames (username_hash, expires_at) VALUES (?1, ?2)', await sha256Hex(name.toLowerCase()), expires);

  it('cannot be registered until the block ends, in any letter case', async () => {
    let link = '';
    const env = httpEnv({
      PUBLIC_APP_URL: 'https://gitvise.test',
      EMAIL: { send: async (message: { text: string }) => ((link = message.text.match(/confirm\?token=(\S+)/)?.[1] ?? link), {}) } as unknown as GatewayEnv['EMAIL'],
    });
    const held = `Gone${uniqueId('u').replace(/\W/g, '').slice(-12)}`;
    await block(held, Date.now() + 60_000);
    expect((await post(env, '/api/auth/signup/start', details(held))).status).toBe(409);

    const freed = `Freed${uniqueId('u').replace(/\W/g, '').slice(-12)}`;
    await block(freed, Date.now() - 1);
    expect((await post(env, '/api/auth/signup/start', details(freed))).status).toBe(202);
    // Blocked while the confirmation was waiting.
    await run('UPDATE blocked_usernames SET expires_at = ?2 WHERE username_hash = ?1', await sha256Hex(freed.toLowerCase()), Date.now() + 60_000);
    const confirmed = await app.request(`https://gitvise.test/api/auth/signup/confirm?token=${link}`, {}, env);
    expect(confirmed.headers.get('location')).toContain('confirm=taken');
  });

  it('never has the form a deleted account is left with', async () => {
    let link = '';
    const env = httpEnv({
      PUBLIC_APP_URL: 'https://gitvise.test',
      EMAIL: { send: async (message: { text: string }) => ((link = message.text.match(/confirm\?token=(\S+)/)?.[1] ?? link), {}) } as unknown as GatewayEnv['EMAIL'],
    });
    const taken = await post(env, '/api/auth/signup/start', details('Deleted-someone'));
    expect([taken.status, JSON.stringify(await taken.json())]).toEqual([409, expect.stringContaining('that username is already taken')]);
    // A registration that was waiting under such a name is not finished either.
    const name = `Wait${uniqueId('u').replace(/\W/g, '').slice(-12)}`;
    expect((await post(env, '/api/auth/signup/start', details(name))).status).toBe(202);
    await run('UPDATE pending_signups SET username = ?2 WHERE username = ?1', name, `deleted-${name}`);
    const confirmed = await app.request(`https://gitvise.test/api/auth/signup/confirm?token=${link}`, {}, env);
    expect(confirmed.headers.get('location')).toContain('confirm=taken');
  });

  it('is not given a time of sign-in by confirming an email', async () => {
    let link = '';
    const env = httpEnv({
      PUBLIC_APP_URL: 'https://gitvise.test',
      EMAIL: { send: async (message: { text: string }) => ((link = message.text.match(/confirm\?token=(\S+)/)?.[1] ?? link), {}) } as unknown as GatewayEnv['EMAIL'],
    });
    const name = `New${uniqueId('u').replace(/\W/g, '').slice(-12)}`;
    await post(env, '/api/auth/signup/start', details(name));
    const confirmed = await app.request(`https://gitvise.test/api/auth/signup/confirm?token=${link}`, {}, env);
    expect(sessionCookie(confirmed)).toContain('gv_session=');
    const user = await testEnv.D1.prepare('SELECT id FROM users WHERE username = ?1').bind(name).first<{ id: string }>();
    expect(await times(user!.id)).toEqual([null]);
  });
});

describe('the export download', () => {
  it('is passed on as it arrives, kept by nobody, with no credential of the caller’s', async () => {
    let seen: Headers | undefined;
    let finish: () => void = () => undefined;
    const env = httpEnv({
      GitViseApiContainer: {
        getByName: () => ({
          fetch: async (request: Request) => {
            seen = request.headers;
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"first":'));
                finish = () => (controller.enqueue(new TextEncoder().encode('1}')), controller.close());
              },
            });
            return new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': 'private, max-age=600' } });
          },
        }),
      } as unknown as GatewayEnv['GitViseApiContainer'],
    });
    const account = await registerAccount(env);
    const response = await app.request('https://api.gitvise.com/api/v1/account/export', { headers: { cookie: account.cookie } }, env);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(seen?.get('cookie')).toBeNull();
    expect(seen?.get('authorization')).toBeNull();
    expect(seen?.get('x-gitvise-user-id')).toBe(account.userId);
    const reader = response.body!.getReader();
    // The first part is here before apps/api has finished.
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('{"first":');
    finish();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('1}');
  });
});
