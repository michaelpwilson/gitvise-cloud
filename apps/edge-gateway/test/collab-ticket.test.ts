import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { GatewayEnv } from '../src/env';
import { COLLAB_CONNECTS_PER_MINUTE } from '../src/collab/routes';
import { parseCollabRoom, verifyCollabTicket } from '../src/collab/ticket';
import { httpEnv, TEST_SECRETS } from './support/bindings';

/*
 * Parity vector. apps/api signs the same bytes in `collaboration/collaboration-ticket.spec.ts`, so a drift in the
 * ticket format fails on both sides.
 */
const PARITY_SECRET = 'test-gateway-secret-0123456789';
const REPO_ID = '22222222-3333-4444-8555-666666666666';
const ROOM = `${REPO_ID}/src/index.ts`;
const USER_ID = '11111111-2222-4333-8444-555555555555';
const EXPIRES_AT = 1900000000000;
const PARITY_TICKET =
  'collab1.MjIyMjIyMjItMzMzMy00NDQ0LTg1NTUtNjY2NjY2NjY2NjY2L3NyYy9pbmRleC50cw.11111111-2222-4333-8444-555555555555.YWRh.w.1900000000000.f877c281ba01d949f7312ff9ec9354a37d91095dd73587b76c140a3a180e1bb0';

function b64url(text: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(text)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const signed = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(signed)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function ticket(
  room: string,
  userId: string,
  handle: string,
  access: 'r' | 'w',
  expiresAt: number,
  secret: string = TEST_SECRETS.INTERNAL_GATEWAY_SECRET,
): Promise<string> {
  const signature = await hmacHex(secret, ['gitvise-collab-v1', room, userId, handle, access, String(expiresAt)].join('\n'));
  return `collab1.${b64url(room)}.${userId}.${b64url(handle)}.${access}.${expiresAt}.${signature}`;
}

interface Hit {
  readonly name: string;
  readonly url: string;
  readonly headers: Record<string, string>;
}

function envWithRooms(hits: Hit[]): GatewayEnv {
  const namespace = {
    getByName: (name: string) => ({
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        hits.push({ name, url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
        return new Response('room reached');
      },
    }),
  };
  return httpEnv({ COLLAB_DOCUMENTS: namespace as unknown as GatewayEnv['COLLAB_DOCUMENTS'] });
}

const UPGRADE = { method: 'GET', headers: { Upgrade: 'websocket' } };

describe('collaboration ticket', () => {
  it('accepts the ticket apps/api signed, and names the room, the person and the access', async () => {
    await expect(verifyCollabTicket(PARITY_SECRET, PARITY_TICKET, EXPIRES_AT - 1)).resolves.toEqual({
      room: ROOM,
      repoId: REPO_ID,
      userId: USER_ID,
      handle: 'ada',
      canWrite: true,
    });
  });

  it('refuses the ticket after its expiry, with another secret, and with no secret', async () => {
    await expect(verifyCollabTicket(PARITY_SECRET, PARITY_TICKET, EXPIRES_AT + 1)).resolves.toBeUndefined();
    await expect(verifyCollabTicket('another-secret', PARITY_TICKET, EXPIRES_AT - 1)).resolves.toBeUndefined();
    await expect(verifyCollabTicket('', PARITY_TICKET, EXPIRES_AT - 1)).resolves.toBeUndefined();
  });

  it('refuses a read ticket rewritten to write, and a ticket moved to another room', async () => {
    const read = await ticket(ROOM, USER_ID, 'ada', 'r', EXPIRES_AT, PARITY_SECRET);
    await expect(verifyCollabTicket(PARITY_SECRET, read, EXPIRES_AT - 1)).resolves.toMatchObject({ canWrite: false });
    await expect(verifyCollabTicket(PARITY_SECRET, read.replace('.r.', '.w.'), EXPIRES_AT - 1)).resolves.toBeUndefined();
    const other = b64url('99999999-3333-4444-8555-666666666666/src/index.ts');
    const moved = read.split('.').map((part, index) => (index === 1 ? other : part)).join('.');
    await expect(verifyCollabTicket(PARITY_SECRET, moved, EXPIRES_AT - 1)).resolves.toBeUndefined();
  });

  it('refuses a correctly signed ticket whose room is not a repository id and a clean path', async () => {
    for (const room of ['not-a-repo/src/index.ts', `${REPO_ID}/../secrets`, `${REPO_ID}/`, `${REPO_ID}/a//b`]) {
      const signed = await ticket(room, USER_ID, 'ada', 'w', EXPIRES_AT, PARITY_SECRET);
      await expect(verifyCollabTicket(PARITY_SECRET, signed, EXPIRES_AT - 1)).resolves.toBeUndefined();
    }
  });

  it('reads a room the way apps/api does', () => {
    expect(parseCollabRoom(`${REPO_ID.toUpperCase()}/src/App.tsx`)).toEqual({
      repoId: REPO_ID,
      room: `${REPO_ID}/src/App.tsx`,
    });
    expect(parseCollabRoom(`${REPO_ID}/src\\index.ts`)).toBeUndefined();
  });
});

describe('collaboration socket route', () => {
  it('refuses a socket with no ticket, a forged ticket, or an expired one, and reaches no room', async () => {
    const hits: Hit[] = [];
    const env = envWithRooms(hits);
    const good = await ticket(ROOM, USER_ID, 'ada', 'w', Date.now() + 60_000);
    const forged = good.replace(/.$/, (last) => (last === '0' ? '1' : '0'));
    const expired = await ticket(ROOM, USER_ID, 'ada', 'w', Date.now() - 1);
    const answers = [];
    for (const query of ['', `?ticket=${forged}`, `?ticket=${expired}`]) {
      const response = await app.request(`/collaboration/socket${query}`, UPGRADE, env);
      answers.push([response.status, await response.text()]);
    }
    expect(answers).toEqual([
      [401, 'Unauthorized'],
      [401, 'Unauthorized'],
      [401, 'Unauthorized'],
    ]);
    expect(hits).toHaveLength(0);
  });

  it('answers 426 to a valid ticket that is not a WebSocket upgrade', async () => {
    const hits: Hit[] = [];
    const good = await ticket(ROOM, USER_ID, 'ada', 'w', Date.now() + 60_000);
    const response = await app.request(`/collaboration/socket?ticket=${good}`, { method: 'GET' }, envWithRooms(hits));
    expect(response.status).toBe(426);
    expect(hits).toHaveLength(0);
  });

  it('hands a valid ticket to the room it names, with the person and access the ticket carries', async () => {
    const hits: Hit[] = [];
    const user = `user-${crypto.randomUUID()}`;
    const good = await ticket(ROOM, user, 'Ada L', 'r', Date.now() + 60_000);
    // The query names another room and write access. Neither is read: only the signed ticket is.
    const response = await app.request(
      `/collaboration/socket?ticket=${good}&room=${encodeURIComponent('99999999-3333-4444-8555-666666666666/x')}&write=1`,
      UPGRADE,
      envWithRooms(hits),
    );
    expect(response.status).toBe(200);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ name: ROOM, url: 'https://collab-document.internal/socket' });
    expect(hits[0]?.headers).toMatchObject({
      'x-collab-user': user,
      'x-collab-handle': 'Ada%20L',
      'x-collab-write': '0',
    });
  });

  it('refuses a person who opens more sockets in a minute than the limit, and leaves other people alone', async () => {
    const hits: Hit[] = [];
    const env = envWithRooms(hits);
    const user = `user-${crypto.randomUUID()}`;
    const good = await ticket(ROOM, user, 'ada', 'w', Date.now() + 60_000);
    const statuses: number[] = [];
    for (let attempt = 0; attempt < COLLAB_CONNECTS_PER_MINUTE + 1; attempt += 1) {
      statuses.push((await app.request(`/collaboration/socket?ticket=${good}`, UPGRADE, env)).status);
    }
    expect(statuses.slice(0, COLLAB_CONNECTS_PER_MINUTE).every((status) => status === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    expect(hits).toHaveLength(COLLAB_CONNECTS_PER_MINUTE);
    const someoneElse = await ticket(ROOM, `user-${crypto.randomUUID()}`, 'bob', 'w', Date.now() + 60_000);
    expect((await app.request(`/collaboration/socket?ticket=${someoneElse}`, UPGRADE, env)).status).toBe(200);
  });
});
