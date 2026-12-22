import { describe, expect, it } from 'vitest';
import type { InferenceEvent, InferenceRequest } from '@galelight/core';
import { CloudflareWorkersAiInferenceAdapter, type MeteredTokenUsage } from '@galelight/adapter-cloudflare';

/**
 * Usage Credits charges only what the provider reported. The adapter still ends every stream with a usage event, so
 * it marks the event `estimated` whenever a count came from its character estimate and not from the provider.
 */

const MODEL = '@cf/openai/gpt-oss-120b';

function adapter(reply: unknown): CloudflareWorkersAiInferenceAdapter {
  return new CloudflareWorkersAiInferenceAdapter({
    ai: { run: async () => reply } as unknown as Ai,
    models: { 'worker-7b': MODEL },
    embeddingModel: undefined,
    fallback: undefined,
    aiGatewayId: undefined,
  });
}

async function usageOf(stream: ReadableStream<InferenceEvent>): Promise<MeteredTokenUsage> {
  const reader = stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) throw new Error('the stream ended with no usage event');
    if (next.value.type === 'usage') return next.value.usage;
  }
}

const request: InferenceRequest = { requestId: 'r-1', tier: 'worker-7b', messages: [{ role: 'user', content: 'hello there' }] };
const tools = [{ name: 'read_file', description: 'Reads a file', parameters: { type: 'object' } }];

describe('where a usage event got its token counts', () => {
  it('is not marked when the provider reported both counts', async () => {
    const usage = await usageOf(adapter({ response: 'ok', usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }).stream(request));
    expect(usage).toEqual({ tier: 'worker-7b', promptTokens: 7, completionTokens: 3, totalTokens: 10 });
  });

  it('is marked estimated when the provider reported nothing', async () => {
    const usage = await usageOf(adapter({ response: 'ok' }).stream(request));
    expect(usage.estimated).toBe(true);
  });

  it('is marked estimated when the provider reported only one of the two counts', async () => {
    const usage = await usageOf(adapter({ response: 'ok', usage: { prompt_tokens: 7 } }).stream(request));
    expect(usage).toMatchObject({ promptTokens: 7, estimated: true });
  });

  it('takes the counts of a tool-calling reply from the provider', async () => {
    const reply = {
      response: '',
      tool_calls: [{ name: 'read_file', arguments: { path: 'a.ts' } }],
      usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 },
    };
    const usage = await usageOf(adapter(reply).stream({ ...request, tools }));
    expect(usage).toEqual({ tier: 'worker-7b', promptTokens: 120, completionTokens: 18, totalTokens: 138 });
  });

  it('marks a tool-calling reply estimated when the provider reported no usage', async () => {
    const usage = await usageOf(adapter({ response: 'done', tool_calls: [] }).stream({ ...request, tools }));
    expect(usage.estimated).toBe(true);
  });
});
