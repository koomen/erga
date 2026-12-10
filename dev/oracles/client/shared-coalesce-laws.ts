// The Client oracle's law for shared/coalesce.ts (write-coalescing state machine & timer owner). (It was among the
// laws of the shared pure logic, with the Edits oracle.)

import { Arbitrary, Schema } from "effect";
import {
  COALESCE_DEBOUNCE_MS,
  COALESCE_MAX_WAIT_MS,
  coalesceStep,
  createCoalescer,
  type CoalesceEffect,
  type CoalesceEvent,
  type CoalesceState,
} from "../../../shared/coalesce.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ============================================================================
// Oracle 1: Write Coalescing State Machine & Timer Owner (`shared/coalesce.ts`)
// ============================================================================

function modelCoalesceStep(state: CoalesceState, event: CoalesceEvent): { state: CoalesceState; effects: CoalesceEffect[] } {
  if (event.type === "dirty") {
    if (state.at === "idle") {
      return event.now
        ? { state: { at: "flushing", more: "none" }, effects: ["write"] }
        : { state: { at: "waiting" }, effects: ["startDebounce", "startMaxWait"] };
    }
    if (state.at === "waiting") {
      return event.now
        ? { state: { at: "flushing", more: "none" }, effects: ["clearTimers", "write"] }
        : { state, effects: ["startDebounce"] };
    }
    return { state: { at: "flushing", more: event.now || state.more === "urgent" ? "urgent" : "dirty" }, effects: [] };
  }
  if (event.type === "flush") {
    if (state.at === "waiting") return { state: { at: "flushing", more: "none" }, effects: ["clearTimers", "write"] };
    if (state.at === "flushing" && state.more === "dirty") return { state: { at: "flushing", more: "urgent" }, effects: [] };
    return { state, effects: [] };
  }
  if (event.type === "debounce" || event.type === "maxWait") {
    if (state.at !== "waiting") return { state, effects: [] };
    return { state: { at: "flushing", more: "none" }, effects: ["clearTimers", "write"] };
  }
  if (event.type === "done") {
    if (state.at !== "flushing") return { state, effects: [] };
    if (state.more === "urgent" || (state.more === "dirty" && event.hidden)) {
      return { state: { at: "flushing", more: "none" }, effects: ["write"] };
    }
    if (state.more === "dirty") return { state: { at: "waiting" }, effects: ["startDebounce", "startMaxWait"] };
    return { state: { at: "idle" }, effects: [] };
  }
  return { state: { at: "idle" }, effects: state.at === "waiting" ? ["clearTimers"] : [] };
}

const CoalesceEventSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("dirty"), now: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("flush") }),
  Schema.Struct({ type: Schema.Literal("debounce") }),
  Schema.Struct({ type: Schema.Literal("maxWait") }),
  Schema.Struct({ type: Schema.Literal("done"), hidden: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("discard") }),
]);

const CoalesceHistorySchema = Schema.Struct({
  events: Schema.Array(CoalesceEventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});
type CoalesceHistory = typeof CoalesceHistorySchema.Type;

interface FakeTimerEntry {
  id: number;
  ms: number;
  fn: () => void;
  cleared: boolean;
}

/** Deterministic zero-sleep timer stub so createCoalescer tests never pause or time out. */
async function withFakeTimers<T>(
  run: (timers: { list: FakeTimerEntry[]; fire: (id: number) => void; active: () => FakeTimerEntry[] }) => Promise<T>
): Promise<T> {
  const origSet = globalThis.setTimeout;
  const origClear = globalThis.clearTimeout;
  let nextId = 1;
  const list: FakeTimerEntry[] = [];
  const byId = new Map<number, FakeTimerEntry>();

  (globalThis as unknown as { setTimeout: unknown }).setTimeout = (fn: () => void, ms?: number) => {
    const entry: FakeTimerEntry = { id: nextId++, ms: ms ?? 0, fn, cleared: false };
    list.push(entry);
    byId.set(entry.id, entry);
    return entry.id as unknown as ReturnType<typeof setTimeout>;
  };
  (globalThis as unknown as { clearTimeout: unknown }).clearTimeout = (id?: ReturnType<typeof setTimeout>) => {
    const entry = byId.get(id as unknown as number);
    if (entry) entry.cleared = true;
  };

  try {
    return await run({
      list,
      fire(id: number) {
        const e = byId.get(id);
        if (e && !e.cleared) {
          e.cleared = true;
          e.fn();
        }
      },
      active() {
        return list.filter((e) => !e.cleared);
      },
    });
  } finally {
    globalThis.setTimeout = origSet;
    globalThis.clearTimeout = origClear;
  }
}

async function flushMicrotasks(n = 12): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

async function settledFlag(p: Promise<void>): Promise<boolean> {
  let done = false;
  void p.then(() => {
    done = true;
  });
  await flushMicrotasks();
  return done;
}

defineOracle({
  id: "shared.coalesce-machine",
  owns: ["shared/coalesce.ts"],
  law: {
    id: "SHARED.COALESCE_MACHINE_AND_OWNER",
    statement:
      "coalesceStep matches the reference state machine across every (state, event) pair and random trace; createCoalescer honors default/custom delays, cancels superseded timers, handles re-entrant sync writes and sync/async errors without wedging, and resolves flush() waiters exactly when idle.",
    authority: "shared/coalesce.ts",
  },
  arbitrary: Arbitrary.schema(CoalesceHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "all-40-pairs-and-owner",
        enters: ["waiting", "flushing-dirty", "flushing-urgent", "done-hidden", "discard"],
        history: {
          events: [
            { type: "dirty", now: false },
            { type: "dirty", now: false },
            { type: "debounce" },
            { type: "dirty", now: false },
            { type: "flush" },
            { type: "done", hidden: false },
            { type: "dirty", now: false },
            { type: "done", hidden: true },
            { type: "done", hidden: false },
            { type: "dirty", now: false },
            { type: "discard" },
          ],
        },
      },
    ],
  },
  states: ["waiting", "flushing-dirty", "flushing-urgent", "done-hidden", "discard"],
  reached(plan: CoalesceHistory) {
    const r = new Set<string>();
    let s: CoalesceState = { at: "idle" };
    for (const e of plan.events) {
      if (s.at === "flushing" && s.more === "dirty" && e.type === "done" && e.hidden) r.add("done-hidden");
      if (e.type === "discard") r.add("discard");
      s = modelCoalesceStep(s, e).state;
      if (s.at === "waiting") r.add("waiting");
      if (s.at === "flushing" && s.more === "dirty") r.add("flushing-dirty");
      if (s.at === "flushing" && s.more === "urgent") r.add("flushing-urgent");
    }
    return r;
  },
  model(plan: CoalesceHistory) {
    let ms: CoalesceState = { at: "idle" };
    const traceExpected: Array<{ state: CoalesceState; effects: CoalesceEffect[] }> = [];
    for (const ev of plan.events) {
      const mn = modelCoalesceStep(ms, ev);
      ms = mn.state;
      traceExpected.push(mn);
    }
    return {
      constants: { debounce: 250, maxWait: 1000 },
      tableMismatches: [] as string[],
      trace: traceExpected,
      owner: {
        idle0: true,
        idleAfterDirty: false,
        firstDelays: [250, 1000],
        debounceResetClearedOld: true,
        maxWaitStillActive: true,
        afterMaxWait: { writes: 1, idle: true, activeTimers: 0 },
        afterDebounce: { writes: 2, idle: true, activeTimers: 0 },
        afterDiscard: { writes: 2, idle: true, activeTimers: 0 },
        flushIdleDone: true,
        flushWaitingDone: true,
        afterFlushWaiting: { writes: 3, idle: true, activeTimers: 0 },
        afterReentrantUrgent: { syncCalls: 2, idle: false, delays: [100, 600] },
        afterSyncThrow: { syncCalls: 3, idle: true, flushAfterThrowDone: true },
        afterHiddenDirty: { syncCalls: 4, idle: true },
        asyncMidIdle: false,
        w1BeforeResolve: false,
        secondStarted: true,
        w1MidSecond: false,
        w1AfterReject: true,
        w2AfterReject: true,
        asyncIdleAfterReject: true,
        hiddenStartedFourth: true,
        nonHiddenScheduled: { count: 4, delays: [40, 200], idle: false },
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan: CoalesceHistory, observe) {
        const states: CoalesceState[] = [
          { at: "idle" },
          { at: "waiting" },
          { at: "flushing", more: "none" },
          { at: "flushing", more: "dirty" },
          { at: "flushing", more: "urgent" },
        ];
        const events: CoalesceEvent[] = [
          { type: "dirty", now: false },
          { type: "dirty", now: true },
          { type: "flush" },
          { type: "debounce" },
          { type: "maxWait" },
          { type: "done", hidden: false },
          { type: "done", hidden: true },
          { type: "discard" },
        ];
        const tableMismatches: string[] = [];
        for (const st of states) {
          for (const ev of events) {
            const actual = coalesceStep(st, ev);
            const expected = modelCoalesceStep(st, ev);
            if (JSON.stringify(actual) !== JSON.stringify(expected)) {
              tableMismatches.push(`${JSON.stringify(st)} + ${JSON.stringify(ev)}`);
            }
          }
        }

        let rs: CoalesceState = { at: "idle" };
        const trace: Array<{ state: CoalesceState; effects: CoalesceEffect[] }> = [];
        for (const ev of plan.events) {
          const rn = coalesceStep(rs, ev);
          rs = rn.state;
          trace.push(rn);
        }
        if (tableMismatches.length > 0) {
          observe("coalesce", {
            constants: { debounce: COALESCE_DEBOUNCE_MS, maxWait: COALESCE_MAX_WAIT_MS },
            tableMismatches,
            trace,
            owner: null,
          });
          return;
        }

        const owner = await withFakeTimers(async (timers) => {
          let writes1 = 0;
          const c1 = createCoalescer({
            write: () => {
              writes1++;
            },
          });
          const idle0 = c1.idle;
          c1.dirty();
          const idleAfterDirty = c1.idle;
          const firstDelays = timers.active().map((t) => t.ms);
          const firstDebounceId = timers.active()[0]?.id ?? -1;
          const firstMaxWaitId = timers.active()[1]?.id ?? -1;
          c1.dirty();
          const debounceResetClearedOld = timers.list.find((t) => t.id === firstDebounceId)?.cleared ?? false;
          const maxWaitStillActive = !timers.list.find((t) => t.id === firstMaxWaitId)?.cleared;
          timers.fire(firstMaxWaitId);
          const afterMaxWait = { writes: writes1, idle: c1.idle, activeTimers: timers.active().length };

          c1.dirty();
          const debId = timers.active().find((t) => t.ms === 250)?.id ?? -1;
          timers.fire(debId);
          const afterDebounce = { writes: writes1, idle: c1.idle, activeTimers: timers.active().length };

          c1.dirty();
          c1.discard();
          const afterDiscard = { writes: writes1, idle: c1.idle, activeTimers: timers.active().length };

          const flushIdleDone = await settledFlag(c1.flush());
          c1.dirty();
          const flushWaitingDone = await settledFlag(c1.flush());
          const afterFlushWaiting = { writes: writes1, idle: c1.idle, activeTimers: timers.active().length };

          let syncCalls = 0;
          let hidden = false;
          const c2 = createCoalescer({
            debounceMs: 50,
            maxWaitMs: 300,
            immediate: () => hidden,
            delay: (ms) => ms * 2,
            write: () => {
              syncCalls++;
              if (syncCalls === 1) c2.dirty(true);
              else if (syncCalls === 2) c2.dirty(false);
              else if (syncCalls === 3) throw new Error("sync boom");
            },
          });
          c2.dirty(true);
          const afterReentrantUrgent = { syncCalls, idle: c2.idle, delays: timers.active().map((t) => t.ms) };
          const flushAfterThrowDone = await settledFlag(c2.flush());
          const afterSyncThrow = { syncCalls, idle: c2.idle, flushAfterThrowDone };

          hidden = true;
          c2.dirty();
          const afterHiddenDirty = { syncCalls, idle: c2.idle };

          const deferreds: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
          let asyncHidden = false;
          const c3 = createCoalescer({
            debounceMs: 40,
            maxWaitMs: 200,
            immediate: () => asyncHidden,
            write: () =>
              new Promise<void>((resolve, reject) => {
                deferreds.push({ resolve, reject });
              }),
          });
          c3.dirty(true);
          const asyncMidIdle = c3.idle;
          c3.dirty(false);
          const w1 = c3.flush();
          const w2 = c3.flush();
          const w1BeforeResolve = await settledFlag(w1);
          deferreds[0].resolve();
          await flushMicrotasks();
          const secondStarted = deferreds.length === 2;
          const w1MidSecond = await settledFlag(w1);
          deferreds[1].reject(new Error("async boom"));
          const w1AfterReject = await settledFlag(w1);
          const w2AfterReject = await settledFlag(w2);
          const asyncIdleAfterReject = c3.idle;

          c3.dirty(true);
          c3.dirty(false);
          asyncHidden = true;
          deferreds[2].resolve();
          await flushMicrotasks();
          const hiddenStartedFourth = deferreds.length === 4;
          asyncHidden = false;
          c3.dirty(false);
          deferreds[3].resolve();
          await flushMicrotasks();
          const nonHiddenScheduled = { count: deferreds.length, delays: timers.active().map((t) => t.ms), idle: c3.idle };
          c3.discard();

          return {
            idle0,
            idleAfterDirty,
            firstDelays,
            debounceResetClearedOld,
            maxWaitStillActive,
            afterMaxWait,
            afterDebounce,
            afterDiscard,
            flushIdleDone,
            flushWaitingDone,
            afterFlushWaiting,
            afterReentrantUrgent,
            afterSyncThrow,
            afterHiddenDirty,
            asyncMidIdle,
            w1BeforeResolve,
            secondStarted,
            w1MidSecond,
            w1AfterReject,
            w2AfterReject,
            asyncIdleAfterReject,
            hiddenStartedFourth,
            nonHiddenScheduled,
          };
        });

        observe("coalesce", {
          constants: { debounce: COALESCE_DEBOUNCE_MS, maxWait: COALESCE_MAX_WAIT_MS },
          tableMismatches,
          trace,
          owner,
        });
      },
    },
  ],
  check(_p, trace, expected) {
    return differs("SHARED.COALESCE_MACHINE_AND_OWNER", "coalesce", obsOf(trace, "coalesce"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-wedged-async-rejection",
      law: "SHARED.COALESCE_MACHINE_AND_OWNER",
      history: "all-40-pairs-and-owner",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "coalesce"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  owner: {
                    ...((o.value as Record<string, unknown>).owner as Record<string, unknown>),
                    w1AfterReject: false,
                  },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});
