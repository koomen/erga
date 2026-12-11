// A page's module script that didn't load (it, or a file it imports, on a network that broke the request), and that
// nothing else can load again (live.js: client/inline/own-files.ts), is loaded again with the page: after 1 s, 4 s,
// then 15 s, then not again. The tries are counted in the tab's sessionStorage, for each script, and forgotten once it
// runs.
//
// Trap: a module that failed to load fails again in the same page, also under another address: Chromium and WebKit
// keep the failure of each file it imports in the page's module map (Firefox fetches again). Measured 2026-12-11 with
// a file that answered 503 once. So the retry is the page loaded again, never the script added again.

export const RETRY_WAITS = [1000, 4000, 15_000];

const key = (script: string) => `erga-module-retry:${script}`;
const tries = (script: string) => {
  try {
    return Number(sessionStorage.getItem(key(script)));
  } catch {
    return RETRY_WAITS.length;
  }
};

/** Loads the page again after the next wait, if any is left (none without a storage to count in: never a loop). */
export function reloadToRetry(script: string): void {
  const n = tries(script);
  const wait = RETRY_WAITS[n];
  if (wait == null) return;
  try {
    sessionStorage.setItem(key(script), String(n + 1));
  } catch {
    return;
  }
  setTimeout(() => location.reload(), wait);
}

/** `script` ran: its next failure starts with the first wait again. */
export function retried(script: string): void {
  try {
    sessionStorage.removeItem(key(script));
  } catch {}
}
