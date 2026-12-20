import { NonRetryableTaskError, type SwarmTaskHandler, type SwarmTaskMessage } from '@galelight/adapter-cloudflare';
import type { JsonValue } from '@galelight/core';
import { API_CONTAINER_INSTANCE } from '../api-container';
import type { GatewayEnv } from '../env';
import { signedInternalHeaders } from '../internal/outbound';
import { createEdgeServices } from '../composition';

/**
 * The build queues whose steps run in apps/api. A step has no executor on the gateway: the gateway signs it,
 * forwards it to the apps/api container, and records the result the container returns. `agent-qa` and
 * `agent-review` are the QA and review steps Elena runs; without them a handoff to Elena fails with no chat line.
 */
export const API_BUILD_QUEUES = [
  'agent-react-frontend',
  'agent-db-schema',
  'agent-rust-backend',
  'agent-qa',
  'agent-review',
] as const;

/** The container route that runs a build step. It must match `BUILD_STEP_PATH` in apps/api. */
export const BUILD_STEP_PATH = '/internal/swarm/tasks';
const CONTAINER_ORIGIN = 'http://api-container';
/** A file write is one model call plus one commit, so it gets the time a model reply can take. */
const BUILD_STEP_TIMEOUT_MS = 9 * 60 * 1000;

/** Handlers for the build queues, keyed by queue name. Merge them with the baseline handlers. */
export function createApiBuildHandlers(env: GatewayEnv): Record<string, SwarmTaskHandler> {
  const forward: SwarmTaskHandler = (task) => forwardBuildStep(env, task);
  return Object.fromEntries(API_BUILD_QUEUES.map((queue) => [queue, forward]));
}

/**
 * Posts one step to apps/api. A 4xx answer means the step cannot succeed as sent, so it fails without retry. A 5xx
 * or a transport error is thrown as is, so the consumer retries it under the queue's policy.
 */
export async function forwardBuildStep(env: GatewayEnv, task: SwarmTaskMessage): Promise<JsonValue> {
  try {
    return await postBuildStep(env, task);
  } catch (error: unknown) {
    // The container writes its own progress. When it could not be reached, or refused the step before it began, this
    // is the only line the chat gets for the attempt, so the step does not read as running forever.
    await recordFailure(env, task, error);
    throw error;
  }
}

async function postBuildStep(env: GatewayEnv, task: SwarmTaskMessage): Promise<JsonValue> {
  const secret = env.INTERNAL_GATEWAY_SECRET ?? '';
  if (secret === '') {
    throw new NonRetryableTaskError('build steps are not configured: INTERNAL_GATEWAY_SECRET is unset');
  }
  const body = new TextEncoder().encode(
    JSON.stringify({ flowId: task.flowId, taskId: task.taskId, queue: task.queue, input: task.input }),
  );
  const headers = await signedInternalHeaders(secret, 'POST', BUILD_STEP_PATH, body);
  const request = new Request(`${CONTAINER_ORIGIN}${BUILD_STEP_PATH}`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body,
  });
  const container = env.GitViseApiContainer.getByName(API_CONTAINER_INSTANCE);
  const response = await withTimeout(container.fetch(request), BUILD_STEP_TIMEOUT_MS);
  if (response.status >= 400 && response.status < 500) {
    const message = await response.text().catch(() => '');
    throw new NonRetryableTaskError(`build step refused (${response.status}): ${message.slice(0, 500)}`);
  }
  if (!response.ok) {
    // The body is the API's own problem document or the container's error text. It is what says why the step failed.
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    throw new Error(`build step answered ${response.status}${detail === '' ? '' : `: ${detail}`}`);
  }
  const reply = (await response.json().catch(() => undefined)) as { result?: JsonValue } | undefined;
  if (reply === undefined || reply.result === undefined) {
    throw new Error('build step reply had no result');
  }
  return reply.result;
}

/** Writes a `failed` progress line for the attempt. Best effort: a failed write must not change the step's outcome. */
async function recordFailure(env: GatewayEnv, task: SwarmTaskMessage, error: unknown): Promise<void> {
  const detail = error instanceof Error ? error.message : 'the build step failed';
  try {
    await createEdgeServices(env).swarmQueue.appendProgress(task.flowId, {
      taskId: task.taskId,
      attempt: 1,
      phase: 'failed',
      detail: detail.slice(0, 500),
      at: Date.now(),
    });
  } catch {
    // Progress is best effort. The consumer still records the step's outcome.
  }
}

/** Rejects when `work` has not settled within `ms`. A container stub has no abort signal, so the race is the bound. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('build step timed out')), ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}
