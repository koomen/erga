// The Client oracle's laws for two shared helpers of the app: the phases of the live socket (shared/socket-phase.ts)
// and the addresses of what is kept for offline (shared/offline.ts). (They were among the laws of the shared pure
// logic, with the Edits oracle.)

import { Arbitrary, Schema } from "effect";
import {
  CLEAR_PATH,
  KEPT_AT,
  KEPT_DB,
  keptAddress,
  OFFLINE_CACHE,
  ORIGINS_KEY,
  PAGE_HEADER,
  pencilAddress,
  SIGNED_OUT as OFFLINE_SIGNED_OUT,
  WORKER_PATH,
} from "../../../shared/offline.ts";
import {
  SIGNED_OUT,
  socketStep,
  type PhaseEffect,
  type PhaseEvent,
  type PhaseRules,
  type SocketPhase,
} from "../../../shared/socket-phase.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { toyKeptAddress, toyPencilAddress, toySocketStep } from "../text/toy.ts";

// ============================================================================
// Oracle 1: Live WebSocket Phase Machine (`shared/socket-phase.ts`)
// ============================================================================

const SocketEventSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("start") }),
  Schema.Struct({ type: Schema.Literal("opened") }),
  Schema.Struct({ type: Schema.Literal("ready") }),
  Schema.Struct({ type: Schema.Literal("timer") }),
  Schema.Struct({ type: Schema.Literal("stop") }),
  Schema.Struct({ type: Schema.Literal("out") }),
  Schema.Struct({
    type: Schema.Literal("closed"),
    code: Schema.Literals([1000, 1006, 1013, 4403, 4404, 4408, 4409]),
    known: Schema.Boolean,
    out: Schema.Boolean,
  }),
]);

const SocketHistorySchema = Schema.Struct({
  hasFinal: Schema.Boolean,
  refuseAfter: Schema.Literals([-1, 0, 1, 2]),
  events: Schema.Array(SocketEventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});
type SocketHistory = typeof SocketHistorySchema.Type;

function rulesFor(plan: SocketHistory): PhaseRules {
  return {
    ...(plan.hasFinal ? { final: { 4404: "gone", 4403: "reload", 4409: "stale" } } : {}),
    ...(plan.refuseAfter >= 0 ? { refuseAfter: plan.refuseAfter } : {}),
  };
}

function runSocket(step: (p: SocketPhase, e: PhaseEvent) => { phase: SocketPhase; effects: PhaseEffect[] }, events: readonly PhaseEvent[]) {
  let phase: SocketPhase = { at: "stopped" };
  const trace: { phase: SocketPhase; effects: PhaseEffect[] }[] = [];
  for (const e of events) {
    const next = step(phase, e);
    phase = next.phase;
    trace.push(next);
  }
  return trace;
}

function socketReaches(plan: SocketHistory): Set<string> {
  const r = new Set<string>();
  const rules = rulesFor(plan);
  const trace = runSocket((p, e) => toySocketStep(rules, p, e), plan.events);
  let before: SocketPhase = { at: "stopped" };
  for (const t of trace) {
    if (before.at === "open" && !before.ready && before.tries > 0 && t.phase.at === "backoff") r.add("closed-before-ready-after-failures");
    before = t.phase;
    if (t.phase.at === "open" && t.phase.ready) r.add("open-ready");
    if (t.phase.at === "backoff") r.add("backoff");
    if (t.phase.at === "ended" && t.phase.why === "refused") r.add("ended-refused");
    if (t.phase.at === "ended" && t.phase.why === SIGNED_OUT) r.add("ended-signed-out");
    if (t.phase.at === "ended" && (t.phase.why === "gone" || t.phase.why === "reload" || t.phase.why === "stale")) {
      r.add("ended-final");
    }
  }
  return r;
}

defineOracle<SocketHistory, SocketHistory, ReturnType<typeof runSocket>>({
  id: "shared.socket-phase-machine",
  owns: ["shared/socket-phase.ts"],
  law: {
    id: "SHARED.SOCKET_PHASE_TRANSITIONS",
    statement:
      "socketStep matches the independent state-machine transition model across all rules (final codes, refuseAfter, signed-out) and never emits retries or reconnects after entering ended/stopped.",
    authority: "shared/socket-phase.ts",
  },
  arbitrary: Arbitrary.schema(SocketHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        // (A long directory outage: the room closes each tab with 1013 as soon as it is in. Each time, the next try
        // waits the owner's longest, never 0.1 s: no tight loop against the Worker.)
        name: "try-later-waits-the-longest-each-time",
        enters: ["open-ready", "backoff"],
        build: () => ({
          hasFinal: true,
          refuseAfter: 2,
          events: [
            { type: "start" },
            { type: "opened" },
            { type: "ready" },
            { type: "closed", code: 1013, known: true, out: false },
            { type: "timer" },
            { type: "opened" },
            { type: "ready" },
            { type: "closed", code: 1013, known: true, out: false },
            { type: "timer" },
            { type: "closed", code: 1006, known: true, out: false },
          ],
        }),
      },
      {
        name: "open-ready-backoff-and-final",
        enters: ["open-ready", "backoff", "ended-final"],
        build: () => ({
          hasFinal: true,
          refuseAfter: 2,
          events: [
            { type: "start" },
            { type: "opened" },
            { type: "ready" },
            { type: "closed", code: 1006, known: true, out: false },
            { type: "timer" },
            { type: "opened" },
            { type: "closed", code: 4404, known: true, out: false },
            { type: "timer" },
            { type: "stop" },
          ],
        }),
      },
      {
        name: "let-in-and-closed-at-once-each-time",
        enters: ["closed-before-ready-after-failures", "backoff", "open-ready"],
        build: () => ({
          hasFinal: true,
          refuseAfter: 2,
          events: [
            { type: "start" },
            { type: "opened" },
            { type: "closed", code: 1006, known: true, out: false },
            { type: "timer" },
            { type: "opened" },
            { type: "closed", code: 1006, known: true, out: false },
            { type: "timer" },
            { type: "opened" },
            { type: "closed", code: 1006, known: false, out: false },
            { type: "timer" },
            { type: "opened" },
            { type: "ready" },
            { type: "closed", code: 1006, known: true, out: false },
          ],
        }),
      },
      {
        name: "refused-and-signed-out",
        enters: ["backoff", "ended-refused"],
        build: () => ({
          hasFinal: true,
          refuseAfter: 1,
          events: [
            { type: "start" },
            { type: "closed", code: 1006, known: false, out: false },
            { type: "timer" },
            { type: "closed", code: 1006, known: false, out: false },
            { type: "timer" },
          ],
        }),
      },
      {
        name: "signed-out-in-backoff",
        enters: ["backoff", "ended-signed-out"],
        build: () => ({
          hasFinal: false,
          refuseAfter: -1,
          events: [{ type: "start" }, { type: "closed", code: 1006, known: true, out: false }, { type: "out" }, { type: "timer" }],
        }),
      },
    ],
  },
  states: ["open-ready", "backoff", "closed-before-ready-after-failures", "ended-refused", "ended-signed-out", "ended-final"],
  reached: socketReaches,
  model: (plan) => runSocket((p, e) => toySocketStep(rulesFor(plan), p, e), plan.events),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const step = socketStep(rulesFor(plan));
        observe("trace", runSocket(step, plan.events));
        // Edge checks: open close with refuseAfter=0 & known=false must backoff (not refuse), no-code close with final rules
        const openDrop = socketStep({ refuseAfter: 0 })({ at: "open", ready: false, tries: 0 }, { type: "closed", known: false });
        const noRefuse = socketStep()({ at: "connecting", tries: 0 }, { type: "closed", known: false });
        const noCode = socketStep({ final: { 4404: "gone" } })({ at: "connecting", tries: 0 }, { type: "closed" });
        observe("edges", { openDrop: openDrop.phase, noRefuse: noRefuse.phase, noCode: noCode.phase });
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const rules = rulesFor(plan);
        observe(
          "trace",
          runSocket((p, e) => toySocketStep(rules, p, e), plan.events)
        );
        observe("edges", {
          openDrop: toySocketStep({ refuseAfter: 0 }, { at: "open", ready: false, tries: 0 }, { type: "closed", known: false }).phase,
          noRefuse: toySocketStep({}, { at: "connecting", tries: 0 }, { type: "closed", known: false }).phase,
          noCode: toySocketStep({ final: { 4404: "gone" } }, { at: "connecting", tries: 0 }, { type: "closed" }).phase,
        });
      },
    },
  ],
  check(_plan, trace, expected) {
    const byKey = new Map(trace.map((o) => [o.checkpoint, o.value]));
    return (
      differs("SHARED.SOCKET_PHASE_TRANSITIONS", "trace", byKey.get("trace"), expected) ??
      differs("SHARED.SOCKET_PHASE_TRANSITIONS", "edges", byKey.get("edges"), {
        openDrop: { at: "backoff", tries: 1 },
        noRefuse: { at: "backoff", tries: 1 },
        noCode: { at: "backoff", tries: 1 },
      }) ??
      pass
    );
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "rejects-wrong-socket-phase",
      law: "SHARED.SOCKET_PHASE_TRANSITIONS",
      history: "open-ready-backoff-and-final",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "trace" ? { ...o, value: [] } : o));
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Offline Cache & Pencil Addresses (`shared/offline.ts`)
// ============================================================================

const OfflineHistorySchema = Schema.Struct({
  path: Schema.Literals(["/", "/ada/notes", "/ada/notes/sub.html", "/_home"]),
  params: Schema.Array(
    Schema.Struct({
      k: Schema.Literals(["a", "b", "edit", "erga-edit", "erga-keep", "erga-page", "erga-foo"]),
      v: Schema.Literals(["", "1", "yes"]),
    })
  ).check(Schema.isMaxLength(6)),
  hash: Schema.Literals(["", "#sec", "#top"]),
});
type OfflineHistory = typeof OfflineHistorySchema.Type;

function makeUrl(plan: OfflineHistory): string {
  const u = new URL(`https://pages.example.com${plan.path}`);
  for (const { k, v } of plan.params) u.searchParams.append(k, v);
  u.hash = plan.hash;
  return u.href;
}

defineOracle<OfflineHistory, OfflineHistory, { kept: string; p1: string; p2: string }>({
  id: "shared.offline-addresses",
  owns: ["shared/offline.ts"],
  law: {
    id: "SHARED.OFFLINE_CANONICAL_ADDRESS",
    statement:
      "keptAddress strips hashes and all erga-* params, sets erga-page='', and is idempotent; pencilAddress toggles ?edit while keeping erga-page='' last, and applying pencilAddress twice returns a canonical kept address with matching edit state.",
    authority: "shared/offline.ts",
  },
  arbitrary: Arbitrary.schema(OfflineHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      {
        name: "hash-erga-params-and-edit-toggle",
        enters: ["has-hash", "has-erga-param", "has-edit"],
        build: () => ({
          path: "/ada/notes",
          params: [
            { k: "erga-edit", v: "1" },
            { k: "a", v: "1" },
            { k: "edit", v: "" },
            { k: "erga-keep", v: "yes" },
          ],
          hash: "#sec",
        }),
      },
    ],
  },
  states: ["has-hash", "has-erga-param", "has-edit"],
  reached: (plan) => {
    const r = new Set<string>();
    if (plan.hash) r.add("has-hash");
    if (plan.params.some((p) => p.k.startsWith("erga-"))) r.add("has-erga-param");
    if (plan.params.some((p) => p.k === "edit")) r.add("has-edit");
    return r;
  },
  model: (plan) => {
    const kept = toyKeptAddress(makeUrl(plan));
    const p1 = toyPencilAddress(kept);
    const p2 = toyPencilAddress(p1);
    return { kept, p1, p2 };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const url = makeUrl(plan);
        const kept = keptAddress(url);
        const kept2 = keptAddress(kept);
        const p1 = pencilAddress(kept);
        const p2 = pencilAddress(p1);
        const p3 = pencilAddress(p2);
        const constantsOk =
          OFFLINE_CACHE === "erga-offline-v1" &&
          WORKER_PATH === "/erga-sw.js" &&
          CLEAR_PATH === "/erga-clear" &&
          KEPT_DB === "erga-replicas" &&
          OFFLINE_SIGNED_OUT === "erga-signed-out" &&
          ORIGINS_KEY === "erga:offline-origins" &&
          PAGE_HEADER === "x-erga-page" &&
          KEPT_AT === "x-erga-kept";
        observe("result", { kept, keptIdempotent: kept === kept2, p1, p2, pencilInvolution: p3 === p1, constantsOk });
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const url = makeUrl(plan);
        const kept = toyKeptAddress(url);
        const p1 = toyPencilAddress(kept);
        const p2 = toyPencilAddress(p1);
        const p3 = toyPencilAddress(p2);
        observe("result", { kept, keptIdempotent: kept === toyKeptAddress(kept), p1, p2, pencilInvolution: p3 === p1, constantsOk: true });
      },
    },
  ],
  check(_plan, trace, expected) {
    const res = trace.find((o) => o.checkpoint === "result")?.value as Record<string, unknown> | undefined;
    return (
      differs("SHARED.OFFLINE_CANONICAL_ADDRESS", "result", res, {
        kept: expected.kept,
        keptIdempotent: true,
        p1: expected.p1,
        p2: expected.p2,
        pencilInvolution: true,
        constantsOk: true,
      }) ?? pass
    );
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "rejects-broken-pencil-toggle",
      law: "SHARED.OFFLINE_CANONICAL_ADDRESS",
      history: "hash-erga-params-and-edit-toggle",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), pencilInvolution: false } } : o
        );
      },
    },
  ],
  determinism: true,
});
