import {
  ExecutorUnavailableError,
  NonRetryableTaskError,
  type FailedAttempt,
  type SwarmTaskHandler,
  type SwarmTaskMessage,
} from '@galelight/adapter-cloudflare';
import type { JsonValue } from '@galelight/core';
import { apiContainer } from '../api-container';
import type { GatewayEnv } from '../env';
import { signedInternalHeaders } from '../internal/outbound';
import { API_BUILD_QUEUES } from './api-build-queues';
import { isContainerAnswer } from './container-answers';

export { API_BUILD_QUEUES };

/** The container route that runs a build step. It must match `BUILD_STEP_PATH` in apps/api. */
export const BUILD_STEP_PATH = '/internal/swarm/tasks';
const CONTAINER_ORIGIN = 'http://api-container';
/** A file write is one model call plus one commit, so it gets the time a model reply can take. */
const BUILD_STEP_TIMEOUT_MS = 9 * 60 * 1000;
const TIMED_OUT = 'build step timed out';

/** An error apps/api answered itself. The status is what the attempt's log line shows. */
class BuildStepAnswered extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Handlers for the build queues, keyed by queue name. Merge them with the baseline handlers. */
export function createApiBuildHandlers(env: GatewayEnv): Record<string, SwarmTaskHandler> {
  const forward: SwarmTaskHandler = (task) => forwardBuildStep(env, task);
  return Object.fromEntries(API_BUILD_QUEUES.map((queue) => [queue, forward]));
}

/**
 * Posts one step to apps/api. A 4xx answer means the step cannot succeed as sent, so it fails without retry. A call
 * the container never took or finished is thrown as `ExecutorUnavailableError`, which the consumer waits out. An
 * error apps/api answered itself, and a step that ran the whole time allowed, are tried only as often as before, since
 * each try can cost a model call.
 */
export async function forwardBuildStep(env: GatewayEnv, task: SwarmTaskMessage): Promise<JsonValue> {
  return postBuildStep(env, task);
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
  const container = apiContainer(env);
  let response: Response;
  try {
    response = await withTimeout(container.fetch(request), BUILD_STEP_TIMEOUT_MS);
  } catch (error: unknown) {
    if (error instanceof Error && error.message === TIMED_OUT) throw error;
    throw new ExecutorUnavailableError(`build step could not reach the API container: ${error instanceof Error ? error.message : 'unknown'}`);
  }
  if (!response.ok) {
    // The body is the API's own problem document or the library's error text. It is what says why the step failed.
    const body = await response.text().catch(() => '');
    const detail = `build step answered ${response.status}${body === '' ? '' : `: ${body.slice(0, 300)}`}`;
    if (isContainerAnswer(response.status, body)) throw new ExecutorUnavailableError(detail, response.status);
    if (response.status >= 400 && response.status < 500) {
      throw new NonRetryableTaskError(`build step refused (${response.status}): ${body.slice(0, 500)}`);
    }
    throw new BuildStepAnswered(detail, response.status);
  }
  const reply = (await response.json().catch(() => undefined)) as { result?: JsonValue } | undefined;
  if (reply === undefined || reply.result === undefined) {
    throw new Error('build step reply had no result');
  }
  return reply.result;
}

/**
 * Writes the progress line of a failed attempt. The container writes its own progress; when it could not be reached,
 * or refused the step before it began, this is the only line the chat gets. A `failed` line ends the build after a
 * minute of quiet (apps/api), so while another attempt is coming the step reads as started again.
 */
export async function recordAttempt(
  swarm: { appendProgress(flowId: string, event: Record<string, unknown>): Promise<void> },
  task: SwarmTaskMessage,
  error: unknown,
  attempt: FailedAttempt,
): Promise<void> {
  const again = attempt.retryInSeconds !== undefined;
  const detail = error instanceof Error ? error.message : 'the build step failed';
  await swarm.appendProgress(task.flowId, {
    taskId: task.taskId,
    attempt: attempt.attempt,
    phase: again ? 'started' : 'failed',
    detail: again ? 'The step is being tried again.' : detail.slice(0, 500),
    at: Date.now(),
  });
}

/** Rejects when `work` has not settled within `ms`. A container stub has no abort signal, so the race is the bound. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(TIMED_OUT)), ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}
