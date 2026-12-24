import { GalelightError } from '@galelight/core';
import type { GatewayEnv } from '../env';
import type { TeamCheckoutNote } from './credit-checkout';
import { stripeAccess } from './stripe-access';
import { stringField, stripeRequest, type StripeObject } from './stripe';

/**
 * What a deletion asks of Stripe: is money on its way, and then, close what could still take some. Customers, payments
 * and subscriptions are left as they are, for tax, refunds and disputes.
 */

type Stripe = Extract<ReturnType<typeof stripeAccess>, { ok: true }>;

/** Pages of saved cards read for one customer. Each page is detached before the next is read. */
const CARD_PAGES = 10;

/** The client for Stripe, or an error: with no usable key nothing can be asked, and nothing is taken to be settled. */
function stripeOf(env: GatewayEnv): Stripe {
  const access = stripeAccess(env);
  if (!access.ok) throw new GalelightError('UPSTREAM_FAILURE', access.message);
  return access;
}

async function call(env: GatewayEnv, method: 'GET' | 'POST', path: string): Promise<StripeObject> {
  const stripe = stripeOf(env);
  try {
    return await stripeRequest(stripe.secretKey, method, path, [], stripe.fetchImpl);
  } catch {
    // Stripe's own words may name a person, so they stay here.
    throw new GalelightError('UPSTREAM_FAILURE', 'Stripe did not answer as expected');
  }
}

const sessionPath = (id: string) => `/checkout/sessions/${encodeURIComponent(id)}`;

async function teamNote(env: GatewayEnv, orgId: string): Promise<TeamCheckoutNote | undefined> {
  const value = await env.KV_ENTRIES.getByName(`team-checkout:${orgId}`).get();
  return value === undefined ? undefined : (JSON.parse(value) as TeamCheckoutNote);
}

async function pendingSessions(env: GatewayEnv, orgId: string): Promise<string[]> {
  const orders = await env.D1.prepare(
    "SELECT provider_session_id AS id FROM credit_orders WHERE org_id = ?1 AND status = 'pending' AND provider_session_id IS NOT NULL",
  )
    .bind(orgId)
    .all<{ id: string }>();
  return orders.results.map((row) => row.id);
}

/** Paid, or with a payment method that is still taking the money. */
async function paymentOnItsWay(env: GatewayEnv, session: StripeObject): Promise<boolean> {
  if (stringField(session, 'status') !== 'complete') return false;
  if (stringField(session, 'payment_status') !== 'unpaid') return true;
  const intent = stringField(session, 'payment_intent');
  if (intent === undefined) return true;
  return stringField(await call(env, 'GET', `/payment_intents/${encodeURIComponent(intent)}`), 'status') === 'processing';
}

async function isPending(env: GatewayEnv, orgId: string): Promise<boolean> {
  // Paid, and not credited because it did not match the order. An operator settles it first.
  const unmatched = await env.D1.prepare(
    "SELECT 1 FROM credit_orders WHERE org_id = ?1 AND status = 'mismatch' AND credited_at IS NULL AND refunded_micro = 0",
  )
    .bind(orgId)
    .first();
  if (unmatched !== null) return true;

  for (const id of await pendingSessions(env, orgId)) {
    if (await paymentOnItsWay(env, await call(env, 'GET', sessionPath(id)))) return true;
  }

  const note = await teamNote(env, orgId);
  if (note === undefined) return false;
  if (note.state === 'creating') return true;
  const session = await call(env, 'GET', sessionPath(note.sessionId));
  if (stringField(session, 'status') !== 'complete') return false;
  const subscription = stringField(session, 'subscription');
  const recorded = await env.D1.prepare('SELECT 1 FROM team_subscriptions WHERE org_id = ?1 AND stripe_subscription_id = ?2')
    .bind(orgId, subscription ?? '')
    .first();
  return recorded === null;
}

export async function pendingPayments(env: GatewayEnv, orgIds: readonly string[]): Promise<string[]> {
  const pending: string[] = [];
  for (const orgId of orgIds) if (await isPending(env, orgId)) pending.push(orgId);
  return pending;
}

async function customersOf(env: GatewayEnv, orgId: string): Promise<string[]> {
  const rows = await env.D1.prepare(
    `SELECT stripe_customer_id AS id FROM organizations WHERE id = ?1 AND stripe_customer_id IS NOT NULL
     UNION SELECT stripe_customer_id FROM team_subscriptions WHERE org_id = ?1 AND stripe_customer_id IS NOT NULL
     UNION SELECT stripe_customer_id FROM organization_billing WHERE org_id = ?1`,
  )
    .bind(orgId)
    .all<{ id: string }>();
  return rows.results.map((row) => row.id).filter((id) => id !== '');
}

/** Expires every Checkout session that is still open, then detaches every saved card. Safe to repeat. */
export async function closeBilling(env: GatewayEnv, orgIds: readonly string[]): Promise<{ sessionsExpired: number; cardsDetached: number }> {
  let sessionsExpired = 0;
  let cardsDetached = 0;
  for (const orgId of orgIds) {
    const note = await teamNote(env, orgId);
    const sessions = [...(await pendingSessions(env, orgId)), ...(note?.state === 'open' ? [note.sessionId] : [])];
    for (const id of sessions) {
      if (stringField(await call(env, 'GET', sessionPath(id)), 'status') !== 'open') continue;
      await call(env, 'POST', `${sessionPath(id)}/expire`);
      sessionsExpired += 1;
    }
    for (const customer of await customersOf(env, orgId)) cardsDetached += await detachCards(env, customer);
  }
  return { sessionsExpired, cardsDetached };
}

async function detachCards(env: GatewayEnv, customer: string): Promise<number> {
  let detached = 0;
  for (let page = 0; page < CARD_PAGES; page += 1) {
    const list = await call(env, 'GET', `/payment_methods?customer=${encodeURIComponent(customer)}&limit=100`);
    const methods = Array.isArray(list['data']) ? (list['data'] as StripeObject[]) : [];
    for (const method of methods) {
      const id = stringField(method, 'id');
      if (id === undefined) continue;
      await call(env, 'POST', `/payment_methods/${encodeURIComponent(id)}/detach`);
      detached += 1;
    }
    if (methods.length === 0 || list['has_more'] !== true) return detached;
  }
  // More than this many cards is not a person's account: the job tries again.
  throw new GalelightError('UPSTREAM_FAILURE', 'not every saved card was detached');
}
