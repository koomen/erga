// Effect 4 Oracle Suite for `dev/demos/demo-spec.ts` (spec engine: matrix expansion,
// nested branch resolution, ledger schema, pure lifecycle typestate, wire-endpoint & protocol soundness).
// Kept, outside the product's systems: these laws are the only check that the architecture diagrams stay true to the
// code. They check documents, not product code, so the 80% strength target for oracles does not apply here.

import { Arbitrary, Schema } from "effect";
import { SIGN_IN_DAYS } from "../../../gate/core.ts";
import {
  defineDemo,
  encodeLedger,
  expandMatrix,
  initialLifecycle,
  isRefValue,
  lifecycleStep,
  resolveSteps,
  VerificationIssueSchema,
  VerificationLedgerSchema,
  type DemoMatrix,
  type DemoNode,
  type DemoStep,
  type DemoWire,
  type HopStep,
  type LifecycleEvent,
  type LifecycleState,
  type Proto,
  type StateStep,
} from "../../demos/demo-spec.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { classifyLifecycleError, toyExpandMatrix, toyInitialLifecycle, toyLifecycleStep, toyResolveSteps } from "./diagram-helpers.ts";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

// ============================================================================
// Oracle 1: demo-spec.ts Matrix Expansion, Nested Branches & Ledger Schema
// ============================================================================

const MatrixHistorySchema = Schema.Struct({
  aCount: Schema.Literals([0, 1, 2, 3]),
  bCount: Schema.Literals([0, 1, 2]),
  forbidPair: Schema.Boolean,
  nested: Schema.Boolean,
});
type MatrixHistory = typeof MatrixHistorySchema.Type;

function buildMatrixCase(h: MatrixHistory) {
  const aVals = Array.from({ length: h.aCount }, (_, i) => `m${i}`);
  const bVals = Array.from({ length: h.bCount }, (_, i) => `s${i}`);
  const matrix: DemoMatrix = {
    axes: { mode: aVals, site: bVals },
    ...(h.forbidPair ? { valid: (c) => !(c.mode === "m0" && c.site === "s0") } : {}),
  };
  const mk = (label: string): StateStep => ({ kind: "state", label, effects: {} });
  const steps: DemoStep[] = [
    mk("base"),
    { kind: "branch", when: (c) => c.mode === "m0", steps: [mk("no-else")] },
    {
      kind: "branch",
      when: (c) => c.mode === "m0",
      steps: [
        mk("m0-branch"),
        ...(h.nested
          ? [
              {
                kind: "branch" as const,
                when: (c: Readonly<Record<string, string>>) => c.site === "s0",
                steps: [mk("s0-nested")],
                otherwise: [mk("other-nested")],
              },
            ]
          : []),
      ],
      otherwise: [mk("else-branch")],
    },
  ];
  return { matrix, steps };
}

defineOracle<MatrixHistory>({
  id: "diagram.spec-engine-matrix-branches-ledger",
  owns: ["dev/demos/demo-spec.ts"],
  law: {
    id: "diagram.spec-engine",
    statement:
      "expandMatrix computes the exact filtered Cartesian product, resolveSteps flattens nested branches, isRefValue/defineDemo preserve semantics, and VerificationLedgerSchema/encodeLedger round-trip valid ledgers while rejecting malformed inputs.",
    authority: "dev/demos/demo-spec.ts (defineDemo, isRefValue, expandMatrix, resolveSteps, encodeLedger)",
  },
  arbitrary: Arbitrary.schema(MatrixHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 36,
    constructed: [
      con("empty-axis", ["empty-matrix"], () => ({ aCount: 0, bCount: 2, forbidPair: false, nested: false })),
      con("filtered-nested", ["filtered-matrix", "nested-taken", "else-taken"], () => ({
        aCount: 2,
        bCount: 2,
        forbidPair: true,
        nested: true,
      })),
    ],
  },
  states: ["empty-matrix", "filtered-matrix", "nested-taken", "else-taken"],
  model(h) {
    const { matrix, steps } = buildMatrixCase(h);
    const combos = toyExpandMatrix(matrix);
    const labels = combos.map((c) => toyResolveSteps(steps, c).map((s) => s.label ?? ""));
    return { combos, labels, refChecks: [true, false, false, false, false], ledgerOk: true, badRejected: true };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(h, observe) {
        const { matrix, steps } = buildMatrixCase(h);
        const combos = expandMatrix(matrix);
        if (combos.length === 0) observe("reach", "empty-matrix");
        if (h.forbidPair && h.aCount > 0 && h.bCount > 0) observe("reach", "filtered-matrix");
        const labels = combos.map((c) => {
          const flat = resolveSteps(steps, c);
          if (c.mode === "m0" && h.nested) observe("reach", "nested-taken");
          if (c.mode !== "m0") observe("reach", "else-taken");
          return flat.map((s) => (s.kind === "parallel" ? "parallel" : (s.label ?? "")));
        });
        const refChecks = [
          isRefValue({ $ref: "gate.SIGN_IN_DAYS" }),
          isRefValue({ $ref: 42 }),
          isRefValue({}),
          isRefValue(null),
          isRefValue("gate.SIGN_IN_DAYS"),
        ];
        const spec = defineDemo({ id: "probe", title: "Probe", status: "verified", matrix, nodes: {}, wires: {}, scenes: [] });
        const sample = {
          id: spec.id,
          status: spec.status,
          ok: true,
          combosChecked: combos.length,
          hopsChecked: 2,
          gateChecks: 1,
          machineChecks: 1,
          frameChecks: 1,
          tracesChecked: 1,
          uiChecks: 0,
          plannedCount: 0,
          elidedCount: 0,
          resolvedConstants: { days: SIGN_IN_DAYS },
          plannedItems: [],
          issues: [{ layer: "L1" as const, code: "TEST", where: "w", message: "m" }],
        };
        const decoded = JSON.parse(encodeLedger(sample));
        const ledgerOk = JSON.stringify(decoded) === JSON.stringify(sample) && defineDemo(spec) === spec;
        const decIssue = Schema.decodeUnknownExit(VerificationIssueSchema);
        const decLedger = Schema.decodeUnknownExit(VerificationLedgerSchema);
        const badRejected =
          decIssue({ layer: "L9", code: "x", where: "w", message: "m" })._tag === "Failure" &&
          decLedger({ ...sample, status: "bogus" })._tag === "Failure" &&
          decLedger({ ...sample, ok: "yes" })._tag === "Failure";
        observe("out", { combos, labels, refChecks, ledgerOk, badRejected });
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(h, observe) {
        const { matrix, steps } = buildMatrixCase(h);
        const combos = toyExpandMatrix(matrix);
        if (combos.length === 0) observe("reach", "empty-matrix");
        if (h.forbidPair && h.aCount > 0 && h.bCount > 0) observe("reach", "filtered-matrix");
        const labels = combos.map((c) => {
          if (c.mode === "m0" && h.nested) observe("reach", "nested-taken");
          if (c.mode !== "m0") observe("reach", "else-taken");
          return toyResolveSteps(steps, c).map((s) => s.label ?? "");
        });
        observe("out", { combos, labels, refChecks: [true, false, false, false, false], ledgerOk: true, badRejected: true });
      },
    },
  ],
  differential: { against: ["real", "toy"], project: (trace) => trace.find((o) => o.checkpoint === "out")?.value },
  check(_h, trace, expected) {
    return differs("diagram.spec-engine", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass;
  },
  calibrations: [
    {
      name: "empty-labels-caught",
      law: "diagram.spec-engine",
      history: "filtered-nested",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), labels: [] } } : o)),
    },
  ],
});

// ============================================================================
// Oracle 2: Pure Lifecycle Typestate, Wire Endpoints, Protocol & Statelessness
// ============================================================================

const LcActionSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("state"),
    target: Schema.Literals(["a", "b", "c", "ghost"]),
    next: Schema.Literals(["absent", "ready", "active", "invalid"]),
    gain: Schema.Literals(["none", "tok", "ekey"]),
    lose: Schema.Literals(["none", "tok", "ekey"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("hop"),
    from: Schema.Literals(["a", "b", "c", "d", "ghost"]),
    to: Schema.Literals(["a", "b", "c", "d", "ghost"]),
    via: Schema.Literals(["none", "b", "c", "ghost"]),
    wire: Schema.Literals(["ab", "bc", "ghost"]),
    proto: Schema.Literals(["http", "ws", "sql"]),
    reqFrom: Schema.Literals(["none", "ready", "active"]),
    reqTo: Schema.Literals(["none", "ready", "active"]),
    reqHold: Schema.Literals(["none", "tok", "ekey"]),
    setTarget: Schema.Literals(["none", "ready", "active", "invalid"]),
    gain: Schema.Literals(["none", "tok", "ekey"]),
    lose: Schema.Literals(["none", "tok", "ekey"]),
  }),
]);
type LcAction = typeof LcActionSchema.Type;
const LcHistorySchema = Schema.Array(LcActionSchema);
type LcHistory = readonly LcAction[];

const LC_NODES: Record<string, DemoNode> = {
  a: { title: "A", lifecycle: { states: ["absent", "ready", "active"], initial: "absent", canEmit: ["active"] } },
  b: { title: "B", lifecycle: { states: ["absent", "ready", "active"], initial: "ready" } },
  c: { title: "C" },
  d: { title: "D" },
};

const LC_WIRES: Record<string, DemoWire> = {
  ab: { from: "a", to: "b", proto: "http", protos: ["http", "ws"] },
  bc: { from: "b", to: "c", proto: "http" },
};

function toLifecycleEvent(act: LcAction, i: number): LifecycleEvent {
  if (act.kind === "state") {
    return {
      on: "state",
      where: `s[${i}]`,
      step: {
        kind: "state",
        label: `state-${i}`,
        effects: {
          setState: { [act.target]: act.next },
          ...(act.gain !== "none" ? { gain: [act.gain] } : {}),
          ...(act.lose !== "none" ? { lose: [act.lose] } : {}),
        },
      },
    };
  }
  const hop: HopStep = {
    kind: "hop",
    wire: act.wire,
    from: act.from,
    to: act.to,
    ...(act.via !== "none" ? { via: act.via } : {}),
    proto: act.proto as Proto,
    label: `hop-${i}`,
    ...(act.reqFrom !== "none" || act.reqTo !== "none" || act.reqHold !== "none"
      ? {
          requires: {
            ...(act.reqFrom !== "none" ? { fromState: act.reqFrom } : {}),
            ...(act.reqTo !== "none" ? { toState: act.reqTo } : {}),
            ...(act.reqHold !== "none" ? { holds: [act.reqHold] } : {}),
          },
        }
      : {}),
    ...(act.setTarget !== "none" || act.gain !== "none" || act.lose !== "none"
      ? {
          effects: {
            ...(act.setTarget !== "none" ? { setState: { [act.to]: act.setTarget } } : {}),
            ...(act.gain !== "none" ? { gain: [act.gain] } : {}),
            ...(act.lose !== "none" ? { lose: [act.lose] } : {}),
          },
        }
      : {}),
  };
  return { on: "hop", where: `h[${i}]`, hop };
}

defineOracle<LcHistory>({
  id: "diagram.lifecycle-typestate-and-wire-soundness",
  owns: ["dev/demos/demo-spec.ts"],
  law: {
    id: "diagram.lifecycle",
    statement:
      "lifecycleStep is pure, validates direct & via wire endpoints strictly, enforces wire protocol compatibility, rejects setState/requires on stateless nodes, enforces canEmit/canReceive and required holds, and matches the independent toy lifecycle engine.",
    authority: "dev/demos/demo-spec.ts (initialLifecycle, lifecycleStep)",
  },
  arbitrary: Arbitrary.schema(LcHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 50,
    constructed: [
      con(
        "wire-proto-stateless-and-activation",
        [
          "wire-mismatch",
          "proto-mismatch",
          "stateless-setState",
          "stateless-require",
          "missing-hold",
          "emit-blocked",
          "target-self-activated",
        ],
        () => [
          {
            kind: "hop",
            from: "a",
            to: "d",
            via: "none",
            wire: "ab",
            proto: "sql",
            reqFrom: "none",
            reqTo: "none",
            reqHold: "tok",
            setTarget: "none",
            gain: "none",
            lose: "none",
          },
          {
            kind: "hop",
            from: "a",
            to: "d",
            via: "b",
            wire: "bc",
            proto: "http",
            reqFrom: "none",
            reqTo: "none",
            reqHold: "none",
            setTarget: "none",
            gain: "none",
            lose: "none",
          },
          { kind: "state", target: "c", next: "ready", gain: "none", lose: "none" },
          {
            kind: "hop",
            from: "c",
            to: "b",
            via: "none",
            wire: "bc",
            proto: "http",
            reqFrom: "ready",
            reqTo: "none",
            reqHold: "none",
            setTarget: "none",
            gain: "none",
            lose: "none",
          },
          { kind: "state", target: "a", next: "active", gain: "tok", lose: "none" },
          { kind: "state", target: "b", next: "absent", gain: "none", lose: "none" },
          {
            kind: "hop",
            from: "a",
            to: "b",
            via: "none",
            wire: "ab",
            proto: "http",
            reqFrom: "none",
            reqTo: "none",
            reqHold: "none",
            setTarget: "none",
            gain: "none",
            lose: "none",
          },
          {
            kind: "hop",
            from: "a",
            to: "b",
            via: "none",
            wire: "ab",
            proto: "ws",
            reqFrom: "active",
            reqTo: "none",
            reqHold: "tok",
            setTarget: "active",
            gain: "ekey",
            lose: "tok",
          },
        ]
      ),
    ],
  },
  states: [
    "wire-mismatch",
    "proto-mismatch",
    "stateless-setState",
    "stateless-require",
    "missing-hold",
    "emit-blocked",
    "target-self-activated",
  ],
  model(actions) {
    let st: LifecycleState = { nodeStates: toyInitialLifecycle(LC_NODES).nodeStates, holds: new Set<string>() };
    return actions.map((act, i) => {
      const r = toyLifecycleStep(st, toLifecycleEvent(act, i), LC_NODES, LC_WIRES);
      st = { nodeStates: r.nodeStates, holds: new Set(r.holds) };
      return r;
    });
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(actions, observe) {
        let st = initialLifecycle(LC_NODES);
        let pure = true;
        const fallbackProbe = lifecycleStep(
          { nodeStates: {}, holds: new Set() },
          { on: "hop", where: "fb", hop: { kind: "hop", wire: "ab", from: "b", to: "a", proto: "http", label: "fb" } },
          LC_NODES,
          LC_WIRES
        );
        if (!fallbackProbe.errors.some((e) => e.includes('target "a" is in state "absent"'))) pure = false;
        const fromFallback = lifecycleStep(
          { nodeStates: {}, holds: new Set() },
          { on: "hop", where: "fb2", hop: { kind: "hop", wire: "ab", from: "a", to: "b", proto: "sql", label: "fb2" } },
          LC_NODES,
          LC_WIRES
        );
        if (
          !fromFallback.errors.some((e) => e.includes('sender "a" is in state "absent"')) ||
          !fromFallback.errors.some((e) => e.includes("http | ws"))
        )
          pure = false;
        const strictRecvNodes: Record<string, DemoNode> = {
          ...LC_NODES,
          b: { title: "B", lifecycle: { states: ["absent", "ready", "active"], initial: "ready", canReceive: ["active"] } },
        };
        const strictRecv = lifecycleStep(
          { nodeStates: { a: "active", b: "ready" }, holds: new Set() },
          { on: "hop", where: "sr", hop: { kind: "hop", wire: "ab", from: "a", to: "b", proto: "http", label: "sr" } },
          strictRecvNodes,
          LC_WIRES
        );
        if (!strictRecv.errors.some((e) => e.includes('target "b" is in state "ready"'))) pure = false;
        const multiErr = lifecycleStep(
          { nodeStates: { a: "active", b: "absent" }, holds: new Set() },
          { on: "hop", where: "me", hop: { kind: "hop", wire: "ab", from: "a", to: "b", proto: "http", label: "me" } },
          LC_NODES,
          LC_WIRES
        );
        if (!multiErr.errors.some((e) => e.includes("ready | active"))) pure = false;
        const multiEmitErr = lifecycleStep(
          { nodeStates: { a: "active", b: "absent" }, holds: new Set() },
          { on: "hop", where: "me2", hop: { kind: "hop", wire: "ab", from: "b", to: "a", proto: "http", label: "me2" } },
          LC_NODES,
          LC_WIRES
        );
        if (!multiEmitErr.errors.some((e) => e.includes("ready | active"))) pure = false;
        const steps = [];
        for (let i = 0; i < actions.length; i++) {
          const beforeStates = JSON.stringify(st.nodeStates);
          const beforeHolds = JSON.stringify([...st.holds].sort());
          const act = actions[i]!;
          const ev = toLifecycleEvent(act, i);
          const res = lifecycleStep(st, ev, LC_NODES, LC_WIRES);
          if (JSON.stringify(st.nodeStates) !== beforeStates || JSON.stringify([...st.holds].sort()) !== beforeHolds) pure = false;
          const tags = res.errors.map(classifyLifecycleError);
          if (tags.some((t) => t.startsWith("wire-mismatch:"))) observe("reach", "wire-mismatch");
          if (tags.some((t) => t.startsWith("proto-mismatch:"))) observe("reach", "proto-mismatch");
          if (tags.some((t) => t.startsWith("stateless-setState:"))) observe("reach", "stateless-setState");
          if (tags.some((t) => t.startsWith("stateless-fromState:") || t.startsWith("stateless-toState:")))
            observe("reach", "stateless-require");
          if (tags.some((t) => t.startsWith("missing-hold:"))) observe("reach", "missing-hold");
          if (tags.some((t) => t.startsWith("sender-state:"))) observe("reach", "emit-blocked");
          if (act.kind === "hop" && act.setTarget === "active" && tags.length === 0) observe("reach", "target-self-activated");
          st = res.state;
          steps.push({ nodeStates: { ...st.nodeStates }, holds: [...st.holds].sort(), errorTags: tags });
        }
        observe("pure", pure);
        observe("steps", steps);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(actions, observe) {
        let st: LifecycleState = { nodeStates: toyInitialLifecycle(LC_NODES).nodeStates, holds: new Set<string>() };
        const steps = [];
        for (let i = 0; i < actions.length; i++) {
          const act = actions[i]!;
          const r = toyLifecycleStep(st, toLifecycleEvent(act, i), LC_NODES, LC_WIRES);
          if (r.errorTags.some((t) => t.startsWith("wire-mismatch:"))) observe("reach", "wire-mismatch");
          if (r.errorTags.some((t) => t.startsWith("proto-mismatch:"))) observe("reach", "proto-mismatch");
          if (r.errorTags.some((t) => t.startsWith("stateless-setState:"))) observe("reach", "stateless-setState");
          if (r.errorTags.some((t) => t.startsWith("stateless-fromState:") || t.startsWith("stateless-toState:")))
            observe("reach", "stateless-require");
          if (r.errorTags.some((t) => t.startsWith("missing-hold:"))) observe("reach", "missing-hold");
          if (r.errorTags.some((t) => t.startsWith("sender-state:"))) observe("reach", "emit-blocked");
          if (act.kind === "hop" && act.setTarget === "active" && r.errorTags.length === 0) observe("reach", "target-self-activated");
          st = { nodeStates: r.nodeStates, holds: new Set(r.holds) };
          steps.push(r);
        }
        observe("pure", true);
        observe("steps", steps);
      },
    },
  ],
  differential: { against: ["real", "toy"], project: (trace) => trace.find((o) => o.checkpoint === "steps")?.value },
  check(_h, trace, expected) {
    return (
      differs("diagram.lifecycle", "pure", trace.find((o) => o.checkpoint === "pure")?.value, true) ??
      differs("diagram.lifecycle", "steps", trace.find((o) => o.checkpoint === "steps")?.value, expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "dropped-wire-error-caught",
      law: "diagram.lifecycle",
      history: "wire-proto-stateless-and-activation",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "steps"
            ? { ...o, value: (o.value as Array<Record<string, unknown>>).map((s, i) => (i === 0 ? { ...s, errorTags: [] } : s)) }
            : o
        ),
    },
  ],
});
