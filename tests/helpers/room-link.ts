// A page's link (page-runtime/room/room-link.ts) to a real room, for a real Collab in a test: what the shell and the
// server do between them, without either. Each message goes its way in a task of its own.

import type { LinkEnd } from "../../contracts/room/socket";
import type { Connection, Room } from "../../document/room/room";
import type { LinkEvents, RoomLink } from "../../page-runtime/room/room-link";
import { connect, participant } from "./join-local";

export class TestLink implements RoomLink {
  /** Each message that the page sent, and each that it heard. */
  readonly sent: Uint8Array[] = [];
  readonly heard: Uint8Array[] = [];
  /** False: nothing that the page sends arrives, and nothing says so. */
  carries = true;
  private on!: LinkEvents;
  private conn: Connection | null = null;
  private left = false;
  constructor(
    readonly start: Promise<ArrayBuffer | null>,
    private readonly by = participant("ada")
  ) {}
  /** The shell's socket is in `room`. */
  up(room: Room): void {
    this.on.opened(room.epoch);
    if (this.left) return;
    const conn = (this.conn = connect(room, this.by, (m) => {
      queueMicrotask(() => this.conn == conn && this.hear(m));
    }));
  }
  /** A message of the room's reaches the page. */
  hear(m: Uint8Array): void {
    this.heard.push(m);
    this.on.message(m.slice().buffer as ArrayBuffer);
  }
  down(end: LinkEnd = "again"): void {
    this.cut();
    this.on.closed(end);
  }
  listen(on: LinkEvents): void {
    this.on = on;
  }
  send(m: Uint8Array): void {
    this.sent.push(m);
    if (this.carries) queueMicrotask(() => this.conn?.receive(m));
  }
  fellBack(): void {}
  close(): void {
    this.left = true;
    this.cut();
  }
  private cut(): void {
    this.conn?.close();
    this.conn = null;
  }
}
