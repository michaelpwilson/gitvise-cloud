import { runDeletionUpkeep } from './deletion/cron';
import {
  createSwarmDeadLetterConsumer,
  createSwarmTaskConsumer,
  type SwarmTaskHandler,
  type SwarmTaskMessage,
} from '@galelight/adapter-cloudflare';
import { app } from './app';
import { createEdgeServices } from './composition';
import type { GatewayEnv } from './env';
import { createBaselineHandlers } from './swarm/handlers';
import { API_BUILD_QUEUES, createApiBuildHandlers, recordAttempt } from './swarm/api-build-handler';
import { isSwarmDeadLetterQueue } from './swarm/swarm-queue-name';
import { expireTeamGrace } from './billing/credit-events';
import { retirePenceBalances } from './billing/pence-retirement';
import { billStorage } from './billing/storage-billing';
import { createUsageCreditsStore, sweepUsageCredits, usageCreditsEnforced } from './billing/usage-credits';
import { pruneExpiredSessions } from './auth/sessions';
import { deliverApiJobs, deliverDeadApiJobs } from './queues/api-jobs';
import { isApiJobsDeadLetterQueue, isApiJobsQueue, type ApiJobMessage } from './queues/api-job-message';
import { wakeSelfHostLoop } from './self-host/loop';
import { WEEKLY_DIGEST_CRON, sendWeeklyDigest } from './notifications/weekly-digest';

// Classes wrangler binds by name. They must be exported from the entry module.
export {
  GitViseSandbox,
  RealtimeRoom,
  SwarmFlowState,
  SwarmFlowWorkflow,
  WorktreeMutex,
} from '@galelight/adapter-cloudflare';
export { BillingGuardDurableObject } from './billing/billing-guard';
export { GatewayKvEntry } from './kv/gateway-kv-entry';
export { GitViseApiContainer } from './api-container';
export { PreviewContainer } from './previews/preview-container';
// The Containers library's egress proxy. PreviewContainer's host allowlist is enforced through it.
export { ContainerProxy } from '@cloudflare/containers';
// The preview host Worker's way in (gitvise-cloud apps/preview-host). It serves previews and nothing else, and has no URL.
export { PreviewHostEntry } from './previews/preview-host-entry';
export { GitViseCheckSandbox } from './checks/check-sandbox';
export { GitViseTestSandbox } from './sandbox/test-sandbox';
export { UserNotificationDO } from './realtime/user-notification.do';
export { ChatRoomDO } from './realtime/chat-room.do';
export { CollabDocumentDO } from './collab/collab-document.do';
// The web Worker's way in. It is bound by name from apps/web's wrangler.jsonc and has no URL. See ./web-entry.ts.
export { WebWorkerEntry } from './web-entry';

export default {
  fetch: app.fetch,

  async queue(batch: MessageBatch<unknown>, env: GatewayEnv): Promise<void> {
    if (isApiJobsQueue(batch.queue)) {
      await deliverApiJobs(batch as MessageBatch<ApiJobMessage>, env);
      return;
    }
    if (isApiJobsDeadLetterQueue(batch.queue)) {
      await deliverDeadApiJobs(batch as MessageBatch<ApiJobMessage>, env);
      return;
    }
    // Every other queue on this Worker is the swarm queue or its dead letters, which carry only SwarmFlowWorkflow messages.
    const services = createEdgeServices(env);
    const isBuildStep = (task: SwarmTaskMessage) => (API_BUILD_QUEUES as readonly string[]).includes(task.queue);
    if (isSwarmDeadLetterQueue(batch.queue)) {
      await createSwarmDeadLetterConsumer({
        swarm: services.swarmQueue,
        onFailed: async (task) => {
          if (isBuildStep(task)) {
            await recordAttempt(services.swarmQueue, task, new Error('the step could not be run'), { attempt: 1 });
          }
        },
      })(batch as MessageBatch<SwarmTaskMessage>);
      return;
    }
    const handlers: Readonly<Record<string, SwarmTaskHandler>> = {
      ...createBaselineHandlers(services),
      ...createApiBuildHandlers(env),
    };
    await createSwarmTaskConsumer({
      handlers,
      swarm: services.swarmQueue,
      recordResult: (task: SwarmTaskMessage, result) =>
        services.swarmQueue.recordStepResult(task.flowId, task.taskId, result),
      onAttemptFailed: async (task, error, attempt) => {
        if (isBuildStep(task)) await recordAttempt(services.swarmQueue, task, error, attempt);
      },
      onUnhandled: (task: SwarmTaskMessage, reason) =>
        services.swarmQueue.appendProgress(task.flowId, {
          taskId: task.taskId,
          attempt: 1,
          phase: 'failed',
          detail: reason.slice(0, 500),
          at: Date.now(),
        }),
    })(batch as MessageBatch<SwarmTaskMessage>);
  },

  /**
   * Cron: reconciles every org's live balance with its D1 ledger, and writes usage records that the inline path
   * failed to write. The run is idempotent, so an overlapping or retried invocation is harmless.
   */
  scheduled(controller: ScheduledController, env: GatewayEnv, ctx: ExecutionContext): void {
    // The weekly timer has one job. The quarter-hour jobs below keep their own timer and do not run on it.
    if (controller.cron === WEEKLY_DIGEST_CRON) {
      ctx.waitUntil(
        sendWeeklyDigest(env).then(
          (outcome) => {
            console.log(JSON.stringify(outcome === 'off' ? { event: 'weekly_digest', outcome } : { event: 'weekly_digest', ...outcome }));
          },
          (error: unknown) => {
            console.error(`weekly digest failed: ${error instanceof Error ? error.message : String(error)}`);
          },
        ),
      );
      return;
    }
    ctx.waitUntil(
      wakeSelfHostLoop(env).then(
        (outcome) => {
          if (outcome !== 'off') {
            console.log(JSON.stringify({ event: 'self_host.tick', outcome }));
          }
        },
        (error: unknown) => {
          console.error(`self-hosting loop wake-up failed: ${error instanceof Error ? error.message : String(error)}`);
        },
      ),
    );
    // Only while Usage Credits are enforced: no hold exists before then.
    if (usageCreditsEnforced(env)) {
      ctx.waitUntil(
        sweepUsageCredits(env).then(
          (outcome) => {
            if (outcome !== 'off' && (outcome.expiredHolds > 0 || outcome.drifted > 0)) {
              console.log(JSON.stringify({ event: 'usage_credits.sweep', ...outcome }));
            }
          },
          (error: unknown) => {
            console.error(`usage credits sweep failed: ${error instanceof Error ? error.message : String(error)}`);
          },
        ),
      );
    }
    ctx.waitUntil(
      billStorage(env).catch((error: unknown) => {
        console.error(`storage billing failed: ${error instanceof Error ? error.message : String(error)}`);
      }),
    );
    // A Team whose failed payment has run past seven days gets no event at that moment, so the timer turns it off.
    ctx.waitUntil(
      expireTeamGrace(env.D1, Date.now()).then(
        (ended) => {
          if (ended > 0) console.log(JSON.stringify({ event: 'team.grace_ended', organizations: ended }));
        },
        (error: unknown) => {
          console.error(`team grace check failed: ${error instanceof Error ? error.message : String(error)}`);
        },
      ),
    );
    // Stopped deletions, stored files nothing refers to, and sign-ups never finished. Each part logs its own failure.
    ctx.waitUntil(runDeletionUpkeep(env));
    ctx.waitUntil(
      pruneExpiredSessions(env.D1).catch((error: unknown) => {
        console.error(`session pruning failed: ${error instanceof Error ? error.message : String(error)}`);
      }),
    );
    // The pound-and-pence wallet is retired. Whatever an organization had left in it is carried over, once.
    ctx.waitUntil(
      retirePenceBalances(env.D1, createUsageCreditsStore(env.D1)).then(
        (outcome) => {
          if (outcome.organizations > 0) console.log(JSON.stringify({ event: 'billing.pence_retired', ...outcome }));
        },
        (error: unknown) => {
          console.error(`pence retirement failed: ${error instanceof Error ? error.message : String(error)}`);
        },
      ),
    );
  },
} satisfies ExportedHandler<GatewayEnv>;
