// How a tab starts on its document, and what it says on its socket besides
// the room's Yjs messages and the person's events: shared by the host
// (document/api/host.ts, document/room/participants.ts) and the browser (page-runtime/room/collab.ts).
//
// A tab starts with one request on the connection it has already (GET
// /d/<id>/api/start: its hello and the room's whole state in parts, encodeStart below), and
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
 * GET /api/start's answer: the hello (JSON), an empty part, the room's state as parts (Yjs updates, together the whole
 * state), and an empty part that ends it. Each is a length and its bytes.
 * Trap: the empty part after the hello is there for a reader of the one-state answer before it (a bridge that has not
 * updated itself yet). It reads an empty state and fails its start, and tries again later. Without it, it would take
 * the first page for the whole state, and reconcile its folder with a document that lacks most of its files.
 */
export function encodeStart(hello: unknown, state: Uint8Array): Uint8Array {
  const e = new Encoder();
  for (const bytes of startParts(hello, [state])) e.writeRaw(bytes);
  return e.toBytes();
}

/** The answer of encodeStart, in its parts, each written when it is asked for (a room's `statePages`). */
export function* startParts(hello: unknown, parts: Iterable<Uint8Array>): Generator<Uint8Array> {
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
  yield new Uint8Array([0]);
}

/** Reads encodeStart's answer: the hello and the state's parts (applyStart). A cut answer throws. */
export function decodeStart<H>(bytes: Uint8Array): { hello: H; parts: Uint8Array[] } {
  const d = new Decoder(bytes);
  const hello = JSON.parse(d.readString()) as H;
  if (d.readBytes().length) throw new Error("Not a start answer of this version");
  const parts: Uint8Array[] = [];
  for (let part = d.readBytes(); part.length; part = d.readBytes()) parts.push(part);
  if (!d.done()) throw new Error("A start answer with bytes after its end");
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

/** A state of this size or less goes in one part. */
export const STATE_PAGE = 1 << 20;

/**
 * The doc's whole state (Y.encodeStateAsUpdate) as Yjs updates of about `budget` bytes each, each made when it is
 * asked for: one who reads them holds one at a time, never the whole state in one buffer (a document's object has
 * 128 MB, and a large document's state is tens of MB). Edits between two pages are no matter: each page is the doc's
 * structs of its clock ranges as they are then, a struct cut in two later is written from its new start, and what
 * the pages miss of the edits since the first, the reader's sync step 1 asks for (as after any start).
 * The structs come by client and clock, as Yjs writes them (higher client ids first); then the delete set and anything
 * the doc holds pending. Trap: the delete set is needed. A struct that an undo history keeps (the room's participants
 * have one: participants.ts) keeps its text when it is deleted, and only the delete set says it was.
 */
export function* statePages(doc: Y.Doc, budget = STATE_PAGE): Generator<Uint8Array> {
  const store = doc.store;
  const ends = [...store.clients.keys()].sort((a, b) => b - a).map((client) => [client, Y.getState(store, client)] as const);
  let k = 0,
    clock = 0;
  while (k < ends.length) {
    const e = new Encoder();
    let size = 0,
      segments = 0;
    const body = new Encoder();
    while (k < ends.length && size < budget) {
      const [client, end] = ends[k];
      const structs = store.clients.get(client)!;
      const enc = new Y.UpdateEncoderV1();
      const from = clock;
      let n = 0;
      for (let i = Y.findIndexSS(structs, clock); i < structs.length && clock < end && size < budget; i++) {
        const s = structs[i],
          was = clock;
        s.write(enc, clock - s.id.clock);
        clock = s.id.clock + s.length;
        size += 8 + clock - was;
        n++;
      }
      if (n) {
        segments++;
        body.writeUint(n);
        body.writeUint(client);
        body.writeUint(from);
        body.writeRaw(enc.toUint8Array());
      }
      if (clock >= end) {
        k++;
        clock = 0;
      }
    }
    e.writeUint(segments);
    e.writeRaw(body.toBytes());
    e.writeUint(0);
    yield e.toBytes();
  }
  // No struct (the reader's state vector is the doc's): the delete set, in its ranges, and what the doc holds pending.
  yield Y.encodeStateAsUpdate(doc, Y.encodeStateVector(doc));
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
