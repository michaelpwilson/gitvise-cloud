import { recordStoredFile } from './deletion/stored-objects';
import { GalelightEngine, type BlobRef, type BlobKind, type InferenceTier } from '@galelight/core';
import {
  CloudflareContainerSandboxAdapter,
  CloudflareDurableRealtimeAdapter,
  CloudflareR2BlobStorageAdapter,
  CloudflareVectorizeAdapter,
  CloudflareWorkersAiInferenceAdapter,
  CloudflareWorkflowQueueAdapter,
  type CommitSnapshotLocator,
  type ExternalFallback,
} from '@galelight/adapter-cloudflare';
import type { GatewayEnv } from './env';
import { agentRouter } from './inference/agent-route';
import { DirectInferenceDisabled, MeteredInferenceDecorator } from './billing/metered-inference';
import { recordUsage } from './billing/ledger';
import { PromptCredits, createUsageCreditsStore, usageCreditsEnforced } from './billing/usage-credits';
import { CHECK_IMAGE } from './checks/check-image';

/**
 * The one sandbox image this deployment builds (see ./Dockerfile). The name matches the image the API asks for in its
 * CI runner and its linear verifier, so those requests resolve here without a per-caller alias.
 */
export const SANDBOX_IMAGE = 'gitvise-ci-default';

/**
 * Size of the container instance type in wrangler.jsonc. `standard-2` is 1 vCPU and 6 GiB.
 * Requests above it are refused, because the platform sizes containers per app, not per lease.
 */
export const SANDBOX_CAPACITY = { vcpus: 1, memoryMiB: 6144 } as const;

export interface EdgeServices {
  /** The engine for every port except inference. Its inference port refuses direct calls. */
  readonly engine: GalelightEngine;
  readonly sandbox: CloudflareContainerSandboxAdapter;
  /** The check container's adapter. Undefined on a deployment that has no check container bound. */
  readonly checks: CloudflareContainerSandboxAdapter | undefined;
  /** The test sandbox's adapter, for runs that install packages. Undefined where none is bound. */
  readonly tests: CloudflareContainerSandboxAdapter | undefined;
  readonly swarmQueue: CloudflareWorkflowQueueAdapter;
  readonly snapshots: D1CommitSnapshots;
  readonly blobs: CloudflareR2BlobStorageAdapter;
  /** Records a commit pack made here, before it is uploaded. `repoId` is the snapshot key, `orgId:repoId`. */
  readonly recordCommitPack: (pack: { readonly repoId: string; readonly commitHash: string; readonly sha256: string }) => Promise<void>;
  /**
   * The only way to run inference. Every call is metered. With `USAGE_CREDITS_ENFORCED` on, every call also reserves
   * Galelight Usage Credits before the model is called and settles the exact charge after.
   */
  readonly metered: MeteredInferenceDecorator;
  /** The room adapter itself, with agent events. The engine's realtime service wraps it and omits those. */
  readonly realtime: CloudflareDurableRealtimeAdapter;
}

/** Writes the record of a commit pack made by this Worker, under the name apps/api gives the same pack. */
export function commitPackRecorder(db: D1Database): EdgeServices['recordCommitPack'] {
  return ({ repoId, commitHash, sha256 }) => {
    const [orgId, repo] = repoId.includes(':') ? repoId.split(':') : [undefined, repoId];
    return recordStoredFile(db, { source: 'commit-pack', name: `${repoId}:${commitHash}`, kind: 'packfile', sha256, repoId: repo, workspaceId: orgId });
  };
}

/**
 * Composition root for the gateway. Every core port is built from Cloudflare bindings here, so the
 * routes below only ever talk to `GalelightEngine` or the metered decorator. Cheap enough to build per request.
 */
export function createEdgeServices(env: GatewayEnv): EdgeServices {
  const blobs = new CloudflareR2BlobStorageAdapter(env.R2);
  const snapshots = new D1CommitSnapshots(env.D1);
  const sandbox = new CloudflareContainerSandboxAdapter({
    containers: env.CONTAINERS,
    image: SANDBOX_IMAGE,
    capacity: SANDBOX_CAPACITY,
    snapshots,
    blobs,
  });
  const checks =
    env.CHECK_CONTAINERS === undefined
      ? undefined
      : new CloudflareContainerSandboxAdapter({
          containers: env.CHECK_CONTAINERS,
          image: CHECK_IMAGE,
          capacity: SANDBOX_CAPACITY,
          snapshots,
          blobs,
        });
  const tests =
    env.TEST_SANDBOXES === undefined
      ? undefined
      : new CloudflareContainerSandboxAdapter({
          containers: env.TEST_SANDBOXES,
          image: SANDBOX_IMAGE,
          capacity: SANDBOX_CAPACITY,
          snapshots,
          blobs,
        });
  const swarmQueue = new CloudflareWorkflowQueueAdapter(env);

  const fallback = externalFallback(env);
  const models: { readonly [tier in InferenceTier]?: string | undefined } = {
    'fast-3b': env.AI_MODEL_FAST_3B,
    'worker-7b': env.AI_MODEL_WORKER_7B,
    'architect-30b': env.AI_MODEL_ARCHITECT_30B,
  };
  const embeddingModel = env.AI_MODEL_EMBED;
  const rawInference = new CloudflareWorkersAiInferenceAdapter({
    ai: env.AI,
    models,
    embeddingModel,
    fallback,
    aiGatewayId: env.CF_AI_GATEWAY_ID,
  });

  const metered = new MeteredInferenceDecorator({
    inner: rawInference,
    externalFallbackConfigured: fallback !== undefined,
    describeModel: (tier, external) => (external ? `external:${fallback?.model ?? ''}` : (models[tier] ?? tier)),
    // A teammate's saved model, run on Workers AI or on the workspace's own provider key.
    route: agentRouter({
      enforced: usageCreditsEnforced(env),
      db: env.D1,
      secretsKey: env.SECRETS_ENCRYPTION_KEY,
      workersAi: (model, request) =>
        new CloudflareWorkersAiInferenceAdapter({ ai: env.AI, models: { [request.tier]: model }, aiGatewayId: env.CF_AI_GATEWAY_ID }).stream(request),
      fetch: (input, init) => fetch(input, init),
    }),
    embeddingModel,
    // The row only: the balances on `organizations` are the retired wallet's and are left alone.
    onSettled: (record) => recordUsage(env.D1, record, { refreshMirror: false }),
    credits: usageCreditsEnforced(env) ? new PromptCredits(createUsageCreditsStore(env.D1)) : undefined,
  });

  const realtime = new CloudflareDurableRealtimeAdapter(env.REALTIME_ROOMS);
  const engine = new GalelightEngine({
    sandbox,
    swarmQueue,
    realtime,
    vectorMemory: new CloudflareVectorizeAdapter(env.VECTORIZE, env.D1),
    blobStorage: blobs,
    inference: new DirectInferenceDisabled(rawInference),
  });

  return { engine, sandbox, checks, tests, swarmQueue, snapshots, blobs, metered, realtime, recordCommitPack: commitPackRecorder(env.D1) };
}

function externalFallback(env: GatewayEnv): ExternalFallback | undefined {
  const model = (env.ARCHITECT_FALLBACK_MODEL ?? '').trim();
  const provider = (env.ARCHITECT_BYOK_PROVIDER ?? '').trim();
  const accountId = (env.CF_ACCOUNT_ID ?? '').trim();
  if (provider !== '' && accountId !== '') {
    if (model === '') {
      throw new Error('ARCHITECT_FALLBACK_MODEL must be set when ARCHITECT_BYOK_PROVIDER is set');
    }
    return {
      baseUrl: 'https://gateway.ai.cloudflare.com',
      model,
      apiKey: env.ARCHITECT_FALLBACK_API_KEY,
      provider,
      byokAlias: env.ARCHITECT_BYOK_ALIAS,
      accountId,
      gatewayId: env.CF_AI_GATEWAY_ID,
    };
  }
  const baseUrl = (env.ARCHITECT_FALLBACK_URL ?? '').trim();
  if (baseUrl === '') return undefined;
  if (model === '') {
    throw new Error('ARCHITECT_FALLBACK_MODEL must be set when ARCHITECT_FALLBACK_URL is set');
  }
  return { baseUrl, model, apiKey: env.ARCHITECT_FALLBACK_API_KEY, byokAlias: env.ARCHITECT_BYOK_ALIAS, gatewayId: env.CF_AI_GATEWAY_ID };
}

/**
 * Commit-to-packfile index on D1, with each commit's parent. Snapshots are immutable: a commit maps to one packfile,
 * forever.
 */
export class D1CommitSnapshots implements CommitSnapshotLocator {
  constructor(private readonly db: D1Database) {}

  async locate(repoId: string, commitHash: string): Promise<BlobRef | undefined> {
    const row = await this.db
      .prepare('SELECT blob_sha256 FROM commit_snapshots WHERE repo_id = ?1 AND commit_hash = ?2')
      .bind(repoId, commitHash)
      .first<{ blob_sha256: string }>();
    if (row === null) return undefined;
    const kind: BlobKind = 'packfile';
    return { kind, sha256: row.blob_sha256 };
  }

  /**
   * Records the mapping. Re-recording the same packfile is fine; pointing a commit elsewhere is a conflict.
   * `parentHash` is the commit this one was built on, or null for a root commit.
   */
  async record(
    repoId: string,
    commitHash: string,
    sha256: string,
    parentHash: string | null = null,
  ): Promise<'created' | 'unchanged'> {
    const result = await this.db
      .prepare(
        `INSERT INTO commit_snapshots (repo_id, commit_hash, blob_sha256, parent_hash)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (repo_id, commit_hash) DO NOTHING`,
      )
      .bind(repoId, commitHash, sha256, parentHash)
      .run();
    if (result.meta.changes > 0) return 'created';

    const existing = await this.locate(repoId, commitHash);
    if (existing?.sha256 !== sha256) {
      throw new CommitSnapshotConflict(repoId, commitHash);
    }
    return 'unchanged';
  }
}

export class CommitSnapshotConflict extends Error {
  constructor(repoId: string, commitHash: string) {
    super(`commit ${commitHash} in ${repoId} already has a different snapshot`);
    this.name = 'CommitSnapshotConflict';
  }
}
