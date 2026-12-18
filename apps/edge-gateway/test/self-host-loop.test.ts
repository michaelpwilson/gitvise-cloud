import { describe, expect, it } from 'vitest';
import type { GatewayEnv } from '../src/env';
import type { EnqueueJobInput } from '../src/queues/api-jobs';
import { selfHostContainerEnv, wakeSelfHostLoop } from '../src/self-host/loop';

const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const REPOSITORY = '33333333-3333-4333-8333-333333333333';
const on = {
  SELF_HOST_WORKSPACE_ID: WORKSPACE,
  SELF_HOST_REPOSITORY_ID: REPOSITORY,
  SELF_HOST_DAILY_TOKEN_CEILING: '2000000',
} as unknown as GatewayEnv;

function recorder() {
  const sent: EnqueueJobInput[] = [];
  return {
    sent,
    enqueue: async (_env: GatewayEnv, input: EnqueueJobInput) => {
      sent.push(input);
      return { id: input.jobId ?? 'x', created: true };
    },
  };
}

describe('wakeSelfHostLoop', () => {
  it('sends nothing when the instance does not build itself', async () => {
    const r = recorder();
    expect(await wakeSelfHostLoop({} as GatewayEnv, new Date('2026-12-18T12:00:00Z'), r.enqueue)).toBe('off');
    expect(await wakeSelfHostLoop({ SELF_HOST_REPOSITORY_ID: '  ' } as unknown as GatewayEnv, new Date(), r.enqueue)).toBe('off');
    expect(r.sent).toEqual([]);
  });

  it('sends nothing when only half the settings are present, rather than waking a loop that cannot run', async () => {
    const r = recorder();
    const half = { SELF_HOST_REPOSITORY_ID: REPOSITORY } as unknown as GatewayEnv;
    expect(await wakeSelfHostLoop(half, new Date(), r.enqueue)).toBe('off');
    expect(r.sent).toEqual([]);
  });

  it('sends one tick on the queue apps/api listens on', async () => {
    const r = recorder();
    expect(await wakeSelfHostLoop(on, new Date('2026-12-18T12:00:00Z'), r.enqueue)).toBe('sent');
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toMatchObject({ queue: 'self-host-loop', jobName: 'self-host-tick', data: {}, attempts: 1 });
  });

  it('gives every tick in the same quarter hour the same id, so a repeated timer cannot send two', async () => {
    const r = recorder();
    await wakeSelfHostLoop(on, new Date('2026-12-18T12:00:01Z'), r.enqueue);
    await wakeSelfHostLoop(on, new Date('2026-12-18T12:14:59Z'), r.enqueue);
    await wakeSelfHostLoop(on, new Date('2026-12-18T12:15:00Z'), r.enqueue);
    expect(r.sent[0]?.jobId).toBe(r.sent[1]?.jobId);
    expect(r.sent[2]?.jobId).not.toBe(r.sent[0]?.jobId);
  });

  it('reports a tick the queue already held as a duplicate', async () => {
    const enqueue = async (_env: GatewayEnv, input: EnqueueJobInput) => ({ id: input.jobId ?? 'x', created: false });
    expect(await wakeSelfHostLoop(on, new Date(), enqueue)).toBe('duplicate');
  });
});

describe('selfHostContainerEnv', () => {
  it('forwards the three settings to apps/api', () => {
    expect(selfHostContainerEnv(on)).toEqual({
      SELF_HOST_WORKSPACE_ID: WORKSPACE,
      SELF_HOST_REPOSITORY_ID: REPOSITORY,
      SELF_HOST_DAILY_TOKEN_CEILING: '2000000',
    });
  });

  it('leaves out unset and blank settings, so apps/api never sees an empty value', () => {
    expect(selfHostContainerEnv({} as GatewayEnv)).toEqual({});
    expect(selfHostContainerEnv({ SELF_HOST_WORKSPACE_ID: ' ', SELF_HOST_DAILY_TOKEN_CEILING: '' } as unknown as GatewayEnv)).toEqual({});
  });
});
