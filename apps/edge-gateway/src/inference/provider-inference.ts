import { GalelightError, type InferenceEvent, type InferenceMessage, type InferenceRequest, type InferenceToolCall } from '@galelight/core';
import type { MeteredTokenUsage } from '@galelight/adapter-cloudflare';
import type { ProviderKeyProvider } from '@galelight/flow/agent-config';

/**
 * One model call on a workspace's own provider key. These four URLs are the only places a saved key is ever sent, and
 * a redirect is refused rather than followed. A provider's error body is never repeated or logged: it can quote part
 * of the key.
 *
 * Anthropic: the Messages API. OpenAI: the Responses API, which its newest models need for tools. Google and xAI: their
 * OpenAI-compatible chat completions.
 */
export const PROVIDER_ENDPOINTS: Readonly<Record<ProviderKeyProvider, string>> = {
  anthropic: 'https://api.anthropic.com/v1/messages',
  openai: 'https://api.openai.com/v1/responses',
  google: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  xai: 'https://api.grok.com/v1/chat/completions',
};

const COMPANY: Readonly<Record<ProviderKeyProvider, string>> = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Google', xai: 'xAI' };
const DEFAULT_MAX_TOKENS = 8_192;
/** Gemini refuses a tool turn without the signature its own reply carried. The port does not keep it, so the value Google documents for that is sent. */
const GEMINI_NO_SIGNATURE = 'skip_thought_signature_validator';

export interface ProviderCall {
  readonly provider: ProviderKeyProvider;
  /** The provider's own model id. */
  readonly model: string;
  readonly apiKey: string;
  readonly request: InferenceRequest;
  readonly fetch: typeof fetch;
}

type Json = Record<string, unknown>;

/**
 * Sends the call and returns its events. The provider's status is read before the stream is handed back, so a
 * rejected key or a busy provider is an error of this call, with nothing streamed.
 */
export async function providerStream(call: ProviderCall): Promise<ReadableStream<InferenceEvent>> {
  const abort = new AbortController();
  const response = await call
    .fetch(PROVIDER_ENDPOINTS[call.provider], {
      method: 'POST',
      redirect: 'manual',
      signal: abort.signal,
      headers: headersFor(call),
      body: JSON.stringify(bodyFor(call)),
    })
    .catch(() => {
      throw new GalelightError('UPSTREAM_FAILURE', `${COMPANY[call.provider]} could not be reached: network error`);
    });
  if (!response.ok || response.body === null) {
    throw await refusal(call.provider, response);
  }
  return events(call, response.body, abort);
}

function headersFor(call: ProviderCall): Record<string, string> {
  if (call.provider === 'anthropic') {
    return { 'content-type': 'application/json', 'x-api-key': call.apiKey, 'anthropic-version': '2023-06-01' };
  }
  return { 'content-type': 'application/json', authorization: `Bearer ${call.apiKey}` };
}

async function refusal(provider: ProviderKeyProvider, response: Response): Promise<GalelightError> {
  const company = COMPANY[provider];
  // Read only to tell a bad key apart from a bad request. Google and xAI answer 400 for some bad keys.
  const body = response.status === 400 ? await response.text().catch(() => '') : '';
  if (response.status === 401 || response.status === 403 || /API_KEY_INVALID|(invalid|incorrect) api[ _-]?key|api key not valid/i.test(body)) {
    return new GalelightError(
      'INVALID_STATE',
      `${company} rejected the API key saved for this workspace. An owner or admin can replace it under Settings, AI and squad. No other model was used.`,
    );
  }
  if (response.status === 404) {
    return new GalelightError('INVALID_STATE', `${company} says this model is not available to the saved API key. No other model was used.`);
  }
  if (response.status === 408 || response.status === 429 || response.status >= 500) {
    return new GalelightError('UPSTREAM_FAILURE', `${company} answered ${response.status}. It may be busy, or the key may be out of quota.`);
  }
  return new GalelightError('UPSTREAM_FAILURE', `${company} refused the request (${response.status}).`);
}

function bodyFor(call: ProviderCall): Json {
  const { request } = call;
  const maxTokens = request.maxOutputTokens ?? DEFAULT_MAX_TOKENS;
  const tools = request.tools ?? [];
  const system = request.messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n\n');
  const turns = request.messages.filter((message) => message.role !== 'system');

  if (call.provider === 'anthropic') {
    // No sampling parameters: the current Claude models refuse a request that carries them.
    return {
      model: call.model,
      max_tokens: maxTokens,
      stream: true,
      ...(system === '' ? {} : { system }),
      messages: anthropicMessages(turns),
      ...(tools.length === 0
        ? {}
        : { tools: tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters })) }),
    };
  }
  if (call.provider === 'openai') {
    // No temperature: the reasoning models refuse one. `store: false` keeps the call out of OpenAI's saved responses.
    return {
      model: call.model,
      max_output_tokens: Math.max(16, maxTokens),
      stream: true,
      store: false,
      ...(system === '' ? {} : { instructions: system }),
      input: turns.flatMap(responsesItems),
      ...(tools.length === 0
        ? {}
        : { tools: tools.map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters, strict: false })) }),
    };
  }
  return {
    model: call.model,
    messages: request.messages.map((message) => chatMessage(message, call.provider)),
    stream: true,
    stream_options: { include_usage: true },
    ...(call.provider === 'xai' ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(tools.length === 0
      ? {}
      : { tools: tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } })) }),
  };
}

function anthropicMessages(turns: readonly InferenceMessage[]): Json[] {
  const messages: { role: 'user' | 'assistant'; content: Json[] }[] = [];
  for (const turn of turns) {
    const role = turn.role === 'assistant' ? 'assistant' : 'user';
    const content: Json[] =
      turn.role === 'tool'
        ? [{ type: 'tool_result', tool_use_id: turn.toolCallId, content: turn.content }]
        : [
            ...(turn.content === '' ? [] : [{ type: 'text', text: turn.content }]),
            ...(turn.toolCalls ?? []).map((call) => ({ type: 'tool_use', id: call.id, name: call.name, input: argumentsOf(call.arguments) })),
          ];
    if (content.length === 0) continue;
    // The results of parallel calls go back in one user turn.
    const last = messages.at(-1);
    if (last !== undefined && last.role === role) last.content.push(...content);
    else messages.push({ role, content });
  }
  return messages;
}

function responsesItems(turn: InferenceMessage): Json[] {
  if (turn.role === 'tool') return [{ type: 'function_call_output', call_id: turn.toolCallId, output: turn.content }];
  return [
    ...(turn.content === '' ? [] : [{ role: turn.role, content: turn.content }]),
    ...(turn.toolCalls ?? []).map((call) => ({ type: 'function_call', call_id: call.id, name: call.name, arguments: call.arguments })),
  ];
}

function chatMessage(message: InferenceMessage, provider: ProviderKeyProvider): Json {
  if (message.role === 'tool') return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    return {
      role: 'assistant',
      content: message.content,
      tool_calls: message.toolCalls.map((call, index) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
        ...(provider === 'google' && index === 0 ? { extra_content: { google: { thought_signature: GEMINI_NO_SIGNATURE } } } : {}),
      })),
    };
  }
  return { role: message.role, content: message.content };
}

function argumentsOf(text: string): unknown {
  try {
    return JSON.parse(text === '' ? '{}' : text) as unknown;
  } catch {
    return {};
  }
}

/** What a reply has said so far, whichever of the three wire shapes it came in. */
interface Reply {
  readonly calls: Map<number, { id: string; name: string; arguments: string }>;
  promptTokens: number | undefined;
  completionTokens: number | undefined;
  finishReason: string | undefined;
  complete: boolean;
}

function record(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Reads one server-sent event into `reply` and returns the text it carried. */
function read(provider: ProviderKeyProvider, data: Json, reply: Reply): string {
  if (data['type'] === 'error' || data['type'] === 'response.failed' || data['error'] !== undefined) {
    throw new GalelightError('UPSTREAM_FAILURE', `${COMPANY[provider]} stopped the reply with an error.`);
  }
  if (provider === 'anthropic') return readAnthropic(data, reply);
  if (provider === 'openai') return readResponses(data, reply);
  return readChat(data, reply);
}

function readAnthropic(data: Json, reply: Reply): string {
  const delta = record(data['delta']);
  const usage = record(data['usage']) ?? record(record(data['message'])?.['usage']);
  if (usage !== undefined) {
    if (usage['input_tokens'] !== undefined) {
      reply.promptTokens = count(usage['input_tokens']) + count(usage['cache_creation_input_tokens']) + count(usage['cache_read_input_tokens']);
    }
    // The count on `message_start` is a placeholder; the one on `message_delta` is the total.
    if (data['type'] === 'message_delta') reply.completionTokens = count(usage['output_tokens']);
  }
  const block = record(data['content_block']);
  if (data['type'] === 'content_block_start' && block?.['type'] === 'tool_use') {
    reply.calls.set(count(data['index']), { id: String(block['id']), name: String(block['name']), arguments: '' });
  }
  if (typeof delta?.['stop_reason'] === 'string') reply.finishReason = delta['stop_reason'] === 'max_tokens' ? 'length' : delta['stop_reason'];
  if (data['type'] === 'message_stop') reply.complete = true;
  if (delta?.['type'] === 'input_json_delta') {
    const call = reply.calls.get(count(data['index']));
    if (call !== undefined) call.arguments += String(delta['partial_json'] ?? '');
  }
  return delta?.['type'] === 'text_delta' && typeof delta['text'] === 'string' ? delta['text'] : '';
}

function readResponses(data: Json, reply: Reply): string {
  if (data['type'] === 'response.output_text.delta') return typeof data['delta'] === 'string' ? data['delta'] : '';
  if (data['type'] !== 'response.completed' && data['type'] !== 'response.incomplete') return '';
  const response = record(data['response']) ?? {};
  const usage = record(response['usage']);
  if (usage !== undefined) {
    reply.promptTokens = count(usage['input_tokens']);
    reply.completionTokens = count(usage['output_tokens']);
  }
  (Array.isArray(response['output']) ? response['output'] : []).forEach((item: unknown, index: number) => {
    const call = record(item);
    if (call?.['type'] !== 'function_call') return;
    reply.calls.set(index, { id: String(call['call_id']), name: String(call['name']), arguments: String(call['arguments'] ?? '') });
  });
  reply.finishReason = data['type'] === 'response.incomplete' ? 'length' : 'stop';
  reply.complete = true;
  return '';
}

function readChat(data: Json, reply: Reply): string {
  const usage = record(data['usage']);
  if (usage?.['prompt_tokens'] !== undefined) {
    reply.promptTokens = count(usage['prompt_tokens']);
    reply.completionTokens = count(usage['completion_tokens']);
  }
  const choice = Array.isArray(data['choices']) ? record(data['choices'][0]) : undefined;
  if (typeof choice?.['finish_reason'] === 'string') reply.finishReason = choice['finish_reason'];
  const delta = record(choice?.['delta']);
  for (const [position, raw] of (Array.isArray(delta?.['tool_calls']) ? delta['tool_calls'] : []).entries()) {
    const call = record(raw);
    const fn = record(call?.['function']);
    const index = typeof call?.['index'] === 'number' ? call['index'] : position;
    const held = reply.calls.get(index) ?? { id: `call-${index}`, name: '', arguments: '' };
    if (typeof call?.['id'] === 'string' && call['id'] !== '') held.id = call['id'];
    if (typeof fn?.['name'] === 'string') held.name += fn['name'];
    if (typeof fn?.['arguments'] === 'string') held.arguments += fn['arguments'];
    reply.calls.set(index, held);
  }
  return typeof delta?.['content'] === 'string' ? delta['content'] : '';
}

function events(call: ProviderCall, body: ReadableStream<Uint8Array>, abort: AbortController): ReadableStream<InferenceEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const reply: Reply = { calls: new Map(), promptTokens: undefined, completionTokens: undefined, finishReason: undefined, complete: false };
  const pending: InferenceEvent[] = [];
  let buffer = '';
  let produced = 0;
  let done = false;

  const consume = (line: string): void => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') {
      reply.complete = true;
      return;
    }
    let parsed: Json | undefined;
    try {
      parsed = record(JSON.parse(data));
    } catch {
      return;
    }
    if (parsed === undefined) return;
    const text = read(call.provider, parsed, reply);
    if (text === '') return;
    produced += text.length;
    pending.push({ type: 'token', text });
  };

  const finish = (): void => {
    const calls: InferenceToolCall[] = [...reply.calls.values()].filter((held) => held.name !== '');
    for (const held of calls) pending.push({ type: 'tool-call', call: { ...held, arguments: held.arguments === '' ? '{}' : held.arguments } });
    const reported = reply.complete && reply.promptTokens !== undefined && reply.completionTokens !== undefined;
    const promptTokens = reply.promptTokens ?? Math.ceil(call.request.messages.map((message) => message.content).join('\n').length / 3);
    const completionTokens = reply.completionTokens ?? Math.ceil(produced / 3);
    const usage: MeteredTokenUsage = {
      tier: call.request.tier,
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      ...(reported ? {} : { estimated: true as const }),
    };
    pending.push({ type: 'usage', usage, ...(reply.finishReason === undefined ? {} : { finishReason: reply.finishReason }) });
  };

  return new ReadableStream<InferenceEvent>({
    async pull(controller) {
      while (pending.length === 0 && !done) {
        const chunk = await reader.read();
        buffer += chunk.done ? `${decoder.decode()}\n` : decoder.decode(chunk.value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) consume(line.replace(/\r$/, ''));
        if (chunk.done) {
          // A reply cut off before the provider's last event is an error, never a short answer.
          if (!reply.complete && reply.finishReason === undefined) {
            throw new GalelightError('UPSTREAM_FAILURE', `${COMPANY[call.provider]} ended the reply early: network error`);
          }
          done = true;
          finish();
        }
      }
      const next = pending.shift();
      if (next !== undefined) controller.enqueue(next);
      if (done && pending.length === 0) controller.close();
    },
    async cancel(reason) {
      abort.abort(reason);
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}
