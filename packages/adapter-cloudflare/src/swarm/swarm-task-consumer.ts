import { GalelightError, type JsonValue, type SwarmQueuePort } from '@galelight/core';
import { errorMessage } from '../shared/errors';
import type { SwarmTaskMessage } from './swarm-types';

/**
 * Executes one step. Must be idempotent: queue delivery is at-least-once and failed steps are retried.
 * A handler may return a JSON result, which is stored on the step when `recordResult` is configured.
 */
export type SwarmTaskHandler = (task: SwarmTaskMessage) => Promise<JsonValue | void>;

/**
 * Throw this from a handler when retrying cannot help, such as a bad input or a failing command.
 * The step fails on the first attempt and the message is acknowledged.
 */
export class NonRetryableTaskError extends Error {
  override readonly name = 'NonRetryableTaskError';
}

/**
 * Throw this from a handler when whatever runs the step did not take or finish the call, for example a container
 * being replaced. It is waited out: see `UNAVAILABLE_RETRY_DELAYS_SECONDS`.
 */
export class ExecutorUnavailableError extends Error {
  override readonly name = 'ExecutorUnavailableError';

  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/**
 * The waits after each attempt that found the executor unavailable: a little under four minutes in all, where a
 * replaced API container was seen cutting calls for about one. The swarm queue's `max_retries` is the length of this
 * list, so the platform stops delivering when the consumer stops retrying.
 */
export const UNAVAILABLE_RETRY_DELAYS_SECONDS = [10, 20, 40, 60, 90] as const;

/** What `onAttemptFailed` is told: which delivery this was, and when the next one comes, if one does. */
export interface FailedAttempt {
  readonly attempt: number;
  readonly retryInSeconds?: number;
}

export interface SwarmTaskConsumerOptions {
  /** Executors keyed by logical queue name (`SwarmTaskSpec.queue`). */
  readonly handlers: Readonly<Record<string, SwarmTaskHandler>>;
  readonly swarm: SwarmQueuePort;
  /** Persists a handler's return value before the step is marked succeeded. */
  readonly recordResult?: (task: SwarmTaskMessage, result: JsonValue) => Promise<void>;
  /**
   * Told when a message has no handler, so the failure is visible to the flow's readers before the step is marked
   * failed. Best effort: a throw here does not change the step's outcome.
   */
  readonly onUnhandled?: (task: SwarmTaskMessage, reason: string) => Promise<void>;
  /** Told after each failed attempt, before the step is settled. Best effort, like `onUnhandled`. */
  readonly onAttemptFailed?: (task: SwarmTaskMessage, error: unknown, attempt: FailedAttempt) => Promise<void>;
  /** Attempts before a step is marked failed, for any failure but an unavailable executor. */
  readonly maxAttempts?: number;
  readonly retryDelaySeconds?: number;
}

/**
 * Builds the `queue()` handler for the swarm task queue. Each message moves its step
 * `running -> succeeded` or `running -> failed` through compare-and-set, so a late duplicate cannot
 * overwrite a settled step.
 */
export function createSwarmTaskConsumer(options: SwarmTaskConsumerOptions) {
  const maxAttempts = options.maxAttempts ?? 3;
  const retryDelaySeconds = options.retryDelaySeconds ?? 5;

  return async function consumeSwarmTasks(batch: MessageBatch<SwarmTaskMessage>): Promise<void> {
    for (const message of batch.messages) {
      const task = message.body;
      const handler = options.handlers[task.queue];

      if (handler === undefined) {
        // No executor is registered for this queue. Retrying cannot help, so fail the step now.
        const reason = `no executor is registered for queue ${task.queue}`;
        await notifyUnhandled(options.onUnhandled, task, reason);
        await options.swarm.compareAndSetStepStatus(task.flowId, task.taskId, 'running', 'failed');
        message.ack();
        continue;
      }

      const began = Date.now();
      try {
        const result = await handler(task);
        if (result !== undefined && options.recordResult !== undefined) {
          await options.recordResult(task, result);
        }
        await options.swarm.compareAndSetStepStatus(task.flowId, task.taskId, 'running', 'succeeded');
        message.ack();
      } catch (error) {
        const retryInSeconds = retryAfter(error, message.attempts);
        const attempt = { attempt: message.attempts, ...(retryInSeconds === undefined ? {} : { retryInSeconds }) };
        logFailedAttempt(task, error, attempt, Date.now() - began);
        await bestEffort(task, 'the attempt', () => options.onAttemptFailed?.(task, error, attempt));
        if (retryInSeconds !== undefined) {
          message.retry({ delaySeconds: retryInSeconds });
          continue;
        }
        console.error(`swarm task ${task.flowId}/${task.taskId} failed: ${errorMessage(error)}`);
        await options.swarm.compareAndSetStepStatus(task.flowId, task.taskId, 'running', 'failed');
        message.ack();
      }
    }
  };

  /** Seconds until the next attempt, or undefined when this one was the last. */
  function retryAfter(error: unknown, attempts: number): number | undefined {
    if (error instanceof ExecutorUnavailableError) return UNAVAILABLE_RETRY_DELAYS_SECONDS[attempts - 1];
    return isRetryable(error) && attempts < maxAttempts ? retryDelaySeconds : undefined;
  }
}

export interface SwarmDeadLetterOptions {
  readonly swarm: SwarmQueuePort;
  /** Told of each step this settles. */
  readonly onFailed?: (task: SwarmTaskMessage) => Promise<void>;
}

/**
 * The consumer of the swarm queue's dead-letter queue. A message gets there only when the platform gave up on it, for
 * example after it ended the last invocation, so its step may still read as running. It is failed here.
 */
export function createSwarmDeadLetterConsumer(options: SwarmDeadLetterOptions) {
  return async function consumeDeadSwarmTasks(batch: MessageBatch<SwarmTaskMessage>): Promise<void> {
    for (const message of batch.messages) {
      const task = message.body;
      try {
        if (await options.swarm.compareAndSetStepStatus(task.flowId, task.taskId, 'running', 'failed')) {
          console.error({ event: 'swarm_task.dead_lettered', flowId: task.flowId, taskId: task.taskId, queue: task.queue });
          await bestEffort(task, 'the failure', () => options.onFailed?.(task));
        }
        message.ack();
      } catch {
        message.retry({ delaySeconds: 60 });
      }
    }
  };
}

/** One structured line: ids, the kind and status of the failure, and how long the attempt ran. Never its message. */
function logFailedAttempt(task: SwarmTaskMessage, error: unknown, attempt: FailedAttempt, ms: number): void {
  const status = (error as { status?: unknown } | null)?.status;
  console.warn({
    event: 'swarm_task.attempt_failed',
    flowId: task.flowId,
    taskId: task.taskId,
    queue: task.queue,
    attempt: attempt.attempt,
    kind: error instanceof ExecutorUnavailableError ? 'unavailable' : isRetryable(error) ? 'error' : 'refused',
    ...(typeof status === 'number' ? { status } : {}),
    ms,
    ...(attempt.retryInSeconds === undefined ? {} : { retryInSeconds: attempt.retryInSeconds }),
  });
}

async function bestEffort(task: SwarmTaskMessage, what: string, work: () => Promise<void> | undefined): Promise<void> {
  try {
    await work();
  } catch (error) {
    console.error(`swarm task ${task.flowId}/${task.taskId} could not record ${what}: ${errorMessage(error)}`);
  }
}

async function notifyUnhandled(
  onUnhandled: SwarmTaskConsumerOptions['onUnhandled'],
  task: SwarmTaskMessage,
  reason: string,
): Promise<void> {
  if (onUnhandled === undefined) return;
  try {
    await onUnhandled(task, reason);
  } catch (error) {
    console.error(`swarm task ${task.flowId}/${task.taskId} could not record ${reason}: ${errorMessage(error)}`);
  }
}

/** Validation and policy errors are final. Everything else (transient upstream, lock contention) may retry. */
function isRetryable(error: unknown): boolean {
  if (error instanceof NonRetryableTaskError) return false;
  if (error instanceof GalelightError && error.code === 'INVALID_REQUEST') return false;
  return true;
}
