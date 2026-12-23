import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiJobMessage } from '../src/queues/api-job-message';
import { deliverApiJobs } from '../src/queues/api-jobs';
import type { GatewayEnv } from '../src/env';
import { httpEnv, testEnv, uniqueId } from './support/bindings';

/** How a flow parent is released when a step between its child's completion and the send goes wrong, and what is logged. */

let reply: () => Response | Promise<Response>;
const completed = () => Response.json({ status: 'completed' });

function world(options: { send?: () => Promise<void> } = {}) {
  const sent: ApiJobMessage[] = [];
  const env = httpEnv({
    API_JOBS: {
      send: async (body: ApiJobMessage) => {
        await options.send?.();
        sent.push(body);
      },
    } as unknown as GatewayEnv['API_JOBS'],
    GitViseApiContainer: { getByName: () => ({ fetch: async () => reply() }) } as unknown as GatewayEnv['GitViseApiContainer'],
  });
  return { sent, env };
}

/** A parent waiting for `children`, as `enqueueFlow` records it. */
async function flow(env: GatewayEnv, children = 1) {
  const parent = uniqueId('parent');
  const node: ApiJobMessage = { queue: 'ci', jobName: 'part2', jobId: parent, data: { secret: 'do-not-log' }, maxAttempts: 1 };
  await env.KV_ENTRIES.getByName(`flow-node:${parent}`).put(JSON.stringify(node));
  await env.KV_ENTRIES.getByName(`flow-pending:${parent}`).put(String(children));
  const child = (n = 1): ApiJobMessage => ({ queue: 'ci', jobName: 'part1', jobId: `${parent}-child${n}`, data: { secret: 'do-not-log' }, maxAttempts: 1, parentJobId: parent });
  return { parent, child };
}

function message(body: ApiJobMessage, attempts = 1) {
  return { body, attempts, ack: vi.fn(), retry: vi.fn() };
}

const deliver = (env: GatewayEnv, one: ReturnType<typeof message>) =>
  deliverApiJobs({ messages: [one] } as unknown as MessageBatch<ApiJobMessage>, env);

/** The environment with one call of one key's object failing once. */
function failingOnce(env: GatewayEnv, key: string, method: string): GatewayEnv {
  let failed = false;
  const real = env.KV_ENTRIES;
  const getByName = (name: string) => {
    const stub = real.getByName(name);
    return new Proxy({} as Record<string, unknown>, {
      get: (_, property: string) => async (...args: unknown[]) => {
        if (!failed && name === key && property === method) {
          failed = true;
          throw new Error('the object was reset');
        }
        return (stub as unknown as Record<string, (...a: unknown[]) => unknown>)[property]!(...args);
      },
    });
  };
  return { ...env, KV_ENTRIES: { getByName } as unknown as GatewayEnv['KV_ENTRIES'] };
}

function capture() {
  const lines: Record<string, unknown>[] = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((line: unknown) => {
      if (typeof line === 'object' && line !== null) lines.push(line as Record<string, unknown>);
    });
  }
  return lines;
}

afterEach(() => vi.restoreAllMocks());

describe('releasing a flow parent', () => {
  it('counts the child on the redelivery when the count itself failed', async () => {
    reply = completed;
    const { sent, env } = world();
    const { parent, child } = await flow(env);
    const first = message(child());
    await deliver(failingOnce(env, `flow-pending:${parent}`, 'countChild'), first);
    expect(first.ack).not.toHaveBeenCalled();
    expect(first.retry).toHaveBeenCalledTimes(1);
    await deliver(env, message(child(), 2));
    expect(sent.map((job) => job.jobId)).toEqual([parent]);
  });

  it('counts each child once, however often it comes back', async () => {
    reply = completed;
    const { sent, env } = world();
    const { parent, child } = await flow(env, 2);
    await deliver(env, message(child(1)));
    await deliver(env, message(child(1), 2));
    expect(sent).toHaveLength(0);
    await deliver(env, message(child(2)));
    expect(sent.map((job) => job.jobId)).toEqual([parent]);
  });

  it('does not count again a child counted before this version', async () => {
    reply = completed;
    const { sent, env } = world();
    const { child } = await flow(env, 2);
    await testEnv.KV_ENTRIES.getByName(`flow-counted:${child(1).jobId}`).put('1');
    await deliver(env, message(child(1)));
    expect(sent).toHaveLength(0);
  });

  it('sends the parent on the redelivery when the invocation ended before the send was recorded', async () => {
    reply = completed;
    let fail = true;
    const { sent, env } = world({
      send: async () => {
        if (fail) throw new Error('invocation ended');
      },
    });
    const { parent, child } = await flow(env);
    const first = message(child());
    await deliver(env, first);
    expect(first.retry).toHaveBeenCalledTimes(1);
    // Nothing was claimed ahead of the send, so a platform that ended the invocation there loses nothing.
    expect(await testEnv.KV_ENTRIES.getByName(`flow-released:${parent}`).get()).toBeUndefined();
    fail = false;
    await deliver(env, message(child(), 2));
    expect(sent.map((job) => job.jobId)).toEqual([parent]);
    await deliver(env, message(child(), 3));
    expect(sent).toHaveLength(1);
  });

  it('retries, and says so, when a completed child cannot be counted on a later delivery', async () => {
    reply = completed;
    const { env } = world();
    const { parent, child } = await flow(env);
    await testEnv.KV_ENTRIES.getByName(`job-done:${child().jobId}`).put('completed');
    const lines = capture();
    const again = message(child(), 2);
    await deliver(failingOnce(env, `flow-pending:${parent}`, 'countChild'), again);
    expect(again.retry).toHaveBeenCalledTimes(1);
    expect(again.ack).not.toHaveBeenCalled();
    expect(lines).toEqual([expect.objectContaining({ event: 'api_job.delivery_failed', kind: 'flow', attempt: 2 })]);
  });
});

describe('the job log', () => {
  it('says what was counted and released, by id and name only', async () => {
    reply = completed;
    const { env } = world();
    const { parent, child } = await flow(env);
    const lines = capture();
    await deliver(env, message(child()));
    expect(lines).toEqual([
      { event: 'flow.child_counted', queue: 'ci', jobName: 'part1', jobId: child().jobId, parentJobId: parent, pending: 0 },
      { event: 'flow.parent_released', queue: 'ci', jobName: 'part2', jobId: parent },
    ]);
    expect(JSON.stringify(lines)).not.toContain('do-not-log');
  });

  it('says nothing for an ordinary success', async () => {
    reply = completed;
    const { env } = world();
    const lines = capture();
    await deliver(env, message({ queue: 'ci', jobName: 'one', jobId: uniqueId('one'), data: {}, maxAttempts: 1 }));
    expect(lines).toEqual([]);
  });

  it('says why a delivery failed, was held, or settled badly', async () => {
    const { env } = world();
    const job = (jobName: string): ApiJobMessage => ({ queue: 'ci', jobName, jobId: uniqueId(jobName), data: { secret: 'do-not-log' }, maxAttempts: 1 });
    const lines = capture();
    const jobs = ['processor', 'transport', 'none', 'gone'].map(job);
    const replies = [
      () => new Response('do-not-log', { status: 502 }),
      () => Promise.reject(new Error('do-not-log')),
      () => Response.json({ status: 'no-processor' }),
      () => Response.json({ status: 'unrecoverable' }),
    ];
    for (const [index, body] of jobs.entries()) {
      reply = replies[index]!;
      await deliver(env, message(body));
    }
    const held = job('held');
    await testEnv.KV_ENTRIES.getByName(`job-inflight:${held.jobId}`).put('1');
    await deliver(env, message(held, 3));
    const named = (jobName: string) => lines.filter((line) => line['jobName'] === jobName);
    const ms = expect.any(Number);
    expect(named('processor')).toEqual([
      expect.objectContaining({ event: 'api_job.delivery_failed', kind: 'processor', status: 502, attempt: 1, ms }),
      expect.objectContaining({ event: 'api_job.settled', outcome: 'failed' }),
    ]);
    expect(named('transport')).toEqual([expect.objectContaining({ event: 'api_job.delivery_failed', kind: 'transport', reason: 'no-answer', ms })]);
    expect(named('none')).toEqual([expect.objectContaining({ event: 'api_job.delivery_failed', kind: 'processor', reason: 'no-processor' })]);
    expect(named('gone')).toEqual([expect.objectContaining({ event: 'api_job.settled', outcome: 'unrecoverable' })]);
    expect(named('held')).toEqual([expect.objectContaining({ event: 'api_job.held', attempt: 3 })]);
    expect(JSON.stringify(lines)).not.toContain('do-not-log');
  });

  it('says when a parent’s record is missing', async () => {
    reply = completed;
    const { env } = world();
    const { parent, child } = await flow(env);
    await testEnv.KV_ENTRIES.getByName(`flow-node:${parent}`).delete();
    const lines = capture();
    await deliver(env, message(child()));
    expect(lines).toContainEqual(expect.objectContaining({ event: 'flow.parent_record_missing', jobId: parent }));
  });
});
