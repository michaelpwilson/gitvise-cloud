import {
  GalelightError,
  type InferenceEmbeddingRequest,
  type InferenceEvent,
  type InferencePort,
  type InferenceRequest,
  type InferenceTier,
} from '@galelight/core';
import { DEFAULT_FALLBACK_ABOVE_TOKENS, estimateTokens, type MeteredTokenUsage } from '@galelight/adapter-cloudflare';
import { isTransientModelError } from '@galelight/flow/agent-config';
import type { UsageRecord } from './usage';
import type { TokenRates } from '@galelight/usage-credits';
import { promptChargeFor, reportedUsage, type PromptCharge, type PromptCredits, type PromptHold } from './usage-credits';

export type { UsageRecord } from './usage';

/** Output allowance assumed when a request does not set `maxOutputTokens`. Matches the largest tier. */
const DEFAULT_OUTPUT_ALLOWANCE_TOKENS = 8_192;
/** Embedding has no tier of its own. Its usage row names the cheapest tier, and the embedding model's id. */
const EMBEDDING_BILLING_TIER: InferenceTier = 'fast-3b';

export interface InferencePrincipal {
  readonly orgId: string;
  readonly userId: string;
  /** The repository the call is about. */
  readonly repoId?: string | null;
  /** Whose spend cap it counts against: null for nobody. Left out, it is `userId`. */
  readonly capUserId?: string | null;
}

export interface MeterOptions {
  /** Kept for callers written before Usage Credits. It changes nothing: the pence wallet it chose between is retired. */
  readonly wallet?: 'cap' | 'meter';
  /**
   * What the call is charged as in Usage Credits, when they are enforced: a Swarm step's `run_id:step_number`.
   * Left out, the call is a prompt of its own, keyed by its request id.
   */
  readonly charge?: PromptCharge;
}

/** One model that may answer a call, and how to ask it. */
export interface ModelAttempt {
  /** The model's id: what is reserved for, charged and recorded. */
  readonly model: string;
  /** Set when the model has no rate row: the workspace's own provider key, charged the fee alone. */
  readonly rates?: TokenRates | undefined;
  stream(request: InferenceRequest): Promise<ReadableStream<InferenceEvent>>;
}

/** A call made for a teammate: the request as they would make it, their model, and their fallback. */
export interface ModelRoute {
  readonly request: InferenceRequest;
  readonly attempts: readonly [ModelAttempt, ...ModelAttempt[]];
}

export interface MeteredInferenceOptions {
  /**
   * Applies the workspace's inference policy and the teammate's saved settings. It throws to refuse the call, and
   * returns undefined for a call made for no teammate, which runs on the tier's model.
   */
  readonly route?: ((request: InferenceRequest, principal: InferencePrincipal) => Promise<ModelRoute | undefined>) | undefined;
  /** The raw Workers AI (or other) adapter. Only the decorator may call its `stream`. */
  readonly inner: InferencePort;
  /** Whether an external fallback is configured. Without one, architect-30b over the threshold is refused upstream. */
  readonly externalFallbackConfigured: boolean;
  readonly fallbackAboveTokens?: number | undefined;
  /** Which model served a call. Stored on the usage row for audit. */
  readonly describeModel: (tier: InferenceTier, external: boolean) => string;
  /** Embedding model id, stored on the usage row for audit. Empty when embedding is not configured. */
  readonly embeddingModel?: string | undefined;
  /** Writes the call's usage row (who, which model, how many tokens) to D1. Called once per call. */
  readonly onSettled?: ((record: UsageRecord) => Promise<void> | void) | undefined;
  /**
   * Galelight Usage Credits, when `USAGE_CREDITS_ENFORCED` is on. Every call then reserves a hold in D1 before the
   * provider is called and settles the exact charge after. Undefined means calls are recorded and not charged.
   */
  readonly credits?: PromptCredits | undefined;
}

/**
 * Wraps the inference adapter so every call is metered.
 *
 * Per call: stream from the inner adapter and, when it ends, write one usage row. The row is keyed by the request
 * id, so a retried request is recorded once. Use `open`, never the inner adapter directly.
 *
 * With Usage Credits enforced, a hold in D1 comes first. A refusal there (`UsageCreditsRefusal`, 402) ends the call
 * before the provider is touched, and the exact charge is settled when the provider reports what it used. The
 * pound-and-pence wallet that used to be debited here is retired: no call reads or writes it.
 */
export class MeteredInferenceDecorator {
  private readonly fallbackAbove: number;

  constructor(private readonly options: MeteredInferenceOptions) {
    this.fallbackAbove = options.fallbackAboveTokens ?? DEFAULT_FALLBACK_ABOVE_TOKENS;
  }

  /**
   * Starts a metered stream. Throws before any tokens are produced if the call is refused.
   * `request.requestId` must be unique per logical call. Retries should reuse it so they settle once.
   */
  async open(
    request: InferenceRequest,
    principal: InferencePrincipal,
    options: MeterOptions = {},
  ): Promise<ReadableStream<InferenceEvent>> {
    // The caller's `requestId` is the idempotency key for the hold and the settlement.
    const requestId = request.requestId;
    const route = await this.options.route?.(request, principal);
    if (route !== undefined) return this.openRouted(route, principal, options);
    if (!this.options.inner.availableTiers().includes(request.tier)) {
      throw new GalelightError('TIER_UNAVAILABLE', `tier ${request.tier} is not configured in this deployment`);
    }

    const promptTokens = estimateTokens(request.messages.map((message) => message.content).join('\n'));
    const external =
      request.tier === 'architect-30b' && this.options.externalFallbackConfigured && promptTokens > this.fallbackAbove;
    const outputAllowance = request.maxOutputTokens ?? DEFAULT_OUTPUT_ALLOWANCE_TOKENS;
    const model = this.options.describeModel(request.tier, external);

    // Usage Credits first. A refusal throws here, so nothing below runs and the provider is never called.
    const creditHold = await this.options.credits?.reserve({
      orgId: principal.orgId,
      userId: principal.userId,
      capUserId: principal.capUserId,
      repoId: principal.repoId,
      requestId,
      model,
      tier: request.tier,
      charge: options.charge ?? promptChargeFor(requestId),
      inputTokens: promptTokens,
      maxOutputTokens: outputAllowance,
    });

    let upstream: ReadableStream<InferenceEvent>;
    try {
      // With Usage Credits enforced the provider's output limit is always set, so the hold is the most it can cost.
      upstream = this.options.inner.stream(creditHold === undefined ? request : { ...request, maxOutputTokens: outputAllowance });
    } catch (error) {
      if (creditHold !== undefined) await this.options.credits?.release(creditHold);
      throw error;
    }

    return this.meter(
      upstream,
      {
        requestId,
        principal,
        tier: request.tier,
        model,
        promptEstimate: promptTokens,
      },
      creditHold,
    );
  }

  /**
   * A teammate's call, on their saved model. The fallback they saved is tried once when the first model fails with a
   * 408, 429, 5xx, timeout or network error before saying anything. Any other failure is the answer.
   */
  private async openRouted(route: ModelRoute, principal: InferencePrincipal, options: MeterOptions): Promise<ReadableStream<InferenceEvent>> {
    const { requestId, tier } = route.request;
    const promptTokens = estimateTokens(route.request.messages.map((message) => message.content).join('\n'));
    const outputAllowance = route.request.maxOutputTokens ?? DEFAULT_OUTPUT_ALLOWANCE_TOKENS;
    for (const [index, attempt] of route.attempts.entries()) {
      // A released hold cannot be opened again, so the fallback is a request of its own. It keeps the charge key.
      const attemptId = index === 0 ? requestId : `${requestId}:fallback`;
      const creditHold = await this.options.credits?.reserve({
        orgId: principal.orgId,
        userId: principal.userId,
        capUserId: principal.capUserId,
        repoId: principal.repoId,
        requestId: attemptId,
        model: attempt.model,
        rates: attempt.rates,
        tier,
        charge: options.charge ?? promptChargeFor(requestId),
        inputTokens: promptTokens,
        maxOutputTokens: outputAllowance,
      });
      let upstream: ReadableStream<InferenceEvent>;
      try {
        upstream = await started(await attempt.stream({ ...route.request, requestId: attemptId, maxOutputTokens: outputAllowance }));
      } catch (error) {
        if (creditHold !== undefined) await this.options.credits?.release(creditHold);
        if (index + 1 < route.attempts.length && isTransientModelError(error)) continue;
        throw error;
      }
      return this.meter(upstream, { requestId: attemptId, principal, tier, model: attempt.model, promptEstimate: promptTokens }, creditHold);
    }
    throw new GalelightError('INVALID_STATE', 'no model is configured for this call');
  }

  /**
   * Metered embedding. Embeds and writes one usage row with the estimated token count and the embedding model's id.
   * A failed call releases its Usage Credits hold.
   */
  async embed(
    request: InferenceEmbeddingRequest,
    principal: InferencePrincipal,
    options: MeterOptions = {},
  ): Promise<readonly (readonly number[])[]> {
    const requestId = request.requestId;
    if (request.inputs.length === 0) return [];
    const promptTokens = request.inputs.reduce((sum, input) => sum + estimateTokens(input), 0);
    const model = this.options.embeddingModel ?? 'unconfigured-embedding-model';

    // Usage Credits first, as in `open`. Indexing carries the 10% and no $0.10 fee, so the hold is part 1 of its key.
    const creditHold = await this.options.credits?.reserve({
      orgId: principal.orgId,
      userId: principal.userId,
      capUserId: principal.capUserId,
      repoId: principal.repoId,
      requestId,
      model,
      tier: 'embedding',
      charge: { ...promptChargeFor(requestId), part: 1 },
      inputTokens: promptTokens,
      maxOutputTokens: 0,
    });

    let vectors: readonly (readonly number[])[];
    try {
      vectors = await this.options.inner.embed(request);
    } catch (error) {
      if (creditHold !== undefined) await this.options.credits?.release(creditHold);
      throw error;
    }

    if (creditHold !== undefined) {
      // The embedding port returns vectors and no usage payload, and a charge is never estimated. So the call costs
      // nothing, the hold is let go, and the line below is what a later lookup in the AI Gateway logs starts from.
      await this.options.credits?.release(creditHold);
      console.log(JSON.stringify({ event: 'usage_credits.usage_missing', kind: 'embedding', requestId, model, orgId: principal.orgId }));
    }

    await this.recordCall(
      { requestId, principal, tier: EMBEDDING_BILLING_TIER, model, promptEstimate: promptTokens },
      { promptTokens, completionTokens: 0, totalTokens: promptTokens },
      0,
    );
    return vectors;
  }

  private meter(
    upstream: ReadableStream<InferenceEvent>,
    call: {
      readonly requestId: string;
      readonly principal: InferencePrincipal;
      readonly tier: InferenceTier;
      readonly model: string;
      readonly promptEstimate: number;
    },
    creditHold?: PromptHold,
  ): ReadableStream<InferenceEvent> {
    const reader = upstream.getReader();
    let producedChars = 0;
    let producedOutput = false;
    let providerUsage: MeteredTokenUsage | undefined;
    let settlement: Promise<void> | undefined;

    // Settles once, whichever of usage, end, error, or cancel happens first.
    const settle = (failed = false): Promise<void> => {
      settlement ??= Promise.all([
        this.recordCall(call, providerUsage, producedChars),
        this.settleCredits(creditHold, providerUsage, failed && !producedOutput),
      ]).then(() => undefined);
      return settlement;
    };

    return new ReadableStream<InferenceEvent>({
      pull: async (controller) => {
        let next: ReadableStreamReadResult<InferenceEvent>;
        try {
          next = await reader.read();
        } catch (error) {
          await settle(true);
          controller.error(error);
          return;
        }
        if (next.done) {
          await settle();
          controller.close();
          return;
        }

        const event = next.value;
        if (event.type === 'token') {
          producedChars += event.text.length;
          producedOutput = true;
        } else if (event.type === 'tool-call') {
          producedOutput = true;
        } else if (event.type === 'usage') {
          providerUsage = event.usage;
          // Settle before the client sees the usage event, so a client that trusts it can rely on the
          // debit having happened.
          await settle();
        }
        controller.enqueue(event);
      },
      cancel: async (reason) => {
        await reader.cancel(reason).catch(() => undefined);
        await settle();
      },
    });
  }

  /**
   * Closes the Usage Credits hold for one call. The provider's own counts are charged exactly. A call that failed
   * before any output costs nothing and its hold is released. Any other call with no reported usage (stopped
   * part-way, or counts the adapter had to estimate) costs nothing and is recorded as `usage_missing`.
   */
  private async settleCredits(
    hold: PromptHold | undefined,
    providerUsage: MeteredTokenUsage | undefined,
    failedBeforeOutput: boolean,
  ): Promise<void> {
    const credits = this.options.credits;
    if (hold === undefined || credits === undefined) return;
    const usage = reportedUsage(providerUsage);
    if (usage === undefined && failedBeforeOutput) {
      await credits.release(hold);
      return;
    }
    await credits.settle(hold, usage);
  }

  /**
   * Writes the call's usage row. It records tokens, never money: the pence columns it still fills are zero, because
   * the wallet they described is retired. What a call cost is on the Usage Credits ledger.
   */
  private async recordCall(
    call: {
      readonly requestId: string;
      readonly principal: InferencePrincipal;
      readonly tier: InferenceTier;
      readonly model: string;
      readonly promptEstimate: number;
    },
    providerUsage: { promptTokens: number; completionTokens: number; totalTokens: number } | undefined,
    producedChars: number,
  ): Promise<void> {
    // Without provider usage (cancel, or a stream that ended early), fall back to the same estimate the adapter uses.
    const promptTokens = providerUsage?.promptTokens ?? call.promptEstimate;
    const completionTokens = providerUsage?.completionTokens ?? Math.ceil(producedChars / 3);
    try {
      await this.options.onSettled?.({
        requestId: call.requestId,
        orgId: call.principal.orgId,
        userId: call.principal.userId,
        tier: call.tier,
        model: call.model,
        promptTokens,
        completionTokens,
        costPence: 0,
        monthlyDebitPence: 0,
        topupDebitPence: 0,
        monthlyPenceAfter: 0,
        topupPenceAfter: 0,
        duplicate: false,
      });
    } catch (error) {
      // The row is a record, not a charge. A failed write is logged and the call's answer is unaffected.
      console.error(`usage row write failed for ${call.requestId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** The same stream, once its first event has arrived, so a model that fails at once fails this call. */
async function started(stream: ReadableStream<InferenceEvent>): Promise<ReadableStream<InferenceEvent>> {
  const reader = stream.getReader();
  let first: ReadableStreamReadResult<InferenceEvent> | undefined = await reader.read();
  return new ReadableStream<InferenceEvent>({
    async pull(controller) {
      const next = first ?? (await reader.read());
      first = undefined;
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/**
 * Stands in for the raw inference port on `GalelightEngine`, so unmetered `stream` calls fail loudly instead of
 * silently bypassing billing.
 */
export class DirectInferenceDisabled implements InferencePort {
  constructor(private readonly inner: InferencePort) {}

  availableTiers(): readonly InferenceTier[] {
    return this.inner.availableTiers();
  }

  stream(): ReadableStream<InferenceEvent> {
    throw new GalelightError('INVALID_STATE', 'direct inference is disabled; route calls through MeteredInferenceDecorator.open');
  }

  embed(): Promise<readonly (readonly number[])[]> {
    return Promise.reject(
      new GalelightError('INVALID_STATE', 'direct embedding is disabled; route calls through MeteredInferenceDecorator.embed'),
    );
  }
}
