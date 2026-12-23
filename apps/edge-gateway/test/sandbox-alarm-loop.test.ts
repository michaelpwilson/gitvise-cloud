import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitViseSandbox } from '@galelight/adapter-cloudflare';
import { uniqueId } from './support/bindings';

/**
 * A released sandbox left the Containers library's alarm running over a table that was gone, so it fired again at once,
 * for ever. These run the real library and the real class over a real object's SQLite; only the container and the
 * alarm clock are stood in for, so that a test can say when the alarm fires.
 */

afterEach(() => vi.restoreAllMocks());

/** The runtime's container: running between `start` and `destroy`, and `monitor` settles when it stops. */
function fakeContainer() {
  let stopped: () => void = () => undefined;
  let exit: Promise<void> = Promise.resolve();
  const container = {
    running: false,
    start: () => {
      container.running = true;
      exit = new Promise<void>((resolve) => (stopped = resolve));
    },
    monitor: () => exit,
    destroy: async () => {
      container.running = false;
      stopped();
    },
    signal: () => undefined,
    getTcpPort: () => ({ fetch: async () => new Response('ok') }),
  };
  return container;
}

async function withSandbox(run: (sandbox: Harness) => Promise<void>): Promise<void> {
  const namespace = (env as unknown as { KV_ENTRIES: DurableObjectNamespace }).KV_ENTRIES;
  await runInDurableObject(namespace.getByName(uniqueId('alarm-loop')), async (_instance, state) => {
    let alarmAt: number | null = null;
    const real = state.storage;
    const storage = {
      sql: real.sql,
      kv: real.kv,
      get: real.get.bind(real),
      put: real.put.bind(real),
      delete: real.delete.bind(real),
      list: real.list.bind(real),
      transaction: real.transaction.bind(real),
      transactionSync: real.transactionSync.bind(real),
      sync: real.sync.bind(real),
      setAlarm: async (at: number | Date) => void (alarmAt = Number(at)),
      getAlarm: async () => alarmAt,
      deleteAlarm: async () => void (alarmAt = null),
      // At this compatibility date `deleteAll` takes the alarm with it.
      deleteAll: async () => {
        await real.deleteAll();
        alarmAt = null;
      },
    };
    const container = fakeContainer();
    // The base class takes only a real state, so the two parts stood in for are laid over it.
    Object.defineProperty(state, 'storage', { value: storage, configurable: true });
    Object.defineProperty(state, 'container', { value: container, configurable: true });
    Object.defineProperty(state, 'exports', { value: {}, configurable: true });
    const start = async () => {
      const object = new GitViseSandbox(state as never, env as never);
      await state.blockConcurrencyWhile(async () => undefined);
      return object;
    };
    await run(new Harness(await start(), start, container, storage, () => alarmAt));
  });
}

class Harness {
  constructor(
    public object: GitViseSandbox,
    private readonly start: () => Promise<GitViseSandbox>,
    readonly container: ReturnType<typeof fakeContainer>,
    readonly storage: { get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<void>; deleteAll(): Promise<void> },
    readonly alarmAt: () => number | null,
  ) {}

  /** The object leaving memory and starting again, as a deploy makes it. */
  async restart(): Promise<void> {
    this.object = await this.start();
  }

  async lease(forMs = 60_000): Promise<number> {
    const body = JSON.stringify({ expiresAtMs: Date.now() + forMs });
    return (await this.object.fetch(new Request('http://sandbox/lease', { method: 'PUT', body }))).status;
  }

  async release(): Promise<number> {
    return (await this.object.fetch(new Request('http://sandbox/lease', { method: 'DELETE' }))).status;
  }

  /** One alarm, as the runtime delivers it. A sleeping one is left to sleep; the promise is handed back. */
  fire(): Promise<void> {
    return this.object.alarm({ isRetry: false, retryCount: 0, scheduledTime: Date.now() });
  }

  /**
   * Fires the alarm for as long as one is due within ten minutes of `now`, retrying one that throws, and says how many
   * calls it took for the object to go quiet. Twenty is a loop.
   */
  async settle(): Promise<{ calls: number; errors: string[] }> {
    const errors: string[] = [];
    let calls = 0;
    while (this.alarmAt() !== null && calls < 20) {
      calls += 1;
      try {
        await this.fire();
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    return { calls, errors };
  }
}

const later = (ms: number): void => {
  const at = Date.now() + ms;
  vi.spyOn(Date, 'now').mockReturnValue(at);
};

describe('a released sandbox', () => {
  it('goes quiet when the alarm comes after the release', async () => {
    await withSandbox(async (sandbox) => {
      expect(await sandbox.lease()).toBe(201);
      expect(await sandbox.release()).toBe(200);
      const { calls, errors } = await sandbox.settle();
      expect(errors).toEqual([]);
      expect(calls).toBeLessThanOrEqual(1);
      expect(sandbox.alarmAt()).toBeNull();
    });
  });

  it('goes quiet when the lease is released while an alarm is running', async () => {
    await withSandbox(async (sandbox) => {
      await sandbox.lease();
      const sleeping = sandbox.fire();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await sandbox.release();
      await sleeping;
      const { calls, errors } = await sandbox.settle();
      expect(errors).toEqual([]);
      expect(calls).toBeLessThanOrEqual(1);
    });
  });

  it('ends the container of a lease that expires, and goes quiet', async () => {
    await withSandbox(async (sandbox) => {
      await sandbox.lease(5_000);
      later(6_000);
      const { calls, errors } = await sandbox.settle();
      expect(sandbox.container.running).toBe(false);
      expect(errors).toEqual([]);
      expect(calls).toBeLessThanOrEqual(2);
      expect(sandbox.alarmAt()).toBeNull();
    });
  });

  it('can be leased again', async () => {
    await withSandbox(async (sandbox) => {
      await sandbox.lease();
      await sandbox.release();
      expect(await sandbox.lease(5_000)).toBe(201);
      expect(sandbox.container.running).toBe(true);
      later(6_000);
      expect((await sandbox.settle()).errors).toEqual([]);
      expect(sandbox.container.running).toBe(false);
    });
  });

  it('keeps nothing of the lease', async () => {
    await withSandbox(async (sandbox) => {
      await sandbox.lease();
      await sandbox.release();
      const read = await sandbox.object.fetch(new Request('http://sandbox/lease'));
      expect(read.status).toBe(404);
    });
  });

  it('takes with it what a subclass stored for the lease', async () => {
    await withSandbox(async (sandbox) => {
      await sandbox.lease();
      await sandbox.storage.put('egress-closed', 'nonce');
      await sandbox.release();
      expect(await sandbox.storage.get('egress-closed')).toBeUndefined();
    });
  });
});

describe('a sandbox already looping when this is deployed', () => {
  it('is ended by the object starting again, which makes the table anew', async () => {
    await withSandbox(async (sandbox) => {
      await sandbox.lease();
      await sandbox.container.destroy();
      await sandbox.storage.deleteAll();
      await expect(sandbox.fire()).rejects.toThrow('no such table');
      await sandbox.restart();
      const { calls, errors } = await sandbox.settle();
      expect(errors).toEqual([]);
      expect(calls).toBeLessThanOrEqual(1);
      expect(sandbox.alarmAt()).toBeNull();
    });
  });
});
