import { describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { apiContainerEnv } from '../src/api-container';
import type { GatewayEnv } from '../src/env';
import { verifyInternalSignature } from '../src/internal/signature';
import { createUsageCreditsStore } from '../src/billing/usage-credits';
import { fetchFromPreviewHost } from '../src/previews/preview-host-entry';
import { durableLinkToken, openPreviewLink, previewLinkKey, viewerLinkToken, VIEWER_LINK_TTL_SECONDS } from '../src/previews/preview-link';
import { PreviewMeter, d1PreviewUsageWriter, type BeginRun, type PreviewEndReason, type PreviewRunStart, type PreviewRunState } from '../src/previews/preview-meter';
import { PREVIEW_REQUESTS_PER_MINUTE, servePreview } from '../src/previews/preview-serve';
import { PREVIEWS_PER_REPOSITORY, releasePreviewSlot } from '../src/previews/preview-slots';
import {
  previewTiming,
  pullPreviewContainerName,
  pullPreviewJobOf,
  pullPreviewUrl,
  runPullRequestPreview,
  stopPullRequestPreview,
} from '../src/previews/pull-request-preview';
import { PreviewUnrecoverable, runRepositoryPreview } from '../src/previews/repository-preview';
import type { ApiJobMessage } from '../src/queues/api-job-message';
import { deliverApiJobs } from '../src/queues/api-jobs';
import { httpEnv, TEST_SECRETS, testEnv, uniqueId } from './support/bindings';

// A burst of pushes is debounced in production. Tests build at once.
previewTiming.debounceMs = 0;
previewTiming.reportRetryMs = 0;

const HEAD = 'a'.repeat(40);
const ORIGIN = 'https://previews.gitvise.test';
const START = '/internal/previews/pull/start';
const STATE = '/internal/previews/pull/state';
const ARCHIVE = '/internal/previews/archive';
const REPO_STATE = '/internal/previews/state';
/** The gateway's own public host, and the web app's. A preview is never served on either. */
const GATEWAY = 'https://api.gitvise.test';
const WEB = 'https://web.gitvise.test';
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
  ['the preview origin is the gateway’s own host', { PREVIEW_PUBLIC_ORIGIN: GATEWAY, SCREENSHOT_WORKER_URL: SHOTS, SCREENSHOT_SIGNING_SECRET: SHOTS_SECRET }],
  ['the preview origin is the web app’s host', { PREVIEW_PUBLIC_ORIGIN: `${WEB}/`, SCREENSHOT_WORKER_URL: SHOTS, SCREENSHOT_SIGNING_SECRET: SHOTS_SECRET }],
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

type Begin =
  | { run: false; reason: string }
  | { run: true; repoId: string; commitSha: string; workflowFilePath: string; private: boolean; payer: { type: 'org' | 'user'; id: string } };

interface World {
  readonly env: GatewayEnv;
  readonly repoId: string;
  readonly orgId: string;
  readonly api: ApiCall[];
  readonly containers: Map<string, FakePreviewContainer>;
  container(pullRequestId: string): FakePreviewContainer;
}

class FakePreviewContainer {
  readonly calls: SupervisorCall[] = [];
  status: 'running' | 'healthy' | 'stopped' = 'stopped';
  started = 0;
  destroyed = 0;
  /** What `beginRun` was asked, in order. */
  readonly runs: PreviewRunStart[] = [];
  /** The reasons `endRun` was given, in order. */
  readonly ended: PreviewEndReason[] = [];
  visitors = 0;
  private run: PreviewRunState | undefined;
  readonly meter: PreviewMeter;

  constructor(enforced: boolean) {
    this.meter = new PreviewMeter({
      load: () => this.run,
      save: (state) => {
        this.run = state;
      },
      now: () => Date.now(),
      credits: enforced ? createUsageCreditsStore(testEnv.D1) : undefined,
      recordUsage: d1PreviewUsageWriter(testEnv.D1),
      releaseSlot: (name) => releasePreviewSlot(testEnv.D1, name),
    });
  }

  async beginRun(start: PreviewRunStart): Promise<BeginRun> {
    this.runs.push(start);
    return this.meter.begin(start);
  }

  async admit(visitor: boolean): Promise<{ running: boolean; reason: PreviewEndReason | null }> {
    if (this.status === 'stopped') return { running: false, reason: this.meter.lastEndReason() };
    if (visitor) {
      this.visitors += 1;
      this.meter.visitor();
    }
    return { running: true, reason: null };
  }

  async endRun(reason: PreviewEndReason): Promise<void> {
    this.ended.push(reason);
    await this.meter.end(reason);
    this.destroyed += 1;
    this.status = 'stopped';
  }
  ready: () => Response = () => Response.json({ ready: true });
  /** What the supervisor's `/logs` answers. */
  logs = '';
  app: (call: SupervisorCall) => Response = () => new Response('<h1>preview</h1>', { headers: { 'content-type': 'text/html' } });
  beforeReady: (() => void | Promise<void>) | undefined;

  async startAndWaitForPorts(): Promise<void> {
    this.started += 1;
    this.status = 'running';
  }

  async getState(): Promise<{ status: string; lastChange: number }> {
    return { status: this.status, lastChange: 0 };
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
    if (url.pathname === '/logs') return new Response(this.logs);
    return Response.json({ ok: true });
  }

  /** The supervisor's control calls, in order, without the readiness polls. */
  control(): string[] {
    return this.calls.filter((call) => call.port === 8080 && call.path !== '/ready').map((call) => `${call.method} ${call.path}`);
  }
}

function world(options: {
  begin?: Begin | (() => Response);
  state?: (report: Record<string, unknown>) => Record<string, unknown> | Response;
  /** The three settings that turn pull request previews on. Left out, all three are set. */
  settings?: PreviewSettings;
  /** Whether the repository is private. Left out, it is public. */
  private?: boolean;
  /** USAGE_CREDITS_ENFORCED. Left out, off. */
  enforced?: boolean;
  /** What apps/api answers a repository preview's `starting` report. */
  repoStarting?: Record<string, unknown>;
} = {}): World {
  const api: ApiCall[] = [];
  const containers = new Map<string, FakePreviewContainer>();
  const repoId = crypto.randomUUID();
  const orgId = uniqueId('org');
  const container = (name: string): FakePreviewContainer => {
    let found = containers.get(name);
    if (found === undefined) {
      found = new FakePreviewContainer(options.enforced === true);
      containers.set(name, found);
    }
    return found;
  };
  const payer = { type: 'org' as const, id: orgId };
  const begin = options.begin ?? { run: true, repoId, commitSha: HEAD, workflowFilePath: '.gitvise/workflows.yml', private: options.private === true, payer };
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
        if (url.pathname === STATE) {
          const answer = options.state?.(json ?? {}) ?? { stored: true };
          return answer instanceof Response ? answer : Response.json(answer);
        }
        if (url.pathname === REPO_STATE) {
          return Response.json(json?.['phase'] === 'starting' ? (options.repoStarting ?? { stored: false, private: options.private === true, payer }) : { stored: true });
        }
        return new Response(null, { status: 404 });
      },
    }),
  };
  const env = httpEnv({
    GitViseApiContainer: apiContainer as unknown as GatewayEnv['GitViseApiContainer'],
    PREVIEW_CONTAINER: { getByName: container } as unknown as GatewayEnv['PREVIEW_CONTAINER'],
    CLOUDFLARE_GATEWAY_URL: GATEWAY,
    PUBLIC_APP_URL: WEB,
    USAGE_CREDITS_ENFORCED: options.enforced === true ? 'true' : 'false',
    ...(options.settings ?? { PREVIEW_PUBLIC_ORIGIN: ORIGIN, SCREENSHOT_WORKER_URL: SHOTS, SCREENSHOT_SIGNING_SECRET: SHOTS_SECRET }),
  });
  return { env, repoId, orgId, api, containers, container: (pullRequestId) => container(pullPreviewContainerName(pullRequestId)) };
}

/** A visitor's request, as the preview host Worker hands it to the gateway: on the preview host, with the browser's address. */
function visit(w: World, url: string, init: RequestInit = {}, address = '203.0.113.9'): Promise<Response> {
  return servePreview(new Request(url, init), w.env, { address });
}

const usageRows = async (containerName: string) =>
  (await testEnv.D1.prepare('SELECT duration_ms, charge_micro, charged, end_reason FROM preview_usage WHERE container = ?').bind(containerName).all()).results;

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
      `GET ${ARCHIVE}?repoId=${w.repoId}&commit=${HEAD}`,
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

  it('reports failed as final for the commit it built, and does not ask for a retry, when the app exits', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    w.container(pullRequestId).ready = () => Response.json({ ready: false, exitCode: 1, logs: 'npm ERR! missing script: start' }, { status: 500 });
    w.container(pullRequestId).logs = '> app@1.0.0 start\n\u001b[31mnpm ERR! missing script: start\u001b[0m\n';
    await expect(runPullRequestPreview(w.env, { pullRequestId })).resolves.toBeUndefined();
    const detail = '> app@1.0.0 start\nnpm ERR! missing script: start\nexit code 1';
    expect(reports(w)).toEqual([{ pullRequestId, commitSha: HEAD, phase: 'failed', final: true, detail }]);
  });

  it('reports a fault of the preview system as refused, not as a failed app, and still asks for a retry', async () => {
    const broken: ((container: ReturnType<World['container']>) => void)[] = [
      // No container could be had.
      (container) => {
        container.startAndWaitForPorts = async () => Promise.reject(new Error('there is no container instance available'));
      },
      // The supervisor would not take the workspace.
      (container) => {
        const original = container.containerFetch.bind(container);
        container.containerFetch = async (request, port) =>
          new URL(request.url).pathname === '/workspace' ? Response.json({ error: 'tar exited 2' }, { status: 500 }) : original(request, port);
      },
    ];
    for (const breakIt of broken) {
      const w = world();
      const pullRequestId = crypto.randomUUID();
      breakIt(w.container(pullRequestId));
      await expect(runPullRequestPreview(w.env, { pullRequestId })).rejects.toThrow();
      expect(reports(w)).toEqual([{ pullRequestId, commitSha: HEAD, phase: 'refused', reason: 'unavailable' }]);
      expect(w.container(pullRequestId).ended).toEqual(['failed']);
    }
  });

  it('settles the job of an app that fails on its first attempt, so a broken app is charged once', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    w.container(pullRequestId).ready = () => Response.json({ ready: false, exitCode: 1 }, { status: 500 });
    const start = message({ queue: 'ci-jobs', jobName: 'pull-request-preview-start', jobId: uniqueId('pr-app'), data: { pullRequestId }, maxAttempts: 5 }, 1);
    await deliverApiJobs({ messages: [start] } as unknown as MessageBatch<ApiJobMessage>, w.env);
    expect(start.ack).toHaveBeenCalled();
    expect(start.retry).not.toHaveBeenCalled();
    expect(reports(w)).toEqual([{ pullRequestId, commitSha: HEAD, phase: 'failed', final: true, detail: 'exit code 1' }]);
  });

  const firstPage = (more: object) => () => Response.json({ ready: false, reason: 'first page error', ...more }, { status: 503 });

  it('reports an app whose first page keeps answering an error as failed, with the status and the end of its output', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    w.container(pullRequestId).ready = firstPage({ firstPageStatus: 500, failed: true });
    w.container(pullRequestId).logs = 'listening on 3000\nTypeError: no database DATABASE_URL=postgres://u:p@h/d\n';
    await expect(runPullRequestPreview(w.env, { pullRequestId })).resolves.toBeUndefined();
    const detail = 'The first page answers with an error (500).\nlistening on 3000\nTypeError: no database DATABASE_URL=[removed]';
    expect(reports(w)).toEqual([{ pullRequestId, commitSha: HEAD, phase: 'failed', final: true, detail }]);
    expect(w.container(pullRequestId).ended).toEqual(['failed']);
  });

  it('keeps waiting while the first page has not erred for long, and takes only a 5xx as its status', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    let polls = 0;
    w.container(pullRequestId).ready = () => ((polls += 1) === 1 ? firstPage({ firstPageStatus: 503 })() : Response.json({ ready: true }));
    await runPullRequestPreview(w.env, { pullRequestId });
    expect(polls).toBe(2);
    expect(reports(w)).toEqual([expect.objectContaining({ phase: 'ready' })]);
  });

  const exit = (logs: string) => () => Response.json({ ready: false, exitCode: 1, logs }, { status: 500 });

  it('does not blame the app for a registry or network error during its install, a full disk, or a container that went away', async () => {
    const faults: (() => Response)[] = [
      exit('npm error code ECONNRESET\nnpm error network aborted'),
      exit('npm ERR! code E503\nnpm ERR! 503 Service Unavailable - GET https://registry.npmjs.org/vite'),
      exit('npm error code EAI_AGAIN'),
      exit('error An unexpected error occurred: "https://registry.yarnpkg.com/vite: ESOCKETTIMEDOUT".'),
      exit(' ERR_PNPM_META_FETCH_FAIL  GET https://registry.npmjs.org/vite failed'),
      exit('npm warn tar TAR_ENTRY_ERROR ENOSPC: no space left on device, write'),
      exit('npm error code SELF_SIGNED_CERT_IN_CHAIN'),
      exit('npm error code UNABLE_TO_GET_ISSUER_CERT_LOCALLY'),
      exit('npm error code ECONNABORTED'),
      exit('npm ERR! code EPIPE'),
      // Not the supervisor's answer: the container library's, for a container that is gone.
      () => new Response('Failed to start container: the container exited', { status: 500 }),
    ];
    for (const ready of faults) {
      const w = world();
      const pullRequestId = crypto.randomUUID();
      w.container(pullRequestId).ready = ready;
      await expect(runPullRequestPreview(w.env, { pullRequestId })).rejects.toThrow();
      expect(reports(w)).toEqual([{ pullRequestId, commitSha: HEAD, phase: 'refused', reason: 'unavailable' }]);
    }
  });

  it('counts an app that exits over its own missing package or a refused call to itself', async () => {
    for (const logs of ['npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/nope', 'Error: connect ECONNREFUSED 127.0.0.1:5432']) {
      const w = world();
      const pullRequestId = crypto.randomUUID();
      w.container(pullRequestId).ready = exit(logs);
      await runPullRequestPreview(w.env, { pullRequestId });
      // The supervisor's `/logs` had nothing, so the end of what `/ready` said is used.
      expect(reports(w)).toEqual([{ pullRequestId, commitSha: HEAD, phase: 'failed', final: true, detail: `${logs}\nexit code 1` }]);
    }
  });

  it('blames the app for no answer in time only when the supervisor still runs it and its install met no fault', async () => {
    const real = Date.now.bind(Date);
    let skipped = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + skipped);
    const appFailed = { phase: 'failed', final: true };
    const ours = { phase: 'refused', reason: 'unavailable' };
    for (const [reason, logs, said] of [
      ['no answer yet', 'ready in 300 ms on port 4000', { ...appFailed, detail: 'ready in 300 ms on port 4000' }],
      ['no answer yet', 'npm error code ETIMEDOUT\nnpm error network', ours],
      // The container restarted, and its new supervisor was never told to start anything.
      ['not started', '', ours],
    ] as const) {
      const w = world();
      const pullRequestId = crypto.randomUUID();
      const container = w.container(pullRequestId);
      const original = container.containerFetch.bind(container);
      container.containerFetch = async (request, port) =>
        new URL(request.url).pathname === '/logs' ? new Response(logs) : original(request, port);
      container.ready = () => {
        skipped += 9 * 60 * 1000;
        return Response.json({ ready: false, reason }, { status: 503 });
      };
      await runPullRequestPreview(w.env, { pullRequestId }).catch(() => undefined);
      expect(reports(w)).toEqual([{ pullRequestId, commitSha: HEAD, ...said }]);
    }
    clock.mockRestore();
  });

  it('reads output written to make its fault patterns slow in no time at all', async () => {
    const hostile = [
      'registry.npmjs.org'.repeat(12_000),
      // One repeated character each, for what starts the other patterns.
      ...['n', ' ', 'E', 'r', '.', ':', '5'].map((character) => character.repeat(200_000)),
    ];
    for (const logs of hostile) {
      const real = Date.now.bind(Date);
      let skipped = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + skipped);
      const w = world();
      const pullRequestId = crypto.randomUUID();
      const container = w.container(pullRequestId);
      const original = container.containerFetch.bind(container);
      container.containerFetch = async (request, port) =>
        new URL(request.url).pathname === '/logs' ? new Response(logs) : original(request, port);
      container.ready = () => {
        skipped += 9 * 60 * 1000;
        return Response.json({ ready: false, reason: 'no answer yet' }, { status: 503 });
      };
      const began = performance.now();
      await runPullRequestPreview(w.env, { pullRequestId });
      const took = performance.now() - began;
      clock.mockRestore();
      expect(took, `${logs.slice(0, 20)} took ${took} ms`).toBeLessThan(500);
      expect(reports(w)).toMatchObject([{ pullRequestId, commitSha: HEAD, phase: 'failed', final: true }]);
    }
  }, 120_000);

  it('writes a final report again, without building again, when apps/api could not take it', async () => {
    for (const [failures, sent] of [[2, 3], [9, 3]] as const) {
      let left = failures;
      const w = world({ state: () => (left-- > 0 ? new Response(null, { status: 503 }) : { stored: true }) });
      const pullRequestId = crypto.randomUUID();
      w.container(pullRequestId).ready = () => Response.json({ ready: false, exitCode: 1 }, { status: 500 });
      await expect(runPullRequestPreview(w.env, { pullRequestId })).resolves.toBeUndefined();
      expect(reports(w)).toEqual(Array(sent).fill({ pullRequestId, commitSha: HEAD, phase: 'failed', final: true, detail: 'exit code 1' }));
      expect(w.container(pullRequestId).control().filter((call) => call === 'POST /start')).toHaveLength(1);
      expect(w.container(pullRequestId).ended).toEqual(['failed']);
    }
  });

  it('sends a report again in an older form to an apps/api that does not know the new fields or reasons', async () => {
    const no = () => Response.json({ title: 'Preview state did not match the contract' }, { status: 400 });
    // The release before this one knows `final` and `unavailable`, and neither `detail` nor `nothing-to-start`.
    const last = (report: Record<string, unknown>) =>
      report['detail'] !== undefined || report['reason'] === 'nothing-to-start' ? no() : { stored: true };
    // The one before that takes `failed` with no more than the commit.
    const older = (report: Record<string, unknown>) =>
      report['final'] !== undefined || report['reason'] !== undefined || report['detail'] !== undefined ? no() : { stored: true };
    const exited = (container: ReturnType<World['container']>) => {
      container.ready = () => Response.json({ ready: false, exitCode: 1 }, { status: 500 });
    };
    const noContainer = (container: ReturnType<World['container']>) => {
      container.startAndWaitForPorts = async () => Promise.reject(new Error('there is no container instance available'));
    };
    const nothing = (container: ReturnType<World['container']>) => {
      const original = container.containerFetch.bind(container);
      container.containerFetch = async (request, port) =>
        new URL(request.url).pathname === '/start' ? Response.json({ error: 'package.json has no start script' }, { status: 422 }) : original(request, port);
    };
    const appFailed = { phase: 'failed', final: true, detail: 'exit code 1' };
    const bare = { phase: 'failed' };
    const said = 'package.json has no start script';
    for (const [state, breakIt, sent, retried] of [
      [last, exited, [appFailed, { phase: 'failed', final: true }], false],
      [older, exited, [appFailed, { phase: 'failed', final: true }, bare], false],
      [last, nothing, [{ phase: 'failed', reason: 'nothing-to-start', detail: said }, { phase: 'failed', reason: 'nothing-to-start' }, bare], false],
      [older, noContainer, [{ phase: 'refused', reason: 'unavailable' }, bare], true],
    ] as const) {
      const w = world({ state });
      const pullRequestId = crypto.randomUUID();
      breakIt(w.container(pullRequestId));
      const run = runPullRequestPreview(w.env, { pullRequestId });
      await (retried ? expect(run).rejects.toThrow() : expect(run).resolves.toBeUndefined());
      expect(reports(w)).toEqual(sent.map((report) => ({ pullRequestId, commitSha: HEAD, ...report })));
    }
  });

  it('writes none of the app’s output to its own logs, also when the build will be tried again', async () => {
    const lines: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation((...said) => void lines.push(said.join(' '))));
    for (const logs of ['app-output-marker', 'npm error code ECONNRESET app-output-marker']) {
      const w = world();
      const pullRequestId = crypto.randomUUID();
      w.container(pullRequestId).ready = exit(logs);
      w.container(pullRequestId).logs = logs;
      const start = message({ queue: 'ci-jobs', jobName: 'pull-request-preview-start', jobId: uniqueId('pr-log'), data: { pullRequestId }, maxAttempts: 5 }, 1);
      await deliverApiJobs({ messages: [start] } as unknown as MessageBatch<ApiJobMessage>, w.env);
    }
    spies.forEach((spy) => spy.mockRestore());
    expect(lines.join('\n')).not.toContain('app-output-marker');
  });

  it('does not send a report again when apps/api refuses it for another reason', async () => {
    const w = world({ state: () => new Response(null, { status: 401 }) });
    const pullRequestId = crypto.randomUUID();
    w.container(pullRequestId).ready = () => Response.json({ ready: false, exitCode: 1 }, { status: 500 });
    await expect(runPullRequestPreview(w.env, { pullRequestId })).resolves.toBeUndefined();
    expect(reports(w)).toHaveLength(1);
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
    const detail = 'package.json has no start script';
    expect(reports(w)).toEqual([{ pullRequestId, commitSha: HEAD, phase: 'failed', reason: 'nothing-to-start', detail }]);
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

  it('retries a start job whose build the preview system failed', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    w.container(pullRequestId).startAndWaitForPorts = async () => Promise.reject(new Error('there is no container instance available'));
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
    const response = await visit(w, `${url}assets/app.js?v=2`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<h1>preview</h1>');
    const forwarded = w.container(pullRequestId).calls.filter((call) => call.port === 3000);
    expect(forwarded.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /assets/app.js?v=2']);
  });

  it('answers 404 for a link whose token is wrong, and for a pull request that was never given one', async () => {
    const { w, pullRequestId, url } = await running();
    const wrong = url.replace(/[0-9a-f]{32}\/$/, `${'0'.repeat(32)}/`);
    expect((await visit(w, wrong)).status).toBe(404);
    const other = crypto.randomUUID();
    expect((await visit(w, url.replace(pullRequestId, other))).status).toBe(404);
    expect(w.container(pullRequestId).calls.filter((call) => call.port === 3000)).toEqual([]);
    expect(w.containers.has(pullPreviewContainerName(other))).toBe(false);
  });

  it('answers 404 on any host other than the configured preview origin', async () => {
    const { w, pullRequestId, url } = await running();
    const elsewhere = url.replace(ORIGIN, GATEWAY);
    expect((await visit(w, elsewhere)).status).toBe(404);
    expect(w.container(pullRequestId).calls.filter((call) => call.port === 3000)).toEqual([]);
  });

  it('never sends the visitor’s cookies, credentials or gateway identity to the app', async () => {
    const { w, pullRequestId, url } = await running();
    await visit(w, url, {
        headers: {
          cookie: 'gitvise_session=secret',
          authorization: 'Bearer gv_pat_secret',
          'x-gitvise-internal-signature': 'forged',
          'x-gitvise-user-id': 'usr-forged',
          accept: 'text/html',
        },
      });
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
    const response = await visit(w, url);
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
    const response = await visit(w, url, { redirect: 'manual' });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(`${new URL(url).pathname}login?next=%2F`);
  });

  it('redirects the link without its trailing slash to the link', async () => {
    const { w, url } = await running();
    const response = await visit(w, url.slice(0, -1), { redirect: 'manual' });
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe(new URL(url).pathname);
  });

  it('answers 503 when the container has gone to sleep, does not wake it, and asks apps/api nothing', async () => {
    const { w, pullRequestId, url } = await running();
    const container = w.container(pullRequestId);
    container.status = 'stopped';
    const response = await visit(w, url);
    expect(response.status).toBe(503);
    expect(await response.text()).toMatch(/asleep/i);
    expect(container.started).toBe(1);
    expect(container.calls.filter((call) => call.port === 3000)).toEqual([]);
    // The container reports its own stop once (PreviewContainer.onStop). A visit, however many, calls nothing.
    expect(w.api).toEqual([]);
  });
});

describe.each(OFF)('with pull request previews off because %s', (_why, settings) => {
  const job = (jobName: string, pullRequestId: string) =>
    message({ queue: 'ci-jobs', jobName, jobId: uniqueId('pr-off'), data: { pullRequestId }, maxAttempts: 5 });

  /** The link the pull request would have if previews were on: same secret, so its token is the right one. */
  async function validLink(pullRequestId: string): Promise<string> {
    const on = world();
    await openPreviewLink(on.env, { kind: 'pull', id: pullRequestId }, { container: pullPreviewContainerName(pullRequestId), private: false });
    const url = await pullPreviewUrl(on.env, pullRequestId);
    if (url === undefined) throw new Error('no preview url');
    return url;
  }

  it('gives a pull request no link', async () => {
    const pullRequestId = crypto.randomUUID();
    await validLink(pullRequestId);
    expect(await pullPreviewUrl(world({ settings }).env, pullRequestId)).toBeUndefined();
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
        expect((await visit(w, url, { method })).status, `${method} ${url}`).toBe(404);
        expect((await app.request(url, { method }, w.env)).status, `gateway ${method} ${url}`).toBe(404);
      }
    }
    expect(w.api).toEqual([]);
    expect(w.containers.size).toBe(0);
  });

  it('does not tell apps/api that previews are on', () => {
    expect('PULL_REQUEST_PREVIEWS_ENABLED' in apiContainerEnv({ ...TEST_SECRETS, CLOUDFLARE_GATEWAY_URL: GATEWAY, PUBLIC_APP_URL: WEB, ...settings } as unknown as GatewayEnv)).toBe(false);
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

describe('the preview host (item 8)', () => {
  async function running(options: Parameters<typeof world>[0] = {}): Promise<{ w: World; pullRequestId: string; url: string }> {
    const w = world(options);
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });
    const url = await pullPreviewUrl(w.env, pullRequestId);
    if (url === undefined) throw new Error('no preview url');
    w.api.length = 0;
    return { w, pullRequestId, url };
  }

  it('is the only way in: the gateway’s own app answers 404 for a working link, on any host, and touches no container', async () => {
    const { w, pullRequestId, url } = await running();
    for (const address of [url, url.replace(ORIGIN, GATEWAY), `${url}assets/app.js`]) {
      expect((await app.request(address, {}, w.env)).status, address).toBe(404);
    }
    expect(w.container(pullRequestId).calls.filter((call) => call.port === 3000)).toEqual([]);
    expect(w.api).toEqual([]);
  });

  it('serves a request the preview host Worker hands over, and counts it against the browser’s address it names', async () => {
    const { w, pullRequestId, url } = await running();
    const response = await fetchFromPreviewHost(new Request(url, { headers: { 'x-gitvise-client-ip': '198.51.100.7', 'cf-connecting-ip': '2a06:98c0:3600::103' } }), w.env);
    expect(response.status).toBe(200);
    const [forwarded] = w.container(pullRequestId).calls.filter((call) => call.port === 3000);
    expect(forwarded?.headers.get('x-gitvise-client-ip')).toBeNull();
    expect(await w.env.KV_ENTRIES.getByName('gateway:preview:198.51.100.7').get()).toBe('1');
  });

  it('refuses anything that is not a preview link, without a container or apps/api', async () => {
    const { w } = await running();
    for (const path of ['/', '/api/health', '/v1/auth/login', '/internal/previews/pull/state', '/pr-preview/x']) {
      expect((await fetchFromPreviewHost(new Request(`${ORIGIN}${path}`, { method: 'POST' }), w.env)).status, path).toBe(404);
    }
    expect(w.api).toEqual([]);
  });
});

describe('metering and lifetime (item 1)', () => {
  it('begins a run for the repository’s owner before the container starts, for a pull request preview', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });
    const container = w.container(pullRequestId);
    expect(container.runs).toEqual([
      { kind: 'pull', targetId: pullRequestId, repoId: w.repoId, payer: { type: 'org', id: w.orgId }, container: pullPreviewContainerName(pullRequestId) },
    ]);
  });

  it('with credits enforced and none to hold, starts no container and reports the preview refused for no credits', async () => {
    const w = world({ enforced: true });
    const pullRequestId = crypto.randomUUID();
    await expect(runPullRequestPreview(w.env, { pullRequestId })).resolves.toBeUndefined();
    const container = w.container(pullRequestId);
    expect([container.started, container.calls.length]).toEqual([0, 0]);
    expect(reports(w)).toEqual([{ pullRequestId, commitSha: HEAD, phase: 'refused', reason: 'no-credits' }]);
    expect(await pullPreviewUrl(w.env, pullRequestId)).toBeUndefined();
  });

  it('with credits enforced and a balance, builds, and charges the runtime when the pull request closes', async () => {
    const w = world({ enforced: true });
    const credits = createUsageCreditsStore(testEnv.D1);
    const wallet = await credits.ensureWallet('org', w.orgId);
    await credits.creditDeposit({ walletId: wallet.id, userId: null, amountMicro: 5_000_000, idempotencyKey: `stripe:${uniqueId('pi')}` });
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });
    expect(reports(w)).toHaveLength(1);
    expect(reports(w)[0]?.['phase']).toBe('ready');
    expect((await credits.readWallet(wallet.id))?.heldMicro).toBeGreaterThan(0);
    await stopPullRequestPreview(w.env, { pullRequestId });
    expect(w.container(pullRequestId).ended).toEqual(['closed']);
    expect((await credits.readWallet(wallet.id))?.heldMicro).toBe(0);
    expect(await usageRows(pullPreviewContainerName(pullRequestId))).toMatchObject([{ end_reason: 'closed' }]);
  });

  it('with credits off, still writes the usage row, and charges nothing', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });
    await stopPullRequestPreview(w.env, { pullRequestId });
    expect(await usageRows(pullPreviewContainerName(pullRequestId))).toMatchObject([{ charged: 0, end_reason: 'closed' }]);
  });

  it('stops the container, so its runtime stops being charged, when the build fails', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    w.container(pullRequestId).ready = () => Response.json({ ready: false, exitCode: 1 }, { status: 500 });
    await runPullRequestPreview(w.env, { pullRequestId });
    expect(w.container(pullRequestId).ended).toEqual(['failed']);
  });

  it('counts a visit to the link as a visitor, and the gateway’s own readiness polls as none', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });
    const container = w.container(pullRequestId);
    expect(container.calls.some((call) => call.path === '/ready')).toBe(true);
    expect(container.visitors).toBe(0);
    await visit(w, (await pullPreviewUrl(w.env, pullRequestId)) ?? '');
    expect(container.visitors).toBe(1);
  });

  it('serves a request that names no browser address, and does not count it as a visitor: it cannot keep a preview awake', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });
    const url = (await pullPreviewUrl(w.env, pullRequestId)) ?? '';
    expect((await servePreview(new Request(url), w.env, { address: undefined })).status).toBe(200);
    expect((await visit(w, url, {}, 'not an address')).status).toBe(200);
    expect(w.container(pullRequestId).visitors).toBe(0);
  });

  it('tells a visitor why a stopped preview stopped', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });
    const url = (await pullPreviewUrl(w.env, pullRequestId)) ?? '';
    await w.container(pullRequestId).endRun('lifetime');
    const response = await visit(w, url);
    expect(response.status).toBe(503);
    expect(await response.text()).toMatch(/60 minutes/);
    await w.container(pullRequestId).meter.begin(w.container(pullRequestId).runs[0] as PreviewRunStart);
    await w.container(pullRequestId).endRun('out-of-credits');
    expect(await (await visit(w, url)).text()).toMatch(/Usage Credits/);
  });
});

describe('concurrency limits (item 2)', () => {
  it(`runs ${PREVIEWS_PER_REPOSITORY} previews of one repository, and tells the next one “limit reached” instead of leaving it starting`, async () => {
    const w = world();
    const pulls = Array.from({ length: PREVIEWS_PER_REPOSITORY + 1 }, () => crypto.randomUUID());
    for (const pullRequestId of pulls) await runPullRequestPreview(w.env, { pullRequestId });
    const last = pulls[pulls.length - 1] ?? '';
    expect(w.container(last).started).toBe(0);
    expect(reports(w).filter((report) => report?.['pullRequestId'] === last)).toEqual([
      { pullRequestId: last, commitSha: HEAD, phase: 'refused', reason: 'limit-reached' },
    ]);
    // A place frees when one closes, and the refused pull request's next build runs.
    await stopPullRequestPreview(w.env, { pullRequestId: pulls[0] ?? '' });
    await runPullRequestPreview(w.env, { pullRequestId: last });
    expect(w.container(last).started).toBe(1);
  });

  it('settles a refused start job as done: it is not retried', async () => {
    const w = world();
    for (let index = 0; index < PREVIEWS_PER_REPOSITORY; index += 1) await runPullRequestPreview(w.env, { pullRequestId: crypto.randomUUID() });
    const start = message({ queue: 'ci-jobs', jobName: 'pull-request-preview-start', jobId: uniqueId('pr-limit'), data: { pullRequestId: crypto.randomUUID() }, maxAttempts: 5 });
    previewTiming.debounceMs = 0;
    await deliverApiJobs({ messages: [start] } as unknown as MessageBatch<ApiJobMessage>, w.env);
    expect(start.ack).toHaveBeenCalledTimes(1);
    expect(start.retry).not.toHaveBeenCalled();
  });

  it('does not build a head twice: a second job for the head that is already running reports it ready again', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });
    await runPullRequestPreview(w.env, { pullRequestId });
    const container = w.container(pullRequestId);
    expect(container.started).toBe(1);
    expect(w.api.filter((call) => call.path.startsWith(ARCHIVE))).toHaveLength(1);
    expect(reports(w).map((report) => report?.['phase'])).toEqual(['ready', 'ready']);
    // Once it has stopped, the same head builds again.
    await container.endRun('lifetime');
    await runPullRequestPreview(w.env, { pullRequestId });
    expect(container.started).toBe(2);
  });

  it('a push during the debounce supersedes the build before it: only the newest head is fetched and built', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    previewTiming.debounceMs = 40;
    try {
      const first = runPullRequestPreview(w.env, { pullRequestId });
      await new Promise((resolve) => setTimeout(resolve, 5));
      const second = runPullRequestPreview(w.env, { pullRequestId });
      await Promise.all([first, second]);
    } finally {
      previewTiming.debounceMs = 0;
    }
    expect(w.api.filter((call) => call.path.startsWith(ARCHIVE))).toHaveLength(1);
    expect(w.container(pullRequestId).started).toBe(1);
    expect(reports(w)).toHaveLength(1);
  });
});

describe('links (item 5)', () => {
  async function running(options: Parameters<typeof world>[0] = {}): Promise<{ w: World; pullRequestId: string; url: string }> {
    const w = world(options);
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });
    const url = (await pullPreviewUrl(w.env, pullRequestId)) ?? '';
    w.api.length = 0;
    return { w, pullRequestId, url };
  }

  it('keeps the link across a new push, and kills it when the pull request closes: a reopen gets a new one', async () => {
    const { w, pullRequestId, url } = await running();
    await runPullRequestPreview(w.env, { pullRequestId });
    expect(await pullPreviewUrl(w.env, pullRequestId)).toBe(url);
    await stopPullRequestPreview(w.env, { pullRequestId });
    expect(await pullPreviewUrl(w.env, pullRequestId)).toBeUndefined();
    await runPullRequestPreview(w.env, { pullRequestId });
    const reopened = await pullPreviewUrl(w.env, pullRequestId);
    expect(reopened).not.toBe(url);
    w.api.length = 0;
    expect((await visit(w, url)).status).toBe(404);
    expect((await visit(w, reopened ?? '')).status).toBe(200);
  });

  it('is not signed with the raw internal secret', async () => {
    const { pullRequestId, url } = await running();
    const raw = await crypto.subtle.importKey('raw', new TextEncoder().encode(TEST_SECRETS.INTERNAL_GATEWAY_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', raw, new TextEncoder().encode(`pull-request-preview-link-v1\n${pullRequestId}`));
    const legacy = [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 32);
    expect(url).not.toContain(legacy);
  });

  it('asks apps/api nothing and touches no container for a link that fails, however often it is tried', async () => {
    const { w, pullRequestId, url } = await running();
    const container = w.container(pullRequestId);
    container.status = 'stopped';
    const wrong = url.replace(/[0-9a-f]{32}\/$/, `${'0'.repeat(32)}/`);
    for (let index = 0; index < 5; index += 1) {
      expect((await visit(w, wrong, {}, '203.0.113.50')).status).toBe(404);
      expect((await visit(w, url, {}, '203.0.113.51')).status).toBe(503);
    }
    expect(w.api).toEqual([]);
    expect(container.started).toBe(1);
  });

  it(`limits one client address to ${PREVIEW_REQUESTS_PER_MINUTE} requests a minute, and wrong links cost far more than right ones`, async () => {
    const { w, url } = await running();
    const wrong = url.replace(/[0-9a-f]{32}\/$/, `${'0'.repeat(32)}/`);
    const statuses: number[] = [];
    for (let index = 0; index < 40; index += 1) statuses.push((await visit(w, wrong, {}, '203.0.113.77')).status);
    expect(statuses.slice(0, 20).every((status) => status === 404)).toBe(true);
    expect(statuses[statuses.length - 1]).toBe(429);
    const limited = await visit(w, url, {}, '203.0.113.77');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    // Another address is not held back.
    expect((await visit(w, url, {}, '203.0.113.78')).status).toBe(200);
  });
});

describe('private repositories (item 7)', () => {
  async function running(): Promise<{ w: World; pullRequestId: string; url: string; viewer: (expiresAtSeconds: number) => Promise<string> }> {
    const w = world({ private: true });
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });
    const url = (await pullPreviewUrl(w.env, pullRequestId)) ?? '';
    const durable = /\/([0-9a-f]{32})\/$/.exec(url)?.[1] ?? '';
    const key = await previewLinkKey(TEST_SECRETS.INTERNAL_GATEWAY_SECRET);
    const viewer = async (expiresAtSeconds: number) => url.replace(durable, await viewerLinkToken(key, { kind: 'pull', id: pullRequestId }, durable, expiresAtSeconds));
    w.api.length = 0;
    return { w, pullRequestId, url, viewer };
  }
  const nowSeconds = () => Math.floor(Date.now() / 1000);

  it('does not open with the stored link alone', async () => {
    const { w, pullRequestId, url } = await running();
    const response = await visit(w, url);
    expect(response.status).toBe(403);
    expect(await response.text()).toMatch(/private repository/i);
    expect(w.container(pullRequestId).calls.filter((call) => call.port === 3000)).toEqual([]);
  });

  it('opens with a viewer link apps/api minted, and keeps the app’s paths and redirects inside that link', async () => {
    const { w, pullRequestId, viewer } = await running();
    const link = await viewer(nowSeconds() + VIEWER_LINK_TTL_SECONDS);
    w.container(pullRequestId).app = (call) => (call.path === '/go' ? new Response(null, { status: 302, headers: { location: '/login' } }) : new Response('ok'));
    expect((await visit(w, `${link}assets/app.js`)).status).toBe(200);
    const redirect = await visit(w, `${link}go`, { redirect: 'manual' });
    expect(redirect.headers.get('location')).toBe(`${new URL(link).pathname}login`);
  });

  it('stops opening when the viewer link has expired, and says to open it again from the pull request', async () => {
    const { w, pullRequestId, viewer } = await running();
    const response = await visit(w, await viewer(nowSeconds() - 1));
    expect(response.status).toBe(410);
    expect(await response.text()).toMatch(/expired/i);
    expect(w.container(pullRequestId).calls.filter((call) => call.port === 3000)).toEqual([]);
  });

  it('a public repository’s preview still opens with the stored link', async () => {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });
    expect((await visit(w, (await pullPreviewUrl(w.env, pullRequestId)) ?? '')).status).toBe(200);
    expect(durableLinkToken).toBeTypeOf('function');
  });
});

describe('what the app may send back (items 4 and 6)', () => {
  async function running(): Promise<{ w: World; pullRequestId: string; url: string }> {
    const w = world();
    const pullRequestId = crypto.randomUUID();
    await runPullRequestPreview(w.env, { pullRequestId });
    return { w, pullRequestId, url: (await pullPreviewUrl(w.env, pullRequestId)) ?? '' };
  }

  it.each(['https://evil.example/phish', '//evil.example/phish', 'http://169.254.169.254/latest/meta-data', `${GATEWAY}/v1/auth/login`, 'javascript:alert(1)'])(
    'drops a redirect that leaves the preview: %s',
    async (location) => {
      const { w, pullRequestId, url } = await running();
      w.container(pullRequestId).app = () => new Response(null, { status: 302, headers: { location } });
      const response = await visit(w, url, { redirect: 'manual' });
      expect(response.headers.get('location')).toBeNull();
    },
  );

  it('keeps a redirect to the preview’s own absolute address inside the link, and leaves a relative one alone', async () => {
    const { w, pullRequestId, url } = await running();
    w.container(pullRequestId).app = () => new Response(null, { status: 302, headers: { location: 'http://preview/next?x=1#top' } });
    expect((await visit(w, url, { redirect: 'manual' })).headers.get('location')).toBe(`${new URL(url).pathname}next?x=1#top`);
    w.container(pullRequestId).app = () => new Response(null, { status: 302, headers: { location: 'sibling/page' } });
    expect((await visit(w, url, { redirect: 'manual' })).headers.get('location')).toBe('sibling/page');
  });

  it('asks the app as localhost, which is the only name a dev server answers to', async () => {
    const { w, pullRequestId, url } = await running();
    const hosts: string[] = [];
    const container = w.container(pullRequestId);
    const original = container.containerFetch.bind(container);
    container.containerFetch = async (request, port) => {
      if (port === 3000) hosts.push(new URL(request.url).host);
      return original(request, port);
    };
    await visit(w, `${url}api`);
    expect(hosts).toEqual(['localhost:3000']);
  });

  it.each([
    ['null', 'http://localhost:3000'],
    [ORIGIN, 'http://localhost:3000'],
    ['https://elsewhere.example', 'https://elsewhere.example'],
  ])('tells the app the origin %s as %s, asks for no compression and names no forwarded host', async (sent, seen) => {
    const { w, pullRequestId, url } = await running();
    await visit(w, url, { headers: { origin: sent, 'x-forwarded-host': 'previews.gitvise.test', 'accept-encoding': 'gzip, br' } });
    const headers = w.container(pullRequestId).calls.filter((call) => call.port === 3000).at(-1)?.headers;
    expect(headers?.get('origin')).toBe(seen);
    expect(headers?.get('x-forwarded-host')).toBeNull();
    expect(headers?.get('accept-encoding')).toBe('identity');
  });

  it.each(['http://localhost:3000', 'http://127.0.0.1:3000', 'http://0.0.0.0:3000', 'http://[::1]:3000', 'https://localhost:3000', 'http://preview'])(
    'keeps a redirect to %s inside the link',
    async (own) => {
      const { w, pullRequestId, url } = await running();
      w.container(pullRequestId).app = () => new Response(null, { status: 302, headers: { location: `${own}/next?x=1` } });
      expect((await visit(w, url, { redirect: 'manual' })).headers.get('location')).toBe(`${new URL(url).pathname}next?x=1`);
    },
  );

  it('drops a redirect to another port of the app’s host', async () => {
    const { w, pullRequestId, url } = await running();
    w.container(pullRequestId).app = () => new Response(null, { status: 302, headers: { location: 'http://localhost:8080/logs' } });
    expect((await visit(w, url, { redirect: 'manual' })).headers.get('location')).toBeNull();
  });

  it('puts the root addresses of a page under the link, and no other address', async () => {
    const { w, pullRequestId, url } = await running();
    const base = new URL(url).pathname;
    const html = [
      '<head><link rel="stylesheet" href="/assets/a.css"><link rel="preload" imagesrcset="/a.png 1x, /b.png 2x">',
      '<style>body{background:url(/bg.png)}</style></head><body>',
      '<script src="/assets/a.js"></script><img src="/a.png" srcset="data:image/png;base64,/9j/AA 1x,/b.png 2x, c.png 3x">',
      '<video poster="/p.png"></video><form action="/send"><button formaction="/other">x</button></form>',
      `<div style="background:url('/s.png')"></div>`,
      '<a href="//cdn.example/x">c</a><a href="https://e.example/">e</a><a href="rel/y">r</a><a href="#top">t</a><a href="mailto:a@b.example">m</a>',
      `<a href="${base}done">d</a><a href="/\\evil.example">b</a></body>`,
    ].join('');
    w.container(pullRequestId).app = () => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': String(html.length), etag: '"v1"' } });
    const response = await visit(w, url);
    const out = await response.text();
    for (const part of [
      `href="${base}assets/a.css"`,
      `imagesrcset="${base}a.png 1x, ${base}b.png 2x"`,
      `url(${base}bg.png)`,
      `src="${base}assets/a.js"`,
      `src="${base}a.png" srcset="data:image/png;base64,/9j/AA 1x,${base}b.png 2x, c.png 3x"`,
      `poster="${base}p.png"`,
      `action="${base}send"`,
      `formaction="${base}other"`,
      `url('${base}s.png')`,
      'href="//cdn.example/x"',
      'href="https://e.example/"',
      'href="rel/y"',
      'href="#top"',
      'href="mailto:a@b.example"',
      `href="${base}done"`,
      'href="/\\evil.example"',
    ]) {
      expect(out, part).toContain(part);
    }
    expect(response.headers.get('content-length')).toBeNull();
    expect(response.headers.get('etag')).toBeNull();
    expect(response.headers.get('content-security-policy')).toContain('sandbox');
  });

  it('puts the root addresses of a stylesheet under the link', async () => {
    const { w, pullRequestId, url } = await running();
    const base = new URL(url).pathname;
    const css = '@import "/i.css";@font-face{src:url("/assets/f.woff2")}a{background:url( /x.png )}b{background:url(//cdn.example/y.png)}c{background:url(z.png)}';
    w.container(pullRequestId).app = () => new Response(css, { headers: { 'content-type': 'text/css', etag: '"v1"' } });
    const response = await visit(w, url);
    expect(await response.text()).toBe(
      `@import "${base}i.css";@font-face{src:url("${base}assets/f.woff2")}a{background:url( ${base}x.png )}b{background:url(//cdn.example/y.png)}c{background:url(z.png)}`,
    );
    expect(response.headers.get('etag')).toBeNull();
  });

  it('leaves a stylesheet too large to hold, and a compressed page, as they are', async () => {
    const { w, pullRequestId, url } = await running();
    const css = `a{background:url(/x.png)}${' '.repeat(3 * 1024 * 1024)}`;
    w.container(pullRequestId).app = () => new Response(css, { headers: { 'content-type': 'text/css' } });
    expect((await (await visit(w, url)).text()) === css).toBe(true);
    w.container(pullRequestId).app = () => new Response('<a href="/x">x</a>', { headers: { 'content-type': 'text/html', 'content-encoding': 'x-unknown' } });
    expect(await (await visit(w, url)).text()).toBe('<a href="/x">x</a>');
  });

  it('rewrites hostile addresses in time that grows with their length', { timeout: 30_000 }, async () => {
    const { w, pullRequestId, url } = await running();
    const base = new URL(url).pathname;
    const many = (part: string) => part.repeat(Math.ceil(200_000 / part.length));
    for (const set of [many(','), many(', '), `/a${many(',')}b`, many('a,')]) {
      w.container(pullRequestId).app = () => new Response(`<img srcset="${set}">`, { headers: { 'content-type': 'text/html' } });
      expect((await (await visit(w, url)).text()).length).toBeGreaterThanOrEqual(set.length);
    }
    for (const css of [`url(${many(' ')}`, many('url( '), many('url('), `@import${many(' ')}`, many('@import '), `url(/${many('a')}`]) {
      w.container(pullRequestId).app = () => new Response(css, { headers: { 'content-type': 'text/css' } });
      expect((await (await visit(w, url)).text()).length).toBeGreaterThanOrEqual(css.length);
    }
    w.container(pullRequestId).app = () => new Response('<img srcset=",, /a.png,, /b.png 2x, /c.png">', { headers: { 'content-type': 'text/html' } });
    expect(await (await visit(w, url)).text()).toBe(`<img srcset=",, ${base}a.png,, ${base}b.png 2x, ${base}c.png">`);
  });

  it('rewrites a style element that arrives in pieces, and leaves one past 2 MB as it was, losing nothing', { timeout: 30_000 }, async () => {
    const { w, pullRequestId, url } = await running();
    const base = new URL(url).pathname;
    const pieces = (text: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          const bytes = new TextEncoder().encode(text);
          for (let at = 0; at < bytes.length; at += 65_531) controller.enqueue(bytes.slice(at, at + 65_531));
          controller.close();
        },
      });
    const rule = 'a{background:url(/x.png)}';
    const small = rule.repeat(8_000);
    w.container(pullRequestId).app = () => new Response(pieces(`<style>${small}</style>`), { headers: { 'content-type': 'text/html' } });
    expect((await (await visit(w, url)).text()) === `<style>${small.replaceAll('url(/', `url(${base}`)}</style>`).toBe(true);
    const large = rule.repeat(120_000);
    w.container(pullRequestId).app = () =>
      new Response(pieces(`<style>${large}</style><style>${rule}</style><a href="/y">y</a>`), { headers: { 'content-type': 'text/html' } });
    const out = await (await visit(w, url)).text();
    expect(out === `<style>${large}</style><style>${rule.replace('url(/', `url(${base}`)}</style><a href="${base}y">y</a>`).toBe(true);
  });

  it('passes only the response headers a page needs, and none that act on the host', async () => {
    const { w, pullRequestId, url } = await running();
    w.container(pullRequestId).app = () =>
      new Response('body', {
        headers: {
          'content-type': 'text/css',
          'cache-control': 'max-age=60',
          etag: '"v1"',
          'clear-site-data': '"*"',
          'set-cookie': 'a=b',
          'service-worker-allowed': '/',
          'content-security-policy': "default-src *",
          'access-control-allow-credentials': 'true',
          'strict-transport-security': 'max-age=0',
          refresh: '0; url=https://evil.example',
          link: '<https://evil.example>; rel=preload',
          'x-custom-app-header': 'kept-out',
        },
      });
    const response = await visit(w, url);
    expect(response.headers.get('content-type')).toBe('text/css');
    expect(response.headers.get('cache-control')).toBe('max-age=60');
    expect(response.headers.get('etag')).toBe('"v1"');
    for (const name of ['clear-site-data', 'set-cookie', 'service-worker-allowed', 'access-control-allow-credentials', 'strict-transport-security', 'refresh', 'link', 'x-custom-app-header']) {
      expect(response.headers.get(name), name).toBeNull();
    }
    expect(response.headers.get('content-security-policy')).toMatch(/^sandbox /);
  });
});

describe('a repository’s default-branch preview (item 9)', () => {
  const job = (w: World) => ({ repoId: w.repoId, previewId: crypto.randomUUID(), commitSha: HEAD, workflowFilePath: '.gitvise/workflows.yml' });

  it('reports its state on the path apps/api serves, and a link on the preview host that opens the app', async () => {
    const w = world();
    const preview = job(w);
    await runRepositoryPreview(w.env, preview);
    const states = w.api.filter((call) => call.path === REPO_STATE).map((call) => call.json);
    expect(states[0]).toEqual({ repoId: w.repoId, port: null, phase: 'starting', commitSha: HEAD });
    const ready = states[states.length - 1];
    expect(ready?.['port']).toBe(3000);
    const url = String(ready?.['url']);
    expect(url).toMatch(new RegExp(`^${ORIGIN}/repo-preview/${w.repoId}/[0-9a-f]{32}/$`));
    expect(url).not.toContain('local.gitvise');
    const container = w.containers.get(preview.previewId);
    expect(container?.runs[0]).toMatchObject({ kind: 'repo', targetId: w.repoId, payer: { type: 'org', id: w.orgId } });
    const response = await visit(w, `${url}index.html`);
    expect(response.status).toBe(200);
    expect(container?.calls.filter((call) => call.port === 3000).map((call) => call.path)).toEqual(['/index.html']);
  });

  it('is refused, with the reason, when the account’s credits cannot cover it', async () => {
    const w = world({ enforced: true });
    const preview = job(w);
    await expect(runRepositoryPreview(w.env, preview)).resolves.toBeUndefined();
    const states = w.api.filter((call) => call.path === REPO_STATE).map((call) => call.json);
    expect(states[states.length - 1]).toEqual({ repoId: w.repoId, port: null, phase: 'failed', reason: 'no-credits' });
    expect(w.containers.get(preview.previewId)?.started ?? 0).toBe(0);
  });

  it.each(OFF)('does nothing while previews are off because %s', async (_why, settings) => {
    const w = world({ settings });
    await expect(runRepositoryPreview(w.env, job(w))).resolves.toBeUndefined();
    expect(w.api).toEqual([]);
    expect(w.containers.size).toBe(0);
  });
});
