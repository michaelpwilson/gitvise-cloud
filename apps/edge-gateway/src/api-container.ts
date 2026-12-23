import { selfHostContainerEnv, type SelfHostContainerEnv } from './self-host/settings';
import { Container } from '@cloudflare/containers';
import type { GatewayEnv } from './env';

/**
 * Port the apps/api container listens on. Its dual-protocol listener serves HTTP/1.1 and h2c on the same port, so
 * every request, including Git smart HTTP, goes to this one port.
 */
export const API_CONTAINER_PORT = 3000;

/**
 * The single apps/api instance. Every request and queue delivery addresses this one name, so one container serves
 * them all. It must stay one: each container keeps repositories on its own disk. A second one could not overwrite a newer stored copy (apps/api moves the pointer only from the value its own copy stands on), but it would serve stale reads and refuse writes. The container sleeps after five minutes without traffic, and wakes on the next request or delivery.
 */
// Bumped from api-2. A Durable Object keeps the constructor output (its envVars) it started with, so a new name is
// the only way to make the container pick up new environment settings such as the Stripe keys.
// Bumped from api-3 so the container picks up the self-hosting loop's settings.
// Bumped from api-5 so the container picks up the GitHub OAuth app (GITHUB_OAUTH_*).
// Bumped from api-6 so the container picks up PULL_REQUEST_PREVIEWS_ENABLED, which is left out while previews are off.
// Bumped from api-8 so the Durable Object is created again, this time in Western Europe (see apiContainer).
export const API_CONTAINER_INSTANCE = 'api-9';

/**
 * The one way to reach the API container. Its Durable Object stays where it was first created and every request passes
 * through it, so it is asked for in Western Europe, where the container and the databases are. One left in America
 * added about 300ms to each request. The hint only counts when a name is first used.
 */
export function apiContainer(env: Pick<GatewayEnv, 'GitViseApiContainer'>) {
  return env.GitViseApiContainer.getByName(API_CONTAINER_INSTANCE, { locationHint: 'weur' });
}

/** Where the health daemon in the apps/api container serves its metrics. Keep it in step with start-container.sh. */
export const API_CONTAINER_HEALTH_METRICS_URL = 'http://127.0.0.1:9464/metrics';

/**
 * The apps/api container, built from ../gitvise/apps/api/Dockerfile (see `containers` in wrangler.jsonc).
 *
 * Its environment is set here, from the Worker's bindings, so the secrets are never written to wrangler.jsonc:
 *  - `CLOUDFLARE_GATEWAY_URL` (a plain var) is where apps/api calls the gateway's `/internal/*` routes.
 *  - `INTERNAL_GATEWAY_SECRET` (a secret) signs those calls and must match the gateway's own copy.
 */
/** Where the object keeps whether the running container was started with Usage Credits enforced. */
const STARTED_ENFORCED = 'usage-credits-enforced';
/** How long a destroyed container is given to be gone, and how often it is asked. */
// Well inside the 30 seconds `blockConcurrencyWhile` allows, so this error is the one that is seen.
const GONE_WITHIN_MS = 10_000;
const GONE_POLL_MS = 100;

export class GitViseApiContainer extends Container<GatewayEnv> {
  /** Settles once the running container is known to have this object's flag. */
  private flagChecked: Promise<void> | undefined;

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
    await this.replaceOnFlagChange();
    return fetchWithConnectionRetry(request, (req) => this.fetchRestartingStale(req), (line) => console.warn(line));
  }

  /**
   * A running container keeps the environment it started with, and apps/api lifts its monthly limits on
   * `USAGE_CREDITS_ENFORCED`. So after a deploy that changes the flag, the running container is destroyed before
   * anything is forwarded, and the next request starts its replacement. A request in flight on it was already cut by
   * the deploy, which restarts this object: its caller saw an error, never a success.
   */
  private replaceOnFlagChange(): Promise<void> {
    this.flagChecked ??= this.checkFlag().catch((error: unknown) => {
      this.flagChecked = undefined;
      throw error;
    });
    return this.flagChecked;
  }

  private async checkFlag(): Promise<void> {
    let failure: unknown;
    // Requests that arrive meanwhile wait here, so none reaches the container that is going. An error is carried out
    // of the block, since one thrown inside it would reset the object.
    await this.ctx.blockConcurrencyWhile(async () => {
      try {
        const enforced = this.env.USAGE_CREDITS_ENFORCED === 'true';
        if ((await this.ctx.storage.get<boolean>(STARTED_ENFORCED)) === enforced) return;
        if (this.ctx.container?.running === true) {
          await this.destroy();
          await this.gone();
        }
        await this.ctx.storage.put(STARTED_ENFORCED, enforced);
      } catch (error) {
        failure = error;
      }
    });
    if (failure !== undefined) throw failure;
  }

  /** The library's `destroy` only passes on the runtime's, so the process is watched until it has stopped. */
  private async gone(): Promise<void> {
    for (let waited = 0; this.ctx.container?.running === true; waited += GONE_POLL_MS) {
      if (waited >= GONE_WITHIN_MS) throw new Error('the API container did not stop, so nothing was sent to it');
      await new Promise((resolve) => setTimeout(resolve, GONE_POLL_MS));
    }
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

/** POSTs that write nothing: the notification socket ticket is only signed, never stored. */
const SAFE_POST_PATHS = new Set(['/api/v1/notifications/socket']);

function retryableRequest(request: Request): boolean {
  if (request.headers.get('upgrade') !== null) {
    return false;
  }
  const method = request.method.toUpperCase();
  if (method === 'POST' && SAFE_POST_PATHS.has(new URL(request.url).pathname)) {
    return true;
  }
  return IDEMPOTENT_METHODS.has(method) || request.headers.has('idempotency-key');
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
 * restarted or crashed mid-request). Only idempotent requests are retried (GET, HEAD, OPTIONS, any request with
 * an Idempotency-Key, or a POST in SAFE_POST_PATHS), never websocket upgrades, and only when the body can be replayed. A second failure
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
  /** Omitted when unset, and apps/api then has no platform admin. */
  readonly FEEDBACK_PLATFORM_WORKSPACE_ID?: string;
  readonly NATIVE_CORE_HEALTH_METRICS_URL: string;
  readonly WEBAUTHN_RP_ID: string;
  readonly WEBAUTHN_RP_NAME: string;
  readonly WEBAUTHN_ORIGINS: string;
  /** Omitted when unset. apps/api treats an empty key as configured, so a blank value must never be sent. */
  readonly STRIPE_SECRET_KEY?: string;
  readonly STRIPE_PRICE_PRO?: string;
  readonly BILLING_RETURN_URL?: string;
  /** Only ever "true", and only while this gateway charges Usage Credits. apps/api then drops its monthly limits. */
  readonly USAGE_CREDITS_ENFORCED?: 'true';
  /** All three or none. apps/api offers GitHub sign-in only when it has the whole OAuth app. */
  readonly GITHUB_OAUTH_CLIENT_ID?: string;
  readonly GITHUB_OAUTH_CLIENT_SECRET?: string;
  readonly GITHUB_OAUTH_REDIRECT_URI?: string;
  /**
   * All four or none. `PULL_REQUEST_PREVIEWS_ENABLED` is only ever "true": apps/api queues a pull request preview, and
   * answers the gateway's preview routes, only when it is. The other three let it capture a preview's screenshot.
   */
  readonly PULL_REQUEST_PREVIEWS_ENABLED?: 'true';
  readonly SCREENSHOT_WORKER_URL?: string;
  readonly SCREENSHOT_SIGNING_SECRET?: string;
  readonly SCREENSHOT_ALLOWED_HOSTS?: string;
} & SelfHostContainerEnv;

export function apiContainerEnv(env: GatewayEnv): ApiContainerEnv {
  return {
    ...stripeContainerEnv(env),
    ...selfHostContainerEnv(env),
    ...secretsContainerEnv(env),
    ...platformContainerEnv(env),
    ...githubContainerEnv(env),
    ...pullRequestPreviewContainerEnv(env),
    ...(env.USAGE_CREDITS_ENFORCED === 'true' ? { USAGE_CREDITS_ENFORCED: 'true' as const } : {}),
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

/** A hosted organization's `org-<hex>`, or a UUID. */
const ORGANIZATION_ID = /^(org-[0-9a-f]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
let saidInvalidWorkspace = false;

/**
 * The workspace whose owners and admins are apps/api's platform admins (the feedback board, and repair of transferred
 * repositories). Left out when unset, blank or not an organization id, so nobody is: apps/api refuses to start on a
 * value it does not accept.
 */
function platformContainerEnv(env: GatewayEnv): Pick<ApiContainerEnv, 'FEEDBACK_PLATFORM_WORKSPACE_ID'> {
  const workspaceId = env.FEEDBACK_PLATFORM_WORKSPACE_ID?.trim();
  if (workspaceId === undefined || workspaceId === '') return {};
  if (ORGANIZATION_ID.test(workspaceId)) return { FEEDBACK_PLATFORM_WORKSPACE_ID: workspaceId };
  if (!saidInvalidWorkspace) console.warn({ event: 'platform_workspace.invalid' });
  saidInvalidWorkspace = true;
  return {};
}

export interface PullRequestPreviewSettings {
  /** The origin previews are served on. */
  readonly origin: URL;
  readonly screenshotWorkerUrl: string;
  readonly screenshotSigningSecret: string;
}

/**
 * The one switch for hosted previews, a pull request's and a repository's alike. They are on only when all three
 * settings are set: the origin previews are served on (PREVIEW_PUBLIC_ORIGIN, an http or https address), the
 * screenshot Worker (SCREENSHOT_WORKER_URL) and the secret shared with it (SCREENSHOT_SIGNING_SECRET).
 *
 * The origin must be a host of its own: the preview host Worker's (gitvise-cloud apps/preview-host), which serves
 * previews and nothing else. A preview is a tenant's own code, so it is never served on a host people sign in on or
 * the API answers on: an origin that is this gateway's host (CLOUDFLARE_GATEWAY_URL), the web app's
 * (PUBLIC_APP_URL, BILLING_RETURN_URL) or a passkey origin (WEBAUTHN_ORIGINS) leaves previews off.
 *
 * With any of that missing or wrong this answers undefined and previews are off everywhere: apps/api is not told
 * they are on, so it queues nothing; a job already on the queue builds and stops nothing; and the preview address
 * answers 404. Every part of the gateway that touches a preview asks here, so there is no half-on state.
 */
export function pullRequestPreviewSettings(
  env: Pick<
    GatewayEnv,
    | 'PREVIEW_PUBLIC_ORIGIN'
    | 'SCREENSHOT_WORKER_URL'
    | 'SCREENSHOT_SIGNING_SECRET'
    | 'CLOUDFLARE_GATEWAY_URL'
    | 'PUBLIC_APP_URL'
    | 'BILLING_RETURN_URL'
    | 'WEBAUTHN_ORIGINS'
  >,
): PullRequestPreviewSettings | undefined {
  const screenshotWorkerUrl = env.SCREENSHOT_WORKER_URL?.trim() ?? '';
  const screenshotSigningSecret = env.SCREENSHOT_SIGNING_SECRET?.trim() ?? '';
  const rawOrigin = env.PREVIEW_PUBLIC_ORIGIN?.trim() ?? '';
  if (screenshotWorkerUrl === '' || screenshotSigningSecret === '' || rawOrigin === '') return undefined;
  let origin: URL;
  try {
    origin = new URL(rawOrigin);
  } catch {
    return undefined;
  }
  if ((origin.protocol !== 'https:' && origin.protocol !== 'http:') || origin.hostname === '') return undefined;
  const ownHosts = [env.CLOUDFLARE_GATEWAY_URL, env.PUBLIC_APP_URL, env.BILLING_RETURN_URL, ...(env.WEBAUTHN_ORIGINS ?? '').split(',')]
    .map((value) => hostOf(value))
    .filter((host) => host !== undefined);
  if (ownHosts.includes(origin.host.toLowerCase())) return undefined;
  return { origin, screenshotWorkerUrl, screenshotSigningSecret };
}

function hostOf(value: string | undefined): string | undefined {
  try {
    return value === undefined || value.trim() === '' ? undefined : new URL(value.trim()).host.toLowerCase();
  } catch {
    return undefined;
  }
}

type PullRequestPreviewContainerEnv = Pick<
  ApiContainerEnv,
  'PULL_REQUEST_PREVIEWS_ENABLED' | 'SCREENSHOT_WORKER_URL' | 'SCREENSHOT_SIGNING_SECRET' | 'SCREENSHOT_ALLOWED_HOSTS'
>;

/**
 * What apps/api is told about pull request previews. While they are off, nothing: the flag is left out, and apps/api
 * reads a missing flag as off. While they are on: the flag, and what it needs to take a preview's screenshot and
 * console check, which is the screenshot Worker, the secret it shares with that Worker, and the one host a capture
 * may load, the host previews are served on.
 */
function pullRequestPreviewContainerEnv(env: GatewayEnv): PullRequestPreviewContainerEnv {
  const settings = pullRequestPreviewSettings(env);
  if (settings === undefined) return {};
  return {
    PULL_REQUEST_PREVIEWS_ENABLED: 'true',
    SCREENSHOT_WORKER_URL: settings.screenshotWorkerUrl,
    SCREENSHOT_SIGNING_SECRET: settings.screenshotSigningSecret,
    SCREENSHOT_ALLOWED_HOSTS: settings.origin.hostname,
  };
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
 * configured when these are absent, so unset or blank values are left out entirely. apps/api starts no trial on the
 * hosted service (the route answers 410): this gateway's webhook handles none.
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
