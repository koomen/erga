// Pure executable toy model for System 2: The Bridge (zero IO, zero production runtime imports).
// 1. Bidirectional wire framing & local-agent addressing (contracts/bridge/protocol.ts).
// 2. ACP turn & steering machine with strict submission-order FIFO on refusal (bridge/drivers/turn.ts).
// 3. Turn-safe auto-updater & strict HTTPS/localhost pinned URL gate (bridge/core/updater.ts).
// 4. Attached-session prompt waiter machine (bridge/attach/driver.ts).
// 5. Outbound bridge client session/binding/reconnect model (bridge/core/bridge-client.ts).

import { createHash } from "node:crypto";
import type { WaiterEffect, WaiterEvent, WaiterState } from "../../../bridge/attach/driver.ts";
import type { BridgeBinding, OutboundBridgeFrame } from "../../../bridge/core/bridge-client.ts";
import type { LogEvent } from "../../../contracts/http/agent-log.ts";
import type { UpdateEffect, UpdateEvent, UpdateState } from "../../../bridge/core/updater.ts";
import type { AcpTurnEffect, AcpTurnEvent } from "../../../bridge/drivers/turn.ts";
import type { FromBridge, ToBridge } from "../../../contracts/bridge/protocol.ts";

// ---------------------------------------------------------------- 1. Wire protocol & addressing

export const TOY_LOCAL_PREFIX = "local:";
export const TOY_EMBEDDED_THREAD = "embedded";

export const toyLocalChoice = (bridgeId: string): string => `${TOY_LOCAL_PREFIX}${bridgeId}`;
export const toyLocalThreadKey = (bridgeId: string, threadId: string): string => `${TOY_LOCAL_PREFIX}${bridgeId}:${threadId}`;
export const toyIsLocalChoice = (choice: string | null | undefined): choice is string =>
  typeof choice === "string" && choice.startsWith(TOY_LOCAL_PREFIX) && choice.length > TOY_LOCAL_PREFIX.length;
export const toyBridgeIdOf = (choice: string): string | null => (toyIsLocalChoice(choice) ? choice.slice(TOY_LOCAL_PREFIX.length) : null);

type Check = (v: unknown) => boolean;
type Spec = { readonly req?: Readonly<Record<string, Check>>; readonly opt?: Readonly<Record<string, Check>> };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isDoc: Check = (v) => v === null || typeof v === "string";
const isBool: Check = (v) => typeof v === "boolean";
const isObjArr: Check = (v) => Array.isArray(v) && v.every(isObj);
const isModels: Check = (v) => Array.isArray(v) && v.every((m) => isObj(m) && isStr(m.id) && isStr(m.label));
const isLog: Check = (v) => isObj(v) && isObjArr(v.items) && isBool(v.busy) && typeof v.undoable === "number";

const FROM_SPECS: Readonly<Record<string, Spec>> = {
  hello: {
    req: { id: isStr, agent: isStr, label: isStr },
    opt: {
      version: isStr,
      doc: isDoc,
      sessionId: isDoc,
      threadId: isDoc,
      cwd: isDoc,
      model: isDoc,
      models: isModels,
      attached: isBool,
      reconnect: isBool,
    },
  },
  bind: { req: { doc: isStr }, opt: { label: isStr, sessionId: isDoc, threadId: isDoc, cwd: isDoc, attached: isBool, reconnect: isBool } },
  unbind: { req: { doc: isStr } },
  event: { req: { doc: isDoc, ev: isObj } },
  log: { req: { doc: isDoc, log: isLog } },
  turn_done: { req: { doc: isDoc } },
};

const TO_SPECS: Readonly<Record<string, Spec>> = {
  prompt: { req: { doc: isDoc, text: isStr, context: isDoc }, opt: { docAddress: isDoc, files: isObjArr, id: isStr } },
  reset: { req: { doc: isDoc }, opt: { threadId: isStr } },
  answer: { req: { doc: isDoc, id: isStr, approve: isBool }, opt: { choice: isStr } },
  model: { req: { doc: isDoc, model: isStr } },
  disconnect: {},
  update: { req: { version: isStr, sha256: isStr } },
};

function parseFrame<T>(raw: string, table: Readonly<Record<string, Spec>>): T | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  const spec = isObj(obj) && isStr(obj.type) ? table[obj.type] : undefined;
  if (!spec || !isObj(obj)) return null;
  const out: Record<string, unknown> = { type: obj.type };
  for (const [k, ok] of Object.entries(spec.req ?? {})) {
    if (!(k in obj) || !ok(obj[k])) return null;
    if (k === "log") {
      const l = obj[k] as Record<string, unknown>;
      out[k] = { items: l.items, busy: l.busy, undoable: l.undoable };
    } else out[k] = obj[k];
  }
  for (const [k, ok] of Object.entries(spec.opt ?? {})) {
    if (!(k in obj)) continue;
    if (!ok(obj[k])) return null;
    out[k] = k === "models" ? (obj[k] as Array<{ id: string; label: string }>).map(({ id, label }) => ({ id, label })) : obj[k];
  }
  return out as T;
}

export const toyParseFromBridge = (raw: string): FromBridge | null => parseFrame<FromBridge>(raw, FROM_SPECS);
export const toyParseToBridge = (raw: string): ToBridge | null => parseFrame<ToBridge>(raw, TO_SPECS);

// ---------------------------------------------------------------- 2. ACP turn & steering machine

export type ToyTurnSlot<P> = { readonly prompt: P; readonly seq: number };

export type ToyAcpTurn<P> =
  | { readonly at: "idle"; readonly nextSeq: number }
  | {
      readonly at: "working";
      readonly inFlight: readonly ToyTurnSlot<P>[];
      readonly held: readonly ToyTurnSlot<P>[];
      readonly nextSeq: number;
    };

export const TOY_ACP_IDLE: ToyAcpTurn<never> = { at: "idle", nextSeq: 0 };

/** Ideal ACP turn machine: tracks submission sequence so refused steers re-enter `held` in strict submission order. */
export function toyAcpTurnStep<P>(t: ToyAcpTurn<P>, ev: AcpTurnEvent<P>): [ToyAcpTurn<P>, AcpTurnEffect<P>[]] {
  if (ev.on === "prompt") {
    const slot: ToyTurnSlot<P> = { prompt: ev.prompt, seq: t.nextSeq };
    if (t.at === "idle") {
      return [
        { at: "working", inFlight: [slot], held: [], nextSeq: t.nextSeq + 1 },
        [
          { do: "busy", busy: true },
          { do: "send", prompt: ev.prompt, alone: true },
        ],
      ];
    }
    if (t.held.length > 0) return [{ ...t, held: [...t.held, slot], nextSeq: t.nextSeq + 1 }, [{ do: "held" }]];
    return [{ ...t, inFlight: [...t.inFlight, slot], nextSeq: t.nextSeq + 1 }, [{ do: "send", prompt: ev.prompt, alone: false }]];
  }
  if (t.at === "idle") return [t, []];
  const idx = t.inFlight.findIndex((s) => s.prompt === ev.prompt);
  const removed = idx >= 0 ? t.inFlight[idx]! : { prompt: ev.prompt, seq: t.nextSeq };
  const remaining = idx >= 0 ? [...t.inFlight.slice(0, idx), ...t.inFlight.slice(idx + 1)] : t.inFlight.slice(1);
  const refused = ev.error !== null && !ev.alone;
  const held = refused ? [...t.held, removed].sort((a, b) => a.seq - b.seq) : t.held;
  const effects: AcpTurnEffect<P>[] = refused
    ? [{ do: "held" }]
    : [...(ev.error !== null ? [{ do: "error", text: ev.error } as const] : []), { do: "settled", prompt: ev.prompt }];
  if (remaining.length > 0) return [{ at: "working", inFlight: remaining, held, nextSeq: t.nextSeq }, effects];
  const [first, ...rest] = held;
  if (first !== undefined) {
    return [
      { at: "working", inFlight: [first], held: rest, nextSeq: t.nextSeq },
      [...effects, { do: "send", prompt: first.prompt, alone: true }],
    ];
  }
  return [{ at: "idle", nextSeq: t.nextSeq }, [...effects, { do: "busy", busy: false }, { do: "turn_done" }]];
}

// ---------------------------------------------------------------- 3. Turn-safe auto-updater & pinned URL policy

/** Ideal turn-safe updater: `ready` is terminal, `downloading` rejects concurrent offers, and `pending_restart` is never dropped. */
export function toyUpdateStep(state: UpdateState, ev: UpdateEvent): { state: UpdateState; effects: UpdateEffect[] } {
  if (state.at === "ready") return { state, effects: [] };
  const ready = (nextVersion: string, bundlePath: string) => ({
    state: { at: "ready" as const, version: state.version, nextVersion, bundlePath },
    effects: [{ do: "restart" as const, nextVersion }],
  });
  switch (ev.on) {
    case "check":
      return state.at === "idle" || state.at === "error"
        ? { state: { at: "checking", version: state.version }, effects: [{ do: "fetch_manifest" }] }
        : { state, effects: [] };
    case "manifest":
      if (state.at === "downloading") return { state, effects: [] };
      if (!ev.manifest.version || !ev.manifest.sha256 || ev.manifest.version === state.version) {
        return state.at === "pending_restart" ? { state, effects: [] } : { state: { at: "idle", version: state.version }, effects: [] };
      }
      if (state.at === "pending_restart" && state.nextVersion === ev.manifest.version) return { state, effects: [] };
      return {
        state: { at: "downloading", version: state.version, target: ev.manifest },
        effects: [{ do: "download_and_swap", manifest: ev.manifest }],
      };
    case "up_to_date":
      return state.at === "pending_restart" ? { state, effects: [] } : { state: { at: "idle", version: state.version }, effects: [] };
    case "swapped":
      return ev.busy
        ? { state: { at: "pending_restart", version: state.version, nextVersion: ev.nextVersion, bundlePath: ev.bundlePath }, effects: [] }
        : ready(ev.nextVersion, ev.bundlePath);
    case "turn_idle":
      return state.at === "pending_restart" ? ready(state.nextVersion, state.bundlePath) : { state, effects: [] };
    case "fail":
      return state.at === "pending_restart"
        ? { state, effects: [] }
        : { state: { at: "error", version: state.version, message: ev.message }, effects: [] };
  }
}

const TOY_LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function toyNormalizeUpdateSource(raw: string): string {
  const u = new URL(raw);
  const path = u.pathname.replace(/\/+$/, "");
  return path ? `${u.origin}${path}` : u.origin;
}

/** Strict HTTPS/localhost pinned URL gate: only `https:` (any host) or `http:` (localhost only). */
export function toyPinnedUrl(pinnedOrigin: string, path: string): string {
  const clean = toyNormalizeUpdateSource(pinnedOrigin);
  const u = new URL(clean);
  if (!(u.protocol === "https:" || (u.protocol === "http:" && TOY_LOCAL_HOSTS.has(u.hostname)))) {
    throw new Error(`Refusing non-HTTPS update origin "${u.origin}".`);
  }
  const asset = path === "/bridge/latest.json" ? "latest.json" : path === "/bridge/bridge.js" ? "bridge.js" : null;
  if (asset) return u.pathname && u.pathname !== "/" ? `${clean}/${asset}` : `${u.origin}/bridge/${asset}`;
  return `${u.origin}${path}`;
}

export const toySha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

// ---------------------------------------------------------------- 4. Attached-session waiter machine

export const TOY_WAITER_INIT: WaiterState = { at: "open", queue: [], waiting: false };

export function toyWaiterStep(state: WaiterState, ev: WaiterEvent): { readonly state: WaiterState; readonly effect: WaiterEffect | null } {
  if (state.at === "detached") {
    return { state, effect: ev.on === "wait_start" ? { do: "resolve_detached" } : null };
  }
  if (ev.on === "prompt") {
    return state.waiting
      ? { state: { at: "open", queue: state.queue, waiting: false }, effect: { do: "deliver", item: ev.item } }
      : { state: { at: "open", queue: [...state.queue, ev.item], waiting: false }, effect: null };
  }
  if (ev.on === "wait_start") {
    if (state.queue.length > 0) {
      const [item, ...rest] = state.queue;
      return { state: { at: "open", queue: rest, waiting: false }, effect: { do: "deliver", item: item! } };
    }
    return { state: { at: "open", queue: [], waiting: true }, effect: null };
  }
  if (ev.on === "wait_cancel") {
    return { state: { at: "open", queue: state.queue, waiting: false }, effect: null };
  }
  return { state: { at: "detached" }, effect: state.waiting ? { do: "resolve_detached" } : null };
}

// ---------------------------------------------------------------- 5. Bridge client binding & reconnect model

export interface ToyBridgeClientState {
  readonly id: string;
  readonly agent: string;
  readonly label: string;
  readonly initialReconnect: boolean;
  sessionId: string | null;
  threadId: string | null;
  model: string | null;
  connected: boolean;
  hasConnected: boolean;
  closed: boolean;
  readonly bindings: Map<string, BridgeBinding>;
  queued: OutboundBridgeFrame[];
  readonly busyDocs: Set<string>;
  readonly reconnectBusyDocs: Set<string>;
  readonly sent: FromBridge[];
}

export function createToyBridgeClient(opts: {
  id: string;
  agent: string;
  label: string;
  sessionId?: string | null;
  threadId?: string | null;
  model?: string | null;
  initialReconnect?: boolean;
}): ToyBridgeClientState {
  return {
    id: opts.id,
    agent: opts.agent,
    label: opts.label,
    initialReconnect: Boolean(opts.initialReconnect),
    sessionId: opts.sessionId ?? null,
    threadId: opts.threadId ?? null,
    model: opts.model ?? null,
    connected: false,
    hasConnected: false,
    closed: false,
    bindings: new Map(),
    queued: [],
    busyDocs: new Set(),
    reconnectBusyDocs: new Set(),
    sent: [],
  };
}

export function toyClientOpen(c: ToyBridgeClientState): void {
  if (c.closed) return;
  const reconnect = c.hasConnected || c.initialReconnect;
  c.connected = true;
  c.hasConnected = true;
  c.sent.push({
    type: "hello",
    id: c.id,
    agent: c.agent,
    label: c.label,
    sessionId: c.sessionId,
    threadId: c.threadId,
    model: c.model,
    ...(reconnect ? { reconnect: true } : {}),
  });
  for (const [doc, info] of c.bindings) {
    c.sent.push({ type: "bind", doc, ...info, ...(reconnect ? { reconnect: true } : {}) });
  }
  if (reconnect && c.reconnectBusyDocs.size) {
    for (const key of c.reconnectBusyDocs) {
      const doc = key || null;
      const first = c.queued.find((f) => (f.doc ?? "") === key);
      if (!(first?.type === "event" && first.ev.t === "busy" && first.ev.busy)) {
        c.sent.push({ type: "event", doc, ev: { t: "busy", busy: true } });
      }
    }
  }
  c.reconnectBusyDocs.clear();
  for (const f of c.queued) c.sent.push(f);
  c.queued = [];
}

export function toyClientBind(c: ToyBridgeClientState, doc: string, info: BridgeBinding, reconnect = false): void {
  c.bindings.set(doc, { ...info });
  if (c.connected) c.sent.push({ type: "bind", doc, ...info, ...(reconnect ? { reconnect: true } : {}) });
}

export function toyClientClearQueued(c: ToyBridgeClientState, doc: string | null): void {
  const key = doc ?? "";
  c.busyDocs.delete(key);
  c.reconnectBusyDocs.delete(key);
  c.queued = c.queued.filter((f) => (f.doc ?? "") !== key);
}

export function toyClientSendEvent(c: ToyBridgeClientState, doc: string | null, ev: LogEvent): void {
  if (c.closed || !c.hasConnected) return;
  const key = doc ?? "";
  if (ev.t === "busy") {
    if (ev.busy) c.busyDocs.add(key);
    else c.busyDocs.delete(key);
  }
  const frame: OutboundBridgeFrame = { type: "event", doc, ev };
  if (c.connected && c.queued.length === 0 && c.reconnectBusyDocs.size === 0) {
    c.sent.push(frame);
    return;
  }
  const last = c.queued.at(-1);
  if ((ev.t === "text" || ev.t === "thinking") && last?.type === "event" && last.doc === doc && last.ev.t === ev.t) {
    c.queued = [...c.queued.slice(0, -1), { type: "event", doc, ev: { ...last.ev, delta: last.ev.delta + ev.delta } }];
    return;
  }
  c.queued = [...c.queued, frame];
}

export function toyClientTurnDone(c: ToyBridgeClientState, doc: string | null): void {
  if (c.closed || !c.hasConnected) return;
  c.busyDocs.delete(doc ?? "");
  const frame: OutboundBridgeFrame = { type: "turn_done", doc };
  if (c.connected && c.queued.length === 0 && c.reconnectBusyDocs.size === 0) c.sent.push(frame);
  else c.queued = [...c.queued, frame];
}

export function toyClientUnbind(c: ToyBridgeClientState, doc: string): void {
  toyClientClearQueued(c, doc);
  c.bindings.delete(doc);
  if (c.connected) c.sent.push({ type: "unbind", doc });
}

export function toyClientUpdateSession(
  c: ToyBridgeClientState,
  info: { sessionId?: string | null; threadId?: string | null; model?: string | null },
  doc?: string | null
): void {
  if (info.sessionId !== undefined) c.sessionId = info.sessionId;
  if (info.threadId !== undefined) c.threadId = info.threadId;
  if (info.model !== undefined) c.model = info.model;
  if (doc && c.bindings.has(doc)) {
    const prev = c.bindings.get(doc)!;
    c.bindings.set(doc, {
      ...prev,
      ...(info.sessionId !== undefined ? { sessionId: info.sessionId } : {}),
      ...(info.threadId !== undefined ? { threadId: info.threadId } : {}),
    });
  }
}

export function toyClientDrop(c: ToyBridgeClientState): void {
  c.connected = false;
  if (!c.closed) for (const k of c.busyDocs) c.reconnectBusyDocs.add(k);
}

export function toyClientStop(c: ToyBridgeClientState): void {
  c.closed = true;
  c.connected = false;
  c.queued = [];
  c.busyDocs.clear();
  c.reconnectBusyDocs.clear();
}
