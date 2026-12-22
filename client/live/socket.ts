// A page's live socket and its owner: a WebSocket to this server that connects again after a failure. The phase is
// shared/socket-phase.ts's; this keeps it and does what it asks: connect, wait before the next try (backoff), close,
// and tell live.ts (client.ts: the corner's "Reconnecting…") that the connection is up, down or gone. The viewer
// (client/viewer/live.ts), the live lists (client/common/live-rows.ts) and the agent panel
// (client/agent/person-agent.ts) each give it an address and what to do with what comes.

import { noteMessage } from "../../shared/browser/stalls";
import { asUser } from "../common/tools";
import { PING, PONG } from "../../contracts/room/socket";
import { SIGNED_OUT, socketStep, type PhaseEvent, type PhaseRules, type SocketPhase } from "../../shared/socket-phase";
import { signingIn } from "./sign-in";
import { backoff, live } from "./client";

/** How often an idle socket sends PING (ms): below AWS ALB's 25 s idle timeout so idle sockets stay open. */
export const LIVE_SOCKET_PING_MS = 15_000;

export interface LiveSocket {
  /** Its name for live.ts. */
  name: string;
  /** Its address on this host (local development's ?user= goes on it). */
  path: string;
  /** Which close codes end it for good (none without). */
  rules?: PhaseRules;
  /** The server answers a ping: an idle socket is pinged, and closed if it stays silent. */
  ping?: boolean;
  /** It opened, the first time and each time it comes back. */
  up?(ws: WebSocket): void;
  /** A message came (never a ping's answer). */
  message(e: MessageEvent): void;
  /** It ended for good (`why`: its rules' reason): what the corner says. */
  ended?(why: string): string;
}

/** A live socket, stopped: `start` connects it, and it stays connected until `stop`. */
export function liveSocket(o: LiveSocket): { start(): void; stop(): void; send(data: string): boolean } {
  const step = socketStep(o.rules);
  let phase: SocketPhase = { at: "stopped" },
    socket: WebSocket | null = null,
    retry: ReturnType<typeof setTimeout> | undefined,
    // This browser is signed out (live.ts): no new try. And when this socket last asked why it didn't open.
    out = false,
    asked = 0,
    hears = false;
  /** An event of the socket's: its new phase, and what that asks for. */
  function go(e: PhaseEvent): void {
    const next = step(phase, e);
    phase = next.phase;
    if (phase.at != "backoff") clearTimeout(retry);
    for (const f of next.effects) {
      if (f.do == "connect") connect();
      else if (f.do == "retry") retry = setTimeout(() => go({ type: "timer" }), backoff(f.tries));
      else if (f.do == "up") {
        if (socket) o.up?.(socket);
        live((l) => l.connection(o.name, "up"));
      } else if (f.do == "down") live((l) => l.connection(o.name, "down"));
      else if (f.do == "end")
        live((l) => (f.why == SIGNED_OUT ? l.connection(o.name, null) : l.connection(o.name, "gone", o.ended?.(f.why))));
      else if (f.do == "shut") {
        const ws = socket;
        socket = null;
        ws?.close();
        live((l) => l.connection(o.name, null));
      }
    }
  }
  function connect() {
    const ws = new WebSocket(`${location.protocol == "https:" ? "wss" : "ws"}://${location.host}${asUser(o.path)}`);
    socket = ws;
    let heard = Date.now(),
      opened = false;
    // An idle socket can die without a close (or hit AWS ALB's 25 s idle timeout): ping every 15 s, and close if silent > 75 s.
    const ping = o.ping
      ? setInterval(() => {
          if (ws.readyState != WebSocket.OPEN) return;
          if (Date.now() - heard > 75_000) return ws.close();
          ws.send(PING);
        }, LIVE_SOCKET_PING_MS)
      : undefined;
    ws.onopen = () => {
      opened = true;
      // Prime workerd hibernatable WebSockets with a client frame so server-initiated close codes (4403/4404) flush.
      if (o.ping && ws.readyState == WebSocket.OPEN) ws.send(PING);
      // (It has no first exchange to wait for: ready as it opens, shared/socket-phase.ts.)
      if (socket == ws) {
        go({ type: "opened" });
        go({ type: "ready" });
      }
    };
    ws.onmessage = (e) => {
      heard = Date.now();
      if (e.data != PONG) noteMessage(o.name, e.data), o.message(e);
    };
    ws.onclose = (e) => {
      clearInterval(ping);
      if (socket != ws) return;
      socket = null;
      // An unopened socket hides its status. Ask for a 401 once a minute. Without Upgrade, a viewer room URL
      // takes AWS's page rule and starts a competing sign-in. /api/news checks the same session first.
      if (!opened && !out && navigator.onLine && Date.now() - asked > 60_000 && !signingIn()) {
        asked = Date.now();
        void fetch(asUser(o.path.startsWith("/api/") ? o.path : "/api/news"), {
          credentials: "same-origin",
          redirect: "manual",
          headers: { "X-Erga-Check": "socket" },
        }).then(
          (r) => r.body?.cancel(),
          () => {}
        );
      }
      go({ type: "closed", code: e.code, out });
    };
  }
  return {
    start: () => {
      // (From its first start: a socket may be made where there is no window yet.)
      if (!hears)
        live((l) =>
          l.signedOut(() => {
            out = true;
            go({ type: "out" });
          })
        );
      hears = true;
      go({ type: "start" });
    },
    stop: () => go({ type: "stop" }),
    send: (data: string) => {
      if (!socket || socket.readyState != WebSocket.OPEN) return false;
      try {
        socket.send(data);
        return true;
      } catch {
        return false;
      }
    },
  };
}
