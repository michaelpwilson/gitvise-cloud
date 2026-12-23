import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudflareContainerSandboxAdapter, SandboxBusyError, type CommitSnapshotLocator } from '@galelight/adapter-cloudflare';
import type { BlobRef } from '@galelight/core';
import library from '../../../node_modules/@cloudflare/containers/dist/lib/container.js?raw';
import { app } from '../src/app';
import { meterCiRun } from '../src/billing/ci-metering';
import type { ApiJobMessage } from '../src/queues/api-job-message';
import { deliverApiJobs } from '../src/queues/api-jobs';
import { createUsageCreditsStore } from '../src/billing/usage-credits';
import type { GatewayEnv } from '../src/env';
import { createEdgeServices, SANDBOX_IMAGE } from '../src/composition';
import { httpEnv, testEnv, uniqueId } from './support/bindings';
import { signedHeaders } from './support/internal';
import { FakeBlobs, FakeContainerNamespace, type FakeScript } from './support/fake-container';

/**
 * A run whose caller died (the API container being replaced) must give its sandbox back at once, and a run that found
 * no free sandbox must say so rather than fail like a broken one.
 */

const COMMIT = 'a'.repeat(40);
const PACK_SHA = 'b'.repeat(64);
/** The platform's words, copied from a staging tail. The library does not hold them. */
const AT_LIMIT = 'Maximum number of running container instances exceeded. Try again later, or try configuring a higher value for max_instances';
const NO_INSTANCE = 'there is no container instance that can be provided to this durable object';

afterEach(() => vi.restoreAllMocks());

/** The fake namespace, with some answers of the object replaced. `hang` leaves a command running until its caller gives up. */
function containersWith(options: { hang?: boolean; leaseAnswer?: () => Response | undefined; script?: FakeScript } = {}) {
  const blobs = new FakeBlobs();
  blobs.packs.set(PACK_SHA, 'PACK-BYTES');
  const fake = new FakeContainerNamespace(blobs, options.script);
  let started: () => void = () => undefined;
  const running = new Promise<void>((resolve) => (started = resolve));
  const namespace = {
    getByName: (name: string) => {
      const real = fake.instanceFor(name).stub;
      return {
        fetch: (input: string, init?: RequestInit) => {
          const refused = input.endsWith('/lease') && init?.method === 'PUT' ? options.leaseAnswer?.() : undefined;
          if (refused !== undefined) return Promise.resolve(refused);
          if (options.hang === true && input.endsWith('/exec')) {
            started();
            return new Promise<Response>((_, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            });
          }
          return real.fetch(input, init);
        },
      };
    },
  } as unknown as GatewayEnv['CONTAINERS'];
  return { fake, namespace, running, blobs };
}

function adapter(world: ReturnType<typeof containersWith>) {
  const locator: CommitSnapshotLocator = { locate: async (): Promise<BlobRef> => ({ kind: 'packfile', sha256: PACK_SHA }) };
  return new CloudflareContainerSandboxAdapter({
    containers: world.namespace as never,
    image: 'gitvise-ci-default',
    capacity: { vcpus: 1, memoryMiB: 6144 },
    snapshots: locator,
    blobs: world.blobs.asPort(),
  });
}

const request = {
  orgId: 'org-demo',
  repoId: 'repo-demo',
  commitHash: COMMIT,
  sandbox: { image: 'gitvise-ci-default', vcpus: 1, memoryMiB: 1024, network: 'none' as const },
  command: ['npm', 'test'],
  timeoutMs: 600_000,
  env: {},
};

const deleted = (world: ReturnType<typeof containersWith>) => world.fake.instances().map((instance) => instance.log.includes('delete'));

describe('a run whose caller is gone', () => {
  it('destroys its sandbox at once, while the command is still running', async () => {
    const world = containersWith({ hang: true });
    const caller = new AbortController();
    const run = adapter(world).runStaged(request, undefined, undefined, caller.signal);
    await world.running;
    expect(deleted(world)).toEqual([false]);
    caller.abort();
    await expect(run).resolves.toMatchObject({ exitCode: 130 });
    expect(deleted(world)).toEqual([true]);
  });

  it('starts nothing when the caller left while the commit was being put in', async () => {
    const caller = new AbortController();
    const world = containersWith({ script: { onHydrate: () => caller.abort() } });
    await expect(adapter(world).runStaged(request, undefined, undefined, caller.signal)).rejects.toThrow();
    const [instance] = world.fake.instances();
    expect(instance!.execs).toHaveLength(0);
    expect(instance!.lease).toBeUndefined();
  });

  it('takes no sandbox when the caller had already left', async () => {
    const world = containersWith();
    await expect(adapter(world).runStaged(request, undefined, undefined, AbortSignal.abort())).rejects.toThrow();
    expect(world.fake.instances()).toHaveLength(0);
  });

  it('is noticed by the route, which keeps the invocation alive to release and to record the CI time', async () => {
    const orgId = uniqueId('org');
    const repoId = 'repo-demo';
    const world = containersWith({ hang: true });
    const env = httpEnv({ CONTAINERS: world.namespace, USAGE_CREDITS_ENFORCED: 'true' });
    const body = JSON.stringify({
      sandbox: { ...request.sandbox, image: SANDBOX_IMAGE },
      orgId,
      repoId,
      commitHash: COMMIT,
      command: ['npm', 'test'],
      timeoutMs: 600_000,
      env: {},
      ci: { runId: `run-${orgId}`, window: 'job-1' },
    });
    const path = '/internal/ports/sandbox/exec';
    const { calls, ctx } = context();
    const snapshot = await callInternalSnapshot(env, orgId, repoId);
    expect(snapshot).toBe(201);
    const caller = new AbortController();
    const answered = app.request(path, { method: 'POST', headers: await signedHeaders('POST', path, body), body, signal: caller.signal }, env, ctx);
    await world.running;
    expect(calls).toHaveLength(1);
    caller.abort();
    await Promise.all(calls);
    await answered;
    expect(deleted(world)).toEqual([true]);
    const store = createUsageCreditsStore(testEnv.D1);
    const wallet = await store.ensureWallet('org', orgId);
    const rows = await testEnv.D1.prepare('SELECT idempotency_key FROM ci_usage WHERE wallet_id = ?').bind(wallet.id).all();
    expect(rows.results).toEqual([{ idempotency_key: `ci:run-${orgId}:job-1` }]);
  });
});

function context() {
  const calls: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => void calls.push(promise), passThroughOnException: () => undefined, props: {} } as unknown as ExecutionContext;
  return { calls, ctx };
}

/** Records the snapshot the run hydrates from, through the gateway's own routes. */
async function callInternalSnapshot(env: GatewayEnv, orgId: string, repoId: string): Promise<number> {
  const bytes = new TextEncoder().encode('PACK-BYTES');
  const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
  await createEdgeServices(env).blobs.putBlob({ kind: 'packfile', sha256 }, new Response(bytes).body!, { byteLength: bytes.length, encoding: 'identity' });
  const path = '/internal/ports/snapshots';
  const body = JSON.stringify({ orgId, repoId, commitHash: COMMIT, sha256 });
  return (await app.request(path, { method: 'POST', headers: await signedHeaders('POST', path, body), body }, env)).status;
}

describe('a delivery that was cut while its run goes on', () => {
  // apps/api can still be running the job: the next delivery joins it inside the same process. Only the end of the
  // exec call itself says its caller is gone.
  it('leaves the sandbox alone, and the run ends as usual', async () => {
    let finish: (response: Response) => void = () => undefined;
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => (started = resolve));
    const world = containersWith();
    const real = world.namespace as unknown as { getByName(name: string): { fetch(input: string, init?: RequestInit): Promise<Response> } };
    const held = {
      getByName: (name: string) => ({
        fetch: (input: string, init?: RequestInit) => {
          if (!input.endsWith('/exec')) return real.getByName(name).fetch(input, init);
          started();
          return new Promise<Response>((resolve) => (finish = resolve));
        },
      }),
    } as unknown as GatewayEnv['CONTAINERS'];
    const caller = new AbortController();
    const run = adapter({ ...world, namespace: held }).runStaged(request, undefined, undefined, caller.signal);
    await running;

    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const env = httpEnv({
      CONTAINERS: held,
      GitViseApiContainer: { getByName: () => ({ fetch: async () => new Response('Container suddenly disconnected, try again', { status: 500 }) }) } as unknown as GatewayEnv['GitViseApiContainer'],
    });
    for (const attempts of [2, 3]) {
      const cut = {
        body: { queue: 'ci-steps', jobName: 'ci-step', jobId: uniqueId('job'), data: {}, maxAttempts: 1 },
        attempts,
        ack: vi.fn(),
        retry: vi.fn(),
      };
      await deliverApiJobs({ messages: [cut] } as unknown as MessageBatch<ApiJobMessage>, env);
      expect(cut.retry).toHaveBeenCalledOnce();
    }
    expect(deleted(world)).toEqual([false]);

    finish(Response.json({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, durationMs: 1 }));
    await expect(run).resolves.toMatchObject({ exitCode: 0, stdout: 'ok' });
    expect(deleted(world)).toEqual([true]);
  });
});

describe('a run that found no free sandbox', () => {
  it.each([AT_LIMIT, NO_INSTANCE])('is SANDBOX_BUSY, with its lease released and one line without ids: %s', async (text) => {
    const world = containersWith({ leaseAnswer: () => Response.json({ error: text }, { status: 502 }) });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(adapter(world).runStaged(request, undefined)).rejects.toBeInstanceOf(SandboxBusyError);
    expect(warn.mock.calls).toEqual([[{ event: 'sandbox.no_free_instance' }]]);
    expect(deleted(world)).toEqual([true]);
  });

  it('knows the library’s text for no instance as the installed version writes it', () => {
    expect(library).toContain(NO_INSTANCE);
  });

  it('is still an upstream failure for any other start that failed', async () => {
    const world = containersWith({ leaseAnswer: () => Response.json({ error: 'the image could not be pulled' }, { status: 502 }) });
    await expect(adapter(world).runStaged(request, undefined)).rejects.toThrow(/failed to start \(502\)/);
  });

  it('answers 503 with the code in the usual error body', async () => {
    const world = containersWith({ leaseAnswer: () => Response.json({ error: AT_LIMIT }, { status: 502 }) });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const env = httpEnv({ CONTAINERS: world.namespace });
    const path = '/internal/ports/sandbox/leases';
    const body = JSON.stringify({ image: SANDBOX_IMAGE, vcpus: 1, memoryMiB: 1024, network: 'none', timeoutMs: 60_000, env: {} });
    const response = await app.request(path, { method: 'POST', headers: await signedHeaders('POST', path, body), body }, env);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: { code: 'SANDBOX_BUSY', message: 'no sandbox is free' } });
  });

  it('is not charged: the hold is released and no CI time is recorded', async () => {
    const orgId = uniqueId('org');
    const store = createUsageCreditsStore(testEnv.D1);
    const wallet = await store.ensureWallet('org', orgId);
    await store.creditDeposit({ walletId: wallet.id, userId: null, amountMicro: 5_000_000, idempotencyKey: `stripe:${uniqueId('pi')}` });
    const before = await store.ensureWallet('org', orgId);
    await expect(
      meterCiRun(
        { D1: testEnv.D1, USAGE_CREDITS_ENFORCED: 'true' },
        { orgId, repoId: 'repo-1', userId: null, runId: `run-${orgId}`, window: 'job-1', timeoutMs: 200 * 60_000 },
        async () => {
          throw new SandboxBusyError();
        },
      ),
    ).rejects.toBeInstanceOf(SandboxBusyError);
    expect((await store.ciUsage(wallet.id)).usedMs).toBe(0);
    expect(await store.ensureWallet('org', orgId)).toEqual({ ...before, updatedAt: expect.any(Number) });
  });
});
