// Dual-target and integration behavioral oracles for System 6: agents/person/{bridge,sessions,routes}.ts.
import { Arbitrary, Effect, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import {
  activeBridge as realActiveBridge,
  allowsDoc as realAllowsDoc,
  type BridgeEvent,
  type BridgeState,
  bridgeLabelFor as realBridgeLabelFor,
  bridgeStep as realBridgeStep,
  bridgeThreadId as realBridgeThreadId,
  disconnectedBridge as realDisconnectedBridge,
  EMPTY_BRIDGES,
  isLocalSelected as realIsLocalSelected,
  localScopeOf,
  panelOptions as realPanelOptions,
  selectedThreadKey as realSelectedThreadKey,
  threadKeyFor,
} from "../../../agents/person/bridge.ts";
import { agentApi, isAgentPath } from "../../../agents/person/routes.ts";
import { type AgentSockets, type BridgeSocketEntry, docOf, PersonAgents } from "../../../agents/person/sessions.ts";
import { type FromBridge, localChoice } from "../../../contracts/bridge/protocol.ts";
import { CurrentPlatform, toWeb } from "../../../server/http.ts";
import type { Platform } from "../../../server/platform.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass, type Verdict, violation } from "../index.ts";
import { checkBridgeDeep, checkRoutesDeep } from "./person-bridge-routes-checks.ts";
import {
  TOY_EMPTY_BRIDGES,
  toyActiveBridge,
  toyAllowsDoc,
  toyBridgeStep,
  toyBridgeThreadId,
  toyDisconnectedBridge,
  toyPanelOptions,
  toySelectedThreadKey,
} from "./toy.ts";

// ================================================================ 1. Bridge State Machine (agents/person/bridge.ts)

const BridgeId = Schema.Literals(["b1", "b2"]);
const DocId = Schema.Literals(["doc1", "doc2"]);
const NullableDoc = Schema.NullOr(DocId);

const RawBridgeOpSchema = Schema.Union([
  Schema.Struct({
    on: Schema.Literal("connect"),
    id: BridgeId,
    doc: NullableDoc,
    onlyDoc: NullableDoc,
    reconnect: Schema.Boolean,
    attached: Schema.Boolean,
    sessionId: Schema.optionalKey(Schema.NullOr(Schema.Literals(["s1", "s2"]))),
    threadId: Schema.optionalKey(Schema.NullOr(Schema.Literals(["th1", "th2"]))),
  }),
  Schema.Struct({
    on: Schema.Literal("bind"),
    id: BridgeId,
    doc: DocId,
    reconnect: Schema.Boolean,
    customLabel: Schema.Boolean,
    sessionId: Schema.optionalKey(Schema.NullOr(Schema.Literals(["s1", "s2"]))),
    threadId: Schema.optionalKey(Schema.NullOr(Schema.Literals(["th1", "th2"]))),
  }),
  Schema.Struct({ on: Schema.Literal("unbind"), id: BridgeId, doc: DocId }),
  Schema.Struct({ on: Schema.Literal("reset"), id: BridgeId, doc: NullableDoc }),
  Schema.Struct({ on: Schema.Literal("disconnect"), id: BridgeId }),
  Schema.Struct({ on: Schema.Literal("dismiss"), id: BridgeId }),
  Schema.Struct({ on: Schema.Literal("select"), doc: NullableDoc, choice: Schema.Literals(["local:b1", "local:b2", "sonnet"]) }),
]);

type RawBridgeOp = typeof RawBridgeOpSchema.Type;

function toBridgeEvent(op: RawBridgeOp, idx: number): BridgeEvent {
  switch (op.on) {
    case "connect":
      return {
        on: "connect",
        fallbackThreadId: `t-${idx}`,
        ...(op.reconnect ? { reconnect: true } : {}),
        bridge: {
          id: op.id,
          agent: "claude",
          label: `Agent ${op.id}`,
          version: "1",
          grantId: `g-${op.id}`,
          onlyDoc: op.onlyDoc,
          doc: op.doc,
          sessionId: op.sessionId !== undefined ? op.sessionId : idx === 0 && op.attached ? `sess-${idx}` : null,
          ...(op.threadId !== undefined ? { threadId: op.threadId } : {}),
          cwd: null,
          ...(op.attached ? { attached: true } : {}),
          connectedAt: idx + 1,
        },
      };
    case "bind":
      return {
        on: "bind",
        id: op.id,
        doc: op.doc,
        fallbackThreadId: `tb-${idx}`,
        ...(op.sessionId !== undefined ? { sessionId: op.sessionId } : {}),
        ...(op.threadId !== undefined ? { threadId: op.threadId } : {}),
        ...(op.customLabel ? { label: `Label ${op.doc}` } : {}),
        ...(op.reconnect ? { reconnect: true } : {}),
      };
    case "unbind":
      return { on: "unbind", id: op.id, doc: op.doc, now: idx + 1 };
    case "reset":
      return { on: "reset", id: op.id, doc: op.doc, nextThreadId: `tr-${idx}` };
    case "disconnect":
      return { on: "disconnect", id: op.id, now: idx + 1 };
    case "dismiss":
      return { on: "dismiss", id: op.id };
    case "select":
      return { on: "select", doc: op.doc, choice: op.choice };
  }
}

const EMBEDDED_OPTS = [{ id: "sonnet", label: "Sonnet", key: "server" as const }];

function snapshotBridge(
  state: BridgeState,
  api: {
    active: typeof realActiveBridge;
    disconnected: typeof realDisconnectedBridge;
    selectedThread: typeof realSelectedThreadKey;
    options: typeof realPanelOptions;
    allows: typeof realAllowsDoc;
    threadId: typeof realBridgeThreadId;
  }
) {
  const docs: (string | null)[] = [null, "doc1", "doc2", "constructor"];
  return {
    bridges: state.bridges.map((b) => ({
      id: b.id,
      global: b.global,
      docs: b.docs,
      allows: docs.map((d) => api.allows(b, d)),
      threads: docs.map((d) => api.threadId(b, d)),
      labels: docs.map((d) => realBridgeLabelFor(b, d)),
    })),
    active: docs.map((d) => api.active(state, d)?.id ?? null),
    disconnected: docs.map((d) => {
      const x = api.disconnected(state, d);
      return x ? `${x.id}:${x.threadId}:${x.attached ? "a" : ""}` : null;
    }),
    selectedThread: docs.map((d) => api.selectedThread(state, d)),
    localSelected: docs.map((d) => realIsLocalSelected(state, d)),
    dismissed: state.dismissed,
    options: docs.map((d) =>
      api
        .options(state, d, EMBEDDED_OPTS)
        .map((o) => `${o.group}:${o.id}:${o.label}:${o.attached ? "a" : ""}:${o.disconnected ? "d" : "c"}`)
    ),
  };
}

function driveBridge(
  api: {
    initial: BridgeState;
    step: typeof realBridgeStep;
    active: typeof realActiveBridge;
    disconnected: typeof realDisconnectedBridge;
    selectedThread: typeof realSelectedThreadKey;
    options: typeof realPanelOptions;
    allows: typeof realAllowsDoc;
    threadId: typeof realBridgeThreadId;
  },
  ops: readonly RawBridgeOp[],
  observe: (checkpoint: string, value: unknown) => void
) {
  let state = api.initial;
  for (let i = 0; i < ops.length; i++) {
    const raw = ops[i]!;
    const ev = toBridgeEvent(raw, i);
    const before = state;
    const beforeBridge = ev.on !== "connect" && ev.on !== "select" ? before.bridges.find((b) => b.id === ev.id) : undefined;
    const res = api.step(before, ev);
    state = res.state;
    const afterBridge = ev.on !== "connect" && ev.on !== "select" ? state.bridges.find((b) => b.id === ev.id) : undefined;

    observe("step", {
      op: raw.on,
      ok: res.ok,
      notify: res.notify,
      snap: snapshotBridge(state, api),
    });
    if (i === ops.length - 1) {
      const b0 = state.bridges[0] ?? null;
      const scopeDoc = localScopeOf("ada", "doc1", "b1", "t1");
      const scopeYou = localScopeOf("ada", null, "b1", "t1");
      const tkNull = threadKeyFor(null, "doc1");
      const tkSome = b0 ? threadKeyFor(b0, "doc1") : "embedded";
      const localSel = realIsLocalSelected(state, "doc1");
      const protoThread = b0 ? api.threadId(b0, "constructor") : "ok";
      const protoLabel = b0 ? realBridgeLabelFor(b0, "constructor") : "ok";
      observe("helpers", {
        scopeOk:
          scopeDoc === "local:b1:t1:doc1:ada" && scopeYou === "local:b1:t1:you:ada" && tkNull === "embedded" && typeof tkSome === "string",
        localSelType: typeof localSel === "boolean",
        protoSafe: typeof protoThread === "string" && typeof protoLabel === "string",
      });
    }

    // Track key semantic invariants & reach states
    if (raw.on === "bind" && beforeBridge?.global && res.ok) {
      observe("reach", "global-to-bind");
      observe("check-global-bind", {
        allowsNull: afterBridge ? api.allows(afterBridge, null) : false,
        staleNullPick: state.picks[""] === localChoice(raw.id),
        notifiedAllOrNull: (res.notify?.includes("*") || res.notify?.includes("")) ?? false,
      });
    }
    if (raw.on === "unbind" && res.ok && afterBridge && afterBridge.docs.length === 0) {
      observe("reach", "unbind-last-doc");
      observe("check-unbind-last", {
        promotedGlobal: afterBridge.global,
        allowsOtherDoc: api.allows(afterBridge, raw.doc === "doc1" ? "doc2" : "doc1"),
        allowsNull: api.allows(afterBridge, null),
      });
    }
    if (raw.on === "reset" && raw.doc === null && beforeBridge?.global && res.ok && afterBridge) {
      observe("reach", "global-reset-null");
      const beforeDoc1 = api.threadId(beforeBridge, "doc1");
      const afterDoc1 = api.threadId(afterBridge, "doc1");
      const notifiedDoc1 = (res.notify?.includes("doc1") || res.notify?.includes("*")) ?? false;
      observe("check-global-reset", { isolatedOrNotified: beforeDoc1 === afterDoc1 || notifiedDoc1 });
    }
    if (raw.on === "disconnect" && res.ok) observe("reach", "disconnected");
    if (raw.on === "dismiss" && res.ok) observe("reach", "dismissed");
    if (raw.on === "connect" && raw.reconnect && !res.ok && before.dismissed.includes(raw.id)) {
      observe("reach", "dismissed-reconnect-refused");
    }
    if (raw.on === "bind" && raw.reconnect && res.ok && afterBridge) {
      const priorTid =
        beforeBridge?.docThreads[raw.doc] ??
        (before.disconnected[raw.doc]?.id === raw.id ? before.disconnected[raw.doc]?.threadId : undefined);
      if (priorTid && (raw.sessionId || raw.threadId)) {
        observe("reach", "reconnect-preserves-thread");
        observe("check-reconnect-thread", { preserved: api.threadId(afterBridge, raw.doc) === priorTid });
      }
    }
  }
}

const REAL_BRIDGE_API = {
  initial: EMPTY_BRIDGES,
  step: realBridgeStep,
  active: realActiveBridge,
  disconnected: realDisconnectedBridge,
  selectedThread: realSelectedThreadKey,
  options: realPanelOptions,
  allows: realAllowsDoc,
  threadId: realBridgeThreadId,
};

const TOY_BRIDGE_API = {
  initial: TOY_EMPTY_BRIDGES,
  step: toyBridgeStep,
  active: toyActiveBridge,
  disconnected: toyDisconnectedBridge,
  selectedThread: toySelectedThreadKey,
  options: toyPanelOptions,
  allows: toyAllowsDoc,
  threadId: toyBridgeThreadId,
};

defineOracle<readonly RawBridgeOp[]>({
  id: "agents.person.bridge-state-machine",
  owns: ["agents/person/bridge.ts"],
  law: {
    id: "AGENTS-BRIDGE-01",
    statement:
      "bridgeStep maintains exact lockstep parity with the bridge specification: global->bind clears stale picks and notifies, unbinding the last doc never promotes a bound bridge to global, resetting doc:null isolates unbound document threads, dismiss blocks reconnect, and onlyDoc cannot be bypassed.",
    authority: "agents/person/bridge.ts and tests/unit/bridge/bridge.test.ts",
  },
  arbitrary: Arbitrary.schema(Schema.Array(RawBridgeOpSchema).check(Schema.isMaxLength(14))),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "global-bind-cleans-picks-then-disconnect",
        enters: ["global-to-bind", "disconnected"],
        build: () => [
          { on: "connect", id: "b1", doc: null, onlyDoc: null, reconnect: false, attached: false },
          { on: "connect", id: "b2", doc: "doc1", onlyDoc: null, reconnect: false, attached: true },
          { on: "bind", id: "b1", doc: "doc1", reconnect: false, customLabel: true },
          { on: "select", doc: "doc1", choice: "sonnet" },
          { on: "select", doc: "doc1", choice: "local:b1" },
          { on: "disconnect", id: "b1" },
          { on: "disconnect", id: "b2" },
        ],
      },
      {
        name: "unbind-last-doc-never-promotes-global",
        enters: ["unbind-last-doc"],
        build: () => [
          { on: "connect", id: "b1", doc: "doc1", onlyDoc: null, reconnect: false, attached: true },
          { on: "connect", id: "b2", doc: null, onlyDoc: "doc1", reconnect: false, attached: false },
          { on: "bind", id: "b2", doc: "doc2", reconnect: false, customLabel: false },
          { on: "unbind", id: "b1", doc: "doc1" },
          { on: "disconnect", id: "b1" },
        ],
      },
      {
        name: "global-reset-null-isolates-docs",
        enters: ["global-reset-null"],
        build: () => [
          { on: "connect", id: "b1", doc: null, onlyDoc: null, reconnect: false, attached: false },
          { on: "reset", id: "b1", doc: null },
          { on: "disconnect", id: "b1" },
          { on: "connect", id: "b1", doc: null, onlyDoc: null, reconnect: true, attached: false },
        ],
      },
      {
        name: "dismiss-blocks-reconnect-allows-fresh",
        enters: ["dismissed", "dismissed-reconnect-refused"],
        build: () => [
          { on: "connect", id: "b1", doc: null, onlyDoc: null, reconnect: false, attached: false },
          { on: "dismiss", id: "b1" },
          { on: "connect", id: "b1", doc: null, onlyDoc: null, reconnect: true, attached: false },
          { on: "connect", id: "b1", doc: null, onlyDoc: null, reconnect: false, attached: false },
        ],
      },
      {
        name: "bound-beats-newer-global-and-reconnect-preserves",
        enters: ["disconnected"],
        build: () => [
          { on: "connect", id: "b1", doc: "doc1", onlyDoc: null, reconnect: false, attached: false },
          { on: "bind", id: "b1", doc: "doc1", reconnect: false, customLabel: true },
          { on: "connect", id: "b2", doc: null, onlyDoc: null, reconnect: false, attached: false },
          { on: "disconnect", id: "b1" },
          { on: "connect", id: "b1", doc: "doc1", onlyDoc: null, reconnect: true, attached: false },
          { on: "disconnect", id: "b2" },
          { on: "select", doc: "doc2", choice: "sonnet" },
        ],
      },
      {
        name: "reset-then-reconnect-preserves-thread",
        enters: ["disconnected", "reconnect-preserves-thread"],
        build: () => [
          { on: "connect", id: "b1", doc: null, onlyDoc: null, reconnect: false, attached: false, sessionId: "s1", threadId: "th1" },
          { on: "bind", id: "b1", doc: "doc1", reconnect: false, customLabel: false, sessionId: "s1", threadId: "th1" },
          { on: "bind", id: "b1", doc: "doc2", reconnect: false, customLabel: false, sessionId: "s1", threadId: "th1" },
          { on: "reset", id: "b1", doc: "doc1" },
          { on: "reset", id: "b1", doc: "doc2" },
          // Live socket replacement without prior disconnect preserves docThreads via prev.docThreads.
          { on: "connect", id: "b1", doc: null, onlyDoc: null, reconnect: true, attached: false, sessionId: "s2", threadId: "th2" },
          { on: "bind", id: "b1", doc: "doc1", reconnect: true, customLabel: false, sessionId: "s2", threadId: "th2" },
          { on: "bind", id: "b1", doc: "doc2", reconnect: true, customLabel: false, sessionId: "s2", threadId: "th2" },
          // Reconnect bound to doc1 then bind doc2 preserves doc2's thread via disconnected[doc2].
          { on: "disconnect", id: "b1" },
          { on: "connect", id: "b1", doc: "doc1", onlyDoc: null, reconnect: true, attached: false, sessionId: "s2", threadId: "th2" },
          { on: "bind", id: "b1", doc: "doc2", reconnect: true, customLabel: false, sessionId: "s2", threadId: "th2" },
        ],
      },
    ],
  },
  states: [
    "global-to-bind",
    "unbind-last-doc",
    "global-reset-null",
    "disconnected",
    "dismissed",
    "dismissed-reconnect-refused",
    "reconnect-preserves-thread",
  ],
  model: (ops) => {
    const expected: unknown[] = [];
    driveBridge(TOY_BRIDGE_API, ops, (cp, v) => {
      if (cp === "step") expected.push(v);
    });
    return expected;
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (ops, obs) => {
        if (ops.length === 7 && ops[0]?.on === "connect" && ops[6]?.on === "disconnect") checkBridgeDeep();
        driveBridge(REAL_BRIDGE_API, ops, obs);
      },
    },
    { name: "toy", kind: "toy", drive: (ops, obs) => driveBridge(TOY_BRIDGE_API, ops, obs) },
  ],
  check: (_ops, trace, expected): Verdict => {
    for (const o of trace) {
      if (o.checkpoint === "check-global-bind") {
        const v = o.value as { allowsNull: boolean; staleNullPick: boolean; notifiedAllOrNull: boolean };
        if (v.allowsNull || v.staleNullPick || !v.notifiedAllOrNull) {
          return violation("AGENTS-BRIDGE-01", "check-global-bind", "global->bind left stale picks[''] or failed to notify", {
            actual: v,
            expected: { allowsNull: false, staleNullPick: false, notifiedAllOrNull: true },
          });
        }
      }
      if (o.checkpoint === "check-unbind-last") {
        const v = o.value as { promotedGlobal: boolean; allowsOtherDoc: boolean; allowsNull: boolean };
        if (v.promotedGlobal || v.allowsOtherDoc || v.allowsNull) {
          return violation("AGENTS-BRIDGE-01", "check-unbind-last", "unbinding last doc promoted bridge to global", {
            actual: v,
            expected: { promotedGlobal: false, allowsOtherDoc: false, allowsNull: false },
          });
        }
      }
      if (o.checkpoint === "helpers") {
        const v = o.value as { scopeOk: boolean; localSelType: boolean; protoSafe: boolean };
        if (!v.scopeOk || !v.localSelType || !v.protoSafe) {
          return violation("AGENTS-BRIDGE-01", "helpers", "bridge helpers or prototype-key doc lookup failed", {
            actual: v,
            expected: { scopeOk: true, localSelType: true, protoSafe: true },
          });
        }
      }
      if (o.checkpoint === "check-global-reset") {
        const v = o.value as { isolatedOrNotified: boolean };
        if (!v.isolatedOrNotified) {
          return violation("AGENTS-BRIDGE-01", "check-global-reset", "reset(doc:null) mutated unbound doc thread without notify", {
            actual: v,
            expected: { isolatedOrNotified: true },
          });
        }
      }
      if (o.checkpoint === "check-reconnect-thread") {
        const v = o.value as { preserved: boolean };
        if (!v.preserved) {
          return violation("AGENTS-BRIDGE-01", "check-reconnect-thread", "reconnect bind overwrote prior server thread", {
            actual: v,
            expected: { preserved: true },
          });
        }
      }
    }
    const steps = trace.filter((o) => o.checkpoint === "step").map((o) => o.value);
    return differs("AGENTS-BRIDGE-01", "steps", steps, expected, "bridgeStep trace diverged from model") ?? pass;
  },
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.filter((o) => o.checkpoint === "step").map((o) => o.value),
  },
  calibrations: [
    {
      name: "unbind-promotes-global",
      law: "AGENTS-BRIDGE-01",
      difference: "unbinding last doc promoted",
      history: "unbind-last-doc-never-promotes-global",
      corrupt: (trace) => {
        const i = trace.findIndex((o) => o.checkpoint === "check-unbind-last");
        if (i >= 0) trace[i] = { checkpoint: "check-unbind-last", value: { promotedGlobal: true, allowsOtherDoc: true, allowsNull: true } };
        return trace;
      },
    },
  ],
  determinism: true,
});

// ================================================================ 2. PersonAgents Hibernation & Protocol (agents/person/sessions.ts)

function makeStubPlatform(): Platform {
  return {
    agentSettings: async () => ({ missing: "no key" }),
    directory: {
      route: async (id: string) => ({ id, owner: "ada" }),
      openAs: async () => null,
      config: { get: async () => null },
      activity: { serverTokens: async () => 0 },
    },
  } as unknown as Platform;
}

type SessionScenario =
  | { readonly kind: "hibernation-asking" }
  | { readonly kind: "hibernation-running" }
  | { readonly kind: "hard-restart-closes-asking" }
  | { readonly kind: "from-bridge-log" }
  | { readonly kind: "only-doc-isolation" };

defineOracle<SessionScenario>({
  id: "agents.person.sessions-hibernation-and-log",
  owns: ["agents/person/sessions.ts"],
  law: {
    id: "AGENTS-SESSIONS-01",
    statement:
      "PersonAgents preserves live bridge asking/running tools and busy:true across DO hibernation, closes them on hard restart when the bridge socket is gone, handles FromBridge { type: 'log' } frames by replacing & broadcasting the thread transcript, and enforces onlyDoc isolation.",
    authority: "agents/person/sessions.ts, contracts/bridge/protocol.ts, tests/unit/agents/person-agent-hibernation.test.ts",
  },
  histories: {
    enumerated: [
      { name: "hibernation-asking", history: { kind: "hibernation-asking" } },
      { name: "hibernation-running", history: { kind: "hibernation-running" } },
      { name: "hard-restart-closes-asking", history: { kind: "hard-restart-closes-asking" } },
      { name: "from-bridge-log", history: { kind: "from-bridge-log" } },
      { name: "only-doc-isolation", history: { kind: "only-doc-isolation" } },
    ],
  },
  states: ["hibernation-asking", "hibernation-running", "hard-restart-closes-asking", "from-bridge-log", "only-doc-isolation"],
  model: (s) => {
    switch (s.kind) {
      case "hibernation-asking":
        return { toolStatus: "asking", busy: true, docOfOk: true };
      case "hibernation-running":
        return { toolStatus: "running", busy: true, docOfOk: true };
      case "hard-restart-closes-asking":
        return { toolStatus: "error", busy: false, docOfOk: true };
      case "from-bridge-log":
        return { itemCount: 1, firstText: "Restored from local session", panelGotLog: true, docOfOk: true };
      case "only-doc-isolation":
        return { doc1Count: 1, doc2Count: 0, docOfOk: true };
    }
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (s, observe) => {
        observe("reach", s.kind);
        const docOfOk =
          docOf(new URL("https://erga.example/api/agent?doc=doc1")) === "doc1" &&
          docOf(new URL("https://erga.example/api/agent?doc=")) === null &&
          docOf(new URL("https://erga.example/api/agent")) === null;
        const sql = objectSql();

        if (s.kind === "from-bridge-log") {
          const panelReceived: Record<string, unknown>[] = [];
          const bridgeEntry: BridgeSocketEntry = {
            sockId: "s1",
            info: { login: "ada", origin: "https://erga.example", grantId: "g1", onlyDoc: null, label: "Claude Code" },
            send: () => {},
            close: () => {},
          };
          const sockets: AgentSockets = {
            panels: () => [
              {
                kind: "panel",
                doc: "doc1",
                login: "ada",
                scope: "thread:doc1:ada",
                origin: "https://erga.example",
                send: (t) => panelReceived.push(JSON.parse(t)),
              },
            ],
            bridges: () => [bridgeEntry],
          };
          const pa = new PersonAgents({ sql, platform: makeStubPlatform(), sockets });
          await pa.bridgeMessage(
            bridgeEntry,
            JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "Claude Code", doc: "doc1" } satisfies FromBridge)
          );
          await pa.bridgeMessage(
            bridgeEntry,
            JSON.stringify({
              type: "log",
              doc: "doc1",
              log: { items: [{ kind: "assistant", text: "Restored from local session" }], busy: false, undoable: 0 },
            } satisfies FromBridge)
          );
          const conv = await pa.conversation("ada", "doc1");
          const first = conv.items[0];
          observe("result", {
            itemCount: conv.items.length,
            firstText: first && first.kind === "assistant" ? first.text : null,
            panelGotLog: panelReceived.some((m) => m.type === "log"),
            docOfOk,
          });
          return;
        }

        if (s.kind === "only-doc-isolation") {
          const bridgeEntry: BridgeSocketEntry = {
            sockId: "s-only",
            info: { login: "ada", origin: "https://erga.example", grantId: "g1", onlyDoc: "doc1", label: "Scoped" },
            send: () => {},
            close: () => {},
          };
          const pa = new PersonAgents({ sql, platform: makeStubPlatform(), sockets: { panels: () => [], bridges: () => [bridgeEntry] } });
          await pa.bridgeMessage(
            bridgeEntry,
            JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "Scoped", doc: "doc1" } satisfies FromBridge)
          );
          await pa.bridgeMessage(
            bridgeEntry,
            JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: "ok" } } satisfies FromBridge)
          );
          await pa.bridgeMessage(
            bridgeEntry,
            JSON.stringify({ type: "event", doc: "doc2", ev: { t: "text", delta: "leaked" } } satisfies FromBridge)
          );
          const c1 = await pa.conversation("ada", "doc1");
          const c2 = await pa.conversation("ada", "doc2");
          observe("result", { doc1Count: c1.items.length, doc2Count: c2.items.length, docOfOk });
          return;
        }

        // hibernation-asking / hibernation-running / hard-restart-closes-asking
        const bridgeEntry: BridgeSocketEntry = {
          sockId: "hib-1",
          info: { login: "ada", origin: "https://erga.example", grantId: "g1", onlyDoc: null, label: "Claude Code" },
          send: () => {},
          close: () => {},
        };
        let liveBridges: BridgeSocketEntry[] = [bridgeEntry];
        const sockets: AgentSockets = { panels: () => [], bridges: () => liveBridges };
        const before = new PersonAgents({ sql, platform: makeStubPlatform(), sockets });
        await before.bridgeMessage(
          bridgeEntry,
          JSON.stringify({
            type: "hello",
            id: "b1",
            agent: "claude",
            label: "Claude Code",
            doc: "doc1",
            threadId: "t1",
          } satisfies FromBridge)
        );
        await before.agentPrompt("ada", "https://erga.example", "Run tool", null, undefined, "doc1", "Ada", "u1");
        await before.bridgeMessage(
          bridgeEntry,
          JSON.stringify({
            type: "event",
            doc: "doc1",
            ev:
              s.kind === "hibernation-running"
                ? { t: "tool", id: "call-1", name: "Bash", path: null, status: "running" }
                : { t: "tool", id: "call-1", name: "Bash", path: null, status: "asking", detail: "Confirm?" },
          } satisfies FromBridge)
        );
        if (s.kind === "hard-restart-closes-asking") liveBridges = [];
        const after = new PersonAgents({ sql, platform: makeStubPlatform(), sockets });
        const conv = await after.conversation("ada", "doc1");
        const tool = conv.items.find((it) => it.kind === "tool");
        observe("result", { toolStatus: tool && tool.kind === "tool" ? tool.status : null, busy: conv.busy, docOfOk });
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("AGENTS-SESSIONS-01", "result", res, exp, "PersonAgents hibernation or log handling diverged") ?? pass;
  },
  calibrations: [
    {
      name: "hibernation-destroys-asking-card",
      law: "AGENTS-SESSIONS-01",
      difference: "PersonAgents hibernation",
      history: "hibernation-asking",
      corrupt: (trace) => {
        const i = trace.findIndex((o) => o.checkpoint === "result");
        if (i >= 0) trace[i] = { checkpoint: "result", value: { toolStatus: "error", busy: false, docOfOk: true } };
        return trace;
      },
    },
  ],
  determinism: true,
});

// ================================================================ 3. Agent HTTP/WS Routes (agents/person/routes.ts)

const RoutePlanSchema = Schema.Struct({
  path: Schema.Literals(["/api/agent", "/api/agent/bridge", "/api/agent/events", "/api/agent/reset", "/api/agent/unknown"]),
  method: Schema.Literals(["GET", "POST"]),
  origin: Schema.Literals(["same", "cross", "none"]),
  caller: Schema.Literals(["none", "person", "agent"]),
  upgradeWs: Schema.Boolean,
});

type RoutePlan = typeof RoutePlanSchema.Type;

function expectedRouteStatus(p: RoutePlan): { status: number; expectNotFoundJson: boolean } {
  if (p.origin === "cross") return { status: 403, expectNotFoundJson: false };
  if (p.path === "/api/agent/bridge") {
    if (p.caller !== "agent") return { status: p.caller === "person" ? 403 : 401, expectNotFoundJson: false };
    if (!p.upgradeWs) return { status: 426, expectNotFoundJson: false };
    return { status: 200, expectNotFoundJson: false };
  }
  if (p.caller !== "person") return { status: p.caller === "agent" ? 403 : 401, expectNotFoundJson: false };
  if (p.method !== "GET" && p.origin !== "same") return { status: 403, expectNotFoundJson: false };
  if (p.path === "/api/agent/events") {
    if (p.method === "GET") return { status: p.upgradeWs ? 200 : 426, expectNotFoundJson: false };
    return { status: 404, expectNotFoundJson: true };
  }
  if (p.path === "/api/agent/unknown") return { status: 404, expectNotFoundJson: true };
  if (p.path === "/api/agent/reset") {
    return p.method === "POST" ? { status: 200, expectNotFoundJson: false } : { status: 404, expectNotFoundJson: true };
  }
  // /api/agent
  return p.method === "GET" ? { status: 200, expectNotFoundJson: false } : { status: 409, expectNotFoundJson: false };
}

defineOracle<RoutePlan>({
  id: "agents.person.routes-auth-and-404",
  owns: ["agents/person/routes.ts"],
  law: {
    id: "AGENTS-ROUTES-01",
    statement:
      "agentApi enforces same-origin (403), requires agent token + WebSocket upgrade on /api/agent/bridge (401/403/426), rejects agent tokens & signed-out callers on panel routes (401/403), requires Origin on non-GET panel requests (403), and returns JSON { error: 'Not found' } (404) on unknown subpaths.",
    authority: "agents/person/routes.ts and tests/unit/agents/agent-origins.test.ts",
  },
  arbitrary: Arbitrary.schema(RoutePlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "unknown-subpath-json-404",
        enters: ["unknown-404"],
        build: () => ({ path: "/api/agent/unknown", method: "GET", origin: "same", caller: "person", upgradeWs: false }),
      },
      {
        name: "bridge-requires-upgrade-426",
        enters: ["bridge-426"],
        build: () => ({ path: "/api/agent/bridge", method: "GET", origin: "none", caller: "agent", upgradeWs: false }),
      },
      {
        name: "bridge-ws-ok",
        enters: ["bridge-ok"],
        build: () => ({ path: "/api/agent/bridge", method: "GET", origin: "none", caller: "agent", upgradeWs: true }),
      },
      {
        name: "cross-origin-403",
        enters: ["cross-origin-403"],
        build: () => ({ path: "/api/agent", method: "GET", origin: "cross", caller: "person", upgradeWs: false }),
      },
      {
        name: "post-no-origin-403",
        enters: ["post-no-origin-403"],
        build: () => ({ path: "/api/agent/reset", method: "POST", origin: "none", caller: "person", upgradeWs: false }),
      },
      {
        name: "agent-token-on-panel-403",
        enters: ["agent-on-panel-403"],
        build: () => ({ path: "/api/agent", method: "GET", origin: "same", caller: "agent", upgradeWs: false }),
      },
    ],
  },
  states: ["unknown-404", "bridge-426", "bridge-ok", "cross-origin-403", "post-no-origin-403", "agent-on-panel-403"],
  model: expectedRouteStatus,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (p, observe) => {
        if (p.path === "/api/agent/unknown" && p.method === "GET" && p.origin === "same" && p.caller === "person" && !p.upgradeWs) {
          await checkRoutesDeep();
        }
        const pathCheckOk = isAgentPath("/api/agent") && isAgentPath("/api/agent/reset") && !isAgentPath("/api/agents");
        const platform = {
          sessionOf: async () =>
            p.caller === "none"
              ? null
              : p.caller === "person"
                ? { login: "Ada", name: "Ada" }
                : { login: "Ada", name: "Ada", onlyDoc: "doc1", agent: { id: "g7", label: "Claude Code" } },
          personAgent: () => ({
            fetch: async () => new Response("ws-ok", { status: 200 }),
            agentState: async () => ({ enabled: false, reason: "off" }),
            agentPrompt: async () => ({ ok: false, reason: "say something" }),
            agentControl: async () => ({ ok: true }),
            clearConversation: async () => {},
          }),
        } as unknown as Platform;
        const headers = new Headers();
        if (p.origin === "same") headers.set("Origin", "https://erga.example");
        if (p.origin === "cross") headers.set("Origin", "https://evil.example");
        if (p.upgradeWs) headers.set("Upgrade", "websocket");
        if (p.method === "POST") headers.set("Content-Type", "application/json");
        const req = new Request(`https://erga.example${p.path}`, {
          method: p.method,
          headers,
          ...(p.method === "POST" ? { body: "{}" } : {}),
        });
        const res = toWeb(
          await Effect.runPromise(
            agentApi.pipe(
              Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req)),
              Effect.provideService(CurrentPlatform, platform)
            )
          )
        );
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        if (p.origin === "cross") observe("reach", "cross-origin-403");
        else if (p.path === "/api/agent/bridge" && p.caller === "agent" && !p.upgradeWs) observe("reach", "bridge-426");
        else if (p.path === "/api/agent/bridge" && p.caller === "agent" && p.upgradeWs) observe("reach", "bridge-ok");
        else if (p.path !== "/api/agent/bridge" && p.caller === "agent") observe("reach", "agent-on-panel-403");
        else if (p.method === "POST" && p.origin === "none" && p.caller === "person") observe("reach", "post-no-origin-403");
        else if (res.status === 404 && body?.error === "Not found") observe("reach", "unknown-404");

        observe("result", {
          status: res.status,
          expectNotFoundJson: res.status === 404 && body?.error === "Not found",
          pathCheckOk,
        });
      },
    },
  ],
  check: (_p, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value as {
      status: number;
      expectNotFoundJson: boolean;
      pathCheckOk: boolean;
    };
    if (!res.pathCheckOk) return violation("AGENTS-ROUTES-01", "result", "isAgentPath check failed");
    return (
      differs(
        "AGENTS-ROUTES-01",
        "result",
        { status: res.status, expectNotFoundJson: res.expectNotFoundJson },
        exp,
        "agentApi status or 404 JSON envelope diverged"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "dead-404-json-branch",
      law: "AGENTS-ROUTES-01",
      difference: "agentApi status or 404 JSON",
      history: "unknown-subpath-json-404",
      corrupt: (trace) => {
        const i = trace.findIndex((o) => o.checkpoint === "result");
        if (i >= 0) trace[i] = { checkpoint: "result", value: { status: 404, expectNotFoundJson: false, pathCheckOk: true } };
        return trace;
      },
    },
  ],
  determinism: true,
});
