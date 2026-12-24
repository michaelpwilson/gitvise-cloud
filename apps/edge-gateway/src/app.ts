import { recordStoredFile } from './deletion/stored-objects';
import { Hono, type Context } from 'hono';
import {
  GalelightError,
  type AgentCursorPresence,
  type BlobEncoding,
  type BlobKind,
  type GalelightErrorCode,
  type RealtimeEvent,
  BLOB_KINDS,
  type RealtimeRoomRef,
  type SandboxExecRequest,
  type SandboxLeaseRequest,
  TRACE_ID_HEADER,
  type VectorQuery,
  type VectorRecord,
  type VectorRecordKind,
} from '@galelight/core';
import { toBase64, SandboxBusyError } from '@galelight/adapter-cloudflare';
import type { AppEnv } from './app-env';
import { gatewayTimerFor, withGatewayTiming } from './telemetry';
import { createEdgeServices, CommitSnapshotConflict } from './composition';
import { RetryableWebhookError } from './billing/errors';
import { UsageCreditsRefusal } from '@galelight/usage-credits';
import { markStripeEvent, hasSeenStripeEvent } from './billing/ledger';
import { verifyStripeSignature, type StripeEvent } from './billing/stripe';
import { applyUsageCreditsEvent, USAGE_CREDITS_STRIPE_EVENTS } from './billing/credit-events';
import { billingAccount, creditRoutes } from './billing/credit-routes';
import { retirePenceBalances } from './billing/pence-retirement';
import { billingStatus } from './billing/credit-status';
import { liveModeAllowed, stripeWebhookSecret, BILLING_NOT_CONFIGURED, LIVE_MODE_REFUSED } from './billing/stripe-access';
import { createUsageCreditsStore, usageCreditsEnforced } from './billing/usage-credits';
import { refuseCrossSiteWrite, requireOperator, requireOwner, requirePrincipal, requireSession, resolvePrincipal } from './auth/principal';
import { limitForwardedRequest, limitSignIn } from './rate-limit';
import { CLIENT_ADDRESS_HEADER, FORWARDED_CLIENT_ADDRESS_HEADER, forwardedClientAddress } from './client-address';
import { GATEWAY_IDENTITY_HEADERS, setGatewayIdentity } from './auth/gateway-identity';
import { authRoutes } from './routes/auth';
import { keyRoutes } from './routes/keys';
import { linkedByPerson } from './sso/reach';
import { chatWorkspaces, publishingCheck, refusedInSsoSession } from './sso/restricted-routes';
import { ssoSettingsRoutes } from './sso/settings-routes';
import { internalRoutes } from './internal/routes';
import { chatSocket, notificationSocket } from './realtime/routes';
import { collabSocket } from './collab/routes';
import { readJson } from './http';
import { assertLeaseOwner, forgetLease, recordLeaseOwner, scopeFlowSpec, scopeId, unscopeId } from './tenancy';
import type { GatewayEnv } from './env';
import { apiContainer, auditSigningConfigured } from './api-container';
import { deployedVersion } from './deployed-version';

export type { AppEnv } from './app-env';

type ErrorStatus = 400 | 404 | 409 | 423 | 502 | 503;

const STATUS_BY_CODE: Record<GalelightErrorCode, ErrorStatus> = {
  INVALID_REQUEST: 400,
  NOT_FOUND: 404,
  INVALID_STATE: 409,
  LOCK_HELD: 423,
  TIER_UNAVAILABLE: 503,
  UPSTREAM_FAILURE: 502,
  CONFLICT: 409,
};

const TASK_ACTIONS = ['start', 'finish', 'fail'] as const;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** An organisation id as the admin routes accept it: a UUID, or org- followed by hex. */
const ORG_ID_PATTERN = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|org-[0-9a-f]+)$/i;
const MAX_SEATS = 10_000;
const MAX_RECONCILE_ORGS = 500;

export const app = new Hono<AppEnv>();

// Every response carries the trace ID and the gateway's timing, whoever built it. The timer is set before any route
// runs, so a refusal the gateway writes itself (an auth failure, a rate limit, a 404) is as traceable as one from apps/api.
app.use('*', async (c, next) => {
  const timer = gatewayTimerFor(c.req.raw);
  c.set('timer', timer);
  await next();
  const timed = withGatewayTiming(c.res, timer);
  // Hono's `c.res =` copies the previous response's headers onto the new one, which would put the upstream
  // Server-Timing back over the merged value. Clearing the slot first makes the assignment a plain replacement.
  c.res = undefined as unknown as Response;
  c.res = timed;
});

const API_SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ['Strict-Transport-Security', 'max-age=31536000; includeSubDomains'],
  ['X-Content-Type-Options', 'nosniff'],
  ['Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'"],
  ['Referrer-Policy', 'no-referrer'],
];

/**
 * Adds the API security headers to a response the gateway built or forwarded. A header the upstream already set is kept.
 * A WebSocket upgrade is returned as it is. The headers are copied into a new response, so a response with immutable
 * headers (a forwarded `fetch` result) is handled too.
 */
export function withApiSecurityHeaders(response: Response): Response {
  if (response.status === 101 || (response as Response & { webSocket?: unknown }).webSocket) {
    return response;
  }
  const headers = new Headers(response.headers);
  for (const [name, value] of API_SECURITY_HEADERS) {
    if (!headers.has(name)) {
      headers.set(name, value);
    }
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// Runs inside the timing middleware, so it covers the gateway's own refusals, its 404s and everything forwarded.
app.use('*', async (c, next) => {
  await next();
  const secured = withApiSecurityHeaders(c.res);
  if (secured !== c.res) {
    c.res = undefined as unknown as Response;
    c.res = secured;
  }
});

/** An encoded letter, digit, "-", "_", "." or backslash. None of them has to be encoded in a path. */
const NEEDLESS_ENCODING = /%(2[de]|3\d|4[1-9a-f]|5[0-9acf]|6[1-9a-f]|7[0-9a])/i;

// A path is read the same way by this gateway and by whatever it forwards to only if nothing in it is encoded without
// need, so such a path is refused before any route runs. The query is not looked at.
app.use('*', async (c, next) => {
  if (NEEDLESS_ENCODING.test(new URL(c.req.url).pathname)) {
    return c.json({ error: { code: 'BAD_PATH', message: 'path is encoded where it need not be' } }, 400);
  }
  return next();
});

app.onError((error, c) => {
  if (error instanceof GalelightError) {
    return c.json({ error: { code: error.code, message: error.message } }, STATUS_BY_CODE[error.code]);
  }
  if (error instanceof UsageCreditsRefusal) {
    // Galelight Usage Credits could not cover the work, a spend cap was reached, or the balance is frozen.
    return c.json({ error: { code: error.code, message: error.message, details: error.details } }, 402);
  }
  if (error instanceof SandboxBusyError) {
    return c.json({ error: { code: error.code, message: error.message } }, 503);
  }
  if (error instanceof CommitSnapshotConflict) {
    return c.json({ error: { code: 'CONFLICT', message: error.message } }, 409);
  }
  console.error(error);
  return c.json({ error: { code: 'INTERNAL', message: 'internal error' } }, 500);
});

app.notFound((c) => c.json({ error: { code: 'NOT_FOUND', message: 'no such route' } }, 404));

// A session made by single sign-on can sign in and do the organization's work, and cannot make anything that outlives
// it: a write goes through only when it is on the allowed list. Held here, before every route, so what this Worker
// answers and what it forwards to apps/api are held alike: ./sso/restricted-routes.ts.
app.use('*', async (c, next) => {
  const { pathname } = new URL(c.req.url);
  const refused = refusedInSsoSession(c.req.method, pathname);
  const publishes = refused ? undefined : publishingCheck(c.req.method, pathname);
  const chats = refused ? [] : chatWorkspaces(c.req.method, pathname);
  if (!refused && publishes === undefined && chats.length === 0) return next();
  const principal = await resolvePrincipal(c);
  if (principal?.sso === undefined) return next();
  const { sso, userId } = principal;
  // An account single sign-on made has no other way to sign in, and nothing the provider was not trusted with.
  const elsewhere =
    chats.some((workspace) => workspace !== sso.orgId.toLowerCase()) && (await linkedByPerson(c.env.D1, userId, sso.orgId));
  if (!refused && !elsewhere && (publishes === undefined || !(await publishes(c.req.raw)))) return next();
  return c.json({ error: { code: 'SSO_SESSION', message: 'Sign in with your passkey or a code by email to change this.' } }, 403);
});

/**
 * Liveness. Unauthenticated, so load balancers can call it. `auditSigningConfigured` is presence only, so an operator
 * can see whether apps/api will record signed audit events, without the key ever being returned.
 */
app.get('/api/health', (c) =>
  c.json({ ok: true, auditSigningConfigured: auditSigningConfigured(c.env), version: deployedVersion(c.env) }),
);

// Authentication. Sign-up and sign-in are public. Everything under /v1 and /api/billing needs a principal.
// The operator token is checked only under /api/admin, so it cannot act as a tenant anywhere.

app.route('/api/auth', authRoutes);
app.route('/api/keys', keyRoutes);

// Container-to-gateway calls. Each request is checked against its gitvise-internal-v1 signature in the sub-router.
app.route('/internal', internalRoutes);

// Realtime sockets. The browser opens these on a ticket apps/api issued, so they are public routes that verify the
// ticket themselves. They must sit before the catch-all below, which would otherwise forward them to the container.
app.get('/notifications/socket', notificationSocket);
app.get('/chats/socket', chatSocket);
// The collaborative editor's socket, one room per document. See ./collab.
app.get('/collaboration/socket', collabSocket);

app.use('/v1/*', requirePrincipal);
app.use('/api/billing/*', requirePrincipal);
app.use('/api/admin/*', requireOperator);

// Single sign-on settings for a Team organization, for a signed-in person only: ./sso/settings-routes.ts.
app.use('/api/sso/*', requireSession);
app.route('/api/sso', ssoSettingsRoutes);

// Sandbox: one-shot runs and leases. Repo ids are scoped to the caller's org, and a lease is usable only by its owner.

app.post('/v1/sandbox/runs', async (c) => {
  const { orgId } = c.get('principal');
  const { engine } = createEdgeServices(c.env);
  const body = await readJson<SandboxExecRequest>(c.req.raw);
  return c.json(await engine.sandbox.run({ ...body, repoId: scopeId(orgId, body.repoId, 'repoId') }));
});

app.post('/v1/sandbox/leases', async (c) => {
  const { orgId } = c.get('principal');
  const { engine } = createEdgeServices(c.env);
  const body = await readJson<SandboxLeaseRequest>(c.req.raw);
  const request: SandboxLeaseRequest = body.source === undefined
    ? body
    : { ...body, source: { ...body.source, repoId: scopeId(orgId, body.source.repoId, 'source.repoId') } };
  const lease = await engine.sandbox.acquire(request);
  await recordLeaseOwner(c.env.D1, lease.id, orgId);
  return c.json({ leaseId: lease.id }, 201);
});

app.post('/v1/sandbox/leases/:leaseId/runs', async (c) => {
  const { orgId } = c.get('principal');
  const leaseId = c.req.param('leaseId');
  await assertLeaseOwner(c.env.D1, leaseId, orgId);
  const { sandbox } = createEdgeServices(c.env);
  const body = await readJson<{ argv?: unknown }>(c.req.raw);
  if (!isStringArray(body.argv)) throw new GalelightError('INVALID_REQUEST', 'argv must be an array of strings');
  const lease = await sandbox.attach(leaseId);
  return c.json(await lease.run(body.argv, c.req.raw.signal));
});

app.delete('/v1/sandbox/leases/:leaseId', async (c) => {
  const { orgId } = c.get('principal');
  const leaseId = c.req.param('leaseId');
  await assertLeaseOwner(c.env.D1, leaseId, orgId);
  const { sandbox } = createEdgeServices(c.env);
  const lease = await sandbox.attach(leaseId);
  await lease.release();
  await forgetLease(c.env.D1, leaseId);
  return c.body(null, 204);
});

// Swarm: DAG submission and step transitions. The route stamps the caller's org into every task before queueing.

app.post('/v1/swarm/flows', async (c) => {
  const { orgId, userId } = c.get('principal');
  const { engine } = createEdgeServices(c.env);
  const spec = scopeFlowSpec(orgId, await readJson<unknown>(c.req.raw), userId);
  const result = await engine.swarm.submitFlow(spec);
  return c.json(result, result.created ? 201 : 200);
});

app.get('/v1/swarm/flows/:flowId/tasks/:taskId', async (c) => {
  const { orgId } = c.get('principal');
  const { engine } = createEdgeServices(c.env);
  const status = await engine.swarm.getStatus(scopeId(orgId, c.req.param('flowId'), 'flowId'), c.req.param('taskId'));
  return c.json({ status });
});

app.post('/v1/swarm/flows/:flowId/tasks/:taskId/:action', async (c) => {
  const { orgId } = c.get('principal');
  const { engine } = createEdgeServices(c.env);
  const flowId = scopeId(orgId, c.req.param('flowId'), 'flowId');
  const taskId = c.req.param('taskId');
  const action = c.req.param('action');
  if (!isTaskAction(action)) throw new GalelightError('INVALID_REQUEST', 'action must be start, finish, or fail');

  if (action === 'start') await engine.swarm.startTask(flowId, taskId);
  if (action === 'fail') await engine.swarm.failTask(flowId, taskId);
  if (action === 'finish') {
    const body = await readJson<{ outcome?: unknown }>(c.req.raw);
    if (body.outcome !== 'succeeded' && body.outcome !== 'failed') {
      throw new GalelightError('INVALID_REQUEST', 'outcome must be succeeded or failed');
    }
    await engine.swarm.finishTask(flowId, taskId, body.outcome);
  }
  return c.body(null, 204);
});

// Realtime: Yjs updates and presence per worktree room. A worktree id is scoped to the caller's org.

app.get('/v1/realtime/rooms/:worktreeId/:roomId', (c) => {
  if (c.req.header('upgrade') !== 'websocket') {
    return c.json({ error: { code: 'INVALID_REQUEST', message: 'expected a WebSocket upgrade' } }, 426);
  }
  const { orgId } = c.get('principal');
  const { engine } = createEdgeServices(c.env);
  const events = engine.realtime.subscribe(roomRef(orgId, c.req.param('worktreeId'), c.req.param('roomId')));
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();

  const reader = events.getReader();
  server.addEventListener('close', () => {
    void reader.cancel('client closed');
  });
  void pump(reader, server);
  return new Response(null, { status: 101, webSocket: client });
});

app.post('/v1/realtime/rooms/:worktreeId/:roomId/updates', async (c) => {
  const { orgId } = c.get('principal');
  const { engine } = createEdgeServices(c.env);
  const origin = c.req.header('x-gitvise-origin');
  if (origin === undefined || origin === '') {
    throw new GalelightError('INVALID_REQUEST', 'x-gitvise-origin is required');
  }
  const update = new Uint8Array(await c.req.arrayBuffer());
  await engine.realtime.publishUpdate(roomRef(orgId, c.req.param('worktreeId'), c.req.param('roomId')), update, origin);
  return c.body(null, 204);
});

app.post('/v1/realtime/rooms/:worktreeId/:roomId/presence', async (c) => {
  const { orgId } = c.get('principal');
  const { engine } = createEdgeServices(c.env);
  await engine.realtime.publishPresence(
    roomRef(orgId, c.req.param('worktreeId'), c.req.param('roomId')),
    await readJson<AgentCursorPresence>(c.req.raw),
  );
  return c.body(null, 204);
});

// Memory: cross-agent trajectory search. Namespaces and record ids are scoped, so one org cannot read or overwrite another's vectors.

app.post('/v1/memory/records', async (c) => {
  const { orgId } = c.get('principal');
  const { engine } = createEdgeServices(c.env);
  const body = await readJson<{ records?: Array<WireRecord> }>(c.req.raw);
  if (!Array.isArray(body.records)) throw new GalelightError('INVALID_REQUEST', 'records must be an array');
  const records: VectorRecord[] = body.records.map((record) => ({
    id: scopeId(orgId, record.id, 'records[].id'),
    namespace: scopeId(orgId, record.namespace, 'records[].namespace'),
    kind: record.kind,
    embedding: new Float32Array(record.embedding),
    payload: record.payload,
  }));
  await engine.memory.upsert(records);
  return c.body(null, 204);
});

app.post('/v1/memory/search', async (c) => {
  const { orgId } = c.get('principal');
  const { engine } = createEdgeServices(c.env);
  const body = await readJson<WireQuery>(c.req.raw);
  const query: VectorQuery = {
    namespace: scopeId(orgId, body.namespace, 'namespace'),
    embedding: new Float32Array(body.embedding),
    topK: body.topK,
    ...(body.kind === undefined ? {} : { kind: body.kind }),
    ...(body.minScore === undefined ? {} : { minScore: body.minScore }),
  };
  const matches = await engine.memory.findSimilar(query);
  return c.json({ matches: matches.map((match) => ({ ...match, id: unscopeId(orgId, match.id) })) });
});

// Blobs: content-addressed packfiles and LFS objects. Blobs are keyed by content hash and are not scoped per org.
// Anyone holding a digest can fetch that blob, so a digest must be treated as a secret until blobs are scoped.

app.put('/v1/blobs/:kind/:sha256', async (c) => {
  const { engine } = createEdgeServices(c.env);
  const lengthHeader = c.req.header('content-length');
  if (lengthHeader === undefined) {
    return c.json({ error: { code: 'INVALID_REQUEST', message: 'content-length is required' } }, 411);
  }
  if (c.req.raw.body === null) throw new GalelightError('INVALID_REQUEST', 'body is required');
  const ref = { kind: c.req.param('kind') as BlobKind, sha256: c.req.param('sha256') };
  // Recorded before it is uploaded. A name or a digest the store would refuse is left for it to refuse.
  if (BLOB_KINDS.includes(ref.kind) && /^[0-9a-f]{64}$/.test(ref.sha256)) {
    const { orgId } = c.get('principal');
    await recordStoredFile(c.env.D1, { source: 'artifact', name: `gateway-blob:${orgId}:${ref.sha256}`, ...ref, workspaceId: orgId });
  }
  const created = await engine.blobs.store(
    ref,
    c.req.raw.body,
    {
      byteLength: Number(lengthHeader),
      encoding: (c.req.header('x-gitvise-encoding') ?? 'identity') as BlobEncoding,
    },
  );
  // Skipped as already there, and deleted before this request's row was written: the caller sends it again.
  if ((await engine.blobs.load(ref).then((blob) => blob?.body.cancel().then(() => true))) !== true) {
    throw new GalelightError('UPSTREAM_FAILURE', 'the blob was not stored: send it again');
  }
  return c.json({ created }, created ? 201 : 200);
});

app.get('/v1/blobs/:kind/:sha256', async (c) => {
  const { engine } = createEdgeServices(c.env);
  const blob = await engine.blobs.load({
    kind: c.req.param('kind') as BlobKind,
    sha256: c.req.param('sha256'),
  });
  if (blob === undefined) return c.json({ error: { code: 'NOT_FOUND', message: 'no such blob' } }, 404);
  return new Response(blob.body, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(blob.info.byteLength),
      'x-gitvise-encoding': blob.info.encoding,
    },
  });
});

// Repos: commit-to-packfile index. Repo ids are scoped to the caller's org.

app.put('/v1/repos/:repoId/commits/:commitHash/snapshot', async (c) => {
  const { orgId } = c.get('principal');
  const { snapshots, blobs } = createEdgeServices(c.env);
  const repoId = scopeId(orgId, c.req.param('repoId'), 'repoId');
  const commitHash = c.req.param('commitHash');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commitHash)) {
    throw new GalelightError('INVALID_REQUEST', 'commitHash must be a git object id');
  }
  const body = await readJson<{ sha256?: unknown; parentHash?: unknown }>(c.req.raw);
  if (typeof body.sha256 !== 'string') throw new GalelightError('INVALID_REQUEST', 'sha256 is required');
  if (body.parentHash !== undefined && (typeof body.parentHash !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(body.parentHash))) {
    throw new GalelightError('INVALID_REQUEST', 'parentHash must be a git object id');
  }

  // The packfile must already be uploaded, so no commit points at a missing blob.
  const info = await blobs.headBlob({ kind: 'packfile', sha256: body.sha256 });
  if (info === undefined) throw new GalelightError('NOT_FOUND', 'upload the packfile before recording a snapshot');

  const outcome = await snapshots.record(repoId, commitHash, body.sha256, typeof body.parentHash === 'string' ? body.parentHash : null);
  return c.json({ outcome }, outcome === 'created' ? 201 : 200);
});

// Inference has no public route. A raw model endpoint is never exposed outside Galelight: model calls reach the
// gateway only from apps/api, signed, under `/internal/ports/inference/*`. The path answers 404 here, so the
// catch-all below can never forward it to apps/api either.

app.all('/v1/inference/*', (c) => c.json({ error: { code: 'NOT_FOUND', message: 'no such route' } }, 404));

// Billing: Stripe Checkout, webhook, and status.

/**
 * The old checkout sold a pence top-up pack and the Pro, Business and Enterprise plans. Those are retired, so it
 * answers 410 and names what replaced it.
 */
app.post('/api/billing/checkout', (c) =>
  c.json(
    {
      error: {
        code: 'GONE',
        message: 'This checkout is retired. Add Galelight Usage Credits with POST /api/billing/topup, or buy Team seats with POST /api/billing/team.',
      },
    },
    410,
  ),
);

// Usage Credits top-ups, Team seats and the customer portal: ./billing/credit-routes.ts.
app.route('/api/billing', creditRoutes);

app.post('/api/webhooks/stripe', async (c) => {
  const secret = stripeWebhookSecret(c.env);
  if (secret === '') return unconfigured(c, BILLING_NOT_CONFIGURED);

  // The signature covers the exact bytes Stripe sent, so read the body as text and never re-serialise it.
  const payload = await c.req.text();
  const valid = await verifyStripeSignature({
    payload,
    header: c.req.header('stripe-signature'),
    secret,
    nowSeconds: Math.floor(Date.now() / 1000),
  });
  if (!valid) return c.json({ error: { code: 'INVALID_SIGNATURE', message: 'signature check failed' } }, 400);

  const event = parseStripeEvent(payload);
  if (event === undefined) return c.json({ error: { code: 'INVALID_REQUEST', message: 'malformed event' } }, 400);

  // A live-mode event on a deployment that takes no real money is refused, loudly, so Stripe shows the failure.
  if (event.livemode === true && !liveModeAllowed(c.env)) {
    return c.json({ error: { code: 'LIVE_MODE_REFUSED', message: LIVE_MODE_REFUSED } }, 400);
  }

  // Idempotency: an event that has already been applied is acknowledged, not applied twice.
  if (await hasSeenStripeEvent(c.env.D1, event.id)) return c.json({ received: true, duplicate: true });
  if (!USAGE_CREDITS_STRIPE_EVENTS.includes(event.type)) {
    await markStripeEvent(c.env.D1, event.id, event.type);
    return c.json({ received: true, handled: false });
  }

  try {
    // Usage Credits and Teams. An event for the retired pence top-up or the pound plans is theirs to ignore: it
    // credits nothing and is acknowledged, so Stripe stops sending it.
    await applyUsageCreditsEvent(event, {
      db: c.env.D1,
      store: createUsageCreditsStore(c.env.D1),
      now: Date.now(),
    });
  } catch (error) {
    // A non-2xx makes Stripe redeliver. The event is marked seen only after it applies cleanly.
    if (error instanceof RetryableWebhookError) {
      return c.json({ error: { code: 'RETRY', message: error.message } }, 409);
    }
    throw error;
  }
  await markStripeEvent(c.env.D1, event.id, event.type);
  return c.json({ received: true, handled: true });
});

app.get('/api/billing/status', billingAccount, async (c) => {
  const { orgId } = c.get('principal');
  return c.json(await billingStatus(c.env.D1, orgId, usageCreditsEnforced(c.env), Date.now()));
});

// Operator: internal jobs, authenticated with GATEWAY_API_TOKEN. Tenants cannot reach these.

/**
 * Operator: checks Galelight Usage Credits. Reports every balance that does not equal the sum of its ledger rows,
 * and carries over what the named organizations (or, with none named, any organization) still had in the retired
 * pence wallet. Safe to run again.
 */
app.post('/api/admin/reconcile', async (c) => {
  const body = await readJson<{ orgIds?: unknown }>(c.req.raw).catch(() => ({}) as { orgIds?: unknown });
  let orgIds: string[] | undefined;
  if (body.orgIds !== undefined) {
    if (!Array.isArray(body.orgIds) || body.orgIds.length > MAX_RECONCILE_ORGS || !body.orgIds.every(isIdentifier)) {
      throw new GalelightError('INVALID_REQUEST', `orgIds must be up to ${MAX_RECONCILE_ORGS} identifiers`);
    }
    orgIds = body.orgIds as string[];
  }
  const store = createUsageCreditsStore(c.env.D1);
  return c.json({ drift: await store.findDrift(), penceRetired: await retirePenceBalances(c.env.D1, store, orgIds) });
});

// apps/api owns everything this Worker does not: repositories, issues, pull requests, projects, Git smart HTTP,
// and MCP. Those requests are forwarded, unchanged, to the one apps/api container instance. `/internal` is the
// gateway's own container-facing surface, and `/api/admin` is operator-only. Neither is ever forwarded.
const NEVER_FORWARDED = /^\/+(?:internal|api\/admin)(?:\/|$)/i;
/** The prefix of the `gitvise-internal-v1` signature headers. Only the gateway's own calls to the container carry them. */
const INTERNAL_HEADER_PREFIX = 'x-gitvise-internal-';

/**
 * True when a path must not reach apps/api through the fallback. apps/api decodes the path before it matches a
 * route, so `/%69nternal/...` names the same route as `/internal/...`. The path is therefore tested as sent and as
 * decoded. A path that does not decode is refused, because the gateway cannot tell what apps/api would make of it.
 */
function neverForwarded(pathname: string): boolean {
  return matchesPath(NEVER_FORWARDED, pathname);
}

/** The path as sent or decoded. One that cannot be decoded counts as a match. */
function matchesPath(pattern: RegExp, pathname: string): boolean {
  if (pattern.test(pathname)) return true;
  try {
    return pattern.test(decodeURIComponent(pathname));
  } catch {
    return true;
  }
}

/**
 * apps/api's route that starts a GitHub sign-in. It needs no session and stores a single-use state on every call, so
 * it is held by the sign-in limit as well as the general one. Tested as sent and as decoded, like `neverForwarded`.
 */
const GITHUB_START = /^\/+api\/+v1\/+auth\/+github\/+start\/*$/i;

function startsGithubSignIn(pathname: string): boolean {
  if (GITHUB_START.test(pathname)) return true;
  try {
    return GITHUB_START.test(decodeURIComponent(pathname));
  } catch {
    return false;
  }
}

// Previews are never served here. They are a tenant's own code, so they answer only on the preview host Worker,
// which reaches the gateway through PreviewHostEntry (src/previews/preview-host-entry.ts). A preview path on any host
// of this Worker is 404, and is not handed to apps/api.
app.all('/pr-preview/*', (c) => c.json({ error: { code: 'NOT_FOUND', message: 'no such route' } }, 404));
app.all('/repo-preview/*', (c) => c.json({ error: { code: 'NOT_FOUND', message: 'no such route' } }, 404));

// Of apps/api's sign-in and account routes, only what the hosted product uses reaches the container; any other is 404.
// Sign-up and sign-in are this gateway's (/api/auth/*), and apps/api's own would give a second way in: its sign-up
// makes an account before anything confirms the address, and its email codes, recovery links and single sign-on are
// for a self-hosted installation.
const API_AUTH = /^\/+api\/+v1\/+auth(?:[/;]|$)/i;
const API_AUTH_USED =
  /^\/+api\/+v1\/+auth\/+(?:session|git-credential|passkeys(?:\/+[^/;]+)?|sessions\/+end-others|assertion\/+options|github\/+start)\/*$/i;

/** Changes to what gets into an account, which apps/api makes: passkeys, and signing out everywhere else. */
const ACCOUNT_ACCESS = /^\/+api\/+v1\/+auth\/+(?:passkeys|sessions)(?:[/;]|$)/i;

/**
 * Deleting an account or an organization, and downloading an account's data. Only a signed-in browser reaches these, in
 * any method: a leaked key or token can neither destroy nor copy an account.
 */
const ACCOUNT_REMOVAL = /^\/+api\/+v1\/+(?:account\/+(?:deletion|export)|organizations\/+[^/]+\/+deletion)(?:[/;.]|$)/i;
/** The download itself: one large file of a person's own data. */
const ACCOUNT_EXPORT = /^\/+api\/+v1\/+account\/+export(?:[/;.]|$)/i;

app.all('*', async (c) => {
  const incoming = new URL(c.req.url);
  const unused = matchesPath(API_AUTH, incoming.pathname) && !API_AUTH_USED.test(incoming.pathname);
  if (neverForwarded(incoming.pathname) || unused) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'no such route' } }, 404);
  }
  if (c.env.GitViseApiContainer === undefined) return unconfigured(c, 'the apps/api container is not bound');

  const headers = new Headers(c.req.raw.headers);
  headers.delete('host');
  // An internal signature is the gateway's word to the container. The gateway signs those calls itself and sends
  // them straight to the container, never through this fallback, so nothing a caller sends under that prefix is kept.
  for (const name of [...headers.keys()]) {
    if (name.toLowerCase().startsWith(INTERNAL_HEADER_PREFIX)) headers.delete(name);
  }
  // What a caller or the web Worker sent as the client address is never passed on. apps/api is told the address this
  // gateway worked out, for the limits apps/api keeps itself, and nothing when no address names one client.
  headers.delete(CLIENT_ADDRESS_HEADER);
  headers.delete(FORWARDED_CLIENT_ADDRESS_HEADER);
  const forwardedAddress = forwardedClientAddress(c);
  if (forwardedAddress !== undefined) headers.set(FORWARDED_CLIENT_ADDRESS_HEADER, forwardedAddress);
  headers.set('x-forwarded-host', incoming.host);
  headers.set('x-forwarded-proto', incoming.protocol.replace(':', ''));
  // The timer has validated the caller's trace ID (or made a new one). apps/api gets that exact value, so its logs and
  // its Server-Timing line up with the web Worker's trace.
  const timer = c.get('timer');
  headers.set(TRACE_ID_HEADER, timer.traceId);

  // The container trusts only identity this gateway signs. A signed-in browser session, or a tenant API key, gets
  // its identity attached here. Any other caller is forwarded with no identity, and the container checks its own
  // bearer token (for example a personal access token used by Git). A caller's identity headers are never kept.
  const principal = await resolvePrincipal(c);
  const limited =
    (await limitForwardedRequest(c, principal)) ??
    (startsGithubSignIn(incoming.pathname) ? await limitSignIn(c, 'github-start') : undefined);
  if (limited !== undefined) return limited;
  // Only a signed-in browser changes these: no API key or access token.
  const writes = !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method);
  const sessionOnly =
    (writes && matchesPath(ACCOUNT_ACCESS, incoming.pathname)) || matchesPath(ACCOUNT_REMOVAL, incoming.pathname);
  if (sessionOnly && principal?.via !== 'session') {
    return c.json({ error: { code: 'UNAUTHORIZED', message: 'this action needs a signed-in dashboard session' } }, 401);
  }
  if (principal !== undefined) {
    const refusal = refuseCrossSiteWrite(c, principal);
    if (refusal !== undefined) return refusal;
    const secret = c.env.INTERNAL_GATEWAY_SECRET ?? '';
    if (secret === '') return unconfigured(c, 'INTERNAL_GATEWAY_SECRET is not set');
    await setGatewayIdentity(headers, secret, {
      method: c.req.method,
      path: incoming.pathname,
      userId: principal.userId,
      orgId: principal.orgId,
      timestamp: Date.now(),
    }, principal.sso?.orgId, principal.authenticatedAt);
  } else {
    for (const name of GATEWAY_IDENTITY_HEADERS) headers.delete(name);
  }

  // apps/api answers an export from the signed identity alone, so no credential of the caller's goes with it.
  const exports = matchesPath(ACCOUNT_EXPORT, incoming.pathname);
  if (exports) {
    headers.delete('cookie');
    headers.delete('authorization');
  }

  const hasBody = c.req.method !== 'GET' && c.req.method !== 'HEAD';
  const forwarded = new Request(incoming, {
    method: c.req.method,
    headers,
    body: hasBody ? c.req.raw.body : null,
  });
  const answer = await timer.time('upstream', () => apiContainer(c.env).fetch(forwarded));
  if (!exports) return answer;
  // The body goes on as it arrives, and nothing on the way may keep a copy.
  const unkept = new Response(answer.body, answer);
  unkept.headers.set('cache-control', 'no-store');
  return unkept;
});

interface WireRecord {
  readonly id: string;
  readonly namespace: string;
  readonly kind: VectorRecordKind;
  readonly embedding: number[];
  readonly payload: VectorRecord['payload'];
}

interface WireQuery {
  readonly namespace: string;
  readonly embedding: number[];
  readonly topK: number;
  readonly kind?: VectorRecordKind;
  readonly minScore?: number;
}

function roomRef(orgId: string, worktreeId: string, roomId: string): RealtimeRoomRef {
  return { worktreeId: scopeId(orgId, worktreeId, 'worktreeId'), roomId };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isIdentifier(value: unknown): boolean {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function isTaskAction(value: string): value is (typeof TASK_ACTIONS)[number] {
  return (TASK_ACTIONS as readonly string[]).includes(value);
}

function unconfigured(c: Context<AppEnv>, message: string): Response {
  return c.json({ error: { code: 'UNCONFIGURED', message } }, 503);
}

/** Decodes a Stripe event payload. Returns undefined when it is not the expected shape. */
function parseStripeEvent(payload: string): StripeEvent | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const event = parsed as Partial<StripeEvent>;
  if (typeof event.id !== 'string' || typeof event.type !== 'string') return undefined;
  const object = event.data?.object;
  if (typeof object !== 'object' || object === null) return undefined;
  return {
    id: event.id,
    type: event.type,
    created: typeof event.created === 'number' && Number.isSafeInteger(event.created) ? event.created : undefined,
    // Anything but an explicit `false` is treated as live, so an event that hides its mode is not trusted as a test.
    livemode: event.livemode !== false,
    data: { object },
  };
}

/** Forwards realtime events to a WebSocket as JSON text. Ends the socket when the room stream ends. */
async function pump(reader: ReadableStreamDefaultReader<RealtimeEvent>, socket: WebSocket): Promise<void> {
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      socket.send(JSON.stringify(toWire(value)));
    }
    socket.close(1000, 'room closed');
  } catch {
    socket.close(1011, 'room stream failed');
  }
}

function toWire(event: RealtimeEvent): unknown {
  if (event.type === 'presence' || event.type === 'agent') return event;
  return { type: event.type, room: event.room, origin: event.origin, update: toBase64(event.update) };
}