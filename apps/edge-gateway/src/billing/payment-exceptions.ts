import { TEAM_SEAT_MICRO_PER_MONTH } from '@galelight/usage-credits';
import { createUsageCreditsStore } from './usage-credits';

/**
 * A second paid Team subscription, kept where a payment that could not be applied is kept: a `credit_orders` row with
 * status `mismatch`, its session id the subscription's. Nothing is credited, cancelled or refunded: an operator does
 * that in Stripe. `credited_at` is set once Stripe says the subscription has ended.
 */
const ID_PREFIX = 'second-team-subscription:';

export async function recordSecondSubscription(db: D1Database, input: { orgId: string; subscriptionId: string; seats: number; now: number }): Promise<void> {
  const wallet = await createUsageCreditsStore(db).ensureWallet('org', input.orgId);
  await db
    .prepare(
      `INSERT INTO credit_orders (id, wallet_id, org_id, user_id, provider, amount_micro, currency, provider_session_id, status, created_at)
       VALUES (?1, ?2, ?3, '', 'stripe', ?4, 'usd', ?5, 'mismatch', ?6)
       ON CONFLICT DO NOTHING`,
    )
    .bind(`${ID_PREFIX}${input.subscriptionId}`, wallet.id, input.orgId, input.seats * TEAM_SEAT_MICRO_PER_MONTH, input.subscriptionId, input.now)
    .run();
}

export async function secondSubscriptionEnded(db: D1Database, subscriptionId: string, now: number): Promise<void> {
  await db.prepare('UPDATE credit_orders SET credited_at = ?2 WHERE id = ?1 AND credited_at IS NULL').bind(`${ID_PREFIX}${subscriptionId}`, now).run();
}

/** Whether someone is being charged twice now: the extra one is still open beside a Team that is being billed. */
export async function hasSecondSubscription(db: D1Database, orgId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT o.id FROM credit_orders o JOIN team_subscriptions t ON t.org_id = o.org_id
        WHERE o.org_id = ?1 AND o.status = 'mismatch' AND o.credited_at IS NULL AND o.id LIKE ?2
          AND o.provider_session_id <> t.stripe_subscription_id
          AND t.status NOT IN ('canceled', 'incomplete_expired', 'incomplete')
        LIMIT 1`,
    )
    .bind(orgId, `${ID_PREFIX}%`)
    .first();
  return row !== null;
}

/**
 * Stripe never revives a subscription it has ended, but it may deliver an older event for one afterwards. The end is
 * noted, so such an event neither reopens a record nor brings the Team back. It is kept with the balance's notices,
 * under its own kind, which owners are not shown.
 */
export const SUBSCRIPTION_ENDED = 'subscription_ended';

export async function noteSubscriptionEnded(db: D1Database, input: { orgId: string; subscriptionId: string; now: number }): Promise<void> {
  await secondSubscriptionEnded(db, input.subscriptionId, input.now);
  const wallet = await createUsageCreditsStore(db).ensureWallet('org', input.orgId);
  await db
    .prepare(`INSERT INTO usage_notices (wallet_id, kind, scope_key, period_key, created_at) VALUES (?1, ?2, ?3, '', ?4) ON CONFLICT DO NOTHING`)
    .bind(wallet.id, SUBSCRIPTION_ENDED, input.subscriptionId, input.now)
    .run();
}

export async function subscriptionHasEnded(db: D1Database, orgId: string, subscriptionId: string): Promise<boolean> {
  const wallet = await createUsageCreditsStore(db).findWallet('org', orgId);
  if (wallet === undefined) return false;
  const row = await db
    .prepare('SELECT 1 FROM usage_notices WHERE wallet_id = ?1 AND kind = ?2 AND scope_key = ?3')
    .bind(wallet.id, SUBSCRIPTION_ENDED, subscriptionId)
    .first();
  return row !== null;
}
