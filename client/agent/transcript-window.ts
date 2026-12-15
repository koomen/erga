// Pure virtual-window layout math for the agent panel's transcript (client/agent/agent-chat.ts).
//
// Short transcripts (<= WINDOW_THRESHOLD visible rows) mount directly with zero spacers so existing DOM structure
// stays untouched. Long transcripts (hundreds or thousands of turns) build only visible rows (never mounting hidden
// folded steps) and mount only the viewport window + overscan, keeping DOM size O(1) for typing, scrolling, streaming,
// and sessionStorage snapshots.

import { dayName, dayStarts, planRoles, stretches, stretchLine, type Log, type LogItem } from "../../contracts/http/agent-log";

/** Below this many visible rows, mount all rows directly with no spacers. */
export const WINDOW_THRESHOLD = 80;
/** Extra vertical pixels rendered above and below the scroll viewport for smooth wheel/trackpad scrolling. */
export const OVERSCAN_PX = 800;
/** Flex gap between direct children of `.agent-log` (client/styles/agent.css). */
export const GAP_PX = 10;
/** Maximum visible rows kept in the `sessionStorage` snapshot for instant reload paint. */
export const DRAWN_MAX_ROWS = 40;

export type RowSpec =
  | { readonly key: string; readonly kind: "day"; readonly before: number; readonly text: string }
  | { readonly key: string; readonly kind: "worked"; readonly from: number; readonly text: string; readonly open: boolean }
  | {
      readonly key: string;
      readonly kind: "item";
      readonly index: number;
      readonly as: "line" | "step" | "whole" | "hidden";
      /**
       * A step right after a step or a "Worked" line, which stands closer to it (`.pull`: agent.css). A mark of the row,
       * not of the row before it in the page, so a row's height with its margins is the same wherever the window starts.
       */
      readonly pull: boolean;
    };

export interface TranscriptPlan {
  readonly roles: readonly ("line" | "step" | "none")[];
  readonly rows: readonly RowSpec[];
  /** Index in `rows` for each visible `log.items[i]`, or -1 if omitted. */
  readonly rowOfItem: readonly number[];
}

/**
 * Builds the ordered list of rows in O(N). Long transcripts (`> WINDOW_THRESHOLD` items) omit folded/hidden steps so
 * collapsed tool calls never occupy DOM nodes or layout height; short transcripts keep them hidden in place.
 */
export function buildRows(
  log: Log,
  open: ReadonlySet<number>,
  now: number,
  includeHidden = log.items.length <= WINDOW_THRESHOLD
): TranscriptPlan {
  const roles = planRoles(log);
  const allStretches = stretches(log, roles);
  const stretchAt = new Map<number, (typeof allStretches)[number]>();
  const stretchOf = new Array<(typeof allStretches)[number] | undefined>(log.items.length);
  for (const s of allStretches) {
    stretchAt.set(s.from, s);
    for (let i = s.from; i < s.to; i++) stretchOf[i] = s;
  }
  const dayAt = new Map<number, string>();
  for (const d of dayStarts(log, now, roles)) dayAt.set(d.i, dayName(d.day, now));

  const rows: RowSpec[] = [];
  const rowOfItem = new Array<number>(log.items.length).fill(-1);
  for (let i = 0; i < log.items.length; i++) {
    const day = dayAt.get(i);
    if (day) rows.push({ key: `d:${i}`, kind: "day", before: i, text: day });
    const st = stretchAt.get(i);
    if (st) {
      const text = stretchLine(st);
      if (text) rows.push({ key: `w:${st.from}`, kind: "worked", from: st.from, text, open: open.has(st.from) });
    }
    const r = roles[i];
    let as: "line" | "step" | "whole" | "hidden";
    if (r == "line") as = "line";
    else if (r == "step") {
      const s = stretchOf[i]!;
      as = s.live ? "step" : open.has(s.from) ? "whole" : "hidden";
    } else as = "hidden";
    if (as != "hidden" || includeHidden) {
      rowOfItem[i] = rows.length;
      const before = rows.at(-1);
      const pull = as != "line" && !!before && (before.kind == "worked" || (before.kind == "item" && before.as != "line"));
      rows.push({ key: `i:${i}`, kind: "item", index: i, as, pull });
    }
  }
  return { roles, rows, rowOfItem };
}

/** Estimated pixel height for a row before it has been mounted and measured (its margins in it, as a measured one's). */
export function estimateRowHeight(row: RowSpec, item?: LogItem): number {
  if (row.kind == "day") return 26;
  if (row.kind == "worked") return 24;
  if (row.as == "hidden") return 0;
  if (item?.kind == "assistant") return Math.min(480, Math.max(56, Math.ceil(item.text.length / 2.6)));
  if (item?.kind == "user") return Math.min(240, Math.max(38, Math.ceil(item.text.length / 3.5)));
  return 28;
}

export interface LayoutMetrics {
  /** Top pixel offset of row `k` (with flex `GAP_PX` between rows); length `rows.length + 1`. */
  readonly offsets: readonly number[];
  /** Total height of all rows including inter-row gaps (0 when empty). */
  readonly total: number;
}

/** Computes cumulative row offsets in O(R) from measured heights + estimates. */
export function computeOffsets(rows: readonly RowSpec[], items: readonly LogItem[], heights: ReadonlyMap<string, number>): LayoutMetrics {
  const n = rows.length;
  const offsets = new Array<number>(n + 1);
  let y = 0;
  for (let i = 0; i < n; i++) {
    offsets[i] = y;
    const row = rows[i];
    const h = heights.get(row.key) ?? estimateRowHeight(row, row.kind == "item" ? items[row.index] : undefined);
    y += h + (i + 1 < n ? GAP_PX : 0);
  }
  offsets[n] = y;
  return { offsets, total: y };
}

export interface WindowRange {
  readonly start: number;
  readonly end: number;
  readonly topPad: number;
  readonly bottomPad: number;
  readonly virtualized: boolean;
}

/** First row index `i` with `offsets[i + 1] > target` (binary search in O(log R)). */
function findRowAt(offsets: readonly number[], count: number, target: number): number {
  if (target <= 0) return 0;
  let lo = 0,
    hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1] <= target) lo = mid + 1;
    else hi = mid;
  }
  return Math.min(lo, count);
}

/**
 * Computes which `[start, end)` slice of `rows` should be mounted in the DOM, plus exact flex-gap-adjusted spacer
 * heights `topPad` and `bottomPad` so total scrollHeight matches `metrics.total`.
 */
export function computeWindow(opts: {
  metrics: LayoutMetrics;
  count: number;
  scrollTop: number;
  clientHeight: number;
  following: boolean;
  overscanPx?: number;
  threshold?: number;
}): WindowRange {
  const { metrics, count, scrollTop, clientHeight, following } = opts;
  const overscan = opts.overscanPx ?? OVERSCAN_PX;
  const threshold = opts.threshold ?? WINDOW_THRESHOLD;
  if (count <= threshold) return { start: 0, end: count, topPad: 0, bottomPad: 0, virtualized: false };

  const viewH = Math.max(clientHeight, 600);
  let start: number;
  let end: number;
  if (following) {
    end = count;
    start = findRowAt(metrics.offsets, count, Math.max(0, metrics.total - viewH - overscan * 2));
  } else {
    const topTarget = Math.max(0, scrollTop - overscan);
    const botTarget = scrollTop + viewH + overscan;
    start = findRowAt(metrics.offsets, count, topTarget);
    end = Math.min(count, findRowAt(metrics.offsets, count, botTarget) + 1);
    if (end <= start) end = Math.min(count, start + 1);
  }

  // With `.agent-log { gap: 10px }`, the top spacer sits before row `start` (gap between spacer and row `start`),
  // so `topPad + GAP_PX == offsets[start]`. Similarly `offsets[end] + bottomPad == total` when `end < count`.
  const topPad = start > 0 ? Math.max(0, metrics.offsets[start] - GAP_PX) : 0;
  const bottomPad = end < count ? Math.max(0, metrics.total - metrics.offsets[end]) : 0;
  return { start, end, topPad, bottomPad, virtualized: true };
}

/** Distance from the bottom (px) within which a downward user scroll counts as returning to the bottom. */
export const BOTTOM_PX = 8;

/**
 * Stick-to-bottom state for `#agent-log`:
 * - `"following"`: keeps the log pinned to the bottom as output streams.
 * - `"reading"`: user scrolled up; streaming deltas and late layout never move `scrollTop`.
 *
 * Any upward user intent (`intent-up` from wheel/trackpad deltaY < 0, touch drag up, ArrowUp/PageUp/Home, scrollbar
 * grab, or a user `scroll` with `scrollTop < lastTop`) immediately transitions to `"reading"` and sets `leaving = true`
 * while still within `BOTTOM_PX`, preventing near-bottom `scroll` events from snapping the user back down.
 * Re-pinning happens only on explicit `"set"` (`on: true`) or when a user downward scroll reaches the bottom.
 */
export interface FollowState {
  readonly mode: "following" | "reading";
  readonly lastTop: number;
  readonly leaving: boolean;
}

export type FollowEvent =
  | { readonly t: "intent-up" }
  | { readonly t: "intent-down"; readonly atBottom: boolean; readonly atTail: boolean }
  | {
      readonly t: "scroll";
      readonly scrollTop: number;
      /** Distance from the bottom edge (`max(0, scrollHeight - clientHeight - scrollTop)`). */
      readonly dist: number;
      readonly atBottom: boolean;
      readonly atTail: boolean;
      readonly programmatic: boolean;
    }
  | { readonly t: "set"; readonly on: boolean; readonly scrollTop: number };

/** The log's "Jump to latest" shows whenever it is read back from its end (agent-chat.ts, showJump): no effect of its own. */
export type FollowEffect = "pin" | "repin";

export function initialFollow(following: boolean, scrollTop = 0): FollowState {
  return { mode: following ? "following" : "reading", lastTop: scrollTop, leaving: false };
}

export function followStep(state: FollowState, ev: FollowEvent): { readonly state: FollowState; readonly effects: FollowEffect[] } {
  switch (ev.t) {
    case "intent-up":
      return { state: { ...state, mode: "reading", leaving: true }, effects: [] };
    case "intent-down":
      if (state.mode == "reading" && ev.atBottom && ev.atTail) {
        return { state: { ...state, mode: "following", leaving: false }, effects: [] };
      }
      return { state: { ...state, leaving: false }, effects: [] };
    case "set":
      if (ev.on) return { state: { mode: "following", lastTop: ev.scrollTop, leaving: false }, effects: ["pin"] };
      return { state: { mode: "reading", lastTop: ev.scrollTop, leaving: false }, effects: [] };
    case "scroll": {
      if (ev.programmatic) return { state: { ...state, lastTop: ev.scrollTop }, effects: [] };
      // When content shrinks (e.g. a stretch folds behind `msg-worked` or `Working…` disappears), the browser clamps
      // `scrollTop` downward while keeping `dist == 0`. That clamp is at the bottom, not an upward user scroll.
      const movedUp = ev.scrollTop < state.lastTop && ev.dist > 0.5;
      const movedDown = ev.scrollTop > state.lastTop;
      if (movedUp) {
        return { state: { mode: "reading", lastTop: ev.scrollTop, leaving: ev.atBottom }, effects: [] };
      }
      if (movedDown) {
        if (ev.atBottom && ev.atTail) {
          return { state: { mode: "following", lastTop: ev.scrollTop, leaving: false }, effects: [] };
        }
        return { state: { ...state, lastTop: ev.scrollTop, leaving: false }, effects: [] };
      }
      // Stationary scroll event or bottom clamp (`dist <= 0.5`): preserve current mode. A clamp under a log that follows
      // may be its content gone for a frame (at its top, if it emptied): `repin` takes it to its end again when the
      // content comes back, with no scroll event of its own (Pete, 15 December: at the top after the tab locked up).
      return {
        state: { ...state, lastTop: ev.scrollTop, leaving: ev.atBottom ? state.leaving : false },
        effects: state.mode == "following" && ev.scrollTop < state.lastTop ? ["repin"] : [],
      };
    }
  }
}
