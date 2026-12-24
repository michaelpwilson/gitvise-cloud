import { FREE_STORAGE_BYTES, isPaidAccount, type OwnerType } from '@galelight/usage-credits';
import { USAGE_CREDITS_LIVE } from '@galelight/usage-credits/platform-facts';
import { apiContainer } from '../api-container';
import type { GatewayEnv } from '../env';
import { signedInternalHeaders } from '../internal/outbound';
import { findTeam } from './credit-checkout';
import { createUsageCreditsStore, usageCreditsEnforced } from './usage-credits';

/**
 * The two storage calls nobody else makes, from the quarter-hour timer: once a UTC day, apps/api records what each
 * workspace stores; once a month, the month before is charged from those records. Each is repeated at later ticks
 * until it has succeeded, and each is safe to repeat: apps/api skips a workspace already sampled today, and a month's
 * charge is keyed by balance and month.
 *
 * Nothing happens before Usage Credits are live, and nothing is charged unless they are also enforced here.
 */

/** The container route that samples. It must match `STORAGE_SAMPLE_RUN_PATH` in apps/api. */
const SAMPLE_PATH = '/internal/billing/storage-sample';
const CONTAINER_ORIGIN = 'http://api-container';
const SAMPLE_TIMEOUT_MS = 9 * 60 * 1000;
/** How long a day's or a month's work is remembered as done. Longer than the month it can be asked about again. */
const DONE_TTL_MS = 40 * 24 * 60 * 60 * 1000;

export async function billStorage(env: GatewayEnv, now = Date.now(), live: boolean = USAGE_CREDITS_LIVE): Promise<void> {
  if (!live) return;
  const day = new Date(now).toISOString().slice(0, 10);
  // A failed sample does not hold the charge back: the two are tried apart.
  const results = await Promise.allSettled([
    once(env, `storage-sample:${day}`, () => sample(env)),
    usageCreditsEnforced(env) ? once(env, `storage-charge:${monthBefore(now)}`, () => chargeMonth(env, monthBefore(now), now)) : undefined,
  ]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

/** Runs `work` unless it is already marked done. It is marked only when it succeeds. */
async function once(env: GatewayEnv, key: string, work: () => Promise<void>): Promise<void> {
  const done = env.KV_ENTRIES.getByName(key);
  if ((await done.get()) !== undefined) return;
  await work();
  await done.put('1', { ttlMs: DONE_TTL_MS });
}

async function sample(env: GatewayEnv): Promise<void> {
  const secret = env.INTERNAL_GATEWAY_SECRET ?? '';
  if (secret === '') throw new Error('the storage sample is not configured');
  const body = new TextEncoder().encode('{}');
  const headers = await signedInternalHeaders(secret, 'POST', SAMPLE_PATH, body);
  const request = new Request(`${CONTAINER_ORIGIN}${SAMPLE_PATH}`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body,
    signal: AbortSignal.timeout(SAMPLE_TIMEOUT_MS),
  });
  const response = await apiContainer(env).fetch(request);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`the storage sample answered ${response.status}`);
  }
  const reply = (await response.json().catch(() => undefined)) as { failed?: unknown } | undefined;
  if (reply?.failed !== 0) throw new Error('the storage sample did not cover every workspace');
}

/** The UTC month before the one `now` is in, such as `2026-11`. */
function monthBefore(now: number): string {
  const date = new Date(now);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}

/**
 * Whether sampling began part way through `month`. The first sample is taken on the day Usage Credits go live, and a
 * month's charge is the average of its samples for the whole month, so billing that month would charge for days before
 * the launch. It is left unbilled.
 */
async function samplingBeganDuring(db: D1Database, month: string): Promise<boolean> {
  const first = await db.prepare('SELECT min(day) AS day FROM storage_samples').first<{ day: string | null }>();
  const day = first?.day ?? null;
  return day !== null && day.startsWith(month) && day !== `${month}-01`;
}

async function chargeMonth(env: GatewayEnv, month: string, now: number): Promise<void> {
  if (await samplingBeganDuring(env.D1, month)) return;
  const store = createUsageCreditsStore(env.D1);
  // Only balances that could owe something and have not paid this month, so a later tick goes on where one stopped.
  const due = await env.D1.prepare(
    `SELECT w.owner_type, w.owner_id FROM wallets w JOIN storage_samples s ON s.wallet_id = w.id
      WHERE substr(s.day, 1, 7) = ?1
        AND NOT EXISTS (SELECT 1 FROM ledger_entries l WHERE l.idempotency_key = 'storage:' || w.id || ':' || ?1)
      GROUP BY w.id HAVING avg(s.bytes) > ?2`,
  )
    .bind(month, FREE_STORAGE_BYTES)
    .all<{ owner_type: OwnerType; owner_id: string }>();
  let failed = 0;
  for (const { owner_type: ownerType, owner_id: ownerId } of due.results) {
    try {
      const wallet = await store.findWallet(ownerType, ownerId);
      if (wallet === undefined) continue;
      const team = ownerType === 'org' ? await findTeam(env.D1, ownerId) : null;
      const paid = isPaidAccount(wallet, team === null ? null : { status: team.status, pastDueSince: team.past_due_since }, now);
      await store.chargeStorageMonth(wallet.id, month, paid);
    } catch (error: unknown) {
      failed += 1;
      console.error({ event: 'storage_charge.failed', ownerType, ownerId, month, error: error instanceof Error ? error.name : 'unknown' });
    }
  }
  if (failed > 0) throw new Error(`${failed} storage charges of ${month} failed`);
}
