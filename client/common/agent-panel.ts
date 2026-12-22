// The person's agent panel as the browser keeps it, in one place: open or closed, the panel as this tab's last
// page drew it (this tab's, so the next page of the same thread shows the same conversation from its first paint),
// and the message half typed in its box, one for each session (draftStep, at the end).
// Open or closed is kept as the threads are (agents/person/sessions.ts): one value for each document (OPEN and its
// id, as the zoom's), and one for every page outside a document (erga:settings:v1). A document new to the person takes
// the last document's as it is first shown, and keeps it (LAST: the one the person was on last, or opened or closed it
// on). In this browser's localStorage, for all its tabs: the page reads it before its first paint
// (client/inline/agent-toggle.ts; on a document's page, client/inline/viewer-layout-early.ts), with no request. In a
// narrow window (a phone's) a page opens with the panel closed, as it would cover the page; opened there, it is kept for
// the tab alone, so that the page loaded again (for a new release, or by hand) comes back with it open (NARROW_OPEN).
// client/agent/person-agent.ts keeps the drawn panel as a page goes; sign-out forgets it. The server keeps the
// conversation itself.

import type { AgentState } from "../../contracts/http/agent";

/**
 * The panel as a page drew it: the conversation's markup, the width of its column of times (the log's --time-w: the
 * lines wrap by it), the model, and the scroll place: at the end (`bottom`), or the row at the log's top (its key,
 * data-row: client/agent/agent-chat.ts) and the px of it above the log's top (a long thread has only the rows near the
 * view in the page, so a place in px is no place in the next page's). Only `person`'s, and only for a page of the same
 * thread (`doc`: the document's id; null: a page outside a document).
 */
export interface Drawn {
  person: string;
  doc: string | null;
  log: string;
  times: string;
  model: string;
  thread?: string;
  row: string | null;
  off: number;
  bottom: boolean;
}

export interface Panel {
  open: boolean;
  drawn: Drawn | null;
}

/** Sign-out signals other tabs to clear the pane. Only a timestamp goes into localStorage. */
export const PANEL_SIGN_OUT = "erga:agent-sign-out";

const SETTINGS = "erga:settings:v1",
  LAST = "erga:agent:v1",
  OPEN = LAST + ":",
  DRAWN = "erga:agent-panel",
  NARROW_OPEN = "erga:agent-narrow";

const json = (s: Storage, k: string): unknown => {
  try {
    return JSON.parse(s.getItem(k) || "null");
  } catch {
    return null;
  }
};
const settings = () => (json(localStorage, SETTINGS) ?? {}) as Record<string, unknown>;

/** The document a page shows (its id: server/pages/viewer.ts); null on a page outside a document. */
export const pageDoc = (): string | null => document.querySelector<HTMLMetaElement>('meta[name="erga-doc"]')?.content ?? null;

/**
 * Whether the panel is open on `doc`'s pages (null: the pages outside a document, which share one value): as the
 * person left it there, or as it first showed there (panelVisit); a document new to them, as the last document they
 * were on; open
 * unless closed.
 */
export function panelOpen(doc: string | null): boolean {
  try {
    if (!doc) return settings().agent !== false;
    return (localStorage.getItem(OPEN + doc) ?? localStorage.getItem(LAST)) != "closed";
  } catch {
    return true;
  }
}

/**
 * The person is on `doc`'s page: the next document with no value of its own takes this one's; and this one, new, keeps
 * the value it took, so that a panel closed on another document leaves this one as it showed.
 */
export function panelVisit(doc: string): void {
  try {
    const own = localStorage.getItem(OPEN + doc);
    if (own) localStorage.setItem(LAST, own);
    else localStorage.setItem(OPEN + doc, panelOpen(doc) ? "open" : "closed");
  } catch {
    /* no storage */
  }
}

/** In a narrow window: the panel open on `doc`'s page (null: a page outside a document), kept for this tab; closed, nothing. */
export function keepNarrow(open: boolean, doc: string | null): void {
  try {
    if (open) sessionStorage.setItem(NARROW_OPEN, doc ?? "");
    else sessionStorage.removeItem(NARROW_OPEN);
  } catch {
    /* no storage */
  }
}

/** Whether this page, in a narrow window, opens with the panel open: only loaded again, where it was open (keepNarrow). */
export function narrowOpen(doc: string | null): boolean {
  try {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    return nav?.type == "reload" && sessionStorage.getItem(NARROW_OPEN) == (doc ?? "");
  } catch {
    return false;
  }
}

/** The panel as kept for `doc`'s pages: open or closed; the tab's last drawing, if any. */
export function restorePanel(doc: string | null): Panel {
  try {
    return { open: panelOpen(doc), drawn: json(sessionStorage, DRAWN) as Drawn | null };
  } catch {
    return { open: true, drawn: null };
  }
}

/** Keeps what's given: `open`, for `doc`'s pages (panelOpen); `drawn: null` forgets the tab's drawing. */
export function savePanel(p: Partial<Panel>, doc: string | null = null): void {
  try {
    if (p.open != null && doc) for (const k of [OPEN + doc, LAST]) localStorage.setItem(k, p.open ? "open" : "closed");
    else if (p.open != null) localStorage.setItem(SETTINGS, JSON.stringify({ ...settings(), agent: p.open }));
    if (p.drawn === null) sessionStorage.removeItem(DRAWN);
    else if (p.drawn) sessionStorage.setItem(DRAWN, JSON.stringify(p.drawn));
  } catch {
    // Private mode, or full: no drawing is better than an old one.
    try {
      if (p.drawn) sessionStorage.removeItem(DRAWN);
    } catch {
      /* no storage */
    }
  }
}

/**
 * The conversation in this page's panel: as the tab's last page left it (drawn before the page paints), until the
 * agent's script loads it from the server.
 */
export type PanelPhase = "as-left" | "loaded";
export type PanelEvent = { t: "loaded" } | { t: "leave"; drawn: Drawn };

/** What the page keeps as it goes: the panel as drawn now once loaded; before that, the tab's copy stays as it is. */
export function panelStep(s: PanelPhase, ev: PanelEvent): { state: PanelPhase; save: Drawn | null } {
  if (ev.t == "loaded") return { state: "loaded", save: null };
  return { state: s, save: s == "loaded" ? ev.drawn : null };
}

/**
 * Whether the active agent currently waits for the person's answer (`asking` tool calls) and which call IDs this page
 * has already reacted to, so collapsing the panel never fights the user while a new blocked call still expands it.
 */
export type BlockedState = { readonly at: "idle" } | { readonly at: "blocked"; readonly seen: readonly string[] };
export type BlockedEvent = { readonly t: "sync"; readonly asking: readonly string[]; readonly open: boolean };

export const IDLE_BLOCKED: BlockedState = { at: "idle" };

export type AgentOpenTrigger = "fab" | "key" | "blocked" | "program";

/**
 * Whether opening the agent panel should focus its input or terminal right away. On touch devices (`coarse`),
 * tapping the FAB opens the panel to read without popping the software keyboard.
 */
export function shouldAutoFocusAgent(trigger: AgentOpenTrigger, coarse: boolean): boolean {
  return !(coarse && trigger == "fab");
}

/** Decides whether to auto-expand a collapsed panel when a connected or embedded agent is blocked on an approval card. */
export function blockedStep(s: BlockedState, ev: BlockedEvent): { state: BlockedState; expand: boolean } {
  if (!ev.asking.length) return { state: IDLE_BLOCKED, expand: false };
  const prev = s.at == "blocked" ? s.seen : [];
  const fresh = ev.asking.some((id) => !prev.includes(id));
  return { state: { at: "blocked", seen: [...ev.asking] }, expand: fresh && !ev.open };
}

/** Whether a panel choice/thread identifier refers to a connected local agent rather than the embedded agent. */
export const isLocalChoiceId = (choice: string | null | undefined): boolean =>
  typeof choice == "string" && choice.startsWith("local:") && choice.length > "local:".length;

export type ThreadEvent =
  | { readonly t: "sync"; readonly thread: string }
  | { readonly t: "agent"; readonly thread?: string }
  | { readonly t: "log"; readonly thread?: string };

export type ThreadEffect =
  | { readonly action: "apply" }
  | { readonly action: "swap"; readonly switched: boolean }
  | { readonly action: "resync" };

/**
 * Pure guard for the active thread shown in the agent panel.
 * Prevents an event or log tagged for another thread (e.g. a newly bound local agent arriving before
 * async panelState finishes) from ever appending onto whatever conversation is currently drawn.
 */
export function threadEventStep(
  current: string | null,
  ev: ThreadEvent
): { readonly thread: string | null; readonly effect: ThreadEffect } {
  if (ev.t == "sync") {
    const switched = current != null && current != ev.thread;
    return { thread: ev.thread, effect: { action: "swap", switched } };
  }
  if (ev.thread && current && ev.thread != current) {
    return { thread: current, effect: { action: "resync" } };
  }
  return { thread: ev.thread ?? current, effect: { action: "apply" } };
}

/**
 * The menu in the panel's head (client/agent/agent-picker.ts): open or closed, and the connected agent whose
 * Disconnect waits for a second click, because the agent is at work and the click stops its turn too.
 */
export interface PickerState {
  readonly open: false | "agents" | "options";
  readonly sure: string | null;
}
export type PickerEvent =
  | { readonly t: "options" | "back" }
  | { readonly t: "toggle" }
  | { readonly t: "close" }
  | { readonly t: "pick"; readonly id: string; readonly current: string | null }
  | { readonly t: "disconnect"; readonly id: string; readonly working: boolean }
  | { readonly t: "connect" };
export type PickerEffect =
  | { readonly t: "pick"; readonly id: string }
  | { readonly t: "disconnect"; readonly id: string }
  | { readonly t: "connect" };

export const CLOSED_PICKER: PickerState = { open: false, sure: null };

/** The menu after one press: each choice closes it; only a Disconnect of an agent at work asks first. */
export function pickerStep(s: PickerState, ev: PickerEvent): { readonly state: PickerState; readonly effect: PickerEffect | null } {
  switch (ev.t) {
    case "toggle":
      return { state: s.open ? CLOSED_PICKER : { open: "agents", sure: null }, effect: null };
    case "back":
    case "options":
      return { state: s.open ? { open: ev.t === "back" ? "agents" : "options", sure: null } : s, effect: null };
    case "close":
      return { state: CLOSED_PICKER, effect: null };
    case "pick":
      return { state: CLOSED_PICKER, effect: ev.id == ev.current ? null : { t: "pick", id: ev.id } };
    case "disconnect":
      if (ev.working && s.sure != ev.id) return { state: { open: "agents", sure: ev.id }, effect: null };
      return { state: CLOSED_PICKER, effect: { t: "disconnect", id: ev.id } };
    case "connect":
      return { state: CLOSED_PICKER, effect: { t: "connect" } };
  }
}

/**
 * New conversation (the + in the panel's head, the row of a service's menu): always ask first,
 * in a dialog over the panel (#agent-ask), because the + is one click from the box and ends what the panel shows.
 */
export type NewAsk = "idle" | "asking";
export type NewAskEvent = { readonly t: "new" } | { readonly t: "confirm" } | { readonly t: "cancel" };

/** The question after one press: `start` starts the new conversation now. Only New conversation, while it asks, starts one. */
export function newAskStep(s: NewAsk, ev: NewAskEvent): { readonly state: NewAsk; readonly start: boolean } {
  if (ev.t == "new") return { state: "asking", start: false };
  return { state: "idle", start: ev.t == "confirm" && s == "asking" };
}

/**
 * Connection notice state for a local agent in the panel (client/agent/person-agent.ts). A disconnect shows its notice
 * only after a while (`shown`, CONNECTION_NOTICE_MS): a bridge's socket drops for a second or two at each release, and
 * the pane said "Disconnected" each time. `updating`: the bridge restarts for an update (it said so as it closed).
 */
export type ConnectionState =
  | { readonly at: "none" }
  | { readonly at: "connected"; readonly choice: string; readonly label: string }
  | {
      readonly at: "disconnected";
      readonly choice: string;
      readonly label: string;
      readonly dismissed: boolean;
      readonly shown: boolean;
      readonly updating: boolean;
    }
  | { readonly at: "reconnected"; readonly choice: string; readonly label: string };

export type ConnectionEvent =
  | {
      readonly t: "sync";
      readonly choice: string | null;
      readonly label: string | null;
      readonly disconnected: boolean;
      readonly updating?: boolean;
    }
  | { readonly t: "dismiss" }
  | { readonly t: "remind" }
  /** The wait before a disconnect's notice ended. */
  | { readonly t: "show" }
  | { readonly t: "reconnected-timeout" };

/** The owner's one timer: "schedule-show" (`after` ms on the page's timescale, then "show"), "schedule-clear" (then "reconnected-timeout"), or none. */
export type ConnectionEffect =
  | { readonly t: "schedule-show"; readonly after: number }
  | { readonly t: "schedule-clear" }
  | { readonly t: "cancel-clear" };

/** How long an agent is disconnected before the panel says so (ms, before the page's timescale). */
export const CONNECTION_NOTICE_MS = 5_000;

export const IDLE_CONNECTION: ConnectionState = { at: "none" };

/** What the server's state of the panel (`s`: whole, or a part) says of its local agent's connection. */
export const connectionSync = (s: Partial<AgentState>): ConnectionEvent => {
  const on = s.enabled !== false;
  return {
    t: "sync",
    choice: on ? (s.choice ?? null) : null,
    label: on ? (s.model ?? null) : null,
    disconnected: on && !!s.disconnected,
    updating: on && !!s.updating,
  };
};

/** Pure state machine driving the local agent disconnect/reconnect notice above the composer. */
export function connectionStep(
  s: ConnectionState,
  ev: ConnectionEvent
): { readonly state: ConnectionState; readonly effect: ConnectionEffect | null } {
  if (ev.t == "dismiss") {
    if (s.at == "disconnected") return { state: { ...s, dismissed: true }, effect: null };
    if (s.at == "reconnected") return { state: { at: "connected", choice: s.choice, label: s.label }, effect: { t: "cancel-clear" } };
    return { state: s, effect: null };
  }
  if (ev.t == "remind") {
    if (s.at == "disconnected" && (s.dismissed || !s.shown))
      return { state: { ...s, dismissed: false, shown: true }, effect: s.shown ? null : { t: "cancel-clear" } };
    return { state: s, effect: null };
  }
  if (ev.t == "show") {
    if (s.at == "disconnected" && !s.shown) return { state: { ...s, shown: true }, effect: null };
    return { state: s, effect: null };
  }
  if (ev.t == "reconnected-timeout") {
    if (s.at == "reconnected") return { state: { at: "connected", choice: s.choice, label: s.label }, effect: null };
    return { state: s, effect: null };
  }
  if (!isLocalChoiceId(ev.choice) || !ev.choice) {
    return { state: IDLE_CONNECTION, effect: s.at == "reconnected" || s.at == "disconnected" ? { t: "cancel-clear" } : null };
  }
  const label = ev.label || "Local agent";
  const updating = !!ev.updating;
  if (ev.disconnected) {
    if (s.at == "disconnected" && s.choice == ev.choice) return { state: { ...s, label, updating }, effect: null };
    return {
      state: { at: "disconnected", choice: ev.choice, label, dismissed: false, shown: false, updating },
      effect: { t: "schedule-show", after: CONNECTION_NOTICE_MS },
    };
  }
  if (s.at == "disconnected" && s.choice == ev.choice) {
    if (!s.shown) return { state: { at: "connected", choice: ev.choice, label }, effect: { t: "cancel-clear" } };
    return { state: { at: "reconnected", choice: ev.choice, label }, effect: { t: "schedule-clear" } };
  }
  if (s.at == "reconnected" && s.choice == ev.choice) {
    return { state: { at: "reconnected", choice: ev.choice, label }, effect: null };
  }
  return {
    state: { at: "connected", choice: ev.choice, label },
    effect: s.at == "reconnected" || s.at == "disconnected" ? { t: "cancel-clear" } : null,
  };
}

/**
 * A message half typed in the panel's box belongs to one session: one person's thread with one agent ("embedded", or a
 * connected agent's thread), on one document or outside one. This browser's localStorage keeps one for each session:
 * it is there after a reload, after a look at another session, and in a second tab on the same session, which follows
 * it as it is typed (the storage event). It goes when it is sent, and with its session: a new conversation, an agent
 * that left the menu (endedThreads), the document deleted on the list, a sign-out (forgetDrafts).
 */
const DRAFT = "erga:agent-draft:";
/** The start of the keys of `person`'s sessions on `doc` (null: outside a document): a session's key is this and its thread. */
export const draftScope = (doc: string | null, person: string): string => `${DRAFT}${doc ?? ""}:${person}:`;

/** The key of the session whose half message the box holds; null until the panel knows its thread. */
export type DraftState = string | null;
export type DraftEvent =
  /** The panel shows this session now: `box` is the box's text, `kept` what is kept for the session. */
  | { readonly t: "session"; readonly key: string; readonly box: string; readonly kept: string | null }
  /** The box's text changed in this tab: typed, dictated, or sent. */
  | { readonly t: "typed"; readonly text: string }
  /** Another tab changed what is kept for a session (null: nothing now). */
  | { readonly t: "kept"; readonly key: string; readonly text: string | null }
  /** A session ended. */
  | { readonly t: "ended"; readonly key: string };
export type DraftEffect =
  | { readonly t: "keep"; readonly key: string; readonly text: string | null }
  | { readonly t: "show"; readonly text: string };

export function draftStep(s: DraftState, ev: DraftEvent): { state: DraftState; effects: DraftEffect[] } {
  switch (ev.t) {
    case "session":
      if (ev.key == s) return { state: s, effects: [] };
      // Typed before the panel knew its thread: for this session.
      if (s == null && ev.box) return { state: ev.key, effects: [{ t: "keep", key: ev.key, text: ev.box }] };
      return { state: ev.key, effects: (ev.kept ?? "") == ev.box ? [] : [{ t: "show", text: ev.kept ?? "" }] };
    case "typed":
      return { state: s, effects: s ? [{ t: "keep", key: s, text: ev.text || null }] : [] };
    case "kept":
      return { state: s, effects: ev.key == s ? [{ t: "show", text: ev.text ?? "" }] : [] };
    case "ended":
      return { state: s, effects: [{ t: "keep", key: ev.key, text: null }, ...(ev.key == s ? [{ t: "show" as const, text: "" }] : [])] };
  }
}

/**
 * Of `threads`, the ones that ended: a connected agent's thread whose agent left the menu (`agents`: its connected
 * agents' ids), and an older thread of the agent that `thread`, the one in use, is of.
 */
export const endedThreads = (threads: readonly string[], thread: string, agents: readonly string[]): string[] =>
  threads.filter((t) => {
    if (!isLocalChoiceId(t)) return false;
    const agent = agents.find((a) => t.startsWith(a + ":"));
    return !agent || (thread.startsWith(agent + ":") && t != thread);
  });

/** The threads with a half message kept, of the sessions whose keys start with `scope` (draftScope). */
export function draftThreads(scope: string): string[] {
  try {
    return Object.keys(localStorage).flatMap((k) => (k.startsWith(scope) ? [k.slice(scope.length)] : []));
  } catch {
    return [];
  }
}

/** Forgets the half messages of `doc`'s sessions, or everyone's with no `doc`. */
export function forgetDrafts(doc?: string): void {
  try {
    const start = doc ? `${DRAFT}${doc}:` : DRAFT;
    for (const k of Object.keys(localStorage)) if (k.startsWith(start)) localStorage.removeItem(k);
  } catch {
    /* no storage */
  }
}

/** The agent panel's text size (client/agent/pane-zoom.ts): one for each person, on this browser. */
const paneZoomKey = (person: string) => `erga:agent-zoom:v1:${person}`;
/** The person's kept text size: a level of the menu's (server/pages/agent.ts, PANE_ZOOMS), else 1. */
export function paneZoom(person: string): number {
  try {
    const v = Number(localStorage.getItem(paneZoomKey(person)));
    return v >= 0.8 && v <= 1.5 ? v : 1;
  } catch {
    return 1;
  }
}
export function keepPaneZoom(person: string, level: number): void {
  try {
    if (level == 1) localStorage.removeItem(paneZoomKey(person));
    else localStorage.setItem(paneZoomKey(person), String(level));
  } catch {
    /* private window */
  }
}
