// The agent loop's contracts (agents/run.ts), and the law for shared/models.ts, which is in ./shared-models-selection.ts
// with its `Survivors:`. (agents/models.ts and agents/page-llm.ts: ./models-pagellm-laws.ts.)
import { Schema } from "effect";
import { ChatTables, tableStore } from "../../../agents/chat-store.ts";
import { type AgentConfig } from "../../../agents/models.ts";
import { type AgentTool, argumentsSchema, resultImage, resultText, toolMessage } from "../../../agents/agent-tool.ts";
import { startLoop } from "../../../agents/run.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass, type Verdict } from "../index.ts";
import "./shared-models-selection.ts";

function withDeadline<T>(p: Promise<T>, label: string, ms = 4_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`deadline exceeded: ${label}`)), ms);
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

// ================================================================ Agent Loop Runtime (agents/run.ts)

type RunScenario =
  | { readonly kind: "stopping-forgets-messages"; readonly msg: string }
  | { readonly kind: "deny-hook-pairing"; readonly how: "deny" | "prompt" }
  | { readonly kind: "busy-false-after-asking"; readonly allow: boolean }
  | { readonly kind: "helpers" };

defineOracle<RunScenario>({
  id: "agents.run.loop-contracts",
  owns: ["agents/run.ts", "agents/agent-tool.ts"],
  law: {
    id: "AGENTS-RUN-01",
    statement:
      "startLoop discards prompts sent during stopping without persisting them to checkpoints, never invokes hooks.toolEnded without hooks.toolStarted on denied calls, transitions to asking before emitting busy:false so immediate loop.answer() succeeds, and compiles/formats tool schemas and outputs cleanly.",
    authority: "agents/run.ts, agents/agent-tool.ts and tests/unit/agents/agent-turn.test.ts",
  },
  histories: {
    enumerated: [
      { name: "stopping-forgets", history: { kind: "stopping-forgets-messages", msg: "Discard me while resetting" } },
      { name: "deny-by-answer", history: { kind: "deny-hook-pairing", how: "deny" } },
      { name: "deny-by-prompt", history: { kind: "deny-hook-pairing", how: "prompt" } },
      { name: "immediate-approve", history: { kind: "busy-false-after-asking", allow: true } },
      { name: "immediate-deny", history: { kind: "busy-false-after-asking", allow: false } },
      { name: "run-helpers", history: { kind: "helpers" } },
    ],
  },
  states: ["stopping-forgets", "deny-by-answer", "deny-by-prompt", "immediate-answer", "run-helpers"],
  model: (s) => {
    switch (s.kind) {
      case "stopping-forgets-messages":
        return { runningDuringStopping: false, queuedDuringStopping: 0, afterResetCount: 0 };
      case "deny-hook-pairing":
        return { started: 0, ended: 0 };
      case "busy-false-after-asking":
        return { acceptedImmediately: true, ranTool: s.allow };
      case "helpers":
        return { ok: true };
    }
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (s, observe) => {
        const cfg: AgentConfig = { own: {}, server: {}, mode: "server", off: [], model: "script", effort: "medium" };

        if (s.kind === "helpers") {
          observe("reach", "run-helpers");
          const js = argumentsSchema(Schema.Struct({ path: Schema.String, limit: Schema.optionalKey(Schema.Number) }));
          const outImg = {
            content: [
              { type: "image" as const, data: "AAA", mimeType: "image/png" },
              { type: "text" as const, text: "hi" },
              { type: "text" as const, text: "there" },
            ],
          };
          const outTextOnly = { content: [{ type: "text" as const, text: "only" }] };
          const tm = toolMessage("c1", "read", outImg, false);
          const part0 = tm.content[0];
          const ok =
            js.type === "object" &&
            (js.required ?? []).includes("path") &&
            !(js.required ?? []).includes("limit") &&
            resultImage(outImg) === "data:image/png;base64,AAA" &&
            resultImage(outTextOnly) === undefined &&
            resultText(outImg) === "hi\nthere" &&
            tm.role === "tool" &&
            part0?.type === "tool-result" &&
            part0.id === "c1" &&
            part0.result === "hi\nthere";
          observe("result", { ok });
          return;
        }

        if (s.kind === "stopping-forgets-messages") {
          observe("reach", "stopping-forgets");
          const tables = new ChatTables(objectSql());
          const store = tableStore(tables, "you:ada");
          let finishTool!: () => void;
          const hold = new Promise<void>((r) => (finishTool = r));
          let toolStartedResolve!: () => void;
          const toolStartedP = new Promise<void>((r) => (toolStartedResolve = r));
          const slowTool: AgentTool = {
            name: "edit",
            description: "Slow edit",
            parameters: Schema.Struct({}),
            execute: async () => {
              toolStartedResolve();
              await hold;
              return { content: [{ type: "text", text: "ok" }] };
            },
          };
          const loop = startLoop({ cfg, stored: null, store, meta: { origin: "http://x" }, tag: "page", hooks: { about: () => null } });
          loop.start(cfg, "sys", [slowTool]);
          loop.prompt('@script [{"tool":"edit"},{"text":"Done"}]', null, []);
          await withDeadline(toolStartedP, "toolStartedP");
          const resetP = loop.reset();
          await new Promise<void>((r) => setImmediate(r));
          loop.prompt(s.msg, null, []);
          await new Promise<void>((r) => setImmediate(r));
          const snap = tables.load("you:ada")?.state;
          finishTool();
          await withDeadline(resetP, "resetP");
          observe("result", {
            runningDuringStopping: snap?.running ?? false,
            queuedDuringStopping: snap?.queued.length ?? 0,
            afterResetCount: loop.messages.length,
          });
          return;
        }

        if (s.kind === "deny-hook-pairing") {
          observe("reach", s.how === "deny" ? "deny-by-answer" : "deny-by-prompt");
          let started = 0;
          let ended = 0;
          const askingTool: AgentTool = {
            name: "documents",
            description: "Docs",
            parameters: Schema.Struct({ op: Schema.String }),
            asks: (p) => (p.op === "delete_document" ? "Delete for good?" : null),
            execute: async () => ({ content: [{ type: "text", text: "deleted" }] }),
          };
          let askId: string | null = null;
          let resolveAsk!: () => void;
          const askP = new Promise<void>((r) => (resolveAsk = r));
          let resolveDone!: () => void;
          const doneP = new Promise<void>((r) => (resolveDone = r));
          let answered = false;
          const loop = startLoop({
            cfg,
            stored: null,
            store: null,
            meta: {},
            tag: "page",
            hooks: {
              about: () => null,
              toolStarted: () => {
                started++;
              },
              toolEnded: () => {
                ended++;
              },
            },
          });
          loop.start(cfg, "sys", [askingTool]);
          loop.subscribe((ev) => {
            if (ev.t === "tool" && ev.status === "asking") askId = ev.id;
            if (ev.t === "busy" && !ev.busy) {
              if (!answered && askId) resolveAsk();
              else if (answered) resolveDone();
            }
          });
          loop.prompt('@script [{"tool":"documents","args":{"op":"delete_document"}},{"text":"Understood."}]', null, []);
          await withDeadline(askP, "askP");
          answered = true;
          if (s.how === "deny") {
            if (!loop.answer(askId!, false)) throw new Error("expected deny accepted");
          } else {
            loop.prompt("Never mind.", null, []);
          }
          await withDeadline(doneP, "doneP");
          observe("result", { started, ended });
          return;
        }

        // busy-false-after-asking
        observe("reach", "immediate-answer");
        let ranTool = false;
        const askingTool: AgentTool = {
          name: "documents",
          description: "Docs",
          parameters: Schema.Struct({}),
          asks: () => "Allow action?",
          execute: async () => {
            ranTool = true;
            return { content: [{ type: "text", text: "done" }] };
          },
        };
        const loop = startLoop({ cfg, stored: null, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
        loop.start(cfg, "sys", [askingTool]);
        let askId: string | null = null;
        let acceptedImmediately: boolean | null = null;
        let resolveDone!: () => void;
        const doneP = new Promise<void>((r) => (resolveDone = r));
        loop.subscribe((ev) => {
          if (ev.t === "tool" && ev.status === "asking") askId = ev.id;
          if (ev.t === "busy" && !ev.busy && askId) {
            if (acceptedImmediately === null) {
              acceptedImmediately = loop.answer(askId, s.allow);
              if (!acceptedImmediately) resolveDone();
            } else {
              resolveDone();
            }
          }
        });
        loop.prompt('@script [{"tool":"documents"},{"text":"Ok"}]', null, []);
        await withDeadline(doneP, "immediate-doneP");
        observe("result", { acceptedImmediately, ranTool });
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("AGENTS-RUN-01", "result", res, exp, "startLoop violated runtime contract") ?? pass;
  },
  calibrations: [
    {
      name: "hooks-tool-ended-without-started",
      law: "AGENTS-RUN-01",
      difference: "startLoop violated",
      history: "deny-by-answer",
      corrupt: (trace) => {
        const i = trace.findIndex((o) => o.checkpoint === "result");
        if (i >= 0) trace[i] = { checkpoint: "result", value: { started: 0, ended: 1 } };
        return trace;
      },
    },
  ],
  determinism: true,
});
