import { describe, expect, it } from 'vitest';
import { billStorage } from '../src/billing/storage-billing';
import type { GatewayEnv } from '../src/env';
import { verifyInternalSignature } from '../src/internal/signature';
import { httpEnv, TEST_SECRETS, testEnv, uniqueId } from './support/bindings';

const GB = 1_000_000_000;
const db = () => testEnv.D1;

/** An apps/api that answers the storage sample, and records what it was asked. */
function api(reply: () => Response) {
  const calls: { url: string; headers: Headers; body: Uint8Array }[] = [];
  const env = (enforced: string): GatewayEnv =>
    httpEnv({
      USAGE_CREDITS_ENFORCED: enforced,
      GitViseApiContainer: {
        getByName: () => ({
          fetch: async (request: Request) => {
            calls.push({ url: request.url, headers: request.headers, body: new Uint8Array(await request.arrayBuffer()) });
            return reply();
          },
        }),
      } as unknown as GatewayEnv['GitViseApiContainer'],
    });
  return { calls, env };
}

const sampled = () => new Response(JSON.stringify({ sampled: 1, skipped: 0, failed: 0 }), { status: 200 });

/** An organization's balance, with one sample of what it stored on a day. */
async function stored(day: string, bytes: number, balanceMicro = 10_000_000): Promise<string> {
  const walletId = uniqueId('wallet');
  await db().batch([
    db()
      .prepare("INSERT INTO wallets (id, owner_type, owner_id, balance_micro, updated_at) VALUES (?1, 'org', ?2, ?3, 1)")
      .bind(walletId, uniqueId('org'), balanceMicro),
    db().prepare('INSERT INTO storage_samples (wallet_id, day, bytes) VALUES (?1, ?2, ?3)').bind(walletId, day, bytes),
  ]);
  return walletId;
}

const money = async (walletId: string) => ({
  balance: (await db().prepare('SELECT balance_micro AS b FROM wallets WHERE id = ?1').bind(walletId).first<{ b: number }>())!.b,
  rows: (await db().prepare('SELECT type, total_micro AS total FROM ledger_entries WHERE wallet_id = ?1').bind(walletId).all()).results,
});

const at = (iso: string) => Date.parse(iso);

describe('the storage calls before Usage Credits are live', () => {
  it('asks apps/api for nothing and charges nothing, whatever the enforcement switch says', async () => {
    const walletId = await stored('2031-01-15', 100 * GB);
    const { calls, env } = api(sampled);
    for (const enforced of ['true', 'false']) await billStorage(env(enforced), at('2031-02-01T00:15:00Z'), false);
    expect(calls).toEqual([]);
    expect(await money(walletId)).toEqual({ balance: 10_000_000, rows: [] });
  });
});

describe('the daily storage sample', () => {
  it('is one signed call a day, made again later the same day after a failure', async () => {
    let status = 503;
    const { calls, env } = api(() => (status === 200 ? sampled() : new Response(null, { status })));
    const tick = (time: string) => billStorage(env('false'), at(time), true);

    await expect(tick('2032-03-05T00:00:00Z')).rejects.toThrow('503');
    status = 200;
    await tick('2032-03-05T00:15:00Z');
    await tick('2032-03-05T00:30:00Z');
    expect(calls).toHaveLength(2);
    expect(new URL(calls[1]!.url).pathname).toBe('/internal/billing/storage-sample');
    expect(
      await verifyInternalSignature({
        secret: TEST_SECRETS.INTERNAL_GATEWAY_SECRET,
        method: 'POST',
        pathAndQuery: '/internal/billing/storage-sample',
        headers: calls[1]!.headers,
        body: calls[1]!.body,
      }),
    ).toBe(true);
    await tick('2032-03-06T00:00:00Z');
    expect(calls).toHaveLength(3);
  });

  it('is made again when some workspaces were not sampled', async () => {
    const { calls, env } = api(() => new Response('{"sampled":1,"skipped":0,"failed":1}', { status: 200 }));
    for (const time of ['2032-04-05T00:00:00Z', '2032-04-05T00:15:00Z']) {
      await expect(billStorage(env('false'), at(time), true)).rejects.toThrow('every workspace');
    }
    expect(calls).toHaveLength(2);
  });
});

describe('the monthly storage charge', () => {
  it('charges the month before once, and again changes nothing even with its marker gone', async () => {
    const over = await stored('2033-05-10', 3 * GB);
    const within = await stored('2033-05-10', GB);
    const thisMonth = await stored('2033-06-01', 3 * GB);
    const { env } = api(sampled);

    await billStorage(env('true'), at('2033-06-01T00:00:00Z'), true);
    await billStorage(env('true'), at('2033-06-01T00:15:00Z'), true);
    await testEnv.KV_ENTRIES.getByName('storage-charge:2033-05').delete();
    await billStorage(env('true'), at('2033-06-02T00:00:00Z'), true);

    // 2 GB over the free 1 GB, at $0.05 each.
    expect(await money(over)).toEqual({ balance: 9_900_000, rows: [{ type: 'storage_overage', total: -100_000 }] });
    expect((await money(within)).rows).toEqual([]);
    expect((await money(thisMonth)).rows).toEqual([]);
  });

  it('charges nothing while credits are not enforced', async () => {
    const walletId = await stored('2034-05-10', 3 * GB);
    const { env } = api(sampled);
    await billStorage(env('false'), at('2034-06-01T00:00:00Z'), true);
    expect((await money(walletId)).rows).toEqual([]);
  });
});

/** The first sample ever is taken on the day Usage Credits go live. What was stored before then is not billed. */
describe('the first storage bill', () => {
  const clear = () => db().prepare('DELETE FROM storage_samples').run();
  const sampleAlso = (walletId: string, day: string, bytes: number) =>
    db().prepare('INSERT INTO storage_samples (wallet_id, day, bytes) VALUES (?1, ?2, ?3)').bind(walletId, day, bytes).run();

  it('charges nothing for a month sampling began part way through, and the month after in full', async () => {
    await clear();
    const walletId = await stored('2036-12-24', 3 * GB);
    await sampleAlso(walletId, '2037-01-10', 3 * GB);
    const { env } = api(sampled);

    await billStorage(env('true'), at('2037-01-01T00:00:00Z'), true);
    expect(await money(walletId)).toEqual({ balance: 10_000_000, rows: [] });

    await billStorage(env('true'), at('2037-02-01T00:00:00Z'), true);
    expect(await money(walletId)).toEqual({ balance: 9_900_000, rows: [{ type: 'storage_overage', total: -100_000 }] });
  });

  it('charges the first month when sampling covered it from the 1st', async () => {
    await clear();
    const walletId = await stored('2038-05-01', 3 * GB);
    const { env } = api(sampled);
    await billStorage(env('true'), at('2038-06-01T00:00:00Z'), true);
    expect((await money(walletId)).rows).toEqual([{ type: 'storage_overage', total: -100_000 }]);
  });
});
