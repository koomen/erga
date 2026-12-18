// Connected local agents for one person (agents/person/sessions.ts): a pure
// state machine with no IO. A local ACP bridge connects over /api/agent/bridge
// and advertises itself (globally, or bound to specific documents). Connected
// agents show above built-in models in the panel dropdown, become the default
// when connected, keep their own per-session conversation scope apart from the
// embedded agent's, and stay selected (never auto-switching) when disconnected.
// The person can disconnect one from the page (`dismiss`): it leaves the list, and
// its bridge, which is told to end the session and forget it, is not let back in.
//
// Trap: on `reconnect: true`, preserve the server's prior `docThreads[d]` / disconnected
// `threadId` before `incomingThreadId` or `sessionId`. A server `reset` rotates the threadId
// independently of an older bridge's cached sessionId, so preferring incoming IDs on reconnect
// wipes the active conversation into an empty thread.

import {
  BRIDGE_UPDATING,
  bridgeIdOf,
  EMBEDDED_THREAD,
  isLocalChoice,
  localChoice,
  localThreadKey,
  type PanelOption,
} from "../../contracts/bridge/protocol.ts";

/** One connected local agent bridge. */
export interface ConnectedBridge {
  readonly id: string;
  readonly agent: string;
  readonly label: string;
  readonly version: string;
  readonly grantId: string;
  readonly onlyDoc: string | null;
  /** True when the bridge is global: connected without a document, and no document bound to it now. */
  readonly global: boolean;
  /** The document it connected for (its hello's), which a reconnect binds again; null for one that connected global. */
  readonly doc: string | null;
  /** Documents explicitly bound to this bridge. */
  readonly docs: readonly string[];
  /** Optional per-document display label override. */
  readonly docLabels: Readonly<Record<string, string>>;
  /** Per-document thread identity (sessionId or per-bind UUID) so each local session gets its own thread. */
  readonly docThreads: Readonly<Record<string, string>>;
  /** Default thread identity for this bridge connection (global / unbound documents). */
  readonly threadId: string;
  readonly sessionId: string | null;
  readonly cwd: string | null;
  /** True when the bridge attached an already-running terminal session (Detach, never kill). */
  readonly attached?: boolean;
  /** Its agent takes a message into the turn that runs, and answers whether it did (protocol.ts, `steered`). */
  readonly steer?: boolean;
  readonly connectedAt: number;
}

/** Disconnected local agent metadata retained per thread so the panel never auto-switches away. */
export interface DisconnectedBridge {
  readonly id: string;
  readonly agent: string;
  readonly label: string;
  readonly threadId: string;
  readonly attached?: boolean;
  /** Its bridge closed to restart for an update (BRIDGE_UPDATING). */
  readonly updating?: boolean;
  readonly disconnectedAt: number;
}

export interface BridgeState {
  readonly bridges: readonly ConnectedBridge[];
  /**
   * Explicit thread selection by thread key (doc id, or "" for non-document pages):
   * - "local:<id>": that local bridge (connected or retained while disconnected)
   * - "embedded": user explicitly switched back to a built-in server model
   * - absent: default (prefer the best connected bridge for this doc, else global disconnected, else embedded)
   */
  readonly picks: Readonly<Record<string, string>>;
  /**
   * Disconnected local agent retained per thread key (doc id, "" for non-document pages, or "*" for an unbound
   * global bridge that went offline while active by default).
   */
  readonly disconnected: Readonly<Record<string, DisconnectedBridge>>;
  /**
   * The bridges that the person disconnected from the page, the newest last: one that comes back by itself (a
   * restart, a machine that was unreachable) is told to stop, and shows nowhere. A connection that the person makes
   * again takes its id off the list.
   */
  readonly dismissed: readonly string[];
}

export const EMPTY_BRIDGES: BridgeState = { bridges: [], picks: {}, disconnected: {}, dismissed: [] };
/** The most dismissed bridges that are remembered: a bridge that got the message never comes back. */
export const DISMISSED_MAX = 32;

export const EMBEDDED_PICK = "embedded";

export const threadKey = (doc: string | null): string => doc ?? "";

const own = <T>(rec: Readonly<Record<string, T>>, key: string): T | undefined => (Object.hasOwn(rec, key) ? rec[key] : undefined);

/** Thread identity of `bridge` on `doc`. */
export const bridgeThreadId = (bridge: ConnectedBridge, doc: string | null): string =>
  own(bridge.docThreads, threadKey(doc)) ?? bridge.threadId;

/** Stable wire/client thread identifier for the active agent on `doc`. */
export const threadKeyFor = (bridge: ConnectedBridge | null, doc: string | null): string =>
  bridge ? localThreadKey(bridge.id, bridgeThreadId(bridge, doc)) : EMBEDDED_THREAD;

/** Separate ChatTables scope for one connected bridge session on one document. */
export const localScopeOf = (login: string, doc: string | null, bridgeId: string, threadId: string): string =>
  doc ? `local:${bridgeId}:${threadId}:${doc}:${login}` : `local:${bridgeId}:${threadId}:you:${login}`;

export type BridgeEvent =
  | {
      readonly on: "connect";
      readonly bridge: Omit<ConnectedBridge, "global" | "doc" | "docs" | "docLabels" | "docThreads" | "threadId"> & {
        readonly doc?: string | null;
        readonly threadId?: string | null;
      };
      readonly fallbackThreadId: string;
      readonly reconnect?: boolean;
    }
  | {
      readonly on: "bind";
      readonly id: string;
      readonly doc: string;
      readonly label?: string;
      readonly sessionId?: string | null;
      readonly threadId?: string | null;
      readonly fallbackThreadId: string;
      readonly cwd?: string | null;
      readonly attached?: boolean;
      readonly reconnect?: boolean;
    }
  | { readonly on: "unbind"; readonly id: string; readonly doc: string; readonly now?: number }
  | { readonly on: "reset"; readonly id: string; readonly doc: string | null; readonly nextThreadId: string }
  /** `code`: the socket's close code, the server's or the bridge's own (BRIDGE_UPDATING: it restarts for an update). */
  | { readonly on: "disconnect"; readonly id: string; readonly now?: number; readonly code?: number }
  | { readonly on: "dismiss"; readonly id: string }
  | { readonly on: "select"; readonly doc: string | null; readonly choice: string };

/** Which threads need their open browser tabs updated after a transition ("*" means all). */
export interface BridgeStepResult {
  readonly state: BridgeState;
  readonly notify: readonly (string | "*")[] | null;
  readonly ok: boolean;
}

/** Whether `bridge` may serve `doc`. */
export function allowsDoc(bridge: ConnectedBridge, doc: string | null): boolean {
  if (bridge.onlyDoc != null && bridge.onlyDoc != doc) return false;
  if (bridge.global) return true;
  return doc != null && bridge.docs.includes(doc);
}

/**
 * Connected bridges eligible for `doc`, ordered for display and default selection:
 * bridges explicitly bound to `doc` first, then global bridges; newest first within each group.
 */
export function bridgesFor(state: BridgeState, doc: string | null): ConnectedBridge[] {
  const discId = own(state.disconnected, threadKey(doc))?.id;
  return state.bridges
    .filter((b) => allowsDoc(b, doc) && b.id != discId)
    .sort((a, b) => {
      const aBound = doc != null && a.docs.includes(doc) ? 1 : 0;
      const bBound = doc != null && b.docs.includes(doc) ? 1 : 0;
      if (aBound != bBound) return bBound - aBound;
      return b.connectedAt - a.connectedAt;
    });
}

/** Display label of `bridge` on `doc`. */
export const bridgeLabelFor = (bridge: ConnectedBridge, doc: string | null): string =>
  (doc != null ? own(bridge.docLabels, doc) : undefined) ?? bridge.label;

/** The connected bridge currently active for `doc`, or null when disconnected or embedded is active. */
export function activeBridge(state: BridgeState, doc: string | null): ConnectedBridge | null {
  const key = threadKey(doc);
  const pick = own(state.picks, key);
  if (pick == EMBEDDED_PICK) return null;
  const available = bridgesFor(state, doc);
  if (pick && isLocalChoice(pick)) {
    const id = bridgeIdOf(pick);
    const chosen = available.find((b) => b.id == id);
    if (chosen) return chosen;
    if (own(state.disconnected, key)?.id == id) return null;
  }
  if (!available.length) return null;
  return available[0];
}

/** The disconnected local bridge retained for `doc` (never auto-switched), or null. */
export function disconnectedBridge(state: BridgeState, doc: string | null): DisconnectedBridge | null {
  const key = threadKey(doc);
  const pick = own(state.picks, key);
  if (pick == EMBEDDED_PICK) return null;
  const available = bridgesFor(state, doc);
  if (pick && isLocalChoice(pick)) {
    const id = bridgeIdOf(pick);
    if (available.some((b) => b.id == id)) return null;
    const disc = own(state.disconnected, key);
    if (disc && disc.id == id) return disc;
  }
  if (!pick && !available.length && own(state.disconnected, "*")) return own(state.disconnected, "*")!;
  return null;
}

/** Whether `doc` is currently on a local agent thread (either connected or retained while disconnected). */
export const isLocalSelected = (state: BridgeState, doc: string | null): boolean =>
  activeBridge(state, doc) !== null || disconnectedBridge(state, doc) !== null;

/** Wire/client thread key currently selected for `doc` (connected local, disconnected local, or embedded). */
export function selectedThreadKey(state: BridgeState, doc: string | null): string {
  const active = activeBridge(state, doc);
  if (active) return threadKeyFor(active, doc);
  const disc = disconnectedBridge(state, doc);
  if (disc) return localThreadKey(disc.id, disc.threadId);
  return EMBEDDED_THREAD;
}

/** The menu's options for `doc`: connected (and selected disconnected) local agents, then the built-in models. */
export function panelOptions(
  state: BridgeState,
  doc: string | null,
  embedded: readonly { id: string; label: string; key?: "own" | "server" }[]
): PanelOption[] {
  const locals = bridgesFor(state, doc).map(
    (b): PanelOption => ({
      id: localChoice(b.id),
      label: bridgeLabelFor(b, doc),
      group: "local",
      agent: b.agent,
      ...(b.attached ? { attached: true } : {}),
    })
  );
  const disc = disconnectedBridge(state, doc);
  if (disc && !locals.some((o) => o.id == localChoice(disc.id))) {
    locals.unshift({
      id: localChoice(disc.id),
      label: disc.label,
      group: "local",
      agent: disc.agent,
      ...(disc.attached ? { attached: true } : {}),
      disconnected: true,
    });
  }
  return [...locals, ...embedded.map((m): PanelOption => ({ ...m, group: "embedded" }))];
}

/** One of the person's agents, as the account menu's Connected agents lists it (client/agent/connected-dialog.ts). */
export interface AgentRow {
  readonly id: string;
  readonly agent: string;
  readonly label: string;
  /** Connected now; else kept on a thread after it dropped, since `at`. */
  readonly online: boolean;
  /** When it connected, or when it was last seen. */
  readonly at: number;
  /** It serves every document of the person's (connected without one, and bound to none). */
  readonly everyDoc: boolean;
  readonly docs: readonly string[];
  readonly attached: boolean;
  /** The machine it connected from (its token's name), while it is connected. */
  readonly machine: string | null;
}

/** The person's agents: connected, or dropped and kept on a thread; the newest first. `machineOf` names a connected one's. */
export function agentRows(state: BridgeState, machineOf: (id: string) => string | null): AgentRow[] {
  const rows = state.bridges.map((b) => ({
    id: b.id,
    agent: b.agent,
    label: b.label,
    online: true,
    at: b.connectedAt,
    everyDoc: b.global,
    docs: [...b.docs],
    attached: !!b.attached,
    machine: machineOf(b.id),
  }));
  for (const [key, d] of Object.entries(state.disconnected)) {
    if (state.bridges.some((b) => b.id == d.id)) continue;
    let row = rows.find((r) => r.id == d.id);
    if (!row) {
      row = {
        id: d.id,
        agent: d.agent,
        label: d.label,
        online: false,
        at: d.disconnectedAt,
        everyDoc: false,
        docs: [],
        attached: !!d.attached,
        machine: null,
      };
      rows.push(row);
    }
    if (key == "*") row.everyDoc = true;
    else if (key) row.docs.push(key);
  }
  return rows.sort((a, b) => b.at - a.at);
}

/** Pure state transition for connected local bridges, retained disconnects, and thread selection. */
export function bridgeStep(state: BridgeState, ev: BridgeEvent): BridgeStepResult {
  switch (ev.on) {
    case "connect": {
      const { doc, threadId: incomingThreadId, ...rest } = ev.bridge;
      // Disconnected from the page, and back by itself: not let in (the owner tells it to stop).
      if (ev.reconnect && state.dismissed.includes(rest.id)) return { state, notify: null, ok: false };
      const dismissed = state.dismissed.filter((id) => id != rest.id);
      const prev = state.bridges.find((b) => b.id == rest.id);
      const prevDiscFor = (k: string) => (own(state.disconnected, k)?.id == rest.id ? own(state.disconnected, k) : undefined);
      const prevGlobalDisc = prevDiscFor("*") ?? prevDiscFor("");
      const docs = doc ? [doc] : rest.onlyDoc ? [rest.onlyDoc] : [];
      const threadId =
        (ev.reconnect ? (prev?.threadId ?? prevGlobalDisc?.threadId) : undefined) ||
        incomingThreadId ||
        rest.sessionId ||
        ev.fallbackThreadId;
      const docThreads: Record<string, string> = ev.reconnect && prev ? { ...prev.docThreads } : {};
      for (const d of docs) {
        const k = threadKey(d);
        docThreads[d] =
          (ev.reconnect ? ((prev ? own(prev.docThreads, d) : undefined) ?? prevDiscFor(k)?.threadId) : undefined) ||
          incomingThreadId ||
          rest.sessionId ||
          threadId;
      }
      const bridge: ConnectedBridge = {
        ...rest,
        global: docs.length == 0,
        doc: doc ?? null,
        docs,
        docLabels: prev?.docLabels ?? {},
        docThreads,
        threadId,
      };
      const bridges = [...state.bridges.filter((b) => b.id != bridge.id), bridge];
      const picks = { ...state.picks };
      const disconnected = { ...state.disconnected };
      if (docs.length) {
        for (const d of docs) {
          const k = threadKey(d);
          if (!ev.reconnect) {
            picks[k] = localChoice(bridge.id);
            delete disconnected[k];
          } else if (own(disconnected, k)?.id == bridge.id) {
            delete disconnected[k];
          }
        }
        return { state: { bridges, picks, disconnected, dismissed }, notify: docs, ok: true };
      }
      for (const [k, d] of Object.entries(disconnected)) {
        // Back by itself, with no document in its hello: each document that it left keeps its thread (its bind may
        // name it after). Was a bug: until the bind, the document's pane was on a new thread, with an empty log.
        if (ev.reconnect && d.id == bridge.id && k != "*") docThreads[k] ??= d.threadId;
        if (d.id == bridge.id || !ev.reconnect) delete disconnected[k];
      }
      if (!ev.reconnect) {
        for (const [k, v] of Object.entries(picks)) {
          if (v == EMBEDDED_PICK) delete picks[k];
        }
        picks[""] = localChoice(bridge.id);
      }
      return { state: { bridges, picks, disconnected, dismissed }, notify: ["*"], ok: true };
    }
    case "bind": {
      const target = state.bridges.find((b) => b.id == ev.id);
      if (!target || (target.onlyDoc != null && target.onlyDoc != ev.doc)) return { state, notify: null, ok: false };
      const key = threadKey(ev.doc);
      const prevDisc = own(state.disconnected, key)?.id == ev.id ? own(state.disconnected, key) : undefined;
      const docs = target.docs.includes(ev.doc) ? target.docs : [...target.docs, ev.doc];
      const docLabels = ev.label ? { ...target.docLabels, [ev.doc]: ev.label } : target.docLabels;
      const nextThread =
        (ev.reconnect ? (own(target.docThreads, ev.doc) ?? prevDisc?.threadId) : undefined) ||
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
      const bridges = state.bridges.map((b) => (b.id == ev.id ? updated : b));
      const choice = localChoice(ev.id);
      const picks = { ...state.picks };
      if (wasGlobal) {
        for (const [k, v] of Object.entries(picks)) {
          if (v == choice && k != key) delete picks[k];
        }
      }
      if (!ev.reconnect) picks[key] = choice;
      const disconnected = { ...state.disconnected };
      if (!ev.reconnect || own(disconnected, key)?.id == ev.id) delete disconnected[key];
      return { state: { ...state, bridges, picks, disconnected }, notify: wasGlobal ? ["*"] : [ev.doc], ok: true };
    }
    case "unbind": {
      const target = state.bridges.find((b) => b.id == ev.id);
      if (!target || !target.docs.includes(ev.doc)) return { state, notify: null, ok: false };
      const key = threadKey(ev.doc);
      const wasActive = activeBridge(state, ev.doc)?.id == ev.id;
      const docs = target.docs.filter((d) => d != ev.doc);
      const docLabels = { ...target.docLabels };
      delete docLabels[ev.doc];
      const docThreads = { ...target.docThreads };
      delete docThreads[ev.doc];
      // (With its last document unbound, a bridge that connected global is global again, as its next reconnect makes it:
      // 2026-12-15, the panel of every other document had no agent until the bridge reconnected.)
      const global = target.global || (!docs.length && target.doc == null && target.onlyDoc == null);
      const bridges = state.bridges.map((b) => (b.id == ev.id ? { ...b, global, docs, docLabels, docThreads } : b));
      const picks = { ...state.picks };
      const disconnected = { ...state.disconnected };
      if (wasActive) {
        picks[key] = localChoice(ev.id);
        disconnected[key] = {
          id: ev.id,
          agent: target.agent,
          label: bridgeLabelFor(target, ev.doc),
          threadId: bridgeThreadId(target, ev.doc),
          ...(target.attached ? { attached: true } : {}),
          disconnectedAt: ev.now ?? 0,
        };
      } else if (own(picks, key) == localChoice(ev.id)) {
        delete picks[key];
      }
      return { state: { ...state, bridges, picks, disconnected }, notify: [ev.doc], ok: true };
    }
    case "reset": {
      const target = state.bridges.find((b) => b.id == ev.id);
      if (!target) return { state, notify: null, ok: false };
      const key = threadKey(ev.doc);
      const updated: ConnectedBridge = { ...target, docThreads: { ...target.docThreads, [key]: ev.nextThreadId } };
      const bridges = state.bridges.map((b) => (b.id == ev.id ? updated : b));
      return { state: { ...state, bridges }, notify: [key], ok: true };
    }
    case "disconnect": {
      const had = state.bridges.find((b) => b.id == ev.id);
      if (!had) return { state, notify: null, ok: false };
      const bridges = state.bridges.filter((b) => b.id != ev.id);
      const choice = localChoice(ev.id);
      const picks = { ...state.picks };
      const disconnected = { ...state.disconnected };
      const at = ev.now ?? 0;
      const record = (doc: string | null) => {
        const k = threadKey(doc);
        picks[k] = choice;
        disconnected[k] = {
          id: had.id,
          agent: had.agent,
          label: bridgeLabelFor(had, doc),
          threadId: bridgeThreadId(had, doc),
          ...(had.attached ? { attached: true } : {}),
          ...(ev.code == BRIDGE_UPDATING ? { updating: true } : {}),
          disconnectedAt: at,
        };
      };
      for (const d of had.docs) {
        if (activeBridge(state, d)?.id == had.id) record(d);
      }
      for (const [k, v] of Object.entries(state.picks)) {
        if (v == choice && !own(disconnected, k) && allowsDoc(had, k || null)) record(k || null);
      }
      if (had.global) {
        if (activeBridge(state, null)?.id == had.id) record(null);
        if (had.onlyDoc == null && !bridges.some((b) => b.global && b.onlyDoc == null)) {
          disconnected["*"] = {
            id: had.id,
            agent: had.agent,
            label: had.label,
            threadId: had.threadId,
            ...(had.attached ? { attached: true } : {}),
            ...(ev.code == BRIDGE_UPDATING ? { updating: true } : {}),
            disconnectedAt: at,
          };
        }
      }
      return { state: { ...state, bridges, picks, disconnected }, notify: had.global ? ["*"] : had.docs, ok: true };
    }
    case "dismiss": {
      // The person disconnects it from the page: connected, or kept on a thread after it dropped. Each thread that
      // was on it goes where it would be without it (the next connected agent, else the built-in one).
      const choice = localChoice(ev.id);
      const known = state.bridges.some((b) => b.id == ev.id) || Object.values(state.disconnected).some((d) => d.id == ev.id);
      if (!known) return { state, notify: null, ok: false };
      return {
        state: {
          bridges: state.bridges.filter((b) => b.id != ev.id),
          picks: Object.fromEntries(Object.entries(state.picks).filter(([, v]) => v != choice)),
          disconnected: Object.fromEntries(Object.entries(state.disconnected).filter(([, d]) => d.id != ev.id)),
          dismissed: [...state.dismissed.filter((id) => id != ev.id), ev.id].slice(-DISMISSED_MAX),
        },
        notify: ["*"],
        ok: true,
      };
    }
    case "select": {
      const key = threadKey(ev.doc);
      const disconnected = { ...state.disconnected };
      if (isLocalChoice(ev.choice)) {
        const id = bridgeIdOf(ev.choice);
        const found = bridgesFor(state, ev.doc).find((b) => b.id == id);
        if (!found) return { state, notify: null, ok: false };
        delete disconnected[key];
        return { state: { ...state, picks: { ...state.picks, [key]: ev.choice }, disconnected }, notify: [ev.doc ?? ""], ok: true };
      }
      delete disconnected[key];
      return { state: { ...state, picks: { ...state.picks, [key]: EMBEDDED_PICK }, disconnected }, notify: [ev.doc ?? ""], ok: true };
    }
  }
}
