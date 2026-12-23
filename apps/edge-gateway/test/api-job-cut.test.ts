import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiJobMessage } from '../src/queues/api-job-message';
import { deliverApiJobs, deliverDeadApiJobs } from '../src/queues/api-jobs';
import type { GatewayEnv } from '../src/env';
import { httpEnv, testEnv, uniqueId } from './support/bindings';

/**
 * A job cut off by the API container being replaced. The containers library answers 500 in the container's place,
 * while apps/api may still finish the work. That answer must not settle the job, or its flow parent never runs.
 */

const CUT = () => new Response('Container suddenly disconnected, try again', { status: 500 });
const completed = () => Response.json({ status: 'completed' });
// Fastify's `return503OnClosing`: the old container turns a call away before any of apps/api runs.
const CLOSING = () =>
  new Response('{"error":"Service Unavailable","message":"Service Unavailable","statusCode":503}', { status: 503, headers: { 'content-type': 'application/json' } });

function world() {
  const sent: ApiJobMessage[] = [];
  const replies: Array<() => Response> = [];
  const env = httpEnv({
    API_JOBS: { send: async (body: ApiJobMessage) => void sent.push(body) } as unknown as GatewayEnv['API_JOBS'],
    GitViseApiContainer: { getByName: () => ({ fetch: async () => (replies.shift() ?? completed)() }) } as unknown as GatewayEnv['GitViseApiContainer'],
  });
  return { sent, replies, env };
}

async function flow(env: GatewayEnv) {
  const parent = uniqueId('parent');
  const node: ApiJobMessage = { queue: 'ci-steps', jobName: 'ci-step', jobId: parent, data: {}, maxAttempts: 1 };
  await env.KV_ENTRIES.getByName(`flow-node:${parent}`).put(JSON.stringify(node));
  await env.KV_ENTRIES.getByName(`flow-pending:${parent}`).put('1');
  const part1: ApiJobMessage = { queue: 'ci-steps', jobName: 'ci-step', jobId: `${parent}-part1`, data: {}, maxAttempts: 1, parentJobId: parent };
  return { parent, part1 };
}

function message(body: ApiJobMessage, attempts = 1) {
  return { body, attempts, ack: vi.fn(), retry: vi.fn() };
}

const deliver = (env: GatewayEnv, one: ReturnType<typeof message>) =>
  deliverApiJobs({ messages: [one] } as unknown as MessageBatch<ApiJobMessage>, env);

const done = (jobId: string) => testEnv.KV_ENTRIES.getByName(`job-done:${jobId}`).get();

afterEach(() => vi.restoreAllMocks());

describe('a job the API container did not finish', () => {
  it('is delivered again, and its flow parent is released once', async () => {
    const { sent, replies, env } = world();
    const { parent, part1 } = await flow(env);
    replies.push(CUT);
    const first = message(part1);
    await deliver(env, first);
    expect(first.retry).toHaveBeenCalledOnce();
    expect(first.ack).not.toHaveBeenCalled();
    expect(await done(part1.jobId)).toBeUndefined();

    await deliver(env, message(part1, 2));
    await deliver(env, message(part1, 3));
    expect(sent.map((job) => job.jobId)).toEqual([parent]);
    expect(await done(part1.jobId)).toBe('completed');
  });

  it('is delivered again when the closing container turned it away', async () => {
    const { replies, env } = world();
    const { part1 } = await flow(env);
    replies.push(CLOSING);
    const first = message(part1);
    await deliver(env, first);
    expect(first.retry).toHaveBeenCalledOnce();
    expect(first.ack).not.toHaveBeenCalled();
    expect(await done(part1.jobId)).toBeUndefined();
  });

  it('is settled as failed on a 503 problem document from apps/api', async () => {
    const { replies, env } = world();
    const { part1 } = await flow(env);
    replies.push(() => Response.json({ title: 'Service Unavailable', status: 503, detail: 'The repository changed' }, { status: 503 }));
    const first = message(part1);
    await deliver(env, first);
    expect(first.ack).toHaveBeenCalledOnce();
    expect(await done(part1.jobId)).toBe('failed');
  });

  it('is still settled as failed when apps/api itself answered 500 on its only attempt', async () => {
    const { sent, replies, env } = world();
    const { part1 } = await flow(env);
    const problem = { title: 'Internal Server Error', status: 500, detail: 'Container suddenly disconnected' };
    replies.push(() => Response.json(problem, { status: 500, headers: { 'content-type': 'application/problem+json' } }));
    const first = message(part1);
    await deliver(env, first);
    expect(first.ack).toHaveBeenCalledOnce();
    expect(await done(part1.jobId)).toBe('failed');
    expect(sent).toHaveLength(0);
  });

  it('cut every time, is left to the platform’s retries and then recorded from the dead letters', async () => {
    const { replies, env } = world();
    const { part1 } = await flow(env);
    for (let attempts = 1; attempts <= 6; attempts += 1) {
      replies.push(CUT);
      const one = message(part1, attempts);
      await deliver(env, one);
      expect(one.retry).toHaveBeenCalledOnce();
      expect(one.ack).not.toHaveBeenCalled();
    }
    const dead = message(part1, 1);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await deliverDeadApiJobs({ messages: [dead] } as unknown as MessageBatch<ApiJobMessage>, env);
    expect(dead.ack).toHaveBeenCalledOnce();
    expect(error.mock.calls[0]?.[0]).toMatchObject({ event: 'api_job.dead_lettered', jobId: part1.jobId });
  });

  it('is judged on the start of the answer only, and nothing of it is logged', async () => {
    const { replies, env } = world();
    const { part1 } = await flow(env);
    let pulled = 0;
    replies.push(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              pulled += 1;
              controller.enqueue(new TextEncoder().encode(pulled === 1 ? `Error proxying request to container: ${'x'.repeat(2000)}` : 'more'));
              if (pulled > 50) controller.close();
            },
          }),
          { status: 500 },
        ),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await deliver(env, message(part1));
    expect(pulled).toBeLessThan(5);
    expect(warn.mock.calls.map(([line]) => line)).toEqual([
      expect.objectContaining({ event: 'api_job.delivery_failed', kind: 'transport', reason: 'container-gone', status: 500 }),
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('xxx');
  });
});
