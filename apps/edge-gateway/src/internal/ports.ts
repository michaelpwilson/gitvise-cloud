import { sandboxForImage } from '../checks/check-image';
import { installOf } from '../sandbox/registry-egress';
import { ciBillingOf, meterCiRun } from '../billing/ci-metering';
import { Hono, type Context } from 'hono';
import {
  BLOB_ENCODINGS,
  BLOB_KINDS,
  GalelightError,
  SWARM_STEP_STATUSES,
  type BlobEncoding,
  type BlobInfo,
  type BlobKind,
  type RealtimeEvent,
  type SandboxLeaseRequest,
  type SandboxSource,
  type SandboxSpec,
  SNAPSHOT_ID_PATTERN,
  snapshotKey,
  type SwarmFlowSpec,
  type SwarmStepStatus,
  type WorktreeMutexLease,
} from '@galelight/core';
import {
  MAX_ARCHIVE_BYTES,
  fromBase64,
  toBase64,
  type SandboxArchiveRef,
  type StagedExecRequest,
} from '@galelight/adapter-cloudflare';
import type { AppEnv } from '../app-env';
import { SANDBOX_IMAGE, createEdgeServices } from '../composition';
import { usageCreditsEnforced } from '../billing/usage-credits';
import { readJson } from '../http';
import { ndjsonResponse } from './ndjson';
import {
  agentEventOf,
  embeddingRequestOf,
  identifier,
  inferenceRequestOf,
  intField,
  invalid,
  objectBody,
  presenceOf,
  roomRef,
  stringField, principalOf,
} from './validate';

/**
 * `/internal/ports/*`. Each route exposes one core port over the adapters in `@galelight/adapter-cloudflare`, so the
 * apps/api container can run its ports on Cloudflare. The bodies and replies match the clients in
 * `apps/api/src/adapter-registry/cloud/*.bridge.ts`.
 *
 * Inference needs `billing` in every request. The gateway debits the organisation, so an unattributed call is
 * refused with 400 before any credit is reserved. With `USAGE_CREDITS_ENFORCED` on, a call the organisation's
 * Galelight Usage Credits cannot cover is refused with 402 before the model is called.
 */

const MAX_SANDBOX_COMMAND = 64;
const MAX_SANDBOX_ARG_CHARS = 4_096;
const MAX_SANDBOX_ENV_CHARS = 4_096;
const MAX_SANDBOX_IMAGE_CHARS = 128;
const MAX_SANDBOX_VCPUS = 64;
const MAX_SANDBOX_MEMORY_MIB = 65_536;
const MAX_SNAPSHOT_ID_CHARS = 128;
/** A git object id: SHA-1 (40 hex) or SHA-256 (64 hex). The same rule the container adapter applies. */
const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_BLOB_BYTES = 8 * 1024 * 1024 * 1024;
/** R2's own cap on the parts of one upload. */
const MAX_PARTS = 10_000;
const MAX_UPLOAD_ID_CHARS = 2_048;
const BLOB_BYTE_HEADER = 'x-gitvise-blob-byte-length';
const BLOB_ENCODING_HEADER = 'x-gitvise-blob-encoding';
const SHA256_HEX = /^[0-9a-f]{64}$/;

export const portRoutes = new Hono<AppEnv>();

// Realtime. Yjs updates travel as base64 in JSON. The subscription is NDJSON, one event per line.

portRoutes.post('/ports/realtime/update', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const update = fromBase64(stringField(body['update'], 'update', 2_000_000));
  await realtimeFor(c).publishUpdate(roomRef(body['room']), update, stringField(body['origin'], 'origin', 128));
  return c.json({ ok: true });
});

portRoutes.post('/ports/realtime/presence', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  await realtimeFor(c).publishPresence(roomRef(body['room']), presenceOf(body['presence']));
  return c.json({ ok: true });
});

portRoutes.post('/ports/realtime/agent', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  await realtimeFor(c).publishAgentEvent(roomRef(body['room']), agentEventOf(body['event']));
  return c.json({ ok: true });
});

portRoutes.post('/ports/realtime/subscribe', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const events = realtimeFor(c).subscribe(roomRef(body['room']));
  return ndjsonResponse(events.pipeThrough(new TransformStream<RealtimeEvent, unknown>({
    transform(event, controller) {
      controller.enqueue(wireRealtimeEvent(event));
    },
  })));
});

// Inference. Metered on the gateway. `billing` is required, and the stream is NDJSON of token, tool-call, and usage.

portRoutes.post('/ports/inference/stream', async (c) => {
  const request = inferenceRequestOf(await readJson<unknown>(c.req.raw), usageCreditsEnforced(c.env));
  const { metered } = createEdgeServices(c.env);
  const events = await metered.open(
    request,
    principalOf(request.billing),
    { wallet: 'meter', ...(request.billing.charge === undefined ? {} : { charge: request.billing.charge }) },
  );
  return ndjsonResponse(events);
});

portRoutes.post('/ports/inference/embed', async (c) => {
  const request = embeddingRequestOf(await readJson<unknown>(c.req.raw));
  const { metered } = createEdgeServices(c.env);
  const vectors = await metered.embed(
    request,
    principalOf(request.billing),
    { wallet: 'meter' },
  );
  return c.json({ vectors });
});

// Snapshots. The API records a commit it has pushed to R2, so a later sandbox can hydrate it. The packfile must be
// uploaded first, as on the tenant route, so no commit points at a missing blob. The row is keyed `orgId:repoId`, the
// same key the swarm commit-patch path writes and the sandbox routes read.

portRoutes.post('/ports/snapshots', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const key = snapshotKeyOf(body);
  const commitHash = commitHashOf(body['commitHash']);
  const sha256 = stringField(body['sha256'], 'sha256', 64, 64);
  if (!SHA256_HEX.test(sha256)) throw invalid('sha256 must be a 64-character hex digest');
  const parentHash = body['parentHash'] === undefined || body['parentHash'] === null ? null : commitHashOf(body['parentHash']);

  const { snapshots, blobs } = createEdgeServices(c.env);
  const info = await blobs.headBlob({ kind: 'packfile', sha256 });
  if (info === undefined) return c.json({ code: 'NOT_FOUND', message: 'upload the packfile before recording a snapshot' }, 404);

  const outcome = await snapshots.record(key, commitHash, sha256, parentHash);
  return c.json({ outcome }, outcome === 'created' ? 201 : 200);
});

// Sandbox. Runs go to the container adapter. A lease is addressed by its id, and a missing lease answers 404.

portRoutes.post('/ports/sandbox/exec', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const { request, archive } = sandboxExecOf(body);
  const ci = ciBillingOf(body['ci']);
  const install = installOf(body['install']);
  if (install !== undefined && archive !== undefined) throw invalid('a run takes an archive or an install, not both');
  const { sandbox, checks, tests } = createEdgeServices(c.env);
  // A run with an install goes to the test sandbox, the only one with a way out. It is refused here, before any charge.
  if (install !== undefined && (tests === undefined || request.sandbox.image !== SANDBOX_IMAGE)) {
    throw new GalelightError('INVALID_STATE', 'no sandbox that can install packages is deployed for this image');
  }
  // A check run goes to the check container, which has the repository's dependencies installed, or is refused.
  // The API container can be replaced under its own call. Its sandbox is then given back at once, not at expiry.
  const caller = c.req.raw.signal;
  const run = () =>
    install === undefined || tests === undefined
      ? sandboxForImage(request.sandbox.image, sandbox, checks).runStaged(request, archive, undefined, caller)
      : tests.runStaged(request, undefined, install, caller);
  if (ci === undefined) return c.json(await outlivingCaller(c, run()));
  // A CI step: its container time counts against the organization's free minutes, then its Usage Credits.
  const orgId = snapshotIdOf(body['orgId'], 'orgId');
  const repoId = snapshotIdOf(body['repoId'], 'repoId');
  // The install and its scripts are container time too, so the hold covers them.
  const timeoutMs = request.timeoutMs + (install?.timeoutMs ?? 0);
  return c.json(await outlivingCaller(c, meterCiRun(c.env, { ...ci, orgId, repoId, timeoutMs }, run)));
});

/**
 * Work that releases and records, held open for the 30 s the runtime allows after a caller disconnects. Without this
 * the invocation ends with the disconnect, and no `finally` of it runs.
 */
function outlivingCaller<T>(c: Context<AppEnv>, work: Promise<T>): Promise<T> {
  const settled = work.then(() => undefined, () => undefined);
  try {
    c.executionCtx.waitUntil(settled);
  } catch {
    // No execution context: the app was called directly, and nothing ends the work before it is done.
  }
  return work;
}

portRoutes.post('/ports/sandbox/leases', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const request = sandboxLeaseOf(body);
  const { sandbox } = createEdgeServices(c.env);
  const lease = await sandbox.acquire(request);
  return c.json({ leaseId: lease.id }, 201);
});

portRoutes.post('/ports/sandbox/leases/:leaseId/run', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const argv = argvOf(body['argv']);
  const { sandbox } = createEdgeServices(c.env);
  const lease = await sandbox.attach(identifier(c.req.param('leaseId') ?? '', 'leaseId'));
  return c.json(await lease.run(argv, c.req.raw.signal));
});

portRoutes.delete('/ports/sandbox/leases/:leaseId', async (c) => {
  const { sandbox } = createEdgeServices(c.env);
  const lease = await sandbox.attach(identifier(c.req.param('leaseId') ?? '', 'leaseId'));
  await lease.release();
  return c.json({ released: true });
});

// Blob. The body streams straight into R2, which checks the digest in the path while it writes. The request is signed
// with UNSIGNED-PAYLOAD, so the gateway never buffers it.

portRoutes.put('/ports/blob/:kind/:sha256', async (c) => {
  const ref = blobRef(c);
  const byteLength = blobByteLength(c.req.header(BLOB_BYTE_HEADER));
  const encoding = blobEncoding(c.req.header(BLOB_ENCODING_HEADER));
  if (c.req.raw.body === null) throw invalid('body is required');
  const { blobs } = createEdgeServices(c.env);
  const created = await blobs.putBlob(ref, c.req.raw.body, { byteLength, encoding });
  return c.json({ created }, created ? 201 : 200);
});

// A blob longer than the edge takes in one request arrives as an R2 multipart upload. Each part is a buffered body whose
// digest the signature covers, so no route here is signed as `UNSIGNED-PAYLOAD`.

portRoutes.post('/ports/blob/:kind/:sha256/multipart', async (c) => {
  const ref = blobRef(c);
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const byteLength = intField(body['byteLength'], 'byteLength', 1, MAX_BLOB_BYTES);
  const encoding = blobEncoding(typeof body['encoding'] === 'string' ? body['encoding'] : undefined);
  const { blobs } = createEdgeServices(c.env);
  const uploadId = await blobs.startUpload(ref, { byteLength, encoding });
  return uploadId === undefined ? c.json({ exists: true }) : c.json({ uploadId }, 201);
});

portRoutes.put('/ports/blob/:kind/:sha256/multipart/part', async (c) => {
  const ref = blobRef(c);
  const uploadId = uploadIdOf(c.req.query('uploadId'));
  const partNumber = intField(Number(c.req.query('partNumber')), 'partNumber', 1, MAX_PARTS);
  // The bytes the signature check read, not a second copy of them.
  const bytes = await c.req.arrayBuffer();
  const { blobs } = createEdgeServices(c.env);
  const part = await blobs.uploadPart(ref, uploadId, partNumber, bytes);
  return c.json({ partNumber: part.partNumber, etag: part.etag });
});

portRoutes.post('/ports/blob/:kind/:sha256/multipart/complete', async (c) => {
  const ref = blobRef(c);
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const byteLength = intField(body['byteLength'], 'byteLength', 1, MAX_BLOB_BYTES);
  const { blobs } = createEdgeServices(c.env);
  const created = await blobs.completeUpload(ref, uploadIdOf(body['uploadId']), byteLength, uploadedParts(body['parts']));
  return c.json({ created }, created ? 201 : 200);
});

portRoutes.post('/ports/blob/:kind/:sha256/multipart/abort', async (c) => {
  const ref = blobRef(c);
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const { blobs } = createEdgeServices(c.env);
  await blobs.abortUpload(ref, uploadIdOf(body['uploadId']));
  return c.json({ aborted: true });
});

portRoutes.get('/ports/blob/:kind/:sha256', async (c) => {
  const { engine } = createEdgeServices(c.env);
  const blob = await engine.blobs.load(blobRef(c));
  if (blob === undefined) return c.json({ code: 'NOT_FOUND', message: 'no such blob' }, 404);
  return new Response(blob.body, { headers: blobHeaders(blob.info) });
});

portRoutes.on('HEAD', '/ports/blob/:kind/:sha256', async (c) => {
  const { blobs } = createEdgeServices(c.env);
  const info = await blobs.headBlob(blobRef(c));
  if (info === undefined) return new Response(null, { status: 404 });
  return new Response(null, { status: 200, headers: blobHeaders(info) });
});

// Queue. The swarm's flow state, step status, and worktree mutex, as the apps/api SwarmQueuePort calls them.

portRoutes.post('/ports/queue/flows', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const { swarmQueue } = createEdgeServices(c.env);
  return c.json(await swarmQueue.enqueueFlow(swarmFlowOf(body)));
});

portRoutes.post('/ports/queue/steps/status', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const { swarmQueue } = createEdgeServices(c.env);
  const status = await swarmQueue.getStepStatus(
    stringField(body['flowId'], 'flowId', 256),
    stringField(body['taskId'], 'taskId', 256),
  );
  return c.json({ status: status ?? null });
});

portRoutes.post('/ports/queue/steps/cas', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const { swarmQueue } = createEdgeServices(c.env);
  const ok = await swarmQueue.compareAndSetStepStatus(
    stringField(body['flowId'], 'flowId', 256),
    stringField(body['taskId'], 'taskId', 256),
    stepStatusOf(body['expected']),
    stepStatusOf(body['next']),
  );
  return c.json({ ok });
});

portRoutes.post('/ports/queue/mutex/acquire', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const { swarmQueue } = createEdgeServices(c.env);
  const lease = await swarmQueue.acquireWorktreeMutex(
    identifier(body['worktreeId'], 'worktreeId'),
    identifier(body['owner'], 'owner'),
    intField(body['ttlMs'], 'ttlMs', 1, MAX_TIMEOUT_MS),
  );
  return c.json({ lease: lease ?? null });
});

// Flow progress. The build's step events, which the chat reads back while the build runs. The Redis list the local
// runtime uses is not available here, so the progress lives in the flow's own Durable Object.
portRoutes.post('/ports/queue/progress/append', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const { swarmQueue } = createEdgeServices(c.env);
  await swarmQueue.appendProgress(stringField(body['flowId'], 'flowId', 256), objectBody(body['event'], 'event'));
  return c.json({ ok: true });
});

portRoutes.post('/ports/queue/progress/read', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const { swarmQueue } = createEdgeServices(c.env);
  const events = await swarmQueue.readProgress(stringField(body['flowId'], 'flowId', 256));
  return c.json({ events });
});

portRoutes.post('/ports/queue/mutex/release', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const { swarmQueue } = createEdgeServices(c.env);
  const ok = await swarmQueue.releaseWorktreeMutex(mutexLeaseOf(body));
  return c.json({ ok });
});

function realtimeFor(c: Context<AppEnv>) {
  return createEdgeServices(c.env).realtime;
}

/** The NDJSON line for one event. Yjs updates are base64, which the apps/api client decodes. */
function wireRealtimeEvent(event: RealtimeEvent): unknown {
  if (event['type'] === 'yjs-update') {
    return { type: 'yjs-update', room: event.room, origin: event.origin, update: toBase64(event['update']) };
  }
  return event;
}

function blobRef(c: Context<AppEnv>): { kind: BlobKind; sha256: string } {
  const kind = c.req.param('kind') ?? '';
  const sha256 = c.req.param('sha256') ?? '';
  if (!(BLOB_KINDS as readonly string[]).includes(kind)) throw invalid('blob kind is not recognised');
  if (!SHA256_HEX.test(sha256)) throw invalid('blob digest must be lowercase hex SHA-256');
  return { kind: kind as BlobKind, sha256 };
}

function uploadIdOf(value: unknown): string {
  return stringField(value, 'uploadId', MAX_UPLOAD_ID_CHARS, 1);
}

function uploadedParts(value: unknown): { partNumber: number; etag: string }[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PARTS) throw invalid('parts must be a list');
  return value.map((entry) => {
    const part = objectBody(entry, 'part');
    return {
      partNumber: intField(part['partNumber'], 'partNumber', 1, MAX_PARTS),
      etag: stringField(part['etag'], 'etag', 256, 1),
    };
  });
}

function blobByteLength(header: string | undefined): number {
  if (header === undefined || !/^\d{1,16}$/.test(header)) throw invalid(`${BLOB_BYTE_HEADER} is required`);
  return intField(Number(header), BLOB_BYTE_HEADER, 0, MAX_BLOB_BYTES);
}

function blobEncoding(header: string | undefined): BlobEncoding {
  if (header === undefined || !(BLOB_ENCODINGS as readonly string[]).includes(header)) {
    throw invalid(`${BLOB_ENCODING_HEADER} must be identity or zstd`);
  }
  return header as BlobEncoding;
}

function blobHeaders(info: BlobInfo): Headers {
  return new Headers({
    'content-type': 'application/octet-stream',
    'content-length': String(info.byteLength),
    [BLOB_BYTE_HEADER]: String(info.byteLength),
    [BLOB_ENCODING_HEADER]: info.encoding,
  });
}

/**
 * An exec request as the API's `CloudSandboxPort` sends it: the commit to hydrate (`orgId`, `repoId`, `commitHash`),
 * the sandbox spec, the argv, and the run's limits. Every field is checked here, so a malformed request is a 400 at the
 * route, not a failure deeper in the adapter. The optional archive is a reference to a blob the API already stored.
 */
function sandboxExecOf(body: Record<string, unknown>): {
  readonly request: StagedExecRequest;
  readonly archive: SandboxArchiveRef | undefined;
} {
  return {
    request: {
      sandbox: sandboxSpecOf(objectBody(body['sandbox'], 'sandbox')),
      ...sourceOf(body),
      command: argvOf(body['command']),
      timeoutMs: intField(body['timeoutMs'], 'timeoutMs', 1, MAX_TIMEOUT_MS),
      env: envOf(body['env']),
    },
    archive: archiveRefOf(body['archive']),
  };
}

/**
 * The installed-packages archive a run unpacks: its digest and byte length, both checked. A missing field means the run
 * has no archive. A present but malformed one is a 400, never a silent run without its packages.
 */
function archiveRefOf(value: unknown): SandboxArchiveRef | undefined {
  if (value === undefined) return undefined;
  const ref = objectBody(value, 'archive');
  const sha256 = stringField(ref['sha256'], 'archive.sha256', 64, 64);
  if (!SHA256_HEX.test(sha256)) throw invalid('archive.sha256 must be lowercase hex SHA-256');
  return { sha256, byteLength: intField(ref['byteLength'], 'archive.byteLength', 1, MAX_ARCHIVE_BYTES) };
}

function sandboxLeaseOf(body: Record<string, unknown>): SandboxLeaseRequest {
  const spec = sandboxSpecOf(body);
  const timeoutMs = intField(body['timeoutMs'], 'timeoutMs', 1, MAX_TIMEOUT_MS);
  const env = envOf(body['env']);
  // A lease hydrates a commit only when the caller names one. Without it the sandbox starts empty.
  if (body['source'] === undefined) return { ...spec, timeoutMs, env };
  return { ...spec, timeoutMs, env, source: sourceOf(objectBody(body['source'], 'source')) };
}

/** The image, vCPU, and memory the caller wants. `network` is not read here: the adapter always runs with none. */
function sandboxSpecOf(body: Record<string, unknown>): SandboxSpec {
  return {
    image: stringField(body['image'], 'sandbox.image', MAX_SANDBOX_IMAGE_CHARS),
    vcpus: intField(body['vcpus'], 'sandbox.vcpus', 1, MAX_SANDBOX_VCPUS),
    memoryMiB: intField(body['memoryMiB'], 'sandbox.memoryMiB', 128, MAX_SANDBOX_MEMORY_MIB),
  };
}

/**
 * The commit a sandbox hydrates from, located by `orgId:repoId`. That is the key the swarm `commit-patch` path stores
 * its snapshots under, so a commit the API registers and a commit a worker writes share one namespace. The returned
 * `repoId` is already that key, which is what the container adapter looks the snapshot up by.
 */
function sourceOf(body: Record<string, unknown>): SandboxSource {
  return {
    repoId: snapshotKeyOf(body),
    commitHash: commitHashOf(body['commitHash']),
  };
}

/**
 * `orgId:repoId` from a body's `orgId` and `repoId`. Both parts must be plain identifiers with no colon, so the key
 * splits back into exactly two parts and two different (org, repo) pairs can never share one.
 */
function snapshotKeyOf(body: Record<string, unknown>): string {
  return snapshotKey(snapshotIdOf(body['orgId'], 'orgId'), snapshotIdOf(body['repoId'], 'repoId'));
}

function snapshotIdOf(value: unknown, label: string): string {
  const id = stringField(value, label, MAX_SNAPSHOT_ID_CHARS);
  if (!SNAPSHOT_ID_PATTERN.test(id)) throw invalid(`${label} must start with a letter or digit and use only letters, digits, _ and -`);
  return id;
}

function commitHashOf(value: unknown): string {
  const hash = stringField(value, 'commitHash', 64, 40);
  if (!GIT_OBJECT_ID.test(hash)) throw invalid('commitHash must be a git object id');
  return hash;
}

function envOf(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  const entries = objectBody(value, 'env');
  const env: Record<string, string> = {};
  for (const [key, entry] of Object.entries(entries)) {
    env[key] = stringField(entry, `env.${key}`, MAX_SANDBOX_ENV_CHARS, 0);
  }
  return env;
}

function argvOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SANDBOX_COMMAND) {
    throw invalid(`argv must be an array of 1 to ${MAX_SANDBOX_COMMAND} strings`);
  }
  return value.map((arg: unknown) => stringField(arg, 'argv entry', MAX_SANDBOX_ARG_CHARS, 0));
}

function swarmFlowOf(body: Record<string, unknown>): SwarmFlowSpec {
  if (!Array.isArray(body['tasks'])) throw invalid('tasks must be an array');
  return {
    ...(body as unknown as SwarmFlowSpec),
    flowId: stringField(body['flowId'], 'flowId', 256),
    repoId: stringField(body['repoId'], 'repoId', 256),
    tasks: body['tasks'].map((task: unknown) => {
      const entry = objectBody(task, 'task');
      if (!Array.isArray(entry['dependsOn']) || entry['dependsOn'].some((dep: unknown) => typeof dep !== 'string')) {
        throw invalid('task.dependsOn must be an array of task ids');
      }
      objectBody(entry['input'], 'task.input');
      return {
        taskId: stringField(entry['taskId'], 'task.taskId', 256),
        queue: stringField(entry['queue'], 'task.queue', 128),
        dependsOn: entry['dependsOn'] as string[],
        input: entry['input'] as SwarmFlowSpec['tasks'][number]['input'],
      };
    }),
  };
}

function stepStatusOf(value: unknown): SwarmStepStatus {
  if (typeof value !== 'string' || !(SWARM_STEP_STATUSES as readonly string[]).includes(value)) {
    throw invalid(`step status must be one of ${SWARM_STEP_STATUSES.join(', ')}`);
  }
  return value as SwarmStepStatus;
}

function mutexLeaseOf(body: Record<string, unknown>): WorktreeMutexLease {
  return {
    worktreeId: identifier(body['worktreeId'], 'worktreeId'),
    owner: identifier(body['owner'], 'owner'),
    token: stringField(body['token'], 'token', 256),
    expiresAtMs: intField(body['expiresAtMs'], 'expiresAtMs', 0, Number.MAX_SAFE_INTEGER),
  };
}

