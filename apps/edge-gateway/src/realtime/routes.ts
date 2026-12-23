import type { Context } from 'hono';
import type { AppEnv } from '../app-env';
import { readJson } from '../http';
import { USER_ID, verifyChatStreamTicket, verifyNotificationTicket } from './tickets';

/**
 * Realtime entry points. apps/api pushes a line for a user or a chat over the signed `/internal` surface. The browser
 * opens a socket on a ticket apps/api issued. Each push is delivered to the Durable Object that owns its audience:
 * `UserNotificationDO` per user, `ChatRoomDO` per chat. The API has already written the data, so a missed socket
 * recovers on the next poll.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHAT_MESSAGE_TYPES: ReadonlySet<unknown> = new Set(['message', 'status', 'title']);

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The body apps/api sends for one user: `{ userId, message: { type: 'notification', unreadCount } }`. */
function parseNotificationPush(body: unknown): { userId: string; message: JsonRecord } | undefined {
  if (!isRecord(body)) return undefined;
  const userId = body['userId'];
  const message = body['message'];
  if (typeof userId !== 'string' || !USER_ID.test(userId) || !isRecord(message)) return undefined;
  const unreadCount = message['unreadCount'];
  if (message['type'] !== 'notification' || typeof unreadCount !== 'number' || !Number.isInteger(unreadCount)) {
    return undefined;
  }
  if (unreadCount < 0) return undefined;
  return { userId, message };
}

/** The body apps/api sends for one chat: `{ chatId, message: { type: 'message' | 'status' | 'title', ... } }`. */
function parseChatPush(body: unknown): { chatId: string; message: JsonRecord } | undefined {
  if (!isRecord(body)) return undefined;
  const chatId = body['chatId'];
  const message = body['message'];
  if (typeof chatId !== 'string' || !UUID.test(chatId) || !isRecord(message)) return undefined;
  if (!CHAT_MESSAGE_TYPES.has(message['type'])) return undefined;
  return { chatId, message };
}

/** Delivers one notification to a user's open sockets. The message is relayed as-is. */
export async function pushNotification(c: Context<AppEnv>): Promise<Response> {
  const parsed = parseNotificationPush(await readJson<unknown>(c.req.raw).catch(() => undefined));
  if (parsed === undefined) {
    return new Response('Invalid notification', { status: 400 });
  }
  return c.env.USER_NOTIFICATIONS.getByName(parsed.userId).fetch('https://user-notifications.internal/push', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(parsed.message),
  });
}

/** Delivers one chat line to the chat's open sockets. The signed body names the chat. */
export async function pushChat(c: Context<AppEnv>): Promise<Response> {
  const parsed = parseChatPush(await readJson<unknown>(c.req.raw).catch(() => undefined));
  if (parsed === undefined) {
    return new Response('Invalid chat message', { status: 400 });
  }
  const response = await c.env.CHAT_ROOMS.getByName(parsed.chatId).fetch('https://chat-room.internal/push', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(parsed.message),
  });
  // A failed fan-out is logged with the chat, so the API's "pushed" line can be matched to what the room delivered.
  console.log(`chat.push ${JSON.stringify({ chatId: parsed.chatId, type: parsed.message['type'], status: response.status })}`);
  return response;
}

/** A socket for one user's notifications. The ticket names the person, and only apps/api issues tickets. */
export async function notificationSocket(c: Context<AppEnv>): Promise<Response> {
  const userId = await verifyNotificationTicket(c.env.INTERNAL_GATEWAY_SECRET ?? '', c.req.query('ticket') ?? '', Date.now());
  if (userId === undefined) {
    return new Response('Unauthorized', { status: 401 });
  }
  if (c.req.header('Upgrade') !== 'websocket') {
    return new Response('Expected a WebSocket upgrade', { status: 426 });
  }
  return c.env.USER_NOTIFICATIONS.getByName(userId).fetch('https://user-notifications.internal/socket', {
    headers: { Upgrade: 'websocket' },
  });
}

/** A socket for one chat. The ticket names the chat and the person, and only apps/api issues tickets. */
export async function chatSocket(c: Context<AppEnv>): Promise<Response> {
  const verified = await verifyChatStreamTicket(c.env.INTERNAL_GATEWAY_SECRET ?? '', c.req.query('ticket') ?? '', Date.now());
  if (verified === undefined) {
    return new Response('Unauthorized', { status: 401 });
  }
  if (c.req.header('Upgrade') !== 'websocket') {
    return new Response('Expected a WebSocket upgrade', { status: 426 });
  }
  console.log(`chat.socket ${JSON.stringify({ chatId: verified.chatId, stage: 'upgrade' })}`);
  return c.env.CHAT_ROOMS.getByName(verified.chatId).fetch('https://chat-room.internal/socket', {
    headers: { Upgrade: 'websocket', 'x-chat-id': verified.chatId, 'x-chat-user': verified.userId },
  });
}
