import { describe, expect, it } from 'vitest';
import type { GatewayEnv } from '../src/env';
import { httpEnv, testEnv, uniqueId } from './support/bindings';
import { callInternal } from './support/internal';

/** The ports a deletion job in apps/api calls. Stripe is a fake: nothing here reaches it. */

const run = (sql: string, ...values: unknown[]) => testEnv.D1.prepare(sql).bind(...values).run();
const port = (name: string) => `/internal/ports/deletion/${name}`;

function fakeStripe(replies: Record<string, unknown>) {
  const calls: string[] = [];
  const fetcher = {
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const call = `${init?.method ?? 'GET'} ${url.pathname.replace(/^\/v1/, '')}${url.search}`;
      calls.push(call);
      const reply = replies[call];
      return reply === undefined
        ? Response.json({ error: { message: 'jo@example.test has no such thing' } }, { status: 404 })
        : Response.json(reply);
    }) as typeof fetch,
  };
  const env = httpEnv({
    STRIPE_SECRET_KEY: 'sk_test_fake',
    BILLING_RETURN_URL: 'https://web.example.test/',
    STRIPE_FETCHER: fetcher,
  } as Partial<GatewayEnv>);
  return { calls, env };
}

async function organization(customer: string | null = null): Promise<string> {
  const id = uniqueId('org');
  await run(
    "INSERT INTO organizations (id, name, slug, tier, is_personal, plan, max_members, stripe_customer_id) VALUES (?1, ?1, ?1, 'pro', 0, 'business', 5, ?2)",
    id,
    customer,
  );
  return id;
}

async function order(orgId: string, status: string, sessionId: string | null, extra = { credited: null as number | null, refunded: 0 }) {
  await run("INSERT INTO wallets (id, owner_type, owner_id, balance_micro, updated_at) VALUES (?1, 'org', ?2, 0, 1) ON CONFLICT DO NOTHING", uniqueId('wal'), orgId);
  await run(
    `INSERT INTO credit_orders (id, wallet_id, org_id, user_id, provider, amount_micro, provider_session_id, status, credited_at, refunded_micro, created_at)
     VALUES (?1, (SELECT id FROM wallets WHERE owner_id = ?2), ?2, 'usr-1', 'stripe', 5000000, ?3, ?4, ?5, ?6, ?7)`,
    uniqueId('cro'),
    orgId,
    sessionId,
    status,
    extra.credited,
    extra.refunded,
    Date.now(),
  );
}

const teamNote = (orgId: string, note: unknown) => testEnv.KV_ENTRIES.getByName(`team-checkout:${orgId}`).put(JSON.stringify(note), { ttlMs: 60_000 });

async function ask(env: GatewayEnv, name: string, body: unknown) {
  const response = await callInternal(port(name), body, env);
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe('billing/check', () => {
  const session = (status: string, payment: string, extra: Record<string, unknown> = {}) => ({ status, payment_status: payment, ...extra });

  it('names the organizations with a payment on its way', async () => {
    const [paid, processing, failed, open, mismatch, refunded, credited, team, teamDone, creating, none] = await Promise.all(
      Array.from({ length: 11 }, () => organization()),
    ) as [string, string, string, string, string, string, string, string, string, string, string];
    await order(paid, 'pending', 'cs_paid');
    await order(processing, 'pending', 'cs_processing');
    await order(failed, 'pending', 'cs_failed');
    await order(open, 'pending', 'cs_open');
    await order(mismatch, 'mismatch', 'cs_x');
    await order(refunded, 'mismatch', 'cs_y', { credited: null, refunded: 5000000 });
    await order(credited, 'credited', 'cs_z', { credited: Date.now(), refunded: 0 });
    await teamNote(team, { attempt: 'a', state: 'open', sessionId: 'cs_team' });
    await teamNote(teamDone, { attempt: 'a', state: 'open', sessionId: 'cs_done' });
    await run(
      `INSERT INTO team_subscriptions (org_id, stripe_subscription_id, status, seats, event_created, created_at, updated_at)
       VALUES (?1, 'sub_done', 'canceled', 2, 1, 1, 1)`,
      teamDone,
    );
    await teamNote(creating, { attempt: 'a', state: 'creating' });
    const { env } = fakeStripe({
      'GET /checkout/sessions/cs_paid': session('complete', 'paid'),
      'GET /checkout/sessions/cs_processing': session('complete', 'unpaid', { payment_intent: 'pi_1' }),
      'GET /payment_intents/pi_1': { status: 'processing' },
      'GET /checkout/sessions/cs_failed': session('complete', 'unpaid', { payment_intent: 'pi_2' }),
      'GET /payment_intents/pi_2': { status: 'requires_payment_method' },
      'GET /checkout/sessions/cs_open': session('open', 'unpaid'),
      'GET /checkout/sessions/cs_team': session('complete', 'paid', { subscription: 'sub_new' }),
      'GET /checkout/sessions/cs_done': session('complete', 'paid', { subscription: 'sub_done' }),
    });

    const all = [paid, processing, failed, open, mismatch, refunded, credited, team, teamDone, creating, none];
    expect(await ask(env, 'billing/check', { orgIds: all })).toEqual({ status: 200, body: { pending: [paid, processing, mismatch, team, creating] } });
  });

  it('refuses rather than guess when Stripe cannot be asked, and says nothing Stripe said', async () => {
    const orgId = await organization();
    await order(orgId, 'pending', `cs_${orgId}`);
    expect((await ask(httpEnv({ STRIPE_SECRET_KEY: undefined } as Partial<GatewayEnv>), 'billing/check', { orgIds: [orgId] })).status).toBe(502);
    const failing = await ask(fakeStripe({}).env, 'billing/check', { orgIds: [orgId] });
    expect(failing.status).toBe(502);
    expect(JSON.stringify(failing.body)).not.toContain('example.test');
  });

  it('never uses a live key', async () => {
    const orgId = await organization();
    await order(orgId, 'pending', `cs_${orgId}`);
    const { env, calls } = fakeStripe({});
    const live = { ...env, STRIPE_SECRET_KEY: 'sk_live_fake' } as GatewayEnv;
    expect((await ask(live, 'billing/check', { orgIds: [orgId] })).status).toBe(502);
    expect((await ask(live, 'billing/close', { orgIds: [orgId] })).status).toBe(502);
    expect(calls).toEqual([]);
  });
});

describe('billing/close', () => {
  it('expires what is open and detaches the cards, and touches nothing else', async () => {
    const customer = `cus_${uniqueId('c')}`;
    const orgId = await organization(customer);
    await order(orgId, 'pending', 'cs_close_open');
    await order(orgId, 'pending', 'cs_close_over');
    await teamNote(orgId, { attempt: 'a', state: 'open', sessionId: 'cs_close_team' });
    const { env, calls } = fakeStripe({
      'GET /checkout/sessions/cs_close_open': { status: 'open' },
      'GET /checkout/sessions/cs_close_over': { status: 'expired' },
      'GET /checkout/sessions/cs_close_team': { status: 'open' },
      'POST /checkout/sessions/cs_close_open/expire': {},
      'POST /checkout/sessions/cs_close_team/expire': {},
      [`GET /payment_methods?customer=${customer}&limit=100`]: { data: [{ id: 'pm_1' }, { id: 'pm_2' }], has_more: false },
      'POST /payment_methods/pm_1/detach': {},
      'POST /payment_methods/pm_2/detach': {},
    });

    expect(await ask(env, 'billing/close', { orgIds: [orgId] })).toEqual({ status: 200, body: { sessionsExpired: 2, cardsDetached: 2 } });
    expect(calls.filter((call) => call.startsWith('POST')).sort()).toEqual([
      'POST /checkout/sessions/cs_close_open/expire',
      'POST /checkout/sessions/cs_close_team/expire',
      'POST /payment_methods/pm_1/detach',
      'POST /payment_methods/pm_2/detach',
    ]);
  });

  it('has nothing to ask Stripe for an organization that never paid', async () => {
    const orgId = await organization();
    const env = httpEnv({ STRIPE_SECRET_KEY: undefined } as Partial<GatewayEnv>);
    expect(await ask(env, 'billing/close', { orgIds: [orgId] })).toEqual({ status: 200, body: { sessionsExpired: 0, cardsDetached: 0 } });
    expect(await ask(env, 'billing/check', { orgIds: [orgId] })).toEqual({ status: 200, body: { pending: [] } });
  });
});

describe('sockets, flows and the marker', () => {
  it('closes the sockets of people and chats, again and again', async () => {
    const env = httpEnv();
    const body = { userIds: [uniqueId('usr')], chatIds: [uniqueId('chat')] };
    for (let i = 0; i < 2; i += 1) expect(await ask(env, 'sockets', body)).toEqual({ status: 200, body: { closed: true } });
  });

  it('forgets what a flow held, and counts an unknown one', async () => {
    const env = httpEnv();
    const flowId = uniqueId('flow');
    const flow = testEnv.SWARM_FLOWS.getByName(flowId);
    await flow.enqueue({ flowId, repoId: 'repo-1', tasks: [{ taskId: 't1', queue: 'sandbox-exec', input: { command: ['secret'] }, dependsOn: [] }] } as never);
    await flow.appendProgress('{"line":"secret"}', 10);
    expect(await ask(env, 'flows', { flowIds: [flowId, uniqueId('flow')] })).toEqual({ status: 200, body: { purged: 2 } });
    expect(await flow.readProgress(10)).toEqual([]);
    expect(await flow.status('t1')).toBeUndefined();
    expect((await ask(env, 'flows', { flowIds: [flowId] })).status).toBe(200);
  });

  it('writes the marker with ids and a time, and nothing else', async () => {
    const env = httpEnv();
    const jobId = uniqueId('job');
    const body = { jobId, subjectType: 'user', subjectId: 'usr-1', email: 'jo@example.test' };
    expect(await ask(env, 'marker', body)).toEqual({ status: 200, body: { written: true } });
    const stored = (await (await testEnv.R2.get(`deletions/${jobId}.json`))!.json()) as Record<string, unknown>;
    expect(Object.keys(stored).sort()).toEqual(['finishedAt', 'jobId', 'subjectId', 'subjectType']);
    expect(Math.abs((stored['finishedAt'] as number) - Date.now())).toBeLessThan(30_000);
  });

  it.each([
    ['billing/check', {}],
    ['billing/close', { orgIds: 'org-1' }],
    ['billing/check', { orgIds: Array.from({ length: 101 }, (_, i) => `org-${i}`) }],
    ['sockets', { userIds: ['a b'], chatIds: [] }],
    ['sockets', { userIds: [] }],
    ['flows', { flowIds: [1] }],
    ['marker', { jobId: 'a/b', subjectType: 'user', subjectId: 'usr-1' }],
    ['marker', { jobId: 'job-1', subjectType: 'repository', subjectId: 'r' }],
  ])('%s refuses %o', async (name, body) => {
    expect((await ask(httpEnv(), name, body)).status).toBe(400);
  });
});
