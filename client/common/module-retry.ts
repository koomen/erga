// A page's module script that didn't load (it, or a file it imports, on a network that broke the request), and that
// nothing else can load again (live.js: client/inline/own-files.ts), is loaded again with the page: after 1 s, 4 s,
// then 15 s, then not again. The tries are counted in the tab's sessionStorage, for each script, and forgotten once it
// runs; a tab with no storage to count in never loads again from here (it could not stop). The page goes only at a
// quiet moment, as live.js's own reload does: 3 s after the person's last key or pointer, with nothing holding it, once
// the editor has its edits on the server (`Person`).
//
//   tick (wait's end, or a tick later): busy --> a tick later; quiet --> flush
//   flushed: yes --> the page loads again; no --> a tick later
//
// Trap: a module that failed to load fails again in the same page, also under another address: Chromium and WebKit
// keep the failure of each file it imports in the page's module map (Firefox fetches again). Measured 2026-12-11 with
// a file that answered 503 once. So the retry is the page loaded again, never the script added again.

export const RETRY_WAITS = [1000, 4000, 15_000];
/** How long a page's own HTML may stop coming, not all there, before it is cut (own-files.ts). */
export const STALL_MS = 8000;
/** How long after the person's last key or pointer the page may go. */
export const QUIET_MS = 3000;
const TICK_MS = 500;

/** What the page knows of the person and its scripts (own-files.ts). `flushed` answers, and never fails. */
export type Person = { idleMs: () => number; held: () => boolean; flushed: () => Promise<boolean> };
export type GoEvent = { t: "tick"; idleMs: number; held: boolean } | { t: "flushed"; ok: boolean };
export type GoEffect = "later" | "flush" | "reload";

/** What the page does next (no state of its own: a tick comes only while it waits, an answer only after a flush). */
export function goStep(e: GoEvent): GoEffect {
  if (e.t == "tick") return e.held || e.idleMs < QUIET_MS ? "later" : "flush";
  return e.ok ? "reload" : "later";
}

/** A page's own HTML as it comes: how many elements it has, since when. */
export type Stall = { count: number; since: number };
export type StallEvent = { at: number; loading: boolean; count: number };
export type StallEffect = "watch" | "done" | "cut";

/** Each look at the page as it loads: all there (done), still coming (watch), or no new element for STALL_MS (cut). */
export function stallStep(s: Stall, e: StallEvent): { stall: Stall; effect: StallEffect } {
  if (!e.loading) return { stall: s, effect: "done" };
  if (e.count != s.count) return { stall: { count: e.count, since: e.at }, effect: "watch" };
  return { stall: s, effect: e.at - s.since >= STALL_MS ? "cut" : "watch" };
}

const key = (script: string) => `erga-module-retry:${script}`;

/** Loads the page again after the next wait, at a quiet moment, if any wait is left and the tab can count. */
export function reloadToRetry(script: string, person: Person): void {
  let wait: number | undefined;
  try {
    const n = Number(sessionStorage.getItem(key(script)));
    wait = RETRY_WAITS[n];
    if (wait != null) sessionStorage.setItem(key(script), String(n + 1));
  } catch {
    return;
  }
  if (wait == null) return;
  const tick = () => send({ t: "tick", idleMs: person.idleMs(), held: person.held() });
  const run: Record<GoEffect, () => void> = {
    later: () => setTimeout(tick, TICK_MS),
    // (It never fails: a flush that fails is a "no", own-files.ts.)
    flush: () => void person.flushed().then((ok) => send({ t: "flushed", ok })),
    reload: () => location.reload(),
  };
  const send = (e: GoEvent) => run[goStep(e)]();
  setTimeout(tick, wait);
}

/** `script` ran: its next failure starts with the first wait again. */
export function retried(script: string): void {
  try {
    sessionStorage.removeItem(key(script));
  } catch {}
}
