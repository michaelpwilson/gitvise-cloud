import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { ledgerTotals } from '../src/billing/ledger';
import type { GatewayEnv } from '../src/env';
import { bearer } from './support/auth';
import { httpEnv, testEnv, TEST_SECRETS } from './support/bindings';

const env: GatewayEnv = httpEnv();
const PATH = '/api/admin/billing/repair-negative';
const USAGE = { orgId: 'org-ab12', userId: 'u', tier: 'fast-3b', model: 'm', promptTokens: 1, completionTokens: 1 } as const;

function hex(): string {
  return crypto.randomUUID().replaceAll('-', '').slice(0, 16);
}

function call(body: unknown, token: string | null = TEST_SECRETS.GATEWAY_API_TOKEN, method = 'POST') {
  return app.request(
    PATH,
    {
      method,
      headers: { ...(token === null ? {} : bearer(token)), 'content-type': 'application/json' },
      ...(method === 'GET' ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    },
    env,
  );
}

async function makeNegative(orgId: string, pence: number): Promise<void> {
  await testEnv.D1.prepare('INSERT INTO organizations (id, name) VALUES (?, ?) ON CONFLICT (id) DO NOTHING').bind(orgId, orgId).run();
  const guard = testEnv.BILLING_GUARD.getByName(orgId);
  await guard.setHardCap(false);
  await guard.settle({ requestId: `req-${hex()}`, actualPence: pence, usage: { ...USAGE, orgId } });
  await guard.setHardCap(true);
}

describe('POST /api/admin/billing/repair-negative', () => {
  it('requires the operator token', async () => {
    expect((await call({ ref: 'r', orgId: 'org-ab12' }, null)).status).toBe(401);
    expect((await call({ ref: 'r', orgId: 'org-ab12' }, 'wrong')).status).toBe(401);
  });

  it('is POST only', async () => {
    expect((await call({}, TEST_SECRETS.GATEWAY_API_TOKEN, 'GET')).status).toBe(404);
  });

  it('rejects a missing or invalid ref and orgId', async () => {
    for (const body of [
      {},
      { orgId: 'org-ab12' },
      { ref: '', orgId: 'org-ab12' },
      { ref: 'bad ref!', orgId: 'org-ab12' },
      { ref: 5, orgId: 'org-ab12' },
      { ref: 'r' },
      { ref: 'r', orgId: 'nope' },
      { ref: 'r', orgId: 'org-xyz' },
      { ref: 'r', orgId: 'org-' },
      { ref: 'r', orgId: '../org-ab12' },
    ]) {
      expect((await call(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call('not json')).status).toBe(400);
  });

  it('repairs a negative top-up, writes the ledger adjustment, is idempotent, and keeps reconcile balanced', async () => {
    const orgId = `org-${hex()}`;
    await makeNegative(orgId, 7);
    const ref = `fix-${hex()}`;

    const first = await call({ ref, orgId });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ delta: 7, before: -7, after: 0 });

    const second = await call({ ref, orgId });
    expect(await second.json()).toEqual({ delta: 0, before: 0, after: 0 });

    expect((await testEnv.BILLING_GUARD.getByName(orgId).status()).topupPence).toBe(0);
    expect((await ledgerTotals(testEnv.D1, orgId)).topupPence).toBe(7);
    const row = await testEnv.D1.prepare("SELECT COUNT(*) AS n FROM credit_ledger WHERE org_id = ?1 AND kind = 'adjustment'").bind(orgId).first<{ n: number }>();
    expect(row?.n).toBe(1);
  });

  it('accepts a UUID org id and leaves a non-negative balance alone', async () => {
    const orgId = crypto.randomUUID();
    await testEnv.BILLING_GUARD.getByName(orgId).grant({ ref: 'g', bucket: 'topup', amountPence: 12 });
    const res = await call({ ref: `fix-${hex()}`, orgId });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ delta: 0, before: 12, after: 12 });
  });
});
