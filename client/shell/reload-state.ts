// Pure decisions for editor frame navigation and reload loops (client/shell/page-frame.ts, pages.ts):
//
// 1. Guard against an editor frame reloading in a loop: a frame that asks for a reload (erga-reload) and comes back
//    still wanting one gets at most MAX_RELOADS automatic retries in one burst (within RELOAD_WINDOW_MS of the previous
//    retry). Past that, it stops: the page stays as it is, the user is told in the alerts card, and the cause is logged.
//    A reload for a new version of the page's files (`news`: an agent's or another person's change the editor can't
//    show in place) is no retry: it goes at once, every time. Only more than MAX_RENDERS of those in a row, each within
//    RELOAD_WINDOW_MS of the reload before and with no input of the person between (a page whose own script writes its
//    file as it loads: a loop through the server), stop it as a loop does (the hunt's seed 9087, 2026-12-11: an
//    agent's third change of a script in a row was refused, and the page kept the old one). The person's input clears
//    that count, never the retries, and a new version clears neither: a page that fails to load again stops while
//    they type, also with new versions between its asks.
//
//      idle --reload--> counting (tries: 1) [reload]
//      counting --reload (gap >= RELOAD_WINDOW_MS)--> counting (tries: 1) [reload]
//      counting --reload (tries < MAX_RELOADS)--> counting (tries + 1) [reload]
//      counting --reload (tries >= MAX_RELOADS)--> stopped [stop]
//      idle, counting --news--> counting (the same tries, renders + 1; both from 0 after a quiet window) [reload]
//      idle, counting --news (renders > MAX_RENDERS)--> stopped [stop]
//      any --activity--> the same, renders 0
//      stopped --reload, news--> stopped [refuse]
//      any --reset--> idle []
//
// 2. Keep the editor's page path in sync when the frame itself navigates to another page of the document (erga-nav),
//    so erga-hello never tells the new page to edit the previous page (which caused a sourceDigest mismatch loop).
//
// 3. What the person does in the page (erga-activity) holds a release's reload of the tab (client/live/live.ts): every
//    input of theirs, a key or an edit that came with no key (dictation, a paste from the menu, a drop), and their
//    reading (a scroll, the wheel, a touch, a press): a person who reads is not away. A focus doesn't.
//
// No IO here: page-frame.ts and pages.ts keep the state and do what these functions return.

/** Automatic frame reloads allowed in one burst before stopping: 2 retries, stop on the 3rd ask. */
export const MAX_RELOADS = 2;

/** Quiet gap (ms) after the previous reload before a new ask starts a fresh burst. */
export const RELOAD_WINDOW_MS = 15_000;

/** Reloads for new versions in a row, each within RELOAD_WINDOW_MS of the last and with no input of the person between. */
export const MAX_RENDERS = 10;

export type ReloadState = { phase: "idle" | "counting" | "stopped"; tries: number; lastAt: number; renders: number };

export type ReloadEvent =
  /** The editor in the frame asked for the page to load again (erga-reload); `news`: for a new version of its files. */
  | { type: "reload"; now: number; news: boolean }
  /** The person did something in the page. */
  | { type: "activity" }
  /** The editor switched to another page of the document. */
  | { type: "reset" };

/**
 * What page-frame.ts does on a step:
 *   reload: reload the frame (?erga-edit).
 *   stop:   refuse the reload, log it, raise an alert for the user, and tell the frame to keep the page as it is.
 *   refuse: already stopped — tell the frame to keep the page as it is, without re-alerting.
 */
export type ReloadEffect = "reload" | "stop" | "refuse";

export const initial: ReloadState = { phase: "idle", tries: 0, lastAt: Number.NEGATIVE_INFINITY, renders: 0 };

export function step(s: ReloadState, e: ReloadEvent): { state: ReloadState; effects: ReloadEffect[] } {
  if (e.type == "reset") return { state: initial, effects: [] };
  if (e.type == "activity") return { state: { ...s, renders: 0 }, effects: [] };
  if (s.phase == "stopped") return { state: s, effects: ["refuse"] };
  const quiet = e.now - s.lastAt >= RELOAD_WINDOW_MS;
  const tries = quiet ? 0 : s.tries;
  if (e.news) {
    const renders = quiet ? 1 : s.renders + 1;
    if (renders > MAX_RENDERS) return { state: { phase: "stopped", tries: MAX_RENDERS, lastAt: e.now, renders }, effects: ["stop"] };
    return { state: { phase: "counting", tries, lastAt: e.now, renders }, effects: ["reload"] };
  }
  if (tries < MAX_RELOADS)
    return { state: { phase: "counting", tries: tries + 1, lastAt: e.now, renders: s.renders }, effects: ["reload"] };
  return { state: { phase: "stopped", tries, lastAt: e.now, renders: s.renders }, effects: ["stop"] };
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
