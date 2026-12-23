import { describe, expect, it } from 'vitest';
import { GalelightError, type InferenceEvent, type InferencePort, type InferenceRequest } from '@galelight/core';
import { NonRetryableTaskError, type MeteredTokenUsage, type SwarmTaskMessage } from '@galelight/adapter-cloudflare';
import { UsageCreditsRefusal, type TokenRates, type UsageCreditsStore } from '@galelight/usage-credits';
import { MeteredInferenceDecorator } from '../src/billing/metered-inference';
import { PromptCredits, createUsageCreditsStore, sweepUsageCredits, type PromptCharge } from '../src/billing/usage-credits';
import { createBaselineHandlers, type HandlerServices } from '../src/swarm/handlers';
import { httpEnv, testEnv, uniqueId } from './support/bindings';
import { callInternalWith } from './support/internal';
import worker from '../src/index';

/**
 * Usage Credits on the metered inference path. With the switch on, every model call reserves a hold in D1 before the
 * provider is called and settles the exact charge after. The database is the real local D1 with the committed
 * migrations, so the parallel test below runs against the same atomic batch the hosted gateway uses.
 */

/** $1 per million tokens for everything, so one token costs one micro-USD and a test can name its raw cost. */
const TEST_RATES: TokenRates = {
  freshInputMicroPerMTok: 1_000_000,
  cachedInputMicroPerMTok: 1_000_000,
  cacheWriteMicroPerMTok: 1_000_000,
  outputMicroPerMTok: 1_000_000,
};
const MODEL = 'test-model';
const FIVE_DOLLARS = 5_000_000;

type Behaviour =
  | { readonly kind: 'usage'; readonly usage: Omit<MeteredTokenUsage, 'tier'> }
  | { readonly kind: 'throws' }
  | { readonly kind: 'errors-before-output' }
  | { readonly kind: 'never-ends' };

/** A provider double that counts its calls. */
function provider(behaviour: Behaviour): { readonly port: InferencePort; calls: number; embeds: number } {
  const state = {
    calls: 0,
    embeds: 0,
    port: {
      availableTiers: () => ['fast-3b', 'worker-7b', 'architect-30b'],
      embed: async (request: { inputs: readonly string[] }) => {
        state.embeds += 1;
        return request.inputs.map(() => [0.5]);
      },
      stream: () => {
        state.calls += 1;
        if (behaviour.kind === 'throws') throw new GalelightError('UPSTREAM_FAILURE', 'the provider is down');
        return new ReadableStream<InferenceEvent>({
          start(controller) {
            if (behaviour.kind === 'errors-before-output') {
              controller.error(new GalelightError('UPSTREAM_FAILURE', 'the provider failed'));
              return;
            }
            controller.enqueue({ type: 'token', text: 'hello' });
            if (behaviour.kind === 'never-ends') return;
            controller.enqueue({ type: 'usage', usage: { tier: 'fast-3b', ...behaviour.usage } as MeteredTokenUsage });
            controller.close();
          },
        });
      },
    } as unknown as InferencePort,
  };
  return state;
}

function reported(promptTokens: number, completionTokens: number): Behaviour {
  return { kind: 'usage', usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens } };
}

function store(): UsageCreditsStore {
  return createUsageCreditsStore(testEnv.D1);
}

function metered(inner: InferencePort, enforced = true): MeteredInferenceDecorator {
  return new MeteredInferenceDecorator({
    inner,
    externalFallbackConfigured: false,
    describeModel: () => MODEL,
    embeddingModel: MODEL,
    credits: enforced ? new PromptCredits(store(), (model) => (model === MODEL ? TEST_RATES : undefined)) : undefined,
  });
}

/** An organization with a balance of `micro`, credited the way a deposit is. Returns the balance's id. */
async function fund(orgId: string, micro: number): Promise<string> {
  const wallet = await store().ensureWallet('org', orgId);
  if (micro > 0) {
    await store().creditDeposit({ walletId: wallet.id, userId: 'user-1', amountMicro: micro, idempotencyKey: `stripe:${uniqueId('pi')}` });
  }
  return wallet.id;
}

function request(requestId = uniqueId('req'), maxOutputTokens = 1_000): InferenceRequest {
  return { requestId, tier: 'fast-3b', messages: [{ role: 'user', content: 'hi' }], maxOutputTokens };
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

async function wallet(walletId: string) {
  const found = await store().readWallet(walletId);
  if (found === undefined) throw new Error('the balance does not exist');
  return found;
}

async function run(inner: InferencePort, orgId: string, call: InferenceRequest = request(), charge?: PromptCharge): Promise<InferenceEvent[]> {
  const stream = await metered(inner).open(call, { orgId, userId: 'user-1' }, { wallet: 'meter', ...(charge === undefined ? {} : { charge }) });
  return drain(stream);
}

describe('a prompt charged to Usage Credits', () => {
  it.each([
    { raw: 0, markup: 0, total: 100_000 },
    { raw: 1_000_000, markup: 100_000, total: 1_200_000 },
    { raw: 25, markup: 3, total: 100_028 },
  ])('charges raw $raw as $total: the token cost, 10% and the $0.10 fee', async ({ raw, markup, total }) => {
    const orgId = uniqueId('org');
    const walletId = await fund(orgId, FIVE_DOLLARS);
    const call = request(uniqueId('req'), 1_000_000);

    const events = await run(provider(reported(0, raw)).port, orgId, call);

    expect(events.map((event) => event.type)).toEqual(['token', 'usage']);
    const rows = await store().listLedger(walletId);
    expect(rows[0]).toMatchObject({
      type: 'prompt_charge',
      rawCostMicro: raw,
      markupMicro: markup,
      fixedFeeMicro: 100_000,
      totalMicro: -total,
      userId: 'user-1',
      idempotencyKey: `${call.requestId}:0`,
    });
    expect(await wallet(walletId)).toMatchObject({ balanceMicro: FIVE_DOLLARS - total, heldMicro: 0 });
    expect(await store().findDrift()).toEqual([]);
  });

  it('holds the most the call can cost while it runs, before the provider answers', async () => {
    const orgId = uniqueId('org');
    const walletId = await fund(orgId, FIVE_DOLLARS);
    const inner = provider({ kind: 'never-ends' });

    const stream = await metered(inner.port).open(request(uniqueId('req'), 999), { orgId, userId: 'user-1' }, { wallet: 'meter' });

    // "hi" is estimated at one input token. 1 + 999 tokens at one micro-USD each is 1_000; 10% is 100; the fee is 100_000.
    expect(await wallet(walletId)).toMatchObject({ balanceMicro: FIVE_DOLLARS, heldMicro: 101_100 });
    await stream.cancel();
  });

  it('refuses an empty balance with 402 INSUFFICIENT_CREDITS and never calls the provider', async () => {
    const orgId = uniqueId('org');
    const walletId = await fund(orgId, 0);
    const inner = provider(reported(10, 10));

    const refusal = await metered(inner.port)
      .open(request(), { orgId, userId: 'user-1' }, { wallet: 'meter' })
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(UsageCreditsRefusal);
    expect(refusal).toMatchObject({ status: 402, code: 'INSUFFICIENT_CREDITS', details: { availableMicro: 0 } });
    expect(inner.calls).toBe(0);
    expect(await store().listLedger(walletId)).toEqual([]);
  });

  it('refuses an organization that has never had a balance, and never calls the provider', async () => {
    const inner = provider(reported(10, 10));
    await expect(metered(inner.port).open(request(), { orgId: uniqueId('org'), userId: 'user-1' }, { wallet: 'meter' })).rejects.toMatchObject({
      code: 'INSUFFICIENT_CREDITS',
    });
    expect(inner.calls).toBe(0);
  });

  it('refuses a frozen balance and a reached spend cap with their own codes, and never calls the provider', async () => {
    const frozenOrg = uniqueId('org');
    await store().setFrozen(await fund(frozenOrg, FIVE_DOLLARS), true);
    const cappedOrg = uniqueId('org');
    await store().setCap(await fund(cappedOrg, FIVE_DOLLARS), { userId: null, repoId: null }, 50_000);
    const inner = provider(reported(10, 10));

    await expect(metered(inner.port).open(request(), { orgId: frozenOrg, userId: 'user-1' })).rejects.toMatchObject({ status: 402, code: 'WALLET_FROZEN' });
    await expect(metered(inner.port).open(request(), { orgId: cappedOrg, userId: 'user-1' })).rejects.toMatchObject({ status: 402, code: 'SPEND_CAP_REACHED' });
    expect(inner.calls).toBe(0);
  });

  it('runs exactly 10 of 50 parallel calls when the credit covers 10', async () => {
    const orgId = uniqueId('org');
    // Each call holds 101_100 (see the hold test above). Credit for ten, and almost an eleventh.
    const walletId = await fund(orgId, 10 * 101_100 + 101_099);
    const inner = provider(reported(1, 9));
    const decorator = metered(inner.port);

    const opened = await Promise.allSettled(
      Array.from({ length: 50 }, () => decorator.open(request(uniqueId('req'), 999), { orgId, userId: 'user-1' }, { wallet: 'meter' })),
    );

    const streams = opened.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
    const refusals = opened.flatMap((outcome) => (outcome.status === 'rejected' ? [outcome.reason as unknown] : []));
    expect(streams).toHaveLength(10);
    expect(refusals).toHaveLength(40);
    for (const refusal of refusals) expect(refusal).toMatchObject({ status: 402, code: 'INSUFFICIENT_CREDITS' });
    expect(inner.calls).toBe(10);

    await Promise.all(streams.map((stream) => drain(stream)));
    // Ten prompts of ten tokens: raw 10, markup 1, fee 100_000 each.
    expect(await store().listLedger(walletId, { limit: 200 })).toHaveLength(11);
    expect(await wallet(walletId)).toMatchObject({ balanceMicro: 10 * 101_100 + 101_099 - 10 * 100_011, heldMicro: 0 });
    expect(await store().findDrift()).toEqual([]);
  });

  it('refuses a model with no rate before the provider is called', async () => {
    const orgId = uniqueId('org');
    await fund(orgId, FIVE_DOLLARS);
    const inner = provider(reported(1, 1));
    const unpriced = new MeteredInferenceDecorator({
      inner: inner.port,
      externalFallbackConfigured: false,
      describeModel: () => 'a-model-with-no-rate',
      credits: new PromptCredits(store(), () => undefined),
    });

    await expect(unpriced.open(request(), { orgId, userId: 'user-1' }, { wallet: 'meter' })).rejects.toMatchObject({ code: 'TIER_UNAVAILABLE' });
    expect(inner.calls).toBe(0);
  });
});

describe('a Swarm step charged to Usage Credits', () => {
  it('charges a retried step once, under run_id:step_number', async () => {
    const orgId = uniqueId('org');
    const walletId = await fund(orgId, FIVE_DOLLARS);
    const inner = provider(reported(0, 25));
    const charge: PromptCharge = { key: `${uniqueId('run')}:step-3`, type: 'swarm_step', part: 0 };

    // The second attempt is a new request, as a redelivered step is. Both reach the provider.
    await run(inner.port, orgId, request(), charge);
    await run(inner.port, orgId, request(), charge);

    expect(inner.calls).toBe(2);
    const rows = await store().listLedger(walletId);
    expect(rows.filter((row) => row.type === 'swarm_step')).toEqual([
      expect.objectContaining({ idempotencyKey: charge.key, rawCostMicro: 25, markupMicro: 3, fixedFeeMicro: 100_000, totalMicro: -100_028 }),
    ]);
    expect(await wallet(walletId)).toMatchObject({ balanceMicro: FIVE_DOLLARS - 100_028, heldMicro: 0 });
    expect(await store().findDrift()).toEqual([]);
  });

  it('adds the token cost of a later model call of the same step, with no second fee', async () => {
    const orgId = uniqueId('org');
    const walletId = await fund(orgId, FIVE_DOLLARS);
    const key = `${uniqueId('run')}:step-1`;

    await run(provider(reported(0, 1_000)).port, orgId, request(), { key, type: 'swarm_step', part: 0 });
    await run(provider(reported(0, 2_000)).port, orgId, request(), { key, type: 'swarm_step', part: 1 });

    const rows = await store().listLedger(walletId);
    expect(rows.find((row) => row.idempotencyKey === key)).toMatchObject({ rawCostMicro: 1_000, fixedFeeMicro: 100_000, totalMicro: -101_100 });
    expect(rows.find((row) => row.idempotencyKey === `${key}#1`)).toMatchObject({ type: 'swarm_step', rawCostMicro: 2_000, markupMicro: 200, fixedFeeMicro: 0, totalMicro: -2_200 });
    expect(await wallet(walletId)).toMatchObject({ balanceMicro: FIVE_DOLLARS - 103_300, heldMicro: 0 });
  });
});

describe('a model call that fails or reports no usage', () => {
  it('releases the hold and charges nothing when the provider refuses the call', async () => {
    const orgId = uniqueId('org');
    const walletId = await fund(orgId, FIVE_DOLLARS);
    const inner = provider({ kind: 'throws' });

    await expect(metered(inner.port).open(request(), { orgId, userId: 'user-1' }, { wallet: 'meter' })).rejects.toMatchObject({ code: 'UPSTREAM_FAILURE' });

    expect(inner.calls).toBe(1);
    expect(await wallet(walletId)).toMatchObject({ balanceMicro: FIVE_DOLLARS, heldMicro: 0 });
    expect(await store().listLedger(walletId)).toHaveLength(1);
    expect(await store().findDrift()).toEqual([]);
  });

  it('releases the hold and charges nothing when the stream fails before any output', async () => {
    const orgId = uniqueId('org');
    const walletId = await fund(orgId, FIVE_DOLLARS);

    const stream = await metered(provider({ kind: 'errors-before-output' }).port).open(request(), { orgId, userId: 'user-1' }, { wallet: 'meter' });
    await expect(drain(stream)).rejects.toMatchObject({ code: 'UPSTREAM_FAILURE' });

    expect(await wallet(walletId)).toMatchObject({ balanceMicro: FIVE_DOLLARS, heldMicro: 0 });
    expect(await store().listLedger(walletId)).toHaveLength(1);
  });

  it('charges nothing for a call stopped part-way with no usage payload, and records usage_missing', async () => {
    const orgId = uniqueId('org');
    const walletId = await fund(orgId, FIVE_DOLLARS);
    const call = request();

    const stream = await metered(provider({ kind: 'never-ends' }).port).open(call, { orgId, userId: 'user-1' }, { wallet: 'meter' });
    const reader = stream.getReader();
    expect((await reader.read()).value).toEqual({ type: 'token', text: 'hello' });
    await reader.cancel();

    expect(await wallet(walletId)).toMatchObject({ balanceMicro: FIVE_DOLLARS, heldMicro: 0 });
    const row = (await store().listLedger(walletId))[0];
    expect(row).toMatchObject({ type: 'prompt_charge', totalMicro: 0, rawCostMicro: 0, fixedFeeMicro: 0, idempotencyKey: `usage-missing:${call.requestId}` });
    expect(JSON.parse(row?.metadataJson ?? '{}')).toMatchObject({ usage_missing: true, request_id: call.requestId, model: MODEL });
    expect(await store().findDrift()).toEqual([]);
  });

  it('never charges an estimated token count: it charges nothing and records usage_missing', async () => {
    const orgId = uniqueId('org');
    const walletId = await fund(orgId, FIVE_DOLLARS);
    const call = request();
    const estimated: Behaviour = { kind: 'usage', usage: { promptTokens: 400, completionTokens: 900, totalTokens: 1_300, estimated: true } };

    await run(provider(estimated).port, orgId, call);

    expect(await wallet(walletId)).toMatchObject({ balanceMicro: FIVE_DOLLARS, heldMicro: 0 });
    expect((await store().listLedger(walletId))[0]).toMatchObject({ totalMicro: 0, idempotencyKey: `usage-missing:${call.requestId}` });
  });

  it('never stores a prompt or a reply on the ledger row', async () => {
    const orgId = uniqueId('org');
    const walletId = await fund(orgId, FIVE_DOLLARS);
    const call: InferenceRequest = { ...request(), messages: [{ role: 'user', content: 'a-secret-prompt-marker' }] };

    await run(provider(reported(5, 5)).port, orgId, call);

    const text = JSON.stringify(await store().listLedger(walletId));
    expect(text).not.toContain('a-secret-prompt-marker');
    expect(text).not.toContain('hello');
  });
});

describe('one organization and another organization\'s credit', () => {
  it('never reserves against another organization\'s balance, whatever key it sends', async () => {
    const rich = uniqueId('org');
    const richWallet = await fund(rich, FIVE_DOLLARS);
    const poor = uniqueId('org');
    await fund(poor, 0);
    const key = `${uniqueId('run')}:step-1`;
    await run(provider(reported(0, 25)).port, rich, request(), { key, type: 'swarm_step', part: 0 });
    const before = await wallet(richWallet);
    const inner = provider(reported(0, 25));

    // The poor organization names the rich one's charge key. It is still refused on its own empty balance.
    await expect(
      metered(inner.port).open(request(), { orgId: poor, userId: 'user-1' }, { wallet: 'meter', charge: { key, type: 'swarm_step', part: 0 } }),
    ).rejects.toMatchObject({ status: 402, code: 'INSUFFICIENT_CREDITS' });

    expect(inner.calls).toBe(0);
    expect(await wallet(richWallet)).toEqual(before);
  });

  it('leaves the first organization\'s ledger alone when a funded organization repeats its key', async () => {
    const first = uniqueId('org');
    const firstWallet = await fund(first, FIVE_DOLLARS);
    const second = uniqueId('org');
    const secondWallet = await fund(second, FIVE_DOLLARS);
    const key = `${uniqueId('run')}:step-1`;
    await run(provider(reported(0, 25)).port, first, request(), { key, type: 'swarm_step', part: 0 });
    const before = await wallet(firstWallet);

    await run(provider(reported(0, 9_000)).port, second, request(), { key, type: 'swarm_step', part: 0 });

    expect(await wallet(firstWallet)).toEqual(before);
    expect(await store().listLedger(firstWallet)).toHaveLength(2);
    // The second organization's hold is let go. Nothing of its own is left held, and nothing drifts.
    expect(await wallet(secondWallet)).toMatchObject({ heldMicro: 0 });
    expect(await store().findDrift()).toEqual([]);
  });
});

describe('embeddings with Usage Credits enforced', () => {
  it('refuses an empty balance before the embedding model is called', async () => {
    const orgId = uniqueId('org');
    await fund(orgId, 0);
    const inner = provider(reported(1, 1));

    await expect(
      metered(inner.port).embed({ requestId: uniqueId('embed'), inputs: ['alpha', 'beta'] }, { orgId, userId: 'user-1' }, { wallet: 'meter' }),
    ).rejects.toMatchObject({ status: 402, code: 'INSUFFICIENT_CREDITS' });
    expect(inner.embeds).toBe(0);
  });

  it('embeds for a funded balance, lets the hold go, and charges nothing while the provider reports no usage', async () => {
    const orgId = uniqueId('org');
    const walletId = await fund(orgId, FIVE_DOLLARS);
    const inner = provider(reported(1, 1));

    const vectors = await metered(inner.port).embed({ requestId: uniqueId('embed'), inputs: ['alpha', 'beta'] }, { orgId, userId: 'user-1' }, { wallet: 'meter' });

    expect(vectors).toHaveLength(2);
    expect(await wallet(walletId)).toMatchObject({ balanceMicro: FIVE_DOLLARS, heldMicro: 0 });
    expect(await store().listLedger(walletId)).toHaveLength(1);
  });
});

describe('the switch', () => {
  it('leaves an empty balance running, and touches no Usage Credits row, when it is off', async () => {
    const orgId = uniqueId('org');
    const inner = provider(reported(10, 2));

    const stream = await metered(inner.port, false).open(request(), { orgId, userId: 'user-1' }, { wallet: 'meter' });
    expect((await drain(stream)).map((event) => event.type)).toEqual(['token', 'usage']);

    expect(inner.calls).toBe(1);
    expect(await store().findWallet('org', orgId)).toBeUndefined();
  });

  const ai = (calls: { n: number }): Ai =>
    ({
      run: async (_model: string, inputs: Record<string, unknown>) => {
        calls.n += 1;
        if (Array.isArray(inputs['text'])) return { data: (inputs['text'] as string[]).map(() => [0.25]) };
        return { response: 'hello', usage: { prompt_tokens: 2_000, completion_tokens: 1_000, total_tokens: 3_000 } };
      },
    }) as unknown as Ai;
  const payload = (orgId: string, extra: Record<string, unknown> = {}) => ({
    requestId: uniqueId('req'),
    tier: 'worker-7b',
    messages: [{ role: 'user', content: 'hi' }],
    maxOutputTokens: 1_000,
    billing: { organizationId: orgId, userId: 'user-1', ...extra },
  });
  const models = { AI_MODEL_WORKER_7B: '@cf/openai/gpt-oss-120b', AI_MODEL_EMBED: '@cf/baai/bge-large-en-v1.5' };

  it('is off unless USAGE_CREDITS_ENFORCED is exactly "true": the internal route streams on an empty balance', async () => {
    for (const value of [undefined, '', 'false', '1', 'TRUE']) {
      const calls = { n: 0 };
      const orgId = uniqueId('org');
      const env = httpEnv({ AI: ai(calls), ...models, ...(value === undefined ? {} : { USAGE_CREDITS_ENFORCED: value }) });
      const response = await callInternalWith('POST', '/internal/ports/inference/stream', { env, payload: payload(orgId) });
      expect(response.status).toBe(200);
      await response.text();
      expect(calls.n).toBe(1);
      expect(await store().findWallet('org', orgId)).toBeUndefined();
    }
  });

  it('answers 402 with the store\'s code on the internal stream route when it is on, and calls no model', async () => {
    const calls = { n: 0 };
    const env = httpEnv({ AI: ai(calls), ...models, USAGE_CREDITS_ENFORCED: 'true' });

    const response = await callInternalWith('POST', '/internal/ports/inference/stream', { env, payload: payload(uniqueId('org')) });

    expect(response.status).toBe(402);
    const body = (await response.json()) as { error: { code: string; message: string; details: Record<string, unknown> } };
    expect(body.error.code).toBe('INSUFFICIENT_CREDITS');
    expect(body.error.message).toContain('Galelight Usage Credits');
    expect(body.error.details).toMatchObject({ availableMicro: 0 });
    expect(calls.n).toBe(0);
  });

  it('answers 402 on the internal embed route when it is on, and calls no model', async () => {
    const calls = { n: 0 };
    const env = httpEnv({ AI: ai(calls), ...models, USAGE_CREDITS_ENFORCED: 'true' });

    const response = await callInternalWith('POST', '/internal/ports/inference/embed', {
      env,
      payload: { requestId: uniqueId('embed'), inputs: ['alpha'], billing: { organizationId: uniqueId('org'), userId: 'user-1' } },
    });

    expect(response.status).toBe(402);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('INSUFFICIENT_CREDITS');
    expect(calls.n).toBe(0);
  });

  it('charges a funded organization at the model\'s rate, under the key the API sent', async () => {
    const calls = { n: 0 };
    const orgId = uniqueId('org');
    const walletId = await fund(orgId, FIVE_DOLLARS);
    const env = httpEnv({ AI: ai(calls), ...models, USAGE_CREDITS_ENFORCED: 'true' });
    const key = `${uniqueId('run')}:write-index`;

    const response = await callInternalWith('POST', '/internal/ports/inference/stream', {
      env,
      payload: payload(orgId, { charge: { key, type: 'swarm_step', part: 0 } }),
    });
    expect(response.status).toBe(200);
    await response.text();

    // gpt-oss-120b: 2_000 input at $0.35 per million is 700, 1_000 output at $0.75 per million is 750. Raw 1_450.
    expect((await store().listLedger(walletId))[0]).toMatchObject({
      type: 'swarm_step',
      idempotencyKey: key,
      rawCostMicro: 1_450,
      markupMicro: 145,
      fixedFeeMicro: 100_000,
      totalMicro: -101_595,
    });
    expect(await wallet(walletId)).toMatchObject({ balanceMicro: FIVE_DOLLARS - 101_595, heldMicro: 0 });
  });

  it('refuses a charge key that could collide with a deposit, a refund or another kind of charge', async () => {
    const env = httpEnv({ AI: ai({ n: 0 }), ...models, USAGE_CREDITS_ENFORCED: 'true' });
    for (const key of ['stripe:pi_123', 'usage-missing:abc', 'manual:ticket-1', 'no-step-number', 'run:step#1', '']) {
      const response = await callInternalWith('POST', '/internal/ports/inference/stream', {
        env,
        payload: payload(uniqueId('org'), { charge: { key, type: 'swarm_step', part: 0 } }),
      });
      expect(response.status).toBe(400);
    }
  });
});

describe('gateway Swarm steps with Usage Credits enforced', () => {
  function services(inner: InferencePort): HandlerServices {
    return { metered: metered(inner) } as unknown as HandlerServices;
  }
  function task(orgId: string, flowId: string): SwarmTaskMessage {
    return { flowId, taskId: 'critique-1', queue: 'debate-critique', input: { orgId, proposal: 'ship it on Friday' } } as SwarmTaskMessage;
  }

  it('charges a step once under its flow and task, however many times it is delivered', async () => {
    const orgId = uniqueId('org');
    const walletId = await fund(orgId, FIVE_DOLLARS);
    const flowId = uniqueId('flow');
    const inner = provider(reported(0, 25));
    const handler = createBaselineHandlers(services(inner.port))['debate-critique'];
    if (handler === undefined) throw new Error('no debate-critique handler');

    expect(await handler(task(orgId, flowId))).toEqual({ critique: 'hello' });
    expect(await handler(task(orgId, flowId))).toEqual({ critique: 'hello' });

    expect(inner.calls).toBe(2);
    expect(await store().listLedger(walletId)).toEqual([
      expect.objectContaining({ type: 'swarm_step', idempotencyKey: `${flowId}:critique-1`, totalMicro: -100_028 }),
      expect.objectContaining({ type: 'deposit' }),
    ]);
  });

  it('fails the step without retry, and calls no model, when the organization has no credit', async () => {
    const inner = provider(reported(0, 25));
    const handler = createBaselineHandlers(services(inner.port))['debate-critique'];
    if (handler === undefined) throw new Error('no debate-critique handler');

    const failure = await handler(task(uniqueId('org'), uniqueId('flow'))).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(NonRetryableTaskError);
    expect((failure as Error).message).toContain('INSUFFICIENT_CREDITS');
    expect(inner.calls).toBe(0);
  });

  it('puts the refusal code on the flow’s failure event, so it is read as a field and not from the text', async () => {
    const events: [string, Record<string, unknown>][] = [];
    const appendProgress = async (flowId: string, event: Record<string, unknown>) => void events.push([flowId, event]);
    const inner = provider(reported(0, 25));
    const handler = createBaselineHandlers({ ...services(inner.port), swarmQueue: { appendProgress } } as unknown as HandlerServices)[
      'debate-critique'
    ];
    if (handler === undefined) throw new Error('no debate-critique handler');
    const flowId = uniqueId('flow');

    await expect(handler(task(uniqueId('org'), flowId))).rejects.toBeInstanceOf(NonRetryableTaskError);

    expect(events).toEqual([
      [flowId, expect.objectContaining({ taskId: 'critique-1', attempt: 1, phase: 'failed', code: 'INSUFFICIENT_CREDITS' })],
    ]);
  });
});

describe('the Usage Credits sweep', () => {
  it('does nothing while the switch is off', async () => {
    expect(await sweepUsageCredits(httpEnv())).toBe('off');
  });

  it('releases a hold left by a Worker that died mid-call, once it has expired', async () => {
    const orgId = uniqueId('org');
    const walletId = await fund(orgId, FIVE_DOLLARS);
    const hold = await store().reserveBalanceHold({ walletId, userId: 'user-1', repoId: null, estimatedMicro: 250_000, idempotencyKey: uniqueId('hold') });
    // Sixteen minutes on: one minute past the hold's fifteen.
    await testEnv.D1.prepare('UPDATE wallet_holds SET expires_at = ?1 WHERE id = ?2').bind(Date.now() - 60_000, hold.holdId).run();

    const outcome = await sweepUsageCredits(httpEnv({ USAGE_CREDITS_ENFORCED: 'true' }));

    expect(outcome).toMatchObject({ expiredHolds: expect.any(Number) as number });
    expect(await wallet(walletId)).toMatchObject({ balanceMicro: FIVE_DOLLARS, heldMicro: 0 });
  });

  it('runs on the quarter-hour timer only while the switch is on', async () => {
    const jobs = (env: ReturnType<typeof httpEnv>): Promise<unknown>[] => {
      const pending: Promise<unknown>[] = [];
      const ctx = { waitUntil: (promise: Promise<unknown>) => void pending.push(promise), passThroughOnException: () => undefined } as unknown as ExecutionContext;
      const controller = { cron: '*/15 * * * *', scheduledTime: Date.now(), noRetry: () => undefined } as unknown as ScheduledController;
      worker.scheduled(controller, env, ctx);
      return pending;
    };
    const off = jobs(httpEnv());
    const on = jobs(httpEnv({ USAGE_CREDITS_ENFORCED: 'true' }));
    await Promise.all([...off, ...on]);

    expect(on).toHaveLength(off.length + 1);
  });
});
