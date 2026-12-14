// Erga Oracles for Shared Browser Offline, Unsaved, Save-Mark & Alerts:
//   - shared/browser/offline-state.ts (dual real <-> toy)
//   - shared/browser/unsaved.ts (dual real <-> toy + async watchUnsaved; a page's signs: unsaved-watch.ts)
//   - shared/browser/save-mark.ts (dual real <-> toy; the mark on a page: save-mark-page.ts)
//   - shared/browser/alerts.ts (dual real <-> toy + readMessage)
//
// Survivors: 88 of the 93 faults that gaps.ts plants in unsaved.ts are caught, 7 to 9 of them by hanging the run.
//   - `if (asking) return` and `asking = true` (2): the page asks only on an edit made while all is saved, and a
//     question is on its way only while something is not: a second round of questions never starts.
//   - `if (gone) break` (1): after stop() the answer goes to send(), which drops it for the same reason.
//   - `if (f.at != "saving")`, as true or with "" (2): the tab would forget on `saving` too. That mark comes after
//     `saved`, where the tab's note is gone, or on a load, where the error sets it again in the same step.
//
// Survivors: 489 of the 507 faults that gaps.ts plants in alerts.ts and reaches are caught. (11 more it counts as
// not reached: 7 in the file's constants, and `+` as `-` between two pieces of text, in `running` and for a key's
// prefix (4), a fault that it runs only where numbers are added.)
//   - `a.kind == "error"` in `shows`, with "" or left out (2): an error is never quiet, and what is not quiet shows.
//   - `a.done` in `shows`, left out (1): only an alert that shows gets done, with no failed row, so it is not quiet;
//     nothing makes it quiet again.
//   - `a.kind == "progress"` in `headline`, left out (1): that list is read only when there is no problem, and then
//     there is no error in the card.
//   - `"key" in e ? … : -1` and `at < 0 ? null : …` (2): an event with no key finds no alert either way, and no
//     alert is undefined in place of null, which `!old` takes the same.
//   - `next.open &&` in `settle`, left out (1): a card that is not open is the same with `open: false`.
//   - `kind: "progress"` in `news`, with "" (1): `said` asks only whether the kind is "error".
//   - `!!was &&` for a row's numbers, left out (1): with no row before, the two differ by the new row's id.
//   - `failed(a) ? {…} : a` in close, always the copy (1): an alert with no failed row has the same rows in its copy.
//   - `old.quiet ? … : [s, []]`, always the first (1): for an alert that is not quiet, the first gives the same
//     state and nothing to draw.
//   - `v && typeof v == "object" ? v : null` in readMessage, as `||`, with one half, or always `v` (4): what comes
//     of it is read by a field's name, with `?.`. Of what is no object only a function has one of those fields
//     (its name), and no message holds a function.
//   - `r &&` of a row, `!d ||` of the message and `|| !a` of a raise, left out (3): what is no object gives no id,
//     no key and no kind, and each of those is asked for too.
//
// Survivors: 275 of the 281 faults that gaps.ts plants in save-mark.ts are caught.
//   - "close" as "", three times (3): `step` takes any event that it has no name for as a close.
//   - `retries.delete(key)` never done (1): a source that fails again with a "Try again" sets its own anew, and a
//     source without one has no button to call an old one.
//   - `if (at == "error" && retry)` as true, or with `||` (2): what is kept then is no function, or one for a
//     source with no error; the card has the button only for an error set with one.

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
import { realSaveMarkPage, SaveActSchema, toySaveMarkPage } from "./save-mark-page.ts";
import { realWatch, toyWatch, WatchActSchema } from "./unsaved-watch.ts";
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
  // What happens to a page that watches its edits (unsaved-watch.ts); `remembered`: the tab has a note of unsaved edits.
  remembered: Schema.Boolean,
  watch: Schema.Array(WatchActSchema).check(Schema.isMaxLength(12)),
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
      "unsavedStep ignores stale grace timers and tracks monotonic n; watchUnsaved never emits mark('error') or writes sessionStorage after stop() and never prematurely marks saved when a newer edit arrives while flushed() is in flight; through any edits, answers, waits, stop and reload, the page's marks, the tab's note and its questions to the server are the model's.",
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
          // The editor closes with an edit on its way: no sign after that, whatever the server answers.
          remembered: false,
          watch: ["edit", "stop", "yes", "grace", "edit", "yes"],
        },
      },
      {
        name: "edit-during-inflight-flush",
        enters: ["saving", "saved"],
        history: {
          events: [{ t: "edit" }, { t: "saved" }],
          watchScenario: "edit-during-flush",
          choices: [0, 1],
          // The server has the first edit and not the second, made while the page asked: the wait starts anew, and
          // its end is the error, until the server has both. Then the next edit asks again.
          remembered: false,
          watch: ["edit", "edit", "yes", "grace", "no", "ask-again", "yes", "edit", "yes"],
        },
      },
      {
        name: "persisted-error-reload",
        enters: ["saving", "error", "saved"],
        history: {
          events: [{ t: "edit" }, { t: "grace", nDelta: 0 }, { t: "saved" }],
          watchScenario: "persisted-error",
          choices: [0],
          // The page loads again with an edit the server never got: the error is back, and a question that fails
          // is not a yes.
          remembered: false,
          watch: ["edit", "no", "grace", "reload", "fail", "ask-again", "fail", "ask-again", "yes", "reload"],
        },
      },
      {
        name: "grace-fires-persists-then-recovers",
        enters: ["saving", "error", "saved"],
        history: {
          events: [{ t: "saved" }, { t: "grace", nDelta: 0 }, { t: "edit" }, { t: "grace", nDelta: 0 }, { t: "saved" }],
          watchScenario: "grace-then-save",
          choices: [0],
          remembered: true,
          watch: ["fail", "edit", "ask-again", "yes", "edit", "grace", "stop", "reload"],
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
        obs("watched", await realWatch(plan));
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
    {
      name: "toy",
      kind: "toy",
      drive: (p, obs) => {
        runUnsavedPure(p, TOY_UNSAVED_START, toyUnsavedStep, obs);
        obs("watched", toyWatch(p));
      },
    },
  ],
  differential: { against: ["real", "toy"], project: (t) => ({ steps: obsOf(t, "steps"), watched: obsOf(t, "watched") }) },
  check: (plan, trace, expected) => {
    const sd = differs("shared.browser.unsaved.law", "steps", obsOf(trace, "steps"), expected, "unsavedStep diverged from model");
    if (sd) return sd;
    const wd = differs(
      "shared.browser.unsaved.law",
      "watched",
      obsOf(trace, "watched"),
      toyWatch(plan),
      "the page's signs diverged from model"
    );
    if (wd) return wd;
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
        whyIdx: Schema.Literals([0, 1, 2, 3]),
      }),
      Schema.Struct({ t: Schema.Literal("press") }),
      Schema.Struct({ t: Schema.Literal("over"), on: Schema.Boolean }),
      Schema.Struct({ t: Schema.Literal("close") }),
      Schema.Struct({ t: Schema.Literal("waited"), nDelta: Schema.Literals([-1, 0, 1]) }),
      Schema.Struct({ t: Schema.Literal("retry"), key: Schema.Literals(["page", "shell", "setting"]) }),
      Schema.Struct({ t: Schema.Literal("clear") }),
    ])
  ).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  // What happens to the mark on a page (save-mark-page.ts).
  page: Schema.Array(SaveActSchema).check(Schema.isMaxLength(20)),
});
type SaveMarkHistory = typeof SaveMarkHistorySchema.Type;
const SAVE_WHYS = [
  undefined,
  { title: "Not saved", detail: "Retrying." },
  { title: "Failed", detail: "Click try again.", retry: true },
  { title: "Not saved", detail: "The server said no." },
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
      "Save mark shows worst source, holds circle for HOLD_MS before check, fades after REST_MS, deduplicates error reasons by title+detail, and closes card when errors resolve; the mark on a page (its label, its classes, its card's lines and \"Try again\") is what the model's state says after each save, press, hover, key and wait.",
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
          // A save, its check, the check's end; then a failure, its card and "Try again", and each way to close it.
          page: [
            { t: "set", key: "page", at: "saving", why: 1, retry: false },
            { t: "set", key: "page", at: "saved", why: 0, retry: false },
            { t: "wait" },
            { t: "hover" },
            { t: "wait" },
            { t: "wait" },
            { t: "set", key: "setting", at: "error", why: 2, retry: true },
            { t: "click" },
            { t: "again", i: 0 },
            { t: "press-card" },
            { t: "enter-key" },
            { t: "escape" },
            { t: "escape" },
            { t: "click" },
            { t: "press-elsewhere" },
            { t: "set", key: "setting", at: "saved", why: 0, retry: false },
          ],
        },
      },
      {
        // After the red x the check comes at once and the card closes; the card stays open from one failure to the
        // next, and closes when all that is left saves again; two reasons with one title are both in the card.
        name: "error-open-card-then-saved-at-once",
        history: {
          events: [
            { t: "set", key: "page", at: "saving", whyIdx: 0 },
            { t: "set", key: "page", at: "error", whyIdx: 1 },
            { t: "press" },
            { t: "set", key: "setting", at: "error", whyIdx: 3 },
            { t: "set", key: "setting", at: "saved", whyIdx: 0 },
            { t: "set", key: "page", at: "saving", whyIdx: 0 },
            { t: "set", key: "page", at: "error", whyIdx: 1 },
            { t: "press" },
            { t: "set", key: "page", at: "saved", whyIdx: 0 },
            { t: "clear" },
            { t: "waited", nDelta: 0 },
          ],
          // Failures with and without a reason and a "Try again"; a finger, the frame's word, the shell's close.
          page: [
            { t: "set", key: "page", at: "error", why: 1, retry: false },
            { t: "set", key: "shell", at: "error", why: 3, retry: true },
            { t: "set", key: "setting", at: "error", why: 0, retry: true },
            { t: "touch" },
            { t: "click" },
            { t: "close" },
            { t: "close" },
            { t: "again", i: 0 },
            { t: "set", key: "shell", at: "saving", why: 3, retry: false },
            { t: "set", key: "shell", at: "error", why: 2, retry: true },
            { t: "set", key: "page", at: "saved", why: 0, retry: false },
            { t: "again", i: 0 },
            { t: "hover" },
            { t: "leave" },
            { t: "hover" },
            { t: "left" },
            { t: "clear" },
            { t: "wait" },
          ],
        },
      },
    ],
  },
  states: ["saving", "saved", "fading", "error", "open", "retry"],
  model: (p) => runSaveMark(p, TOY_SAVE_INITIAL, toySaveStep, toyMarkOf, toyFailures),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (p, obs) => {
        runSaveMark(p, saveInitial, saveStep, markOf, failures, obs);
        obs("page", realSaveMarkPage(p.page));
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (p, obs) => {
        runSaveMark(p, TOY_SAVE_INITIAL, toySaveStep, toyMarkOf, toyFailures, obs);
        obs("page", toySaveMarkPage(p.page));
      },
    },
  ],
  differential: { against: ["real", "toy"], project: (t) => ({ steps: obsOf(t, "steps"), page: obsOf(t, "page") }) },
  check: (plan, trace, expected) =>
    differs("shared.browser.save-mark.law", "steps", obsOf(trace, "steps"), expected, "save-mark diverged from model") ??
    differs(
      "shared.browser.save-mark.law",
      "page",
      obsOf(trace, "page"),
      toySaveMarkPage(plan.page),
      "the mark on the page diverged from model"
    ) ??
    pass,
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
    rows: Schema.Literals(["none", "running", "failed"]),
    detail: Schema.UndefinedOr(Schema.Literal("Line 3.")),
    button: Schema.Boolean,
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
type AlertEv = AlertHistory["events"][number];

// The fixed histories' events, in short: an alert raised, a timer's end, a file's row.
const raised = (key: "e1" | "u1" | "p1", kind: "error" | "progress", more: Partial<Extract<AlertEv, { t: "raise" }>> = {}): AlertEv => ({
  t: "raise",
  key,
  kind,
  source: kind == "error" ? "page" : "upload",
  once: false,
  fix: undefined,
  life: undefined,
  rows: "none",
  detail: undefined,
  button: false,
  ...more,
});
const ended = (key: "e1" | "u1" | "p1", what: "quiet" | "done"): AlertEv => ({ t: "timeout", key, what, nDelta: 0 });
const rowOf = (key: "u1", id: "r1" | "r2", state: AlertRow["state"], p?: 0.25 | 0.75, detail?: "Too large."): AlertEv => ({
  t: "row",
  key,
  row: { id, title: id == "r1" ? "a.png" : "b.pdf", state, p, detail },
});
// A message a page's own script forged, and what the viewer takes of it: only what it knows, each field cut to size,
// no button that names the agent's, no say in how long the alert lives or how often it shows.
const READ_BLANK = { detail: undefined, by: undefined, actions: [] };
const FORGED = {
  op: "raise",
  alert: {
    key: "k",
    kind: "error",
    source: "editor",
    title: "T".repeat(300),
    detail: "D".repeat(600),
    p: Number.NaN,
    by: { name: "Ada", agent: true },
    fix: "Make it work",
    fixLabel: "Forged",
    life: "page",
    once: true,
    actions: [
      { id: FIX, label: "Forge" },
      { id: "ok", label: "Ok", primary: true },
      { id: "plain", label: "Plain", primary: "yes" },
      { id: "x" },
      { id: "fifth", label: "5" },
    ],
    rows: [
      { id: "1", title: "f", state: "running", p: 0.5, detail: "" },
      { id: "2", title: "g", state: "done", p: 1.5, by: { name: "Bo" } },
      { id: "3", title: "h", state: "error", p: "0.5", detail: ["x"] },
      { id: "4", title: "i", state: "waiting", p: -0.5, by: { agent: true }, actions: [{ label: "No id" }] },
      { title: "no id", state: "done" },
      { id: "no title", state: "done" },
      { id: "6", title: "no such state", state: "bad" },
      "text",
    ],
  },
};
const FORGED_READ = {
  t: "raise",
  alert: {
    key: "page/k",
    kind: "error",
    source: "editor",
    by: { name: "Ada", agent: true },
    actions: [
      { id: "ok", label: "Ok", primary: true },
      { id: "plain", label: "Plain" },
    ],
    rows: [
      { ...READ_BLANK, id: "1", title: "f", state: "running", p: 0.5 },
      { ...READ_BLANK, id: "2", title: "g", state: "done", p: undefined, by: { name: "Bo", agent: false } },
      { ...READ_BLANK, id: "3", title: "h", state: "error", p: undefined },
      { ...READ_BLANK, id: "4", title: "i", state: "waiting", p: undefined },
    ],
    p: undefined,
    fix: "Make it work",
    life: "load",
  },
};
const OK = { key: "k", kind: "error", source: "editor", title: "x" };
/** Messages that are no alert: each is refused whole. */
const NOT_ALERTS: unknown[] = [
  null,
  "text",
  { op: "end" },
  { op: "end", key: 5 },
  { op: "other", key: "k", alert: OK },
  { op: "raise", alert: { ...OK, source: "agent" } },
  { op: "raise", alert: { ...OK, kind: "other" } },
  { op: "raise", alert: { ...OK, title: ["x"] } },
  { op: "row", key: "k", row: { id: "1", title: "f", state: "bad" } },
  { op: "row", key: "k", row: { title: "f", state: "done" } },
];

type AlertStepSeen = { state: AlertState; effects: AlertEffect[]; view: string; problems: number };
/** The rules at the top of alerts.ts that hold after every event, in what the person sees: the one that broke. */
function brokenRule(ev: AlertEv, before: AlertStepSeen | undefined, now: AlertStepSeen): string | undefined {
  const was = before?.view ?? "none";
  const runs = (before?.state.alerts ?? []).filter((a) => a.kind == "progress").map((a) => a.key);
  if (ev.t == "raise" && ev.kind == "error" && now.effects.length && now.view != "card") return "a new error opens the card";
  if (ev.t == "raise" && ev.kind == "progress" && ev.rows != "failed" && was != "card" && now.view == "card")
    return "progress never opens the card";
  if (ev.t == "close" && (now.view == "card" || now.problems > 0)) return "close dismisses every error";
  if (ev.t == "close" && runs.some((key) => !now.state.alerts.some((a) => a.key == key))) return "close stops nothing that runs";
  return undefined;
}

const PAGE_PROBLEM = { once: true, fix: "Fix it", life: "page" } as const;
const EDITOR_PROBLEM = { source: "editor", life: "load", detail: "Line 3.", button: true } as const;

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
          ...(raw.detail ? { detail: raw.detail } : {}),
          ...(raw.button ? { actions: [{ id: "retry", label: "Try again" }] } : {}),
          ...(raw.rows != "none"
            ? { rows: [{ id: "r1", title: "a.png", state: raw.rows == "failed" ? "error" : "running", p: 0.1 } as AlertRow] }
            : {}),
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
      "Alerts step matches toy model across quiet/done timers, row progress painting, close dismissal, fix/fix-all (each alert's source hears FIX), load/page lifecycle; a new error opens the card, progress never does, and close dismisses every error and stops nothing that runs; readMessage takes only the fields it knows from a page's message, cut to size, with no FIX button, p in [0,1] and a prefixed key, and refuses what is no alert.",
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
            raised("u1", "progress", { rows: "running" }),
            ended("u1", "quiet"),
            rowOf("u1", "r1", "running", 0.75),
            rowOf("u1", "r2", "error", undefined, "Too large."),
            { t: "open" },
            raised("e1", "error", PAGE_PROBLEM),
            raised("e1", "error", PAGE_PROBLEM),
            { t: "act", key: "e1", action: FIX },
            raised("p1", "error", { source: "editor", fix: "Fix it", life: "load" }),
            { t: "fix-all" },
            raised("p1", "error", { source: "editor", life: "load" }),
            { t: "act", key: "p1", action: "retry" },
            { t: "close" },
            { t: "end", key: "u1", title: "Done!" },
            ended("u1", "done"),
            { t: "load" },
            { t: "page" },
          ],
        },
      },
      {
        // Progress alone is never the card: nothing in its first second, then the line, the card when the person
        // opens it, and that card until its last alert ends.
        name: "upload-is-the-line-then-the-card-the-person-opened",
        history: {
          events: [
            // One that ends in its first second never showed: nothing to draw.
            raised("p1", "progress"),
            { t: "end", key: "p1", title: "Done!" },
            raised("u1", "progress"),
            rowOf("u1", "r1", "running", 0.75),
            ended("u1", "quiet"),
            ended("u1", "quiet"),
            raised("u1", "progress"),
            { t: "open" },
            raised("p1", "progress"),
            ended("p1", "quiet"),
            { t: "end", key: "p1", title: undefined },
            ended("u1", "done"),
            { t: "end", key: "u1", title: "Done!" },
            // It starts again before "Done!" is over: the end of that wait takes nothing off.
            raised("u1", "progress"),
            ended("u1", "done"),
            { t: "end", key: "u1", title: undefined },
            { t: "open" },
          ],
        },
      },
      {
        // A file that failed is a problem at once, said one time, and it stays when the upload ends.
        name: "upload-with-a-failed-file-stays-as-a-problem",
        history: {
          events: [
            raised("u1", "progress", { rows: "failed" }),
            ended("u1", "quiet"),
            rowOf("u1", "r2", "running", 0.25),
            rowOf("u1", "r2", "running", 0.75),
            rowOf("u1", "r2", "done"),
            { t: "end", key: "u1", title: "Done!" },
            rowOf("u1", "r1", "running", 0.25),
            raised("p1", "progress", { rows: "failed" }),
            { t: "end", key: "p1", title: undefined },
            { t: "close" },
          ],
        },
      },
      {
        // An error raised again is counted and said again; only an alert with a request goes to the agent; what was
        // shown once shows again after the agent was asked, after the page loads again, and in another page.
        name: "errors-counted-fixed-and-shown-once",
        history: {
          events: [
            raised("e1", "error", PAGE_PROBLEM),
            raised("p1", "error", EDITOR_PROBLEM),
            raised("p1", "error", EDITOR_PROBLEM),
            { t: "act", key: "p1", action: FIX },
            raised("u1", "error", { source: "agent", once: true }),
            { t: "fix-all" },
            raised("e1", "error", PAGE_PROBLEM),
            { t: "load" },
            raised("u1", "error", { source: "agent", once: true }),
            { t: "page" },
            { t: "close" },
            raised("u1", "error", { source: "agent", once: true }),
            // An error that ends goes at once: "Done!" is for progress.
            { t: "end", key: "u1", title: "Done!" },
          ],
        },
      },
      {
        // An alert raised again: an older timer of its key shows nothing; a quiet one opens no card and closes none;
        // with no `once` it counts, and as another kind it starts at 1. Then a row after "Done!" is no row.
        name: "raised-again-over-itself",
        history: {
          events: [
            raised("u1", "error", { once: true }),
            raised("p1", "progress"),
            { t: "timeout", key: "p1", what: "quiet", nDelta: -1 },
            raised("p1", "progress"),
            raised("p1", "error"),
            raised("u1", "error"),
            raised("u1", "progress"),
            raised("e1", "progress"),
            raised("e1", "progress"),
            { t: "end", key: "u1", title: "Done!" },
            rowOf("u1", "r1", "running", 0.25),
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
        const page = (m: unknown) => readMessage(m, "page/");
        const from = (events: AlertEvent[]) => events.reduce((s, e) => alertStep(s, e)[0], alertInitial);
        const up = (key: string, more: object): AlertEvent => ({
          t: "raise",
          alert: { key, kind: "progress", source: "upload", title: `Up ${key}`, ...more },
        });
        const shown = (key: string, n: number): AlertEvent => ({ t: "timeout", key, what: "quiet", n });
        const wrong = (key: string): AlertEvent => ({ t: "raise", alert: { key, kind: "error", source: "page", title: key } });
        const msg = page(FORGED);
        const s0 = from([msg!]);
        const s1 = from([up("u1", { head: "Head1" }), shown("u1", 1)]);
        // Two that show, each with a head of its own, and a third in its first second, which counts for nothing.
        const s2 = from([up("u1", {}), shown("u1", 1), up("u2", { line: "Line2", head: "Head2" }), shown("u2", 2), up("u3", {})]);
        const stopped: AlertEvent = {
          t: "raise",
          alert: {
            key: "a",
            kind: "error",
            source: "agent",
            title: "Stopped",
            detail: "No answer.",
            by: { name: "Ada", agent: true },
            rows: [{ id: "1", title: "a.png", state: "error" }],
          },
        };
        obs("helpers", {
          msg,
          upload: page({ op: "raise", alert: { key: "u", kind: "progress", source: "upload", title: "Uploading", p: 1 } }),
          rowMsg: page({ op: "row", key: "k", row: { id: "1", title: "f", state: "waiting", p: 0 } }),
          endMsg: page({ op: "end", key: "k", title: "Done" }),
          badMsgs: NOT_ALERTS.map(page),
          // The card's head and the line's words.
          h0: headline(s0),
          h1: headline(s1),
          hQuiet: headline(from([up("u1", { head: "Head1" }), shown("u1", 1), up("u2", {})])),
          h2: headline(s2),
          hProblems: headline(from([up("u1", {}), shown("u1", 1), wrong("e1"), wrong("e2")])),
          r0: running(s0),
          r1: running(s1),
          r2: running(s2),
          pRows: progress(s0.alerts[0]!),
          pEmpty: progress(s1.alerts[0]!),
          pDirect: progress({ ...s1.alerts[0]!, p: 0.4 }),
          // The card's words for a problem and for a file that failed with no reason given.
          words: said(from([stopped]).alerts[0]!),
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
  check: (plan, trace, expected) => {
    const sd = differs("shared.browser.alerts.law", "steps", obsOf(trace, "steps"), expected, "alerts step diverged from model");
    if (sd) return sd;
    const steps = obsOf(trace, "steps") as ReturnType<typeof runAlerts>;
    const rule = steps.map((now, i) => brokenRule(plan.events[i]!, steps[i - 1], now)).find(Boolean);
    if (rule) return violation("shared.browser.alerts.law", "steps", rule, { actual: steps, expected: rule });
    const h = obsOf(trace, "helpers");
    if (!h) return pass;
    const cut = { t: "raise", alert: { ...FORGED_READ.alert, title: "T".repeat(200), detail: "D".repeat(500) } };
    return (
      differs("shared.browser.alerts.law", "helpers", h, {
        msg: cut,
        upload: {
          t: "raise",
          alert: { ...READ_BLANK, key: "page/u", kind: "progress", source: "upload", title: "Uploading", rows: [], p: 1, life: "load" },
        },
        rowMsg: { t: "row", key: "page/k", row: { ...READ_BLANK, id: "1", title: "f", state: "waiting", p: 0 } },
        endMsg: { t: "end", key: "page/k", title: "Done" },
        badMsgs: NOT_ALERTS.map(() => null),
        h0: "1 problem",
        h1: "Head1",
        hQuiet: "Head1",
        h2: "In progress",
        hProblems: "Up u1 · 2 problems",
        r0: "",
        r1: "Up u1",
        r2: "Line2 · 1 more",
        pRows: 0.625,
        pEmpty: null,
        pDirect: 0.4,
        words: ["Stopped\nAgent · by Ada · No answer.", "a.png\nAgent · It failed."],
      }) ?? pass
    );
  },
  determinism: true,
});
