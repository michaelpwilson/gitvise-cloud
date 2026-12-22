import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { createUsageCreditsStore } from '../src/billing/usage-credits';
import { testEnv, uniqueId, httpEnv, TEST_SECRETS } from './support/bindings';
import { bearer, mintKey, registerAccount } from './support/auth';

/**
 * The billing routes that every credential check guards. Top-ups, Teams and the webhook's handling of each event are
 * in ./usage-credits-payments.test.ts; the retired pence wallet is in ./pence-retirement.test.ts.
 */
describe('HTTP routes', () => {
  const env: GatewayEnv = httpEnv();

  it('GET /api/health answers without a token', async () => {
    const response = await app.request('/api/health', {}, env);
    expect(response.status).toBe(200);
    // The flag is presence only. The env here has no audit key, so it reports false.
    expect(await response.json()).toEqual({ ok: true, auditSigningConfigured: false, version: { app: null, gateway: null } });
  });

  it('GET /api/billing/status needs a tenant credential and reports the caller’s own org only', async () => {
    const account = await registerAccount(env);
    const other = await registerAccount(env);
    const store = createUsageCreditsStore(testEnv.D1);
    for (const [orgId, micro] of [[account.orgId, 15_000_000], [other.orgId, 40_000_000]] as const) {
      const wallet = await store.ensureWallet('org', orgId);
      await store.creditDeposit({ walletId: wallet.id, userId: null, amountMicro: micro, idempotencyKey: `stripe:${uniqueId('pi')}` });
    }
    const url = '/api/billing/status';

    expect((await app.request(url, {}, env)).status).toBe(401);
    // The operator token is not a tenant credential.
    expect((await app.request(url, { headers: bearer(TEST_SECRETS.GATEWAY_API_TOKEN) }, env)).status).toBe(401);

    const key = await mintKey(env, account);
    const authorised = await app.request(url, { headers: bearer(key.key) }, env);
    expect(authorised.status).toBe(200);
    const body = (await authorised.json()) as { orgId: string; balancePence: { topup: number; available: number }; usageCredits: { balanceMicro: number } };
    expect(body.orgId).toBe(account.orgId);
    expect(body.usageCredits.balanceMicro).toBe(15_000_000);
    expect(body.balancePence).toMatchObject({ topup: 1500, available: 1500 });

    // A query string naming another org changes nothing.
    const spoofed = await app.request(`${url}?orgId=${other.orgId}`, { headers: bearer(key.key) }, env);
    expect(((await spoofed.json()) as { orgId: string }).orgId).toBe(account.orgId);
  });

  it('the webhook refuses a bad signature and a missing webhook secret', async () => {
    const payload = JSON.stringify({ id: uniqueId('evt'), type: 'checkout.session.completed', livemode: false, data: { object: {} } });
    const badSignature = await app.request(
      '/api/webhooks/stripe',
      { method: 'POST', headers: { 'stripe-signature': `t=${Math.floor(Date.now() / 1000)},v1=00` }, body: payload },
      env,
    );
    expect(badSignature.status).toBe(400);

    const unconfigured = await app.request(
      '/api/webhooks/stripe',
      { method: 'POST', headers: { 'stripe-signature': 't=1,v1=00' }, body: payload },
      { ...env, STRIPE_WEBHOOK_SECRET: undefined } as unknown as GatewayEnv,
    );
    expect(unconfigured.status).toBe(503);
  });
});
