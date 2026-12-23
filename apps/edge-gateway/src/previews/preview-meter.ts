import {
  CONTAINER_RATE_PER_MS_MICRO,
  CONTAINER_SETTLE_EVERY_MS,
  PREVIEW_IDLE_SLEEP_MS,
  UsageCreditsRefusal,
  calculateContainerChargeParts,
  type UsageCreditsStore,
} from '@galelight/usage-credits';
import type { PreviewKind } from './preview-link';

/**
 * The runtime of one preview container: what it costs, who pays, and when it must stop.
 *
 * A live container preview is charged its runtime at the container rate times 1.25, settled every five minutes and
 * once more when it stops (the owner's billing spec, Part 1). The repository's owner pays. With Usage Credits
 * enforced, a preview starts only when ten minutes of it can be held from the balance, and a running one is stopped
 * when the next ten minutes cannot. With enforcement off, the same usage rows are written (`preview_usage`) and
 * nothing is held or charged.
 *
 * It also holds the two limits that do not depend on credit. A preview stops ten minutes after its last visitor: a
 * visitor is someone who opened its link, so the gateway's own calls (readiness polls, the supervisor) do not keep it
 * up. And it stops `PREVIEW_MAX_LIFETIME_MS` after its build, however often it is visited, so nothing that keeps
 * requesting it can keep it up for good.
 *
 * The state lives in the PreviewContainer's own storage (see preview-container.ts), which calls `tick` once a minute.
 */

/** The longest a preview runs after a build. A new push or reopen builds it again. */
export const PREVIEW_MAX_LIFETIME_MS = 60 * 60_000;
export const PREVIEW_IDLE_MS = PREVIEW_IDLE_SLEEP_MS;
export const PREVIEW_SETTLE_EVERY_MS = CONTAINER_SETTLE_EVERY_MS;
/** How much runtime is held ahead: ten minutes, renewed at every five-minute settlement. */
const HOLD_AHEAD_MS = 10 * 60_000;
/** A visitor's arrival is written at most this often. */
const VISITOR_WRITE_EVERY_MS = 15_000;

export type PreviewEndReason = 'idle' | 'lifetime' | 'out-of-credits' | 'closed' | 'failed' | 'stopped';
export type PreviewRefusal = 'no-credits' | 'spend-cap' | 'limit-reached';

export interface PreviewPayer {
  readonly type: 'org' | 'user';
  readonly id: string;
}

export interface PreviewRunStart {
  readonly kind: PreviewKind;
  /** The pull request id or the repository id. */
  readonly targetId: string;
  readonly repoId: string;
  readonly payer: PreviewPayer;
  /** The PreviewContainer's name. It is the `container_id` in the charge's idempotency key. */
  readonly container: string;
  /** Whose spend cap the runtime counts against. Absent or null: nobody's. */
  readonly memberUserId?: string | null | undefined;
}

export interface PreviewRunState extends PreviewRunStart {
  readonly startedAt: number;
  /** Runtime up to here is in `preview_usage`, and charged when credits are enforced. */
  readonly settledUntil: number;
  /** When the newest build of this preview began. The lifetime cap counts from here. */
  readonly lifetimeFrom: number;
  readonly lastVisitorAt: number;
  readonly walletId: string | null;
  readonly holdId: string | null;
  readonly endedAt: number | null;
  readonly endReason: PreviewEndReason | null;
}

export interface PreviewUsageRow {
  readonly kind: PreviewKind;
  readonly targetId: string;
  readonly repoId: string;
  readonly payer: PreviewPayer;
  readonly container: string;
  readonly windowStart: number;
  readonly durationMs: number;
  readonly chargeMicro: number;
  readonly charged: boolean;
  readonly idempotencyKey: string;
  readonly endReason: PreviewEndReason | null;
  readonly createdAt: number;
}

export interface PreviewMeterPorts {
  load(): PreviewRunState | undefined;
  save(state: PreviewRunState): void;
  now(): number;
  /** The Usage Credits store while enforcement is on, undefined while it is off. */
  readonly credits: UsageCreditsStore | undefined;
  recordUsage(row: PreviewUsageRow): Promise<void>;
  releaseSlot(container: string): Promise<void>;
}

export type BeginRun =
  | { readonly ok: true }
  /** `ended`: a preview that was running has been ended, so its container must be removed. */
  | { readonly ok: false; readonly reason: PreviewRefusal; readonly ended?: true };
export interface TickVerdict {
  readonly active: boolean;
  /** Set when the preview must stop now. */
  readonly stop?: PreviewEndReason;
}

/** Writes a usage row once: a repeated `idempotency_key` changes nothing. */
export function d1PreviewUsageWriter(db: D1Database): (row: PreviewUsageRow) => Promise<void> {
  return async (row) => {
    await db
      .prepare(
        `INSERT INTO preview_usage (id, kind, target_id, repo_id, payer_type, payer_id, container, window_start, duration_ms, charge_micro, charged, idempotency_key, end_reason, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
         ON CONFLICT (idempotency_key) DO NOTHING`,
      )
      .bind(
        crypto.randomUUID(),
        row.kind,
        row.targetId,
        row.repoId,
        row.payer.type,
        row.payer.id,
        row.container,
        row.windowStart,
        row.durationMs,
        row.chargeMicro,
        row.charged ? 1 : 0,
        row.idempotencyKey,
        row.endReason,
        row.createdAt,
      )
      .run();
  };
}

const holdEstimateMicro = (): number => calculateContainerChargeParts(HOLD_AHEAD_MS, CONTAINER_RATE_PER_MS_MICRO).totalMicro;

export class PreviewMeter {
  constructor(private readonly ports: PreviewMeterPorts) {}

  /** The run in progress, or undefined when the preview is not running. */
  private active(): PreviewRunState | undefined {
    const state = this.ports.load();
    return state === undefined || state.endedAt !== null ? undefined : state;
  }

  /** Why the last run ended, or null when it has not ended or there was none. */
  lastEndReason(): PreviewEndReason | null {
    return this.ports.load()?.endReason ?? null;
  }

  /**
   * Called before a build starts the container. A preview that is already running keeps its run: the new build only
   * restarts its sixty minutes, and if it is another member's, the run goes on under their cap, or ends. Otherwise a new run begins, and with credits enforced its first ten minutes are held;
   * a balance or spend cap that cannot cover them refuses the preview, and nothing is started.
   */
  async begin(start: PreviewRunStart): Promise<BeginRun> {
    const now = this.ports.now();
    const running = this.active();
    if (running !== undefined) {
      const member = start.memberUserId ?? null;
      let state = running;
      if ((running.memberUserId ?? null) !== member && this.ports.credits !== undefined && running.walletId !== null) {
        // The time so far is the old member's. Their hold is let go before the new member's is asked for.
        state = await this.settle(running, now, null);
        if (state.holdId !== null) await this.ports.credits.releaseHold(state.holdId);
        state = { ...state, memberUserId: member, holdId: null };
        const held = await this.reserve(state, running.walletId, now);
        if (typeof held !== 'string') {
          this.ports.save(state);
          await this.end('out-of-credits');
          return { ok: false, reason: held.refused, ended: true };
        }
        state = { ...state, holdId: held };
      }
      this.ports.save({ ...state, memberUserId: member, lifetimeFrom: now, lastVisitorAt: now });
      return { ok: true };
    }
    let walletId: string | null = null;
    let holdId: string | null = null;
    if (this.ports.credits !== undefined) {
      const wallet = await this.ports.credits.ensureWallet(start.payer.type, start.payer.id);
      walletId = wallet.id;
      const held = await this.reserve(start, wallet.id, now);
      if (typeof held !== 'string') return { ok: false, reason: held.refused };
      holdId = held;
    }
    this.ports.save({
      ...start,
      startedAt: now,
      settledUntil: now,
      lifetimeFrom: now,
      lastVisitorAt: now,
      walletId,
      holdId,
      endedAt: null,
      endReason: null,
    });
    return { ok: true };
  }

  /** Someone opened the preview's link. Only this moves the idle clock. */
  visitor(): void {
    const state = this.active();
    const now = this.ports.now();
    if (state === undefined || now - state.lastVisitorAt < VISITOR_WRITE_EVERY_MS) return;
    this.ports.save({ ...state, lastVisitorAt: now });
  }

  /**
   * Run once a minute while the preview is up. Settles the last five minutes when they are due, and says whether the
   * preview must stop now: out of credit, past its lifetime, or idle. The caller stops the container and calls `end`.
   */
  async tick(): Promise<TickVerdict> {
    let state = this.active();
    if (state === undefined) return { active: false };
    const now = this.ports.now();
    let outOfCredits = false;
    if (now - state.settledUntil >= PREVIEW_SETTLE_EVERY_MS) {
      state = await this.settle(state, now, null);
      if (this.ports.credits !== undefined && state.walletId !== null) {
        const held = await this.reserve(state, state.walletId, now);
        if (typeof held === 'string') state = { ...state, holdId: held };
        else outOfCredits = true;
      }
      this.ports.save(state);
    }
    if (outOfCredits) return { active: true, stop: 'out-of-credits' };
    return this.limits();
  }

  /**
   * Whether the preview is past its lifetime or idle, from stored state alone. The timer falls back to this when a
   * settlement cannot be written, so a billing fault never keeps a preview up past its limits.
   */
  limits(): TickVerdict {
    const state = this.active();
    if (state === undefined) return { active: false };
    const now = this.ports.now();
    if (now - state.lifetimeFrom >= PREVIEW_MAX_LIFETIME_MS) return { active: true, stop: 'lifetime' };
    if (now - state.lastVisitorAt >= PREVIEW_IDLE_MS) return { active: true, stop: 'idle' };
    return { active: true };
  }

  /**
   * The preview has stopped, or is about to be. Settles what ran since the last settlement, lets any hold go and
   * frees the preview's place. Safe to call again: a run ends once, and keeps its first reason.
   */
  async end(reason: PreviewEndReason): Promise<PreviewEndReason | null> {
    const state = this.active();
    if (state === undefined) return this.lastEndReason();
    const now = this.ports.now();
    let settled = state;
    try {
      settled = await this.settle(state, now, reason);
      if (settled.holdId !== null) await this.ports.credits?.releaseHold(settled.holdId);
    } catch (error: unknown) {
      // A stop must not wait on billing. The usage row is written first, so what was not charged can be found.
      console.error(JSON.stringify({ event: 'preview.settle_failed', container: state.container, reason: error instanceof Error ? error.message : String(error) }));
    }
    this.ports.save({ ...settled, holdId: null, endedAt: now, endReason: reason });
    await this.ports.releaseSlot(state.container).catch(() => undefined);
    return reason;
  }

  /** Holds the next ten minutes. Returns the hold's id, or why the balance refused it. */
  private async reserve(run: PreviewRunStart, walletId: string, now: number): Promise<string | { refused: PreviewRefusal }> {
    try {
      const hold = await this.ports.credits?.reserveBalanceHold({
        walletId,
        userId: run.memberUserId ?? null,
        repoId: run.repoId,
        estimatedMicro: holdEstimateMicro(),
        idempotencyKey: `hold:preview:${run.container}:${now}`,
      });
      if (hold === undefined || hold.status !== 'open') return { refused: 'no-credits' };
      return hold.holdId;
    } catch (error: unknown) {
      if (error instanceof UsageCreditsRefusal) {
        return { refused: error.code === 'SPEND_CAP_REACHED' ? 'spend-cap' : 'no-credits' };
      }
      throw error;
    }
  }

  /**
   * Writes the usage row for the runtime since the last settlement, and with credits enforced posts the charge,
   * which closes the hold that covered it. The key is `preview:{container}:{window start}`, so a retry posts nothing
   * twice. Returns the state with the window moved on.
   */
  private async settle(state: PreviewRunState, now: number, endReason: PreviewEndReason | null): Promise<PreviewRunState> {
    const durationMs = Math.max(0, now - state.settledUntil);
    if (durationMs === 0 && endReason === null) return state;
    const parts = calculateContainerChargeParts(durationMs, CONTAINER_RATE_PER_MS_MICRO);
    const idempotencyKey = `preview:${state.container}:${state.settledUntil}`;
    const charge = this.ports.credits !== undefined && state.walletId !== null && durationMs > 0;
    await this.ports.recordUsage({
      kind: state.kind,
      targetId: state.targetId,
      repoId: state.repoId,
      payer: state.payer,
      container: state.container,
      windowStart: state.settledUntil,
      durationMs,
      chargeMicro: parts.totalMicro,
      charged: charge,
      idempotencyKey,
      endReason,
      createdAt: now,
    });
    let holdId = state.holdId;
    if (charge && this.ports.credits !== undefined && state.walletId !== null) {
      await this.ports.credits.settleCharge({
        walletId: state.walletId,
        userId: state.memberUserId ?? null,
        repoId: state.repoId,
        type: 'preview_charge',
        rawCostMicro: parts.rawCostMicro,
        markupMicro: parts.markupMicro,
        fixedFeeMicro: 0,
        idempotencyKey,
        holdId: state.holdId,
        metadata: { kind: state.kind, target_id: state.targetId, container: state.container, duration_ms: durationMs },
      });
      holdId = null;
    }
    return { ...state, settledUntil: now, holdId };
  }
}
