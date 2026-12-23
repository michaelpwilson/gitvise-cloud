import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayEnv } from '../src/env';

/**
 * One API container serves everything, so it is replaced in place when Usage Credits enforcement changes: it keeps the
 * environment it started with. The library's base class is stood in for, since no container runs in a test.
 */
const log: string[] = [];

vi.mock('@cloudflare/containers', () => ({
  Container: class {
    envVars: unknown;
    constructor(
      readonly ctx: { container: { running: boolean; destroy(): Promise<void> } },
      readonly env: unknown,
    ) {}
    async fetch(): Promise<Response> {
      log.push(this.ctx.container.running ? 'forwarded to the running container' : 'started a container');
      this.ctx.container.running = true;
      return new Response('ok');
    }
    async destroy(): Promise<void> {
      await this.ctx.container.destroy();
    }
    async start(): Promise<void> {}
  },
}));

function fakeContext(stored: Map<string, unknown>, running: boolean, stops = true) {
  let blocked: Promise<unknown> = Promise.resolve();
  const container = {
    running,
    async destroy() {
      log.push('destroy');
      if (!stops) return;
      // The process takes a moment to go after the call returns.
      setTimeout(() => {
        log.push('gone');
        container.running = false;
      }, 50);
    },
  };
  return {
    container,
    storage: { get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => void stored.set(key, value) },
    blockConcurrencyWhile<T>(work: () => Promise<T>): Promise<T> {
      const run = blocked.then(work);
      blocked = run.catch(() => undefined);
      return run;
    },
  };
}

async function containerWith(stored: Map<string, unknown>, enforced: string | undefined, running = true) {
  const { GitViseApiContainer } = await import('../src/api-container');
  const ctx = fakeContext(stored, running);
  return new GitViseApiContainer(ctx as never, { USAGE_CREDITS_ENFORCED: enforced } as GatewayEnv);
}

const ask = (container: { fetch(request: Request): Promise<Response> }) => container.fetch(new Request('https://api.test/v1/x'));

describe('the API container when enforcement changes', () => {
  beforeEach(() => {
    log.length = 0;
  });

  it('destroys the running one, waits for it to be gone, and only then lets any request start the next', async () => {
    const stored = new Map<string, unknown>();
    await ask(await containerWith(stored, undefined));
    log.length = 0;

    const container = await containerWith(stored, 'true');
    await Promise.all([ask(container), ask(container)]);
    expect(log).toEqual(['destroy', 'gone', 'started a container', 'forwarded to the running container']);
  });

  it('counts a container it has no record of as different', async () => {
    await ask(await containerWith(new Map(), undefined));
    expect(log).toEqual(['destroy', 'gone', 'started a container']);
  });

  it('gives up on a container that will not stop well inside the 30 seconds an object may stay blocked', async () => {
    const { GitViseApiContainer } = await import('../src/api-container');
    vi.useFakeTimers();
    try {
      const container = new GitViseApiContainer(fakeContext(new Map(), true, false) as never, { USAGE_CREDITS_ENFORCED: 'true' } as GatewayEnv);
      let failure = '';
      void ask(container).catch((error: Error) => (failure = error.message));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(failure).toContain('did not stop');
      expect(log).toEqual(['destroy']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the running one while the flag is what it started with', async () => {
    const stored = new Map<string, unknown>();
    await ask(await containerWith(stored, 'true'));
    log.length = 0;
    const again = await containerWith(stored, 'true');
    await ask(again);
    await ask(again);
    expect(log).toEqual(['forwarded to the running container', 'forwarded to the running container']);
  });
});
