import { DurableObject } from 'cloudflare:workers';
import { broadcast, closeQuietly } from './notification-hub';

/**
 * One user's open notification sockets. A Durable Object per user keeps each user's fan-out in one place. Hibernatable
 * sockets (`acceptWebSocket`) let the object sleep between events, so an idle connection costs nothing while it waits.
 *
 * It is reachable only through this Worker's binding. The Worker authenticates every request first, so the object trusts
 * its inputs.
 */
export class UserNotificationDO extends DurableObject<unknown> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/socket') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected a WebSocket upgrade', { status: 426 });
      }
      const [client, server] = Object.values(new WebSocketPair());
      if (client === undefined || server === undefined) {
        return new Response('WebSocket pair unavailable', { status: 500 });
      }
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (request.method === 'POST' && url.pathname === '/push') {
      const payload = await request.text();
      const delivered = broadcast(this.ctx.getWebSockets(), payload);
      return Response.json({ delivered });
    }
    if (request.method === 'POST' && url.pathname === '/close') {
      // The person's sessions have changed: a socket they are still entitled to opens again on a new ticket.
      for (const socket of this.ctx.getWebSockets()) closeQuietly(socket, 4000, 'reconnect to continue');
      return new Response(null, { status: 204 });
    }
    return new Response('Not found', { status: 404 });
  }

  /** Sockets are server-to-client. The only client message handled is a keep-alive ping. */
  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    if (message === 'ping') {
      socket.send('pong');
    }
  }

  override webSocketClose(socket: WebSocket, code: number, reason: string): void {
    closeQuietly(socket, code, reason);
  }

  override webSocketError(socket: WebSocket): void {
    closeQuietly(socket, 1011, 'socket error');
  }
}
