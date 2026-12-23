import { pullRequestPreviewSettings } from '../api-container';
import type { GatewayEnv } from '../env';
import { signedInternalHeaders } from '../internal/outbound';
import {
  CONTAINER_ORIGIN,
  PreviewApiError,
  REPOSITORY_PREVIEW_STATE_PATH,
  apiContainer,
  requireSecret,
  signedPost,
} from './preview-api';
import { previewDetail } from './preview-detail';
import { PREVIEW_APP_PORT, PREVIEW_SUPERVISOR_PORT, type PreviewStub } from './preview-container';
import { durablePreviewUrl, openPreviewLink, type PreviewTarget } from './preview-link';
import type { PreviewPayer, PreviewRefusal } from './preview-meter';
import { claimPreviewSlot, releasePreviewSlot } from './preview-slots';

export { CONTAINER_ORIGIN, PreviewApiError, apiContainer, requireSecret } from './preview-api';
export type { PreviewStub } from './preview-container';

/**
 * The job apps/api queues for a repository's default-branch preview. It sits on the `ci-jobs` queue, which no
 * container processes in the cloud. The gateway runs it here instead, in a PreviewContainer.
 */
export const PREVIEW_JOB_QUEUE = 'ci-jobs';
export const PREVIEW_JOB_NAME = 'repository-preview-start';

/** Must match apps/api's PREVIEW_ARCHIVE_PATH and PREVIEW_STATE_PATH. */
const ARCHIVE_PATH = '/internal/previews/archive';
const STATE_PATH = REPOSITORY_PREVIEW_STATE_PATH;
/** Time for `npm install` and the dev server to answer. The queue's delivery budget is longer than this. */
const READY_TIMEOUT_MS = 8 * 60 * 1000;
const READY_POLL_MS = 3_000;

const SHA = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PreviewJob {
  readonly repoId: string;
  readonly previewId: string;
  readonly commitSha: string;
  readonly workflowFilePath: string;
  /** Who asked for this build, whose spend cap it counts against. */
  readonly memberUserId?: string;
}

/** The job's data, checked. Anything else is a job nothing can run, so the caller drops it. */
export function previewJobOf(data: unknown): PreviewJob | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const record = data as Record<string, unknown>;
  const { repoId, previewId, commitSha, workflowFilePath, memberUserId } = record;
  if (typeof repoId !== 'string' || !UUID.test(repoId)) return undefined;
  if (typeof previewId !== 'string' || !UUID.test(previewId)) return undefined;
  if (typeof commitSha !== 'string' || !SHA.test(commitSha)) return undefined;
  if (typeof workflowFilePath !== 'string' || workflowFilePath.length === 0) return undefined;
  return { repoId, previewId, commitSha, workflowFilePath, ...(typeof memberUserId === 'string' && memberUserId !== '' ? { memberUserId } : {}) };
}

/**
 * The preview cannot succeed on any retry. apps/api answered 404 for it: the repository or its commit is gone. The
 * queue settles the job as unrecoverable and does not retry it.
 */
export class PreviewUnrecoverable extends Error {}

/** A 404 from apps/api is permanent. Every other failure stays an ordinary error, which the queue retries. */
function permanentIfNotFound(error: unknown): unknown {
  if (error instanceof PreviewApiError && error.status === 404) {
    return new PreviewUnrecoverable(error.message);
  }
  return error;
}

type StartingReply = { readonly private?: unknown; readonly payer?: unknown };

type RepositoryState =
  | { readonly port: null; readonly phase: 'starting'; readonly commitSha: string }
  | { readonly port: null; readonly phase: 'failed'; readonly reason?: PreviewRefusal }
  | { readonly port: number; readonly url: string };

function payerOf(value: unknown): PreviewPayer | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { type, id } = value as Record<string, unknown>;
  if ((type !== 'org' && type !== 'user') || typeof id !== 'string' || id === '') return undefined;
  return { type, id };
}

/**
 * Starts a repository's default-branch preview at a commit. It reports `starting`, and apps/api answers who pays
 * and whether the repository is private. It then claims a place and begins the metered run, as a pull request's
 * preview does, reads the commit from apps/api, unpacks it into a PreviewContainer, starts the preview command, and
 * reports that the app answers, with the link on the preview host it is served at, or `failed`.
 *
 * While previews are off (`pullRequestPreviewSettings`, the one switch for both kinds) it does nothing and returns.
 *
 * Throws `PreviewUnrecoverable` when apps/api says the repository or commit does not exist, and any other error when
 * the preview cannot start, so the queue retries it.
 */
export async function runRepositoryPreview(env: GatewayEnv, job: PreviewJob): Promise<void> {
  const origin = pullRequestPreviewSettings(env)?.origin;
  if (origin === undefined) return;
  let starting: StartingReply;
  try {
    starting = (await reportState(env, job.repoId, { port: null, phase: 'starting', commitSha: job.commitSha })) as StartingReply;
  } catch (error: unknown) {
    throw permanentIfNotFound(error);
  }
  const payer = payerOf(starting.payer);
  if (payer === undefined || typeof starting.private !== 'boolean') {
    await reportState(env, job.repoId, { port: null, phase: 'failed' }).catch(() => undefined);
    throw new PreviewUnrecoverable('apps/api did not say who pays for this preview, or whether its repository is private');
  }
  const target: PreviewTarget = { kind: 'repo', id: job.repoId.toLowerCase() };
  const container = env.PREVIEW_CONTAINER.getByName(job.previewId);
  const claimed = await claimPreviewSlot(env.D1, {
    container: job.previewId,
    kind: 'repo',
    targetId: target.id,
    repoId: job.repoId,
    payerKey: `${payer.type}:${payer.id}`,
    now: Date.now(),
  });
  if (!claimed) {
    await reportState(env, job.repoId, { port: null, phase: 'failed', reason: 'limit-reached' });
    return;
  }
  const admitted = await container.beginRun({
    kind: 'repo',
    targetId: target.id,
    repoId: job.repoId,
    payer,
    container: job.previewId,
    ...(job.memberUserId === undefined ? {} : { memberUserId: job.memberUserId }),
  });
  if (!admitted.ok) {
    await releasePreviewSlot(env.D1, job.previewId);
    await reportState(env, job.repoId, { port: null, phase: 'failed', reason: admitted.reason });
    return;
  }
  try {
    const archive = await fetchArchive(env, job);
    await container.startAndWaitForPorts(PREVIEW_SUPERVISOR_PORT);
    await supervisorCall(container, '/workspace', archive, 'application/x-tar');
    await supervisorCall(
      container,
      '/start',
      new TextEncoder().encode(JSON.stringify({ workflowFilePath: job.workflowFilePath })),
      'application/json',
    );
    await waitForApp(container);
    const record = await openPreviewLink(env, target, { container: job.previewId, private: starting.private });
    const url = await durablePreviewUrl(requireSecret(env), origin, target, record);
    await reportState(env, job.repoId, { port: PREVIEW_APP_PORT, url });
  } catch (error: unknown) {
    await reportState(env, job.repoId, { port: null, phase: 'failed' }).catch(() => undefined);
    await container.endRun('failed').catch(() => undefined);
    throw permanentIfNotFound(error);
  }
}

export async function fetchArchive(env: GatewayEnv, job: Pick<PreviewJob, 'repoId' | 'commitSha'>): Promise<Uint8Array> {
  const path = `${ARCHIVE_PATH}?repoId=${job.repoId}&commit=${job.commitSha}`;
  const headers = await signedInternalHeaders(requireSecret(env), 'GET', path, new Uint8Array());
  const response = await apiContainer(env).fetch(new Request(`${CONTAINER_ORIGIN}${path}`, { method: 'GET', headers }));
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    throw new PreviewApiError(response.status, `archive answered ${response.status}: ${detail}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

/** Writes the preview's state through apps/api's signed route. A failed write is an error, so the queue retries. */
function reportState(env: GatewayEnv, repoId: string, state: RepositoryState): Promise<unknown> {
  return signedPost(env, STATE_PATH, { repoId, ...state });
}

export async function supervisorCall(
  container: PreviewStub,
  path: string,
  body: Uint8Array,
  contentType: string,
): Promise<void> {
  const response = await container.containerFetch(
    new Request(`http://preview${path}`, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body,
    }),
    PREVIEW_SUPERVISOR_PORT,
  );
  if (!response.ok) {
    throw new Error(`preview ${path} answered ${response.status}: ${(await response.text().catch(() => '')).slice(0, 300)}`);
  }
}

/** The app itself exited, or never answered. Every other failure of a build is the preview system's own. */
export class PreviewAppFailed extends Error {
  /** The message is ours and may be logged. `detail` holds the app's output and may not. */
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
  }
}

/**
 * What npm, yarn and pnpm print when the registry or the network failed them, and what any tool prints on a full disk.
 * An app's install runs inside its preview command, so these exit it as a fault of its own would.
 */
const INSTALL_FAULT =
  /ENOSPC|no space left on device|\bnpm (?:ERR!|error) (?:code (?:E5\d\d|E429|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|ERR_SOCKET_TIMEOUT|ECONNABORTED|EPIPE|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)\b|network\b)|registry\.(?:yarnpkg\.com|npmjs\.org)\S{0,300}: (?:ESOCKETTIMEDOUT|ETIMEDOUT|ECONNRESET|Request failed)|ERR_PNPM_(?:META_)?FETCH_(?:FAIL|5\d\d|429)/i;

/** The output is the app's own, so only its end is read: the install's error is there, and the cost is bounded. */
const FAULT_SEARCH_CHARS = 20_000;
const installFaulted = (output: string): boolean => INSTALL_FAULT.test(output.slice(-FAULT_SEARCH_CHARS));

type SupervisorNotReady = { readonly ready?: unknown; readonly exitCode?: unknown; readonly logs?: unknown; readonly reason?: unknown; readonly firstPageStatus?: unknown; readonly failed?: unknown };

/** The supervisor's own answer to `/ready`, or nothing: the container library answers errors of its own in text. */
function supervisorSaid(text: string): SupervisorNotReady | undefined {
  try {
    const body = JSON.parse(text) as SupervisorNotReady | null;
    return body !== null && body.ready === false ? body : undefined;
  } catch {
    return undefined;
  }
}

async function appLogs(container: PreviewStub): Promise<string> {
  const response = await container.containerFetch(new Request('http://preview/logs'), PREVIEW_SUPERVISOR_PORT);
  return response.ok ? response.text() : '';
}

/**
 * Polls the supervisor until the app answers. A preview that exits, or never answers in time, is an error:
 * `PreviewAppFailed` only when the supervisor still says so of the app, and nothing shows that its install failed for
 * a reason outside it. A build that a newer one has overtaken (`overtaken`) stops waiting at its next poll.
 */
export async function waitForApp(container: PreviewStub, overtaken?: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    const response = await container.containerFetch(new Request('http://preview/ready'), PREVIEW_SUPERVISOR_PORT);
    if (response.ok) return;
    const text = await response.text().catch(() => '');
    const said = supervisorSaid(text);
    if (response.status === 500) {
      // The answer holds the app's output, so none of it goes into a message that would be logged.
      const exited = 'the preview exited';
      const logs = typeof said?.logs === 'string' ? said.logs : '';
      if (typeof said?.exitCode !== 'number' || installFaulted(logs)) throw new Error(exited);
      const all = await appLogs(container).catch(() => '');
      throw new PreviewAppFailed(exited, previewDetail(all || logs, said.exitCode));
    }
    // An app that listens and answers its first page with an error for too long (preview/readiness.mjs).
    const status = said?.firstPageStatus;
    const erred = typeof status === 'number' && Number.isInteger(status) && status >= 500 && status <= 599;
    const lead = erred ? `The first page answers with an error (${status}).` : undefined;
    const gaveUp = erred && said?.failed === true;
    if (gaveUp || Date.now() >= deadline) {
      const late = gaveUp ? 'the preview answers its first page with an error' : 'the preview did not answer in time';
      // "not started" comes from a container that was replaced while the app was being waited for.
      if (said === undefined || said.reason === 'not started') throw new Error(late);
      const logs = await appLogs(container);
      if (installFaulted(logs)) throw new Error(late);
      throw new PreviewAppFailed(late, previewDetail(logs, undefined, lead));
    }
    if (overtaken !== undefined && (await overtaken())) return;
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
  }
}
