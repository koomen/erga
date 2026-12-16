// A doc joined to a room in process, as a tab joins it over its socket: the same sync and awareness messages,
// delivered on the microtask queue (in order, never re-entrantly). For the tests of the room without a browser.

import type { Connection, Participant, Room } from "../../document/room/room";
import * as Y from "yjs";
import * as Effect from "effect/Effect";
import { textIds, type DocSet } from "../../document/model/content";
import {
  Awareness,
  Decoder,
  Encoder,
  MSG_AWARENESS,
  MSG_SYNC,
  docMessage,
  docOfMessage,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  readSyncMessage,
  removeAwarenessStates,
  roomMessage as message,
  writeSyncStep1,
  writeUpdate,
  type AwarenessChange,
} from "../../contracts/room/yjs";

/**
 * A tab's connection to the room, which hears the room's messages as a participant's tabs do. (The room keeps no list
 * of them: participants.ts does, and a test without it takes the room's messages here.)
 */
export function connect(room: Room, by: Participant, send: (m: Uint8Array) => void): Connection {
  const conn = room.connect(by, send)!;
  const next = room.tell;
  let open = true;
  room.tell = (m, except) => {
    next(m, except);
    // (As participants.ts tells its tabs: through the connection, which sends each what that tab may have and holds.)
    if (open && except !== conn) conn.send(m);
  };
  return {
    ...conn,
    close: () => {
      open = false;
      conn.close();
    },
  };
}

/**
 * Joins `set` to the room as a tab of `by`: each of the room's docs (a split set's texts too, each as the room names
 * it). Returns how it leaves.
 */
export function joinLocal(room: Room, set: DocSet, awareness: Awareness, by: Participant = participant("tab")): { leave: () => void } {
  const doc = set.tree;
  const ask = (key: string, d: Y.Doc) =>
    toRoom(
      docMessage(
        key,
        message(MSG_SYNC, (e) => writeSyncStep1(e, d))
      )
    );

  let open = true;
  const conn = connect(room, by, (m) =>
    queueMicrotask(() => {
      if (open) receive(m);
    })
  );
  // (As participants.ts takes a tab's messages, one after another: lazy.ts, take.)
  let taking = Promise.resolve();
  const toRoom = (m: Uint8Array) =>
    void (taking = taking.then(() => (open ? Effect.runPromise(Effect.asVoid(room.texts.take(conn, m))) : undefined)));
  const presence = (clients: number[]) => message(MSG_AWARENESS, (e) => e.writeBytes(encodeAwarenessUpdate(awareness, clients)));
  function receive(m: Uint8Array) {
    const [key, inner] = docOfMessage(m);
    const decoder = new Decoder(inner);
    const type = decoder.readUint();
    if (type == MSG_SYNC) {
      const d = set.doc(key) ?? set.textDoc(key);
      const reply = new Encoder();
      reply.writeUint(MSG_SYNC);
      readSyncMessage(decoder, reply, d, conn);
      if (reply.length > 1) toRoom(docMessage(key, reply.toBytes()));
      // The texts that the tree names, each in a doc of its own (split): asked for, as the tab asks (collab.ts, askMissing).
      if (!key && set.split) for (const id of textIds(set)) if (!set.doc(id)) ask(id, set.textDoc(id));
    } else if (type == MSG_AWARENESS) applyAwarenessUpdate(awareness, decoder.readBytes(), conn);
  }
  const onUpdate = (key: string, update: Uint8Array, origin: unknown) => {
    if (origin !== conn)
      toRoom(
        docMessage(
          key,
          message(MSG_SYNC, (e) => writeUpdate(e, update))
        )
      );
  };
  const onAwareness = ({ added, updated, removed }: AwarenessChange, origin: unknown) => {
    if (origin !== conn) toRoom(presence([...added, ...updated, ...removed]));
  };
  const stop = set.onUpdate(onUpdate);
  awareness.on("update", onAwareness);
  for (const [key, d] of set.all()) ask(key, d);
  if (awareness.getLocalState()) toRoom(presence([doc.clientID]));
  return {
    leave: () => {
      removeAwarenessStates(awareness, [doc.clientID], "leave");
      queueMicrotask(() => {
        open = false;
        conn.close();
      });
      stop();
      awareness.off("update", onAwareness);
    },
  };
}

/** A participant for a test: a user in person who may edit, or one via `via`. */
export const participant = (login: string, via?: string): Participant => ({
  act: via ? { login, via } : { login },
  author: {
    user: login,
    name: via ? `${login}, via ${via}` : login,
    color: "#2f6fec",
    kind: via ? "agent" : "person",
    ...(via ? { via } : {}),
  },
  canEdit: () => true,
});

/**
 * A tab's replica and the room, at once, over `conn` (none: the tab is off the network, and only hears): each has
 * what the other had, doc by doc, the tree first.
 */
export function exchange(room: Room, conn: Connection, set: DocSet): void {
  const down = () => {
    for (const [key, d] of room.doc.all()) {
      const mine = set.doc(key) ?? set.textDoc(key);
      Y.applyUpdate(mine, Y.encodeStateAsUpdate(d, Y.encodeStateVector(mine)), "room");
    }
  };
  down();
  for (const [key, d] of set.all()) {
    const theirs = room.doc.doc(key);
    conn.receive(
      docMessage(
        key,
        message(MSG_SYNC, (e) => writeUpdate(e, Y.encodeStateAsUpdate(d, theirs ? Y.encodeStateVector(theirs) : undefined)))
      )
    );
  }
  down();
}
