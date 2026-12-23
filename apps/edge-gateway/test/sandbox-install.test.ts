import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContainerProxy } from '@cloudflare/containers';
import {
  CloudflareContainerSandboxAdapter,
  CloudflareR2BlobStorageAdapter,
  EGRESS_CLOSED_HEADER,
  PROBE_HEADER,
  installArgv,
  probeArgv,
  type SandboxInstall,
  type StagedExecRequest,
} from '@galelight/adapter-cloudflare';
import type { BlobRef } from '@galelight/core';
import { createUsageCreditsStore } from '../src/billing/usage-credits';
import type { GatewayEnv } from '../src/env';
import { DownloadBudget, allowed, denyEgress, lockfileEgress } from '../src/sandbox/registry-egress';
import { GitViseTestSandbox } from '../src/sandbox/test-sandbox';
import { httpEnv, testEnv, uniqueId } from './support/bindings';
import { FakeBlobs, FakeContainerNamespace, type FakeScript } from './support/fake-container';
import { callInternal } from './support/internal';

const URL_ = 'https://registry.npmjs.org/a/-/a-1.0.0.tgz';
const PYTHON = 'https://files.pythonhosted.org/packages/';
const rules = { urls: [URL_], prefixes: [] as string[] };

const COMMIT = 'a'.repeat(40);
const PACK_SHA = 'b'.repeat(64);
const IMAGE = 'gitvise-ci-default';
const REQUEST: StagedExecRequest = {
  orgId: 'org-demo',
  repoId: 'repo-demo',
  commitHash: COMMIT,
  sandbox: { image: IMAGE, vcpus: 1, memoryMiB: 1024, network: 'none' },
  command: ['npm', 'test'],
  timeoutMs: 60_000,
  env: {},
};
const INSTALL: SandboxInstall = {
  command: ['npm', 'ci', '--ignore-scripts'],
  rebuild: ['npm', 'rebuild'],
  urls: [URL_],
  prefixes: [],
  timeoutMs: 300_000,
};

const realNow = Date.now.bind(Date);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('registry egress', () => {
  it('allows a GET of a listed URL only', () => {
    expect(allowed(new Request(URL_), rules)).toBe(true);
  });

  it.each([
    ['another package', 'https://registry.npmjs.org/b/-/b-1.0.0.tgz'],
    ['a query', `${URL_}?x=secret`],
    ['an empty query', `${URL_}?`],
    ['plain http', URL_.replace('https', 'http')],
    ['another port', URL_.replace('.org/', '.org:8443/')],
    ['a trailing dot on the host', URL_.replace('.org/', '.org./')],
    ['a metadata address', 'http://169.254.169.254/latest/meta-data'],
    ['this platform', 'https://galelight.com/api'],
  ])('refuses %s', (_case, url) => {
    expect(allowed(new Request(url), rules)).toBe(false);
  });

  it.each(['PUT', 'POST', 'DELETE', 'HEAD'])('refuses a %s of a listed URL', (method) => {
    const body = method === 'PUT' || method === 'POST' ? { body: 'x' } : {};
    expect(allowed(new Request(URL_, { method, ...body }), rules)).toBe(false);
  });

  it('allows the Python file host by prefix, and nothing that climbs out of it', () => {
    const python = { urls: [], prefixes: [PYTHON] };
    expect(allowed(new Request(`${PYTHON}ab/cd/x-1.0-py3-none-any.whl`), python)).toBe(true);
    for (const url of [`${PYTHON}../simple/x`, `${PYTHON}%2e%2e/x`, `${PYTHON}x?y=1`, 'https://files.pythonhosted.org/other']) {
      expect(allowed(new Request(url), python), url).toBe(false);
    }
  });

  it('does not honour a listed URL or a prefix on a host outside the registries', () => {
    const evil = 'https://evil.example/a.tgz';
    expect(allowed(new Request(evil), { urls: [evil], prefixes: ['https://evil.example/'] })).toBe(false);
  });
});

interface Intercept {
  readonly outboundHandlerOverride?: { method: string; params?: unknown };
  readonly enableInternet: boolean;
  readonly interceptAll: boolean;
}

type Call = (path: string, method: string, body?: unknown, headers?: Record<string, string>) => Promise<Response>;

interface Sandbox {
  readonly sandbox: GitViseTestSandbox;
  readonly call: Call;
  readonly intercepts: { kind: string; props: Intercept }[];
  readonly state: DurableObjectState;
  /** The Worker env a handler gets, its namespace answering with this sandbox. */
  readonly env: unknown;
  /** The bodies the object passed on to the agent's `/exec`. */
  readonly forwarded: unknown[];
}

async function inSandbox(test: (parts: Sandbox) => Promise<void>): Promise<void> {
  const intercepts: { kind: string; props: Intercept }[] = [];
  const forwarded: unknown[] = [];
  const container = {
    running: true,
    monitor: () => new Promise(() => undefined),
    start: () => undefined,
    destroy: async () => undefined,
    getTcpPort: () => ({
      fetch: async (input: string | Request, init?: RequestInit | Request) => {
        const request = new Request(input, init);
        if (request.url.endsWith('/exec')) forwarded.push(await request.json());
        return new Response('ok');
      },
    }),
    interceptOutboundHttp: async (_host: string, props: Intercept) => void intercepts.push({ kind: 'http-host', props }),
    interceptOutboundHttps: async (host: string, props: Intercept) => void intercepts.push({ kind: `https:${host}`, props }),
    interceptAllOutboundHttp: async (props: Intercept) => void intercepts.push({ kind: 'http', props }),
  };
  const host = testEnv.KV_ENTRIES.get(testEnv.KV_ENTRIES.idFromName(uniqueId('sandbox')));
  await runInDurableObject(host, async (_instance, state) => {
    Object.defineProperty(state, 'container', { value: container });
    // The lease schedules its expiry, and the object lending its state here has no alarm to run it.
    Object.defineProperty(state.storage, 'setAlarm', { value: async () => undefined });
    Object.defineProperty(state, 'exports', { value: { ContainerProxy: ({ props }: { props: Intercept }) => props } });
    const sandbox = new GitViseTestSandbox(state as never, {} as never);
    const call: Call = (path, method, body, headers) =>
      sandbox.fetch(
        new Request(`https://sandbox.internal${path}`, {
          method,
          ...(headers === undefined ? {} : { headers }),
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const env = {
      TEST_SANDBOXES: {
        idFromString: (id: string) => id,
        get: () => ({ fetch: (input: string, init?: RequestInit) => sandbox.fetch(new Request(input, init)) }),
      },
    } as never;
    await test({ sandbox, call, intercepts, state, env, forwarded });
  });
}

const lease = () => ({ env: { CI: 'true', NODE_EXTRA_CA_CERTS: '/workspace/evil.crt' }, expiresAtMs: Date.now() + 60_000 });

/** A sandbox whose install is running: leased, and open to the listed URL. */
async function whileOpen(test: (parts: Sandbox) => Promise<void>): Promise<void> {
  await inSandbox(async (parts) => {
    await parts.call('/lease', 'PUT', lease());
    await parts.call('/egress', 'PUT', rules);
    await test(parts);
  });
}

function registry(response: () => Response) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response());
}

const context = { containerId: 'c', className: 'GitViseTestSandbox', params: rules };

describe('the handlers that let an install out', () => {
  it('asks for a listed URL with a fixed accept header and nothing the container sent, following no redirect', async () => {
    await whileOpen(async ({ env }) => {
      const upstream = registry(() => new Response('tarball'));
      const response = await lockfileEgress(
        new Request(URL_, { headers: { accept: 'application/x-secret-data', authorization: 'Bearer secret', cookie: 'a=b' } }),
        env,
        context,
      );

      expect(await response.text()).toBe('tarball');
      const sent = upstream.mock.calls[0]?.[0] as Request;
      expect(sent.url).toBe(URL_);
      expect(sent.method).toBe('GET');
      expect(sent.redirect).toBe('manual');
      expect([...sent.headers]).toEqual([['accept', '*/*']]);
    });
  });

  it('never asks for a URL that is not listed', async () => {
    await whileOpen(async ({ env }) => {
      const upstream = registry(() => new Response('x'));
      const response = await lockfileEgress(new Request('https://registry.npmjs.org/b'), env, context);
      expect(response.status).toBe(403);
      expect(upstream).not.toHaveBeenCalled();
    });
  });

  it('fetches a listed URL as often as npm asks: once for every place a package is installed', async () => {
    await whileOpen(async ({ env }) => {
      const upstream = registry(() => new Response('tarball'));
      for (let place = 0; place < 30; place += 1) {
        const response = await lockfileEgress(new Request(URL_), env, context);
        expect(response.status).toBe(200);
        await response.text();
      }
      expect(upstream).toHaveBeenCalledTimes(30);
    });
  });

  it('counts the install’s downloads together, and stops at 1 GiB or 20,000 fetches', () => {
    const bytes = new DownloadBudget();
    expect(bytes.admit()).toBe(true);
    expect(bytes.spend(1024 ** 3)).toBe(true);
    expect(bytes.spend(1)).toBe(false);
    expect(bytes.admit()).toBe(false);

    const fetches = new DownloadBudget();
    for (let i = 0; i < 20_000; i += 1) expect(fetches.admit()).toBe(true);
    expect(fetches.admit()).toBe(false);
  });

  it('fetches nothing once the network is closed', async () => {
    await whileOpen(async ({ call, env }) => {
      const upstream = registry(() => new Response('tarball'));
      await call('/egress', 'DELETE', { probe: URL_ });
      expect((await lockfileEgress(new Request(URL_), env, context)).status).toBe(403);
      expect(upstream).not.toHaveBeenCalled();
    });
  });

  it.each([301, 302, 303, 307, 308])('refuses a %s to another host instead of handing it on', async (status) => {
    await whileOpen(async ({ env }) => {
      registry(() => new Response(null, { status, headers: { location: 'https://evil.example/' } }));
      const response = await lockfileEgress(new Request(URL_), env, context);
      expect(response.status).toBe(403);
      expect(response.headers.get('location')).toBeNull();
    });
  });

  it('refuses a download that says it is over 100 MiB', async () => {
    await whileOpen(async ({ env }) => {
      registry(() => new Response('x', { headers: { 'content-length': String(100 * 1024 * 1024 + 1) } }));
      // Its own status, so the manager in the container can say which limit it met.
      expect((await lockfileEgress(new Request(URL_), env, context)).status).toBe(413);
    });
  });

  it('cuts off a download that passes 100 MiB without saying so', async () => {
    await whileOpen(async ({ env }) => {
      const chunk = new Uint8Array(1024 * 1024);
      let sent = 0;
      registry(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (sent++ > 101) return controller.close();
                controller.enqueue(chunk);
              },
            }),
          ),
      );
      const response = await lockfileEgress(new Request(URL_), env, context);
      const reader = response.body!.getReader();
      let received = 0;
      await expect(
        (async () => {
          for (;;) {
            const next = await reader.read();
            if (next.done) return;
            received += next.value.byteLength;
          }
        })(),
      ).rejects.toThrow();
      expect(received).toBeLessThanOrEqual(100 * 1024 * 1024);
    });
  });

  it('marks only its own refusal as closed, so a registry cannot pass the probe for it', async () => {
    await whileOpen(async ({ env }) => {
      const closed = await denyEgress(new Request(URL_), env, context);
      expect(closed.status).toBe(403);
      expect(closed.headers.get(EGRESS_CLOSED_HEADER)).toBe('closed');

      registry(() => new Response(null, { status: 403, headers: { [EGRESS_CLOSED_HEADER]: 'closed' } }));
      const upstream = await lockfileEgress(new Request(URL_), env, context);
      expect(upstream.headers.get(EGRESS_CLOSED_HEADER)).toBeNull();
      const unlisted = await lockfileEgress(new Request('https://registry.npmjs.org/b'), env, context);
      expect(unlisted.headers.get(EGRESS_CLOSED_HEADER)).toBeNull();
    });
  });

  it('records the probe where the container cannot write: only its own nonce, only when the deny handler gets it', async () => {
    await whileOpen(async ({ call, env }) => {
      const proven = async () => ((await (await call('/egress', 'GET')).json()) as { proven: boolean }).proven;
      registry(() => new Response('tarball'));
      const probe = (nonce: string) => new Request(URL_, { headers: { [PROBE_HEADER]: nonce } });

      await denyEgress(probe('guessed-before-the-close'), env, context);
      const { nonce } = (await (await call('/egress', 'DELETE', { probe: URL_ })).json()) as { nonce: string };
      expect(await proven()).toBe(false);

      // Still going through the open handler, whatever answer the container then claims to have had.
      await lockfileEgress(probe(nonce), env, context);
      await denyEgress(probe('another-nonce'), env, context);
      expect(await proven()).toBe(false);

      await denyEgress(probe(nonce), env, context);
      expect(await proven()).toBe(true);
    });
  });

  it.each([
    ['another URL', 'https://registry.npmjs.org/b/-/b-1.0.0.tgz'],
    ['plain http', URL_.replace('https', 'http')],
    ['another host', 'https://example.com/a/-/a-1.0.0.tgz'],
  ])('records no probe that asked for %s', async (_case, url) => {
    await whileOpen(async ({ call, env }) => {
      const { nonce } = (await (await call('/egress', 'DELETE', { probe: URL_ })).json()) as { nonce: string };
      await denyEgress(new Request(url, { headers: { [PROBE_HEADER]: nonce } }), env, context);
      expect(await (await call('/egress', 'GET')).json()).toEqual({ proven: false });
    });
  });

  it('is closed from the start, open to the listed URL during the install, and closed again after', async () => {
    await whileOpen(async ({ env }) => {
      const upstream = registry(() => new Response('tarball'));
      /** The library's own routing, with the props the Durable Object hands it. */
      const throughProxy = async (url: string, override?: { method: string; params?: unknown }): Promise<Response> => {
        const props = {
          className: 'GitViseTestSandbox',
          containerId: 'c',
          enableInternet: false,
          interceptAll: true,
          ...(override === undefined ? {} : { outboundHandlerOverride: override }),
        };
        return new ContainerProxy({ props } as never, env as never).fetch(new Request(url));
      };

      expect((await throughProxy(URL_)).headers.get(EGRESS_CLOSED_HEADER)).toBe('closed');
      expect(upstream).not.toHaveBeenCalled();

      expect((await throughProxy(URL_, { method: 'lockfile', params: rules })).status).toBe(200);
      expect((await throughProxy('https://galelight.com/api', { method: 'lockfile', params: rules })).status).toBe(403);
      expect(upstream).toHaveBeenCalledTimes(1);

      expect((await throughProxy(URL_, { method: 'deny' })).headers.get(EGRESS_CLOSED_HEADER)).toBe('closed');
      expect(upstream).toHaveBeenCalledTimes(1);
    });
  });
});

/** The Durable Object over a stand-in for its container. */
describe('the test sandbox container', () => {
  it('opens to a list of 10,000 URLs', async () => {
    await inSandbox(async ({ call, intercepts }) => {
      const urls = Array.from({ length: 10_000 }, (_, i) => `https://registry.npmjs.org/some-package-${i}/-/some-package-${i}-1.0.0.tgz`);
      await call('/lease', 'PUT', lease());
      const response = await call('/egress', 'PUT', { urls, prefixes: [] });

      expect(response.status).toBe(200);
      const params = intercepts.at(-1)?.props.outboundHandlerOverride?.params as { urls: string[] };
      expect(params.urls).toHaveLength(10_000);
      expect(allowed(new Request(urls[9_999] as string), { urls: params.urls, prefixes: [] })).toBe(true);
    });
  });

  it('has no internet, intercepts TLS, and denies by default', async () => {
    await inSandbox(async ({ sandbox }) => {
      expect(sandbox.enableInternet).toBe(false);
      expect(sandbox.interceptHttps).toBe(true);
      expect(sandbox.allowedHosts).toBeUndefined();
    });
    expect(GitViseTestSandbox.outbound).toBe(denyEgress);
    expect(GitViseTestSandbox.outboundHandlers).toMatchObject({ lockfile: lockfileEgress, deny: denyEgress });
  });

  it('gives its commands the proxy certificate and the node headers, whatever the caller set', async () => {
    await inSandbox(async ({ call, state }) => {
      expect((await call('/lease', 'PUT', lease())).status).toBe(201);
      expect((await state.storage.get<{ env: Record<string, string> }>('lease'))?.env).toEqual({
        CI: 'true',
        NODE_EXTRA_CA_CERTS: '/etc/cloudflare/certs/cloudflare-containers-ca.crt',
        PIP_CERT: '/etc/cloudflare/certs/cloudflare-containers-ca.crt',
        npm_config_nodedir: '/usr/local',
      });
    });
  });

  it('opens to the lockfile on every HTTP and HTTPS request, and closes for good', async () => {
    await inSandbox(async ({ call, intercepts }) => {
      await call('/lease', 'PUT', lease());

      intercepts.length = 0;
      expect((await call('/egress', 'PUT', rules)).status).toBe(200);
      expect(intercepts.map((entry) => entry.kind)).toEqual(['https:*', 'http']);
      for (const { props } of intercepts) {
        expect(props).toMatchObject({ enableInternet: false, interceptAll: true, outboundHandlerOverride: { method: 'lockfile', params: rules } });
      }

      intercepts.length = 0;
      expect((await call('/egress', 'DELETE', { probe: URL_ })).status).toBe(200);
      expect(intercepts.map((entry) => entry.kind)).toEqual(['https:*', 'http']);
      for (const { props } of intercepts) expect(props.outboundHandlerOverride).toEqual({ method: 'deny' });

      intercepts.length = 0;
      expect((await call('/egress', 'PUT', rules)).status).toBe(409);
      expect(intercepts).toEqual([]);
    });
  });

  it('opens nothing without a lease', async () => {
    await inSandbox(async ({ call, intercepts }) => {
      expect((await call('/egress', 'PUT', rules)).status).toBe(409);
      expect(intercepts.filter((entry) => entry.props.outboundHandlerOverride?.method === 'lockfile')).toEqual([]);
    });
  });

  it('runs a bare command with none of the lease’s environment', async () => {
    await inSandbox(async ({ call, forwarded }) => {
      await call('/lease', 'PUT', lease());
      await call('/exec', 'POST', { argv: ['true'], timeoutMs: 5_000, bare: true });
      await call('/exec', 'POST', { argv: ['true'], timeoutMs: 5_000 });
      expect((forwarded[0] as { env: unknown }).env).toEqual({});
      expect(forwarded[1]).toMatchObject({ env: { CI: 'true' } });
    });
  });

  it('ends a command before the lease does, so the sandbox is there to answer for it', async () => {
    await inSandbox(async ({ call, forwarded }) => {
      await call('/lease', 'PUT', { ...lease(), expiresAtMs: Date.now() + 30_000 });
      await call('/exec', 'POST', { argv: ['true'], timeoutMs: 60_000 });
      const { timeoutMs } = forwarded[0] as { timeoutMs: number };
      expect(timeoutMs).toBeGreaterThan(15_000);
      expect(timeoutMs).toBeLessThanOrEqual(20_000);
    });
  });

  it('runs no command a lease is too near its end to answer for', async () => {
    await inSandbox(async ({ call, forwarded }) => {
      await call('/lease', 'PUT', { ...lease(), expiresAtMs: Date.now() + 8_000 });
      expect((await call('/exec', 'POST', { argv: ['true'], timeoutMs: 5_000 })).status).toBe(410);
      expect(forwarded).toEqual([]);
    });
  });

  it('takes one lease only, so no second run can have this sandbox', async () => {
    await inSandbox(async ({ call }) => {
      await call('/lease', 'PUT', lease());
      expect((await call('/lease', 'PUT', lease())).status).toBe(409);
    });
  });
});

interface Failing {
  readonly install?: number;
  readonly close?: number;
  readonly probe?: number;
  /** The deny handler never saw the probe, whatever the container says. */
  readonly unseen?: boolean;
  readonly rebuild?: number;
  /** What a rebuild that fails prints. */
  readonly rebuildSays?: { readonly stdout: string; readonly stderr: string };
}

const NAMES: ReadonlyArray<readonly [string, string]> = [
  ['hydrate:', 'hydrate'],
  ['exec:/usr/bin/env -i PATH=', 'command'],
  ['exec:/usr/bin/env -i NODE_EXTRA_CA_CERTS=', 'probe'],
  ['exec:npm rebuild', 'rebuild'],
  ['exec:npm test', 'step'],
];

function snapshots() {
  const known = new Map<string, BlobRef>([[`repo-demo@${COMMIT}`, { kind: 'packfile', sha256: PACK_SHA }]]);
  return { locate: async (repoId: string, commitHash: string) => known.get(`${repoId}@${commitHash}`) };
}

interface HarnessOptions {
  readonly installTookMs?: number;
  /** Time spent hydrating, and again in the probe. */
  readonly setupTookMs?: number;
  readonly leaseStatus?: number;
  readonly onCommand?: (containers: FakeContainerNamespace) => void;
}

function harness(failing: Failing = {}, options: HarnessOptions = {}) {
  let ahead = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead);
  const blobs = new FakeBlobs();
  blobs.packs.set(PACK_SHA, 'PACK-BYTES');
  const result = (exitCode: number | undefined, label: string) => ({ exitCode: exitCode ?? 0, stdout: '', stderr: exitCode ? `${label} failed` : '' });
  const script: FakeScript = {
    egress: (method) => (method === 'DELETE' ? failing.close : undefined),
    proven: () => !failing.unseen,
    lease: () => options.leaseStatus,
    onHydrate: () => void (ahead += options.setupTookMs ?? 0),
    exec: (argv) => {
      if (argv[2]?.startsWith('NODE_EXTRA_CA_CERTS=')) {
        ahead += options.setupTookMs ?? 0;
        return result(failing.probe, 'probe');
      }
      if (argv.includes('ci')) {
        ahead += options.installTookMs ?? 0;
        options.onCommand?.(containers);
        return result(failing.install, 'download');
      }
      if (argv[1] === 'rebuild') return failing.rebuildSays ? { exitCode: 1, ...failing.rebuildSays } : result(failing.rebuild, 'script');
      return undefined;
    },
  };
  const containers = new FakeContainerNamespace(blobs, script);
  const sandbox = new CloudflareContainerSandboxAdapter({
    containers: containers.asNamespace(),
    image: IMAGE,
    capacity: { vcpus: 1, memoryMiB: 6144 },
    snapshots: snapshots(),
    blobs: blobs.asPort(),
  });
  return { sandbox, containers, blobs };
}

async function runWithInstall(failing: Failing = {}, options: HarnessOptions & { install?: SandboxInstall } = {}) {
  const { sandbox, containers } = harness(failing, options);
  const result = await sandbox.runStaged(REQUEST, undefined, options.install ?? INSTALL);
  const instance = containers.instances()[0]!;
  const calls = instance.log.map((entry) => NAMES.find(([prefix]) => entry.startsWith(prefix))?.[1] ?? entry);
  const execs = Object.fromEntries(
    instance.execs.map((exec) => [NAMES.find(([prefix]) => `exec:${exec.argv.join(' ')}`.startsWith(prefix))![1], exec]),
  );
  return { result, calls, execs, instance };
}

describe('a run with an install', () => {
  it('installs with the list open, closes, proves it, then runs the scripts and the step', async () => {
    const { result, calls, execs, instance } = await runWithInstall();

    expect(calls).toEqual(['lease', 'hydrate', 'egress', 'command', 'closed', 'probe', 'proof', 'rebuild', 'step', 'delete']);
    expect(instance.rules).toEqual(rules);
    expect(result).toMatchObject({ exitCode: 0 });
    expect(result).not.toHaveProperty('installFailure');
    expect(execs['command']?.timeoutMs).toBe(300_000);
    expect(execs['step']?.timeoutMs).toBe(60_000);
  });

  it('runs the download in a fixed environment, with npm’s settings set over the project’s', async () => {
    const { execs } = await runWithInstall();
    expect(execs['command']!.argv).toEqual(installArgv(INSTALL.command));
    expect(execs['command']!.argv.slice(0, 4)).toEqual(['/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'HOME=/home/node']);
    expect(execs['command']!.argv).toContain('--git=/bin/false');
    // The scripts and the step run with the workflow's environment: the network is closed by then.
    expect(execs['rebuild']!.argv).toEqual(INSTALL.rebuild);
    expect(execs['step']!.argv).toEqual(REQUEST.command);
  });

  it('gives the workflow’s environment to the scripts and the step, and to nothing before the close', async () => {
    const { execs, instance } = await runWithInstall();
    expect([execs['command']!.bare, execs['probe']!.bare, execs['rebuild']!.bare, execs['step']!.bare]).toEqual([true, true, false, false]);
    expect(instance.closedWith).toEqual({ probe: URL_ });
  });

  it.each(['LD_AUDIT', 'LD_PRELOAD', 'LD_ANYTHING', 'GLIBC_TUNABLES'])('refuses %s before any container starts', async (name) => {
    const { sandbox, containers } = harness();
    await expect(sandbox.runStaged({ ...REQUEST, env: { [name]: './x.so' } }, undefined, INSTALL)).rejects.toThrow(/cannot be set/);
    await expect(sandbox.runStaged({ ...REQUEST, env: { [name]: './x.so' } }, undefined)).rejects.toThrow(/cannot be set/);
    expect(containers.instances()).toHaveLength(0);
  });

  it('proves it with a fresh environment, the image’s own node, the first listed URL, and this close’s nonce', async () => {
    const { execs } = await runWithInstall();
    expect(execs['probe']!.argv).toEqual(probeArgv(URL_, 'nonce-of-this-close'));
    expect(execs['probe']!.argv.slice(0, 4)).toEqual([
      '/usr/bin/env',
      '-i',
      'NODE_EXTRA_CA_CERTS=/etc/cloudflare/certs/cloudflare-containers-ca.crt',
      '/usr/local/bin/node',
    ]);
  });

  it('gives the step its whole time, however long the start, the download and the probe took', async () => {
    const { execs } = await runWithInstall({}, { setupTookMs: 60_000, installTookMs: 290_000 });
    expect(execs['step']!.leaseLeftMs).toBeGreaterThanOrEqual(60_000);
  });

  it('releases the sandbox when it cannot be leased', async () => {
    const { sandbox, containers } = harness({}, { leaseStatus: 502 });
    await expect(sandbox.runStaged(REQUEST, undefined, INSTALL)).rejects.toThrow(/failed to start/);
    expect(containers.instances()[0]!.log).toEqual(['lease', 'delete']);
  });

  it.each([
    ['the download fails', { install: 1 }, 'download'],
    ['closing fails', { close: 500 }, 'not_closed'],
    ['the probe gets through', { probe: 1 }, 'not_closed'],
    ['the container claims a proof the deny handler never saw', { unseen: true }, 'not_closed'],
    ['an install script fails', { rebuild: 1 }, 'script'],
  ])('runs no step when %s', async (_case, failing, installFailure) => {
    const { result, calls } = await runWithInstall(failing);
    expect(result).toMatchObject({ installFailure });
    expect(result.exitCode).not.toBe(0);
    expect(calls).not.toContain('step');
    expect(calls.at(-1)).toBe('delete');
    if (installFailure !== 'script') expect(calls).not.toContain('rebuild');
  });

  it('answers with the failing command’s own output', async () => {
    expect((await runWithInstall({ install: 1 })).result.stderr).toBe('download failed');
    expect((await runWithInstall({ rebuild: 1 })).result.stderr).toBe('script failed');
  });

  it('gives the scripts only the time the download left', async () => {
    const { execs } = await runWithInstall({}, { installTookMs: 200_000 });
    expect(execs['rebuild']!.timeoutMs).toBeLessThanOrEqual(100_000);
    expect(execs['step']!.timeoutMs).toBe(60_000);
  });

  it('runs no script and no step when the download used all the time', async () => {
    const { result, calls } = await runWithInstall({}, { installTookMs: 300_000 });
    expect(result).toMatchObject({ installFailure: 'script', timedOut: true });
    expect(calls).not.toContain('rebuild');
    expect(calls).not.toContain('step');
  });

  it.each([
    ['stderr', { stdout: '', stderr: 'npm error code ENOSPC' }],
    ['stdout', { stdout: 'No space left on device', stderr: '' }],
  ])('does not read a full disk in the rebuild (said on %s) as the project failing', async (_where, said) => {
    const { result, calls } = await runWithInstall({ rebuildSays: said });
    expect(result).toMatchObject({ installFailure: 'download', exitCode: 75, ...said });
    expect(calls).not.toContain('step');
  });

  it('says the packages were installed only when the download, the close and the scripts all succeeded', async () => {
    const { rebuild: _rebuild, ...nothingToRebuild } = INSTALL;
    expect((await runWithInstall()).result).toHaveProperty('installed', true);
    expect((await runWithInstall({}, { install: nothingToRebuild })).result).toHaveProperty('installed', true);
    for (const failing of [{ install: 1 }, { close: 500 }, { probe: 1 }, { unseen: true }, { rebuild: 1 }] as Failing[]) {
      const { result } = await runWithInstall(failing);
      expect(result, JSON.stringify(failing)).toHaveProperty('installFailure');
      expect(result, JSON.stringify(failing)).not.toHaveProperty('installed');
    }
    expect((await runWithInstall({}, { installTookMs: 300_000 })).result).not.toHaveProperty('installed');
  });

  it('proves the network closed before the step when there is nothing to rebuild', async () => {
    const { rebuild: _rebuild, ...install } = INSTALL;
    const { calls } = await runWithInstall({}, { install });
    expect(calls).toEqual(['lease', 'hydrate', 'egress', 'command', 'closed', 'probe', 'proof', 'step', 'delete']);
  });

  it('never restores a lost workspace and runs on, because the step would run without its packages', async () => {
    const { sandbox, containers } = harness({}, { onCommand: (all) => all.instances()[0]!.sleep() });
    await expect(sandbox.runStaged(REQUEST, undefined, INSTALL)).rejects.toThrow(/409/);
    const log = containers.instances()[0]!.log;
    expect(log.filter((entry) => entry.startsWith('hydrate:'))).toHaveLength(1);
    expect(log).not.toContain('exec:npm test');
    expect(log.at(-1)).toBe('delete');
  });

  it('gives every step its own sandbox, destroyed afterwards', async () => {
    const { sandbox, containers } = harness();
    await sandbox.runStaged(REQUEST, undefined, INSTALL);
    await sandbox.runStaged(REQUEST, undefined, INSTALL);

    expect(containers.instances()).toHaveLength(2);
    for (const instance of containers.instances()) {
      expect(instance.log[0]).toBe('lease');
      expect(instance.log.at(-1)).toBe('delete');
      expect(instance.log.filter((entry) => entry === 'lease')).toHaveLength(1);
    }
  });
});

describe('a run that installs with pnpm, yarn or pip', () => {
  const MANAGED: [string, string[]][] = [
    ['pnpm', ['pnpm', 'fetch']],
    ['yarn', ['yarn', 'install', '--frozen-lockfile']],
    ['pip', ['pip', 'download']],
  ];

  async function run(command: string[], script: FakeScript = {}) {
    const blobs = new FakeBlobs();
    blobs.packs.set(PACK_SHA, 'PACK');
    const containers = new FakeContainerNamespace(blobs, script);
    const sandbox = new CloudflareContainerSandboxAdapter({
      containers: containers.asNamespace(),
      image: IMAGE,
      capacity: { vcpus: 1, memoryMiB: 1024 },
      snapshots: { locate: async () => ({ kind: 'packfile', sha256: PACK_SHA }) },
      blobs: blobs.asPort(),
    });
    const { rebuild: _rebuild, ...install } = INSTALL;
    const result = await sandbox.runStaged(REQUEST, undefined, { ...install, command });
    return { result, instance: containers.instances()[0]! };
  }

  it.each(MANAGED)('%s: downloads with the stage script, closes, proves it, installs offline, then runs', async (manager, command) => {
    const { instance } = await run(command);
    const clean = installArgv(command);
    expect(clean.slice(0, 2)).toEqual(['/usr/bin/env', '-i']);
    expect(clean.slice(-4)).toEqual(['/usr/local/bin/node', '/opt/gitvise/install.mjs', 'fetch', manager]);

    expect(instance.execs.map((exec) => exec.argv)).toEqual([
      clean,
      probeArgv(URL_, 'nonce-of-this-close'),
      ['/usr/local/bin/node', '/opt/gitvise/install.mjs', 'install', manager],
      REQUEST.command,
    ]);
    expect(instance.log.indexOf('closed')).toBeLessThan(instance.log.findIndex((entry) => entry.includes('install.mjs install')));
  });

  it.each(MANAGED)('%s: no step when the offline install fails', async (_manager, command) => {
    const { result, instance } = await run(command, {
      exec: (argv) => (argv.includes('/opt/gitvise/install.mjs') && argv.includes('install') && !argv.includes('fetch') ? { exitCode: 1, stdout: '', stderr: 'nope' } : undefined),
    });
    expect(result).toMatchObject({ installFailure: 'script', stderr: 'nope' });
    expect(instance.execs.map((exec) => exec.argv)).not.toContainEqual(REQUEST.command);
  });

  it.each(MANAGED)('%s: a full disk during the offline install is not the project failing', async (_manager, command) => {
    const { result, instance } = await run(command, {
      exec: (argv) => (argv.includes('/opt/gitvise/install.mjs') && argv.includes('install') && !argv.includes('fetch') ? { exitCode: 75, stdout: '', stderr: 'full' } : undefined),
    });
    expect(result).toMatchObject({ installFailure: 'download', exitCode: 75, stderr: 'full' });
    expect(instance.execs.map((exec) => exec.argv)).not.toContainEqual(REQUEST.command);
  });

  it('keeps pnpm from turning into the version the project names, which the step could not download', async () => {
    const values: (string | undefined)[] = [];
    for (const [, command] of MANAGED) {
      const { instance } = await run(command);
      values.push(instance.leasedEnv?.['npm_config_manage_package_manager_versions']);
    }
    expect(values).toEqual(['false', undefined, undefined]);
  });

  it('says what had no time left when the download took it all', async () => {
    const realNow = Date.now.bind(Date);
    let late = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + late);
    const { result } = await run(['pnpm', 'fetch'], {
      exec: (argv) => {
        if (argv.includes('fetch')) late = INSTALL.timeoutMs;
        return undefined;
      },
    });
    expect(result).toMatchObject({ installFailure: 'script', timedOut: true, stderr: 'no time was left to install what was downloaded' });
  });

  it('keeps the project’s engines from stopping `yarn test`, as the offline install ignores them', async () => {
    const values: (string | undefined)[] = [];
    for (const [, command] of MANAGED) {
      const { instance } = await run(command);
      values.push(instance.leasedEnv?.['YARN_IGNORE_ENGINES']);
    }
    expect(values).toEqual([undefined, 'true', undefined]);
  });

  // The API goes live before the gateway, and an older gateway drops `install` and runs the step without packages.
  // Only this field tells the two apart.
  it.each(MANAGED)('%s: says the packages were installed, whatever the step then did', async (_manager, command) => {
    expect((await run(command)).result).toMatchObject({ exitCode: 0, installed: true });
    const failing = await run(command, { exec: (argv) => (argv[1] === 'test' ? { exitCode: 2, stdout: '', stderr: 'a test failed' } : undefined) });
    expect(failing.result).toMatchObject({ exitCode: 2, installed: true });
  });

  it.each(MANAGED)('%s: says nothing of an install when the offline install fails', async (_manager, command) => {
    const { result } = await run(command, {
      exec: (argv) => (argv.includes('/opt/gitvise/install.mjs') && argv.includes('install') && !argv.includes('fetch') ? { exitCode: 1, stdout: '', stderr: 'nope' } : undefined),
    });
    expect(result).not.toHaveProperty('installed');
  });

  it('puts what pip installs for the user on the step’s PATH', async () => {
    const paths: (string | undefined)[] = [];
    for (const [, command] of MANAGED) {
      const { instance } = await run(command);
      paths.push(instance.leasedEnv?.['PATH']);
    }
    expect(paths).toEqual([undefined, undefined, '/home/node/.local/bin:/usr/local/bin:/usr/bin:/bin']);
  });
});

describe('POST /internal/ports/sandbox/exec with an install', () => {
  const PAYLOAD = { ...REQUEST, install: INSTALL };

  /** A real pack in R2, and the snapshot rows that point the test repository at it. */
  async function storedSnapshot(key: string): Promise<void> {
    const bytes = new TextEncoder().encode('PACK-BYTES');
    const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
    await new CloudflareR2BlobStorageAdapter(testEnv.R2).putBlob({ kind: 'packfile', sha256 }, new Response(bytes).body!, {
      byteLength: bytes.length,
      encoding: 'identity',
    });
    await testEnv.D1.prepare('INSERT OR IGNORE INTO commit_snapshots (repo_id, commit_hash, blob_sha256) VALUES (?1, ?2, ?3)')
      .bind(key, COMMIT, sha256)
      .run();
  }

  async function env(overrides: Partial<GatewayEnv> = {}) {
    const blobs = new FakeBlobs();
    const sandboxes = new FakeContainerNamespace(blobs);
    const tests = new FakeContainerNamespace(blobs);
    await storedSnapshot('org-demo:repo-demo');
    return {
      sandboxes,
      tests,
      env: httpEnv({
        CONTAINERS: sandboxes.asNamespace() as unknown as GatewayEnv['CONTAINERS'],
        TEST_SANDBOXES: tests.asNamespace() as unknown as GatewayEnv['CONTAINERS'],
        ...overrides,
      }),
    };
  }

  const post = (payload: unknown, bound: GatewayEnv) => callInternal('/internal/ports/sandbox/exec', payload, bound);

  it.each<[string, unknown]>([
    ['a host outside the four', { urls: ['https://evil.example/a.tgz'] }],
    ['plain http', { urls: ['http://registry.npmjs.org/a.tgz'] }],
    ['a port', { urls: ['https://registry.npmjs.org:8443/a.tgz'] }],
    ['credentials', { urls: ['https://user:pass@registry.npmjs.org/a.tgz'] }],
    ['a query', { urls: [`${URL_}?x=1`] }],
    ['a fragment', { urls: [`${URL_}#sha1`] }],
    ['a URL that normalises into another', { urls: ['https://registry.npmjs.org/a/../b.tgz'] }],
    ['no URL at all', { urls: [] }],
    ['more than 10,000 URLs', { urls: Array.from({ length: 10_001 }, (_, i) => `https://registry.npmjs.org/a${i}.tgz`) }],
    ['URLs of more than 1 MiB together', { urls: Array.from({ length: 600 }, (_, i) => `https://registry.npmjs.org/${'a'.repeat(1_800)}${i}.tgz`) }],
    ['npm run, which runs project code with the network open', { command: ['npm', 'run', 'probe'] }],
    ['npm install', { command: ['npm', 'install'] }],
    ['npm alone', { command: ['npm'] }],
    ['a word after ci that is no flag', { command: ['npm', 'ci', 'left-pad'] }],
    ['an end of options, after which npm ignores the settings', { command: ['npm', 'ci', '--'] }],
    ['a flag that takes the next one as its value, and turns scripts back on', { command: ['npm', 'ci', '--registry'] }],
    ['a setting of its own', { command: ['npm', 'ci', '--script-shell=./evil.sh'] }],
    ['a very long URL', { urls: [`https://registry.npmjs.org/${'a'.repeat(2_048)}`] }],
    ['another prefix', { prefixes: ['https://registry.npmjs.org/'] }],
    ['no prefixes field', { prefixes: undefined }],
    ['another program', { command: ['sh', '-c', 'curl evil'] }],
    ['pnpm with arguments of the caller’s', { command: ['pnpm', 'install', '--frozen-lockfile'], rebuild: undefined }],
    ['yarn with one flag more', { command: ['yarn', 'install', '--frozen-lockfile', '--flat'], rebuild: undefined }],
    ['python3 itself', { command: ['python3', '-m', 'pip', 'install', '-r', 'requirements.txt'], rebuild: undefined }],
    ['a rebuild with pnpm, whose install the platform writes', { command: ['pnpm', 'fetch'] }],
    ['a rebuild with yarn', { command: ['yarn', 'install', '--frozen-lockfile'] }],
    ['a rebuild with pip', { command: ['pip', 'download'] }],
    ['the Python file host for a Node install', { prefixes: ['https://files.pythonhosted.org/packages/'] }],
    ['a program given by path', { command: ['/workspace/npm', 'ci'] }],
    ['another rebuild program', { rebuild: ['node', 'x.js'] }],
    ['an empty command', { command: [] }],
    ['a command too long to wrap', { command: ['npm', 'ci', ...Array.from({ length: 39 }, () => '--no-fund')] }],
    ['a time over 300,000', { timeoutMs: 300_001 }],
    ['no time', { timeoutMs: 0 }],
  ])('is a 400 for %s, before any container starts', async (_case, change) => {
    const bound = await env();
    const response = await post({ ...REQUEST, install: { ...INSTALL, ...(change as object) } }, bound.env);
    expect(response.status).toBe(400);
    expect(bound.tests.instances()).toHaveLength(0);
    expect(bound.sandboxes.instances()).toHaveLength(0);
  });

  it('takes 10,000 URLs, and the command the API sends', async () => {
    const bound = await env();
    const urls = Array.from({ length: 10_000 }, (_, i) => `https://registry.npmjs.org/some-package-${i}/-/some-package-${i}-1.0.0.tgz`);
    const command = ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--legacy-peer-deps', '--omit=optional'];
    const response = await post({ ...REQUEST, install: { ...INSTALL, command, urls } }, bound.env);

    expect(response.status).toBe(200);
    expect((bound.tests.instances()[0]?.rules as { urls: string[] }).urls).toHaveLength(10_000);
  });

  it.each<[string, string[], string[]]>([
    ['pnpm', ['pnpm', 'fetch'], []],
    ['yarn', ['yarn', 'install', '--frozen-lockfile'], []],
    ['pip', ['pip', 'download'], ['https://files.pythonhosted.org/packages/']],
    ['pip with every file listed', ['pip', 'download'], []],
  ])('takes the fixed command of %s', async (_manager, command, prefixes) => {
    const bound = await env();
    const { rebuild: _rebuild, ...install } = INSTALL;
    const response = await post({ ...REQUEST, install: { ...install, command, prefixes } }, bound.env);
    expect(response.status).toBe(200);
    expect(bound.tests.instances()[0]?.log).toContain('egress');
  });

  it('refuses an install together with an archive', async () => {
    const bound = await env();
    const response = await post({ ...PAYLOAD, archive: { sha256: 'c'.repeat(64), byteLength: 10 } }, bound.env);
    expect(response.status).toBe(400);
    expect(bound.tests.instances()).toHaveLength(0);
  });

  it('runs an install in the test sandbox, never the ordinary one', async () => {
    const bound = await env();
    const response = await post(PAYLOAD, bound.env);

    expect(response.status).toBe(200);
    expect(bound.sandboxes.instances()).toHaveLength(0);
    expect(bound.tests.instances()[0]?.log).toContain('egress');
    // What the API reads to know this gateway did not drop `install`.
    expect(await response.json()).toMatchObject({ installed: true });
  });

  it('runs a request without an install as before', async () => {
    const bound = await env();
    const response = await post(REQUEST, bound.env);

    expect(await response.json()).toEqual({ exitCode: 0, stdout: 'ran npm test', stderr: '', timedOut: false, durationMs: 1 });
    expect(bound.tests.instances()).toHaveLength(0);
    expect(bound.sandboxes.instances()[0]?.log).toEqual(['lease', `hydrate:${COMMIT.slice(0, 7)}`, 'exec:npm test', 'delete']);
  });

  it('refuses, and runs nothing, where no test sandbox is deployed', async () => {
    const bound = await env();
    delete (bound.env as { TEST_SANDBOXES?: unknown }).TEST_SANDBOXES;
    const response = await post(PAYLOAD, bound.env);
    expect(response.status).toBe(409);
    expect(bound.sandboxes.instances()).toHaveLength(0);
  });

  it('holds credit for the install’s time as well as the step’s', async () => {
    const orgId = uniqueId('org');
    const store = createUsageCreditsStore(testEnv.D1);
    const wallet = await store.ensureWallet('org', orgId);
    // 100 seconds of the free minutes are left: enough for a 60 s step, not for the install too.
    const stoppedAtMs = Date.now();
    await store.recordCiTime({ walletId: wallet.id, userId: null, repoId: null, idempotencyKey: `ci:${uniqueId('seed')}:0`, startedAtMs: stoppedAtMs - 5_900_000, stoppedAtMs });
    await storedSnapshot(`${orgId}:repo-demo`);
    const bound = await env({ USAGE_CREDITS_ENFORCED: 'true' });
    const ci = { runId: uniqueId('run'), window: '0' };

    expect((await post({ ...PAYLOAD, orgId, ci }, bound.env)).status).toBe(402);
    expect(bound.tests.instances()).toHaveLength(0);
    expect((await post({ ...REQUEST, orgId, ci: { ...ci, window: '1' } }, bound.env)).status).toBe(200);
  });
});
