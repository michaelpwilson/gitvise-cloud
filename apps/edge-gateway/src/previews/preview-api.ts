import { API_CONTAINER_INSTANCE } from '../api-container';
import type { GatewayEnv } from '../env';
import { signedInternalHeaders } from '../internal/outbound';
import type { PreviewKind } from './preview-link';
import type { PreviewEndReason } from './preview-meter';

/** The gateway's signed calls to apps/api about previews. Each path must match the one apps/api serves. */
export const CONTAINER_ORIGIN = 'http://api-container';
export const PULL_PREVIEW_STATE_PATH = '/internal/previews/pull/state';
export const REPOSITORY_PREVIEW_STATE_PATH = '/internal/previews/state';

/** apps/api answered a preview request with a non-2xx status. The status decides whether a retry can help. */
export class PreviewApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function apiContainer(env: GatewayEnv) {
  return env.GitViseApiContainer.getByName(API_CONTAINER_INSTANCE);
}

export function requireSecret(env: GatewayEnv): string {
  const secret = env.INTERNAL_GATEWAY_SECRET ?? '';
  if (secret === '') throw new Error('preview is not configured: INTERNAL_GATEWAY_SECRET is unset');
  return secret;
}

export async function signedPost(env: GatewayEnv, path: string, payload: unknown): Promise<unknown> {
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

/**
 * Tells apps/api a preview's container has stopped, and why, so the page stops showing a link that no longer
 * answers. The container sends this once, when it stops (PreviewContainer.onStop). A visit to a stopped preview
 * sends nothing.
 */
export async function reportPreviewStopped(
  env: GatewayEnv,
  run: { readonly kind: PreviewKind; readonly targetId: string },
  reason: PreviewEndReason,
): Promise<void> {
  if (run.kind === 'pull') {
    await signedPost(env, PULL_PREVIEW_STATE_PATH, { pullRequestId: run.targetId, phase: 'asleep', reason });
    return;
  }
  await signedPost(env, REPOSITORY_PREVIEW_STATE_PATH, { repoId: run.targetId, port: null, reason });
}
