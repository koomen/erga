// The page's link to its room. The page holds no socket: the shell around it has one, and passes the room's messages
// over a port (client/shell/shell-room.ts). The link opens and closes as that socket comes and goes; the shell alone
// tries again.

import { type FromRoomPort, type LinkEnd, MERGE_FELL_BACK, type ToRoomPort } from "../../contracts/room/socket";

/** What a replica hears from its link. The room's messages come only between `opened` and `closed`. */
export interface LinkEvents {
  /** The shell's socket is in the room, whose history is `epoch`. */
  opened(epoch: string): void;
  message(data: ArrayBuffer): void;
  closed(end: LinkEnd): void;
}

export interface RoomLink {
  /** The start's answer that the shell asked for (the hello and the room's whole state); null if it has none. */
  readonly start: Promise<ArrayBuffer | null>;
  listen(on: LinkEvents): void;
  send(message: Uint8Array): void;
  /** What the browser kept went into the room by a plain merge (MERGE_FELL_BACK). */
  fellBack(): void;
  close(): void;
}

/** The link over `port`. `onComments`: the document's comments changed, which the shell hears on the same socket. */
export function portLink(port: MessagePort, onComments: () => void): RoomLink {
  let gotStart!: (bytes: ArrayBuffer | null) => void;
  const start = new Promise<ArrayBuffer | null>((r) => (gotStart = r));
  const say = (m: FromRoomPort, transfer: Transferable[] = []) => port.postMessage(m, transfer);
  return {
    start,
    listen(on) {
      port.onmessage = ({ data }: MessageEvent<ToRoomPort>) => {
        if (data instanceof ArrayBuffer) {
          // (The room's messages are its state: the start is not waited for.)
          gotStart(null);
          on.message(data);
        } else if (data.type == "start") gotStart(data.bytes);
        else if (data.type == "open") on.opened(data.epoch);
        else if (data.type == "comments") onComments();
        else on.closed(data.end);
      };
    },
    send(message) {
      const { buffer } = message.slice();
      say(buffer, [buffer]);
    },
    fellBack: () => say(MERGE_FELL_BACK),
    close() {
      port.onmessage = null;
      port.close();
    },
  };
}
