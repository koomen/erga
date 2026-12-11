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
