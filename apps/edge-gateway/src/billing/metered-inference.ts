import {
  GalelightError,
  type InferenceEmbeddingRequest,
  type InferenceEvent,
  type InferencePort,
  type InferenceRequest,
  type InferenceTier,
} from '@galelight/core';
import { DEFAULT_FALLBACK_ABOVE_TOKENS, estimateTokens, type MeteredTokenUsage } from '@galelight/adapter-cloudflare';
import type { BillingGuardDurableObject } from './billing-guard';
import { CreditExhaustedError } from './errors';
import { costPence, EXTERNAL_FALLBACK_RATE_PENCE_PER_MILLION_TOKENS, MODEL_RATE_PENCE_PER_MILLION_TOKENS } from './plans';
import type { UsageRecord } from './usage';
import { promptChargeFor, reportedUsage, type PromptCharge, type PromptCredits, type PromptHold } from './usage-credits';

export type { UsageRecord } from './usage';

/** Output allowance assumed when a request does not set `maxOutputTokens`. Matches the largest tier. */
const DEFAULT_OUTPUT_ALLOWANCE_TOKENS = 8_192;
/** Embeddings are billed at the cheapest tier's rate. Changing this is a pricing decision, not a code fix. */
const EMBEDDING_BILLING_TIER: InferenceTier = 'fast-3b';
const EMBEDDING_RATE_PENCE_PER_MILLION_TOKENS = MODEL_RATE_PENCE_PER_MILLION_TOKENS[EMBEDDING_BILLING_TIER];

export interface InferencePrincipal {
  readonly orgId: string;
  readonly userId: string;
}

export interface MeterOptions {
  /**
   * `cap` refuses when the prepaid pence wallet is empty. No route asks for it now.
   * `meter` records the cost and still runs Workers AI. The API container and swarm use it: Cloudflare bills the
   * platform account (neurons, then postpaid), and the workspace plan quota is the customer limit. An external
   * fallback stays capped, because that spend is not Workers AI.
   */
  readonly wallet?: 'cap' | 'meter';
  /**
   * What the call is charged as in Usage Credits, when they are enforced: a Swarm step's `run_id:step_number`.
   * Left out, the call is a prompt of its own, keyed by its request id.
   */
  readonly charge?: PromptCharge;
}

export interface MeteredInferenceOptions {
  /** The raw Workers AI (or other) adapter. Only the decorator may call its `stream`. */
  readonly inner: InferencePort;
  readonly guards: DurableObjectNamespace<BillingGuardDurableObject>;
  /** Whether an external fallback is configured. Without one, architect-30b over the threshold is refused upstream. */
  readonly externalFallbackConfigured: boolean;
  readonly fallbackAboveTokens?: number | undefined;
  /** Which model served a call. Stored on the usage row for audit. */
  readonly describeModel: (tier: InferenceTier, external: boolean) => string;
  /** Embedding model id, stored on the usage row for audit. Empty when embedding is not configured. */
  readonly embeddingModel?: string | undefined;
  /**
   * Writes the usage row to D1. Called once per settlement, after the debit. If it throws, the record stays in the
   * guard's outbox and the scheduled reconciliation writes it later.
   */
  readonly onSettled?: ((record: UsageRecord) => Promise<void> | void) | undefined;
  /**
   * Galelight Usage Credits, when `USAGE_CREDITS_ENFORCED` is on. Every call then reserves a hold in D1 before the
   * provider is called and settles the exact charge after. Undefined keeps the behaviour above and nothing else.
   */
  readonly credits?: PromptCredits | undefined;
}

/**
 * Wraps the inference adapter so every call is metered.
 *
 * Per call: `reserve` a hold (throws `CreditExhaustedError` if none is available), stream from the inner
 * adapter, and on the final `usage` event settle the actual cost once. Settlement is idempotent on the
 * request id, so a retried request never debits twice. Use `open`, never the inner adapter directly.
 *
 * With Usage Credits enforced, the hold in D1 comes first. A refusal there (`UsageCreditsRefusal`, 402) ends the
 * call before the provider or the pence guard is touched, whatever `wallet` says.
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
    if (!this.options.inner.availableTiers().includes(request.tier)) {
      throw new GalelightError('TIER_UNAVAILABLE', `tier ${request.tier} is not configured in this deployment`);
    }

    const promptTokens = estimateTokens(request.messages.map((message) => message.content).join('\n'));
    const external =
      request.tier === 'architect-30b' && this.options.externalFallbackConfigured && promptTokens > this.fallbackAbove;
    const ratePence = external
      ? EXTERNAL_FALLBACK_RATE_PENCE_PER_MILLION_TOKENS
      : MODEL_RATE_PENCE_PER_MILLION_TOKENS[request.tier];
    const outputAllowance = request.maxOutputTokens ?? DEFAULT_OUTPUT_ALLOWANCE_TOKENS;
    const estimatePence = costPence(promptTokens + outputAllowance, ratePence);
    const model = this.options.describeModel(request.tier, external);

    // Usage Credits first. A refusal throws here, so nothing below runs and the provider is never called.
    const creditHold = await this.options.credits?.reserve({
      orgId: principal.orgId,
      userId: principal.userId,
      requestId,
      model,
      tier: request.tier,
      charge: options.charge ?? promptChargeFor(requestId),
      inputTokens: promptTokens,
      maxOutputTokens: outputAllowance,
    });

    const guard = this.options.guards.getByName(principal.orgId);
    let upstream: ReadableStream<InferenceEvent>;
    try {
      const hold = await guard.reserve({ requestId, estimatePence });
      // An empty wallet blocks a capped caller and any external provider. Workers AI on a platform call is billed
      // to the Cloudflare account, so the wallet is recorded and the call proceeds. With Usage Credits enforced the
      // hold above is the limit, and the pence wallet only records.
      if (!hold.ok && creditHold === undefined && (options.wallet !== 'meter' || external)) {
        throw new CreditExhaustedError(hold.availablePence, request.tier, external ? 'external' : 'Workers AI');
      }
      try {
        // With Usage Credits enforced the provider's output limit is always set, so the hold is the most it can cost.
        upstream = this.options.inner.stream(creditHold === undefined ? request : { ...request, maxOutputTokens: outputAllowance });
      } catch (error) {
        await guard.release(requestId).catch(() => undefined);
        throw error;
      }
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
        ratePence,
      },
      creditHold,
    );
  }

  /**
   * Metered embedding. Reserves an estimate, embeds, and settles the estimated token count once. An embedding call
   * costs a fraction of a penny, and indexing a repository is hundreds of them, so the cost is settled exactly and
   * the fraction carried: rounding each call up to a penny charged about thirty times the token cost. Embedding has
   * no tier of its own, so it is billed at the cheapest tier's rate and the usage row records the embedding
   * model id. A failed call releases its hold.
   */
  async embed(
    request: InferenceEmbeddingRequest,
    principal: InferencePrincipal,
    options: MeterOptions = {},
  ): Promise<readonly (readonly number[])[]> {
    const requestId = request.requestId;
    if (request.inputs.length === 0) return [];
    const promptTokens = request.inputs.reduce((sum, input) => sum + estimateTokens(input), 0);
    const ratePence = EMBEDDING_RATE_PENCE_PER_MILLION_TOKENS;
    const model = this.options.embeddingModel ?? 'unconfigured-embedding-model';

    // Usage Credits first, as in `open`. Indexing carries the 10% and no $0.10 fee, so the hold is part 1 of its key.
    const creditHold = await this.options.credits?.reserve({
      orgId: principal.orgId,
      userId: principal.userId,
      requestId,
      model,
      tier: 'embedding',
      charge: { ...promptChargeFor(requestId), part: 1 },
      inputTokens: promptTokens,
      maxOutputTokens: 0,
    });

    const guard = this.options.guards.getByName(principal.orgId);
    let vectors: readonly (readonly number[])[];
    try {
      const hold = await guard.reserve({ requestId, estimatePence: costPence(promptTokens, ratePence) });
      if (!hold.ok && creditHold === undefined && options.wallet !== 'meter') {
        throw new CreditExhaustedError(hold.availablePence, EMBEDDING_BILLING_TIER, 'Workers AI');
      }
      try {
        vectors = await this.options.inner.embed(request);
      } catch (error) {
        await guard.release(requestId).catch(() => undefined);
        throw error;
      }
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

    await this.settleCall(
      guard,
      {
        requestId,
        principal,
        tier: EMBEDDING_BILLING_TIER,
        model,
        promptEstimate: promptTokens,
        ratePence,
      },
      { promptTokens, completionTokens: 0, totalTokens: promptTokens },
      0,
      true,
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
      readonly ratePence: number;
    },
    creditHold?: PromptHold,
  ): ReadableStream<InferenceEvent> {
    const reader = upstream.getReader();
    const guard = this.options.guards.getByName(call.principal.orgId);
    let producedChars = 0;
    let producedOutput = false;
    let providerUsage: MeteredTokenUsage | undefined;
    let settlement: Promise<void> | undefined;

    // Settles once, whichever of usage, end, error, or cancel happens first.
    const settle = (failed = false): Promise<void> => {
      settlement ??= Promise.all([
        this.settleCall(guard, call, providerUsage, producedChars),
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

  private async settleCall(
    guard: DurableObjectStub<BillingGuardDurableObject>,
    call: {
      readonly requestId: string;
      readonly principal: InferencePrincipal;
      readonly tier: InferenceTier;
      readonly model: string;
      readonly promptEstimate: number;
      readonly ratePence: number;
    },
    providerUsage: { promptTokens: number; completionTokens: number; totalTokens: number } | undefined,
    producedChars: number,
    /** Charge the exact token cost and carry the fraction, instead of rounding this call up to a penny. */
    fractional = false,
  ): Promise<void> {
    // Without provider usage (cancel, or a stream that ended early), fall back to the same estimate the adapter uses.
    const promptTokens = providerUsage?.promptTokens ?? call.promptEstimate;
    const completionTokens = providerUsage?.completionTokens ?? Math.ceil(producedChars / 3);
    const totalTokens = providerUsage?.totalTokens ?? promptTokens + completionTokens;
    const actualPence = costPence(totalTokens, call.ratePence);

    try {
      const record = await guard.settle({
        requestId: call.requestId,
        actualPence,
        // The rate is pence per million tokens, so tokens times rate is the cost in millionths of a penny.
        ...(fractional ? { actualMicroPence: totalTokens * call.ratePence } : {}),
        usage: {
          orgId: call.principal.orgId,
          userId: call.principal.userId,
          tier: call.tier,
          model: call.model,
          promptTokens,
          completionTokens,
        },
      });
      await this.options.onSettled?.(record);
      // Acknowledge only a fresh record. A replay has no pending write of its own, and acknowledging on it could
      // remove an outbox row that the original settlement still needs.
      if (!record.duplicate) await guard.ackUsage(record.requestId);
    } catch (error) {
      // The debit is the source of truth and the outbox keeps the usage row until D1 accepts it. Log the failure,
      // and the scheduled reconciliation retries.
      console.error(`billing settlement write failed for ${call.requestId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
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
