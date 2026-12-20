import { API_CONTAINER_INSTANCE } from '../api-container';
import type { GatewayEnv } from '../env';
import { signedInternalHeaders } from '../internal/outbound';

/**
 * The cron trigger for the weekly digest: Monday 08:00 UTC. It must be spelled exactly as in `triggers.crons` of the
 * wrangler configs, because the scheduled handler tells the timers apart by this string. The day is named, since
 * Cloudflare numbers the days of the week from Sunday.
 */
export const WEEKLY_DIGEST_CRON = '0 8 * * MON';

/** The container route that runs the digest once. It must match `WEEKLY_DIGEST_RUN_PATH` in apps/api. */
export const WEEKLY_DIGEST_PATH = '/internal/notifications/weekly-digest';
const CONTAINER_ORIGIN = 'http://api-container';
/** One pass over every opted-in member and organization, with an email each. */
const WEEKLY_DIGEST_TIMEOUT_MS = 9 * 60 * 1000;

export type WeeklyDigestOutcome = 'off' | { readonly sent: number; readonly skipped: number; readonly failed: number };

/**
 * Asks apps/api to send the weekly digest. The apps/api container sleeps when idle and its own timers stop with it,
 * so its Monday timer does nothing in the cloud and this call replaces it. The request is signed like every other
 * call from the gateway to the container.
 *
 * apps/api claims each digest under its organization and week before sending, so a timer that fires twice sends
 * once. Nothing is sent when the gateway secret is unset, because the container would refuse the call.
 */
export async function sendWeeklyDigest(env: GatewayEnv): Promise<WeeklyDigestOutcome> {
  const secret = env.INTERNAL_GATEWAY_SECRET ?? '';
  if (secret === '') {
    return 'off';
  }
  const body = new TextEncoder().encode('{}');
  const headers = await signedInternalHeaders(secret, 'POST', WEEKLY_DIGEST_PATH, body);
  const request = new Request(`${CONTAINER_ORIGIN}${WEEKLY_DIGEST_PATH}`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body,
  });
  const container = env.GitViseApiContainer.getByName(API_CONTAINER_INSTANCE);
  const response = await withTimeout(container.fetch(request), WEEKLY_DIGEST_TIMEOUT_MS);
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    throw new Error(`weekly digest answered ${response.status}${detail === '' ? '' : `: ${detail}`}`);
  }
  const reply = (await response.json().catch(() => undefined)) as
    | { sent?: unknown; skipped?: unknown; failed?: unknown }
    | undefined;
  if (typeof reply?.sent !== 'number' || typeof reply.skipped !== 'number' || typeof reply.failed !== 'number') {
    throw new Error('weekly digest reply had no counts');
  }
  return { sent: reply.sent, skipped: reply.skipped, failed: reply.failed };
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('weekly digest timed out')), ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}
