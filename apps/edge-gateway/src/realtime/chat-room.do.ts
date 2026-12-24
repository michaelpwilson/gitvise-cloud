import { DurableObject } from 'cloudflare:workers';
import type { GatewayEnv } from '../env';
import { NO_LONGER_A_MEMBER, removedFromChat, ssoEndedBefore } from './access';
import { broadcast, closeQuietly } from './notification-hub';

/** The chat and the person of one socket, from the ticket. Kept on the socket, so it survives hibernation. */
interface Attachment {
  readonly chat: string;
  readonly user: string;
  /** When the socket opened. Absent on one opened before this was kept. */
  readonly at?: number;
}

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
      const chat = request.headers.get('x-chat-id') ?? '';
      const user = request.headers.get('x-chat-user') ?? '';
      if (chat === '' || user === '') {
        return new Response('Missing identity', { status: 400 });
      }
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ chat, user, at: Date.now() } satisfies Attachment);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (request.method === 'POST' && url.pathname === '/push') {
      const payload = await request.text();
      const sockets = await this.stillMembers(this.ctx.getWebSockets());
      const delivered = broadcast(sockets, payload);
      // Zero open sockets is a normal state (the window is closed). It is logged so a push that reaches nobody is visible.
      console.log(`chat.room ${JSON.stringify({ stage: 'fanout', open: sockets.length, delivered, bytes: payload.length })}`);
      return Response.json({ delivered });
    }
    if (request.method === 'POST' && url.pathname === '/close') {
      // The chat, or someone in it, is being deleted. Whoever may still read it opens again.
      for (const socket of this.ctx.getWebSockets()) closeQuietly(socket, 4000, 'reconnect to continue');
      return Response.json({ closed: true });
    }
    return new Response('Not found', { status: 404 });
  }

  /**
   * The sockets a line may go to. Everyone is asked about again before each line, and whoever has left the chat's
   * organization is closed instead of being sent it. A socket that does not say whose it is opens again.
   */
  private async stillMembers(sockets: WebSocket[]): Promise<WebSocket[]> {
    const known: { socket: WebSocket; who: Attachment }[] = [];
    for (const socket of sockets) {
      const who = socket.deserializeAttachment() as Attachment | null;
      if (who === null) closeQuietly(socket, 4000, 'reconnect to continue');
      else known.push({ socket, who });
    }
    const chat = known[0]?.who.chat;
    if (chat === undefined) return [];
    const db = (this.env as GatewayEnv).D1;
    const users = [...new Set(known.map(({ who }) => who.user))];
    const [gone, ended] = await Promise.all([removedFromChat(db, chat, users), ssoEndedBefore(db, 'chat', chat, users)]);
    return known.flatMap(({ socket, who }) => {
      if (gone.has(who.user)) closeQuietly(socket, NO_LONGER_A_MEMBER, 'you no longer have access to this chat');
      else if ((who.at ?? 0) < (ended.get(who.user) ?? 0)) closeQuietly(socket, 4000, 'reconnect to continue');
      else return [socket];
      return [];
    });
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
