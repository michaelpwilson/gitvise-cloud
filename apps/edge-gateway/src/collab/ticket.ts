/**
 * The ticket for one document's collaboration socket. apps/api mints it after it has resolved the signed-in person's
 * role on the repository, and this Worker checks it before a Durable Object is reached. The bytes must match
 * gitvise `apps/api/src/collaboration/collaboration-ticket.ts` exactly: a change to either side is a change to both.
 *
 * Ticket: `collab1.<room>.<userId>.<handle>.<r|w>.<expiresAtMs>.<hex-hmac-sha256>`, with the room and the handle in
 * unpadded base64url. The HMAC covers `gitvise-collab-v1\n<room>\n<userId>\n<handle>\n<r|w>\n<expiresAtMs>`.
 */

export const COLLAB_TICKET_VERSION = 'collab1';

const encoder = new TextEncoder();
const HEX_64 = /^[0-9a-f]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const USER_ID = /^[A-Za-z0-9_-]{8,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_ROOM_LENGTH = 600;
const MAX_HANDLE_LENGTH = 128;

export interface CollabRoom {
  readonly repoId: string;
  /** `<repository id>/<path>`, the repository id in lower case. Names the Durable Object. */
  readonly room: string;
}

/**
 * Reads `<repository id>/<path>`. The rule is the one apps/api applies (`collaboration/room.ts`): a UUID, then path
 * segments of letters, digits, dot, dash and underscore, none empty and none holding `..`.
 */
export function parseCollabRoom(value: string): CollabRoom | undefined {
  if (value.length === 0 || value.length > MAX_ROOM_LENGTH || value.includes('\\')) return undefined;
  const slash = value.indexOf('/');
  if (slash <= 0) return undefined;
  const repoId = value.slice(0, slash);
  const documentPath = value.slice(slash + 1);
  if (!UUID.test(repoId)) return undefined;
  const segments = documentPath.split('/');
  if (segments.some((segment) => !SEGMENT.test(segment) || segment.includes('..'))) return undefined;
  const normalized = repoId.toLowerCase();
  return { repoId: normalized, room: `${normalized}/${documentPath}` };
}

export interface CollabTicket extends CollabRoom {
  readonly userId: string;
  /** The person's verified user name. Shown beside their cursor. */
  readonly handle: string;
  /** True for WRITE or ADMIN on the repository. A reader's edits are refused. */
  readonly canWrite: boolean;
}

function fromBase64Url(value: string): string | undefined {
  if (!BASE64URL.test(value)) return undefined;
  try {
    const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch {
    return undefined;
  }
}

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
  if (expected.length !== actual.length) return false;
  let diff = 0;
  for (let index = 0; index < expected.length; index += 1) {
    diff |= expected.charCodeAt(index) ^ actual.charCodeAt(index);
  }
  return diff === 0;
}

/** Returns what a current, correctly signed ticket names, or undefined for anything else. */
export async function verifyCollabTicket(secret: string, ticket: string, nowMs: number): Promise<CollabTicket | undefined> {
  if (secret === '') return undefined;
  const parts = ticket.split('.');
  if (parts.length !== 7 || parts[0] !== COLLAB_TICKET_VERSION) return undefined;
  const [, encodedRoom, userId, encodedHandle, access, expiry, signature] = parts;
  if (
    encodedRoom === undefined ||
    userId === undefined ||
    encodedHandle === undefined ||
    access === undefined ||
    expiry === undefined ||
    signature === undefined
  ) {
    return undefined;
  }
  if (!USER_ID.test(userId) || !HEX_64.test(signature) || (access !== 'r' && access !== 'w')) return undefined;
  const expiresAtMs = Number(expiry);
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs < nowMs) return undefined;
  const room = fromBase64Url(encodedRoom);
  const handle = fromBase64Url(encodedHandle);
  if (room === undefined || handle === undefined) return undefined;
  if (handle.length === 0 || handle.length > MAX_HANDLE_LENGTH || handle.includes('\n')) return undefined;
  const expected = await hmacSha256Hex(
    secret,
    ['gitvise-collab-v1', room, userId, handle, access, String(expiresAtMs)].join('\n'),
  );
  if (!constantTimeEquals(expected, signature)) return undefined;
  // The signature is good, so apps/api named this room. It is still parsed here: the room names a Durable Object.
  const parsed = parseCollabRoom(room);
  if (parsed === undefined || parsed.room !== room) return undefined;
  return { ...parsed, userId, handle, canWrite: access === 'w' };
}
