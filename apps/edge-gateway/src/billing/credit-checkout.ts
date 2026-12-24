import { GalelightError } from '@galelight/core';
import {
  MAX_TEAM_SEATS,
  MICRO_USD_PER_USD,
  TEAM_SEAT_MICRO_PER_MONTH,
  USAGE_CREDITS_NAME,
  teamEntitled,
  topUpAmountMicro,
  type UsageCreditsStore,
} from '@galelight/usage-credits';
import { stringField, stripeRequest, type StripeObject } from './stripe';
import type { StripeAccess } from './stripe-access';
import type { GatewayKvEntry } from '../kv/gateway-kv-entry';

/**
 * Buying Galelight Usage Credits and Team seats through Stripe Checkout.
 *
 * A top-up writes our own order first, then asks Stripe for a Checkout Session for exactly that amount, with no
 * surcharge. Nothing here adds credit: only the verified webhook does (./credit-events.ts), and it checks the payment
 * against the order written here. A Team is a Stripe Billing subscription of $15 a seat a month; its state is also
 * written only from webhooks.
 *
 * Prices are sent inline (`price_data`), so no Stripe product or price has to exist before the first checkout.
 */

type ReadyStripe = Extract<StripeAccess, { ok: true }>;
/** Where an open Team checkout is noted: one Durable Object per organization. */
type Locks = DurableObjectNamespace<GatewayKvEntry>;
/** Stripe needs a Checkout Session to live at least 30 minutes: this leaves a little to spare. */
const TEAM_CHECKOUT_LIFE_S = 32 * 60;
/** How long a claim made by a request that has not yet heard from Stripe holds. */
const TEAM_CHECKOUT_CLAIM_MS = 60_000;

/** What is noted about an organization's Team checkout. `creating` until Stripe has answered with the session. */
export type TeamCheckoutNote =
  | { readonly attempt: string; readonly state: 'creating' }
  | {
      readonly attempt: string;
      readonly state: 'open';
      readonly sessionId: string;
      readonly url: string;
      readonly seats: number;
      readonly returnOrg: string | null;
      readonly expiresAt: number;
    };
type Params = [string, string][];

const MICRO_PER_CENT = MICRO_USD_PER_USD / 100;

export interface CheckoutStarted {
  readonly sessionId: string;
  readonly url: string;
}

function sessionOf(object: StripeObject): CheckoutStarted {
  const sessionId = stringField(object, 'id');
  const url = stringField(object, 'url');
  if (sessionId === undefined || url === undefined) {
    throw new GalelightError('UPSTREAM_FAILURE', 'Stripe returned a checkout session without an id or url');
  }
  return { sessionId, url };
}

/**
 * Prices are US dollars with no surcharge. Stripe's Adaptive Pricing would offer the customer's own currency at its
 * own rate, so each Checkout Session turns it off.
 */
const US_DOLLARS_ONLY: Params[number] = ['adaptive_pricing[enabled]', 'false'];

/** `returnOrg` is set when the payment is not for the payer's own organization, so they return to its billing page. */
function returnUrls(stripe: ReadyStripe, outcome: string, returnOrg: string | undefined): Params {
  const base = stripe.returnUrl.replace(/\/+$/, '');
  const org = returnOrg === undefined ? '' : `&org=${encodeURIComponent(returnOrg)}`;
  return [
    ['success_url', `${base}/settings/billing?billing=${outcome}${org}`],
    ['cancel_url', `${base}/settings/billing?billing=cancelled${org}`],
  ];
}

export interface TopUpInput {
  readonly db: D1Database;
  readonly store: UsageCreditsStore;
  readonly stripe: ReadyStripe;
  readonly orgId: string;
  readonly userId: string;
  /** Whole dollars, as the caller sent it. Checked here: the server enforces the $5 minimum. */
  readonly amountUsd: unknown;
  readonly now: number;
  readonly returnOrg?: string | undefined;
}

/**
 * Starts a top-up. The order row is the record the webhook checks the payment against: the wallet is the caller's
 * organization's, taken from their credential, never from the request body. For another organization, `billingAccount`
 * has checked in the database that they are its owner or admin.
 */
export async function startTopUp(input: TopUpInput): Promise<CheckoutStarted & { readonly orderId: string; readonly amountMicro: number }> {
  let amountMicro: number;
  try {
    amountMicro = topUpAmountMicro(input.amountUsd);
  } catch (error) {
    throw new GalelightError('INVALID_REQUEST', error instanceof Error ? error.message : 'the amount is not valid');
  }
  const wallet = await input.store.ensureWallet('org', input.orgId);
  const orderId = `ord_${crypto.randomUUID().replace(/-/g, '')}`;
  await input.db
    .prepare(
      `INSERT INTO credit_orders (id, wallet_id, org_id, user_id, provider, amount_micro, currency, status, created_at)
       VALUES (?1, ?2, ?3, ?4, 'stripe', ?5, 'usd', 'pending', ?6)`,
    )
    .bind(orderId, wallet.id, input.orgId, input.userId, amountMicro, input.now)
    .run();

  const customer = await stripeCustomerOf(input.db, input.orgId);
  const params: Params = [
    ['mode', 'payment'],
    US_DOLLARS_ONLY,
    ...returnUrls(input.stripe, 'topup', input.returnOrg),
    ['client_reference_id', orderId],
    ['line_items[0][quantity]', '1'],
    ['line_items[0][price_data][currency]', 'usd'],
    // The amount paid is the amount credited: no fee line, no card surcharge.
    ['line_items[0][price_data][unit_amount]', String(amountMicro / MICRO_PER_CENT)],
    ['line_items[0][price_data][product_data][name]', USAGE_CREDITS_NAME],
    ['metadata[kind]', 'usage_credits_topup'],
    ['metadata[orderId]', orderId],
    ['metadata[orgId]', input.orgId],
    ['payment_intent_data[metadata][kind]', 'usage_credits_topup'],
    ['payment_intent_data[metadata][orderId]', orderId],
    ['payment_intent_data[metadata][orgId]', input.orgId],
    ...(customer === null ? [] : ([['customer', customer]] as Params)),
  ];
  const session = sessionOf(
    await stripeRequest(input.stripe.secretKey, 'POST', '/checkout/sessions', params, input.stripe.fetchImpl, `topup:${orderId}`),
  );
  await input.db.prepare('UPDATE credit_orders SET provider_session_id = ?1 WHERE id = ?2').bind(session.sessionId, orderId).run();
  return { ...session, orderId, amountMicro };
}

export interface TeamRow {
  readonly org_id: string;
  readonly stripe_customer_id: string | null;
  readonly stripe_subscription_id: string;
  readonly status: string;
  readonly seats: number;
  readonly current_period_end: number | null;
  readonly cancel_at_period_end: number;
  readonly past_due_since: number | null;
  readonly event_created: number;
}

export async function findTeam(db: D1Database, orgId: string): Promise<TeamRow | null> {
  return db
    .prepare(
      `SELECT org_id, stripe_customer_id, stripe_subscription_id, status, seats, current_period_end,
              cancel_at_period_end, past_due_since, event_created
         FROM team_subscriptions WHERE org_id = ?1`,
    )
    .bind(orgId)
    .first<TeamRow>();
}

/** Whether the organization has a Team now. SSO and the 10 GB of storage follow this. */
export function hasTeam(team: TeamRow | null, now: number): boolean {
  return teamEntitled(team === null ? null : { status: team.status, pastDueSince: team.past_due_since }, now);
}

/** A Team that Stripe may still bill or revive: a new checkout would make a second subscription. */
function teamOpen(team: TeamRow | null): boolean {
  return team !== null && !['canceled', 'incomplete_expired'].includes(team.status);
}

async function stripeCustomerOf(db: D1Database, orgId: string): Promise<string | null> {
  const row = await db.prepare('SELECT stripe_customer_id FROM organizations WHERE id = ?1').bind(orgId).first<{ stripe_customer_id: string | null }>();
  return row?.stripe_customer_id ?? null;
}

export function teamSeats(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_TEAM_SEATS) {
    throw new GalelightError('INVALID_REQUEST', `seats must be a whole number from 1 to ${MAX_TEAM_SEATS}`);
  }
  return value;
}

export interface TeamCheckoutInput {
  readonly db: D1Database;
  readonly stripe: ReadyStripe;
  readonly orgId: string;
  readonly userId: string;
  readonly seats: unknown;
  /** A Stripe price id for one seat a month. Empty sends the $15 price inline. */
  readonly seatPriceId?: string | undefined;
  readonly returnOrg?: string | undefined;
  readonly locks: Locks;
  readonly now: number;
}

/**
 * Starts a Team subscription: $15 a seat a month, charged by Stripe Billing and never taken from Usage Credits. A
 * personal account cannot be a Team (a Team is an organization that shares one balance), and an organization with a
 * Team changes its seats instead of buying a second one.
 *
 * One checkout is open at a time for an organization, so two admins cannot both pay for one. Asking again for the same
 * seats gives back the open one, so pressing Back costs nothing; asking for something else expires it first.
 */
export async function startTeamCheckout(input: TeamCheckoutInput): Promise<CheckoutStarted & { readonly seats: number }> {
  const seats = teamSeats(input.seats);
  const org = await input.db
    .prepare('SELECT is_personal, stripe_customer_id FROM organizations WHERE id = ?1')
    .bind(input.orgId)
    .first<{ is_personal: number; stripe_customer_id: string | null }>();
  if (org === null) throw new GalelightError('NOT_FOUND', 'no such organization');
  if (org.is_personal === 1) {
    throw new GalelightError('INVALID_STATE', 'a personal account cannot be a Team: create an organization first');
  }
  if (teamOpen(await findTeam(input.db, input.orgId))) {
    throw new GalelightError('CONFLICT', 'this organization already has a Team: change its seats instead');
  }
  await refuseFewerSeatsThanPeople(input.db, input.orgId, seats);
  const note = input.locks.getByName(`team-checkout:${input.orgId}`);
  const attempt = crypto.randomUUID();
  const claim = JSON.stringify({ attempt, state: 'creating' } satisfies TeamCheckoutNote);
  if (!(await note.put(claim, { ifAbsent: true, ttlMs: TEAM_CHECKOUT_CLAIM_MS }))) {
    const open = await openTeamCheckout(input, note, claim, seats);
    if (open !== undefined) return { ...open, seats };
  }
  const expiresAt = Math.floor(input.now / 1000) + TEAM_CHECKOUT_LIFE_S;
  const priceId = (input.seatPriceId ?? '').trim();
  const price: Params =
    priceId !== ''
      ? [['line_items[0][price]', priceId]]
      : [
          ['line_items[0][price_data][currency]', 'usd'],
          ['line_items[0][price_data][unit_amount]', String(TEAM_SEAT_MICRO_PER_MONTH / MICRO_PER_CENT)],
          ['line_items[0][price_data][recurring][interval]', 'month'],
          ['line_items[0][price_data][product_data][name]', 'Galelight Teams seat'],
        ];
  const params: Params = [
    ['mode', 'subscription'],
    US_DOLLARS_ONLY,
    ...returnUrls(input.stripe, 'team', input.returnOrg),
    ['client_reference_id', input.orgId],
    ['expires_at', String(expiresAt)],
    ['line_items[0][quantity]', String(seats)],
    ...price,
    ['metadata[kind]', 'team'],
    ['metadata[orgId]', input.orgId],
    ['metadata[seats]', String(seats)],
    // The subscription carries the organization too, so its own events say whose Team they are about.
    ['subscription_data[metadata][kind]', 'team'],
    ['subscription_data[metadata][orgId]', input.orgId],
    ...(org.stripe_customer_id === null ? [] : ([['customer', org.stripe_customer_id]] as Params)),
  ];
  let session: CheckoutStarted;
  try {
    session = sessionOf(
      await stripeRequest(input.stripe.secretKey, 'POST', '/checkout/sessions', params, input.stripe.fetchImpl, `team-checkout:${input.orgId}:${attempt}`),
    );
  } catch (error) {
    await note.swap(claim, undefined);
    throw error;
  }
  const opened: TeamCheckoutNote = { attempt, state: 'open', ...session, seats, returnOrg: input.returnOrg ?? null, expiresAt };
  if (!(await note.swap(claim, JSON.stringify(opened), { ttlMs: expiresAt * 1000 - input.now }))) {
    // Stripe took longer than the claim holds and another request has it now: only one of the two may be paid.
    await expireSession(input.stripe, session.sessionId);
    throw beingStarted();
  }
  return { ...session, seats };
}

function beingStarted(): GalelightError {
  return new GalelightError('CONFLICT', 'a Team checkout for this organization is being started: try again in a minute');
}

async function expireSession(stripe: ReadyStripe, sessionId: string): Promise<void> {
  await stripeRequest(stripe.secretKey, 'POST', `/checkout/sessions/${encodeURIComponent(sessionId)}/expire`, [], stripe.fetchImpl);
}

/**
 * Another request holds the note. Answers with its session when it can be used as it is. Otherwise returns undefined
 * once `claim` has taken its place, so a new session may be made, or throws why none may.
 */
async function openTeamCheckout(
  input: TeamCheckoutInput,
  note: DurableObjectStub<GatewayKvEntry>,
  claim: string,
  seats: number,
): Promise<CheckoutStarted | undefined> {
  const value = await note.get();
  if (value === undefined) {
    if (await note.put(claim, { ifAbsent: true, ttlMs: TEAM_CHECKOUT_CLAIM_MS })) return undefined;
    throw beingStarted();
  }
  const held = JSON.parse(value) as TeamCheckoutNote;
  if (held.state === 'creating') throw beingStarted();
  const session = await stripeRequest(
    input.stripe.secretKey,
    'GET',
    `/checkout/sessions/${encodeURIComponent(held.sessionId)}`,
    [],
    input.stripe.fetchImpl,
  );
  const status = stringField(session, 'status');
  if (status === 'complete') {
    // A Team bought there and since cancelled is no reason to refuse another.
    const team = await findTeam(input.db, input.orgId);
    if (team === null || team.stripe_subscription_id !== stringField(session, 'subscription') || teamOpen(team)) {
      throw new GalelightError('CONFLICT', 'the Team is being set up: it will show here shortly');
    }
  }
  if (status === 'open') {
    if (held.seats === seats && held.returnOrg === (input.returnOrg ?? null)) return { sessionId: held.sessionId, url: held.url };
    try {
      await expireSession(input.stripe, held.sessionId);
    } catch {
      throw new GalelightError('CONFLICT', 'the open Team checkout could not be closed: finish it, or try again shortly');
    }
  }
  if (!(await note.swap(value, claim, { ttlMs: TEAM_CHECKOUT_CLAIM_MS }))) throw beingStarted();
  return undefined;
}

/**
 * Changes the seat count on the organization's Team. Stripe is changed first and prorates the difference; the local
 * row follows from the `customer.subscription.updated` webhook, so it never claims seats Stripe did not apply.
 */
export async function changeTeamSeats(input: {
  readonly db: D1Database;
  readonly stripe: ReadyStripe;
  readonly orgId: string;
  readonly seats: unknown;
}): Promise<{ readonly seats: number }> {
  const seats = teamSeats(input.seats);
  const team = await findTeam(input.db, input.orgId);
  if (team === null || !['active', 'trialing', 'past_due'].includes(team.status)) {
    throw new GalelightError('INVALID_STATE', 'there is no Team subscription to change');
  }
  await refuseFewerSeatsThanPeople(input.db, input.orgId, seats);
  // Fewer seats are written here before Stripe is asked, in one statement that counts the people: nobody can then be
  // added into a seat that is being given up. More seats are written only by Stripe's webhook.
  if (seats < team.seats) {
    const lowered = await input.db
      .prepare(
        `UPDATE team_subscriptions SET seats = ?1
          WHERE org_id = ?2 AND (SELECT COUNT(*) FROM organization_members WHERE organization_id = ?2) <= ?1`,
      )
      .bind(seats, input.orgId)
      .run();
    if ((lowered.meta.changes ?? 0) === 0) await refuseFewerSeatsThanPeople(input.db, input.orgId, seats);
  }
  try {
    await changeStripeSeats(input.stripe, team.stripe_subscription_id, seats);
  } catch (error) {
    await input.db.prepare('UPDATE team_subscriptions SET seats = ?1 WHERE org_id = ?2 AND seats = ?3').bind(team.seats, input.orgId, seats).run();
    throw error;
  }
  return { seats };
}

/** People in the organization, the owner included. */
export async function countMembers(db: D1Database, orgId: string): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM organization_members WHERE organization_id = ?1').bind(orgId).first<{ n: number }>();
  return row?.n ?? 0;
}

/** A Team holds at most as many people as it has seats, the owner included. Agents and pending invites are free. */
async function refuseFewerSeatsThanPeople(db: D1Database, orgId: string, seats: number): Promise<void> {
  const people = await countMembers(db, orgId);
  if (seats < people) {
    throw new GalelightError('CONFLICT', `this organization has ${people} people, so it needs at least ${people} seats`);
  }
}

async function changeStripeSeats(stripe: ReadyStripe, subscriptionId: string, seats: number): Promise<void> {
  const { secretKey, fetchImpl } = stripe;
  const id = encodeURIComponent(subscriptionId);
  const subscription = await stripeRequest(secretKey, 'GET', `/subscriptions/${id}`, [], fetchImpl);
  const itemId = firstItem(subscription)?.['id'];
  if (typeof itemId !== 'string') throw new GalelightError('UPSTREAM_FAILURE', 'Stripe returned a subscription without a line item');
  await stripeRequest(
    secretKey,
    'POST',
    `/subscriptions/${id}`,
    [
      ['items[0][id]', itemId],
      ['items[0][quantity]', String(seats)],
      ['proration_behavior', 'create_prorations'],
    ],
    fetchImpl,
  );
}

/** A link to Stripe's customer portal, where the payer updates a card, sees invoices or cancels the Team. */
export async function startPortal(input: {
  readonly db: D1Database;
  readonly stripe: ReadyStripe;
  readonly orgId: string;
  readonly returnOrg?: string | undefined;
}): Promise<{ readonly url: string }> {
  const customer = await stripeCustomerOf(input.db, input.orgId);
  if (customer === null) throw new GalelightError('INVALID_STATE', 'this organization has not paid for anything yet');
  const session = await stripeRequest(
    input.stripe.secretKey,
    'POST',
    '/billing_portal/sessions',
    [
      ['customer', customer],
      [
        'return_url',
        `${input.stripe.returnUrl.replace(/\/+$/, '')}/settings/billing${input.returnOrg === undefined ? '' : `?org=${encodeURIComponent(input.returnOrg)}`}`,
      ],
    ],
    input.stripe.fetchImpl,
  );
  const url = stringField(session, 'url');
  if (url === undefined) throw new GalelightError('UPSTREAM_FAILURE', 'Stripe returned a portal session without a url');
  return { url };
}

/** The first line item of a subscription object: its quantity is the seat count. */
export function firstItem(subscription: StripeObject): StripeObject | undefined {
  const items = subscription['items'] as { data?: unknown } | undefined;
  const first = Array.isArray(items?.data) ? (items.data[0] as unknown) : undefined;
  return typeof first === 'object' && first !== null ? (first as StripeObject) : undefined;
}
