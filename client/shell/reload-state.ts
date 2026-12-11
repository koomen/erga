// Pure decisions for editor frame navigation and reload loops (client/shell/page-frame.ts, main.ts):
//
// 1. Guard against an editor frame reloading in a loop: a frame that asks for a reload (erga-reload) and comes back
//    still wanting one gets at most MAX_RELOADS automatic retries in one burst (within RELOAD_WINDOW_MS of the previous
//    retry). Past that, it stops: the page stays as it is, the user is told in the alerts card, and the cause is logged.
//
//      idle --reload--> counting (tries: 1) [reload]
//      counting --reload (gap >= RELOAD_WINDOW_MS)--> counting (tries: 1) [reload]
//      counting --reload (tries < MAX_RELOADS)--> counting (tries + 1) [reload]
//      counting --reload (tries >= MAX_RELOADS)--> stopped [stop]
//      stopped --reload--> stopped [refuse]
//      any --reset--> idle []
//
// 2. Keep the editor's page path in sync when the frame itself navigates to another page of the document (erga-nav),
//    so erga-hello never tells the new page to edit the previous page (which caused a sourceDigest mismatch loop).
//
// 3. What the person does in the page (erga-activity) holds a release's reload of the tab (client/live/live.ts): every
//    input of theirs, a key or an edit that came with no key (dictation, a paste from the menu, a drop), and their
//    reading (a scroll, the wheel, a touch, a press): a person who reads is not away. A focus doesn't.
//
// No IO here: page-frame.ts and main.ts keep the state and do what these functions return.

/** Automatic frame reloads allowed in one burst before stopping: 2 retries, stop on the 3rd ask. */
export const MAX_RELOADS = 2;

/** Quiet gap (ms) after the previous reload before a new ask starts a fresh burst. */
export const RELOAD_WINDOW_MS = 15_000;

export type ReloadState = { phase: "idle" } | { phase: "counting" | "stopped"; tries: number; lastAt: number };

export type ReloadEvent =
  /** The editor in the frame asked for the page to load again (erga-reload). */
  | { type: "reload"; now: number }
  /** The editor switched to another page of the document. */
  | { type: "reset" };

/**
 * What page-frame.ts does on a step:
 *   reload: reload the frame (?erga-edit).
 *   stop:   refuse the reload, log it, raise an alert for the user, and tell the frame to keep the page as it is.
 *   refuse: already stopped — tell the frame to keep the page as it is, without re-alerting.
 */
export type ReloadEffect = "reload" | "stop" | "refuse";

export const initial: ReloadState = { phase: "idle" };

export function step(s: ReloadState, e: ReloadEvent): { state: ReloadState; effects: ReloadEffect[] } {
  if (e.type == "reset") return { state: initial, effects: [] };
  if (s.phase == "idle") return { state: { phase: "counting", tries: 1, lastAt: e.now }, effects: ["reload"] };
  if (s.phase == "stopped") return { state: s, effects: ["refuse"] };
  if (e.now - s.lastAt >= RELOAD_WINDOW_MS) return { state: { phase: "counting", tries: 1, lastAt: e.now }, effects: ["reload"] };
  if (s.tries < MAX_RELOADS) return { state: { phase: "counting", tries: s.tries + 1, lastAt: e.now }, effects: ["reload"] };
  return { state: { phase: "stopped", tries: s.tries, lastAt: e.now }, effects: ["stop"] };
}

/**
 * Decides the editor's current page when the frame reports `erga-nav`. While editing, the editor follows the frame's
 * page so `erga-mode` always names the page that actually loaded; while viewing (standby), `pagePath` stays on the
 * editor's original page so `here()` and the pencil's reload check keep working.
 */
export function pageForNav(
  editing: boolean,
  currentPath: string,
  navPath: string,
  defaultPath: string
): { path: string; changed: boolean } {
  if (!editing) return { path: currentPath, changed: false };
  const next = navPath || defaultPath;
  return { path: next, changed: next != currentPath };
}

/** What the shell does when the page says the person did something: whether it holds a release's reload, and the chrome's part. */
export function activityDoes(kind: "key" | "edit" | "focus" | "read"): { holds: boolean; chrome: "key" | "hide" | null } {
  if (kind == "key") return { holds: true, chrome: "key" };
  if (kind == "edit") return { holds: true, chrome: "hide" };
  if (kind == "read") return { holds: true, chrome: null };
  return { holds: false, chrome: null };
}
