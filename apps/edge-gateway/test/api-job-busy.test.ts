import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiJobMessage } from '../src/queues/api-job-message';
import { deliverApiJobs } from '../src/queues/api-jobs';
import type { GatewayEnv } from '../src/env';
import wrangler from '../wrangler.jsonc?raw';
import { httpEnv, testEnv, uniqueId } from './support/bindings';

/** apps/api answers `busy` when the job found no free sandbox: nothing ran, so no attempt of the job was used. */

function world() {
  const replies: Array<() => Response> = [];
  const bodies: Array<Record<string, unknown>> = [];
  const env = httpEnv({
    GitViseApiContainer: {
      getByName: () => ({
        fetch: async (request: Request) => {
          bodies.push((await request.json()) as Record<string, unknown>);
          return (replies.shift() ?? (() => Response.json({ status: 'completed' })))();
        },
      }),
    } as unknown as GatewayEnv['GitViseApiContainer'],
  });
  return { env, replies, bodies };
}

const busy = () => Response.json({ status: 'busy' });
const job = (): ApiJobMessage => ({ queue: 'ci-steps', jobName: 'ci-step', jobId: uniqueId('job'), data: {}, maxAttempts: 1 });
const message = (body: ApiJobMessage, attempts: number) => ({ body, attempts, ack: vi.fn(), retry: vi.fn() });
const deliver = (env: GatewayEnv, one: ReturnType<typeof message>) =>
  deliverApiJobs({ messages: [one] } as unknown as MessageBatch<ApiJobMessage>, env);
const done = (jobId: string) => testEnv.KV_ENTRIES.getByName(`job-done:${jobId}`).get();

afterEach(() => vi.restoreAllMocks());

describe('a job that found no free sandbox', () => {
  it('is delivered again after 30, 60, 120, 240 and 480 s, and is not settled', async () => {
    const { env, replies } = world();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const body = job();
    const delays: unknown[] = [];
    for (let attempts = 1; attempts <= 5; attempts += 1) {
      replies.push(busy);
      const one = message(body, attempts);
      await deliver(env, one);
      expect(one.ack).not.toHaveBeenCalled();
      delays.push(one.retry.mock.calls[0]?.[0]);
    }
    expect(delays).toEqual([30, 60, 120, 240, 480].map((delaySeconds) => ({ delaySeconds })));
    expect(await done(body.jobId)).toBeUndefined();
  });

  it('has used no attempt of the job by being turned away', async () => {
    const { env, replies, bodies } = world();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const body = { ...job(), maxAttempts: 2 };
    replies.push(busy, busy, () => new Response('{}', { status: 500 }));
    await deliver(env, message(body, 1));
    await deliver(env, message(body, 2));
    const failed = message(body, 3);
    await deliver(env, failed);
    expect(bodies.map((sent) => sent['attemptsMade'])).toEqual([0, 0, 0]);
    expect(failed.ack).not.toHaveBeenCalled();
    expect(await done(body.jobId)).toBeUndefined();
  });

  it('tells apps/api which delivery is the last one, and only that one', async () => {
    const { env, bodies } = world();
    const retries = Number(/"queue": "gitvise-api-jobs",[^}]*?"max_retries": (\d+)/.exec(wrangler)?.[1]);
    expect(retries).toBe(5);
    await deliver(env, message(job(), retries));
    await deliver(env, message(job(), retries + 1));
    expect(bodies.map((sent) => sent['lastDelivery'])).toEqual([undefined, true]);
  });

  it('leaves a status it does not know to be delivered again, as a gateway without `busy` does with it', async () => {
    const { env, replies } = world();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    replies.push(() => Response.json({ status: 'something-new' }));
    const one = message(job(), 1);
    await deliver(env, one);
    expect(one.retry).toHaveBeenCalledOnce();
    expect(one.ack).not.toHaveBeenCalled();
  });
});
