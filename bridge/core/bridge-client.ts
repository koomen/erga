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
import { ErgaSocket } from "./erga-socket.ts";
import { BRIDGE_VERSION } from "./updater.ts";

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
  private readonly line: ErgaSocket;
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

  constructor(private readonly opts: BridgeClientOptions) {
    this.line = new ErgaSocket({
      url: () => `${opts.origin}/api/agent/bridge`,
      token: opts.token,
      userAgent: `erga-bridge/${opts.version ?? BRIDGE_VERSION}`,
      waitMs: opts.reconnectMs ?? 300,
      up: () => this.onOpen(),
      message: (data) => {
        const msg = parseToBridge(String(data));
        if (msg) opts.onMessage(msg);
      },
      down: () => {
        for (const k of this.busyDocs) this.reconnectBusyDocs.add(k);
        opts.onStatus?.(false);
        return false;
      },
      waiting: (why) => {
        if (why !== undefined) opts.log?.(`bridge reconnect failed: ${why instanceof Error ? why.message : why}`);
      },
    });
  }

  get connected(): boolean {
    return this.line.open;
  }

  start(): Promise<void> {
    return this.line.start();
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

  /** The documents whose thread shows the agent at work. */
  get working(): (string | null)[] {
    return [...this.busyDocs].map((k) => k || null);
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
    if (this.connected && this.queued.length == 0 && this.reconnectBusyDocs.size == 0) {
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
    return this.line.send(JSON.stringify(msg));
  }

  /** `updating`: the daemon restarts for an update (BRIDGE_UPDATING), which Erga's panels say. */
  stop(updating = false): void {
    this.closed = true;
    this.queued = [];
    this.busyDocs.clear();
    this.reconnectBusyDocs.clear();
    if (updating) this.line.stop(BRIDGE_UPDATING, "updating");
    else this.line.stop();
  }

  /** The hello, its documents, and what waited. */
  private onOpen(): void {
    const kept = this.hasConnected;
    const reconnect = kept || Boolean(this.opts.initialReconnect);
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
      ...(kept ? { kept } : {}),
    });
    for (const [doc, info] of this.bindings) {
      this.send({ type: "bind", doc, ...info, ...(reconnect ? { reconnect: true } : {}) });
    }
    this.flushQueued(reconnect);
    this.opts.onStatus?.(true);
  }
}
