import { describe, expect, it } from 'vitest';
import type { InferenceEvent, InferencePort, InferenceRequest } from '@galelight/core';
import { UsageCreditsRefusal } from '@galelight/usage-credits';
import { meterCiRun } from '../src/billing/ci-metering';
import { MeteredInferenceDecorator, type InferencePrincipal } from '../src/billing/metered-inference';
import { PromptCredits, createUsageCreditsStore } from '../src/billing/usage-credits';
import { billingOf, principalOf } from '../src/internal/validate';
import { previewJobOf } from '../src/previews/repository-preview';
import { pullPreviewJobOf } from '../src/previews/pull-request-preview';
import { scopeFlowSpec } from '../src/tenancy';
import { testEnv, uniqueId } from './support/bindings';

/** A spend cap counts only what names the member or the repository, so every charge has to. */

const store = () => createUsageCreditsStore(testEnv.D1);
const MODEL = 'test-model';
const RATES = { freshInputMicroPerMTok: 1_000_000, cachedInputMicroPerMTok: 1_000_000, cacheWriteMicroPerMTok: 1_000_000, outputMicroPerMTok: 1_000_000 };

const inner = {
  availableTiers: () => ['fast-3b'],
  embed: async () => [[0]],
  stream: () =>
    new ReadableStream<InferenceEvent>({
      start(controller) {
        controller.enqueue({ type: 'usage', usage: { tier: 'fast-3b', promptTokens: 10, completionTokens: 10, totalTokens: 20 } });
        controller.close();
      },
    }),
} as unknown as InferencePort;

const metered = () =>
  new MeteredInferenceDecorator({
    inner,
    externalFallbackConfigured: false,
    describeModel: () => MODEL,
    embeddingModel: MODEL,
    credits: new PromptCredits(store(), () => RATES),
  });

const request = (): InferenceRequest => ({ requestId: uniqueId('req'), tier: 'fast-3b', messages: [{ role: 'user', content: 'hi' }], maxOutputTokens: 100 });

async function call(principal: InferencePrincipal): Promise<void> {
  const reader = (await metered().open(request(), principal)).getReader();
  while (!(await reader.read()).done);
}

/** A funded organization with a cap too small for anything, on a member or on a repository. */
async function capped(scope: { userId: string | null; repoId: string | null }) {
  const orgId = uniqueId('org');
  const wallet = await store().ensureWallet('org', orgId);
  await store().creditDeposit({ walletId: wallet.id, userId: null, amountMicro: 5_000_000, idempotencyKey: `stripe:${uniqueId('pi')}` });
  await store().setCap(wallet.id, scope, 1);
  return { orgId, walletId: wallet.id };
}

const refusal = { code: 'SPEND_CAP_REACHED' };

describe('a member cap', () => {
  it('refuses that member’s model call and CI run, and not another member’s', async () => {
    const { orgId } = await capped({ userId: 'ada', repoId: null });
    await expect(call({ orgId, userId: 'owner', capUserId: 'ada' })).rejects.toMatchObject(refusal);
    await expect(call({ orgId, userId: 'owner', capUserId: 'bob' })).resolves.toBeUndefined();

    const env = { D1: testEnv.D1, USAGE_CREDITS_ENFORCED: 'true' };
    const ci = (userId: string) => ({ orgId, repoId: 'repo-1', userId, runId: uniqueId('run'), window: 'job', timeoutMs: 12_000_000 });
    await expect(meterCiRun(env, ci('ada'), async () => 'ran', () => Date.now())).rejects.toBeInstanceOf(UsageCreditsRefusal);
    await expect(meterCiRun(env, ci('bob'), async () => 'ran', () => Date.now())).resolves.toBe('ran');
  });

  it('is passed by work nobody asked for', async () => {
    const { orgId } = await capped({ userId: 'ada', repoId: null });
    await expect(call({ orgId, userId: 'ada', capUserId: null })).resolves.toBeUndefined();
  });
});

describe('a repository cap', () => {
  it('refuses a model call and an embedding in that repository, and not in another', async () => {
    const { orgId } = await capped({ userId: null, repoId: 'repo-capped' });
    await expect(call({ orgId, userId: 'ada', repoId: 'repo-capped' })).rejects.toMatchObject(refusal);
    await expect(metered().embed({ requestId: uniqueId('req'), inputs: ['x'.repeat(4_000)] }, { orgId, userId: 'ada', repoId: 'repo-capped' })).rejects.toMatchObject(refusal);
    await expect(call({ orgId, userId: 'ada', repoId: 'repo-other' })).resolves.toBeUndefined();
  });
});

describe('what a charge is written with', () => {
  const rows = async (walletId: string) =>
    (await testEnv.D1.prepare("SELECT user_id, repo_id FROM ledger_entries WHERE wallet_id = ?1 AND type <> 'deposit'").bind(walletId).all()).results;

  it.each([
    ['the member and repository named', { capUserId: 'ada', repoId: 'repo-1' }, { user_id: 'ada', repo_id: 'repo-1' }],
    ['nobody, when nobody asked', { capUserId: null }, { user_id: null, repo_id: null }],
    ['as before, without the new fields', {}, { user_id: 'owner', repo_id: null }],
  ])('is %s', async (_, sent, written) => {
    const { orgId, walletId } = await capped({ userId: 'somebody-else', repoId: null });
    await call({ orgId, userId: 'owner', ...sent });
    expect(await rows(walletId)).toEqual([written]);
  });
});

describe('what apps/api sends', () => {
  const sent = { organizationId: 'org-1', userId: 'owner' };

  it('keeps a member that is absent apart from one that is nobody', () => {
    expect(principalOf(billingOf(sent))).toEqual({ orgId: 'org-1', userId: 'owner' });
    expect(principalOf(billingOf({ ...sent, memberUserId: null }))).toEqual({ orgId: 'org-1', userId: 'owner', capUserId: null });
    expect(principalOf(billingOf({ ...sent, memberUserId: 'ada', repositoryId: 'repo-1' }))).toEqual({
      orgId: 'org-1',
      userId: 'owner',
      capUserId: 'ada',
      repoId: 'repo-1',
    });
    expect(() => billingOf({ ...sent, memberUserId: 7 })).toThrow();
    expect(() => billingOf({ ...sent, repositoryId: 'r'.repeat(129) })).toThrow();
  });

  it('carries the member into both preview jobs', () => {
    const id = crypto.randomUUID();
    expect(pullPreviewJobOf({ pullRequestId: id, memberUserId: 'ada' })).toEqual({ pullRequestId: id, memberUserId: 'ada' });
    const job = { repoId: id, previewId: id, commitSha: 'a'.repeat(40), workflowFilePath: 'w.yml' };
    expect(previewJobOf({ ...job, memberUserId: 'ada' })).toEqual({ ...job, memberUserId: 'ada' });
    expect(previewJobOf(job)).toEqual(job);
  });
});

describe('a submitted flow', () => {
  it('carries who submitted it in every step, whatever was sent', () => {
    const spec = scopeFlowSpec(
      'org-1',
      { flowId: 'f', repoId: 'r', tasks: [{ taskId: 't', queue: 'sandbox-exec', input: { memberUserId: 'somebody-else' } }] },
      'ada',
    );
    expect(spec.tasks[0]!.input['memberUserId']).toBe('ada');
  });
});
