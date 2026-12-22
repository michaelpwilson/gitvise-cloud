import { describe, expect, it } from 'vitest';
import type { InferenceEvent, InferencePort, InferenceRequest } from '@galelight/core';
import { DirectInferenceDisabled, MeteredInferenceDecorator, type UsageRecord } from '../src/billing/metered-inference';
import { testEnv, uniqueId } from './support/bindings';

/** Inner adapter double that streams two tokens and then a single usage event, like the real one. */
function fakeInner(): InferencePort {
  return {
    availableTiers: () => ['fast-3b', 'worker-7b', 'architect-30b'],
    embed: async () => [],
    stream: () =>
      new ReadableStream<InferenceEvent>({
        start(controller) {
          controller.enqueue({ type: 'token', text: 'hel' });
          controller.enqueue({ type: 'token', text: 'lo' });
          controller.enqueue({
            type: 'usage',
            usage: { tier: 'fast-3b', promptTokens: 10, completionTokens: 2, totalTokens: 12 },
          });
          controller.close();
        },
      }),
  };
}

function request(requestId: string): InferenceRequest {
  return { requestId, tier: 'fast-3b', messages: [{ role: 'user', content: 'hi' }] };
}

function decorator(onSettled: (record: UsageRecord) => Promise<void> | void = () => undefined): MeteredInferenceDecorator {
  return new MeteredInferenceDecorator({
    inner: fakeInner(),
    externalFallbackConfigured: false,
    describeModel: () => 'test-model',
    onSettled,
  });
}

async function drain(stream: ReadableStream<InferenceEvent>): Promise<InferenceEvent[]> {
  const events: InferenceEvent[] = [];
  const reader = stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) return events;
    events.push(next.value);
  }
}

describe('MeteredInferenceDecorator', () => {
  it('writes one usage row from the provider’s own counts, and touches no pence wallet', async () => {
    const orgId = uniqueId('org');
    const records: UsageRecord[] = [];

    const stream = await decorator((record) => void records.push(record)).open(request('call-1'), { orgId, userId: 'user-1' });
    const events = await drain(stream);

    expect(events.map((event) => event.type)).toEqual(['token', 'token', 'usage']);
    expect(records).toEqual([
      expect.objectContaining({ requestId: 'call-1', orgId, userId: 'user-1', model: 'test-model', promptTokens: 10, completionTokens: 2, costPence: 0, monthlyDebitPence: 0, topupDebitPence: 0, duplicate: false }),
    ]);
    // The retired wallet is neither held against nor debited.
    expect(await testEnv.BILLING_GUARD.getByName(orgId).status()).toMatchObject({ monthlyPence: 0, topupPence: 0, heldPence: 0 });
  });

  it('runs a call for an organization with no pence at all: the retired wallet refuses nothing', async () => {
    const orgId = uniqueId('org');
    for (const options of [{}, { wallet: 'cap' as const }, { wallet: 'meter' as const }]) {
      const events = await drain(await decorator().open(request(uniqueId('call')), { orgId, userId: 'user-1' }, options));
      expect(events.map((event) => event.type)).toEqual(['token', 'token', 'usage']);
    }
  });

  it('records a character-based estimate when the consumer cancels before the usage event', async () => {
    const orgId = uniqueId('org');
    const records: UsageRecord[] = [];

    const stream = await decorator((record) => void records.push(record)).open(request('call-cancel'), { orgId, userId: 'user-1' });
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel('client went away');

    expect(records).toHaveLength(1);
    // The stream had read both tokens, "hel" and "lo": five characters, counted as two tokens.
    expect(records[0]).toMatchObject({ requestId: 'call-cancel', completionTokens: 2, costPence: 0 });
  });

  it('writes the usage row before the usage event reaches the client', async () => {
    const orgId = uniqueId('org');
    let recordedBeforeUsage = false;
    let recorded = false;

    const stream = await decorator(() => {
      recorded = true;
    }).open(request('call-order'), { orgId, userId: 'user-1' });
    const reader = stream.getReader();
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (next.value.type === 'usage') recordedBeforeUsage = recorded;
    }

    expect(recordedBeforeUsage).toBe(true);
  });

  it('still answers when the usage row cannot be written', async () => {
    const stream = await decorator(() => {
      throw new Error('D1 is down');
    }).open(request('call-row-fails'), { orgId: uniqueId('org'), userId: 'user-1' });
    expect((await drain(stream)).map((event) => event.type)).toEqual(['token', 'token', 'usage']);
  });
});

describe('MeteredInferenceDecorator.embed', () => {
  it('records each embedding call’s tokens under the embedding model, with no charge in pence', async () => {
    const orgId = uniqueId('org');
    const records: UsageRecord[] = [];
    const metered = new MeteredInferenceDecorator({
      inner: { ...fakeInner(), embed: async (call: { inputs: readonly string[] }) => call.inputs.map(() => [0.1]) } as never,
      externalFallbackConfigured: false,
      describeModel: () => 'test-model',
      embeddingModel: 'embed-model',
      onSettled: (record) => void records.push(record),
    });
    const text = 'x'.repeat(28_000);
    for (let index = 0; index < 3; index += 1) {
      const vectors = await metered.embed({ requestId: `embed-${orgId}-${index}`, inputs: [text] }, { orgId, userId: 'user-1' });
      expect(vectors).toEqual([[0.1]]);
    }
    expect(records).toHaveLength(3);
    expect(records[0]).toMatchObject({ model: 'embed-model', completionTokens: 0, costPence: 0 });
    expect(records[0]?.promptTokens).toBeGreaterThan(6_000);
  });
});

describe('DirectInferenceDisabled', () => {
  it('refuses direct stream calls, so unmetered inference cannot reach the engine', () => {
    const guarded = new DirectInferenceDisabled(fakeInner());
    expect(guarded.availableTiers()).toEqual(['fast-3b', 'worker-7b', 'architect-30b']);
    expect(() => guarded.stream()).toThrow(/route calls through MeteredInferenceDecorator/);
  });
});
