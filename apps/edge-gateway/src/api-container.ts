import { selfHostContainerEnv, type SelfHostContainerEnv } from './self-host/settings';
import { Container } from '@cloudflare/containers';
import type { GatewayEnv } from './env';

/**
 * Port the apps/api container listens on. Its dual-protocol listener serves HTTP/1.1 and h2c on the same port, so
 * every request, including Git smart HTTP, goes to this one port.
 */
export const API_CONTAINER_PORT = 3000;

/**
 * The single apps/api instance. Every request and queue delivery addresses this name, so one container serves
 * them all. The container sleeps after five minutes without traffic, and wakes on the next request or delivery.
 */
// Bumped from api-2. A Durable Object keeps the constructor output (its envVars) it started with, so a new name is
// the only way to make the container pick up new environment settings such as the Stripe keys.
// Bumped from api-3 so the container picks up the self-hosting loop's settings.
// Bumped from api-5 so the container picks up the GitHub OAuth app (GITHUB_OAUTH_*).
export const API_CONTAINER_INSTANCE = 'api-6';

/** Where the health daemon in the apps/api container serves its metrics. Keep it in step with start-container.sh. */
export const API_CONTAINER_HEALTH_METRICS_URL = 'http://127.0.0.1:9464/metrics';

/**
 * The apps/api container, built from ../gitvise/apps/api/Dockerfile (see `containers` in wrangler.jsonc).
 *
 * Its environment is set here, from the Worker's bindings, so the secrets are never written to wrangler.jsonc:
 *  - `CLOUDFLARE_GATEWAY_URL` (a plain var) is where apps/api calls the gateway's `/internal/*` routes.
 *  - `INTERNAL_GATEWAY_SECRET` (a secret) signs those calls and must match the gateway's own copy.
 */
export class GitViseApiContainer extends Container<GatewayEnv> {
  override defaultPort = API_CONTAINER_PORT;
  override sleepAfter = '5m';

  constructor(ctx: ConstructorParameters<typeof Container>[0], env: GatewayEnv) {
    super(ctx, env);
    this.envVars = apiContainerEnv(env);
  }

  /**
   * An image rollout can leave the durable object believing the container is still running.
   * The proxy then fails with "not running" and never calls start. Destroy the stale instance
   * and start the current image.
   */
  override async fetch(request: Request): Promise<Response> {
    return fetchWithConnectionRetry(request, (req) => this.fetchRestartingStale(req), (line) => console.warn(line));
  }

  private async fetchRestartingStale(request: Request): Promise<Response> {
    const response = await super.fetch(request);
    if (response.status !== 500) {
      return response;
    }
    const detail = await response.clone().text();
    if (!detail.includes('not running')) {
      return response;
    }
    await this.destroy().catch(() => undefined);
    await this.start();
    return super.fetch(request);
  }
}

const CONNECTION_CLOSED = 'connection closed unexpectedly';
/** Largest body buffered so a retry can replay it. Bigger or unsized bodies are sent once and never retried. */
const MAX_REPLAY_BODY_BYTES = 1024 * 1024;
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function retryableRequest(request: Request): boolean {
  if (request.headers.get('upgrade') !== null) {
    return false;
  }
  return IDEMPOTENT_METHODS.has(request.method.toUpperCase()) || request.headers.has('idempotency-key');
}

/** A body can be replayed only when it is absent or small and sized up front. */
function replayableBody(request: Request): boolean {
  if (request.body === null) {
    return true;
  }
  const length = Number(request.headers.get('content-length'));
  return request.headers.has('content-length') && Number.isFinite(length) && length <= MAX_REPLAY_BODY_BYTES;
}

async function closedByContainer(outcome: Response | unknown): Promise<boolean> {
  if (outcome instanceof Response) {
    return outcome.status === 500 && (await outcome.clone().text()).includes(CONNECTION_CLOSED);
  }
  return outcome instanceof Error && outcome.message.includes(CONNECTION_CLOSED);
}

/**
 * Sends the request, and sends it once more when the container connection closed unexpectedly (the container
 * restarted or crashed mid-request). Only idempotent requests are retried (GET, HEAD, OPTIONS, or any request
 * with an Idempotency-Key), never websocket upgrades, and only when the body can be replayed. A second failure
 * surfaces the original error. The log line carries only the method and path, never headers, tokens or bodies.
 */
export async function fetchWithConnectionRetry(
  request: Request,
  send: (request: Request) => Promise<Response>,
  log: (line: string) => void,
): Promise<Response> {
  if (!retryableRequest(request) || !replayableBody(request)) {
    return send(request);
  }
  const body = request.body === null ? null : await request.arrayBuffer();
  const build = () => new Request(request.url, { method: request.method, headers: request.headers, body });
  let first: Response | unknown;
  let firstThrew = false;
  try {
    first = await send(build());
  } catch (error) {
    first = error;
    firstThrew = true;
  }
  if (!(await closedByContainer(first))) {
    if (firstThrew) {
      throw first;
    }
    return first as Response;
  }
  log(JSON.stringify({ event: 'api_container.retry', method: request.method, path: new URL(request.url).pathname }));
  try {
    const second = await send(build());
    if (await closedByContainer(second)) {
      throw first;
    }
    return second;
  } catch {
    if (firstThrew) {
      throw first;
    }
    return first as Response;
  }
}

/**
 * The environment the apps/api container starts with. Pure, so the WebAuthn values can be tested without the
 * Cloudflare container runtime.
 *
 * The WebAuthn relying party must be the host the browser is on. Without these, apps/api falls back to `localhost`
 * and browsers refuse every passkey on the hosted site. Blank values fall back to apps/api's defaults, which are
 * wrong for hosted use, so set them in wrangler.jsonc.
 */
export type ApiContainerEnv = {
  readonly PORT: string;
  readonly GITVISE_RUNTIME: string;
  readonly CLOUDFLARE_GATEWAY_URL: string;
  readonly INTERNAL_GATEWAY_SECRET: string;
  readonly AUDIT_SIGNING_KEY: string;
  readonly SECRETS_ENCRYPTION_KEY?: string;
  readonly NATIVE_CORE_HEALTH_METRICS_URL: string;
  readonly WEBAUTHN_RP_ID: string;
  readonly WEBAUTHN_RP_NAME: string;
  readonly WEBAUTHN_ORIGINS: string;
  /** Omitted when unset. apps/api treats an empty key as configured, so a blank value must never be sent. */
  readonly STRIPE_SECRET_KEY?: string;
  readonly STRIPE_PRICE_PRO?: string;
  readonly BILLING_RETURN_URL?: string;
  /** All three or none. apps/api offers GitHub sign-in only when it has the whole OAuth app. */
  readonly GITHUB_OAUTH_CLIENT_ID?: string;
  readonly GITHUB_OAUTH_CLIENT_SECRET?: string;
  readonly GITHUB_OAUTH_REDIRECT_URI?: string;
  /** All three or none. apps/api captures a pull request preview only when it can reach the screenshot Worker. */
  readonly SCREENSHOT_WORKER_URL?: string;
  readonly SCREENSHOT_SIGNING_SECRET?: string;
  readonly SCREENSHOT_ALLOWED_HOSTS?: string;
} & SelfHostContainerEnv;

export function apiContainerEnv(env: GatewayEnv): ApiContainerEnv {
  return {
    ...stripeContainerEnv(env),
    ...selfHostContainerEnv(env),
    ...secretsContainerEnv(env),
    ...githubContainerEnv(env),
    ...screenshotContainerEnv(env),
    PORT: String(API_CONTAINER_PORT),
    GITVISE_RUNTIME: 'cloudflare',
    CLOUDFLARE_GATEWAY_URL: env.CLOUDFLARE_GATEWAY_URL ?? '',
    INTERNAL_GATEWAY_SECRET: env.INTERNAL_GATEWAY_SECRET ?? '',
    // Without this, apps/api refuses every audit record. The same secret is the only source for the container.
    AUDIT_SIGNING_KEY: env.AUDIT_SIGNING_KEY ?? '',
    // gitvise-healthd runs beside apps/api in this container (start-container.sh), on this port.
    NATIVE_CORE_HEALTH_METRICS_URL: API_CONTAINER_HEALTH_METRICS_URL,
    WEBAUTHN_RP_ID: env.WEBAUTHN_RP_ID ?? '',
    WEBAUTHN_RP_NAME: env.WEBAUTHN_RP_NAME ?? '',
    WEBAUTHN_ORIGINS: env.WEBAUTHN_ORIGINS ?? '',
  };
}

/**
 * The key apps/api encrypts repository secrets and webhook signing secrets with. Left out when unset or blank, so
 * apps/api refuses secret features with 503 instead of starting with a key it cannot use.
 */
function secretsContainerEnv(env: GatewayEnv): Pick<ApiContainerEnv, 'SECRETS_ENCRYPTION_KEY'> {
  const key = env.SECRETS_ENCRYPTION_KEY?.trim();
  return key === undefined || key === '' ? {} : { SECRETS_ENCRYPTION_KEY: key };
}

type ScreenshotContainerEnv = Pick<
  ApiContainerEnv,
  'SCREENSHOT_WORKER_URL' | 'SCREENSHOT_SIGNING_SECRET' | 'SCREENSHOT_ALLOWED_HOSTS'
>;

/**
 * What apps/api needs to take the screenshot and console check of a pull request preview: the screenshot Worker, the
 * secret it shares with that Worker, and the one host a capture may load, which is the host previews are served on.
 * All three are sent, or none: with any missing, apps/api treats visual capture as not configured and a preview
 * simply has no screenshot.
 */
function screenshotContainerEnv(env: GatewayEnv): ScreenshotContainerEnv {
  const workerUrl = env.SCREENSHOT_WORKER_URL?.trim() ?? '';
  const secret = env.SCREENSHOT_SIGNING_SECRET?.trim() ?? '';
  let previewHost = '';
  try {
    previewHost = new URL(env.PREVIEW_PUBLIC_ORIGIN?.trim() ?? '').hostname;
  } catch {
    previewHost = '';
  }
  if (workerUrl === '' || secret === '' || previewHost === '') return {};
  return { SCREENSHOT_WORKER_URL: workerUrl, SCREENSHOT_SIGNING_SECRET: secret, SCREENSHOT_ALLOWED_HOSTS: previewHost };
}

type GitHubContainerEnv = Pick<
  ApiContainerEnv,
  'GITHUB_OAUTH_CLIENT_ID' | 'GITHUB_OAUTH_CLIENT_SECRET' | 'GITHUB_OAUTH_REDIRECT_URI'
>;

/**
 * The GitHub OAuth app apps/api uses for "Continue with GitHub". All three values are sent, or none: with one
 * missing or blank, apps/api gets nothing and answers 503 "GitHub sign-in is not configured", so a half-set app can
 * never start a sign-in it cannot finish.
 */
function githubContainerEnv(env: GatewayEnv): GitHubContainerEnv {
  const clientId = env.GITHUB_OAUTH_CLIENT_ID?.trim() ?? '';
  const clientSecret = env.GITHUB_OAUTH_CLIENT_SECRET?.trim() ?? '';
  const redirectUri = env.GITHUB_OAUTH_REDIRECT_URI?.trim() ?? '';
  if (clientId === '' || clientSecret === '' || redirectUri === '') return {};
  return {
    GITHUB_OAUTH_CLIENT_ID: clientId,
    GITHUB_OAUTH_CLIENT_SECRET: clientSecret,
    GITHUB_OAUTH_REDIRECT_URI: redirectUri,
  };
}

/**
 * The Stripe settings apps/api needs to start a Pro trial Checkout session. apps/api reports billing as not
 * configured when these are absent, so unset or blank values are left out entirely. The trial's webhook
 * (intent=pro_trial) is handled by this gateway, so the trial completes end to end.
 */
function stripeContainerEnv(env: GatewayEnv): Pick<ApiContainerEnv, 'STRIPE_SECRET_KEY' | 'STRIPE_PRICE_PRO' | 'BILLING_RETURN_URL'> {
  const present = (value: string | undefined): string | undefined => (value === undefined || value.trim() === '' ? undefined : value.trim());
  const values = {
    STRIPE_SECRET_KEY: present(env.STRIPE_SECRET_KEY),
    STRIPE_PRICE_PRO: present(env.STRIPE_PRICE_PRO),
    BILLING_RETURN_URL: present(env.BILLING_RETURN_URL),
  };
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Pick<
    ApiContainerEnv,
    'STRIPE_SECRET_KEY' | 'STRIPE_PRICE_PRO' | 'BILLING_RETURN_URL'
  >;
}

/**
 * Whether the audit signing key is set on the gateway, which is the same binding the apps/api container receives.
 * Reports presence only. The value never leaves the Worker.
 */
export function auditSigningConfigured(env: Pick<GatewayEnv, 'AUDIT_SIGNING_KEY'>): boolean {
  return (env.AUDIT_SIGNING_KEY ?? '').trim() !== '';
}
