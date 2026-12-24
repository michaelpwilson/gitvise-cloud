import { app } from '../../src/app';
import { signToken } from '../../src/crypto';
import type { GatewayEnv } from '../../src/env';
import { TEST_SECRETS } from './bindings';

export interface Account {
  readonly email: string;
  readonly orgId: string;
  readonly userId: string;
  /** The `gv_session=...` pair from Set-Cookie, ready to send as a Cookie header. */
  readonly cookie: string;
}

/**
 * Makes a fresh account with its own personal org, signed in by a session as the gateway writes one. The rows are written
 * directly, in the shape of an account from before the signup wizard, with its email confirmed. The wizard is the only
 * route that makes an account, and it needs an emailed link (see test/signup.test.ts).
 */
export async function registerAccount(env: GatewayEnv, email = `${crypto.randomUUID()}@example.test`): Promise<Account> {
  const hex = () => crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const orgId = `org-${hex()}`;
  const userId = `usr-${hex()}`;
  await env.D1.batch([
    env.D1.prepare(
      `INSERT INTO organizations (id, name, slug, tier, is_personal, plan, max_members, subscription_status, has_used_pro_trial)
       VALUES (?1, ?2, ?3, 'pro', 1, 'free', 1, 'none', 0)`,
    ).bind(orgId, email, `user-${userId.slice(4)}`),
    env.D1.prepare(
      "INSERT INTO users (id, org_id, email, role, email_verified_at) VALUES (?1, ?2, ?3, 'owner', ?4)",
    ).bind(userId, orgId, email, Date.now()),
    // apps/api bills a personal repository through this row (see loadPersonalOwnerBilling).
    env.D1.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'owner')").bind(orgId, userId),
  ]);
  return { email, orgId, userId, cookie: await sessionFor(env, userId) };
}

/** The `gv_session=...` pair of a new session for this person, in their home organisation and with their role. */
export async function sessionFor(env: GatewayEnv, userId: string): Promise<string> {
  const user = await env.D1.prepare('SELECT org_id, role FROM users WHERE id = ?1').bind(userId).first<{ org_id: string; role: 'owner' | 'admin' | 'member' }>();
  if (user === null) throw new Error('no such user');
  const sid = `ses-${crypto.randomUUID().replaceAll('-', '')}`;
  const exp = Math.floor(Date.now() / 1000) + 3600;
  await env.D1.prepare('INSERT INTO sessions (id, user_id, org_id, role, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(sid, userId, user.org_id, user.role, exp)
    .run();
  const token = await signToken({ sid, sub: userId, org: user.org_id, role: user.role, exp }, TEST_SECRETS.SESSION_SECRET);
  return `gv_session=${token}`;
}

/** Signs in as a person does, with the code from the email. Resolves with the answer that carries the session. */
export async function signInByCode(env: GatewayEnv, email: string, device = ''): Promise<Response> {
  let text = '';
  const mailing = {
    ...env,
    PUBLIC_APP_URL: env.PUBLIC_APP_URL || 'https://gitvise.test',
    EMAIL: { send: async (message: { text: string }) => ((text = message.text), { messageId: 'test' }) } as unknown as GatewayEnv['EMAIL'],
  };
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) =>
    await app.request(
      path,
      { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': freshAddress(), ...headers }, body: JSON.stringify(body) },
      mailing,
    );
  const started = await post('/api/auth/email/start', { email }, { cookie: device });
  const code = text.match(/^\d{8}$/m)?.[0];
  if (started.status !== 202 || code === undefined) throw new Error(`no sign-in code: ${started.status}`);
  return post('/api/auth/email/verify', { code }, { cookie: [(started.headers.get('set-cookie') ?? '').split(';')[0], device].filter(Boolean).join('; ') });
}

/** A client address for one request, so the limits per address are no part of a test that is about something else. */
function freshAddress(): string {
  const [a = 0, b = 0, c = 0] = crypto.getRandomValues(new Uint8Array(3));
  return `10.${a}.${b}.${c}`;
}

/**
 * Adds a `member` to an existing org and signs them in through the real login route. The row is written directly,
 * since there is no invite flow yet. The session role is taken from the row at sign-in, as it would be in production.
 */
export async function addMember(env: GatewayEnv, owner: Account): Promise<Account> {
  const email = `${crypto.randomUUID()}@example.test`;
  const userId = `usr-${crypto.randomUUID().slice(0, 8)}`;
  await env.D1.prepare("INSERT INTO users (id, org_id, email, role, email_verified_at) VALUES (?1, ?2, ?3, 'member', ?4)")
    .bind(userId, owner.orgId, email, Date.now())
    .run();
  return { email, orgId: owner.orgId, userId, cookie: await sessionFor(env, userId) };
}

/** Mints an API key through the real route. Requires a session, so the account must sign in first. */
export async function mintKey(env: GatewayEnv, account: Account, name = 'test'): Promise<{ id: string; key: string }> {
  const response = await app.request(
    '/api/keys',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: account.cookie },
      body: JSON.stringify({ name }),
    },
    env,
  );
  if (response.status !== 201) throw new Error(`mint failed: ${response.status} ${await response.text()}`);
  return (await response.json()) as { id: string; key: string };
}

/** Pulls `gv_session=<token>` out of a response's Set-Cookie header. */
export function sessionCookie(response: Response): string {
  const header = response.headers.get('set-cookie') ?? '';
  const pair = header.split(';')[0] ?? '';
  if (!pair.startsWith('gv_session=')) throw new Error(`no session cookie in response: "${header}"`);
  return pair;
}

export function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}
