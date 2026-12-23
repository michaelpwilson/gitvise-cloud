import { CONTAINER_RATE_PER_MS_MICRO, calculateContainerChargeParts } from '@galelight/usage-credits';
import { describe, expect, it } from 'vitest';
import { createUsageCreditsStore } from '../src/billing/usage-credits';
import {
  PREVIEW_IDLE_MS,
  PREVIEW_MAX_LIFETIME_MS,
  PREVIEW_SETTLE_EVERY_MS,
  PreviewMeter,
  d1PreviewUsageWriter,
  type PreviewRunStart,
  type PreviewRunState,
} from '../src/previews/preview-meter';
import { claimPreviewSlot, PREVIEWS_PER_ACCOUNT, PREVIEWS_PER_REPOSITORY, releasePreviewSlot } from '../src/previews/preview-slots';
import { testEnv, uniqueId } from './support/bindings';

const MINUTE = 60_000;

interface Rig {
  readonly meter: PreviewMeter;
  readonly start: PreviewRunStart;
  readonly clock: { now: number };
  state(): PreviewRunState | undefined;
  usage(): Promise<{ duration_ms: number; charge_micro: number; charged: number; end_reason: string | null; idempotency_key: string }[]>;
  wallet(): Promise<{ balance_micro: number; held_micro: number } | null>;
}

async function rig(options: { enforced: boolean; depositMicro?: number }): Promise<Rig> {
  const clock = { now: 1_800_000_000_000 };
  let stored: PreviewRunState | undefined;
  const orgId = uniqueId('org');
  const container = uniqueId('pr');
  const credits = createUsageCreditsStore(testEnv.D1);
  if (options.depositMicro !== undefined) {
    const wallet = await credits.ensureWallet('org', orgId);
    await credits.creditDeposit({ walletId: wallet.id, userId: null, amountMicro: options.depositMicro, idempotencyKey: `stripe:${uniqueId('pi')}` });
  }
  const meter = new PreviewMeter({
    load: () => stored,
    save: (state) => {
      stored = state;
    },
    now: () => clock.now,
    credits: options.enforced ? credits : undefined,
    recordUsage: d1PreviewUsageWriter(testEnv.D1),
    releaseSlot: (name) => releasePreviewSlot(testEnv.D1, name),
  });
  const start: PreviewRunStart = { kind: 'pull', targetId: crypto.randomUUID(), repoId: crypto.randomUUID(), payer: { type: 'org', id: orgId }, container };
  return {
    meter,
    start,
    clock,
    state: () => stored,
    usage: async () =>
      (
        await testEnv.D1.prepare('SELECT duration_ms, charge_micro, charged, end_reason, idempotency_key FROM preview_usage WHERE container = ? ORDER BY window_start')
          .bind(container)
          .all<{ duration_ms: number; charge_micro: number; charged: number; end_reason: string | null; idempotency_key: string }>()
      ).results,
    wallet: () => testEnv.D1.prepare("SELECT balance_micro, held_micro FROM wallets WHERE owner_type = 'org' AND owner_id = ?").bind(orgId).first(),
  };
}

const FIVE_MINUTES_MICRO = calculateContainerChargeParts(5 * MINUTE, CONTAINER_RATE_PER_MS_MICRO).totalMicro;

describe('PreviewMeter with Usage Credits enforced', () => {
  it('charges five minutes of runtime at the container rate times 1.25: 13,440 micro-USD', () => {
    expect(FIVE_MINUTES_MICRO).toBe(13_440);
    expect(PREVIEW_SETTLE_EVERY_MS).toBe(5 * MINUTE);
  });

  it('refuses to start with no credits, and holds nothing', async () => {
    const r = await rig({ enforced: true });
    expect(await r.meter.begin(r.start)).toEqual({ ok: false, reason: 'no-credits' });
    expect(r.state()).toBeUndefined();
    expect(await r.usage()).toEqual([]);
    expect((await r.wallet())?.held_micro).toBe(0);
  });

  it('reserves ten minutes at the start, settles every five minutes, and keeps a hold open for the next stretch', async () => {
    const r = await rig({ enforced: true, depositMicro: 5_000_000 });
    expect(await r.meter.begin(r.start)).toEqual({ ok: true });
    expect((await r.wallet())?.held_micro).toBe(2 * FIVE_MINUTES_MICRO);

    r.clock.now += 4 * MINUTE;
    r.meter.visitor();
    expect(await r.meter.tick()).toEqual({ active: true });
    expect(await r.usage()).toEqual([]);

    r.clock.now += MINUTE;
    r.meter.visitor();
    expect(await r.meter.tick()).toEqual({ active: true });
    const rows = await r.usage();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ duration_ms: 5 * MINUTE, charge_micro: FIVE_MINUTES_MICRO, charged: 1, end_reason: null });
    expect(rows[0]?.idempotency_key).toBe(`preview:${r.start.container}:${1_800_000_000_000}`);
    expect(await r.wallet()).toEqual({ balance_micro: 5_000_000 - FIVE_MINUTES_MICRO, held_micro: 2 * FIVE_MINUTES_MICRO });
    const ledger = await testEnv.D1.prepare("SELECT type, total_micro, repo_id FROM ledger_entries WHERE idempotency_key = ?").bind(rows[0]?.idempotency_key).first();
    expect(ledger).toEqual({ type: 'preview_charge', total_micro: -FIVE_MINUTES_MICRO, repo_id: r.start.repoId });
  });

  it('settles the rest and lets the hold go when the preview stops', async () => {
    const r = await rig({ enforced: true, depositMicro: 5_000_000 });
    await r.meter.begin(r.start);
    r.clock.now += 90_000;
    expect(await r.meter.end('closed')).toBe('closed');
    const rows = await r.usage();
    expect(rows).toHaveLength(1);
    const expected = calculateContainerChargeParts(90_000, CONTAINER_RATE_PER_MS_MICRO).totalMicro;
    expect(rows[0]).toMatchObject({ duration_ms: 90_000, charge_micro: expected, charged: 1, end_reason: 'closed' });
    expect(await r.wallet()).toEqual({ balance_micro: 5_000_000 - expected, held_micro: 0 });
    // Ending twice charges nothing more and keeps the first reason.
    r.clock.now += MINUTE;
    expect(await r.meter.end('idle')).toBe('closed');
    expect(await r.usage()).toHaveLength(1);
    expect(await r.meter.tick()).toEqual({ active: false });
  });

  it('stops a running preview when the credits run out', async () => {
    // Enough for the first ten-minute hold, not for a second one after five minutes are charged.
    const r = await rig({ enforced: true, depositMicro: 2 * FIVE_MINUTES_MICRO + 1_000 });
    expect(await r.meter.begin(r.start)).toEqual({ ok: true });
    r.clock.now += 5 * MINUTE;
    r.meter.visitor();
    expect(await r.meter.tick()).toEqual({ active: true, stop: 'out-of-credits' });
    expect((await r.usage())[0]).toMatchObject({ charged: 1, charge_micro: FIVE_MINUTES_MICRO });
    expect(await r.meter.end('out-of-credits')).toBe('out-of-credits');
    expect((await r.wallet())?.held_micro).toBe(0);
  });
});

describe('PreviewMeter with Usage Credits off', () => {
  it('starts without a balance, records the same usage rows, and charges nothing', async () => {
    const r = await rig({ enforced: false });
    expect(await r.meter.begin(r.start)).toEqual({ ok: true });
    r.clock.now += 5 * MINUTE;
    r.meter.visitor();
    await r.meter.tick();
    r.clock.now += 2 * MINUTE;
    await r.meter.end('idle');
    expect(await r.usage()).toMatchObject([
      { duration_ms: 5 * MINUTE, charge_micro: FIVE_MINUTES_MICRO, charged: 0, end_reason: null },
      { duration_ms: 2 * MINUTE, charged: 0, end_reason: 'idle' },
    ]);
    expect(await r.wallet()).toBeNull();
  });
});

describe('PreviewMeter limits', () => {
  it('stops a preview nobody has visited for ten minutes, whatever else has called the container', async () => {
    const r = await rig({ enforced: false });
    await r.meter.begin(r.start);
    r.clock.now += PREVIEW_IDLE_MS - MINUTE;
    expect((await r.meter.tick()).stop).toBeUndefined();
    r.clock.now += MINUTE;
    expect((await r.meter.tick()).stop).toBe('idle');
  });

  it('stops a preview sixty minutes after its build, however often it is visited', async () => {
    expect(PREVIEW_MAX_LIFETIME_MS).toBe(60 * MINUTE);
    const r = await rig({ enforced: false });
    await r.meter.begin(r.start);
    for (let minute = 1; minute < 60; minute += 1) {
      r.clock.now += MINUTE;
      r.meter.visitor();
      expect((await r.meter.tick()).stop, `minute ${minute}`).toBeUndefined();
    }
    r.clock.now += MINUTE;
    r.meter.visitor();
    expect((await r.meter.tick()).stop).toBe('lifetime');
  });

  it('still stops a preview past its lifetime when a settlement cannot be written', async () => {
    const r = await rig({ enforced: false });
    await r.meter.begin(r.start);
    r.clock.now += PREVIEW_MAX_LIFETIME_MS;
    expect(r.meter.limits()).toEqual({ active: true, stop: 'lifetime' });
  });

  it('gives a new build of a running preview a new sixty minutes, without a second hold or a gap in the usage', async () => {
    const r = await rig({ enforced: true, depositMicro: 5_000_000 });
    await r.meter.begin(r.start);
    r.clock.now += 50 * MINUTE;
    expect(await r.meter.begin(r.start)).toEqual({ ok: true });
    r.clock.now += 20 * MINUTE;
    r.meter.visitor();
    expect((await r.meter.tick()).stop).toBeUndefined();
    expect((await r.usage()).reduce((sum, row) => sum + row.duration_ms, 0)).toBe(70 * MINUTE);
    expect((await r.wallet())?.held_micro).toBe(2 * FIVE_MINUTES_MICRO);
  });
});

describe('preview slots', () => {
  const slot = (overrides: Partial<Parameters<typeof claimPreviewSlot>[1]> = {}) => ({
    container: uniqueId('pr'),
    kind: 'pull' as const,
    targetId: crypto.randomUUID(),
    repoId: crypto.randomUUID(),
    payerKey: `org:${uniqueId('org')}`,
    now: 1_800_000_000_000,
    ...overrides,
  });

  it(`lets one repository run ${PREVIEWS_PER_REPOSITORY} previews at once and refuses the next`, async () => {
    const repoId = crypto.randomUUID();
    const payerKey = `org:${uniqueId('org')}`;
    for (let index = 0; index < PREVIEWS_PER_REPOSITORY; index += 1) {
      expect(await claimPreviewSlot(testEnv.D1, slot({ repoId, payerKey }))).toBe(true);
    }
    expect(await claimPreviewSlot(testEnv.D1, slot({ repoId, payerKey }))).toBe(false);
  });

  it(`lets one account run ${PREVIEWS_PER_ACCOUNT} previews at once across its repositories and refuses the next`, async () => {
    const payerKey = `org:${uniqueId('org')}`;
    for (let index = 0; index < PREVIEWS_PER_ACCOUNT; index += 1) {
      expect(await claimPreviewSlot(testEnv.D1, slot({ payerKey }))).toBe(true);
    }
    expect(await claimPreviewSlot(testEnv.D1, slot({ payerKey }))).toBe(false);
    // Another account is not held back by this one.
    expect(await claimPreviewSlot(testEnv.D1, slot())).toBe(true);
  });

  it('lets the same preview claim again (a new build), frees its place when released, and forgets a claim past its time', async () => {
    const repoId = crypto.randomUUID();
    const payerKey = `org:${uniqueId('org')}`;
    const held = Array.from({ length: PREVIEWS_PER_REPOSITORY }, () => slot({ repoId, payerKey }));
    for (const claim of held) expect(await claimPreviewSlot(testEnv.D1, claim)).toBe(true);
    expect(await claimPreviewSlot(testEnv.D1, held[0] ?? slot())).toBe(true);
    const next = slot({ repoId, payerKey });
    expect(await claimPreviewSlot(testEnv.D1, next)).toBe(false);
    await releasePreviewSlot(testEnv.D1, held[0]?.container ?? '');
    expect(await claimPreviewSlot(testEnv.D1, next)).toBe(true);
    // Every claim above has expired two hours on: a preview that died without letting go holds nothing.
    expect(await claimPreviewSlot(testEnv.D1, slot({ repoId, payerKey, now: 1_800_000_000_000 + 2 * 3_600_000 }))).toBe(true);
  });

  it('releases the place when the meter ends the run', async () => {
    const r = await rig({ enforced: false });
    const claim = slot({ container: r.start.container, repoId: r.start.repoId, payerKey: `org:${r.start.payer.id}` });
    expect(await claimPreviewSlot(testEnv.D1, claim)).toBe(true);
    await r.meter.begin(r.start);
    await r.meter.end('closed');
    expect(await testEnv.D1.prepare('SELECT 1 FROM preview_slots WHERE container = ?').bind(r.start.container).first()).toBeNull();
  });
});

describe('a preview and spend caps', () => {
  const capMember = async (r: Rig, userId: string) => {
    const credits = createUsageCreditsStore(testEnv.D1);
    const wallet = await credits.ensureWallet('org', r.start.payer.id);
    await credits.setCap(wallet.id, { userId, repoId: null }, 1);
  };
  const charged = async (r: Rig) =>
    (
      await testEnv.D1.prepare(
        "SELECT l.user_id AS userId FROM ledger_entries l JOIN wallets w ON w.id = l.wallet_id WHERE w.owner_id = ?1 AND l.type = 'preview_charge' ORDER BY l.created_at",
      )
        .bind(r.start.payer.id)
        .all<{ userId: string | null }>()
    ).results.map((row) => row.userId);

  it('is refused to the capped member, and not to another or to nobody', async () => {
    for (const [memberUserId, ok] of [['ada', false], ['bob', true], [undefined, true]] as const) {
      const r = await rig({ enforced: true, depositMicro: 5_000_000 });
      await capMember(r, 'ada');
      expect(await r.meter.begin({ ...r.start, memberUserId })).toEqual(ok ? { ok: true } : { ok: false, reason: 'spend-cap' });
    }
  });

  it('taken over by another member is settled under the old one and goes on under the new', async () => {
    const r = await rig({ enforced: true, depositMicro: 5_000_000 });
    await r.meter.begin({ ...r.start, memberUserId: 'ada' });
    r.clock.now += 2 * MINUTE;
    expect(await r.meter.begin({ ...r.start, memberUserId: 'bob' })).toEqual({ ok: true });
    expect(await charged(r)).toEqual(['ada']);
    expect((await r.wallet())?.held_micro).toBe(2 * FIVE_MINUTES_MICRO);

    r.clock.now += MINUTE;
    await r.meter.end('closed');
    expect(await charged(r)).toEqual(['ada', 'bob']);
    expect((await r.wallet())?.held_micro).toBe(0);
  });

  it('ends as at a reached cap when the new member is refused, and charges the old one no more', async () => {
    const r = await rig({ enforced: true, depositMicro: 5_000_000 });
    await capMember(r, 'bob');
    await r.meter.begin({ ...r.start, memberUserId: 'ada' });
    r.clock.now += 2 * MINUTE;
    expect(await r.meter.begin({ ...r.start, memberUserId: 'bob' })).toEqual({ ok: false, reason: 'spend-cap', ended: true });
    expect(r.state()).toMatchObject({ endReason: 'out-of-credits', holdId: null });
    r.clock.now += MINUTE;
    await r.meter.end('stopped');
    expect(await charged(r)).toEqual(['ada']);
    expect((await r.wallet())?.held_micro).toBe(0);
  });
});
