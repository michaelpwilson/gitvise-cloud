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

/** A Stripe that keeps its sessions, and answers a repeated idempotency key as Stripe does: the same answer, errors included. */
function fakeStripe() {
  const calls: { path: string; params: URLSearchParams; headers: Headers }[] = [];
  const sessions = new Map<string, { id: string; url: string; status: 'open' | 'complete' | 'expired'; subscription?: string }>();
  const byKey = new Map<string, { sent: string; status: number; body: unknown }>();
  const control = { failCreate: false, failExpire: false, onCreate: undefined as undefined | (() => Promise<void>) };
  const fetcher = {
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const path = url.pathname.replace(/^\/v1/, '');
      const headers = new Headers(init?.headers);
      const sent = typeof init?.body === 'string' ? init.body : url.search;
      calls.push({ path, params: new URLSearchParams(sent), headers });
      if (path.startsWith('/subscriptions/')) return Response.json({ items: { data: [{ id: 'si_1', quantity: 2 }] } });
      const one = /^\/checkout\/sessions\/([^/]+)(\/expire)?$/.exec(path);
      if (one !== null) {
        const session = sessions.get(one[1]!);
        if (session === undefined) return Response.json({ error: {} }, { status: 404 });
        if (one[2] !== undefined) {
          if (control.failExpire || session.status !== 'open') return Response.json({ error: {} }, { status: 400 });
          session.status = 'expired';
        }
        return Response.json(session);
      }
      const key = headers.get('idempotency-key');
      const known = key === null ? undefined : byKey.get(key);
      if (known !== undefined) {
        if (known.sent !== sent) return Response.json({ error: { type: 'idempotency_error' } }, { status: 400 });
        return Response.json(known.body, { status: known.status });
      }
      await control.onCreate?.();
      const id = `cs_test_${crypto.randomUUID()}`;
      const reply = control.failCreate
        ? { status: 500, body: { error: { message: 'no' } } }
        : { status: 200, body: { id, url: `https://checkout.stripe.test/pay/${id}` } };
      if (!control.failCreate) sessions.set(id, { id, url: `https://checkout.stripe.test/pay/${id}`, status: 'open' });
      if (key !== null) byKey.set(key, { sent, ...reply });
      return Response.json(reply.body, { status: reply.status });
    }) as typeof fetch,
  };
  const created = () => calls.filter((call) => call.path === '/checkout/sessions').length;
  return { calls, fetcher, sessions, control, created };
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
    expect(headers.get('idempotency-key')).toMatch(new RegExp(`^team-checkout:${b}:[0-9a-f-]{36}$`));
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

    // Stripe takes a moment, so the second admin asks while the first checkout is still being made.
    stripe.control.onCreate = () => new Promise((resolve) => setTimeout(resolve, 200));
    const both = await Promise.all([first, second].map((person) => send(env, person, 'POST', `/api/billing/team?org=${b}`, { seats: 2 })));
    expect(both.map((response) => response.status).sort()).toEqual([201, 409]);
    expect(stripe.created()).toBe(1);
  });

  /** An owner of a new organization, and a way to ask for its Team checkout. */
  async function buyer() {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const person = await registerAccount(env);
    const b = await organizationWith(person, 'owner');
    const buy = async (seats: number) => {
      const response = await send(env, person, 'POST', `/api/billing/team?org=${b}`, { seats });
      return { status: response.status, body: (await response.json()) as { url?: string; sessionId?: string; error?: { message: string } } };
    };
    return { stripe, b, buy };
  }

  it('gives back the open checkout to someone who pressed Back and asks for the same thing', async () => {
    const { stripe, buy } = await buyer();
    const first = await buy(2);
    const again = await buy(2);
    expect(again).toMatchObject({ status: 201, body: { url: first.body.url, sessionId: first.body.sessionId } });
    expect(stripe.created()).toBe(1);
  });

  it('expires the open checkout before starting one for another number of seats', async () => {
    const { stripe, buy } = await buyer();
    const first = await buy(2);
    const second = await buy(3);
    expect(second.status).toBe(201);
    expect(second.body.sessionId).not.toBe(first.body.sessionId);
    expect(stripe.sessions.get(first.body.sessionId!)?.status).toBe('expired');
  });

  it('starts no other checkout while the open one cannot be expired', async () => {
    const { stripe, buy } = await buyer();
    await buy(2);
    stripe.control.failExpire = true;
    expect((await buy(3)).status).toBe(409);
    expect(stripe.created()).toBe(1);
  });

  it('starts a new checkout once the last one has expired, and none once it has been paid', async () => {
    const { stripe, buy } = await buyer();
    const first = await buy(2);
    stripe.sessions.get(first.body.sessionId!)!.status = 'expired';
    const second = await buy(2);
    expect(second.status).toBe(201);
    stripe.sessions.get(second.body.sessionId!)!.status = 'complete';
    const third = await buy(2);
    expect(third.status).toBe(409);
    expect(third.body.error?.message).toContain('the Team is being set up');
  });

  it('can be tried again at once when Stripe did not open a checkout', async () => {
    const { stripe, buy } = await buyer();
    stripe.control.failCreate = true;
    expect((await buy(2)).status).not.toBe(201);
    stripe.control.failCreate = false;
    expect((await buy(2)).status).toBe(201);
  });

  it('holds a checkout that is still being made for no more than a minute', async () => {
    const { stripe, b, buy } = await buyer();
    let heldFor = 0;
    stripe.control.onCreate = async () => {
      heldFor = await testEnv.KV_ENTRIES.getByName(`team-checkout:${b}`).remainingMs();
    };
    await buy(2);
    expect(heldFor).toBeGreaterThan(0);
    expect(heldFor).toBeLessThanOrEqual(60_000);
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

describe('what people are told about an organization’s billing', () => {
  async function setUp() {
    const env = httpEnv(STRIPE_ON);
    const owner = await registerAccount(env);
    const member = await registerAccount(env);
    const b = await organizationWith(owner, 'owner');
    await testEnv.D1.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'member')").bind(b, member.userId).run();
    const team = async () => ((await (await send(env, owner, 'GET', `/api/billing/status?org=${b}`)).json()) as { team: Record<string, unknown> }).team;
    return { env, owner, member, b, team };
  }

  it('counts the people, so seats lowered in Stripe can be shown as too few', async () => {
    const { b, team } = await setUp();
    await giveTeam(b, `sub_${b}`);
    expect(await team()).toMatchObject({ seats: 2, members: 2, secondSubscription: false });
  });

  it('records a second paid subscription as a payment exception, until Stripe says it has ended', async () => {
    const { env, b, team } = await setUp();
    await giveTeam(b, `sub_first_${b}`);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const extra = { id: `sub_extra_${b}`, status: 'active', customer: 'cus_x', metadata: { kind: 'team', orgId: b }, items: { data: [{ id: 'si_2', quantity: 3 }] } };
    for (const type of ['customer.subscription.created', 'customer.subscription.updated']) {
      await deliver(env, { id: uniqueId('evt'), type, data: { object: extra } });
    }

    const rows = await testEnv.D1.prepare("SELECT provider_session_id, amount_micro, status FROM credit_orders WHERE org_id = ?1").bind(b).all();
    expect(rows.results).toEqual([{ provider_session_id: extra.id, amount_micro: 45_000_000, status: 'mismatch' }]);
    expect(await team()).toMatchObject({ secondSubscription: true });
    expect(await balanceOf(b)).toBe(0);

    await deliver(env, { id: uniqueId('evt'), type: 'customer.subscription.deleted', data: { object: extra } });
    expect(await team()).toMatchObject({ secondSubscription: false, status: 'active' });
    expect((await testEnv.D1.prepare('SELECT COUNT(*) AS n FROM credit_orders WHERE org_id = ?1').bind(b).first<{ n: number }>())?.n).toBe(1);
    errors.mockRestore();
  });

  it('stops a removed person’s API key from changing anything', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const person = await registerAccount(env);
    const key = await mintKey(env, person);
    const put = () =>
      app.request('/api/billing/caps', { method: 'PUT', headers: { ...bearer(key.key), 'content-type': 'application/json' }, body: JSON.stringify({ monthlyLimitMicro: 1_000_000 }) }, env);
    expect((await put()).status).toBe(200);

    await testEnv.D1.prepare("UPDATE organization_members SET role = 'member' WHERE organization_id = ?1").bind(person.orgId).run();
    expect((await put()).status).toBe(403);
    await testEnv.D1.prepare('DELETE FROM organization_members WHERE organization_id = ?1').bind(person.orgId).run();
    for (const [method, path, body] of EVERY_ROUTE.filter(([method]) => method !== 'GET')) {
      const init = { method, headers: { ...bearer(key.key), 'content-type': 'application/json' }, body: JSON.stringify(body) };
      expect([path, (await app.request(path, init, env)).status]).toEqual([path, 403]);
    }
    expect(stripe.calls).toHaveLength(0);
  });

  it('shows a member the organization cap that refused them short of its limit', async () => {
    const { env, member, b } = await setUp();
    const store = createUsageCreditsStore(testEnv.D1);
    const wallet = await store.ensureWallet('org', b);
    await store.creditDeposit({ walletId: wallet.id, userId: member.userId, amountMicro: 10_000_000, idempotencyKey: `stripe:${uniqueId('pi')}` });
    await store.setCap(wallet.id, { userId: null, repoId: null }, 1_000_000);
    const read = async () =>
      ((await (await send(env, member, 'GET', `/api/billing/caps?org=${b}`)).json()) as { caps: { monthlyLimitMicro: number }[] }).caps.map((cap) => cap.monthlyLimitMicro);
    expect(await read()).toEqual([]);

    await expect(
      store.reserveBalanceHold({ walletId: wallet.id, userId: member.userId, repoId: null, estimatedMicro: 2_000_000, idempotencyKey: `hold:${uniqueId('req')}` }),
    ).rejects.toMatchObject({ code: 'SPEND_CAP_REACHED' });
    expect(await read()).toEqual([1_000_000]);
    // A refusal is not one of the notices an owner reads.
    const status = (await (await send(env, member, 'GET', `/api/billing/status?org=${b}`)).status);
    expect(status).toBe(403);
  });
});

describe('an API key, whatever organization it asks about', () => {
  it('cannot reach another organization its maker owns, so their ownership there never acts on the key’s own', async () => {
    const stripe = fakeStripe();
    const env = httpEnv({ ...STRIPE_ON, STRIPE_FETCHER: stripe.fetcher });
    const person = await registerAccount(env);
    const key = await mintKey(env, person);
    await giveTeam(person.orgId, `sub_a_${person.orgId}`);
    const b = await organizationWith(person, 'owner');
    await testEnv.D1.prepare('DELETE FROM organization_members WHERE organization_id = ?1').bind(person.orgId).run();

    const writes = EVERY_ROUTE.filter(([method]) => method !== 'GET');
    expect(writes).toHaveLength(5);
    for (const [method, path, body] of writes) {
      const init = { method, headers: { ...bearer(key.key), 'content-type': 'application/json' }, body: JSON.stringify(body) };
      expect([path, (await app.request(`${path}?org=${b}`, init, env)).status]).toEqual([path, 404]);
      expect([path, (await app.request(path, init, env)).status]).toEqual([path, 403]);
    }
    expect(stripe.calls).toHaveLength(0);
  });
});

describe('when “charged twice” is said', () => {
  async function setUp() {
    const env = httpEnv(STRIPE_ON);
    const owner = await registerAccount(env);
    const b = await organizationWith(owner, 'owner');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const kept = `sub_kept_${b}`;
    const extra = `sub_extra_${b}`;
    const at = Math.floor(Date.now() / 1000);
    const event = (id: string, status: string, type = 'updated', created = at) =>
      deliver(env, {
        id: uniqueId('evt'),
        type: `customer.subscription.${type}`,
        created,
        data: { object: { id, status, customer: 'cus_x', metadata: { kind: 'team', orgId: b }, items: { data: [{ id: 'si', quantity: 2 }] } } },
      });
    const team = async () =>
      ((await (await send(env, owner, 'GET', `/api/billing/status?org=${b}`)).json()) as { team: { status: string; secondSubscription: boolean } }).team;
    await giveTeam(b, kept);
    await event(extra, 'active', 'created');
    expect(await team()).toMatchObject({ secondSubscription: true });
    return { kept, extra, at, event, team, errors };
  }

  it('is not said once the kept Team has ended, before or after the other one takes its place', async () => {
    const { kept, extra, at, event, team } = await setUp();
    await event(kept, 'canceled', 'deleted', at + 1);
    expect(await team()).toMatchObject({ status: 'canceled', secondSubscription: false });
    await event(extra, 'active', 'updated', at + 2);
    expect(await team()).toMatchObject({ status: 'active', secondSubscription: false });
  });

  it('closes the record of the subscription that became the Team', async () => {
    const { kept, extra, at, event, team } = await setUp();
    await event(kept, 'canceled', 'deleted', at + 1);
    await event(extra, 'active', 'updated', at + 2);
    // Another one opened later is compared with the new Team, and the old record does not count against it.
    await testEnv.D1.prepare("UPDATE team_subscriptions SET stripe_subscription_id = ?2 WHERE stripe_subscription_id = ?1").bind(extra, `sub_third_${extra}`).run();
    expect(await team()).toMatchObject({ secondSubscription: false });
  });

  it('is not said again by an active event that arrives after the deletion', async () => {
    const { extra, at, event, team } = await setUp();
    await event(extra, 'canceled', 'deleted', at + 2);
    await event(extra, 'active', 'updated', at + 1);
    expect(await team()).toMatchObject({ secondSubscription: false });
  });

  it('is not said by a late event for a subscription whose deletion arrived first', async () => {
    const { extra, at, event, team } = await setUp();
    await event(extra, 'canceled', 'deleted', at + 1);
    const other = `sub_late_${extra}`;
    await event(other, 'canceled', 'deleted', at + 2);
    await event(other, 'active', 'updated', at + 1);
    expect(await team()).toMatchObject({ secondSubscription: false });
  });

  it('never brings an ended subscription back as the Team', async () => {
    const { kept, at, event, team } = await setUp();
    await event(`sub_extra_x`, 'canceled', 'deleted', at);
    await event(kept, 'canceled', 'deleted', at + 2);
    await event(`sub_extra_x`, 'active', 'updated', at + 1);
    expect(await team()).toMatchObject({ status: 'canceled' });
  });
});

describe('noting which cap refused a member', () => {
  it('leaves the refusal a refusal when the note cannot be written', async () => {
    const broken = new Proxy(testEnv.D1, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            if (/insert\s+into\s+usage_notices/i.test(sql)) throw new Error('D1 is unavailable');
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, property) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const store = createUsageCreditsStore(broken);
    const wallet = await store.ensureWallet('org', uniqueId('org'));
    await store.creditDeposit({ walletId: wallet.id, userId: 'u', amountMicro: 10_000_000, idempotencyKey: `stripe:${uniqueId('pi')}` });
    await store.setCap(wallet.id, { userId: null, repoId: null }, 1_000_000);
    await expect(
      store.reserveBalanceHold({ walletId: wallet.id, userId: 'u', repoId: null, estimatedMicro: 2_000_000, idempotencyKey: `hold:${uniqueId('req')}` }),
    ).rejects.toMatchObject({ code: 'SPEND_CAP_REACHED' });
    errors.mockRestore();
  });
});
