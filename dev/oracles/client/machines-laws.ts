// Erga Oracles for an open page across a redeploy:
//   - client/live/release-state.ts (dual real <-> toy)
//   - client/live/client.ts & client/live/restore.ts (real-only)
//   - client/live/live.ts (./live-runtime.ts)
//
// Survivors: 55 of the 57 faults that gaps.ts plants in client/live/restore.ts are caught.
//   - text joined with `+` (1): the tool's fault changes only a sum of numbers, so it runs as written.
//   - `if (!raw)` never taken (1): JSON.parse of nothing gives null and of "" throws; both are refused the same way.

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
import type { restored, restoredFor } from "../../../client/live/restore.ts";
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
      why: Schema.Literals(["loaded", "later", "every minute", "a request failed", "reconnected", "the server refused a request"]),
    }),
    Schema.Struct({ type: Schema.Literal("timer") }),
    Schema.Struct({ type: Schema.Literal("done") }),
    Schema.Struct({ type: Schema.Literal("failed") }),
    Schema.Struct({ type: Schema.Literal("reloading") }),
  ]),
});
const ReleaseReloadEvSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("stale"),
    delay: Schema.Literals([-50, 0, 500, 20_000, 40_000]),
    urgent: Schema.Boolean,
    hidden: Schema.Boolean,
    idle: Schema.Literals([0, 599_999, 600_000]),
  }),
  Schema.Struct({ type: Schema.Literal("look"), hidden: Schema.Boolean, idle: Schema.Literals([0, 599_999, 600_000]) }),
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
      if (rs === "waiting") observe("reach", "reload-waiting");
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
      "Check runs at most once per MIN_GAP_MS, prioritizes strong reasons over weak, backs off exponentially up to 15s on failure, and stops permanently on reloading; reload never reloads twice or while blocked/unflushed, and for a release the page can still work with only once the person is away (tab hidden, or no input for AWAY_MS).",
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
            { type: "stale", delay: -50, urgent: true, hidden: false, idle: 0 },
            { type: "stale", delay: 500, urgent: true, hidden: false, idle: 0 },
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
      {
        // A release the page can work with: no reload while the person is here; a look once they are away (the tab hidden,
        // or 10 minutes with no input); one it can't work with goes at once.
        name: "release-waits-until-away",
        enters: ["checking", "reload-waiting", "reload-calm", "reload-flushing", "reload-done"],
        history: {
          checks: [{ dt: 0, ev: { type: "ask", why: "every minute" } }],
          reloads: [
            { type: "stale", delay: 40_000, urgent: false, hidden: false, idle: 0 },
            { type: "timer", blocked: false },
            { type: "look", hidden: false, idle: 0 },
            { type: "look", hidden: false, idle: 599_999 },
            { type: "stale", delay: 0, urgent: false, hidden: true, idle: 0 },
            { type: "look", hidden: false, idle: 600_000 },
            { type: "look", hidden: true, idle: 0 },
            { type: "timer", blocked: false },
            { type: "idle", blocked: false },
            { type: "flushed", ok: true, blocked: false },
          ],
        },
      },
      {
        name: "urgent-release-goes-while-here",
        enters: ["checking", "reload-waiting", "reload-calm", "reload-flushing", "reload-done"],
        history: {
          checks: [{ dt: 0, ev: { type: "ask", why: "a request failed" } }],
          reloads: [
            { type: "stale", delay: 0, urgent: false, hidden: false, idle: 0 },
            { type: "stale", delay: 0, urgent: true, hidden: false, idle: 0 },
            { type: "look", hidden: true, idle: 0 },
            { type: "timer", blocked: false },
            { type: "idle", blocked: false },
            { type: "flushed", ok: true, blocked: false },
          ],
        },
      },
    ],
  },
  states: [
    "checking",
    "gap-wait",
    "backoff",
    "check-reloading",
    "reload-waiting",
    "reload-quiet",
    "reload-calm",
    "reload-flushing",
    "reload-done",
  ],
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
    {
      name: "catches-reload-while-the-person-is-here",
      law: "client.live.release-state.law",
      history: "release-waits-until-away",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "reloads"
            ? {
                ...o,
                value: (o.value as { state: ReloadState; effects: ReloadEffect[] }[]).map((r, i) =>
                  i === 0 ? { state: "delay", effects: [{ do: "wait", ms: 40_000 }] } : r
                ),
              }
            : o
        ),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 6: Live client & restore (`client/live/client.ts`, `client/live/restore.ts`)
// ===========================================================================

/** Where a page's kept state is in the tab's storage (the document's page reads it there too: server/pages/viewer.ts). */
const KEPT_AT = "erga:live:restore";
const PAGE = { pathname: "/d/1", search: "?edit=1" };
const HERE = PAGE.pathname + PAGE.search;
const START = 500_000;
/** The first page goes this long after its start; as it goes it may keep the editor's state for a reload by hand. */
const STAYS_MS = 5000;

// The tab's entry as a page starts, the page that reads it, and the load after that one.
const KeptSchema = Schema.Struct({
  entry: Schema.Literals(["none", "kept", "broken", "null", "no-time", "no-address", "no-keep", "keep-list", "keep-text"]),
  from: Schema.Literals(["here", "another-path", "another-query"]),
  /** How long before the page's start it was saved, in ms (negative: after it). */
  age: Schema.Literals([-1001, -1000, 0, 400, 60_000, 60_001]),
  used: Schema.Literals(["no", "by-this-page", "by-another"]),
  hand: Schema.Boolean,
  nav: Schema.Literals(["reload", "navigate", "unknown"]),
  storage: Schema.Literals(["works", "off", "full"]),
  leaves: Schema.Boolean,
  next: Schema.Struct({ after: Schema.Literals([200, 61_000]), nav: Schema.Literals(["reload", "navigate"]) }),
});
type Kept = typeof KeptSchema.Type;

interface PageLoad {
  readonly start: number;
  readonly nav: string;
  readonly storage: Kept["storage"];
}
type Entry = Record<string, unknown>;

function entryOf(k: Kept): string | null {
  if (k.entry == "none") return null;
  if (k.entry == "broken") return "{not json";
  if (k.entry == "null") return "null";
  const url = k.from == "here" ? HERE : k.from == "another-path" ? `/d/2${PAGE.search}` : PAGE.pathname;
  const e: Entry = { url, at: START - k.age, keep: { editor: { caret: 4 } } };
  if (k.entry == "no-time") delete e.at;
  if (k.entry == "no-address") e.url = 7;
  if (k.entry == "no-keep") delete e.keep;
  if (k.entry == "keep-list") e.keep = [{ caret: 4 }];
  if (k.entry == "keep-text") e.keep = "editor";
  if (k.used != "no") e.used = k.used == "by-this-page" ? START : START - 9000;
  if (k.hand) e.hand = true;
  return JSON.stringify(e);
}
/** What live.ts writes as a page goes, for a reload by hand. */
const handEntry = () => JSON.stringify({ url: HERE, at: START + STAYS_MS, keep: { editor: { caret: 9 } }, hand: true });
const pagesOf = (k: Kept): [PageLoad, PageLoad] => [
  { start: START, nav: k.nav, storage: k.storage },
  { start: START + STAYS_MS + k.next.after, nav: k.next.nav, storage: k.storage },
];

/**
 * restore.ts's rule, written again. A page gets the tab's entry only when it is whole, was kept at this address no more
 * than a minute before the page started (and not by the page itself, later), no other page read it first, and, kept
 * for a reload by hand, the load is a reload. The first reader marks it with its start, so no later load gets it.
 */
function toyRestored(raw: string | null, p: PageLoad): { got: Entry | null; raw: string | null } {
  const none = { got: null, raw };
  if (p.storage == "off" || raw == null) return none;
  let e: Entry;
  try {
    e = JSON.parse(raw) as Entry;
  } catch {
    return none;
  }
  if (typeof e != "object" || e === null || typeof e.at != "number" || typeof e.url != "string") return none;
  if (typeof e.keep != "object" || e.keep === null || Array.isArray(e.keep)) return none;
  if (e.used != null && e.used != p.start) return none;
  if (e.url != HERE || e.at - p.start > 1000 || p.start - e.at > 60_000) return none;
  if (e.hand && p.nav != "reload") return none;
  if (e.used != null) return { got: e, raw };
  if (p.storage == "full") return none;
  const marked = { ...e, used: p.start };
  return { got: marked, raw: JSON.stringify(marked) };
}
const toyRestoredFor = (got: Entry | null, name: string): unknown => {
  const keep = (got?.keep ?? {}) as Entry;
  return Object.keys(keep).includes(name) ? keep[name] : undefined;
};
const parsed = (raw: string | null): unknown => {
  try {
    return raw == null ? null : JSON.parse(raw);
  } catch {
    return raw;
  }
};
function keptModel(k: Kept, name: string) {
  const [one, two] = pagesOf(k);
  const first = toyRestored(entryOf(k), one);
  const left = k.leaves && k.storage == "works" ? handEntry() : first.raw;
  const next = toyRestored(left, two);
  return {
    first: first.got,
    forName: toyRestoredFor(first.got, name),
    stored: parsed(first.raw),
    again: first.got,
    next: next.got,
    nextStored: parsed(next.raw),
  };
}

type RestoreModule = { restored: typeof restored; restoredFor: typeof restoredFor };
let loads = 0;
/** restore.ts as a page that just loaded has it: a copy of its own, which has read nothing yet. */
const freshRestore = (): Promise<RestoreModule> => {
  const path = "../../../client/live/restore.ts";
  return import(`${path}?load=${++loads}`) as Promise<RestoreModule>;
};

const LiveClientHistorySchema = Schema.Struct({
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(20)),
  status: Schema.Literals([200, 401, 404, 500, 502, 503, 504]),
  errName: Schema.Literals(["Error", "TypeError", "AbortError"]),
  hasLive: Schema.Boolean,
  restoreKey: Schema.Literals(["editor", "toString", "__proto__", "missing"]),
  kept: KeptSchema,
});
type LiveClientHistory = typeof LiveClientHistorySchema.Type;
const keptAsWritten: Kept = {
  entry: "kept",
  from: "here",
  age: 400,
  used: "no",
  hand: false,
  nav: "reload",
  storage: "works",
  leaves: false,
  next: { after: 200, nav: "reload" },
};
const aPage = (kept: Kept): LiveClientHistory => ({ attempt: 0, status: 200, errName: "Error", hasLive: true, restoreKey: "editor", kept });

defineOracle<LiveClientHistory, LiveClientHistory, ReturnType<typeof keptModel>>({
  id: "client.live.client-and-restore",
  owns: ["client/live/client.ts", "client/live/restore.ts"],
  law: {
    id: "client.live.client-and-restore.law",
    statement:
      "backoff stays within [0.75*base, 1.25*base] ms for n>=0, transient classifies 502/503/504 and non-AbortError, live queues or invokes ergaLive; a page gets what was kept for it only from a whole entry, kept at its address within the minute before it started, that no other page read first (and one kept for a reload by hand only on a reload), it marks the entry so no later load gets it, it answers the same for as long as it lives, and restoredFor never leaks Object.prototype keys.",
    authority: "client/live/client.ts, client/live/restore.ts",
  },
  arbitrary: Arbitrary.schema(LiveClientHistorySchema),
  histories: {
    fixedSeeds: [91, 92],
    runs: 60,
    fixed: [
      {
        name: "live-queue-and-restore-proto-guard",
        enters: ["queued", "immediate", "restored", "used-up"],
        history: { attempt: 3, status: 503, errName: "AbortError", hasLive: false, restoreKey: "toString", kept: keptAsWritten },
      },
      {
        name: "live-immediate-and-editor-restore",
        enters: ["immediate", "restored", "used-up"],
        history: { attempt: 10, status: 200, errName: "TypeError", hasLive: true, restoreKey: "editor", kept: keptAsWritten },
      },
      {
        name: "kept-by-hand-comes-back-on-a-reload-only",
        enters: ["ignored", "restored"],
        history: aPage({ ...keptAsWritten, hand: true, nav: "navigate", next: { after: 200, nav: "reload" } }),
      },
      {
        name: "the-page-keeps-its-answer-while-it-keeps-anew",
        enters: ["restored", "ignored"],
        history: aPage({ ...keptAsWritten, age: 60_000, leaves: true, next: { after: 200, nav: "navigate" } }),
      },
      ...(["broken", "null", "no-time", "no-address", "no-keep", "keep-list", "keep-text"] as const).map((entry) => ({
        name: `an-entry-that-is-not-whole-is-ignored-${entry}`,
        enters: ["ignored"],
        history: aPage({ ...keptAsWritten, entry }),
      })),
      ...(
        [
          { from: "another-path" },
          { from: "another-query" },
          { age: 60_001 },
          { age: -1001 },
          { age: -1000 },
          { used: "by-another" },
          { used: "by-this-page", storage: "full" },
          { storage: "full" },
          { storage: "off" },
          { hand: true, nav: "unknown" },
          { hand: true, nav: "reload" },
        ] as const
      ).map((change, i) => ({
        name: `kept-elsewhere-or-at-another-time-${i}`,
        enters: [],
        history: aPage({ ...keptAsWritten, ...change }),
      })),
    ],
  },
  states: ["queued", "immediate", "restored", "ignored", "used-up"],
  model: (plan) => keptModel(plan.kept, plan.restoreKey),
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
          obs("out", { samples, scaledSample, respTransient, errTransient, queuedLen, called });

          // The tab: its storage outlives the page; each load has its own start, its own kind, and its own restore.ts.
          const k = plan.kept;
          const tab = new Map<string, string>();
          const first = entryOf(k);
          if (first != null) tab.set(KEPT_AT, first);
          g.location = PAGE;
          g.sessionStorage = {
            getItem: (key: string) => {
              if (k.storage == "off") throw new Error("storage is off");
              return tab.get(key) ?? null;
            },
            setItem: (key: string, v: string) => {
              if (k.storage != "works") throw new Error("storage takes nothing");
              tab.set(key, v);
            },
          };
          const load = async (p: PageLoad) => {
            g.performance = {
              timeOrigin: p.start,
              getEntriesByType: (type: string) => (type == "navigation" && p.nav != "unknown" ? [{ type: p.nav }] : []),
            };
            return await freshRestore();
          };
          const [one, two] = pagesOf(k);
          const page = await load(one);
          const got = page.restored();
          const forName = page.restoredFor(plan.restoreKey);
          const stored = parsed(tab.get(KEPT_AT) ?? null);
          if (k.leaves && k.storage == "works") tab.set(KEPT_AT, handEntry());
          const again = page.restored();
          const next = (await load(two)).restored();
          obs("kept", { first: got, forName, stored, again, next, nextStored: parsed(tab.get(KEPT_AT) ?? null) });
          if (got) obs("reach", "restored");
          else if (first != null) obs("reach", "ignored");
          if (next) obs("reach", "restored");
          else if (got && !k.leaves) obs("reach", "used-up");
          else obs("reach", "ignored");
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
  check: (plan, trace, expected) => {
    const out = obsOf(trace, "out") as {
      samples: number[];
      scaledSample: number;
      respTransient: boolean;
      errTransient: boolean;
      queuedLen: number;
      called: number;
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
    return (
      differs(
        "client.live.client-and-restore.law",
        "kept",
        obsOf(trace, "kept"),
        expected,
        "what the pages got back differs from the rule"
      ) ?? pass
    );
  },
  determinism: true,
});
