import type { PreviewContainer } from './preview-container';
import { API_CONTAINER_INSTANCE } from '../api-container';
import type { GatewayEnv } from '../env';
import { signedInternalHeaders } from '../internal/outbound';
import { PREVIEW_APP_PORT, PREVIEW_SUPERVISOR_PORT } from './preview-container';

/**
 * The job apps/api queues for a repository's default-branch preview. It sits on the `ci-jobs` queue, which no
 * container processes in the cloud. The gateway runs it here instead, in a PreviewContainer.
 */
export const PREVIEW_JOB_QUEUE = 'ci-jobs';
export const PREVIEW_JOB_NAME = 'repository-preview-start';

/** Must match apps/api's PREVIEW_ARCHIVE_PATH and PREVIEW_STATE_PATH. */
const ARCHIVE_PATH = '/internal/previews/archive';
const STATE_PATH = '/internal/previews/state';
const CONTAINER_ORIGIN = 'http://api-container';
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
}

/** The job's data, checked. Anything else is a job nothing can run, so the caller drops it. */
export function previewJobOf(data: unknown): PreviewJob | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const record = data as Record<string, unknown>;
  const { repoId, previewId, commitSha, workflowFilePath } = record;
  if (typeof repoId !== 'string' || !UUID.test(repoId)) return undefined;
  if (typeof previewId !== 'string' || !UUID.test(previewId)) return undefined;
  if (typeof commitSha !== 'string' || !SHA.test(commitSha)) return undefined;
  if (typeof workflowFilePath !== 'string' || workflowFilePath.length === 0) return undefined;
  return { repoId, previewId, commitSha, workflowFilePath };
}

type PreviewStub = DurableObjectStub<PreviewContainer>;

/**
 * Starts a repository's default-branch preview at a commit. It reads the commit from apps/api, unpacks it into a
 * PreviewContainer, starts the preview command, and reports `starting`, then `running` on the app's port, or `failed`.
 * Throws when the preview cannot start, so the queue can retry it.
 */
export async function runRepositoryPreview(env: GatewayEnv, job: PreviewJob): Promise<void> {
  await reportState(env, job.repoId, { port: null, phase: 'starting', commitSha: job.commitSha });
  try {
    const archive = await fetchArchive(env, job);
    const container = env.PREVIEW_CONTAINER.getByName(job.previewId);
    await container.startAndWaitForPorts(PREVIEW_SUPERVISOR_PORT);
    await supervisorCall(container, '/workspace', archive, 'application/x-tar');
    await supervisorCall(
      container,
      '/start',
      new TextEncoder().encode(JSON.stringify({ workflowFilePath: job.workflowFilePath })),
      'application/json',
    );
    await waitForApp(container);
    await reportState(env, job.repoId, { port: PREVIEW_APP_PORT });
  } catch (error: unknown) {
    await reportState(env, job.repoId, { port: null, phase: 'failed' }).catch(() => undefined);
    throw error;
  }
}

async function fetchArchive(env: GatewayEnv, job: PreviewJob): Promise<Uint8Array> {
  const path = `${ARCHIVE_PATH}?repoId=${job.repoId}&commit=${job.commitSha}`;
  const headers = await signedInternalHeaders(requireSecret(env), 'GET', path, new Uint8Array());
  const response = await apiContainer(env).fetch(new Request(`${CONTAINER_ORIGIN}${path}`, { method: 'GET', headers }));
  if (!response.ok) {
    throw new Error(`archive answered ${response.status}: ${(await response.text().catch(() => '')).slice(0, 300)}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

/** Writes the preview's state through apps/api's signed route. A failed write is an error, so the queue retries. */
async function reportState(
  env: GatewayEnv,
  repoId: string,
  state: { readonly port: number | null; readonly phase?: 'starting' | 'failed'; readonly commitSha?: string },
): Promise<void> {
  const body = new TextEncoder().encode(JSON.stringify({ repoId, ...state }));
  const headers = await signedInternalHeaders(requireSecret(env), 'POST', STATE_PATH, body);
  const response = await apiContainer(env).fetch(
    new Request(`${CONTAINER_ORIGIN}${STATE_PATH}`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body,
    }),
  );
  if (!response.ok) {
    throw new Error(`preview state answered ${response.status}`);
  }
}

async function supervisorCall(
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

/** Polls the supervisor until the app answers. A preview that exits, or never answers in time, is an error. */
async function waitForApp(container: PreviewStub): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    const response = await container.containerFetch(new Request('http://preview/ready'), PREVIEW_SUPERVISOR_PORT);
    if (response.ok) return;
    const text = await response.text().catch(() => '');
    if (response.status === 500) throw new Error(`the preview exited: ${text.slice(0, 500)}`);
    if (Date.now() >= deadline) throw new Error('the preview did not answer in time');
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
  }
}

function apiContainer(env: GatewayEnv) {
  return env.GitViseApiContainer.getByName(API_CONTAINER_INSTANCE);
}

function requireSecret(env: GatewayEnv): string {
  const secret = env.INTERNAL_GATEWAY_SECRET ?? '';
  if (secret === '') throw new Error('preview is not configured: INTERNAL_GATEWAY_SECRET is unset');
  return secret;
}
