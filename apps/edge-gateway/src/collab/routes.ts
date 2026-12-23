import type { Context } from 'hono';
import type { AppEnv } from '../app-env';
import { tooManyRequests } from '../rate-limit';
import { verifyCollabTicket } from './ticket';

/** Collaboration sockets one person may open in a minute, across every document. */
export const COLLAB_CONNECTS_PER_MINUTE = 30;
const CONNECT_WINDOW_MS = 60_000;

/**
 * The socket of one document's collaborative editor. It is a public route that verifies the ticket itself, like the
 * chat and notification sockets: apps/api issued the ticket after it resolved the person's role on the repository,
 * so nobody reaches a room for a repository they cannot read, and a reader's ticket cannot be turned into a writer's.
 *
 * The room, the person and the access all come from the signed ticket. Nothing else in the request is read.
 */
export async function collabSocket(c: Context<AppEnv>): Promise<Response> {
  const ticket = await verifyCollabTicket(c.env.INTERNAL_GATEWAY_SECRET ?? '', c.req.query('ticket') ?? '', Date.now());
  if (ticket === undefined) {
    return new Response('Unauthorized', { status: 401 });
  }
  if (c.req.header('Upgrade') !== 'websocket') {
    return new Response('Expected a WebSocket upgrade', { status: 426 });
  }
  // Counted per person, in a window that starts at their first socket. The counter is the atomic one sign-in uses.
  const counter = c.env.KV_ENTRIES.getByName(`gateway:collab-connect:${ticket.userId}`);
  const opened = await counter.increment(1, CONNECT_WINDOW_MS);
  if (opened > COLLAB_CONNECTS_PER_MINUTE) {
    return tooManyRequests(
      c,
      'Too many editor connections. Wait a minute and try again.',
      Math.min(CONNECT_WINDOW_MS, await counter.remainingMs()),
    );
  }
  return c.env.COLLAB_DOCUMENTS.getByName(ticket.room).fetch('https://collab-document.internal/socket', {
    headers: {
      Upgrade: 'websocket',
      'x-collab-user': ticket.userId,
      'x-collab-handle': encodeURIComponent(ticket.handle),
      'x-collab-write': ticket.canWrite ? '1' : '0',
      'x-collab-repo': ticket.repoId,
    },
  });
}
