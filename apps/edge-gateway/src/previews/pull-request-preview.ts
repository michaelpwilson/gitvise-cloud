import { pullRequestPreviewSettings } from '../api-container';
import type { GatewayEnv } from '../env';
import { signedInternalHeaders } from '../internal/outbound';
import { PREVIEW_APP_PORT, PREVIEW_SUPERVISOR_PORT } from './preview-container';
import {
  CONTAINER_ORIGIN,
  PreviewApiError,
  PreviewUnrecoverable,
  apiContainer,
  fetchArchive,
  requireSecret,
  supervisorCall,
  waitForApp,
  type PreviewStub,
} from './repository-preview';

/**
 * A pull request's preview in the cloud. apps/api queues `pull-request-preview-start` on `ci-jobs` when a pull
 * request opens, reopens, or its head branch is pushed, and `preview-stop` when it closes or merges. No container
 * processes either name here, so the gateway runs them: it builds the head commit in the pull request's own
 * PreviewContainer, the same image and supervisor a repository's preview uses, and serves the app at a link only the
 * pull request's readers are given.
 */
export const PULL_PREVIEW_START_JOB = 'pull-request-preview-start';
export const PULL_PREVIEW_STOP_JOB = 'preview-stop';

/** Must match apps/api's PULL_PREVIEW_START_PATH and PULL_PREVIEW_STATE_PATH. */
const START_PATH = '/internal/previews/pull/start';
const STATE_PATH = '/internal/previews/pull/state';

/** Where a preview is served: `/pr-preview/<pull request id>/<token>/`, on the configured preview origin only. */
export const PULL_PREVIEW_ROUTE = '/pr-preview/*';
const PATH_PREFIX = '/pr-preview/';
const TOKEN_HEX_CHARS = 32;
/** How long a build's claim on its pull request is remembered. Longer than any build runs. */
const GENERATION_TTL_MS = 60 * 60 * 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LINK = /^\/pr-preview\/([0-9a-f-]{36})\/([0-9a-f]{32})(\/.*)?$/i;

/**
 * What the page a preview serves may do. `sandbox` without `allow-same-origin` gives it an opaque origin: it has no
 * cookies and no storage, and cannot act as the host it is served from, so one tenant's preview cannot read another's
 * or anything else on this host.
 */
const PREVIEW_CSP = 'sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads';

/** The supervisor answers 422 to `/start` when the commit declares no preview and has no package.json start script. */
const NOTHING_TO_START = /^preview \/start answered 422\b/;
class NothingToStart extends Error {}

export interface PullPreviewJob {
  readonly pullRequestId: string;
}

/** The job's data, checked. Anything else is a job nothing can run, so the caller drops it. */
export function pullPreviewJobOf(data: unknown): PullPreviewJob | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const { pullRequestId } = data as Record<string, unknown>;
  if (typeof pullRequestId !== 'string' || !UUID.test(pullRequestId)) return undefined;
  return { pullRequestId };
}

/** The PreviewContainer of one pull request. The prefix keeps it apart from a repository's preview id. */
export function pullPreviewContainerName(pullRequestId: string): string {
  return `pr-${pullRequestId.toLowerCase()}`;
}

/**
 * The origin previews are served on, or undefined while pull request previews are off (see
 * `pullRequestPreviewSettings`). Nothing in this file builds, stops, serves or reports a preview without one: the
 * app's pages are untrusted, so the operator chooses the host they appear under, and turns the feature on by doing so.
 */
function previewOrigin(env: GatewayEnv): URL | undefined {
  return pullRequestPreviewSettings(env)?.origin;
}

/**
 * The token in a pull request's preview link: an HMAC of the pull request id under the gateway's internal secret.
 * It cannot be guessed, and it is only ever written into the pull request, which only the repository's readers see.
 */
async function pullPreviewToken(secret: string, pullRequestId: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`pull-request-preview-link-v1\n${pullRequestId.toLowerCase()}`));
  return [...new Uint8Array(mac)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, TOKEN_HEX_CHARS);
}

/** The link a pull request's preview answers on, or undefined while pull request previews are off. */
export async function pullPreviewUrl(env: GatewayEnv, pullRequestId: string): Promise<string | undefined> {
  const origin = previewOrigin(env);
  if (origin === undefined) return undefined;
  const token = await pullPreviewToken(requireSecret(env), pullRequestId);
  return `${origin.origin}${PATH_PREFIX}${pullRequestId.toLowerCase()}/${token}/`;
}

type BeginReply =
  | { readonly run: false; readonly reason?: string }
  | { readonly run: true; readonly repoId: string; readonly commitSha: string; readonly workflowFilePath: string };

type StateReport =
  | { readonly phase: 'ready'; readonly commitSha: string; readonly url: string }
  | { readonly phase: 'failed'; readonly commitSha: string }
  | { readonly phase: 'asleep' };

/**
 * Builds a pull request's preview. It asks apps/api what to build (the head as it is now, so a job that waited builds
 * the newest commit), unpacks that commit into the pull request's container, starts the app, and reports `ready` with
 * the link, or `failed`. apps/api marks the preview `starting` when it answers the first call.
 *
 * While pull request previews are off it does nothing and returns: no call to apps/api, no container, no report. A
 * start job that was queued before they were turned off therefore settles as done, and the pull request keeps the
 * status it had.
 *
 * Throws `PreviewUnrecoverable` when apps/api does not know the pull request, and any other error when the build
 * fails, so the queue retries it.
 */
export async function runPullRequestPreview(env: GatewayEnv, job: PullPreviewJob): Promise<void> {
  const url = await pullPreviewUrl(env, job.pullRequestId);
  if (url === undefined) return;
  let begin: BeginReply;
  try {
    begin = (await signedPost(env, START_PATH, { pullRequestId: job.pullRequestId })) as BeginReply;
  } catch (error: unknown) {
    throw error instanceof PreviewApiError && error.status === 404 ? new PreviewUnrecoverable(error.message) : error;
  }
  const container = containerOf(env, job.pullRequestId);
  if (begin.run !== true) {
    // Closed or merged: its container must not stay up. Any other reason started nothing, so there is nothing to stop.
    if (begin.reason === 'closed') await container.destroy().catch(() => undefined);
    return;
  }

  // The newest build of a pull request owns its container and its status. An older one that is still running stops
  // at its next step and reports nothing.
  const generation = crypto.randomUUID();
  await generationEntry(env, job.pullRequestId).put(generation, { ttlMs: GENERATION_TTL_MS });
  const overtaken = async (): Promise<boolean> => (await generationEntry(env, job.pullRequestId).get()) !== generation;

  try {
    const archive = await fetchArchive(env, begin);
    if (await overtaken()) return;
    await container.startAndWaitForPorts(PREVIEW_SUPERVISOR_PORT);
    await supervisorCall(container, '/workspace', archive, 'application/x-tar');
    await supervisorCall(
      container,
      '/start',
      new TextEncoder().encode(JSON.stringify({ workflowFilePath: begin.workflowFilePath, packageScripts: true })),
      'application/json',
    ).catch((error: unknown) => {
      throw NOTHING_TO_START.test(error instanceof Error ? error.message : '') ? new NothingToStart() : error;
    });
    await waitForApp(container);
  } catch (error: unknown) {
    if (!(await overtaken().catch(() => false))) {
      await report(env, job.pullRequestId, { phase: 'failed', commitSha: begin.commitSha }).catch(() => undefined);
    }
    // The supervisor found no preview to run in this commit. The same commit fails the same way, so it is not retried.
    if (error instanceof NothingToStart) return;
    throw error;
  }
  if (await overtaken()) return;
  const stored = await report(env, job.pullRequestId, { phase: 'ready', commitSha: begin.commitSha, url });
  if (stored.reason === 'closed') await container.destroy().catch(() => undefined);
}

/**
 * Removes a pull request's preview container. apps/api has already cleared the link. While pull request previews are
 * off it touches no container: none was started, and one left from before they were turned off sleeps on its own
 * after ten minutes without a visit.
 */
export async function stopPullRequestPreview(env: GatewayEnv, job: PullPreviewJob): Promise<void> {
  if (previewOrigin(env) === undefined) return;
  await generationEntry(env, job.pullRequestId).delete().catch(() => false);
  await containerOf(env, job.pullRequestId).destroy();
}

/**
 * Serves a pull request's preview at its link. The link is the credential: a wrong token, or any host other than the
 * configured preview origin, is 404. While pull request previews are off every link is 404, a rightly signed one
 * included, before any container is looked at. The visitor's cookies and credentials never reach the app, the app can set no
 * cookie, and its pages are sandboxed. A preview whose container has stopped is not woken by a visit: the visitor is
 * told it is asleep, and apps/api clears the link.
 */
export async function servePullRequestPreview(request: Request, env: GatewayEnv): Promise<Response> {
  const incoming = new URL(request.url);
  const origin = previewOrigin(env);
  const match = LINK.exec(incoming.pathname);
  if (origin === undefined || incoming.host !== origin.host || match === null) return notFound();
  const pullRequestId = (match[1] ?? '').toLowerCase();
  const token = (match[2] ?? '').toLowerCase();
  const rest = match[3];
  const secret = env.INTERNAL_GATEWAY_SECRET ?? '';
  if (secret === '' || !UUID.test(pullRequestId) || !sameText(token, await pullPreviewToken(secret, pullRequestId))) {
    return notFound();
  }
  const base = `${PATH_PREFIX}${pullRequestId}/${token}/`;
  if (rest === undefined) {
    return new Response(null, { status: 308, headers: { location: `${base}${incoming.search}` } });
  }

  const container = containerOf(env, pullRequestId);
  const state = await container.getState();
  if (state.status !== 'running' && state.status !== 'healthy') {
    await report(env, pullRequestId, { phase: 'asleep' }).catch(() => undefined);
    return plain(503, 'This preview is asleep. It stops after ten minutes without a visit. Push a commit to the pull request, or close and reopen it, to start it again.');
  }

  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) {
    const lower = name.toLowerCase();
    if (lower === 'cookie' || lower === 'authorization' || lower === 'host' || lower.startsWith('x-gitvise-') || lower.startsWith('cf-')) {
      headers.delete(name);
    }
  }
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  let upstream: Response;
  try {
    upstream = await container.containerFetch(
      new Request(`http://preview${rest}${incoming.search}`, { method: request.method, headers, body: hasBody ? request.body : null, redirect: 'manual' }),
      PREVIEW_APP_PORT,
    );
  } catch {
    return plain(503, 'This preview is not answering yet. Try again in a moment.');
  }
  if (upstream.status === 101) return upstream;

  const outgoing = new Headers(upstream.headers);
  outgoing.delete('set-cookie');
  outgoing.set('content-security-policy', PREVIEW_CSP);
  outgoing.set('x-robots-tag', 'noindex, nofollow');
  outgoing.set('referrer-policy', 'no-referrer');
  // A sandboxed page has no origin, so its own module scripts and fetches are cross-origin requests to this link.
  outgoing.set('access-control-allow-origin', '*');
  const location = outgoing.get('location');
  if (location !== null && location.startsWith('/') && !location.startsWith('//')) {
    outgoing.set('location', `${base}${location.slice(1)}`);
  }
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: outgoing });
}

function containerOf(env: GatewayEnv, pullRequestId: string): PreviewStub {
  return env.PREVIEW_CONTAINER.getByName(pullPreviewContainerName(pullRequestId));
}

function generationEntry(env: GatewayEnv, pullRequestId: string) {
  return env.KV_ENTRIES.getByName(`pull-preview-generation:${pullRequestId.toLowerCase()}`);
}

/** Writes a preview's state through apps/api's signed route, and answers what apps/api did with it. */
async function report(env: GatewayEnv, pullRequestId: string, state: StateReport): Promise<{ stored?: boolean; reason?: string }> {
  return (await signedPost(env, STATE_PATH, { pullRequestId, ...state })) as { stored?: boolean; reason?: string };
}

async function signedPost(env: GatewayEnv, path: string, payload: unknown): Promise<unknown> {
  const body = new TextEncoder().encode(JSON.stringify(payload));
  const headers = await signedInternalHeaders(requireSecret(env), 'POST', path, body);
  const response = await apiContainer(env).fetch(
    new Request(`${CONTAINER_ORIGIN}${path}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body }),
  );
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    throw new PreviewApiError(response.status, `${path} answered ${response.status}: ${detail}`);
  }
  return response.json();
}

/** Compares two short hex strings without stopping at the first difference. */
function sameText(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function notFound(): Response {
  return Response.json({ error: { code: 'NOT_FOUND', message: 'no such route' } }, { status: 404 });
}

function plain(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' },
  });
}
