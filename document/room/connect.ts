// A tab's socket in the room (room.ts, `connect`): the hello it gets as it joins, and each message it sends. Its sync
// messages go to the room (`sync`), which takes its update as its participant's; its presence is held to who it is.

import type * as Y from "yjs";
import type { DocSet } from "../model/content.ts";
import {
  Encoder,
  Decoder,
  type Awareness,
  writeSyncStep1,
  SYNC_STEP1,
  SYNC_STEP2,
  MSG_AWARENESS,
  MSG_QUERY_AWARENESS,
  MSG_SYNC,
  docMessage,
  docOfMessage,
  applyAwarenessUpdate,
  removeAwarenessStates,
  mapAwarenessUpdate,
} from "../../contracts/room/yjs.ts";
import type { Author } from "../../shared/author.ts";
import { awarenessMessage, named, storedMessage } from "./messages.ts";
import type { Connection, Participant } from "./room.ts";

/** What a tab's socket needs of the room. */
export interface TabRoom {
  readonly epoch: string;
  readonly docs: DocSet;
  readonly awareness: Awareness;
  /** What the files hold of each doc's history, by its key (room.ts, `filed`). */
  readonly filed: Map<string, Map<number, number>>;
  log(line: string): void;
  /** Reads a tab's sync message into one of the room's docs, as its participant's; the answer goes in `reply`. */
  sync(conn: Connection, doc: Y.Doc, decoder: Decoder, reply: Encoder): void;
  /** A message of the room as a tab that may only read gets it: without what is for editors only; null for none (room.ts). */
  forReaders(message: Uint8Array): Uint8Array | null;
}

/** Sync step 2 with an empty update (no structs, no deletions): an answer that gives nothing. */
const emptyAnswer = (() => {
  const e = new Encoder();
  e.writeUint(MSG_SYNC);
  e.writeUint(SYNC_STEP2);
  e.writeBytes(new Uint8Array([0, 0]));
  return e.toBytes();
})();

/** Sync step 1 with an empty state vector: a request for all that the tab holds of a doc. */
const askAll = (() => {
  const e = new Encoder();
  e.writeUint(MSG_SYNC);
  e.writeUint(SYNC_STEP1);
  e.writeBytes(new Uint8Array([0]));
  return e.toBytes();
})();

/**
 * A participant's tab joins: `send` carries the room's messages to it. A tab that already holds a history names its
 * epoch; if it isn't this room's, it's refused (null) rather than merged. A read-only one (someone who may only view
 * the document) gets everything but the files for editors only (document/model/editors-only.ts), and its own edits are
 * dropped; its caret still shows. Each edit that the connection sends is its participant's, and so are its name tag and
 * its presence.
 */
export function connectTab(
  room: TabRoom,
  participant: Participant,
  send: (message: Uint8Array) => void,
  opts: { epoch?: string | null; readOnly?: boolean }
): Connection | null {
  if (opts.epoch && opts.epoch != room.epoch) return null;
  /** The presence that the tab brought: its Yjs clients. */
  const clients = new Set<number>();
  // Each message of the room's content, as this tab may have it now.
  const out = (message: Uint8Array) => {
    const shown = opts.readOnly || !participant.canEdit() ? room.forReaders(message) : message;
    if (shown) send(shown);
  };
  // The tree's state vector: the tab answers with what the room lacks. (A text's doc: once the tab asks for it.)
  const ask = (doc: Y.Doc) => {
    const e = new Encoder();
    e.writeUint(MSG_SYNC);
    writeSyncStep1(e, doc);
    return e.toBytes();
  };
  send(ask(room.docs.tree));
  const present = [...room.awareness.getStates().keys()];
  if (present.length) out(awarenessMessage(room.awareness, present));
  // All that the files hold: a participant that was away catches up.
  for (const [key, filed] of room.filed) if (filed.size) out(docMessage(key, storedMessage(filed)));
  const conn: Connection = {
    readOnly: !!opts.readOnly,
    send: out,
    receive: (message, read) => {
      try {
        const [key, inner] = docOfMessage(message);
        const decoder = new Decoder(inner);
        const type = decoder.readUint();
        if (key && (type != MSG_SYNC || !room.docs.split)) throw new Error("A doc message that is not a split text's sync");
        if (type == MSG_SYNC) {
          const update = decoder.peekUint() != SYNC_STEP1;
          // Read-only or revoked: only its request for what it's missing (step 1); its updates are dropped.
          if (update && (opts.readOnly || !participant.canEdit())) return true;
          // A text's doc the room doesn't hold: made by the tab's update (a new file's text, which may come before
          // the tree's entry for it); a request for one has no answer.
          const doc = read ?? room.docs.doc(key) ?? (update ? room.docs.textDoc(key) : null);
          // (A request for a text the room lacks, from a tab that made it while away (a bridge's mount): asked back for
          // all of it.)
          if (!doc) {
            if (key && !opts.readOnly && participant.canEdit()) send(docMessage(key, askAll));
            return true;
          }
          // A tab that asks for a text's doc is asked back for what it holds of it, first, as for the tree in the
          // hello: the tab holds its own edits back until it has the room's answer (page-runtime/room/collab.ts).
          // A reader's request for a text it may not read has an empty answer: its tab is synced once each doc it
          // asked for answered (collab.ts, asking), and it learns nothing of the text.
          if (key && !update && !room.forReaders(message) && (opts.readOnly || !participant.canEdit())) {
            send(docMessage(key, emptyAnswer));
            return true;
          }
          if (key && !update) out(docMessage(key, ask(doc)));
          const reply = new Encoder();
          reply.writeUint(MSG_SYNC);
          room.sync(conn, doc, decoder, reply);
          if (reply.length > 1) out(docMessage(key, reply.toBytes()));
        } else if (type == MSG_AWARENESS) {
          // Its presence says who it is as the room knows them, never as the tab says; and it speaks for its own
          // tabs only: not for a client that shows someone else.
          const { user, kind } = participant.author;
          const mine = mapAwarenessUpdate(decoder.readBytes(), (client, state) => {
            const shown = clients.has(client) ? undefined : (room.awareness.states.get(client)?.user as Author | undefined);
            if (shown && (shown.user != user || shown.kind != kind)) return undefined;
            if (state) clients.add(client);
            return named(state, participant.author);
          });
          applyAwarenessUpdate(room.awareness, mine, conn);
        } else if (type == MSG_QUERY_AWARENESS) {
          out(awarenessMessage(room.awareness, [...room.awareness.getStates().keys()]));
        }
        return true;
      } catch (e) {
        room.log(`  dropped a malformed message: ${(e as Error).message}`);
        return false;
      }
    },
    close: () => removeAwarenessStates(room.awareness, [...clients], null),
  };
  return conn;
}
