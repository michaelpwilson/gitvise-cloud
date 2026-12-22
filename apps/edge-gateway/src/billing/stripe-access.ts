/**
 * Whether this deployment may talk to Stripe, decided from its secrets alone. Every Stripe path asks here first and
 * fails closed: with no key the answer is "billing is not configured", and a live key is refused unless the
 * deployment says, with `STRIPE_LIVE_MODE_ALLOWED` set to exactly `true`, that it takes real money. Staging never
 * sets it, so a live key pasted into staging by mistake can charge nobody.
 *
 * The key is read by name from the Worker's secrets and is never logged, returned or put in an error.
 */

export const BILLING_NOT_CONFIGURED = 'billing is not configured';
export const LIVE_MODE_REFUSED = 'billing is in test mode here, and a live Stripe key or event was refused';

export interface StripeEnv {
  readonly STRIPE_SECRET_KEY?: string | undefined;
  readonly STRIPE_WEBHOOK_SECRET?: string | undefined;
  readonly STRIPE_LIVE_MODE_ALLOWED?: string | undefined;
  readonly STRIPE_PRICE_TEAM_SEAT?: string | undefined;
  readonly BILLING_RETURN_URL?: string | undefined;
  /** Test double for Stripe's API. Never set by Wrangler: with none, calls go to `fetch`. */
  readonly STRIPE_FETCHER?: { fetch: typeof fetch } | undefined;
}

export type StripeAccess =
  | { readonly ok: true; readonly secretKey: string; readonly returnUrl: string; readonly fetchImpl: typeof fetch }
  | { readonly ok: false; readonly code: 'UNCONFIGURED' | 'LIVE_MODE_REFUSED'; readonly message: string };

/** Only the exact text `true` lets a live key or a live event through. */
export function liveModeAllowed(env: StripeEnv): boolean {
  return env.STRIPE_LIVE_MODE_ALLOWED === 'true';
}

/** Stripe's test keys start `sk_test_` (secret) or `rk_test_` (restricted). Anything else is treated as live. */
export function isTestKey(key: string): boolean {
  return key.startsWith('sk_test_') || key.startsWith('rk_test_');
}

/** The key and return URL for a Stripe API call, or why there can be none. */
export function stripeAccess(env: StripeEnv): StripeAccess {
  const secretKey = (env.STRIPE_SECRET_KEY ?? '').trim();
  const returnUrl = (env.BILLING_RETURN_URL ?? '').trim();
  if (secretKey === '' || returnUrl === '') {
    return { ok: false, code: 'UNCONFIGURED', message: BILLING_NOT_CONFIGURED };
  }
  if (!isTestKey(secretKey) && !liveModeAllowed(env)) {
    return { ok: false, code: 'LIVE_MODE_REFUSED', message: LIVE_MODE_REFUSED };
  }
  const fetcher = env.STRIPE_FETCHER;
  const fetchImpl: typeof fetch = fetcher === undefined ? fetch : (input, init) => fetcher.fetch(input, init);
  return { ok: true, secretKey, returnUrl, fetchImpl };
}

/** The webhook signing secret, or an empty string when the webhook must refuse everything. */
export function stripeWebhookSecret(env: StripeEnv): string {
  return (env.STRIPE_WEBHOOK_SECRET ?? '').trim();
}
