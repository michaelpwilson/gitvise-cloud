import { SandboxBusyError } from '@galelight/adapter-cloudflare';
import { GalelightError } from '@galelight/core';
import { ciHoldEstimateMicro } from '@galelight/usage-credits';
import { createUsageCreditsStore, usageCreditsEnforced } from './usage-credits';

/**
 * CI container time against Galelight Usage Credits. A CI step reaches the gateway as a sandbox run that says it is
 * CI (`ci` on the request). While Usage Credits are enforced, the run's time, from container start to stop, counts
 * against the organization's 100 free minutes for the UTC month, and the part past them is charged at 1.25 times the
 * container's cost.
 *
 * Before a run that could go past the free minutes, credit is set aside for up to ten minutes of it. With too little
 * credit the run is refused with 402 before a container starts, and the job reports "Out of credits".
 */

export interface CiBilling {
  readonly runId: string;
  readonly window: string;
  readonly userId: string | null;
}

/** Id characters only, and no colon: a colon would let a caller shape another posting's key. */
const CI_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The CI identity on a sandbox request, checked. Undefined when the run is not CI. */
export function ciBillingOf(value: unknown): CiBilling | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null) throw new GalelightError('INVALID_REQUEST', 'ci must be an object');
  const ci = value as { runId?: unknown; window?: unknown; userId?: unknown };
  if (typeof ci.runId !== 'string' || !CI_ID.test(ci.runId)) throw new GalelightError('INVALID_REQUEST', 'ci.runId must be an identifier');
  if (typeof ci.window !== 'string' || !CI_ID.test(ci.window)) throw new GalelightError('INVALID_REQUEST', 'ci.window must be an identifier');
  if (ci.userId !== undefined && (typeof ci.userId !== 'string' || !CI_ID.test(ci.userId))) {
    throw new GalelightError('INVALID_REQUEST', 'ci.userId must be an identifier');
  }
  return { runId: ci.runId, window: ci.window, userId: ci.userId ?? null };
}

export interface CiRun extends CiBilling {
  readonly orgId: string;
  readonly repoId: string | null;
  /** The longest the run may take. The hold covers up to ten minutes of it. */
  readonly timeoutMs: number;
}

/**
 * Runs `run` as metered CI time. Off unless `USAGE_CREDITS_ENFORCED` is exactly `true`. Throws `UsageCreditsRefusal`
 * (402) before `run` is called when the run could cost credit the organization does not have.
 */
export async function meterCiRun<T>(
  env: { readonly D1: D1Database; readonly USAGE_CREDITS_ENFORCED?: string | undefined },
  ci: CiRun,
  run: () => Promise<T>,
  now: () => number = Date.now,
): Promise<T> {
  if (!usageCreditsEnforced(env)) return run();
  const store = createUsageCreditsStore(env.D1);
  const wallet = await store.ensureWallet('org', ci.orgId);
  const { freeRemainingMs } = await store.ciUsage(wallet.id);
  const paidMs = Math.max(0, ci.timeoutMs - freeRemainingMs);
  // Each attempt has its own hold: a retried job must set credit aside again, not find the last attempt's closed hold.
  const hold =
    paidMs === 0
      ? undefined
      : await store.reserveBalanceHold({
          walletId: wallet.id,
          userId: ci.userId,
          repoId: ci.repoId,
          estimatedMicro: ciHoldEstimateMicro(paidMs),
          idempotencyKey: `hold:ci:${ci.runId}:${ci.window}:${crypto.randomUUID()}`,
        });

  const startedAtMs = now();
  let noSandbox = false;
  try {
    return await run();
  } catch (error) {
    noSandbox = error instanceof SandboxBusyError;
    throw error;
  } finally {
    // The container ran whether or not the step passed, so its time counts either way. With no free sandbox there was
    // none: the hold goes back, and the window's one record is left for the run that does happen.
    try {
      if (noSandbox) {
        if (hold !== undefined) await store.releaseHold(hold.holdId);
      } else {
        await store.recordCiTime({
          walletId: wallet.id,
          userId: ci.userId,
          repoId: ci.repoId,
          idempotencyKey: `ci:${ci.runId}:${ci.window}`,
          startedAtMs,
          stoppedAtMs: Math.max(startedAtMs, now()),
          holdId: hold?.holdId ?? null,
        });
      }
    } catch (error) {
      console.error(
        JSON.stringify({ event: 'usage_credits.ci_meter_failed', runId: ci.runId, window: ci.window, reason: error instanceof Error ? error.message : String(error) }),
      );
      // The hold would expire on its own in fifteen minutes; letting it go now frees the credit at once.
      if (hold !== undefined) await store.releaseHold(hold.holdId).catch(() => undefined);
    }
  }
}
