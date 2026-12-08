// Shared write-coalescing state machine and timer owner, used wherever live edits persist to durable storage
// (browser IndexedDB in page-runtime/room/kept.ts, browser localStorage drafts in client/agent/person-agent.ts,
// and local disk mirror in bridge/core/yjs-sync.ts).
//
// Bursts of edits wait for a short pause (`debounceMs`) bounded by a ceiling during continuous typing (`maxWaitMs`),
// so each burst becomes one write. Urgent writes, hidden tabs, `pagehide`, and explicit `flush()` run at once.

export const COALESCE_DEBOUNCE_MS = 250;
export const COALESCE_MAX_WAIT_MS = 1000;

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

export interface CoalescerOptions {
  /** Pause after the last edit before writing (default 250 ms). */
  debounceMs?: number;
  /** Ceiling between writes during continuous edits (default 1000 ms). */
  maxWaitMs?: number;
  /** Performs one coalesced write pass (synchronous or async). */
  write: () => void | Promise<void>;
  /** When true (e.g. a hidden tab), edits flush immediately without waiting for timers. */
  immediate?: () => boolean;
  /** Optional delay transform (e.g. browser test timescale). */
  delay?: (ms: number) => number;
}

export interface Coalescer {
  /** Marks work pending. Pass `now = true` to flush without waiting. */
  dirty(now?: boolean): void;
  /** Flushes any pending or in-flight write and resolves once idle. Runs synchronously when `write` is synchronous. */
  flush(): Promise<void>;
  /** Cancels waiting timers without writing. */
  discard(): void;
  /** True when nothing is waiting or in flight. */
  readonly idle: boolean;
}

/** Thin timer owner around `coalesceStep`: supports both sync (`localStorage`) and async (IndexedDB, disk) writers. */
export function createCoalescer(opts: CoalescerOptions): Coalescer {
  const debounceMs = opts.debounceMs ?? COALESCE_DEBOUNCE_MS;
  const maxWaitMs = opts.maxWaitMs ?? COALESCE_MAX_WAIT_MS;
  const immediate = opts.immediate ?? (() => false);
  const delay = opts.delay ?? ((n: number) => n);
  let state: CoalesceState = { at: "idle" };
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let maxWaitTimer: ReturnType<typeof setTimeout> | undefined;
  const waiters: (() => void)[] = [];

  const clearTimers = () => {
    clearTimeout(debounceTimer);
    clearTimeout(maxWaitTimer);
    debounceTimer = maxWaitTimer = undefined;
  };

  const resolveIdle = () => {
    if (state.at == "idle" && waiters.length) for (const r of waiters.splice(0)) r();
  };

  const runWrite = () => {
    while (true) {
      let result: void | Promise<void>;
      try {
        result = opts.write();
      } catch {
        result = undefined;
      }
      if (result && typeof (result as Promise<void>).then == "function") {
        void (result as Promise<void>).then(
          () => send({ type: "done", hidden: immediate() }),
          () => send({ type: "done", hidden: immediate() })
        );
        return;
      }
      // Synchronous write finished: step `done` inline so callers like `pagehide` persist before returning.
      const next = coalesceStep(state, { type: "done", hidden: immediate() });
      state = next.state;
      let writeAgain = false;
      for (const fx of next.effects) {
        if (fx == "write") writeAgain = true;
        else applyTimer(fx);
      }
      resolveIdle();
      if (!writeAgain) return;
    }
  };

  const applyTimer = (fx: Exclude<CoalesceEffect, "write">) => {
    if (fx == "clearTimers") clearTimers();
    else if (fx == "startDebounce") {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => send({ type: "debounce" }), delay(debounceMs));
    } else if (fx == "startMaxWait") {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = setTimeout(() => send({ type: "maxWait" }), delay(maxWaitMs));
    }
  };

  const send = (event: CoalesceEvent) => {
    const next = coalesceStep(state, event);
    state = next.state;
    let shouldWrite = false;
    for (const fx of next.effects) {
      if (fx == "write") shouldWrite = true;
      else applyTimer(fx);
    }
    if (shouldWrite) runWrite();
    else resolveIdle();
  };

  return {
    dirty(now = false) {
      send({ type: "dirty", now: now || immediate() });
    },
    flush() {
      send({ type: "flush" });
      if (state.at == "idle") return Promise.resolve();
      return new Promise<void>((r) => waiters.push(r));
    },
    discard() {
      send({ type: "discard" });
    },
    get idle() {
      return state.at == "idle";
    },
  };
}
