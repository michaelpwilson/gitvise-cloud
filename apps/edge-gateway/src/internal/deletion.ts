import { Hono } from 'hono';
import type { AppEnv } from '../app-env';
import { closeBilling, pendingPayments } from '../billing/deletion-billing';
import { readJson } from '../http';
import { identifier, invalid, objectBody } from './validate';

/**
 * What a deletion job in apps/api cannot do itself (docs/superpowers/plans/2026-12-24-account-deletion.md, section 9):
 * Stripe and Durable Objects. Every port is safe to repeat, and the job retries any answer that is not 2xx.
 */
export const deletionPortRoutes = new Hono<AppEnv>();

const MAX_IDS = 100;

function identifiers(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_IDS) throw invalid(`${label} must be an array of at most ${MAX_IDS} identifiers`);
  return value.map((item, index) => identifier(item, `${label}[${index}]`));
}

deletionPortRoutes.post('/ports/deletion/billing/check', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  return c.json({ pending: await pendingPayments(c.env, identifiers(body['orgIds'], 'orgIds')) });
});

deletionPortRoutes.post('/ports/deletion/billing/close', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  return c.json(await closeBilling(c.env, identifiers(body['orgIds'], 'orgIds')));
});

deletionPortRoutes.post('/ports/deletion/sockets', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const userIds = identifiers(body['userIds'], 'userIds');
  const chatIds = identifiers(body['chatIds'], 'chatIds');
  const answers = await Promise.all([
    ...userIds.map((id) => c.env.USER_NOTIFICATIONS.getByName(id).fetch('https://user-notifications.internal/close', { method: 'POST' })),
    ...chatIds.map((id) => c.env.CHAT_ROOMS.getByName(id).fetch('https://chat-room.internal/close', { method: 'POST' })),
  ]);
  if (answers.some((answer) => !answer.ok)) return c.json({ code: 'UPSTREAM_FAILURE', message: 'not every socket was closed' }, 502);
  return c.json({ closed: true });
});

deletionPortRoutes.post('/ports/deletion/flows', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const flowIds = identifiers(body['flowIds'], 'flowIds');
  await Promise.all(flowIds.map((id) => c.env.SWARM_FLOWS.getByName(id).purge()));
  return c.json({ purged: flowIds.length });
});

/**
 * One object a finished deletion, ids only. After the database is restored to an earlier time, these say which
 * deletions must run again.
 */
deletionPortRoutes.post('/ports/deletion/marker', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const jobId = identifier(body['jobId'], 'jobId');
  const subjectType = body['subjectType'];
  if (subjectType !== 'user' && subjectType !== 'organization') throw invalid("subjectType must be 'user' or 'organization'");
  const subjectId = identifier(body['subjectId'], 'subjectId');
  await c.env.R2.put(`deletions/${jobId}.json`, JSON.stringify({ jobId, subjectType, subjectId, finishedAt: Date.now() }), {
    httpMetadata: { contentType: 'application/json' },
  });
  return c.json({ written: true });
});
