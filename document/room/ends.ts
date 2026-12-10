// When what opened a tab has ended (Tab.ends): a browser's sign-in, or an agent's token. From then the tab hears
// nothing more of the room and says nothing more to it (participants.ts sends each message through `say`, and asks
// `over` before it takes one).
//
// - A browser's tab leaves the room and closes with 4401: no final code, so its page tries again, the server refuses a
//   browser that is signed out, and the page says "Sign in". It closes after the work at hand: that may be the
//   room's, telling its tabs.
// - An agent's token may have been renewed (an approval given again: server/identity/grants.ts). The server is asked
//   one time for the token's end now, and what the room has for the tab waits for the answer, in order. A token that
//   lives keeps the tab, with its new end kept with the socket (so a sleep loses nothing, and the next question comes
//   at that end). Else the tab closes as a revoked one's (4403), and never heard a thing: also when the answer fails,
//   for the end it knew has passed and nothing says it was renewed. Its agent connects again, and is checked as any
//   request.
//
// - Before that, each message also asks the Worker's check of the person (Sockets.sending): a tab whose person was
//   removed gets nothing more, and the Worker closes it (worker/objects/room-socket-queue.ts).
//
// What waits here is no record of who is in the document (participants.ts has the one): it lives for one answer.

import * as Result from "effect/Result";
import type { ParticipantsHost, Sockets, Tab, TabSocket } from "./participants.ts";

/** The answer for a browser's tab whose sign-in has ended: it does not live on. */
const GONE = Promise.resolve(false);

export class Ends<S extends TabSocket> {
  /** An agent's tabs past the end they knew, while the server is asked: what the room has for each, and the answer (it lives). */
  private asked = new Map<S, { held: (string | Uint8Array)[]; lives: Promise<boolean> }>();

  constructor(
    private sockets: Sockets<S>,
    private host: Pick<ParticipantsHost, "grantEnds">,
    /** Where a tab leaves the room (the participants). */
    private room: { closed(socket: S): void }
  ) {}

  /** Whether what opened a tab has ended (null: no), and then whether the tab lives on all the same. */
  over(socket: S, tab: Tab): Promise<boolean> | null {
    const past = (ends?: number) => ends != null && Date.now() >= ends;
    // (A renewed end is kept with the socket: the tab at hand may be as old as its join.)
    return past(tab.ends) && past(this.sockets.tabOf(socket)?.ends) ? (this.asked.get(socket)?.lives ?? this.ended(socket, tab)) : null;
  }

  private ended(socket: S, tab: Tab): Promise<boolean> {
    const close = (code: number, reason: string) => {
      this.room.closed(socket);
      Result.try(() => socket.close(code, reason));
    };
    if (!tab.grant || !this.host.grantEnds) {
      queueMicrotask(() => close(4401, "sign-in ended"));
      return GONE;
    }
    const held: (string | Uint8Array)[] = [];
    const lives = this.host
      .grantEnds(tab.person.id, tab.grant)
      .catch(() => null)
      .then((end) => {
        this.asked.delete(socket);
        if (end == null) close(4403, "revoked");
        else {
          Result.try(() => this.sockets.keep(socket, { ...tab, ...this.sockets.tabOf(socket), ends: end }));
          for (const m of held) Result.try(() => socket.send(m));
        }
        return end != null;
      });
    this.asked.set(socket, { held, lives });
    return lives;
  }

  /**
   * A message for a tab, unless what opened it has ended (an agent's waits for the server's answer), or its person may
   * no longer have it (Sockets.sending: the Worker asks the directory again, at most once in 3 s, for a tab that only
   * reads and so never says a thing).
   */
  say(socket: S, tab: Tab | null, m: string | Uint8Array): void {
    if (tab && this.over(socket, tab)) this.asked.get(socket)?.held.push(m);
    else if (!this.sockets.sending || this.sockets.sending(socket)) Result.try(() => socket.send(m));
  }
}
