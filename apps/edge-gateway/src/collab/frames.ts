import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';

/**
 * The y-websocket messages the collaborative editor speaks, as bytes. The browser client is `y-websocket`, and the
 * self-hosted server reads the same frames in gitvise `apps/api/src/collaboration/collaboration-frames.ts`. The rules
 * here match that file: which frames a reader may send, and how presence is stamped with the verified name.
 */

export const MESSAGE_SYNC = 0;
export const MESSAGE_AWARENESS = 1;
export const MESSAGE_QUERY_AWARENESS = 3;

const SYNC_STEP1 = 0;
const SYNC_STEP2 = 1;
const SYNC_UPDATE = 2;

export type FrameKind = 'sync-step1' | 'sync-write' | 'awareness' | 'query-awareness';

/** Names a frame, or returns undefined for a malformed frame or a message type the room does not take. */
export function classifyFrame(frame: Uint8Array): FrameKind | undefined {
  try {
    const decoder = decoding.createDecoder(frame);
    const type = decoding.readVarUint(decoder);
    if (type === MESSAGE_SYNC) {
      const subtype = decoding.readVarUint(decoder);
      if (subtype === SYNC_STEP1) return 'sync-step1';
      if (subtype === SYNC_STEP2 || subtype === SYNC_UPDATE) return 'sync-write';
      return undefined;
    }
    if (type === MESSAGE_AWARENESS) return 'awareness';
    if (type === MESSAGE_QUERY_AWARENESS) return 'query-awareness';
    return undefined;
  } catch {
    return undefined;
  }
}

export interface SyncFrame {
  /** `step1` carries a state vector. `step2` and `update` carry a document update. */
  readonly kind: 'step1' | 'step2' | 'update';
  readonly payload: Uint8Array;
}

/** Reads a sync frame, or returns undefined when the frame is not one or is cut short. */
export function readSync(frame: Uint8Array): SyncFrame | undefined {
  try {
    const decoder = decoding.createDecoder(frame);
    if (decoding.readVarUint(decoder) !== MESSAGE_SYNC) return undefined;
    const subtype = decoding.readVarUint(decoder);
    const payload = decoding.readVarUint8Array(decoder);
    if (subtype === SYNC_STEP1) return { kind: 'step1', payload };
    if (subtype === SYNC_STEP2) return { kind: 'step2', payload };
    if (subtype === SYNC_UPDATE) return { kind: 'update', payload };
    return undefined;
  } catch {
    return undefined;
  }
}

function syncFrame(subtype: number, payload: Uint8Array): Uint8Array {
  const out = encoding.createEncoder();
  encoding.writeVarUint(out, MESSAGE_SYNC);
  encoding.writeVarUint(out, subtype);
  encoding.writeVarUint8Array(out, payload);
  return encoding.toUint8Array(out);
}

/** "Here is what I have; send what I lack." */
export function syncStep1Frame(stateVector: Uint8Array): Uint8Array {
  return syncFrame(SYNC_STEP1, stateVector);
}

/** The reply to step 1: what the asker lacks. */
export function syncStep2Frame(update: Uint8Array): Uint8Array {
  return syncFrame(SYNC_STEP2, update);
}

/** One edit, sent as it happens. */
export function syncUpdateFrame(update: Uint8Array): Uint8Array {
  return syncFrame(SYNC_UPDATE, update);
}

/** A bare query-awareness message: the type byte only. Whoever receives it publishes their presence again. */
export const QUERY_AWARENESS_FRAME: Uint8Array = Uint8Array.of(MESSAGE_QUERY_AWARENESS);

export interface AwarenessEntry {
  readonly clientId: number;
  readonly clock: number;
  /** The state as JSON text. `null` removes the client. */
  readonly state: string;
}

/** Reads an awareness frame's entries, or returns undefined when the frame is not one or is malformed. */
export function readAwareness(frame: Uint8Array): AwarenessEntry[] | undefined {
  try {
    const outer = decoding.createDecoder(frame);
    if (decoding.readVarUint(outer) !== MESSAGE_AWARENESS) return undefined;
    const update = decoding.createDecoder(decoding.readVarUint8Array(outer));
    const total = decoding.readVarUint(update);
    const entries: AwarenessEntry[] = [];
    for (let index = 0; index < total; index += 1) {
      const clientId = decoding.readVarUint(update);
      const clock = decoding.readVarUint(update);
      const state = decoding.readVarString(update);
      entries.push({ clientId, clock, state });
    }
    return entries;
  } catch {
    return undefined;
  }
}

export function awarenessFrame(entries: readonly AwarenessEntry[]): Uint8Array {
  const body = encoding.createEncoder();
  encoding.writeVarUint(body, entries.length);
  for (const entry of entries) {
    encoding.writeVarUint(body, entry.clientId);
    encoding.writeVarUint(body, entry.clock);
    encoding.writeVarString(body, entry.state);
  }
  const out = encoding.createEncoder();
  encoding.writeVarUint(out, MESSAGE_AWARENESS);
  encoding.writeVarUint8Array(out, encoding.toUint8Array(body));
  return encoding.toUint8Array(out);
}

export type AwarenessRewrite = { status: 'malformed' } | { status: 'empty' } | { status: 'ok'; frame: Uint8Array };

/**
 * Rewrites an awareness frame before it is relayed. Every state shows `handle`, the name the ticket carried, so a
 * client cannot choose the name others see. An entry is kept only when `mayPublish` accepts its client id, so one
 * socket cannot publish another person's cursor.
 */
export function rewriteAwareness(
  frame: Uint8Array,
  options: { handle: string; mayPublish: (clientId: number, clock: number) => boolean },
): AwarenessRewrite {
  const entries = readAwareness(frame);
  if (entries === undefined) return { status: 'malformed' };
  const kept: AwarenessEntry[] = [];
  try {
    for (const entry of entries) {
      // Stamp first: a state that is not JSON makes the whole frame malformed, and nothing is claimed for it.
      const state = stampState(entry.state, options.handle);
      if (options.mayPublish(entry.clientId, entry.clock)) {
        kept.push({ clientId: entry.clientId, clock: entry.clock, state });
      }
    }
  } catch {
    return { status: 'malformed' };
  }
  return kept.length === 0 ? { status: 'empty' } : { status: 'ok', frame: awarenessFrame(kept) };
}

/** A frame that removes each client at the clock given, so peers drop a cursor at once instead of after its timeout. */
export function removeAwarenessFrame(entries: readonly { clientId: number; clock: number }[]): Uint8Array {
  return awarenessFrame(entries.map((entry) => ({ ...entry, state: 'null' })));
}

function stampState(raw: string, handle: string): string {
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null) return 'null';
  if (!isRecord(parsed)) throw new TypeError('awareness state must be an object');
  const user = isRecord(parsed['user']) ? parsed['user'] : {};
  return JSON.stringify({ ...parsed, user: { ...user, name: handle } });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
