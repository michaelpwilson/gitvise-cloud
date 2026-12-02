import { describe, expect, it } from 'vitest';
import { callInternal } from './support/internal';
import { httpEnv, uniqueId } from './support/bindings';

/** A progress event the way apps/api sends it. The gateway keeps it as sent, so the shape here matches the API's. */
function event(taskId: string, phase: string, n: number): Record<string, unknown> {
  return { taskId, attempt: 1, phase, detail: `event ${n}`, at: 1_700_000_000_000 + n };
}

async function readEvents(flowId: string): Promise<Record<string, unknown>[]> {
  const response = await callInternal('/internal/ports/queue/progress/read', { flowId }, httpEnv());
  expect(response.status).toBe(200);
  const body = (await response.json()) as { events: Record<string, unknown>[] };
  return body.events;
}

describe('flow progress through /internal/ports/queue/progress', () => {
  it('appends events and reads them back oldest first', async () => {
    const flowId = uniqueId('flow');
    for (const [n, phase] of ['started', 'model', 'done'].entries()) {
      const appended = await callInternal(
        '/internal/ports/queue/progress/append',
        { flowId, event: event('scaffold', phase, n) },
        httpEnv(),
      );
      expect(appended.status).toBe(200);
    }

    const events = await readEvents(flowId);
    expect(events.map((e) => e['phase'])).toEqual(['started', 'model', 'done']);
  });

  it('keeps only the newest 400 events for a flow', async () => {
    const flowId = uniqueId('flow');
    for (let n = 0; n < 405; n += 1) {
      await callInternal(
        '/internal/ports/queue/progress/append',
        { flowId, event: event('scaffold', 'model', n) },
        httpEnv(),
      );
    }

    const events = await readEvents(flowId);
    expect(events).toHaveLength(400);
    expect(events[0]?.['detail']).toBe('event 5');
    expect(events[399]?.['detail']).toBe('event 404');
    // 405 sequential requests: the default 5 s is too tight once the whole suite shares the runner.
  }, 60_000);

  it('reads an empty list for a flow that has not reported', async () => {
    expect(await readEvents(uniqueId('flow'))).toEqual([]);
  });

  it('refuses an event larger than the size bound', async () => {
    const response = await callInternal(
      '/internal/ports/queue/progress/append',
      { flowId: uniqueId('flow'), event: { taskId: 't', detail: 'x'.repeat(3000) } },
      httpEnv(),
    );
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  });
});
