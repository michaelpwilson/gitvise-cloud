import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { verifyChatStreamTicket, verifyNotificationTicket } from '../src/realtime/tickets';
import { httpEnv, TEST_SECRETS } from './support/bindings';
import { callInternalWith } from './support/internal';

/*
 * Parity vectors. The same bytes are asserted in apps/api and in the `gitvise` gateway, so a drift in either ticket format
 * fails here as well as there.
 */
const PARITY_SECRET = 'test-gateway-secret-0123456789';
const USER_ID = '11111111-2222-4333-8444-555555555555';
const EXPIRES_AT = 1900000000000;
const NOW = EXPIRES_AT - 1_000;
const NOTIFY_TICKET = `v1.${USER_ID}.${EXPIRES_AT}.d6d9f691840e413205e415cc761d3e26f61fb990eeae83483c5e5e1657ce7f44`;
const CHAT_ID = '22222222-3333-4444-8555-666666666666';
const CHAT_TICKET = `chat1.${CHAT_ID}.${USER_ID}.${EXPIRES_AT}.1cf995043af11ca5d54a01d4c0f7f66014b690f7ea888028f15dc01cefaa2e99`;

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const signed = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(signed)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A ticket signed with the test env's gateway secret, so the route tests can reach the Durable Objects. */
async function notificationTicket(userId: string, expiresAt: number): Promise<string> {
  const signature = await hmacHex(TEST_SECRETS.INTERNAL_GATEWAY_SECRET, ['gitvise-notify-v1', userId, String(expiresAt)].join('\n'));
  return `v1.${userId}.${expiresAt}.${signature}`;
}

async function chatTicket(chatId: string, userId: string, expiresAt: number): Promise<string> {
  const signature = await hmacHex(
    TEST_SECRETS.INTERNAL_GATEWAY_SECRET,
    ['gitvise-chat-v1', chatId, userId, String(expiresAt)].join('\n'),
  );
  return `chat1.${chatId}.${userId}.${expiresAt}.${signature}`;
}

interface Hit {
  readonly name: string;
  readonly url: string;
  readonly body: string;
}

/** Stands in for a Durable Object namespace and records every request the gateway forwards to it. */
function fakeNamespace(hits: Hit[]): GatewayEnv['USER_NOTIFICATIONS'] {
  return {
    getByName: (name: string) => ({
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        hits.push({ name, url: String(input), body: String(init?.body ?? '') });
        return Response.json({ delivered: 1 });
      },
    }),
  } as unknown as GatewayEnv['USER_NOTIFICATIONS'];
}

function envWithNamespaces(hits: Hit[]): GatewayEnv {
  return httpEnv({
    USER_NOTIFICATIONS: fakeNamespace(hits),
    CHAT_ROOMS: fakeNamespace(hits) as unknown as GatewayEnv['CHAT_ROOMS'],
  });
}

describe('socket ticket parity with apps/api', () => {
  it('accepts the notification ticket the API signed before it expires', async () => {
    await expect(verifyNotificationTicket(PARITY_SECRET, NOTIFY_TICKET, NOW)).resolves.toBe(USER_ID);
  });

  it('rejects a notification ticket after its expiry', async () => {
    await expect(verifyNotificationTicket(PARITY_SECRET, NOTIFY_TICKET, EXPIRES_AT + 1)).resolves.toBeUndefined();
  });

  it('accepts the chat ticket the API signed for this chat and person', async () => {
    await expect(verifyChatStreamTicket(PARITY_SECRET, CHAT_TICKET, NOW)).resolves.toEqual({ chatId: CHAT_ID, userId: USER_ID });
  });

  it('refuses every ticket when the gateway secret is unset', async () => {
    await expect(verifyNotificationTicket('', NOTIFY_TICKET, NOW)).resolves.toBeUndefined();
    await expect(verifyChatStreamTicket('', CHAT_TICKET, NOW)).resolves.toBeUndefined();
  });
});

describe('realtime socket routes', () => {
  it('refuses a notification socket without a ticket', async () => {
    const hits: Hit[] = [];
    const response = await app.request('/notifications/socket', { method: 'GET' }, envWithNamespaces(hits));
    expect(response.status).toBe(401);
    expect(hits).toHaveLength(0);
  });

  it('refuses a chat socket with a forged ticket and never reaches the container', async () => {
    const hits: Hit[] = [];
    const forged = CHAT_TICKET.replace(/.$/, (last) => (last === '0' ? '1' : '0'));
    const response = await app.request(`/chats/socket?ticket=${forged}`, { method: 'GET' }, envWithNamespaces(hits));
    expect(response.status).toBe(401);
    expect(hits).toHaveLength(0);
  });

  it('answers 426 to a valid ticket that is not a WebSocket upgrade', async () => {
    const hits: Hit[] = [];
    const ticket = await chatTicket(CHAT_ID, USER_ID, Date.now() + 60_000);
    const response = await app.request(`/chats/socket?ticket=${ticket}`, { method: 'GET' }, envWithNamespaces(hits));
    expect(response.status).toBe(426);
    expect(hits).toHaveLength(0);
  });

  it('hands a valid notification ticket to that user\'s Durable Object', async () => {
    const hits: Hit[] = [];
    const ticket = await notificationTicket(USER_ID, Date.now() + 60_000);
    const response = await app.request(
      `/notifications/socket?ticket=${ticket}`,
      { method: 'GET', headers: { Upgrade: 'websocket' } },
      envWithNamespaces(hits),
    );
    expect(response.status).toBe(200);
    expect(hits).toEqual([expect.objectContaining({ name: USER_ID, url: 'https://user-notifications.internal/socket' })]);
  });

  it('accepts tickets for a person whose id is not a UUID, as gateway sign-up issues them', async () => {
    const shortId = 'aB3dE6gH9jK2mN5pQ8sT';
    const hits: Hit[] = [];
    const upgrade = { method: 'GET', headers: { Upgrade: 'websocket' } };
    const chat = await app.request(
      `/chats/socket?ticket=${await chatTicket(CHAT_ID, shortId, Date.now() + 60_000)}`,
      upgrade,
      envWithNamespaces(hits),
    );
    const notify = await app.request(
      `/notifications/socket?ticket=${await notificationTicket(shortId, Date.now() + 60_000)}`,
      upgrade,
      envWithNamespaces(hits),
    );
    expect([chat.status, notify.status]).toEqual([200, 200]);
    expect(hits.map((hit) => hit.name)).toEqual([CHAT_ID, shortId]);
  });

  it('refuses a ticket whose person id carries characters no id uses', async () => {
    const ticket = await chatTicket(CHAT_ID, 'not/an id', Date.now() + 60_000);
    const response = await app.request(
      `/chats/socket?ticket=${encodeURIComponent(ticket)}`,
      { method: 'GET', headers: { Upgrade: 'websocket' } },
      envWithNamespaces([]),
    );
    expect(response.status).toBe(401);
  });

  it('hands a valid chat ticket to that chat\'s room', async () => {
    const hits: Hit[] = [];
    const ticket = await chatTicket(CHAT_ID, USER_ID, Date.now() + 60_000);
    const response = await app.request(
      `/chats/socket?ticket=${ticket}`,
      { method: 'GET', headers: { Upgrade: 'websocket' } },
      envWithNamespaces(hits),
    );
    expect(response.status).toBe(200);
    expect(hits).toEqual([expect.objectContaining({ name: CHAT_ID, url: 'https://chat-room.internal/socket' })]);
  });
});

describe('realtime push routes', () => {
  it('delivers a signed user notification to that user\'s room', async () => {
    const hits: Hit[] = [];
    const response = await callInternalWith('POST', '/internal/notifications/push', {
      payload: { userId: USER_ID, message: { type: 'notification', unreadCount: 2 } },
      env: envWithNamespaces(hits),
    });
    expect(response.status).toBe(200);
    expect(hits).toEqual([
      expect.objectContaining({
        name: USER_ID,
        url: 'https://user-notifications.internal/push',
        body: '{"type":"notification","unreadCount":2}',
      }),
    ]);
  });

  it('refuses a notification push with a malformed message', async () => {
    const hits: Hit[] = [];
    const response = await callInternalWith('POST', '/internal/notifications/push', {
      payload: { userId: USER_ID, message: { type: 'notification', unreadCount: -1 } },
      env: envWithNamespaces(hits),
    });
    expect(response.status).toBe(400);
    expect(hits).toHaveLength(0);
  });

  it('delivers a signed chat line to that chat\'s room', async () => {
    const hits: Hit[] = [];
    const response = await callInternalWith('POST', '/internal/chats/push', {
      payload: { chatId: CHAT_ID, message: { type: 'status', state: 'running' } },
      env: envWithNamespaces(hits),
    });
    expect(response.status).toBe(200);
    expect(hits).toEqual([
      expect.objectContaining({
        name: CHAT_ID,
        url: 'https://chat-room.internal/push',
        body: '{"type":"status","state":"running"}',
      }),
    ]);
  });

  it('refuses an unsigned push before it reads the body', async () => {
    const hits: Hit[] = [];
    const response = await app.request(
      '/internal/chats/push',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      envWithNamespaces(hits),
    );
    expect(response.status).toBe(401);
    expect(hits).toHaveLength(0);
  });
});
