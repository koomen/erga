// The phase of a page's live connection (a WebSocket that connects again after a failure): one value, and what each
// event does to it. Pure: the socket's owner does the effects it returns, and clears the backoff's timer each time the
// phase leaves backoff, so a timer that fires in any other phase does nothing. Every live connection uses it. The
// owners: the editor's room (client/shell/shell-room.ts, and the page's replica of it: page-runtime/room/collab.ts), and
// client/live/socket.ts for the viewer's (client/viewer/live.ts), the live lists' (client/common/live-rows.ts) and the
// agent panel's (client/agent/person-agent.ts). Each gives its rules: which close codes are final. It chooses the wait
// before the next try.
//
//   stopped --start--> connecting --opened--> open --ready--> open, ready
//   connecting | open --closed--> backoff --timer--> connecting
//   open, not ready --closed--> backoff, as one more failed try: a server that lets a socket in and closes it at
//                               once is asked again after a longer wait each time, not ten times a second
//                     --closed, a final code--> ended (it never comes back by itself)
//   connecting --closed, never in, after `refuseAfter` failures--> ended, "refused"
//   connecting | open --closed, TRY_LATER--> backoff, as at least LATER_TRIES failures: the server asks to be tried
//                     later (the room couldn't ask the directory whether they may still read: worker/objects/
//                     room-socket-queue.ts), so the next try waits its owner's longest, not 0.1 s; through a long
//                     outage, each tab comes back once in that wait, however often it gets in before it is closed again
//   backoff --out--> ended, "signed-out";  connecting | open --closed, out--> ended, "signed-out"
//   any --stop--> stopped
//
// Signed out (the server answered 401 to this browser: client/live/live.ts), a socket that is open stays: it works
// until it closes. But no new try is made: each one was refused, every few seconds, for as long as the tab was open.

export type SocketPhase =
  | { at: "stopped" }
  | { at: "connecting"; tries: number }
  /**
   * `ready`: the owner's first exchange on this socket is done (the room: its hello, or its first sync; a socket
   * with none is ready as it opens). `tries`: the failures before this socket, until then.
   */
  | { at: "open"; ready: boolean; tries: number }
  | { at: "backoff"; tries: number }
  | { at: "ended"; why: string };

export type PhaseEvent =
  | { type: "start" }
  | { type: "opened" }
  | { type: "ready" }
  /** The socket closed. `known`: the owner was in once (else a refusal looks the same as a failure). `out`: this browser is signed out. */
  | { type: "closed"; code?: number; known?: boolean; out?: boolean }
  /** This browser is signed out. */
  | { type: "out" }
  | { type: "timer" }
  | { type: "stop" };

export type PhaseEffect =
  | { do: "connect" }
  | { do: "up" }
  /** The connection is lost for now. `open`: it was open (not only on its way). */
  | { do: "down"; open: boolean }
  /** Connect again after the owner's wait for try number `tries` (from 0). */
  | { do: "retry"; tries: number }
  /** It ended for good, and why: a final close code's reason, "refused", or "signed-out" (SIGNED_OUT). */
  | { do: "end"; why: string; open: boolean }
  /** Close the socket, if there is one. */
  | { do: "shut" };

export interface PhaseRules {
  /** The close codes that end the connection, each with its reason. */
  readonly final?: Readonly<Record<number, string>>;
  /** A socket that was never in ends as "refused" on the failure after this many. */
  readonly refuseAfter?: number;
}

/** The close code of a server that asks to be tried later (WebSocket's "Try Again Later"): a wait of at least LATER_TRIES. */
export const TRY_LATER = 1013;
/** Failures that the owners' waits reach their longest at (0.1 s or 0.5 s, doubling: 2.5 s and 10 s). */
export const LATER_TRIES = 5;

/** Why a connection ended when this browser is signed out: its owner says nothing (the page says "Sign in": client/live/live.ts). */
export const SIGNED_OUT = "signed-out";

export type SocketStep = (p: SocketPhase, e: PhaseEvent) => { phase: SocketPhase; effects: PhaseEffect[] };

export const socketStep =
  (rules: PhaseRules = {}): SocketStep =>
  (p, e) => {
    const same = { phase: p, effects: [] };
    const open = p.at == "open";
    switch (e.type) {
      case "start":
        return p.at == "stopped" ? { phase: { at: "connecting", tries: 0 }, effects: [{ do: "connect" }] } : same;
      case "opened":
        return p.at == "connecting" ? { phase: { at: "open", ready: false, tries: p.tries }, effects: [{ do: "up" }] } : same;
      case "ready":
        return open ? { phase: { at: "open", ready: true, tries: 0 }, effects: [] } : same;
      case "timer":
        return p.at == "backoff" ? { phase: { at: "connecting", tries: p.tries }, effects: [{ do: "connect" }] } : same;
      case "stop":
        return p.at == "stopped" ? same : { phase: { at: "stopped" }, effects: [{ do: "shut" }] };
      case "out":
        return p.at == "backoff"
          ? { phase: { at: "ended", why: SIGNED_OUT }, effects: [{ do: "end", why: SIGNED_OUT, open: false }] }
          : same;
      case "closed": {
        if (p.at != "connecting" && p.at != "open") return same;
        const why = e.code == null ? undefined : rules.final?.[e.code];
        if (why) return { phase: { at: "ended", why }, effects: [{ do: "end", why, open }] };
        if (e.out) return { phase: { at: "ended", why: SIGNED_OUT }, effects: [{ do: "end", why: SIGNED_OUT, open }] };
        const tries = e.code == TRY_LATER ? Math.max(p.tries, LATER_TRIES) : p.tries;
        if (rules.refuseAfter != null && !open && !e.known && tries >= rules.refuseAfter)
          return { phase: { at: "ended", why: "refused" }, effects: [{ do: "end", why: "refused", open }] };
        return {
          phase: { at: "backoff", tries: tries + 1 },
          effects: [
            { do: "down", open },
            { do: "retry", tries },
          ],
        };
      }
    }
  };
