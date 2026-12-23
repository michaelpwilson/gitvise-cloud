import { beforeEach, describe, expect, it } from 'vitest';
import { syncStep1Frame } from '../src/collab/frames';
import * as Y from 'yjs';
import { app } from '../src/app';
import { httpEnv, testEnv } from './support/bindings';
import { TEST_PASSWORD, bearer, mintKey, registerAccount, sessionCookie, type Account } from './support/auth';

/** A removed member keeps nothing that names the organization they were removed from. */

const db = () => testEnv.D1;
const env = httpEnv();

/** An account whose home organization is a shared one, as the person who was moved or invited into it. */
async function teamMember(options: { keepsPersonal?: boolean } = {}): Promise<Account & { teamId: string; personalId: string }> {
  const account = await registerAccount(env);
  const teamId = `org-${crypto.randomUUID().slice(0, 12)}`;
  await db().batch([
    db().prepare(
      `INSERT INTO organizations (id, name, slug, tier, is_personal, plan, max_members) VALUES (?1, ?1, ?1, 'business', 0, 'business', 25)`,
    ).bind(teamId),
    db().prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'member')").bind(teamId, account.userId),
    db().prepare("UPDATE users SET org_id = ?1, role = 'member' WHERE id = ?2").bind(teamId, account.userId),
    ...(options.keepsPersonal === false
      ? [db().prepare('DELETE FROM organization_members WHERE organization_id = ?1').bind(account.orgId)]
      : []),
  ]);
  const cookie = sessionCookie(await login(account.email));
  return { ...account, cookie, orgId: teamId, teamId, personalId: account.orgId };
}

function login(email: string): Promise<Response> {
  return Promise.resolve(
    app.request(
      '/api/auth/login',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: TEST_PASSWORD }) },
      env,
    ),
  );
}

const remove = (orgId: string, userId: string) =>
  db().prepare('DELETE FROM organization_members WHERE organization_id = ?1 AND user_id = ?2').bind(orgId, userId).run();

const me = async (headers: Record<string, string>) => {
  const response = await app.request('/api/auth/me', { headers }, env);
  return { status: response.status, body: (await response.json()) as { orgId?: string; error?: { message: string } } };
};

describe('a removed member', () => {
  it('has a session that falls back to their personal workspace', async () => {
    const person = await teamMember();
    expect((await me({ cookie: person.cookie })).body.orgId).toBe(person.teamId);
    await remove(person.teamId, person.userId);
    expect((await me({ cookie: person.cookie })).body.orgId).toBe(person.personalId);
  });

  it('has a session that ends when they have no personal workspace, and can sign in again into a new one', async () => {
    const person = await teamMember({ keepsPersonal: false });
    await remove(person.teamId, person.userId);
    expect((await me({ cookie: person.cookie })).status).toBe(401);

    const again = await login(person.email);
    expect(again.status).toBe(200);
    const { orgId } = (await again.json()) as { orgId: string };
    expect([person.teamId, person.personalId]).not.toContain(orgId);
    expect((await me({ cookie: sessionCookie(again) })).body.orgId).toBe(orgId);
    const row = await db().prepare('SELECT is_personal FROM organizations WHERE id = ?1').bind(orgId).first<{ is_personal: number }>();
    expect(row?.is_personal).toBe(1);
  });

  it('signs in into their personal workspace', async () => {
    const person = await teamMember();
    await remove(person.teamId, person.userId);
    const response = await login(person.email);
    expect(await response.json()).toMatchObject({ orgId: person.personalId, role: 'owner' });
  });

  it('has an API key that is refused with a plain sentence, and stays dead when they are added back', async () => {
    const person = await teamMember();
    const { key } = await mintKey(env, person);
    expect((await me(bearer(key))).body.orgId).toBe(person.teamId);
    await remove(person.teamId, person.userId);

    const refused = await me(bearer(key));
    expect(refused.status).toBe(401);
    expect(refused.body.error?.message).toBe(
      'This key belongs to an organization you are no longer a member of. Make a new one.',
    );
    await db()
      .prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'member')")
      .bind(person.teamId, person.userId)
      .run();
    expect((await me(bearer(key))).status).toBe(401);
  });

  it('changes nothing for a personal workspace', async () => {
    const account = await registerAccount(env);
    const { key } = await mintKey(env, account);
    await remove(account.orgId, account.userId);
    expect((await me({ cookie: account.cookie })).body.orgId).toBe(account.orgId);
    expect((await me(bearer(key))).body.orgId).toBe(account.orgId);
  });
});

describe('the open sockets of a removed member', () => {
  let teamId: string;
  let stays: Account & { teamId: string };
  let goes: Account & { teamId: string };

  beforeEach(async () => {
    goes = await teamMember();
    teamId = goes.teamId;
    stays = await teamMember();
    await db()
      .prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?1, ?2, 'member')")
      .bind(teamId, stays.userId)
      .run();
  });

  interface Seen {
    readonly socket: WebSocket;
    readonly frames: unknown[];
    closed?: { code: number; reason: string };
  }

  function watch(response: Response): Seen {
    const socket = response.webSocket;
    if (socket === null) throw new Error(`no socket: ${response.status}`);
    const seen: Seen = { socket, frames: [] };
    socket.accept();
    socket.addEventListener('message', (event) => seen.frames.push(event.data));
    socket.addEventListener('close', (event) => {
      seen.closed = { code: event.code, reason: event.reason };
    });
    return seen;
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  it('are closed on the next chat line, which they do not get', async () => {
    const chatId = crypto.randomUUID();
    await db()
      .prepare("INSERT INTO chat_sessions (id, workspace_id, created_by_user_id, title) VALUES (?1, ?2, ?3, 't')")
      .bind(chatId, teamId, stays.userId)
      .run();
    const room = testEnv.CHAT_ROOMS.getByName(chatId);
    const connect = async (userId: string) =>
      watch(
        await room.fetch('https://chat-room.internal/socket', {
          headers: { Upgrade: 'websocket', 'x-chat-id': chatId, 'x-chat-user': userId },
        }),
      );
    const [kept, dropped] = [await connect(stays.userId), await connect(goes.userId)];
    await remove(teamId, goes.userId);

    await room.fetch('https://chat-room.internal/push', { method: 'POST', body: 'line' });
    await settle();
    expect(kept.frames).toEqual(['line']);
    expect(dropped.frames).toEqual([]);
    expect(dropped.closed).toEqual({ code: 4403, reason: 'you no longer have access to this chat' });
  });

  it('are closed in the editor when anything next arrives in the room', async () => {
    const repoId = crypto.randomUUID();
    await db()
      .prepare('INSERT INTO repositories (id, owner_id, organization_id, name) VALUES (?1, ?2, ?3, ?1)')
      .bind(repoId, stays.userId, teamId)
      .run();
    const room = testEnv.COLLAB_DOCUMENTS.getByName(`${repoId}/a.ts`);
    const connect = async (userId: string) =>
      watch(
        await room.fetch('https://collab-document.internal/socket', {
          headers: {
            Upgrade: 'websocket',
            'x-collab-user': userId,
            'x-collab-handle': 'h',
            'x-collab-write': '1',
            'x-collab-repo': repoId,
          },
        }),
      );
    const [kept, dropped] = [await connect(stays.userId), await connect(goes.userId)];
    await remove(teamId, goes.userId);

    kept.socket.send(syncStep1Frame(Y.encodeStateVector(new Y.Doc())));
    await settle();
    expect(dropped.closed).toEqual({ code: 4403, reason: 'you no longer have access to this file' });
    expect(kept.closed).toBeUndefined();
  });
});
