// The Client oracle's laws for two shared helpers of the app: what an address and a request's headers say of where a
// caller is (shared/http.ts), and the engine of the row-driven state machines (shared/machine.ts). (They were among
// the laws of the shared pure logic, with the Edits oracle.)

import { Arbitrary, Schema } from "effect";
import { callerAddress, isLocal, overHttps } from "../../../shared/http.ts";
import { fits, machine, type Rows } from "../../../shared/machine.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ============================================================================
// Oracle 2: Shared HTTP Helpers (`shared/http.ts`)
// ============================================================================

const HttpCaseSchema = Schema.Struct({
  scheme: Schema.Literals(["http", "https", "ftp"]),
  host: Schema.Literals(["localhost", "doc.localhost", "127.0.0.1", "[::1]", "notlocalhost", "localhost.example.com", "example.com"]),
  cloudflare: Schema.Boolean,
  cfIp: Schema.Literals(["", "203.0.113.5"]),
  xff: Schema.Literals(["", "198.51.100.1", "198.51.100.1, 198.51.100.2 ", "198.51.100.1,   "]),
});
type HttpCase = typeof HttpCaseSchema.Type;

function modelIsLocal(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "[::1]";
}

defineOracle({
  id: "shared.http-edge",
  owns: ["shared/http.ts"],
  law: {
    id: "SHARED.HTTP_LOCAL_HTTPS_AND_CALLER",
    statement:
      "isLocal recognizes localhost, *.localhost, 127.0.0.1, and [::1] only; overHttps upgrades non-local http:// URLs to https:// and returns null otherwise; callerAddress reads cf-connecting-ip only where Cloudflare is the server's front (a caller writes it elsewhere), and there nothing else; elsewhere the trimmed last entry of x-forwarded-for.",
    authority: "shared/http.ts",
  },
  arbitrary: Arbitrary.schema(HttpCaseSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    fixed: [
      {
        name: "remote-http-and-xff-tail",
        enters: ["remote-upgrade", "xff-last"],
        history: { scheme: "http", host: "example.com", cloudflare: false, cfIp: "", xff: "198.51.100.1, 198.51.100.2 " },
      },
      {
        name: "local-cf-ip",
        enters: ["local", "cf-ip"],
        history: { scheme: "http", host: "doc.localhost", cloudflare: true, cfIp: "203.0.113.5", xff: "198.51.100.1" },
      },
      {
        name: "https-no-ip",
        enters: ["no-ip"],
        history: { scheme: "https", host: "example.com", cloudflare: false, cfIp: "", xff: "" },
      },
      {
        name: "a-callers-own-cf-ip-behind-another-front",
        enters: ["cf-ip-not-read", "xff-last"],
        history: { scheme: "https", host: "example.com", cloudflare: false, cfIp: "203.0.113.5", xff: "198.51.100.1" },
      },
      {
        name: "cloudflare-reads-no-xff",
        enters: ["xff-not-read", "no-ip"],
        history: { scheme: "https", host: "example.com", cloudflare: true, cfIp: "", xff: "198.51.100.1" },
      },
    ],
  },
  states: ["local", "remote-upgrade", "cf-ip", "xff-last", "no-ip", "cf-ip-not-read", "xff-not-read"],
  reached(c: HttpCase) {
    const r = new Set<string>();
    if (modelIsLocal(c.host)) r.add("local");
    if (c.scheme === "http" && !modelIsLocal(c.host)) r.add("remote-upgrade");
    const last = c.xff.split(",").at(-1)?.trim();
    if (c.cloudflare ? c.cfIp : last) r.add(c.cloudflare ? "cf-ip" : "xff-last");
    else r.add("no-ip");
    if (!c.cloudflare && c.cfIp) r.add("cf-ip-not-read");
    if (c.cloudflare && last) r.add("xff-not-read");
    return r;
  },
  model(c: HttpCase) {
    const local = modelIsLocal(c.host);
    return {
      local,
      https: c.scheme === "http" && !local ? `https://${c.host}/p?a=1#h` : null,
      caller: (c.cloudflare ? c.cfIp : c.xff.split(",").at(-1)?.trim()) || null,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(c: HttpCase, observe) {
        const addr = `${c.scheme}://${c.host}/p?a=1#h`;
        const headers = new Headers();
        if (c.cfIp) headers.set("cf-connecting-ip", c.cfIp);
        if (c.xff) headers.set("x-forwarded-for", c.xff);
        observe("http", {
          local: isLocal(new URL(addr)),
          https: overHttps(addr),
          caller: callerAddress(headers, c.cloudflare),
        });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.HTTP_LOCAL_HTTPS_AND_CALLER", "http", obsOf(trace, "http"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-first-xff-hop-instead-of-last",
      law: "SHARED.HTTP_LOCAL_HTTPS_AND_CALLER",
      history: "remote-http-and-xff-tail",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "http" ? { ...o, value: { ...(o.value as Record<string, unknown>), caller: "198.51.100.1" } } : o
        );
      },
    },
    {
      name: "rejects-a-callers-own-cf-ip-behind-another-front",
      law: "SHARED.HTTP_LOCAL_HTTPS_AND_CALLER",
      history: "a-callers-own-cf-ip-behind-another-front",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "http" ? { ...o, value: { ...(o.value as Record<string, unknown>), caller: "203.0.113.5" } } : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 4: Row-Driven State Machine Engine (`shared/machine.ts`)
// ============================================================================

type ToyState = { readonly at: "idle" } | { readonly at: "running"; readonly n: number } | { readonly at: "done" };
type ToyEvent =
  | { readonly on: "start"; readonly force: boolean }
  | { readonly on: "bump"; readonly delta: number }
  | { readonly on: "stop" }
  | { readonly on: "reset" };
type ToyEffect = "log" | "notify" | { readonly do: "emit"; readonly v: number };

const TOY_ROWS = [
  { id: "idle.start.force", at: "idle", on: { on: "start", force: true }, to: "done", do: ["log", "notify"] },
  { id: "idle.start", at: "idle", on: "start", to: "running", do: ["emit"] },
  { id: "running.bump.high", at: "running", on: "bump", when: "sum >= 5", to: "done", do: ["notify"] },
  { id: "running.bump", at: "running", on: "bump", to: "running", do: ["emit"] },
  { id: "any.stop.stay", at: ["idle", "done"], on: "stop" },
  { id: "running.stop", at: "running", on: "stop", to: "idle", do: ["log"] },
  { id: "done.reset", at: "done", on: "reset", to: "idle" },
] as const satisfies Rows<ToyState, ToyEvent, ToyEffect>;

const runToyMachine = machine<ToyState, ToyEvent, ToyEffect>()(TOY_ROWS, {
  "idle.start": {
    go: () => [{ at: "running", n: 1 }, [{ do: "emit", v: 1 }]],
  },
  "running.bump.high": {
    when: (s, e) => s.n + e.delta >= 5,
  },
  "running.bump": {
    go: (s, e) => [{ at: "running", n: s.n + e.delta }, [{ do: "emit", v: s.n + e.delta }]],
  },
});

function modelToyStep(s: ToyState, e: ToyEvent): readonly [ToyState, readonly ToyEffect[]] {
  if (s.at === "idle" && e.on === "start") {
    if (e.force) return [{ at: "done" }, ["log", "notify"]];
    return [{ at: "running", n: 1 }, [{ do: "emit", v: 1 }]];
  }
  if (s.at === "running" && e.on === "bump") {
    if (s.n + e.delta >= 5) return [{ at: "done" }, ["notify"]];
    return [{ at: "running", n: s.n + e.delta }, [{ do: "emit", v: s.n + e.delta }]];
  }
  if ((s.at === "idle" || s.at === "done") && e.on === "stop") return [s, []];
  if (s.at === "running" && e.on === "stop") return [{ at: "idle" }, ["log"]];
  if (s.at === "done" && e.on === "reset") return [{ at: "idle" }, []];
  return [s, []];
}

const ToyEventSchema = Schema.Union([
  Schema.Struct({ on: Schema.Literal("start"), force: Schema.Boolean }),
  Schema.Struct({ on: Schema.Literal("bump"), delta: Schema.Literals([1, 2, 4]) }),
  Schema.Struct({ on: Schema.Literal("stop") }),
  Schema.Struct({ on: Schema.Literal("reset") }),
]);

const ToyHistorySchema = Schema.Struct({
  events: Schema.Array(ToyEventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
});
type ToyHistory = typeof ToyHistorySchema.Type;

defineOracle({
  id: "shared.machine-engine",
  owns: ["shared/machine.ts"],
  law: {
    id: "SHARED.MACHINE_FITS_AND_ROW_STEP",
    statement:
      "fits matches undefined universally, arrays disjunctively, objects conjunctively (handling nullish safely), and primitives strictly against value or value[name]; machine picks the first matching row whose when guard passes, executes go or plain transition/effects, and preserves state reference identity when staying or unmatched.",
    authority: "shared/machine.ts",
  },
  arbitrary: Arbitrary.schema(ToyHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "all-rows-and-unmatched",
        enters: ["plain-to", "go-handler", "when-pass", "stay-same-ref", "unmatched-same-ref"],
        history: {
          events: [
            { on: "reset" },
            { on: "stop" },
            { on: "start", force: false },
            { on: "bump", delta: 2 },
            { on: "bump", delta: 4 },
            { on: "stop" },
            { on: "reset" },
            { on: "start", force: true },
            { on: "reset" },
            { on: "start", force: false },
            { on: "stop" },
          ],
        },
      },
    ],
  },
  states: ["plain-to", "go-handler", "when-pass", "stay-same-ref", "unmatched-same-ref"],
  reached(plan: ToyHistory) {
    const r = new Set<string>();
    let s: ToyState = { at: "idle" };
    for (const e of plan.events) {
      const [next, fx] = modelToyStep(s, e);
      if (s.at === "idle" && e.on === "start" && e.force) r.add("plain-to");
      if (s.at === "idle" && e.on === "start" && !e.force) r.add("go-handler");
      if (s.at === "running" && e.on === "bump" && s.n + e.delta >= 5) r.add("when-pass");
      if ((s.at === "idle" || s.at === "done") && e.on === "stop") r.add("stay-same-ref");
      if (next === s && fx.length === 0 && !((s.at === "idle" || s.at === "done") && e.on === "stop")) r.add("unmatched-same-ref");
      s = next;
    }
    return r;
  },
  model(plan: ToyHistory) {
    let s: ToyState = { at: "idle" };
    const steps: Array<{ state: ToyState; effects: readonly ToyEffect[]; sameRefOk: boolean }> = [];
    for (const e of plan.events) {
      const [next, fx] = modelToyStep(s, e);
      steps.push({ state: next, effects: fx, sameRefOk: true });
      s = next;
    }
    return {
      fitsChecks: {
        undefAny: true,
        arrayMatch: true,
        arrayMiss: false,
        objMatch: true,
        objMiss: false,
        objOnNull: false,
        objUndefOnNull: true,
        nestedObj: true,
        primWithName: true,
        primWithNameNull: false,
        primWithNameBare: true,
        primNoName: true,
      },
      steps,
      sameAtStayRef: true,
      sameAtStayFx: ["log"] as readonly ToyEffect[],
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan: ToyHistory, observe) {
        const fitsChecks = {
          undefAny: fits(undefined, null, "at") && fits(undefined, { at: "x" }, "at"),
          arrayMatch: fits(["a", "b"], { at: "b" }, "at"),
          arrayMiss: fits(["a", "b"], { at: "c" }, "at"),
          objMatch: fits({ at: "running", n: [1, 2] }, { at: "running", n: 2 }),
          objMiss: fits({ at: "running", n: 3 }, { at: "running", n: 2 }),
          objOnNull: fits({ a: 1 }, null),
          objUndefOnNull: fits({ a: undefined }, null),
          nestedObj: fits({ a: { b: 2 } }, { a: { b: 2 } }) && !fits({ a: { b: 3 } }, { a: { b: 2 } }),
          primWithName: fits("idle", { at: "idle" }, "at") && !fits("idle", { at: "done" }, "at"),
          primWithNameNull: fits("idle", null, "at"),
          primWithNameBare: fits("idle", "idle", "at"),
          primNoName: fits(1, 1) && !fits(1, "1"),
        };

        let realState: ToyState = { at: "idle" };
        let modelState: ToyState = { at: "idle" };
        const steps: Array<{ state: ToyState; effects: readonly ToyEffect[]; sameRefOk: boolean }> = [];
        for (const e of plan.events) {
          const prevReal = realState;
          const [nr, fr] = runToyMachine(realState, e);
          const [nm] = modelToyStep(modelState, e);
          const expectSameRef = nm === modelState;
          steps.push({ state: nr, effects: fr, sameRefOk: expectSameRef ? nr === prevReal : true });
          realState = nr;
          modelState = nm;
        }

        const stayRows = [{ id: "stay", at: "idle", on: "stop", to: "idle", do: ["log"] }] as const satisfies Rows<
          ToyState,
          ToyEvent,
          ToyEffect
        >;
        const stayStep = machine<ToyState, ToyEvent, ToyEffect>()(stayRows, {});
        const idleObj: ToyState = { at: "idle" };
        const [stayNext, stayFx] = stayStep(idleObj, { on: "stop" });

        observe("machine", {
          fitsChecks,
          steps,
          sameAtStayRef: stayNext === idleObj,
          sameAtStayFx: stayFx,
        });
      },
    },
  ],
  check(_p, trace, expected) {
    return differs("SHARED.MACHINE_FITS_AND_ROW_STEP", "machine", obsOf(trace, "machine"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-broken-stay-identity",
      law: "SHARED.MACHINE_FITS_AND_ROW_STEP",
      history: "all-rows-and-unmatched",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "machine" ? { ...o, value: { ...(o.value as Record<string, unknown>), sameAtStayRef: false } } : o
        );
      },
    },
  ],
  determinism: true,
});
