import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import {
  ATTEMPTS_BEFORE_PAUSE,
  FIRST_PAUSE_MS,
  LONGEST_PAUSE_MS,
  passwordAttemptEntries,
  pauseAfterAttempt,
} from '../src/auth/password-attempts';
import { CLIENT_ADDRESS_HEADER, WORKER_SUBREQUEST_ADDRESS } from '../src/client-address';
import type { GatewayEnv } from '../src/env';
import { SIGN_IN_ATTEMPTS_PER_MINUTE } from '../src/rate-limit';
import { MAX_REQUESTS_PER_IP, MAX_REDEEMS_PER_IP } from '../src/routes/recovery';
import { MAX_SIGNUPS_PER_EMAIL, MAX_SIGNUP_REQUESTS_PER_IP } from '../src/routes/signup';
import { fetchFromWebWorker } from '../src/web-entry';
import { registerAccount, TEST_PASSWORD } from './support/auth';
import { httpEnv, testEnv, uniqueId } from './support/bindings';

const ORIGIN = 'https://gitvise.test';
const WRONG = 'definitely the wrong password';

/** An address no other test has used, so no two tests share a counter. */
function freshIp(): string {
  const part = () => Math.floor(Math.random() * 65_536).toString(16);
  return `2001:db8:${part()}:${part()}:${part()}:${part()}:${part()}:${part()}`;
}

function nobody(): string {
  return `${uniqueId('nobody')}@example.test`;
}

function request(path: string, body: unknown, headers: Record<string, string>): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

/** A request the web Worker makes over its service binding, for the browser at `client`. */
function throughWeb(path: string, body: unknown, client: string, env: GatewayEnv, headers: Record<string, string> = {}): Promise<Response> {
  return fetchFromWebWorker(request(path, body, { [CLIENT_ADDRESS_HEADER]: client, ...headers }), env);
}

/** A request that reaches the gateway's public address. Cloudflare sets `cf-connecting-ip`; the caller sets the rest. */
async function fromInternet(path: string, body: unknown, connectingIp: string, env: GatewayEnv, headers: Record<string, string> = {}): Promise<Response> {
  return await app.fetch(request(path, body, { 'cf-connecting-ip': connectingIp, ...headers }), env);
}

/** Signs in from an address of its own, so only the limit on the account can refuse. */
function signIn(env: GatewayEnv, email: string, password: string, client = freshIp()): Promise<Response> {
  return throughWeb('/api/auth/login', { email, password }, client, env);
}

/** Ends the running pause for an email address, as the clock would. */
async function endPause(email: string): Promise<void> {
  const names = await passwordAttemptEntries(email);
  await testEnv.KV_ENTRIES.getByName(names.pause).delete();
}

/** Ends the 15-minute window for an email address, as the clock would. */
async function endWindow(email: string): Promise<void> {
  const names = await passwordAttemptEntries(email);
  await testEnv.KV_ENTRIES.getByName(names.count).delete();
  await testEnv.KV_ENTRIES.getByName(names.pause).delete();
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
  readonly retryAfter: string | null;
  readonly cookie: string | null;
}

async function answer(response: Response): Promise<Answer> {
  return { status: response.status, body: await response.json(), retryAfter: response.headers.get('retry-after'), cookie: response.headers.get('set-cookie') };
}

/** A sender that records every message. */
class RecordingMailer {
  readonly sent: { to: string }[] = [];
  send(message: { to: string }): Promise<unknown> {
    this.sent.push(message);
    return Promise.resolve({ messageId: uniqueId('msg') });
  }
}

function mailEnv(mailer = new RecordingMailer()): GatewayEnv {
  return httpEnv({ EMAIL: mailer as unknown as GatewayEnv['EMAIL'], PUBLIC_APP_URL: ORIGIN });
}

function signupDetails(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    firstName: 'Ada',
    lastName: 'Lovelace',
    username: uniqueId('user').replace(/[^A-Za-z0-9]/g, '').slice(0, 20),
    email: `${uniqueId('wizard')}@example.test`,
    password: TEST_PASSWORD,
    termsAccepted: true,
    plan: 'pro',
    seats: 1,
    ...overrides,
  };
}

describe('password sign-in is limited for each client address', () => {
  const env = httpEnv();

  it('lets ten attempts a minute through, answers the eleventh with 429 and Retry-After, and leaves another client alone', async () => {
    const a = freshIp();
    const b = freshIp();
    for (let attempt = 0; attempt < SIGN_IN_ATTEMPTS_PER_MINUTE; attempt += 1) {
      // A different email address each time, so only the limit on the client address can refuse.
      expect((await signIn(env, nobody(), WRONG, a)).status).toBe(401);
    }
    const limited = await signIn(env, nobody(), WRONG, a);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(Number(limited.headers.get('retry-after'))).toBeLessThanOrEqual(60);
    expect(await limited.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });

    expect((await signIn(env, nobody(), WRONG, b)).status).toBe(401);
  });

  it('refuses the right password too once the client is over its limit, and starts no session', async () => {
    const account = await registerAccount(env);
    const client = freshIp();
    for (let attempt = 0; attempt < SIGN_IN_ATTEMPTS_PER_MINUTE; attempt += 1) await signIn(env, nobody(), WRONG, client);
    const limited = await signIn(env, account.email, TEST_PASSWORD, client);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('set-cookie')).toBeNull();
    // The refusal cost the account nothing: its owner signs in from elsewhere.
    expect((await signIn(env, account.email, TEST_PASSWORD)).status).toBe(200);
  });

  it('does not believe a client address sent straight from the internet, or by some other Worker', async () => {
    const attacker = freshIp();
    const victim = freshIp();
    // The attacker names a new address each time, and is still counted as the one address Cloudflare reports.
    for (let attempt = 0; attempt < SIGN_IN_ATTEMPTS_PER_MINUTE; attempt += 1) {
      expect((await fromInternet('/api/auth/login', { email: nobody(), password: WRONG }, attacker, env, { [CLIENT_ADDRESS_HEADER]: freshIp() })).status).toBe(401);
    }
    expect((await fromInternet('/api/auth/login', { email: nobody(), password: WRONG }, attacker, env, { [CLIENT_ADDRESS_HEADER]: freshIp() })).status).toBe(429);

    // Naming the victim's address spends nothing of the victim's.
    for (const sender of [freshIp(), WORKER_SUBREQUEST_ADDRESS]) {
      for (let attempt = 0; attempt < SIGN_IN_ATTEMPTS_PER_MINUTE + 2; attempt += 1) {
        await fromInternet('/api/auth/login', { email: nobody(), password: WRONG }, sender, env, { [CLIENT_ADDRESS_HEADER]: victim });
      }
    }
    expect((await signIn(env, nobody(), WRONG, victim)).status).toBe(401);
  });
});

describe('failed password attempts are limited for each account', () => {
  const env = httpEnv();

  it('pauses for 30 seconds from the fifth attempt, doubling to five minutes at most', () => {
    expect(ATTEMPTS_BEFORE_PAUSE).toBe(5);
    expect([1, 4, 5, 6, 7, 8, 9, 10, 500].map(pauseAfterAttempt)).toEqual([0, 0, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000]);
    expect(FIRST_PAUSE_MS).toBe(30_000);
    expect(LONGEST_PAUSE_MS).toBe(300_000);
  });

  it('refuses the sixth attempt on one account with 429 and Retry-After, though every attempt came from a different address', async () => {
    const account = await registerAccount(env);
    for (let attempt = 0; attempt < ATTEMPTS_BEFORE_PAUSE; attempt += 1) {
      expect((await signIn(env, account.email, WRONG)).status).toBe(401);
    }
    const paused = await signIn(env, account.email, WRONG);
    expect(paused.status).toBe(429);
    expect(Number(paused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(Number(paused.headers.get('retry-after'))).toBeLessThanOrEqual(30);
    expect(await paused.json()).toMatchObject({ error: { code: 'RATE_LIMITED' }, detail: expect.stringContaining('reset your password') });

    // The right password is not checked during the pause either, so a guess learns nothing from it.
    const right = await signIn(env, account.email, TEST_PASSWORD);
    expect(right.status).toBe(429);
    expect(right.headers.get('set-cookie')).toBeNull();

    // Another account is not paused.
    const other = await registerAccount(env);
    expect((await signIn(env, other.email, TEST_PASSWORD)).status).toBe(200);
  });

  it('counts the email address however it is capitalised', async () => {
    const account = await registerAccount(env);
    for (let attempt = 0; attempt < ATTEMPTS_BEFORE_PAUSE; attempt += 1) await signIn(env, account.email.toUpperCase(), WRONG);
    expect((await signIn(env, account.email, WRONG)).status).toBe(429);
  });

  it('lets the owner in with the right password once the pause is over, and then forgets the failed attempts', async () => {
    const account = await registerAccount(env);
    for (let attempt = 0; attempt < ATTEMPTS_BEFORE_PAUSE; attempt += 1) await signIn(env, account.email, WRONG);
    expect((await signIn(env, account.email, TEST_PASSWORD)).status).toBe(429);

    await endPause(account.email);
    const owner = await signIn(env, account.email, TEST_PASSWORD);
    expect(owner.status).toBe(200);
    expect(owner.headers.get('set-cookie')).toMatch(/^gv_session=/);

    // The count started again: four more wrong attempts are not held up, and the owner still gets in at once.
    for (let attempt = 0; attempt < ATTEMPTS_BEFORE_PAUSE - 1; attempt += 1) {
      expect((await signIn(env, account.email, WRONG)).status).toBe(401);
    }
    expect((await signIn(env, account.email, TEST_PASSWORD)).status).toBe(200);
  });

  it('checks one attempt after each pause, and makes the next pause longer', async () => {
    const account = await registerAccount(env);
    for (let attempt = 0; attempt < ATTEMPTS_BEFORE_PAUSE; attempt += 1) await signIn(env, account.email, WRONG);

    await endPause(account.email);
    expect((await signIn(env, account.email, WRONG)).status).toBe(401);
    const second = await signIn(env, account.email, WRONG);
    expect(second.status).toBe(429);
    expect(Number(second.headers.get('retry-after'))).toBeGreaterThan(30);
    expect(Number(second.headers.get('retry-after'))).toBeLessThanOrEqual(60);
  });

  it('does not count a refused attempt, so trying during a pause does not lengthen the next one', async () => {
    const account = await registerAccount(env);
    for (let attempt = 0; attempt < ATTEMPTS_BEFORE_PAUSE; attempt += 1) await signIn(env, account.email, WRONG);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const refused = await signIn(env, account.email, WRONG);
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get('retry-after'))).toBeLessThanOrEqual(30);
    }
    await endPause(account.email);
    expect((await signIn(env, account.email, WRONG)).status).toBe(401);
    // The sixth checked attempt: a 60-second pause, not the five minutes twenty more counted attempts would bring.
    expect(Number((await signIn(env, account.email, WRONG)).headers.get('retry-after'))).toBeLessThanOrEqual(60);
  });

  it('never pauses for more than five minutes, and forgets everything when the window ends', async () => {
    const account = await registerAccount(env);
    for (let attempt = 0; attempt < ATTEMPTS_BEFORE_PAUSE + 8; attempt += 1) {
      await endPause(account.email);
      expect((await signIn(env, account.email, WRONG)).status).toBe(401);
    }
    const longest = await signIn(env, account.email, TEST_PASSWORD);
    expect(longest.status).toBe(429);
    expect(Number(longest.headers.get('retry-after'))).toBeGreaterThan(240);
    expect(Number(longest.headers.get('retry-after'))).toBeLessThanOrEqual(300);

    await endWindow(account.email);
    expect((await signIn(env, account.email, TEST_PASSWORD)).status).toBe(200);
  });

  it('checks one of several attempts sent at the same moment, once the pauses have begun', async () => {
    const account = await registerAccount(env);
    for (let attempt = 0; attempt < ATTEMPTS_BEFORE_PAUSE; attempt += 1) await signIn(env, account.email, WRONG);
    await endPause(account.email);
    const statuses = (await Promise.all(Array.from({ length: 8 }, () => signIn(env, account.email, WRONG)))).map((response) => response.status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(1);
    expect(statuses.filter((status) => status === 429)).toHaveLength(7);
  });

  it('answers the same for an address with an account and one without, attempt by attempt', async () => {
    const account = await registerAccount(env);
    const known: Answer[] = [];
    const unknown: Answer[] = [];
    const missing = nobody();
    for (let attempt = 0; attempt < ATTEMPTS_BEFORE_PAUSE + 2; attempt += 1) {
      known.push(await answer(await signIn(env, account.email, WRONG)));
      unknown.push(await answer(await signIn(env, missing, WRONG)));
    }
    expect(known.map((each) => each.status)).toEqual([401, 401, 401, 401, 401, 429, 429]);
    expect(unknown).toEqual(known);
  });
});

describe('sign-up is limited', () => {
  it('lets one client address start ten registrations in 15 minutes, answers the next with 429 and Retry-After, and leaves another client alone', async () => {
    const mailer = new RecordingMailer();
    const env = mailEnv(mailer);
    const a = freshIp();
    expect(MAX_SIGNUP_REQUESTS_PER_IP).toBe(10);
    for (let attempt = 0; attempt < MAX_SIGNUP_REQUESTS_PER_IP; attempt += 1) {
      expect((await throughWeb('/api/auth/signup/start', signupDetails(), a, env)).status).toBe(202);
    }
    const limited = await throughWeb('/api/auth/signup/start', signupDetails(), a, env);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(Number(limited.headers.get('retry-after'))).toBeLessThanOrEqual(900);
    expect(await limited.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
    expect(mailer.sent).toHaveLength(MAX_SIGNUP_REQUESTS_PER_IP);

    expect((await throughWeb('/api/auth/signup/start', signupDetails(), freshIp(), env)).status).toBe(202);
  });

  it('does not believe a client address sent straight from the internet', async () => {
    const env = mailEnv();
    const attacker = freshIp();
    for (let attempt = 0; attempt < MAX_SIGNUP_REQUESTS_PER_IP; attempt += 1) {
      expect((await fromInternet('/api/auth/signup/start', signupDetails(), attacker, env, { [CLIENT_ADDRESS_HEADER]: freshIp() })).status).toBe(202);
    }
    expect((await fromInternet('/api/auth/signup/start', signupDetails(), attacker, env, { [CLIENT_ADDRESS_HEADER]: freshIp() })).status).toBe(429);
  });

  it('sends one email address three confirmation emails in 15 minutes, whatever addresses ask', async () => {
    const mailer = new RecordingMailer();
    const env = mailEnv(mailer);
    const email = `${uniqueId('target')}@example.test`;
    expect(MAX_SIGNUPS_PER_EMAIL).toBe(3);
    for (let attempt = 0; attempt < MAX_SIGNUPS_PER_EMAIL; attempt += 1) {
      expect((await throughWeb('/api/auth/signup/start', signupDetails({ email }), freshIp(), env)).status).toBe(202);
    }
    const limited = await throughWeb('/api/auth/signup/start', signupDetails({ email: email.toUpperCase() }), freshIp(), env);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(mailer.sent).toHaveLength(MAX_SIGNUPS_PER_EMAIL);
  });

  it('counts the one-step register route with the wizard, for each client address', async () => {
    const env = mailEnv();
    const a = freshIp();
    for (let attempt = 0; attempt < MAX_SIGNUP_REQUESTS_PER_IP; attempt += 1) {
      expect((await throughWeb('/api/auth/register', { email: nobody(), password: TEST_PASSWORD }, a, env)).status).toBe(201);
    }
    const limited = await throughWeb('/api/auth/register', { email: nobody(), password: TEST_PASSWORD }, a, env);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await throughWeb('/api/auth/signup/start', signupDetails(), a, env)).status).toBe(429);
    expect((await throughWeb('/api/auth/register', { email: nobody(), password: TEST_PASSWORD }, freshIp(), env)).status).toBe(201);
  });

  it('limits how often one client address may ask for the email again', async () => {
    const env = mailEnv();
    const a = freshIp();
    // With no registration waiting the answer is 404, until the client has asked too often.
    for (let attempt = 0; attempt < MAX_SIGNUP_REQUESTS_PER_IP; attempt += 1) {
      expect((await throughWeb('/api/auth/signup/resend', {}, a, env)).status).toBe(404);
    }
    const limited = await throughWeb('/api/auth/signup/resend', {}, a, env);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await throughWeb('/api/auth/signup/resend', {}, freshIp(), env)).status).toBe(404);
  });
});

describe('password reset is limited for each client address', () => {
  it('counts the browser behind the web Worker, and not an address the internet names', async () => {
    const env = mailEnv();
    const a = freshIp();
    for (let attempt = 0; attempt < MAX_REQUESTS_PER_IP; attempt += 1) {
      expect((await throughWeb('/api/auth/recovery/request', { email: nobody() }, a, env)).status).toBe(202);
    }
    const limited = await throughWeb('/api/auth/recovery/request', { email: nobody() }, a, env);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await throughWeb('/api/auth/recovery/request', { email: nobody() }, freshIp(), env)).status).toBe(202);

    const victim = freshIp();
    const sender = freshIp();
    for (let attempt = 0; attempt < MAX_REQUESTS_PER_IP + 2; attempt += 1) {
      await fromInternet('/api/auth/recovery/request', { email: nobody() }, sender, env, { [CLIENT_ADDRESS_HEADER]: victim });
    }
    expect((await throughWeb('/api/auth/recovery/request', { email: nobody() }, victim, env)).status).toBe(202);
  });

  it('counts each use of a link the same way', async () => {
    const env = mailEnv();
    const a = freshIp();
    const body = { token: 'B'.repeat(43), password: TEST_PASSWORD };
    for (let attempt = 0; attempt < MAX_REDEEMS_PER_IP; attempt += 1) {
      expect((await throughWeb('/api/auth/recovery/redeem', body, a, env)).status).toBe(400);
    }
    const limited = await throughWeb('/api/auth/recovery/redeem', body, a, env);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await throughWeb('/api/auth/recovery/redeem', body, freshIp(), env)).status).toBe(400);
  });
});
