import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import type { AppEnv } from '../src/app-env';
import { billingAccount } from '../src/billing/credit-routes';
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
  const calls: { path: string; params: URLSearchParams; headers: Headers }[] = [];
  const fetcher = {
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const path = url.pathname.replace(/^\/v1/, '');
      calls.push({
        path,
        params: new URLSearchParams(typeof init?.body === 'string' ? init.body : url.search),
        headers: new Headers(init?.headers),
      });
      if (path.startsWith('/subscriptions/')) return Response.json({ items: { data: [{ id: 'si_1', quantity: 2 }] } });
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
      // Which cap stopped them is theirs to read (see below).
      if (reply.path === '/api/billing/caps' && reply.status === 200) continue;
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

async function giveTeam(orgId: string, subscriptionId: string, status = 'active') {
  await testEnv.D1.batch([
    testEnv.D1.prepare(
      `INSERT INTO team_subscriptions (org_id, stripe_customer_id, stripe_subscription_id, status, seats, event_created, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, 2, 1, 1, 1)`,
    ).bind(orgId, `cus_${orgId}`, subscriptionId, status),
    testEnv.D1.prepare('UPDATE organizations SET stripe_customer_id = ?1 WHERE id = ?2').bind(`cus_${orgId}`, orgId),
  ]);
}

describe('Team checkout, seats and the portal for another organization', () => {
  it('starts a Team for B, carrying B’s id in the metadata and returning to B’s billing page', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const person = await registerAccount(env);
    const b = await organizationWith(person, 'admin');
    await testEnv.D1.prepare('UPDATE organizations SET stripe_customer_id = ?1 WHERE id = ?2').bind(`cus_${b}`, b).run();

    expect((await send(env, person, 'POST', `/api/billing/team?org=${b}`, { seats: 3 })).status).toBe(201);

    const { params, headers } = stripe.calls[0]!;
    expect(params.get('customer')).toBe(`cus_${b}`);
    expect(params.get('client_reference_id')).toBe(b);
    expect(params.get('metadata[orgId]')).toBe(b);
    expect(params.get('subscription_data[metadata][orgId]')).toBe(b);
    expect(params.get('success_url')).toBe(`https://web.example.test/settings/billing?billing=team&org=${b}`);
    expect(params.get('cancel_url')).toBe(`https://web.example.test/settings/billing?billing=cancelled&org=${b}`);
    expect(headers.get('idempotency-key')).toMatch(new RegExp(`^team-checkout:${b}:\\d+$`));
    const expiresIn = Number(params.get('expires_at')) - Math.floor(Date.now() / 1000);
    expect(expiresIn).toBeGreaterThan(30 * 60);
    expect(expiresIn).toBeLessThan(65 * 60);
  });

  it('refuses a second Team checkout while one is open, so two admins cannot both buy one', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const first = await registerAccount(env);
    const second = await registerAccount(env);
    const b = await organizationWith(first, 'owner');
    await testEnv.D1.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'admin')").bind(b, second.userId).run();

    const both = await Promise.all([first, second].map((person) => send(env, person, 'POST', `/api/billing/team?org=${b}`, { seats: 2 })));
    expect(both.map((response) => response.status).sort()).toEqual([201, 409]);
    expect((await send(env, first, 'POST', `/api/billing/team?org=${b}`, { seats: 2 })).status).toBe(409);
    expect(stripe.calls).toHaveLength(1);
  });

  it('lets a Team checkout be tried again when Stripe did not open one', async () => {
    let fail = true;
    const fetcher = {
      fetch: (async () => {
        if (fail) return Response.json({ error: { message: 'no' } }, { status: 500 });
        return Response.json({ id: 'cs_test_retry', url: 'https://checkout.stripe.test/pay' });
      }) as typeof fetch,
    };
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: fetcher });
    const person = await registerAccount(env);
    const b = await organizationWith(person, 'owner');
    expect((await send(env, person, 'POST', `/api/billing/team?org=${b}`, { seats: 2 })).status).not.toBe(201);
    fail = false;
    expect((await send(env, person, 'POST', `/api/billing/team?org=${b}`, { seats: 2 })).status).toBe(201);
  });

  it('changes B’s seats and opens B’s customer portal', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const person = await registerAccount(env);
    const b = await organizationWith(person, 'admin');
    await giveTeam(b, `sub_${b}`);

    expect((await send(env, person, 'POST', `/api/billing/seats?org=${b}`, { seats: 5 })).status).toBe(200);
    expect(stripe.calls.map((call) => call.path)).toEqual([`/subscriptions/sub_${b}`, `/subscriptions/sub_${b}`]);
    expect(stripe.calls[1]!.params.get('items[0][quantity]')).toBe('5');

    expect((await send(env, person, 'POST', `/api/billing/portal?org=${b}`, {})).status).toBe(201);
    expect(stripe.calls[2]!.params.get('customer')).toBe(`cus_${b}`);
    expect(stripe.calls[2]!.params.get('return_url')).toBe(`https://web.example.test/settings/billing?org=${b}`);
  });

  it('refuses fewer seats than the organization has people', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const person = await registerAccount(env);
    const other = await registerAccount(env);
    const b = await organizationWith(person, 'owner');
    await testEnv.D1.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'member')").bind(b, other.userId).run();
    await giveTeam(b, `sub_${b}`);

    const refused = await send(env, person, 'POST', `/api/billing/seats?org=${b}`, { seats: 1 });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('2 people');
    expect(stripe.calls).toHaveLength(0);
    expect((await send(env, person, 'POST', `/api/billing/seats?org=${b}`, { seats: 2 })).status).toBe(200);
  });

  it('keeps the first Team and logs an error when a second subscription is paid', async () => {
    const env = httpEnv(STRIPE_ON);
    const person = await registerAccount(env);
    const b = await organizationWith(person, 'owner');
    await giveTeam(b, `sub_first_${b}`);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const session = { id: 'cs_2', subscription: 'sub_second', payment_status: 'paid', client_reference_id: b, metadata: { kind: 'team', orgId: b, seats: '2' } };
    await deliver(env, { id: uniqueId('evt'), type: 'checkout.session.completed', data: { object: session } });
    const subscription = { id: 'sub_second', status: 'active', customer: 'cus_x', metadata: { kind: 'team', orgId: b }, items: { data: [{ id: 'si_2', quantity: 2 }] } };
    await deliver(env, { id: uniqueId('evt'), type: 'customer.subscription.created', data: { object: subscription } });

    expect(await testEnv.D1.prepare('SELECT stripe_subscription_id FROM team_subscriptions WHERE org_id = ?1').bind(b).first()).toEqual({
      stripe_subscription_id: `sub_first_${b}`,
    });
    const logged = errors.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('usage_credits.second_team_subscription'));
    expect(logged).toHaveLength(2);
    expect(logged[0]).toContain('sub_second');
    errors.mockRestore();
  });
});

describe('the role a session billing request acts with', () => {
  it('is read from the membership on every request, not from the session', async () => {
    const env = httpEnv();
    const person = await registerAccount(env);
    expect((await send(env, person, 'PUT', '/api/billing/caps', { monthlyLimitMicro: 1_000_000 })).status).toBe(200);
    await testEnv.D1.prepare("UPDATE organization_members SET role = 'member' WHERE organization_id = ?1").bind(person.orgId).run();
    expect((await send(env, person, 'PUT', '/api/billing/caps', { monthlyLimitMicro: 2_000_000 })).status).toBe(403);
    await testEnv.D1.prepare('DELETE FROM organization_members WHERE organization_id = ?1').bind(person.orgId).run();
    expect((await send(env, person, 'POST', '/api/billing/portal', {})).status).toBe(403);
  });

  it('replaces the principal’s role along with its organization', async () => {
    const person = await registerAccount(httpEnv());
    const b = await organizationWith(person, 'admin');
    const probe = new Hono<AppEnv>();
    probe.use('*', async (c, next) => {
      c.set('principal', { orgId: person.orgId, userId: person.userId, role: 'owner', via: 'session' });
      await next();
    });
    probe.get('/', billingAccount, (c) => c.json(c.get('principal')));
    expect(await (await probe.request(`/?org=${b}`, {}, httpEnv())).json()).toMatchObject({ orgId: b, role: 'member' });
  });

  it('lets a member of B read the caps that block them, and nothing else of B’s money', async () => {
    const env = httpEnv();
    const person = await registerAccount(env);
    const other = await registerAccount(env);
    const b = await organizationWith(person, 'member');
    const store = createUsageCreditsStore(testEnv.D1);
    const wallet = await store.ensureWallet('org', b);
    await store.setCap(wallet.id, { userId: person.userId, repoId: null }, 1_000_000);
    await store.setCap(wallet.id, { userId: other.userId, repoId: null }, 2_000_000);
    await store.setCap(wallet.id, { userId: null, repoId: 'repo-1' }, 3_000_000);
    await store.setCap(wallet.id, { userId: null, repoId: null }, 4_000_000);

    const read = async (query = '') => {
      const response = await send(env, person, 'GET', `/api/billing/caps?org=${b}${query}`);
      expect(response.status).toBe(200);
      return ((await response.json()) as { caps: { monthlyLimitMicro: number }[] }).caps.map((cap) => cap.monthlyLimitMicro).sort();
    };
    expect(await read()).toEqual([1_000_000, 3_000_000]);
    expect(await read('&repo=repo-2')).toEqual([1_000_000]);
    // The organization's own cap is named only once it is what blocks them.
    await store.setCap(wallet.id, { userId: null, repoId: null }, 0);
    expect(await read()).toEqual([0, 1_000_000, 3_000_000]);
    expect((await send(env, person, 'GET', `/api/billing/status?org=${b}`)).status).toBe(403);
  });
});
