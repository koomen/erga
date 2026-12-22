// Outbound WebSocket client to Erga's /api/agent/bridge endpoint.
// Keeps one persistent connection per connected standalone agent, reconnects
// with backoff, replays document bindings with `reconnect: true`, streams
// chat-native LogEvents, and dispatches incoming prompt/reset/answer/update frames.
//
// Trap: keep mid-turn `event`/`turn_done` frames buffered across transient disconnects and
// flush `{ t: "busy", busy: true }` + queued frames only after `hello` and `bind` on open;
// clear the queue on `reset`/`unbind` so frames from a previous thread never leak into a new one.

import type { LogEvent } from "../../contracts/http/agent-log.ts";
import { BRIDGE_UPDATING, parseToBridge, type FromBridge, type ToBridge } from "../../contracts/bridge/protocol.ts";
import { PING, PONG } from "../../contracts/room/socket.ts";
import { BRIDGE_VERSION } from "./updater.ts";

const PING_MS = 15_000;
const MAX_QUEUED_FRAMES = 512;

export type OutboundBridgeFrame = Extract<FromBridge, { type: "event" | "turn_done" | "steered" }>;

/** Appends one outbound event, end or receipt to a bounded reconnect queue, coalescing adjacent text/thinking deltas. */
export function enqueueBridgeFrame(
  queue: readonly OutboundBridgeFrame[],
  frame: OutboundBridgeFrame,
  max = MAX_QUEUED_FRAMES
): OutboundBridgeFrame[] {
  if (frame.type == "event" && (frame.ev.t == "text" || frame.ev.t == "thinking")) {
    const last = queue.at(-1);
    if (last?.type == "event" && last.doc == frame.doc && last.ev.t == frame.ev.t) {
      const merged: OutboundBridgeFrame = {
        type: "event",
        doc: last.doc,
        ev: { ...last.ev, delta: last.ev.delta + frame.ev.delta },
      };
      return [...queue.slice(0, -1), merged];
    }
  }
  const next = [...queue, frame];
  return next.length > max ? next.slice(next.length - max) : next;
}

export interface BridgeBinding {
  label?: string;
  sessionId?: string | null;
  threadId?: string | null;
  cwd?: string | null;
  attached?: boolean;
}

export interface BridgeClientOptions {
  origin: string;
  id: string;
  agent: string;
  label: string;
  version?: string;
  doc?: string | null;
  sessionId?: string | null;
  threadId?: string | null;
  cwd?: string | null;
  model?: string | null;
  attached?: boolean;
  /** The agent's handle can steer a turn (AgentHandle.steer): the hello says so. */
  steer?: boolean;
  initialReconnect?: boolean;
  /** Base reconnect backoff in ms (defaults to 300; tests pass a smaller value). */
  reconnectMs?: number;
  token: () => Promise<string>;
  onMessage: (msg: ToBridge) => void;
  onStatus?: (connected: boolean) => void;
  log?: (line: string) => void;
}

export class ErgaBridgeClient {
  private ws: WebSocket | null = null;
  private pinger: ReturnType<typeof setInterval> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private tries = 0;
  private hasConnected = false;
  private closed = false;
  /** Active document bindings replayed automatically on every reconnect. */
  private bindings = new Map<string, BridgeBinding>();
  /** Outbound event, end or receipts buffered across transient disconnects and flushed after hello + bind. */
  private queued: OutboundBridgeFrame[] = [];
  /** Docs currently in an active turn (by `doc ?? ""`), used to restore server busy state after a mid-turn drop. */
  private busyDocs = new Set<string>();
  /** Docs that were busy when the socket dropped and need `{ t: "busy", busy: true }` replayed on reconnect. */
  private reconnectBusyDocs = new Set<string>();

  constructor(private readonly opts: BridgeClientOptions) {}

  get connected(): boolean {
    return this.ws?.readyState == WebSocket.OPEN;
  }

  async start(): Promise<void> {
    if (this.connected) return;
    await this.connect();
  }

  /** Binds a document to this local agent (auto-switches that document's panel to its own thread). */
  bind(doc: string, info: BridgeBinding = {}, opts: { reconnect?: boolean } = {}): void {
    this.bindings.set(doc, info);
    this.send({ type: "bind", doc, ...info, ...(opts.reconnect ? { reconnect: true } : {}) });
  }

  /** Updates cached session/thread/model metadata so subsequent WS reconnects replay the latest values. */
  updateSession(info: { sessionId?: string | null; threadId?: string | null; model?: string | null }, doc?: string | null): void {
    if (info.sessionId !== undefined) this.opts.sessionId = info.sessionId;
    if (info.threadId !== undefined) this.opts.threadId = info.threadId;
    if (info.model !== undefined) this.opts.model = info.model;
    if (doc) {
      const prev = this.bindings.get(doc);
      if (prev) {
        this.bindings.set(doc, {
          ...prev,
          ...(info.sessionId !== undefined ? { sessionId: info.sessionId } : {}),
          ...(info.threadId !== undefined ? { threadId: info.threadId } : {}),
        });
      }
    }
  }

  unbind(doc: string): void {
    this.clearQueued(doc);
    this.bindings.delete(doc);
    this.send({ type: "unbind", doc });
  }

  /** Drops buffered events and busy tracking for `doc` (used on reset/unbind so old frames never cross into a new thread). */
  clearQueued(doc: string | null): void {
    const key = doc ?? "";
    this.busyDocs.delete(key);
    this.reconnectBusyDocs.delete(key);
    this.queued = this.queued.filter((f) => (f.doc ?? "") != key);
  }

  private acceptsOutput(doc: string | null): boolean {
    // A bound terminal can produce output while we inspect its turn, before the first hello.
    const bound = doc === null ? this.opts.doc === null : this.bindings.has(doc);
    return !this.closed && (this.hasConnected || (this.opts.attached === true && bound));
  }

  sendEvent(doc: string | null, ev: LogEvent): boolean {
    if (!this.acceptsOutput(doc)) return false;
    const key = doc ?? "";
    const wasBusy = this.busyDocs.has(key);
    if (ev.t == "busy") {
      if (ev.busy) this.busyDocs.add(key);
      else this.busyDocs.delete(key);
    }
    return this.sendOrQueue({ type: "event", doc, ev }, wasBusy);
  }

  turnDone(doc: string | null): boolean {
    if (!this.acceptsOutput(doc)) return false;
    const key = doc ?? "";
    const wasBusy = this.busyDocs.has(key);
    this.busyDocs.delete(key);
    return this.sendOrQueue({ type: "turn_done", doc }, wasBusy);
  }

  private sendOrQueue(msg: OutboundBridgeFrame, wasBusy: boolean): boolean {
    if (this.ws?.readyState == WebSocket.OPEN && this.queued.length == 0 && this.reconnectBusyDocs.size == 0) {
      if (this.write(msg)) return true;
      if (wasBusy) this.reconnectBusyDocs.add(msg.doc ?? "");
      for (const k of this.busyDocs) this.reconnectBusyDocs.add(k);
    }
    this.queued = enqueueBridgeFrame(this.queued, msg);
    return true;
  }

  private flushQueued(reconnect: boolean): void {
    const out: OutboundBridgeFrame[] = [];
    if (reconnect && this.reconnectBusyDocs.size) {
      for (const key of this.reconnectBusyDocs) {
        const doc = key || null;
        const firstForDoc = this.queued.find((f) => (f.doc ?? "") == key);
        if (!(firstForDoc?.type == "event" && firstForDoc.ev.t == "busy" && firstForDoc.ev.busy)) {
          out.push({ type: "event", doc, ev: { t: "busy", busy: true } });
        }
      }
    }
    this.reconnectBusyDocs.clear();
    out.push(...this.queued);
    this.queued = [];
    for (let i = 0; i < out.length; i++) {
      if (!this.write(out[i])) {
        this.queued = out.slice(i);
        break;
      }
    }
  }

  send(msg: FromBridge): boolean {
    if (msg.type === "steered") return !this.closed && this.hasConnected && this.sendOrQueue(msg, this.busyDocs.has(msg.doc ?? ""));
    return this.write(msg);
  }

  private write(msg: FromBridge): boolean {
    if (this.ws?.readyState != WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  /** `updating`: the daemon restarts for an update (BRIDGE_UPDATING), which Erga's panels say. */
  stop(updating = false): void {
    this.closed = true;
    this.queued = [];
    this.busyDocs.clear();
    this.reconnectBusyDocs.clear();
    if (this.pinger) {
      clearInterval(this.pinger);
      this.pinger = null;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    try {
      this.ws?.close(updating ? BRIDGE_UPDATING : 1000, updating ? "updating" : "closed");
    } catch {
      /* ignore */
    }
    this.ws = null;
  }

  private async connect(): Promise<void> {
    if (this.closed) return;
    const token = await this.opts.token();
    if (this.closed) return;
    const wsUrl = `${this.opts.origin.replace(/^http/, "ws")}/api/agent/bridge`;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let opened = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };

      const ws = new (WebSocket as unknown as new (url: string, opts: { headers: Record<string, string> }) => WebSocket)(wsUrl, {
        headers: { Authorization: `Bearer ${token}`, "User-Agent": `erga-bridge/${this.opts.version ?? BRIDGE_VERSION}` },
      });
      this.ws = ws;

      ws.addEventListener("open", () => {
        if (this.closed) {
          ws.close(1000, "closed");
          finish(resolve);
          return;
        }
        opened = true;
        this.tries = 0;
        const reconnect = this.hasConnected || Boolean(this.opts.initialReconnect);
        this.hasConnected = true;
        this.send({
          type: "hello",
          id: this.opts.id,
          agent: this.opts.agent,
          label: this.opts.label,
          version: this.opts.version ?? BRIDGE_VERSION,
          ...(this.opts.doc !== undefined ? { doc: this.opts.doc } : {}),
          ...(this.opts.sessionId !== undefined ? { sessionId: this.opts.sessionId } : {}),
          ...(this.opts.threadId !== undefined ? { threadId: this.opts.threadId } : {}),
          ...(this.opts.cwd !== undefined ? { cwd: this.opts.cwd } : {}),
          ...(this.opts.model !== undefined ? { model: this.opts.model } : {}),
          ...(this.opts.attached ? { attached: true } : {}),
          ...(this.opts.steer ? { steer: true } : {}),
          ...(reconnect ? { reconnect: true } : {}),
        });
        for (const [doc, info] of this.bindings) {
          this.send({ type: "bind", doc, ...info, ...(reconnect ? { reconnect: true } : {}) });
        }
        this.flushQueued(reconnect);
        if (this.pinger) clearInterval(this.pinger);
        this.pinger = setInterval(() => {
          try {
            if (this.ws?.readyState == WebSocket.OPEN) this.ws.send(PING);
          } catch {
            /* closing */
          }
        }, PING_MS);
        this.opts.onStatus?.(true);
        finish(resolve);
      });

      ws.addEventListener("message", (ev) => {
        const raw = String(ev.data);
        if (raw == PING) {
          try {
            ws.send(PONG);
          } catch {
            /* ignore */
          }
          return;
        }
        if (raw == PONG) return;
        const msg = parseToBridge(raw);
        if (msg) this.opts.onMessage(msg);
      });

      ws.addEventListener("close", () => {
        const isCurrent = this.ws === ws;
        if (isCurrent) {
          this.ws = null;
          if (this.pinger) {
            clearInterval(this.pinger);
            this.pinger = null;
          }
          if (opened) {
            if (!this.closed) {
              for (const k of this.busyDocs) this.reconnectBusyDocs.add(k);
            }
            this.opts.onStatus?.(false);
          }
        }
        if (!settled) {
          if (this.closed) finish(resolve);
          else finish(() => reject(new Error(`Could not connect to ${wsUrl}`)));
          return;
        }
        if (opened && isCurrent && !this.closed) this.scheduleReconnect();
      });

      ws.addEventListener("error", () => {
        if (!settled) finish(() => reject(new Error(`Could not connect to ${wsUrl}`)));
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.timer) return;
    const wait = Math.min(5_000, (this.opts.reconnectMs ?? 300) * 2 ** Math.min(this.tries++, 5));
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.connect().catch((e) => {
        this.opts.log?.(`bridge reconnect failed: ${e instanceof Error ? e.message : e}`);
        this.scheduleReconnect();
      });
    }, wait);
  }
}
