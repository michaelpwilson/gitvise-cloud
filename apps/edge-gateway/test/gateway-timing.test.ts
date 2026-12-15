import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { httpEnv } from './support/bindings';

const ORIGIN = 'https://api.gitvise.com';
const CALLER_TRACE = 'web-0c4f1e2a-9b7d-4e3a-8f21-5d6c7b8a9e0f';

/** The four entries apps/api sends, in the order apps/web reads them. */
const API_TIMING = ['auth;dur=1.0', 'd1;dur=4.0;desc="2 queries"', 'upstream;dur=5.0', 'total;dur=7.5'];

/** A stand-in for the API container. It records what arrived and answers like apps/api does. */
function apiContainer(seen: Request[]): GatewayEnv['GitViseApiContainer'] {
  return {
    getByName: () => ({
      fetch: async (request: Request) => {
        seen.push(request);
        return new Response('{"ok":true}', {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-trace-id': request.headers.get('x-trace-id') ?? '',
            'server-timing': API_TIMING.join(', '),
          },
        });
      },
    }),
  } as unknown as GatewayEnv['GitViseApiContainer'];
}

describe('gateway trace and timing headers', () => {
  it('forwards the caller trace ID upstream and merges the API timing with the gateway timing', async () => {
    const seen: Request[] = [];
    const response = await app.request(
      `${ORIGIN}/owner/repo.git/info/refs?service=git-upload-pack`,
      { headers: { 'x-trace-id': CALLER_TRACE } },
      httpEnv({ GitViseApiContainer: apiContainer(seen) }),
    );

    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers.get('x-trace-id')).toBe(CALLER_TRACE);
    expect(response.headers.get('x-trace-id')).toBe(CALLER_TRACE);

    const entries = (response.headers.get('server-timing') ?? '').split(', ');
    expect(entries.slice(0, API_TIMING.length)).toEqual(API_TIMING);
    expect(entries[API_TIMING.length]).toMatch(/^edge;dur=\d+\.\d$/);
    expect(entries[API_TIMING.length + 1]).toMatch(/^edge-upstream;dur=\d+\.\d$/);
    expect(entries).toHaveLength(API_TIMING.length + 2);
  });

  it('replaces a malformed caller trace ID with a new one, and sends the same ID upstream', async () => {
    const seen: Request[] = [];
    const response = await app.request(
      `${ORIGIN}/owner/repo.git/info/refs?service=git-upload-pack`,
      { headers: { 'x-trace-id': 'not a valid id!' } },
      httpEnv({ GitViseApiContainer: apiContainer(seen) }),
    );

    const traceId = response.headers.get('x-trace-id');
    expect(traceId).not.toBeNull();
    expect(traceId).not.toBe('not a valid id!');
    expect(seen[0]?.headers.get('x-trace-id')).toBe(traceId);
  });

  it('gives a gateway-built refusal a trace ID and gateway timing, with no upstream entries', async () => {
    const seen: Request[] = [];
    const response = await app.request(
      `${ORIGIN}/internal/not-a-real-route`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      httpEnv({ GitViseApiContainer: apiContainer(seen) }),
    );

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(seen).toHaveLength(0);
    expect(response.headers.get('x-trace-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.headers.get('server-timing')).toMatch(/^edge;dur=\d+\.\d$/);
  });
});
