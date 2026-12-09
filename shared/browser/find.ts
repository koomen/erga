// Document-only find state machine, keyboard predicates, status formatting, and substring matching.
// Shared between the viewer's find bar (client/viewer/find.ts) and the document frame's matcher
// (page-runtime/reader/page-find.ts), with zero DOM or IO dependencies so every decision unit-tests directly.

import type { Keys } from "./app-keys";

/** Maximum match ranges collected per search so single-letter queries on huge documents never stall the tab. */
export const FIND_MAX = 5000;

/** Maximum selection length accepted as a pre-fill when opening find. */
export const FIND_SELECTION_MAX = 200;

export interface FindState {
  readonly open: boolean;
  readonly query: string;
  readonly total: number;
  /** Zero-based active match index when total > 0, else -1. */
  readonly index: number;
}

export const INITIAL_FIND: FindState = { open: false, query: "", total: 0, index: -1 };

export type FindEvent =
  | { readonly type: "open"; readonly selection?: string }
  | { readonly type: "query"; readonly query: string }
  | { readonly type: "step"; readonly dir: 1 | -1 }
  | { readonly type: "matches"; readonly query: string; readonly total: number; readonly index: number }
  | { readonly type: "close"; readonly returnFocus: boolean }
  | { readonly type: "frame-loaded" };

export type FindEffect =
  | { readonly do: "focus-input" }
  | { readonly do: "search"; readonly query: string; readonly index: number }
  | { readonly do: "step"; readonly dir: 1 | -1 }
  | { readonly do: "clear" }
  | { readonly do: "focus-doc" };

/** Normalizes a selection string used to pre-fill the find input (single-line, trimmed, bounded). */
export function normalizeSelection(raw: string | undefined): string {
  if (!raw) return "";
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean || clean.length > FIND_SELECTION_MAX) return "";
  return clean;
}

/** Pure state transition for the document find bar. */
export function findStep(state: FindState, event: FindEvent): { readonly state: FindState; readonly effects: readonly FindEffect[] } {
  switch (event.type) {
    case "open": {
      const picked = normalizeSelection(event.selection);
      const query = picked || state.query;
      const next: FindState = {
        open: true,
        query,
        total: picked && picked != state.query ? 0 : state.total,
        index: picked && picked != state.query ? -1 : state.index,
      };
      const effects: FindEffect[] = [{ do: "focus-input" }, { do: "search", query, index: 0 }];
      return { state: next, effects };
    }
    case "query": {
      const query = event.query;
      if (!state.open) return { state, effects: [] };
      if (!query) return { state: { ...state, query: "", total: 0, index: -1 }, effects: [{ do: "search", query: "", index: 0 }] };
      return {
        state: { ...state, query, total: 0, index: -1 },
        effects: [{ do: "search", query, index: 0 }],
      };
    }
    case "step": {
      if (!state.open || !state.query || state.total <= 0) return { state, effects: [] };
      const base = state.index >= 0 && state.index < state.total ? state.index : 0;
      const index = (base + event.dir + state.total) % state.total;
      return {
        state: { ...state, index },
        effects: [{ do: "step", dir: event.dir }],
      };
    }
    case "matches": {
      if (!state.open || event.query != state.query) return { state, effects: [] };
      const total = Math.max(0, Math.floor(event.total));
      const index = total > 0 ? Math.min(Math.max(0, Math.floor(event.index)), total - 1) : -1;
      return { state: { ...state, total, index }, effects: [] };
    }
    case "close": {
      if (!state.open) return { state, effects: [] };
      const effects: FindEffect[] = [{ do: "clear" }];
      if (event.returnFocus) effects.push({ do: "focus-doc" });
      return { state: { ...state, open: false, total: 0, index: -1 }, effects };
    }
    case "frame-loaded": {
      if (!state.open || !state.query) return { state, effects: [] };
      return {
        state: { ...state, total: 0, index: -1 },
        effects: [{ do: "search", query: state.query, index: 0 }],
      };
    }
  }
}

/** Whether `e` is Cmd+F (Mac) or Ctrl+F (non-Mac), without Shift or Alt. */
export function isFindKey(e: Keys, mac: boolean): boolean {
  return (mac ? e.metaKey : e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() == "f";
}

/** Whether `e` is Cmd/Ctrl+G (+1) or Shift+Cmd/Ctrl+G (-1), else 0. */
export function isFindNextKey(e: Keys, mac: boolean): 1 | -1 | 0 {
  if (!(mac ? e.metaKey : e.ctrlKey) || e.altKey || e.key.toLowerCase() != "g") return 0;
  return e.shiftKey ? -1 : 1;
}

/** Visual counter label ("1 of 4", "0 of 0", or "" when empty). */
export function findCounter(query: string, total: number, index: number): string {
  if (!query) return "";
  return `${total > 0 && index >= 0 ? index + 1 : 0} of ${total}`;
}

/** Polite live-region announcement for assistive tech. */
export function findAnnouncement(query: string, total: number, index: number): string {
  if (!query) return "";
  if (total <= 0) return "No matches";
  const current = index >= 0 && index < total ? index + 1 : 1;
  return `${current} of ${total} ${total == 1 ? "match" : "matches"}`;
}

export interface TextSpan {
  readonly start: number;
  readonly end: number;
}

/** Finds non-overlapping case-insensitive occurrences of `query` in `text`, bounded by `limit`. */
export function findOccurrences(text: string, query: string, limit = FIND_MAX): TextSpan[] {
  if (!query || !text || limit <= 0) return [];
  const hay = text.toLowerCase();
  const needle = query.toLowerCase();
  const len = needle.length;
  if (!len) return [];
  const out: TextSpan[] = [];
  let at = hay.indexOf(needle, 0);
  while (at >= 0 && out.length < limit) {
    out.push({ start: at, end: at + len });
    at = hay.indexOf(needle, at + len);
  }
  return out;
}
