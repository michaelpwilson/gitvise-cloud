import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { emailCodeEntry, EMAIL_CODE_TTL_MS } from '../src/routes/email-code';
import { mintKey, registerAccount, sessionCookie, signInByCode } from './support/auth';
import { httpEnv, testEnv, uniqueId } from './support/bindings';

interface Sent {
  readonly to: string;
  readonly from: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

function world(overrides: Partial<GatewayEnv> = {}) {
  const sent: Sent[] = [];
  const env = httpEnv({
    EMAIL: { send: async (message: Sent) => (sent.push(message), { messageId: uniqueId('msg') }) } as unknown as GatewayEnv['EMAIL'],
    PUBLIC_APP_URL: 'https://gitvise.test',
    ...overrides,
  });
  return { env, sent };
}

let nextAddress = 0;
function freshIp(): string {
  nextAddress += 1;
  return `198.51.${Math.floor(nextAddress / 250)}.${(nextAddress % 250) + 1}`;
}

async function call(env: GatewayEnv, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await app.fetch(
    new Request(`https://gitvise.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': freshIp(), ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

const start = (env: GatewayEnv, email: string, headers: Record<string, string> = {}) => call(env, '/api/auth/email/start', { email }, headers);
const verify = (env: GatewayEnv, code: string, cookie: string, headers: Record<string, string> = {}) =>
  call(env, '/api/auth/email/verify', { code }, { cookie, ...headers });

const cookieOf = (response: Response) => (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
const codeIn = (message: Sent | undefined) => {
  const code = message?.text.match(/^\d{8}$/m)?.[0];
  if (code === undefined) throw new Error('no code in the email');
  return code;
};
const another = (code: string) => String((Number(code) + 1) % 100_000_000).padStart(8, '0');
const reason = async (response: Response) => [response.status, ((await response.json()) as { reason?: string }).reason];

/** Asks for a code and reads it from the mail. */
async function asked(env: GatewayEnv, sent: Sent[], email: string) {
  const response = await start(env, email);
  expect(response.status).toBe(202);
  return { cookie: cookieOf(response), code: codeIn(sent.at(-1)) };
}

const row = (sql: string, ...values: unknown[]) => testEnv.D1.prepare(sql).bind(...values).first<Record<string, unknown>>();
const run = (sql: string, ...values: unknown[]) => testEnv.D1.prepare(sql).bind(...values).run();

describe('asking for a sign-in code', () => {
  it('sends 8 digits in the body, not the subject, with the support line, and binds them to this browser', async () => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    const before = Date.now();
    const response = await start(env, account.email.toUpperCase());

    expect(response.status).toBe(202);
    const body = (await response.json()) as { status: string; resendAvailableAt: number };
    expect(body.status).toBe('code-sent');
    expect(body.resendAvailableAt).toBeGreaterThanOrEqual(before + 60_000);
    const header = response.headers.get('set-cookie') ?? '';
    expect(header).toMatch(/^gv_email_code=[0-9a-f]{32};/);
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/api/auth/email', 'Max-Age=600']) {
      expect(header).toContain(attribute);
    }
    const code = codeIn(sent[0]);
    expect(sent[0]?.html).toContain(code);
    expect(sent[0]?.subject).not.toMatch(/\d/);
    expect(sent[0]?.text).toContain('Questions? Write to');
    expect(sent[0]?.text).not.toContain('http://');
    expect(sent[0]?.text).not.toContain('https://');
  });

  it('keeps only a keyed hash of the code', async () => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    const { cookie, code } = await asked(env, sent, account.email);
    const held = await testEnv.KV_ENTRIES.getByName(emailCodeEntry(cookie.split('=')[1] ?? '')).get();
    expect(held).toBeDefined();
    expect(held).not.toContain(code);
    expect(await testEnv.KV_ENTRIES.getByName(emailCodeEntry(cookie.split('=')[1] ?? '')).remainingMs()).toBeLessThanOrEqual(EMAIL_CODE_TTL_MS);
  });

  it('answers an address with no account exactly as one with, and mails a link to sign-up instead of a code', async () => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    const real = await start(env, account.email);
    const missing = `${uniqueId('nobody')}@example.test`;
    const unknown = await start(env, missing);

    const shape = async (response: Response) => ({
      status: response.status,
      cookie: (response.headers.get('set-cookie') ?? '').replace(/=[0-9a-f]{32}/, '=ID'),
      cache: response.headers.get('cache-control'),
      body: Object.keys((await response.json()) as object),
    });
    expect(await shape(unknown)).toEqual(await shape(real));
    expect(sent.at(-1)?.to).toBe(missing);
    expect(sent.at(-1)?.text).toContain('https://gitvise.test/register');
    expect(sent.at(-1)?.text).not.toMatch(/^\d{8}$/m);
    // A wrong code and any code for an unknown address read the same.
    const wrongReal = await verify(env, another(codeIn(sent[0])), cookieOf(real));
    const anyUnknown = await verify(env, '00000000', cookieOf(unknown));
    expect([anyUnknown.status, await anyUnknown.text()]).toEqual([wrongReal.status, await wrongReal.text()]);
  });

  it('answers before the mail is sent, and logs neither the address nor the code when sending fails', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { env } = world({
        EMAIL: { send: async (message: Sent) => Promise.reject(new Error(`rejected ${message.to} ${message.text}`)) } as unknown as GatewayEnv['EMAIL'],
      });
      const account = await registerAccount(env);
      expect((await start(env, account.email)).status).toBe(202);
      expect(logged).toHaveBeenCalledWith('a sign-in email was not sent: Error');
      expect(JSON.stringify(logged.mock.calls)).not.toContain(account.email);
    } finally {
      logged.mockRestore();
    }
  });

  it('waits a minute before this browser may ask again, then replaces its own code', async () => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    const first = await asked(env, sent, account.email);
    const soon = await start(env, account.email, { cookie: first.cookie });
    expect(soon.status).toBe(429);
    expect(Number(soon.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(sent).toHaveLength(1);

    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    try {
      const second = await start(env, account.email, { cookie: first.cookie });
      expect(second.status).toBe(202);
      expect(await reason(await verify(env, first.code, first.cookie))).toEqual([401, 'expired']);
      expect((await verify(env, codeIn(sent.at(-1)), cookieOf(second))).status).toBe(200);
    } finally {
      later.mockRestore();
    }
  });

  it('sends one address 3 codes in 15 minutes, whoever asks, with an account or without', async () => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    for (const email of [account.email, `${uniqueId('nobody')}@example.test`]) {
      const before = sent.length;
      for (let i = 0; i < 3; i += 1) expect((await start(env, email)).status).toBe(202);
      const fourth = await start(env, email);
      expect(fourth.status).toBe(429);
      expect(fourth.headers.get('retry-after')).not.toBeNull();
      expect(sent.length - before).toBe(3);
    }
  });

  it('takes 10 requests in 15 minutes from one client address', async () => {
    const { env } = world();
    const ip = { 'cf-connecting-ip': freshIp() };
    for (let i = 0; i < 10; i += 1) expect((await start(env, `${uniqueId('n')}@example.test`, ip)).status).toBe(202);
    expect((await start(env, `${uniqueId('n')}@example.test`, ip)).status).toBe(429);
    expect((await start(env, `${uniqueId('n')}@example.test`)).status).toBe(202);
  });

  it('refuses a request that is not JSON, an address that is not one, and a server with no mail', async () => {
    const { env, sent } = world();
    expect((await call(env, '/api/auth/email/start', 'email=a%40b.test', { 'content-type': 'application/x-www-form-urlencoded' })).status).toBe(415);
    expect((await start(env, 'not-an-address')).status).toBe(400);
    expect((await start(world({ EMAIL: undefined }).env, 'a@example.test')).status).toBe(503);
    expect((await start(world({ PUBLIC_APP_URL: '' }).env, 'a@example.test')).status).toBe(503);
    expect(sent).toHaveLength(0);
  });
});

describe('signing in with the code', () => {
  it('gives the session and answer password sign-in gave, once, and drops the code cookie', async () => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    const { cookie, code } = await asked(env, sent, account.email);
    const response = await verify(env, ` ${code.slice(0, 4)} ${code.slice(4)} `, cookie);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ orgId: account.orgId, userId: account.userId, role: 'owner' });
    expect(response.headers.get('set-cookie')).toContain('gv_email_code=;');
    const me = await app.request('/api/auth/me', { headers: { cookie: sessionCookie(response) } }, env);
    expect(me.status).toBe(200);
    expect(await reason(await verify(env, code, cookie))).toEqual([401, 'expired']);
  });

  it('works only in the browser that asked, and another browser asking cancels nothing', async () => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    const mine = await asked(env, sent, account.email);
    const theirs = await asked(env, sent, account.email);

    expect(await reason(await verify(env, mine.code, ''))).toEqual([401, 'expired']);
    if (mine.code !== theirs.code) expect(await reason(await verify(env, mine.code, theirs.cookie))).toEqual([401, 'wrong']);
    expect((await verify(env, mine.code, mine.cookie)).status).toBe(200);
    expect((await verify(env, theirs.code, theirs.cookie)).status).toBe(200);
  });

  it('allows 5 tries for a code, also when they arrive at once', async () => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    const inTurn = await asked(env, sent, account.email);
    for (let i = 0; i < 4; i += 1) expect(await reason(await verify(env, another(inTurn.code), inTurn.cookie))).toEqual([401, 'wrong']);
    expect((await verify(env, inTurn.code, inTurn.cookie)).status).toBe(200);

    const spent = await asked(env, sent, account.email);
    for (let i = 0; i < 5; i += 1) expect(await reason(await verify(env, another(spent.code), spent.cookie))).toEqual([401, 'wrong']);
    expect(await reason(await verify(env, spent.code, spent.cookie))).toEqual([401, 'expired']);

    const burst = await asked(env, sent, account.email);
    const answers = await Promise.all(Array.from({ length: 8 }, async () => reason(await verify(env, another(burst.code), burst.cookie))));
    expect(answers.filter(([, why]) => why === 'wrong').length).toBeLessThanOrEqual(5);
    expect(await reason(await verify(env, burst.code, burst.cookie))).toEqual([401, 'expired']);
  });

  it('lets one of two replies with the right code sign in', async () => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    const { cookie, code } = await asked(env, sent, account.email);
    const statuses = await Promise.all([verify(env, code, cookie), verify(env, code, cookie)]);
    expect(statuses.map((response) => response.status).sort()).toEqual([200, 401]);
  });

  it('refuses a code after 10 minutes', async () => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    const { cookie, code } = await asked(env, sent, account.email);
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + EMAIL_CODE_TTL_MS + 1000);
    try {
      const entry = testEnv.KV_ENTRIES.getByName(emailCodeEntry(cookie.split('=')[1] ?? ''));
      // The Durable Object has its own clock, so the entry is ended as its expiry would end it.
      await entry.delete();
      expect(await reason(await verify(env, code, cookie))).toEqual([401, 'expired']);
    } finally {
      later.mockRestore();
    }
  });

  it('limits guesses from one client address, with retry-after', async () => {
    const { env } = world();
    const ip = { 'cf-connecting-ip': freshIp() };
    let response = await verify(env, '00000000', '', ip);
    for (let i = 0; i < 15 && response.status !== 429; i += 1) response = await verify(env, '00000000', '', ip);
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).not.toBeNull();
  });

  /** An account with one of everything that signs in or acts for it. */
  async function withCredentials(env: GatewayEnv, confirmed: boolean) {
    const account = await registerAccount(env);
    const key = await mintKey(env, account);
    const db = testEnv.D1;
    await db.batch([
      db.prepare("UPDATE users SET password_hash = 'kept', webauthn_credentials = '[{\"id\":\"cred\"}]', public_key = 'pk', email_verified_at = ?2 WHERE id = ?1").bind(account.userId, confirmed ? 5 : null),
      db.prepare("INSERT INTO personal_access_tokens (id, user_id, name, token_prefix, token_hash) VALUES (?1, ?2, 'n', 'p', ?1)").bind(uniqueId('pat'), account.userId),
      db.prepare("INSERT INTO ssh_keys (id, user_id, title, algorithm, public_key, fingerprint) VALUES (?1, ?2, 't', 'ssh-ed25519', 'k', ?1)").bind(uniqueId('ssh'), account.userId),
      db.prepare("INSERT INTO user_webhooks (id, user_id, url, events) VALUES (?1, ?2, 'https://example.test/h', '[]')").bind(uniqueId('hook'), account.userId),
      db.prepare("INSERT INTO sso_identities (organization_id, issuer, subject, user_id, linked_by, created_at) VALUES (?1, 'https://idp.example.test', ?2, ?2, 'jit', 1)").bind(account.orgId, account.userId),
    ]);
    const has = () =>
      row(
        `SELECT (SELECT count(*) FROM api_keys WHERE user_id = ?1 AND revoked_at IS NULL) AS apiKeys,
                (SELECT count(*) FROM personal_access_tokens WHERE user_id = ?1 AND revoked_at IS NULL) AS tokens,
                (SELECT count(*) FROM ssh_keys WHERE user_id = ?1) AS sshKeys,
                (SELECT count(*) FROM user_webhooks WHERE user_id = ?1) AS webhooks,
                (SELECT count(*) FROM sso_identities WHERE user_id = ?1) AS ssoLinks,
                (SELECT json_array_length(webauthn_credentials) FROM users WHERE id = ?1) AS passkeys,
                (SELECT count(public_key) FROM users WHERE id = ?1) AS publicKeys,
                (SELECT count(password_hash) FROM users WHERE id = ?1) AS passwords`,
        account.userId,
      );
    const status = async (headers: Record<string, string>) => (await app.request('/api/auth/me', { headers }, env)).status;
    return { account, key, has, status };
  }

  const ALL = { apiKeys: 1, tokens: 1, sshKeys: 1, webhooks: 1, ssoLinks: 1, passkeys: 1, publicKeys: 1, passwords: 1 };

  it('confirms an unconfirmed address, and first removes everything made before', async () => {
    const { env, sent } = world();
    const { account, key, has, status } = await withCredentials(env, false);
    expect(await has()).toEqual(ALL);
    const { cookie, code } = await asked(env, sent, account.email);
    const response = await verify(env, code, cookie);

    expect(response.status).toBe(200);
    expect(await has()).toEqual({ apiKeys: 0, tokens: 0, sshKeys: 0, webhooks: 0, ssoLinks: 0, passkeys: 0, publicKeys: 0, passwords: 0 });
    expect((await row('SELECT email_verified_at FROM users WHERE id = ?1', account.userId))?.['email_verified_at']).toBeGreaterThan(5);
    expect(await status({ cookie: account.cookie })).toBe(401);
    expect(await status({ authorization: `Bearer ${key.key}` })).toBe(401);
    expect(await status({ cookie: sessionCookie(response) })).toBe(200);
  });

  it('leaves a confirmed account as it was, the stored hash included', async () => {
    const { env, sent } = world();
    const { account, has, status } = await withCredentials(env, true);
    const { cookie, code } = await asked(env, sent, account.email);
    expect((await verify(env, code, cookie)).status).toBe(200);
    expect(await has()).toEqual(ALL);
    expect(await row('SELECT email_verified_at FROM users WHERE id = ?1', account.userId)).toEqual({ email_verified_at: 5 });
    expect(await status({ cookie: account.cookie })).toBe(200);
  });

  it.each(['is_bot = 1', 'org_id = NULL'])('never signs in an account with %s', async (change) => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    await run(`UPDATE users SET ${change} WHERE id = ?1`, account.userId);
    const response = await start(env, account.email);
    expect(response.status).toBe(202);
    expect(sent.at(-1)?.text).not.toMatch(/^\d{8}$/m);
    expect((await verify(env, '00000000', cookieOf(response))).status).toBe(401);
  });

  it('refuses an account that stopped being one that signs in after the code was sent', async () => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    const { cookie, code } = await asked(env, sent, account.email);
    await run('UPDATE users SET org_id = NULL WHERE id = ?1', account.userId);
    expect((await verify(env, code, cookie)).status).toBe(401);
  });
});

describe('the sign-in helper for other suites', () => {
  it('signs in the way a person does', async () => {
    const account = await registerAccount(httpEnv());
    expect((await signInByCode(httpEnv(), account.email)).status).toBe(200);
  });
});

describe('passwords are gone', () => {
  it.each(['/api/auth/login', '/api/auth/recovery/request', '/api/auth/recovery/redeem'])('%s answers 410 to anything', async (path) => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    const bodies = [{ email: account.email, password: 'correct horse battery staple' }, { email: 'nobody@example.test' }, 'not json', ''];
    for (const body of bodies) {
      const response = await call(env, path, body);
      expect(response.status).toBe(410);
      expect(((await response.json()) as { detail: string }).detail).toBe('Passwords are gone. Sign in with a code by email.');
      expect(response.headers.get('set-cookie')).toBeNull();
    }
    expect(sent).toHaveLength(0);
  });
});
