import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { createUsageCreditsStore } from '../src/billing/usage-credits';
import { httpEnv, testEnv, uniqueId } from './support/bindings';
import { addMember, registerAccount, type Account } from './support/auth';

/** Caps, the ledger and usage, as the billing pages read and set them. */

function call(env: GatewayEnv, account: Account, method: string, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    app.request(
      path,
      { method, headers: { 'content-type': 'application/json', cookie: account.cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      env,
    ),
  );
}

async function fund(orgId: string, micro: number): Promise<string> {
  const store = createUsageCreditsStore(testEnv.D1);
  const wallet = await store.ensureWallet('org', orgId);
  await store.creditDeposit({ walletId: wallet.id, userId: null, amountMicro: micro, idempotencyKey: `stripe:${uniqueId('pi')}` });
  return wallet.id;
}

const charge = (walletId: string, userId: string, micro: number, repoId: string | null = 'repo-1') => ({
  walletId,
  userId,
  repoId,
  type: 'prompt_charge' as const,
  rawCostMicro: micro - 100_000,
  markupMicro: 0,
  fixedFeeMicro: 100_000,
  idempotencyKey: `${uniqueId('run')}:0`,
});

describe('spend caps', () => {
  it('lets an owner set, change and remove a cap, and shows what has been spent against it', async () => {
    const env = httpEnv();
    const owner = await registerAccount(env);
    const walletId = await fund(owner.orgId, 20_000_000);
    const store = createUsageCreditsStore(testEnv.D1);

    const set = await call(env, owner, 'PUT', '/api/billing/caps', { repoId: 'repo-1', monthlyLimitMicro: 5_000_000 });
    expect(set.status).toBe(200);
    await store.settleCharge(charge(walletId, owner.userId, 1_000_000));

    const listed = (await (await call(env, owner, 'GET', '/api/billing/caps')).json()) as { caps: unknown[] };
    expect(listed.caps).toEqual([{ userId: null, repoId: 'repo-1', monthlyLimitMicro: 5_000_000, spentMicro: 1_000_000 }]);

    await call(env, owner, 'PUT', '/api/billing/caps', { repoId: 'repo-1', monthlyLimitMicro: 2_000_000 });
    await call(env, owner, 'PUT', '/api/billing/caps', { monthlyLimitMicro: 10_000_000 });
    const changed = (await (await call(env, owner, 'GET', '/api/billing/caps')).json()) as { caps: { monthlyLimitMicro: number }[] };
    expect(changed.caps.map((cap) => cap.monthlyLimitMicro)).toEqual([10_000_000, 2_000_000]);

    await call(env, owner, 'PUT', '/api/billing/caps', { repoId: 'repo-1', monthlyLimitMicro: null });
    const removed = (await (await call(env, owner, 'GET', '/api/billing/caps')).json()) as { caps: { repoId: string | null }[] };
    expect(removed.caps.map((cap) => cap.repoId)).toEqual([null]);
  });

  it('enforces the cap that was set: the next hold past it is refused', async () => {
    const env = httpEnv();
    const owner = await registerAccount(env);
    const walletId = await fund(owner.orgId, 20_000_000);
    await call(env, owner, 'PUT', '/api/billing/caps', { userId: owner.userId, monthlyLimitMicro: 500_000 });
    const store = createUsageCreditsStore(testEnv.D1);
    await expect(
      store.reserveBalanceHold({ walletId, userId: owner.userId, repoId: null, estimatedMicro: 600_000, idempotencyKey: `hold:${uniqueId('run')}:0` }),
    ).rejects.toMatchObject({ code: 'SPEND_CAP_REACHED' });
  });

  it('refuses a member, a cap for someone outside the organization, and a limit that is not whole micro-dollars', async () => {
    const env = httpEnv();
    const owner = await registerAccount(env);
    const member = await addMember(env, owner);
    const stranger = await registerAccount(env);
    expect((await call(env, member, 'PUT', '/api/billing/caps', { monthlyLimitMicro: 1_000_000 })).status).toBe(403);
    expect((await call(env, owner, 'PUT', '/api/billing/caps', { userId: stranger.userId, monthlyLimitMicro: 1_000_000 })).status).toBe(400);
    for (const monthlyLimitMicro of [-1, 1.5, '5', 2_000_000_000_000, undefined]) {
      expect((await call(env, owner, 'PUT', '/api/billing/caps', { monthlyLimitMicro })).status).toBe(400);
    }
    expect((await call(env, owner, 'PUT', '/api/billing/caps', { repoId: 'a b', monthlyLimitMicro: 1 })).status).toBe(400);
    // A cap is the caller's own organization's: the stranger sees none of the owner's.
    await call(env, owner, 'PUT', '/api/billing/caps', { monthlyLimitMicro: 1_000_000 });
    const theirs = (await (await call(env, stranger, 'GET', '/api/billing/caps')).json()) as { caps: unknown[] };
    expect(theirs.caps).toEqual([]);
  });
});

describe('ledger and usage', () => {
  it('shows a member their own rows and an owner every row, each with raw cost, markup, fee and total', async () => {
    const env = httpEnv();
    const owner = await registerAccount(env);
    const member = await addMember(env, owner);
    const walletId = await fund(owner.orgId, 20_000_000);
    const store = createUsageCreditsStore(testEnv.D1);
    await store.settleCharge(charge(walletId, owner.userId, 300_000));
    await store.settleCharge({ ...charge(walletId, member.userId, 210_000), rawCostMicro: 100_000, markupMicro: 10_000 });

    const all = (await (await call(env, owner, 'GET', '/api/billing/ledger')).json()) as { entries: Record<string, unknown>[] };
    expect(all.entries).toHaveLength(3);
    const own = (await (await call(env, member, 'GET', '/api/billing/ledger')).json()) as { entries: Record<string, unknown>[] };
    expect(own.entries).toHaveLength(1);
    expect(own.entries[0]).toMatchObject({ type: 'prompt_charge', userId: member.userId, rawCostMicro: 100_000, markupMicro: 10_000, fixedFeeMicro: 100_000, totalMicro: -210_000 });
    expect(own.entries[0]).not.toHaveProperty('metadataJson');

    const stranger = await registerAccount(env);
    const none = (await (await call(env, stranger, 'GET', '/api/billing/ledger')).json()) as { entries: unknown[] };
    expect(none.entries).toEqual([]);
  });

  it('adds up the month by kind, repository and member for an owner, and only their own for a member', async () => {
    const env = httpEnv();
    const owner = await registerAccount(env);
    const member = await addMember(env, owner);
    const walletId = await fund(owner.orgId, 20_000_000);
    const store = createUsageCreditsStore(testEnv.D1);
    await store.settleCharge(charge(walletId, owner.userId, 300_000, 'repo-1'));
    await store.settleCharge(charge(walletId, member.userId, 200_000, 'repo-2'));

    const whole = (await (await call(env, owner, 'GET', '/api/billing/usage')).json()) as { totalMicro: number; byKind: unknown[]; byMember: unknown[]; ci: { freeMs: number } };
    expect(whole.totalMicro).toBe(500_000);
    expect(whole.byKind).toEqual([{ key: 'prompt_charge', count: 2, spentMicro: 500_000 }]);
    expect(whole.byMember).toHaveLength(2);
    expect(whole.ci.freeMs).toBe(6_000_000);

    const mine = (await (await call(env, member, 'GET', '/api/billing/usage')).json()) as { totalMicro: number; byMember: { key: string }[] };
    expect(mine.totalMicro).toBe(200_000);
    expect(mine.byMember.map((line) => line.key)).toEqual([member.userId]);
  });
});

describe('billing status under Usage Credits', () => {
  it('reports CI minutes, storage, the low-balance notice once, and what stopped at zero', async () => {
    const env = httpEnv();
    const owner = await registerAccount(env);
    const walletId = await fund(owner.orgId, 5_000_000);
    const store = createUsageCreditsStore(testEnv.D1);
    const read = async () =>
      (await (await call(env, owner, 'GET', '/api/billing/status')).json()) as {
        b4AuditLog: boolean;
        usageCredits: { lowBalance: boolean; outOfCredits: boolean; ci: { freeRemainingMs: number }; storage: { usedBytes: number; includedBytes: number }; notices: { kind: string }[] };
      };

    const fresh = await read();
    expect(fresh.b4AuditLog).toBe(true);
    expect(fresh.usageCredits).toMatchObject({ lowBalance: false, outOfCredits: false, ci: { freeRemainingMs: 6_000_000 }, storage: { usedBytes: 0, includedBytes: 10_000_000_000 }, notices: [] });

    await store.settleCharge(charge(walletId, owner.userId, 3_500_000));
    const low = await read();
    expect(low.usageCredits.lowBalance).toBe(true);
    expect(low.usageCredits.notices.map((notice) => notice.kind)).toEqual(['low_balance']);
    expect((await read()).usageCredits.notices).toHaveLength(1);

    await store.settleCharge(charge(walletId, owner.userId, 1_500_000));
    expect((await read()).usageCredits).toMatchObject({ outOfCredits: true });
  });

  it('gives an account that never paid 1 GB of storage', async () => {
    const env = httpEnv();
    const owner = await registerAccount(env);
    const body = (await (await call(env, owner, 'GET', '/api/billing/status')).json()) as { usageCredits: { storage: { includedBytes: number }; outOfCredits: boolean } };
    expect(body.usageCredits.storage.includedBytes).toBe(1_000_000_000);
    expect(body.usageCredits.outOfCredits).toBe(false);
  });

  it('says out of credits for an empty balance only while credits are enforced', async () => {
    const owner = await registerAccount(httpEnv());
    const out = async (enforced: string) => {
      const env = httpEnv({ USAGE_CREDITS_ENFORCED: enforced });
      const body = (await (await call(env, owner, 'GET', '/api/billing/status')).json()) as { usageCredits: { outOfCredits: boolean } };
      return body.usageCredits.outOfCredits;
    };
    expect(await out('true')).toBe(true);
    expect(await out('false')).toBe(false);
  });
});
