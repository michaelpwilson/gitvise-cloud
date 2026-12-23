import { describe, expect, it, vi } from 'vitest';
import {
  createSwarmDeadLetterConsumer,
  createSwarmTaskConsumer,
  ExecutorUnavailableError,
  NonRetryableTaskError,
  UNAVAILABLE_RETRY_DELAYS_SECONDS,
  type SwarmTaskMessage,
} from '@galelight/adapter-cloudflare';
import type { SwarmQueuePort } from '@galelight/core';
import library from '../../../node_modules/@cloudflare/containers/dist/lib/container.js?raw';
import manifest from '../../../node_modules/@cloudflare/containers/package.json?raw';
import wrangler from '../wrangler.jsonc?raw';
import type { GatewayEnv } from '../src/env';
import { forwardBuildStep, recordAttempt } from '../src/swarm/api-build-handler';
import { CONTAINER_ANSWERS, isContainerAnswer } from '../src/swarm/container-answers';
import { isSwarmDeadLetterQueue } from '../src/swarm/swarm-queue-name';

/** A build step outlasts an API container that is being replaced, without buying more model calls than before otherwise. */

const TASK = { flowId: 'flow-1', taskId: 'step-9', queue: 'agent-react-frontend', input: { secret: 'do-not-log' } } as unknown as SwarmTaskMessage;

function envWith(fetch: () => Promise<Response>): GatewayEnv {
  return {
    INTERNAL_GATEWAY_SECRET: 'swarm-step-patience-secret-0123456789abcdef',
    GitViseApiContainer: { getByName: () => ({ fetch }) },
  } as unknown as GatewayEnv;
}

const failureOf = (reply: () => Promise<Response>) => forwardBuildStep(envWith(reply), TASK).then(() => undefined, (error: unknown) => error);

describe('what a failed build step was', () => {
  it('was never taken or finished when the call itself failed, or the containers library answered for the container', async () => {
    const answers: Array<[number, string]> = [
      [500, 'Container suddenly disconnected, try again'],
      [500, 'Error proxying request to container: Container port connection closed unexpectedly.'],
      [500, 'Failed to start container: the container is not listening'],
      [503, 'There is no Container instance available at this time.\nThis is likely because'],
      [429, 'you are requesting too many containers per second'],
    ];
    for (const [status, body] of answers) {
      const error = await failureOf(async () => new Response(body, { status }));
      expect(error, body).toBeInstanceOf(ExecutorUnavailableError);
      expect((error as ExecutorUnavailableError).status).toBe(status);
    }
    expect(await failureOf(() => Promise.reject(new Error('Durable Object reset because its code was updated.')))).toBeInstanceOf(ExecutorUnavailableError);
  });

  it('was the API’s own when the API answered, so it is not waited out', async () => {
    const problem = JSON.stringify({ title: 'Internal Server Error', status: 500, detail: 'Container suddenly disconnected' });
    for (const reply of [
      new Response(problem, { status: 500, headers: { 'content-type': 'application/problem+json' } }),
      new Response('boom', { status: 500 }),
      new Response('', { status: 502 }),
    ]) {
      const error = await failureOf(async () => reply);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ExecutorUnavailableError);
      expect(error).not.toBeInstanceOf(NonRetryableTaskError);
    }
  });

  it('was not waited out when it ran the full nine minutes', async () => {
    vi.useFakeTimers();
    try {
      const failed = failureOf(() => new Promise<Response>(() => undefined));
      await vi.advanceTimersByTimeAsync(9 * 60 * 1000 + 1);
      const error = await failed;
      expect((error as Error).message).toBe('build step timed out');
      expect(error).not.toBeInstanceOf(ExecutorUnavailableError);
    } finally {
      vi.useRealTimers();
    }
  });

  it('was never taken when the closing container turned it away, whatever the order of the keys', async () => {
    const closing = { statusCode: 503, message: 'Service Unavailable', error: 'Service Unavailable' };
    const error = await failureOf(async () => Response.json(closing, { status: 503 }));
    expect(error).toBeInstanceOf(ExecutorUnavailableError);
    expect(isContainerAnswer(503, '{"error":"Service Unavailable","message":"Service Unavailable","statusCode":503}')).toBe(true);
  });

  it('knows the closing answer only as a whole, with status 503', () => {
    const closing = { error: 'Service Unavailable', message: 'Service Unavailable', statusCode: 503 };
    expect(isContainerAnswer(500, JSON.stringify(closing))).toBe(false);
    for (const other of [
      { ...closing, message: 'The repository changed' },
      { ...closing, statusCode: 500 },
      { ...closing, title: 'Service Unavailable' },
      { ...closing, type: 'about:blank' },
      { title: 'Service Unavailable', status: 503 },
      null,
    ]) {
      expect(isContainerAnswer(503, JSON.stringify(other))).toBe(false);
    }
    expect(isContainerAnswer(503, 'Service Unavailable')).toBe(false);
  });

  it('is recognised by the words the installed containers library really uses', () => {
    expect((JSON.parse(manifest) as { version: string }).version).toBe('0.3.7');
    for (const { status, start } of CONTAINER_ANSWERS) {
      expect(library.toLowerCase(), start).toContain(start.toLowerCase());
      expect(library).toContain(`status: ${status}`);
    }
  });
});

function message(attempts: number) {
  return { body: TASK, attempts, ack: vi.fn(), retry: vi.fn() };
}

function world(error: () => Error) {
  const transitions: string[] = [];
  const port = {
    compareAndSetStepStatus: async (_flow: string, _task: string, _from: string, to: string) => {
      transitions.push(to);
      return true;
    },
  } as unknown as SwarmQueuePort;
  const attempts: Array<number | undefined> = [];
  const options = {
    handlers: { [TASK.queue]: async () => Promise.reject(error()) },
    swarm: port,
    onAttemptFailed: async (_task: SwarmTaskMessage, _error: unknown, info: { retryInSeconds?: number }) => {
      attempts.push(info.retryInSeconds);
    },
  };
  const run = async (one: ReturnType<typeof message>) =>
    createSwarmTaskConsumer(options)({ messages: [one] } as unknown as MessageBatch<SwarmTaskMessage>);
  return { run, port, transitions, attempts };
}

describe('how long a step is tried', () => {
  it('waits out a container that is gone, with growing gaps, for a few minutes', async () => {
    const { run, transitions, attempts } = world(() => new ExecutorUnavailableError('gone', 500));
    for (const [index, delaySeconds] of UNAVAILABLE_RETRY_DELAYS_SECONDS.entries()) {
      const one = message(index + 1);
      await run(one);
      expect(one.retry).toHaveBeenCalledWith({ delaySeconds });
    }
    expect(transitions).toEqual([]);
    const last = message(UNAVAILABLE_RETRY_DELAYS_SECONDS.length + 1);
    await run(last);
    expect(last.ack).toHaveBeenCalledOnce();
    expect(transitions).toEqual(['failed']);
    expect(attempts).toEqual([...UNAVAILABLE_RETRY_DELAYS_SECONDS, undefined]);
    const total = UNAVAILABLE_RETRY_DELAYS_SECONDS.reduce((sum, delay) => sum + delay, 0);
    expect(total).toBeGreaterThanOrEqual(3 * 60);
    expect(total).toBeLessThanOrEqual(10 * 60);
  });

  it('still tries any other failure three times', async () => {
    const { run, transitions } = world(() => new Error('the API said no'));
    const [first, third] = [message(1), message(3)];
    await run(first);
    expect(first.retry).toHaveBeenCalledWith({ delaySeconds: 5 });
    await run(third);
    expect(third.retry).not.toHaveBeenCalled();
    expect(transitions).toEqual(['failed']);
  });

  it('has a platform that delivers exactly as often as that, then dead-letters to a consumer', () => {
    const block = (queue: string) => new RegExp(`\\{[^{}]*"queue": "${queue}",[^{}]*\\}`, 'g').exec(wrangler.slice(wrangler.indexOf('"consumers"')))?.[0] ?? '';
    expect(block('gitvise-swarm-tasks')).toContain(`"max_retries": ${UNAVAILABLE_RETRY_DELAYS_SECONDS.length},`);
    expect(block('gitvise-swarm-tasks')).toContain('"dead_letter_queue": "gitvise-swarm-tasks-dlq"');
    expect(block('gitvise-swarm-tasks-dlq')).toContain('"max_retries": 20');
  });

  it('knows its dead-letter queue by both its names, and no other', () => {
    expect(['gitvise-swarm-tasks-dlq', 'gitvise-swarm-tasks-staging-dlq'].every(isSwarmDeadLetterQueue)).toBe(true);
    expect(['gitvise-swarm-tasks', 'gitvise-api-jobs-dlq'].some(isSwarmDeadLetterQueue)).toBe(false);
  });

  it('logs each failed attempt by id, kind, status and time, and nothing of the step', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { run } = world(() => new ExecutorUnavailableError('do-not-log', 503));
    await run(message(2));
    expect(warn.mock.calls.map(([line]) => line)).toEqual([
      { event: 'swarm_task.attempt_failed', flowId: 'flow-1', taskId: 'step-9', queue: TASK.queue, attempt: 2, kind: 'unavailable', status: 503, ms: expect.any(Number), retryInSeconds: 20 },
    ]);
    warn.mockRestore();
  });

  it('fails a dead-lettered step, so none reads as running for ever', async () => {
    const { port, transitions } = world(() => new Error('unused'));
    const settled: string[] = [];
    const one = message(1);
    await createSwarmDeadLetterConsumer({ swarm: port, onFailed: async (task) => void settled.push(task.taskId) })(
      { messages: [one] } as unknown as MessageBatch<SwarmTaskMessage>,
    );
    expect(transitions).toEqual(['failed']);
    expect(settled).toEqual(['step-9']);
    expect(one.ack).toHaveBeenCalledOnce();

    port.compareAndSetStepStatus = async () => Promise.reject(new Error('reset'));
    const kept = message(1);
    await createSwarmDeadLetterConsumer({ swarm: port })({ messages: [kept] } as unknown as MessageBatch<SwarmTaskMessage>);
    expect(kept.retry).toHaveBeenCalledOnce();
    expect(kept.ack).not.toHaveBeenCalled();
  });
});

describe('the progress line of an attempt', () => {
  async function line(retryInSeconds: number | undefined) {
    const appendProgress = vi.fn(async (_flow: string, _event: Record<string, unknown>) => undefined);
    await recordAttempt({ appendProgress }, TASK, new Error('build step answered 500: gone'), { attempt: 2, ...(retryInSeconds === undefined ? {} : { retryInSeconds }) });
    return appendProgress.mock.calls[0]?.[1];
  }

  it('says the step is being tried again, and never that it failed, while a retry is coming', async () => {
    // A `failed` line settles the build as failed after a minute of quiet, so it is kept for the last attempt.
    expect(await line(20)).toMatchObject({ taskId: 'step-9', attempt: 2, phase: 'started', detail: 'The step is being tried again.' });
  });

  it('says it failed, and why, after the last one', async () => {
    expect(await line(undefined)).toMatchObject({ phase: 'failed', detail: 'build step answered 500: gone' });
  });
});
