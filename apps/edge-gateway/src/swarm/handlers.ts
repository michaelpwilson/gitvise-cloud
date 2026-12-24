import { GalelightError } from '@galelight/core';
import type { SquadMemberId } from '@galelight/flow/agent-config';
import {
  SwarmOrchestrator,
  type InferenceEvent,
  type InferenceRequest,
  type InferenceTier,
  type JsonValue,
  type SwarmQueuePort,
} from '@galelight/core';
import { NonRetryableTaskError, type SwarmTaskHandler, type SwarmTaskMessage } from '@galelight/adapter-cloudflare';
import { SANDBOX_CAPACITY, SANDBOX_IMAGE, type EdgeServices } from '../composition';
import { UsageCreditsRefusal } from '@galelight/usage-credits';
import { unscopeId } from '../tenancy';
import { commitPatch } from './commit-patch';
import { childFlowFor, MAX_PATCH_CHARS, parsePlanText, PLAN_SCHEMA, rejectInvalidFlow, validatePlan } from './plan-dag';

/**
 * Baseline executors for swarm steps. Each one validates its input, then dispatches into the engine, the sandbox,
 * or the metered inference path. It returns a JSON result that is stored on the step.
 *
 * Every LLM call is metered. Handlers bill the `orgId` stamped into their input when the flow was submitted. That
 * stamp is set by the route from the caller's API key, so a flow cannot name another org to bill.
 */

export const BASELINE_TASK_QUEUES = ['plan-dag', 'sandbox-exec', 'debate-critique', 'commit-patch'] as const;

/** The services a handler uses. `EdgeServices` satisfies this; tests pass fakes for the parts they exercise. */
export type HandlerServices = Pick<EdgeServices, 'engine' | 'sandbox' | 'snapshots' | 'blobs' | 'metered' | 'recordCommitPack'> & {
  readonly swarmQueue: SwarmQueuePort & Partial<Pick<EdgeServices['swarmQueue'], 'appendProgress'>>;
};

const MAX_PROMPT_CHARS = 16_000;
const MAX_STDOUT_CHARS = 8_000;
const SANDBOX_MEMORY_MIB = 1024;
const SANDBOX_VCPUS = 1;
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const PLAN_SYSTEM_PROMPT =
  'You are the planner for a software change. Break the goal into a short, ordered DAG of steps. Reply with one JSON ' +
  'object and nothing else, matching this schema exactly. Every dependsOn entry must name an id in steps. The graph ' +
  `must not contain cycles.\n\n${PLAN_SCHEMA}`;
const CRITIC_SYSTEM_PROMPT =
  'You are a critic in a design debate. Find the strongest concrete flaw in the proposal and say what would fix it. ' +
  'Be brief. Plain text.';

export function createBaselineHandlers(services: HandlerServices): Record<string, SwarmTaskHandler> {
  return {
    'plan-dag': async (task) => {
      const orgId = idField(task, 'orgId');
      const repoId = idField(task, 'repoId');
      const commitHash = shaField(task, 'commitHash');
      const goal = textField(task, 'goal', MAX_PROMPT_CHARS);

      const reply = await complete(services, task, orgId, {
        memberId: 'priya',
        tier: 'architect-30b',
        maxOutputTokens: 2_048,
        temperature: 0.2,
        messages: [
          { role: 'system', content: PLAN_SYSTEM_PROMPT },
          { role: 'user', content: goal },
        ],
      });

      // Parse, check the schema, then build the child flow. The flow's cycle check and its enqueue both run in
      // core's orchestrator, which rejects a cyclic plan before anything is queued.
      const plan = validatePlan(parsePlanText(reply));
      const spec = await childFlowFor(
        { parentFlowId: task.flowId, parentTaskId: task.taskId, orgId, repoId, commitHash, memberUserId: member(task) },
        plan,
      );
      try {
        const outcome = await new SwarmOrchestrator(services.swarmQueue).submitFlow(spec);
        return { childFlowId: spec.flowId, steps: plan.steps.length, created: outcome.created, order: [...outcome.order] };
      } catch (error) {
        return rejectInvalidFlow(error);
      }
    },

    'sandbox-exec': async (task) => {
      const repoId = idField(task, 'repoId');
      const commitHash = shaField(task, 'commitHash');
      const command = argvField(task, 'command');
      const timeoutMs = timeoutField(task, 60_000);

      const result = await services.engine.sandbox.run({
        repoId,
        commitHash,
        sandbox: { image: SANDBOX_IMAGE, vcpus: SANDBOX_VCPUS, memoryMiB: SANDBOX_MEMORY_MIB, network: 'none' },
        command,
        timeoutMs,
        env: {},
      });
      if (result.exitCode !== 0) {
        // Failing commands are final: a retry would run the same command against the same commit.
        throw new NonRetryableTaskError(
          `command exited with ${result.exitCode}${result.timedOut ? ' (timed out)' : ''}: ${result.stderr.slice(0, 500)}`,
        );
      }
      return {
        exitCode: result.exitCode,
        stdout: result.stdout.slice(0, MAX_STDOUT_CHARS),
        durationMs: result.durationMs,
      };
    },

    'debate-critique': async (task) => {
      const orgId = idField(task, 'orgId');
      const proposal = textField(task, 'proposal', MAX_PROMPT_CHARS);
      const critique = await complete(services, task, orgId, {
        memberId: 'elena',
        tier: 'worker-7b',
        maxOutputTokens: 1_024,
        temperature: 0.3,
        messages: [
          { role: 'system', content: CRITIC_SYSTEM_PROMPT },
          { role: 'user', content: proposal },
        ],
      });
      return { critique };
    },

    'commit-patch': async (task) => {
      const repoId = idField(task, 'repoId');
      const commitHash = shaField(task, 'commitHash');
      const patch = textField(task, 'patch', MAX_PATCH_CHARS);

      const outcome = await commitPatch(
        {
          sandbox: services.sandbox,
          blobs: services.blobs,
          snapshots: services.snapshots,
          record: services.recordCommitPack,
          sandboxImage: SANDBOX_IMAGE,
          sandboxVcpus: SANDBOX_CAPACITY.vcpus,
          sandboxMemoryMiB: SANDBOX_MEMORY_MIB,
        },
        { repoId, commitHash, patch, label: task.taskId },
      );
      return {
        applies: true,
        persisted: true,
        commitHash: outcome.commitHash,
        parentHash: outcome.parentHash,
        packSha256: outcome.packSha256,
        packBytes: outcome.packBytes,
        snapshot: outcome.snapshot,
      };
    },
  };
}

/** Who submitted the flow this step belongs to, or nobody. */
function member(task: SwarmTaskMessage): string | null {
  const value = task.input['memberUserId'];
  return typeof value === 'string' ? value : null;
}

/** The step's repository, without the prefix a submitted flow's ids carry. */
function repository(task: SwarmTaskMessage, orgId: string): string | null {
  const value = task.input['repoId'];
  return typeof value === 'string' ? unscopeId(orgId, value) : null;
}

/**
 * Runs a metered completion and returns the full text.
 *
 * The request id includes a fresh random part for each attempt, so the pence meter records every attempt's tokens.
 *
 * The Usage Credits charge is keyed by the step itself, `flowId:taskId` (the spec's `run_id:step_number`), and not
 * by the attempt. A step that is delivered or retried again is therefore charged once: our own retries never add a
 * second fee.
 */
async function complete(
  services: HandlerServices,
  task: SwarmTaskMessage,
  orgId: string,
  call: {
    readonly tier: InferenceTier;
    readonly messages: InferenceRequest['messages'];
    readonly maxOutputTokens: number;
    readonly temperature: number;
    /** Whose saved model and instructions the step runs on. */
    readonly memberId: SquadMemberId;
  },
): Promise<string> {
  const request: InferenceRequest = {
    memberId: call.memberId,
    requestId: `${task.flowId}:${task.taskId}:${crypto.randomUUID()}`,
    tier: call.tier,
    messages: call.messages,
    maxOutputTokens: call.maxOutputTokens,
    temperature: call.temperature,
  };
  let stream: ReadableStream<InferenceEvent>;
  try {
    stream = await services.metered.open(
      request,
      // Usage rows name the flow. The charge names who submitted it and the repository, which spend caps count.
      { orgId, userId: `swarm:${task.flowId}`, capUserId: member(task), repoId: repository(task, orgId) },
      { wallet: 'meter', charge: { key: `${task.flowId}:${task.taskId}`, type: 'swarm_step', part: 0 } },
    );
  } catch (error) {
    // Out of credit does not clear by retrying, so it fails the step at once rather than burning attempts.
    if (error instanceof UsageCreditsRefusal) {
      await recordRefusal(services, task, error);
      throw new NonRetryableTaskError(`${error.code}: ${error.message}`);
    }
    // Nor does a refusal that only the workspace's settings can change: a missing key, or a teammate turned off.
    if (error instanceof GalelightError && error.code === 'INVALID_STATE') throw new NonRetryableTaskError(error.message);
    throw error;
  }
  let text = '';
  for await (const event of readable(stream)) {
    if (event.type === 'token') text += event.text;
  }
  return text;
}

/**
 * The step's failure event, with the refusal's code as a field of its own: apps/api pauses a backlog run on it. Best
 * effort, like any progress line: a failed write must not change the step's outcome.
 */
async function recordRefusal(services: HandlerServices, task: SwarmTaskMessage, refusal: UsageCreditsRefusal): Promise<void> {
  try {
    await services.swarmQueue.appendProgress?.(task.flowId, {
      taskId: task.taskId,
      attempt: 1,
      phase: 'failed',
      detail: `${refusal.code}: ${refusal.message}`.slice(0, 500),
      code: refusal.code,
      at: Date.now(),
    });
  } catch (error) {
    console.error(`swarm task ${task.flowId}/${task.taskId} could not record its refusal: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Async iteration over a ReadableStream, which the Workers runtime supports directly. */
async function* readable<T>(stream: ReadableStream<T>): AsyncGenerator<T> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return;
      yield next.value;
    }
  } finally {
    reader.releaseLock();
  }
}

function field(task: SwarmTaskMessage, key: string): JsonValue {
  const value = task.input[key];
  if (value === undefined) throw new NonRetryableTaskError(`input.${key} is required`);
  return value;
}

function idField(task: SwarmTaskMessage, key: string): string {
  const value = field(task, key);
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new NonRetryableTaskError(`input.${key} must be an identifier`);
  }
  return value;
}

function shaField(task: SwarmTaskMessage, key: string): string {
  const value = field(task, key);
  if (typeof value !== 'string' || !SHA_PATTERN.test(value)) {
    throw new NonRetryableTaskError(`input.${key} must be a full git object id`);
  }
  return value;
}

function textField(task: SwarmTaskMessage, key: string, maxLength: number): string {
  const value = field(task, key);
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    throw new NonRetryableTaskError(`input.${key} must be non-empty text of at most ${maxLength} characters`);
  }
  return value;
}

function argvField(task: SwarmTaskMessage, key: string): string[] {
  const value = field(task, key);
  if (!Array.isArray(value) || value.length < 1 || value.length > 64 || !value.every((item) => typeof item === 'string')) {
    throw new NonRetryableTaskError(`input.${key} must be an array of 1-64 strings`);
  }
  return value as string[];
}

function timeoutField(task: SwarmTaskMessage, fallback: number): number {
  const value = task.input['timeoutMs'];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1_000 || value > 600_000) {
    throw new NonRetryableTaskError('input.timeoutMs must be an integer from 1000 to 600000');
  }
  return value;
}
