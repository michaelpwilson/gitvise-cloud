import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { AppEnv } from '../app-env';
import { readJson } from '../http';
import { changeTeamSeats, startPortal, startTeamCheckout, startTopUp } from './credit-checkout';
import { stripeAccess, type StripeAccess } from './stripe-access';
import { createUsageCreditsStore } from './usage-credits';

/**
 * Buying Galelight Usage Credits and Team seats. Mounted under `/api/billing`, behind `requirePrincipal`: the
 * organization is always the caller's own, from their credential.
 *
 * Only an owner or an admin of the organization may buy, since it changes what the organization pays. Every route
 * fails closed with "billing is not configured" when the Stripe key is absent, and refuses a live key on a deployment
 * that has not said it takes real money.
 */
export const creditRoutes = new Hono<AppEnv>();

/**
 * Owners and admins. The gateway's session knows two roles, `owner` and `member`, so an admin is looked up on the
 * user's own row for the organization the session is for.
 */
export const requireBillingAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!(await isBillingAdmin(c))) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'only an owner or admin of the organization can do this' } }, 403);
  }
  return next();
};

export async function isBillingAdmin(c: Context<AppEnv>): Promise<boolean> {
  const principal = c.get('principal');
  if (principal.role === 'owner') return true;
  const row = await c.env.D1.prepare('SELECT role FROM users WHERE id = ?1 AND org_id = ?2')
    .bind(principal.userId, principal.orgId)
    .first<{ role: string }>();
  return row?.role === 'admin' || row?.role === 'owner';
}

type ReadyStripe = Extract<StripeAccess, { ok: true }>;

/** The Stripe key for this request, or the refusal to send: 503, with nothing about the key in it. */
function stripeOrRefusal(c: Context<AppEnv>): ReadyStripe | Response {
  const access = stripeAccess(c.env);
  if (access.ok) return access;
  return c.json({ error: { code: access.code, message: access.message } }, 503);
}

creditRoutes.post('/topup', requireBillingAdmin, async (c) => {
  const { orgId, userId } = c.get('principal');
  const body = await readJson<{ amountUsd?: unknown }>(c.req.raw);
  const stripe = stripeOrRefusal(c);
  if (stripe instanceof Response) return stripe;
  const started = await startTopUp({
    db: c.env.D1,
    store: createUsageCreditsStore(c.env.D1),
    stripe,
    orgId,
    userId,
    amountUsd: body.amountUsd,
    now: Date.now(),
  });
  return c.json(started, 201);
});

creditRoutes.post('/team', requireBillingAdmin, async (c) => {
  const { orgId, userId } = c.get('principal');
  const body = await readJson<{ seats?: unknown }>(c.req.raw);
  const stripe = stripeOrRefusal(c);
  if (stripe instanceof Response) return stripe;
  const started = await startTeamCheckout({
    db: c.env.D1,
    stripe,
    orgId,
    userId,
    seats: body.seats,
    seatPriceId: c.env.STRIPE_PRICE_TEAM_SEAT,
  });
  return c.json(started, 201);
});

creditRoutes.post('/seats', requireBillingAdmin, async (c) => {
  const { orgId } = c.get('principal');
  const body = await readJson<{ seats?: unknown }>(c.req.raw);
  const stripe = stripeOrRefusal(c);
  if (stripe instanceof Response) return stripe;
  return c.json(await changeTeamSeats({ db: c.env.D1, stripe, orgId, seats: body.seats }));
});

creditRoutes.post('/portal', requireBillingAdmin, async (c) => {
  const { orgId } = c.get('principal');
  const stripe = stripeOrRefusal(c);
  if (stripe instanceof Response) return stripe;
  return c.json(await startPortal({ db: c.env.D1, stripe, orgId }), 201);
});
