// A keeper of a replica in this browser (kept.ts, keepReplica) holds one history: its epoch. Before each write it reads
// the record kept under its name, and writes only beside a record of its own epoch. Its first write replaces any other
// (a replica of an older history, or rows left with no record). After that, another epoch's record, or none (a tab took
// the replica to adopt it into a newer history: collab.ts, adopt), means this keeper's history is gone: it stops for good,
// so its rows never go under another history's record.

/** Before its first write; writing beside its own record; stopped for good. */
export type Keeping = "fresh" | "keeping" | "refused";
/** clear: delete the rows kept under the name. record: write the record of this epoch. add: add the new rows. */
export type KeepEffect = "clear" | "record" | "add";

/**
 * A write: `found` is the epoch of the record under the name (null: none), `base` whether this write brings the room's
 * texts (they go in the record).
 */
export function keepStep(state: Keeping, epoch: string, found: string | null, base: boolean): { state: Keeping; effects: KeepEffect[] } {
  if (state == "refused") return { state, effects: [] };
  if (state == "fresh") return { state: "keeping", effects: found == epoch ? ["record", "add"] : ["clear", "record", "add"] };
  if (found != epoch) return { state: "refused", effects: [] };
  return { state, effects: base ? ["record", "add"] : ["add"] };
}

/**
 * Coalescing writes for a kept replica (kept.ts): edits while the tab is visible wait for a short pause (or at most
 * a max-wait ceiling during steady typing) so each burst becomes one merged IndexedDB write. Initial state, base
 * writes, hidden tabs, `visibilitychange` to hidden, `pagehide`, and `stop(true)` flush at once.
 */
export type CoalesceState = { at: "idle" } | { at: "waiting" } | { at: "flushing"; more: "none" | "dirty" | "urgent" };

export type CoalesceEvent =
  | { type: "dirty"; now: boolean }
  | { type: "flush" }
  | { type: "debounce" }
  | { type: "maxWait" }
  | { type: "done"; hidden: boolean }
  | { type: "discard" };

export type CoalesceEffect = "startDebounce" | "startMaxWait" | "clearTimers" | "write";

export function coalesceStep(state: CoalesceState, event: CoalesceEvent): { state: CoalesceState; effects: CoalesceEffect[] } {
  switch (event.type) {
    case "dirty":
      if (state.at == "idle")
        return event.now
          ? { state: { at: "flushing", more: "none" }, effects: ["write"] }
          : { state: { at: "waiting" }, effects: ["startDebounce", "startMaxWait"] };
      if (state.at == "waiting")
        return event.now
          ? { state: { at: "flushing", more: "none" }, effects: ["clearTimers", "write"] }
          : { state, effects: ["startDebounce"] };
      return { state: { at: "flushing", more: event.now || state.more == "urgent" ? "urgent" : "dirty" }, effects: [] };
    case "flush":
      if (state.at == "waiting") return { state: { at: "flushing", more: "none" }, effects: ["clearTimers", "write"] };
      if (state.at == "flushing" && state.more == "dirty") return { state: { at: "flushing", more: "urgent" }, effects: [] };
      return { state, effects: [] };
    case "debounce":
    case "maxWait":
      if (state.at != "waiting") return { state, effects: [] };
      return { state: { at: "flushing", more: "none" }, effects: ["clearTimers", "write"] };
    case "done":
      if (state.at != "flushing") return { state, effects: [] };
      if (state.more == "urgent" || (state.more == "dirty" && event.hidden))
        return { state: { at: "flushing", more: "none" }, effects: ["write"] };
      if (state.more == "dirty") return { state: { at: "waiting" }, effects: ["startDebounce", "startMaxWait"] };
      return { state: { at: "idle" }, effects: [] };
    case "discard":
      return { state: { at: "idle" }, effects: state.at == "waiting" ? ["clearTimers"] : [] };
  }
}
