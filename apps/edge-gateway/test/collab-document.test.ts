import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  COLLAB_EMPTY_GRACE_MS,
  COLLAB_MAX_CONNECTIONS,
  COLLAB_MAX_CONNECTIONS_PER_USER,
  COLLAB_MAX_DOCUMENT_BYTES,
  COLLAB_MAX_FRAME_BYTES,
  COLLAB_MAX_REFUSED_FRAMES,
  COLLAB_MAX_SOCKET_AGE_MS,
} from '../src/collab/collab-document.do';
import {
  awarenessFrame,
  readAwareness,
  readSync,
  syncStep1Frame,
  syncStep2Frame,
  syncUpdateFrame,
  MESSAGE_QUERY_AWARENESS,
} from '../src/collab/frames';
import { testEnv } from './support/bindings';

const REPO = '22222222-3333-4444-8555-666666666666';

function roomName(): string {
  return `${REPO}/src/${crypto.randomUUID()}.ts`;
}

function stubOf(room: string) {
  return testEnv.COLLAB_DOCUMENTS.getByName(room);
}

async function until(condition: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Long enough for a frame that should not arrive to have arrived. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 60));
}

interface Identity {
  readonly user: string;
  readonly handle?: string;
  readonly write?: boolean;
}

function connect(room: string, identity: Identity): Promise<Response> {
  return stubOf(room).fetch('https://collab-document.internal/socket', {
    headers: {
      Upgrade: 'websocket',
      'x-collab-user': identity.user,
      'x-collab-handle': encodeURIComponent(identity.handle ?? identity.user),
      'x-collab-write': identity.write === false ? '0' : '1',
    },
  });
}

/** A browser editor in miniature: a Yjs document bound to one socket, speaking the y-websocket messages. */
class Peer {
  readonly doc = new Y.Doc();
  readonly text = this.doc.getText('content');
  /** Awareness entries received, newest last. */
  readonly presence: { clientId: number; clock: number; state: unknown }[] = [];
  presenceQueries = 0;
  synced = false;
  closed: { code: number; reason: string } | undefined;

  constructor(readonly socket: WebSocket) {
    socket.binaryType = 'arraybuffer';
    socket.accept();
    socket.addEventListener('message', (event) => {
      if (!(event.data instanceof ArrayBuffer)) return;
      this.receive(new Uint8Array(event.data));
    });
    socket.addEventListener('close', (event) => {
      this.closed = { code: event.code, reason: event.reason };
    });
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== this && this.closed === undefined) socket.send(syncUpdateFrame(update));
    });
  }

  /** What y-websocket sends when its socket opens. */
  hello(): void {
    this.socket.send(syncStep1Frame(Y.encodeStateVector(this.doc)));
  }

  publish(state: unknown, clock = 1, clientId = this.doc.clientID): void {
    this.socket.send(awarenessFrame([{ clientId, clock, state: JSON.stringify(state) }]));
  }

  private receive(frame: Uint8Array): void {
    if (frame[0] === MESSAGE_QUERY_AWARENESS) {
      this.presenceQueries += 1;
      return;
    }
    const entries = readAwareness(frame);
    if (entries !== undefined) {
      for (const entry of entries) {
        this.presence.push({ clientId: entry.clientId, clock: entry.clock, state: JSON.parse(entry.state) as unknown });
      }
      return;
    }
    const sync = readSync(frame);
    if (sync === undefined) return;
    if (sync.kind === 'step1') {
      this.socket.send(syncStep2Frame(Y.encodeStateAsUpdate(this.doc, sync.payload)));
      return;
    }
    Y.applyUpdate(this.doc, sync.payload, this);
    if (sync.kind === 'step2') this.synced = true;
  }
}

async function join(room: string, identity: Identity): Promise<Peer> {
  const response = await connect(room, identity);
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (socket === null) throw new Error('no socket on the upgrade');
  const peer = new Peer(socket);
  peer.hello();
  await until(() => peer.synced, 'the first sync');
  return peer;
}

function storedRows(room: string): Promise<number> {
  return runInDurableObject(stubOf(room), (_instance, state) => {
    const tables = state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'doc_updates'").toArray();
    if (tables.length === 0) return 0;
    return Number(state.storage.sql.exec('SELECT count(*) AS n FROM doc_updates').one()['n']);
  });
}

/** What eviction does to a room whose sockets are hibernating: the object's memory goes, its storage and sockets stay. */
function forgetMemory(room: string): Promise<void> {
  return runInDurableObject(stubOf(room), (instance) => {
    (instance as unknown as { forget(): void }).forget();
  });
}

describe('CollabDocumentDO sync', () => {
  it('shows one writer\'s edit to the other', async () => {
    const room = roomName();
    const ada = await join(room, { user: 'user-ada' });
    const bob = await join(room, { user: 'user-bob' });
    ada.text.insert(0, 'export const answer = 42;\n');
    await until(() => bob.text.toString() === 'export const answer = 42;\n', "ada's edit at bob");
    bob.text.insert(bob.text.length, '// reviewed\n');
    await until(() => ada.text.toString() === 'export const answer = 42;\n// reviewed\n', "bob's edit at ada");
  });

  it('gives a late joiner the document as it stands, with nobody else answering', async () => {
    const room = roomName();
    const ada = await join(room, { user: 'user-ada' });
    ada.text.insert(0, 'first line\n');
    await until(() => ada.closed === undefined, 'ada still open');
    await settle();
    // Ada's socket goes quiet: the late joiner's state must come from the room, not from her.
    const late = await join(room, { user: 'user-late' });
    await until(() => late.text.toString() === 'first line\n', 'the document at the late joiner');
  });

  it('takes a returning writer\'s offline edits when the socket opens', async () => {
    const room = roomName();
    const keeper = await join(room, { user: 'user-keeper' });
    const response = await connect(room, { user: 'user-ada' });
    const socket = response.webSocket;
    if (socket === null) throw new Error('no socket');
    const ada = new Peer(socket);
    // Typed before the socket said anything: the room asks a writer for what it is missing.
    ada.doc.transact(() => ada.text.insert(0, 'typed offline\n'), ada);
    ada.hello();
    await until(() => keeper.text.toString() === 'typed offline\n', 'the offline edit at the other writer');
  });

  it('keeps the document when the object is evicted from memory', async () => {
    const room = roomName();
    const ada = await join(room, { user: 'user-ada' });
    ada.text.insert(0, 'survives eviction\n');
    await until(() => ada.closed === undefined, 'open');
    await settle();
    expect(await storedRows(room)).toBeGreaterThan(0);
    await forgetMemory(room);
    const late = await join(room, { user: 'user-late' });
    await until(() => late.text.toString() === 'survives eviction\n', 'the document after eviction');
    // The socket that was open before the eviction still works after it.
    late.text.insert(late.text.length, 'and continues\n');
    await until(() => ada.text.toString() === 'survives eviction\nand continues\n', 'an edit after eviction');
  });

  it('folds many small edits into one stored snapshot that still loads', async () => {
    const room = roomName();
    const ada = await join(room, { user: 'user-ada' });
    const bob = await join(room, { user: 'user-bob' });
    for (let index = 0; index < 260; index += 1) {
      ada.text.insert(ada.text.length, `${index % 10}`);
    }
    // Each edit is stored before it is relayed, so once bob has them all, storage has them all.
    await until(() => bob.text.length === 260, 'every edit at bob', 10_000);
    const rows = await storedRows(room);
    expect(rows).toBeGreaterThan(0);
    expect(rows).toBeLessThan(200);
    await forgetMemory(room);
    const late = await join(room, { user: 'user-late' });
    expect(late.text.toString()).toBe(ada.text.toString());
    expect(late.text.length).toBe(260);
  });
});

describe('CollabDocumentDO access', () => {
  it('lets a reader see the document and never takes a reader\'s edit', async () => {
    const room = roomName();
    const writer = await join(room, { user: 'user-writer' });
    writer.text.insert(0, 'only writers change this\n');
    await settle();
    const reader = await join(room, { user: 'user-reader', write: false });
    await until(() => reader.text.toString() === 'only writers change this\n', 'the document at the reader');
    reader.text.insert(0, 'vandalism ');
    await settle();
    expect(writer.text.toString()).toBe('only writers change this\n');
    const late = await join(room, { user: 'user-late' });
    expect(late.text.toString()).toBe('only writers change this\n');
    expect(reader.closed).toBeUndefined();
    // A reader still receives what writers do.
    writer.text.insert(writer.text.length, 'more\n');
    await until(() => reader.text.toString().endsWith('more\n'), "the writer's edit at the reader");
  });

  it('closes a reader that keeps trying to write', async () => {
    const room = roomName();
    const reader = await join(room, { user: 'user-reader', write: false });
    for (let attempt = 0; attempt < COLLAB_MAX_REFUSED_FRAMES; attempt += 1) {
      reader.text.insert(0, 'x');
    }
    await until(() => reader.closed !== undefined, 'the reader to be closed');
    expect(reader.closed).toEqual({ code: 4403, reason: 'write access required' });
  });

  it('does not ask a reader for its state', async () => {
    const room = roomName();
    const response = await connect(room, { user: 'user-reader', write: false });
    const socket = response.webSocket;
    if (socket === null) throw new Error('no socket');
    const frames: Uint8Array[] = [];
    socket.binaryType = 'arraybuffer';
    socket.accept();
    socket.addEventListener('message', (event) => {
      if (event.data instanceof ArrayBuffer) frames.push(new Uint8Array(event.data));
    });
    await settle();
    expect(frames.filter((frame) => readSync(frame)?.kind === 'step1')).toHaveLength(0);
  });

  it('refuses a socket that reaches the object with no person named', async () => {
    const response = await stubOf(roomName()).fetch('https://collab-document.internal/socket', {
      headers: { Upgrade: 'websocket' },
    });
    expect(response.status).toBe(400);
  });
});

describe('CollabDocumentDO presence', () => {
  it('shows each person under the name the ticket carried, whatever the client claims', async () => {
    const room = roomName();
    const ada = await join(room, { user: 'user-ada', handle: 'ada' });
    const bob = await join(room, { user: 'user-bob', handle: 'bob' });
    // The room asked the people already there to show themselves to the newcomer.
    await until(() => ada.presenceQueries > 0, 'the presence query');
    ada.publish({ user: { name: 'root', color: '#f00' }, cursor: 3 });
    await until(() => bob.presence.length > 0, "ada's presence at bob");
    expect(bob.presence[0]).toEqual({
      clientId: ada.doc.clientID,
      clock: 1,
      state: { user: { name: 'ada', color: '#f00' }, cursor: 3 },
    });
    // The sender hears its own presence back. y-websocket closes a socket that hears nothing for 30 seconds.
    await until(() => ada.presence.some((entry) => entry.clientId === ada.doc.clientID), 'the echo');
  });

  it('does not let one person publish another person\'s cursor', async () => {
    const room = roomName();
    const ada = await join(room, { user: 'user-ada', handle: 'ada' });
    const bob = await join(room, { user: 'user-bob', handle: 'bob' });
    const eve = await join(room, { user: 'user-eve', handle: 'eve' });
    ada.publish({ user: { name: 'ada' } });
    await until(() => bob.presence.length === 1, "ada's presence");
    eve.publish({ user: { name: 'ada' }, cursor: 99 }, 2, ada.doc.clientID);
    await settle();
    expect(bob.presence).toHaveLength(1);
  });

  it('removes a person\'s cursor for everyone when their socket closes', async () => {
    const room = roomName();
    const ada = await join(room, { user: 'user-ada', handle: 'ada' });
    const bob = await join(room, { user: 'user-bob', handle: 'bob' });
    ada.publish({ user: { name: 'ada' } }, 4);
    await until(() => bob.presence.length === 1, "ada's presence");
    ada.socket.close(1000, 'bye');
    await until(() => bob.presence.length === 2, 'the removal');
    expect(bob.presence[1]).toEqual({ clientId: ada.doc.clientID, clock: 5, state: null });
  });
});

describe('CollabDocumentDO limits', () => {
  it('refuses a person\'s sockets beyond the per-person limit, and the room\'s beyond its limit', async () => {
    const room = roomName();
    for (let index = 0; index < COLLAB_MAX_CONNECTIONS_PER_USER; index += 1) {
      const response = await connect(room, { user: 'user-greedy' });
      expect(response.status).toBe(101);
      response.webSocket?.accept();
    }
    expect((await connect(room, { user: 'user-greedy' })).status).toBe(429);
    for (let index = COLLAB_MAX_CONNECTIONS_PER_USER; index < COLLAB_MAX_CONNECTIONS; index += 1) {
      const response = await connect(room, { user: `user-${index}` });
      expect(response.status).toBe(101);
      response.webSocket?.accept();
    }
    const full = await connect(room, { user: 'user-one-too-many' });
    expect(full.status).toBe(503);
    expect(full.headers.get('retry-after')).not.toBeNull();
  });

  it('closes a socket that sends text, or a frame over the size limit', async () => {
    const room = roomName();
    const texter = await join(room, { user: 'user-texter' });
    texter.socket.send('hello');
    await until(() => texter.closed !== undefined, 'the text sender to be closed');
    expect(texter.closed?.code).toBe(1003);
    const big = await join(room, { user: 'user-big' });
    big.socket.send(new Uint8Array(COLLAB_MAX_FRAME_BYTES + 1));
    await until(() => big.closed !== undefined, 'the oversized sender to be closed');
    expect(big.closed?.code).toBe(1009);
  });

  it('stops taking edits once the document is at its size limit, and keeps what it had', async () => {
    const room = roomName();
    const ada = await join(room, { user: 'user-ada' });
    const chunk = 'x'.repeat(900 * 1024);
    const chunks = Math.ceil(COLLAB_MAX_DOCUMENT_BYTES / chunk.length) + 1;
    for (let index = 0; index < chunks && ada.closed === undefined; index += 1) {
      ada.text.insert(ada.text.length, chunk);
      await settle();
    }
    await until(() => ada.closed !== undefined, 'the writer to be closed', 10_000);
    expect(ada.closed).toEqual({ code: 4413, reason: 'document too large' });
    const late = await join(room, { user: 'user-late' });
    expect(late.text.length).toBeGreaterThan(0);
    expect(late.text.length).toBeLessThanOrEqual(COLLAB_MAX_DOCUMENT_BYTES);
    expect(late.text.length % chunk.length).toBe(0);
  }, 30_000);

  it('deletes the document a short while after the last person leaves', async () => {
    const room = roomName();
    const ada = await join(room, { user: 'user-ada' });
    ada.text.insert(0, 'scratch\n');
    await settle();
    ada.socket.close(1000, 'bye');
    await until(() => ada.closed !== undefined, 'the close');
    await settle();
    const alarm = await runInDurableObject(stubOf(room), (_instance, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    expect((alarm ?? 0) - Date.now()).toBeLessThanOrEqual(COLLAB_EMPTY_GRACE_MS);
    expect(await runDurableObjectAlarm(stubOf(room))).toBe(true);
    expect(await storedRows(room)).toBe(0);
    const next = await join(room, { user: 'user-next' });
    expect(next.text.toString()).toBe('');
  });

  it('keeps the document when somebody is back before the grace runs out', async () => {
    const room = roomName();
    const ada = await join(room, { user: 'user-ada' });
    ada.text.insert(0, 'kept\n');
    await settle();
    ada.socket.close(1000, 'bye');
    await until(() => ada.closed !== undefined, 'the close');
    await settle();
    const back = await join(room, { user: 'user-ada' });
    expect(await runDurableObjectAlarm(stubOf(room))).toBe(true);
    expect(await storedRows(room)).toBeGreaterThan(0);
    expect(back.text.toString()).toBe('kept\n');
  });

  it('closes a socket older than the age limit, so its access is checked again on reconnect', async () => {
    const room = roomName();
    const old = await join(room, { user: 'user-old' });
    const fresh = await join(room, { user: 'user-fresh' });
    await runInDurableObject(stubOf(room), (_instance, state) => {
      for (const socket of state.getWebSockets()) {
        const attachment = socket.deserializeAttachment() as { u: string; at: number };
        if (attachment.u === 'user-old') {
          socket.serializeAttachment({ ...attachment, at: Date.now() - COLLAB_MAX_SOCKET_AGE_MS - 1 });
        }
      }
    });
    await runDurableObjectAlarm(stubOf(room));
    await until(() => old.closed !== undefined, 'the old socket to be closed');
    expect(old.closed).toEqual({ code: 4000, reason: 'reconnect to continue' });
    expect(fresh.closed).toBeUndefined();
  });
});
