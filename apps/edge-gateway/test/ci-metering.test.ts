import { describe, expect, it } from 'vitest';
import { UsageCreditsRefusal } from '@galelight/usage-credits';
import { ciBillingOf, meterCiRun } from '../src/billing/ci-metering';
import { createUsageCreditsStore } from '../src/billing/usage-credits';
import { testEnv, uniqueId } from './support/bindings';

const MINUTE = 60_000;
const ON = { D1: testEnv.D1, USAGE_CREDITS_ENFORCED: 'true' };

/** A clock the run moves: the container "runs" for `minutes` between the two readings. */
function runFor(minutes: number, start = Date.UTC(2026, 11, 15, 12)) {
  let now = start;
  return {
    now: () => now,
    run: async () => {
      now += minutes * MINUTE;
      return 'ran';
    },
  };
}

async function orgWith(micro: number): Promise<{ orgId: string; walletId: string }> {
  const orgId = uniqueId('org');
  const store = createUsageCreditsStore(testEnv.D1);
  const wallet = await store.ensureWallet('org', orgId);
  if (micro > 0) await store.creditDeposit({ walletId: wallet.id, userId: null, amountMicro: micro, idempotencyKey: `stripe:${uniqueId('pi')}` });
  return { orgId, walletId: wallet.id };
}

const ci = (orgId: string, window: string, timeoutMs = 10 * MINUTE) => ({ orgId, repoId: 'repo-1', userId: null, runId: `run-${orgId}`, window, timeoutMs });

describe('CI time on the gateway', () => {
  it('meters nothing unless Usage Credits are enforced', async () => {
    const { orgId, walletId } = await orgWith(0);
    const clock = runFor(500);
    expect(await meterCiRun({ D1: testEnv.D1 }, ci(orgId, 'job-1'), clock.run, clock.now)).toBe('ran');
    expect((await createUsageCreditsStore(testEnv.D1).ciUsage(walletId)).usedMs).toBe(0);
  });

  it('runs free on an empty balance inside the 100 minutes, and counts the time', async () => {
    const { orgId, walletId } = await orgWith(0);
    const store = createUsageCreditsStore(testEnv.D1);
    const clock = runFor(4);
    expect(await meterCiRun(ON, ci(orgId, 'job-1'), clock.run, clock.now)).toBe('ran');
    expect(await store.listLedger(walletId)).toEqual([]);
    expect(await store.readWallet(walletId)).toMatchObject({ heldMicro: 0 });
    const { results } = await testEnv.D1.prepare('SELECT duration_ms, free_ms FROM ci_usage WHERE wallet_id = ?1').bind(walletId).all();
    expect(results).toEqual([{ duration_ms: 4 * MINUTE, free_ms: 4 * MINUTE }]);
  });

  it('refuses a job with 402 before it starts when the free minutes are gone and there is no credit', async () => {
    const { orgId, walletId } = await orgWith(0);
    const store = createUsageCreditsStore(testEnv.D1);
    await store.recordCiTime({ walletId, userId: null, repoId: null, idempotencyKey: `ci:${uniqueId('seed')}:0`, startedAtMs: Date.now() - 100 * MINUTE, stoppedAtMs: Date.now() });
    let ran = false;
    const attempt = meterCiRun(ON, ci(orgId, 'job-2'), async () => {
      ran = true;
      return 'ran';
    });
    await expect(attempt).rejects.toBeInstanceOf(UsageCreditsRefusal);
    await expect(attempt).rejects.toMatchObject({ status: 402, code: 'INSUFFICIENT_CREDITS' });
    expect(ran).toBe(false);
  });

  it('holds credit for paid time, charges what ran at 1.25 times the container cost, and leaves nothing held', async () => {
    const { orgId, walletId } = await orgWith(5_000_000);
    const store = createUsageCreditsStore(testEnv.D1);
    const start = Date.now();
    await store.recordCiTime({ walletId, userId: null, repoId: null, idempotencyKey: `ci:${uniqueId('seed')}:0`, startedAtMs: start - 100 * MINUTE, stoppedAtMs: start });
    const clock = runFor(5, start);
    let heldDuringRun = 0;
    await meterCiRun(ON, ci(orgId, 'job-3'), async () => {
      heldDuringRun = (await store.readWallet(walletId))?.heldMicro ?? 0;
      return clock.run();
    }, clock.now);
    expect(heldDuringRun).toBe(26_880);
    expect(await store.readWallet(walletId)).toMatchObject({ heldMicro: 0, balanceMicro: 5_000_000 - 13_440 });
    expect((await store.listLedger(walletId, { limit: 1 }))[0]).toMatchObject({ type: 'ci_charge', totalMicro: -13_440, idempotencyKey: `ci:run-${orgId}:job-3`, repoId: 'repo-1' });
    expect(await store.findDrift()).toEqual([]);
  });

  it('counts the time and lets the hold go when the job throws', async () => {
    const { orgId, walletId } = await orgWith(5_000_000);
    const store = createUsageCreditsStore(testEnv.D1);
    const start = Date.now();
    await store.recordCiTime({ walletId, userId: null, repoId: null, idempotencyKey: `ci:${uniqueId('seed')}:0`, startedAtMs: start - 100 * MINUTE, stoppedAtMs: start });
    let now = start;
    const failing = meterCiRun(ON, ci(orgId, 'job-4'), async () => {
      now += 2 * MINUTE;
      throw new Error('container died');
    }, () => now);
    await expect(failing).rejects.toThrow('container died');
    expect(await store.readWallet(walletId)).toMatchObject({ heldMicro: 0, balanceMicro: 5_000_000 - 5_376 });
  });

  it('reads the CI identity from the request body, and refuses one that could forge another posting’s key', () => {
    expect(ciBillingOf(undefined)).toBeUndefined();
    expect(ciBillingOf({ runId: 'run-7', window: 'job-1' })).toEqual({ runId: 'run-7', window: 'job-1', userId: null });
    expect(ciBillingOf({ runId: 'run-7', window: 'job-1', userId: 'usr-1' })).toMatchObject({ userId: 'usr-1' });
    for (const bad of [{ runId: 'a:b', window: 'x' }, { runId: '', window: 'x' }, { runId: 'run', window: 'x'.repeat(200) }, { runId: 1, window: 'x' }, 'ci']) {
      expect(() => ciBillingOf(bad)).toThrow();
    }
  });
});
