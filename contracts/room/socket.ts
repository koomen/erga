// How a tab starts on its document, and what it says on its socket besides
// the room's Yjs messages and the person's events: shared by the host
// (document/api/host.ts, document/room/participants.ts) and the browser (page-runtime/room/collab.ts).
//
// A tab starts with one request on the connection it has already (GET
// /d/<id>/api/start: its hello and the room's state, or as much as one answer holds, and POST
// /api/start for the rest: encodeStart below), and
// opens its socket (/d/<id>/api/room?events=1) at the same time; a new
// socket costs a connection of its own, so the editor doesn't wait for it.
// Once the state is in, the tab asks the socket for what changed since
// (sync step 1), and edits made meanwhile go over it as soon as it's open.

import * as Y from "yjs";
import { Encoder, Decoder } from "./yjs.ts";

/** A text frame a tab sends to see that its idle socket is alive; the host answers PONG (the Durable Object without waking: setWebSocketAutoResponse). */
export const PING = "ping",
  PONG = "pong";
/**
 * A text frame a page's tab sends once, when what it kept off the network went into a new history by a plain merge
 * because the merge threw (page-runtime/room/collab.ts, adopted). The room counts it, by the document only.
 */
export const MERGE_FELL_BACK = "merge-fell-back";

/** What a page says once its document's socket closed with 4404: the document was deleted, and it never comes back. */
export const DELETED_NOTE = "This document was deleted.";

/**
 * An answer of /api/start: the hello (JSON; a later answer's: only the room's epoch), an empty part, some of the room's state as parts
 * (Yjs updates), an empty part, and `next`: the state vector to ask with for the rest (POST /api/start, `nextStart`),
 * empty when the answer holds the rest. Each is a length and its bytes.
 * Trap: the empty part after the hello is there for a reader of the one-state answer before it (a bridge that has not
 * updated itself yet). It reads an empty state and fails its start, and tries again later. Without it, it would take
 * the first page for the whole state, and reconcile its folder with a document that lacks most of its files. (A reader
 * of the answer in pages before this one fails at `next`, which every answer has, as "bytes after its end".)
 */
export function encodeStart(hello: unknown, ...states: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const e = new Encoder();
  for (const bytes of startParts(hello, states)) e.writeRaw(bytes);
  return e.toBytes();
}

/** An answer of /api/start, in its parts, each written when it is asked for; `next` once they are out. */
export function* startParts(
  hello: unknown,
  parts: Iterable<Uint8Array>,
  next: () => Uint8Array = () => new Uint8Array()
): Generator<Uint8Array> {
  const e = new Encoder();
  e.writeString(JSON.stringify(hello));
  e.writeUint(0);
  yield e.toBytes();
  for (const part of parts) {
    if (!part.length) continue;
    const p = new Encoder();
    p.writeBytes(part);
    yield p.toBytes();
  }
  const end = new Encoder();
  end.writeUint(0);
  end.writeBytes(next());
  yield end.toBytes();
}

/** Reads an answer of /api/start: the hello, the state's parts (applyStart), and the state vector to ask on with (null: none). A cut answer throws. */
export function decodeStart<H>(bytes: Uint8Array): { hello: H; parts: Uint8Array[]; next: Uint8Array | null } {
  const d = new Decoder(bytes);
  const hello = JSON.parse(d.readString()) as H;
  if (d.readBytes().length) throw new Error("Not a start answer of this version");
  const parts: Uint8Array[] = [];
  for (let part = d.readBytes(); part.length; part = d.readBytes()) parts.push(part);
  const next = d.readBytes();
  if (!d.done()) throw new Error("A start answer with bytes after its end");
  return { hello, parts, next: next.length ? next : null };
}

/**
 * The whole start: the first answer, and the rest that `more` asks for with each answer's `next` (POST /api/start),
 * until an answer holds the rest. Each answer holds what the reader lacks as of then (`nextStart`), so the parts
 * together are the room's state as of the last one. An answer of another history (the room started a new epoch between
 * two) throws: its parts would mix two documents.
 */
export async function wholeStart<H extends { epoch?: string }>(
  first: Uint8Array,
  more: (next: Uint8Array) => Promise<Uint8Array>
): Promise<{ hello: H; parts: Uint8Array[] }> {
  const { hello, parts, next } = decodeStart<H>(first);
  for (let at = next; at; ) {
    const got = decodeStart<{ epoch?: string }>(await more(at));
    if (got.hello.epoch !== hello.epoch) throw new Error("The room's history changed during the start");
    parts.push(...got.parts);
    at = got.next;
  }
  return { hello, parts };
}

/**
 * Applies a start's parts to `doc`, in one transaction. Not merged first: Y.mergeUpdates would put its code in the
 * editor's scripts before it takes typing (tests/e2e/shell/release.e2e.ts holds their size).
 */
export function applyStart(doc: Y.Doc, parts: readonly Uint8Array[], origin?: unknown): void {
  doc.transact(() => {
    for (const part of parts) Y.applyUpdate(doc, part, origin);
  }, origin);
}

/** A part of an answer of /api/start: about this many bytes of state. */
export const STATE_PAGE = 1 << 20;
/**
 * About the most state one answer of /api/start holds: one page. An agent's view of a page takes an answer of at
 * most 8 MiB (worker/render.ts, MAX_ANSWER), and holds each answer several times over (bytes, base64, the message)
 * in the document's object while it hands it to the page; a large document's object is already near its 128 MB, so
 * an answer of 4 MB ran it out.
 */
export const START_ANSWER = STATE_PAGE;

/** About the bytes of `s` in an update from `offset`, before it is written: a text's in UTF-8, any other's few. */
function bytesOf(s: Y.Item | Y.GC | Y.Skip, offset: number): number {
  const str = s instanceof Y.Item && s.content instanceof Y.ContentString ? s.content.str : null;
  if (str == null) return 8 + s.length - offset;
  let n = 8;
  for (let i = offset; i < str.length; i++) {
    const c = str.charCodeAt(i);
    n += c < 0x80 ? 1 : c < 0x800 || (c >= 0xd800 && c < 0xe000) ? 2 : 3;
  }
  return n;
}

/** The bytes an update's encoder holds so far. */
const written = (enc: Y.UpdateEncoderV1) => enc.restEncoder.cpos + enc.restEncoder.bufs.reduce((n, b) => n + b.length, 0);

/**
 * One answer's worth of what a reader that holds `have` (a Yjs state vector: empty for the first) lacks of the doc:
 * its parts, each a Yjs update of about `page` bytes made when it is asked for (a document's object has 128 MB, and a
 * large document's state is tens of MB), and `next`: the state vector to ask with for the rest, once the parts are out.
 * Each struct is counted as it is written; one goes in an answer before it only when the answer has room for it as
 * reckoned beforehand (a text's bytes; a struct of another kind, its few), so an answer may go past `answer` by one
 * short struct. When what the reader lacks fits in `answer` at most, it is one update of the doc against `have` (Y.encodeStateAsUpdate): its
 * structs, the delete set and what the doc holds pending; and `next` is empty. Edits between two answers are no
 * matter: each answer is reckoned from the reader's state vector of then.
 * The structs come by client and clock, as Yjs writes them (higher client ids first).
 * Trap: the last answer's delete set is needed. A struct that an undo history keeps (the room's participants have one:
 * participants.ts) keeps its text when it is deleted, and only the delete set says it was.
 */
export function nextStart(
  doc: Y.Doc,
  have: Uint8Array,
  answer = START_ANSWER,
  page = STATE_PAGE
): { parts: Iterable<Uint8Array>; next: () => Uint8Array } {
  const store = doc.store;
  const sv = have.length ? Y.decodeStateVector(have) : new Map<number, number>();
  const ends = [...store.clients.keys()]
    .sort((a, b) => b - a)
    .map((client) => [client, Y.getState(store, client)] as const)
    .filter(([client, end]) => (sv.get(client) ?? 0) < end);
  // At most: a clock is a UTF-16 unit of text, 3 bytes at most in UTF-8, and a struct's own bytes (its ids, a map's
  // key, a short value: a path, a digest) are fewer than 128.
  const most = ends.reduce((n, [client, end]) => {
    const structs = store.clients.get(client)!,
      from = sv.get(client) ?? 0;
    return n + 3 * (end - from) + 128 * (structs.length - Y.findIndexSS(structs, from));
  }, 0);
  if (most <= answer) return { parts: [Y.encodeStateAsUpdate(doc, have.length ? have : undefined)], next: () => new Uint8Array() };
  return {
    parts: (function* () {
      let k = 0,
        size = 0,
        full = false;
      while (k < ends.length && !full) {
        const body = new Encoder();
        let part = 0,
          segments = 0;
        while (k < ends.length && part < page && !full) {
          const [client, end] = ends[k];
          const structs = store.clients.get(client)!;
          const enc = new Y.UpdateEncoderV1();
          const from = sv.get(client) ?? 0;
          let clock = from,
            n = 0;
          for (let i = Y.findIndexSS(structs, clock); i < structs.length && clock < end && part < page; i++) {
            const s = structs[i],
              offset = clock - s.id.clock,
              bytes = bytesOf(s, offset);
            // The answer stops before a struct it has no room for (a struct alone, a file's text, fits in any answer).
            if (size + part + bytes > answer && size + part > 0) {
              full = true;
              break;
            }
            const before = written(enc);
            s.write(enc, offset);
            clock = s.id.clock + s.length;
            part += 8 + written(enc) - before;
            n++;
          }
          if (n) {
            segments++;
            body.writeUint(n);
            body.writeUint(client);
            body.writeUint(from);
            body.writeRaw(enc.toUint8Array());
            sv.set(client, clock);
          }
          if (clock >= end) k++;
        }
        size += part;
        if (!segments) break;
        const e = new Encoder();
        e.writeUint(segments);
        e.writeRaw(body.toBytes());
        // No delete set: the last answer has it.
        e.writeUint(0);
        yield e.toBytes();
      }
    })(),
    next: () => {
      const e = new Encoder();
      e.writeUint(sv.size);
      for (const [client, clock] of sv) {
        e.writeUint(client);
        e.writeUint(clock);
      }
      return e.toBytes();
    },
  };
}

/**
 * A file on its way (a write that waits for its bytes: document/api/waits.ts), as an open tab hears it: its size, whose it
 * is (`via`: how they act, when through an agent: shared/attribution.ts), until when it waits (ms), and the bytes that
 * came (none yet: no `got`).
 */
export interface Pending {
  size: number;
  login: string;
  name: string;
  via?: string;
  until: number;
  got?: number;
}
/** What every open tab hears as the waits change: the files on their way, by path. */
export interface UploadsMessage {
  type: "uploads";
  files: Record<string, Pending>;
}
