import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { PENCE_TO_MICRO_USD, retirePenceBalances } from '../src/billing/pence-retirement';
import { computeStripeSignature } from '../src/billing/stripe';
import { createUsageCreditsStore } from '../src/billing/usage-credits';
import { httpEnv, testEnv, TEST_SECRETS, uniqueId } from './support/bindings';
import { registerAccount, type Account } from './support/auth';

/** The pound-and-pence wallet is retired: nothing the product answers comes from it. */

async function status(env: GatewayEnv, account: Account) {
  const response = await app.request('/api/billing/status', { headers: { cookie: account.cookie } }, env);
  return (await response.json()) as {
    tier: string;
    hardCap: boolean;
    currency: string;
    balancePence: { monthly: number; topup: number; held: number; available: number };
    usageCredits: { balanceMicro: number };
  };
}

async function setPence(orgId: string, monthly: number, topup: number): Promise<void> {
  await testEnv.D1.prepare('UPDATE organizations SET monthly_credits_remaining_pence = ?2, topup_credits_remaining_pence = ?3 WHERE id = ?1').bind(orgId, monthly, topup).run();
}

describe('billing status after the pence wallet', () => {
  it('never reports the old wallet: an organization that owed 1,249 pence shows zero, not a negative balance', async () => {
    const env = httpEnv();
    const owner = await registerAccount(env);
    await setPence(owner.orgId, 0, -1249);
    // The old guard can hold a debt too. Spend past an empty wallet on it, as metered model calls used to.
    const guard = testEnv.BILLING_GUARD.getByName(owner.orgId);
    await guard.setHardCap(false);
    await guard.reserve({ requestId: 'old-1', estimatePence: 1249 });
    await guard.settle({ requestId: 'old-1', actualPence: 1249, usage: { orgId: owner.orgId, userId: owner.userId, tier: 'fast-3b', model: 'm', promptTokens: 1, completionTokens: 1 } });

    const body = await status(env, owner);
    expect(body.balancePence).toEqual({ monthly: 0, topup: 0, held: 0, available: 0 });
    expect(body.currency).toBe('USD');
    expect(body.tier).toBe('none');
  });

  it('mirrors Usage Credits in whole US cents, rounded down, with holds taken off what is available', async () => {
    const env = httpEnv();
    const owner = await registerAccount(env);
    const store = createUsageCreditsStore(testEnv.D1);
    const wallet = await store.ensureWallet('org', owner.orgId);
    await store.creditDeposit({ walletId: wallet.id, userId: null, amountMicro: 20_000_000, idempotencyKey: `stripe:${uniqueId('pi')}` });
    await store.settleCharge({ walletId: wallet.id, userId: null, repoId: null, type: 'prompt_charge', rawCostMicro: 4_999, markupMicro: 0, fixedFeeMicro: 100_000, idempotencyKey: `${uniqueId('run')}:0` });
    await store.reserveBalanceHold({ walletId: wallet.id, userId: null, repoId: null, estimatedMicro: 1_500_000, idempotencyKey: `hold:${uniqueId('run')}:0` });

    const body = await status(env, owner);
    // $19.895001 on the balance, $1.50 held.
    expect(body.balancePence).toEqual({ monthly: 0, topup: 1989, held: 150, available: 1839 });
    expect(body.usageCredits.balanceMicro).toBe(19_895_001);
  });

  it('says the hard cap is on exactly when Usage Credits are enforced', async () => {
    const owner = await registerAccount(httpEnv());
    expect((await status(httpEnv(), owner)).hardCap).toBe(false);
    expect((await status(httpEnv({ USAGE_CREDITS_ENFORCED: 'true' }), owner)).hardCap).toBe(true);
  });
});

describe('carrying old balances over', () => {
  it('turns bought pence into Usage Credits at 1p to $0.0125, once, and drops the monthly plan allowance', async () => {
    const owner = await registerAccount(httpEnv());
    await setPence(owner.orgId, 900, 1500);
    const store = createUsageCreditsStore(testEnv.D1);

    const first = await retirePenceBalances(testEnv.D1, store, [owner.orgId]);
    expect(first).toEqual({ organizations: 1, carriedMicro: 1500 * PENCE_TO_MICRO_USD, droppedNegative: 0 });
    await setPence(owner.orgId, 0, 1500);
    await retirePenceBalances(testEnv.D1, store, [owner.orgId]);

    const wallet = await store.findWallet('org', owner.orgId);
    expect(wallet).toMatchObject({ balanceMicro: 18_750_000, hasPaidDeposit: false });
    const ledger = await store.listLedger(wallet?.id ?? '');
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ type: 'manual_correction', totalMicro: 18_750_000, idempotencyKey: `manual:pence-carryover:${owner.orgId}` });
    expect(JSON.parse(ledger[0]?.metadataJson ?? '{}')).toMatchObject({ topup_pence: 1500, monthly_pence_dropped: 900, micro_usd_per_penny: 12_500 });
    const row = await testEnv.D1.prepare('SELECT monthly_credits_remaining_pence AS m, topup_credits_remaining_pence AS t FROM organizations WHERE id = ?1').bind(owner.orgId).first();
    expect(row).toEqual({ m: 0, t: 0 });
    expect(await store.findDrift()).toEqual([]);
  });

  it('drops a debt to zero: no charge is made for it, and the old figure is cleared', async () => {
    const owner = await registerAccount(httpEnv());
    await setPence(owner.orgId, 0, -1249);
    const store = createUsageCreditsStore(testEnv.D1);
    const outcome = await retirePenceBalances(testEnv.D1, store, [owner.orgId]);
    expect(outcome).toEqual({ organizations: 1, carriedMicro: 0, droppedNegative: 1 });
    expect((await store.findWallet('org', owner.orgId))?.balanceMicro ?? 0).toBe(0);
    const row = await testEnv.D1.prepare('SELECT topup_credits_remaining_pence AS t FROM organizations WHERE id = ?1').bind(owner.orgId).first();
    expect(row).toEqual({ t: 0 });
  });
});

describe('the retired purchase paths', () => {
  it('answers 410 on the old checkout, naming the routes that replaced it', async () => {
    const env = httpEnv({ STRIPE_SECRET_KEY: 'sk_test_fake', BILLING_RETURN_URL: 'https://web.example.test' });
    const owner = await registerAccount(env);
    for (const body of [{ kind: 'topup' }, { kind: 'subscription', tier: 'pro' }]) {
      const response = await app.request('/api/billing/checkout', { method: 'POST', headers: { 'content-type': 'application/json', cookie: owner.cookie }, body: JSON.stringify(body) }, env);
      expect(response.status).toBe(410);
      expect(((await response.json()) as { error: { message: string } }).error.message).toMatch(/\/api\/billing\/topup/);
    }
  });

  it('credits nothing for an old pence top-up or plan event, and still acknowledges it', async () => {
    const env = httpEnv();
    const owner = await registerAccount(env);
    const deliver = async (event: Record<string, unknown>) => {
      const payload = JSON.stringify({ livemode: false, ...event });
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = await computeStripeSignature(TEST_SECRETS.STRIPE_WEBHOOK_SECRET, timestamp, payload);
      return app.request('/api/webhooks/stripe', { method: 'POST', headers: { 'stripe-signature': `t=${timestamp},v1=${signature}` }, body: payload }, env);
    };
    const topup = await deliver({ id: uniqueId('evt'), type: 'checkout.session.completed', data: { object: { id: 'cs_old', mode: 'payment', payment_status: 'paid', client_reference_id: owner.orgId, metadata: { kind: 'topup', orgId: owner.orgId, creditPence: '1500' } } } });
    expect(topup.status).toBe(200);
    const plan = await deliver({ id: uniqueId('evt'), type: 'invoice.paid', data: { object: { id: 'in_1', subscription: 'sub_old', customer: 'cus_old' } } });
    expect(plan.status).toBe(200);

    expect((await status(env, owner)).balancePence).toEqual({ monthly: 0, topup: 0, held: 0, available: 0 });
    expect(await testEnv.BILLING_GUARD.getByName(owner.orgId).status()).toMatchObject({ topupPence: 0, monthlyPence: 0 });
    expect((await status(env, owner)).tier).toBe('none');
  });
});

describe('onboarding after the pound plans', () => {
  it('never sends a new account to a plan picker or a checkout, whatever its old tier and plan choice say', async () => {
    const { onboardingStep } = await import('../src/onboarding/state');
    const base = { tier: 'none' as const, planChoice: null, seatChoice: 1, checkoutStartedAt: null, passkeyRequired: true, passkeys: 0 };
    for (const state of [base, { ...base, planChoice: 'pro' as const }, { ...base, planChoice: 'pro' as const, checkoutStartedAt: 5 }]) {
      expect(onboardingStep(state as never)).toBe('passkey');
      expect(onboardingStep({ ...state, passkeys: 1 } as never)).toBe('done');
    }
    expect(onboardingStep({ ...base, passkeyRequired: false } as never)).toBe('done');
  });
});
