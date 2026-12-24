import type { GitViseSandbox } from '@galelight/adapter-cloudflare';
import type { GitViseBindings } from '@galelight/adapter-cloudflare';
import type { BillingGuardDurableObject } from './billing/billing-guard';
import type { GitViseApiContainer } from './api-container';
import type { PreviewContainer } from './previews/preview-container';
import type { UserNotificationDO } from './realtime/user-notification.do';
import type { ChatRoomDO } from './realtime/chat-room.do';
import type { CollabDocumentDO } from './collab/collab-document.do';
import type { GatewayKvEntry } from './kv/gateway-kv-entry';
import type { ApiJobMessage } from './queues/api-job-message';

/**
 * Everything the gateway Worker is bound to. `GitViseBindings` covers the adapter bindings. This adds the
 * D1 and KV bindings the gateway uses directly, the billing Durable Object, and the secrets and prices
 * for Stripe.
 *
 * Secrets are set with `wrangler secret put`. Prices and URLs are plain vars in wrangler.jsonc.
 */
export interface GatewayEnv extends GitViseBindings {
  /** D1 database holding the commit-to-packfile index, billing, identity, and the Stripe event log. */
  readonly D1: D1Database;
  /** KV namespace for API-key lookups (short-lived cache) and deployment config. */
  readonly KV: KVNamespace;
  /** Single writer for each organisation's live credit balance, addressed by org id. */
  readonly BILLING_GUARD: DurableObjectNamespace<BillingGuardDurableObject>;
  /**
   * One Durable Object per key, for `/internal/kv/*`. Atomic `ifAbsent`, counters, and expiry need a single writer per
   * key, which Workers KV cannot give.
   */
  readonly KV_ENTRIES: DurableObjectNamespace<GatewayKvEntry>;
  /** Queue for jobs the apps/api container runs. The gateway's consumer delivers each one to `GitViseApiContainer`. */
  readonly API_JOBS: Queue<ApiJobMessage>;
  /**
   * The apps/api container. Every request the gateway does not own, and every queue delivery, goes to its single
   * instance (`API_CONTAINER_INSTANCE`). See ./api-container.ts.
   */
  readonly GitViseApiContainer: DurableObjectNamespace<GitViseApiContainer>;
  /** One preview container per repository's default-branch preview, named by preview id (src/previews). */
  readonly PREVIEW_CONTAINER: DurableObjectNamespace<PreviewContainer>;
  /** The check container: the sandbox with the gitvise repository's dependencies installed. Optional, so a deployment without it still starts. */
  readonly CHECK_CONTAINERS?: DurableObjectNamespace<GitViseSandbox>;
  /** The test sandbox: the sandbox that can install a lockfile's packages (src/sandbox). Optional, so a deployment without it still starts. */
  readonly TEST_SANDBOXES?: DurableObjectNamespace<GitViseSandbox>;
  /** One Durable Object per user, holding that user's open notification sockets. See ./realtime. */
  readonly USER_NOTIFICATIONS: DurableObjectNamespace<UserNotificationDO>;
  /** One Durable Object per chat, holding that chat's open sockets. See ./realtime. */
  readonly CHAT_ROOMS: DurableObjectNamespace<ChatRoomDO>;
  /** One Durable Object per document of the collaborative editor, named `<repository id>/<path>`. See ./collab. */
  readonly COLLAB_DOCUMENTS: DurableObjectNamespace<CollabDocumentDO>;
  /** Edge rate limit for requests forwarded to apps/api. Optional so tests and local runs without the binding still work. */
  readonly API_RATE_LIMIT?: RateLimit | undefined;
  /** The larger allowance of a signed-in user. Without it they are counted by `API_RATE_LIMIT`. */
  readonly API_RATE_LIMIT_USER?: RateLimit | undefined;
  /**
   * Public origin of this gateway, with no trailing slash. apps/api calls the gateway's `/internal/*` routes here, so
   * it must reach this Worker. Plain var in wrangler.jsonc.
   */
  readonly CLOUDFLARE_GATEWAY_URL?: string | undefined;

  /**
   * The origin hosted previews are served on, with no trailing slash: the address of the preview host Worker
   * (apps/preview-host), which serves previews and nothing else. The pages served there are a tenant's own app, so it
   * is never this Worker's host, the web app's, or a passkey origin: any of those leaves previews off. Plain var in
   * wrangler.jsonc. Previews are on only when this, SCREENSHOT_WORKER_URL and SCREENSHOT_SIGNING_SECRET are all set
   * (`pullRequestPreviewSettings` in ./api-container.ts); with any one empty or unset they are off.
   */
  readonly PREVIEW_PUBLIC_ORIGIN?: string | undefined;

  /**
   * Base URL of the screenshot Worker (gitvise/apps/screenshot-worker), which holds the Browser Rendering binding.
   * apps/api calls it to take the screenshot and console check of a pull request preview. Plain var in wrangler.jsonc.
   * Forwarded to the apps/api container only together with SCREENSHOT_SIGNING_SECRET and PREVIEW_PUBLIC_ORIGIN.
   */
  readonly SCREENSHOT_WORKER_URL?: string | undefined;

  /**
   * Secret. HMAC key shared with the screenshot Worker, at least 32 characters. Set the same value on both with
   * `wrangler secret put SCREENSHOT_SIGNING_SECRET`.
   */
  readonly SCREENSHOT_SIGNING_SECRET?: string | undefined;

  /**
   * Secret. Operator key for internal jobs only (manual reconciliation under `/api/admin/*`). It is never a tenant
   * credential: `/v1/*` and `/api/billing/*` refuse it. Set with `wrangler secret put GATEWAY_API_TOKEN`.
   */
  readonly GATEWAY_API_TOKEN?: string | undefined;
  /**
   * Secret. HMAC key that signs dashboard session tokens. Without it, sign-up and sign-in refuse, and session
   * cookies are never accepted. Set with `wrangler secret put SESSION_SECRET`, using at least 32 random bytes.
   */
  readonly SESSION_SECRET?: string | undefined;

  /**
   * Secret. HMAC key for `gitvise-internal-v1` requests from the apps/api container under `/internal/*`. It must
   * match the container's `INTERNAL_GATEWAY_SECRET`. Without it, every internal route refuses. Set with
   * `wrangler secret put INTERNAL_GATEWAY_SECRET`.
   */
  readonly INTERNAL_GATEWAY_SECRET?: string | undefined;

  /**
   * Secret. Base64 DER PKCS#8 Ed25519 private key that signs enterprise audit records. It is forwarded to the apps/api
   * container, the only service that writes audit records. Without it apps/api skips every audit record and logs a
   * warning. `/api/health` reports whether it is set, never its value. Set with `wrangler secret put AUDIT_SIGNING_KEY`.
   */
  readonly AUDIT_SIGNING_KEY?: string | undefined;

  /**
   * Secret. 32 random bytes, base64 (`openssl rand -base64 32`). Forwarded to the apps/api container, which encrypts
   * repository secrets and user webhook signing secrets with it. Without it those features answer 503. Losing it
   * makes every stored secret unreadable. Set with `wrangler secret put SECRETS_ENCRYPTION_KEY`.
   */
  readonly SECRETS_ENCRYPTION_KEY?: string | undefined;

  /**
   * The GitHub OAuth app behind "Continue with GitHub". All three are forwarded to the apps/api container, and only
   * when all three are set: with any one missing, apps/api reports GitHub sign-in as not configured (503) and the
   * web app must not show the button (`GITHUB_SIGNIN_ENABLED` on the web Worker).
   *
   * `GITHUB_OAUTH_CLIENT_SECRET` is a secret. The client id is public, but all three are set the same way so they
   * change together: `wrangler secret put GITHUB_OAUTH_CLIENT_ID`, `wrangler secret put GITHUB_OAUTH_CLIENT_SECRET`,
   * `wrangler secret put GITHUB_OAUTH_REDIRECT_URI`. The redirect URI is the web app's callback, exactly as entered
   * in the OAuth app: `https://<web host>/api/auth/github/callback`. A running container keeps the environment it
   * started with, so a changed value needs a new `API_CONTAINER_INSTANCE` name.
   */
  readonly GITHUB_OAUTH_CLIENT_ID?: string | undefined;
  readonly GITHUB_OAUTH_CLIENT_SECRET?: string | undefined;
  readonly GITHUB_OAUTH_REDIRECT_URI?: string | undefined;

  /**
   * Plain vars, passed by the deploy (`--var`, see scripts/d1-deploy.mjs): the commit of the gitvise checkout the
   * apps/api image was built from, and this repository's own. `/api/health` reports both. See ./deployed-version.ts.
   */
  readonly APP_COMMIT?: string | undefined;
  readonly GATEWAY_COMMIT?: string | undefined;

  /**
   * The Usage Credits switch. Plain var in wrangler.jsonc. Only the exact text `true` turns it on: every metered
   * model call then reserves Galelight Usage Credits in D1 before the provider is called, and an organisation with
   * too little credit is refused with 402. Any other value, or none, keeps the earlier behaviour. See
   * ./billing/usage-credits.ts.
   */
  readonly USAGE_CREDITS_ENFORCED?: string | undefined;

  /** Secret. Stripe API key used for Checkout sessions. */
  readonly STRIPE_SECRET_KEY?: string | undefined;
  /** Secret. Signing secret for webhook endpoints (`whsec_...`). Without it, the webhook route refuses everything. */
  readonly STRIPE_WEBHOOK_SECRET?: string | undefined;
  /**
   * Plain var. Only the exact text `true` lets a live Stripe key or a live-mode webhook event through. Staging never
   * sets it, so every Stripe path there is test mode only. See ./billing/stripe-access.ts.
   */
  readonly STRIPE_LIVE_MODE_ALLOWED?: string | undefined;
  /** Optional price id for one Team seat a month. Empty sends the $15 price inline, so no Stripe price need exist. */
  readonly STRIPE_PRICE_TEAM_SEAT?: string | undefined;
  /** Test double for Stripe's API. Never set by Wrangler. */
  readonly STRIPE_FETCHER?: { fetch: typeof fetch } | undefined;
  /** Price ids. Plain vars in wrangler.jsonc. Empty means that product cannot be purchased. */
  readonly STRIPE_PRICE_PRO?: string | undefined;
  readonly STRIPE_PRICE_BUSINESS_SEAT?: string | undefined;
  readonly STRIPE_PRICE_ENTERPRISE_SEAT?: string | undefined;
  readonly STRIPE_PRICE_TOPUP_15?: string | undefined;
  /** Where Checkout sends the customer back to. Must be an https URL you control. */
  readonly BILLING_RETURN_URL?: string | undefined;

  /**
   * The loop in which this instance builds itself. Plain vars in wrangler.jsonc. The loop runs only when both the
   * workspace and the repository are set, and spends only when the ceiling (tokens per UTC day) is set too. All
   * three are forwarded to the apps/api container. See ./self-host/loop.ts.
   */
  readonly SELF_HOST_WORKSPACE_ID?: string | undefined;

  /**
   * Optional. The id of the platform's own workspace, forwarded to the apps/api container: its owners and admins see
   * every feedback report and may repair transferred repositories. Unset, nobody can. Set it per deployment with
   * `wrangler secret put FEEDBACK_PLATFORM_WORKSPACE_ID`, so that a deploy keeps it.
   */
  readonly FEEDBACK_PLATFORM_WORKSPACE_ID?: string | undefined;
  readonly SELF_HOST_REPOSITORY_ID?: string | undefined;
  readonly SELF_HOST_DAILY_TOKEN_CEILING?: string | undefined;

  /**
   * Cloudflare Email Service binding, used for the signup confirmation email. Without it, signup refuses to start,
   * so no account is created that cannot be confirmed. Set in wrangler.jsonc under `send_email`.
   */
  readonly EMAIL?: SendEmail | undefined;
  /** Sender of the signup email. Must be on a domain verified for Email Service. Plain var in wrangler.jsonc. */
  readonly SIGNUP_FROM_ADDRESS?: string | undefined;
  /**
   * `on` lets the timer delete stored files that nothing refers to, and only once the backfill of older files is
   * complete (src/deletion/cron.ts). Anything else, and unset, deletes nothing. Off in every configuration file.
   */
  readonly STORED_OBJECT_DELETE?: string | undefined;
  /**
   * The public origin the web app is served from, with no trailing slash. The confirmation link and the redirect after
   * confirming both use it. Plain var in wrangler.jsonc.
   */
  readonly PUBLIC_APP_URL?: string | undefined;

  /**
   * The account's workers.dev subdomain, without `.workers.dev`. A team's identity provider may not be under it. Needed
   * only where no configured URL is on workers.dev; while none names it, no workers.dev issuer is taken at all. Plain
   * var in wrangler.jsonc.
   */
  readonly WORKERS_DEV_SUBDOMAIN?: string | undefined;

  /**
   * WebAuthn relying party for passkeys, passed to the apps/api container. The RP ID must be the host the browser is
   * on (`web.gitvise.com`), and the origin list must be the https origin of that host. Plain vars in wrangler.jsonc.
   */
  readonly WEBAUTHN_RP_ID?: string | undefined;
  readonly WEBAUTHN_RP_NAME?: string | undefined;
  readonly WEBAUTHN_ORIGINS?: string | undefined;
}
