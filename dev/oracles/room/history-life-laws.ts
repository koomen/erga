// Oracles for Document Life (expiry, idle, phase) and History Cuts (cuts).
// Owned modules: document/life/{expiry,idle,phase}.ts, document/history/cuts.ts.

import { Arbitrary, Schema } from "effect";
import { nextCut, type CutEvent, type Cuts } from "../../../document/history/cuts.ts";
import { expiryOf, expiryStep, type Expiry, type ExpiryEvent } from "../../../document/life/expiry.ts";
import { idleStep, RESTING as IDLE_RESTING, type Idle, type IdleEvent } from "../../../document/life/idle.ts";
import { next as phaseNext, type Phase, type PhaseDo, type PhaseEvent } from "../../../document/life/phase.ts";
import { defineOracle, differs, pass, type Observation, type OracleTarget } from "../index.ts";
import { toyExpiryOf, toyExpiryStep, toyIdleStep, toyNextCut, toyPhaseNext } from "./toy.ts";

const runSyncModel = <H>(target: OracleTarget<H>, plan: H): Observation[] => {
  const trace: Observation[] = [];
  target.drive(plan, (checkpoint, value) => {
    if (checkpoint !== "reach") trace.push({ checkpoint, value });
  });
  return trace;
};
const publicTrace = (trace: readonly Observation[]) => trace.filter((o) => o.checkpoint !== "reach");

// ============================================================================
// 1. Document expiry lifecycle (`document/life/expiry.ts`)
// ============================================================================

const ExpiryEventSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("edit") }),
  Schema.Struct({ type: Schema.Literal("save") }),
  Schema.Struct({ type: Schema.Literal("delete") }),
  Schema.Struct({
    type: Schema.Literal("alarm"),
    now: Schema.Literals([1000, 50_000]),
    tabs: Schema.Literals([0, 1, 2]),
    busy: Schema.Literals([0, 1]),
    setting: Schema.Literals([24, 0, -1]),
    settingNull: Schema.Boolean,
  }),
]);
const ExpiryHistorySchema = Schema.Struct({
  init: Schema.Struct({ scratch: Schema.Boolean, modified: Schema.Boolean, disk: Schema.Boolean }),
  events: Schema.Array(ExpiryEventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
});
type ExpiryHistory = typeof ExpiryHistorySchema.Type;

function driveExpiry(
  ofFn: typeof expiryOf,
  stepFn: typeof expiryStep,
  plan: ExpiryHistory,
  observe: (checkpoint: string, value: unknown) => void
): void {
  let state: Expiry = ofFn({
    ...(plan.init.scratch ? { scratch: true as const } : {}),
    ...(plan.init.modified ? { modified: 1234 } : {}),
    ...(plan.init.disk ? { disk: { path: "/tmp/doc" } } : {}),
  });
  observe("init", { state });
  observe(
    "reach",
    plan.init.disk ? "init-disk-kept" : plan.init.scratch ? "init-scratch" : plan.init.modified ? "init-modified-kept" : "init-unedited"
  );

  for (let i = 0; i < plan.events.length; i++) {
    const raw = plan.events[i]!;
    const ev: ExpiryEvent =
      raw.type === "alarm"
        ? { type: "alarm", now: raw.now, tabs: raw.tabs, busy: raw.busy, setting: raw.settingNull ? null : raw.setting }
        : raw;
    const prev = state;
    const res = stepFn(state, ev);
    state = res.state;
    if (prev === "deleted") observe("reach", "deleted-absorbing");
    if (prev === "unedited" && ev.type === "edit" && state === "kept") observe("reach", "unedited-edited-kept");
    if (prev === "scratch" && ev.type === "save" && state === "kept") observe("reach", "scratch-saved");
    if (prev === "kept" && ev.type === "save") observe("reach", "kept-resaved");
    if (prev === "unedited" && ev.type === "save") observe("reach", "unedited-save-noop");
    if (ev.type === "alarm" && res.effects.some((e) => e.type === "neverExpires")) observe("reach", "never-expires");
    if (ev.type === "alarm" && res.effects.some((e) => e.type === "alarmAt")) observe("reach", "unedited-postponed");
    if (ev.type === "alarm" && prev === "scratch" && state === "deleted") observe("reach", "scratch-destroyed");
    if (ev.type === "alarm" && prev === "unedited" && state === "deleted") observe("reach", "unedited-destroyed");
    if (ev.type === "delete" && prev !== "deleted" && state === "deleted") observe("reach", "owner-deleted");
    observe(`step:${i}`, { state, effects: res.effects });
  }
}

const realExpiryTarget: OracleTarget<ExpiryHistory> = {
  name: "real",
  kind: "real",
  drive: (p, o) => driveExpiry(expiryOf, expiryStep, p, o),
};
const toyExpiryTarget: OracleTarget<ExpiryHistory> = {
  name: "toy",
  kind: "toy",
  drive: (p, o) => driveExpiry(toyExpiryOf, toyExpiryStep, p, o),
};
const alarmEv = (
  tabs: 0 | 1 | 2 = 0,
  busy: 0 | 1 = 0,
  settingNull = false,
  now: 1000 | 50_000 = 1000
): ExpiryHistory["events"][number] => ({
  type: "alarm",
  now,
  tabs,
  busy,
  setting: 24,
  settingNull,
});

defineOracle<ExpiryHistory, ExpiryHistory, Observation[]>({
  id: "room.expiry-lifecycle",
  owns: ["document/life/expiry.ts"],
  law: {
    id: "room.expiry-lifecycle",
    statement:
      "Document expiry classifies disk/scratch/modified/unedited deterministically, postpones open or busy unedited docs by 1h, destroys unedited idle and unsaved scratch docs, honors setting=null, and makes deleted absorbing.",
    authority: "document/life/expiry.ts",
  },
  arbitrary: Arbitrary.schema(ExpiryHistorySchema),
  states: [
    "init-disk-kept",
    "init-scratch",
    "init-modified-kept",
    "init-unedited",
    "unedited-edited-kept",
    "scratch-saved",
    "kept-resaved",
    "unedited-save-noop",
    "never-expires",
    "unedited-postponed",
    "scratch-destroyed",
    "unedited-destroyed",
    "owner-deleted",
    "deleted-absorbing",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "unedited-postpone-save-noop-and-destroy",
        enters: ["init-unedited", "unedited-save-noop", "never-expires", "unedited-postponed", "unedited-destroyed", "deleted-absorbing"],
        build: () => ({
          init: { scratch: false, modified: false, disk: false },
          events: [{ type: "save" }, alarmEv(0, 0, true), alarmEv(1, 0), alarmEv(0, 1), alarmEv(0, 0, false, 50_000), { type: "edit" }],
        }),
      },
      {
        name: "scratch-saved-and-owner-deleted",
        enters: ["init-scratch", "scratch-saved", "kept-resaved", "owner-deleted", "deleted-absorbing"],
        build: () => ({
          init: { scratch: true, modified: true, disk: false },
          events: [{ type: "edit" }, { type: "save" }, { type: "save" }, alarmEv(), { type: "delete" }, { type: "delete" }],
        }),
      },
      {
        name: "scratch-destroyed-even-when-open",
        enters: ["init-scratch", "scratch-destroyed"],
        build: () => ({ init: { scratch: true, modified: false, disk: false }, events: [alarmEv(2, 1)] }),
      },
      {
        name: "unedited-edited-to-kept",
        enters: ["init-unedited", "unedited-edited-kept"],
        build: () => ({ init: { scratch: false, modified: false, disk: false }, events: [{ type: "edit" }, alarmEv()] }),
      },
      {
        name: "disk-init-kept",
        enters: ["init-disk-kept"],
        build: () => ({ init: { scratch: true, modified: false, disk: true }, events: [alarmEv()] }),
      },
      {
        name: "modified-init-kept",
        enters: ["init-modified-kept"],
        build: () => ({ init: { scratch: false, modified: true, disk: false }, events: [alarmEv()] }),
      },
    ],
  },
  targets: [realExpiryTarget, toyExpiryTarget],
  model: (plan) => runSyncModel(toyExpiryTarget, plan),
  check: (_p, trace, expected) =>
    differs("room.expiry-lifecycle", "trace", publicTrace(trace), expected, "expiry trace differs from toy") ?? pass,
  differential: { against: ["real", "toy"], project: publicTrace },
  calibrations: [
    {
      name: "catches-resurrected-deleted-doc",
      law: "room.expiry-lifecycle",
      history: "unedited-postpone-save-noop-and-destroy",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "step:5" ? { ...o, value: { state: "kept", effects: [] } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// 2. Document idle close lifecycle (`document/life/idle.ts`)
// ============================================================================

const IdleStepSchema = Schema.Union([
  Schema.Struct({ on: Schema.Literal("activity"), dt: Schema.Literals([0, 500, 5000]) }),
  Schema.Struct({ on: Schema.Literal("hold") }),
  Schema.Struct({ on: Schema.Literal("release"), dt: Schema.Literals([0, 500]) }),
  Schema.Struct({ on: Schema.Literal("timer") }),
  Schema.Struct({ on: Schema.Literal("cut"), dt: Schema.Literals([0, 2000, 60_000]), closable: Schema.Boolean, quiet: Schema.Boolean }),
  Schema.Struct({
    on: Schema.Literal("flushed"),
    dt: Schema.Literals([0, 2000, 60_000]),
    same: Schema.Boolean,
    quiet: Schema.Boolean,
    saved: Schema.Boolean,
  }),
]);
const IdleHistorySchema = Schema.Struct({
  ms: Schema.Literals([500, 60_000]),
  events: Schema.Array(IdleStepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(18)),
});
type IdleHistory = typeof IdleHistorySchema.Type;

function driveIdle(stepFn: typeof idleStep, plan: IdleHistory, observe: (c: string, v: unknown) => void): void {
  let state: Idle = IDLE_RESTING;
  let now = 100_000;
  for (let i = 0; i < plan.events.length; i++) {
    const raw = plan.events[i]!;
    if ("dt" in raw) now += raw.dt;
    const ev: IdleEvent =
      raw.on === "activity"
        ? { on: "activity", now }
        : raw.on === "hold"
          ? { on: "hold" }
          : raw.on === "release"
            ? { on: "release", now }
            : raw.on === "timer"
              ? { on: "timer" }
              : raw.on === "cut"
                ? { on: "cut", now, closable: raw.closable, quiet: raw.quiet }
                : { on: "flushed", now, same: raw.same, quiet: raw.quiet, saved: raw.saved };
    const prevBusy = state.busy;
    const res = stepFn(state, ev, plan.ms);
    state = res.state;
    if (ev.on === "release" && prevBusy === 0 && state.busy === 0) observe("reach", "release-clamped-zero");
    if (res.do?.do === "cut") observe("reach", "entered-cutting");
    if (res.do?.do === "flush") observe("reach", "entered-flushing");
    if (res.do?.do === "close") observe("reach", "closed-idle");
    if (ev.on === "cut" && !ev.closable && state.at === "resting") observe("reach", "not-closable-rest");
    if (ev.on === "flushed" && !ev.same && state.at === "resting") observe("reach", "other-room-rest");
    if (ev.on === "flushed" && ev.same && !ev.saved && res.do?.do === "wait") observe("reach", "unsaved-retry");
    observe(`step:${i}`, { state, do: res.do ?? null });
  }
}

const realIdleTarget: OracleTarget<IdleHistory> = { name: "real", kind: "real", drive: (p, o) => driveIdle(idleStep, p, o) };
const toyIdleTarget: OracleTarget<IdleHistory> = { name: "toy", kind: "toy", drive: (p, o) => driveIdle(toyIdleStep, p, o) };

defineOracle<IdleHistory, IdleHistory, Observation[]>({
  id: "room.idle-lifecycle",
  owns: ["document/life/idle.ts"],
  law: {
    id: "room.idle-lifecycle",
    statement:
      "idleStep clamps busy >= 0 on release, transitions waiting->cutting->flushing->resting(close) iff idle & saved & quiet & same, rests when unclosable/other-room, and re-arms wait on remaining time or min(ms, 1000).",
    authority: "document/life/idle.ts",
  },
  arbitrary: Arbitrary.schema(IdleHistorySchema),
  states: [
    "release-clamped-zero",
    "entered-cutting",
    "entered-flushing",
    "closed-idle",
    "not-closable-rest",
    "other-room-rest",
    "unsaved-retry",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "idle-close-retry-and-unbalanced-release",
        enters: [
          "release-clamped-zero",
          "entered-cutting",
          "entered-flushing",
          "closed-idle",
          "not-closable-rest",
          "other-room-rest",
          "unsaved-retry",
        ],
        build: () => ({
          ms: 60_000,
          events: [
            { on: "release", dt: 0 },
            { on: "timer" },
            { on: "cut", dt: 60_000, closable: true, quiet: true },
            { on: "flushed", dt: 0, same: true, quiet: true, saved: false },
            { on: "timer" },
            { on: "cut", dt: 60_000, closable: true, quiet: true },
            { on: "flushed", dt: 0, same: true, quiet: true, saved: true },
            { on: "activity", dt: 0 },
            { on: "timer" },
            { on: "cut", dt: 60_000, closable: false, quiet: true },
            { on: "activity", dt: 0 },
            { on: "timer" },
            { on: "cut", dt: 60_000, closable: true, quiet: true },
            { on: "flushed", dt: 0, same: false, quiet: true, saved: true },
          ],
        }),
      },
    ],
  },
  targets: [realIdleTarget, toyIdleTarget],
  model: (plan) => runSyncModel(toyIdleTarget, plan),
  check: (_p, trace, expected) =>
    differs("room.idle-lifecycle", "trace", publicTrace(trace), expected, "idle trace differs from toy") ?? pass,
  differential: { against: ["real", "toy"], project: publicTrace },
  calibrations: [
    {
      name: "catches-negative-busy-underflow",
      law: "room.idle-lifecycle",
      history: "idle-close-retry-and-unbalanced-release",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "step:0" ? { ...o, value: { ...(o.value as object), state: { at: "waiting", busy: -1, last: 100_000 } } } : o
        ),
    },
  ],
  determinism: true,
});

// ============================================================================
// 3. Document phase lifecycle (`document/life/phase.ts`)
// ============================================================================

const PhaseEvSchema = Schema.Union([
  Schema.Struct({ on: Schema.Literal("use") }),
  Schema.Struct({ on: Schema.Literal("load"), succeeds: Schema.Boolean }),
  Schema.Struct({ on: Schema.Literal("loaded"), ok: Schema.Boolean }),
  Schema.Struct({ on: Schema.Literal("closing") }),
  Schema.Struct({ on: Schema.Literal("closed") }),
  Schema.Struct({ on: Schema.Literal("destroy") }),
  Schema.Struct({ on: Schema.Literal("destroying") }),
  Schema.Struct({ on: Schema.Literal("destroyed") }),
]);
const PhaseHistorySchema = Schema.Array(PhaseEvSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16));
type PhaseHistory = typeof PhaseHistorySchema.Type;

function drivePhase(stepFn: typeof phaseNext, plan: PhaseHistory, observe: (c: string, v: unknown) => void): void {
  let phase: Phase<string> = { is: "closed" };
  let seq = 0;
  const loadTags = new WeakMap<Promise<unknown>, string | null>();
  const doneTags = new WeakMap<Promise<unknown>, string>();
  for (let i = 0; i < plan.length; i++) {
    const raw = plan[i]!;
    const roomTag = `room-${++seq}`;
    let ev: PhaseEvent<string>;
    if (raw.on === "load") {
      const p = raw.succeeds ? Promise.resolve(roomTag) : Promise.reject(new Error("fail"));
      p.catch(() => {});
      loadTags.set(p, raw.succeeds ? roomTag : null);
      ev = { on: "load", load: p };
    } else if (raw.on === "loaded") {
      ev = { on: "loaded", opened: raw.ok ? roomTag : null };
    } else if (raw.on === "closing") {
      const p = Promise.resolve();
      doneTags.set(p, `close-${seq}`);
      ev = { on: "closing", done: p };
    } else if (raw.on === "destroying") {
      const p = Promise.resolve();
      doneTags.set(p, `destroy-${seq}`);
      ev = { on: "destroying", done: p };
    } else {
      ev = { on: raw.on };
    }
    const prevPhase = phase;
    const res: { phase: Phase<string>; do?: PhaseDo<string> } = stepFn(phase, ev);
    phase = res.phase;
    let action: Record<string, unknown> | null = null;
    if (res.do) {
      if (res.do.do === "teardown") {
        const tag = prevPhase.is === "open" ? prevPhase.opened : prevPhase.is === "opening" ? (loadTags.get(prevPhase.load) ?? null) : null;
        observe("reach", tag ? "teardown-with-room" : "teardown-null");
        action = { do: "teardown", isPromise: res.do.room instanceof Promise, expectedRoom: tag };
      } else if (res.do.do === "await") {
        observe("reach", "use-await");
        action = { do: "await", load: loadTags.get(res.do.load) ?? "unknown" };
      } else if (res.do.do === "wait") {
        observe("reach", "wait-done");
        action = { do: "wait", done: doneTags.get(res.do.done) ?? "unknown" };
      } else if (res.do.do === "refuse") {
        observe("reach", "use-refused");
        action = { do: "refuse" };
      } else if (res.do.do === "load") {
        observe("reach", "use-load");
        action = { do: "load" };
      } else {
        observe("reach", "use-open");
        action = { do: "use", opened: res.do.opened };
      }
    }
    observe(`step:${i}`, { phase: phase.is, action });
  }
}

const realPhaseTarget: OracleTarget<PhaseHistory> = { name: "real", kind: "real", drive: (p, o) => drivePhase(phaseNext, p, o) };
const toyPhaseTarget: OracleTarget<PhaseHistory> = { name: "toy", kind: "toy", drive: (p, o) => drivePhase(toyPhaseNext, p, o) };

defineOracle<PhaseHistory, PhaseHistory, Observation[]>({
  id: "room.phase-lifecycle",
  owns: ["document/life/phase.ts"],
  law: {
    id: "room.phase-lifecycle",
    statement:
      "phase.next serializes opens, awaits in-flight loads/closes, refuses use while destroying, ignores stale loaded/closed/destroyed transitions, and resolves teardown room promises to the live room or null.",
    authority: "document/life/phase.ts",
  },
  arbitrary: Arbitrary.schema(PhaseHistorySchema),
  states: ["use-load", "use-await", "use-open", "wait-done", "use-refused", "teardown-with-room", "teardown-null"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "full-phase-cycle-and-destroy-races",
        enters: ["use-load", "use-await", "use-open", "wait-done", "use-refused", "teardown-with-room", "teardown-null"],
        build: () => [
          { on: "use" },
          { on: "load", succeeds: true },
          { on: "use" },
          { on: "destroy" },
          { on: "loaded", ok: false },
          { on: "load", succeeds: false },
          { on: "loaded", ok: true },
          { on: "use" },
          { on: "destroy" },
          { on: "closing" },
          { on: "use" },
          { on: "destroy" },
          { on: "closed" },
          { on: "destroy" },
          { on: "destroying" },
          { on: "destroying" },
          { on: "use" },
          { on: "destroy" },
          { on: "destroyed" },
        ],
      },
    ],
  },
  targets: [realPhaseTarget, toyPhaseTarget],
  model: (plan) => runSyncModel(toyPhaseTarget, plan),
  check: (_p, trace, expected) =>
    differs("room.phase-lifecycle", "trace", publicTrace(trace), expected, "phase trace differs from toy") ?? pass,
  differential: { against: ["real", "toy"], project: publicTrace },
  calibrations: [
    {
      name: "catches-use-allowed-while-destroying",
      law: "room.phase-lifecycle",
      history: "full-phase-cycle-and-destroy-races",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "step:16" ? { ...o, value: { phase: "destroying", action: { do: "load" } } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// 4. History cuts state machine (`document/history/cuts.ts`)
// ============================================================================

const CutEventSchema = Schema.Union([
  Schema.Struct({ on: Schema.Literal("edit"), author: Schema.NullOr(Schema.Literals(["ada", "bo", "cy"])) }),
  Schema.Struct({ on: Schema.Literal("cut") }),
  Schema.Struct({ on: Schema.Literal("cut-ended"), ok: Schema.Boolean }),
  Schema.Struct({ on: Schema.Literal("reset") }),
]);
const CutHistorySchema = Schema.Array(CutEventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(18));
type CutHistory = typeof CutHistorySchema.Type;

function driveCuts(stepFn: typeof nextCut, plan: CutHistory, observe: (c: string, v: unknown) => void): void {
  let state: Cuts = { is: "clean" };
  for (let i = 0; i < plan.length; i++) {
    const ev = plan[i]! as CutEvent;
    const prev = state;
    const res = stepFn(state, ev);
    state = res.cuts;
    if (prev.is === "clean" && ev.on === "edit") observe("reach", "burst-started");
    if (prev.is === "cutting" && ev.on === "edit") observe("reach", "edit-during-cut");
    if (prev.is === "cutting" && ev.on === "cut") observe("reach", "reentrant-cut-ignored");
    if (prev.is === "cutting" && ev.on === "cut-ended" && ev.ok && state.is === "clean") observe("reach", "cut-cleaned");
    if (prev.is === "cutting" && ev.on === "cut-ended" && !ev.ok && prev.taken) observe("reach", "cut-failed-restored");
    if (ev.on === "reset") observe("reach", "reset-clean");
    observe(`step:${i}`, { cuts: state, effects: res.effects });
  }
}

const realCutsTarget: OracleTarget<CutHistory> = { name: "real", kind: "real", drive: (p, o) => driveCuts(nextCut, p, o) };
const toyCutsTarget: OracleTarget<CutHistory> = { name: "toy", kind: "toy", drive: (p, o) => driveCuts(toyNextCut, p, o) };

defineOracle<CutHistory, CutHistory, Observation[]>({
  id: "room.history-cuts",
  owns: ["document/history/cuts.ts"],
  law: {
    id: "room.history-cuts",
    statement:
      "nextCut deduplicates burst authors, ignores re-entrant cut while cutting, queues concurrent after-edits, restores taken ∪ after on failure, and emits exact uncut/max/idle/stop/clean effects.",
    authority: "document/history/cuts.ts",
  },
  arbitrary: Arbitrary.schema(CutHistorySchema),
  states: ["burst-started", "edit-during-cut", "reentrant-cut-ignored", "cut-cleaned", "cut-failed-restored", "reset-clean"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "burst-concurrent-failure-and-reset",
        enters: ["burst-started", "edit-during-cut", "reentrant-cut-ignored", "cut-cleaned", "cut-failed-restored", "reset-clean"],
        build: () => [
          { on: "cut" },
          { on: "edit", author: "bo" },
          { on: "cut-ended", ok: false },
          { on: "edit", author: "ada" },
          { on: "edit", author: "ada" },
          { on: "cut" },
          { on: "cut" },
          { on: "cut-ended", ok: false },
          { on: "cut" },
          { on: "edit", author: "cy" },
          { on: "cut-ended", ok: false },
          { on: "cut" },
          { on: "cut-ended", ok: true },
          { on: "edit", author: null },
          { on: "reset" },
        ],
      },
    ],
  },
  targets: [realCutsTarget, toyCutsTarget],
  model: (plan) => runSyncModel(toyCutsTarget, plan),
  check: (_p, trace, expected) =>
    differs("room.history-cuts", "trace", publicTrace(trace), expected, "cuts trace differs from toy") ?? pass,
  differential: { against: ["real", "toy"], project: publicTrace },
  calibrations: [
    {
      name: "catches-lost-burst-on-failed-cut",
      law: "room.history-cuts",
      history: "burst-concurrent-failure-and-reset",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "step:7" ? { ...o, value: { cuts: { is: "clean" }, effects: [] } } : o)),
    },
  ],
  determinism: true,
});
