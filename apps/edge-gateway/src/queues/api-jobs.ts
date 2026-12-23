import type { GatewayEnv } from '../env';
import { apiContainer } from '../api-container';
import { invalid, objectBody, stringField } from '../internal/validate';
import { signedInternalHeaders } from '../internal/outbound';
import { isContainerAnswer } from '../swarm/container-answers';
import { API_JOBS_QUEUE, type ApiJobMessage, type DeliveryStatus } from './api-job-message';
import {
  PREVIEW_JOB_NAME,
  PREVIEW_JOB_QUEUE,
  PreviewUnrecoverable,
  previewJobOf,
  runRepositoryPreview,
} from '../previews/repository-preview';
import {
  PULL_PREVIEW_START_JOB,
  PULL_PREVIEW_STOP_JOB,
  pullPreviewJobOf,
  runPullRequestPreview,
  stopPullRequestPreview,
} from '../previews/pull-request-preview';

export { API_JOBS_QUEUE };

/**
 * The job path between apps/api and the gateway's Queue. The gateway holds three kinds of state, all in per-key
 * Durable Objects (see src/kv/gateway-kv-entry.ts):
 *
 *  - a claim per jobId, so a repeated submit cannot enqueue the same job twice (409 to the caller);
 *  - a done marker per delivered job, so a redelivered message is acked without running the processor again;
 *  - an in-flight claim per job, so two consumers cannot deliver the same job at once.
 *
 * Flows add a pending counter per parent. Each child that completes decrements its parent's counter once, and the
 * parent is enqueued when the counter reaches zero. A retried child therefore never counts twice.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a jobId is remembered. Matches the retention apps/api gives completed jobs. */
const CLAIM_TTL_MS = 30 * DAY_MS;
/** How long a delivery claim holds. Longer than the delivery timeout, so an expired claim cannot start a second run. */
const INFLIGHT_TTL_MS = 10 * 60 * 1000;
const DELIVERY_TIMEOUT_MS = 9 * 60 * 1000;
const DELIVERY_PATH = '/internal/queues/deliver';
const DEAD_LETTER_PATH = '/internal/queues/dead-letter';
/** Outlasts a delivery claim, so a claim left by a dead invocation has expired at the next delivery. */
/** The first delivery and the `max_retries` of the consumer in wrangler.jsonc; test/api-job-busy.test.ts holds them together. */
const MAX_DELIVERIES = 6;
const HELD_RETRY_DELAY_SECONDS = INFLIGHT_TTL_MS / 1000 + 30;
/** Origin for a container request. The container ignores it, so only the path matters. */
const CONTAINER_ORIGIN = 'http://api-container';
const MAX_DELAY_SECONDS = 12 * 60 * 60;
const MAX_RETRY_DELAY_SECONDS = 15 * 60;
const MAX_FLOW_NODES = 500;
const MAX_FLOW_DEPTH = 32;
const TIMED_OUT = 'delivery timed out';
const ANSWER_START_BYTES = 512;

export interface EnqueueJobInput {
  readonly queue: string;
  readonly jobName: string;
  readonly jobId?: string | undefined;
  readonly data: unknown;
  readonly delayMs?: number | undefined;
  readonly attempts?: number | undefined;
}

export interface EnqueueOutcome {
  readonly id: string;
  readonly created: boolean;
}

/** A node of a flow tree, as apps/api posts it. Children run before their parent. */
export interface FlowNodeInput {
  readonly name: string;
  readonly queueName: string;
  readonly data: Record<string, unknown>;
  readonly jobId: string;
  readonly attempts: number;
  readonly children: readonly FlowNodeInput[];
}

export async function enqueueJob(env: GatewayEnv, input: EnqueueJobInput): Promise<EnqueueOutcome> {
  const jobId = input.jobId ?? `${input.queue}:${crypto.randomUUID()}`;
  const claim = claimKey(input.queue, jobId);
  if (!(await entry(env, claim).put('1', { ifAbsent: true, ttlMs: CLAIM_TTL_MS }))) {
    return { id: jobId, created: false };
  }
  const message: ApiJobMessage = {
    queue: input.queue,
    jobName: input.jobName,
    jobId,
    data: input.data,
    maxAttempts: input.attempts ?? 1,
  };
  try {
    await env.API_JOBS.send(message, { delaySeconds: delaySeconds(input.delayMs) });
  } catch (error) {
    // The message never reached the queue, so the claim must not block a later, correct submit.
    await entry(env, claim).delete();
    throw error;
  }
  return { id: jobId, created: true };
}

/**
 * Enqueues a whole flow tree. Every node's claim is taken first, so a repeated submit is refused before anything is
 * written. Parents are recorded before any leaf is sent, so a fast completion always finds the record it needs.
 *
 * A failure after the first send is not rolled back. Undoing the claims would let a retry re-send leaves that
 * already ran. The caller should treat a 5xx on a flow submit as an unknown outcome and submit under new job ids.
 */
export async function enqueueFlow(env: GatewayEnv, root: FlowNodeInput): Promise<EnqueueOutcome> {
  const planned: PlannedNode[] = [];
  flatten(root, undefined, 0, planned);
  const unique = new Set(planned.map((node) => claimKey(node.message.queue, node.message.jobId)));
  if (unique.size !== planned.length) throw invalid('flow job ids must be unique');

  const claimed: string[] = [];
  for (const node of planned) {
    const key = claimKey(node.message.queue, node.message.jobId);
    if (!(await entry(env, key).put('1', { ifAbsent: true, ttlMs: CLAIM_TTL_MS }))) {
      await Promise.all(claimed.map((taken) => entry(env, taken).delete()));
      return { id: root.jobId, created: false };
    }
    claimed.push(key);
  }

  for (const node of planned) {
    if (node.childCount === 0) continue;
    const jobId = node.message.jobId;
    await entry(env, nodeKey(jobId)).put(JSON.stringify(node.message), { ttlMs: CLAIM_TTL_MS });
    await entry(env, pendingKey(jobId)).put(String(node.childCount), { ttlMs: CLAIM_TTL_MS });
  }
  for (const node of planned) {
    if (node.childCount > 0) continue;
    await env.API_JOBS.send(node.message, { delaySeconds: 0 });
  }
  return { id: root.jobId, created: true };
}

/**
 * Consumer for `gitvise-api-jobs-dlq`. Each job the queue gave up on is logged, and apps/api records it, as it does
 * for its own queues. A job that did settle is only acked.
 */
export async function deliverDeadApiJobs(batch: MessageBatch<ApiJobMessage>, env: GatewayEnv): Promise<void> {
  for (const message of batch.messages) {
    const job = message.body;
    if ((await entry(env, doneKey(job.jobId)).get()) !== undefined) {
      message.ack();
      continue;
    }
    console.error({ event: 'api_job.dead_lettered', queue: job.queue, jobName: job.jobName, jobId: job.jobId });
    try {
      const response = await postToApi(env, DEAD_LETTER_PATH, {
        queue: job.queue,
        jobName: job.jobName,
        jobId: job.jobId,
        data: job.data,
        attemptsMade: message.attempts,
        failedReason: 'Delivery retries exhausted',
      });
      await response.body?.cancel();
      if (!response.ok) {
        console.error({ event: 'api_job.dead_letter_not_recorded', queue: job.queue, jobName: job.jobName, jobId: job.jobId, status: response.status });
      }
      // A refusal of the message itself would be refused again.
      if (response.ok || response.status === 400) message.ack();
      else message.retry({ delaySeconds: MAX_RETRY_DELAY_SECONDS });
    } catch {
      message.retry({ delaySeconds: MAX_RETRY_DELAY_SECONDS });
    }
  }
}

/** POSTs a signed body to apps/api. Throws `TransportFailed` when no answer comes. */
async function postToApi(env: GatewayEnv, path: string, payload: unknown): Promise<Response> {
  const secret = env.INTERNAL_GATEWAY_SECRET ?? '';
  if (secret === '') throw new TransportFailed('not-configured');
  const body = new TextEncoder().encode(JSON.stringify(payload));
  const headers = await signedInternalHeaders(secret, 'POST', path, body);
  const request = new Request(`${CONTAINER_ORIGIN}${path}`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body,
  });
  try {
    return await withTimeout(apiContainer(env).fetch(request), DELIVERY_TIMEOUT_MS);
  } catch (error: unknown) {
    throw new TransportFailed(error instanceof Error && error.message === TIMED_OUT ? 'timeout' : 'no-answer');
  }
}

/**
 * Consumer for `gitvise-api-jobs`. Each message is delivered once to the apps/api container, and redelivery is
 * absorbed by the done marker. A message is acked when it is settled (completed, failed past its attempts, or
 * unrecoverable). Anything else is retried under the queue's policy.
 */
export async function deliverApiJobs(batch: MessageBatch<ApiJobMessage>, env: GatewayEnv): Promise<void> {
  for (const message of batch.messages) {
    await deliverOne(message, env);
  }
}

async function deliverOne(message: Message<ApiJobMessage>, env: GatewayEnv): Promise<void> {
  const job = message.body;
  const settled = await entry(env, doneKey(job.jobId)).get();
  if (settled !== undefined) {
    // Already settled. A completed job may still owe its flow parent a count if the earlier run stopped before that.
    if (settled === 'completed') {
      try {
        await progressFlow(env, job);
      } catch (error: unknown) {
        deliveryFailed(message, { kind: 'flow', reason: errorName(error) });
        message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
        return;
      }
    }
    message.ack();
    return;
  }

  const inflight = inflightKey(job.jobId);
  if (!(await entry(env, inflight).put('1', { ifAbsent: true, ttlMs: INFLIGHT_TTL_MS }))) {
    jobLine('log', 'api_job.held', job, { attempt: message.attempts });
    message.retry({ delaySeconds: HELD_RETRY_DELAY_SECONDS });
    return;
  }
  const began = Date.now();
  let delivered = false;
  // Deliveries that found no free sandbox. They count against the queue's retries, not against the job's attempts.
  let turnedAway = 0;
  try {
    turnedAway = Number((await entry(env, busyKey(job.jobId)).get()) ?? 0);
    const status = await deliver(env, job, message.attempts - 1 - turnedAway, message.attempts >= MAX_DELIVERIES);
    if (status === 'no-processor') {
      deliveryFailed(message, { kind: 'processor', reason: 'no-processor', ms: Date.now() - began });
      message.retry({ delaySeconds: MAX_RETRY_DELAY_SECONDS });
      return;
    }
    if (status === 'busy') {
      await entry(env, busyKey(job.jobId)).put(String(turnedAway + 1), { ttlMs: CLAIM_TTL_MS });
      jobLine('warn', 'api_job.busy', job, { attempt: message.attempts, ms: Date.now() - began });
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      return;
    }
    delivered = true;
    await entry(env, doneKey(job.jobId)).put(status, { ttlMs: CLAIM_TTL_MS });
    if (status === 'completed') await progressFlow(env, job);
    else jobLine('warn', 'api_job.settled', job, { outcome: status, attempt: message.attempts });
    message.ack();
  } catch (error: unknown) {
    const ms = Date.now() - began;
    if (error instanceof ProcessorFailed) deliveryFailed(message, { kind: 'processor', status: error.status, ms });
    else if (error instanceof TransportFailed) {
      deliveryFailed(message, { kind: 'transport', reason: error.reason, ...(error.status === undefined ? {} : { status: error.status }), ms });
    } else deliveryFailed(message, { kind: delivered ? 'flow' : 'gateway', reason: errorName(error), ms });
    if (error instanceof ProcessorFailed && message.attempts - turnedAway >= job.maxAttempts) {
      // The processor threw on its last allowed attempt. Record the failure and stop, as BullMQ does.
      await entry(env, doneKey(job.jobId)).put('failed', { ttlMs: CLAIM_TTL_MS });
      jobLine('warn', 'api_job.settled', job, { outcome: 'failed', attempt: message.attempts });
      message.ack();
      return;
    }
    message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
  } finally {
    await entry(env, inflight).delete().catch(() => false);
  }
}

/** One structured line about a job: its ids and names, and what happened. Never its data, or anything it answered. */
function jobLine(level: 'log' | 'warn', event: string, job: ApiJobMessage, more: Record<string, unknown> = {}): void {
  console[level]({ event, queue: job.queue, jobName: job.jobName, jobId: job.jobId, ...more });
}

function deliveryFailed(message: Message<ApiJobMessage>, more: Record<string, unknown>): void {
  jobLine('warn', 'api_job.delivery_failed', message.body, { attempt: message.attempts, ...more });
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'unknown');

/**
 * POSTs one job to apps/api, through the `GitViseApiContainer` binding. Resolves with the status the container
 * reports. Throws `ProcessorFailed` when the processor threw (a 5xx), and `TransportFailed` for everything else,
 * which does not count as an attempt.
 */
async function deliver(env: GatewayEnv, job: ApiJobMessage, attemptsMade: number, last: boolean): Promise<DeliveryStatus> {
  // The gateway runs the default-branch preview itself. No container processes that job name in the cloud.
  if (job.queue === PREVIEW_JOB_QUEUE && job.jobName === PREVIEW_JOB_NAME) {
    return runPreviewJob(env, job);
  }
  // The same holds for a pull request's preview: its start, and the stop a closed or merged pull request queues.
  if (job.queue === PREVIEW_JOB_QUEUE && (job.jobName === PULL_PREVIEW_START_JOB || job.jobName === PULL_PREVIEW_STOP_JOB)) {
    return runPullPreviewJob(env, job);
  }
  const response = await postToApi(env, DELIVERY_PATH, {
    queue: job.queue,
    jobName: job.jobName,
    jobId: job.jobId,
    data: job.data,
    attemptsMade,
    maxAttempts: job.maxAttempts,
    // No delivery follows this one, so apps/api should end what it is doing rather than answer `busy` again.
    ...(last ? { lastDelivery: true } : {}),
  });
  if (response.status >= 500) {
    // The containers library answers in the container's place when it cut the call, and apps/api may still finish
    // the job. That is no attempt of the job: settled as failed here, its flow parent would never run.
    if (isContainerAnswer(response.status, await startOfBody(response))) throw new TransportFailed('container-gone', response.status);
    throw new ProcessorFailed(response.status);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new TransportFailed('status', response.status);
  }
  const reply = (await response.json().catch(() => undefined)) as { status?: unknown } | undefined;
  if (reply?.status === 'completed' || reply?.status === 'unrecoverable' || reply?.status === 'no-processor' || reply?.status === 'busy') {
    return reply.status;
  }
  throw new TransportFailed('unknown-reply');
}

/** The first part of an answer, enough to know whose it is. The rest is not read, and none of it is logged. */
async function startOfBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (let read = 0; read < ANSWER_START_BYTES; ) {
      const part = await reader.read();
      if (part.done) break;
      read += part.value.byteLength;
      text += decoder.decode(part.value.subarray(0, ANSWER_START_BYTES), { stream: true });
    }
  } catch {
    // A body that breaks off is judged on what arrived.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return text.slice(0, ANSWER_START_BYTES);
}

/**
 * Counts a completed child toward its parent, and enqueues the parent once every child has completed. Every step can
 * be run again: a delivery that stopped anywhere in here finishes the work on the next one.
 */
async function progressFlow(env: GatewayEnv, job: ApiJobMessage): Promise<void> {
  if (job.parentJobId === undefined) return;
  const parent = job.parentJobId;

  let pending: number | undefined;
  // A child counted by the version before `countChild` holds this mark, and must not be counted again.
  if ((await entry(env, countedKey(job.jobId)).get()) === undefined) {
    pending = await entry(env, pendingKey(parent)).countChild(job.jobId, CLAIM_TTL_MS);
    if (pending !== undefined) jobLine('log', 'flow.child_counted', job, { parentJobId: parent, pending });
  } else {
    const left = await entry(env, pendingKey(parent)).get();
    pending = left === undefined ? undefined : Number(left);
  }
  if (pending === undefined) return parentRecordMissing(job, parent);
  if (pending !== 0) return;

  if ((await entry(env, releasedKey(parent)).get()) !== undefined) return;
  const record = await entry(env, nodeKey(parent)).get();
  if (record === undefined) return parentRecordMissing(job, parent);
  const next = JSON.parse(record) as ApiJobMessage;
  // Marked only after the send, so an invocation that ends here sends it again rather than never. A parent sent twice
  // is delivered once: its in-flight claim and done marker see to that.
  await env.API_JOBS.send(next, { delaySeconds: 0 });
  await entry(env, releasedKey(parent)).put('1', { ttlMs: CLAIM_TTL_MS });
  jobLine('log', 'flow.parent_released', next);
}

function parentRecordMissing(child: ApiJobMessage, parent: string): void {
  console.warn({ event: 'flow.parent_record_missing', queue: child.queue, jobId: parent, childJobId: child.jobId });
}

/** Rejects when `work` has not settled within `ms`. A container stub has no abort signal, so the race is the bound. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(TIMED_OUT)), ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

/** A preview job the gateway runs. A job whose data cannot run is unrecoverable, so it is settled without retry. */
async function runPreviewJob(env: GatewayEnv, job: ApiJobMessage): Promise<DeliveryStatus> {
  const preview = previewJobOf(job.data);
  if (preview === undefined) return 'unrecoverable';
  try {
    await runRepositoryPreview(env, preview);
    return 'completed';
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    if (error instanceof PreviewUnrecoverable) {
      // apps/api says the repository or commit is gone. Retrying cannot bring it back, so settle the job now.
      console.error(`repository preview ${job.jobId} is unrecoverable: ${reason}`);
      return 'unrecoverable';
    }
    console.error(`repository preview ${job.jobId} failed: ${reason}`);
    throw new ProcessorFailed(500);
  }
}

/** A pull request preview job the gateway runs: a start, or a stop. Settled the same way as a repository preview. */
async function runPullPreviewJob(env: GatewayEnv, job: ApiJobMessage): Promise<DeliveryStatus> {
  const preview = pullPreviewJobOf(job.data);
  if (preview === undefined) return 'unrecoverable';
  try {
    if (job.jobName === PULL_PREVIEW_STOP_JOB) {
      await stopPullRequestPreview(env, preview);
    } else {
      await runPullRequestPreview(env, preview);
    }
    return 'completed';
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    if (error instanceof PreviewUnrecoverable) {
      console.error(`pull request preview ${job.jobId} is unrecoverable: ${reason}`);
      return 'unrecoverable';
    }
    console.error(`pull request preview ${job.jobId} (${job.jobName}) failed: ${reason}`);
    throw new ProcessorFailed(500);
  }
}

export class ProcessorFailed extends Error {
  constructor(readonly status: number) {
    super(`processor failed with status ${status}`);
  }
}

export class TransportFailed extends Error {
  constructor(
    readonly reason: string,
    readonly status?: number,
  ) {
    super(`delivery failed: ${reason}`);
  }
}

function retryDelaySeconds(attempts: number): number {
  return Math.min(MAX_RETRY_DELAY_SECONDS, 30 * 2 ** Math.max(0, attempts - 1));
}

function delaySeconds(delayMs: number | undefined): number {
  if (delayMs === undefined) return 0;
  if (!Number.isSafeInteger(delayMs) || delayMs < 0) throw invalid('delayMs must be a non-negative integer');
  const seconds = Math.ceil(delayMs / 1000);
  if (seconds > MAX_DELAY_SECONDS) throw invalid('delayMs must be at most 12 hours');
  return seconds;
}

interface PlannedNode {
  readonly message: ApiJobMessage;
  readonly childCount: number;
}

function flatten(node: FlowNodeInput, parentJobId: string | undefined, depth: number, out: PlannedNode[]): void {
  if (depth > MAX_FLOW_DEPTH) throw invalid(`flows nest at most ${MAX_FLOW_DEPTH} levels deep`);
  if (out.length >= MAX_FLOW_NODES) throw invalid(`flows hold at most ${MAX_FLOW_NODES} nodes`);
  out.push({
    message: {
      queue: node.queueName,
      jobName: node.name,
      jobId: node.jobId,
      data: node.data,
      maxAttempts: node.attempts,
      ...(parentJobId === undefined ? {} : { parentJobId }),
    },
    childCount: node.children.length,
  });
  for (const child of node.children) flatten(child, node.jobId, depth + 1, out);
}

/** Parses a flow tree body. Every field the gateway uses is checked, and the rest is ignored. */
export function parseFlowTree(value: unknown, depth = 0): FlowNodeInput {
  const node = objectBody(value, 'flow node');
  const children = node['children'] === undefined ? [] : node['children'];
  if (!Array.isArray(children)) throw invalid('flow node children must be an array');
  const opts = objectBody(node['opts'], 'flow node opts');
  const attempts = opts['attempts'] === undefined ? 1 : opts['attempts'];
  if (typeof attempts !== 'number' || !Number.isSafeInteger(attempts) || attempts < 1 || attempts > 100) {
    throw invalid('flow node attempts must be an integer from 1 to 100');
  }
  return {
    name: stringField(node['name'], 'flow node name', 128),
    queueName: stringField(node['queueName'], 'flow node queueName', 128),
    data: objectBody(node['data'], 'flow node data'),
    jobId: stringField(opts['jobId'], 'flow node opts.jobId', 256),
    attempts,
    children: children.map((child: unknown) => {
      if (depth + 1 > MAX_FLOW_DEPTH) throw invalid(`flows nest at most ${MAX_FLOW_DEPTH} levels deep`);
      return parseFlowTree(child, depth + 1);
    }),
  };
}

function entry(env: GatewayEnv, key: string) {
  return env.KV_ENTRIES.getByName(key);
}

const claimKey = (queue: string, jobId: string): string => `job-claim:${queue}:${jobId}`;
const doneKey = (jobId: string): string => `job-done:${jobId}`;
const inflightKey = (jobId: string): string => `job-inflight:${jobId}`;
const busyKey = (jobId: string): string => `job-busy:${jobId}`;
const countedKey = (jobId: string): string => `flow-counted:${jobId}`;
const pendingKey = (jobId: string): string => `flow-pending:${jobId}`;
const nodeKey = (jobId: string): string => `flow-node:${jobId}`;
const releasedKey = (jobId: string): string => `flow-released:${jobId}`;
