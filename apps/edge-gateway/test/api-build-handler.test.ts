import { describe, expect, it, vi } from 'vitest';
import { NonRetryableTaskError, type SwarmTaskMessage } from '@galelight/adapter-cloudflare';
import { API_CONTAINER_INSTANCE } from '../src/api-container';
import type { GatewayEnv } from '../src/env';
import { API_BUILD_QUEUES, BUILD_STEP_PATH, createApiBuildHandlers, forwardBuildStep } from '../src/swarm/api-build-handler';
import { INTERNAL_HEADERS, verifyInternalSignature } from '../src/internal/signature';

const SECRET = 'api-build-handler-test-secret-0123456789abcdef';

const TASK: SwarmTaskMessage = {
  flowId: 'flow:1',
  taskId: 'scaffold',
  queue: 'agent-react-frontend',
  input: { title: 'Scaffold', payload: { write: true, path: 'package.json' } },
} as unknown as SwarmTaskMessage;

function envWith(reply: () => Response, secret: string | undefined = SECRET) {
  const fetch = vi.fn((_request: Request) => Promise.resolve(reply()));
  const getByName = vi.fn(() => ({ fetch }));
  const env = {
    INTERNAL_GATEWAY_SECRET: secret,
    GitViseApiContainer: { getByName },
  } as unknown as GatewayEnv;
  return { env, fetch, getByName };
}

describe('build-step forwarder', () => {
  it('registers a handler for each build queue and no other', () => {
    const { env } = envWith(() => new Response('{}'));
    const handlers = createApiBuildHandlers(env);
    expect(Object.keys(handlers).sort()).toEqual([...API_BUILD_QUEUES].sort());
  });

  it('forwards the QA and review queues, so a handoff to Elena reaches apps/api', () => {
    const { env } = envWith(() => new Response('', { status: 200 }));
    const handlers = createApiBuildHandlers(env);

    expect(handlers['agent-qa']).toBeTypeOf('function');
    expect(handlers['agent-review']).toBeTypeOf('function');
  });

  it('posts a signed step to the container and returns the result it reports', async () => {
    const { env, fetch, getByName } = envWith(
      () => new Response(JSON.stringify({ status: 'succeeded', result: { commit: 'c1', path: 'package.json' } }), { status: 200 }),
    );

    const result = await forwardBuildStep(env, TASK);

    expect(result).toEqual({ commit: 'c1', path: 'package.json' });
    expect(getByName).toHaveBeenCalledWith(API_CONTAINER_INSTANCE, { locationHint: 'weur' });
    const request = fetch.mock.calls[0]?.[0];
    expect(request?.url).toBe(`http://api-container${BUILD_STEP_PATH}`);
    expect(request?.method).toBe('POST');
    const body = new Uint8Array(await request!.arrayBuffer());
    expect(new TextDecoder().decode(body)).toBe(JSON.stringify({ flowId: TASK.flowId, taskId: TASK.taskId, queue: TASK.queue, input: TASK.input }));
    const verified = await verifyInternalSignature({
      secret: SECRET,
      method: 'POST',
      pathAndQuery: BUILD_STEP_PATH,
      headers: request!.headers,
      body,
    });
    expect(verified).toBe(true);
    expect(request?.headers.get(INTERNAL_HEADERS.signature)).toBeTruthy();
  });

  it('forwards the build manifest unchanged, so the container checks each import against the whole plan', async () => {
    const task = {
      ...TASK,
      input: {
        title: 'Tests',
        payload: { write: true, path: 'src/lib/health.test.ts', manifest: ['src/lib/health.ts', 'src/lib/health.test.ts'] },
      },
    } as unknown as SwarmTaskMessage;
    const { env, fetch } = envWith(() => new Response(JSON.stringify({ result: {} }), { status: 200 }));

    await forwardBuildStep(env, task);

    const request = fetch.mock.calls[0]?.[0];
    const sent = JSON.parse(new TextDecoder().decode(new Uint8Array(await request!.arrayBuffer()))) as {
      input: { payload: { manifest: string[] } };
    };
    expect(sent.input.payload.manifest).toEqual(['src/lib/health.ts', 'src/lib/health.test.ts']);
  });

  it('fails a step the container refuses with 4xx without retry', async () => {
    const { env } = envWith(() => new Response('the default branch has no commits', { status: 422 }));

    await expect(forwardBuildStep(env, TASK)).rejects.toBeInstanceOf(NonRetryableTaskError);
  });

  it('lets a 5xx from the container be retried', async () => {
    const { env } = envWith(() => new Response('boom', { status: 500 }));

    const error = await forwardBuildStep(env, TASK).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NonRetryableTaskError);
  });

  it('fails without retry when the gateway has no secret to sign with', async () => {
    const fetch = vi.fn((_request: Request) => Promise.resolve(new Response('{}')));
    const env = {
      GitViseApiContainer: { getByName: vi.fn(() => ({ fetch })) },
    } as unknown as GatewayEnv;

    await expect(forwardBuildStep(env, TASK)).rejects.toBeInstanceOf(NonRetryableTaskError);
    expect(fetch).not.toHaveBeenCalled();
  });
});
