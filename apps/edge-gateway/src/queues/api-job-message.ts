/** Queue for jobs the apps/api container runs. Its consumer delivers each message to `GitViseApiContainer`. */
export const API_JOBS_QUEUE = 'gitvise-api-jobs';

/**
 * Whether a delivered batch came from the apps/api job queue. Staging has its own queue under the same name with a
 * `-staging` suffix (see scripts/staging-config.mjs), and one Worker build serves both.
 */
export function isApiJobsQueue(name: string): boolean {
  return name === API_JOBS_QUEUE || name === `${API_JOBS_QUEUE}-staging`;
}

/** Whether a batch is what that queue gave up on: its dead-letter queue, in production or staging. */
export function isApiJobsDeadLetterQueue(name: string): boolean {
  return name.endsWith('-dlq') && isApiJobsQueue(name.slice(0, -'-dlq'.length));
}

/**
 * One job on the apps/api queue. `queue` is the BullMQ queue name the apps/api processor is registered under, so one
 * Cloudflare Queue carries every queue. `parentJobId` is set for a flow child. When this job completes, the gateway
 * counts it toward its parent, and the parent is enqueued once every child has completed.
 */
export interface ApiJobMessage {
  readonly queue: string;
  readonly jobName: string;
  readonly jobId: string;
  readonly data: unknown;
  readonly maxAttempts: number;
  readonly parentJobId?: string;
}

/**
 * What apps/api answers to a delivery. `no-processor` means no processor is registered yet, so the job waits. `busy`
 * means the job found no free sandbox and ran nothing, so it waits too and has used no attempt.
 */
export type DeliveryStatus = 'completed' | 'unrecoverable' | 'no-processor' | 'busy';
