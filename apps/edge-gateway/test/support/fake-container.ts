import type { GitViseSandbox } from '@galelight/adapter-cloudflare';
import type { BlobRef, BlobStoragePort } from '@galelight/core';

/**
 * Stands in for the container boundary: the `GitViseSandbox` Durable Object and the container behind it.
 * It reproduces the contract the adapter depends on, not the real container:
 *
 *  - `PUT /lease` configures a lease and starts the container.
 *  - `POST /hydrate` materialises the workspace and marks it hydrated.
 *  - `POST /exec` returns 409 `{error:'not-hydrated'}` when the lease has a source but the workspace is
 *    missing or the container is down. Without a source it starts the container and runs.
 *  - `POST /export` returns the packfile bytes the script provides, under the same hydration gate.
 *  - `sleep()` simulates `sleepAfter`: the container stops and its ephemeral disk is wiped.
 *
 * `script` decides what commands return. Without one, every command succeeds with its argv echoed back.
 * `log` records every request, so tests can assert on the order of calls.
 */

export interface FakeLeaseState {
  readonly env: Record<string, string>;
  readonly expiresAtMs: number;
  readonly source?: { readonly repoId: string; readonly commitHash: string } | undefined;
}

export interface FakeExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Scripted behaviour for one test. Returning undefined from `exec` falls back to the default success. */
export interface FakeScript {
  exec?(argv: readonly string[], stdin: string | undefined): FakeExecResult | undefined;
  exportPack?(commitHash: string): Uint8Array | { readonly status: number; readonly error: string };
  /** Runs right after an archive lands, so a test can simulate the container sleeping mid-run. */
  onUnpack?(): void;
  /** The status of `PUT /egress` or `DELETE /egress`. 200 when it returns nothing. */
  egress?(method: 'PUT' | 'DELETE'): number | undefined;
  /** Whether the deny handler saw the probe. Yes when it returns nothing. */
  proven?(): boolean | undefined;
  /** The status of `PUT /lease`. 201 when it returns nothing. */
  lease?(): number | undefined;
  /** Runs while a commit is being hydrated. */
  onHydrate?(): void;
}

export class FakeContainerInstance {
  lease: FakeLeaseState | undefined;
  /** The environment of the last lease, kept after the release. */
  leasedEnv: Record<string, string> | undefined;
  running = false;
  hydrated = false;
  hydrations = 0;
  /** The archive bytes the last `/unpack` received, so a test can check they arrived unchanged. */
  unpacked: string | undefined;
  readonly log: string[] = [];
  /** Every command run, with the time limit it was given. */
  readonly execs: { argv: string[]; timeoutMs: number | undefined; leaseLeftMs: number; bare: boolean }[] = [];
  /** The body of the last `DELETE /egress`. */
  closedWith: unknown;
  /** What the last `PUT /egress` allowed. */
  rules: unknown;

  constructor(
    private readonly blobs: FakeBlobs,
    private readonly script: FakeScript | undefined,
  ) {}

  /** The sleep/wake cycle: the container stops and the workspace disk is gone. */
  sleep(): void {
    this.running = false;
    this.hydrated = false;
    this.log.push('sleep');
  }

  readonly stub = {
    fetch: (input: string, init?: RequestInit): Promise<Response> => this.handle(input, init ?? {}),
  };

  private async handle(input: string, init: RequestInit): Promise<Response> {
    const url = new URL(input);
    const method = (init.method ?? 'GET').toUpperCase();

    if (url.pathname === '/lease' && method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { env: Record<string, string>; expiresAtMs: number; source?: FakeLeaseState['source'] };
      const refused = this.script?.lease?.();
      this.leasedEnv = body.env;
      this.lease = { env: body.env, expiresAtMs: body.expiresAtMs, source: body.source };
      this.running = true;
      this.hydrated = false;
      this.log.push('lease');
      return refused === undefined ? json({ ok: true }) : json({ error: 'the container did not start' }, refused);
    }

    if (url.pathname === '/lease' && method === 'GET') {
      if (this.lease === undefined) return json({ error: 'not found' }, 404);
      return json({ expiresAtMs: this.lease.expiresAtMs, source: this.lease.source ?? null, hydrated: this.hydrated });
    }

    if (url.pathname === '/lease' && method === 'DELETE') {
      this.lease = undefined;
      this.running = false;
      this.hydrated = false;
      this.log.push('delete');
      return new Response(null, { status: 204 });
    }

    if (url.pathname === '/hydrate' && method === 'POST') {
      const commit = new Headers(init.headers).get('x-gitvise-commit') ?? '';
      const bytes = await new Response(init.body as ReadableStream).text();
      if (bytes.length === 0) return json({ error: 'empty pack' }, 422);
      this.script?.onHydrate?.();
      this.hydrations += 1;
      this.hydrated = true;
      this.running = true;
      this.log.push(`hydrate:${commit.slice(0, 7)}`);
      return json({ ok: true });
    }

    if (url.pathname === '/unpack' && method === 'POST') {
      if (this.lease === undefined) return json({ error: 'lease expired' }, 410);
      if (this.lease.source !== undefined && (!this.hydrated || !this.running)) {
        this.log.push('unpack:409');
        return json({ error: 'not-hydrated' }, 409);
      }
      const digest = new Headers(init.headers).get('x-gitvise-archive-sha256') ?? '';
      const bytes = await new Response(init.body as ReadableStream).text();
      this.unpacked = bytes;
      this.log.push(`unpack:${digest.slice(0, 7)}`);
      this.script?.onUnpack?.();
      return json({ unpacked: true, sha256: digest });
    }

    if (url.pathname === '/egress' && method === 'GET') {
      this.log.push('proof');
      return json({ proven: this.script?.proven?.() ?? true });
    }

    if (url.pathname === '/egress' && (method === 'PUT' || method === 'DELETE')) {
      this.log.push(method === 'PUT' ? 'egress' : 'closed');
      const status = this.script?.egress?.(method) ?? 200;
      if (method === 'PUT') this.rules = JSON.parse(String(init.body));
      else this.closedWith = init.body === undefined ? undefined : JSON.parse(String(init.body));
      return json(status === 200 ? { ok: true, nonce: 'nonce-of-this-close' } : { error: 'egress failed' }, status);
    }

    if (url.pathname === '/exec' && method === 'POST') {
      if (this.lease === undefined) return json({ error: 'lease expired' }, 410);
      const body = JSON.parse(String(init.body)) as { argv: string[]; stdin?: string; timeoutMs?: number; bare?: boolean };
      if (this.lease.source !== undefined && (!this.hydrated || !this.running)) {
        this.log.push('exec:409');
        return json({ error: 'not-hydrated' }, 409);
      }
      // The object hands the agent the lease env, or none for a bare command, and the agent refuses what it refuses.
      const refusal = agentRefusal(body.argv, body.bare === true ? {} : this.lease.env, body.timeoutMs);
      if (refusal !== undefined) {
        this.log.push('exec:400');
        return json({ error: refusal }, 400);
      }
      this.running = true;
      this.log.push(`exec:${body.argv.join(' ')}`);
      this.execs.push({ argv: body.argv, timeoutMs: body.timeoutMs, leaseLeftMs: this.lease.expiresAtMs - Date.now(), bare: body.bare === true });
      const scripted = this.script?.exec?.(body.argv, body.stdin);
      const result = scripted ?? { exitCode: 0, stdout: `ran ${body.argv.join(' ')}`, stderr: '' };
      return json({ ...result, timedOut: false, durationMs: 1 });
    }

    if (url.pathname === '/export' && method === 'POST') {
      if (this.lease === undefined) return json({ error: 'lease expired' }, 410);
      if (this.lease.source !== undefined && (!this.hydrated || !this.running)) {
        this.log.push('export:409');
        return json({ error: 'not-hydrated' }, 409);
      }
      const body = JSON.parse(String(init.body)) as { commit: string };
      this.log.push(`export:${body.commit.slice(0, 7)}`);
      const produced = this.script?.exportPack?.(body.commit) ?? new TextEncoder().encode(`pack:${body.commit}`);
      if (!(produced instanceof Uint8Array)) return json({ error: produced.error }, produced.status);
      return new Response(produced, { status: 200, headers: { 'content-type': 'application/octet-stream', 'x-gitvise-encoding': 'zstd' } });
    }

    return json({ error: `unhandled ${method} ${url.pathname}` }, 500);
  }
}

/** `container/agent.mjs`'s checks of an `/exec` body. `scripts/install-argv.test.mjs` drives the real one. */
export function agentRefusal(argv: readonly string[], env: Record<string, string>, timeoutMs: number | undefined): string | undefined {
  if (argv.length < 1 || argv.length > 64) return 'argv must have 1-64 entries';
  if (argv.some((arg) => typeof arg !== 'string' || arg.length > 4_096 || arg.includes('\0'))) return 'argv entry refused';
  if (timeoutMs === undefined || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 600_000) return 'timeoutMs is out of range';
  const entries = Object.entries(env);
  if (entries.length > 64) return 'env must have at most 64 entries';
  for (const [key, value] of entries) {
    if (key.startsWith('LD_') || ['GLIBC_TUNABLES', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'NODE_OPTIONS'].includes(key)) {
      return `env.${key} cannot be set in a sandbox`;
    }
    if (key !== 'npm_config_nodedir' && key !== 'npm_config_manage_package_manager_versions' && !/^[A-Z_][A-Z0-9_]{0,63}$/.test(key)) return `env.${key} is not a valid variable name`;
    if (typeof value !== 'string' || value.length > 4_096 || value.includes('\0')) return `env.${key} is not a valid value`;
  }
  return undefined;
}

/** Namespace double. Each name maps to its own instance, like `getByName`. */
export class FakeContainerNamespace {
  private readonly instances_ = new Map<string, FakeContainerInstance>();

  constructor(
    private readonly blobs: FakeBlobs,
    private readonly script?: FakeScript,
  ) {}

  getByName(name: string): unknown {
    return this.instanceFor(name).stub;
  }

  /** Every instance created so far, in creation order. Tests use this to inspect the calls a lease made. */
  instances(): FakeContainerInstance[] {
    return [...this.instances_.values()];
  }

  instanceFor(name: string): FakeContainerInstance {
    let instance = this.instances_.get(name);
    if (instance === undefined) {
      instance = new FakeContainerInstance(this.blobs, this.script);
      this.instances_.set(name, instance);
    }
    return instance;
  }

  /** The adapter types its namespace as the real DO namespace; the double satisfies it at runtime. */
  asNamespace(): DurableObjectNamespace<GitViseSandbox> {
    return this as unknown as DurableObjectNamespace<GitViseSandbox>;
  }
}

/** Minimal R2 double: packs and archives live in maps keyed by sha256. An absent key simulates a missing object. */
export class FakeBlobs {
  readonly packs = new Map<string, string>();
  readonly archives = new Map<string, string>();

  asPort(): BlobStoragePort {
    const port = {
      getBlob: async (ref: BlobRef) => {
        const store = ref.kind === 'sandbox-archive' ? this.archives : this.packs;
        const bytes = store.get(ref.sha256);
        if (bytes === undefined) return undefined;
        return { info: { kind: ref.kind, sha256: ref.sha256, encoding: 'identity', byteLength: bytes.length }, body: new Response(bytes).body };
      },
    };
    return port as unknown as BlobStoragePort;
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
