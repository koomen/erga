// The page that comes back, for the Edits oracle: a tab that was away (offline, asleep, closed) and its replica. The
// replica's start (page-runtime/room/replica-state.ts, real beside toy, below), the replica kept in the browser
// (room-kept.ts) and the tab's side of the room, where what it typed while away merges into the text (room-collab.ts).
// They were among the Editor oracle's runtime laws (runtime-laws.ts); what they hold is a merge of edits.
//
// Survivors: replica-state.ts `r.at == "empty" && r.kept` (case "slow") → `r.kept`, and `r.at == "kept" ? … : same`
// (case "synced") → its then: equal, as only `empty` has `kept`, and `room` gives the same state and no effects.

import { Arbitrary, Schema } from "effect";
import {
  holdsState as realHoldsState,
  replicaStep as realReplicaStep,
  STARTING as REAL_STARTING,
  type ReplicaEvent,
} from "../../../page-runtime/room/replica-state.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import { TOY_STARTING, toyHoldsState, toyReplicaStep } from "./toy.ts";
import "./room-kept.ts";
import "./room-drafts.ts";
import "./room-collab.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ===========================================================================
// Replica startup state machine (`page-runtime/room/replica-state.ts`)
// ===========================================================================

const ReplicaEventSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("started"),
    got: Schema.Boolean,
    kept: Schema.Boolean,
    connecting: Schema.Boolean,
    fresh: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("failed") }),
  Schema.Struct({ type: Schema.Literal("slow") }),
  Schema.Struct({ type: Schema.Literal("synced") }),
]);

const ReplicaHistorySchema = Schema.Struct({
  events: Schema.Array(ReplicaEventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
});

type ReplicaHistory = typeof ReplicaHistorySchema.Type;

function driveReplica(
  h: ReplicaHistory,
  observe: (checkpoint: string, value: unknown) => void,
  start: typeof REAL_STARTING,
  stepFn: typeof realReplicaStep,
  holdsFn: typeof realHoldsState
): void {
  let r = start;
  let readyCount = 0;
  const steps = (h.events as ReplicaEvent[]).map((e) => {
    const prev = r;
    const t = stepFn(r, e);
    r = t.state;
    readyCount += t.effects.filter((x) => x === "ready").length;
    if (r.at === "empty") observe("reach", "empty");
    if (r.at === "kept") observe("reach", "kept");
    if (r.at === "room") observe("reach", "room");
    if (prev.at === "starting" && prev.synced && (e.type === "synced" || (e.type === "started" && e.got)))
      observe("reach", "synced-then-second-ready-event");
    return { state: r, effects: t.effects, holds: holdsFn(r) };
  });
  observe("readyCount", readyCount);
  observe("steps", steps);
}

defineOracle({
  id: "page.replica-state",
  owns: ["page-runtime/room/replica-state.ts"],
  law: {
    id: "replica-ready-at-most-once",
    statement:
      "replicaStep emits 'ready' at most once across any event sequence (including repeated synced or synced->started(got:true)), preserves monotonicity of holdsState, and transitions cleanly between starting, empty, kept, and room.",
    authority: "page-runtime/room/replica-state.ts",
  },
  arbitrary: Arbitrary.schema(ReplicaHistorySchema),
  states: ["empty", "kept", "room", "synced-then-second-ready-event"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "synced-twice-then-started-got",
        enters: ["room", "synced-then-second-ready-event"],
        build: (): ReplicaHistory => ({
          events: [{ type: "synced" }, { type: "synced" }, { type: "started", got: true, kept: true, connecting: false, fresh: false }],
        }),
      },
      {
        name: "empty-failed-to-kept-then-synced",
        enters: ["empty", "kept", "room"],
        build: (): ReplicaHistory => ({
          events: [{ type: "started", got: false, kept: true, connecting: false, fresh: false }, { type: "failed" }, { type: "synced" }],
        }),
      },
      {
        name: "failed-first-then-started-kept",
        enters: ["kept", "room"],
        build: (): ReplicaHistory => ({
          events: [{ type: "failed" }, { type: "started", got: false, kept: true, connecting: true, fresh: false }, { type: "synced" }],
        }),
      },
      {
        name: "fresh-kept-slow-room-then-synced",
        enters: ["empty", "kept", "room"],
        build: (): ReplicaHistory => ({
          events: [{ type: "started", got: false, kept: true, connecting: false, fresh: true }, { type: "slow" }, { type: "synced" }],
        }),
      },
    ],
  },
  model: (h) => {
    let r = TOY_STARTING;
    let readyCount = 0;
    const steps = (h.events as ReplicaEvent[]).map((e) => {
      const t = toyReplicaStep(r, e);
      r = t.state;
      readyCount += t.effects.filter((x) => x === "ready").length;
      return { state: r, effects: t.effects, holds: toyHoldsState(r) };
    });
    return { readyCount, steps };
  },
  targets: [
    { name: "real", kind: "real", drive: (h, o) => driveReplica(h, o, REAL_STARTING, realReplicaStep, realHoldsState) },
    { name: "toy", kind: "toy", drive: (h, o) => driveReplica(h, o, TOY_STARTING, toyReplicaStep, toyHoldsState) },
  ],
  check: (_h, trace, exp) => {
    const readyCount = obsOf(trace, "readyCount") as number;
    if (readyCount > 1) {
      return violation("replica-ready-at-most-once", "readyCount", "emitted 'ready' more than once", {
        actual: readyCount,
        expected: "<= 1",
      });
    }
    const steps = obsOf(trace, "steps") as typeof exp.steps;
    for (let i = 1; i < steps.length; i++) {
      if (steps[i - 1]!.holds && !steps[i]!.holds) {
        return violation("replica-ready-at-most-once", `steps[${i}]`, "holdsState regressed from true to false", {
          actual: steps[i]!,
          expected: "holds=true",
        });
      }
    }
    return differs("replica-ready-at-most-once", "steps", steps, exp.steps, "replicaStep diverged from model") ?? pass;
  },
  calibrations: [
    {
      name: "duplicate-ready-caught",
      law: "replica-ready-at-most-once",
      difference: "more than once",
      history: "synced-twice-then-started-got",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "readyCount" ? { checkpoint: o.checkpoint, value: 2 } : o)),
    },
  ],
  determinism: true,
  differential: {
    against: ["real", "toy"],
    project: (trace) => ({ readyCount: obsOf(trace, "readyCount"), steps: obsOf(trace, "steps") }),
  },
});
