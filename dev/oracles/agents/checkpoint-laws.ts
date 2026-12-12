// Dual-target and stateful behavioral oracles for System 6: agents/checkpoint.ts & agents/chat-store.ts.
import { Arbitrary, Schema } from "effect";
import { ChatTables, GIVE_UP_MS, STALE_MS, tableStore, wakeRuns } from "../../../agents/chat-store.ts";
import {
  type ChatMessage,
  type ChatSave,
  type ChatStore,
  Checkpoints,
  restoredLog as realRestoredLog,
  type StoredChat,
  type ToolResultMessage,
} from "../../../agents/checkpoint.ts";
import { emptyLog, type Log, type LogItem } from "../../../contracts/http/agent-log.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, type FixedHistory, pass, type Verdict, violation } from "../index.ts";
import { toyRestoredLog } from "./toy.ts";

// ================================================================ 1. Checkpoint Transcript Restoration (agents/checkpoint.ts)

const ToolOutcomeSchema = Schema.Literals(["none", "begun", "ok", "fail"]);
const RestoredItemSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user"), text: Schema.Literals(["hi", "fix"]) }),
  Schema.Struct({ kind: Schema.Literal("assistant"), text: Schema.Literals(["ans", "partial"]) }),
  Schema.Struct({ kind: Schema.Literal("thinking"), text: Schema.Literals(["plan"]) }),
  Schema.Struct({
    kind: Schema.Literal("tool"),
    id: Schema.Literals(["c1", "c2"]),
    status: Schema.Literals(["running", "asking", "done", "error"]),
    result: ToolOutcomeSchema,
  }),
]);

const RestorePlanSchema = Schema.Struct({
  pending: Schema.optionalKey(Schema.Literals(["exact", "other-tool", "other-args", "other-id", "pair"])),
  running: Schema.Boolean,
  queuedCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  stableOffset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
  items: Schema.Array(RestoredItemSchema).check(Schema.isMaxLength(6)),
});

type RestorePlan = typeof RestorePlanSchema.Type;

function toStoredChat(plan: RestorePlan): StoredChat {
  const calls: StoredChat["state"]["calls"] = {};
  const log: LogItem[] = plan.items.map((it) => {
    if (it.kind === "tool") {
      if (it.result === "begun") calls[it.id] = {};
      else if (it.result !== "none") {
        const res: ToolResultMessage = {
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: it.id,
              name: "read",
              isFailure: it.result === "fail",
              result: it.result === "fail" ? "err" : "ok",
              providerExecuted: false,
            },
          ],
        };
        calls[it.id] = { result: res };
      }
      return {
        kind: "tool",
        id: it.id,
        name: "read",
        path: "a.html",
        status: it.status,
        ...(it.status === "asking" ? { detail: "Allow?", call: { tool: "read", args: {} } } : {}),
      };
    }
    return it;
  });
  const queued: ChatMessage[] = Array.from({ length: plan.queuedCount }, (_, i) => ({
    role: "user" as const,
    content: [{ type: "text" as const, text: `q${i}` }],
  }));
  return {
    messages: plan.pending
      ? [
          {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                id: plan.pending === "other-id" ? "c2" : "c1",
                name: plan.pending === "other-tool" ? "other" : "read",
                params: plan.pending === "other-args" ? { path: "other" } : {},
                providerExecuted: false,
              },
              ...(plan.pending === "pair"
                ? [{ type: "tool-call" as const, id: "c2", name: "read", params: {}, providerExecuted: false }]
                : []),
            ],
          },
        ]
      : [],
    log,
    state: {
      running: plan.running,
      queued,
      calls,
      model: "opus",
      bound: null,
      stable: Math.min(plan.stableOffset, log.length),
      meta: {},
      at: 100,
    },
  };
}

function driveRestore(fn: (s: StoredChat) => Log, plan: RestorePlan, observe: (checkpoint: string, value: unknown) => void): void {
  const stored = toStoredChat(plan);
  const res = fn(stored);
  observe("restored", res);

  if (stored.state.running && stored.log.some((it, i) => i >= stored.state.stable && (it.kind === "assistant" || it.kind === "thinking"))) {
    observe("reach", "trimmed-unstable");
  }
  if (stored.log.some((it) => it.kind === "tool" && it.status === "asking"))
    observe("reach", res.items.some((it) => it.kind === "tool" && it.status === "asking") ? "pending-question" : "closed-asking");
  if (stored.log.some((it) => it.kind === "tool" && it.status === "running" && stored.state.calls[it.id]?.result)) {
    observe("reach", "settled-running-from-result");
  }
  if (stored.log.some((it) => it.kind === "tool" && it.status === "running" && !stored.state.calls[it.id]?.result)) {
    observe("reach", "stopped-running-without-result");
  }
  if (!stored.state.running && stored.state.queued.length > 0) observe("reach", "busy-from-queued");
}

defineOracle<RestorePlan, RestorePlan, Log>({
  id: "agents.checkpoint.restored-log",
  owns: ["agents/checkpoint.ts"],
  law: {
    id: "AGENTS-CKPT-01",
    statement:
      "restoredLog drops only post-stable assistant/thinking items when running, restores only the exact first outstanding call in an idle checkpoint with no queued message and no start record, closes other questions with ASK_LOST, resolves running tools from saved call results (done/error) or marks them STOPPED_SHOWN, and sets busy iff running || queued.length > 0.",
    authority: "agents/checkpoint.ts (`restoredLog`)",
  },
  arbitrary: Arbitrary.schema(RestorePlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "running-trims-unstable-and-settles-tools",
        enters: ["trimmed-unstable", "closed-asking", "settled-running-from-result", "stopped-running-without-result"],
        build: () => ({
          running: true,
          queuedCount: 0,
          stableOffset: 1,
          items: [
            { kind: "user", text: "hi" },
            { kind: "assistant", text: "partial" },
            { kind: "thinking", text: "plan" },
            { kind: "tool", id: "c1", status: "asking", result: "none" },
            { kind: "tool", id: "c1", status: "running", result: "ok" },
            { kind: "tool", id: "c2", status: "running", result: "none" },
          ],
        }),
      },
      {
        name: "only-matching-settled-card-waits",
        enters: ["pending-question"],
        build: () => ({
          running: false,
          queuedCount: 0,
          stableOffset: 1,
          pending: "exact",
          items: [{ kind: "tool", id: "c1", status: "asking", result: "none" }],
        }),
      },
      ...(["other-tool", "other-args", "other-id", "begun", "running", "queued", "second-of-two", "first-of-two"] as const).map(
        (reason) => ({
          name: "restart-card-" + reason,
          enters: [reason === "first-of-two" ? "pending-question" : "closed-asking"],
          build: (): RestorePlan => ({
            running: reason === "running",
            queuedCount: reason === "queued" ? 1 : 0,
            stableOffset: 1,
            pending:
              reason === "second-of-two" || reason === "first-of-two"
                ? "pair"
                : reason === "other-id" || reason === "other-tool" || reason === "other-args"
                  ? reason
                  : "exact",
            items: [
              {
                kind: "tool",
                id: reason === "second-of-two" ? "c2" : "c1",
                status: "asking",
                result: reason === "begun" ? "begun" : "none",
              },
            ],
          }),
        })
      ),
      {
        name: "idle-with-queued-still-busy",
        enters: ["busy-from-queued"],
        build: () => ({
          running: false,
          queuedCount: 1,
          stableOffset: 0,
          items: [{ kind: "assistant", text: "ans" }],
        }),
      },
    ],
  },
  states: [
    "pending-question",
    "trimmed-unstable",
    "closed-asking",
    "settled-running-from-result",
    "stopped-running-without-result",
    "busy-from-queued",
  ],
  model: (plan) => toyRestoredLog(toStoredChat(plan)),
  targets: [
    { name: "real", kind: "real", drive: (p, obs) => driveRestore(realRestoredLog, p, obs) },
    { name: "toy", kind: "toy", drive: (p, obs) => driveRestore(toyRestoredLog, p, obs) },
  ],
  check: (_p, trace, exp): Verdict => {
    const actual = trace.find((o) => o.checkpoint === "restored")?.value;
    return differs("AGENTS-CKPT-01", "restored", actual, exp, "restoredLog diverged from specification") ?? pass;
  },
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.find((o) => o.checkpoint === "restored")?.value ?? null,
  },
  calibrations: [
    {
      name: "leaves-asking-open-on-restart",
      law: "AGENTS-CKPT-01",
      difference: "restoredLog diverged",
      history: "running-trims-unstable-and-settles-tools",
      corrupt: (trace) => {
        const i = trace.findIndex((o) => o.checkpoint === "restored");
        if (i >= 0) {
          const log = trace[i]!.value as Log;
          trace[i] = {
            checkpoint: "restored",
            value: {
              ...log,
              items: log.items.map((it) => (it.kind === "tool" && it.id === "c1" ? { ...it, status: "asking" } : it)),
            },
          };
        }
        return trace;
      },
    },
  ],
  determinism: true,
});

// ================================================================ 2. Checkpoints Incremental Lifecycle (agents/checkpoint.ts)

const CkptOpSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("queue"), text: Schema.Literals(["u1", "u2"]) }),
  Schema.Struct({ op: Schema.Literal("started") }),
  Schema.Struct({ op: Schema.Literal("took") }),
  Schema.Struct({ op: Schema.Literal("answered") }),
  Schema.Struct({ op: Schema.Literal("beforeTool"), id: Schema.Literals(["c1", "c2"]) }),
  Schema.Struct({ op: Schema.Literal("toolEnded"), id: Schema.Literals(["c1", "c2"]), fail: Schema.Boolean }),
  Schema.Struct({ op: Schema.Literal("unqueue") }),
  Schema.Struct({ op: Schema.Literal("ended") }),
  Schema.Struct({ op: Schema.Literal("drop") }),
  Schema.Struct({ op: Schema.Literal("resumed"), running: Schema.Boolean }),
  Schema.Struct({ op: Schema.Literal("clear") }),
]);

type CkptOp = typeof CkptOpSchema.Type;

defineOracle<readonly CkptOp[]>({
  id: "agents.checkpoint.incremental-store",
  owns: ["agents/checkpoint.ts"],
  law: {
    id: "AGENTS-CKPT-02",
    statement:
      "Checkpoints incrementally persists exact diffs (from index) to ChatStore so replaying every ChatSave reconstructs the exact current messages, log items, running/queued/calls state, and clear() resets store and indices cleanly.",
    authority: "agents/checkpoint.ts (`Checkpoints`)",
  },
  arbitrary: Arbitrary.schema(Schema.Array(CkptOpSchema).check(Schema.isMaxLength(12))),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      {
        name: "full-turn-and-clear",
        enters: ["queued", "tool-ended", "cleared"],
        build: () => [
          { op: "queue", text: "u1" },
          { op: "started" },
          { op: "took" },
          { op: "answered" },
          { op: "beforeTool", id: "c1" },
          { op: "toolEnded", id: "c1", fail: false },
          { op: "ended" },
          { op: "clear" },
        ],
      },
      {
        name: "unqueue-drop-resumed",
        enters: ["unqueued", "dropped", "resumed"],
        build: () => [
          { op: "queue", text: "u1" },
          { op: "queue", text: "u2" },
          { op: "unqueue" },
          { op: "queue", text: "u1" },
          { op: "drop" },
          { op: "queue", text: "u2" },
          { op: "resumed", running: true },
        ],
      },
    ],
  },
  states: ["queued", "tool-ended", "cleared", "unqueued", "dropped", "resumed"],
  model: () => ({ synced: true, noNegativeFrom: true, stepsOk: true, rehydrateOk: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (ops, observe) => {
        const log = emptyLog();
        let messages: ChatMessage[] = [];
        let busy = false;
        let stored: StoredChat | null = null;
        let noNegativeFrom = true;
        const store: ChatStore = {
          load: async () => stored,
          save: async (c: ChatSave) => {
            if (c.messages.from < 0 || c.log.from < 0) noNegativeFrom = false;
            const prevM = stored?.messages ?? [];
            const prevL = stored?.log ?? [];
            stored = {
              messages: [...prevM.slice(0, c.messages.from), ...c.messages.items],
              log: [...prevL.slice(0, c.log.from), ...c.log.items],
              state: c.state,
            };
          },
          clear: async () => {
            stored = null;
          },
        };
        const queuedRefs: ChatMessage[] = [];
        let stepsOk = true;
        let saveCount = 0;
        let savePending = false;
        const slowStore: ChatStore = {
          load: () => store.load(),
          save: async (c: ChatSave) => {
            savePending = true;
            saveCount++;
            await Promise.resolve();
            await store.save(c);
            savePending = false;
          },
          clear: async () => {
            savePending = true;
            await Promise.resolve();
            await store.clear();
            savePending = false;
          },
        };
        const ckptSlow = new Checkpoints(slowStore, {
          log,
          messages: () => messages,
          busy: () => busy,
          model: () => "opus",
          bound: () => null,
          meta: { origin: "https://erga.example" },
        });
        for (const step of ops) {
          switch (step.op) {
            case "queue": {
              const m: ChatMessage = { role: "user", content: [{ type: "text", text: step.text }] };
              queuedRefs.push(m);
              log.items.push({ kind: "user", text: step.text });
              ckptSlow.logged(log.items.length - 1);
              ckptSlow.queue(m);
              if (!ckptSlow.current.running || ckptSlow.current.queued.length !== queuedRefs.length) stepsOk = false;
              observe("reach", "queued");
              break;
            }
            case "started":
              busy = true;
              await ckptSlow.started();
              if (savePending || !ckptSlow.current.running || ckptSlow.current.stable !== log.items.length) stepsOk = false;
              break;
            case "took": {
              const m = queuedRefs.shift();
              if (m) {
                messages = [...messages, m];
                await ckptSlow.took(m);
                if (savePending || ckptSlow.current.queued.length !== queuedRefs.length) stepsOk = false;
              } else {
                const ghost: ChatMessage = { role: "user", content: [{ type: "text", text: "ghost" }] };
                await ckptSlow.took(ghost);
                if (savePending || ckptSlow.current.queued.length !== queuedRefs.length) stepsOk = false;
              }
              break;
            }
            case "answered":
              messages = [...messages, { role: "assistant", content: [{ type: "text", text: "ok" }] }];
              log.items.push({ kind: "assistant", text: "ok" });
              ckptSlow.logged(log.items.length - 1);
              await ckptSlow.answered();
              if (savePending || Object.keys(ckptSlow.current.calls).length !== 0) stepsOk = false;
              break;
            case "beforeTool":
              await ckptSlow.beforeToolCall(step.id);
              if (savePending || !Object.hasOwn(ckptSlow.current.calls, step.id)) stepsOk = false;
              break;
            case "toolEnded": {
              const tm: ToolResultMessage = {
                role: "tool",
                content: [{ type: "tool-result", id: step.id, name: "read", isFailure: step.fail, result: "r", providerExecuted: false }],
              };
              await ckptSlow.toolEnded(step.id, tm, () => {
                messages = [...messages, tm];
              });
              if (savePending || Object.hasOwn(ckptSlow.current.calls, step.id)) stepsOk = false;
              observe("reach", "tool-ended");
              break;
            }
            case "unqueue": {
              const taken = queuedRefs.splice(0, 1);
              await ckptSlow.unqueue(taken);
              if (savePending || ckptSlow.current.running !== queuedRefs.length > 0 || ckptSlow.current.queued.length !== queuedRefs.length)
                stepsOk = false;
              observe("reach", "unqueued");
              break;
            }
            case "ended":
              busy = false;
              await ckptSlow.ended();
              if (savePending || ckptSlow.current.running !== queuedRefs.length > 0) stepsOk = false;
              break;
            case "drop":
              queuedRefs.length = 0;
              await ckptSlow.drop();
              if (
                savePending ||
                ckptSlow.current.running ||
                ckptSlow.current.queued.length !== 0 ||
                Object.keys(ckptSlow.current.calls).length !== 0
              )
                stepsOk = false;
              observe("reach", "dropped");
              break;
            case "resumed": {
              const taken = queuedRefs.splice(0, 1);
              messages = [...messages, ...taken];
              await ckptSlow.resumed(step.running, taken);
              if (savePending || ckptSlow.current.running !== (step.running || queuedRefs.length > 0)) stepsOk = false;
              observe("reach", "resumed");
              break;
            }
            case "clear":
              queuedRefs.length = 0;
              messages = [];
              log.items.length = 0;
              busy = false;
              await ckptSlow.clear();
              if (savePending || stored !== null || ckptSlow.current.running || ckptSlow.current.queued.length !== 0) stepsOk = false;
              observe("reach", "cleared");
              break;
          }
        }
        await ckptSlow.save();
        if (savePending) stepsOk = false;
        // Redundant save with no changes must be a no-op
        const savesBeforeNoop = saveCount;
        await ckptSlow.save();
        if (saveCount !== savesBeforeNoop) stepsOk = false;
        // Verify rehydration, logged() idle coalescing & busy deferral, null store, error resilience, and prototype call IDs
        const snap = stored as StoredChat | null;
        let rehydrateOk = true;
        if (snap) {
          const log2 = { items: [...snap.log], busy: false, undoable: 0 };
          let msgs2 = [...snap.messages];
          let busy2 = true;
          let saves2 = 0;
          let lastSave2: ChatSave | null = null;
          const store2: ChatStore = {
            load: async () => snap,
            save: async (c) => {
              saves2++;
              lastSave2 = c;
              if (c.messages.from < 0 || c.log.from < 0) rehydrateOk = false;
            },
            clear: async () => {},
          };
          const ckpt2 = new Checkpoints(store2, {
            log: log2,
            messages: () => msgs2,
            busy: () => busy2,
            model: () => "opus",
            bound: () => null,
            meta: { origin: "https://erga.example" },
            stored: snap,
          });
          if (ckpt2.current.running !== snap.state.running || ckpt2.current.queued.length !== snap.state.queued.length) rehydrateOk = false;
          // Initial rehydrated save must send incremental messages.from == snap.messages.length (kills `if (s)` -> `if (false)`)
          await ckpt2.save();
          if (snap.messages.length > 0 && lastSave2 && (lastSave2 as ChatSave).messages.from !== snap.messages.length) rehydrateOk = false;
          // While busy, logged() must NOT trigger microtask save, and stable must stay at prior stable value
          const prevStable = ckpt2.current.stable;
          const savesBeforeBusy = saves2;
          log2.items.push({ kind: "assistant", text: "streaming" });
          ckpt2.logged(log2.items.length - 1);
          await new Promise<void>((r) => setImmediate(r));
          if (saves2 !== savesBeforeBusy) rehydrateOk = false;
          await ckpt2.save();
          if (ckpt2.current.stable !== prevStable) rehydrateOk = false;
          // While idle, two logged() calls coalesce into one microtask save; negative index ignored; index 0 included
          busy2 = false;
          await ckpt2.save();
          const savesBeforeIdle = saves2;
          log2.items[0] = { kind: "user", text: "edited-0" };
          ckpt2.logged(-1);
          ckpt2.logged(0);
          ckpt2.logged(0);
          await new Promise<void>((r) => setImmediate(r));
          if (saves2 !== savesBeforeIdle + 1 || (lastSave2 as ChatSave | null)?.log.from !== 0) rehydrateOk = false;
          if (ckpt2.current.stable !== log2.items.length) rehydrateOk = false;
          // Second idle logged() after microtask completes must schedule another save (kills `pending = false` -> `true`)
          log2.items.push({ kind: "assistant", text: "second" });
          ckpt2.logged(log2.items.length - 1);
          await new Promise<void>((r) => setImmediate(r));
          if (saves2 !== savesBeforeIdle + 2) rehydrateOk = false;
          // Truncating messages/log alone (no state change) must trigger save (kills logic-swap in change())
          const savesBeforeTrunc = saves2;
          if (msgs2.length > 0) {
            msgs2 = msgs2.slice(0, msgs2.length - 1);
            await ckpt2.save();
            if (saves2 !== savesBeforeTrunc + 1) rehydrateOk = false;
          }
          const savesBeforeLogTrunc = saves2;
          log2.items.pop();
          await ckpt2.save();
          if (saves2 !== savesBeforeLogTrunc + 1) rehydrateOk = false;
          // took(ghost) while queued is non-empty must NOT splice queued (kills `if (i >= 0)` -> `if (true)`)
          const realQ: ChatMessage = { role: "user", content: [{ type: "text", text: "keep-me" }] };
          const ghostQ: ChatMessage = { role: "user", content: [{ type: "text", text: "not-queued" }] };
          ckpt2.queue(realQ);
          const qLenBefore = ckpt2.current.queued.length;
          await ckpt2.took(ghostQ);
          if (ckpt2.current.queued.length !== qLenBefore) rehydrateOk = false;
          // Object.prototype tool-call ID must be recorded, and repeated beforeToolCall must not clobber an existing entry
          await ckpt2.beforeToolCall("toString");
          if (!Object.hasOwn(ckpt2.current.calls, "toString")) rehydrateOk = false;
          const markerResult: ToolResultMessage = {
            role: "tool",
            content: [{ type: "tool-result", id: "keep-c", name: "read", isFailure: false, result: "r", providerExecuted: false }],
          };
          (ckpt2.current.calls as Record<string, { result?: ToolResultMessage }>)["keep-c"] = { result: markerResult };
          await ckpt2.beforeToolCall("keep-c");
          if (ckpt2.current.calls["keep-c"]?.result !== markerResult) rehydrateOk = false;
        }
        // Null store returns a Promise from save() and resolves clear() cleanly
        const nullCkpt = new Checkpoints(null, {
          log: emptyLog(),
          messages: () => [],
          busy: () => false,
          model: () => null,
          bound: () => null,
          meta: {},
        });
        const nullSaveRet = nullCkpt.save();
        if (typeof nullSaveRet?.then !== "function") rehydrateOk = false;
        await nullSaveRet;
        await nullCkpt.clear();
        if (ops.length === 7) {
          let failOnce = true;
          let recovered = false;
          const flakyStore: ChatStore = {
            load: async () => null,
            save: async () => {
              if (failOnce) {
                failOnce = false;
                throw new Error("disk full");
              }
              recovered = true;
            },
            clear: async () => {
              throw new Error("clear err");
            },
          };
          const flakyCkpt = new Checkpoints(flakyStore, {
            log: emptyLog(),
            messages: () => [],
            busy: () => false,
            model: () => null,
            bound: () => null,
            meta: {},
          });
          await flakyCkpt.started();
          await flakyCkpt.ended();
          await flakyCkpt.clear();
          if (!recovered) rehydrateOk = false;
        }
        const synced =
          snap === null
            ? messages.length === 0 && log.items.length === 0 && !ckptSlow.current.running && ckptSlow.current.queued.length === 0
            : JSON.stringify(snap.messages) === JSON.stringify(messages) &&
              JSON.stringify(snap.log) === JSON.stringify(log.items) &&
              snap.state.running === ckptSlow.current.running &&
              snap.state.queued.length === ckptSlow.current.queued.length &&
              JSON.stringify(snap.state.calls) === JSON.stringify(ckptSlow.current.calls);
        observe("result", { synced, noNegativeFrom, stepsOk, rehydrateOk });
      },
    },
  ],
  check: (_ops, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("AGENTS-CKPT-02", "result", res, exp, "Checkpoints incremental store drifted out of sync") ?? pass;
  },
  determinism: true,
});

// ================================================================ 3. SQLite ChatTables & wakeRuns (agents/chat-store.ts)

const WakePlanSchema = Schema.Struct({
  ageKind: Schema.Literals(["fresh", "stale", "giveup"]),
  largePayload: Schema.Boolean,
  truncateAfter: Schema.Boolean,
});

type WakePlan = typeof WakePlanSchema.Type;

defineOracle<WakePlan>({
  id: "agents.chat-store.tables-and-wake",
  owns: ["agents/chat-store.ts"],
  law: {
    id: "AGENTS-STORE-01",
    statement:
      "ChatTables round-trips arbitrarily large (>512 KB) chunked items and incremental truncations losslessly, isolates scopes, moves queued messages on stop(), and wakeRuns skips fresh runs, wakes stale runs (>STALE_MS), and stops abandoned runs (>GIVE_UP_MS).",
    authority: "agents/chat-store.ts (`ChatTables`, `tableStore`, `wakeRuns`)",
  },
  arbitrary: Arbitrary.schema(WakePlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 20,
    constructed: [
      {
        name: "chunked-stale-wake",
        enters: ["chunked", "woke-stale", "truncated"],
        build: () => ({ ageKind: "stale", largePayload: true, truncateAfter: true }),
      },
      { name: "fresh-not-woken", enters: ["kept-fresh"], build: () => ({ ageKind: "fresh", largePayload: false, truncateAfter: false }) },
      {
        name: "giveup-stopped",
        enters: ["stopped-giveup"],
        build: () => ({ ageKind: "giveup", largePayload: false, truncateAfter: false }),
      },
    ],
  },
  states: ["chunked", "woke-stale", "truncated", "kept-fresh", "stopped-giveup"],
  model: (p) => ({
    roundTripOk: true,
    woken: p.ageKind === "stale",
    more: p.ageKind !== "giveup",
    runningAfter: p.ageKind !== "giveup",
    queuedMovedOnGiveUp: p.ageKind === "giveup",
    truncatedOk: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (p, observe) => {
        const tables = new ChatTables(objectSql());
        const now = 10_000_000;
        const at = p.ageKind === "fresh" ? now - STALE_MS + 1000 : p.ageKind === "stale" ? now - STALE_MS - 1000 : now - GIVE_UP_MS - 1000;
        const bodyText = p.largePayload ? "x".repeat(600 * 1024) : "short";
        if (p.largePayload) observe("reach", "chunked");

        const queuedMsg: ChatMessage = { role: "user", content: [{ type: "text", text: "queued-q" }] };
        const initialMsg: ChatMessage = { role: "user", content: [{ type: "text", text: bodyText }] };
        let savedRunning = false;
        const store = tableStore(tables, "you:ada", (r) => {
          savedRunning = r;
        });
        await store.save({
          messages: { from: 0, items: [initialMsg, { role: "assistant", content: [{ type: "text", text: "reply" }] }] },
          log: { from: 0, items: [{ kind: "user", text: "hi" }] },
          state: { running: true, queued: [queuedMsg], calls: {}, model: "opus", bound: null, stable: 1, meta: { login: "ada" }, at },
        });

        const loaded = await store.load();
        const roundTripOk =
          savedRunning &&
          loaded !== null &&
          loaded.messages.length === 2 &&
          (loaded.messages[0]!.content as unknown as { text: string }[])[0]!.text === bodyText;

        let truncatedOk = true;
        if (p.truncateAfter) {
          observe("reach", "truncated");
          await store.save({
            messages: { from: 1, items: [] },
            log: { from: 1, items: [] },
            state: { running: true, queued: [queuedMsg], calls: {}, model: "opus", bound: null, stable: 1, meta: { login: "ada" }, at },
          });
          truncatedOk = (await store.load())?.messages.length === 1;
        }

        const wokenScopes: string[] = [];
        const more = await wakeRuns(
          tables,
          async (scope) => {
            wokenScopes.push(scope);
          },
          now
        );
        const after = await store.load();
        const runningAfter = tables.running().length > 0;
        const queuedMovedOnGiveUp =
          after !== null &&
          after.state.queued.length === 0 &&
          after.messages.some((m) => Array.isArray(m.content) && (m.content[0] as { text?: string })?.text === "queued-q");

        if (p.ageKind === "stale") observe("reach", "woke-stale");
        else if (p.ageKind === "fresh") observe("reach", "kept-fresh");
        else observe("reach", "stopped-giveup");

        observe("result", {
          roundTripOk,
          woken: wokenScopes.includes("you:ada"),
          more,
          runningAfter,
          queuedMovedOnGiveUp,
          truncatedOk,
        });
      },
    },
  ],
  check: (_p, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("AGENTS-STORE-01", "result", res, exp, "ChatTables / wakeRuns diverged from contract") ?? pass;
  },
  calibrations: [
    {
      name: "giveup-forgets-to-stop-run",
      law: "AGENTS-STORE-01",
      difference: "ChatTables / wakeRuns diverged",
      history: "giveup-stopped",
      corrupt: (trace) => {
        const i = trace.findIndex((o) => o.checkpoint === "result");
        if (i >= 0) trace[i] = { checkpoint: "result", value: { ...(trace[i]!.value as object), runningAfter: true } };
        return trace;
      },
    },
  ],
  determinism: true,
});

// ================================================================ 4. Deep Checkpoint & ChatStore Boundaries

type DeepCase = "checkpoint-coalesce-null-store-and-errors" | "chatstore-boundaries-orphans-and-wake";

const DEEP_CASES: readonly FixedHistory<DeepCase>[] = [
  { name: "checkpoint-coalesce-null-store-and-errors", history: "checkpoint-coalesce-null-store-and-errors" },
  { name: "chatstore-boundaries-orphans-and-wake", history: "chatstore-boundaries-orphans-and-wake" },
];

function check(cond: unknown, label: string): void {
  if (!cond) throw new Error(`assertion failed: ${label}`);
}

defineOracle<DeepCase, DeepCase, { ok: true }>({
  id: "agents.checkpoint-chatstore-deep",
  owns: ["agents/checkpoint.ts", "agents/chat-store.ts"],
  law: {
    id: "AGENTS-CKPT-STORE-DEEP",
    statement:
      "Checkpoints coalesces idle logged() microtasks via pending flag, skips work cleanly for null stores, and logs Error/non-Error store failures without breaking chains; ChatTables enforces running||queued flags, exact 512 KB chunk boundaries, kind='l' log persistence, orphan/missing-scope handling, clear(), and strict STALE_MS/GIVE_UP_MS wakeRuns boundaries.",
    authority: "agents/checkpoint.ts; agents/chat-store.ts",
  },
  histories: { fixed: DEEP_CASES },
  model: () => ({ ok: true as const }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(kind, observe) {
        if (kind === "checkpoint-coalesce-null-store-and-errors") {
          // 1. pending=true coalescing: a second logged() before the first microtask runs MUST NOT schedule a second microtask!
          const log = emptyLog();
          log.items.push({ kind: "user", text: "v0" });
          let saves = 0;
          const store: ChatStore = {
            load: async () => null,
            save: async () => {
              saves++;
            },
            clear: async () => {},
          };
          const ckpt = new Checkpoints(store, {
            log,
            messages: () => [],
            busy: () => false,
            model: () => "opus",
            bound: () => null,
            meta: {},
          });
          await ckpt.save();
          saves = 0;
          log.items[0] = { kind: "user", text: "v1" };
          ckpt.logged(0); // schedules microtask #1
          queueMicrotask(() => {
            // runs right after microtask #1; adds an item so a spurious microtask #2 (when pending=false) triggers a 2nd save!
            log.items.push({ kind: "assistant", text: "v2" });
          });
          // Second logged(0) BEFORE microtask #1 runs -> ignored because pending=true; under pending=false schedules microtask #2!
          ckpt.logged(0);
          await new Promise<void>((r) => setImmediate(r));
          check(saves === 1, "two idle logged() calls before microtask flush trigger exactly one save (pending=true)");

          // 2. Null store: save() does NOT run change() (model stays null) and clear() does NOT log errors!
          const logs: string[] = [];
          const realLog = console.log;
          console.log = (...args: unknown[]) => {
            logs.push(args.map(String).join(" "));
          };
          try {
            const nullCkpt = new Checkpoints(null, {
              log: emptyLog(),
              messages: () => [{ role: "user", content: [{ type: "text", text: "x" }] }],
              busy: () => false,
              model: () => "opus",
              bound: () => null,
              meta: {},
            });
            await nullCkpt.save();
            check(
              nullCkpt.current.model === null && logs.length === 0,
              "null store save() returns early without mutating model or logging"
            );
            await nullCkpt.clear();
            check(logs.length === 0, "null store clear() returns early without logging");

            // 3. Flaky store throwing Error vs raw string: formats Error.message and raw value cleanly without breaking chain
            let saveErr: unknown = new Error("disk-err");
            let clearErr: unknown = new Error("clear-err");
            let okAfter = false;
            const flaky: ChatStore = {
              load: async () => null,
              save: async () => {
                if (saveErr !== null) {
                  const err = saveErr;
                  saveErr = null;
                  throw err;
                }
                okAfter = true;
              },
              clear: async () => {
                if (clearErr !== null) {
                  const err = clearErr;
                  clearErr = null;
                  throw err;
                }
              },
            };
            const fCkpt = new Checkpoints(flaky, {
              log: emptyLog(),
              messages: () => [],
              busy: () => false,
              model: () => null,
              bound: () => null,
              meta: {},
            });
            await fCkpt.started();
            saveErr = "raw-save-fail";
            await fCkpt.ended();
            await fCkpt.started();
            await fCkpt.clear();
            clearErr = "raw-clear-fail";
            await fCkpt.clear();
            check(
              okAfter &&
                logs.some((l) => l.includes("couldn't save") && l.includes("disk-err") && !l.includes("Error: disk-err")) &&
                logs.some((l) => l.includes("couldn't save") && l.includes("raw-save-fail")) &&
                logs.some((l) => l.includes("couldn't clear") && l.includes("clear-err") && !l.includes("Error: clear-err")) &&
                logs.some((l) => l.includes("couldn't clear") && l.includes("raw-clear-fail")),
              "Checkpoints logs Error.message and non-Error values cleanly on save/clear failures"
            );
          } finally {
            console.log = realLog;
          }
          observe("result", { ok: true });
          return;
        }

        // chatstore-boundaries-orphans-and-wake
        const sql = objectSql();
        const tables = new ChatTables(sql);
        const now = 50_000_000;
        const baseState = { model: "opus", bound: null, stable: 1, meta: { login: "ada" }, calls: {} };
        const qMsg: ChatMessage = { role: "user", content: [{ type: "text", text: "queued-1" }] };

        // 1. Missing scope, orphan chat_parts without state ('s:0'), orphan chats row, and stop() on missing scope
        check(tables.load("missing") === null, "load(missing) returns null");
        sql.exec("INSERT INTO chat_parts (scope, kind, seq, part, body) VALUES (?, 'm', 0, 0, ?)", "no-state", JSON.stringify(qMsg));
        check(tables.load("no-state") === null, "load() returns null when state s:0 row is missing");
        sql.exec("INSERT INTO chats (scope, running, at) VALUES (?, 1, ?)", "orphan-chat", now);
        check(tables.running().length === 0, "running() skips chats rows whose load() has no state");
        tables.stop("never-existed");

        // 2. running || queued: running=true & queued=[], running=false & queued=[qMsg], and running=false & queued=[]
        const savedFlags: boolean[] = [];
        const sRunOnly = tableStore(tables, "run-only", (r) => savedFlags.push(r));
        await sRunOnly.save({
          messages: { from: 0, items: [] },
          log: { from: 0, items: [{ kind: "user", text: "log-item-1" }] },
          state: { ...baseState, running: true, queued: [], at: now },
        });
        const sQueuedOnly = tableStore(tables, "queued-only", (r) => savedFlags.push(r));
        await sQueuedOnly.save({
          messages: { from: 0, items: [] },
          log: { from: 0, items: [{ kind: "assistant", text: "log-item-2" }] },
          state: { ...baseState, running: false, queued: [qMsg], at: now },
        });
        const sIdle = tableStore(tables, "idle-scope", (r) => savedFlags.push(r));
        await sIdle.save({
          messages: { from: 0, items: [] },
          log: { from: 0, items: [] },
          state: { ...baseState, running: false, queued: [], at: now },
        });
        const runningScopes = tables
          .running()
          .map((r) => r.scope)
          .sort();
        const loadedRun = await sRunOnly.load();
        const logKindRows = sql.exec<{ kind: string }>("SELECT kind FROM chat_parts WHERE scope = ? AND kind = 'l'", "run-only");
        check(
          savedFlags[0] === true &&
            savedFlags[1] === true &&
            savedFlags[2] === false &&
            runningScopes.length === 2 &&
            runningScopes[0] === "queued-only" &&
            runningScopes[1] === "run-only" &&
            loadedRun?.log.length === 1 &&
            loadedRun.log[0]!.kind === "user" &&
            logKindRows.length === 1,
          "running||queued flags, tableStore saved callback, and kind='l' log persistence work for each branch"
        );

        // 3. Exact 512 KB chunk boundary (body.length === 524288 -> exactly 1 part, NOT 2!) and tableStore.clear()
        const exactBodyStr = "a".repeat(512 * 1024 - 2);
        const sChunk = tableStore(tables, "exact-chunk");
        await sChunk.save({
          messages: { from: 0, items: [exactBodyStr as unknown as ChatMessage] },
          log: { from: 0, items: [] },
          state: { ...baseState, running: false, queued: [], at: now },
        });
        const chunkParts = sql.exec<{ part: number }>(
          "SELECT part FROM chat_parts WHERE scope = ? AND kind = 'm' AND seq = 0",
          "exact-chunk"
        );
        check(chunkParts.length === 1 && chunkParts[0]!.part === 0, "exact 512 KB JSON body stores in 1 part (p * PART < body.length)");
        await sChunk.clear();
        check((await sChunk.load()) === null, "tableStore.clear() removes chat_parts and chats");

        // 4. Exact STALE_MS and GIVE_UP_MS strict boundaries (> not >=), plus wake error isolation and default Date.now()
        await sRunOnly.clear();
        await sQueuedOnly.clear();
        await sIdle.clear();
        const saveAt = (scope: string, at: number) =>
          tables.save(scope, {
            messages: { from: 0, items: [] },
            log: { from: 0, items: [] },
            state: { ...baseState, running: true, queued: [], at },
          });
        saveAt("at-stale-eq", now - STALE_MS);
        saveAt("at-stale-gt", now - STALE_MS - 1);
        saveAt("at-giveup-eq", now - GIVE_UP_MS);
        saveAt("at-giveup-gt", now - GIVE_UP_MS - 1);

        const woke: string[] = [];
        const wakeLogs: string[] = [];
        const realLog = console.log;
        console.log = (...args: unknown[]) => {
          wakeLogs.push(args.map(String).join(" "));
        };
        try {
          const more = await wakeRuns(
            tables,
            async (scope) => {
              woke.push(scope);
              if (scope === "at-stale-gt") throw new Error("wake-boom");
              if (scope === "at-giveup-eq") throw "wake-str-boom";
            },
            now
          );
          check(
            more === true &&
              !woke.includes("at-stale-eq") &&
              woke.includes("at-stale-gt") &&
              woke.includes("at-giveup-eq") &&
              !woke.includes("at-giveup-gt") &&
              tables.load("at-giveup-eq")!.state.running === true &&
              tables.load("at-giveup-gt")!.state.running === false &&
              wakeLogs.some((l) => l.includes("wake-boom") && !l.includes("Error: wake-boom")) &&
              wakeLogs.some((l) => l.includes("wake-str-boom")),
            "wakeRuns enforces strict > STALE_MS / > GIVE_UP_MS boundaries and catches Error/non-Error wake throws"
          );

          // Default now=Date.now() parameter in wakeRuns
          tables.clear("at-stale-eq");
          tables.clear("at-stale-gt");
          tables.clear("at-giveup-eq");
          tables.clear("at-giveup-gt");
          saveAt("live-stale", Date.now() - STALE_MS - 5000);
          const wokeLive: string[] = [];
          const moreLive = await wakeRuns(tables, async (scope) => {
            wokeLive.push(scope);
          });
          check(moreLive === true && wokeLive.includes("live-stale"), "wakeRuns default clock uses Date.now()");
        } finally {
          console.log = realLog;
        }
        observe("result", { ok: true });
      },
    },
  ],
  check(_input, trace) {
    return (trace[0]?.value as { ok?: boolean })?.ok ? pass : violation("AGENTS-CKPT-STORE-DEEP", "result", "deep check failed");
  },
});
