// Erga Oracles for Shared Browser Offline, Unsaved, Save-Mark & Alerts:
//   - shared/browser/offline-state.ts (dual real <-> toy)
//   - shared/browser/unsaved.ts (dual real <-> toy + async watchUnsaved)
//   - shared/browser/save-mark.ts (dual real <-> toy)
//   - shared/browser/alerts.ts (dual real <-> toy + readMessage)

import { Arbitrary, Schema } from "effect";
import {
  DISMISS,
  FIX,
  headline,
  initial as alertInitial,
  problems,
  progress,
  readMessage,
  running,
  said,
  step as alertStep,
  view as alertView,
  type Effect as AlertEffect,
  type Event as AlertEvent,
  type Row as AlertRow,
  type State as AlertState,
} from "../../../shared/browser/alerts.ts";
import { offlineStep, type Offline, type OfflineEffect, type OfflineEvent } from "../../../shared/browser/offline-state.ts";
import {
  failures,
  initial as saveInitial,
  markOf,
  step as saveStep,
  type Effect as SaveEffect,
  type Event as SaveEvent,
  type State as SaveState,
} from "../../../shared/browser/save-mark.ts";
import {
  unsavedStart,
  unsavedStep,
  watchUnsaved,
  type Unsaved,
  type UnsavedEffect,
  type UnsavedEvent,
} from "../../../shared/browser/unsaved.ts";
import { defineOracle, differs, type Observation, pass, scheduleFrom, violation } from "../index.ts";
import {
  TOY_ALERT_INITIAL,
  TOY_SAVE_INITIAL,
  TOY_UNSAVED_START,
  toyAlertProblems,
  toyAlertSaid,
  toyAlertStep,
  toyAlertView,
  toyFailures,
  toyMarkOf,
  toyOfflineStep,
  toySaveStep,
  toyUnsavedStep,
} from "./toy.ts";

const obsOf = (trace: readonly Observation[], cp: string) => trace.find((o) => o.checkpoint === cp)?.value;

// ===========================================================================
// ORACLE 1: Offline sign-out (`shared/browser/offline-state.ts`)
// ===========================================================================

const OfflineHistorySchema = Schema.Struct({
  init: Schema.Literals(["keeping", "signed-out"]),
  events: Schema.Array(Schema.Literals(["sign-in", "sign-out", "write", "wrote"])).check(Schema.isMinLength(1), Schema.isMaxLength(14)),
});
type OfflineHistory = typeof OfflineHistorySchema.Type;

function runOffline(plan: OfflineHistory, stepFn: typeof offlineStep, obs?: (cp: string, v: unknown) => void) {
  let s: Offline = plan.init;
  const steps: { ev: OfflineEvent; state: Offline; effects: OfflineEffect[] }[] = [];
  for (const ev of plan.events) {
    const r = stepFn(s, ev);
    s = r.state;
    steps.push({ ev, state: s, effects: r.effects });
    if (obs) {
      if (r.effects.includes("mark")) obs("reach", "mark");
      if (r.effects.includes("unmark")) obs("reach", "unmark");
      if (r.effects.includes("write")) obs("reach", "write");
      if (r.effects.includes("undo")) obs("reach", "undo");
    }
  }
  if (obs) obs("steps", steps);
  return steps;
}

defineOracle<OfflineHistory, OfflineHistory, ReturnType<typeof runOffline>>({
  id: "shared.browser.offline-state",
  owns: ["shared/browser/offline-state.ts"],
  law: {
    id: "shared.browser.offline-state.law",
    statement:
      "Sign-out marks before clearing; while signed-out no write is allowed and any write that lands (wrote) is undone immediately; sign-in unmarks only when transitioning from signed-out.",
    authority: "shared/browser/offline-state.ts",
  },
  arbitrary: Arbitrary.schema(OfflineHistorySchema),
  histories: {
    fixedSeeds: [101],
    runs: 30,
    fixed: [
      {
        name: "sign-out-write-undo-sign-in",
        enters: ["mark", "unmark", "write", "undo"],
        history: { init: "keeping", events: ["write", "wrote", "sign-in", "sign-out", "sign-out", "write", "wrote", "sign-in", "write"] },
      },
    ],
  },
  states: ["mark", "unmark", "write", "undo"],
  model: (p) => runOffline(p, toyOfflineStep),
  targets: [
    { name: "real", kind: "real", drive: (p, obs) => void runOffline(p, offlineStep, obs) },
    { name: "toy", kind: "toy", drive: (p, obs) => void runOffline(p, toyOfflineStep, obs) },
  ],
  differential: { against: ["real", "toy"], project: (t) => obsOf(t, "steps") },
  check: (_plan, trace, expected) =>
    differs("shared.browser.offline-state.law", "steps", obsOf(trace, "steps"), expected, "offline-state diverged from model") ?? pass,
  determinism: true,
});

// ===========================================================================
// ORACLE 2: Unsaved edits (`shared/browser/unsaved.ts`)
// ===========================================================================

const UnsavedHistorySchema = Schema.Struct({
  events: Schema.Array(
    Schema.Union([
      Schema.Struct({ t: Schema.Literal("edit") }),
      Schema.Struct({ t: Schema.Literal("grace"), nDelta: Schema.Literals([-1, 0, 1]) }),
      Schema.Struct({ t: Schema.Literal("saved") }),
    ])
  ).check(Schema.isMinLength(1), Schema.isMaxLength(14)),
  watchScenario: Schema.Literals(["stop-before-grace", "edit-during-flush", "persisted-error", "grace-then-save"]),
  choices: Schema.Array(Schema.Literals([0, 1, 2])).check(Schema.isMaxLength(6)),
});
type UnsavedHistory = typeof UnsavedHistorySchema.Type;

function runUnsavedPure(plan: UnsavedHistory, start: Unsaved, stepFn: typeof unsavedStep, obs?: (cp: string, v: unknown) => void) {
  let s = start;
  const steps: { ev: UnsavedEvent; state: Unsaved; effects: UnsavedEffect[] }[] = [];
  for (const raw of plan.events) {
    const ev: UnsavedEvent = raw.t === "grace" ? { t: "grace", n: s.n + raw.nDelta } : raw;
    const r = stepFn(s, ev);
    s = r.state;
    steps.push({ ev, state: s, effects: r.effects });
    if (obs) {
      if (s.at === "saving") obs("reach", "saving");
      if (s.at === "error") obs("reach", "error");
      if (s.at === "saved" && ev.t === "saved") obs("reach", "saved");
    }
  }
  if (obs) obs("steps", steps);
  return steps;
}

defineOracle<UnsavedHistory, UnsavedHistory, ReturnType<typeof runUnsavedPure>>({
  id: "shared.browser.unsaved",
  owns: ["shared/browser/unsaved.ts"],
  law: {
    id: "shared.browser.unsaved.law",
    statement:
      "unsavedStep ignores stale grace timers and tracks monotonic n; watchUnsaved never emits mark('error') or writes sessionStorage after stop() and never prematurely marks saved when a newer edit arrives while flushed() is in flight.",
    authority: "shared/browser/unsaved.ts",
  },
  arbitrary: Arbitrary.schema(UnsavedHistorySchema),
  histories: {
    fixedSeeds: [201],
    runs: 30,
    fixed: [
      {
        name: "stop-before-grace-and-stale-grace",
        enters: ["saving", "error", "saved"],
        history: {
          events: [{ t: "edit" }, { t: "saved" }, { t: "edit" }, { t: "grace", nDelta: -1 }, { t: "grace", nDelta: 0 }, { t: "saved" }],
          watchScenario: "stop-before-grace",
          choices: [0, 1],
        },
      },
      {
        name: "edit-during-inflight-flush",
        enters: ["saving", "saved"],
        history: { events: [{ t: "edit" }, { t: "saved" }], watchScenario: "edit-during-flush", choices: [0, 1] },
      },
      {
        name: "persisted-error-reload",
        enters: ["saving", "error", "saved"],
        history: { events: [{ t: "edit" }, { t: "grace", nDelta: 0 }, { t: "saved" }], watchScenario: "persisted-error", choices: [0] },
      },
      {
        name: "grace-fires-persists-then-recovers",
        enters: ["saving", "error", "saved"],
        history: {
          events: [{ t: "saved" }, { t: "grace", nDelta: 0 }, { t: "edit" }, { t: "grace", nDelta: 0 }, { t: "saved" }],
          watchScenario: "grace-then-save",
          choices: [0],
        },
      },
    ],
  },
  states: ["saving", "error", "saved"],
  model: (p) => runUnsavedPure(p, TOY_UNSAVED_START, toyUnsavedStep),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, obs) {
        runUnsavedPure(plan, unsavedStart, unsavedStep, obs);
        const sched = scheduleFrom(plan.choices);
        const store = new Map<string, string>();
        if (plan.watchScenario === "persisted-error") store.set("erga:unsaved:doc1", "1");
        const timers = new Map<number, { fn: () => void; ms: number }>();
        let tid = 0;
        const marks: string[] = [];
        const win = {
          sessionStorage: {
            getItem: (k: string) => store.get(k) ?? null,
            setItem: (k: string, v: string) => void store.set(k, v),
            removeItem: (k: string) => void store.delete(k),
          },
          setTimeout: (fn: () => void, ms: number) => {
            const id = ++tid;
            timers.set(id, { fn, ms });
            return id;
          },
          clearTimeout: (id: number) => {
            timers.delete(id);
          },
        } as unknown as Window;

        let flushCalls = 0;
        let pendingFlushes = 0;
        let allowFlush = true;
        const w = watchUnsaved(win, {
          key: "doc1",
          mark: (at) => marks.push(at),
          flushed: () => {
            const call = ++flushCalls;
            if (plan.watchScenario === "edit-during-flush") {
              return sched.schedule(call === 1 ? true : pendingFlushes === 0, `flush-${call}`, "flush");
            }
            if (plan.watchScenario === "stop-before-grace") return sched.schedule(false, `flush-${call}`, "flush");
            if (plan.watchScenario === "grace-then-save") return sched.schedule(allowFlush, `flush-${call}`, "flush");
            return sched.schedule(true, `flush-${call}`, "flush");
          },
        });

        if (plan.watchScenario === "stop-before-grace") {
          w.edit();
          w.stop();
          const stopIdx = marks.length;
          for (const [, t] of [...timers]) t.fn();
          await sched.waitIdle();
          obs("watch", {
            scenario: plan.watchScenario,
            marksBeforeStop: marks.slice(0, stopIdx),
            marksAfterStop: marks.slice(stopIdx),
            storedAfterStop: store.get("erga:unsaved:doc1") ?? null,
          });
        } else if (plan.watchScenario === "edit-during-flush") {
          pendingFlushes = 1;
          w.edit();
          const firstGraceId = [...timers.entries()].find(([, t]) => t.ms === 2000)?.[0];
          w.edit();
          await sched.waitOne();
          const graceReset = firstGraceId != null && !timers.has(firstGraceId) && [...timers.values()].some((t) => t.ms === 2000);
          const marksAfterFirstFlush = [...marks];
          pendingFlushes = 0;
          for (const [, t] of [...timers]) if (t.ms < 2000) t.fn();
          await sched.waitIdle();
          w.stop();
          obs("watch", { scenario: plan.watchScenario, graceReset, marksAfterFirstFlush, finalMarks: marks });
        } else if (plan.watchScenario === "grace-then-save") {
          allowFlush = false;
          w.edit();
          // Fire grace timer (2000ms) while flush is false -> should enter error & set sessionStorage "1"
          for (const [id, t] of [...timers]) {
            if (t.ms === 2000) {
              timers.delete(id);
              t.fn();
            }
          }
          const storedAtError = store.get("erga:unsaved:doc1") ?? null;
          allowFlush = true;
          await sched.waitOne();
          for (const [id, t] of [...timers]) {
            timers.delete(id);
            t.fn();
          }
          await sched.waitIdle();
          w.stop();
          // Verify __ergaTimescale scales initial grace, flushed-during-edit grace restart, and ask retry delay.
          const g = globalThis as { __ergaTimescale?: number };
          const prevScale = g.__ergaTimescale;
          const scaledTimers: number[] = [];
          try {
            g.__ergaTimescale = 0.25;
            const st = new Map<number, { fn: () => void; ms: number }>();
            let stId = 0;
            const sw = {
              sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
              setTimeout: (fn: () => void, delay: number) => {
                scaledTimers.push(delay);
                const id = ++stId;
                st.set(id, { fn, ms: delay });
                return id;
              },
              clearTimeout: (id: number) => void st.delete(id),
            } as unknown as Window;
            let step = 0;
            const uw = watchUnsaved(sw, {
              key: "scaled",
              mark: () => {},
              flushed: async () => {
                step++;
                if (step === 1) return false;
                if (step === 2) {
                  uw.edit();
                  return true;
                }
                return true;
              },
            });
            uw.edit();
            await Promise.resolve();
            await Promise.resolve();
            for (const [id, t] of [...st]) {
              if (t.ms === 250) {
                st.delete(id);
                t.fn();
              }
            }
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            uw.stop();
          } finally {
            g.__ergaTimescale = prevScale;
          }
          obs("watch", {
            scenario: plan.watchScenario,
            storedAtError,
            storedAfter: store.get("erga:unsaved:doc1") ?? null,
            marks,
            scaledTimers,
          });
        } else {
          await sched.waitIdle();
          w.stop();
          obs("watch", { scenario: plan.watchScenario, marks, stored: store.get("erga:unsaved:doc1") ?? null });
        }
      },
    },
    { name: "toy", kind: "toy", drive: (p, obs) => void runUnsavedPure(p, TOY_UNSAVED_START, toyUnsavedStep, obs) },
  ],
  differential: { against: ["real", "toy"], project: (t) => obsOf(t, "steps") },
  check: (_plan, trace, expected) => {
    const sd = differs("shared.browser.unsaved.law", "steps", obsOf(trace, "steps"), expected, "unsavedStep diverged from model");
    if (sd) return sd;
    const watch = obsOf(trace, "watch") as
      | { scenario: "stop-before-grace"; marksBeforeStop: string[]; marksAfterStop: string[]; storedAfterStop: string | null }
      | { scenario: "edit-during-flush"; graceReset: boolean; marksAfterFirstFlush: string[]; finalMarks: string[] }
      | { scenario: "grace-then-save"; storedAtError: string | null; storedAfter: string | null; marks: string[]; scaledTimers: number[] }
      | { scenario: "persisted-error"; marks: string[]; stored: string | null }
      | undefined;
    if (!watch) return pass;
    if (watch.scenario === "stop-before-grace") {
      if (watch.marksBeforeStop.at(-1) !== "saved" || watch.marksAfterStop.length > 0 || watch.storedAfterStop !== null) {
        return violation("shared.browser.unsaved.law", "watch", "watchUnsaved leaked mark or storage after stop()", {
          actual: watch,
          expected: "clean stop",
        });
      }
    }
    if (watch.scenario === "edit-during-flush") {
      if (!watch.graceReset || watch.marksAfterFirstFlush.includes("saved") || watch.finalMarks.at(-1) !== "saved") {
        return violation("shared.browser.unsaved.law", "watch", "edit-during-flush mark sequence mismatch", {
          actual: watch,
          expected: "saving then saved after 2nd flush",
        });
      }
    }
    if (watch.scenario === "grace-then-save") {
      if (
        watch.storedAtError !== "1" ||
        watch.storedAfter !== null ||
        watch.marks.join(",") !== "saving,error,saved" ||
        watch.scaledTimers.join(",") !== "500,250,500"
      ) {
        return violation("shared.browser.unsaved.law", "watch", "grace-then-save lifecycle mismatch", {
          actual: watch,
          expected: "storedAtError='1', cleared, saving->error->saved, scaledTimers=[500,250,500]",
        });
      }
    }
    if (watch.scenario === "persisted-error") {
      if (watch.marks.join(",") !== "saving,error,saved" || watch.stored !== null) {
        return violation("shared.browser.unsaved.law", "watch", "persisted error did not recover cleanly", {
          actual: watch,
          expected: "saving,error,saved & cleared storage",
        });
      }
    }
    return pass;
  },
  determinism: true,
});

// ===========================================================================
// ORACLE 3: Save mark (`shared/browser/save-mark.ts`)
// ===========================================================================

const SaveMarkHistorySchema = Schema.Struct({
  events: Schema.Array(
    Schema.Union([
      Schema.Struct({
        t: Schema.Literal("set"),
        key: Schema.Literals(["page", "shell", "setting"]),
        at: Schema.Literals(["saved", "saving", "error"]),
        whyIdx: Schema.Literals([0, 1, 2]),
      }),
      Schema.Struct({ t: Schema.Literal("press") }),
      Schema.Struct({ t: Schema.Literal("over"), on: Schema.Boolean }),
      Schema.Struct({ t: Schema.Literal("close") }),
      Schema.Struct({ t: Schema.Literal("waited"), nDelta: Schema.Literals([-1, 0, 1]) }),
      Schema.Struct({ t: Schema.Literal("retry"), key: Schema.Literals(["page", "shell", "setting"]) }),
      Schema.Struct({ t: Schema.Literal("clear") }),
    ])
  ).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
});
type SaveMarkHistory = typeof SaveMarkHistorySchema.Type;
const SAVE_WHYS = [
  undefined,
  { title: "Not saved", detail: "Retrying." },
  { title: "Failed", detail: "Click try again.", retry: true },
] as const;

function runSaveMark(
  plan: SaveMarkHistory,
  init: SaveState,
  stepFn: typeof saveStep,
  markFn: typeof markOf,
  failFn: typeof failures,
  obs?: (cp: string, v: unknown) => void
) {
  let s = init;
  const steps: { state: SaveState; effects: SaveEffect[]; mark: string; failures: unknown[] }[] = [];
  for (const raw of plan.events) {
    let ev: SaveEvent;
    if (raw.t === "set") {
      const why = raw.at === "error" ? SAVE_WHYS[raw.whyIdx] : undefined;
      ev = { t: "set", key: raw.key, at: raw.at, ...(why ? { why } : {}) };
    } else if (raw.t === "waited") ev = { t: "waited", n: s.n + raw.nDelta };
    else ev = raw;
    const [next, effects] = stepFn(s, ev);
    s = next;
    steps.push({ state: s, effects, mark: markFn(s), failures: failFn(s) });
    if (obs) {
      if (s.shown === "saving") obs("reach", "saving");
      if (s.shown === "saved") obs("reach", "saved");
      if (s.shown === "fading") obs("reach", "fading");
      if (s.shown === "error") obs("reach", "error");
      if (s.open) obs("reach", "open");
      if (effects.some((f) => f.t === "retry")) obs("reach", "retry");
    }
  }
  if (obs) obs("steps", steps);
  return steps;
}

defineOracle<SaveMarkHistory, SaveMarkHistory, ReturnType<typeof runSaveMark>>({
  id: "shared.browser.save-mark",
  owns: ["shared/browser/save-mark.ts"],
  law: {
    id: "shared.browser.save-mark.law",
    statement:
      "Save mark shows worst source, holds circle for HOLD_MS before check, fades after REST_MS, deduplicates error reasons by title+detail, and closes card when errors resolve.",
    authority: "shared/browser/save-mark.ts",
  },
  arbitrary: Arbitrary.schema(SaveMarkHistorySchema),
  histories: {
    fixedSeeds: [301],
    runs: 30,
    fixed: [
      {
        name: "hold-rest-fade-error-retry-clear",
        enters: ["saving", "saved", "fading", "error", "open", "retry"],
        history: {
          events: [
            { t: "set", key: "page", at: "saved", whyIdx: 0 },
            { t: "set", key: "page", at: "saving", whyIdx: 0 },
            { t: "set", key: "page", at: "saving", whyIdx: 0 },
            { t: "set", key: "page", at: "saved", whyIdx: 0 },
            { t: "waited", nDelta: -1 },
            { t: "waited", nDelta: 0 },
            { t: "waited", nDelta: 0 },
            { t: "over", on: true },
            { t: "over", on: true },
            { t: "waited", nDelta: 0 },
            { t: "set", key: "setting", at: "error", whyIdx: 2 },
            { t: "set", key: "shell", at: "error", whyIdx: 2 },
            { t: "set", key: "page", at: "error", whyIdx: 1 },
            { t: "press" },
            { t: "retry", key: "setting" },
            { t: "retry", key: "page" },
            { t: "close" },
            { t: "close" },
            { t: "press" },
            { t: "clear" },
            { t: "clear" },
          ],
        },
      },
    ],
  },
  states: ["saving", "saved", "fading", "error", "open", "retry"],
  model: (p) => runSaveMark(p, TOY_SAVE_INITIAL, toySaveStep, toyMarkOf, toyFailures),
  targets: [
    { name: "real", kind: "real", drive: (p, obs) => void runSaveMark(p, saveInitial, saveStep, markOf, failures, obs) },
    { name: "toy", kind: "toy", drive: (p, obs) => void runSaveMark(p, TOY_SAVE_INITIAL, toySaveStep, toyMarkOf, toyFailures, obs) },
  ],
  differential: { against: ["real", "toy"], project: (t) => obsOf(t, "steps") },
  check: (_plan, trace, expected) =>
    differs("shared.browser.save-mark.law", "steps", obsOf(trace, "steps"), expected, "save-mark diverged from model") ?? pass,
  determinism: true,
});

// ===========================================================================
// ORACLE 4: Alerts (`shared/browser/alerts.ts`)
// ===========================================================================

const AlertRowSchema = Schema.Struct({
  id: Schema.Literals(["r1", "r2"]),
  title: Schema.Literals(["a.png", "b.pdf"]),
  state: Schema.Literals(["waiting", "running", "done", "error"]),
  p: Schema.UndefinedOr(Schema.Literals([0.25, 0.75])),
  detail: Schema.UndefinedOr(Schema.Literal("Too large.")),
});
const AlertEvSchema = Schema.Union([
  Schema.Struct({
    t: Schema.Literal("raise"),
    key: Schema.Literals(["e1", "u1", "p1"]),
    kind: Schema.Literals(["error", "progress"]),
    source: Schema.Literals(["page", "editor", "upload", "agent"]),
    once: Schema.Boolean,
    fix: Schema.UndefinedOr(Schema.Literal("Fix it")),
    life: Schema.UndefinedOr(Schema.Literals(["page", "load"])),
    withRow: Schema.Boolean,
  }),
  Schema.Struct({ t: Schema.Literal("row"), key: Schema.Literals(["e1", "u1", "p1"]), row: AlertRowSchema }),
  Schema.Struct({ t: Schema.Literal("end"), key: Schema.Literals(["e1", "u1", "p1"]), title: Schema.UndefinedOr(Schema.Literal("Done!")) }),
  Schema.Struct({ t: Schema.Literal("act"), key: Schema.Literals(["e1", "u1", "p1"]), action: Schema.Literals([FIX, "retry"]) }),
  Schema.Struct({ t: Schema.Literal("fix-all") }),
  Schema.Struct({ t: Schema.Literal("open") }),
  Schema.Struct({ t: Schema.Literal("close") }),
  Schema.Struct({
    t: Schema.Literal("timeout"),
    key: Schema.Literals(["e1", "u1", "p1"]),
    what: Schema.Literals(["quiet", "done"]),
    nDelta: Schema.Literals([-1, 0]),
  }),
  Schema.Struct({ t: Schema.Literal("load") }),
  Schema.Struct({ t: Schema.Literal("page") }),
]);
const AlertHistorySchema = Schema.Struct({
  events: Schema.Array(AlertEvSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
});
type AlertHistory = typeof AlertHistorySchema.Type;

function runAlerts(
  plan: AlertHistory,
  init: AlertState,
  stepFn: typeof alertStep,
  viewFn: typeof alertView,
  probFn: typeof problems,
  saidFn: typeof said,
  obs?: (cp: string, v: unknown) => void
) {
  let s = init;
  const steps: { state: AlertState; effects: AlertEffect[]; view: string; problems: number; said: string[] }[] = [];
  for (const raw of plan.events) {
    let ev: AlertEvent;
    if (raw.t === "raise") {
      ev = {
        t: "raise",
        alert: {
          key: raw.key,
          kind: raw.kind,
          source: raw.source,
          title: `Alert ${raw.key}`,
          once: raw.once,
          ...(raw.fix ? { fix: raw.fix } : {}),
          ...(raw.life ? { life: raw.life } : {}),
          ...(raw.withRow ? { rows: [{ id: "r1", title: "a.png", state: "running", p: 0.1 } as AlertRow] } : {}),
        },
      };
    } else if (raw.t === "timeout") {
      const a = s.alerts.find((x) => x.key === raw.key);
      ev = { t: "timeout", key: raw.key, what: raw.what, n: (a?.n ?? s.timers) + raw.nDelta };
    } else ev = raw;
    const [next, effects] = stepFn(s, ev);
    s = next;
    const v = viewFn(s);
    steps.push({ state: s, effects, view: v, problems: probFn(s), said: s.alerts.flatMap(saidFn) });
    if (obs) {
      if (v === "line") obs("reach", "line");
      if (v === "card") obs("reach", "card");
      if (effects.some((f) => f.t === "paint")) obs("reach", "paint");
      if (effects.some((f) => f.t === "fix")) obs("reach", "fix");
      if (effects.some((f) => f.t === "tell" && f.action === DISMISS)) obs("reach", "dismiss");
    }
  }
  if (obs) obs("steps", steps);
  return steps;
}

defineOracle<AlertHistory, AlertHistory, ReturnType<typeof runAlerts>>({
  id: "shared.browser.alerts",
  owns: ["shared/browser/alerts.ts"],
  law: {
    id: "shared.browser.alerts.law",
    statement:
      "Alerts step matches toy model across quiet/done timers, row progress painting, close dismissal, fix/fix-all, load/page lifecycle; readMessage strips forged FIX buttons, clamps lengths and p in [0,1], and prefixes keys.",
    authority: "shared/browser/alerts.ts",
  },
  arbitrary: Arbitrary.schema(AlertHistorySchema),
  histories: {
    fixedSeeds: [401],
    runs: 30,
    fixed: [
      {
        name: "alerts-full-lifecycle",
        enters: ["line", "card", "paint", "fix", "dismiss"],
        history: {
          events: [
            { t: "raise", key: "u1", kind: "progress", source: "upload", once: false, fix: undefined, life: undefined, withRow: true },
            { t: "timeout", key: "u1", what: "quiet", nDelta: 0 },
            { t: "row", key: "u1", row: { id: "r1", title: "a.png", state: "running", p: 0.75, detail: undefined } },
            { t: "row", key: "u1", row: { id: "r2", title: "b.pdf", state: "error", p: undefined, detail: "Too large." } },
            { t: "open" },
            { t: "raise", key: "e1", kind: "error", source: "page", once: true, fix: "Fix it", life: "page", withRow: false },
            { t: "raise", key: "e1", kind: "error", source: "page", once: true, fix: "Fix it", life: "page", withRow: false },
            { t: "act", key: "e1", action: FIX },
            { t: "raise", key: "p1", kind: "error", source: "editor", once: false, fix: "Fix it", life: "load", withRow: false },
            { t: "fix-all" },
            { t: "raise", key: "p1", kind: "error", source: "editor", once: false, fix: undefined, life: "load", withRow: false },
            { t: "act", key: "p1", action: "retry" },
            { t: "close" },
            { t: "end", key: "u1", title: "Done!" },
            { t: "timeout", key: "u1", what: "done", nDelta: 0 },
            { t: "load" },
            { t: "page" },
          ],
        },
      },
    ],
  },
  states: ["line", "card", "paint", "fix", "dismiss"],
  model: (p) => runAlerts(p, TOY_ALERT_INITIAL, toyAlertStep, toyAlertView, toyAlertProblems, toyAlertSaid),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (p, obs) => {
        runAlerts(p, alertInitial, alertStep, alertView, problems, said, obs);
        const msg = readMessage(
          {
            op: "raise",
            alert: {
              key: "k",
              kind: "error",
              source: "editor",
              title: "T".repeat(300),
              detail: "D".repeat(600),
              p: Number.NaN,
              by: { name: "Ada", agent: true },
              actions: [
                { id: FIX, label: "Forge" },
                { id: "ok", label: "Ok", primary: true },
              ],
              rows: [
                { id: "1", title: "f", state: "running", p: 0.5 },
                { id: "2", title: "g", state: "done" },
              ],
            },
          },
          "page/"
        );
        const rowMsg = readMessage({ op: "row", key: "k", row: { id: "1", title: "f", state: "waiting", p: 0 } }, "page/");
        const endMsg = readMessage({ op: "end", key: "k", title: "Done" }, "page/");
        const s0 = alertStep(alertInitial, msg!)[0];
        const s1 = alertStep(
          alertStep(alertInitial, { t: "raise", alert: { key: "u1", kind: "progress", source: "upload", title: "Up", head: "Head1" } })[0],
          { t: "timeout", key: "u1", what: "quiet", n: 1 }
        )[0];
        const s2 = alertStep(
          alertStep(s1, { t: "raise", alert: { key: "u2", kind: "progress", source: "upload", title: "Up2", line: "Line2" } })[0],
          { t: "timeout", key: "u2", what: "quiet", n: 2 }
        )[0];
        obs("helpers", {
          msg,
          rowMsg,
          endMsg,
          h0: headline(s0),
          h1: headline(s1),
          h2: headline(s2),
          r0: running(s0),
          r1: running(s1),
          r2: running(s2),
          pRows: progress(s0.alerts[0]!),
          pEmpty: progress(s1.alerts[0]!),
          pDirect: progress({ ...s1.alerts[0]!, p: 0.4 }),
          badMsgs: [
            readMessage(null, "p/"),
            readMessage({ op: "raise", alert: { key: "k", kind: "error", source: "agent", title: "x" } }, "p/"),
            readMessage({ op: "row", key: "k", row: { id: "1", title: "f", state: "bad" } }, "p/"),
          ],
        });
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (p, obs) => void runAlerts(p, TOY_ALERT_INITIAL, toyAlertStep, toyAlertView, toyAlertProblems, toyAlertSaid, obs),
    },
  ],
  differential: { against: ["real", "toy"], project: (t) => obsOf(t, "steps") },
  check: (_plan, trace, expected) => {
    const sd = differs("shared.browser.alerts.law", "steps", obsOf(trace, "steps"), expected, "alerts step diverged from model");
    if (sd) return sd;
    const h = obsOf(trace, "helpers") as Record<string, unknown> | undefined;
    if (!h) return pass;
    const want = {
      h0: "1 problem",
      h1: "Head1",
      h2: "In progress",
      r0: "",
      r1: "Up",
      r2: "Line2 · 1 more",
      pRows: 0.75,
      pEmpty: null,
      pDirect: 0.4,
      badMsgs: [null, null, null],
    };
    for (const [k, v] of Object.entries(want)) {
      const d = differs("shared.browser.alerts.law", `helpers.${k}`, h[k], v, `alerts helper ${k} mismatch`);
      if (d) return d;
    }
    const msg = h.msg as {
      t: "raise";
      alert: { key: string; title: string; detail: string; p: unknown; actions: { id: string }[] };
    } | null;
    if (
      !msg ||
      msg.alert.key !== "page/k" ||
      msg.alert.title.length !== 200 ||
      msg.alert.detail.length !== 500 ||
      msg.alert.p !== undefined ||
      msg.alert.actions.length !== 1 ||
      msg.alert.actions[0]!.id !== "ok"
    ) {
      return violation("shared.browser.alerts.law", "helpers", "readMessage failed sanitization", {
        actual: msg,
        expected: "sanitized raise",
      });
    }
    const rm = differs("shared.browser.alerts.law", "helpers.rowMsg", h.rowMsg, {
      t: "row",
      key: "page/k",
      row: { id: "1", title: "f", state: "waiting", detail: undefined, p: 0, by: undefined, actions: [] },
    });
    if (rm) return rm;
    return differs("shared.browser.alerts.law", "helpers.endMsg", h.endMsg, { t: "end", key: "page/k", title: "Done" }) ?? pass;
  },
  determinism: true,
});
