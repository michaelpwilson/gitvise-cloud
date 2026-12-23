import { DurableObject } from 'cloudflare:workers';
import * as Y from 'yjs';
import {
  QUERY_AWARENESS_FRAME,
  classifyFrame,
  readSync,
  removeAwarenessFrame,
  rewriteAwareness,
  syncStep1Frame,
  syncStep2Frame,
  syncUpdateFrame,
} from './frames';

/** The largest frame a socket may send. The same limit as the self-hosted gateway. */
export const COLLAB_MAX_FRAME_BYTES = 1024 * 1024;
/** Open sockets one document takes. The same limit as the self-hosted gateway. */
export const COLLAB_MAX_CONNECTIONS = 32;
/** Open sockets one person may hold on one document, so one person cannot fill a room. */
export const COLLAB_MAX_CONNECTIONS_PER_USER = 4;
/** The most the stored document may weigh. An edit that would take it past this is refused. */
export const COLLAB_MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;
/** Frames a socket may send that the room refuses before the socket is closed. */
export const COLLAB_MAX_REFUSED_FRAMES = 8;
/** How long a document with nobody in it is kept. A reload or a dropped connection comes back well inside this. */
export const COLLAB_EMPTY_GRACE_MS = 30_000;
/**
 * How long one socket may stay open. The ticket is checked only when a socket opens, so this bounds how long somebody
 * whose access was taken away keeps reading. The editor reconnects by itself, with a new ticket.
 */
export const COLLAB_MAX_SOCKET_AGE_MS = 60 * 60 * 1000;

/** Awareness client ids one socket may publish. An editor publishes one. */
const MAX_CLIENT_IDS_PER_SOCKET = 4;
/** The update log is folded into one snapshot after this many rows, or this many bytes. */
const COMPACT_AFTER_ROWS = 200;
const COMPACT_AFTER_BYTES = 1024 * 1024;
/** A SQLite value may hold 2 MB. A snapshot is stored in pieces of this size. */
const SNAPSHOT_CHUNK_BYTES = 1024 * 1024;

const KIND_SNAPSHOT = 0;
const KIND_UPDATE = 1;
import type { GatewayEnv } from '../env';
import { NO_LONGER_A_MEMBER, removedFromRepository, ssoEndedBefore } from '../realtime/access';

/** Close codes 4400 to 4499 tell y-websocket not to reconnect. Any other code is retried. */
const CLOSE_RECONNECT = 4000;
const CLOSE_MALFORMED = 4400;
const CLOSE_READ_ONLY = 4403;
const CLOSE_TOO_LARGE = 4413;
/** How long an answer about who is still a member is used. */
const ACCESS_RECHECK_MS = 30_000;

const OPEN = 1;

/** What the room remembers about one socket. It is the socket's attachment, so it survives hibernation. */
interface Attachment {
  /** The person, from the ticket. */
  u: string;
  /** The repository the document is in, to ask whether the person still has a place in it. */
  p?: string;
  /** The name others see, from the ticket. */
  h: string;
  /** Whether the ticket allows edits. */
  w: boolean;
  /** Frames refused so far. */
  r: number;
  /** When the socket opened, in ms. */
  at: number;
  /** Awareness client ids this socket published, each with the highest clock seen. */
  c: [number, number][];
}

function isAttachment(value: unknown): value is Attachment {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record['u'] === 'string' && typeof record['h'] === 'string' && Array.isArray(record['c']);
}

/**
 * One document of the collaborative editor: `<repository id>/<path>`. It is the hosted counterpart of the self-hosted
 * `CollaborationGateway` (gitvise `apps/api/src/collaboration`), and keeps that gateway's rules: a reader may ask for
 * the document and publish presence, only a writer may change it, every cursor shows the verified name, and nothing
 * here writes to git.
 *
 * Unlike that gateway, the room holds the document itself. Sockets hibernate, so the object can leave memory while
 * people are connected, and a late joiner must still get the text. Each accepted edit is stored before it is relayed,
 * and the log is folded into a snapshot as it grows. The document lasts as long as the room has people in it: it is
 * deleted `COLLAB_EMPTY_GRACE_MS` after the last one leaves, and the next person starts again from the file.
 *
 * It is reachable only through this Worker's binding. The Worker has verified the ticket, so the object trusts the
 * person, name and access it is given.
 */
export class CollabDocumentDO extends DurableObject<unknown> {
  private doc: Y.Doc | undefined;
  /** When membership was last asked about, and the asking now in flight. */
  private checkedAt = 0;
  private checking: Promise<void> | undefined;
  /** Bytes in storage: an upper bound on what the document weighs. */
  private storedBytes = 0;
  /** Rows and bytes added since the last snapshot. */
  private logRows = 0;
  private logBytes = 0;

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.pathname !== '/socket') {
      return new Response('Not found', { status: 404 });
    }
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected a WebSocket upgrade', { status: 426 });
    }
    const user = request.headers.get('x-collab-user') ?? '';
    const handle = decodeHandle(request.headers.get('x-collab-handle'));
    if (user === '' || handle === undefined) {
      return new Response('Missing identity', { status: 400 });
    }
    const members = this.members();
    if (members.length >= COLLAB_MAX_CONNECTIONS) {
      return new Response('This file has as many editors as it takes', { status: 503, headers: { 'retry-after': '30' } });
    }
    if (members.filter((member) => member.attachment.u === user).length >= COLLAB_MAX_CONNECTIONS_PER_USER) {
      return new Response('Too many open editors for this file', { status: 429, headers: { 'retry-after': '30' } });
    }
    const [client, server] = Object.values(new WebSocketPair());
    if (client === undefined || server === undefined) {
      return new Response('WebSocket pair unavailable', { status: 500 });
    }
    const now = Date.now();
    const attachment: Attachment = {
      u: user,
      h: handle,
      w: request.headers.get('x-collab-write') === '1',
      r: 0,
      at: now,
      c: [],
    };
    const repository = request.headers.get('x-collab-repo');
    if (repository !== null) attachment.p = repository;
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);
    if (attachment.w) {
      // Asks a writer for what the room lacks: edits made while its socket was down. A reader is not asked, because
      // its answer would be an edit, and a reader's edits are refused.
      safeSend(server, syncStep1Frame(Y.encodeStateVector(this.open())));
    }
    // A newcomer learns the cursors already here when their owners publish them again.
    for (const member of members) {
      safeSend(member.socket, QUERY_AWARENESS_FRAME);
    }
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > now + COLLAB_MAX_SOCKET_AGE_MS) {
      await this.ctx.storage.setAlarm(now + COLLAB_MAX_SOCKET_AGE_MS);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Nothing is relayed unless everyone here was asked about within the interval. A failed ask relays nothing.
    const due = this.accessCheck();
    if (due !== undefined) {
      await due;
      if (socket.readyState !== OPEN) return;
    }
    const attachment = attachmentOf(socket);
    if (attachment === undefined) {
      this.shut(socket, 1008, 'unauthorized');
      return;
    }
    if (typeof message === 'string') {
      this.shut(socket, 1003, 'binary yjs frames required');
      return;
    }
    if (message.byteLength > COLLAB_MAX_FRAME_BYTES) {
      this.shut(socket, 1009, 'frame too large');
      return;
    }
    const frame = new Uint8Array(message);
    const kind = classifyFrame(frame);
    if (kind === undefined) {
      this.refuse(socket, attachment, CLOSE_MALFORMED, 'malformed yjs frame');
      return;
    }
    if (kind === 'awareness') {
      this.onAwareness(socket, attachment, frame);
      return;
    }
    if (kind === 'query-awareness') {
      this.broadcast(QUERY_AWARENESS_FRAME, socket);
      return;
    }
    const sync = readSync(frame);
    if (sync === undefined) {
      this.refuse(socket, attachment, CLOSE_MALFORMED, 'malformed yjs frame');
      return;
    }
    if (sync.kind === 'step1') {
      this.onStateRequest(socket, attachment, sync.payload);
      return;
    }
    if (!attachment.w) {
      this.refuse(socket, attachment, CLOSE_READ_ONLY, 'write access required');
      return;
    }
    this.onEdit(socket, attachment, sync.payload);
  }

  /** Closes whoever has lost their place in the repository. Undefined while the last answer is still fresh. */
  private accessCheck(): Promise<void> | undefined {
    if (this.checking !== undefined) return this.checking;
    if (Date.now() - this.checkedAt < ACCESS_RECHECK_MS) return undefined;
    const members = this.members();
    const repository = members.find((member) => member.attachment.p !== undefined)?.attachment.p;
    if (repository === undefined) return undefined;
    const db = (this.env as GatewayEnv).D1;
    const users = [...new Set(members.map((member) => member.attachment.u))];
    this.checking = Promise.all([removedFromRepository(db, repository, users), ssoEndedBefore(db, 'repository', repository, users)])
      .then(([gone, ended]) => {
        for (const member of members) {
          if (member.attachment.at < (ended.get(member.attachment.u) ?? 0)) {
            this.shut(member.socket, CLOSE_RECONNECT, 'reconnect to continue');
            continue;
          }
          const lost = gone.get(member.attachment.u);
          // A public repository can still be read by anyone, so only an editor of one is closed.
          if (lost !== undefined && (lost.private || member.attachment.w)) {
            this.shut(member.socket, NO_LONGER_A_MEMBER, 'you no longer have access to this file');
          }
        }
        this.checkedAt = Date.now();
      })
      .finally(() => {
        this.checking = undefined;
      });
    return this.checking;
  }

  override webSocketClose(socket: WebSocket): void {
    this.leave(socket);
    try {
      socket.close(1000, 'closed');
    } catch {
      // The runtime has already answered the close.
    }
  }

  override webSocketError(socket: WebSocket): void {
    this.shut(socket, 1011, 'socket error');
  }

  /**
   * Runs when a socket reaches its age limit, and a short while after the room empties. Closes sockets that are too
   * old, and deletes the document when nobody is left.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
    let next: number | undefined;
    let closed = false;
    for (const member of this.members()) {
      const expires = member.attachment.at + COLLAB_MAX_SOCKET_AGE_MS;
      if (expires <= now) {
        this.shut(member.socket, CLOSE_RECONNECT, 'reconnect to continue');
        closed = true;
      } else {
        next = next === undefined ? expires : Math.min(next, expires);
      }
    }
    if (next !== undefined) {
      await this.ctx.storage.setAlarm(next);
      return;
    }
    if (closed) {
      // The sockets just closed are reconnecting. Look again once they have had time to.
      await this.ctx.storage.setAlarm(now + COLLAB_EMPTY_GRACE_MS);
      return;
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.forget();
  }

  /** Drops the document from memory, as eviction does. The next frame that needs it reads it from storage. */
  forget(): void {
    this.doc?.destroy();
    this.doc = undefined;
    this.storedBytes = 0;
    this.logRows = 0;
    this.logBytes = 0;
  }

  private onStateRequest(socket: WebSocket, attachment: Attachment, stateVector: Uint8Array): void {
    let reply: Uint8Array;
    try {
      reply = Y.encodeStateAsUpdate(this.open(), stateVector);
    } catch {
      this.refuse(socket, attachment, CLOSE_MALFORMED, 'malformed yjs frame');
      return;
    }
    safeSend(socket, syncStep2Frame(reply));
  }

  private onEdit(socket: WebSocket, attachment: Attachment, update: Uint8Array): void {
    const doc = this.open();
    if (this.storedBytes + update.byteLength > COLLAB_MAX_DOCUMENT_BYTES) {
      // Storage may hold more than the document weighs. Fold it down before refusing.
      this.compact(doc);
      if (this.storedBytes + update.byteLength > COLLAB_MAX_DOCUMENT_BYTES) {
        this.shut(socket, CLOSE_TOO_LARGE, 'document too large');
        return;
      }
    }
    let changed = false;
    const mark = (): void => {
      changed = true;
    };
    doc.on('update', mark);
    try {
      Y.applyUpdate(doc, update, socket);
    } catch {
      // Whatever a broken update did to the copy in memory is dropped. Storage never saw it.
      this.forget();
      this.refuse(socket, attachment, CLOSE_MALFORMED, 'malformed yjs frame');
      return;
    } finally {
      doc.off('update', mark);
    }
    // An update that brought nothing new (a reconnecting editor repeats what it has) is not stored or relayed. One
    // that waits on edits the room has not seen yet is kept, so it is not lost if the object leaves memory.
    if (!changed && doc.store.pendingStructs === null && doc.store.pendingDs === null) {
      return;
    }
    this.ctx.storage.sql.exec('INSERT INTO doc_updates (kind, data) VALUES (?, ?)', KIND_UPDATE, bufferOf(update));
    this.storedBytes += update.byteLength;
    this.logRows += 1;
    this.logBytes += update.byteLength;
    this.broadcast(syncUpdateFrame(update), socket);
    if (this.logRows >= COMPACT_AFTER_ROWS || this.logBytes >= COMPACT_AFTER_BYTES) {
      this.compact(doc);
    }
  }

  private onAwareness(socket: WebSocket, attachment: Attachment, frame: Uint8Array): void {
    const rewrite = rewriteAwareness(frame, {
      handle: attachment.h,
      mayPublish: (clientId, clock) => this.claim(socket, attachment, clientId, clock),
    });
    if (rewrite.status === 'malformed') {
      this.refuse(socket, attachment, CLOSE_MALFORMED, 'malformed yjs frame');
      return;
    }
    if (rewrite.status === 'ok') {
      socket.serializeAttachment(attachment);
      // The sender hears it too. y-websocket closes a socket that has heard nothing for 30 seconds, and a person
      // alone in a file hears nothing else.
      this.broadcast(rewrite.frame);
    }
  }

  /**
   * The first socket to publish a client id owns it. The same person may take it over from an older socket of theirs
   * (a reconnect). Another person is refused. The highest clock seen is kept, so the removal sent when the owner
   * leaves is newer than its last state.
   */
  private claim(socket: WebSocket, attachment: Attachment, clientId: number, clock: number): boolean {
    let seen = clock;
    for (const member of this.members()) {
      if (member.socket === socket) continue;
      const index = member.attachment.c.findIndex(([id]) => id === clientId);
      if (index === -1) continue;
      if (member.attachment.u !== attachment.u) return false;
      seen = Math.max(seen, member.attachment.c[index]?.[1] ?? 0);
      member.attachment.c.splice(index, 1);
      member.socket.serializeAttachment(member.attachment);
    }
    const own = attachment.c.find(([id]) => id === clientId);
    if (own !== undefined) {
      own[1] = Math.max(own[1], seen);
      return true;
    }
    if (attachment.c.length >= MAX_CLIENT_IDS_PER_SOCKET) return false;
    attachment.c.push([clientId, seen]);
    return true;
  }

  private refuse(socket: WebSocket, attachment: Attachment, code: number, reason: string): void {
    attachment.r += 1;
    if (attachment.r >= COLLAB_MAX_REFUSED_FRAMES) {
      this.shut(socket, code, reason);
      return;
    }
    socket.serializeAttachment(attachment);
  }

  /** Closes a socket from this side, after its cursors have been removed for everyone else. */
  private shut(socket: WebSocket, code: number, reason: string): void {
    this.leave(socket);
    try {
      socket.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  /** Removes a socket's cursors now, so they do not linger until the peers' awareness timeout. Safe to call twice. */
  private leave(socket: WebSocket): void {
    const attachment = attachmentOf(socket);
    const others = this.members().filter((member) => member.socket !== socket);
    if (attachment !== undefined && attachment.c.length > 0) {
      const frame = removeAwarenessFrame(attachment.c.map(([clientId, clock]) => ({ clientId, clock: clock + 1 })));
      attachment.c = [];
      try {
        socket.serializeAttachment(attachment);
      } catch {
        // A socket that is gone takes no attachment. Its cursors are removed below either way.
      }
      for (const member of others) {
        safeSend(member.socket, frame);
      }
    }
    if (others.length === 0) {
      this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now() + COLLAB_EMPTY_GRACE_MS));
    }
  }

  private broadcast(frame: Uint8Array, except?: WebSocket): void {
    for (const member of this.members()) {
      if (member.socket !== except) safeSend(member.socket, frame);
    }
  }

  /** Open sockets with what the room knows about each. A socket that is closing is not a member. */
  private members(): { socket: WebSocket; attachment: Attachment }[] {
    const members: { socket: WebSocket; attachment: Attachment }[] = [];
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== OPEN) continue;
      const attachment = attachmentOf(socket);
      if (attachment !== undefined) members.push({ socket, attachment });
    }
    return members;
  }

  /** The document, read from storage the first time it is needed after the object starts. */
  private open(): Y.Doc {
    if (this.doc !== undefined) return this.doc;
    const sql = this.ctx.storage.sql;
    sql.exec(
      'CREATE TABLE IF NOT EXISTS doc_updates (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind INTEGER NOT NULL, data BLOB NOT NULL)',
    );
    const doc = new Y.Doc();
    const snapshot: Uint8Array[] = [];
    const updates: Uint8Array[] = [];
    for (const row of sql.exec<{ kind: number; data: ArrayBuffer }>('SELECT kind, data FROM doc_updates ORDER BY seq')) {
      (row.kind === KIND_SNAPSHOT ? snapshot : updates).push(new Uint8Array(row.data));
    }
    if (snapshot.length > 0) {
      Y.applyUpdate(doc, concat(snapshot));
    }
    for (const update of updates) {
      Y.applyUpdate(doc, update);
    }
    this.logRows = updates.length;
    this.logBytes = updates.reduce((total, update) => total + update.byteLength, 0);
    this.storedBytes = this.logBytes + snapshot.reduce((total, chunk) => total + chunk.byteLength, 0);
    this.doc = doc;
    return doc;
  }

  /** Replaces the stored log with one snapshot of the document, in one transaction. */
  private compact(doc: Y.Doc): void {
    const state = Y.encodeStateAsUpdate(doc);
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec('DELETE FROM doc_updates');
      for (let offset = 0; offset < state.byteLength; offset += SNAPSHOT_CHUNK_BYTES) {
        const chunk = state.subarray(offset, Math.min(offset + SNAPSHOT_CHUNK_BYTES, state.byteLength));
        sql.exec('INSERT INTO doc_updates (kind, data) VALUES (?, ?)', KIND_SNAPSHOT, bufferOf(chunk));
      }
    });
    this.storedBytes = state.byteLength;
    this.logRows = 0;
    this.logBytes = 0;
  }
}

function attachmentOf(socket: WebSocket): Attachment | undefined {
  try {
    const value: unknown = socket.deserializeAttachment();
    return isAttachment(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function decodeHandle(value: string | null): string | undefined {
  if (value === null || value === '') return undefined;
  try {
    const handle = decodeURIComponent(value);
    return handle === '' ? undefined : handle;
  } catch {
    return undefined;
  }
}

function safeSend(socket: WebSocket, frame: Uint8Array): void {
  try {
    socket.send(frame);
  } catch {
    // A socket that cannot be sent to is closing. Its close handler tidies up.
  }
}

/** A copy of the bytes as their own ArrayBuffer, which is what a SQLite BLOB binding takes. */
function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
