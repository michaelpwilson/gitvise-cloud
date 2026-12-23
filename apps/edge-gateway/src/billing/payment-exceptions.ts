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

export async function hasSecondSubscription(db: D1Database, orgId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT id FROM credit_orders WHERE org_id = ?1 AND status = 'mismatch' AND credited_at IS NULL AND id LIKE ?2 LIMIT 1`)
    .bind(orgId, `${ID_PREFIX}%`)
    .first();
  return row !== null;
}
