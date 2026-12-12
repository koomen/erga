// Dual-target behavioral oracles for System 6 (The Agents): turn lifecycle & client send gate.
import { Arbitrary, Schema } from "effect";
import { IDLE, isApproved, next as realTurnNext, type Turn, type TurnEffect, type TurnEvent } from "../../../agents/turn.ts";
import { canSend as realCanSend, type SendFacts, type SendPath } from "../../../client/agent/send-gate.ts";
import { defineOracle, differs, pass, type Verdict, violation } from "../index.ts";
import { TOY_IDLE, toyCanSend, toyTurnNext } from "./toy.ts";

// ================================================================ 1. Turn Lifecycle (agents/turn.ts)

const CallId = Schema.Literals(["c1", "c2"]);

const TurnEventSchema = Schema.Union([
  Schema.Struct({ e: Schema.Literal("prompt") }),
  Schema.Struct({ e: Schema.Literal("reset") }),
  Schema.Struct({ e: Schema.Literal("resume") }),
  Schema.Struct({ e: Schema.Literal("restoreQuestion"), id: CallId }),
  Schema.Struct({ e: Schema.Literal("resumed"), going: Schema.Boolean, steered: Schema.Boolean }),
  Schema.Struct({ e: Schema.Literal("approve"), id: CallId }),
  Schema.Struct({ e: Schema.Literal("deny"), id: CallId }),
  Schema.Struct({ e: Schema.Literal("ran"), id: CallId }),
  Schema.Struct({ e: Schema.Literal("ended"), steered: Schema.Boolean, asking: Schema.NullOr(CallId) }),
]);

type RawTurnEvent = typeof TurnEventSchema.Type;

function toTurnEvent(ev: RawTurnEvent): TurnEvent {
  if (ev.e === "ended") {
    return ev.asking != null ? { e: "ended", steered: ev.steered, asking: ev.asking } : { e: "ended", steered: ev.steered };
  }
  return ev;
}

interface TurnStepObs {
  readonly before: Turn;
  readonly event: TurnEvent;
  readonly after: Turn;
  readonly effects: readonly TurnEffect[];
}

function driveTurn(
  stepFn: (t: Turn, ev: TurnEvent) => [Turn, TurnEffect[]],
  initial: Turn,
  events: readonly RawTurnEvent[],
  observe: (checkpoint: string, value: unknown) => void
): void {
  let state = initial;
  for (let i = 0; i < events.length; i++) {
    const ev = toTurnEvent(events[i]!);
    const before = state;
    const [after, effects] = stepFn(before, ev);
    state = after;
    observe("step", { before, event: ev, after, effects });

    // Record semantic reach states
    observe("reach", after.at);
    if (after.at === "running" && after.approved !== undefined) observe("reach", "approved");
    if (before.at === "running" && before.approved !== undefined && ev.e === "ran" && ev.id === before.approved) {
      observe("reach", "approval-consumed");
    }
    if (before.at === "running" && before.approved !== undefined && ev.e === "ran" && ev.id !== before.approved) {
      observe("reach", "approval-kept-other-ran");
    }
    if (after.at === "resuming" && after.reset) observe("reach", "resuming-reset");
    if (before.at === "resuming" && before.reset && ev.e === "reset") observe("reach", "resuming-reset-idempotent");
    if (before.at === "running" && ev.e === "ended" && ev.asking != null && ev.steered) observe("reach", "denied-by-steer");
    if (before.at === "running" && before.approved !== undefined && ev.e === "ended" && ev.steered) {
      observe("reach", "approved-cleared-on-steered-end");
    }
    if (before.at === "asking" && (ev.e === "approve" || ev.e === "deny") && ev.id !== before.id) {
      observe("reach", "wrong-id-ignored");
    }
    if (before.at === "asking" && ev.e === "prompt") observe("reach", "asking-prompt-denies");
    if (before.at === "stopping" && ev.e !== "ended") observe("reach", "stopping-absorbs");
  }
}

defineOracle<readonly RawTurnEvent[], readonly RawTurnEvent[], readonly TurnStepObs[]>({
  id: "agents.turn.lifecycle",
  owns: ["agents/turn.ts"],
  law: {
    id: "AGENTS-TURN-01",
    statement:
      "Turn transitions preserve state/effect invariants across idle, running, stopping, asking, and resuming: messages steer running/non-reset resuming turns, reset waits in stopping until ended, approval matches only its exact call id until ran and clears on any ended event, and wrong-id answers are ignored.",
    authority: "agents/turn.ts (state contract & comments) and tests/unit/agents/agent-turn.test.ts",
  },
  arbitrary: Arbitrary.schema(Schema.Array(TurnEventSchema).check(Schema.isMaxLength(16))),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "approve-other-ran-then-consumed",
        enters: ["running", "asking", "approved", "approval-kept-other-ran", "approval-consumed", "idle"],
        build: () => [
          { e: "prompt" },
          { e: "ended", steered: false, asking: "c1" },
          { e: "approve", id: "c1" },
          { e: "ran", id: "c2" },
          { e: "ran", id: "c1" },
          { e: "ended", steered: false, asking: null },
        ],
      },
      {
        name: "asking-wrong-id-and-prompt-deny-and-reset",
        enters: ["asking", "wrong-id-ignored", "asking-prompt-denies", "stopping", "stopping-absorbs", "idle"],
        build: () => [
          { e: "prompt" },
          { e: "ended", steered: false, asking: "c1" },
          { e: "approve", id: "c2" },
          { e: "deny", id: "c2" },
          { e: "prompt" },
          { e: "ended", steered: false, asking: "c2" },
          { e: "deny", id: "c2" },
          { e: "reset" },
          { e: "prompt" },
          { e: "reset" },
          { e: "ended", steered: true, asking: "c1" },
        ],
      },
      {
        name: "ended-asking-steered-and-asking-reset",
        enters: ["denied-by-steer", "asking", "idle"],
        build: () => [
          { e: "prompt" },
          { e: "ended", steered: true, asking: "c1" },
          { e: "ended", steered: false, asking: "c2" },
          { e: "reset" },
          { e: "reset" },
        ],
      },
      {
        name: "approved-cleared-on-steered-end",
        enters: ["approved", "approved-cleared-on-steered-end", "denied-by-steer", "running"],
        build: () => [
          { e: "prompt" },
          { e: "ended", steered: false, asking: "c1" },
          { e: "approve", id: "c1" },
          { e: "ended", steered: true, asking: "c1" },
          { e: "ended", steered: false, asking: "c2" },
          { e: "approve", id: "c2" },
          { e: "ended", steered: true, asking: null },
        ],
      },
      {
        name: "resuming-steer-and-double-reset",
        enters: ["resuming", "resuming-reset", "resuming-reset-idempotent", "running", "idle"],
        build: () => [
          { e: "restoreQuestion", id: "c1" },
          { e: "approve", id: "c2" },
          { e: "reset" },
          { e: "resume" },
          { e: "prompt" },
          { e: "resumed", going: false, steered: true },
          { e: "ended", steered: false, asking: null },
          { e: "resume" },
          { e: "resumed", going: true, steered: false },
          { e: "ended", steered: false, asking: null },
          { e: "resume" },
          { e: "resumed", going: false, steered: false },
          { e: "resume" },
          { e: "reset" },
          { e: "reset" },
          { e: "prompt" },
          { e: "resumed", going: true, steered: true },
        ],
      },
    ],
  },
  states: [
    "idle",
    "running",
    "approved",
    "approval-consumed",
    "approval-kept-other-ran",
    "stopping",
    "stopping-absorbs",
    "asking",
    "wrong-id-ignored",
    "asking-prompt-denies",
    "denied-by-steer",
    "approved-cleared-on-steered-end",
    "resuming",
    "resuming-reset",
    "resuming-reset-idempotent",
  ],
  model: (events) => {
    const expected: TurnStepObs[] = [];
    let state = TOY_IDLE;
    for (const raw of events) {
      const ev = toTurnEvent(raw);
      const before = state;
      const [after, effects] = toyTurnNext(before, ev);
      expected.push({ before, event: ev, after, effects });
      state = after;
    }
    return expected;
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (events, observe) => driveTurn(realTurnNext, IDLE, events, observe),
    },
    {
      name: "toy",
      kind: "toy",
      drive: (events, observe) => driveTurn(toyTurnNext, TOY_IDLE, events, observe),
    },
  ],
  check: (_events, trace, expected): Verdict => {
    const steps = trace.filter((o) => o.checkpoint === "step").map((o) => o.value as TurnStepObs);
    const lenDiff = differs("AGENTS-TURN-01", "step-count", steps.length, expected.length, "step count mismatch");
    if (lenDiff) return lenDiff;

    for (let i = 0; i < steps.length; i++) {
      const act = steps[i]!;
      const exp = expected[i]!;

      for (const id of ["c1", "c2"]) {
        const allowed = exp.after.at === "running" && exp.after.approved === id;
        const mismatch = differs(
          "AGENTS-TURN-01",
          `step[${i}].approval.${id}`,
          isApproved(act.after, id),
          allowed,
          "approval is for one call only"
        );
        if (mismatch) return mismatch;
      }

      // Universal structural effect laws
      if (act.effects.includes("clear") && act.after.at !== "idle") {
        return violation("AGENTS-TURN-01", `step[${i}]`, '"clear" effect must only land in idle', {
          actual: act,
          expected: exp,
        });
      }
      if (act.effects.includes("interrupt") && act.after.at !== "stopping") {
        return violation("AGENTS-TURN-01", `step[${i}]`, '"interrupt" effect must only enter stopping', {
          actual: act,
          expected: exp,
        });
      }
      if (act.effects.includes("start") && act.after.at !== "running") {
        return violation("AGENTS-TURN-01", `step[${i}]`, '"start" effect must only land in running', {
          actual: act,
          expected: exp,
        });
      }
      if (act.before.at === "running" && act.event.e === "ended" && act.after.at === "running" && act.after.approved !== undefined) {
        return violation("AGENTS-TURN-01", `step[${i}]`, "prior approved call id leaked across ended into a new run", {
          actual: act.after,
          expected: exp.after,
        });
      }

      const fxDiff = differs("AGENTS-TURN-01", `step[${i}].effects`, act.effects, exp.effects, "emitted effects differ from specification");
      if (fxDiff) return fxDiff;

      const stateDiff = differs("AGENTS-TURN-01", `step[${i}].after`, act.after, exp.after, "next state differs from specification");
      if (stateDiff) return stateDiff;
    }
    return pass;
  },
  differential: {
    against: ["real", "toy"],
    project: (trace) =>
      trace
        .filter((o) => o.checkpoint === "step")
        .map((o) => {
          const s = o.value as TurnStepObs;
          return { after: s.after, effects: s.effects };
        }),
  },
  calibrations: [
    {
      name: "corrupted-state-after-reset",
      law: "AGENTS-TURN-01",
      difference: '"interrupt" effect must only enter stopping',
      history: "asking-wrong-id-and-prompt-deny-and-reset",
      corrupt: (trace) => {
        const idx = trace.findIndex((o) => o.checkpoint === "step" && (o.value as TurnStepObs).after.at === "stopping");
        if (idx >= 0) {
          const v = trace[idx]!.value as TurnStepObs;
          trace[idx] = { checkpoint: "step", value: { ...v, after: { at: "idle" } } };
        }
        return trace;
      },
    },
    {
      name: "dropped-deny-effect-on-steer",
      law: "AGENTS-TURN-01",
      difference: "emitted effects differ",
      history: "ended-asking-steered-and-asking-reset",
      corrupt: (trace) => {
        const idx = trace.findIndex((o) => o.checkpoint === "step" && (o.value as TurnStepObs).effects.includes("deny"));
        if (idx >= 0) {
          const v = trace[idx]!.value as TurnStepObs;
          trace[idx] = { checkpoint: "step", value: { ...v, effects: v.effects.filter((e) => e !== "deny") } };
        }
        return trace;
      },
    },
  ],
  determinism: true,
});

// ================================================================ 2. Client Send Gate (client/agent/send-gate.ts)

const SendGateInputSchema = Schema.Struct({
  path: Schema.Literals(["box", "editor"]),
  off: Schema.NullOr(Schema.Literals(["The agent is off.", "No key set.", ""])),
  disconnected: Schema.Union([Schema.Undefined, Schema.Null, Schema.Literals(["Local agent disconnected.", ""])]),
  reading: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  text: Schema.Literals(["", "   ", "\n\t", "hi", "  fix this  "]),
  files: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
});

type SendGateInput = typeof SendGateInputSchema.Type;

function toSendFacts(i: SendGateInput): SendFacts {
  return {
    off: i.off,
    ...(i.disconnected !== undefined ? { disconnected: i.disconnected } : {}),
    reading: i.reading,
    text: i.text,
    files: i.files,
  };
}

function driveSendGate(
  fn: (path: SendPath, facts: SendFacts) => string | null,
  input: SendGateInput,
  observe: (checkpoint: string, value: unknown) => void
): void {
  const facts = toSendFacts(input);
  const res = fn(input.path, facts);
  observe("result", res);

  if (facts.off) observe("reach", "blocked-off");
  else if (facts.disconnected) observe("reach", "blocked-disconnected");
  else if (input.path === "editor") observe("reach", "editor-bypass");
  else if (facts.reading > 0) observe("reach", "blocked-reading");
  else if (!facts.text.trim() && facts.files === 0) observe("reach", "blocked-empty");
  else if (facts.text.trim()) observe("reach", "allowed-text");
  else observe("reach", "allowed-files");
}

defineOracle<SendGateInput, SendGateInput, string | null>({
  id: "agents.send-gate.policy",
  owns: ["client/agent/send-gate.ts"],
  law: {
    id: "AGENTS-SENDGATE-01",
    statement:
      "canSend enforces strict refusal precedence (off > disconnected > editor-bypass > reading > empty-box), isolates editor shortcuts from box attachments/text, and never returns an empty silent refusal.",
    authority: "client/agent/send-gate.ts and tests/unit/client/agent-panel-machines.test.ts",
  },
  arbitrary: Arbitrary.schema(SendGateInputSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "off-beats-everything",
        enters: ["blocked-off"],
        build: () => ({ path: "box", off: "The agent is off.", disconnected: "Local agent disconnected.", reading: 2, text: "", files: 0 }),
      },
      {
        name: "disconnected-blocks-editor-too",
        enters: ["blocked-disconnected"],
        build: () => ({ path: "editor", off: null, disconnected: "Local agent disconnected.", reading: 0, text: "hi", files: 1 }),
      },
      {
        name: "editor-bypasses-reading-and-empty",
        enters: ["editor-bypass"],
        build: () => ({ path: "editor", off: null, disconnected: null, reading: 2, text: "   ", files: 0 }),
      },
      {
        name: "box-reading-blocks-valid-text",
        enters: ["blocked-reading"],
        build: () => ({ path: "box", off: null, disconnected: undefined, reading: 1, text: "hi", files: 1 }),
      },
      {
        name: "box-whitespace-no-files-blocked",
        enters: ["blocked-empty"],
        build: () => ({ path: "box", off: "", disconnected: "", reading: 0, text: "   ", files: 0 }),
      },
      {
        name: "box-with-text-allowed",
        enters: ["allowed-text"],
        build: () => ({ path: "box", off: null, disconnected: null, reading: 0, text: "hi", files: 0 }),
      },
      {
        name: "box-files-only-allowed",
        enters: ["allowed-files"],
        build: () => ({ path: "box", off: null, disconnected: null, reading: 0, text: "   ", files: 1 }),
      },
    ],
  },
  states: ["blocked-off", "blocked-disconnected", "editor-bypass", "blocked-reading", "blocked-empty", "allowed-text", "allowed-files"],
  model: (input) => toyCanSend(input.path, toSendFacts(input)),
  targets: [
    { name: "real", kind: "real", drive: (i, obs) => driveSendGate(realCanSend, i, obs) },
    { name: "toy", kind: "toy", drive: (i, obs) => driveSendGate(toyCanSend, i, obs) },
  ],
  check: (_input, trace, expected): Verdict => {
    const actual = trace.find((o) => o.checkpoint === "result")?.value as string | null;
    if (actual === "") {
      return violation("AGENTS-SENDGATE-01", "result", "silent empty refusal string is forbidden", { actual, expected });
    }
    return differs("AGENTS-SENDGATE-01", "result", actual, expected, "send gate verdict differs from precedence policy") ?? pass;
  },
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.find((o) => o.checkpoint === "result")?.value ?? null,
  },
  calibrations: [
    {
      name: "wrong-precedence-disconnected-over-off",
      law: "AGENTS-SENDGATE-01",
      difference: "send gate verdict differs",
      history: "off-beats-everything",
      corrupt: (trace) => {
        const idx = trace.findIndex((o) => o.checkpoint === "result");
        if (idx >= 0) trace[idx] = { checkpoint: "result", value: "Local agent disconnected." };
        return trace;
      },
    },
    {
      name: "editor-blocked-while-reading",
      law: "AGENTS-SENDGATE-01",
      difference: "send gate verdict differs",
      history: "editor-bypasses-reading-and-empty",
      corrupt: (trace) => {
        const idx = trace.findIndex((o) => o.checkpoint === "result");
        if (idx >= 0) trace[idx] = { checkpoint: "result", value: "Reading the attached files…" };
        return trace;
      },
    },
  ],
  determinism: true,
});
