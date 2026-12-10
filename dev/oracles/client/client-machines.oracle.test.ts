// Erga Oracles for an open page across a redeploy:
//   - client/live/release-state.ts (dual real <-> toy)
//   - client/live/client.ts & client/live/restore.ts (real-only)
//   - client/live/live.ts (./live-runtime.ts)
//
// Below the standard: 52% of the faults planted in client/live/restore.ts are caught (30 of 57).

import { Arbitrary, Schema } from "effect";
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
import "./live-runtime.ts";
import { TOY_CHECK_START, toyCheckStep, toyIsStrong, toyReloadStep } from "./toy.ts";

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
import "./live-fixes.ts";
