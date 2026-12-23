import { describe, expect, it } from 'vitest';
import type { InferenceEvent, InferencePort, InferenceRequest } from '@galelight/core';
import { UsageCreditsRefusal } from '@galelight/usage-credits';
import { MeteredInferenceDecorator } from '../src/billing/metered-inference';
import { PromptCredits, createUsageCreditsStore } from '../src/billing/usage-credits';
import { agentRouter } from '../src/inference/agent-route';
import { inferenceRequestOf } from '../src/internal/validate';
import { testEnv, uniqueId } from './support/bindings';

/**
 * A call made for a teammate runs on the model and instructions saved for that teammate, read from the real local D1.
 */

const SECRETS_KEY = btoa('k'.repeat(32));
const KEY = 'sk-test-not-a-real-key-0123456789';
const OSS = '@cf/openai/gpt-oss-120b';
const GLM = '@cf/zai-org/glm-5.3';
const CLAUDE = 'anthropic:claude-sonnet-5-6';

async function seal(text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('k'.repeat(32)), 'AES-GCM', false, ['encrypt']);
  const out = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text)));
  const b64 = (value: Uint8Array) => btoa(String.fromCharCode(...value)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return `v1.${b64(iv)}.${b64(out.slice(-16))}.${b64(out.slice(0, -16))}`;
}

async function workspace(): Promise<string> {
  const orgId = uniqueId('org');
  await testEnv.D1.prepare(
    `INSERT INTO organizations (id, name, slug, tier, is_personal, plan, max_members, subscription_status, has_used_pro_trial)
     VALUES (?1, ?1, ?1, 'pro', 0, 'business', 10, 'active', 0)`,
  )
    .bind(orgId)
    .run();
  return orgId;
}

async function saveAgent(orgId: string, memberId: string, modelId: string, fallback: string | null = null): Promise<void> {
  await testEnv.D1.prepare(
    `INSERT INTO workspace_agent_configs (workspace_id, member_id, model_id, fallback_model_id, temperature, custom_instructions)
     VALUES (?1, ?2, ?3, ?4, 0.3, 'Always answer in French.')`,
  )
    .bind(orgId, memberId, modelId, fallback)
    .run();
}

async function saveKey(orgId: string, provider: string): Promise<void> {
  await testEnv.D1.prepare('INSERT INTO organization_provider_keys (organization_id, provider, key_sealed) VALUES (?1, ?2, ?3)')
    .bind(orgId, provider, await seal(KEY))
    .run();
}

function answer(text: string): ReadableStream<InferenceEvent> {
  return new ReadableStream<InferenceEvent>({
    start(controller) {
      controller.enqueue({ type: 'token', text });
      controller.enqueue({ type: 'usage', usage: { tier: 'worker-7b', promptTokens: 1_000, completionTokens: 1_000, totalTokens: 2_000 } });
      controller.close();
    },
  });
}

function harness(options: { fail?: string; reply?: () => Response; enforced?: boolean; charge?: boolean; db?: D1Database } = {}) {
  const workers: { model: string; request: InferenceRequest }[] = [];
  const outbound: { url: string; headers: Headers; body: string }[] = [];
  const recorded: string[] = [];
  let tierCalls = 0;
  const inner = {
    availableTiers: () => ['worker-7b'],
    stream: () => {
      tierCalls += 1;
      return answer('tier');
    },
  } as unknown as InferencePort;
  const metered = new MeteredInferenceDecorator({
    inner,
    externalFallbackConfigured: false,
    describeModel: () => 'tier-model',
    onSettled: (record) => void recorded.push(record.model),
    credits: options.enforced === true && options.charge !== false ? new PromptCredits(createUsageCreditsStore(testEnv.D1)) : undefined,
    route: agentRouter({
      enforced: options.enforced === true,
      db: options.db ?? testEnv.D1,
      secretsKey: SECRETS_KEY,
      workersAi: (model, request) => {
        workers.push({ model, request });
        if (model === options.fail) {
          return new ReadableStream<InferenceEvent>({ start: (c) => c.error(new Error('Workers AI answered 503')) });
        }
        return answer(model);
      },
      fetch: (async (url: string, init: RequestInit) => {
        outbound.push({ url: String(url), headers: new Headers(init.headers), body: String(init.body) });
        return options.reply?.() ?? new Response('no', { status: 401 });
      }) as unknown as typeof fetch,
    }),
  });
  return { metered, workers, outbound, recorded, tierCalls: () => tierCalls };
}

function call(memberId?: string, extra: { spoken?: boolean } = {}): InferenceRequest {
  return inferenceRequestOf({
    ...extra,
    requestId: uniqueId('req'),
    tier: 'worker-7b',
    messages: [
      { role: 'system', content: 'You are building.' },
      { role: 'user', content: 'Go' },
    ],
    billing: { organizationId: 'o', userId: 'u' },
    modelId: 'caller-chosen-model',
    ...(memberId === undefined ? {} : { memberId }),
  });
}

async function text(stream: ReadableStream<InferenceEvent>): Promise<string> {
  const reader = stream.getReader();
  let out = '';
  for (;;) {
    const next = await reader.read();
    if (next.done) return out;
    if (next.value.type === 'token') out += next.value.text;
  }
}

describe('the model and instructions saved for a teammate', () => {
  it('keeps the chat voice out of a call that writes files or JSON', async () => {
    const orgId = await workspace();
    await saveAgent(orgId, 'devon', OSS);
    const { metered, workers } = harness();
    const principal = { orgId, userId: 'user-1' };

    await text(await metered.open(call('devon'), principal));
    await text(await metered.open(call('devon', { spoken: true }), principal));

    const [written, spoken] = workers.map((w) => w.request.messages[0]?.content);
    expect(written).toBe('You are building.\n\nAlways answer in French.');
    expect(spoken).toContain('sprint channel');
    expect(spoken).toContain('Always answer in French.');
  });

  it('answer that teammate’s call, and not another’s', async () => {
    const orgId = await workspace();
    await saveAgent(orgId, 'devon', OSS);
    await saveAgent(orgId, 'elena', GLM);
    const { metered, workers, recorded, tierCalls } = harness();
    const principal = { orgId, userId: 'user-1' };

    expect(await text(await metered.open(call('devon'), principal))).toBe(OSS);
    expect(await text(await metered.open(call('elena'), principal))).toBe(GLM);

    expect(tierCalls()).toBe(0);
    expect(recorded).toEqual([OSS, GLM]);
    expect(workers[0]?.request.messages[0]?.content).toContain('Always answer in French.');
    expect(workers[0]?.request.temperature).toBe(0.3);
  });

  const FLAGSHIP = '@cf/nvidia/nemotron-3-120b-a12b';

  /** A personal account, or a shared organization nobody has paid a plan for, with the flagship saved for Devon. */
  async function account(kind: 'personal' | 'shared', paidWith?: 'deposit' | 'team'): Promise<string> {
    const orgId = await workspace();
    await testEnv.D1.prepare("UPDATE organizations SET plan = ?2, is_personal = ?3, max_members = ?4, subscription_status = 'none' WHERE id = ?1")
      .bind(orgId, kind === 'personal' ? 'free' : 'business', kind === 'personal' ? 1 : 0, kind === 'personal' ? 1 : 10)
      .run();
    if (paidWith === 'deposit') {
      const store = createUsageCreditsStore(testEnv.D1);
      const wallet = await store.ensureWallet('org', orgId);
      await store.creditDeposit({ walletId: wallet.id, userId: 'u', amountMicro: 5_000_000, idempotencyKey: `stripe:${uniqueId('pi')}` });
    }
    if (paidWith === 'team') {
      await testEnv.D1.prepare(
        `INSERT INTO team_subscriptions (org_id, stripe_subscription_id, status, seats, event_created, created_at, updated_at)
         VALUES (?1, ?2, 'active', 2, 1, 1, 1)`,
      )
        .bind(orgId, uniqueId('sub'))
        .run();
    }
    await saveAgent(orgId, 'devon', FLAGSHIP);
    return orgId;
  }

  /** Which model answered, asked as a chat reply. The credits charge is left out: only the choice of model is tested. */
  async function answered(orgId: string, enforced: boolean, spoken = false): Promise<{ said: string; model: string }> {
    const { metered, workers } = harness({ enforced, charge: false });
    const said = await text(await metered.open(call('devon', { spoken }), { orgId, userId: 'u' }));
    return { said, model: workers[0]!.model };
  }

  it.each([
    ['a personal account with a deposit', 'personal', 'deposit'],
    ['a shared organization with a deposit', 'shared', 'deposit'],
    ['a shared organization with a Team', 'shared', 'team'],
  ] as const)('gives %s every model once credits are enforced', async (_, kind, paidWith) => {
    expect((await answered(await account(kind, paidWith), true)).model).toBe(FLAGSHIP);
  });

  it.each(['personal', 'shared'] as const)('holds a %s account with neither to the Free models, and says so in chat', async (kind) => {
    const orgId = await account(kind);
    const chat = await answered(orgId, true, true);
    expect(chat.model).not.toBe(FLAGSHIP);
    expect(chat.said).toMatch(/^\(.*needs Usage Credits.*\)\n\n/);
    // A call that writes files or JSON is not spoken, so nothing is added to it.
    const written = await answered(orgId, true);
    expect(written.said).toBe(written.model);
  });

  it('says it once in a reply, not again on the rounds that follow a tool call', async () => {
    const orgId = await account('shared');
    const { metered } = harness({ enforced: true, charge: false });
    const round = async (said: string) =>
      text(
        await metered.open(
          {
            ...call('devon', { spoken: true }),
            messages: [
              { role: 'user', content: 'go' },
              { role: 'assistant', content: said },
              { role: 'tool', content: 'done', toolCallId: 'call-1' },
            ],
          },
          { orgId, userId: 'u' },
        ),
      );
    expect(await round('(said already) Looking.')).not.toContain('needs Usage Credits');
    // A first round that only called a tool said nothing, so the next one still says it.
    expect(await round('')).toContain('needs Usage Credits or a Team');
  });

  it.each([
    ['a model that is no longer offered', '@cf/retired/model', /is not a model Galelight offers/],
    ['their own endpoint when none is set up', 'byok:provider', /Your own model endpoint is not set up/],
  ])('says the true reason for %s', async (_, saved, sentence) => {
    const orgId = await account('shared', 'deposit');
    await saveAgent(orgId, 'kenji', 'byok:provider');
    // The table's check allows only today's catalog, so a model retired after it was saved is put in as it is read.
    const db = new Proxy(testEnv.D1, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => target.prepare(sql.replace(/\bmodel_id,/, `'${saved}' AS model_id,`));
        }
        const value = Reflect.get(target, property) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const { metered } = harness({ enforced: true, charge: false, db });
    const said = await text(await metered.open(call('kenji', { spoken: true }), { orgId, userId: 'u' }));
    expect(said).toMatch(sentence);
    expect(said).not.toContain('Usage Credits');
  });

  it('holds an organization nobody has paid a plan for to the Free models while credits are not enforced', async () => {
    expect((await answered(await account('shared', 'deposit'), false)).model).not.toBe(FLAGSHIP);
    // Neither paying nor a plan unlocks it while credits are not charged, so neither is offered.
    const { said } = await answered(await account('shared'), false, true);
    expect(said).toMatch(/^\(.*is not available on this account yet.*\)\n\n/);
    expect(said).not.toContain('Usage Credits');
    const paid = await workspace();
    await saveAgent(paid, 'devon', FLAGSHIP);
    expect((await answered(paid, false)).model).toBe(FLAGSHIP);
  });

  it('leaves a call made for nobody on the tier’s model', async () => {
    const { metered, tierCalls } = harness();
    expect(await text(await metered.open(call(), { orgId: await workspace(), userId: 'u' }))).toBe('tier');
    expect(tierCalls()).toBe(1);
  });

  it('falls back once when the saved model is busy', async () => {
    const orgId = await workspace();
    await saveAgent(orgId, 'devon', OSS, GLM);
    const { metered } = harness({ fail: OSS });
    expect(await text(await metered.open(call('devon'), { orgId, userId: 'u' }))).toBe(GLM);
  });

  it('refuses a teammate who is turned off, and a policy the hosted service cannot honour', async () => {
    const orgId = await workspace();
    await saveAgent(orgId, 'devon', OSS);
    await testEnv.D1.prepare('UPDATE workspace_agent_configs SET enabled = 0 WHERE workspace_id = ?1').bind(orgId).run();
    const { metered, workers, tierCalls } = harness();
    await expect(metered.open(call('devon'), { orgId, userId: 'u' })).rejects.toThrow('Devon is turned off for this workspace');

    const restricted = await workspace();
    await testEnv.D1.prepare("INSERT INTO organization_inference_policies (organization_id, mode) VALUES (?1, 'eu_western')").bind(restricted).run();
    await expect(metered.open(call(), { orgId: restricted, userId: 'u' })).rejects.toThrow(/no model was called/);
    expect(workers).toHaveLength(0);
    expect(tierCalls()).toBe(0);
  });

  it('refuses a provider model with no saved key, and runs no other model', async () => {
    const orgId = await workspace();
    await saveAgent(orgId, 'devon', CLAUDE, GLM);
    const { metered, workers, outbound, tierCalls } = harness();
    await expect(metered.open(call('devon'), { orgId, userId: 'u' })).rejects.toThrow(/no Anthropic API key is saved/);
    expect([workers.length, outbound.length, tierCalls()]).toEqual([0, 0, 0]);
  });

  it('sends the workspace’s own key to the provider, and only that workspace’s', async () => {
    const [mine, other] = [await workspace(), await workspace()];
    await saveAgent(mine, 'devon', CLAUDE);
    await saveAgent(other, 'devon', CLAUDE);
    await saveKey(mine, 'anthropic');
    const { metered, outbound } = harness();
    await expect(metered.open(call('devon'), { orgId: mine, userId: 'u' })).rejects.toThrow(/rejected the API key/);
    await expect(metered.open(call('devon'), { orgId: other, userId: 'u' })).rejects.toThrow(/no Anthropic API key is saved/);
    expect(outbound).toHaveLength(1);
    expect(outbound[0]?.headers.get('x-api-key')).toBe(KEY);
    expect(outbound[0]?.body).toContain('claude-sonnet-5-6');
  });

  it('charges a call on the workspace’s own key the fixed fee alone', async () => {
    const orgId = await workspace();
    await saveAgent(orgId, 'devon', 'xai:grok-4.7');
    await saveKey(orgId, 'xai');
    const principal = { orgId, userId: 'user-1' };
    const reply = () =>
      new Response(
        'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1000000,"completion_tokens":1000000}}\n\ndata: [DONE]\n\n',
      );
    const { metered, recorded } = harness({ reply, enforced: true });
    await expect(metered.open(call('devon'), principal)).rejects.toThrow(UsageCreditsRefusal);

    const store = createUsageCreditsStore(testEnv.D1);
    const wallet = await store.ensureWallet('org', orgId);
    await store.creditDeposit({ walletId: wallet.id, userId: 'user-1', amountMicro: 5_000_000, idempotencyKey: `stripe:${uniqueId('pi')}` });
    expect(await text(await metered.open(call('devon'), principal))).toBe('hi');
    expect(recorded).toEqual(['xai:grok-4.7']);
    expect((await store.ensureWallet('org', orgId)).balanceMicro).toBe(5_000_000 - 100_000);
  });
});
