import { describe, expect, it, vi } from 'vitest';
import { fetchWithConnectionRetry } from '../src/api-container';

const CLOSED = 'Container port connection closed unexpectedly';
const closedResponse = () => new Response(CLOSED, { status: 500 });
const ok = () => new Response('fine', { status: 200 });

function run(request: Request, results: Array<() => Response | Error>) {
  let i = 0;
  const send = vi.fn(async () => {
    const r = results[Math.min(i++, results.length - 1)]!();
    if (r instanceof Error) throw r;
    return r;
  });
  const log = vi.fn();
  return { send, log, promise: fetchWithConnectionRetry(request, send, log) };
}

describe('fetchWithConnectionRetry', () => {
  it('retries a GET once and returns the successful retry', async () => {
    const { send, log, promise } = run(new Request('https://x.test/a?b=1'), [closedResponse, ok]);
    expect((await promise).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('retries a thrown close error', async () => {
    const { send, promise } = run(new Request('https://x.test/a'), [() => new Error(CLOSED), ok]);
    expect((await promise).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('retries a POST with an Idempotency-Key, replaying its body', async () => {
    const request = new Request('https://x.test/a', { method: 'POST', headers: { 'idempotency-key': 'k', 'content-length': '5' }, body: 'hello' });
    const bodies: string[] = [];
    const send = vi.fn(async (r: Request) => {
      bodies.push(await r.text());
      return bodies.length === 1 ? closedResponse() : ok();
    });
    const res = await fetchWithConnectionRetry(request, send, () => undefined);
    expect(res.status).toBe(200);
    expect(bodies).toEqual(['hello', 'hello']);
  });

  it('does not retry a POST without an Idempotency-Key', async () => {
    const { send, promise } = run(new Request('https://x.test/a', { method: 'POST', body: 'x' }), [closedResponse, ok]);
    expect((await promise).status).toBe(500);
    expect(send).toHaveBeenCalledTimes(1);
  });

  // It only signs a short-lived ticket, so sending it again changes nothing.
  it('retries the notification socket ticket, a POST that writes nothing', async () => {
    const { send, promise } = run(new Request('https://x.test/api/v1/notifications/socket', { method: 'POST' }), [closedResponse, ok]);
    expect((await promise).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not retry websocket upgrades', async () => {
    const { send, promise } = run(new Request('https://x.test/a', { headers: { upgrade: 'websocket' } }), [closedResponse, ok]);
    await promise;
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not retry a body it cannot replay (unsized)', async () => {
    const request = new Request('https://x.test/a', { method: 'POST', headers: { 'idempotency-key': 'k' }, body: 'x' });
    const { send, promise } = run(request, [closedResponse, ok]);
    expect((await promise).status).toBe(500);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('surfaces the original failure after a second failure', async () => {
    const { send, promise } = run(new Request('https://x.test/a'), [closedResponse, closedResponse]);
    const res = await promise;
    expect(res.status).toBe(500);
    expect(await res.text()).toBe(CLOSED);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('rethrows the original error after a second thrown failure', async () => {
    const first = new Error(CLOSED);
    const { send, promise } = run(new Request('https://x.test/a'), [() => first, () => new Error(CLOSED)]);
    await expect(promise).rejects.toBe(first);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not retry other errors or statuses', async () => {
    const { send, promise } = run(new Request('https://x.test/a'), [() => new Response('no', { status: 503 }), ok]);
    expect((await promise).status).toBe(503);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('logs without headers, tokens or bodies', async () => {
    const { log, promise } = run(new Request('https://x.test/a/b', { headers: { authorization: 'Bearer secret' } }), [closedResponse, ok]);
    await promise;
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).not.toContain('secret');
    expect(line).toContain('/a/b');
  });
});
