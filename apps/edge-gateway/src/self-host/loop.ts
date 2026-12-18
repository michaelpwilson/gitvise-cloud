import type { GatewayEnv } from '../env';
import { enqueueJob, type EnqueueJobInput, type EnqueueOutcome } from '../queues/api-jobs';
import { selfHostContainerEnv } from './settings';

export { selfHostContainerEnv, type SelfHostContainerEnv } from './settings';

/** The queue and job name apps/api's loop processor is registered under. Keep in step with libs/automation in gitvise. */
export const SELF_HOST_LOOP_QUEUE = 'self-host-loop';
export const SELF_HOST_TICK_JOB = 'self-host-tick';

const TICK_MS = 15 * 60 * 1000;

/**
 * Wakes the loop in which this instance builds itself. The apps/api container sleeps when idle and
 * its own timers stop with it, so the gateway's timer sends one job per quarter hour instead. The
 * job moves the loop one step; apps/api decides what that step is, and whether to take it at all.
 *
 * The job id is the quarter hour, so a timer that fires twice sends once. Nothing is sent unless
 * both the workspace and the repository are named.
 */
export async function wakeSelfHostLoop(
  env: GatewayEnv,
  now: Date = new Date(),
  enqueue: (env: GatewayEnv, input: EnqueueJobInput) => Promise<EnqueueOutcome> = enqueueJob,
): Promise<'off' | 'sent' | 'duplicate'> {
  const settings = selfHostContainerEnv(env);
  if (settings.SELF_HOST_REPOSITORY_ID === undefined || settings.SELF_HOST_WORKSPACE_ID === undefined) {
    return 'off';
  }
  const slot = Math.floor(now.getTime() / TICK_MS);
  const outcome = await enqueue(env, {
    queue: SELF_HOST_LOOP_QUEUE,
    jobName: SELF_HOST_TICK_JOB,
    jobId: `${SELF_HOST_TICK_JOB}:${slot}`,
    data: {},
    attempts: 1,
  });
  return outcome.created ? 'sent' : 'duplicate';
}
