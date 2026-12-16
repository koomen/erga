// A tab's socket in the room (room.ts, `connect`): the hello it gets as it joins, and each message it sends. Its sync
// messages go to the room (`sync`), which takes its update as its participant's; its presence is held to who it is.

import type * as Y from "yjs";
import {
  Encoder,
  Decoder,
  type Awareness,
  writeSyncStep1,
  SYNC_STEP1,
  MSG_AWARENESS,
  MSG_QUERY_AWARENESS,
  MSG_SYNC,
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
  readonly doc: Y.Doc;
  readonly awareness: Awareness;
  /** What the files hold of the history (room.ts, `filed`). */
  readonly filed: Map<number, number>;
  log(line: string): void;
  /** Reads a tab's sync message into the room's doc, as its participant's; the answer goes in `reply`. */
  sync(conn: Connection, decoder: Decoder, reply: Encoder): void;
  /** A message of the room as a tab that may only read gets it: without what is for editors only (room.ts). */
  forReaders(message: Uint8Array): Uint8Array;
}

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
  const out = (message: Uint8Array) => send(opts.readOnly || !participant.canEdit() ? room.forReaders(message) : message);
  const hello = new Encoder();
  hello.writeUint(MSG_SYNC);
  writeSyncStep1(hello, room.doc);
  send(hello.toBytes());
  const present = [...room.awareness.getStates().keys()];
  if (present.length) out(awarenessMessage(room.awareness, present));
  // All that the files hold: a participant that was away catches up.
  if (room.filed.size) send(storedMessage(room.filed));
  const conn: Connection = {
    readOnly: !!opts.readOnly,
    send: out,
    receive: (message) => {
      try {
        const decoder = new Decoder(message);
        const type = decoder.readUint();
        if (type == MSG_SYNC) {
          const update = decoder.peekUint() != SYNC_STEP1;
          // Read-only or revoked: only its request for what it's missing (step 1); its updates are dropped.
          if (update && (opts.readOnly || !participant.canEdit())) return true;
          const reply = new Encoder();
          reply.writeUint(MSG_SYNC);
          room.sync(conn, decoder, reply);
          if (reply.length > 1) out(reply.toBytes());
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
