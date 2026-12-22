import { describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { apiContainerEnv } from '../src/api-container';
import type { GatewayEnv } from '../src/env';
import { verifyInternalSignature } from '../src/internal/signature';
import {
  pullPreviewContainerName,
  pullPreviewJobOf,
  pullPreviewUrl,
  runPullRequestPreview,
  stopPullRequestPreview,
} from '../src/previews/pull-request-preview';
import { PreviewUnrecoverable } from '../src/previews/repository-preview';
import type { ApiJobMessage } from '../src/queues/api-job-message';
import { deliverApiJobs } from '../src/queues/api-jobs';
import { httpEnv, TEST_SECRETS, uniqueId } from './support/bindings';

const REPO = '7c9e4dd8-174a-473e-b6d8-56ed2e6ddef6';
const HEAD = 'a'.repeat(40);
const ORIGIN = 'https://previews.gitvise.test';
const START = '/internal/previews/pull/start';
const STATE = '/internal/previews/pull/state';
const ARCHIVE = '/internal/previews/archive';
const SHOTS = 'https://shots.gitvise.test';
const SHOTS_SECRET = 'screenshot-signing-secret-0123456789abcdef';

/** Every way the three settings can leave pull request previews off: none set, or any one of them missing or blank. */
const OFF: ReadonlyArray<readonly [string, PreviewSettings]> = [
  ['nothing is set', {}],
  ['only the preview origin is set', { PREVIEW_PUBLIC_ORIGIN: ORIGIN }],
  ['the screenshot secret is missing', { PREVIEW_PUBLIC_ORIGIN: ORIGIN, SCREENSHOT_WORKER_URL: SHOTS }],
  ['the screenshot Worker is missing', { PREVIEW_PUBLIC_ORIGIN: ORIGIN, SCREENSHOT_SIGNING_SECRET: SHOTS_SECRET }],
  ['the preview origin is missing', { SCREENSHOT_WORKER_URL: SHOTS, SCREENSHOT_SIGNING_SECRET: SHOTS_SECRET }],
  ['the preview origin is blank', { PREVIEW_PUBLIC_ORIGIN: '  ', SCREENSHOT_WORKER_URL: SHOTS, SCREENSHOT_SIGNING_SECRET: SHOTS_SECRET }],
  ['the preview origin is not an http address', { PREVIEW_PUBLIC_ORIGIN: 'ftp://previews.gitvise.test', SCREENSHOT_WORKER_URL: SHOTS, SCREENSHOT_SIGNING_SECRET: SHOTS_SECRET }],
];

interface ApiCall {
  readonly method: string;
  readonly path: string;
  readonly headers: Headers;
  readonly body: Uint8Array;
  readonly json: Record<string, unknown> | undefined;
}

interface SupervisorCall {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers: Headers;
  readonly body: string;
}

type PreviewSettings = Partial<Pick<GatewayEnv, 'PREVIEW_PUBLIC_ORIGIN' | 'SCREENSHOT_WORKER_URL' | 'SCREENSHOT_SIGNING_SECRET'>>;

type Begin = { run: false; reason: string } | { run: true; repoId: string; commitSha: string; workflowFilePath: string };

interface World {
  readonly env: GatewayEnv;
  readonly api: ApiCall[];
  readonly containers: Map<string, FakePreviewContainer>;
  container(pullRequestId: string): FakePreviewContainer;
}

class FakePreviewContainer {
  readonly calls: SupervisorCall[] = [];
  status: 'running' | 'healthy' | 'stopped' = 'stopped';
  started = 0;
  destroyed = 0;
  ready: () => Response = () => Response.json({ ready: true });
  app: (call: SupervisorCall) => Response = () => new Response('<h1>preview</h1>', { headers: { 'content-type': 'text/html' } });
  beforeReady: (() => void | Promise<void>) | undefined;

  async startAndWaitForPorts(): Promise<void> {
    this.started += 1;
    this.status = 'running';
  }

  async getState(): Promise<{ status: string; lastChange: number }> {
    return { status: this.status, lastChange: 0 };
  }

  async destroy(): Promise<void> {
    this.destroyed += 1;
    this.status = 'stopped';
  }

  async containerFetch(request: Request, port: number): Promise<Response> {
    const url = new URL(request.url);
    const call = {
      port,
      method: request.method,
      path: `${url.pathname}${url.search}`,
      headers: request.headers,
      body: request.body === null ? '' : await request.text(),
    };
    this.calls.push(call);
    if (port === 3000) return this.app(call);
    if (url.pathname === '/ready') {
      await this.beforeReady?.();
      return this.ready();
    }
    return Response.json({ ok: true });
  }

  /** The supervisor's control calls, in order, without the readiness polls. */
  control(): string[] {
    return this.calls.filter((call) => call.port === 8080 && call.path !== '/ready').map((call) => `${call.method} ${call.path}`);
  }
}

function world(options: {
  begin?: Begin | (() => Response);
  state?: (report: Record<string, unknown>) => Record<string, unknown>;
  /** The three settings that turn pull request previews on. Left out, all three are set. */
  settings?: PreviewSettings;
} = {}): World {
  const api: ApiCall[] = [];
  const containers = new Map<string, FakePreviewContainer>();
  const container = (name: string): FakePreviewContainer => {
    let found = containers.get(name);
    if (found === undefined) {
      found = new FakePreviewContainer();
      containers.set(name, found);
    }
    return found;
  };
  const begin = options.begin ?? { run: true, repoId: REPO, commitSha: HEAD, workflowFilePath: '.gitvise/workflows.yml' };
  const apiContainer = {
    getByName: () => ({
      fetch: async (request: Request): Promise<Response> => {
        const url = new URL(request.url);
        const body = new Uint8Array(await request.arrayBuffer());
        const text = new TextDecoder().decode(body);
        const json = text === '' ? undefined : (JSON.parse(text) as Record<string, unknown>);
        api.push({ method: request.method, path: `${url.pathname}${url.search}`, headers: request.headers, body, json });
        if (url.pathname === START) return typeof begin === 'function' ? begin() : Response.json(begin);
        if (url.pathname === ARCHIVE) return new Response('tar-bytes', { headers: { 'content-type': 'application/x-tar' } });
        if (url.pathname === STATE) return Response.json(options.state?.(json ?? {}) ?? { stored: true });
        return new Response(null, { status: 404 });
      },
    }),
  };
  const env = httpEnv({
    GitViseApiContainer: apiContainer as unknown as GatewayEnv['GitViseApiContainer'],
    PREVIEW_CONTAINER: { getByName: container } as unknown as GatewayEnv['PREVIEW_CONTAINER'],
    ...(options.settings ?? { PREVIEW_PUBLIC_ORIGIN: ORIGIN, SCREENSHOT_WORKER_URL: SHOTS, SCREENSHOT_SIGNING_SECRET: SHOTS_SECRET }),
  });
  return { env, api, containers, container: (pullRequestId) => container(pullPreviewContainerName(pullRequestId)) };
}

const reports = (w: World) => w.api.filter((call) => call.path === STATE).map((call) => call.json);

describe('pullPreviewJobOf', () => {
  it('accepts a job that names a pull request, and refuses anything else', () => {
    const pullRequestId = crypto.randomUUID();
    expect(pullPreviewJobOf({ pullRequestId })).toEqual({ pullRequestId });
    expect(pullPreviewJobOf({ pullRequestId: 'not-a-uuid' })).toBeUndefined();
    expect(pullPreviewJobOf({})).toBeUndefined();
    expect(pullPreviewJobOf('job')).toBeUndefined();
  });
});

describe('runPullRequestPreview', () => {
  it('asks what to build, builds the head in the pull request’s own container, and reports ready with the link', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });

    expect(w.api.map((call) => `${call.method} ${call.path}`)).toEqual([
      `POST ${START}`,
      `GET ${ARCHIVE}?repoId=${REPO}&commit=${HEAD}`,
      `POST ${STATE}`,
    ]);
    expect(w.api[0]?.json).toEqual({ pullRequestId });
    const container = w.container(pullRequestId);
    expect(container.started).toBe(1);
    expect(container.control()).toEqual(['POST /workspace', 'POST /start']);
    const start = container.calls.find((call) => call.path === '/start');
    expect(JSON.parse(start?.body ?? '{}')).toEqual({ workflowFilePath: '.gitvise/workflows.yml', packageScripts: true });
    const url = await pullPreviewUrl(w.env, pullRequestId);
    expect(url).toMatch(new RegExp(`^${ORIGIN}/pr-preview/${pullRequestId}/[0-9a-f]{32}/$`));
    expect(reports(w)).toEqual([{ pullRequestId, commitSha: HEAD, phase: 'ready', url }]);
  });

  it('signs every call to apps/api with the gateway’s internal signature', async () => {
    const w = world();
    await runPullRequestPreview(w.env, { pullRequestId: crypto.randomUUID() });
    expect(w.api).toHaveLength(3);
    for (const call of w.api) {
      const verified = await verifyInternalSignature({
        secret: TEST_SECRETS.INTERNAL_GATEWAY_SECRET,
        method: call.method,
        pathAndQuery: call.path,
        headers: call.headers,
        body: call.body,
      });
      expect(verified, `${call.method} ${call.path}`).toBe(true);
    }
  });

  it('reports failed for the commit it built, and throws, when the app exits', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    w.container(pullRequestId).ready = () => Response.json({ ready: false, exitCode: 1, logs: 'npm ERR! missing script: start' }, { status: 500 });
    await expect(runPullRequestPreview(w.env, { pullRequestId })).rejects.toThrow(/exited/);
    expect(reports(w)).toEqual([{ pullRequestId, commitSha: HEAD, phase: 'failed' }]);
  });

  it('reports failed once, and does not ask for a retry, when the commit has nothing the supervisor can start', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    const container = w.container(pullRequestId);
    const original = container.containerFetch.bind(container);
    container.containerFetch = async (request, port) =>
      new URL(request.url).pathname === '/start' ? Response.json({ error: 'package.json has no start script' }, { status: 422 }) : original(request, port);
    // The same commit would fail the same way, so the job settles instead of running five times.
    await expect(runPullRequestPreview(w.env, { pullRequestId })).resolves.toBeUndefined();
    expect(reports(w)).toEqual([{ pullRequestId, commitSha: HEAD, phase: 'failed' }]);
  });

  it('starts no container when apps/api says there is nothing to run', async () => {
    for (const reason of ['nothing-to-run', 'no-head', 'limit']) {
      const w = world({ begin: { run: false, reason } });
      const pullRequestId = crypto.randomUUID();
      await runPullRequestPreview(w.env, { pullRequestId });
      expect(w.api).toHaveLength(1);
      const container = w.container(pullRequestId);
      expect([container.started, container.destroyed, container.calls.length]).toEqual([0, 0, 0]);
    }
  });

  it('removes the container, and builds nothing, when the pull request is already closed', async () => {
    const w = world({ begin: { run: false, reason: 'closed' } });
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });
    const container = w.container(pullRequestId);
    expect(container.destroyed).toBe(1);
    expect(container.started).toBe(0);
    expect(reports(w)).toEqual([]);
  });

  it('leaves the status to the newer build when apps/api says the commit is no longer the head', async () => {
    const w = world({ state: () => ({ stored: false, reason: 'stale' }) });
    const pullRequestId = crypto.randomUUID();
    await expect(runPullRequestPreview(w.env, { pullRequestId })).resolves.toBeUndefined();
    expect(reports(w)).toHaveLength(1);
    expect(w.container(pullRequestId).destroyed).toBe(0);
  });

  it('removes the container when the pull request closed while it was building', async () => {
    const w = world({ state: () => ({ stored: false, reason: 'closed' }) });
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });
    expect(w.container(pullRequestId).destroyed).toBe(1);
  });

  it('reports nothing for a build that a newer build of the same pull request has overtaken', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    const container = w.container(pullRequestId);
    let overtaken = false;
    container.beforeReady = async () => {
      if (overtaken) return;
      overtaken = true;
      // A second job for the same pull request begins while the first waits for its app.
      await runPullRequestPreview(w.env, { pullRequestId });
    };
    await runPullRequestPreview(w.env, { pullRequestId });
    // Only the newer build reported. The older one saw it had been overtaken and stayed silent.
    expect(reports(w)).toHaveLength(1);
  });

  it('is unrecoverable when apps/api does not know the pull request', async () => {
    const w = world({ begin: () => new Response(JSON.stringify({ message: 'Pull request not found' }), { status: 404 }) });
    await expect(runPullRequestPreview(w.env, { pullRequestId: crypto.randomUUID() })).rejects.toBeInstanceOf(PreviewUnrecoverable);
    expect(w.containers.size).toBe(0);
  });
});

describe('stopPullRequestPreview', () => {
  it('removes the pull request’s container and no other', async () => {
    const w = world();
    const closed = crypto.randomUUID();
    const open = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId: open });
    await runPullRequestPreview(w.env, { pullRequestId: closed });
    await stopPullRequestPreview(w.env, { pullRequestId: closed });
    expect(w.container(closed).destroyed).toBe(1);
    expect(w.container(open).destroyed).toBe(0);
  });
});

function message(body: ApiJobMessage, attempts = 1) {
  return { body, attempts, ack: vi.fn(), retry: vi.fn() };
}

describe('pull request preview jobs on the apps/api queue', () => {
  it('runs a start job in the gateway and never hands it to the container’s processors', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    const start = message({ queue: 'ci-jobs', jobName: 'pull-request-preview-start', jobId: uniqueId('pr-preview'), data: { pullRequestId }, maxAttempts: 5 });
    await deliverApiJobs({ messages: [start] } as unknown as MessageBatch<ApiJobMessage>, w.env);
    expect(start.ack).toHaveBeenCalledTimes(1);
    expect(w.api.some((call) => call.path === '/internal/queues/deliver')).toBe(false);
    expect(reports(w)).toHaveLength(1);
  });

  it('runs the stop job a closed or merged pull request queues', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    const stop = message({ queue: 'ci-jobs', jobName: 'preview-stop', jobId: uniqueId('pr-stop'), data: { pullRequestId }, maxAttempts: 5 });
    await deliverApiJobs({ messages: [stop] } as unknown as MessageBatch<ApiJobMessage>, w.env);
    expect(stop.ack).toHaveBeenCalledTimes(1);
    expect(w.container(pullRequestId).destroyed).toBe(1);
    expect(w.api).toEqual([]);
  });

  it('settles a start job whose data names no pull request, without retrying it', async () => {
    const w = world();
    const bad = message({ queue: 'ci-jobs', jobName: 'pull-request-preview-start', jobId: uniqueId('pr-bad'), data: { pullRequestId: 'nope' }, maxAttempts: 5 });
    await deliverApiJobs({ messages: [bad] } as unknown as MessageBatch<ApiJobMessage>, w.env);
    expect(bad.ack).toHaveBeenCalledTimes(1);
    expect(bad.retry).not.toHaveBeenCalled();
    expect(w.api).toEqual([]);
  });

  it('retries a start job whose build failed', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    w.container(pullRequestId).ready = () => Response.json({ ready: false, exitCode: 1 }, { status: 500 });
    const failing = message({ queue: 'ci-jobs', jobName: 'pull-request-preview-start', jobId: uniqueId('pr-fail'), data: { pullRequestId }, maxAttempts: 5 });
    await deliverApiJobs({ messages: [failing] } as unknown as MessageBatch<ApiJobMessage>, w.env);
    expect(failing.retry).toHaveBeenCalledTimes(1);
    expect(failing.ack).not.toHaveBeenCalled();
  });
});

describe('the preview address', () => {
  async function running(): Promise<{ w: World; pullRequestId: string; url: string }> {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });
    const url = await pullPreviewUrl(w.env, pullRequestId);
    if (url === undefined) throw new Error('no preview url');
    w.api.length = 0;
    return { w, pullRequestId, url };
  }

  it('serves the app at the link, with the link’s prefix taken off the path', async () => {
    const { w, pullRequestId, url } = await running();
    const response = await app.request(`${url}assets/app.js?v=2`, {}, w.env);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<h1>preview</h1>');
    const forwarded = w.container(pullRequestId).calls.filter((call) => call.port === 3000);
    expect(forwarded.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /assets/app.js?v=2']);
  });

  it('answers 404 for a link whose token is wrong, and for a pull request that was never given one', async () => {
    const { w, pullRequestId, url } = await running();
    const wrong = url.replace(/[0-9a-f]{32}\/$/, `${'0'.repeat(32)}/`);
    expect((await app.request(wrong, {}, w.env)).status).toBe(404);
    const other = crypto.randomUUID();
    expect((await app.request(url.replace(pullRequestId, other), {}, w.env)).status).toBe(404);
    expect(w.container(pullRequestId).calls.filter((call) => call.port === 3000)).toEqual([]);
    expect(w.containers.has(pullPreviewContainerName(other))).toBe(false);
  });

  it('answers 404 on any host other than the configured preview origin', async () => {
    const { w, pullRequestId, url } = await running();
    const elsewhere = url.replace(ORIGIN, 'https://api.gitvise.com');
    expect((await app.request(elsewhere, {}, w.env)).status).toBe(404);
    expect(w.container(pullRequestId).calls.filter((call) => call.port === 3000)).toEqual([]);
  });

  it('never sends the visitor’s cookies, credentials or gateway identity to the app', async () => {
    const { w, pullRequestId, url } = await running();
    await app.request(
      url,
      {
        headers: {
          cookie: 'gitvise_session=secret',
          authorization: 'Bearer gv_pat_secret',
          'x-gitvise-internal-signature': 'forged',
          'x-gitvise-user-id': 'usr-forged',
          accept: 'text/html',
        },
      },
      w.env,
    );
    const [forwarded] = w.container(pullRequestId).calls.filter((call) => call.port === 3000);
    expect(forwarded?.headers.get('accept')).toBe('text/html');
    expect(forwarded?.headers.get('cookie')).toBeNull();
    expect(forwarded?.headers.get('authorization')).toBeNull();
    expect([...(forwarded?.headers.keys() ?? [])].filter((name) => name.startsWith('x-gitvise-'))).toEqual([]);
  });

  it('sandboxes what the app sends back: no cookies are set, and the page runs without an origin', async () => {
    const { w, pullRequestId, url } = await running();
    w.container(pullRequestId).app = () =>
      new Response('<script>document.cookie</script>', {
        headers: { 'content-type': 'text/html', 'set-cookie': 'gitvise_session=stolen; Domain=gitvise.com; Path=/' },
      });
    const response = await app.request(url, {}, w.env);
    expect(response.headers.get('set-cookie')).toBeNull();
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toMatch(/(^|;\s*)sandbox /);
    expect(csp).not.toContain('allow-same-origin');
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('keeps an app’s own redirect inside the link', async () => {
    const { w, pullRequestId, url } = await running();
    w.container(pullRequestId).app = () => new Response(null, { status: 302, headers: { location: '/login?next=%2F' } });
    const response = await app.request(url, { redirect: 'manual' }, w.env);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(`${new URL(url).pathname}login?next=%2F`);
  });

  it('redirects the link without its trailing slash to the link', async () => {
    const { w, url } = await running();
    const response = await app.request(url.slice(0, -1), { redirect: 'manual' }, w.env);
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe(new URL(url).pathname);
  });

  it('answers 503 and tells apps/api when the container has gone to sleep, and does not wake it', async () => {
    const { w, pullRequestId, url } = await running();
    const container = w.container(pullRequestId);
    container.status = 'stopped';
    const response = await app.request(url, {}, w.env);
    expect(response.status).toBe(503);
    expect(await response.text()).toMatch(/asleep/i);
    expect(container.started).toBe(1);
    expect(container.calls.filter((call) => call.port === 3000)).toEqual([]);
    expect(reports(w)).toEqual([{ pullRequestId, phase: 'asleep' }]);
  });
});

describe.each(OFF)('with pull request previews off because %s', (_why, settings) => {
  const job = (jobName: string, pullRequestId: string) =>
    message({ queue: 'ci-jobs', jobName, jobId: uniqueId('pr-off'), data: { pullRequestId }, maxAttempts: 5 });

  /** The link the pull request would have if previews were on: same secret, so its token is the right one. */
  async function validLink(pullRequestId: string): Promise<string> {
    const url = await pullPreviewUrl(world().env, pullRequestId);
    if (url === undefined) throw new Error('no preview url');
    return url;
  }

  it('gives a pull request no link', async () => {
    expect(await pullPreviewUrl(world({ settings }).env, crypto.randomUUID())).toBeUndefined();
  });

  it('builds nothing: no call to apps/api, no container, no report, and no error to retry', async () => {
    const w = world({ settings });
    await expect(runPullRequestPreview(w.env, { pullRequestId: crypto.randomUUID() })).resolves.toBeUndefined();
    expect(w.api).toEqual([]);
    expect(w.containers.size).toBe(0);
  });

  it('touches no container when asked to stop one', async () => {
    const w = world({ settings });
    await expect(stopPullRequestPreview(w.env, { pullRequestId: crypto.randomUUID() })).resolves.toBeUndefined();
    expect(w.api).toEqual([]);
    expect(w.containers.size).toBe(0);
  });

  it('settles a start job left on the queue as done, once, and does nothing for it', async () => {
    const w = world({ settings });
    const start = job('pull-request-preview-start', crypto.randomUUID());
    await deliverApiJobs({ messages: [start] } as unknown as MessageBatch<ApiJobMessage>, w.env);
    expect(start.ack).toHaveBeenCalledTimes(1);
    expect(start.retry).not.toHaveBeenCalled();
    expect(w.api).toEqual([]);
    expect(w.containers.size).toBe(0);
  });

  it('settles a stop job left on the queue as done, once, and touches no container', async () => {
    const w = world({ settings });
    const stop = job('preview-stop', crypto.randomUUID());
    await deliverApiJobs({ messages: [stop] } as unknown as MessageBatch<ApiJobMessage>, w.env);
    expect(stop.ack).toHaveBeenCalledTimes(1);
    expect(stop.retry).not.toHaveBeenCalled();
    expect(w.api).toEqual([]);
    expect(w.containers.size).toBe(0);
  });

  it('answers 404 at the preview address, even for a link whose token is right, and touches no container', async () => {
    const w = world({ settings });
    const pullRequestId = crypto.randomUUID();
    const link = await validLink(pullRequestId);
    for (const url of [link, `${link}assets/app.js`, link.slice(0, -1), `${ORIGIN}/pr-preview/${pullRequestId}/${'0'.repeat(32)}/`, `${ORIGIN}/pr-preview/anything`]) {
      for (const method of ['GET', 'POST']) {
        expect((await app.request(url, { method }, w.env)).status, `${method} ${url}`).toBe(404);
      }
    }
    expect(w.api).toEqual([]);
    expect(w.containers.size).toBe(0);
  });

  it('does not tell apps/api that previews are on', () => {
    expect('PULL_REQUEST_PREVIEWS_ENABLED' in apiContainerEnv({ ...TEST_SECRETS, ...settings } as unknown as GatewayEnv)).toBe(false);
  });
});

describe('with pull request previews on', () => {
  it('tells apps/api so with PULL_REQUEST_PREVIEWS_ENABLED=true, which is what lets it queue a preview at all', () => {
    const env = apiContainerEnv({
      ...TEST_SECRETS,
      PREVIEW_PUBLIC_ORIGIN: ORIGIN,
      SCREENSHOT_WORKER_URL: SHOTS,
      SCREENSHOT_SIGNING_SECRET: SHOTS_SECRET,
    } as unknown as GatewayEnv);
    expect(env.PULL_REQUEST_PREVIEWS_ENABLED).toBe('true');
  });
});

describe('apiContainerEnv and visual capture', () => {
  const base = { ...TEST_SECRETS } as unknown as GatewayEnv;

  it('gives apps/api the screenshot Worker, its secret, and the preview host as the only capture host', () => {
    const env = apiContainerEnv({
      ...base,
      PREVIEW_PUBLIC_ORIGIN: ORIGIN,
      SCREENSHOT_WORKER_URL: 'https://shots.gitvise.test',
      SCREENSHOT_SIGNING_SECRET: 'screenshot-signing-secret-0123456789abcdef',
    } as GatewayEnv);
    expect(env.SCREENSHOT_WORKER_URL).toBe('https://shots.gitvise.test');
    expect(env.SCREENSHOT_SIGNING_SECRET).toBe('screenshot-signing-secret-0123456789abcdef');
    expect(env.SCREENSHOT_ALLOWED_HOSTS).toBe('previews.gitvise.test');
  });

  it('gives apps/api none of them unless the Worker, the secret and the preview origin are all set', () => {
    for (const partial of [
      { PREVIEW_PUBLIC_ORIGIN: ORIGIN, SCREENSHOT_WORKER_URL: 'https://shots.gitvise.test' },
      { PREVIEW_PUBLIC_ORIGIN: ORIGIN, SCREENSHOT_SIGNING_SECRET: 'screenshot-signing-secret-0123456789abcdef' },
      { SCREENSHOT_WORKER_URL: 'https://shots.gitvise.test', SCREENSHOT_SIGNING_SECRET: 'screenshot-signing-secret-0123456789abcdef' },
    ]) {
      const env = apiContainerEnv({ ...base, ...partial } as GatewayEnv);
      expect(env.SCREENSHOT_WORKER_URL).toBeUndefined();
      expect(env.SCREENSHOT_SIGNING_SECRET).toBeUndefined();
      expect(env.SCREENSHOT_ALLOWED_HOSTS).toBeUndefined();
    }
  });
});
