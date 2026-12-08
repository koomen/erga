// Dual-target Erga Oracle for Bridge Wire Protocol & ACP Turn Machine:
//   - contracts/bridge/protocol.ts
//   - bridge/drivers/turn.ts (including causal submission-order FIFO across multiple refused steers)

import { Arbitrary } from "effect";
import { ACP_IDLE, type AcpTurn, type AcpTurnEffect, type AcpTurnEvent, acpTurnStep } from "../../../bridge/drivers/turn.ts";
import {
  bridgeIdOf,
  EMBEDDED_THREAD,
  type FromBridge,
  isLocalChoice,
  LOCAL_PREFIX,
  localChoice,
  localThreadKey,
  parseFromBridge,
  parseToBridge,
  type ToBridge,
} from "../../../contracts/bridge/protocol.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import {
  buildFromFrame,
  buildToFrame,
  type ProtocolHistory,
  ProtocolHistorySchema,
  rawMalformed,
  type TurnHistory,
  TurnHistorySchema,
} from "./schemas.ts";
import {
  TOY_ACP_IDLE,
  TOY_EMBEDDED_THREAD,
  TOY_LOCAL_PREFIX,
  type ToyAcpTurn,
  toyAcpTurnStep,
  toyBridgeIdOf,
  toyIsLocalChoice,
  toyLocalChoice,
  toyLocalThreadKey,
  toyParseFromBridge,
  toyParseToBridge,
} from "./toy.ts";

// ================================================================ 1. Wire protocol & addressing

interface ProtocolOps {
  readonly prefix: string;
  readonly embedded: string;
  readonly localChoice: (id: string) => string;
  readonly localThreadKey: (id: string, thread: string) => string;
  readonly isLocalChoice: (c: string | null | undefined) => boolean;
  readonly bridgeIdOf: (c: string) => string | null;
  readonly parseFrom: (raw: string) => FromBridge | null;
  readonly parseTo: (raw: string) => ToBridge | null;
}

function driveProtocol(ops: ProtocolOps, h: ProtocolHistory, observe: (cp: string, val: unknown) => void): void {
  observe("constants", { prefix: ops.prefix, embedded: ops.embedded });
  observe(
    "from_results",
    h.fromFrames.map((spec) => {
      const built = buildFromFrame(spec);
      observe("reach", built.reach);
      return { decoded: ops.parseFrom(built.raw), cross: ops.parseTo(built.raw) };
    })
  );
  observe(
    "to_results",
    h.toFrames.map((spec) => {
      const built = buildToFrame(spec);
      observe("reach", built.reach);
      return { decoded: ops.parseTo(built.raw), cross: ops.parseFrom(built.raw) };
    })
  );
  observe(
    "malformed_results",
    h.malformed.map((m) => {
      const raw = rawMalformed(m);
      observe("reach", "rejected-malformed");
      return { from: ops.parseFrom(raw), to: ops.parseTo(raw) };
    })
  );
  observe(
    "addressing",
    h.bridgeIds.map((id) => {
      const choice = ops.localChoice(id);
      const key = ops.localThreadKey(id, h.threadId);
      const isLoc = ops.isLocalChoice(choice);
      const back = ops.bridgeIdOf(choice);
      observe("reach", isLoc ? "addressing-local" : "addressing-nonlocal");
      return { id, choice, key, isLoc, back };
    })
  );
  observe(
    "probes",
    h.probeChoices.map((c) => {
      const isLoc = ops.isLocalChoice(c);
      const back = typeof c === "string" ? ops.bridgeIdOf(c) : null;
      observe("reach", isLoc ? "addressing-local" : "addressing-nonlocal");
      return { isLoc, back };
    })
  );
}

const realProtocolOps: ProtocolOps = {
  prefix: LOCAL_PREFIX,
  embedded: EMBEDDED_THREAD,
  localChoice,
  localThreadKey,
  isLocalChoice,
  bridgeIdOf,
  parseFrom: parseFromBridge,
  parseTo: parseToBridge,
};

const toyProtocolOps: ProtocolOps = {
  prefix: TOY_LOCAL_PREFIX,
  embedded: TOY_EMBEDDED_THREAD,
  localChoice: toyLocalChoice,
  localThreadKey: toyLocalThreadKey,
  isLocalChoice: toyIsLocalChoice,
  bridgeIdOf: toyBridgeIdOf,
  parseFrom: toyParseFromBridge,
  parseTo: toyParseToBridge,
};

defineOracle({
  id: "bridge-protocol-framing",
  owns: ["contracts/bridge/protocol.ts"],
  law: {
    id: "bridge.protocol.framing",
    statement:
      "FromBridge and ToBridge frames round-trip losslessly, are strictly direction-disjoint, reject malformed inputs as null without throwing, and local: addressing is a bijection on non-empty bridgeIds.",
    authority: "contracts/bridge/protocol.ts",
  },
  arbitrary: Arbitrary.schema(ProtocolHistorySchema),
  states: [
    "from-hello",
    "from-bind",
    "from-unbind",
    "from-event",
    "from-log",
    "from-turn-done",
    "to-prompt",
    "to-reset",
    "to-answer",
    "to-model",
    "to-disconnect",
    "to-update",
    "rejected-malformed",
    "addressing-local",
    "addressing-nonlocal",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      {
        name: "all-from-variants-and-excess-strip",
        enters: ["from-hello", "from-bind", "from-unbind", "from-event", "from-log", "from-turn-done", "rejected-malformed"],
        build: (base): ProtocolHistory => ({
          ...base,
          fromFrames: [
            {
              kind: "from_hello",
              id: "b1",
              agent: "antigravity",
              label: "Antigravity",
              version: "v1",
              doc: "d1",
              sessionId: "s1",
              threadId: "t1",
              cwd: "/repo",
              model: "m1",
              models: [{ id: "m1", label: "Model 1" }],
              attached: true,
              reconnect: false,
              addExtra: true,
            },
            {
              kind: "from_bind",
              doc: "d1",
              label: "Label A",
              sessionId: null,
              threadId: "t1",
              cwd: "/repo",
              attached: false,
              reconnect: true,
            },
            { kind: "from_unbind", doc: "d1" },
            { kind: "from_event", doc: null, evKind: "text", text: "hi" },
            { kind: "from_log", doc: "d1", itemCount: 2, busy: true, undoable: 3 },
            { kind: "from_turn_done", doc: null },
          ],
          malformed: ["bad-json", "bind-null-doc", "event-array-ev", "log-bad-undoable", "hello-bad-models"],
        }),
      },
      {
        name: "all-to-variants-and-addressing-boundaries",
        enters: [
          "to-prompt",
          "to-reset",
          "to-answer",
          "to-model",
          "to-disconnect",
          "to-update",
          "rejected-malformed",
          "addressing-local",
          "addressing-nonlocal",
        ],
        build: (base): ProtocolHistory => ({
          ...base,
          toFrames: [
            { kind: "to_prompt", doc: "d1", docAddress: "d1", text: "hello", context: null, withFiles: true, id: "v1" },
            { kind: "to_reset", doc: null, threadId: undefined },
            { kind: "to_reset", doc: "d1", threadId: "v1" },
            { kind: "to_answer", doc: "d1", id: "call-1", approve: true, choice: "ch-1" },
            { kind: "to_model", doc: null, model: "opus" },
            { kind: "to_disconnect" },
            { kind: "to_update", version: "2.3.4", sha256: "deadbeef" },
          ],
          malformed: ["json-null", "json-array", "unknown-type", "prompt-missing-context", "answer-bad-approve", "update-missing-sha"],
          bridgeIds: ["", "a", "agy-1"],
          probeChoices: [null, undefined, "", "embedded", "local:", "local:a", "remote:1"],
        }),
      },
    ],
  },
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => driveProtocol(realProtocolOps, h, obs) },
    { name: "toy", kind: "toy", drive: (h, obs) => driveProtocol(toyProtocolOps, h, obs) },
  ],
  model: (h) => ({
    constants: { prefix: "local:", embedded: "embedded" },
    fromResults: h.fromFrames.map((f) => ({ decoded: buildFromFrame(f).expected, cross: null })),
    toResults: h.toFrames.map((f) => ({ decoded: buildToFrame(f).expected, cross: null })),
    malformedResults: h.malformed.map(() => ({ from: null, to: null })),
    addressing: h.bridgeIds.map((id) => ({
      id,
      choice: `local:${id}`,
      key: `local:${id}:${h.threadId}`,
      isLoc: id.length > 0,
      back: id.length > 0 ? id : null,
    })),
    probes: h.probeChoices.map((c) => {
      const isLoc = typeof c === "string" && c.startsWith("local:") && c.length > "local:".length;
      return { isLoc, back: isLoc && typeof c === "string" ? c.slice("local:".length) : null };
    }),
  }),
  check: (_h, trace, expected) => {
    const get = (cp: string) => trace.find((o) => o.checkpoint === cp)?.value;
    return (
      differs("bridge.protocol.framing", "constants", get("constants"), expected.constants) ??
      differs("bridge.protocol.framing", "from_results", get("from_results"), expected.fromResults) ??
      differs("bridge.protocol.framing", "to_results", get("to_results"), expected.toResults) ??
      differs("bridge.protocol.framing", "malformed_results", get("malformed_results"), expected.malformedResults) ??
      differs("bridge.protocol.framing", "addressing", get("addressing"), expected.addressing) ??
      differs("bridge.protocol.framing", "probes", get("probes"), expected.probes) ??
      pass
    );
  },
  differential: { against: ["real", "toy"] },
  determinism: true,
  calibrations: [
    {
      name: "rejects-cross-direction-leak",
      law: "bridge.protocol.framing",
      history: "all-from-variants-and-excess-strip",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "from_results"
            ? { ...o, value: (o.value as Array<Record<string, unknown>>).map((r, i) => (i === 0 ? { ...r, cross: r.decoded } : r)) }
            : o
        ),
    },
    {
      name: "rejects-empty-local-choice-accepted",
      law: "bridge.protocol.framing",
      history: "all-to-variants-and-addressing-boundaries",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "addressing"
            ? { ...o, value: (o.value as Array<Record<string, unknown>>).map((r) => (r.id === "" ? { ...r, isLoc: true, back: "" } : r)) }
            : o
        ),
    },
  ],
});

// ================================================================ 2. ACP turn & steering lifecycle (including causal FIFO)

interface TurnStepRecord {
  readonly evOn: "prompt" | "answered";
  readonly evError: string | null;
  readonly evAlone: boolean;
  readonly beforeAt: "idle" | "working";
  readonly beforeInFlight: number;
  readonly beforeHeldCount: number;
  readonly stateAt: "idle" | "working";
  readonly inFlight: number;
  readonly heldCount: number;
  readonly held: readonly number[];
  readonly effects: readonly AcpTurnEffect<number>[];
}

interface TurnDriverBackend<S> {
  readonly init: S;
  readonly step: (state: S, ev: AcpTurnEvent<number>) => [S, AcpTurnEffect<number>[]];
  readonly summarize: (state: S) => { at: "idle" | "working"; inFlight: number; held: readonly number[] };
}

function driveTurn<S>(backend: TurnDriverBackend<S>, h: TurnHistory, observe: (cp: string, val: unknown) => void): void {
  let state = backend.init;
  let nextPromptId = 0;
  let submitted = 0;
  const inFlightQueue: Array<{ prompt: number; alone: boolean }> = [];
  const everHeld = new Set<number>();
  const retriedOrder: number[] = [];
  const records: TurnStepRecord[] = [];
  const emittedBusy: boolean[] = [];
  const settledPrompts: number[] = [];
  const errors: string[] = [];
  let turnDones = 0;

  const apply = (ev: AcpTurnEvent<number>) => {
    const before = backend.summarize(state);
    const [next, effects] = backend.step(state, ev);
    state = next;
    const after = backend.summarize(state);

    if (ev.on === "prompt") {
      observe("reach", before.at === "idle" ? "idle-prompt" : before.held.length > 0 ? "queue-behind-held" : "steer-prompt");
    } else if (before.at === "idle") {
      observe("reach", "stray-idle-answer");
    } else if (ev.error !== null && !ev.alone) {
      observe("reach", before.inFlight > 1 ? "refused-while-busy" : "refused-immediate-retry");
    } else if (ev.error !== null && ev.alone) {
      observe("reach", "alone-error");
    }

    for (const fx of effects) {
      if (fx.do === "held") {
        everHeld.add(ev.prompt);
      } else if (fx.do === "send") {
        inFlightQueue.push({ prompt: fx.prompt, alone: fx.alone });
        if (fx.alone && everHeld.has(fx.prompt)) retriedOrder.push(fx.prompt);
        if (ev.on === "answered" && before.inFlight === 1 && before.held.length > 0) observe("reach", "drain-held");
      } else if (fx.do === "busy") emittedBusy.push(fx.busy);
      else if (fx.do === "settled") settledPrompts.push(fx.prompt);
      else if (fx.do === "error") errors.push(fx.text);
      else if (fx.do === "turn_done") {
        turnDones++;
        observe("reach", "turn-complete");
      }
    }

    records.push({
      evOn: ev.on,
      evError: ev.on === "answered" ? ev.error : null,
      evAlone: ev.on === "answered" ? ev.alone : false,
      beforeAt: before.at,
      beforeInFlight: before.inFlight,
      beforeHeldCount: before.held.length,
      stateAt: after.at,
      inFlight: after.inFlight,
      heldCount: after.held.length,
      held: [...after.held],
      effects,
    });
  };

  for (const act of h.actions) {
    if (act.op === "submit") {
      submitted++;
      apply({ on: "prompt", prompt: nextPromptId++ });
    } else if (act.op === "stray_idle_answer") {
      if (backend.summarize(state).at === "idle") apply({ on: "answered", prompt: -1, error: act.err, alone: true });
    } else if (inFlightQueue.length > 0) {
      const idx = act.pickLast ? inFlightQueue.length - 1 : 0;
      const [chosen] = inFlightQueue.splice(idx, 1);
      if (chosen) apply({ on: "answered", prompt: chosen.prompt, error: act.op === "answer_err" ? act.msg : null, alone: chosen.alone });
    }
  }

  let drainGuard = 0;
  while (inFlightQueue.length > 0 && drainGuard++ < 64) {
    const [chosen] = inFlightQueue.splice(0, 1);
    if (chosen) apply({ on: "answered", prompt: chosen.prompt, error: null, alone: chosen.alone });
  }

  const end = backend.summarize(state);
  observe("summary", {
    submitted,
    settledCount: settledPrompts.length,
    uniqueSettled: new Set(settledPrompts).size,
    emittedBusy,
    turnDones,
    errorCount: errors.length,
    retriedOrder,
    finalAt: end.at,
    finalInFlight: end.inFlight,
    finalHeld: end.held.length,
  });
  observe("steps", records);
}

const realTurnBackend: TurnDriverBackend<AcpTurn<number>> = {
  init: ACP_IDLE,
  step: acpTurnStep,
  summarize: (s) => (s.at === "idle" ? { at: s.at, inFlight: 0, held: [] } : { at: s.at, inFlight: s.inFlight, held: s.held }),
};

const toyTurnBackend: TurnDriverBackend<ToyAcpTurn<number>> = {
  init: TOY_ACP_IDLE,
  step: toyAcpTurnStep,
  summarize: (s) =>
    s.at === "idle"
      ? { at: "idle", inFlight: 0, held: [] }
      : { at: "working", inFlight: s.inFlight.length, held: s.held.map((x) => x.prompt) },
};

defineOracle({
  id: "bridge-acp-turn-lifecycle",
  owns: ["bridge/drivers/turn.ts"],
  law: {
    id: "bridge.acp.turn",
    statement:
      "ACP turn transitions strictly alternate busy(true) and busy(false)+turn_done, conserve submitted prompts at every step, settle every submitted prompt exactly once on drain, retry refused steers alone in strict causal submission order without error, and report errors only for alone prompts.",
    authority: "bridge/drivers/turn.ts",
  },
  arbitrary: Arbitrary.schema(TurnHistorySchema),
  states: [
    "idle-prompt",
    "steer-prompt",
    "queue-behind-held",
    "stray-idle-answer",
    "refused-while-busy",
    "refused-immediate-retry",
    "alone-error",
    "drain-held",
    "turn-complete",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "refused-steer-queued-behind-held-then-drained",
        enters: ["idle-prompt", "steer-prompt", "refused-while-busy", "queue-behind-held", "drain-held", "turn-complete"],
        build: (): TurnHistory => ({
          actions: [
            { op: "submit" },
            { op: "submit" },
            { op: "submit" },
            { op: "answer_err", pickLast: true, msg: "busy" },
            { op: "submit" },
            { op: "answer_err", pickLast: true, msg: "busy" },
            { op: "answer_ok", pickLast: false },
          ],
        }),
      },
      {
        name: "refused-steer-immediate-retry-after-first-finishes",
        enters: ["idle-prompt", "steer-prompt", "refused-immediate-retry", "turn-complete"],
        build: (): TurnHistory => ({
          actions: [
            { op: "submit" },
            { op: "submit" },
            { op: "answer_ok", pickLast: false },
            { op: "answer_err", pickLast: false, msg: "busy" },
          ],
        }),
      },
      {
        name: "alone-error-and-stray-idle-answer",
        enters: ["stray-idle-answer", "idle-prompt", "alone-error", "turn-complete"],
        build: (): TurnHistory => ({
          actions: [
            { op: "stray_idle_answer", err: null },
            { op: "submit" },
            { op: "answer_err", pickLast: false, msg: "boom" },
            { op: "stray_idle_answer", err: "late" },
          ],
        }),
      },
    ],
  },
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => driveTurn(realTurnBackend, h, obs) },
    { name: "toy", kind: "toy", drive: (h, obs) => driveTurn(toyTurnBackend, h, obs) },
  ],
  model: () => null,
  check: (_h, trace) => {
    const fail = (cp: string, msg: string, actual: unknown, expected: unknown) =>
      violation("bridge.acp.turn", cp, msg, { actual, expected });
    const summary = trace.find((o) => o.checkpoint === "summary")?.value as {
      submitted: number;
      settledCount: number;
      uniqueSettled: number;
      emittedBusy: boolean[];
      turnDones: number;
      retriedOrder: number[];
      finalAt: string;
      finalInFlight: number;
      finalHeld: number;
    };
    const steps = trace.find((o) => o.checkpoint === "steps")?.value as TurnStepRecord[];

    for (let i = 0; i < summary.emittedBusy.length; i++) {
      if (summary.emittedBusy[i] !== (i % 2 === 0)) {
        return fail("busy-alternation", `busy[${i}] must alternate`, summary.emittedBusy, "true, false, ...");
      }
    }
    if (summary.emittedBusy.length % 2 !== 0) return fail("busy-balanced", "unclosed busy(true)", summary.emittedBusy, "even");
    if (summary.turnDones !== summary.emittedBusy.length / 2) {
      return fail("turn-done-count", "turn_done must equal busy cycles", summary.turnDones, summary.emittedBusy.length / 2);
    }
    if (summary.settledCount !== summary.submitted || summary.uniqueSettled !== summary.submitted) {
      return fail("settlement-conservation", "every prompt must settle exactly once", summary, summary.submitted);
    }
    for (let i = 1; i < summary.retriedOrder.length; i++) {
      if (summary.retriedOrder[i]! < summary.retriedOrder[i - 1]!) {
        return fail(
          `causal-fifo[${i}]`,
          `later-submitted prompt #${summary.retriedOrder[i - 1]} ran before earlier-submitted prompt #${summary.retriedOrder[i]}`,
          summary.retriedOrder,
          [...summary.retriedOrder].sort((a, b) => a - b)
        );
      }
    }
    if (summary.finalAt !== "idle" || summary.finalInFlight !== 0 || summary.finalHeld !== 0) {
      return fail("quiescent-idle", "drained turn must return to idle", summary, "idle/0/0");
    }

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i]!;
      const hasHeld = s.effects.some((e) => e.do === "held");
      const hasErr = s.effects.some((e) => e.do === "error");
      const hasSettled = s.effects.some((e) => e.do === "settled");
      if (s.stateAt === "working" && s.inFlight < 1) return fail(`step[${i}]`, "working needs inFlight >= 1", s.inFlight, ">= 1");
      if (s.effects.some((e) => e.do === "turn_done") && s.stateAt !== "idle") {
        return fail(`step[${i}]`, "turn_done only on idle", s.stateAt, "idle");
      }
      if (hasHeld && hasErr) return fail(`step[${i}]`, "held prompt must not emit error", s.effects, "no error");
      if (s.evOn === "prompt" && s.beforeAt === "working" && s.beforeHeldCount > 0) {
        if (
          !hasHeld ||
          s.effects.some((e) => e.do === "send") ||
          s.inFlight !== s.beforeInFlight ||
          s.heldCount !== s.beforeHeldCount + 1
        ) {
          return fail(`step[${i}].queue-behind-held`, "must queue behind held", s, "held +1");
        }
      }
      if (s.evOn === "answered" && s.beforeAt === "working") {
        if (s.evError !== null && !s.evAlone && (!hasHeld || hasErr || hasSettled)) {
          return fail(`step[${i}].refused`, "failed steer must be held only", s.effects, "held");
        }
        if (s.evError !== null && s.evAlone && (!hasErr || !hasSettled || hasHeld)) {
          return fail(`step[${i}].alone-error`, "failed alone must emit error+settled", s.effects, "error+settled");
        }
        if (s.evError === null && (!hasSettled || hasErr || hasHeld)) {
          return fail(`step[${i}].answered-ok`, "ok answer must settle only", s.effects, "settled");
        }
        const drainedSend = s.effects.find((e) => e.do === "send");
        if (drainedSend && !drainedSend.alone) {
          return fail(`step[${i}].drain-alone`, "drained prompt must send alone=true", drainedSend, true);
        }
      }
    }
    return pass;
  },
  differential: { against: ["real", "toy"] },
  determinism: true,
  calibrations: [
    {
      name: "rejects-missing-turn-done",
      law: "bridge.acp.turn",
      history: "refused-steer-queued-behind-held-then-drained",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "summary" ? { ...o, value: { ...(o.value as Record<string, unknown>), turnDones: 0 } } : o)),
    },
    {
      name: "rejects-causal-fifo-inversion",
      law: "bridge.acp.turn",
      history: "refused-steer-queued-behind-held-then-drained",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "summary" ? { ...o, value: { ...(o.value as Record<string, unknown>), retriedOrder: [2, 1] } } : o
        ),
    },
  ],
});
