/**
 * Socket tickets, minted by apps/api and checked here before a Durable Object is reached. The bytes must match the API
 * exactly: `apps/api/src/notifications/notification-ticket.ts` (`v1`) and `apps/api/src/chat/chat-stream-ticket.ts`
 * (`chat1`). A change to either side is a change to both.
 */

export const NOTIFICATION_TICKET_VERSION = 'v1';
export const CHAT_TICKET_VERSION = 'chat1';

const encoder = new TextEncoder();
const HEX_64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * A person's id. Hosted accounts carry two shapes: a UUID, or the 20-character id that sign-up through the gateway
 * issues. Neither contains a dot, which is what the ticket format depends on.
 */
export const USER_ID = /^[A-Za-z0-9_-]{8,64}$/;

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0');
  }
  return out;
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message))));
}

/** Compares two strings without an early exit, so timing does not reveal how much of a signature matched. */
function constantTimeEquals(expected: string, actual: string): boolean {
  if (expected.length !== actual.length) {
    return false;
  }
  let diff = 0;
  for (let index = 0; index < expected.length; index += 1) {
    diff |= expected.charCodeAt(index) ^ actual.charCodeAt(index);
  }
  return diff === 0;
}

/**
 * Checks a socket ticket: `v1.<userId>.<expiresAtMs>.<hex-hmac>`, the HMAC over `gitvise-notify-v1\n<userId>\n<expiresAtMs>`.
 * Returns the user id, or undefined for anything that is not a current, correctly signed ticket.
 */
export async function verifyNotificationTicket(
  secret: string,
  ticket: string,
  nowMs: number,
): Promise<string | undefined> {
  if (secret === '') {
    return undefined;
  }
  const parts = ticket.split('.');
  if (parts.length !== 4 || parts[0] !== NOTIFICATION_TICKET_VERSION) {
    return undefined;
  }
  const [, userId, expiry, signature] = parts;
  if (userId === undefined || expiry === undefined || signature === undefined) {
    return undefined;
  }
  if (!USER_ID.test(userId) || !HEX_64.test(signature)) {
    return undefined;
  }
  const expiresAtMs = Number(expiry);
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs < nowMs) {
    return undefined;
  }
  const expected = await hmacSha256Hex(secret, ['gitvise-notify-v1', userId, String(expiresAtMs)].join('\n'));
  return constantTimeEquals(expected, signature) ? userId : undefined;
}

/**
 * Checks a chat socket ticket: `chat1.<chatId>.<userId>.<expiresAtMs>.<hex-hmac>`. The HMAC covers
 * `gitvise-chat-v1\n<chatId>\n<userId>\n<expiresAtMs>`. Returns the chat and person it names, or undefined.
 */
export async function verifyChatStreamTicket(
  secret: string,
  ticket: string,
  nowMs: number,
): Promise<{ chatId: string; userId: string } | undefined> {
  if (secret === '') {
    return undefined;
  }
  const parts = ticket.split('.');
  if (parts.length !== 5 || parts[0] !== CHAT_TICKET_VERSION) {
    return undefined;
  }
  const [, chatId, userId, expiry, signature] = parts;
  if (chatId === undefined || userId === undefined || expiry === undefined || signature === undefined) {
    return undefined;
  }
  if (!UUID.test(chatId) || !USER_ID.test(userId) || !HEX_64.test(signature)) {
    return undefined;
  }
  const expiresAtMs = Number(expiry);
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs < nowMs) {
    return undefined;
  }
  const expected = await hmacSha256Hex(secret, ['gitvise-chat-v1', chatId, userId, String(expiresAtMs)].join('\n'));
  return constantTimeEquals(expected, signature) ? { chatId, userId } : undefined;
}
