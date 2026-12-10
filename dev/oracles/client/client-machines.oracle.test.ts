// Erga Oracles for Client Live & Common State Machines:
//   - client/live/release-state.ts (dual real <-> toy)
//   - client/common/frame-swap.ts (dual real <-> toy)
//   - client/common/writer-phase.ts (dual real <-> toy)
//   - client/live/client.ts & client/live/restore.ts (real-only)

import { Arbitrary, Schema } from "effect";
import { initial as swapInitial, step as swapStep, type Swap, type SwapEffect, type SwapEvent } from "../../../client/common/frame-swap.ts";
import {
  writerName,
  writerStep,
  writerText,
  type WriterEffect,
  type WriterEvent,
  type WriterPhase,
} from "../../../client/common/writer-phase.ts";
import { backoff, live, transient, type Live } from "../../../client/live/client.ts";
import {
  CHECK_START,
  checkStep,
  isStrong,
  MIN_GAP_MS,
  reloadStep,
  type CheckEffect,
  type CheckEvent,
  type CheckState,
  type ReloadEffect,
  type ReloadEvent,
  type ReloadState,
} from "../../../client/live/release-state.ts";
import { RESTORE_KEY, restored, restoredFor } from "../../../client/live/restore.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import "./agent-panel-and-hold.ts";
import "./connect-dialog-bars-protocol.ts";
import "./inline-site-account-agent.ts";
import "./inline-common-helpers.ts";
import "./inline-documents.ts";
import "./live-runtime.ts";
import "./quick-search-protocol.ts";
import {
  TOY_CHECK_START,
  TOY_SWAP_INITIAL,
  toyCheckStep,
  toyIsStrong,
  toyReloadStep,
  toySwapStep,
  toyWriterName,
  toyWriterStep,
  toyWriterText,
} from "./toy.ts";

const obsOf = (trace: readonly Observation[], cp: string) => trace.find((o) => o.checkpoint === cp)?.value;

// ===========================================================================
// ORACLE 1: Release check & safe reload (`client/live/release-state.ts`)
// ===========================================================================

const BASE_T = 100_000;
const ReleaseCheckEvSchema = Schema.Struct({
  dt: Schema.Literals([0, 100, 500, 1500, MIN_GAP_MS, 5000, 20_000]),
  ev: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("ask"),
      why: Schema.Literals(["loaded", "later", "every minute", "a request failed", "reconnected"]),
    }),
    Schema.Struct({ type: Schema.Literal("timer") }),
    Schema.Struct({ type: Schema.Literal("done") }),
    Schema.Struct({ type: Schema.Literal("failed") }),
    Schema.Struct({ type: Schema.Literal("reloading") }),
  ]),
});
const ReleaseReloadEvSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("stale"), delay: Schema.Literals([-50, 0, 500, 20_000]) }),
  Schema.Struct({ type: Schema.Literal("timer"), blocked: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("idle"), blocked: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("flushed"), ok: Schema.Boolean, blocked: Schema.Boolean }),
]);
const ReleaseHistorySchema = Schema.Struct({
  checks: Schema.Array(ReleaseCheckEvSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  reloads: Schema.Array(ReleaseReloadEvSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
});
type ReleaseHistory = typeof ReleaseHistorySchema.Type;
interface ReleasePlan {
  readonly checks: readonly CheckEvent[];
  readonly reloads: readonly ReloadEvent[];
}
function resolveRelease(h: ReleaseHistory): ReleasePlan {
  let now = BASE_T;
  const checks: CheckEvent[] = h.checks.map((c) => {
    now += c.dt;
    if (c.ev.type === "ask") return { type: "ask", why: c.ev.why, now };
    if (c.ev.type === "timer") return { type: "timer", now };
    if (c.ev.type === "done") return { type: "done", now };
    return c.ev;
  });
  return { checks, reloads: h.reloads };
}

function runRelease(
  plan: ReleasePlan,
  start: CheckState,
  cStep: typeof checkStep,
  rStep: typeof reloadStep,
  strongFn: typeof isStrong,
  observe?: (cp: string, v: unknown) => void
) {
  let cs = start;
  const checks: { state: CheckState; effects: CheckEffect[] }[] = [];
  for (const e of plan.checks) {
    const r = cStep(cs, e);
    cs = r.state;
    checks.push(r);
    if (observe) {
      if (cs.at === "checking") observe("reach", "checking");
      if (cs.at === "waiting" && cs.failures > 0) observe("reach", "backoff");
      if (cs.at === "waiting" && cs.failures === 0) observe("reach", "gap-wait");
      if (cs.at === "reloading") observe("reach", "check-reloading");
    }
  }
  let rs: ReloadState = "current";
  const reloads: { state: ReloadState; effects: ReloadEffect[] }[] = [];
  for (const e of plan.reloads) {
    const r = rStep(rs, e);
    rs = r.state;
    reloads.push(r);
    if (observe) {
      if (rs === "quiet") observe("reach", "reload-quiet");
      if (rs === "calm") observe("reach", "reload-calm");
      if (rs === "flushing") observe("reach", "reload-flushing");
      if (rs === "reloading") observe("reach", "reload-done");
    }
  }
  const strong = { failed: strongFn("a request failed"), reconnected: strongFn("reconnected"), loaded: strongFn("loaded") };
  // Custom gapMs (e.g. scaled in tests via window.__ergaTimescale) governs the gap between checks without changing default MIN_GAP_MS.
  const scaled = (() => {
    const s1 = cStep(start, { type: "ask", why: "loaded", now: BASE_T }, 300);
    const s2 = cStep(s1.state, { type: "done", now: BASE_T + 50 }, 300);
    const s3 = cStep(s2.state, { type: "ask", why: "reconnected", now: BASE_T + 100 }, 300);
    const s4 = cStep(s3.state, { type: "timer", now: BASE_T + 300 }, 300);
    return { wait: s3.effects, run: s4.effects };
  })();
  if (observe) {
    observe("strong", strong);
    observe("checks", checks);
    observe("reloads", reloads);
    observe("scaled", scaled);
  }
  return { strong, checks, reloads, scaled };
}

defineOracle<ReleaseHistory, ReleasePlan, ReturnType<typeof runRelease>>({
  id: "client.live.release-state",
  owns: ["client/live/release-state.ts"],
  law: {
    id: "client.live.release-state.law",
    statement:
      "Check runs at most once per MIN_GAP_MS, prioritizes strong reasons over weak, backs off exponentially up to 15s on failure, and stops permanently on reloading; reload never reloads twice or while blocked/unflushed.",
    authority: "client/live/release-state.ts",
  },
  arbitrary: Arbitrary.schema(ReleaseHistorySchema),
  resolve: resolveRelease,
  histories: {
    fixedSeeds: [101, 202],
    runs: 30,
    fixed: [
      {
        name: "gap-backoff-and-safe-reload",
        enters: ["checking", "gap-wait", "backoff", "check-reloading", "reload-quiet", "reload-calm", "reload-flushing", "reload-done"],
        history: {
          checks: [
            { dt: 0, ev: { type: "ask", why: "loaded" } },
            { dt: 100, ev: { type: "ask", why: "later" } },
            { dt: 100, ev: { type: "ask", why: "reconnected" } },
            { dt: 100, ev: { type: "ask", why: "every minute" } },
            { dt: 100, ev: { type: "done" } },
            { dt: 100, ev: { type: "ask", why: "a request failed" } },
            { dt: 3000, ev: { type: "timer" } },
            { dt: 100, ev: { type: "failed" } },
            { dt: 20_000, ev: { type: "timer" } },
            { dt: 100, ev: { type: "failed" } },
            { dt: 20_000, ev: { type: "timer" } },
            { dt: 100, ev: { type: "failed" } },
            { dt: 20_000, ev: { type: "timer" } },
            { dt: 100, ev: { type: "failed" } },
            { dt: 20_000, ev: { type: "timer" } },
            { dt: 100, ev: { type: "failed" } },
            { dt: 20_000, ev: { type: "timer" } },
            { dt: 100, ev: { type: "done" } },
            { dt: 100, ev: { type: "done" } },
            { dt: 100, ev: { type: "failed" } },
            { dt: 100, ev: { type: "timer" } },
            { dt: 100, ev: { type: "reloading" } },
            { dt: 5000, ev: { type: "ask", why: "reconnected" } },
          ],
          reloads: [
            { type: "timer", blocked: false },
            { type: "idle", blocked: false },
            { type: "flushed", ok: true, blocked: false },
            { type: "stale", delay: -50 },
            { type: "stale", delay: 500 },
            { type: "timer", blocked: true },
            { type: "timer", blocked: false },
            { type: "idle", blocked: true },
            { type: "timer", blocked: false },
            { type: "idle", blocked: false },
            { type: "flushed", ok: false, blocked: false },
            { type: "timer", blocked: false },
            { type: "idle", blocked: false },
            { type: "flushed", ok: true, blocked: true },
            { type: "timer", blocked: false },
            { type: "idle", blocked: false },
            { type: "flushed", ok: true, blocked: false },
            { type: "flushed", ok: true, blocked: false },
          ],
        },
      },
    ],
  },
  states: ["checking", "gap-wait", "backoff", "check-reloading", "reload-quiet", "reload-calm", "reload-flushing", "reload-done"],
  model: (p) => runRelease(p, TOY_CHECK_START, toyCheckStep, toyReloadStep, toyIsStrong),
  targets: [
    { name: "real", kind: "real", drive: (p, obs) => void runRelease(p, CHECK_START, checkStep, reloadStep, isStrong, obs) },
    { name: "toy", kind: "toy", drive: (p, obs) => void runRelease(p, TOY_CHECK_START, toyCheckStep, toyReloadStep, toyIsStrong, obs) },
  ],
  differential: {
    against: ["real", "toy"],
    project: (t) => ({ strong: obsOf(t, "strong"), checks: obsOf(t, "checks"), reloads: obsOf(t, "reloads"), scaled: obsOf(t, "scaled") }),
  },
  check: (_plan, trace, expected) => {
    const actual = {
      strong: obsOf(trace, "strong"),
      checks: obsOf(trace, "checks"),
      reloads: obsOf(trace, "reloads"),
      scaled: obsOf(trace, "scaled"),
    };
    return differs("client.live.release-state.law", "trace", actual, expected, "release-state trace diverged from model") ?? pass;
  },
  calibrations: [
    {
      name: "catches-double-reload",
      law: "client.live.release-state.law",
      history: "gap-backoff-and-safe-reload",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "reloads"
            ? {
                ...o,
                value: (o.value as { state: ReloadState; effects: ReloadEffect[] }[]).map((r, i, all) =>
                  i === all.length - 1 ? { state: "reloading", effects: [{ do: "reload" }] } : r
                ),
              }
            : o
        ),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 2: Frame swap (`client/common/frame-swap.ts`)
// ===========================================================================

const SwapHistorySchema = Schema.Struct({
  events: Schema.Array(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("boot") }),
      Schema.Struct({ type: Schema.Literal("reload"), deep: Schema.Boolean }),
      Schema.Struct({ type: Schema.Literal("up"), nDelta: Schema.Literals([-1, 0, 1]) }),
      Schema.Struct({ type: Schema.Literal("placed"), nDelta: Schema.Literals([-1, 0, 1]) }),
      Schema.Struct({ type: Schema.Literal("settled"), nDelta: Schema.Literals([-1, 0, 1]) }),
      Schema.Struct({ type: Schema.Literal("silent"), nDelta: Schema.Literals([-1, 0, 1]) }),
      Schema.Struct({ type: Schema.Literal("retry"), nDelta: Schema.Literals([-1, 0, 1]) }),
      Schema.Struct({ type: Schema.Literal("timeout"), nDelta: Schema.Literals([-1, 0, 1]) }),
      Schema.Struct({ type: Schema.Literal("again") }),
    ])
  ).check(Schema.isMinLength(1), Schema.isMaxLength(18)),
});
type SwapHistory = typeof SwapHistorySchema.Type;

function runSwap(plan: SwapHistory, init: Swap, stepFn: typeof swapStep, observe?: (cp: string, v: unknown) => void) {
  let s = init;
  const steps: { ev: SwapEvent; state: Swap; effects: SwapEffect[] }[] = [];
  for (const raw of plan.events) {
    const ev: SwapEvent =
      raw.type === "reload" || raw.type === "boot" || raw.type === "again" ? raw : { type: raw.type, n: s.n + raw.nDelta };
    const r = stepFn(s, ev);
    s = r.state;
    steps.push({ ev, state: r.state, effects: r.effects });
    if (observe) {
      for (const eff of r.effects) observe("reach", eff);
      if ("nDelta" in raw && raw.nDelta !== 0) observe("reach", "stale-n");
    }
  }
  if (observe) observe("steps", steps);
  return steps;
}

defineOracle<SwapHistory, SwapHistory, ReturnType<typeof runSwap>>({
  id: "client.common.frame-swap",
  owns: ["client/common/frame-swap.ts"],
  law: {
    id: "client.common.frame-swap.law",
    statement:
      "Load counter n is monotonic, stale load events are ignored, deep reloads stay in one frame, timeout never shows before up, and silent network failures retry up to MAX_RETRIES before aborting a swap (keeping old) or failing a boot (showing Erga recovery UI).",
    authority: "client/common/frame-swap.ts",
  },
  arbitrary: Arbitrary.schema(SwapHistorySchema),
  histories: {
    fixedSeeds: [11, 22],
    runs: 40,
    fixed: [
      {
        name: "full-swap-lifecycle",
        enters: ["mount", "replace", "wait", "show", "stale-n"],
        history: {
          events: [
            { type: "reload", deep: true },
            { type: "up", nDelta: 0 },
            { type: "reload", deep: false },
            { type: "timeout", nDelta: 0 },
            { type: "up", nDelta: 0 },
            { type: "up", nDelta: 0 },
            { type: "reload", deep: false },
            { type: "placed", nDelta: -1 },
            { type: "up", nDelta: 0 },
            { type: "timeout", nDelta: 0 },
            { type: "reload", deep: false },
            { type: "placed", nDelta: 0 },
          ],
        },
      },
      {
        name: "silent-failures-retry-abort-and-boot-fail",
        enters: ["mount", "backoff", "retry", "abort", "fail", "show", "replace"],
        history: {
          events: [
            { type: "reload", deep: false },
            { type: "up", nDelta: 0 },
            { type: "placed", nDelta: 0 },
            { type: "reload", deep: false },
            { type: "up", nDelta: 0 },
            { type: "settled", nDelta: 0 },
            { type: "reload", deep: false },
            { type: "silent", nDelta: 0 },
            { type: "retry", nDelta: 0 },
            { type: "silent", nDelta: 0 },
            { type: "retry", nDelta: 0 },
            { type: "silent", nDelta: 0 },
            { type: "retry", nDelta: 0 },
            { type: "boot" },
            { type: "silent", nDelta: 0 },
            { type: "retry", nDelta: 0 },
            { type: "silent", nDelta: 0 },
            { type: "retry", nDelta: 0 },
            { type: "silent", nDelta: 0 },
            { type: "retry", nDelta: 0 },
            { type: "reload", deep: false },
            { type: "silent", nDelta: 0 },
            { type: "retry", nDelta: 0 },
            { type: "silent", nDelta: 0 },
            { type: "retry", nDelta: 0 },
            { type: "silent", nDelta: 0 },
            { type: "retry", nDelta: 0 },
            { type: "again" },
            { type: "settled", nDelta: 0 },
          ],
        },
      },
    ],
  },
  states: ["mount", "replace", "wait", "show", "backoff", "retry", "abort", "fail", "stale-n"],
  model: (p) => runSwap(p, TOY_SWAP_INITIAL, toySwapStep),
  targets: [
    { name: "real", kind: "real", drive: (p, obs) => void runSwap(p, swapInitial, swapStep, obs) },
    { name: "toy", kind: "toy", drive: (p, obs) => void runSwap(p, TOY_SWAP_INITIAL, toySwapStep, obs) },
  ],
  differential: { against: ["real", "toy"], project: (t) => obsOf(t, "steps") },
  check: (_plan, trace, expected) =>
    differs("client.common.frame-swap.law", "steps", obsOf(trace, "steps"), expected, "frame-swap trace diverged from model") ?? pass,
  calibrations: [
    {
      name: "catches-timeout-before-up",
      law: "client.common.frame-swap.law",
      history: "full-swap-lifecycle",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "steps"
            ? {
                ...o,
                value: (o.value as { ev: SwapEvent; state: Swap; effects: SwapEffect[] }[]).map((s, i) =>
                  i === 3 ? { ...s, effects: ["show"] } : s
                ),
              }
            : o
        ),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 3: Writer phase pill (`client/common/writer-phase.ts`)
// ===========================================================================

const WriterHistorySchema = Schema.Struct({
  events: Schema.Array(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("change"), by: Schema.Literals(["Ada", "Claude Code", "Bob"]) }),
      Schema.Struct({ type: Schema.Literal("quiet"), nDelta: Schema.Literals([-1, 0, 1]) }),
      Schema.Struct({ type: Schema.Literal("done"), nDelta: Schema.Literals([-1, 0, 1]) }),
    ])
  ).check(Schema.isMinLength(1), Schema.isMaxLength(14)),
  authors: Schema.Array(
    Schema.Literals([
      "Ada",
      "Ada, via their agent",
      "Ada, via a shared agent (Claude Code (erga))",
      "Ada, via a shared agent (no label)",
      "Ada, via a shared agent ()",
      "Ada, via a shared agent (Cursor)",
    ])
  ).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
});
type WriterHistory = typeof WriterHistorySchema.Type;

function runWriter(
  plan: WriterHistory,
  stepFn: typeof writerStep,
  textFn: typeof writerText,
  nameFn: typeof writerName,
  observe?: (cp: string, v: unknown) => void
) {
  let p: WriterPhase = { at: "none" };
  const steps: { ev: WriterEvent; phase: WriterPhase; text: string | null; effects: WriterEffect[] }[] = [];
  for (const raw of plan.events) {
    const curN = p.at === "none" ? 0 : p.n;
    const ev: WriterEvent = raw.type === "change" ? raw : { type: raw.type, n: curN + raw.nDelta };
    const r = stepFn(p, ev);
    p = r.phase;
    steps.push({ ev, phase: p, text: textFn(p), effects: r.effects });
    if (observe) {
      if (p.at === "writing") observe("reach", "writing");
      if (p.at === "updated") observe("reach", "updated");
      if (p.at === "none" && ev.type === "done") observe("reach", "cleared");
    }
  }
  const names = plan.authors.map(nameFn);
  if (observe) {
    observe("steps", steps);
    observe("names", names);
  }
  return { steps, names };
}

defineOracle<WriterHistory, WriterHistory, ReturnType<typeof runWriter>>({
  id: "client.common.writer-phase",
  owns: ["client/common/writer-phase.ts"],
  law: {
    id: "client.common.writer-phase.law",
    statement:
      "Stale quiet/done timers are ignored, writerText reflects phase accurately, and writerName formats person, personal agent, and shared agent labels cleanly.",
    authority: "client/common/writer-phase.ts",
  },
  arbitrary: Arbitrary.schema(WriterHistorySchema),
  histories: {
    fixedSeeds: [51, 61],
    runs: 30,
    fixed: [
      {
        name: "writer-full-cycle-and-names",
        enters: ["writing", "updated", "cleared"],
        history: {
          events: [
            { type: "change", by: "Ada" },
            { type: "change", by: "Claude Code" },
            { type: "quiet", nDelta: -1 },
            { type: "done", nDelta: 0 },
            { type: "quiet", nDelta: 0 },
            { type: "done", nDelta: -1 },
            { type: "done", nDelta: 0 },
          ],
          authors: [
            "Ada",
            "Ada, via their agent",
            "Ada, via a shared agent (Claude Code (erga))",
            "Ada, via a shared agent (no label)",
            "Ada, via a shared agent ()",
          ],
        },
      },
    ],
  },
  states: ["writing", "updated", "cleared"],
  model: (p) => runWriter(p, toyWriterStep, toyWriterText, toyWriterName),
  targets: [
    { name: "real", kind: "real", drive: (p, obs) => void runWriter(p, writerStep, writerText, writerName, obs) },
    { name: "toy", kind: "toy", drive: (p, obs) => void runWriter(p, toyWriterStep, toyWriterText, toyWriterName, obs) },
  ],
  differential: {
    against: ["real", "toy"],
    project: (t) => ({ steps: obsOf(t, "steps"), names: obsOf(t, "names") }),
  },
  check: (_plan, trace, expected) =>
    differs(
      "client.common.writer-phase.law",
      "trace",
      { steps: obsOf(trace, "steps"), names: obsOf(trace, "names") },
      expected,
      "writer-phase diverged"
    ) ?? pass,
  determinism: true,
});

let freshRestoreMod: { restored: typeof restored; restoredFor: typeof restoredFor } | null = null;

// ===========================================================================
// ORACLE 6: Live client & restore (`client/live/client.ts`, `client/live/restore.ts`)
// ===========================================================================

const LiveClientHistorySchema = Schema.Struct({
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(20)),
  status: Schema.Literals([200, 401, 404, 500, 502, 503, 504]),
  errName: Schema.Literals(["Error", "TypeError", "AbortError"]),
  hasLive: Schema.Boolean,
  restoreKey: Schema.Literals(["editor", "toString", "__proto__", "missing"]),
});
type LiveClientHistory = typeof LiveClientHistorySchema.Type;

defineOracle<LiveClientHistory, LiveClientHistory, null>({
  id: "client.live.client-and-restore",
  owns: ["client/live/client.ts", "client/live/restore.ts"],
  law: {
    id: "client.live.client-and-restore.law",
    statement:
      "backoff stays within [0.75*base, 1.25*base] ms for n>=0, transient classifies 502/503/504 and non-AbortError, live queues or invokes ergaLive, and restoredFor never leaks Object.prototype keys.",
    authority: "client/live/client.ts, client/live/restore.ts",
  },
  arbitrary: Arbitrary.schema(LiveClientHistorySchema),
  histories: {
    fixedSeeds: [91],
    runs: 25,
    fixed: [
      {
        name: "live-queue-and-restore-proto-guard",
        enters: ["queued", "immediate", "proto-safe"],
        history: { attempt: 3, status: 503, errName: "AbortError", hasLive: false, restoreKey: "toString" },
      },
      {
        name: "live-immediate-and-editor-restore",
        enters: ["immediate", "proto-safe"],
        history: { attempt: 10, status: 200, errName: "TypeError", hasLive: true, restoreKey: "editor" },
      },
    ],
  },
  states: ["queued", "immediate", "proto-safe"],
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, obs) {
        const g = globalThis as Record<string, unknown>;
        const origWin = g.window,
          origLoc = g.location,
          origSess = g.sessionStorage,
          origPerf = g.performance,
          origRand = Math.random;
        try {
          const samples: number[] = [];
          for (const r of [0, 0.5, 0.9999]) {
            Math.random = () => r;
            samples.push(backoff(plan.attempt));
          }
          const origScale = g.__ergaTimescale;
          let scaledSample: number;
          try {
            g.__ergaTimescale = 0.2;
            Math.random = () => 0.5;
            scaledSample = backoff(plan.attempt);
          } finally {
            g.__ergaTimescale = origScale;
          }
          const respTransient = transient(new Response("", { status: plan.status }));
          const err = new Error("boom");
          err.name = plan.errName;
          const errTransient = transient(err);

          let called = 0;
          const fakeLive = {} as Live;
          g.window = plan.hasLive ? { ergaLive: fakeLive } : {};
          live(() => called++);
          const queuedLen = ((g.window as { ergaLiveQueue?: unknown[] }).ergaLiveQueue ?? []).length;
          if (plan.hasLive) obs("reach", "immediate");
          else {
            obs("reach", "queued");
            g.window = { ergaLive: fakeLive };
            live(() => called++);
            obs("reach", "immediate");
          }

          const store = new Map<string, string>();
          const origin = 500_000;
          store.set(RESTORE_KEY, JSON.stringify({ url: "/d/1", at: origin - 100, keep: { editor: { caret: 4 } } }));
          g.location = { pathname: "/d/1", search: "" };
          g.sessionStorage = {
            getItem: (k: string) => store.get(k) ?? null,
            setItem: (k: string, v: string) => void store.set(k, v),
          };
          g.performance = { timeOrigin: origin, getEntriesByType: () => [{ type: "navigate" }] };
          let mod = { restored, restoredFor };
          if ((globalThis as Record<string, unknown>).__ergaRestoreMemoUsed) {
            const p = "../../../client/live/restore.ts";
            freshRestoreMod ??= (await import(`${p}?client-machines=1`)) as typeof mod;
            mod = freshRestoreMod;
          }
          const saved = mod.restored();
          const val = mod.restoredFor(plan.restoreKey);
          obs("reach", "proto-safe");
          obs("out", {
            samples,
            scaledSample,
            respTransient,
            errTransient,
            queuedLen,
            called,
            hasSaved: saved !== null,
            restoreVal: val === undefined ? null : val,
            usedStamped: saved?.used === origin,
          });
        } finally {
          Math.random = origRand;
          g.window = origWin;
          g.location = origLoc;
          g.sessionStorage = origSess;
          g.performance = origPerf;
        }
      },
    },
  ],
  check: (plan, trace) => {
    const out = obsOf(trace, "out") as {
      samples: number[];
      scaledSample: number;
      respTransient: boolean;
      errTransient: boolean;
      queuedLen: number;
      called: number;
      hasSaved: boolean;
      restoreVal: unknown;
      usedStamped: boolean;
    };
    const base = Math.min(10_000, 500 * 2 ** plan.attempt);
    const wantSamples = [0, 0.5, 0.9999].map((r) => base * (0.75 + r * 0.5));
    for (let i = 0; i < 3; i++) {
      if (Math.abs(out.samples[i]! - wantSamples[i]!) > 1e-6) {
        return violation("client.live.client-and-restore.law", "out", "backoff formula mismatch", {
          actual: out.samples,
          expected: wantSamples,
        });
      }
    }
    if (Math.abs(out.scaledSample - base * 0.2) > 1e-6) {
      return violation("client.live.client-and-restore.law", "out", "backoff timescale mismatch", {
        actual: out.scaledSample,
        expected: base * 0.2,
      });
    }
    const wantResp = plan.status === 502 || plan.status === 503 || plan.status === 504;
    if (out.respTransient !== wantResp)
      return violation("client.live.client-and-restore.law", "out", "transient(Response) mismatch", {
        actual: out.respTransient,
        expected: wantResp,
      });
    if (out.errTransient !== (plan.errName !== "AbortError"))
      return violation("client.live.client-and-restore.law", "out", "transient(Error) mismatch", {
        actual: out.errTransient,
        expected: plan.errName !== "AbortError",
      });
    if (!plan.hasLive && out.queuedLen !== 1)
      return violation("client.live.client-and-restore.law", "out", "live() failed to queue", { actual: out.queuedLen, expected: 1 });
    if (out.called !== 1)
      return violation("client.live.client-and-restore.law", "out", "live() invocation count mismatch", {
        actual: out.called,
        expected: 1,
      });
    const wantVal = plan.restoreKey === "editor" ? { caret: 4 } : null;
    const d = differs("client.live.client-and-restore.law", "out", out.restoreVal, wantVal, `restoredFor(${plan.restoreKey}) mismatch`);
    if (d) return d;
    if (!out.hasSaved || !out.usedStamped)
      return violation("client.live.client-and-restore.law", "out", "restore failed to stamp used", {
        actual: out,
        expected: "usedStamped=true",
      });
    return pass;
  },
  determinism: true,
});
