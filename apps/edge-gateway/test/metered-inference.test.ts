import { describe, expect, it } from 'vitest';
import type { InferenceEvent, InferencePort, InferenceRequest } from '@galelight/core';
import { CreditExhaustedError } from '../src/billing/errors';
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
    guards: testEnv.BILLING_GUARD,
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
  it('settles the cost from the usage event once, and writes one usage record', async () => {
    const orgId = uniqueId('org');
    await testEnv.BILLING_GUARD.getByName(orgId).grant({ ref: 'seed', bucket: 'monthly', amountPence: 10 });
    const records: UsageRecord[] = [];

    const stream = await decorator((record) => void records.push(record)).open(request('call-1'), {
      orgId,
      userId: 'user-1',
    });
    const events = await drain(stream);

    expect(events.map((event) => event.type)).toEqual(['token', 'token', 'usage']);
    // 12 tokens at 5 pence per million rounds up to 1 penny.
    expect(records).toEqual([
      expect.objectContaining({
        requestId: 'call-1',
        orgId,
        costPence: 1,
        monthlyDebitPence: 1,
        topupDebitPence: 0,
        monthlyPenceAfter: 9,
        duplicate: false,
      }),
    ]);
    const status = await testEnv.BILLING_GUARD.getByName(orgId).status();
    expect(status).toMatchObject({ monthlyPence: 9, heldPence: 0 });
  });

  it('refuses with CreditExhaustedError (402) before any token is produced when the balance is empty', async () => {
    const orgId = uniqueId('org');

    await expect(decorator().open(request('call-empty'), { orgId, userId: 'user-1' })).rejects.toBeInstanceOf(
      CreditExhaustedError,
    );
    const refusal = await decorator().open(request('call-empty-2'), { orgId, userId: 'user-1' }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(CreditExhaustedError);
    expect((refusal as CreditExhaustedError).status).toBe(402);
  });

  it('runs Workers AI and records the cost when the wallet is empty and the caller meters instead of capping', async () => {
    const orgId = uniqueId('org');
    const records: UsageRecord[] = [];

    const stream = await decorator((record) => void records.push(record)).open(
      request('call-meter'),
      { orgId, userId: 'user-1' },
      { wallet: 'meter' },
    );
    const events = await drain(stream);

    expect(events.map((event) => event.type)).toEqual(['token', 'token', 'usage']);
    expect(records).toEqual([
      expect.objectContaining({ requestId: 'call-meter', costPence: 1, topupDebitPence: 0, overagePence: 1, duplicate: false }),
    ]);
    // The meter path still runs the call, but the hard cap keeps the wallet from going below zero.
    expect(await testEnv.BILLING_GUARD.getByName(orgId).status()).toMatchObject({ monthlyPence: 0, topupPence: 0 });
  });

  it('still refuses an external fallback when the wallet is empty', async () => {
    const orgId = uniqueId('org');
    const metered = new MeteredInferenceDecorator({
      inner: fakeInner(),
      guards: testEnv.BILLING_GUARD,
      externalFallbackConfigured: true,
      fallbackAboveTokens: 1,
      describeModel: () => 'external-model',
    });
    const call = metered.open(
      {
        requestId: 'call-external',
        tier: 'architect-30b',
        messages: [{ role: 'user', content: 'a prompt long enough to leave Workers AI' }],
      },
      { orgId, userId: 'user-1' },
      { wallet: 'meter' },
    );

    await expect(call).rejects.toBeInstanceOf(CreditExhaustedError);
    expect((await call.catch((error: unknown) => error)) as CreditExhaustedError).toMatchObject({ provider: 'external' });
  });

  it('settles with a character-based estimate when the consumer cancels before the usage event', async () => {
    const orgId = uniqueId('org');
    await testEnv.BILLING_GUARD.getByName(orgId).grant({ ref: 'seed', bucket: 'monthly', amountPence: 100 });
    const records: UsageRecord[] = [];

    const stream = await decorator((record) => void records.push(record)).open(request('call-cancel'), {
      orgId,
      userId: 'user-1',
    });
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel('client went away');

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ requestId: 'call-cancel', duplicate: false, costPence: 1 });
    expect((await testEnv.BILLING_GUARD.getByName(orgId).status()).monthlyPence).toBe(99);
  });

  it('records the debit before the usage event reaches the client', async () => {
    const orgId = uniqueId('org');
    await testEnv.BILLING_GUARD.getByName(orgId).grant({ ref: 'seed', bucket: 'monthly', amountPence: 10 });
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
});

describe('MeteredInferenceDecorator.embed', () => {
  it('charges embeddings for their tokens, not a penny per call', async () => {
    const orgId = uniqueId('org');
    const records: UsageRecord[] = [];
    const metered = new MeteredInferenceDecorator({
      inner: { ...fakeInner(), embed: async (call: { inputs: readonly string[] }) => call.inputs.map(() => [0.1]) } as never,
      guards: testEnv.BILLING_GUARD,
      externalFallbackConfigured: false,
      describeModel: () => 'test-model',
      embeddingModel: 'embed-model',
      onSettled: (record) => void records.push(record),
    });
    // About 7,000 tokens a call, as indexing a repository sends them.
    const text = 'x'.repeat(28_000);
    for (let index = 0; index < 60; index += 1) {
      await metered.embed({ requestId: `embed-${orgId}-${index}`, inputs: [text] }, { orgId, userId: 'user-1' }, { wallet: 'meter' });
    }
    const tokens = records.reduce((sum, record) => sum + record.promptTokens, 0);
    const charged = records.reduce((sum, record) => sum + record.costPence, 0);
    expect(records).toHaveLength(60);
    // 5 pence per million tokens. Rounding each call up would have charged 60 pence.
    expect(charged).toBe(Math.floor((tokens * 5) / 1_000_000));
    expect(charged).toBeLessThan(5);
  });
});

describe('DirectInferenceDisabled', () => {
  it('refuses direct stream calls, so unmetered inference cannot reach the engine', () => {
    const guarded = new DirectInferenceDisabled(fakeInner());
    expect(guarded.availableTiers()).toEqual(['fast-3b', 'worker-7b', 'architect-30b']);
    expect(() => guarded.stream()).toThrow(/route calls through MeteredInferenceDecorator/);
  });
});
