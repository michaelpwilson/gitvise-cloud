import { describe, expect, it } from 'vitest';
import { CloudflareWorkersAiInferenceAdapter } from '@galelight/adapter-cloudflare';
import type { InferenceEvent } from '@galelight/core';

const TOOLS = [
  {
    name: 'get_repo_governance_status',
    description: 'Reads branch protection for a repository.',
    parameters: { type: 'object', properties: { repository: { type: 'string' } }, required: ['repository'] },
  },
];

async function eventsFor(reply: unknown): Promise<InferenceEvent[]> {
  const adapter = new CloudflareWorkersAiInferenceAdapter({
    ai: { run: async () => reply } as never,
    models: { 'fast-3b': 'model-a', 'worker-7b': 'model-b', 'architect-30b': 'model-c' },
  } as never);
  const stream = adapter.stream({
    requestId: 'r1',
    tier: 'worker-7b',
    messages: [{ role: 'user', content: 'What protects main here?' }],
    tools: TOOLS,
  } as never);
  const events: InferenceEvent[] = [];
  const reader = stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    events.push(next.value);
  }
  return events;
}

/** The shape every hosted tier model returns when tools are offered (seen on staging, 22 Dec 2026). */
function chatCompletion(message: Record<string, unknown>, finishReason: string): unknown {
  return {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finishReason }],
    usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
  };
}

describe('Workers AI replies when tools are offered', () => {
  it('reads a tool call from a chat-completion reply, keeping the provider id and the JSON arguments', async () => {
    const events = await eventsFor(
      chatCompletion(
        {
          content: null,
          tool_calls: [
            { id: 'chatcmpl-tool-9', type: 'function', function: { name: 'get_repo_governance_status', arguments: '{"repository":"acme/app"}' } },
          ],
        },
        'tool_calls',
      ),
    );
    expect(events.filter((event) => event.type === 'tool-call')).toEqual([
      { type: 'tool-call', call: { id: 'chatcmpl-tool-9', name: 'get_repo_governance_status', arguments: '{"repository":"acme/app"}' } },
    ]);
    expect(events.filter((event) => event.type === 'token')).toEqual([]);
  });

  it('reads the text of a chat-completion reply that calls no tool', async () => {
    const events = await eventsFor(chatCompletion({ content: 'Main needs one approval.' }, 'stop'));
    expect(events.filter((event) => event.type === 'token')).toEqual([{ type: 'token', text: 'Main needs one approval.' }]);
    expect(events.filter((event) => event.type === 'tool-call')).toEqual([]);
  });

  it('reports a reply cut off at the token limit, and the token counts the provider gave', async () => {
    const events = await eventsFor(chatCompletion({ content: 'Half an ans' }, 'length'));
    const usage = events.at(-1);
    expect(usage).toMatchObject({ type: 'usage', finishReason: 'length', usage: { promptTokens: 120, completionTokens: 30 } });
  });

  it('still reads the older reply shape: response text and top-level tool_calls as objects', async () => {
    const events = await eventsFor({ response: 'Looking.', tool_calls: [{ name: 'get_repo_governance_status', arguments: { repository: 'acme/app' } }] });
    expect(events.filter((event) => event.type === 'token')).toEqual([{ type: 'token', text: 'Looking.' }]);
    expect(events.filter((event) => event.type === 'tool-call')).toEqual([
      { type: 'tool-call', call: { id: 'call-0-0', name: 'get_repo_governance_status', arguments: '{"repository":"acme/app"}' } },
    ]);
  });

  it('drops a call with no name in either shape', async () => {
    const events = await eventsFor(chatCompletion({ content: null, tool_calls: [{ id: 'x', type: 'function', function: { arguments: '{}' } }] }, 'tool_calls'));
    expect(events.filter((event) => event.type === 'tool-call')).toEqual([]);
  });
});

describe('Workers AI streamed replies', () => {
  it('reports the stop reason from the stream, so a reply cut off at the token limit is known', async () => {
    const frames = [
      { choices: [{ index: 0, delta: { content: 'Half an ans' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 } },
    ];
    const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
    const adapter = new CloudflareWorkersAiInferenceAdapter({
      ai: { run: async () => new Response(body).body } as never,
      models: { 'fast-3b': 'model-a', 'worker-7b': 'model-b', 'architect-30b': 'model-c' },
    } as never);
    const reader = adapter.stream({ requestId: 'r2', tier: 'worker-7b', messages: [{ role: 'user', content: 'List forty things.' }] } as never).getReader();
    const events: InferenceEvent[] = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      events.push(next.value);
    }
    expect(events.filter((event) => event.type === 'token')).toEqual([{ type: 'token', text: 'Half an ans' }]);
    expect(events.at(-1)).toMatchObject({ type: 'usage', finishReason: 'length', usage: { promptTokens: 9, completionTokens: 4 } });
  });
});
