// The person reads the page: a scroll, the wheel, a touch, a press. The shell hears of it at most every READ_MS, as
// activity that holds a release's reload of the tab (client/shell/reload-state.ts, activityDoes): a person who reads
// is not away (client/live/release-state.ts).

import { ms } from "../../shared/browser/timescale";

export const READ_MS = 5000;
export const READS = ["scroll", "wheel", "touchmove", "pointerdown"] as const;

/** Calls `tell` as the person reads in `on`, at most once every READ_MS (scaled, as the shell's times are). */
export function tellReading(on: EventTarget, tell: () => void, now = () => Date.now()): void {
  let at = -Infinity;
  const read = () => {
    if (now() - at < ms(READ_MS)) return;
    at = now();
    tell();
  };
  for (const type of READS) on.addEventListener(type, read, { capture: true, passive: true });
}

/** An input method's word holds a release's reload as a key does, again each COMPOSE_MS while it is open (live.ts: 2.5 s). */
export const COMPOSE_MS = 1000;
export const COMPOSE_MAX = 30_000;

/**
 * Calls `tell` with what the person does while `editing` that the shell can't hear: the focus coming to the page, and
 * an input method's word as it starts, changes and ends, and every COMPOSE_MS while it is open: none of its keys reach
 * the shell, nor its text until it ends (seed 9003 of the re-render hunt, 2026-12-11: the tab reloaded for a release in
 * the middle of a word).
 */
export function tellEditing(on: EventTarget, editing: () => boolean, tell: (kind: "focus" | "key") => void): void {
  let open: ReturnType<typeof setInterval> | undefined;
  const key = () => editing() && tell("key");
  on.addEventListener("focus", () => editing() && tell("focus"), true);
  // (It stops as the word ends, as the window loses the focus or the tab hides (a word whose end never comes), after
  // COMPOSE_MAX at the most, and with the page: it never holds a reload for long.)
  let beats = 0;
  const beat = () => (++beats > COMPOSE_MAX / COMPOSE_MS ? clearInterval(open) : key());
  on.addEventListener("compositionstart", () => (key(), clearInterval(open), (beats = 0), (open = setInterval(beat, COMPOSE_MS))), true);
  on.addEventListener("compositionupdate", () => ((beats = 0), key()), true);
  on.addEventListener("compositionend", () => (clearInterval(open), key()), true);
  for (const type of ["blur", "visibilitychange", "pagehide"]) on.addEventListener(type, () => clearInterval(open));
}
