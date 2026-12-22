import { describe, expect, it, vi } from 'vitest';
import { API_CONTAINER_INSTANCE } from '../src/api-container';
import type { GatewayEnv } from '../src/env';
import worker from '../src/index';
import { INTERNAL_HEADERS, verifyInternalSignature } from '../src/internal/signature';
import { WEEKLY_DIGEST_CRON, WEEKLY_DIGEST_PATH, sendWeeklyDigest } from '../src/notifications/weekly-digest';

const SECRET = 'weekly-digest-test-secret-0123456789abcdef';

function envWith(reply: () => Response, secret: string | undefined = SECRET) {
  const fetch = vi.fn((_request: Request) => Promise.resolve(reply()));
  const getByName = vi.fn(() => ({ fetch }));
  const env = {
    INTERNAL_GATEWAY_SECRET: secret,
    GitViseApiContainer: { getByName },
  } as unknown as GatewayEnv;
  return { env, fetch, getByName };
}

const counts = (sent: number, skipped = 0, failed = 0) => () =>
  new Response(JSON.stringify({ sent, skipped, failed }), { status: 200 });

describe('sendWeeklyDigest', () => {
  it('posts a signed request to the digest route of the apps/api container and returns its counts', async () => {
    const { env, fetch, getByName } = envWith(counts(3, 1));

    expect(await sendWeeklyDigest(env)).toEqual({ sent: 3, skipped: 1, failed: 0 });

    expect(getByName).toHaveBeenCalledWith(API_CONTAINER_INSTANCE, { locationHint: 'weur' });
    const request = fetch.mock.calls[0]?.[0];
    expect(request?.url).toBe(`http://api-container${WEEKLY_DIGEST_PATH}`);
    expect(request?.method).toBe('POST');
    expect(request?.headers.get('content-type')).toBe('application/json');
    const body = new Uint8Array(await request!.arrayBuffer());
    expect(new TextDecoder().decode(body)).toBe('{}');
    expect(request!.headers.get(INTERNAL_HEADERS.nonce)).toMatch(/^gw-/);
    const verified = await verifyInternalSignature({
      secret: SECRET,
      method: 'POST',
      pathAndQuery: WEEKLY_DIGEST_PATH,
      headers: request!.headers,
      body,
    });
    expect(verified).toBe(true);
  });

  it('sends nothing when the gateway secret is unset, since the container would refuse the call', async () => {
    const { env, fetch } = envWith(counts(1), '');
    expect(await sendWeeklyDigest(env)).toBe('off');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('fails when the container refuses or errors, with the status in the message', async () => {
    const refused = envWith(() => new Response('signature rejected', { status: 401 }));
    await expect(sendWeeklyDigest(refused.env)).rejects.toThrow('weekly digest answered 401: signature rejected');
    const broken = envWith(() => new Response('', { status: 500 }));
    await expect(sendWeeklyDigest(broken.env)).rejects.toThrow('weekly digest answered 500');
  });

  it('fails on a reply that carries no counts', async () => {
    const { env } = envWith(() => new Response('{}', { status: 200 }));
    await expect(sendWeeklyDigest(env)).rejects.toThrow('weekly digest reply had no counts');
  });
});

describe('the weekly digest timer', () => {
  function tick(cron: string, env: GatewayEnv): Promise<unknown>[] {
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext;
    const controller = { cron, scheduledTime: Date.now(), noRetry: () => undefined } as unknown as ScheduledController;
    worker.scheduled(controller, env, ctx);
    return pending;
  }

  it('sends the digest, and nothing else, when the weekly cron fires', async () => {
    const { env, fetch } = envWith(counts(2));
    const pending = tick(WEEKLY_DIGEST_CRON, env);
    await Promise.all(pending);
    expect(pending).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0].url).toBe(`http://api-container${WEEKLY_DIGEST_PATH}`);
  });

  it('does not fail the timer when the container cannot be reached', async () => {
    const { env } = envWith(() => new Response('', { status: 503 }));
    await expect(Promise.all(tick(WEEKLY_DIGEST_CRON, env))).resolves.toBeDefined();
  });

  it('leaves the quarter-hour timer to its own jobs', async () => {
    const { env, fetch } = envWith(counts(1));
    const pending = tick('*/15 * * * *', env);
    await Promise.allSettled(pending);
    expect(pending.length).toBeGreaterThan(1);
    expect(fetch).not.toHaveBeenCalled();
  });
});
