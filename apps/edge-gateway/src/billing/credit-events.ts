import { MICRO_USD_PER_USD, type UsageCreditsStore } from '@galelight/usage-credits';
import { RetryableWebhookError } from './errors';
import { findTeam, firstItem, hasTeam } from './credit-checkout';
import { noteSubscriptionEnded, recordSecondSubscription, secondSubscriptionEnded, subscriptionHasEnded } from './payment-exceptions';
import { integerField, stringField, type StripeEvent, type StripeObject } from './stripe';

/**
 * Stripe events applied to Galelight Usage Credits and Teams.
 *
 * Credit is added here and nowhere else: on a verified `checkout.session.completed` whose payment is `paid`, or on
 * `checkout.session.async_payment_succeeded`. The amount is Stripe's, and it must match our own order in currency,
 * amount and session before anything is credited. Every step is idempotent, on the payment id for a deposit, on the
 * charge and its refunded total for a refund, on the dispute id for a dispute, so a redelivered or repeated event
 * changes nothing.
 *
 * A Team's row is written from subscription events only. Stripe does not deliver in order, so an event older than
 * the newest one applied is ignored.
 */

export const USAGE_CREDITS_STRIPE_EVENTS: readonly string[] = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'charge.refunded',
  'charge.dispute.created',
  'charge.dispute.closed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
];

export interface CreditEventDeps {
  readonly db: D1Database;
  readonly store: UsageCreditsStore;
  readonly now: number;
}

/** `applied` changed something or found it already done. `ignored` is an event that is not about Usage Credits or a Team. */
export type CreditEventOutcome = 'applied' | 'ignored';

const MICRO_PER_CENT = MICRO_USD_PER_USD / 100;

interface OrderRow {
  readonly id: string;
  readonly wallet_id: string;
  readonly org_id: string;
  readonly user_id: string;
  readonly amount_micro: number;
  readonly currency: string;
  readonly provider_session_id: string | null;
  readonly payment_intent_id: string | null;
  readonly status: string;
  readonly refunded_micro: number;
  readonly dispute_status: string | null;
}

const ORDER_COLUMNS =
  'id, wallet_id, org_id, user_id, amount_micro, currency, provider_session_id, payment_intent_id, status, refunded_micro, dispute_status';

export async function applyUsageCreditsEvent(event: StripeEvent, deps: CreditEventDeps): Promise<CreditEventOutcome> {
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      return onCheckout(event, deps);
    case 'charge.refunded':
      return onRefund(event, deps);
    case 'charge.dispute.created':
      return onDisputeOpened(event, deps);
    case 'charge.dispute.closed':
      return onDisputeClosed(event, deps);
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      return onSubscription(event, deps);
    default:
      return 'ignored';
  }
}

function metadataOf(object: StripeObject): Record<string, string> {
  const raw = object['metadata'];
  if (typeof raw !== 'object' || raw === null) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

function mismatch(event: StripeEvent, orderId: string, reason: string): void {
  // Ids and the reason only. An operator looks the payment up in Stripe.
  console.error(JSON.stringify({ event: 'usage_credits.payment_mismatch', stripeEvent: event.id, orderId, reason }));
}

async function onCheckout(event: StripeEvent, deps: CreditEventDeps): Promise<CreditEventOutcome> {
  const session = event.data.object;
  const metadata = metadataOf(session);
  if (metadata['kind'] === 'team') return onTeamCheckout(event, deps, metadata);
  if (metadata['kind'] !== 'usage_credits_topup') return 'ignored';

  const orderId = metadata['orderId'] ?? '';
  const order = await deps.db.prepare(`SELECT ${ORDER_COLUMNS} FROM credit_orders WHERE id = ?1`).bind(orderId).first<OrderRow>();
  // Our order is written before the customer is sent to Stripe, so a missing one is not ours to credit.
  if (order === null) {
    mismatch(event, orderId, 'no such order');
    return 'ignored';
  }
  // A delayed payment method completes the session unpaid; the credit waits for async_payment_succeeded.
  if (stringField(session, 'payment_status') !== 'paid') return 'applied';

  const sessionId = stringField(session, 'id');
  const amountCents = integerField(session, 'amount_total');
  const currency = stringField(session, 'currency');
  const problems: string[] = [];
  if (sessionId === undefined || (order.provider_session_id !== null && order.provider_session_id !== sessionId)) problems.push('session');
  if (stringField(session, 'client_reference_id') !== order.id) problems.push('reference');
  if (currency !== 'usd' || order.currency !== 'usd') problems.push('currency');
  if (amountCents === undefined || amountCents * MICRO_PER_CENT !== order.amount_micro) problems.push('amount');
  if (metadata['orgId'] !== order.org_id) problems.push('account');
  if (problems.length > 0 || amountCents === undefined || sessionId === undefined) {
    mismatch(event, order.id, problems.join(','));
    await deps.db.prepare(`UPDATE credit_orders SET status = 'mismatch' WHERE id = ?1 AND status = 'pending'`).bind(order.id).run();
    return 'applied';
  }

  const paymentId = stringField(session, 'payment_intent') ?? `session:${sessionId}`;
  await deps.store.creditDeposit({
    walletId: order.wallet_id,
    userId: order.user_id,
    // Stripe's figure, which the checks above have just matched to the order.
    amountMicro: amountCents * MICRO_PER_CENT,
    idempotencyKey: `stripe:${paymentId}`,
    metadata: { provider: 'stripe', order_id: order.id, session_id: sessionId, stripe_event: event.id },
  });
  const customer = stringField(session, 'customer');
  await deps.db.batch([
    deps.db
      .prepare(
        `UPDATE credit_orders SET status = 'credited', provider_session_id = ?2, payment_intent_id = ?3, credited_at = ?4
          WHERE id = ?1 AND status <> 'credited'`,
      )
      .bind(order.id, sessionId, paymentId, deps.now),
    deps.db
      .prepare('UPDATE organizations SET stripe_customer_id = COALESCE(stripe_customer_id, ?1) WHERE id = ?2')
      .bind(customer ?? null, order.org_id),
  ]);
  return 'applied';
}

/** The order a charge or dispute belongs to. Seat fees have none, so they never touch Usage Credits. */
async function orderForPayment(db: D1Database, object: StripeObject): Promise<OrderRow | null> {
  const paymentId = stringField(object, 'payment_intent');
  if (paymentId === undefined) return null;
  return db.prepare(`SELECT ${ORDER_COLUMNS} FROM credit_orders WHERE payment_intent_id = ?1`).bind(paymentId).first<OrderRow>();
}

/**
 * `charge.refunded` carries the charge with its total refunded so far. The part not yet debited is taken from the
 * balance as a `refund` row. Credits are sold as non-refundable, so this only records a refund someone made in
 * Stripe. It may take the balance below zero: the credit was already spent.
 */
async function onRefund(event: StripeEvent, deps: CreditEventDeps): Promise<CreditEventOutcome> {
  const charge = event.data.object;
  const order = await orderForPayment(deps.db, charge);
  if (order === null) return 'ignored';
  const chargeId = stringField(charge, 'id');
  const refundedCents = integerField(charge, 'amount_refunded');
  if (chargeId === undefined || refundedCents === undefined || stringField(charge, 'currency') !== 'usd') {
    mismatch(event, order.id, 'refund');
    return 'applied';
  }
  const refundedMicro = Math.min(refundedCents * MICRO_PER_CENT, order.amount_micro);
  const delta = refundedMicro - order.refunded_micro;
  if (delta <= 0) return 'applied';
  await deps.store.postAdjustment({
    walletId: order.wallet_id,
    userId: null,
    type: 'refund',
    amountMicro: -delta,
    idempotencyKey: `refund:stripe:${chargeId}:${refundedCents}`,
    metadata: { provider: 'stripe', order_id: order.id, charge_id: chargeId, stripe_event: event.id },
  });
  await deps.db
    .prepare('UPDATE credit_orders SET refunded_micro = max(refunded_micro, ?2) WHERE id = ?1')
    .bind(order.id, refundedMicro)
    .run();
  return 'applied';
}

/** A card dispute takes the disputed amount back and pauses paid work on the balance until it closes. */
async function onDisputeOpened(event: StripeEvent, deps: CreditEventDeps): Promise<CreditEventOutcome> {
  const dispute = event.data.object;
  const order = await orderForPayment(deps.db, dispute);
  if (order === null) return 'ignored';
  const disputeId = stringField(dispute, 'id');
  const cents = integerField(dispute, 'amount');
  if (disputeId === undefined || cents === undefined) {
    mismatch(event, order.id, 'dispute');
    return 'applied';
  }
  // A dispute that already closed (its events arrived out of order) is not reopened.
  if (order.dispute_status === 'won' || order.dispute_status === 'lost') return 'applied';
  const amountMicro = Math.min(cents * MICRO_PER_CENT, order.amount_micro);
  await deps.store.postAdjustment({
    walletId: order.wallet_id,
    userId: null,
    type: 'refund',
    amountMicro: -amountMicro,
    idempotencyKey: `refund:stripe:${disputeId}`,
    metadata: { provider: 'stripe', order_id: order.id, dispute_id: disputeId, dispute: 'opened', stripe_event: event.id },
  });
  await deps.db.prepare(`UPDATE credit_orders SET dispute_status = 'open' WHERE id = ?1 AND dispute_status IS NULL`).bind(order.id).run();
  await deps.store.setFrozen(order.wallet_id, true);
  return 'applied';
}

/**
 * A dispute closed. Won: the amount comes back. Lost, or closed any other way: the debit stays. Either way the pause
 * is lifted once the balance has no other open dispute.
 */
async function onDisputeClosed(event: StripeEvent, deps: CreditEventDeps): Promise<CreditEventOutcome> {
  const dispute = event.data.object;
  const order = await orderForPayment(deps.db, dispute);
  if (order === null) return 'ignored';
  const disputeId = stringField(dispute, 'id');
  const cents = integerField(dispute, 'amount');
  if (disputeId === undefined || cents === undefined) {
    mismatch(event, order.id, 'dispute');
    return 'applied';
  }
  const won = stringField(dispute, 'status') === 'won';
  // The debit is posted here too when the opening event has not arrived: its key makes it post once.
  const amountMicro = Math.min(cents * MICRO_PER_CENT, order.amount_micro);
  await deps.store.postAdjustment({
    walletId: order.wallet_id,
    userId: null,
    type: 'refund',
    amountMicro: -amountMicro,
    idempotencyKey: `refund:stripe:${disputeId}`,
    metadata: { provider: 'stripe', order_id: order.id, dispute_id: disputeId, dispute: 'opened', stripe_event: event.id },
  });
  if (won) {
    await deps.store.postAdjustment({
      walletId: order.wallet_id,
      userId: null,
      type: 'refund',
      amountMicro,
      idempotencyKey: `refund:stripe:${disputeId}:won`,
      metadata: { provider: 'stripe', order_id: order.id, dispute_id: disputeId, dispute: 'won', stripe_event: event.id },
    });
  }
  await deps.db.prepare('UPDATE credit_orders SET dispute_status = ?2 WHERE id = ?1').bind(order.id, won ? 'won' : 'lost').run();
  const open = await deps.db
    .prepare(`SELECT COUNT(*) AS n FROM credit_orders WHERE wallet_id = ?1 AND dispute_status = 'open'`)
    .bind(order.wallet_id)
    .first<{ n: number }>();
  if ((open?.n ?? 0) === 0) await deps.store.setFrozen(order.wallet_id, false);
  return 'applied';
}

/** A subscription other than the one the organization's live Team is. */
function isSecondSubscription(team: { readonly stripe_subscription_id: string; readonly status: string }, subscriptionId: string): boolean {
  return team.stripe_subscription_id !== subscriptionId && !['canceled', 'incomplete_expired', 'incomplete'].includes(team.status);
}

/** Someone is paying twice. Nothing here cancels or refunds it: an operator does, in Stripe. Ids only. */
async function secondSubscription(deps: CreditEventDeps, event: StripeEvent, orgId: string, kept: string, extra: string, seats: number): Promise<void> {
  await recordSecondSubscription(deps.db, { orgId, subscriptionId: extra, seats, now: deps.now });
  console.error(JSON.stringify({ event: 'usage_credits.second_team_subscription', stripeEvent: event.id, orgId, kept, extra }));
}

/** Checkout finished for a Team. The subscription's own events carry the status; this links it to the organization at once. */
async function onTeamCheckout(event: StripeEvent, deps: CreditEventDeps, metadata: Record<string, string>): Promise<CreditEventOutcome> {
  const session = event.data.object;
  const orgId = metadata['orgId'] ?? '';
  const subscriptionId = stringField(session, 'subscription');
  if (orgId === '' || subscriptionId === undefined || stringField(session, 'client_reference_id') !== orgId) return 'ignored';
  if (!(await organizationExists(deps.db, orgId))) return 'ignored';
  if (await subscriptionHasEnded(deps.db, orgId, subscriptionId)) return 'ignored';
  const seats = /^\d{1,5}$/.test(metadata['seats'] ?? '') ? Math.max(1, Number(metadata['seats'])) : 1;
  const paid = stringField(session, 'payment_status') !== 'unpaid';
  const existing = await findTeam(deps.db, orgId);
  if (existing !== null && isSecondSubscription(existing, subscriptionId)) {
    if (paid) await secondSubscription(deps, event, orgId, existing.stripe_subscription_id, subscriptionId, seats);
    return 'ignored';
  }
  await upsertTeam(deps, {
    orgId,
    customerId: stringField(session, 'customer') ?? null,
    subscriptionId,
    status: paid ? 'active' : 'incomplete',
    seats,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    // The session says nothing a later subscription event should lose to, so it never outranks one.
    eventCreated: 0,
  });
  return 'applied';
}

async function onSubscription(event: StripeEvent, deps: CreditEventDeps): Promise<CreditEventOutcome> {
  const subscription = event.data.object;
  const metadata = metadataOf(subscription);
  const subscriptionId = stringField(subscription, 'id');
  if (subscriptionId === undefined) return 'ignored';
  // The organization is the one we wrote on the subscription at checkout, or the one already linked to this id.
  let orgId = metadata['kind'] === 'team' ? (metadata['orgId'] ?? '') : '';
  if (orgId === '') {
    const linked = await deps.db
      .prepare('SELECT org_id FROM team_subscriptions WHERE stripe_subscription_id = ?1')
      .bind(subscriptionId)
      .first<{ org_id: string }>();
    if (linked === null) return 'ignored';
    orgId = linked.org_id;
  }
  if (!(await organizationExists(deps.db, orgId))) return 'ignored';
  if (event.type === 'customer.subscription.deleted' || stringField(subscription, 'status') === 'canceled') {
    await noteSubscriptionEnded(deps.db, { orgId, subscriptionId, now: deps.now });
  } else if (await subscriptionHasEnded(deps.db, orgId, subscriptionId)) {
    return 'ignored';
  }
  const existing = await findTeam(deps.db, orgId);
  // Another subscription's event must not rewrite the Team the organization has now.
  if (existing !== null && isSecondSubscription(existing, subscriptionId)) {
    const extraStatus = stringField(subscription, 'status') ?? '';
    // An ended one is deleted or `canceled`, and its record was closed above.
    if (event.type !== 'customer.subscription.deleted' && ['active', 'trialing', 'past_due'].includes(extraStatus)) {
      const item = firstItem(subscription);
      const quantity = item === undefined ? undefined : integerField(item, 'quantity');
      await secondSubscription(deps, event, orgId, existing.stripe_subscription_id, subscriptionId, Math.max(1, quantity ?? 1));
    }
    return 'ignored';
  }
  const item = firstItem(subscription);
  const status = event.type === 'customer.subscription.deleted' ? 'canceled' : (stringField(subscription, 'status') ?? '');
  if (status === '') throw new RetryableWebhookError('the subscription event has no status');
  const quantity = item === undefined ? undefined : integerField(item, 'quantity');
  const periodEnd = integerField(subscription, 'current_period_end') ?? (item === undefined ? undefined : integerField(item, 'current_period_end'));
  // Flexible billing says a cancellation with `cancel_at` and leaves the flag false; classic billing sets both.
  const cancelAt = integerField(subscription, 'cancel_at');
  const shownEnd = cancelAt ?? periodEnd;
  await upsertTeam(deps, {
    orgId,
    customerId: stringField(subscription, 'customer') ?? null,
    subscriptionId,
    status,
    seats: quantity !== undefined && quantity >= 1 ? quantity : (existing?.seats ?? 1),
    currentPeriodEnd: shownEnd === undefined ? null : shownEnd * 1000,
    cancelAtPeriodEnd: subscription['cancel_at_period_end'] === true || cancelAt !== undefined,
    eventCreated: event.created ?? 0,
  });
  return 'applied';
}

async function organizationExists(db: D1Database, orgId: string): Promise<boolean> {
  return (await db.prepare('SELECT id FROM organizations WHERE id = ?1').bind(orgId).first<{ id: string }>()) !== null;
}

interface TeamWrite {
  readonly orgId: string;
  readonly customerId: string | null;
  readonly subscriptionId: string;
  readonly status: string;
  readonly seats: number;
  readonly currentPeriodEnd: number | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly eventCreated: number;
}

const UNPAID = `('past_due', 'unpaid')`;

/**
 * Writes the Team row unless a newer event has already been applied, then copies "has a Team" onto the
 * organization's SSO flag, which is what the rest of the product reads.
 */
async function upsertTeam(deps: CreditEventDeps, team: TeamWrite): Promise<void> {
  await deps.db
    .prepare(
      `INSERT INTO team_subscriptions
         (org_id, stripe_customer_id, stripe_subscription_id, status, seats, current_period_end, cancel_at_period_end,
          past_due_since, event_created, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, CASE WHEN ?4 IN ${UNPAID} THEN ?9 END, ?8, ?9, ?9)
       ON CONFLICT (org_id) DO UPDATE SET
         stripe_customer_id = COALESCE(excluded.stripe_customer_id, team_subscriptions.stripe_customer_id),
         stripe_subscription_id = excluded.stripe_subscription_id,
         status = excluded.status,
         seats = excluded.seats,
         current_period_end = COALESCE(excluded.current_period_end, team_subscriptions.current_period_end),
         cancel_at_period_end = excluded.cancel_at_period_end,
         past_due_since = CASE
           WHEN excluded.status IN ${UNPAID} THEN COALESCE(team_subscriptions.past_due_since, excluded.updated_at)
           ELSE NULL END,
         event_created = excluded.event_created,
         updated_at = excluded.updated_at
       WHERE excluded.event_created >= team_subscriptions.event_created
          OR excluded.stripe_subscription_id <> team_subscriptions.stripe_subscription_id`,
    )
    .bind(team.orgId, team.customerId, team.subscriptionId, team.status, team.seats, team.currentPeriodEnd, team.cancelAtPeriodEnd ? 1 : 0, team.eventCreated, deps.now)
    .run();
  // The one that is the Team is nobody's second subscription.
  await secondSubscriptionEnded(deps.db, team.subscriptionId, deps.now);
  await syncTeamFlags(deps.db, team.orgId, deps.now);
}

/** Copies the Team's seats and "has a Team" onto `organizations`, and remembers the Stripe customer. */
export async function syncTeamFlags(db: D1Database, orgId: string, now: number): Promise<void> {
  const team = await findTeam(db, orgId);
  const entitled = hasTeam(team, now);
  await db
    .prepare(
      `UPDATE organizations
          SET saml_sso_enabled = ?1, seats = ?2, stripe_customer_id = COALESCE(stripe_customer_id, ?3), updated_at = ?4
        WHERE id = ?5`,
    )
    .bind(entitled ? 1 : 0, entitled ? (team?.seats ?? 1) : 1, team?.stripe_customer_id ?? null, now, orgId)
    .run();
}

/**
 * Run on the gateway's timer: turns Team features off for an organization whose seven days of grace have run out.
 * No event arrives at that moment, so nothing else would.
 */
export async function expireTeamGrace(db: D1Database, now: number): Promise<number> {
  const rows = await db
    .prepare(
      `SELECT t.org_id FROM team_subscriptions t JOIN organizations o ON o.id = t.org_id
        WHERE t.status IN ${UNPAID} AND o.saml_sso_enabled = 1`,
    )
    .all<{ org_id: string }>();
  let changed = 0;
  for (const row of rows.results) {
    if (!hasTeam(await findTeam(db, row.org_id), now)) {
      await syncTeamFlags(db, row.org_id, now);
      changed += 1;
    }
  }
  return changed;
}
