// Pure executable toy model for System 6 (The Agents):
// 1. Turn lifecycle machine (`agents/turn.ts` specification)
// 2. Client panel send gate (`client/agent/send-gate.ts` specification)
// 3. Tool permission gating, kind dispatch, page-path splitting & result envelope (`agents/tools.ts` specification)
// 4. Connected local bridge state machine (`agents/person/bridge.ts` specification)
// 5. Client send lifecycle (`client/agent/sends.ts` specification)
// 6. Checkpoint transcript restoration (`agents/checkpoint.ts` specification)
//
// Zero IO and zero production runtime imports (`import type` only).

import type { StoredChat } from "../../../agents/checkpoint.ts";
import type { BridgeEvent, BridgeState, BridgeStepResult, ConnectedBridge, DisconnectedBridge } from "../../../agents/person/bridge.ts";
import type { ToolOutput } from "../../../agents/agent-tool.ts";
import type { Turn, TurnEffect, TurnEvent } from "../../../agents/turn.ts";
import type { SendFacts, SendPath } from "../../../client/agent/send-gate.ts";
import type { SendEffect, SendEvent, SendState } from "../../../client/agent/sends.ts";
import type { PanelOption } from "../../../contracts/bridge/protocol.ts";
import type { Log, LogItem } from "../../../contracts/http/agent-log.ts";

// ---------------------------------------------------------------- 1. Turn lifecycle specification

export const TOY_IDLE: Turn = { at: "idle" };
const TOY_RUNNING: Turn = { at: "running" };

/** Pure turn spec: `approved` holds only for the run started by `approve(id)`, and any `ended` clears it. */
export function toyTurnNext(t: Turn, ev: TurnEvent): [Turn, TurnEffect[]] {
  switch (t.at) {
    case "idle":
      if (ev.e === "prompt") return [TOY_RUNNING, ["steer", "start"]];
      if (ev.e === "reset") return [TOY_IDLE, ["clear"]];
      if (ev.e === "restoreQuestion") return [{ at: "asking", id: ev.id }, []];
      if (ev.e === "resume") return [{ at: "resuming", reset: false }, []];
      return [t, []];
    case "running":
      if (ev.e === "prompt") return [t, ["steer"]];
      if (ev.e === "reset") return [{ at: "stopping" }, ["unqueue", "interrupt"]];
      if (ev.e === "ran") return ev.id === t.approved ? [TOY_RUNNING, []] : [t, []];
      if (ev.e === "ended" && ev.asking != null)
        return ev.steered ? [TOY_RUNNING, ["deny", "start"]] : [{ at: "asking", id: ev.asking }, []];
      if (ev.e === "ended") return ev.steered ? [TOY_RUNNING, ["start"]] : [TOY_IDLE, []];
      return [t, []];
    case "stopping":
      return ev.e === "ended" ? [TOY_IDLE, ["clear"]] : [t, []];
    case "asking":
      if (ev.e === "approve" && ev.id === t.id) return [{ at: "running", approved: t.id }, ["start"]];
      if (ev.e === "deny" && ev.id === t.id) return [TOY_RUNNING, ["deny", "start"]];
      if (ev.e === "prompt") return [TOY_RUNNING, ["deny", "steer", "start"]];
      if (ev.e === "reset") return [TOY_IDLE, ["clear"]];
      return [t, []];
    case "resuming":
      if (ev.e === "prompt") return [t, t.reset ? [] : ["steer"]];
      if (ev.e === "reset") return [{ at: "resuming", reset: true }, t.reset ? [] : ["unqueue"]];
      if (ev.e === "resumed") return t.reset ? [TOY_IDLE, ["clear"]] : ev.going || ev.steered ? [TOY_RUNNING, ["start"]] : [TOY_IDLE, []];
      return [t, []];
  }
}

// ---------------------------------------------------------------- 2. Client send gate specification

/** Precedence: off > disconnected > editor-bypass > reading > empty-box. Never a silent refusal. */
export function toyCanSend(path: SendPath, f: SendFacts): string | null {
  if (f.off) return f.off;
  if (f.disconnected) return f.disconnected;
  if (path === "editor") return null;
  if (f.reading) return "Reading the attached files…";
  if (!f.text.trim() && !f.files) return "Type a message to send it.";
  return null;
}

// ---------------------------------------------------------------- 3. Tool gating, dispatch & result specification

export interface ToyActor {
  readonly login: string;
  readonly isAdmin: boolean;
  readonly hasAdminPower: boolean;
  readonly onlyDoc: string | null;
  readonly nullCaller?: boolean;
}

export interface ToyOpSpec {
  readonly name: string;
  readonly kind: string;
  readonly admin?: boolean;
  readonly wide?: boolean;
  readonly off?: boolean;
  readonly loose?: boolean;
  readonly required: readonly string[];
  readonly known: readonly string[];
  readonly asks?: (args: Record<string, unknown>) => string | null;
}

export interface ToyKindView {
  readonly name: string;
  readonly ops: readonly string[];
  readonly admin: boolean;
  readonly wide: boolean;
  readonly documentRequired: boolean;
}

export function toyOffered(op: ToyOpSpec, actor: ToyActor): boolean {
  if (actor.nullCaller) return !op.admin;
  if (op.wide && actor.onlyDoc != null) return false;
  if (op.admin && !(actor.isAdmin && actor.hasAdminPower)) return false;
  return !!op.admin || !op.off;
}

export function toyToolsFor(
  actor: ToyActor,
  open: boolean,
  kinds: readonly { readonly name: string; readonly ops: readonly string[] }[],
  ops: readonly ToyOpSpec[]
): ToyKindView[] {
  const byName = new Map(ops.filter((op) => toyOffered(op, actor)).map((op) => [op.name, op]));
  return kinds.flatMap((kind) => {
    const members = kind.ops.flatMap((n) => (byName.has(n) ? [byName.get(n)!] : []));
    if (!members.length) return [];
    return [
      {
        name: kind.name,
        ops: members.map((m) => m.name),
        admin: members.every((m) => Boolean(m.admin)),
        wide: members.every((m) => Boolean(m.wide)),
        documentRequired: !open && members.every((m) => m.known.includes("document")),
      },
    ];
  });
}

export type SplitPathResult =
  | { readonly ok: true; readonly args: Record<string, unknown> }
  | { readonly ok: false; readonly status: 400; readonly message: string };

/** Splits a document reference carrying a file path (`/owner/slug/file` or `/_home/file`), rejecting bad `%` escapes as 400. */
export function toySplitPagePath(args: Record<string, unknown>, known: readonly string[]): SplitPathResult {
  const ref = args.document;
  if (typeof ref !== "string" || args.path !== undefined || !known.includes("path")) return { ok: true, args };
  let at = ref.trim();
  try {
    at = new URL(at).pathname;
  } catch {
    /* relative address */
  }
  const parts = at.split("/").filter(Boolean);
  const cut = parts[0] === "_home" ? 1 : 2;
  if (parts.length <= cut) return { ok: true, args };
  const decoded: string[] = [];
  for (const seg of parts.slice(cut)) {
    try {
      decoded.push(decodeURIComponent(seg));
    } catch {
      return { ok: false, status: 400, message: `Invalid percent-encoding in document path "${ref}".` };
    }
  }
  return { ok: true, args: { ...args, document: `/${parts.slice(0, cut).join("/")}`, path: decoded.join("/") } };
}

export type ToyDispatchResult =
  | { readonly ok: true; readonly op: string; readonly args: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly status: 400 | 403;
      readonly code: "unknown-op" | "forbidden" | "bad-args" | "bad-path" | "schema-error";
      readonly missing?: readonly string[];
      readonly unknown?: readonly string[];
    };

/** Pure dispatch contract: op resolution -> auth before arg validation -> path split + arg check -> schema check. */
export function toyDispatch(
  target: { readonly isKind: true; readonly members: readonly ToyOpSpec[] } | { readonly isKind: false; readonly op: ToyOpSpec },
  rawArgs: Record<string, unknown>,
  actor: ToyActor,
  opts: { readonly checks?: boolean; readonly open?: boolean; readonly schemaInvalid?: boolean } = {}
): ToyDispatchResult {
  let op: ToyOpSpec;
  let args = rawArgs;
  if (target.isKind) {
    const { op: picked, ...rest } = rawArgs;
    const wanted = picked ?? target.members[0]?.name;
    const found = target.members.find((m) => m.name === wanted);
    if (!found) return { ok: false, status: 400, code: "unknown-op" };
    op = found;
    args = rest;
  } else {
    op = target.op;
  }

  if (!toyOffered(op, actor)) return { ok: false, status: 403, code: "forbidden" };

  if (target.isKind || opts.checks) {
    const split = toySplitPagePath(args, op.known);
    if (!split.ok) return { ok: false, status: 400, code: "bad-path" };
    args = split.args;
    const req = opts.open ? op.required.filter((k) => k !== "document") : op.required;
    const missing = req.filter((k) => args[k] === undefined);
    const unknown = Object.keys(args).filter((k) => !op.known.includes(k));
    if (missing.length || unknown.length) return { ok: false, status: 400, code: "bad-args", missing, unknown };
    if (!op.loose && opts.schemaInvalid) return { ok: false, status: 400, code: "schema-error" };
  }

  return { ok: true, op: op.name, args };
}

export function toyToolResult(out: unknown): ToolOutput {
  if (Array.isArray(out) && out.every((c) => c !== null && typeof c === "object" && "type" in c)) {
    return { content: out as ToolOutput["content"], details: {} };
  }
  return { content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out, null, 2) }], details: {} };
}

// ---------------------------------------------------------------- 4. Bridge state machine specification

export const TOY_EMPTY_BRIDGES: BridgeState = { bridges: [], picks: {}, disconnected: {}, dismissed: [] };
const TOY_LOCAL_PREFIX = "local:";
const TOY_EMBEDDED = "embedded";
const TOY_DISMISSED_MAX = 32;

const toyLocalChoice = (id: string) => `${TOY_LOCAL_PREFIX}${id}`;
const toyIsLocal = (c: string | null | undefined): c is string => typeof c === "string" && c.startsWith(TOY_LOCAL_PREFIX) && c.length > 6;
const toyBridgeIdOf = (c: string) => (toyIsLocal(c) ? c.slice(6) : null);
const toyKey = (doc: string | null) => doc ?? "";

export function toyAllowsDoc(b: ConnectedBridge, doc: string | null): boolean {
  if (b.onlyDoc != null && b.onlyDoc !== doc) return false;
  if (b.global) return true;
  return doc != null && b.docs.includes(doc);
}

const toyOwn = <T>(rec: Readonly<Record<string, T>>, key: string): T | undefined => (Object.hasOwn(rec, key) ? rec[key] : undefined);

export function toyBridgeThreadId(b: ConnectedBridge, doc: string | null): string {
  return toyOwn(b.docThreads, toyKey(doc)) ?? b.threadId;
}

export function toyBridgeLabelFor(b: ConnectedBridge, doc: string | null): string {
  return (doc != null ? toyOwn(b.docLabels, doc) : undefined) ?? b.label;
}

export function toyBridgesFor(state: BridgeState, doc: string | null): ConnectedBridge[] {
  const discId = toyOwn(state.disconnected, toyKey(doc))?.id;
  return state.bridges
    .filter((b) => toyAllowsDoc(b, doc) && b.id !== discId)
    .sort((a, b) => {
      const ab = doc != null && a.docs.includes(doc) ? 1 : 0;
      const bb = doc != null && b.docs.includes(doc) ? 1 : 0;
      return ab !== bb ? bb - ab : b.connectedAt - a.connectedAt;
    });
}

export function toyActiveBridge(state: BridgeState, doc: string | null): ConnectedBridge | null {
  const key = toyKey(doc);
  const pick = toyOwn(state.picks, key);
  if (pick === TOY_EMBEDDED) return null;
  const avail = toyBridgesFor(state, doc);
  if (pick && toyIsLocal(pick)) {
    const id = toyBridgeIdOf(pick)!;
    const hit = avail.find((b) => b.id === id);
    if (hit) return hit;
    if (toyOwn(state.disconnected, key)?.id === id) return null;
  }
  return avail[0] ?? null;
}

export function toyDisconnectedBridge(state: BridgeState, doc: string | null): DisconnectedBridge | null {
  const key = toyKey(doc);
  const pick = toyOwn(state.picks, key);
  if (pick === TOY_EMBEDDED) return null;
  const avail = toyBridgesFor(state, doc);
  if (pick && toyIsLocal(pick)) {
    const id = toyBridgeIdOf(pick)!;
    if (avail.some((b) => b.id === id)) return null;
    const disc = toyOwn(state.disconnected, key);
    if (disc && disc.id === id) return disc;
  }
  if (!pick && !avail.length && toyOwn(state.disconnected, "*")) return toyOwn(state.disconnected, "*")!;
  return null;
}

export function toySelectedThreadKey(state: BridgeState, doc: string | null): string {
  const active = toyActiveBridge(state, doc);
  if (active) return `${TOY_LOCAL_PREFIX}${active.id}:${toyBridgeThreadId(active, doc)}`;
  const disc = toyDisconnectedBridge(state, doc);
  if (disc) return `${TOY_LOCAL_PREFIX}${disc.id}:${disc.threadId}`;
  return TOY_EMBEDDED;
}

export function toyPanelOptions(
  state: BridgeState,
  doc: string | null,
  embedded: readonly { id: string; label: string; key?: "own" | "server" }[]
): PanelOption[] {
  const locals: PanelOption[] = toyBridgesFor(state, doc).map((b) => ({
    id: toyLocalChoice(b.id),
    label: toyBridgeLabelFor(b, doc),
    group: "local",
    agent: b.agent,
    ...(b.attached ? { attached: true } : {}),
  }));
  const disc = toyDisconnectedBridge(state, doc);
  if (disc && !locals.some((o) => o.id === toyLocalChoice(disc.id))) {
    locals.unshift({
      id: toyLocalChoice(disc.id),
      label: disc.label,
      group: "local",
      agent: disc.agent,
      ...(disc.attached ? { attached: true } : {}),
      disconnected: true,
    });
  }
  return [...locals, ...embedded.map((m): PanelOption => ({ ...m, group: "embedded" }))];
}

export function toyBridgeStep(state: BridgeState, ev: BridgeEvent): BridgeStepResult {
  switch (ev.on) {
    case "connect": {
      const { doc, threadId: incomingTid, ...rest } = ev.bridge;
      if (ev.reconnect && state.dismissed.includes(rest.id)) return { state, notify: null, ok: false };
      const dismissed = state.dismissed.filter((id) => id !== rest.id);
      const prev = state.bridges.find((b) => b.id === rest.id);
      const prevDiscFor = (k: string) => (state.disconnected[k]?.id === rest.id ? state.disconnected[k] : undefined);
      const prevGlobalDisc = prevDiscFor("*") ?? prevDiscFor("");
      const docs = doc ? [doc] : rest.onlyDoc ? [rest.onlyDoc] : [];
      const threadId =
        (ev.reconnect ? (prev?.threadId ?? prevGlobalDisc?.threadId) : undefined) || incomingTid || rest.sessionId || ev.fallbackThreadId;
      const docThreads: Record<string, string> = ev.reconnect && prev ? { ...prev.docThreads } : {};
      for (const d of docs) {
        const k = toyKey(d);
        docThreads[d] =
          (ev.reconnect ? (prev?.docThreads[d] ?? prevDiscFor(k)?.threadId) : undefined) || incomingTid || rest.sessionId || threadId;
      }
      const bridge: ConnectedBridge = {
        ...rest,
        global: docs.length === 0,
        doc: doc ?? null,
        docs,
        docLabels: prev?.docLabels ?? {},
        docThreads,
        threadId,
      };
      const bridges = [...state.bridges.filter((b) => b.id !== bridge.id), bridge];
      const picks = { ...state.picks };
      const disconnected = { ...state.disconnected };
      if (docs.length) {
        for (const d of docs) {
          const k = toyKey(d);
          if (!ev.reconnect) {
            picks[k] = toyLocalChoice(bridge.id);
            delete disconnected[k];
          } else if (disconnected[k]?.id === bridge.id) delete disconnected[k];
        }
        return { state: { bridges, picks, disconnected, dismissed }, notify: docs, ok: true };
      }
      for (const [k, d] of Object.entries(disconnected)) {
        if (ev.reconnect && d.id === bridge.id && k !== "*") docThreads[k] ??= d.threadId;
        if (d.id === bridge.id || !ev.reconnect) delete disconnected[k];
      }
      if (!ev.reconnect) {
        for (const [k, v] of Object.entries(picks)) if (v === TOY_EMBEDDED) delete picks[k];
        picks[""] = toyLocalChoice(bridge.id);
      }
      return { state: { bridges, picks, disconnected, dismissed }, notify: ["*"], ok: true };
    }
    case "bind": {
      const target = state.bridges.find((b) => b.id === ev.id);
      if (!target || (target.onlyDoc != null && target.onlyDoc !== ev.doc)) return { state, notify: null, ok: false };
      const key = toyKey(ev.doc);
      const prevDisc = state.disconnected[key]?.id === ev.id ? state.disconnected[key] : undefined;
      const docs = target.docs.includes(ev.doc) ? target.docs : [...target.docs, ev.doc];
      const docLabels = ev.label ? { ...target.docLabels, [ev.doc]: ev.label } : target.docLabels;
      const nextThread =
        (ev.reconnect ? (target.docThreads[ev.doc] ?? prevDisc?.threadId) : undefined) ||
        ev.threadId ||
        ev.sessionId ||
        ev.fallbackThreadId;
      const docThreads = { ...target.docThreads, [ev.doc]: nextThread };
      const wasGlobal = target.global;
      const updated: ConnectedBridge = {
        ...target,
        global: false,
        docs,
        docLabels,
        docThreads,
        sessionId: ev.sessionId !== undefined ? ev.sessionId : target.sessionId,
        cwd: ev.cwd !== undefined ? ev.cwd : target.cwd,
        ...(ev.attached !== undefined ? (ev.attached ? { attached: true } : { attached: undefined }) : {}),
      };
      const bridges = state.bridges.map((b) => (b.id === ev.id ? updated : b));
      const choice = toyLocalChoice(ev.id);
      const picks = { ...state.picks };
      if (wasGlobal) {
        for (const [k, v] of Object.entries(picks)) if (v === choice && k !== key) delete picks[k];
      }
      if (!ev.reconnect) picks[key] = choice;
      const disconnected = { ...state.disconnected };
      if (!ev.reconnect || disconnected[key]?.id === ev.id) delete disconnected[key];
      return { state: { ...state, bridges, picks, disconnected }, notify: wasGlobal ? ["*"] : [ev.doc], ok: true };
    }
    case "unbind": {
      const target = state.bridges.find((b) => b.id === ev.id);
      if (!target || !target.docs.includes(ev.doc)) return { state, notify: null, ok: false };
      const key = toyKey(ev.doc);
      const wasActive = toyActiveBridge(state, ev.doc)?.id === ev.id;
      const docs = target.docs.filter((d) => d !== ev.doc);
      const docLabels = { ...target.docLabels };
      delete docLabels[ev.doc];
      const docThreads = { ...target.docThreads };
      delete docThreads[ev.doc];
      const global = target.global || (!docs.length && target.doc == null && target.onlyDoc == null);
      const bridges = state.bridges.map((b) => (b.id === ev.id ? { ...b, global, docs, docLabels, docThreads } : b));
      const picks = { ...state.picks };
      const disconnected = { ...state.disconnected };
      if (wasActive) {
        picks[key] = toyLocalChoice(ev.id);
        disconnected[key] = {
          id: ev.id,
          agent: target.agent,
          label: toyBridgeLabelFor(target, ev.doc),
          threadId: toyBridgeThreadId(target, ev.doc),
          ...(target.attached ? { attached: true } : {}),
          disconnectedAt: ev.now ?? 0,
        };
      } else if (picks[key] === toyLocalChoice(ev.id)) delete picks[key];
      return { state: { ...state, bridges, picks, disconnected }, notify: [ev.doc], ok: true };
    }
    case "reset": {
      const target = state.bridges.find((b) => b.id === ev.id);
      if (!target) return { state, notify: null, ok: false };
      const key = toyKey(ev.doc);
      const updated: ConnectedBridge = { ...target, docThreads: { ...target.docThreads, [key]: ev.nextThreadId } };
      return { state: { ...state, bridges: state.bridges.map((b) => (b.id === ev.id ? updated : b)) }, notify: [key], ok: true };
    }
    case "disconnect": {
      const had = state.bridges.find((b) => b.id === ev.id);
      if (!had) return { state, notify: null, ok: false };
      const bridges = state.bridges.filter((b) => b.id !== ev.id);
      const choice = toyLocalChoice(ev.id);
      const picks = { ...state.picks };
      const disconnected = { ...state.disconnected };
      const at = ev.now ?? 0;
      const record = (doc: string | null) => {
        const k = toyKey(doc);
        picks[k] = choice;
        disconnected[k] = {
          id: had.id,
          agent: had.agent,
          label: toyBridgeLabelFor(had, doc),
          threadId: toyBridgeThreadId(had, doc),
          ...(had.attached ? { attached: true } : {}),
          disconnectedAt: at,
        };
      };
      for (const d of had.docs) if (toyActiveBridge(state, d)?.id === had.id) record(d);
      for (const [k, v] of Object.entries(state.picks)) {
        if (v === choice && !disconnected[k] && toyAllowsDoc(had, k || null)) record(k || null);
      }
      if (had.global) {
        if (toyActiveBridge(state, null)?.id === had.id) record(null);
        if (had.onlyDoc == null && !bridges.some((b) => b.global && b.onlyDoc == null)) {
          disconnected["*"] = {
            id: had.id,
            agent: had.agent,
            label: had.label,
            threadId: had.threadId,
            ...(had.attached ? { attached: true } : {}),
            disconnectedAt: at,
          };
        }
      }
      return { state: { ...state, bridges, picks, disconnected }, notify: had.global ? ["*"] : had.docs, ok: true };
    }
    case "dismiss": {
      const choice = toyLocalChoice(ev.id);
      const known = state.bridges.some((b) => b.id === ev.id) || Object.values(state.disconnected).some((d) => d.id === ev.id);
      if (!known) return { state, notify: null, ok: false };
      return {
        state: {
          bridges: state.bridges.filter((b) => b.id !== ev.id),
          picks: Object.fromEntries(Object.entries(state.picks).filter(([, v]) => v !== choice)),
          disconnected: Object.fromEntries(Object.entries(state.disconnected).filter(([, d]) => d.id !== ev.id)),
          dismissed: [...state.dismissed.filter((id) => id !== ev.id), ev.id].slice(-TOY_DISMISSED_MAX),
        },
        notify: ["*"],
        ok: true,
      };
    }
    case "select": {
      const key = toyKey(ev.doc);
      const disconnected = { ...state.disconnected };
      if (toyIsLocal(ev.choice)) {
        const id = toyBridgeIdOf(ev.choice)!;
        if (!toyBridgesFor(state, ev.doc).some((b) => b.id === id)) return { state, notify: null, ok: false };
        delete disconnected[key];
        return { state: { ...state, picks: { ...state.picks, [key]: ev.choice }, disconnected }, notify: [key], ok: true };
      }
      delete disconnected[key];
      return { state: { ...state, picks: { ...state.picks, [key]: TOY_EMBEDDED }, disconnected }, notify: [key], ok: true };
    }
  }
}

// ---------------------------------------------------------------- 5. Client send lifecycle specification

export function toySendStep(s: SendState, ev: SendEvent): { state: SendState; effect: SendEffect } {
  if (s === "pending") {
    if (ev.t === "echo") return { state: "echoed", effect: { t: "remove" } };
    if (ev.t === "fail") return { state: "failed", effect: { t: "show-failed", reason: ev.reason } };
    return { state: s, effect: null };
  }
  if (s === "failed") {
    if (ev.t === "echo") return { state: "echoed", effect: { t: "remove" } };
    if (ev.t === "retry") return { state: "pending", effect: { t: "resend" } };
    if (ev.t === "reset") return { state: "dropped", effect: { t: "remove" } };
    return { state: s, effect: null };
  }
  return { state: s, effect: null };
}

// ---------------------------------------------------------------- 6. Checkpoint transcript restoration specification

const TOY_ASK_LOST = "Not run: the server restarted before you answered. Ask again.";
const TOY_STOPPED_SHOWN = "Stopped: the server restarted while this ran. It was not run again.";

export function toyRestoredLog(stored: StoredChat): Log {
  const { state } = stored;
  const items = stored.log
    .filter((item, i) => !(state.running && i >= state.stable && (item.kind === "assistant" || item.kind === "thinking")))
    .map((item): LogItem => {
      if (item.kind === "tool" && item.status === "asking") {
        const assistant = stored.messages.at(-1);
        const part = assistant?.role === "assistant" && typeof assistant.content !== "string" ? assistant.content[0] : null;
        if (
          !state.running &&
          !state.queued.length &&
          item === stored.log.at(-1) &&
          !state.calls[item.id] &&
          part?.type === "tool-call" &&
          item.id === part.id &&
          item.call?.tool === part.name &&
          JSON.stringify(item.call.args) === JSON.stringify(part.params)
        )
          return item;
        return { ...item, call: undefined, status: "error", detail: TOY_ASK_LOST };
      }
      if (item.kind !== "tool" || item.status !== "running") return item;
      const result = state.calls[item.id]?.result;
      if (result) return { ...item, status: result.content.some((p) => p.type === "tool-result" && p.isFailure) ? "error" : "done" };
      return { ...item, status: "error", detail: TOY_STOPPED_SHOWN };
    });
  return { items, busy: state.running || state.queued.length > 0, undoable: 0 };
}
