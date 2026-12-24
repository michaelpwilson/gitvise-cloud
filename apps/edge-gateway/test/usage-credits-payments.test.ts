import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { computeStripeSignature } from '../src/billing/stripe';
import { createUsageCreditsStore } from '../src/billing/usage-credits';
import { expireTeamGrace } from '../src/billing/credit-events';
import { TEAM_GRACE_MS } from '@galelight/usage-credits';
import { httpEnv, testEnv, TEST_SECRETS, uniqueId } from './support/bindings';
import { addMember, registerAccount, type Account } from './support/auth';

/**
 * Top-ups and Teams against a faked Stripe. No request leaves the test Worker: `STRIPE_FETCHER` stands in for
 * api.stripe.com, and webhook events are signed here with the test signing secret.
 */

interface StripeCall {
  readonly method: string;
  readonly path: string;
  readonly params: URLSearchParams;
  readonly headers: Headers;
}

function fakeStripe(replies: Record<string, (call: StripeCall) => unknown> = {}) {
  const calls: StripeCall[] = [];
  let sessions = 0;
  const fetcher = {
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const call: StripeCall = {
        method: init?.method ?? 'GET',
        path: url.pathname.replace(/^\/v1/, ''),
        params: new URLSearchParams(typeof init?.body === 'string' ? init.body : url.search),
        headers: new Headers(init?.headers),
      };
      calls.push(call);
      const reply = replies[`${call.method} ${call.path}`];
      if (reply !== undefined) return Response.json(reply(call));
      if (call.method === 'POST' && call.path === '/checkout/sessions') {
        sessions += 1;
        return Response.json({ id: `cs_test_${sessions}_${crypto.randomUUID()}`, url: 'https://checkout.stripe.test/pay' });
      }
      return Response.json({ error: { message: 'no such route in the fake' } }, { status: 404 });
    }) as typeof fetch,
  };
  return { calls, fetcher };
}

const STRIPE_ON = { STRIPE_SECRET_KEY: 'sk_test_fake', BILLING_RETURN_URL: 'https://web.example.test/' };

function post(env: GatewayEnv, account: Account, path: string, body: unknown): Promise<Response> {
  return Promise.resolve(
    app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', cookie: account.cookie }, body: JSON.stringify(body) }, env),
  );
}

async function deliver(env: GatewayEnv, event: Record<string, unknown>): Promise<Response> {
  const payload = JSON.stringify({ livemode: false, created: Math.floor(Date.now() / 1000), ...event });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await computeStripeSignature(TEST_SECRETS.STRIPE_WEBHOOK_SECRET, timestamp, payload);
  return app.request('/api/webhooks/stripe', { method: 'POST', headers: { 'stripe-signature': `t=${timestamp},v1=${signature}` }, body: payload }, env);
}

async function status(env: GatewayEnv, account: Account) {
  const response = await app.request('/api/billing/status', { headers: { cookie: account.cookie } }, env);
  expect(response.status).toBe(200);
  return (await response.json()) as {
    seats: number;
    samlSso: boolean;
    usageCredits: { balanceMicro: number; availableMicro: number; frozen: boolean; hasPaidDeposit: boolean };
    team: { active: boolean; status: string; seats: number; currentPeriodEnd: number | null; cancelAtPeriodEnd: boolean; graceEndsAt: number | null };
  };
}

/** Starts a top-up and returns the event Stripe would send when it is paid. */
async function paidTopUp(env: GatewayEnv, stripe: ReturnType<typeof fakeStripe>, account: Account, amountUsd: number) {
  const response = await post(env, account, '/api/billing/topup', { amountUsd });
  expect(response.status).toBe(201);
  const started = (await response.json()) as { sessionId: string; orderId: string; amountMicro: number; url: string };
  const paymentIntent = `pi_${crypto.randomUUID()}`;
  const event = {
    id: uniqueId('evt'),
    type: 'checkout.session.completed',
    data: {
      object: {
        id: started.sessionId,
        mode: 'payment',
        payment_status: 'paid',
        amount_total: amountUsd * 100,
        currency: 'usd',
        payment_intent: paymentIntent,
        customer: `cus_${account.orgId}`,
        client_reference_id: started.orderId,
        metadata: { kind: 'usage_credits_topup', orderId: started.orderId, orgId: account.orgId },
      },
    },
  };
  return { started, event, paymentIntent, call: stripe.calls[stripe.calls.length - 1] as StripeCall };
}

async function asOrganization(account: Account): Promise<void> {
  await testEnv.D1.prepare('UPDATE organizations SET is_personal = 0, plan = ?2, max_members = 50 WHERE id = ?1').bind(account.orgId, 'business').run();
}

describe('Usage Credits top-ups', () => {
  it('answers "billing is not configured" when the Stripe key or the webhook secret is absent', async () => {
    const env = httpEnv();
    const owner = await registerAccount(env);
    for (const [path, body] of [['/api/billing/topup', { amountUsd: 20 }], ['/api/billing/team', { seats: 2 }], ['/api/billing/seats', { seats: 2 }], ['/api/billing/portal', {}]] as const) {
      const response = await post(env, owner, path, body);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: { code: 'UNCONFIGURED', message: 'billing is not configured' } });
    }
    const webhook = await deliver({ ...env, STRIPE_WEBHOOK_SECRET: undefined } as unknown as GatewayEnv, { id: 'evt_x', type: 'charge.refunded', data: { object: {} } });
    expect(webhook.status).toBe(503);
    expect(((await webhook.json()) as { error: { message: string } }).error.message).toBe('billing is not configured');
  });

  it('refuses a live Stripe key and a live-mode event unless the deployment says it takes real money', async () => {
    const stripe = fakeStripe();
    const owner = await registerAccount(httpEnv());
    for (const key of ['sk_live_abc', 'rk_live_abc', 'something-else']) {
      const env = httpEnv({ ...STRIPE_ON, STRIPE_SECRET_KEY: key, STRIPE_FETCHER: stripe.fetcher });
      const response = await post(env, owner, '/api/billing/topup', { amountUsd: 20 });
      expect(response.status).toBe(503);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe('LIVE_MODE_REFUSED');
    }
    expect(stripe.calls).toHaveLength(0);
    const allowed = httpEnv({ ...STRIPE_ON, STRIPE_SECRET_KEY: 'sk_live_abc', STRIPE_LIVE_MODE_ALLOWED: 'true', STRIPE_FETCHER: stripe.fetcher });
    expect((await post(allowed, owner, '/api/billing/topup', { amountUsd: 20 })).status).toBe(201);

    const live = await deliver(httpEnv(), { id: uniqueId('evt'), type: 'charge.refunded', livemode: true, data: { object: {} } });
    expect(live.status).toBe(400);
    expect(((await live.json()) as { error: { code: string } }).error.code).toBe('LIVE_MODE_REFUSED');
  });

  it('asks Stripe for exactly the chosen amount, with no surcharge line, for the caller’s own organization', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const owner = await registerAccount(env);
    const { started, call } = await paidTopUp(env, stripe, owner, 20);

    expect(started.amountMicro).toBe(20_000_000);
    expect(call.path).toBe('/checkout/sessions');
    expect(call.headers.get('authorization')).toBe('Bearer sk_test_fake');
    expect(call.headers.get('idempotency-key')).toBe(`topup:${started.orderId}`);
    expect(call.params.get('mode')).toBe('payment');
    expect(call.params.get('line_items[0][price_data][currency]')).toBe('usd');
    expect(call.params.get('line_items[0][price_data][unit_amount]')).toBe('2000');
    expect(call.params.get('line_items[0][price_data][product_data][name]')).toBe('Galelight Usage Credits');
    // Dollars only: Stripe must not offer the customer’s own currency at its own rate.
    expect(call.params.get('adaptive_pricing[enabled]')).toBe('false');
    expect(call.params.get('line_items[0][quantity]')).toBe('1');
    expect([...call.params.keys()].filter((key) => key.startsWith('line_items[1]'))).toEqual([]);
    expect(call.params.get('client_reference_id')).toBe(started.orderId);
    expect(call.params.get('metadata[orgId]')).toBe(owner.orgId);
    expect(call.params.get('success_url')).toBe('https://web.example.test/settings/billing?billing=topup');
    // Starting a checkout credits nothing.
    expect((await status(env, owner)).usageCredits.balanceMicro).toBe(0);
  });

  it.each([4, 4.99, 0, 20.5, 1001, '20', null])('refuses a top-up of %p before Stripe is called', async (amountUsd) => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const owner = await registerAccount(env);
    expect((await post(env, owner, '/api/billing/topup', { amountUsd })).status).toBe(400);
    expect(stripe.calls).toHaveLength(0);
  });

  it('lets an owner or an admin buy, and refuses a member', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const owner = await registerAccount(env);
    const member = await addMember(env, owner);
    expect((await post(env, member, '/api/billing/topup', { amountUsd: 5 })).status).toBe(403);
    expect((await post(env, member, '/api/billing/team', { seats: 2 })).status).toBe(403);
    expect((await post(env, member, '/api/billing/portal', {})).status).toBe(403);
    expect(stripe.calls).toHaveLength(0);

    // An admin is one by their membership of the organization.
    await testEnv.D1.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'admin')")
      .bind(member.orgId, member.userId)
      .run();
    expect((await post(env, member, '/api/billing/topup', { amountUsd: 5 })).status).toBe(201);
  });

  it('credits $20 as 20_000_000 once, however often the paid event or a second event for the session arrives', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const owner = await registerAccount(env);
    const { event } = await paidTopUp(env, stripe, owner, 20);

    const replies = [];
    for (let i = 0; i < 5; i += 1) replies.push(await (await deliver(env, event)).json());
    expect(replies[0]).toEqual({ received: true, handled: true });
    expect(replies.slice(1)).toEqual(Array(4).fill({ received: true, duplicate: true }));
    // A different event id for the same session and payment (Stripe can send two) credits nothing more.
    expect((await deliver(env, { ...event, id: uniqueId('evt'), type: 'checkout.session.async_payment_succeeded' })).status).toBe(200);

    const now = await status(env, owner);
    expect(now.usageCredits).toMatchObject({ balanceMicro: 20_000_000, availableMicro: 20_000_000, hasPaidDeposit: true });
    const store = createUsageCreditsStore(testEnv.D1);
    const wallet = await store.findWallet('org', owner.orgId);
    const ledger = await store.listLedger(wallet?.id ?? '');
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ type: 'deposit', totalMicro: 20_000_000, userId: owner.userId });
    expect(await store.findDrift()).toEqual([]);
  });

  it('credits nothing when the event’s amount, currency, session or account differs from our order', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const owner = await registerAccount(env);
    const other = await registerAccount(env);
    const tamper: ((object: Record<string, unknown>) => Record<string, unknown>)[] = [
      (object) => ({ ...object, amount_total: 100_000 }),
      (object) => ({ ...object, currency: 'gbp' }),
      (object) => ({ ...object, id: 'cs_test_someone_elses' }),
      (object) => ({ ...object, metadata: { ...(object['metadata'] as object), orgId: other.orgId } }),
      (object) => ({ ...object, metadata: { ...(object['metadata'] as object), orderId: 'ord_unknown' } }),
    ];
    for (const change of tamper) {
      const { event } = await paidTopUp(env, stripe, owner, 20);
      expect((await deliver(env, { ...event, data: { object: change(event.data.object) } })).status).toBe(200);
    }
    expect((await status(env, owner)).usageCredits.balanceMicro).toBe(0);
    expect((await status(env, other)).usageCredits.balanceMicro).toBe(0);
  });

  it('waits for the payment: an unpaid completion credits nothing, and async_payment_succeeded credits it', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const owner = await registerAccount(env);
    const { event } = await paidTopUp(env, stripe, owner, 50);
    await deliver(env, { ...event, data: { object: { ...event.data.object, payment_status: 'unpaid' } } });
    expect((await status(env, owner)).usageCredits.balanceMicro).toBe(0);
    await deliver(env, { ...event, id: uniqueId('evt'), type: 'checkout.session.async_payment_succeeded' });
    expect((await status(env, owner)).usageCredits.balanceMicro).toBe(50_000_000);
  });

  it('refuses a webhook whose signature does not cover the body it came with', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const owner = await registerAccount(env);
    const { event } = await paidTopUp(env, stripe, owner, 20);
    const payload = JSON.stringify({ livemode: false, ...event });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await computeStripeSignature(TEST_SECRETS.STRIPE_WEBHOOK_SECRET, timestamp, payload);
    const forged = payload.replace('"amount_total":2000', '"amount_total":2001');
    const response = await app.request('/api/webhooks/stripe', { method: 'POST', headers: { 'stripe-signature': `t=${timestamp},v1=${signature}` }, body: forged }, env);
    expect(response.status).toBe(400);
    expect((await status(env, owner)).usageCredits.balanceMicro).toBe(0);
  });

  it('debits a refund once per refunded amount, and never for a payment that was not a top-up', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const owner = await registerAccount(env);
    const { event, paymentIntent } = await paidTopUp(env, stripe, owner, 20);
    await deliver(env, event);
    const refund = (amount: number) => ({ id: uniqueId('evt'), type: 'charge.refunded', data: { object: { id: 'ch_1', payment_intent: paymentIntent, amount_refunded: amount, currency: 'usd' } } });

    await deliver(env, refund(500));
    await deliver(env, refund(500));
    expect((await status(env, owner)).usageCredits.balanceMicro).toBe(15_000_000);
    await deliver(env, refund(2000));
    expect((await status(env, owner)).usageCredits.balanceMicro).toBe(0);

    const seatFee = await deliver(env, { id: uniqueId('evt'), type: 'charge.refunded', data: { object: { id: 'ch_2', payment_intent: 'pi_seat_fee', amount_refunded: 1500, currency: 'usd' } } });
    expect(seatFee.status).toBe(200);
    expect((await status(env, owner)).usageCredits.balanceMicro).toBe(0);
    expect(await createUsageCreditsStore(testEnv.D1).findDrift()).toEqual([]);
  });

  it('a dispute takes the amount back and pauses paid work; winning it returns both', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const owner = await registerAccount(env);
    const { event, paymentIntent } = await paidTopUp(env, stripe, owner, 20);
    await deliver(env, event);
    const dispute = (type: string, statusText: string) => ({ id: uniqueId('evt'), type, data: { object: { id: 'dp_1', payment_intent: paymentIntent, amount: 2000, status: statusText } } });

    await deliver(env, dispute('charge.dispute.created', 'needs_response'));
    await deliver(env, dispute('charge.dispute.created', 'needs_response'));
    expect((await status(env, owner)).usageCredits).toMatchObject({ balanceMicro: 0, frozen: true });

    await deliver(env, dispute('charge.dispute.closed', 'won'));
    await deliver(env, dispute('charge.dispute.closed', 'won'));
    expect((await status(env, owner)).usageCredits).toMatchObject({ balanceMicro: 20_000_000, frozen: false });
  });

  it('a lost dispute keeps the debit and lifts the pause', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const owner = await registerAccount(env);
    const { event, paymentIntent } = await paidTopUp(env, stripe, owner, 20);
    await deliver(env, event);
    const object = { id: 'dp_2', payment_intent: paymentIntent, amount: 2000 };
    await deliver(env, { id: uniqueId('evt'), type: 'charge.dispute.created', data: { object: { ...object, status: 'needs_response' } } });
    await deliver(env, { id: uniqueId('evt'), type: 'charge.dispute.closed', data: { object: { ...object, status: 'lost' } } });
    expect((await status(env, owner)).usageCredits).toMatchObject({ balanceMicro: 0, frozen: false });
  });
});

describe('Teams', () => {
  const subscription = (orgId: string, id: string, statusText: string, seats: number, created: number, type = 'customer.subscription.updated') => ({
    id: uniqueId('evt'),
    type,
    created,
    data: {
      object: {
        id,
        status: statusText,
        customer: `cus_${orgId}`,
        cancel_at_period_end: false,
        metadata: { kind: 'team', orgId },
        items: { data: [{ id: 'si_1', quantity: seats, current_period_end: 1_800_000_000 }] },
      },
    },
  });

  it('opens a subscription checkout at $15 a seat a month with the seat count as its quantity', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const owner = await registerAccount(env);
    await asOrganization(owner);
    const response = await post(env, owner, '/api/billing/team', { seats: 4 });
    expect(response.status).toBe(201);
    const call = stripe.calls[0] as StripeCall;
    expect(call.params.get('mode')).toBe('subscription');
    expect(call.params.get('line_items[0][quantity]')).toBe('4');
    expect(call.params.get('line_items[0][price_data][unit_amount]')).toBe('1500');
    expect(call.params.get('line_items[0][price_data][currency]')).toBe('usd');
    expect(call.params.get('line_items[0][price_data][recurring][interval]')).toBe('month');
    expect(call.params.get('adaptive_pricing[enabled]')).toBe('false');
    expect(call.params.get('subscription_data[metadata][orgId]')).toBe(owner.orgId);
    expect(call.params.get('subscription_data[metadata][kind]')).toBe('team');
    // A seat count is checked before Stripe is asked.
    for (const seats of [0, 1.5, 10_001, '3']) expect((await post(env, owner, '/api/billing/team', { seats })).status).toBe(400);
    expect(stripe.calls).toHaveLength(1);
  });

  it('refuses a Team for a personal account', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const owner = await registerAccount(env);
    await testEnv.D1.prepare("UPDATE organizations SET is_personal = 1, plan = 'free', max_members = 1 WHERE id = ?1").bind(owner.orgId).run();
    const response = await post(env, owner, '/api/billing/team', { seats: 2 });
    expect(response.status).toBe(409);
    expect(stripe.calls).toHaveLength(0);
  });

  it('follows the subscription: active turns SSO on with its seats, and a second checkout is refused', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const owner = await registerAccount(env);
    await asOrganization(owner);
    expect(await status(env, owner)).toMatchObject({ samlSso: false, team: { active: false, status: 'none' } });

    await deliver(env, subscription(owner.orgId, 'sub_1', 'active', 3, 100, 'customer.subscription.created'));
    expect(await status(env, owner)).toMatchObject({ samlSso: true, seats: 3, team: { active: true, status: 'active', seats: 3 } });
    const flag = await testEnv.D1.prepare('SELECT saml_sso_enabled, seats FROM organizations WHERE id = ?1').bind(owner.orgId).first();
    expect(flag).toEqual({ saml_sso_enabled: 1, seats: 3 });

    expect((await post(env, owner, '/api/billing/team', { seats: 2 })).status).toBe(409);
  });

  it('ignores an event older than the newest one applied, and one for an organization that does not exist', async () => {
    const env = httpEnv(STRIPE_ON);
    const owner = await registerAccount(env);
    await asOrganization(owner);
    await deliver(env, subscription(owner.orgId, 'sub_2', 'active', 5, 200));
    await deliver(env, subscription(owner.orgId, 'sub_2', 'incomplete', 1, 100));
    expect((await status(env, owner)).team).toMatchObject({ status: 'active', seats: 5 });

    expect((await deliver(env, subscription('org-nobody', 'sub_x', 'active', 2, 300))).status).toBe(200);
    const row = await testEnv.D1.prepare("SELECT org_id FROM team_subscriptions WHERE org_id = 'org-nobody'").first();
    expect(row).toBeNull();
  });

  it('keeps Team features for seven days after a failed payment, then turns them off; code and credits stay', async () => {
    const env = httpEnv(STRIPE_ON);
    const owner = await registerAccount(env);
    await asOrganization(owner);
    await deliver(env, subscription(owner.orgId, 'sub_3', 'active', 2, 100));
    await deliver(env, subscription(owner.orgId, 'sub_3', 'past_due', 2, 200));
    const inGrace = await status(env, owner);
    expect(inGrace).toMatchObject({ samlSso: true, team: { active: true, status: 'past_due' } });
    expect(inGrace.team.graceEndsAt).toBeGreaterThan(Date.now());

    // Seven days on: no event arrives, so the timer turns the flag off.
    expect(await expireTeamGrace(testEnv.D1, Date.now() + TEAM_GRACE_MS - 60_000)).toBe(0);
    await testEnv.D1.prepare('UPDATE team_subscriptions SET past_due_since = ?2 WHERE org_id = ?1').bind(owner.orgId, Date.now() - TEAM_GRACE_MS - 1).run();
    expect(await status(env, owner)).toMatchObject({ samlSso: false, team: { active: false, status: 'past_due' } });
    expect(await expireTeamGrace(testEnv.D1, Date.now())).toBe(1);
    expect(await testEnv.D1.prepare('SELECT saml_sso_enabled FROM organizations WHERE id = ?1').bind(owner.orgId).first()).toEqual({ saml_sso_enabled: 0 });

    // Paying again turns them back on and clears the grace clock.
    await deliver(env, subscription(owner.orgId, 'sub_3', 'active', 2, 300));
    expect(await status(env, owner)).toMatchObject({ samlSso: true, team: { active: true, graceEndsAt: null } });
  });

  it('a canceled subscription ends the Team', async () => {
    const env = httpEnv(STRIPE_ON);
    const owner = await registerAccount(env);
    await asOrganization(owner);
    await deliver(env, subscription(owner.orgId, 'sub_4', 'active', 2, 100));
    await deliver(env, subscription(owner.orgId, 'sub_4', 'active', 2, 200, 'customer.subscription.deleted'));
    expect(await status(env, owner)).toMatchObject({ samlSso: false, seats: 1, team: { active: false, status: 'canceled' } });
  });

  // Stripe says "scheduled to end" two ways: flexible billing sets `cancel_at` and leaves the flag false; classic sets both.
  describe('a Team that is scheduled to end', () => {
    const PERIOD_END = 1_800_000_000;
    const scheduled = (orgId: string, id: string, created: number, cancelAt: number | null, flag: boolean) => {
      const event = subscription(orgId, id, 'active', 2, created);
      return { ...event, data: { object: { ...event.data.object, cancel_at: cancelAt, cancel_at_period_end: flag } } };
    };
    const team = async () => {
      const env = httpEnv(STRIPE_ON);
      const owner = await registerAccount(env);
      await asOrganization(owner);
      const id = uniqueId('sub');
      await deliver(env, subscription(owner.orgId, id, 'active', 2, 100));
      return { env, owner, id };
    };

    it.each([
      ['flexible billing: cancel_at set, flag false', PERIOD_END, false],
      ['classic billing: cancel_at and the flag', PERIOD_END, true],
      ['a chosen date before the period end', PERIOD_END - 86_400, false],
      ['the flag alone', null, true],
    ])('%s: shown as ending on that date, and still a Team until then', async (_, cancelAt, flag) => {
      const { env, owner, id } = await team();
      await deliver(env, scheduled(owner.orgId, id, 200, cancelAt, flag));
      expect(await status(env, owner)).toMatchObject({
        samlSso: true,
        seats: 2,
        team: { active: true, status: 'active', cancelAtPeriodEnd: true, currentPeriodEnd: (cancelAt ?? PERIOD_END) * 1000 },
      });
    });

    it('renews again, to the period end, once the cancellation is taken back', async () => {
      const { env, owner, id } = await team();
      await deliver(env, scheduled(owner.orgId, id, 200, PERIOD_END - 86_400, false));
      await deliver(env, scheduled(owner.orgId, id, 300, null, false));
      expect((await status(env, owner)).team).toMatchObject({ active: true, cancelAtPeriodEnd: false, currentPeriodEnd: PERIOD_END * 1000 });
    });
  });

  it('changes seats in Stripe with proration, and the row follows the webhook', async () => {
    const stripe = fakeStripe({
      'GET /subscriptions/sub_5': () => ({ id: 'sub_5', items: { data: [{ id: 'si_9', quantity: 2 }] } }),
      'POST /subscriptions/sub_5': () => ({ id: 'sub_5' }),
    });
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const owner = await registerAccount(env);
    await asOrganization(owner);
    expect((await post(env, owner, '/api/billing/seats', { seats: 6 })).status).toBe(409);
    await deliver(env, subscription(owner.orgId, 'sub_5', 'active', 2, 100));

    const response = await post(env, owner, '/api/billing/seats', { seats: 6 });
    expect(response.status).toBe(200);
    const update = stripe.calls.find((call) => call.method === 'POST') as StripeCall;
    expect(update.params.get('items[0][id]')).toBe('si_9');
    expect(update.params.get('items[0][quantity]')).toBe('6');
    expect(update.params.get('proration_behavior')).toBe('create_prorations');
    // Not yet: the seat count is Stripe's to confirm.
    expect((await status(env, owner)).team.seats).toBe(2);
    await deliver(env, subscription(owner.orgId, 'sub_5', 'active', 6, 200));
    expect((await status(env, owner)).team.seats).toBe(6);
  });

  it('opens the customer portal for an organization that has a Stripe customer', async () => {
    const stripe = fakeStripe({ 'POST /billing_portal/sessions': () => ({ url: 'https://billing.stripe.test/session' }) });
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const owner = await registerAccount(env);
    await asOrganization(owner);
    expect((await post(env, owner, '/api/billing/portal', {})).status).toBe(409);
    await deliver(env, subscription(owner.orgId, 'sub_6', 'active', 2, 100));
    const response = await post(env, owner, '/api/billing/portal', {});
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ url: 'https://billing.stripe.test/session' });
    expect(stripe.calls[0]?.params.get('customer')).toBe(`cus_${owner.orgId}`);
    expect(stripe.calls[0]?.params.get('return_url')).toBe('https://web.example.test/settings/billing');
  });
});
