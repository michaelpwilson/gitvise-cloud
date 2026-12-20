import { DurableObject } from 'cloudflare:workers';
import { broadcast, closeQuietly } from './notification-hub';

/**
 * One chat's open sockets. A Durable Object per chat keeps that chat's fan-out in one place, so a squad line reaches
 * every open window of the chat without a shared queue. Hibernatable sockets let the object sleep between lines.
 *
 * It is reachable only through this Worker's binding. The Worker verifies every request first, so the object trusts
 * its inputs.
 */
export class ChatRoomDO extends DurableObject<unknown> {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    // The client's keep-alive `ping` is answered by the runtime, so an idle socket does not wake the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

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
      const sockets = this.ctx.getWebSockets();
      const delivered = broadcast(sockets, payload);
      // Zero open sockets is a normal state (the window is closed). It is logged so a push that reaches nobody is visible.
      console.log(`chat.room ${JSON.stringify({ stage: 'fanout', open: sockets.length, delivered, bytes: payload.length })}`);
      return Response.json({ delivered });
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
