import { GalelightError } from '@galelight/core';
import {
  UsageCreditsStore,
  calculateRawTokenCostMicro,
  promptHoldEstimateMicro,
  promptStepChargeMicro,
  tokenRatesFor,
  type CreditsSqlTransport,
  type TokenRates,
} from '@galelight/usage-credits';
import { NotingCapRefusals } from './cap-refusals';
import { runBatch, runQuery, type D1WireStatement } from '../internal/d1';

/**
 * Galelight Usage Credits on the gateway: the hold before a model call and the exact charge after it.
 *
 * The arithmetic and the D1 statements are the gitvise library's (`@galelight/usage-credits`), so the gateway and the
 * API run one copy of each formula. This file decides only when to reserve, what to settle, and when to let go.
 *
 * Nothing here runs unless `USAGE_CREDITS_ENFORCED` is exactly `true`.
 */

/** The one switch. Anything but the exact text `true` keeps the gateway's earlier behaviour. */
export function usageCreditsEnforced(env: { readonly USAGE_CREDITS_ENFORCED?: string | undefined }): boolean {
  return env.USAGE_CREDITS_ENFORCED === 'true';
}

/** The library's SQL port over the D1 binding. A batch is one `db.batch`, which D1 runs as one transaction. */
export function d1CreditsTransport(db: D1Database): CreditsSqlTransport {
  const wire = (statement: { readonly sql: string; readonly params: readonly unknown[]; readonly method: 'run' | 'all' }): D1WireStatement => ({
    sql: statement.sql,
    params: statement.params.map(bindable),
    method: statement.method,
  });
  return {
    query: (statement) => runQuery(db, wire(statement)),
    batch: async (statements) => (await runBatch(db, statements.map(wire))).results,
  };
}

function bindable(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  throw new TypeError('a Usage Credits statement may bind only text, numbers, booleans and null');
}

export function createUsageCreditsStore(db: D1Database): UsageCreditsStore {
  return new NotingCapRefusals(db, d1CreditsTransport(db), { now: () => Date.now() }, () => crypto.randomUUID());
}

/** The two ledger types a model call can post. */
export const PROMPT_CHARGE_TYPES = ['prompt_charge', 'swarm_step'] as const;
export type PromptChargeType = (typeof PROMPT_CHARGE_TYPES)[number];

/**
 * What a model call is charged as. `key` is `run_id:step_number`; a prompt with no run uses its request id and step
 * `0`. A step's first model call is part 0 and carries the $0.10 fee. A later call of the same step has the next part
 * number: it adds its token cost and the 10%, and no second fee. The same key and part never charge twice.
 */
export interface PromptCharge {
  readonly key: string;
  readonly type: PromptChargeType;
  readonly part: number;
}

/** A run id, a colon and a step, in id characters only. `#` is kept out: it separates a later part of a step. */
const CHARGE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*:[A-Za-z0-9._:-]*[A-Za-z0-9._-]$/;
const MAX_CHARGE_KEY_CHARS = 255;
/** First segments other postings own: deposits, refunds, corrections, container time, storage, and this file's own. */
const RESERVED_KEY_PREFIXES = ['stripe', 'coinbase', 'refund', 'manual', 'preview', 'ci', 'storage', 'hold', 'usage-missing'];
export const MAX_CHARGE_PART = 99;

/** Whether a caller may name `key` for a prompt or step: `run_id:step_number`, and never another posting's key. */
export function isPromptChargeKey(key: string): boolean {
  if (key.length > MAX_CHARGE_KEY_CHARS || !CHARGE_KEY.test(key)) return false;
  return !RESERVED_KEY_PREFIXES.includes(key.slice(0, key.indexOf(':')).toLowerCase());
}

/** The key for a prompt that belongs to no run: its request id, step 0. */
export function promptChargeFor(requestId: string): PromptCharge {
  return { key: `${requestId}:0`, type: 'prompt_charge', part: 0 };
}

/** The provider's token counts for one call. Never an estimate. */
export interface ReportedUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
}

/** An open hold, and what the call it covers will be charged as. */
export interface PromptHold {
  readonly holdId: string;
  readonly walletId: string;
  /** The member and repository the hold and the charge are written with, which spend caps count. */
  readonly userId: string | null;
  readonly repoId: string | null;
  readonly requestId: string;
  readonly model: string;
  readonly tier: string;
  readonly charge: PromptCharge;
  readonly rates: TokenRates;
}

export interface ReservePromptInput {
  readonly orgId: string;
  readonly userId: string;
  readonly capUserId?: string | null | undefined;
  readonly repoId?: string | null | undefined;
  readonly requestId: string;
  readonly model: string;
  readonly tier: string;
  readonly charge: PromptCharge;
  /** The rates to charge at, when the model has no row of its own: a call on the workspace's own provider key. */
  readonly rates?: TokenRates | undefined;
  /** Input tokens, counted high. Used for the hold only, never for the charge. */
  readonly inputTokens: number;
  readonly maxOutputTokens: number;
}

/**
 * Reserves, settles and releases the credit for model calls.
 *
 * The balance is always the organization's own: the wallet is looked up from the organization id the route took from
 * the caller's credential, and the library refuses a key that belongs to another balance.
 */
export class PromptCredits {
  constructor(
    private readonly store: UsageCreditsStore,
    private readonly ratesFor: (model: string) => TokenRates | undefined = tokenRatesFor,
  ) {}

  /**
   * Sets aside the most the call can cost. Throws `UsageCreditsRefusal` (402) when the balance, a spend cap or a
   * freeze blocks it, and refuses a model that has no rate. The provider must not be called unless this returns.
   */
  async reserve(input: ReservePromptInput): Promise<PromptHold> {
    const rates = input.rates ?? this.ratesFor(input.model);
    if (rates === undefined) {
      throw new GalelightError('TIER_UNAVAILABLE', `model ${input.model} has no Usage Credits rate, so it cannot be charged`);
    }
    const wallet = await this.store.ensureWallet('org', input.orgId);
    const userId = input.capUserId === undefined ? input.userId : input.capUserId;
    const repoId = input.repoId ?? null;
    const hold = await this.store.reserveBalanceHold({
      walletId: wallet.id,
      userId,
      repoId,
      estimatedMicro: promptHoldEstimateMicro({
        inputTokens: input.inputTokens,
        maxOutputTokens: input.maxOutputTokens,
        rates,
        fixedFee: input.charge.part === 0,
      }),
      idempotencyKey: `hold:${input.requestId}`,
    });
    // A request id seen before shares its hold while that hold is open. Once it is closed nothing is set aside, so
    // the call is refused: the caller sends a new request id for a new attempt.
    if (hold.status !== 'open') {
      throw new GalelightError('CONFLICT', 'this request id has already been charged or released; send a new one');
    }
    return {
      holdId: hold.holdId,
      walletId: wallet.id,
      userId,
      repoId,
      requestId: input.requestId,
      model: input.model,
      tier: input.tier,
      charge: input.charge,
      rates,
    };
  }

  /**
   * Charges what the provider reported and closes the hold. With no reported usage the call costs nothing: token
   * counts are never estimated. A zero row keyed `usage-missing:{request id}` records it, so the request can be
   * looked up in the AI Gateway logs. A settlement that cannot be posted lets the hold go, so no credit stays held.
   */
  async settle(hold: PromptHold, usage: ReportedUsage | undefined): Promise<void> {
    try {
      if (usage === undefined) {
        await this.store.settleCharge({
          walletId: hold.walletId,
          userId: hold.userId,
          repoId: hold.repoId,
          type: hold.charge.type,
          rawCostMicro: 0,
          markupMicro: 0,
          fixedFeeMicro: 0,
          idempotencyKey: `usage-missing:${hold.requestId}`,
          holdId: hold.holdId,
          metadata: { ...this.metadata(hold), usage_missing: true },
        });
        return;
      }
      const rawCostMicro = calculateRawTokenCostMicro({
        freshInputTokens: usage.promptTokens,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: usage.completionTokens,
        rates: hold.rates,
      });
      const parts = promptStepChargeMicro(rawCostMicro, hold.charge.part === 0);
      await this.store.settleCharge({
        walletId: hold.walletId,
        userId: hold.userId,
        repoId: hold.repoId,
        type: hold.charge.type,
        rawCostMicro: parts.rawCostMicro,
        markupMicro: parts.markupMicro,
        fixedFeeMicro: parts.fixedFeeMicro,
        idempotencyKey: hold.charge.part === 0 ? hold.charge.key : `${hold.charge.key}#${hold.charge.part}`,
        holdId: hold.holdId,
        metadata: { ...this.metadata(hold), prompt_tokens: usage.promptTokens, completion_tokens: usage.completionTokens },
      });
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'usage_credits.settle_failed',
          requestId: hold.requestId,
          chargeKey: hold.charge.key,
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
      await this.release(hold);
    }
  }

  /** Lets the hold go with no charge: the provider failed before any output. */
  async release(hold: PromptHold): Promise<void> {
    try {
      await this.store.releaseHold(hold.holdId);
    } catch (error) {
      // The hold expires on its own after fifteen minutes, and the sweep releases it then.
      console.error(
        JSON.stringify({
          event: 'usage_credits.release_failed',
          requestId: hold.requestId,
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  /** Shown on the ledger row. Ids, the model and counts only: never a prompt, a reply or a secret. */
  private metadata(hold: PromptHold): Record<string, string | number | boolean | null> {
    return { request_id: hold.requestId, model: hold.model, tier: hold.tier, charge_key: hold.charge.key, part: hold.charge.part };
  }
}

/** The provider's counts when they are whole numbers it reported itself, otherwise undefined. */
export function reportedUsage(
  usage: { readonly promptTokens: number; readonly completionTokens: number; readonly estimated?: true | undefined } | undefined,
): ReportedUsage | undefined {
  if (usage === undefined || usage.estimated === true) return undefined;
  const whole = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
  if (!whole(usage.promptTokens) || !whole(usage.completionTokens)) return undefined;
  return { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens };
}

/**
 * Run on the gateway's quarter-hour timer. Releases holds past their expiry (a Worker that died mid-call never
 * settled or released its own), and reports any balance that no longer equals its ledger. A difference is logged for
 * an operator and never repaired here.
 */
export async function sweepUsageCredits(
  env: { readonly D1: D1Database; readonly USAGE_CREDITS_ENFORCED?: string | undefined },
): Promise<'off' | { readonly expiredHolds: number; readonly drifted: number }> {
  if (!usageCreditsEnforced(env)) return 'off';
  const store = createUsageCreditsStore(env.D1);
  const expiredHolds = await store.expireHolds();
  const drift = await store.findDrift();
  if (drift.length > 0) {
    console.error(JSON.stringify({ event: 'usage_credits.drift', wallets: drift.slice(0, 20) }));
  }
  return { expiredHolds, drifted: drift.length };
}
