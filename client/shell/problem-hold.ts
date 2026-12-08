// Thin browser owner around shared/problem-hold.ts for the editor's problems popup: holds back transient page
// problems that follow an agent's save for DEFAULT_HOLD_MS (scaled by window.__ergaTimescale in tests), clears them
// if a clean save lands within the hold, and raises them immediately when no recent agent save touched the file.

import type { Raise } from "../../shared/browser/alerts";
import { ms } from "../../shared/browser/timescale";
import { DEFAULT_HOLD_MS, emptyHold, holdStep, type HoldEffect, type HoldState } from "../../shared/problem-hold";

export interface ProblemHold {
  /** Records recent external saves seeded from shell `hello` (ages in ms, avoiding clock skew). */
  seedRecent(recent: Record<string, number>): void;
  /** Records a live external save of `paths`; clean files cancel held popups, `broken` files re-hold. */
  externalEdit(paths: readonly string[], broken: readonly string[]): void;
  /** Enqueues a page problem popup: shows immediately unless preceded by a recent external save. */
  enqueue(key: string, paths: readonly string[], alert: Raise): void;
  /** Cancels all held popups (iframe reload or page switch). */
  clear(): void;
}

export function mountProblemHold(show: (alert: Raise) => void): ProblemHold {
  let state: HoldState<Raise> = emptyHold();
  const timers = new Map<number, ReturnType<typeof setTimeout>>();

  const apply = (res: { state: HoldState<Raise>; effects: HoldEffect<Raise>[] }) => {
    state = res.state;
    for (const f of res.effects) {
      if (f.do == "cancel") {
        const t = timers.get(f.id);
        if (t != null) {
          clearTimeout(t);
          timers.delete(f.id);
        }
      } else if (f.do == "schedule") {
        const t = setTimeout(() => {
          timers.delete(f.id);
          apply(holdStep(state, { on: "fire", id: f.id, now: Date.now() }));
        }, f.delayMs);
        timers.set(f.id, t);
      } else if (f.do == "notify") {
        show(f.entry.payload);
      }
    }
  };

  return {
    seedRecent(recent) {
      const now = Date.now();
      for (const [path, ageMs] of Object.entries(recent)) {
        if (typeof ageMs == "number" && ageMs >= 0) {
          apply(holdStep(state, { on: "save", paths: [path], at: now - ageMs, holdMs: ms(DEFAULT_HOLD_MS) }));
        }
      }
    },
    externalEdit(paths, broken) {
      if (!paths.length) return;
      apply(holdStep(state, { on: "save", paths, at: Date.now(), keepHeld: broken, holdMs: ms(DEFAULT_HOLD_MS) }));
    },
    enqueue(key, paths, alert) {
      apply(holdStep(state, { on: "problem", key, paths, now: Date.now(), holdMs: ms(DEFAULT_HOLD_MS), payload: alert }));
    },
    clear() {
      apply(holdStep(state, { on: "clear" }));
    },
  };
}
