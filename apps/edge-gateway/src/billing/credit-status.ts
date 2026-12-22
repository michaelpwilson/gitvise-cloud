import { TEAM_GRACE_MS, TEAM_SEAT_MICRO_PER_MONTH, USAGE_CREDITS_NAME } from '@galelight/usage-credits';
import type { BillingStatus as LegacyPenceStatus } from './billing-guard';
import { findTeam, hasTeam } from './credit-checkout';
import { findOrganization } from './ledger';
import { createUsageCreditsStore } from './usage-credits';

/**
 * What `GET /api/billing/status` answers: the organization's Galelight Usage Credits, in whole micro-USD, and its
 * Team. The first fields keep the shape the web app and the release checks already read.
 */
export interface TeamStatus {
  /** Whether Team features (SSO, 10 GB of storage) are on now. True through the seven days of grace. */
  readonly active: boolean;
  /** Stripe's subscription status, or `none` when the organization never had a Team. */
  readonly status: string;
  readonly seats: number;
  readonly seatPriceMicro: number;
  readonly currentPeriodEnd: number | null;
  readonly cancelAtPeriodEnd: boolean;
  /** When Team features turn off unless the failed payment is made, or null. */
  readonly graceEndsAt: number | null;
}

export interface UsageCreditsStatus {
  readonly name: string;
  readonly balanceMicro: number;
  readonly heldMicro: number;
  readonly availableMicro: number;
  /** True while a card dispute is open: paid work is paused. */
  readonly frozen: boolean;
  readonly hasPaidDeposit: boolean;
}

export async function teamStatus(db: D1Database, orgId: string, now: number): Promise<TeamStatus> {
  const team = await findTeam(db, orgId);
  if (team === null) {
    return { active: false, status: 'none', seats: 1, seatPriceMicro: TEAM_SEAT_MICRO_PER_MONTH, currentPeriodEnd: null, cancelAtPeriodEnd: false, graceEndsAt: null };
  }
  return {
    active: hasTeam(team, now),
    status: team.status,
    seats: team.seats,
    seatPriceMicro: TEAM_SEAT_MICRO_PER_MONTH,
    currentPeriodEnd: team.current_period_end,
    cancelAtPeriodEnd: team.cancel_at_period_end === 1,
    graceEndsAt: team.past_due_since === null ? null : team.past_due_since + TEAM_GRACE_MS,
  };
}

export async function usageCreditsStatus(db: D1Database, orgId: string): Promise<UsageCreditsStatus> {
  // Read only: a balance row is made when credit is first added or first held, not by looking.
  const wallet = await createUsageCreditsStore(db).findWallet('org', orgId);
  return {
    name: USAGE_CREDITS_NAME,
    balanceMicro: wallet?.balanceMicro ?? 0,
    heldMicro: wallet?.heldMicro ?? 0,
    availableMicro: wallet?.availableMicro ?? 0,
    frozen: wallet?.frozen ?? false,
    hasPaidDeposit: wallet?.hasPaidDeposit ?? false,
  };
}

export async function billingStatus(db: D1Database, orgId: string, legacy: LegacyPenceStatus, now: number) {
  const [org, team, usageCredits] = await Promise.all([findOrganization(db, orgId), teamStatus(db, orgId, now), usageCreditsStatus(db, orgId)]);
  return {
    orgId,
    currency: 'USD' as const,
    tier: org?.tier ?? 'none',
    seats: team.active ? team.seats : (org?.seats ?? 1),
    // SSO needs a Team. The flag follows the Team's state, grace included.
    samlSso: team.active,
    b4AuditLog: (org?.b4_audit_log_enabled ?? 0) === 1,
    hardCap: legacy.hardCap,
    balancePence: {
      monthly: legacy.monthlyPence,
      topup: legacy.topupPence,
      held: legacy.heldPence,
      available: legacy.availablePence,
    },
    usageCredits,
    team,
  };
}
