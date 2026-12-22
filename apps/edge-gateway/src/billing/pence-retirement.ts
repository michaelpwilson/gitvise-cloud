import type { UsageCreditsStore } from '@galelight/usage-credits';

/**
 * The pound-and-pence wallet is retired. Galelight Usage Credits, in US dollars, are the only balance. This carries
 * what an organization had left in the old wallet across, once.
 *
 * The rulings, since the billing spec does not say:
 * - Pence an organization bought as a top-up become Usage Credits at £1.00 = $1.25, so one penny is 12,500
 *   micro-USD. They are posted as a manual correction, not a deposit, so they do not make the account a funded one.
 * - The monthly plan allowance came with the pound plans and ends with them. It is not carried.
 * - A debt (a balance below zero) is dropped to zero. No charge is made for it.
 */
export const PENCE_TO_MICRO_USD = 12_500;

/** How many organizations one run settles. The timer runs again in fifteen minutes for the rest. */
const BATCH = 200;

export interface PenceRetirement {
  readonly organizations: number;
  readonly carriedMicro: number;
  readonly droppedNegative: number;
}

interface OldBalance {
  readonly id: string;
  readonly monthly: number;
  readonly topup: number;
}

/**
 * Settles every organization that still has a figure in the old wallet's columns, or only those named. Safe to run
 * again: the correction is keyed by organization, so it posts once, and a settled organization has zeros.
 */
export async function retirePenceBalances(db: D1Database, store: UsageCreditsStore, orgIds?: readonly string[]): Promise<PenceRetirement> {
  const select = `SELECT id, monthly_credits_remaining_pence AS monthly, topup_credits_remaining_pence AS topup FROM organizations
                  WHERE (monthly_credits_remaining_pence != 0 OR topup_credits_remaining_pence != 0)`;
  const rows: OldBalance[] = [];
  if (orgIds === undefined) {
    rows.push(...(await db.prepare(`${select} LIMIT ${BATCH}`).all<OldBalance>()).results);
  } else {
    for (const orgId of orgIds.slice(0, BATCH)) {
      const row = await db.prepare(`${select} AND id = ?1`).bind(orgId).first<OldBalance>();
      if (row !== null) rows.push(row);
    }
  }

  let carriedMicro = 0;
  let droppedNegative = 0;
  for (const row of rows) {
    if (row.topup > 0) {
      const wallet = await store.ensureWallet('org', row.id);
      const posted = await store.postAdjustment({
        walletId: wallet.id,
        userId: null,
        type: 'manual_correction',
        amountMicro: row.topup * PENCE_TO_MICRO_USD,
        idempotencyKey: `manual:pence-carryover:${row.id}`,
        metadata: { reason: 'pence_wallet_retired', topup_pence: row.topup, monthly_pence_dropped: Math.max(row.monthly, 0), micro_usd_per_penny: PENCE_TO_MICRO_USD },
      });
      if (!posted.duplicate) carriedMicro += row.topup * PENCE_TO_MICRO_USD;
    } else if (row.topup < 0 || row.monthly < 0) {
      droppedNegative += 1;
      console.log(JSON.stringify({ event: 'billing.pence_debt_dropped', orgId: row.id, topupPence: row.topup, monthlyPence: row.monthly }));
    }
    // Cleared only after the credit is posted, so a failure in between is retried and the key stops a second credit.
    await db
      .prepare('UPDATE organizations SET monthly_credits_remaining_pence = 0, topup_credits_remaining_pence = 0, updated_at = unixepoch() WHERE id = ?1')
      .bind(row.id)
      .run();
  }
  return { organizations: rows.length, carriedMicro, droppedNegative };
}
