import { describe, expect, it } from 'vitest';
import type { InferenceEvent, InferenceRequest } from '@galelight/core';
import { PROVIDER_ENDPOINTS, providerStream } from '../src/inference/provider-inference';
import type { ProviderKeyProvider } from '@galelight/flow/agent-config';

const KEY = 'sk-test-not-a-real-key-0123456789';

const sse = (...events: unknown[]): Response =>
  new Response(events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });

/** The reply each provider streams: the text "hi", 11 prompt tokens and 7 completion tokens. */
const REPLIES: Record<ProviderKeyProvider, () => Response> = {
  anthropic: () =>
    sse(
      { type: 'message_start', message: { usage: { input_tokens: 11, output_tokens: 1 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } },
      { type: 'message_stop' },
    ),
  openai: () =>
    sse(
      { type: 'response.output_text.delta', delta: 'hi' },
      { type: 'response.completed', response: { output: [], usage: { input_tokens: 11, output_tokens: 7 } } },
    ),
  google: () => chat(),
  xai: () => chat(),
};

function chat(): Response {
  return sse(
    { choices: [{ delta: { content: 'hi' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } },
    '[DONE]',
  );
}

const REQUEST: InferenceRequest = {
  requestId: 'r-1',
  tier: 'worker-7b',
  temperature: 0.2,
  maxOutputTokens: 500,
  messages: [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'Hello' },
  ],
};

function recording(reply: () => Response): { fetch: typeof fetch; calls: { url: string; init: RequestInit; body: any }[] } {
  const calls: { url: string; init: RequestInit; body: any }[] = [];
  return {
    calls,
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init, body: JSON.parse(String(init.body)) });
      return reply();
    }) as unknown as typeof fetch,
  };
}

async function all(stream: ReadableStream<InferenceEvent>): Promise<InferenceEvent[]> {
  const events: InferenceEvent[] = [];
  const reader = stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) return events;
    events.push(next.value);
  }
}

const providers: ProviderKeyProvider[] = ['anthropic', 'openai', 'google', 'xai'];

describe('a call on the workspace’s own provider key', () => {
  it('knows one host for each provider and no other', () => {
    expect(Object.fromEntries(Object.entries(PROVIDER_ENDPOINTS).map(([name, url]) => [name, new URL(url).host]))).toEqual({
      anthropic: 'api.anthropic.com',
      openai: 'api.openai.com',
      google: 'generativelanguage.googleapis.com',
      xai: 'api.grok.com',
    });
  });

  it.each(providers)('%s: sends the key to its own host and reads the reply and the counts', async (provider) => {
    const { fetch, calls } = recording(REPLIES[provider]);
    const events = await all(await providerStream({ provider, model: 'the-model', apiKey: KEY, request: REQUEST, fetch }));

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(PROVIDER_ENDPOINTS[provider]);
    expect(calls[0]?.init.redirect).toBe('manual');
    const headers = new Headers(calls[0]?.init.headers);
    expect(provider === 'anthropic' ? headers.get('x-api-key') : headers.get('authorization')).toBe(provider === 'anthropic' ? KEY : `Bearer ${KEY}`);
    expect(calls[0]?.body.model).toBe('the-model');
    expect(JSON.stringify(calls[0]?.body)).toContain('Be brief.');
    // Claude and the GPT reasoning models refuse sampling parameters.
    expect(calls[0]?.body.temperature).toBe(provider === 'google' || provider === 'xai' ? 0.2 : undefined);
    expect(events).toEqual([
      { type: 'token', text: 'hi' },
      { type: 'usage', usage: { tier: 'worker-7b', promptTokens: 11, completionTokens: 7, totalTokens: 18 }, finishReason: expect.any(String) },
    ]);
  });

  it.each(providers)('%s: a rejected key says so, and neither the key nor the provider’s words are repeated', async (provider) => {
    const { fetch } = recording(() => new Response(`bad key ${KEY}`, { status: 401 }));
    const error = await providerStream({ provider, model: 'm', apiKey: KEY, request: REQUEST, fetch }).then(
      () => undefined,
      (thrown: Error) => thrown,
    );
    expect(error?.message).toMatch(/rejected the API key saved for this workspace/);
    expect(error?.message).not.toContain(KEY);
  });

  it('returns tool calls in each shape, and sends a tool turn back in that provider’s own form', async () => {
    const request: InferenceRequest = {
      requestId: 'r-2',
      tier: 'worker-7b',
      tools: [{ name: 'ci', description: 'CI status', parameters: { type: 'object', properties: {} } }],
      messages: [
        { role: 'user', content: 'Is CI green?' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'ci', arguments: '{}' }] },
        { role: 'tool', content: 'green', toolCallId: 'c1' },
      ],
    };
    const anthropic = recording(() =>
      sse(
        { type: 'message_start', message: { usage: { input_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c2', name: 'ci' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"a":1}' } },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ),
    );
    const events = await all(await providerStream({ provider: 'anthropic', model: 'm', apiKey: KEY, request, fetch: anthropic.fetch }));
    expect(events[0]).toEqual({ type: 'tool-call', call: { id: 'c2', name: 'ci', arguments: '{"a":1}' } });
    expect(anthropic.calls[0]?.body.messages[2]).toEqual({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'green' }] });

    const google = recording(() =>
      sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c3', function: { name: 'ci', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }, '[DONE]'),
    );
    const called = await all(await providerStream({ provider: 'google', model: 'm', apiKey: KEY, request, fetch: google.fetch }));
    expect(called[0]).toEqual({ type: 'tool-call', call: { id: 'c3', name: 'ci', arguments: '{}' } });
    expect(google.calls[0]?.body.messages[1].tool_calls[0].extra_content.google.thought_signature).toBeDefined();
  });
});
