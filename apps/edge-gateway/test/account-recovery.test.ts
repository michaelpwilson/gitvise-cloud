import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { hashRecoveryToken, MAX_REDEEMS_PER_IP, MAX_REQUESTS_PER_ADDRESS, MAX_REQUESTS_PER_IP } from '../src/routes/recovery';
import { mintKey, registerAccount, sessionCookie, TEST_PASSWORD, type Account } from './support/auth';
import { httpEnv, testEnv, uniqueId } from './support/bindings';

const APP_URL = 'https://gitvise.test';
const NEW_PASSWORD = 'a brand new passphrase 42';

type Message = { to: string; from: string; subject: string; text: string; html: string };

/** A sender that records every message, so a test can read the link the email carries. No email leaves the test. */
class RecordingMailer {
  readonly sent: Message[] = [];
  send(message: Message): Promise<unknown> {
    this.sent.push(message);
    return Promise.resolve({ messageId: uniqueId('msg') });
  }
  tokens(): string[] {
    return this.sent.map((message) => {
      const match = message.text.match(/\/reset-password#token=([A-Za-z0-9_-]+)/);
      if (match?.[1] === undefined) throw new Error('no recovery link in the email');
      return match[1];
    });
  }
  lastToken(): string {
    const token = this.tokens().at(-1);
    if (token === undefined) throw new Error('no recovery email was sent');
    return token;
  }
}

function recoveryEnv(mailer: RecordingMailer, overrides: Partial<GatewayEnv> = {}): GatewayEnv {
  return httpEnv({ EMAIL: mailer as unknown as GatewayEnv['EMAIL'], PUBLIC_APP_URL: APP_URL, ...overrides });
}

/** Each test calls from its own address, so one test's requests never count against another's limit. */
function freshIp(): string {
  const part = () => Math.floor(Math.random() * 65_536).toString(16);
  return `2001:db8:${part()}:${part()}:${part()}:${part()}:${part()}:${part()}`;
}

function post(path: string, body: unknown, ip: string, headers: Record<string, string> = {}): Request {
  return new Request(`${APP_URL}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, ...headers },
    body: JSON.stringify(body),
  });
}

async function requestLink(env: GatewayEnv, email: string, ip = freshIp()): Promise<Response> {
  return app.fetch(post('/api/auth/recovery/request', { email }, ip), env);
}

async function redeem(env: GatewayEnv, body: Record<string, unknown>, ip = freshIp()): Promise<Response> {
  return app.fetch(post('/api/auth/recovery/redeem', body, ip), env);
}

async function whoAmI(env: GatewayEnv, cookie: string): Promise<number> {
  return (await app.fetch(new Request(`${APP_URL}/api/auth/me`, { headers: { cookie } }), env)).status;
}

async function signIn(env: GatewayEnv, email: string, password: string): Promise<number> {
  return (await app.fetch(post('/api/auth/login', { email, password }, freshIp()), env)).status;
}

async function tokenRows(userId: string): Promise<{ token_hash: string; expires_at: number; used_at: number | null; created_at: number }[]> {
  const rows = await testEnv.D1.prepare(
    'SELECT token_hash, expires_at, used_at, created_at FROM account_recovery_tokens WHERE user_id = ?1 ORDER BY created_at, rowid',
  )
    .bind(userId)
    .all<{ token_hash: string; expires_at: number; used_at: number | null; created_at: number }>();
  return rows.results;
}

/** An account with a link already emailed to it. */
async function accountWithLink(): Promise<{ env: GatewayEnv; mailer: RecordingMailer; account: Account; token: string }> {
  const mailer = new RecordingMailer();
  const env = recoveryEnv(mailer);
  const account = await registerAccount(env);
  expect((await requestLink(env, account.email)).status).toBe(202);
  return { env, mailer, account, token: mailer.lastToken() };
}

describe('account recovery: asking for a link', () => {
  it('answers an unknown address exactly as it answers an account, and sends the unknown address nothing', async () => {
    const mailer = new RecordingMailer();
    const env = recoveryEnv(mailer);
    const account = await registerAccount(env);

    const known = await requestLink(env, account.email);
    const unknown = await requestLink(env, `${uniqueId('nobody')}@example.test`);

    expect(known.status).toBe(202);
    expect(unknown.status).toBe(known.status);
    expect(await unknown.text()).toBe(await known.text());
    expect([...unknown.headers.keys()].sort()).toEqual([...known.headers.keys()].sort());
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]?.to).toBe(account.email);
  });

  it('emails a link on the configured web origin, whatever host the request names, and stores only a hash', async () => {
    const mailer = new RecordingMailer();
    const env = recoveryEnv(mailer);
    const account = await registerAccount(env);

    const before = Date.now();
    const response = await app.fetch(
      new Request('https://attacker.example/api/auth/recovery/request', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'cf-connecting-ip': freshIp(),
          host: 'attacker.example',
          origin: 'https://attacker.example',
          'x-forwarded-host': 'attacker.example',
        },
        body: JSON.stringify({ email: account.email }),
      }),
      env,
    );
    expect(response.status).toBe(202);

    const token = mailer.lastToken();
    expect(mailer.sent[0]?.text).toContain(`${APP_URL}/reset-password#token=${token}`);
    expect(mailer.sent[0]?.text).not.toContain('attacker.example');
    expect(mailer.sent[0]?.html).not.toContain('attacker.example');
    // 32 random bytes, base64url: 43 characters.
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const rows = await tokenRows(account.userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash).toBe(await hashRecoveryToken(token));
    expect(rows[0]?.token_hash).not.toContain(token);
    expect(rows[0]?.used_at).toBeNull();
    const lifetime = (rows[0]?.expires_at ?? 0) - before;
    expect(lifetime).toBeGreaterThan(29 * 60_000);
    expect(lifetime).toBeLessThanOrEqual(30 * 60_000 + 5_000);
  });

  it('refuses to send a link when no web origin is configured, and never falls back to the request host', async () => {
    const mailer = new RecordingMailer();
    const account = await registerAccount(recoveryEnv(mailer));
    for (const origin of [undefined, '', 'not a url', 'https://gitvise.test/path']) {
      const response = await requestLink(recoveryEnv(mailer, { PUBLIC_APP_URL: origin }), account.email);
      expect(response.status).toBe(503);
    }
    const noSender = await requestLink(httpEnv({ PUBLIC_APP_URL: APP_URL }), account.email);
    expect(noSender.status).toBe(503);
    expect(await noSender.json()).toMatchObject({ error: { code: 'UNCONFIGURED' }, detail: expect.any(String) });
    expect(mailer.sent).toHaveLength(0);
  });

  it('answers before the lookup and the email happen, handing that work to the runtime', async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sent: Message[] = [];
    const slowMailer = {
      send: async (message: Message) => {
        await held;
        sent.push(message);
      },
    };
    const env = httpEnv({ EMAIL: slowMailer as unknown as GatewayEnv['EMAIL'], PUBLIC_APP_URL: APP_URL });
    const account = await registerAccount(env);

    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext;

    // The sender is still blocked when this resolves, so the answer cannot have waited for the email.
    const response = await app.fetch(post('/api/auth/recovery/request', { email: account.email }, freshIp()), env, ctx);
    expect(response.status).toBe(202);
    expect(sent).toHaveLength(0);
    expect(pending).toHaveLength(1);

    release?.();
    await Promise.all(pending);
    expect(sent).toHaveLength(1);
  });

  it('limits how many links one address may ask for, the same for an account and for an unknown address', async () => {
    const mailer = new RecordingMailer();
    const env = recoveryEnv(mailer);
    const account = await registerAccount(env);

    for (const email of [account.email, `${uniqueId('nobody')}@example.test`]) {
      const statuses: number[] = [];
      for (let attempt = 0; attempt <= MAX_REQUESTS_PER_ADDRESS; attempt += 1) {
        // A different client address each time, so only the per-address limit can refuse.
        statuses.push((await requestLink(env, email)).status);
      }
      expect(statuses).toEqual([...Array.from({ length: MAX_REQUESTS_PER_ADDRESS }, () => 202), 429]);
    }
    // The limit is on the address, however it is capitalised.
    const shouted = await requestLink(env, account.email.toUpperCase());
    expect(shouted.status).toBe(429);
    expect(shouted.headers.get('retry-after')).toBe('900');
    expect(await shouted.json()).toMatchObject({ error: { code: 'RATE_LIMITED' }, detail: expect.stringContaining('Too many') });
    expect(mailer.sent).toHaveLength(MAX_REQUESTS_PER_ADDRESS);
  });

  it('limits how many requests one client address may make, whatever email addresses it names', async () => {
    const mailer = new RecordingMailer();
    const env = recoveryEnv(mailer);
    const ip = freshIp();

    for (let attempt = 0; attempt < MAX_REQUESTS_PER_IP; attempt += 1) {
      expect((await requestLink(env, `${uniqueId('spray')}@example.test`, ip)).status).toBe(202);
    }
    expect((await requestLink(env, `${uniqueId('spray')}@example.test`, ip)).status).toBe(429);
    // Another client is not affected.
    expect((await requestLink(env, `${uniqueId('other')}@example.test`)).status).toBe(202);
  });

  it('refuses a body that is not JSON, and an address that is not an email', async () => {
    const env = recoveryEnv(new RecordingMailer());
    const form = await app.fetch(
      new Request(`${APP_URL}/api/auth/recovery/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': freshIp() },
        body: 'email=someone%40example.test',
      }),
      env,
    );
    expect(form.status).toBe(415);
    const invalid = await requestLink(env, 'not-an-email');
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ detail: 'Enter a valid email address.' });
  });
});

describe('account recovery: using a link', () => {
  it('signs the person in, and works only once', async () => {
    const { env, account, token } = await accountWithLink();

    const first = await redeem(env, { token, password: NEW_PASSWORD });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ userId: account.userId, orgId: account.orgId, role: 'owner' });
    expect(await whoAmI(env, sessionCookie(first))).toBe(200);

    const second = await redeem(env, { token, password: NEW_PASSWORD });
    expect(second.status).toBe(400);
    expect(second.headers.get('set-cookie')).toBeNull();
    expect(await second.json()).toMatchObject({ detail: expect.stringContaining('invalid or has expired') });
  });

  it('gives a link to one of two callers who use it at the same moment', async () => {
    const { env, token } = await accountWithLink();
    const outcomes = await Promise.all([redeem(env, { token, password: NEW_PASSWORD }), redeem(env, { token, password: NEW_PASSWORD }), redeem(env, { token, password: NEW_PASSWORD })]);
    expect(outcomes.map((response) => response.status).sort()).toEqual([200, 400, 400]);
  });

  it('refuses a link after its 30 minutes', async () => {
    const { env, account, token } = await accountWithLink();
    // One second past the expiry, set directly: the test cannot wait half an hour.
    await testEnv.D1.prepare('UPDATE account_recovery_tokens SET expires_at = ?1 WHERE user_id = ?2')
      .bind(Date.now() - 1_000, account.userId)
      .run();

    const response = await redeem(env, { token, password: NEW_PASSWORD });
    expect(response.status).toBe(400);
    expect(response.headers.get('set-cookie')).toBeNull();
    // The session from before is untouched, because nothing was recovered.
    expect(await whoAmI(env, account.cookie)).toBe(200);
  });

  it('voids an earlier link when a newer one is asked for', async () => {
    const { env, mailer, account, token: older } = await accountWithLink();
    expect((await requestLink(env, account.email)).status).toBe(202);
    const newer = mailer.lastToken();
    expect(newer).not.toBe(older);

    expect((await redeem(env, { token: older, password: NEW_PASSWORD })).status).toBe(400);
    expect((await redeem(env, { token: newer, password: NEW_PASSWORD })).status).toBe(200);
  });

  it('ends every session the account had, on every device, and leaves other accounts alone', async () => {
    const { env, account, token } = await accountWithLink();
    const secondDevice = await app.fetch(post('/api/auth/login', { email: account.email, password: TEST_PASSWORD }, freshIp()), env);
    const secondCookie = sessionCookie(secondDevice);
    const bystander = await registerAccount(env);
    expect(await whoAmI(env, account.cookie)).toBe(200);
    expect(await whoAmI(env, secondCookie)).toBe(200);

    const response = await redeem(env, { token, password: NEW_PASSWORD });
    expect(response.status).toBe(200);

    expect(await whoAmI(env, account.cookie)).toBe(401);
    expect(await whoAmI(env, secondCookie)).toBe(401);
    expect(await whoAmI(env, sessionCookie(response))).toBe(200);
    expect(await whoAmI(env, bystander.cookie)).toBe(200);
  });

  it('refuses a weak password without spending the link, then sets a password that passes the sign-up policy', async () => {
    const { env, account, token } = await accountWithLink();

    const weak = await redeem(env, { token, password: 'short' });
    expect(weak.status).toBe(400);
    expect(weak.headers.get('set-cookie')).toBeNull();
    expect(await weak.json()).toMatchObject({ detail: expect.stringContaining('password must be between 12 characters') });
    expect((await redeem(env, { token, password: 12345678901234 })).status).toBe(400);
    // Nothing changed: the old password and the old session still work, and the link is still unused.
    expect(await signIn(env, account.email, TEST_PASSWORD)).toBe(200);
    expect(await whoAmI(env, account.cookie)).toBe(200);
    expect((await tokenRows(account.userId))[0]?.used_at).toBeNull();

    const strong = await redeem(env, { token, password: NEW_PASSWORD });
    expect(strong.status).toBe(200);
    expect(await signIn(env, account.email, NEW_PASSWORD)).toBe(200);
    expect(await signIn(env, account.email, TEST_PASSWORD)).toBe(401);

    const stored = await testEnv.D1.prepare('SELECT password_hash FROM users WHERE id = ?1').bind(account.userId).first<{ password_hash: string }>();
    expect(stored?.password_hash.startsWith('pbkdf2-sha256$100000$')).toBe(true);
    expect(stored?.password_hash).not.toContain(NEW_PASSWORD);
  });

  it('refuses a link sent without a new password, and does not spend it', async () => {
    const { env, account, token } = await accountWithLink();

    const bare = await redeem(env, { token });
    expect(bare.status).toBe(400);
    expect(bare.headers.get('set-cookie')).toBeNull();
    expect(await bare.json()).toMatchObject({ detail: expect.stringContaining('password must be between 12 characters') });
    expect((await redeem(env, { token, password: null })).status).toBe(400);
    expect((await tokenRows(account.userId))[0]?.used_at).toBeNull();
    expect(await whoAmI(env, account.cookie)).toBe(200);
    expect(await signIn(env, account.email, TEST_PASSWORD)).toBe(200);

    expect((await redeem(env, { token, password: NEW_PASSWORD })).status).toBe(200);
  });

  it('gives an account that has no password its first one', async () => {
    const { env, account, token } = await accountWithLink();
    await testEnv.D1.prepare('UPDATE users SET password_hash = NULL WHERE id = ?1').bind(account.userId).run();
    expect(await signIn(env, account.email, NEW_PASSWORD)).toBe(401);

    expect((await redeem(env, { token, password: NEW_PASSWORD })).status).toBe(200);
    expect(await signIn(env, account.email, NEW_PASSWORD)).toBe(200);
  });

  it('confirms the email of an account that never confirmed it, since the link proves who reads that inbox', async () => {
    const mailer = new RecordingMailer();
    const env = recoveryEnv(mailer);
    const account = await registerAccount(env);
    await testEnv.D1.prepare('UPDATE users SET email_verified_at = NULL WHERE id = ?1').bind(account.userId).run();
    await requestLink(env, account.email);
    expect((await redeem(env, { token: mailer.lastToken(), password: NEW_PASSWORD })).status).toBe(200);
    const row = await testEnv.D1.prepare('SELECT email_verified_at FROM users WHERE id = ?1').bind(account.userId).first<{ email_verified_at: number | null }>();
    expect(row?.email_verified_at).toBeGreaterThan(0);

    // An address that was already confirmed keeps the time it was confirmed.
    await testEnv.D1.prepare('UPDATE users SET email_verified_at = 5 WHERE id = ?1').bind(account.userId).run();
    await testEnv.D1.prepare('DELETE FROM account_recovery_tokens WHERE user_id = ?1').bind(account.userId).run();
    await requestLink(env, account.email, freshIp());
    expect((await redeem(env, { token: mailer.lastToken(), password: NEW_PASSWORD })).status).toBe(200);
    const kept = await testEnv.D1.prepare('SELECT email_verified_at FROM users WHERE id = ?1').bind(account.userId).first<{ email_verified_at: number }>();
    expect(kept?.email_verified_at).toBe(5);
  });

  it('leaves the account\'s API keys working, since recovery ends browser sessions only', async () => {
    const { env, account, token } = await accountWithLink();
    const { key } = await mintKey(env, account);
    expect((await redeem(env, { token, password: NEW_PASSWORD })).status).toBe(200);

    const withKey = await app.fetch(new Request(`${APP_URL}/api/auth/me`, { headers: { authorization: `Bearer ${key}` } }), env);
    expect(withKey.status).toBe(200);
    expect(await whoAmI(env, account.cookie)).toBe(401);
  });

  it('does not count requests from the shared Worker address against one client, and still limits each address', async () => {
    const mailer = new RecordingMailer();
    const env = recoveryEnv(mailer);
    const shared = '2a06:98c0:3600::103';
    for (let attempt = 0; attempt < MAX_REQUESTS_PER_IP + 5; attempt += 1) {
      expect((await requestLink(env, `${uniqueId('proxied')}@example.test`, shared)).status).toBe(202);
    }
    const account = await registerAccount(env);
    const statuses: number[] = [];
    for (let attempt = 0; attempt <= MAX_REQUESTS_PER_ADDRESS; attempt += 1) {
      statuses.push((await requestLink(env, account.email, shared)).status);
    }
    expect(statuses).toEqual([...Array.from({ length: MAX_REQUESTS_PER_ADDRESS }, () => 202), 429]);
  });

  it('refuses a token that is malformed, unknown, or sent as a form', async () => {
    const { env } = await accountWithLink();
    for (const token of ['', 'short', 'x'.repeat(200), 'has spaces in it and is long enough to pass', 42, null]) {
      expect((await redeem(env, { token, password: NEW_PASSWORD })).status).toBe(400);
    }
    expect((await redeem(env, { token: 'A'.repeat(43), password: NEW_PASSWORD })).status).toBe(400);
    const form = await app.fetch(
      new Request(`${APP_URL}/api/auth/recovery/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'cf-connecting-ip': freshIp() },
        body: JSON.stringify({ token: 'A'.repeat(43) }),
      }),
      env,
    );
    expect(form.status).toBe(415);
  });

  it('limits how many links one client address may try, and a good link still works from elsewhere', async () => {
    const { env, token } = await accountWithLink();
    const ip = freshIp();
    for (let attempt = 0; attempt < MAX_REDEEMS_PER_IP; attempt += 1) {
      expect((await redeem(env, { token: 'B'.repeat(43), password: NEW_PASSWORD }, ip)).status).toBe(400);
    }
    const refused = await redeem(env, { token, password: NEW_PASSWORD }, ip);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('set-cookie')).toBeNull();
    // The refusal did not spend the link.
    expect((await redeem(env, { token, password: NEW_PASSWORD })).status).toBe(200);
  });

  it('is served by the gateway itself and never forwarded to the API container', async () => {
    const forwarded: string[] = [];
    const container = {
      getByName: () => ({
        fetch: (request: Request) => {
          forwarded.push(new URL(request.url).pathname);
          return Promise.resolve(new Response('{}', { status: 503 }));
        },
      }),
    };
    const env = recoveryEnv(new RecordingMailer(), { GitViseApiContainer: container as unknown as GatewayEnv['GitViseApiContainer'] });
    expect((await requestLink(env, `${uniqueId('nobody')}@example.test`)).status).toBe(202);
    expect((await redeem(env, { token: 'A'.repeat(43), password: NEW_PASSWORD })).status).toBe(400);
    expect(forwarded).toEqual([]);
  });
});

// Anyone can make an account for an address that is not theirs. The first reset that confirms the address is the
// owner of the mail arriving, so nothing made before it may still open the account.
describe('account recovery: the first time an address is confirmed', () => {
  /** An account with one of everything that signs in or acts for it, and a second session. */
  async function withCredentials(confirmed: boolean) {
    const mailer = new RecordingMailer();
    const env = recoveryEnv(mailer);
    const account = await registerAccount(env);
    const { key } = await mintKey(env, account);
    const db = testEnv.D1;
    await db.batch([
      db.prepare("UPDATE users SET webauthn_credentials = '[{\"id\":\"cred\"}]', public_key = 'pk', email_verified_at = ?2 WHERE id = ?1").bind(account.userId, confirmed ? 1 : null),
      db.prepare("INSERT INTO personal_access_tokens (id, user_id, name, token_prefix, token_hash) VALUES (?1, ?2, 'n', 'p', ?1)").bind(uniqueId('pat'), account.userId),
      db.prepare("INSERT INTO ssh_keys (id, user_id, title, algorithm, public_key, fingerprint) VALUES (?1, ?2, 't', 'ssh-ed25519', 'k', ?1)").bind(uniqueId('ssh'), account.userId),
      db.prepare("INSERT INTO user_webhooks (id, user_id, url, events) VALUES (?1, ?2, 'https://example.test/h', '[]')").bind(uniqueId('hook'), account.userId),
      db.prepare("INSERT INTO sso_identities (organization_id, issuer, subject, user_id, linked_by, created_at) VALUES (?1, 'https://idp.example.test', ?2, ?2, 'self', 1)").bind(account.orgId, account.userId),
    ]);
    const counts = () =>
      db
        .prepare(
          `SELECT (SELECT count(*) FROM api_keys WHERE user_id = ?1 AND revoked_at IS NULL) AS apiKeys,
                  (SELECT count(*) FROM personal_access_tokens WHERE user_id = ?1 AND revoked_at IS NULL) AS tokens,
                  (SELECT count(*) FROM ssh_keys WHERE user_id = ?1) AS sshKeys,
                  (SELECT count(*) FROM user_webhooks WHERE user_id = ?1) AS webhooks,
                  (SELECT count(*) FROM sso_identities WHERE user_id = ?1) AS ssoLinks,
                  (SELECT json_array_length(webauthn_credentials) FROM users WHERE id = ?1) AS passkeys,
                  (SELECT count(public_key) FROM users WHERE id = ?1) AS publicKeys`,
        )
        .bind(account.userId)
        .first();
    const reset = async () => {
      expect((await requestLink(env, account.email)).status).toBe(202);
      const response = await redeem(env, { token: mailer.lastToken(), password: NEW_PASSWORD });
      expect(response.status).toBe(200);
      return response;
    };
    const withKey = async () => (await app.fetch(new Request(`${APP_URL}/api/auth/me`, { headers: { authorization: `Bearer ${key}` } }), env)).status;
    return { env, account, counts, reset, withKey };
  }

  const ALL = { apiKeys: 1, tokens: 1, sshKeys: 1, webhooks: 1, ssoLinks: 1, passkeys: 1, publicKeys: 1 };

  it('removes every passkey, key, token, link and session made before it', async () => {
    const { env, account, counts, reset, withKey } = await withCredentials(false);
    expect(await counts()).toEqual(ALL);

    const response = await reset();

    expect(await counts()).toEqual({ apiKeys: 0, tokens: 0, sshKeys: 0, webhooks: 0, ssoLinks: 0, passkeys: 0, publicKeys: 0 });
    expect(await withKey()).toBe(401);
    expect(await whoAmI(env, account.cookie)).toBe(401);
    // The person who reset is signed in.
    expect(await whoAmI(env, sessionCookie(response))).toBe(200);
  });

  it('keeps them for an address that was already confirmed, and only ends the old sessions', async () => {
    const { env, account, counts, reset, withKey } = await withCredentials(true);
    await reset();
    expect(await counts()).toEqual(ALL);
    expect(await withKey()).toBe(200);
    expect(await whoAmI(env, account.cookie)).toBe(401);
  });
});
