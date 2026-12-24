import {
  FREE_CI_MS_PER_MONTH,
  FREE_STORAGE_BYTES,
  LOW_BALANCE_NOTICE_MICRO,
  PAID_STORAGE_BYTES,
  TEAM_GRACE_MS,
  TEAM_SEAT_MICRO_PER_MONTH,
  USAGE_CREDITS_NAME,
  type CiUsage,
  type UsageNotice,
} from '@galelight/usage-credits';
import { countMembers, findTeam, hasTeam } from './credit-checkout';
import { CAP_REFUSED } from './cap-refusals';
import { hasSecondSubscription, SUBSCRIPTION_ENDED } from './payment-exceptions';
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
  /** People in the organization, the owner included. More of them than seats means no one new can be added. */
  readonly members: number;
  /** A second Team subscription was paid and has not ended: someone is paying twice. */
  readonly secondSubscription: boolean;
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
  /** A funded balance with $2.00 or less left. */
  readonly lowBalance: boolean;
  /** A funded balance with nothing left: paid work stops; reading, cloning, pushing and the free CI minutes go on. */
  readonly outOfCredits: boolean;
  readonly ci: CiUsage;
  readonly storage: { readonly usedBytes: number; readonly includedBytes: number };
  /** Notices raised for this balance, newest first: a cap at 80%, or the balance at $2.00. */
  readonly notices: readonly Pick<UsageNotice, 'kind' | 'scopeKey' | 'periodKey' | 'createdAt'>[];
}

/** CI time for an account that has used none this month. */
export function emptyCiUsage(now: number = Date.now()): CiUsage {
  return { periodKey: new Date(now).toISOString().slice(0, 7), usedMs: 0, freeMs: FREE_CI_MS_PER_MONTH, freeRemainingMs: FREE_CI_MS_PER_MONTH };
}

export async function teamStatus(db: D1Database, orgId: string, now: number): Promise<TeamStatus> {
  const [team, people, extra] = await Promise.all([findTeam(db, orgId), countMembers(db, orgId), hasSecondSubscription(db, orgId)]);
  const counted = { members: people, secondSubscription: extra };
  if (team === null) {
    return { ...counted, active: false, status: 'none', seats: 1, seatPriceMicro: TEAM_SEAT_MICRO_PER_MONTH, currentPeriodEnd: null, cancelAtPeriodEnd: false, graceEndsAt: null };
  }
  return {
    ...counted,
    active: hasTeam(team, now),
    status: team.status,
    seats: team.seats,
    seatPriceMicro: TEAM_SEAT_MICRO_PER_MONTH,
    currentPeriodEnd: team.current_period_end,
    cancelAtPeriodEnd: team.cancel_at_period_end === 1,
    graceEndsAt: team.past_due_since === null ? null : team.past_due_since + TEAM_GRACE_MS,
  };
}

export async function usageCreditsStatus(db: D1Database, orgId: string, enforced: boolean, teamActive: boolean, now: number): Promise<UsageCreditsStatus> {
  // A balance row is made when credit is first added or first held, not by looking.
  const store = createUsageCreditsStore(db);
  const wallet = await store.findWallet('org', orgId);
  if (wallet === undefined) {
    return {
      name: USAGE_CREDITS_NAME,
      balanceMicro: 0,
      heldMicro: 0,
      availableMicro: 0,
      frozen: false,
      hasPaidDeposit: false,
      lowBalance: false,
      // Nothing was ever added, so there is nothing to spend. It matters only while work is refused for that.
      outOfCredits: enforced,
      ci: emptyCiUsage(now),
      storage: { usedBytes: 0, includedBytes: teamActive ? PAID_STORAGE_BYTES : FREE_STORAGE_BYTES },
      notices: [],
    };
  }
  // Writes a notice the first time it is due, and never again for the same cap and month, or the same deposit.
  await store.raiseNotices(wallet.id);
  const [ci, notices] = [await store.ciUsage(wallet.id), (await store.listNotices(wallet.id, 50)).filter((notice) => ![CAP_REFUSED, SUBSCRIPTION_ENDED].includes(notice.kind as string)).slice(0, 10)];
  return {
    name: USAGE_CREDITS_NAME,
    balanceMicro: wallet.balanceMicro,
    heldMicro: wallet.heldMicro,
    availableMicro: wallet.availableMicro,
    frozen: wallet.frozen,
    hasPaidDeposit: wallet.hasPaidDeposit,
    lowBalance: wallet.hasPaidDeposit && wallet.availableMicro <= LOW_BALANCE_NOTICE_MICRO,
    // Funded accounts are told as before. One that never paid is out only while work is refused for it.
    outOfCredits: (wallet.hasPaidDeposit || enforced) && wallet.availableMicro <= 0,
    ci,
    storage: { usedBytes: wallet.storageBytesUsed, includedBytes: wallet.hasPaidDeposit || teamActive ? PAID_STORAGE_BYTES : FREE_STORAGE_BYTES },
    notices: notices.map(({ kind, scopeKey, periodKey, createdAt }) => ({ kind, scopeKey, periodKey, createdAt })),
  };
}

/** Whole US cents, rounded down, and never below zero: the old fields count money a balance can spend. */
function wholeCents(micro: number): number {
  return Math.max(0, Math.floor(micro / 10_000));
}

/**
 * `enforced` is whether Usage Credits refuse work an account cannot pay for (`USAGE_CREDITS_ENFORCED`).
 *
 * The pound-and-pence wallet is retired and nothing here reads it. `tier`, `hardCap` and `balancePence` keep their
 * names for readers written before Usage Credits. They now say: no plan tier exists (`none`), the hard cap is on
 * exactly when Usage Credits are enforced, and the balance is the Usage Credits balance in whole US cents, with no
 * monthly allowance.
 */
export async function billingStatus(db: D1Database, orgId: string, enforced: boolean, now: number) {
  const [org, team] = await Promise.all([findOrganization(db, orgId), teamStatus(db, orgId, now)]);
  const usageCredits = await usageCreditsStatus(db, orgId, enforced, team.active, now);
  return {
    orgId,
    currency: 'USD' as const,
    tier: 'none' as const,
    seats: team.active ? team.seats : (org?.seats ?? 1),
    // SSO needs a Team. The flag follows the Team's state, grace included.
    samlSso: team.active,
    // The signed audit log is for everyone.
    b4AuditLog: true,
    hardCap: enforced,
    balancePence: {
      monthly: 0,
      topup: wholeCents(usageCredits.balanceMicro),
      held: wholeCents(usageCredits.heldMicro),
      available: Math.max(0, wholeCents(usageCredits.balanceMicro) - wholeCents(usageCredits.heldMicro)),
    },
    usageCredits: { ...usageCredits, enforced },
    team,
  };
}
