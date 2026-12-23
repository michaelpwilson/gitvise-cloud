import { beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { API_BUILD_QUEUES } from '../src/swarm/api-build-handler';
import { bearer, mintKey, registerAccount, type Account } from './support/auth';
import { httpEnv, testEnv, uniqueId } from './support/bindings';
import { callInternal } from './support/internal';

/** A Workflows double. The flow's steps live in the real `SwarmFlowState` object, so only the start is faked. */
const create = vi.fn(async () => ({}));
const env: GatewayEnv = httpEnv({ WORKFLOWS: { create } as unknown as GatewayEnv['WORKFLOWS'] });

let account: Account;
let key: string;

beforeAll(async () => {
  account = await registerAccount(env);
  key = (await mintKey(env, account)).key;
});

function submit(flowId: string, queue: string, input: Record<string, unknown>): Promise<Response> {
  return Promise.resolve(
    app.request(
      '/v1/swarm/flows',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...bearer(key) },
        body: JSON.stringify({ flowId, repoId: 'api', tasks: [{ taskId: 'step', queue, dependsOn: [], input }] }),
      },
      env,
    ),
  );
}

function stored(flowId: string) {
  return testEnv.SWARM_FLOWS.getByName(flowId);
}

describe("a tenant's flow and the build queues", () => {
  it.each(API_BUILD_QUEUES)('refuses a step on %s and queues nothing', async (queue) => {
    create.mockClear();
    const flowId = uniqueId('flow');

    const response = await submit(flowId, queue, { repositoryId: 'someone-elses-repository', payload: {} });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
    expect(await stored(`${account.orgId}:${flowId}`).status('step')).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
  });

  it('drops a repositoryId the caller sent', async () => {
    const flowId = uniqueId('flow');

    const response = await submit(flowId, 'sandbox-exec', { repositoryId: 'someone-elses-repository', command: ['true'] });

    expect(response.status).toBe(201);
    const [step] = await stored(`${account.orgId}:${flowId}`).readyTasks();
    expect(JSON.parse(step!.inputJson)).toEqual({
      command: ['true'],
      orgId: account.orgId,
      repoId: `${account.orgId}:api`,
      memberUserId: account.userId,
    });
  });

  it('still queues an ordinary flow', async () => {
    create.mockClear();
    const flowId = uniqueId('flow');

    const response = await submit(flowId, 'debate-critique', { proposal: 'cache the index' });

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ created: true, order: ['step'] });
    expect(await stored(`${account.orgId}:${flowId}`).status('step')).toBe('queued');
    expect(create).toHaveBeenCalledOnce();
  });
});

describe('the signed internal submission route', () => {
  it.each(API_BUILD_QUEUES)('still accepts %s with its repositoryId unchanged', async (queue) => {
    const flowId = uniqueId('flow');
    const input = { repositoryId: 'repository-1', payload: { write: true } };

    const response = await callInternal(
      '/internal/ports/queue/flows',
      { flowId, repoId: 'repository-1', tasks: [{ taskId: 'step', queue, dependsOn: [], input }] },
      env,
    );

    expect(response.status).toBe(200);
    const [step] = await stored(flowId).readyTasks();
    expect(step!.queue).toBe(queue);
    expect(JSON.parse(step!.inputJson)).toEqual(input);
  });
});
