import {
  GalelightError,
  UNIFIED_BILLING_HEADER,
  byokHeaders,
  completeByokProvider,
  isAiGatewayUrl,
  workersAiRunOptions,
  type InferenceEmbeddingRequest,
  type InferenceEvent,
  type InferenceMessage,
  type InferencePort,
  type InferenceRequest,
  type InferenceTier,
  type InferenceToolSpec,
  type TokenUsage,
  INFERENCE_TIERS,
} from '@galelight/core';
import { upstreamError } from '../shared/errors';
import { readChunk, SseDataReader, singleEventBody, toUsage, type ProviderUsage } from './sse';

/**
 * Prompts estimated above this many tokens go to the external fallback, when one is configured.
 * Set below the 32,768-token context of the architect model, so the Workers AI path never overflows.
 */
export const DEFAULT_FALLBACK_ABOVE_TOKENS = 28_000;

/** Most inputs one embedding call may carry. Keeps a single request inside the model's batch limit. */
export const MAX_EMBEDDING_INPUTS = 100;

export interface ExternalFallback {
  /** Base URL of an OpenAI-compatible API, such as `https://api.example.com/v1`. */
  readonly baseUrl: string;
  readonly model: string;
  /** Provider key. Keep it in a Wrangler secret, never in config. */
  readonly apiKey?: string | undefined;
  /**
   * AI Gateway provider slug (`grok`, `google-ai-studio`, `anthropic`, …). When set with `accountId`,
   * the call uses that provider's BYOK passthrough instead of `baseUrl`.
   */
  readonly provider?: string | undefined;
  /** Stored key alias sent as `cf-aig-byok-alias`. */
  readonly byokAlias?: string | undefined;
  readonly accountId?: string | undefined;
  readonly gatewayId?: string | undefined;
}

export interface CloudflareInferenceOptions {
  readonly ai: Ai;
  /** Workers AI model per tier. An empty or missing entry leaves that tier unavailable. */
  readonly models: { readonly [tier in InferenceTier]?: string | undefined };
  /** Workers AI text-embedding model. Empty or missing refuses embedding calls. */
  readonly embeddingModel?: string | undefined;
  readonly fallback?: ExternalFallback | undefined;
  readonly fallbackAboveTokens?: number | undefined;
  readonly fetch?: typeof fetch | undefined;
  /**
   * AI Gateway that logs and caches the binding call. Empty uses `default`. The binding itself
   * bills Workers AI (neurons, then postpaid). It does not use Unified Billing.
   */
  readonly aiGatewayId?: string | undefined;
}

/** The subset of the Workers AI binding used here. `Ai.run` is typed per model, so model ids are passed as strings. */
interface AiRunner {
  run(model: string, inputs: Record<string, unknown>, options?: { gateway?: { id: string } }): Promise<unknown>;
}

type Route =
  | { readonly kind: 'workers-ai'; readonly model: string }
  | {
      readonly kind: 'external';
      readonly baseUrl: string;
      readonly model: string;
      readonly apiKey: string | undefined;
      readonly provider: string | undefined;
      readonly byokAlias: string | undefined;
      readonly accountId: string | undefined;
      readonly gatewayId: string | undefined;
    };

/**
 * `InferencePort` over Workers AI. The model for each tier comes from configuration, so retiring a model
 * is a config change. `architect-30b` can fall back to an external OpenAI-compatible endpoint when the
 * prompt is estimated above `fallbackAboveTokens`.
 *
 * Text streams token by token. A request that carries tools runs once, without streaming, and returns its
 * tool calls as `tool-call` events, because Workers AI reports calls only in a complete reply. Tools are
 * served on the Workers AI route only. A request that would take the external fallback is refused rather
 * than answered without its tools.
 *
 * Every stream ends with exactly one `usage` event. Token counts come from the provider when it reports them,
 * and otherwise from a conservative character-based estimate. An event with an estimated count is marked
 * `estimated`, so billing can tell a provider's figures from a guess.
 */
export class CloudflareWorkersAiInferenceAdapter implements InferencePort {
  private readonly fetchImpl: typeof fetch;
  private readonly fallbackAbove: number;

  constructor(private readonly options: CloudflareInferenceOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.fallbackAbove = options.fallbackAboveTokens ?? DEFAULT_FALLBACK_ABOVE_TOKENS;
  }

  availableTiers(): readonly InferenceTier[] {
    return INFERENCE_TIERS.filter((tier) => (this.options.models[tier] ?? '') !== '');
  }

  stream(request: InferenceRequest): ReadableStream<InferenceEvent> {
    if (!this.availableTiers().includes(request.tier)) {
      throw new GalelightError('TIER_UNAVAILABLE', `tier ${request.tier} is not configured in this deployment`);
    }
    const promptTokens = estimateTokens(request.messages.map((message) => message.content).join('\n'));
    const route = this.route(request, promptTokens);
    const tools = request.tools ?? [];
    if (tools.length > 0) {
      if (route.kind !== 'workers-ai') {
        throw new GalelightError('INVALID_REQUEST', 'tool calling is served on the Workers AI route only');
      }
      return this.generateWithTools(request, route, tools, promptTokens);
    }
    return this.generate(request, route, promptTokens);
  }

  /** Turns text into vectors with the configured embedding model. Refused when none is configured. */
  async embed(request: InferenceEmbeddingRequest): Promise<readonly (readonly number[])[]> {
    const model = (this.options.embeddingModel ?? '').trim();
    if (model === '') {
      throw new GalelightError('TIER_UNAVAILABLE', 'no embedding model is configured in this deployment');
    }
    if (request.inputs.length === 0) return [];
    if (request.inputs.length > MAX_EMBEDDING_INPUTS) {
      throw new GalelightError('INVALID_REQUEST', `at most ${MAX_EMBEDDING_INPUTS} inputs per embedding call`);
    }
    const runner = this.options.ai as unknown as AiRunner;
    let result: unknown;
    try {
      result = await runner.run(model, { text: [...request.inputs] }, this.bindingOptions());
    } catch (error) {
      throw upstreamError(`Workers AI embedding model ${model} failed`, error);
    }
    const vectors = parseEmbeddings(result);
    if (vectors.length !== request.inputs.length) {
      throw upstreamError(`embedding model returned ${vectors.length} vectors for ${request.inputs.length} inputs`);
    }
    return vectors;
  }

  private route(request: InferenceRequest, promptTokens: number): Route {
    if (request.tier === 'architect-30b' && promptTokens > this.fallbackAbove) {
      const fallback = this.options.fallback;
      if (fallback === undefined) {
        throw new GalelightError(
          'INVALID_REQUEST',
          `prompt is about ${promptTokens} tokens, above the ${this.fallbackAbove} limit, and no external fallback is configured`,
        );
      }
      return {
        kind: 'external',
        baseUrl: fallback.baseUrl,
        model: fallback.model,
        apiKey: fallback.apiKey,
        provider: fallback.provider,
        byokAlias: fallback.byokAlias,
        accountId: fallback.accountId,
        gatewayId: fallback.gatewayId ?? this.options.aiGatewayId,
      };
    }
    return { kind: 'workers-ai', model: this.options.models[request.tier] ?? '' };
  }

  private generateWithTools(
    request: InferenceRequest,
    route: Extract<Route, { kind: 'workers-ai' }>,
    tools: readonly InferenceToolSpec[],
    promptTokens: number,
  ): ReadableStream<InferenceEvent> {
    const pending: InferenceEvent[] = [];
    let started = false;
    return new ReadableStream<InferenceEvent>({
      pull: async (out) => {
        if (!started) {
          started = true;
          let reply: WorkersAiToolReply;
          try {
            reply = await this.runWithTools(request, route, tools);
          } catch (error) {
            throw error instanceof GalelightError ? error : upstreamError('tool-calling inference failed', error);
          }
          if (reply.text !== '') pending.push({ type: 'token', text: reply.text });
          for (const call of reply.calls) pending.push({ type: 'tool-call', call });
          const produced = reply.text + reply.calls.map((call) => call.arguments).join('');
          pending.push({
            type: 'usage',
            usage: meter(request.tier, reply.usage, promptTokens, produced),
            ...(reply.finishReason === undefined ? {} : { finishReason: reply.finishReason }),
          });
        }
        const next = pending.shift();
        if (next === undefined) {
          out.close();
          return;
        }
        out.enqueue(next);
        if (next.type === 'usage') out.close();
      },
    });
  }

  private async runWithTools(
    request: InferenceRequest,
    route: Extract<Route, { kind: 'workers-ai' }>,
    tools: readonly InferenceToolSpec[],
  ): Promise<WorkersAiToolReply> {
    const runner = this.options.ai as unknown as AiRunner;
    let result: unknown;
    try {
      result = await runner.run(
        route.model,
        {
          messages: request.messages.map(toWireMessage),
          tools: tools.map((tool) => ({
            type: 'function',
            function: { name: tool.name, description: tool.description, parameters: tool.parameters },
          })),
          ...(request.maxOutputTokens === undefined ? {} : { max_tokens: request.maxOutputTokens }),
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        },
        this.bindingOptions(),
      );
    } catch (error) {
      throw upstreamError(`Workers AI model ${route.model} failed`, error);
    }
    return parseToolReply(result);
  }

  private generate(request: InferenceRequest, route: Route, promptTokens: number): ReadableStream<InferenceEvent> {
    const abort = new AbortController();
    const parser = new SseDataReader();
    const pending: InferenceEvent[] = [];
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let produced = '';
    let usage: ProviderUsage | undefined;
    let finishReason: string | undefined;
    let finished = false;

    const consume = (payload: string): void => {
      const chunk = readChunk(payload);
      for (const text of chunk.text) {
        produced += text;
        pending.push({ type: 'token', text });
      }
      if (chunk.usage !== undefined) usage = { ...usage, ...chunk.usage };
      if (chunk.finishReason !== undefined) finishReason = chunk.finishReason;
      if (chunk.done) finished = true;
    };

    return new ReadableStream<InferenceEvent>({
      pull: async (out) => {
        try {
          reader ??= await this.open(request, route, abort.signal);
          while (pending.length === 0) {
            if (finished) {
              pending.push({
                type: 'usage',
                usage: meter(request.tier, usage, promptTokens, produced),
                ...(finishReason === undefined ? {} : { finishReason }),
              });
              break;
            }
            const chunk = await reader.read();
            if (chunk.done) {
              for (const payload of parser.finish()) consume(payload);
              finished = true;
              continue;
            }
            for (const payload of parser.push(chunk.value)) consume(payload);
          }
        } catch (error) {
          throw error instanceof GalelightError ? error : upstreamError('inference stream failed', error);
        }

        const next = pending.shift();
        if (next === undefined) return;
        out.enqueue(next);
        if (next.type === 'usage') out.close();
      },
      cancel: async (reason) => {
        abort.abort(reason);
        await reader?.cancel(reason).catch(() => undefined);
      },
    });
  }

  private async open(
    request: InferenceRequest,
    route: Route,
    signal: AbortSignal,
  ): Promise<ReadableStreamDefaultReader<Uint8Array>> {
    const messages: InferenceMessage[] = request.messages.map((message) => ({
      role: message.role,
      content: message.content,
    }));

    if (route.kind === 'workers-ai') {
      const runner = this.options.ai as unknown as AiRunner;
      try {
        const result = await runner.run(
          route.model,
          {
            messages: request.messages.map(toWireMessage),
            stream: true,
            ...(request.maxOutputTokens === undefined ? {} : { max_tokens: request.maxOutputTokens }),
            ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          },
          this.bindingOptions(),
        );
        const body = result instanceof ReadableStream ? (result as ReadableStream<Uint8Array>) : singleEventBody(result);
        return body.getReader();
      } catch (error) {
        throw upstreamError(`Workers AI model ${route.model} failed`, error);
      }
    }

    if (route.provider !== undefined && route.accountId !== undefined) {
      try {
        const completion = await completeByokProvider({
          accountId: route.accountId,
          gatewayId: route.gatewayId,
          provider: route.provider,
          model: route.model,
          messages,
          byokAlias: route.byokAlias,
          providerApiKey: route.apiKey,
          maxTokens: request.maxOutputTokens,
          temperature: request.temperature,
          signal,
          fetchImpl: (url, init) => this.fetchImpl(url, init),
        });
        return singleEventBody({
          response: completion.text,
          usage: {
            prompt_tokens: completion.promptTokens,
            completion_tokens: completion.completionTokens,
            total_tokens: completion.promptTokens + completion.completionTokens,
          },
        }).getReader();
      } catch (error) {
        throw error instanceof GalelightError ? error : upstreamError('external fallback request failed', error);
      }
    }

    const headers = new Headers({ 'content-type': 'application/json' });
    if (route.apiKey !== undefined && route.apiKey !== '') headers.set('authorization', `Bearer ${route.apiKey}`);
    if (isAiGatewayUrl(route.baseUrl)) {
      for (const [key, value] of Object.entries(byokHeaders({ byokAlias: route.byokAlias, providerApiKey: route.apiKey }))) {
        headers.set(key, value);
      }
    }
    headers.delete(UNIFIED_BILLING_HEADER);
    const response = await this.fetchImpl(`${route.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      signal,
      headers,
      body: JSON.stringify({
        model: route.model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        ...(request.maxOutputTokens === undefined ? {} : { max_tokens: request.maxOutputTokens }),
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
      }),
    }).catch((error: unknown) => {
      throw upstreamError('external fallback request failed', error);
    });
    if (!response.ok || response.body === null) {
      throw upstreamError(`external fallback returned ${response.status}: ${await response.text().catch(() => '')}`);
    }
    return response.body.getReader();
  }

  /** Logs the binding call through AI Gateway without switching the charge to Unified Billing. */
  private bindingOptions(): { gateway: { id: string } } {
    return workersAiRunOptions(this.options.aiGatewayId);
  }
}

/** Conservative estimate: about three characters per token. Overestimates, so long prompts reroute early. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}

interface WorkersAiToolReply {
  readonly text: string;
  readonly calls: readonly { readonly id: string; readonly name: string; readonly arguments: string }[];
  /** The provider's token counts, when the reply carried them. */
  readonly usage: ProviderUsage | undefined;
  /** Why the model stopped, when the reply says. `length` means it hit the token limit. */
  readonly finishReason: string | undefined;
}

/**
 * Reads a complete Workers AI reply. Two shapes exist. The tier models answer as an OpenAI chat completion:
 * `choices[0].message` with `content` and `tool_calls[].function.{name, arguments}`. Older models answer with
 * `response` and top-level `tool_calls[].{name, arguments}`. Arguments may be an object or JSON text; both become the
 * JSON text the port carries. A call without a name is dropped, because the caller cannot act on it.
 */
function parseToolReply(result: unknown): WorkersAiToolReply {
  const body = record(result) ?? {};
  const choice = Array.isArray(body['choices']) ? record(body['choices'][0]) : undefined;
  const message = choice === undefined ? undefined : record(choice['message']);
  const content = message === undefined ? body['response'] : message['content'];
  const text = typeof content === 'string' ? content : '';
  const rawCalls = message === undefined ? body['tool_calls'] : message['tool_calls'];
  const calls: { id: string; name: string; arguments: string }[] = [];
  (Array.isArray(rawCalls) ? rawCalls : []).forEach((raw: unknown, index: number) => {
    const call = record(raw);
    if (call === undefined) return;
    const fn = record(call['function']) ?? call;
    const name = fn['name'];
    if (typeof name !== 'string' || name === '') return;
    const args = typeof fn['arguments'] === 'string' ? fn['arguments'] : JSON.stringify(fn['arguments'] ?? {});
    const id = typeof call['id'] === 'string' && call['id'] !== '' ? call['id'] : `call-${index}-${calls.length}`;
    calls.push({ id, name, arguments: args });
  });
  const finish = choice?.['finish_reason'] ?? body['finish_reason'];
  return { text, calls, usage: toUsage(body['usage']), finishReason: typeof finish === 'string' ? finish : undefined };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Maps a port message to the chat shape Workers AI reads, keeping tool calls and tool results intact. */
function toWireMessage(message: InferenceMessage): Record<string, unknown> {
  if (message.role === 'tool') {
    return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
  }
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    return {
      role: 'assistant',
      content: message.content,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      })),
    };
  }
  return { role: message.role, content: message.content };
}

function parseEmbeddings(result: unknown): number[][] {
  const data = (typeof result === 'object' && result !== null ? (result as { data?: unknown }).data : undefined);
  if (!Array.isArray(data)) {
    throw upstreamError('embedding model returned no vectors');
  }
  return data.map((vector: unknown) => {
    if (!Array.isArray(vector) || vector.some((value: unknown) => typeof value !== 'number' || !Number.isFinite(value))) {
      throw upstreamError('embedding model returned a malformed vector');
    }
    return vector as number[];
  });
}

/**
 * A usage event's counts. `estimated` is set when the provider did not report both the prompt and the completion
 * count, so at least one figure is the character estimate. Billing charges only counts that are not estimated.
 */
export type MeteredTokenUsage = TokenUsage & { readonly estimated?: true };

function meter(
  tier: InferenceTier,
  usage: ProviderUsage | undefined,
  promptEstimate: number,
  produced: string,
): MeteredTokenUsage {
  const promptTokens = usage?.promptTokens ?? promptEstimate;
  const completionTokens = usage?.completionTokens ?? estimateTokens(produced);
  const reported = usage?.promptTokens !== undefined && usage.completionTokens !== undefined;
  return {
    tier,
    promptTokens,
    completionTokens,
    totalTokens: usage?.totalTokens ?? promptTokens + completionTokens,
    ...(reported ? {} : { estimated: true as const }),
  };
}
