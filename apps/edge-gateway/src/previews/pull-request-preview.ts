import { pullRequestPreviewSettings } from '../api-container';
import type { GatewayEnv } from '../env';
import { PULL_PREVIEW_STATE_PATH, PreviewApiError, requireSecret, signedPost } from './preview-api';
import { PREVIEW_SUPERVISOR_PORT, type PreviewStub } from './preview-container';
import { previewDetail } from './preview-detail';
import { closePreviewLink, durablePreviewUrl, openPreviewLink, readPreviewLink, type PreviewTarget } from './preview-link';
import type { PreviewPayer, PreviewRefusal } from './preview-meter';
import { claimPreviewSlot, releasePreviewSlot } from './preview-slots';
import { PreviewAppFailed, PreviewUnrecoverable, fetchArchive, supervisorCall, waitForApp } from './repository-preview';

/**
 * A pull request's preview in the cloud. apps/api queues `pull-request-preview-start` on `ci-jobs` when a pull
 * request opens, reopens, or its head branch is pushed, and `preview-stop` when it closes or merges. No container
 * processes either name here, so the gateway runs them: it builds the head commit in the pull request's own
 * PreviewContainer, the same image and supervisor a repository's preview uses. The app is served by the preview host
 * Worker, at a link bound to this opening of the pull request (see preview-link.ts and preview-serve.ts).
 */
export const PULL_PREVIEW_START_JOB = 'pull-request-preview-start';
export const PULL_PREVIEW_STOP_JOB = 'preview-stop';

/** Must match apps/api's PULL_PREVIEW_START_PATH. */
const START_PATH = '/internal/previews/pull/start';
const STATE_PATH = PULL_PREVIEW_STATE_PATH;

/** How long a build's claim on its pull request is remembered. Longer than any build runs. */
const GENERATION_TTL_MS = 60 * 60 * 1000;

/**
 * How long a build waits before it starts, to see whether a newer push has replaced it. A burst of pushes then
 * builds once, at the last head. Tests set it to zero.
 */
export const previewTiming = { debounceMs: 3_000, reportRetryMs: 2_000 };

/** How often a report no later attempt will replace is written before it is given up. */
const FINAL_REPORT_TRIES = 3;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The supervisor answers 422 to `/start` when the commit declares no preview and has no package.json start script. */
const NOTHING_TO_START = /^preview \/start answered 422\b/;
class NothingToStart extends Error {
  /** Why, in the supervisor's own words: no start script, or what is wrong with the workflow file's preview. */
  constructor(readonly detail: string | undefined) {
    super('the commit has nothing to start');
  }
}

/** The `error` of the supervisor's JSON answer, out of `supervisorCall`'s message. */
function saidWhy(message: string): string | undefined {
  try {
    const { error } = JSON.parse(message.slice(message.indexOf('{'))) as { error?: unknown };
    return typeof error === 'string' ? previewDetail(error) : undefined;
  } catch {
    return undefined;
  }
}

export interface PullPreviewJob {
  readonly pullRequestId: string;
  /** Who asked for this build, whose spend cap it counts against. */
  readonly memberUserId?: string;
}

/** The job's data, checked. Anything else is a job nothing can run, so the caller drops it. */
export function pullPreviewJobOf(data: unknown): PullPreviewJob | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const { pullRequestId, memberUserId } = data as Record<string, unknown>;
  if (typeof pullRequestId !== 'string' || !UUID.test(pullRequestId)) return undefined;
  return { pullRequestId, ...(typeof memberUserId === 'string' && memberUserId !== '' ? { memberUserId } : {}) };
}

/** The PreviewContainer of one pull request. The prefix keeps it apart from a repository's preview id. */
export function pullPreviewContainerName(pullRequestId: string): string {
  return `pr-${pullRequestId.toLowerCase()}`;
}

/**
 * The origin previews are served on, or undefined while pull request previews are off (see
 * `pullRequestPreviewSettings`). Nothing in this file builds, stops or reports a preview without one: the app's
 * pages are untrusted, so the operator chooses the host they appear under, and turns the feature on by doing so.
 */
function previewOrigin(env: GatewayEnv): URL | undefined {
  return pullRequestPreviewSettings(env)?.origin;
}

const targetOf = (pullRequestId: string): PreviewTarget => ({ kind: 'pull', id: pullRequestId.toLowerCase() });

/**
 * The link a pull request's preview answers on: undefined while pull request previews are off, and while the pull
 * request has no preview (never built, or closed since). For a private repository this link alone opens nothing.
 */
export async function pullPreviewUrl(env: GatewayEnv, pullRequestId: string): Promise<string | undefined> {
  const origin = previewOrigin(env);
  if (origin === undefined) return undefined;
  const record = await readPreviewLink(env, targetOf(pullRequestId));
  if (record === undefined) return undefined;
  return durablePreviewUrl(requireSecret(env), origin, targetOf(pullRequestId), record);
}

type BeginReply =
  | { readonly run: false; readonly reason?: string }
  | {
      readonly run: true;
      readonly repoId: string;
      readonly commitSha: string;
      readonly workflowFilePath: string;
      /** Whether the repository is private: its preview then needs a viewer link. */
      readonly private: boolean;
      /** Whose Usage Credits pay for the runtime: the repository's owner. */
      readonly payer: PreviewPayer;
    };

type StateReport =
  | { readonly phase: 'ready'; readonly commitSha: string; readonly url: string }
  /**
   * `final` says no further attempt follows, so apps/api does not wait for one. `detail` is the end of a failed app's
   * output (see preview-detail.ts), or why there was nothing to start.
   */
  | {
      readonly phase: 'failed';
      readonly commitSha: string;
      readonly final?: true;
      readonly reason?: 'nothing-to-start';
      readonly detail?: string;
    }
  /** `unavailable` is a fault of the preview system, which says nothing about the app. */
  | { readonly phase: 'refused'; readonly commitSha: string; readonly reason: PreviewRefusal | 'unavailable' };

function payerOf(value: unknown): PreviewPayer | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { type, id } = value as Record<string, unknown>;
  if ((type !== 'org' && type !== 'user') || typeof id !== 'string' || id === '') return undefined;
  return { type, id };
}

/**
 * Builds a pull request's preview. It asks apps/api what to build (the head as it is now, so a job that waited builds
 * the newest commit), and apps/api answers only for a pull request that may have one: its author has write access,
 * or a member approved this head. Then, in order:
 *
 *  - it waits a moment, and gives way if a newer push has queued a newer build;
 *  - it claims a place, and reports `refused` (limit reached) when the repository or account has none left;
 *  - it begins the metered run, and reports `refused` (no credits) when the owner's balance cannot cover it;
 *  - it unpacks the commit into the pull request's container, starts the app, and reports `ready` with the link,
 *    `failed` when the app exited or did not answer (final: the same commit is not built again), or `refused`
 *    (unavailable) when the fault is this system's.
 *
 * While pull request previews are off it does nothing and returns: no call to apps/api, no container, no report. A
 * start job that was queued before they were turned off therefore settles as done, and the pull request keeps the
 * status it had.
 *
 * Throws `PreviewUnrecoverable` when apps/api does not know the pull request, and any other error when the preview
 * system failed the build, so the queue retries it. A failure of the app itself is not retried, and is charged once.
 */
export async function runPullRequestPreview(env: GatewayEnv, job: PullPreviewJob): Promise<void> {
  const origin = previewOrigin(env);
  if (origin === undefined) return;
  const target = targetOf(job.pullRequestId);
  let begin: BeginReply;
  try {
    begin = (await signedPost(env, START_PATH, { pullRequestId: job.pullRequestId })) as BeginReply;
  } catch (error: unknown) {
    throw error instanceof PreviewApiError && error.status === 404 ? new PreviewUnrecoverable(error.message) : error;
  }
  const name = pullPreviewContainerName(job.pullRequestId);
  const container = containerOf(env, job.pullRequestId);
  if (begin.run !== true) {
    // Closed or merged: its container must not stay up, and its link must stop working. Any other reason started
    // nothing, so there is nothing to stop.
    if (begin.reason === 'closed') await retire(env, job.pullRequestId);
    return;
  }
  const payer = payerOf(begin.payer);
  if (payer === undefined || typeof begin.private !== 'boolean') {
    throw new PreviewUnrecoverable('apps/api did not say who pays for this preview, or whether its repository is private');
  }

  // The newest build of a pull request owns its container and its status. An older one that is still running stops
  // at its next step and reports nothing.
  const generation = crypto.randomUUID();
  await generationEntry(env, job.pullRequestId).put(generation, { ttlMs: GENERATION_TTL_MS });
  const overtaken = async (): Promise<boolean> => (await generationEntry(env, job.pullRequestId).get()) !== generation;
  if (previewTiming.debounceMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, previewTiming.debounceMs));
  }
  if (await overtaken()) return;

  // This head is already built and still running: a second job for it (two pushes close together, a redelivery)
  // builds nothing, and says ready again, because apps/api marked the preview starting when it was asked.
  const existing = await readPreviewLink(env, target);
  if (existing !== undefined && (await builtEntry(env, job.pullRequestId).get()) === begin.commitSha && (await isRunning(container))) {
    const again = await report(env, job.pullRequestId, {
      phase: 'ready',
      commitSha: begin.commitSha,
      url: await durablePreviewUrl(requireSecret(env), origin, target, existing),
    });
    if (again.reason === 'closed') await retire(env, job.pullRequestId);
    return;
  }

  const refuse = async (reason: PreviewRefusal): Promise<void> => {
    await report(env, job.pullRequestId, { phase: 'refused', commitSha: begin.commitSha, reason });
  };
  const claimed = await claimPreviewSlot(env.D1, {
    container: name,
    kind: 'pull',
    targetId: target.id,
    repoId: begin.repoId,
    payerKey: `${payer.type}:${payer.id}`,
    now: Date.now(),
  });
  if (!claimed) {
    await refuse('limit-reached');
    return;
  }
  const admitted = await container.beginRun({
    kind: 'pull',
    targetId: target.id,
    repoId: begin.repoId,
    payer,
    container: name,
    ...(job.memberUserId === undefined ? {} : { memberUserId: job.memberUserId }),
  });
  if (!admitted.ok) {
    await releasePreviewSlot(env.D1, name);
    await refuse(admitted.reason);
    return;
  }
  const record = await openPreviewLink(env, target, { container: name, private: begin.private });
  const url = await durablePreviewUrl(requireSecret(env), origin, target, record);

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
      const message = error instanceof Error ? error.message : '';
      throw NOTHING_TO_START.test(message) ? new NothingToStart(saidWhy(message)) : error;
    });
    await waitForApp(container, overtaken);
  } catch (error: unknown) {
    if (!(await overtaken().catch(() => false))) {
      const state: StateReport =
        error instanceof PreviewAppFailed
          ? { phase: 'failed', commitSha: begin.commitSha, final: true, ...(error.detail === undefined ? {} : { detail: error.detail }) }
          : error instanceof NothingToStart
            ? {
                phase: 'failed',
                commitSha: begin.commitSha,
                reason: 'nothing-to-start',
                ...(error.detail === undefined ? {} : { detail: error.detail }),
              }
            : { phase: 'refused', commitSha: begin.commitSha, reason: 'unavailable' };
      // Nothing is served from a build that failed, so its container must not keep running, or keep being charged.
      await container.endRun('failed').catch(() => undefined);
      await (settles(error) ? reportAgain(env, job.pullRequestId, state) : report(env, job.pullRequestId, state)).catch(
        () => undefined,
      );
    }
    if (settles(error)) return;
    throw error;
  }
  if (await overtaken()) return;
  await builtEntry(env, job.pullRequestId).put(begin.commitSha, { ttlMs: GENERATION_TTL_MS * 2 });
  const stored = await report(env, job.pullRequestId, { phase: 'ready', commitSha: begin.commitSha, url });
  if (stored.reason === 'closed') await retire(env, job.pullRequestId);
}

/**
 * Removes a pull request's preview: its container, its place, and its link, which stops working from here on.
 * apps/api has already cleared the link from the pull request. While pull request previews are off it touches
 * nothing: no container was started, and one left from before they were turned off stops on its own.
 */
export async function stopPullRequestPreview(env: GatewayEnv, job: PullPreviewJob): Promise<void> {
  if (previewOrigin(env) === undefined) return;
  await generationEntry(env, job.pullRequestId).delete().catch(() => false);
  await retire(env, job.pullRequestId);
}

async function retire(env: GatewayEnv, pullRequestId: string): Promise<void> {
  await closePreviewLink(env, targetOf(pullRequestId)).catch(() => undefined);
  await builtEntry(env, pullRequestId).delete().catch(() => false);
  await containerOf(env, pullRequestId).endRun('closed');
  await releasePreviewSlot(env.D1, pullPreviewContainerName(pullRequestId)).catch(() => undefined);
}

function containerOf(env: GatewayEnv, pullRequestId: string): PreviewStub {
  return env.PREVIEW_CONTAINER.getByName(pullPreviewContainerName(pullRequestId));
}

/** The head commit the pull request's running preview was built from. */
function builtEntry(env: GatewayEnv, pullRequestId: string) {
  return env.KV_ENTRIES.getByName(`pull-preview-built:${pullRequestId.toLowerCase()}`);
}

async function isRunning(container: PreviewStub): Promise<boolean> {
  const state = await container.getState();
  return state.status === 'running' || state.status === 'healthy';
}

function generationEntry(env: GatewayEnv, pullRequestId: string) {
  return env.KV_ENTRIES.getByName(`pull-preview-generation:${pullRequestId.toLowerCase()}`);
}

/** No preview to run in this commit, or an app that does not start: the same commit fails the same way. */
function settles(error: unknown): boolean {
  return error instanceof NothingToStart || error instanceof PreviewAppFailed;
}

/**
 * `report`, tried again after a short wait while apps/api cannot take it. For a job that settles: nothing else would
 * ever say how it ended. apps/api refusing the report (a 4xx) is an answer, and is not asked again.
 */
async function reportAgain(env: GatewayEnv, pullRequestId: string, state: StateReport): Promise<void> {
  for (let tries = 1; ; tries += 1) {
    try {
      await report(env, pullRequestId, state);
      return;
    } catch (error: unknown) {
      if (tries >= FINAL_REPORT_TRIES || (error instanceof PreviewApiError && error.status < 500)) throw error;
      await new Promise((resolve) => setTimeout(resolve, previewTiming.reportRetryMs));
    }
  }
}

/** Writes a preview's state through apps/api's signed route, and answers what apps/api did with it. */
async function report(env: GatewayEnv, pullRequestId: string, state: StateReport): Promise<{ stored?: boolean; reason?: string }> {
  const send = async (body: StateReport) =>
    (await signedPost(env, STATE_PATH, { pullRequestId, ...body })) as { stored?: boolean; reason?: string };
  // A deploy runs an older apps/api beside this gateway for some minutes. It rejects what it does not know, so it is
  // told what it does: first without the detail, then without the new reason, then, for a release older still, that
  // the preview failed and no more.
  const forms: StateReport[] = [state];
  if (state.phase === 'failed') {
    const { detail, reason, ...known } = state;
    if (detail !== undefined && reason !== undefined) forms.push({ ...known, reason });
    if (detail !== undefined && known.final === true) forms.push(known);
  }
  const bare = state.phase !== 'ready' && (state.phase === 'refused' ? state.reason === 'unavailable' : state.final === true || state.reason !== undefined);
  if (bare) forms.push({ phase: 'failed', commitSha: state.commitSha });
  for (let i = 0; ; i += 1) {
    try {
      return await send(forms[i]!);
    } catch (error: unknown) {
      if (i + 1 >= forms.length || !(error instanceof PreviewApiError) || error.status !== 400) throw error;
    }
  }
}
