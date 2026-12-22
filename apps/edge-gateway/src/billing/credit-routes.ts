import { GalelightError } from '@galelight/core';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { AppEnv } from '../app-env';
import { readJson } from '../http';
import { changeTeamSeats, startPortal, startTeamCheckout, startTopUp } from './credit-checkout';
import { emptyCiUsage } from './credit-status';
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

/** A limit is whole micro-USD, from $0 to $1,000,000 a month. */
const MAX_CAP_MICRO = 1_000_000_000_000;
const CAP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function capIdOf(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !CAP_ID.test(value)) throw new GalelightError('INVALID_REQUEST', `${label} must be an identifier`);
  return value;
}

/**
 * The monthly spend limits in force, each with what has been spent and held against it this UTC month. Any member
 * may read them: a member who is refused for a cap is told which one.
 */
creditRoutes.get('/caps', async (c) => {
  const { orgId } = c.get('principal');
  const store = createUsageCreditsStore(c.env.D1);
  const wallet = await store.findWallet('org', orgId);
  const caps = wallet === undefined ? [] : await store.listCaps(wallet.id);
  return c.json({
    caps: caps.map((cap) => ({ userId: cap.userId, repoId: cap.repoId, monthlyLimitMicro: cap.monthlyLimitMicro, spentMicro: cap.spentMicro })),
  });
});

/**
 * Sets, changes or (with `monthlyLimitMicro: null`) removes a limit: for the whole organization when neither a
 * member nor a repository is named, or for a member, a repository, or a member in a repository.
 */
creditRoutes.put('/caps', requireBillingAdmin, async (c) => {
  const { orgId } = c.get('principal');
  const body = await readJson<{ userId?: unknown; repoId?: unknown; monthlyLimitMicro?: unknown }>(c.req.raw);
  const userId = capIdOf(body.userId, 'userId');
  const repoId = capIdOf(body.repoId, 'repoId');
  const limit = body.monthlyLimitMicro;
  if (limit !== null && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0 || limit > MAX_CAP_MICRO)) {
    throw new GalelightError('INVALID_REQUEST', 'monthlyLimitMicro must be whole micro-dollars from 0 to 1,000,000,000,000, or null to remove the limit');
  }
  if (userId !== null) {
    const member = await c.env.D1.prepare('SELECT id FROM users WHERE id = ?1 AND org_id = ?2').bind(userId, orgId).first();
    if (member === null) throw new GalelightError('INVALID_REQUEST', 'userId is not a member of this organization');
  }
  const store = createUsageCreditsStore(c.env.D1);
  const wallet = await store.ensureWallet('org', orgId);
  await store.setCap(wallet.id, { userId, repoId }, limit);
  return c.json({ userId, repoId, monthlyLimitMicro: limit });
});

/** The ledger, newest first. A member sees their own rows; an owner or admin sees every row. */
creditRoutes.get('/ledger', async (c) => {
  const { orgId, userId } = c.get('principal');
  const store = createUsageCreditsStore(c.env.D1);
  const wallet = await store.findWallet('org', orgId);
  if (wallet === undefined) return c.json({ entries: [] });
  const limit = Number(c.req.query('limit') ?? '50');
  const before = Number(c.req.query('before') ?? '');
  const entries = await store.listLedger(wallet.id, {
    ...((await isBillingAdmin(c)) ? {} : { userId }),
    limit: Number.isSafeInteger(limit) ? limit : 50,
    ...(Number.isSafeInteger(before) && before > 0 ? { before } : {}),
  });
  return c.json({
    // The row's parts, so a row can be opened to show how its total was made. Its metadata stays on the server.
    entries: entries.map((entry) => ({
      id: entry.id,
      type: entry.type,
      userId: entry.userId,
      repoId: entry.repoId,
      rawCostMicro: entry.rawCostMicro,
      markupMicro: entry.markupMicro,
      fixedFeeMicro: entry.fixedFeeMicro,
      totalMicro: entry.totalMicro,
      absorbedMicro: entry.absorbedMicro,
      balanceAfterMicro: entry.balanceAfterMicro,
      rateCardVersion: entry.rateCardVersion,
      createdAt: entry.createdAt,
    })),
  });
});

/** This UTC month's charges by kind, repository and member, with CI time. A member sees only their own charges. */
creditRoutes.get('/usage', async (c) => {
  const { orgId, userId } = c.get('principal');
  const store = createUsageCreditsStore(c.env.D1);
  const wallet = await store.findWallet('org', orgId);
  const month = c.req.query('month');
  if (month !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new GalelightError('INVALID_REQUEST', 'month is a UTC month such as 2026-12');
  if (wallet === undefined) {
    return c.json({ periodKey: month ?? new Date().toISOString().slice(0, 7), totalMicro: 0, byKind: [], byRepo: [], byMember: [], ci: emptyCiUsage() });
  }
  const summary = await store.usageSummary(wallet.id, {
    ...(month === undefined ? {} : { periodKey: month }),
    ...((await isBillingAdmin(c)) ? {} : { userId }),
  });
  return c.json({ ...summary, ci: await store.ciUsage(wallet.id) });
});
