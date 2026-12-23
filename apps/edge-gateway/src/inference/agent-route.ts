import { GalelightError, type InferenceEvent, type InferenceMessage, type InferenceRequest } from '@galelight/core';
import {
  PROVIDER_KEY_LABELS,
  agentPromptSuffix,
  effectiveWorkspacePlan,
  isSquadMember,
  materializeAgentConfig,
  providerKeyModel,
  type ProviderKeyProvider,
  type StoredAgentConfig,
} from '@galelight/flow/agent-config';
import { OWN_KEY_TOKEN_RATES } from '@galelight/usage-credits';
import { findTeam, hasTeam } from '../billing/credit-checkout';
import { createUsageCreditsStore } from '../billing/usage-credits';
import type { InferencePrincipal, ModelAttempt, ModelRoute } from '../billing/metered-inference';
import { providerStream } from './provider-inference';

/** The catalog's placeholder for the workspace's own endpoint. */
const OWN_ENDPOINT_MODEL = 'byok:provider';

export interface AgentRouterOptions {
  readonly db: D1Database;
  /** `SECRETS_ENCRYPTION_KEY`: the key apps/api seals saved provider keys under. */
  readonly secretsKey: string | undefined;
  readonly workersAi: (model: string, request: InferenceRequest) => ReadableStream<InferenceEvent>;
  readonly fetch: typeof fetch;
  /** Whether Usage Credits are charged (`USAGE_CREDITS_ENFORCED`). */
  readonly enforced: boolean;
}

/**
 * Decides which model answers a hosted call, the way the self-hosted agent worker does: the workspace's inference
 * policy first, then the teammate's saved model, instructions and limits, with the plan applied.
 */
export function agentRouter(options: AgentRouterOptions) {
  return async (request: InferenceRequest, principal: InferencePrincipal): Promise<ModelRoute | undefined> => {
    const { db } = options;
    const policy = await db
      .prepare('SELECT mode FROM organization_inference_policies WHERE organization_id = ?1')
      .bind(principal.orgId)
      .first<{ mode: string }>();
    // The hosted models run on providers this gateway cannot keep inside either promise, so nothing is sent.
    if (policy?.mode === 'eu_western' || policy?.mode === 'byok') {
      const policyName = policy.mode === 'byok' ? 'your own endpoint' : 'EU and Western models';
      throw new GalelightError(
        'INVALID_STATE',
        `This workspace only allows ${policyName}, which the hosted service cannot honour yet, so no model was called.`,
      );
    }

    const memberId = request.memberId;
    if (memberId === undefined || !isSquadMember(memberId)) return undefined;
    const [plan, row, keys] = await Promise.all([
      workspacePlan(db, principal.orgId, options.enforced),
      db
        .prepare(
          `SELECT enabled, model_id, fallback_model_id, temperature, max_tokens, debate_verbosity, tone_style, custom_instructions
             FROM workspace_agent_configs WHERE workspace_id = ?1 AND member_id = ?2`,
        )
        .bind(principal.orgId, memberId)
        .first<ConfigRow>(),
      db
        .prepare('SELECT provider, key_sealed FROM organization_provider_keys WHERE organization_id = ?1')
        .bind(principal.orgId)
        .all<{ provider: string; key_sealed: string }>(),
    ]);
    const sealed = new Map(keys.results.map((key) => [key.provider, key.key_sealed]));
    const config = materializeAgentConfig(
      memberId,
      row === null ? null : stored(row),
      plan,
      { providerKeys: [...sealed.keys()] },
    );
    if (!config.enabled) {
      throw new GalelightError('INVALID_STATE', `${memberId.charAt(0).toUpperCase()}${memberId.slice(1)} is turned off for this workspace`);
    }

    const attempt = (model: string): ModelAttempt => {
      const own = providerKeyModel(model);
      if (own === undefined) {
        return { model, stream: async (call) => options.workersAi(model, call) };
      }
      return {
        model,
        // The provider bills the tokens to the workspace's own account.
        rates: OWN_KEY_TOKEN_RATES,
        stream: async (call) =>
          providerStream({
            provider: own.provider,
            model: own.model,
            apiKey: await openKey(options.secretsKey, sealed.get(own.provider), own.provider),
            request: call,
            fetch: options.fetch,
          }),
      };
    };
    const fallback = config.fallbackModelId;
    // A saved model that cannot be run is answered by another. A chat reply says so once; a call that writes files or
    // JSON is left as it is.
    const saved = row === null ? undefined : row.model_id;
    const swapped = saved !== undefined && saved !== config.modelId && providerKeyModel(saved) === undefined;
    let why: ((model: string) => string) | undefined;
    if (swapped && request.spoken === true && !saidAlready(request.messages)) {
      // What the account with everything would run: a saved model not even that runs is not offered at all.
      const anyPlan = materializeAgentConfig(memberId, stored(row!), 'business', { providerKeys: [...sealed.keys()], byokConfigured: true });
      why = (model) => `(${swapReason(saved, anyPlan.modelId === saved, options.enforced)}, so ${short(model)} answered.)\n\n`;
    }
    const answering = (model: string): ModelAttempt => (why === undefined ? attempt(model) : told(attempt(model), why(model)));

    return {
      request: {
        ...request,
        messages: instructed(request.messages, agentPromptSuffix(config, { spoken: request.spoken === true })),
        // A saved setting decides. With none saved, what the caller asked for stands.
        temperature: row === null ? (request.temperature ?? config.temperature) : config.temperature,
        maxOutputTokens: row === null ? (request.maxOutputTokens ?? config.maxTokens) : config.maxTokens,
      },
      attempts: fallback === null || fallback === config.modelId ? [answering(config.modelId)] : [answering(config.modelId), answering(fallback)],
    };
  };
}

/** A model id without its vendor path, as a person would read it. */
function short(model: string): string {
  return model.slice(model.lastIndexOf('/') + 1);
}

function swapReason(saved: string, offered: boolean, enforced: boolean): string {
  if (!offered) return `${short(saved)} is not a model Galelight offers`;
  if (saved === OWN_ENDPOINT_MODEL) return 'Your own model endpoint is not set up';
  return enforced ? `${short(saved)} needs Usage Credits or a Team` : `${short(saved)} is not available on this account yet`;
}

/** Whether an earlier round of this reply has already said something, and so carried the sentence. */
function saidAlready(messages: readonly InferenceMessage[]): boolean {
  const asked = messages.map((message) => message.role).lastIndexOf('user');
  return messages.slice(asked + 1).some((message) => message.role === 'assistant' && message.content.trim() !== '');
}

/** The same attempt, with the sentence ahead of the first words of the reply. Nothing is added to a failed one. */
function told(attempt: ModelAttempt, notice: string): ModelAttempt {
  return {
    ...attempt,
    stream: async (call) => {
      let said = false;
      return (await attempt.stream(call)).pipeThrough(
        new TransformStream<InferenceEvent, InferenceEvent>({
          transform(event, controller) {
            if (!said && event.type === 'token') {
              said = true;
              controller.enqueue({ ...event, text: notice + event.text });
              return;
            }
            controller.enqueue(event);
          },
        }),
      );
    },
  };
}

/**
 * The plan whose models the account gets; apps/api decides the same way. With credits enforced, an account that has
 * made a paid deposit or has a Team pays for what it runs, so it gets every model, personal or shared. Otherwise a
 * shared organization nobody has paid a plan for is on Free, whatever its `plan` column says.
 */
async function workspacePlan(db: D1Database, orgId: string, enforced: boolean): Promise<string> {
  if (enforced) {
    const [wallet, team] = await Promise.all([createUsageCreditsStore(db).findWallet('org', orgId), findTeam(db, orgId)]);
    // Business is the plan with every model.
    if (wallet?.hasPaidDeposit === true || hasTeam(team, Date.now())) return 'business';
  }
  const org = await db
    .prepare(
      `SELECT CASE WHEN is_personal = 0 AND coalesce(subscription_status, 'none') = 'none' THEN 'free' ELSE plan END AS plan,
              subscription_status AS status
         FROM organizations WHERE id = ?1`,
    )
    .bind(orgId)
    .first<{ plan: string; status: string | null }>();
  return effectiveWorkspacePlan(org?.plan ?? 'free', org?.status ?? null);
}

interface ConfigRow {
  readonly enabled: number;
  readonly model_id: string;
  readonly fallback_model_id: string | null;
  readonly temperature: number;
  readonly max_tokens: number;
  readonly debate_verbosity: string;
  readonly tone_style: string;
  readonly custom_instructions: string;
}

function stored(row: ConfigRow): StoredAgentConfig {
  return {
    enabled: row.enabled !== 0,
    modelId: row.model_id,
    fallbackModelId: row.fallback_model_id,
    temperature: row.temperature,
    maxTokens: row.max_tokens,
    debateVerbosity: row.debate_verbosity,
    toneStyle: row.tone_style,
    customInstructions: row.custom_instructions,
  };
}

function instructed(messages: readonly InferenceMessage[], suffix: string): InferenceMessage[] {
  if (suffix === '') return [...messages];
  const at = messages.findIndex((message) => message.role === 'system');
  if (at === -1) return [{ role: 'system', content: suffix }, ...messages];
  return messages.map((message, index) => (index === at ? { ...message, content: `${message.content}\n\n${suffix}` } : message));
}

/** Opens a key sealed by apps/api's SecretBoxService: `v1.<iv>.<tag>.<ciphertext>`, AES-256-GCM. */
async function openKey(secretsKey: string | undefined, sealed: string | undefined, provider: ProviderKeyProvider): Promise<string> {
  const { company, models } = PROVIDER_KEY_LABELS[provider];
  if (sealed === undefined) {
    throw new GalelightError(
      'INVALID_STATE',
      `This teammate uses ${models}, and no ${company} API key is saved. An owner or admin can add one under Settings, AI and squad. No other model was used.`,
    );
  }
  const unreadable = new GalelightError(
    'INVALID_STATE',
    `The saved ${company} API key could not be read. An owner or admin can save it again under Settings, AI and squad.`,
  );
  const [version, iv, tag, ciphertext] = sealed.split('.');
  if (secretsKey === undefined || secretsKey === '' || version !== 'v1' || iv === undefined || tag === undefined || ciphertext === undefined) {
    throw unreadable;
  }
  try {
    const key = await crypto.subtle.importKey('raw', bytes(secretsKey), 'AES-GCM', false, ['decrypt']);
    const data = new Uint8Array([...bytes(ciphertext), ...bytes(tag)]);
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(iv) }, key, data));
  } catch {
    throw unreadable;
  }
}

/** Decodes base64 or base64url. */
function bytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
}
