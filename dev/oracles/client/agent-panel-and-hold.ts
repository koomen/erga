// Oracles for client/common/agent-panel.ts and client/shell/problem-hold.ts:
//   1. `client.agent-panel.state-machines`: differential real-vs-toy law for panelStep, shouldAutoFocusAgent,
//      blockedStep, isLocalChoiceId, threadEventStep, pickerStep, connectionStep, draftStep, draftScope, endedThreads.
//   2. `client.agent-panel.storage`: storage/DOM law for pageDoc, panelOpen, panelVisit, restorePanel, savePanel
//      (including quota-exceeded fallback removing stale DRAWN), draftThreads, and forgetDrafts.
//   3. `client.shell.problem-hold`: virtual-clock protocol law for mountProblemHold (immediate notify, seedRecent
//      age filtering, externalEdit clean cancel vs broken re-hold, clear, and __ergaTimescale scaling).
// Imported by dev/oracles/client/client-machines.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import {
  type BlockedEvent,
  type BlockedState,
  blockedStep,
  CLOSED_PICKER,
  type ConnectionEvent,
  type ConnectionState,
  connectionStep,
  type DraftEvent,
  type DraftState,
  type Drawn,
  draftScope,
  draftStep,
  draftThreads,
  endedThreads,
  forgetDrafts,
  IDLE_BLOCKED,
  IDLE_CONNECTION,
  isLocalChoiceId,
  type PanelEvent,
  type PanelPhase,
  pageDoc,
  panelOpen,
  panelStep,
  panelVisit,
  type PickerEvent,
  type PickerState,
  pickerStep,
  restorePanel,
  savePanel,
  shouldAutoFocusAgent,
  type ThreadEvent,
  threadEventStep,
} from "../../../client/common/agent-panel.ts";
import { mountProblemHold } from "../../../client/shell/problem-hold.ts";
import type { Raise } from "../../../shared/browser/alerts.ts";
import { DEFAULT_HOLD_MS } from "../../../shared/problem-hold.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";

const BASE_NOW = 1_780_000_000_000;

function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

function makeStubGlobals(keys: readonly string[]) {
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  return {
    set: (k: string, value: unknown) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true }),
    restore: () => {
      for (const k of keys) {
        const desc = saved[k];
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}

function makeStorage(opts: { initial?: Record<string, string>; throwOnSet?: boolean; throwAll?: boolean } = {}) {
  const data: Record<string, string> = { ...(opts.initial ?? {}) };
  let throwOnSet = !!opts.throwOnSet;
  let throwAll = !!opts.throwAll;
  const target: Record<string, unknown> = {
    data,
    setThrowOnSet(v: boolean) {
      throwOnSet = v;
    },
    setThrowAll(v: boolean) {
      throwAll = v;
    },
    getItem(k: string) {
      if (throwAll) throw new Error("blocked");
      return Object.hasOwn(data, k) ? data[k]! : null;
    },
    setItem(k: string, v: string) {
      if (throwAll || throwOnSet) throw new Error("quota");
      data[k] = String(v);
    },
    removeItem(k: string) {
      if (throwAll) throw new Error("blocked");
      delete data[k];
    },
  };
  return new Proxy(target, {
    ownKeys: () => {
      if (throwAll) throw new Error("blocked");
      return Object.keys(data);
    },
    getOwnPropertyDescriptor: (_, prop) =>
      typeof prop == "string" && Object.hasOwn(data, prop) ? { enumerable: true, configurable: true, value: data[prop] } : undefined,
    get: (t, prop) => (prop in t ? t[prop as string] : typeof prop == "string" ? data[prop] : undefined),
  }) as unknown as Storage & { data: Record<string, string>; setThrowOnSet(v: boolean): void; setThrowAll(v: boolean): void };
}

function makeClock() {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origDateNow = Date.now;
  let now = BASE_NOW;
  let seq = 0;
  const tasks = new Map<number, { due: number; fn: () => void }>();

  Object.defineProperty(globalThis, "setTimeout", {
    value: ((fn: () => void, ms = 0) => {
      const id = ++seq;
      tasks.set(id, { due: now + Math.max(0, Number(ms) || 0), fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    value: ((id: ReturnType<typeof setTimeout>) => {
      tasks.delete(id as unknown as number);
    }) as typeof clearTimeout,
    configurable: true,
    writable: true,
  });
  Date.now = () => now;

  return {
    now: () => now,
    activeCount: () => tasks.size,
    advance: (ms: number) => {
      const target = now + ms;
      for (let fired = 0; ; fired++) {
        if (fired > 500) throw new Error("virtual clock loop");
        let nextId = -1;
        let nextDue = Infinity;
        for (const [id, t] of tasks) {
          if (t.due <= target && (t.due < nextDue || (t.due == nextDue && id < nextId))) {
            nextDue = t.due;
            nextId = id;
          }
        }
        if (nextId < 0) break;
        const entry = tasks.get(nextId)!;
        tasks.delete(nextId);
        now = entry.due;
        entry.fn();
      }
      now = target;
    },
    restore: () => {
      Date.now = origDateNow;
      Object.defineProperty(globalThis, "setTimeout", { value: origSetTimeout, configurable: true, writable: true });
      Object.defineProperty(globalThis, "clearTimeout", { value: origClearTimeout, configurable: true, writable: true });
    },
  };
}

// ============================================================================
// Law 1: client/common/agent-panel.ts pure state machines (real <-> toy)
// ============================================================================

const DrawnFixture: Drawn = {
  person: "ada",
  doc: "d1",
  log: "<p>hi</p>",
  times: "40px",
  model: "m1",
  thread: "t1",
  top: 12,
  bottom: true,
};

const PanelEvSchema = Schema.Union([Schema.Struct({ t: Schema.Literal("loaded") }), Schema.Struct({ t: Schema.Literal("leave") })]);
const BlockedEvSchema = Schema.Struct({
  asking: Schema.Array(Schema.Literals(["c1", "c2"])).check(Schema.isMaxLength(2)),
  open: Schema.Boolean,
});
const ThreadEvSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("sync"), thread: Schema.Literals(["t1", "t2"]) }),
  Schema.Struct({ t: Schema.Literal("agent"), thread: Schema.Literals(["", "t1", "t2"]) }),
  Schema.Struct({ t: Schema.Literal("log"), thread: Schema.Literals(["", "t1", "t2"]) }),
]);
const PickerEvSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("toggle") }),
  Schema.Struct({ t: Schema.Literal("close") }),
  Schema.Struct({ t: Schema.Literal("pick"), id: Schema.Literals(["a1", "a2"]), current: Schema.Literals(["none", "a1", "a2"]) }),
  Schema.Struct({ t: Schema.Literal("disconnect"), id: Schema.Literals(["a1", "a2"]), working: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("connect") }),
]);
const ConnEvSchema = Schema.Union([
  Schema.Struct({
    t: Schema.Literal("sync"),
    choice: Schema.Literals(["none", "embedded", "local:", "local:a1", "local:a2"]),
    label: Schema.Literals(["", "Claude", "Codex"]),
    disconnected: Schema.Boolean,
  }),
  Schema.Struct({ t: Schema.Literal("dismiss") }),
  Schema.Struct({ t: Schema.Literal("remind") }),
  Schema.Struct({ t: Schema.Literal("reconnected-timeout") }),
]);
const DraftEvSchema = Schema.Union([
  Schema.Struct({
    t: Schema.Literal("session"),
    key: Schema.Literals(["k1", "k2"]),
    box: Schema.Literals(["", "hello", "draft"]),
    kept: Schema.Literals(["null", "", "draft"]),
  }),
  Schema.Struct({ t: Schema.Literal("typed"), text: Schema.Literals(["", "hi"]) }),
  Schema.Struct({ t: Schema.Literal("kept"), key: Schema.Literals(["k1", "k2"]), text: Schema.Literals(["null", "sync"]) }),
  Schema.Struct({ t: Schema.Literal("ended"), key: Schema.Literals(["k1", "k2"]) }),
]);

const MachinesHistorySchema = Schema.Struct({
  panelOps: Schema.Array(PanelEvSchema).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
  blockedOps: Schema.Array(BlockedEvSchema).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  threadOps: Schema.Array(ThreadEvSchema).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  pickerOps: Schema.Array(PickerEvSchema).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  connOps: Schema.Array(ConnEvSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  draftOps: Schema.Array(DraftEvSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});
type MachinesHistory = typeof MachinesHistorySchema.Type;

function runMachines(h: MachinesHistory, mode: "real" | "toy") {
  const isLocal = (c: string | null | undefined) =>
    mode == "real" ? isLocalChoiceId(c) : typeof c == "string" && c.startsWith("local:") && c.length > 6;

  // 1. panelStep
  let pState: PanelPhase = "as-left";
  const panelTrace = h.panelOps.map((op) => {
    const ev: PanelEvent = op.t == "loaded" ? { t: "loaded" } : { t: "leave", drawn: DrawnFixture };
    const r =
      mode == "real"
        ? panelStep(pState, ev)
        : ev.t == "loaded"
          ? { state: "loaded" as const, save: null }
          : { state: pState, save: pState == "loaded" ? ev.drawn : null };
    pState = r.state;
    return [r.state, !!r.save];
  });

  // 2. shouldAutoFocusAgent + isLocalChoiceId + draftScope + endedThreads
  const autoFocus = (["fab", "key", "blocked", "program"] as const).flatMap((trig) =>
    [false, true].map((coarse) => (mode == "real" ? shouldAutoFocusAgent(trig, coarse) : !(coarse && trig == "fab")))
  );
  const localChecks = [null, undefined, "", "embedded", "local:", "local:a"].map(isLocal);
  const scopes =
    mode == "real" ? [draftScope(null, "ada"), draftScope("d1", "ada")] : ["erga:agent-draft::ada:", "erga:agent-draft:d1:ada:"];
  const ended =
    mode == "real"
      ? endedThreads(["embedded", "local:a1:t1", "local:a1:t2", "local:a1x:t1", "local:a2:t1", "local:gone:t1"], "local:a1:t1", [
          "local:a1",
          "local:a1x",
          "local:a2",
        ])
      : ["local:a1:t2", "local:gone:t1"];

  // 3. blockedStep
  let bState: BlockedState = mode == "real" ? IDLE_BLOCKED : { at: "idle" };
  const blockedTrace = h.blockedOps.map((op) => {
    const ev: BlockedEvent = { t: "sync", asking: op.asking, open: op.open };
    let r: { state: BlockedState; expand: boolean };
    if (mode == "real") {
      r = blockedStep(bState, ev);
    } else if (!ev.asking.length) {
      r = { state: { at: "idle" }, expand: false };
    } else {
      const prev = bState.at == "blocked" ? bState.seen : [];
      const fresh = ev.asking.some((id) => !prev.includes(id));
      r = { state: { at: "blocked", seen: [...ev.asking] }, expand: fresh && !ev.open };
    }
    bState = r.state;
    return r;
  });

  // 4. threadEventStep
  let tCur: string | null = null;
  const threadTrace = h.threadOps.map((op) => {
    const ev: ThreadEvent = op.t == "sync" ? { t: "sync", thread: op.thread } : { t: op.t, ...(op.thread ? { thread: op.thread } : {}) };
    let r: ReturnType<typeof threadEventStep>;
    if (mode == "real") {
      r = threadEventStep(tCur, ev);
    } else if (ev.t == "sync") {
      r = { thread: ev.thread, effect: { action: "swap", switched: tCur != null && tCur != ev.thread } };
    } else if (ev.thread && tCur && ev.thread != tCur) {
      r = { thread: tCur, effect: { action: "resync" } };
    } else {
      r = { thread: ev.thread ?? tCur, effect: { action: "apply" } };
    }
    tCur = r.thread;
    return r;
  });

  // 5. pickerStep
  let pkState: PickerState = mode == "real" ? CLOSED_PICKER : { open: false, sure: null };
  const pickerTrace = h.pickerOps.map((op) => {
    const ev: PickerEvent = op.t == "pick" ? { t: "pick", id: op.id, current: op.current == "none" ? null : op.current } : op;
    let r: ReturnType<typeof pickerStep>;
    if (mode == "real") {
      r = pickerStep(pkState, ev);
    } else if (ev.t == "toggle") {
      r = { state: { open: !pkState.open, sure: null }, effect: null };
    } else if (ev.t == "close") {
      r = { state: { open: false, sure: null }, effect: null };
    } else if (ev.t == "pick") {
      r = { state: { open: false, sure: null }, effect: ev.id == ev.current ? null : { t: "pick", id: ev.id } };
    } else if (ev.t == "disconnect") {
      r =
        ev.working && pkState.sure != ev.id
          ? { state: { open: true, sure: ev.id }, effect: null }
          : { state: { open: false, sure: null }, effect: { t: "disconnect", id: ev.id } };
    } else {
      r = { state: { open: false, sure: null }, effect: { t: "connect" } };
    }
    pkState = r.state;
    return r;
  });

  // 6. connectionStep
  let cState: ConnectionState = mode == "real" ? IDLE_CONNECTION : { at: "none" };
  const connTrace = h.connOps.map((op) => {
    const ev: ConnectionEvent =
      op.t == "sync"
        ? { t: "sync", choice: op.choice == "none" ? null : op.choice, label: op.label || null, disconnected: op.disconnected }
        : op;
    let r: ReturnType<typeof connectionStep>;
    if (mode == "real") {
      r = connectionStep(cState, ev);
    } else if (ev.t == "dismiss") {
      if (cState.at == "disconnected") r = { state: { ...cState, dismissed: true }, effect: null };
      else if (cState.at == "reconnected")
        r = { state: { at: "connected", choice: cState.choice, label: cState.label }, effect: { t: "cancel-clear" } };
      else r = { state: cState, effect: null };
    } else if (ev.t == "remind") {
      r =
        cState.at == "disconnected" && cState.dismissed
          ? { state: { ...cState, dismissed: false }, effect: null }
          : { state: cState, effect: null };
    } else if (ev.t == "reconnected-timeout") {
      r =
        cState.at == "reconnected"
          ? { state: { at: "connected", choice: cState.choice, label: cState.label }, effect: null }
          : { state: cState, effect: null };
    } else if (!isLocal(ev.choice) || !ev.choice) {
      r = { state: { at: "none" }, effect: cState.at == "reconnected" ? { t: "cancel-clear" } : null };
    } else {
      const label = ev.label || "Local agent";
      if (ev.disconnected) {
        const dismissed = cState.at == "disconnected" && cState.choice == ev.choice ? cState.dismissed : false;
        r = {
          state: { at: "disconnected", choice: ev.choice, label, dismissed },
          effect: cState.at == "reconnected" ? { t: "cancel-clear" } : null,
        };
      } else if (cState.at == "disconnected" && cState.choice == ev.choice) {
        r = { state: { at: "reconnected", choice: ev.choice, label }, effect: { t: "schedule-clear" } };
      } else if (cState.at == "reconnected" && cState.choice == ev.choice) {
        r = { state: { at: "reconnected", choice: ev.choice, label }, effect: null };
      } else {
        r = { state: { at: "connected", choice: ev.choice, label }, effect: cState.at == "reconnected" ? { t: "cancel-clear" } : null };
      }
    }
    cState = r.state;
    return r;
  });

  // 7. draftStep
  let dState: DraftState = null;
  const draftTrace = h.draftOps.map((op) => {
    const ev: DraftEvent =
      op.t == "session"
        ? { t: "session", key: op.key, box: op.box, kept: op.kept == "null" ? null : op.kept }
        : op.t == "kept"
          ? { t: "kept", key: op.key, text: op.text == "null" ? null : op.text }
          : op;
    let r: ReturnType<typeof draftStep>;
    if (mode == "real") {
      r = draftStep(dState, ev);
    } else if (ev.t == "session") {
      if (ev.key == dState) r = { state: dState, effects: [] };
      else if (dState == null && ev.box) r = { state: ev.key, effects: [{ t: "keep", key: ev.key, text: ev.box }] };
      else r = { state: ev.key, effects: (ev.kept ?? "") == ev.box ? [] : [{ t: "show", text: ev.kept ?? "" }] };
    } else if (ev.t == "typed") {
      r = { state: dState, effects: dState ? [{ t: "keep", key: dState, text: ev.text || null }] : [] };
    } else if (ev.t == "kept") {
      r = { state: dState, effects: ev.key == dState ? [{ t: "show", text: ev.text ?? "" }] : [] };
    } else {
      r = {
        state: dState,
        effects: [{ t: "keep", key: ev.key, text: null }, ...(ev.key == dState ? [{ t: "show" as const, text: "" }] : [])],
      };
    }
    dState = r.state;
    return r;
  });

  return { panelTrace, autoFocus, localChecks, scopes, ended, blockedTrace, threadTrace, pickerTrace, connTrace, draftTrace };
}

defineOracle<MachinesHistory, MachinesHistory, ReturnType<typeof runMachines>>({
  id: "client.agent-panel.state-machines",
  owns: ["client/common/agent-panel.ts"],
  law: {
    id: "client.agent-panel.state-machines.law",
    statement:
      "All pure state machines in client/common/agent-panel.ts (panelStep, shouldAutoFocusAgent, blockedStep, isLocalChoiceId, threadEventStep, pickerStep, connectionStep, draftStep, draftScope, endedThreads) transition identically to the specification model across arbitrary event histories.",
    authority: "client/common/agent-panel.ts",
  },
  arbitrary: Arbitrary.schema(MachinesHistorySchema),
  histories: {
    fixedSeeds: [721, 722],
    runs: 35,
    random: true,
    fixed: [
      {
        name: "all-machines-edge-transitions",
        history: {
          panelOps: [{ t: "leave" }, { t: "loaded" }, { t: "leave" }],
          blockedOps: [
            { asking: [], open: false },
            { asking: ["c1"], open: false },
            { asking: ["c1"], open: false },
            { asking: ["c1", "c2"], open: true },
            { asking: [], open: true },
          ],
          threadOps: [
            { t: "agent", thread: "t1" },
            { t: "sync", thread: "t1" },
            { t: "log", thread: "t2" },
            { t: "sync", thread: "t2" },
            { t: "agent", thread: "" },
          ],
          pickerOps: [
            { t: "toggle" },
            { t: "disconnect", id: "a1", working: true },
            { t: "disconnect", id: "a2", working: true },
            { t: "disconnect", id: "a2", working: true },
            { t: "pick", id: "a1", current: "a1" },
            { t: "connect" },
          ],
          connOps: [
            { t: "sync", choice: "local:a1", label: "", disconnected: true },
            { t: "dismiss" },
            { t: "sync", choice: "local:a1", label: "Claude", disconnected: true },
            { t: "remind" },
            { t: "sync", choice: "local:a1", label: "Claude", disconnected: false },
            { t: "sync", choice: "local:a1", label: "Claude", disconnected: false },
            { t: "dismiss" },
            { t: "sync", choice: "embedded", label: "", disconnected: false },
          ],
          draftOps: [
            { t: "typed", text: "hi" },
            { t: "session", key: "k1", box: "hello", kept: "null" },
            { t: "session", key: "k1", box: "hello", kept: "draft" },
            { t: "typed", text: "" },
            { t: "session", key: "k2", box: "", kept: "draft" },
            { t: "kept", key: "k2", text: "sync" },
            { t: "ended", key: "k2" },
            { t: "ended", key: "k1" },
          ],
        },
      },
      {
        name: "reconnected-timeout-and-switch-cancels",
        history: {
          panelOps: [{ t: "loaded" }],
          blockedOps: [{ asking: ["c1"], open: true }],
          threadOps: [{ t: "sync", thread: "t1" }],
          pickerOps: [
            { t: "toggle" },
            { t: "close" },
            { t: "pick", id: "a2", current: "a1" },
            { t: "disconnect", id: "a1", working: false },
          ],
          connOps: [
            { t: "dismiss" },
            { t: "remind" },
            { t: "reconnected-timeout" },
            { t: "sync", choice: "local:a1", label: "Claude", disconnected: true },
            { t: "sync", choice: "local:a1", label: "Claude", disconnected: false },
            { t: "reconnected-timeout" },
            { t: "sync", choice: "local:a1", label: "Claude", disconnected: true },
            { t: "sync", choice: "local:a2", label: "Codex", disconnected: false },
          ],
          draftOps: [
            { t: "session", key: "k1", box: "", kept: "null" },
            { t: "kept", key: "k1", text: "null" },
            { t: "kept", key: "k2", text: "sync" },
            { t: "typed", text: "hi" },
          ],
        },
      },
      {
        name: "reconnected-cancel-clear-branches",
        history: {
          panelOps: [{ t: "loaded" }],
          blockedOps: [{ asking: [], open: false }],
          threadOps: [{ t: "sync", thread: "t1" }],
          pickerOps: [{ t: "close" }],
          connOps: [
            { t: "sync", choice: "local:a1", label: "Claude", disconnected: true },
            { t: "sync", choice: "local:a1", label: "Claude", disconnected: false },
            { t: "sync", choice: "embedded", label: "", disconnected: false },
            { t: "sync", choice: "local:a1", label: "Claude", disconnected: true },
            { t: "sync", choice: "local:a1", label: "Claude", disconnected: false },
            { t: "sync", choice: "local:a1", label: "Claude", disconnected: true },
            { t: "sync", choice: "local:a1", label: "Claude", disconnected: false },
            { t: "sync", choice: "local:a2", label: "Codex", disconnected: false },
          ],
          draftOps: [{ t: "typed", text: "" }],
        },
      },
    ],
  },
  model: (h) => runMachines(h, "toy"),
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => obs("out", runMachines(h, "real")) },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", runMachines(h, "toy")) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value;
    if (!actual) return violation("client.agent-panel.state-machines.law", "out", "missing out");
    return differs("client.agent-panel.state-machines.law", "out", actual, expected, "agent-panel state machine diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-ended-threads-dropping-active-thread",
      law: "client.agent-panel.state-machines.law",
      difference: /diverged/,
      history: "all-machines-edge-transitions",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "out" ? { ...o, value: { ...(o.value as ReturnType<typeof runMachines>), ended: ["local:a1:t1"] } } : o
        ),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: client/common/agent-panel.ts storage & DOM helpers
// ============================================================================

function runPanelStorageScenario(): string[] {
  const bad: string[] = [];
  const globals = makeStubGlobals(["localStorage", "sessionStorage", "document"]);
  const ls = makeStorage();
  const ss = makeStorage();
  let metaContent: string | null = "doc-1";

  globals.set("localStorage", ls);
  globals.set("sessionStorage", ss);
  globals.set("document", {
    querySelector: (sel: string) => (sel == 'meta[name="erga-doc"]' && metaContent != null ? { content: metaContent } : null),
  });

  try {
    checkEq(bad, "pageDoc-present", pageDoc(), "doc-1");
    metaContent = null;
    checkEq(bad, "pageDoc-null", pageDoc(), null);

    // Defaults: open unless closed
    checkEq(bad, "default-open-non-doc", panelOpen(null), true);
    checkEq(bad, "default-open-doc", panelOpen("d1"), true);

    // Non-doc setting persists in erga:settings:v1 without clobbering sibling keys
    ls.setItem("erga:settings:v1", JSON.stringify({ theme: "dark" }));
    savePanel({ open: false }, null);
    checkEq(
      bad,
      "non-doc-closed-preserves-settings",
      [panelOpen(null), JSON.parse(ls.data["erga:settings:v1"]!)],
      [false, { theme: "dark", agent: false }]
    );

    // Doc setting writes both per-doc OPEN and LAST; a brand-new doc inherits LAST!
    savePanel({ open: false }, "d1");
    checkEq(bad, "doc-closed-and-inherited", [panelOpen("d1"), panelOpen("d2")], [false, false]);
    savePanel({ open: true }, "d2");
    checkEq(
      bad,
      "d2-open-d1-still-closed",
      [panelOpen("d1"), panelOpen("d2"), panelOpen("d3"), ls.data["erga:agent:v1:d2"]],
      [false, true, true, "open"]
    );
    // panelVisit("d1") updates LAST to d1's own value ("closed"), so unseen d3 now inherits closed!
    panelVisit("d1");
    checkEq(bad, "visit-d1-updates-last", panelOpen("d3"), false);
    // panelVisit on unseen doc without own entry does NOT overwrite LAST!
    panelVisit("unseen");
    checkEq(bad, "visit-unseen-keeps-last", ls.data["erga:agent:v1"], "closed");

    // Drawn save without open preserves erga:settings:v1; localStorage set error without drawn keeps existing sessionStorage DRAWN!
    savePanel({ drawn: DrawnFixture }, null);
    checkEq(
      bad,
      "drawn-only-preserves-settings-and-restores",
      [panelOpen(null), restorePanel("d2")],
      [false, { open: true, drawn: DrawnFixture }]
    );
    ls.setThrowOnSet(true);
    savePanel({ open: true }, "d2");
    ls.setThrowOnSet(false);
    checkEq(bad, "ls-error-without-drawn-keeps-drawn", restorePanel("d2").drawn, DrawnFixture);
    // Quota error when saving drawn removes stale drawing!
    ss.setThrowOnSet(true);
    savePanel({ drawn: { ...DrawnFixture, model: "m2" } });
    ss.setThrowOnSet(false);
    checkEq(bad, "quota-error-clears-stale-drawn", restorePanel("d2").drawn, null);
    savePanel({ drawn: DrawnFixture });
    savePanel({ drawn: null });
    checkEq(bad, "null-drawn-clears", restorePanel("d2").drawn, null);

    // Corrupted JSON in storage degrades safely
    ls.data["erga:settings:v1"] = "{bad";
    ss.data["erga:agent-panel"] = "{bad";
    checkEq(bad, "corrupt-json-defaults", restorePanel(null), { open: true, drawn: null });

    // draftThreads & forgetDrafts (doc-scoped vs global)
    ls.data["erga:agent-draft:d1:ada:t1"] = "a";
    ls.data["erga:agent-draft:d1:ada:t2"] = "b";
    ls.data["erga:agent-draft:d2:ada:t3"] = "c";
    ls.data["erga:agent-draft::ada:t4"] = "d";
    ls.data["other-key"] = "keep";
    checkEq(bad, "draftThreads-d1", draftThreads(draftScope("d1", "ada")).sort(), ["t1", "t2"]);
    forgetDrafts("d1");
    checkEq(
      bad,
      "forgetDrafts-doc-only",
      [draftThreads(draftScope("d1", "ada")), draftThreads(draftScope("d2", "ada")), ls.data["other-key"]],
      [[], ["t3"], "keep"]
    );
    forgetDrafts();
    checkEq(
      bad,
      "forgetDrafts-all-keeps-other",
      [draftThreads(draftScope("d2", "ada")), draftThreads(draftScope(null, "ada")), ls.data["other-key"]],
      [[], [], "keep"]
    );

    // Blocked storage degrades safely everywhere
    ls.setThrowAll(true);
    ss.setThrowAll(true);
    checkEq(
      bad,
      "blocked-storage-safe",
      [panelOpen("d1"), restorePanel("d1"), draftThreads("erga:agent-draft:")],
      [true, { open: true, drawn: null }, []]
    );
    panelVisit("d1");
    savePanel({ open: true, drawn: DrawnFixture }, "d1");
    forgetDrafts("d1");
  } finally {
    globals.restore();
  }
  return bad;
}

defineOracle<{ run: true }, { run: true }, null>({
  id: "client.agent-panel.storage",
  owns: ["client/common/agent-panel.ts"],
  law: {
    id: "client.agent-panel.storage.law",
    statement:
      "pageDoc/panelOpen/panelVisit/restorePanel/savePanel/draftThreads/forgetDrafts persist per-doc and global panel open state, inherit LAST on unseen docs, clear stale sessionStorage drawings on quota errors, scope draft cleanup by doc or globally without touching other keys, and degrade safely on corrupt or blocked storage.",
    authority: "client/common/agent-panel.ts",
  },
  histories: { fixed: [{ name: "storage-and-dom-lifecycle", history: { run: true } }] },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: (_h, obs) => obs("failures", runPanelStorageScenario()) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.agent-panel.storage.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-quota-leaving-stale-drawing",
      law: "client.agent-panel.storage.law",
      difference: /quota-error-clears-stale-drawn/,
      history: "storage-and-dom-lifecycle",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["quota-error-clears-stale-drawn: stale"] } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 3: client/shell/problem-hold.ts
// ============================================================================

function runProblemHoldScenario(): string[] {
  const bad: string[] = [];
  const clock = makeClock();
  const globals = makeStubGlobals(["window"]);
  globals.set("window", {});
  const shown: string[] = [];
  const mkAlert = (key: string): Raise => ({ key, kind: "error", source: "page", title: key });

  try {
    const hold = mountProblemHold((a) => shown.push(a.key));

    // 1. No recent save -> immediate notification, zero timers.
    hold.enqueue("p-imm", ["index.html"], mkAlert("p-imm"));
    checkEq(bad, "immediate-notify", [shown, clock.activeCount()], [["p-imm"], 0]);

    // 2. seedRecent: valid >= 0 age holds for DEFAULT_HOLD_MS - age; negative/non-number ages ignored!
    hold.seedRecent({ "a.html": 1000, "zero.html": 0, "neg.html": -5, "bad.html": "nope" as unknown as number });
    hold.enqueue("p-neg", ["neg.html"], mkAlert("p-neg"));
    hold.enqueue("p-bad", ["bad.html"], mkAlert("p-bad"));
    checkEq(bad, "invalid-seed-ages-not-held", shown, ["p-imm", "p-neg", "p-bad"]);

    hold.enqueue("p-zero", ["zero.html"], mkAlert("p-zero"));
    checkEq(bad, "zero-age-held", [shown.length, clock.activeCount()], [3, 1]);
    hold.clear();
    hold.seedRecent({ "a.html": 1000 });
    hold.enqueue("p-a", ["a.html"], mkAlert("p-a"));
    checkEq(bad, "seeded-file-held", [shown.length, clock.activeCount()], [3, 1]);
    clock.advance(DEFAULT_HOLD_MS - 1001);
    checkEq(bad, "still-held-1ms-before-fire", shown.length, 3);
    clock.advance(1);
    checkEq(bad, "fires-at-remaining-hold", [shown.at(-1), clock.activeCount()], ["p-a", 0]);

    // 3. externalEdit empty paths is a no-op; non-empty clean edit cancels held popup & timer!
    hold.externalEdit([], []);
    hold.externalEdit(["b.html"], []);
    hold.enqueue("p-b", ["b.html"], mkAlert("p-b"));
    checkEq(bad, "b-held", [shown.length, clock.activeCount()], [4, 1]);
    hold.externalEdit(["b.html"], []); // clean save cancels p-b!
    checkEq(bad, "clean-edit-cancels-timer", clock.activeCount(), 0);
    clock.advance(DEFAULT_HOLD_MS * 2);
    checkEq(bad, "canceled-popup-never-fires", shown.length, 4);

    // 4. externalEdit with broken file keeps popup held & refreshes timer, firing after DEFAULT_HOLD_MS!
    hold.externalEdit(["c.html"], ["c.html"]);
    hold.enqueue("p-c", ["c.html"], mkAlert("p-c"));
    clock.advance(DEFAULT_HOLD_MS / 2);
    hold.externalEdit(["c.html"], ["c.html"]);
    clock.advance(DEFAULT_HOLD_MS - 1);
    checkEq(bad, "broken-edit-reheld", shown.length, 4);
    clock.advance(1);
    checkEq(bad, "broken-edit-fires-after-rehold", shown.at(-1), "p-c");

    // 5. clear() cancels all pending timers immediately.
    hold.externalEdit(["d.html"], []);
    hold.enqueue("p-d", ["d.html"], mkAlert("p-d"));
    checkEq(bad, "d-held-before-clear", clock.activeCount(), 1);
    hold.clear();
    checkEq(bad, "clear-cancels-timers", clock.activeCount(), 0);
    clock.advance(DEFAULT_HOLD_MS * 2);
    checkEq(bad, "cleared-never-fires", shown.length, 5);
  } finally {
    globals.restore();
    clock.restore();
  }
  return bad;
}

defineOracle<{ run: true }, { run: true }, null>({
  id: "client.shell.problem-hold",
  owns: ["client/shell/problem-hold.ts"],
  law: {
    id: "client.shell.problem-hold.law",
    statement:
      "mountProblemHold notifies immediately when no recent external save touched a file, holds problems after valid non-negative seedRecent ages or externalEdit saves, cancels timers and popups on clean saves or clear(), and refreshes holds when externalEdit reports broken files.",
    authority: "client/shell/problem-hold.ts",
  },
  histories: { fixed: [{ name: "problem-hold-lifecycle", history: { run: true } }] },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: (_h, obs) => obs("failures", runProblemHoldScenario()) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.shell.problem-hold.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-uncanceled-clear-timer",
      law: "client.shell.problem-hold.law",
      difference: /clear-cancels-timers/,
      history: "problem-hold-lifecycle",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["clear-cancels-timers: got 1"] } : o)),
    },
  ],
  determinism: true,
});
