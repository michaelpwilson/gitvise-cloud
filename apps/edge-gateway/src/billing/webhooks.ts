import type { BillingGuardDurableObject } from './billing-guard';
import { RetryableWebhookError } from './errors';
import {
  applyPlan,
  clearPlan,
  ensureOrganization,
  findSubscription,
  recordGrant,
  upsertSubscription,
} from './ledger';
import { isPaidTier, monthlyAllotmentPence, PLANS, TOPUP_PACK } from './plans';
import { stringField, type StripeEvent, type StripeObject } from './stripe';

/** Stripe events this service acts on. Anything else is acknowledged and ignored. */
export const HANDLED_STRIPE_EVENTS: readonly string[] = [
  'checkout.session.completed',
  'invoice.paid',
  'customer.subscription.updated',
  'customer.subscription.deleted',
];

export interface BillingEventDeps {
  readonly db: D1Database;
  readonly guards: DurableObjectNamespace<BillingGuardDurableObject>;
}

export type BillingEventOutcome = 'applied' | 'ignored';

/**
 * Applies one Stripe event to billing state. Each step is idempotent on `event.id`, so a redelivered event
 * changes nothing. A missing subscription throws `RetryableWebhookError`, so Stripe redelivers the event
 * after the checkout that creates it has been processed.
 */
export async function applyStripeEvent(event: StripeEvent, deps: BillingEventDeps): Promise<BillingEventOutcome> {
  switch (event.type) {
    case 'checkout.session.completed':
      return onCheckoutCompleted(event, deps);
    case 'invoice.paid':
      return onInvoicePaid(event, deps);
    case 'customer.subscription.updated':
      return onSubscriptionUpdated(event, deps);
    case 'customer.subscription.deleted':
      return onSubscriptionDeleted(event, deps);
    default:
      return 'ignored';
  }
}

async function onCheckoutCompleted(event: StripeEvent, deps: BillingEventDeps): Promise<BillingEventOutcome> {
  const session = event.data.object;
  const metadata = metadataOf(session);
  if (metadata.intent === 'pro_trial' && metadata.workspaceId !== undefined) {
    await grantProTrial(deps.db, metadata.workspaceId, session);
    return 'applied';
  }
  const orgId = metadata.orgId;
  if (orgId === undefined || orgId === '') return 'ignored';

  const guard = deps.guards.getByName(orgId);
  await ensureOrganization(deps.db, orgId, orgId);

  if (metadata.kind === 'topup') {
    // Only the one pack we sell is accepted. Anything else is a misconfigured price, not a credit.
    if (Number(metadata.creditPence) !== TOPUP_PACK.creditsPence) return 'ignored';
    const result = await guard.grant({ ref: event.id, bucket: 'topup', amountPence: TOPUP_PACK.creditsPence });
    await recordGrant(deps.db, orgId, 'topup_purchase', event.id, result);
    return 'applied';
  }

  if (metadata.kind === 'subscription') {
    const tier = metadata.tier;
    if (!isPaidTier(tier)) return 'ignored';
    const seats = PLANS[tier].perSeat ? parseSeats(metadata.seats) : 1;
    if (seats === undefined) return 'ignored';

    const subscriptionId = stringField(session, 'subscription');
    if (subscriptionId === undefined) return 'ignored';
    const customerId = stringField(session, 'customer') ?? null;

    await applyPlan(deps.db, {
      orgId,
      tier,
      seats,
      stripeCustomerId: customerId,
      samlSso: PLANS[tier].samlSso,
      b4AuditLog: PLANS[tier].b4AuditLog,
    });
    await upsertSubscription(deps.db, {
      id: subscriptionId,
      orgId,
      tier,
      seats,
      status: 'active',
      currentPeriodEnd: null,
    });
    const result = await guard.resetMonthly({ ref: event.id, amountPence: monthlyAllotmentPence(tier, seats) });
    await recordGrant(deps.db, orgId, 'subscription_grant', event.id, result);
    return 'applied';
  }

  return 'ignored';
}

async function onInvoicePaid(event: StripeEvent, deps: BillingEventDeps): Promise<BillingEventOutcome> {
  const subscriptionId = stringField(event.data.object, 'subscription');
  // One-off invoices have no subscription. They carry no monthly allowance to reset.
  if (subscriptionId === undefined) return 'ignored';

  const subscription = await findSubscription(deps.db, subscriptionId);
  if (subscription === null) throw new RetryableWebhookError(`subscription ${subscriptionId} is not known yet`);
  if (!isPaidTier(subscription.tier)) return 'ignored';

  // Resets the monthly bucket only. The top-up bucket is non-expiring and is not touched.
  const guard = deps.guards.getByName(subscription.org_id);
  const result = await guard.resetMonthly({
    ref: event.id,
    amountPence: monthlyAllotmentPence(subscription.tier, subscription.seats),
  });
  await recordGrant(deps.db, subscription.org_id, 'monthly_reset', event.id, result);
  return 'applied';
}

async function onSubscriptionUpdated(event: StripeEvent, deps: BillingEventDeps): Promise<BillingEventOutcome> {
  const metadata = metadataOf(event.data.object);
  if (metadata.intent !== 'pro_trial' || metadata.workspaceId === undefined) return 'ignored';
  const status = stringField(event.data.object, 'status');
  if (status === 'trialing' || status === 'active' || status === 'past_due') {
    await grantProTrial(deps.db, metadata.workspaceId, event.data.object);
    return 'applied';
  }
  if (status === 'canceled' || status === 'unpaid' || status === 'incomplete_expired') {
    await downgradePersonalTrial(deps.db, metadata.workspaceId);
    return 'applied';
  }
  return 'ignored';
}

async function onSubscriptionDeleted(event: StripeEvent, deps: BillingEventDeps): Promise<BillingEventOutcome> {
  const metadata = metadataOf(event.data.object);
  if (metadata.intent === 'pro_trial' && metadata.workspaceId !== undefined) {
    await downgradePersonalTrial(deps.db, metadata.workspaceId);
  }
  const subscriptionId = stringField(event.data.object, 'id');
  if (subscriptionId !== undefined) {
    await downgradePersonalTrialBySubscription(deps.db, subscriptionId);
  }
  if (subscriptionId === undefined) return metadata.intent === 'pro_trial' ? 'applied' : 'ignored';

  const subscription = await findSubscription(deps.db, subscriptionId);
  if (subscription === null) return metadata.intent === 'pro_trial' ? 'applied' : 'ignored';

  await upsertSubscription(deps.db, {
    id: subscriptionId,
    orgId: subscription.org_id,
    tier: isPaidTier(subscription.tier) ? subscription.tier : 'pro',
    seats: subscription.seats,
    status: 'canceled',
    currentPeriodEnd: null,
  });
  await clearPlan(deps.db, subscription.org_id);
  await downgradePersonalTrial(deps.db, subscription.org_id);

  // Remove the monthly allowance, but keep any top-up credit the customer has bought.
  const guard = deps.guards.getByName(subscription.org_id);
  const result = await guard.resetMonthly({ ref: event.id, amountPence: 0 });
  await recordGrant(deps.db, subscription.org_id, 'monthly_reset', event.id, result);
  return 'applied';
}

/** The metadata keys this service writes at checkout. Anything else on the session is ignored. */
interface CheckoutMetadata {
  orgId?: string | undefined;
  kind?: string | undefined;
  tier?: string | undefined;
  seats?: string | undefined;
  creditPence?: string | undefined;
  intent?: string | undefined;
  workspaceId?: string | undefined;
}

function metadataOf(object: StripeObject): CheckoutMetadata {
  const raw = object['metadata'];
  if (typeof raw !== 'object' || raw === null) return {};
  const source = raw as Record<string, unknown>;
  const pick = (key: string): string | undefined => (typeof source[key] === 'string' ? (source[key] as string) : undefined);
  return {
    orgId: pick('orgId'),
    kind: pick('kind'),
    tier: pick('tier'),
    seats: pick('seats'),
    creditPence: pick('creditPence'),
    intent: pick('intent'),
    workspaceId: pick('workspaceId'),
  };
}

const PRO_TRIAL_MS = 14 * 24 * 60 * 60 * 1000;

/** Personal workspaces only. A shared organization is not moved onto the individual Pro trial. */
async function grantProTrial(db: D1Database, workspaceId: string, object: StripeObject): Promise<void> {
  const reported = stringField(object, 'status');
  // A Checkout Session's status is `complete`. The subscription itself is trialing until Stripe says otherwise.
  const status = reported === 'trialing' || reported === 'active' || reported === 'past_due' ? reported : 'trialing';
  const trialEnd = unixMs(object, 'trial_end') ?? Date.now() + PRO_TRIAL_MS;
  const periodEnd = unixMs(object, 'current_period_end');
  await db
    .prepare(
      `UPDATE organizations
          SET plan = 'pro',
              subscription_status = ?1,
              has_used_pro_trial = 1,
              stripe_customer_id = COALESCE(?2, stripe_customer_id),
              stripe_subscription_id = COALESCE(?3, stripe_subscription_id),
              trial_ends_at = ?4,
              current_period_end = ?5,
              tier = 'pro',
              updated_at = ?6
        WHERE id = ?7 AND is_personal = 1`,
    )
    .bind(status, stringField(object, 'customer') ?? null, stringField(object, 'subscription') ?? stringField(object, 'id'), trialEnd, periodEnd, Date.now(), workspaceId)
    .run();
}

/** Returns a personal workspace to the Free allowance. The trial flag stays set, so it cannot be redeemed again. */
async function downgradePersonalTrial(db: D1Database, workspaceId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE organizations
          SET plan = 'free',
              subscription_status = 'canceled',
              trial_ends_at = NULL,
              tier = 'pro',
              updated_at = ?1
        WHERE id = ?2 AND is_personal = 1`,
    )
    .bind(Date.now(), workspaceId)
    .run();
}

async function downgradePersonalTrialBySubscription(db: D1Database, subscriptionId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE organizations
          SET plan = 'free',
              subscription_status = 'canceled',
              trial_ends_at = NULL,
              tier = 'pro',
              updated_at = ?1
        WHERE stripe_subscription_id = ?2 AND is_personal = 1`,
    )
    .bind(Date.now(), subscriptionId)
    .run();
}

function unixMs(object: StripeObject, key: string): number | null {
  const value = object[key];
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 1000) : null;
}

function parseSeats(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const seats = Number(value);
  return Number.isSafeInteger(seats) && seats >= 1 && seats <= 10_000 ? seats : undefined;
}
