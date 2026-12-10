// The room's messages on the wire (contracts/room/yjs.ts), as document/room/room.ts and participants.ts make them.

import {
  Encoder,
  Decoder,
  type Awareness,
  writeUpdate,
  MSG_AWARENESS,
  MSG_STORED,
  MSG_SYNC,
  writeVector,
  encodeAwarenessUpdate,
  mapAwarenessUpdate,
} from "../../contracts/room/yjs.ts";
import type { Author } from "../../shared/author.ts";

/** Whether a room message is presence only (awareness): it changes nothing in the document. */
export const isAwareness = (message: Uint8Array) => message.length > 0 && message[0] == MSG_AWARENESS;

/** A tab's presence, with `author` as the user that it shows: one that shows nobody (no user: a tab not yet in the page) stays so. */
export const named = (state: Record<string, unknown> | null, author: Author) => (state?.user == null ? state : { ...state, user: author });

/**
 * A tab's presence message with `author` as who it is: what the other tabs get of it while the document is closed
 * (with no room, it goes from tab to tab). Null if it doesn't read as presence.
 */
export function presenceAs(
  message: Uint8Array,
  author: Author,
  allow?: (client: number, state: Record<string, unknown> | null) => boolean
): Uint8Array | null {
  try {
    const said = new Decoder(message.subarray(1)).readBytes();
    return presenceMessage(
      mapAwarenessUpdate(said, (client, state) => {
        if (allow && !allow(client, state)) return undefined;
        return named(state, author);
      })
    );
  } catch {
    return null;
  }
}

export function syncUpdate(update: Uint8Array): Uint8Array {
  const e = new Encoder();
  e.writeUint(MSG_SYNC);
  writeUpdate(e, update);
  return e.toBytes();
}

export function storedMessage(vector: Map<number, number>): Uint8Array {
  const e = new Encoder();
  e.writeUint(MSG_STORED);
  writeVector(e, vector);
  return e.toBytes();
}

export function presenceMessage(update: Uint8Array): Uint8Array {
  const e = new Encoder();
  e.writeUint(MSG_AWARENESS);
  e.writeBytes(update);
  return e.toBytes();
}

export const awarenessMessage = (awareness: Awareness, clients: number[]) => presenceMessage(encodeAwarenessUpdate(awareness, clients));
