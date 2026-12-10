// Oracles for shared state machines:
//   - shared/coalesce.ts (write-coalescing state machine & timer owner)
//   - shared/problem-hold.ts (problem message sanitization, formatting, dedup keys, and flicker hold-and-clear state machine)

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
import {
  DEFAULT_HOLD_MS,
  emptyHold,
  formatProblemNotice,
  formatSaveTime,
  holdStep,
  problemKey,
  sanitizeProblemMessage,
  type HeldEntry,
  type HoldEffect,
  type HoldEvent,
  type HoldState,
} from "../../../shared/problem-hold.ts";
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

// ============================================================================
// Oracle 2: Problem Formatting & Flicker Hold-and-Clear (`shared/problem-hold.ts`)
// ============================================================================

function modelAddSent(sent: Readonly<Record<string, readonly string[]>>, path: string, key: string): Record<string, readonly string[]> {
  const prev = sent[path] ?? [];
  if (prev.includes(key)) return { ...sent };
  const next = prev.length >= 64 ? [...prev.slice(-63), key] : [...prev, key];
  return { ...sent, [path]: next };
}

function modelHoldStep<T>(state: HoldState<T>, event: HoldEvent<T>): { state: HoldState<T>; effects: HoldEffect<T>[] } {
  if (event.on === "save") {
    if (!event.paths.length) return { state, effects: [] };
    const touched = new Set(event.paths);
    const keep = new Set(event.keepHeld ?? []);
    const saves: Record<string, number> = { ...state.saves };
    const sent: Record<string, readonly string[]> = { ...state.sent };
    for (const p of touched) {
      saves[p] = Math.max(saves[p] ?? 0, event.at);
      delete sent[p];
    }
    const effects: HoldEffect<T>[] = [];
    const held: HeldEntry<T>[] = [];
    let nextId = state.nextId;
    const holdMs = event.holdMs ?? DEFAULT_HOLD_MS;
    for (const entry of state.held) {
      if (!entry.paths.some((p) => touched.has(p))) {
        held.push(entry);
        continue;
      }
      effects.push({ do: "cancel", id: entry.id });
      if (entry.paths.some((p) => keep.has(p))) {
        nextId += 1;
        const updated: HeldEntry<T> = { ...entry, id: nextId, savedAt: event.at, fireAt: event.at + holdMs };
        held.push(updated);
        effects.push({ do: "schedule", id: nextId, delayMs: Math.max(0, holdMs) });
      }
    }
    return { state: { nextId, saves, held, sent }, effects };
  }
  if (event.on === "problem") {
    const paths = event.paths.filter(Boolean);
    const primary = paths[0] ?? "";
    if (state.sent[primary]?.includes(event.key) || state.held.some((h) => h.key === event.key)) {
      return { state, effects: [] };
    }
    let savedAt = event.savedAt ?? 0;
    if (!savedAt) {
      for (const p of paths) {
        const t = state.saves[p] ?? 0;
        if (t > savedAt) savedAt = t;
      }
    }
    const fireAt = savedAt > 0 ? savedAt + event.holdMs : event.now;
    const delayMs = Math.max(0, fireAt - event.now);
    const nextId = state.nextId + 1;
    const entry: HeldEntry<T> = { id: nextId, key: event.key, paths, savedAt, fireAt, payload: event.payload };
    if (delayMs === 0) {
      return {
        state: { ...state, nextId, sent: modelAddSent(state.sent, primary, event.key) },
        effects: [{ do: "notify", entry }],
      };
    }
    return {
      state: { ...state, nextId, held: [...state.held, entry] },
      effects: [{ do: "schedule", id: nextId, delayMs }],
    };
  }
  if (event.on === "fire") {
    const idx = state.held.findIndex((h) => h.id === event.id);
    if (idx < 0) return { state, effects: [] };
    const entry = state.held[idx];
    const held = [...state.held.slice(0, idx), ...state.held.slice(idx + 1)];
    const primary = entry.paths[0] ?? "";
    return {
      state: { ...state, held, sent: modelAddSent(state.sent, primary, entry.key) },
      effects: [{ do: "notify", entry }],
    };
  }
  if (!event.paths) {
    return {
      state: { ...state, held: [], sent: {} },
      effects: state.held.map((h) => ({ do: "cancel" as const, id: h.id })),
    };
  }
  const drop = new Set(event.paths);
  const effects: HoldEffect<T>[] = [];
  const held: HeldEntry<T>[] = [];
  for (const h of state.held) {
    if (h.paths.some((p) => drop.has(p))) effects.push({ do: "cancel", id: h.id });
    else held.push(h);
  }
  const sent: Record<string, readonly string[]> = { ...state.sent };
  for (const p of drop) delete sent[p];
  return { state: { ...state, held, sent }, effects };
}

const HoldActionSchema = Schema.Union([
  Schema.Struct({
    on: Schema.Literal("save"),
    path: Schema.Literals(["a.js", "b.js", "page.html"]),
    atDelta: Schema.Literals([0, 500, 2000]),
    keepHeld: Schema.Boolean,
  }),
  Schema.Struct({
    on: Schema.Literal("problem"),
    key: Schema.Literals(["k1", "k2", "k3"]),
    primary: Schema.Literals(["a.js", "b.js", ""]),
    enclosing: Schema.Literals(["", "page.html"]),
    explicitSavedAt: Schema.Boolean,
    nowDelta: Schema.Literals([0, 1000, 4000]),
  }),
  Schema.Struct({ on: Schema.Literal("fire"), pickFirst: Schema.Boolean }),
  Schema.Struct({ on: Schema.Literal("clear"), scope: Schema.Literals(["all", "a.js", "b.js"]) }),
]);

const HoldHistorySchema = Schema.Struct({
  actions: Schema.Array(HoldActionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(18)),
});
type HoldHistory = typeof HoldHistorySchema.Type;

function runHoldHistory(
  plan: HoldHistory,
  stepper: typeof holdStep<string>
): Array<{ state: HoldState<string>; effects: HoldEffect<string>[] }> {
  let s = emptyHold<string>();
  let now = 10_000;
  const out: Array<{ state: HoldState<string>; effects: HoldEffect<string>[] }> = [];
  for (const a of plan.actions) {
    let ev: HoldEvent<string>;
    if (a.on === "save") {
      now += a.atDelta;
      ev = {
        on: "save",
        paths: [a.path],
        at: now,
        ...(a.keepHeld ? { keepHeld: [a.path], holdMs: 2_000 } : {}),
      };
    } else if (a.on === "problem") {
      now += a.nowDelta;
      ev = {
        on: "problem",
        key: a.key,
        paths: [a.primary, a.enclosing],
        ...(a.explicitSavedAt ? { savedAt: now - 100 } : {}),
        now,
        holdMs: 3_000,
        payload: `${a.key}@${now}`,
      };
    } else if (a.on === "fire") {
      const id = a.pickFirst && s.held.length ? s.held[0].id : 999;
      ev = { on: "fire", id, now };
    } else {
      ev = a.scope === "all" ? { on: "clear" } : { on: "clear", paths: [a.scope] };
    }
    const next = stepper(s, ev);
    s = next.state;
    out.push(next);
  }
  return out;
}

defineOracle({
  id: "shared.problem-hold",
  owns: ["shared/problem-hold.ts"],
  law: {
    id: "SHARED.PROBLEM_FORMAT_AND_HOLD_MACHINE",
    statement:
      "sanitizeProblemMessage/formatSaveTime/formatProblemNotice/problemKey clean, format, and deduplicate problems consistently; holdStep matches the reference flicker hold-and-clear model across save, problem, fire (with 64-entry sent cap), and scoped/full clear.",
    authority: "shared/problem-hold.ts",
  },
  arbitrary: Arbitrary.schema(HoldHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "formatters-dedup-keepheld-and-64-cap",
        enters: ["scheduled", "reheld", "notified", "cleared"],
        history: {
          actions: [
            { on: "save", path: "a.js", atDelta: 500, keepHeld: false },
            { on: "problem", key: "k1", primary: "a.js", enclosing: "page.html", explicitSavedAt: false, nowDelta: 1000 },
            { on: "save", path: "a.js", atDelta: 500, keepHeld: true },
            { on: "fire", pickFirst: true },
            { on: "clear", scope: "a.js" },
          ],
        },
      },
    ],
  },
  states: ["scheduled", "reheld", "notified", "cleared"],
  reached(plan: HoldHistory) {
    const r = new Set<string>();
    for (const a of plan.actions) {
      if (a.on === "save" && a.keepHeld) r.add("reheld");
      if (a.on === "problem") r.add("scheduled");
      if (a.on === "fire") r.add("notified");
      if (a.on === "clear") r.add("cleared");
    }
    return r;
  },
  model(plan: HoldHistory) {
    const ts = Date.UTC(2026, 0, 15, 16, 12, 0);
    const expectedUtc = new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
      timeZone: "UTC",
    }).format(new Date(ts));
    return {
      defaultHoldMs: 3000,
      sanitize: {
        controlsAndSpaces: "hello world !",
        uncaughtTypeErr: "TypeError: bad",
        uncaughtMultiSpace: "ReferenceError: x",
        uncaughtBaseErr: "Uncaught Error: oops",
        uncaughtLowercaseKept: "Uncaught error: keep",
        uncaughtNonWordKept: "Uncaught ErrorExtra: keep",
        uncaughtOtherKept: "Uncaught banana",
        exact300: true,
        over300Trimmed: true,
      },
      saveTime: {
        utcHasZone: true,
        defaultNonEmpty: true,
        badZoneIso: "2026-01-15T16:12:00.000Z",
      },
      notices: {
        pathLineSaved: `[erga] a.js:7 TypeError: x (after your save at ${expectedUtc})`,
        pathOnlyNoSave: "[erga] a.js bad",
        lineOnly: "[erga] line 4 bad",
        pageOnly: "[erga] page bad",
      },
      keys: {
        syntaxUnified: true,
        syntaxExact: "syntax:a.js:5",
        syntaxLineZeroNotUnified: "err:a.js:0:SyntaxError: bad",
        other120Cap: true,
        other120Distinguishes: true,
        otherExact: "err:a.js:3:ReferenceError: foo",
      },
      trace: runHoldHistory(plan, modelHoldStep),
      edges: {
        emptySaveSameRef: true,
        monotonicSaveOk: true,
        enclosingDelay: 2000,
        dupHeldNoop: true,
        negReholdDelay: 0,
        defReholdDelay: 3000,
        afterFireMidKeys: ["enc", "kc"],
        sentBAfterFire: ["kb"],
        scopedClearOk: true,
        cap64Ok: true,
        capAt64Exact: true,
        dupSentNoop: true,
        explicitSavedAtWins: true,
        fireEmptyPathsPrimary: true,
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan: HoldHistory, observe) {
        const s300 = "x".repeat(300);
        const s301 = `${"a".repeat(298)} bc`;
        const sanitize = {
          controlsAndSpaces: sanitizeProblemMessage("  hello\r\n\t\x00world\x1f  \x7f!  "),
          uncaughtTypeErr: sanitizeProblemMessage("Uncaught TypeError: bad"),
          uncaughtMultiSpace: sanitizeProblemMessage("Uncaught   ReferenceError: x"),
          uncaughtBaseErr: sanitizeProblemMessage("Uncaught Error: oops"),
          uncaughtLowercaseKept: sanitizeProblemMessage("Uncaught error: keep"),
          uncaughtNonWordKept: sanitizeProblemMessage("Uncaught ErrorExtra: keep"),
          uncaughtOtherKept: sanitizeProblemMessage("Uncaught banana"),
          exact300: sanitizeProblemMessage(s300) === s300,
          over300Trimmed: sanitizeProblemMessage(s301) === `${"a".repeat(298)}…`,
        };

        const ts = Date.UTC(2026, 0, 15, 16, 12, 0);
        const utcFmt = formatSaveTime(ts, "UTC");
        const defaultFmt = formatSaveTime(ts);
        const badZoneIso = formatSaveTime(ts, "Not/A_Real_Zone");
        const saveTime = {
          utcHasZone: utcFmt.includes("UTC") && utcFmt.includes("4:12"),
          defaultNonEmpty: defaultFmt.length > 0,
          badZoneIso,
        };

        const notices = {
          pathLineSaved: formatProblemNotice({ path: "a.js", line: 7, message: "Uncaught TypeError: x", savedAt: ts }, { timeZone: "UTC" }),
          pathOnlyNoSave: formatProblemNotice({ path: "a.js", line: 0, message: "bad", savedAt: 0 }),
          lineOnly: formatProblemNotice({ path: "", line: 4, message: "bad", savedAt: 0 }),
          pageOnly: formatProblemNotice({ path: "", line: 0, message: "bad", savedAt: 0 }),
        };

        const msg120 = `TypeError: ${"m".repeat(120)}`;
        const keys = {
          syntaxUnified:
            problemKey("a.js", 5, "Uncaught SyntaxError: Unexpected token") === problemKey("a.js", 5, "syntaxerror: missing )"),
          syntaxExact: problemKey("a.js", 5, "Uncaught SyntaxError: Unexpected token"),
          syntaxLineZeroNotUnified: problemKey("a.js", 0, "SyntaxError: bad"),
          other120Cap: problemKey("a.js", 3, `${msg120}EXTRA`) === problemKey("a.js", 3, msg120),
          other120Distinguishes: problemKey("a.js", 3, `${"m".repeat(119)}A`) !== problemKey("a.js", 3, `${"m".repeat(119)}B`),
          otherExact: problemKey("a.js", 3, "Uncaught ReferenceError: foo"),
        };

        const trace = runHoldHistory(plan, holdStep);

        let s = emptyHold<number>();
        const emptySave = holdStep(s, { on: "save", paths: [], at: 100 });
        const emptySaveSameRef = emptySave.state === s && emptySave.effects.length === 0;

        s = holdStep(s, { on: "save", paths: ["a.js"], at: 5000 }).state;
        s = holdStep(s, { on: "save", paths: ["a.js"], at: 2000 }).state;
        const monotonicSaveOk = s.saves["a.js"] === 5000;

        s = holdStep(s, { on: "save", paths: ["page.html"], at: 7000 }).state;
        const pEnclosing = holdStep(s, {
          on: "problem",
          key: "enc",
          paths: ["", "a.js", "page.html"],
          now: 8000,
          holdMs: 3000,
          payload: 1,
        });
        const enclosingDelay = pEnclosing.effects[0]?.do === "schedule" ? pEnclosing.effects[0].delayMs : -1;
        s = pEnclosing.state;

        const dupHeld = holdStep(s, { on: "problem", key: "enc", paths: ["a.js"], now: 8100, holdMs: 3000, payload: 2 });
        const dupHeldNoop = dupHeld.state === s && dupHeld.effects.length === 0;

        const negRehold = holdStep(s, { on: "save", paths: ["a.js"], at: 9000, keepHeld: ["a.js"], holdMs: -50 });
        const negReholdDelay = negRehold.effects[1]?.do === "schedule" ? negRehold.effects[1].delayMs : -1;
        const defRehold = holdStep(s, { on: "save", paths: ["a.js"], at: 9000, keepHeld: ["a.js"] });
        const defReholdDelay = defRehold.effects[1]?.do === "schedule" ? defRehold.effects[1].delayMs : -1;
        s = defRehold.state;

        s = holdStep(s, { on: "save", paths: ["b.js", "c.js"], at: 9000 }).state;
        const pb = holdStep(s, { on: "problem", key: "kb", paths: ["b.js"], now: 9500, holdMs: 3000, payload: 2 });
        s = pb.state;
        const midId = s.held[1].id;
        s = holdStep(s, { on: "problem", key: "kc", paths: ["c.js"], now: 9500, holdMs: 3000, payload: 3 }).state;
        const firedMid = holdStep(s, { on: "fire", id: midId, now: 12500 });
        const afterFireMidKeys = firedMid.state.held.map((h) => h.key);
        const sentBAfterFire = firedMid.state.sent["b.js"];
        const clearedA = holdStep(firedMid.state, { on: "clear", paths: ["a.js"] });
        const scopedClearOk =
          clearedA.effects.length === 1 &&
          clearedA.effects[0].do === "cancel" &&
          clearedA.state.held.map((h) => h.key).join(",") === "kc" &&
          (clearedA.state.sent["b.js"]?.includes("kb") ?? false);

        let cs = emptyHold<number>();
        for (let i = 0; i < 64; i++) {
          cs = holdStep(cs, { on: "problem", key: `k${i}`, paths: ["cap.js"], now: 1000, holdMs: 3000, payload: i }).state;
        }
        const capAt64Exact = (cs.sent["cap.js"]?.length ?? 0) === 64 && cs.sent["cap.js"]?.[0] === "k0";
        cs = holdStep(cs, { on: "problem", key: "k64", paths: ["cap.js"], now: 1000, holdMs: 3000, payload: 64 }).state;
        cs = holdStep(cs, { on: "problem", key: "k65", paths: ["cap.js"], now: 1000, holdMs: 3000, payload: 65 }).state;
        const capSent = cs.sent["cap.js"] ?? [];
        const cap64Ok = capSent.length === 64 && capSent[0] === "k2" && capSent[63] === "k65";
        const dupSent = holdStep(cs, { on: "problem", key: "k65", paths: ["cap.js"], now: 1000, holdMs: 3000, payload: 99 });
        const dupSentNoop = dupSent.state === cs && dupSent.effects.length === 0;

        // Explicit savedAt < state.saves[path] must be kept (kills `if (!savedAt) -> if (true)`).
        let es = holdStep(emptyHold<number>(), { on: "save", paths: ["x.js"], at: 9000 }).state;
        const expP = holdStep(es, { on: "problem", key: "exp", paths: ["x.js"], savedAt: 5000, now: 6000, holdMs: 3000, payload: 1 });
        const explicitSavedAtWins =
          expP.state.held[0]?.savedAt === 5000 && expP.effects[0]?.do === "schedule" && expP.effects[0].delayMs === 2000;

        // Fire held entry with empty paths[] uses primary "" in sent[""].
        const emptyHeld = holdStep(emptyHold<number>(), {
          on: "problem",
          key: "empty-p",
          paths: [],
          savedAt: 5000,
          now: 6000,
          holdMs: 3000,
          payload: 1,
        }).state;
        const firedEmpty = holdStep(emptyHeld, { on: "fire", id: emptyHeld.held[0].id, now: 9000 });
        const fireEmptyPathsPrimary = (firedEmpty.state.sent[""]?.includes("empty-p") ?? false) && !("undefined" in firedEmpty.state.sent);

        observe("hold", {
          defaultHoldMs: DEFAULT_HOLD_MS,
          sanitize,
          saveTime,
          notices,
          keys,
          trace,
          edges: {
            emptySaveSameRef,
            monotonicSaveOk,
            enclosingDelay,
            dupHeldNoop,
            negReholdDelay,
            defReholdDelay,
            afterFireMidKeys,
            sentBAfterFire,
            scopedClearOk,
            cap64Ok,
            capAt64Exact,
            dupSentNoop,
            explicitSavedAtWins,
            fireEmptyPathsPrimary,
          },
        });
      },
    },
  ],
  check(_p, trace, expected) {
    return differs("SHARED.PROBLEM_FORMAT_AND_HOLD_MACHINE", "hold", obsOf(trace, "hold"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-unbounded-sent-list",
      law: "SHARED.PROBLEM_FORMAT_AND_HOLD_MACHINE",
      history: "formatters-dedup-keepheld-and-64-cap",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "hold"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  edges: { ...((o.value as Record<string, unknown>).edges as Record<string, unknown>), cap64Ok: false },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});
