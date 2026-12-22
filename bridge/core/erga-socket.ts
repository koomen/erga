// One of the bridge's live connections to Erga, a WebSocket that connects again after a failure: a document's room
// (yjs-sync.ts) and an agent's line to its person's panel (bridge-client.ts). The phase is shared/socket-phase.ts's;
// this keeps it and does what it asks. The first try is the caller's: `start` fails with it, and nothing is tried after.

import { PING, PONG } from "../../contracts/room/socket.ts";
import { socketStep, type PhaseEvent, type SocketPhase, type SocketStep } from "../../shared/socket-phase.ts";

/** An idle connection is pinged this often: a proxy in between ends a silent one (AWS's after 25 s). */
const PING_MS = 15_000;
const LONGEST_WAIT_MS = 5_000;

export interface ErgaSocketOptions {
  /** Its address on Erga (http or https), asked at each try. */
  url: () => string;
  token: () => Promise<string>;
  userAgent: string;
  /** The wait before the first try again, in ms: twice as long each time after, up to 5 s. */
  waitMs: number;
  /** The close codes that end it for good, each with why. */
  final?: Readonly<Record<number, string>>;
  /** What a try needs first: the try fails if this does. */
  prepare?: () => Promise<void>;
  /** It opened, the first time and each time it comes back. */
  up: () => void;
  /** A message came (never a ping or its answer). */
  message: (data: string | ArrayBuffer) => void;
  /** It was open, and closed. True: try again at once. */
  down: (code: number) => boolean;
  /** It waits to try again. `why`: the last try's error, if that one never opened. */
  waiting?: (why?: unknown) => void;
  /** A final code ended it. */
  ended?: () => void;
}

export class ErgaSocket {
  private readonly step: SocketStep;
  private phase: SocketPhase = { at: "stopped" };
  private ws: WebSocket | null = null;
  private ping: ReturnType<typeof setInterval> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  /** `start`'s answer, until the first try ends. */
  private first: ReturnType<typeof Promise.withResolvers<void>> | null = null;

  constructor(private readonly o: ErgaSocketOptions) {
    this.step = socketStep({ final: o.final });
  }

  get open(): boolean {
    return this.ws?.readyState == WebSocket.OPEN;
  }

  /** Connects, once: done when it is open (or stopped first), refused if the first try fails. */
  start(): Promise<void> {
    if (this.phase.at != "stopped") return this.first?.promise ?? Promise.resolve();
    const first = (this.first = Promise.withResolvers<void>());
    this.go({ type: "start" });
    return first.promise;
  }

  /** Whether it went out: it needs an open socket. */
  send(data: string | Uint8Array): boolean {
    if (!this.open) return false;
    try {
      this.ws!.send(data as string);
      return true;
    } catch {
      return false;
    }
  }

  /** Closes it for good: a later `start` does nothing. */
  stop(code = 1000, reason = "closed"): void {
    const { ws, first } = this;
    this.phase = { at: "ended", why: reason };
    this.ws = this.first = null;
    clearInterval(this.ping);
    clearTimeout(this.retry);
    try {
      ws?.close(code, reason);
    } catch {
      /* closed already */
    }
    first?.resolve();
  }

  private go(e: PhaseEvent): void {
    const next = this.step(this.phase, e);
    this.phase = next.phase;
    if (next.phase.at != "backoff") clearTimeout(this.retry);
    for (const f of next.effects) {
      if (f.do == "connect") void this.connect();
      else if (f.do == "up") this.o.up();
      else if (f.do == "end") this.o.ended?.();
      else if (f.do == "retry")
        this.retry = setTimeout(() => this.go({ type: "timer" }), Math.min(LONGEST_WAIT_MS, this.o.waitMs * 2 ** f.tries));
    }
  }

  private async connect(): Promise<void> {
    let ws: WebSocket, url: string;
    try {
      if (this.o.prepare) await this.o.prepare();
      if (this.phase.at != "connecting") return;
      const token = await this.o.token();
      // (Stopped while it waited.)
      if (this.phase.at != "connecting") return;
      url = this.o.url().replace(/^http/, "ws");
      // (Bun's WebSocket takes headers.)
      ws = new (WebSocket as unknown as new (url: string, opts: { headers: Record<string, string> }) => WebSocket)(url, {
        headers: { Authorization: `Bearer ${token}`, "User-Agent": this.o.userAgent },
      });
    } catch (e) {
      return this.lost(e);
    }
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.addEventListener("open", () => {
      if (this.ws !== ws) return ws.close(1000, "closed");
      clearInterval(this.ping);
      this.ping = setInterval(() => this.send(PING), PING_MS);
      this.go({ type: "opened" });
      this.go({ type: "ready" });
      this.first?.resolve();
      this.first = null;
    });
    ws.addEventListener("message", ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (this.ws !== ws || data == PONG) return;
      if (data == PING) this.send(PONG);
      else this.o.message(data);
    });
    const closed = (code?: number) => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(this.ping);
      this.lost(this.phase.at == "open" ? undefined : new Error(`Could not connect to ${url.split("?")[0]}`), code);
    };
    ws.addEventListener("close", (ev) => closed(ev.code));
    ws.addEventListener("error", () => this.phase.at == "connecting" && closed());
  }

  /** The open connection closed, or a try failed (`why`). */
  private lost(why?: unknown, code?: number): void {
    if (this.phase.at == "ended") return;
    const { first } = this;
    const final = code == null ? undefined : this.o.final?.[code];
    this.first = null;
    if (first && !final) {
      this.go({ type: "stop" });
      return first.reject(why);
    }
    const again = why === undefined && this.o.down(code ?? 0);
    this.go({ type: "closed", code });
    if (final) first?.reject(new Error(final));
    else if (again) this.go({ type: "timer" });
    else this.o.waiting?.(why);
  }
}
