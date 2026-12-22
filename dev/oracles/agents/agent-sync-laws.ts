// Erga Oracles for Client Agent Sync (`client/agent/agent-sync.ts`):
//   - Race 1 (`retryPost`): single-draw backoff never overruns deadline; retries only transient failures.
//   - Race 2 (`createAgentLoader`): latest-wins cancellation over any interleaving of loads, responses,
//     conversation fetches, service loads, WS heard ticks, supersede(), retry timers, and dispose().

import { Arbitrary, Schema } from "effect";
import { createAgentLoader, MAX_HEARD_RETRIES, MAX_LOAD_RETRIES, POST_RETRY_MS, retryPost } from "../../../client/agent/agent-sync.ts";
import type { Log } from "../../../contracts/http/agent-log.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";

const obsOf = (trace: readonly Observation[], cp: string) => trace.find((o) => o.checkpoint === cp)?.value;

const flushMicrotasks = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const makeLog = (id: number): Log => ({ items: [], busy: id % 2 == 1, undoable: id });

// ===========================================================================
// ORACLE 1: Latest-wins agent state loader (`createAgentLoader`)
// ===========================================================================

const AgentOutcomeSchema = Schema.Literals(["ok-log", "ok-nolog", "service", "err-json", "err-plain", "err-503", "net-err", "abort-err"]);
const KeptOutcomeSchema = Schema.Literals(["ok", "err-500", "net-err"]);

const LoaderActionSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("load"), fresh: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("resolve-agent"), pick: Schema.Literals(["oldest", "newest"]), outcome: AgentOutcomeSchema }),
  Schema.Struct({ t: Schema.Literal("resolve-kept"), pick: Schema.Literals(["oldest", "newest"]), outcome: KeptOutcomeSchema }),
  Schema.Struct({ t: Schema.Literal("resolve-service"), pick: Schema.Literals(["oldest", "newest"]) }),
  Schema.Struct({ t: Schema.Literal("heard") }),
  Schema.Struct({ t: Schema.Literal("supersede"), needsReload: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("fire-timer") }),
  Schema.Struct({ t: Schema.Literal("dispose") }),
]);

const LoaderHistorySchema = Schema.Struct({
  respectAbort: Schema.Boolean,
  actions: Schema.Array(LoaderActionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(22)),
});
type LoaderHistory = typeof LoaderHistorySchema.Type;

interface LoaderTrace {
  readonly fetches: readonly { id: number; path: string; aborted: boolean }[];
  readonly timers: readonly { id: number; ms: number; cleared: boolean; fired: boolean }[];
  readonly services: readonly { id: number; name: string; abortedAtEnd: boolean }[];
  readonly applied: readonly { model?: string | null; enabled: boolean; reason?: string; undoable?: number }[];
  readonly settledLoads: number;
}

interface PendingFetch {
  id: number;
  kind: "agent" | "kept";
  path: string;
  signal: AbortSignal;
  settled: boolean;
  resolve: (r: Response) => void;
  reject: (e: Error) => void;
}

interface PendingService {
  id: number;
  name: string;
  signal: AbortSignal;
  settled: boolean;
  abortedAtEnd: boolean;
  done: () => void;
}

async function runRealLoader(plan: LoaderHistory, observe?: (cp: string, v: unknown) => void): Promise<LoaderTrace> {
  const fetches: PendingFetch[] = [];
  const timers: { id: number; fn: () => void; ms: number; cleared: boolean; fired: boolean }[] = [];
  const services: PendingService[] = [];
  const applied: { model?: string | null; enabled: boolean; reason?: string; undoable?: number }[] = [];
  let inService = false;
  let heard = 0;
  let nextFetchId = 1;
  let nextTimerId = 1;
  let nextServiceId = 1;
  let settledLoads = 0;

  const loader = createAgentLoader({
    call: (path, init) => {
      let resolve!: (r: Response) => void;
      let reject!: (e: Error) => void;
      const promise = new Promise<Response>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      const signal = init!.signal!;
      const entry: PendingFetch = {
        id: nextFetchId++,
        kind: path == "/api/agent/conversation" ? "kept" : "agent",
        path,
        signal,
        settled: false,
        resolve,
        reject,
      };
      if (plan.respectAbort) {
        signal.addEventListener(
          "abort",
          () => {
            if (entry.settled) return;
            entry.settled = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          },
          { once: true }
        );
      }
      fetches.push(entry);
      return promise;
    },
    isService: () => inService,
    heard: () => heard,
    onService: async (a, signal) => {
      inService = true;
      let done!: () => void;
      const p = new Promise<void>((r) => {
        done = r;
      });
      const entry: PendingService = {
        id: nextServiceId++,
        name: a.service!.name,
        signal,
        settled: false,
        abortedAtEnd: false,
        done,
      };
      services.push(entry);
      await p;
      entry.abortedAtEnd = signal.aborted;
    },
    onState: (a, l) => {
      inService = false;
      applied.push({
        enabled: a.enabled,
        ...(a.model !== undefined ? { model: a.model } : {}),
        ...(a.reason !== undefined ? { reason: a.reason } : {}),
        ...(l !== undefined ? { undoable: l.undoable } : {}),
      });
    },
    delay: (n) => 100 * (n + 1),
    setTimer: (fn, ms) => {
      const t = { id: nextTimerId++, fn, ms, cleared: false, fired: false };
      timers.push(t);
      return t as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (id) => {
      (id as unknown as { cleared: boolean }).cleared = true;
    },
  });

  const pickPending = <T extends { settled: boolean }>(list: T[], pick: "oldest" | "newest"): T | undefined => {
    const open = list.filter((x) => !x.settled);
    return pick === "oldest" ? open[0] : open.at(-1);
  };

  for (const act of plan.actions) {
    switch (act.t) {
      case "load":
        void loader.load(0, act.fresh).then(() => {
          settledLoads++;
        });
        if (observe) observe("reach", act.fresh ? "load-fresh" : "load");
        break;
      case "resolve-agent": {
        const f = pickPending(
          fetches.filter((x) => x.kind === "agent"),
          act.pick
        );
        if (!f) break;
        f.settled = true;
        if (observe) observe("reach", `agent-${act.outcome}`);
        if (act.outcome === "ok-log") f.resolve(jsonRes({ enabled: true, model: `m${f.id}`, log: makeLog(f.id) }));
        else if (act.outcome === "ok-nolog") f.resolve(jsonRes({ enabled: true, model: `m${f.id}` }));
        else if (act.outcome === "service")
          f.resolve(
            jsonRes({
              enabled: true,
              service: { kind: "qm", url: "https://example.com", name: `svc${f.id}`, emails: [], connector: "erga" },
            })
          );
        else if (act.outcome === "err-json") f.resolve(jsonRes({ error: `denied ${f.id}.` }, 403));
        else if (act.outcome === "err-plain") f.resolve(new Response("oops", { status: 500 }));
        else if (act.outcome === "err-503") f.resolve(new Response("down", { status: 503 }));
        else if (act.outcome === "net-err") f.reject(new TypeError("net"));
        else f.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        break;
      }
      case "resolve-kept": {
        const f = pickPending(
          fetches.filter((x) => x.kind === "kept"),
          act.pick
        );
        if (!f) break;
        f.settled = true;
        if (observe) observe("reach", `kept-${act.outcome}`);
        if (act.outcome === "ok") f.resolve(jsonRes({ log: makeLog(f.id) }));
        else if (act.outcome === "err-500") f.resolve(jsonRes({ log: makeLog(f.id) }, 500));
        else f.reject(new TypeError("net"));
        break;
      }
      case "resolve-service": {
        const s = pickPending(services, act.pick);
        if (!s) break;
        s.settled = true;
        s.done();
        if (observe) observe("reach", "service-done");
        break;
      }
      case "heard":
        heard++;
        if (observe) observe("reach", "heard");
        break;
      case "supersede":
        loader.supersede(act.needsReload);
        if (observe) observe("reach", act.needsReload ? "supersede-reload" : "supersede-stop");
        break;
      case "fire-timer": {
        const t = timers.find((x) => !x.cleared && !x.fired);
        if (!t) break;
        t.fired = true;
        t.fn();
        if (observe) observe("reach", "timer-fired");
        break;
      }
      case "dispose":
        loader.dispose();
        if (observe) observe("reach", "dispose");
        break;
    }
    await flushMicrotasks();
  }

  const out: LoaderTrace = {
    fetches: fetches.map((f) => ({ id: f.id, path: f.path, aborted: f.signal.aborted })),
    timers: timers.map((t) => ({ id: t.id, ms: t.ms, cleared: t.cleared, fired: t.fired })),
    services: services.map((s) => ({ id: s.id, name: s.name, abortedAtEnd: s.abortedAtEnd })),
    applied,
    settledLoads,
  };
  if (observe) observe("trace", out);
  return out;
}

/** Independent executable toy specification of latest-wins agent loading (no Promises, pure state). */
function runToyLoader(plan: LoaderHistory, observe?: (cp: string, v: unknown) => void): LoaderTrace {
  interface ToyFetch {
    id: number;
    runId: number;
    kind: "agent" | "kept";
    path: string;
    aborted: boolean;
    settled: boolean;
    keptResult?: number | null;
  }
  interface ToyRun {
    id: number;
    rootLoad: boolean;
    tries: number;
    fresh: boolean;
    wasHeard: number;
    agentFetch: ToyFetch;
    keptFetch: ToyFetch | null;
    stage: "agent" | "kept" | "service" | "done";
    pendingAgent?: { enabled: boolean; model?: string; reason?: string; undoable?: number };
  }
  interface ToyTimer {
    id: number;
    ms: number;
    fresh: boolean;
    cleared: boolean;
    fired: boolean;
  }
  interface ToyService {
    id: number;
    runId: number;
    name: string;
    settled: boolean;
    abortedAtEnd: boolean;
  }

  const fetches: ToyFetch[] = [];
  const timers: ToyTimer[] = [];
  const services: ToyService[] = [];
  const applied: { model?: string | null; enabled: boolean; reason?: string; undoable?: number }[] = [];
  let inService = false;
  let heard = 0;
  let down = 0;
  let nextRunId = 1;
  let nextFetchId = 1;
  let nextTimerId = 1;
  let nextServiceId = 1;
  let settledLoads = 0;
  const st: { active: ToyRun | null; activeTimer: ToyTimer | null } = { active: null, activeTimer: null };
  const pendingRoots = new Set<number>();
  const runsById = new Map<number, ToyRun>();

  const settleRoot = (run: ToyRun) => {
    if (run.rootLoad && pendingRoots.delete(run.id)) settledLoads++;
  };

  const abortFetch = (f: ToyFetch | null) => {
    if (!f) return;
    f.aborted = true;
    if (plan.respectAbort && !f.settled) {
      f.settled = true;
      if (f.kind === "kept") f.keptResult = null;
      const run = runsById.get(f.runId);
      if (run && ((f.kind === "agent" && run.stage === "agent") || (f.kind === "kept" && run.stage === "kept"))) {
        run.stage = "done";
        settleRoot(run);
      }
    }
  };

  const cancel = () => {
    if (st.activeTimer) {
      st.activeTimer.cleared = true;
      st.activeTimer = null;
    }
    if (!st.active) return;
    const prev = st.active;
    st.active = null;
    abortFetch(prev.agentFetch);
    abortFetch(prev.keptFetch);
  };

  const finishState = (run: ToyRun, a: { enabled: boolean; model?: string; reason?: string }, undoable: number | undefined) => {
    if (heard !== run.wasHeard && run.tries < MAX_HEARD_RETRIES) {
      const inherited = run.rootLoad && pendingRoots.delete(run.id);
      run.stage = "done";
      startLoad(run.tries + 1, run.fresh, inherited);
      return;
    }
    run.stage = "done";
    st.active = null;
    inService = false;
    applied.push({
      enabled: a.enabled,
      ...(a.model !== undefined ? { model: a.model } : {}),
      ...(a.reason !== undefined ? { reason: a.reason } : {}),
      ...(undoable !== undefined ? { undoable } : {}),
    });
    settleRoot(run);
  };

  const startLoad = (tries: number, fresh: boolean, rootLoad = false) => {
    cancel();
    const runId = nextRunId++;
    const keptFetch: ToyFetch | null = inService
      ? null
      : { id: nextFetchId++, runId, kind: "kept", path: "/api/agent/conversation", aborted: false, settled: false };
    if (keptFetch) fetches.push(keptFetch);
    const agentFetch: ToyFetch = {
      id: nextFetchId++,
      runId,
      kind: "agent",
      path: fresh ? "/api/agent?fresh" : "/api/agent",
      aborted: false,
      settled: false,
    };
    fetches.push(agentFetch);
    const run: ToyRun = { id: runId, rootLoad, tries, fresh, wasHeard: heard, agentFetch, keptFetch, stage: "agent" };
    runsById.set(runId, run);
    if (rootLoad) pendingRoots.add(runId);
    st.active = run;
  };

  const pickPending = <T extends { settled: boolean }>(list: T[], pick: "oldest" | "newest"): T | undefined => {
    const open = list.filter((x) => !x.settled);
    return pick === "oldest" ? open[0] : open.at(-1);
  };

  for (const act of plan.actions) {
    switch (act.t) {
      case "load":
        startLoad(0, act.fresh, true);
        if (observe) observe("reach", act.fresh ? "load-fresh" : "load");
        break;
      case "resolve-agent": {
        const f = pickPending(
          fetches.filter((x) => x.kind === "agent"),
          act.pick
        );
        if (!f) break;
        f.settled = true;
        if (observe) observe("reach", `agent-${act.outcome}`);
        const owningRun = runsById.get(f.runId);
        if (!st.active || st.active.id !== f.runId || st.active.stage !== "agent") {
          if (owningRun && owningRun.stage === "agent") {
            owningRun.stage = "done";
            settleRoot(owningRun);
          }
          break;
        }
        const run = st.active;
        let enabled = true;
        let model: string | undefined;
        let reason: string | undefined;
        let again = false;
        let inlineLog: number | undefined;
        let svcName: string | undefined;
        if (act.outcome === "ok-log") {
          model = `m${f.id}`;
          inlineLog = f.id;
        } else if (act.outcome === "ok-nolog") {
          model = `m${f.id}`;
        } else if (act.outcome === "service") {
          svcName = `svc${f.id}`;
        } else if (act.outcome === "err-json") {
          enabled = false;
          reason = `denied ${f.id}`;
        } else if (act.outcome === "err-plain") {
          enabled = false;
          reason = "the server answered 500";
        } else if (act.outcome === "err-503") {
          enabled = false;
          reason = "the server answered 503";
          again = true;
        } else if (act.outcome === "net-err") {
          enabled = false;
          reason = "net";
          again = true;
        } else {
          enabled = false;
          reason = "aborted";
        }

        if (!enabled && again && down < MAX_LOAD_RETRIES) {
          abortFetch(run.keptFetch);
          run.stage = "done";
          st.active = null;
          const t: ToyTimer = { id: nextTimerId++, ms: 100 * (down + 1), fresh: run.fresh, cleared: false, fired: false };
          down++;
          timers.push(t);
          st.activeTimer = t;
          settleRoot(run);
          break;
        }
        down = 0;

        if (svcName) {
          abortFetch(run.keptFetch);
          inService = true;
          run.stage = "service";
          services.push({ id: nextServiceId++, runId: run.id, name: svcName, settled: false, abortedAtEnd: false });
          break;
        }

        if (inlineLog !== undefined) {
          abortFetch(run.keptFetch);
          finishState(run, { enabled, model, reason }, inlineLog);
          break;
        }

        if (!run.keptFetch) {
          finishState(run, { enabled, model, reason }, undefined);
          break;
        }
        if (run.keptFetch.settled) {
          finishState(run, { enabled, model, reason }, run.keptFetch.keptResult ?? undefined);
          break;
        }
        run.stage = "kept";
        run.pendingAgent = { enabled, model, reason };
        break;
      }
      case "resolve-kept": {
        const f = pickPending(
          fetches.filter((x) => x.kind === "kept"),
          act.pick
        );
        if (!f) break;
        f.settled = true;
        if (observe) observe("reach", `kept-${act.outcome}`);
        f.keptResult = act.outcome === "ok" ? f.id : null;
        const owningRun = runsById.get(f.runId);
        if (st.active && st.active.id === f.runId && st.active.stage === "kept" && st.active.pendingAgent) {
          finishState(st.active, st.active.pendingAgent, f.keptResult ?? undefined);
        } else if (owningRun && owningRun.stage === "kept") {
          owningRun.stage = "done";
          settleRoot(owningRun);
        }
        break;
      }
      case "resolve-service": {
        const s = pickPending(services, act.pick);
        if (!s) break;
        s.settled = true;
        if (observe) observe("reach", "service-done");
        const owningRun = runsById.get(s.runId);
        const stillCurrent = st.active !== null && st.active.id === s.runId;
        s.abortedAtEnd = !stillCurrent;
        if (stillCurrent) {
          st.active!.stage = "done";
          st.active = null;
        }
        if (owningRun) {
          owningRun.stage = "done";
          settleRoot(owningRun);
        }
        break;
      }
      case "heard":
        heard++;
        if (observe) observe("reach", "heard");
        break;
      case "supersede": {
        const prev = st.active;
        const pending = st.activeTimer;
        cancel();
        down = 0;
        if (observe) observe("reach", act.needsReload ? "supersede-reload" : "supersede-stop");
        if (act.needsReload && (prev || pending)) {
          const tries = prev ? prev.tries : 0;
          if (tries < MAX_HEARD_RETRIES) startLoad(tries + 1, prev ? prev.fresh : pending!.fresh);
        }
        break;
      }
      case "fire-timer": {
        const t = timers.find((x) => !x.cleared && !x.fired);
        if (!t) break;
        t.fired = true;
        if (observe) observe("reach", "timer-fired");
        if (st.activeTimer === t) st.activeTimer = null;
        startLoad(0, t.fresh);
        break;
      }
      case "dispose":
        cancel();
        if (observe) observe("reach", "dispose");
        break;
    }
  }

  const out: LoaderTrace = {
    fetches: fetches.map((f) => ({ id: f.id, path: f.path, aborted: f.aborted })),
    timers: timers.map((t) => ({ id: t.id, ms: t.ms, cleared: t.cleared, fired: t.fired })),
    services: services.map((s) => ({ id: s.id, name: s.name, abortedAtEnd: s.abortedAtEnd })),
    applied,
    settledLoads,
  };
  if (observe) observe("trace", out);
  return out;
}

defineOracle<LoaderHistory, LoaderHistory, LoaderTrace>({
  id: "client.agent.loader-interleaving",
  owns: ["client/agent/agent-sync.ts"],
  law: {
    id: "client.agent.loader-interleaving.law",
    statement:
      "Latest-wins over any interleaving: a newer load, supersede, or dispose aborts prior /api/agent and /api/agent/conversation fetches and clears retry timers so stale responses never overwrite newer state; transient retries preserve fresh up to MAX_LOAD_RETRIES and WS heard retries up to MAX_HEARD_RETRIES.",
    authority: "client/agent/agent-sync.ts",
  },
  arbitrary: Arbitrary.schema(LoaderHistorySchema),
  histories: {
    fixedSeeds: [101, 202],
    runs: 40,
    fixed: [
      {
        name: "concurrent-loads-out-of-order-and-supersede",
        enters: ["load", "load-fresh", "agent-ok-log", "agent-ok-nolog", "kept-ok", "supersede-stop", "supersede-reload", "dispose"],
        history: {
          respectAbort: false,
          actions: [
            { t: "load", fresh: false },
            { t: "load", fresh: true },
            { t: "resolve-agent", pick: "oldest", outcome: "ok-log" },
            { t: "resolve-agent", pick: "newest", outcome: "ok-nolog" },
            { t: "resolve-kept", pick: "newest", outcome: "ok" },
            { t: "load", fresh: false },
            { t: "supersede", needsReload: false },
            { t: "resolve-agent", pick: "oldest", outcome: "ok-log" },
            { t: "load", fresh: true },
            { t: "supersede", needsReload: true },
            { t: "resolve-agent", pick: "newest", outcome: "ok-log" },
            { t: "load", fresh: false },
            { t: "dispose" },
            { t: "resolve-agent", pick: "newest", outcome: "ok-log" },
          ],
        },
      },
      {
        name: "service-switching-and-heard-retry-cap",
        enters: [
          "agent-service",
          "service-done",
          "heard",
          "agent-ok-nolog",
          "kept-ok",
          "agent-err-json",
          "agent-err-plain",
          "agent-abort-err",
        ],
        history: {
          respectAbort: true,
          actions: [
            { t: "load", fresh: false },
            { t: "resolve-agent", pick: "oldest", outcome: "service" },
            // Interrupt service load with a newer load -> prior service signal must report abortedAtEnd=true.
            { t: "load", fresh: false },
            { t: "resolve-service", pick: "oldest" },
            // While inService=true, kept is skipped; resolve embedded error with JSON trailing dot and plain 500.
            { t: "resolve-agent", pick: "newest", outcome: "err-json" },
            { t: "load", fresh: false },
            { t: "resolve-agent", pick: "newest", outcome: "err-plain" },
            { t: "load", fresh: false },
            { t: "resolve-agent", pick: "newest", outcome: "abort-err" },
            // Heard increments across all MAX_HEARD_RETRIES retries, then stops retrying at tries == 5.
            { t: "load", fresh: true },
            ...Array.from({ length: MAX_HEARD_RETRIES + 1 }, () => [
              { t: "heard" as const },
              { t: "resolve-agent" as const, pick: "newest" as const, outcome: "ok-nolog" as const },
              { t: "resolve-kept" as const, pick: "newest" as const, outcome: "ok" as const },
            ]).flat(),
          ],
        },
      },
      {
        name: "transient-retries-exhausted-and-supersede-timer",
        enters: ["agent-err-503", "agent-net-err", "timer-fired", "kept-err-500", "kept-net-err", "supersede-reload"],
        history: {
          respectAbort: true,
          actions: [
            // Exhaust all MAX_LOAD_RETRIES (8) with 503 + net-err, then 9th fails to onState with kept 500.
            { t: "load", fresh: true },
            ...Array.from({ length: MAX_LOAD_RETRIES }, (_, i) => [
              {
                t: "resolve-agent" as const,
                pick: "newest" as const,
                outcome: (i % 2 == 0 ? "err-503" : "net-err") as "err-503" | "net-err",
              },
              { t: "fire-timer" as const },
            ]).flat(),
            { t: "resolve-agent", pick: "newest", outcome: "err-503" },
            { t: "resolve-kept", pick: "newest", outcome: "err-500" },
            // Supersede(true) while retry timer is pending immediately reloads keeping fresh=true; kept net-err yields undefined log.
            { t: "load", fresh: true },
            { t: "resolve-agent", pick: "newest", outcome: "err-503" },
            { t: "supersede", needsReload: true },
            { t: "resolve-agent", pick: "newest", outcome: "ok-nolog" },
            { t: "resolve-kept", pick: "newest", outcome: "net-err" },
            // Supersede(true) at tries == MAX_HEARD_RETRIES does not spin forever.
            { t: "load", fresh: false },
            ...Array.from({ length: MAX_HEARD_RETRIES + 1 }, () => ({ t: "supersede" as const, needsReload: true })),
            // Service completes cleanly when not interrupted; a subsequent supersede(true) must NOT reload.
            { t: "load", fresh: false },
            { t: "resolve-agent", pick: "newest", outcome: "service" },
            { t: "resolve-service", pick: "newest" },
            { t: "supersede", needsReload: true },
            // Check heard retry keeps the initial load() promise pending until the recursive retry resolves.
            { t: "load", fresh: false },
            { t: "heard" },
            { t: "resolve-agent", pick: "newest", outcome: "ok-log" },
          ],
        },
      },
    ],
  },
  states: [
    "load",
    "load-fresh",
    "agent-ok-log",
    "agent-ok-nolog",
    "agent-service",
    "agent-err-json",
    "agent-err-plain",
    "agent-err-503",
    "agent-net-err",
    "agent-abort-err",
    "kept-ok",
    "kept-err-500",
    "kept-net-err",
    "service-done",
    "heard",
    "supersede-stop",
    "supersede-reload",
    "timer-fired",
    "dispose",
  ],
  model: (p) => runToyLoader(p),
  targets: [
    { name: "real", kind: "real", drive: async (p, obs) => void (await runRealLoader(p, obs)) },
    { name: "toy", kind: "toy", drive: (p, obs) => void runToyLoader(p, obs) },
  ],
  differential: { against: ["real", "toy"], project: (t) => obsOf(t, "trace") },
  check: (_plan, trace, expected) => {
    const actual = obsOf(trace, "trace") as LoaderTrace;
    return (
      differs("client.agent.loader-interleaving.law", "trace", actual, expected, "agent loader trace diverged from latest-wins model") ??
      pass
    );
  },
  calibrations: [
    {
      name: "catches-stale-apply-after-supersede",
      law: "client.agent.loader-interleaving.law",
      history: "concurrent-loads-out-of-order-and-supersede",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "trace"
            ? {
                ...o,
                value: { ...(o.value as LoaderTrace), applied: [...(o.value as LoaderTrace).applied, { enabled: true, model: "stale" }] },
              }
            : o
        ),
    },
    {
      name: "catches-unaborted-superseded-fetch",
      law: "client.agent.loader-interleaving.law",
      history: "concurrent-loads-out-of-order-and-supersede",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "trace"
            ? {
                ...o,
                value: {
                  ...(o.value as LoaderTrace),
                  fetches: (o.value as LoaderTrace).fetches.map((f, i) => (i === 0 ? { ...f, aborted: false } : f)),
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 2: Single-draw bounded retry (`retryPost`)
// ===========================================================================

const AttemptOutcomeSchema = Schema.Literals(["ok", "400", "500", "502", "503", "504", "net", "timeout", "abort"]);
const RetryHistorySchema = Schema.Struct({
  deadlineMs: Schema.Literals([1_000, 10_000, POST_RETRY_MS]),
  attempts: Schema.Array(
    Schema.Struct({
      costMs: Schema.Literals([0, 500, 3_000, 10_000, 36_000]),
      outcome: AttemptOutcomeSchema,
      drawMs: Schema.Literals([375, 1_500, 7_500, 12_500]),
    })
  ).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
});
type RetryHistory = typeof RetryHistorySchema.Type;

interface RetryTrace {
  readonly result: string;
  readonly attempts: number;
  readonly delayCalls: readonly number[];
  readonly sleeps: readonly number[];
  readonly elapsed: number;
  readonly overran: boolean;
}

async function runRealRetry(plan: RetryHistory, observe?: (cp: string, v: unknown) => void): Promise<RetryTrace> {
  let clock = 50_000;
  const start = clock;
  const sleeps: number[] = [];
  const delayCalls: number[] = [];
  let idx = 0;

  const res = await retryPost(
    async () => {
      const a = plan.attempts[Math.min(idx++, plan.attempts.length - 1)];
      clock += a.costMs;
      if (observe) observe("reach", a.outcome);
      if (a.outcome === "ok") return new Response("ok", { status: 200 });
      if (a.outcome === "400") return new Response("bad", { status: 400 });
      if (a.outcome === "500") return new Response("err", { status: 500 });
      if (a.outcome === "502" || a.outcome === "503" || a.outcome === "504") return new Response("gw", { status: Number(a.outcome) });
      if (a.outcome === "net") throw new TypeError("down");
      if (a.outcome === "timeout") throw Object.assign(new Error("to"), { name: "TimeoutError" });
      throw Object.assign(new Error("ab"), { name: "AbortError" });
    },
    {
      deadlineMs: plan.deadlineMs,
      now: () => clock,
      wait: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      delay: (i) => {
        delayCalls.push(i);
        const a = plan.attempts[Math.min(i, plan.attempts.length - 1)];
        return a.drawMs;
      },
    }
  );

  const result = res instanceof Response ? `http:${res.status}` : `err:${res.name}`;
  const elapsed = clock - start;
  const sleptPast = sleeps.length > 0 && elapsed > plan.deadlineMs;
  const out: RetryTrace = { result, attempts: idx, delayCalls, sleeps, elapsed, overran: sleptPast && idx === sleeps.length };
  if (observe) observe("trace", out);
  return out;
}

function runToyRetry(plan: RetryHistory, observe?: (cp: string, v: unknown) => void): RetryTrace {
  let clock = 50_000;
  const start = clock;
  const until = start + plan.deadlineMs;
  const sleeps: number[] = [];
  const delayCalls: number[] = [];
  let result = "err:Error";
  let idx = 0;
  for (let i = 0; ; i++) {
    const a = plan.attempts[Math.min(idx++, plan.attempts.length - 1)];
    clock += a.costMs;
    if (observe) observe("reach", a.outcome);
    const isTransient = a.outcome === "502" || a.outcome === "503" || a.outcome === "504" || a.outcome === "net";
    result =
      a.outcome === "ok"
        ? "http:200"
        : a.outcome === "400" || a.outcome === "500" || a.outcome === "502" || a.outcome === "503" || a.outcome === "504"
          ? `http:${a.outcome}`
          : a.outcome === "net"
            ? "err:TypeError"
            : a.outcome === "timeout"
              ? "err:TimeoutError"
              : "err:AbortError";
    if (!isTransient) break;
    delayCalls.push(i);
    const d = plan.attempts[Math.min(i, plan.attempts.length - 1)].drawMs;
    if (clock + d > until) break;
    sleeps.push(d);
    clock += d;
  }
  const elapsed = clock - start;
  const out: RetryTrace = { result, attempts: idx, delayCalls, sleeps, elapsed, overran: false };
  if (observe) observe("trace", out);
  return out;
}

defineOracle<RetryHistory, RetryHistory, RetryTrace>({
  id: "client.agent.retry-post",
  owns: ["client/agent/agent-sync.ts"],
  law: {
    id: "client.agent.retry-post.law",
    statement:
      "retryPost draws backoff exactly once per failed transient attempt, never sleeps past deadlineMs, and stops immediately on ok, non-transient HTTP errors, TimeoutError, or AbortError.",
    authority: "client/agent/agent-sync.ts",
  },
  arbitrary: Arbitrary.schema(RetryHistorySchema),
  histories: {
    fixedSeeds: [303, 404],
    runs: 40,
    fixed: [
      {
        name: "single-draw-deadline-and-all-outcomes",
        enters: ["503", "502"],
        history: {
          deadlineMs: POST_RETRY_MS,
          attempts: [
            { costMs: 36_000, outcome: "503", drawMs: 7_500 },
            { costMs: 0, outcome: "502", drawMs: 12_500 },
          ],
        },
      },
      {
        name: "stops-on-non-transient-and-errors",
        enters: ["502", "504", "net", "timeout"],
        history: {
          deadlineMs: 10_000,
          attempts: [
            { costMs: 0, outcome: "502", drawMs: 1_500 },
            { costMs: 0, outcome: "504", drawMs: 1_500 },
            { costMs: 0, outcome: "net", drawMs: 1_500 },
            { costMs: 0, outcome: "timeout", drawMs: 1_500 },
          ],
        },
      },
      {
        name: "stops-on-400",
        enters: ["400"],
        history: { deadlineMs: 1_000, attempts: [{ costMs: 0, outcome: "400", drawMs: 375 }] },
      },
      {
        name: "stops-on-500",
        enters: ["500"],
        history: { deadlineMs: 1_000, attempts: [{ costMs: 0, outcome: "500", drawMs: 375 }] },
      },
      {
        name: "stops-on-abort",
        enters: ["abort"],
        history: { deadlineMs: 1_000, attempts: [{ costMs: 0, outcome: "abort", drawMs: 375 }] },
      },
      {
        name: "succeeds-immediately",
        enters: ["ok"],
        history: { deadlineMs: 1_000, attempts: [{ costMs: 0, outcome: "ok", drawMs: 375 }] },
      },
    ],
  },
  states: ["ok", "400", "500", "502", "503", "504", "net", "timeout", "abort"],
  model: (p) => runToyRetry(p),
  targets: [
    { name: "real", kind: "real", drive: async (p, obs) => void (await runRealRetry(p, obs)) },
    { name: "toy", kind: "toy", drive: (p, obs) => void runToyRetry(p, obs) },
  ],
  differential: { against: ["real", "toy"], project: (t) => obsOf(t, "trace") },
  check: (_plan, trace, expected) => {
    const actual = obsOf(trace, "trace") as RetryTrace;
    if (actual.delayCalls.length > actual.attempts) {
      return violation("client.agent.retry-post.law", "delayCalls", "drew backoff more than once per attempt", { actual, expected });
    }
    return differs("client.agent.retry-post.law", "trace", actual, expected, "retryPost trace diverged from model") ?? pass;
  },
  calibrations: [
    {
      name: "catches-double-backoff-draw",
      law: "client.agent.retry-post.law",
      history: "single-draw-deadline-and-all-outcomes",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "trace" ? { ...o, value: { ...(o.value as RetryTrace), delayCalls: [0, 0, 1] } } : o)),
    },
  ],
  determinism: true,
});
