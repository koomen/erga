// The document's frame loads (initial boot, and reloads on edits that need one) without ever leaving the user on a
// browser error page:
//
// - Live reload (`!deep`): the working page (`old`) stays visible while the new one loads in a hidden frame (`loading`),
//   and takes `old`'s place once it shows the same view (`placed`), or WAIT_MS after it said hello (`up` -> `placing`).
//   A load that finishes silently without speaking (`silent`, e.g. ERR_CONNECTION_CLOSED) retries up to MAX_RETRIES
//   times with backoff; if all retries fail, the dead hidden frame is discarded (`abort`) and `old` stays on screen.
// - Initial load (`boot`) and in-place reload (`deep` or while not settled): starts in `booting`. A silent load retries
//   up to MAX_RETRIES times; if all retries fail, transitions to `failed` and shows Erga's own recovery UI (`fail`)
//   instead of Chrome's error page, until the user clicks Try again (`again`).
//
// One state, and `step`, the one function that says what the viewer does. No IO here: client/inline/viewer-frames.ts
// does what `step` returns.
//
// Trap: a frame's entries in the tab's history go with the frame. A page whose frame has entries of its own (`deep`:
// a link to another of the document's pages was followed in it) loads again in that frame, so Back still works.
//
// Trap: the wait begins when the new page is up (`erga-hello`), never on a silent `load` event. Until `erga-hello`
// arrives, the old page keeps the editor and typed keys, and a dead network error page can never swap over it.

/**
 * `one`: one settled frame shows the page.
 * `booting`: one frame (no `old` behind it) is loading a page we asked for (initial boot or in-place replace).
 * `loading`: a second hidden frame loads the page under `old`.
 * `placing`: that hidden frame said hello (`up`), and has WAIT_MS to show its view (`placed`).
 * `failed`: a `booting` load exhausted retries; Erga's recovery UI is shown.
 * `n` counts loads monotonically; `tries` counts automatic retries already run for load `n`.
 */
export type Swap = { at: "one" | "booting" | "loading" | "placing" | "failed"; n: number; tries: number };

export type SwapEvent =
  /** Initial frame load started (viewer-frame-src.ts). */
  | { type: "boot" }
  /** The page must load again. `deep`: its frame has entries of its own in the tab's history. */
  | { type: "reload"; deep: boolean }
  /** The page of load `n` is up: it said erga-hello. */
  | { type: "up"; n: number }
  /** The page of load `n` shows its view (erga-placed). */
  | { type: "placed"; n: number }
  /** Load `n` answered with an intentional Erga terminal page (404 missing, 503 unavailable, or 403 refused on boot). */
  | { type: "settled"; n: number }
  /** Load `n`'s frame fired `load` cross-origin without speaking (e.g. browser error page on ERR_CONNECTION_CLOSED). */
  | { type: "silent"; n: number }
  /** Load `n`'s frame has a loader that got no worker in time (client/inline/viewer-frames.ts): `silent`, and in `one` too. */
  | { type: "lost"; n: number }
  /** The backoff timer after a silent load elapsed for load `n`. */
  | { type: "retry"; n: number }
  /** WAIT_MS after the page of load `n` was up. */
  | { type: "timeout"; n: number }
  /** The user clicked Try again on Erga's recovery UI. */
  | { type: "again" };

/**
 * `mount`: a new hidden frame with the page, under the one that shows.
 * `replace`: load the page in the current frame (or a fresh hidden clone when `old` exists).
 * `wait`: schedule `timeout` for this load after WAIT_MS.
 * `show`: remove `old` (if any), reveal the new frame, and clear any recovery UI.
 * `backoff`: schedule `retry` for this load after RETRY_MS[tries].
 * `retry`: replace the failed frame with a fresh clone and reload the URL.
 * `abort`: discard the failed hidden frame and restore `old` as `#frame`.
 * `fail`: show Erga's own recovery UI instead of the browser's error page.
 */
export type SwapEffect = "mount" | "replace" | "wait" | "show" | "backoff" | "retry" | "abort" | "fail";

/** The new page shows this long after it is up, placed or not. */
export const WAIT_MS = 4000;

/**
 * A frame's loader (client/inline/parent-fetch-loader.ts) that booted has its worker this long after, or the load
 * counts as `silent`: a fetch of /erga-sw.js that never got an answer left a frame blank for good (release-check,
 * 2026-12-15). Its register and install, with the install's own 4 s wait. A first visit on a network slower than
 * that loads again (the browser's register goes on meanwhile), and after MAX_RETRIES shows the recovery UI.
 */
export const READY_MS = 8000;

/** Automatic retries after a silent failed load before aborting a swap or showing Erga's recovery UI. */
export const MAX_RETRIES = 2;

/** Delay (ms) before each retry attempt (0 = before retry 1, 1 = before retry 2, 2 = grace before abort/fail). */
export const RETRY_MS = [600, 1400, 600] as const;

export const initial: Swap = { at: "one", n: 0, tries: 0 };

export function step(s: Swap, e: SwapEvent): { state: Swap; effects: SwapEffect[] } {
  const none = { state: s, effects: [] };
  switch (e.type) {
    case "boot":
      return { state: { at: "booting", n: s.n + 1, tries: 0 }, effects: [] };
    case "reload":
      if (s.at == "loading" || s.at == "placing") return { state: { at: "loading", n: s.n + 1, tries: 0 }, effects: ["replace"] };
      if (e.deep || s.at == "booting" || s.at == "failed") return { state: { at: "booting", n: s.n + 1, tries: 0 }, effects: ["replace"] };
      return { state: { at: "loading", n: s.n + 1, tries: 0 }, effects: ["mount"] };
    case "up":
      if (e.n != s.n) return none;
      if (s.at == "loading") return { state: { at: "placing", n: s.n, tries: 0 }, effects: ["wait"] };
      if (s.at == "booting") return { state: { at: "one", n: s.n, tries: 0 }, effects: ["show"] };
      return none;
    case "placed":
      return (s.at == "loading" || s.at == "placing") && e.n == s.n ? { state: { at: "one", n: s.n, tries: 0 }, effects: ["show"] } : none;
    case "settled":
      return (s.at == "loading" || s.at == "placing" || s.at == "booting") && e.n == s.n
        ? { state: { at: "one", n: s.n, tries: 0 }, effects: ["show"] }
        : none;
    case "timeout":
      return s.at == "placing" && e.n == s.n ? { state: { at: "one", n: s.n, tries: 0 }, effects: ["show"] } : none;
    case "silent":
      return (s.at == "loading" || s.at == "booting") && e.n == s.n ? { state: s, effects: ["backoff"] } : none;
    case "lost":
      if (e.n != s.n) return none;
      // (A frame that showed its page and then went to the loader: it loads again as at boot, and after the retries
      // shows the recovery UI, never a blank frame.)
      if (s.at == "one") return { state: { at: "booting", n: s.n, tries: 0 }, effects: ["backoff"] };
      return step(s, { type: "silent", n: e.n });
    case "retry":
      if (e.n != s.n) return none;
      if (s.at == "loading")
        return s.tries < MAX_RETRIES
          ? { state: { at: "loading", n: s.n, tries: s.tries + 1 }, effects: ["retry"] }
          : { state: { at: "one", n: s.n, tries: 0 }, effects: ["abort"] };
      if (s.at == "booting")
        return s.tries < MAX_RETRIES
          ? { state: { at: "booting", n: s.n, tries: s.tries + 1 }, effects: ["retry"] }
          : { state: { at: "failed", n: s.n, tries: 0 }, effects: ["fail"] };
      return none;
    case "again":
      return s.at == "failed" ? { state: { at: "booting", n: s.n + 1, tries: 0 }, effects: ["retry"] } : none;
  }
}
