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
export const API_CONTAINER_INSTANCE = 'api-2';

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
  readonly NATIVE_CORE_HEALTH_METRICS_URL: string;
  readonly WEBAUTHN_RP_ID: string;
  readonly WEBAUTHN_RP_NAME: string;
  readonly WEBAUTHN_ORIGINS: string;
};

export function apiContainerEnv(env: GatewayEnv): ApiContainerEnv {
  return {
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
 * Whether the audit signing key is set on the gateway, which is the same binding the apps/api container receives.
 * Reports presence only. The value never leaves the Worker.
 */
export function auditSigningConfigured(env: Pick<GatewayEnv, 'AUDIT_SIGNING_KEY'>): boolean {
  return (env.AUDIT_SIGNING_KEY ?? '').trim() !== '';
}
