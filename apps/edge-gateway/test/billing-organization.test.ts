import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { computeStripeSignature } from '../src/billing/stripe';
import { createUsageCreditsStore } from '../src/billing/usage-credits';
import { httpEnv, testEnv, TEST_SECRETS, uniqueId } from './support/bindings';
import { mintKey, bearer, registerAccount, type Account } from './support/auth';

/**
 * Billing for an organization other than the one a session is for, named with `?org=`. The gateway reads the
 * signed-in person's role in that organization from the database. No request leaves the test Worker.
 */

function fakeStripe() {
  const calls: { path: string; params: URLSearchParams }[] = [];
  const fetcher = {
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      calls.push({ path: url.pathname.replace(/^\/v1/, ''), params: new URLSearchParams(typeof init?.body === 'string' ? init.body : url.search) });
      return Response.json({ id: `cs_test_${crypto.randomUUID()}`, url: 'https://checkout.stripe.test/pay' });
    }) as typeof fetch,
  };
  return { calls, fetcher };
}

const STRIPE_ON = { STRIPE_SECRET_KEY: 'sk_test_fake', BILLING_RETURN_URL: 'https://web.example.test/' };

function send(env: GatewayEnv, account: Account, method: string, path: string, body?: unknown): Promise<Response> {
  const init = { method, headers: { 'content-type': 'application/json', cookie: account.cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
  return Promise.resolve(app.request(path, init, env));
}

async function deliver(env: GatewayEnv, event: Record<string, unknown>): Promise<Response> {
  const payload = JSON.stringify({ livemode: false, created: Math.floor(Date.now() / 1000), ...event });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await computeStripeSignature(TEST_SECRETS.STRIPE_WEBHOOK_SECRET, timestamp, payload);
  return app.request('/api/webhooks/stripe', { method: 'POST', headers: { 'stripe-signature': `t=${timestamp},v1=${signature}` }, body: payload }, env);
}

/** A business organization that is nobody's session organization, with `account` in it under `role`. */
async function organizationWith(account: Account, role: 'owner' | 'admin' | 'member'): Promise<string> {
  const orgId = `org-${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  await testEnv.D1.batch([
    testEnv.D1.prepare(
      `INSERT INTO organizations (id, name, slug, tier, is_personal, plan, max_members, subscription_status, has_used_pro_trial)
       VALUES (?1, ?1, ?1, 'pro', 0, 'business', 50, 'none', 0)`,
    ).bind(orgId),
    testEnv.D1.prepare('INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, ?3)').bind(orgId, account.userId, role),
  ]);
  return orgId;
}

async function balanceOf(orgId: string): Promise<number> {
  return (await createUsageCreditsStore(testEnv.D1).findWallet('org', orgId))?.balanceMicro ?? 0;
}

/** Starts a top-up of the named organization and returns the event Stripe would send when it is paid. */
async function topUp(env: GatewayEnv, stripe: ReturnType<typeof fakeStripe>, account: Account, orgId: string, amountUsd: number) {
  const response = await send(env, account, 'POST', `/api/billing/topup?org=${orgId}`, { amountUsd });
  expect(response.status).toBe(201);
  const started = (await response.json()) as { sessionId: string; orderId: string };
  const object = {
    id: started.sessionId,
    payment_status: 'paid',
    amount_total: amountUsd * 100,
    currency: 'usd',
    payment_intent: `pi_${crypto.randomUUID()}`,
    customer: `cus_${orgId}`,
    client_reference_id: started.orderId,
    metadata: { kind: 'usage_credits_topup', orderId: started.orderId, orgId },
  };
  return { started, call: stripe.calls[stripe.calls.length - 1]!, event: { id: uniqueId('evt'), type: 'checkout.session.completed', data: { object } } };
}

const EVERY_ROUTE: readonly [method: string, path: string, body?: unknown][] = [
  ['GET', '/api/billing/status'],
  ['GET', '/api/billing/ledger'],
  ['GET', '/api/billing/usage'],
  ['GET', '/api/billing/caps'],
  ['PUT', '/api/billing/caps', { monthlyLimitMicro: 1_000_000 }],
  ['POST', '/api/billing/topup', { amountUsd: 20 }],
  ['POST', '/api/billing/team', { seats: 2 }],
  ['POST', '/api/billing/seats', { seats: 2 }],
  ['POST', '/api/billing/portal', {}],
];

async function answers(env: GatewayEnv, account: Account, orgId: string) {
  const replies = [];
  for (const [method, path, body] of EVERY_ROUTE) {
    const response = await send(env, account, method, `${path}?org=${encodeURIComponent(orgId)}`, body);
    replies.push({ path, status: response.status, body: await response.json() });
  }
  return replies;
}

describe('billing for another organization', () => {
  it('lets an admin of B top up B: the order, the Stripe metadata and the credit name B, and A’s balance does not move', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const person = await registerAccount(env);
    const b = await organizationWith(person, 'admin');

    const { started, call, event } = await topUp(env, stripe, person, b, 20);
    expect(await testEnv.D1.prepare('SELECT org_id, user_id FROM credit_orders WHERE id = ?1').bind(started.orderId).first()).toEqual({ org_id: b, user_id: person.userId });
    expect(call.params.get('metadata[orgId]')).toBe(b);
    expect(call.params.get('payment_intent_data[metadata][orgId]')).toBe(b);
    expect(call.params.get('success_url')).toBe(`https://web.example.test/settings/billing?billing=topup&org=${b}`);

    expect((await deliver(env, event)).status).toBe(200);
    expect(await balanceOf(b)).toBe(20_000_000);
    expect(await balanceOf(person.orgId)).toBe(0);

    const read = await send(env, person, 'GET', `/api/billing/status?org=${b}`);
    expect(await read.json()).toMatchObject({ orgId: b, usageCredits: { balanceMicro: 20_000_000 } });
    const ledger = (await (await send(env, person, 'GET', `/api/billing/ledger?org=${b}`)).json()) as { entries: unknown[] };
    expect(ledger.entries).toHaveLength(1);
  });

  it('lets an admin set a cap for a member of B', async () => {
    const env = httpEnv();
    const owner = await registerAccount(env);
    const member = await registerAccount(env);
    const b = await organizationWith(owner, 'owner');
    await testEnv.D1.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'member')").bind(b, member.userId).run();
    const set = await send(env, owner, 'PUT', `/api/billing/caps?org=${b}`, { userId: member.userId, monthlyLimitMicro: 5_000_000 });
    expect(set.status).toBe(200);
  });

  it('tells a member of B to ask an owner or admin, and refuses them every route', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const person = await registerAccount(env);
    const b = await organizationWith(person, 'member');
    for (const reply of await answers(env, person, b)) {
      expect(reply).toMatchObject({ status: 403, body: { error: { code: 'FORBIDDEN', message: 'ask an owner or admin of the organization' } } });
    }
    expect(stripe.calls).toHaveLength(0);
    expect(await createUsageCreditsStore(testEnv.D1).findWallet('org', b)).toBeUndefined();
  });

  it('answers a former member and a stranger as it answers for an organization that does not exist', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const former = await registerAccount(env);
    const stranger = await registerAccount(env);
    const b = await organizationWith(former, 'admin');
    await testEnv.D1.prepare('DELETE FROM organization_members WHERE organization_id = ?1 AND user_id = ?2').bind(b, former.userId).run();

    const missing = await answers(env, stranger, 'org-doesnotexist');
    expect(missing.map((reply) => reply.status)).toEqual(missing.map(() => 404));
    expect(await answers(env, stranger, b)).toEqual(missing);
    expect(await answers(env, former, b)).toEqual(missing);
    expect(stripe.calls).toHaveLength(0);
    expect(await createUsageCreditsStore(testEnv.D1).findWallet('org', b)).toBeUndefined();
  });

  it('does not let an API key, which belongs to one organization, name another', async () => {
    const env = httpEnv();
    const person = await registerAccount(env);
    const b = await organizationWith(person, 'owner');
    const key = await mintKey(env, person);
    const response = await app.request(`/api/billing/status?org=${b}`, { headers: bearer(key.key) }, env);
    expect(response.status).toBe(404);
  });

  it('a replayed or altered webhook cannot credit another organization', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const person = await registerAccount(env);
    const b = await organizationWith(person, 'owner');
    const c = await organizationWith(person, 'owner');
    const forB = await topUp(env, stripe, person, b, 20);
    const forC = await topUp(env, stripe, person, c, 50);

    // B's payment, altered to name C, or C's pending order. Each delivery has a new event id, so none is skipped as seen.
    const object = forB.event.data.object;
    const altered = [
      { ...object, metadata: { ...object.metadata, orgId: c } },
      { ...object, metadata: { ...object.metadata, orderId: forC.started.orderId, orgId: c } },
      { ...object, client_reference_id: forC.started.orderId, metadata: { ...object.metadata, orderId: forC.started.orderId, orgId: c } },
    ];
    for (const change of altered) await deliver(env, { ...forB.event, id: uniqueId('evt'), data: { object: change } });
    expect(await balanceOf(c)).toBe(0);
    expect(await balanceOf(b)).toBe(0);

    // The untouched payment, delivered and then replayed, credits B once.
    const fresh = await topUp(env, stripe, person, b, 20);
    await deliver(env, fresh.event);
    await deliver(env, fresh.event);
    await deliver(env, { ...fresh.event, id: uniqueId('evt') });
    expect(await balanceOf(b)).toBe(20_000_000);
    expect(await balanceOf(c)).toBe(0);
    expect(await balanceOf(person.orgId)).toBe(0);
  });
});
