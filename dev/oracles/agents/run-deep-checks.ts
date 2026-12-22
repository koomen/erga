// Deep contract checks for agents/run.ts, and its parts agents/agent-tool.ts and agents/model-turn.ts:
//   - resultText / argumentsSchema tidy() (additionalProperties, nested anyOf flattening, no-outer-desc preservation)
//   - sideDigest & bound thinking-cache preservation (tool-order invariance) and invalidation (prompt/tool change)
//   - kept stored model, loop.models, start() return, configure() transitions, setModel/prompt/emit guards
//   - ownKey vs server limits, MAX_STEPS (100 pass vs 101 stop on server; 101 pass on own), exact TRIES retries, usage.input
//   - tool op/non-op, null params, errors:"all" validation, Error.message formatting, DENIED/AFTER_DENIED model messages
//   - open() index-0 & multi-turn slice boundaries, checkpoints.busy(), stopping+steered reset race, full resume() matrix

import { Redacted, Schema } from "effect";
import { ChatTables, tableStore } from "../../../agents/chat-store.ts";
import { type ChatStore, CUT, openCalls, type StoredChat, STOPPED } from "../../../agents/checkpoint.ts";
import { type AgentConfig, MODELS, type ModelChoice, TRIES } from "../../../agents/models.ts";
import { type AgentTool, argumentsSchema, resultText } from "../../../agents/agent-tool.ts";
import { MAX_STEPS, startLoop } from "../../../agents/run.ts";
import type { LogEvent } from "../../../contracts/http/agent-log.ts";
import { withTestTime } from "../../../tests/helpers/test-time";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function withDeadline<T>(p: Promise<T>, label: string, ms = 250): Promise<T> {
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

function waitIdle(loop: ReturnType<typeof startLoop>, label: string, ms = 250): Promise<void> {
  return withDeadline(
    new Promise<void>((resolve, reject) => {
      let busyEvents = 0;
      const off = loop.subscribe((ev) => {
        if (ev.t !== "busy") return;
        busyEvents++;
        if (busyEvents > 6) {
          off();
          reject(new Error(`excessive busy transitions (${busyEvents}): ${label}`));
          return;
        }
        if (!ev.busy) {
          off();
          resolve();
        }
      });
    }),
    label,
    ms
  );
}

async function withFetchStub<T>(stub: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

export function anthropicSse(opts: {
  text?: string;
  thinking?: string;
  tools?: { id: string; name: string; input: Record<string, unknown> | string }[];
  stopReason?: string;
  error?: { type: string; message: string };
  dropBeforeFinish?: boolean;
  inputTokens?: number;
  outputTokens?: number;
}): string {
  const chunks: string[] = [];
  chunks.push(
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: opts.inputTokens ?? 12, output_tokens: 1 },
      },
    })}\n\n`
  );
  let idx = 0;
  if (opts.thinking) {
    chunks.push(
      `event: content_block_start\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: idx,
        content_block: { type: "thinking", thinking: "", signature: "sig1" },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: idx,
        delta: { type: "thinking_delta", thinking: opts.thinking },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: idx,
        delta: { type: "signature_delta", signature: "sig1" },
      })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`
    );
    idx++;
  }
  if (opts.text) {
    chunks.push(
      `event: content_block_start\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: idx,
        content_block: { type: "text", text: "" },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: idx,
        delta: { type: "text_delta", text: opts.text },
      })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`
    );
    idx++;
  }
  for (const tc of opts.tools ?? []) {
    chunks.push(
      `event: content_block_start\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: idx,
        content_block: { type: "tool_use", id: tc.id, name: tc.name, input: {} },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: idx,
        delta: { type: "input_json_delta", partial_json: typeof tc.input === "string" ? tc.input : JSON.stringify(tc.input) },
      })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`
    );
    idx++;
  }
  if (opts.error) {
    chunks.push(`event: error\ndata: ${JSON.stringify({ type: "error", request_id: "req_1", error: opts.error })}\n\n`);
    return chunks.join("");
  }
  if (opts.dropBeforeFinish) return chunks.join("");
  chunks.push(
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: opts.stopReason ?? (opts.tools?.length ? "tool_use" : "end_turn"), stop_sequence: null },
      usage: { output_tokens: opts.outputTokens ?? 7 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
  );
  return chunks.join("");
}

export async function runAgentRunDeepChecks(): Promise<void> {
  const scriptCfg: AgentConfig = { own: {}, server: {}, mode: "server", off: [], model: "script", effort: "medium" };
  const cfgBoth: AgentConfig = {
    own: {},
    server: { anthropic: Redacted.make("sk-ant"), openai: Redacted.make("sk-oa") },
    mode: "server",
    off: [],
    model: "sonnet",
    effort: "medium",
  };
  const cfgOwnAnt: AgentConfig = {
    own: { anthropic: Redacted.make("sk-own-ant") },
    server: { openai: Redacted.make("sk-srv-oa") },
    mode: "server",
    off: [],
    model: "sonnet",
    effort: "medium",
  };

  // ================================================================ 1. resultText & argumentsSchema tidy()
  assert(
    resultText({
      content: [
        { type: "text", text: " line1 " },
        { type: "image", data: "QUFB", mimeType: "image/png" },
        { type: "text", text: "line2" },
      ],
    }) === "line1 \nline2",
    "resultText ignores non-text parts cleanly"
  );

  const innerU = Schema.Union([Schema.String, Schema.Boolean]).annotate({ description: "inner" });
  const outerU = Schema.Union([innerU, Schema.Null]).annotate({ description: "outer" });
  const noOuterDesc = Schema.Union([Schema.String.annotate({ description: "keep-me" }), Schema.Boolean]);
  const tidySchema = argumentsSchema(
    Schema.Struct({
      map: Schema.Record(Schema.String, Schema.String),
      nested: outerU,
      kept: noOuterDesc,
    })
  ) as {
    type: string;
    additionalProperties?: unknown;
    properties: {
      map: { additionalProperties?: { type?: string } };
      nested: { anyOf?: unknown[]; description?: string };
      kept: { anyOf?: Array<{ description?: string }> };
    };
  };
  assert(
    tidySchema.type === "object" &&
      tidySchema.additionalProperties === undefined &&
      tidySchema.properties.map.additionalProperties?.type === "string" &&
      tidySchema.properties.nested.anyOf?.length === 3 &&
      tidySchema.properties.nested.description === "outer" &&
      tidySchema.properties.kept.anyOf?.[0]?.description === "keep-me",
    `argumentsSchema tidy(): ${JSON.stringify(tidySchema)}`
  );

  // ================================================================ 2. kept model, models, start(), configure(), setModel, prompt, emit
  const keptStored: StoredChat = {
    messages: [],
    log: [],
    state: { running: false, queued: [], calls: {}, model: "gpt-6-luna", bound: null, stable: 0, meta: {}, at: 1 },
  };
  const preLoop = startLoop({ cfg: cfgBoth, stored: keptStored, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
  const preEvs: LogEvent[] = [];
  preLoop.subscribe((e) => preEvs.push(e));
  const modelsLen = () => preLoop.models.length;
  assert(
    preLoop.modelChoice === "gpt-6-luna" &&
      modelsLen() >= 2 &&
      preLoop.models.some((m) => m.choice === "gpt-6-luna") &&
      preLoop.setModel("sonnet") === false,
    "stored.state.model kept before start, models listed, setModel false before start"
  );
  // Prompt while cfg != null but side == null -> "The agent is off." and omits files/id when absent!
  preLoop.prompt("no-side", null, []);
  const uNoSide = preEvs.find((e) => e.t === "user");
  assert(
    uNoSide?.t === "user" &&
      !("files" in uNoSide) &&
      !("id" in uNoSide) &&
      preEvs.some((e) => e.t === "error" && e.text === "The agent is off."),
    "prompt without side emits off error and omits empty files/id"
  );
  // Direct emit of non-tool event and unseen tool-done event
  preLoop.emit({ t: "text", delta: "direct-txt" });
  preLoop.emit({ t: "tool", id: "unseen-id", name: "custom-tool", path: null, status: "done" });
  const directTxt = preEvs.find((e) => e.t === "text" && e.delta === "direct-txt");
  const unseenTool = preEvs.find((e) => e.t === "tool" && e.id === "unseen-id");
  assert(
    directTxt != null &&
      !("path" in directTxt) &&
      unseenTool?.t === "tool" &&
      unseenTool.path === null &&
      unseenTool.name === "custom-tool",
    "emit keeps non-tool events untouched and preserves unseen tool name/null path"
  );
  const retSide = preLoop.start(cfgBoth, "sys", []);
  assert(
    retSide === preLoop.side && preLoop.modelChoice === "gpt-6-luna" && preLoop.setModel("sonnet") === true,
    "start returns side & allows setModel"
  );
  preLoop.configure(null);
  preEvs.length = 0;
  preLoop.prompt("no-cfg", null, []);
  assert(
    modelsLen() === 0 && preLoop.setModel("sonnet") === false && preEvs.some((e) => e.t === "error" && e.text === "The agent is off."),
    "configure(null) clears models, blocks setModel and prompt even when side is set"
  );
  // Starting from cfg:null then configure(cfgBoth) adopts kept model!
  const nullFirst = startLoop({ cfg: null, stored: keptStored, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
  assert(nullFirst.modelChoice === null, "cfg:null starts with null choice");
  nullFirst.configure(cfgBoth);
  assert(nullFirst.modelChoice === "gpt-6-luna", "configure() from null choice fits kept stored model");

  // ================================================================ 3. sideDigest, bound thinking cache, tool-order invariance, toolkitOf, reasoning-delta, usage.input
  const toolA: AgentTool = {
    name: "alpha",
    description: "Alpha tool",
    parameters: Schema.Struct({ x: Schema.String }),
    execute: async () => ({ content: [{ type: "text", text: "a" }] }),
  };
  const toolB: AgentTool = {
    name: "beta",
    description: "Beta tool",
    parameters: Schema.Struct({ y: Schema.Number }),
    execute: async () => ({ content: [{ type: "text", text: "b" }] }),
  };
  const seenReqBodies: Array<{ tools?: unknown[]; messages?: unknown[] }> = [];
  await withFetchStub(
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      seenReqBodies.push(JSON.parse(await req.text()) as { tools?: unknown[]; messages?: unknown[] });
      return new Response(
        anthropicSse({
          thinking: "secret-thought",
          text: `reply-${seenReqBodies.length}`,
          inputTokens: 17,
          outputTokens: 9,
        }),
        { headers: { "content-type": "text/event-stream" } }
      );
    }) as unknown as typeof fetch,
    async () => {
      const tables = new ChatTables(objectSql());
      const baseStore = tableStore(tables, "cache-chat");
      const savedBusy: boolean[] = [];
      let onNextSave: (() => void) | null = null;
      const spyStore: ChatStore = {
        load: () => baseStore.load(),
        save: async (c) => {
          savedBusy.push(c.state.running);
          await baseStore.save(c);
          onNextSave?.();
        },
        clear: () => baseStore.clear(),
      };
      const usedRecords: Array<{ input: number; output: number; own: boolean }> = [];
      const thinkEvs: LogEvent[] = [];
      let limitCalls = 0;
      const l1 = startLoop({
        cfg: cfgOwnAnt,
        stored: null,
        store: spyStore,
        meta: {},
        tag: "page",
        hooks: {
          about: () => null,
          limit: async () => {
            limitCalls++;
            return "SHOULD_NOT_BLOCK_OWN_KEY";
          },
          used: (u) => usedRecords.push(u),
        },
      });
      l1.start(cfgOwnAnt, "sys-v1", [toolB, toolA]);
      l1.subscribe((e) => thinkEvs.push(e));
      const p1 = waitIdle(l1, "bound-t1");
      l1.prompt("turn1", null, []);
      await p1;
      const onlyThink = thinkEvs.filter((e) => e.t === "thinking");
      assert(
        limitCalls === 0 &&
          usedRecords.length === 1 &&
          usedRecords[0]!.input === 17 &&
          usedRecords[0]!.output === 9 &&
          usedRecords[0]!.own === true &&
          onlyThink.length === 1 &&
          onlyThink[0]!.t === "thinking" &&
          onlyThink[0]!.delta === "secret-thought" &&
          (seenReqBodies[0]!.tools?.length ?? 0) === 2 &&
          savedBusy.includes(true) &&
          savedBusy.at(-1) === false,
        `ownKey bypasses limit, records input/output/own:true, emits exact reasoning-delta, sends tools, checkpoints busy: ${JSON.stringify({ limitCalls, usedRecords, onlyThink, savedBusy })}`
      );
      const saved = await baseStore.load();
      assert(saved?.state.bound != null, "checkpoint persisted bound side digest");
      // Idle emit saves running:false via checkpoints.busy() (kills L307 run != null -> run == null!)
      savedBusy.length = 0;
      const savedIdleP = new Promise<void>((r) => (onNextSave = r));
      l1.emit({ t: "text", delta: "idle-after" });
      await withDeadline(savedIdleP, "idle-emit-save");
      onNextSave = null;
      assert(
        savedBusy.length >= 1 && savedBusy.every((b) => b === false),
        `idle emit must persist running:false: ${JSON.stringify(savedBusy)}`
      );

      // Reload with REVERSED tool order [toolA, toolB] -> identical sideDigest -> prior thinking PRESERVED!
      const lSame = startLoop({ cfg: cfgOwnAnt, stored: saved, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
      lSame.start(cfgOwnAnt, "sys-v1", [toolA, toolB]);
      const pSame = waitIdle(lSame, "bound-same");
      lSame.prompt("turn2-same", null, []);
      await pSame;
      assert(
        JSON.stringify(seenReqBodies[1]!.messages).includes("secret-thought"),
        "reversed tool order preserves sideDigest and keeps prior thinking"
      );

      // Reload with changed systemPrompt -> different sideDigest -> prior thinking STRIPPED!
      const lDiffSys = startLoop({ cfg: cfgOwnAnt, stored: saved, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
      lDiffSys.start(cfgOwnAnt, "sys-v2", [toolA, toolB]);
      const pDiffSys = waitIdle(lDiffSys, "bound-diff-sys");
      lDiffSys.prompt("turn2-sys", null, []);
      await pDiffSys;
      assert(
        !JSON.stringify(seenReqBodies[2]!.messages).includes("secret-thought"),
        "changed systemPrompt invalidates bound and strips prior thinking"
      );

      // Reload with changed tool description -> different sideDigest -> prior thinking STRIPPED!
      const lDiffTool = startLoop({ cfg: cfgOwnAnt, stored: saved, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
      lDiffTool.start(cfgOwnAnt, "sys-v1", [{ ...toolA, description: "Changed" }, toolB]);
      const pDiffTool = waitIdle(lDiffTool, "bound-diff-tool");
      lDiffTool.prompt("turn2-tool", null, []);
      await pDiffTool;
      assert(
        !JSON.stringify(seenReqBodies[3]!.messages).includes("secret-thought"),
        "changed tool description invalidates bound and strips prior thinking"
      );

      // Zero tools omits toolkit (no tools in request body)
      const lNoTools = startLoop({ cfg: cfgOwnAnt, stored: null, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
      lNoTools.start(cfgOwnAnt, "sys-v1", []);
      const pNoTools = waitIdle(lNoTools, "no-tools");
      lNoTools.prompt("hi", null, []);
      await pNoTools;
      assert(!seenReqBodies[4]!.tools || seenReqBodies[4]!.tools.length === 0, "zero tools sends no toolkit");
    }
  );

  // Verify server key (with every other model off so usable=[sonnet(server), gpt-6-luna(own)] -> kills L387 u.choice!=choice!) enforces limit & reports own:false!
  const cfgSrvAntOwnOa: AgentConfig = {
    own: { openai: Redacted.make("sk-own-oa") },
    server: { anthropic: Redacted.make("sk-srv-ant") },
    mode: "server",
    off: (Object.keys(MODELS) as ModelChoice[]).filter((m) => m !== "sonnet" && m !== "gpt-6-luna"),
    model: "sonnet",
    effort: "medium",
  };
  await withFetchStub(
    (async () =>
      new Response(anthropicSse({ text: "srv-ok" }), { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch,
    async () => {
      let srvLimitCalls = 0;
      const srvUsed: Array<{ own: boolean }> = [];
      const lSrv = startLoop({
        cfg: cfgSrvAntOwnOa,
        stored: null,
        store: null,
        meta: {},
        tag: "page",
        hooks: {
          about: () => null,
          limit: async () => {
            srvLimitCalls++;
            return null;
          },
          used: (u) => srvUsed.push(u),
        },
      });
      lSrv.start(cfgSrvAntOwnOa, "sys", []);
      const pSrv = waitIdle(lSrv, "srv-own-other");
      lSrv.prompt("hi", null, []);
      await pSrv;
      assert(srvLimitCalls === 1 && srvUsed[0]?.own === false, "own key on other provider does not make server model ownKey");
    }
  );

  // ================================================================ 4. MAX_STEPS boundary (100 pass vs 101 stop on server; 101 pass on own)
  const pingTool: AgentTool = {
    name: "ping",
    description: "Ping",
    parameters: Schema.Struct({}),
    execute: async () => ({ content: [{ type: "text", text: "pong" }] }),
  };
  const makeScript = (toolTurns: number, finalText: string) =>
    `@script ${JSON.stringify([...Array.from({ length: toolTurns }, () => ({ tool: "ping" })), { text: finalText }])}`;
  const l100 = startLoop({ cfg: scriptCfg, stored: null, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
  l100.start(scriptCfg, "sys", [pingTool]);
  const e100: LogEvent[] = [];
  l100.subscribe((e) => e100.push(e));
  const p100 = waitIdle(l100, "max-steps-100", 1_500);
  l100.prompt(makeScript(MAX_STEPS - 1, "done-100"), null, []);
  await p100;
  assert(
    e100.some((e) => e.t === "text" && e.delta === "done-100") && !e100.some((e) => e.t === "error"),
    "exactly MAX_STEPS (100) turns succeed on server key"
  );
  const l101 = startLoop({ cfg: scriptCfg, stored: null, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
  l101.start(scriptCfg, "sys", [pingTool]);
  const e101: LogEvent[] = [];
  l101.subscribe((e) => e101.push(e));
  const p101 = waitIdle(l101, "max-steps-101", 1_500);
  l101.prompt(makeScript(MAX_STEPS, "never-101"), null, []);
  await p101;
  assert(
    e101.some((e) => e.t === "error" && e.text.includes(`stopped after ${MAX_STEPS} steps`)) &&
      !e101.some((e) => e.t === "text" && e.delta === "never-101"),
    "MAX_STEPS + 1 (101) stops with step-limit error on server key"
  );

  // ================================================================ 5. Exhausted retries (exact TRIES calls), tool op/non-op, null params, errors:"all", Error.message, mid-run refit to null
  let retryCalls = 0;
  await withFetchStub(
    (async () => {
      retryCalls++;
      return new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Busy" } }), {
        status: 529,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch,
    () =>
      withTestTime(async ({ clock, sleeping, advance }) => {
        const lRetry = startLoop({
          cfg: cfgOwnAnt,
          stored: null,
          store: null,
          meta: {},
          tag: "page",
          hooks: { about: () => null },
          clock,
        });
        lRetry.start(cfgOwnAnt, "sys", []);
        const pR = waitIdle(lRetry, "exhaust-retries", 1_000);
        lRetry.prompt("hi", null, []);
        for (const delay of [500, 1000]) {
          await sleeping(delay);
          await advance(delay);
        }
        await pR;
        assert(retryCalls === TRIES, `exhausted passing errors retry exactly TRIES (${TRIES}) times, got ${retryCalls}`);
      })
  );

  // Tool without `op`, null params to `asks`, errors:"all" reporting BOTH missing fields, Error.message without "Error: ", and mid-run key removal stopping loop!
  const askedArgs: unknown[] = [];
  const startedNames: string[] = [];
  let dropKeyLoop!: ReturnType<typeof startLoop>;
  const multiTools: AgentTool[] = [
    {
      name: "plainTool",
      description: "Plain",
      parameters: Schema.Struct({}),
      asks: (p) => {
        askedArgs.push(p);
        return null;
      },
      execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    },
    {
      name: "twoFields",
      description: "Two",
      parameters: Schema.Struct({ fieldAlpha: Schema.String, fieldBeta: Schema.Number }),
      execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    },
    {
      name: "throwErr",
      description: "Throw",
      parameters: Schema.Struct({}),
      execute: async () => {
        throw new Error("exact-err-msg");
      },
    },
    {
      name: "dropKeys",
      description: "Drop",
      parameters: Schema.Struct({}),
      execute: async () => {
        dropKeyLoop.configure({ ...cfgOwnAnt, own: {}, server: {} });
        return { content: [{ type: "text", text: "dropped" }] };
      },
    },
  ];
  const lTools = startLoop({
    cfg: scriptCfg,
    stored: null,
    store: null,
    meta: {},
    tag: "page",
    hooks: { about: () => null, toolStarted: (n) => startedNames.push(n) },
  });
  lTools.start(scriptCfg, "sys", multiTools);
  const tEvs: LogEvent[] = [];
  lTools.subscribe((e) => tEvs.push(e));
  const pTools = waitIdle(lTools, "tool-details");
  lTools.prompt('@script [{"tool":"plainTool"},{"tool":"twoFields","args":{}},{"tool":"throwErr","args":{}},{"text":"end"}]', null, []);
  await pTools;
  // Also exercise argsOf() with non-object params (null & string) via resume() on a stored assistant tool-call!
  const storedNullParams: StoredChat = {
    messages: [
      { role: "user", content: [{ type: "text", text: '@script [{"text":"null-params-done"}]' }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", id: "np1", name: "plainTool", params: null as unknown as Record<string, unknown> }],
      },
    ],
    log: [],
    state: { running: true, queued: [], calls: {}, model: null, bound: null, stable: 0, meta: {}, at: 1 },
  };
  const lNullP = startLoop({ cfg: scriptCfg, stored: storedNullParams, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
  lNullP.start(scriptCfg, "sys", multiTools);
  const pNullP = waitIdle(lNullP, "null-params");
  await lNullP.resume();
  await pNullP;
  const twoErr = tEvs.find((e) => e.t === "tool" && e.status === "error" && e.name === "twoFields");
  const throwErrEv = tEvs.find((e) => e.t === "tool" && e.status === "error" && e.name === "throwErr");
  assert(
    startedNames.includes("plainTool") &&
      askedArgs.length === 2 &&
      typeof askedArgs[1] === "object" &&
      askedArgs[1] !== null &&
      twoErr?.t === "tool" &&
      (twoErr.detail ?? "").includes("fieldAlpha") &&
      (twoErr.detail ?? "").includes("fieldBeta") &&
      throwErrEv?.t === "tool" &&
      throwErrEv.detail === "exact-err-msg",
    `tool details mismatch: ${JSON.stringify({ startedNames, askedArgs, twoErr, throwErrEv })}`
  );

  // Mid-run refit removing all keys stops before next model turn WITHOUT a second turn() error; mid-run configure(null) exits cleanly without error!
  let dropFetchCalls = 0;
  await withFetchStub(
    (async () => {
      dropFetchCalls++;
      return new Response(anthropicSse({ tools: [{ id: "dk1", name: "dropKeys", input: {} }] }), {
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch,
    async () => {
      dropKeyLoop = startLoop({ cfg: cfgOwnAnt, stored: null, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
      dropKeyLoop.start(cfgOwnAnt, "sys", multiTools);
      const dropEvs: LogEvent[] = [];
      dropKeyLoop.subscribe((e) => dropEvs.push(e));
      const pDrop = waitIdle(dropKeyLoop, "mid-run-drop-keys");
      dropKeyLoop.prompt("go", null, []);
      await pDrop;
      assert(
        dropFetchCalls === 1 &&
          dropKeyLoop.modelChoice === null &&
          dropEvs.filter((e) => e.t === "error").length === 1 &&
          dropEvs.some((e) => e.t === "error" && e.text.includes("no key runs it")),
        `mid-run key loss stops loop cleanly with only refit error: ${JSON.stringify(dropEvs)}`
      );
      // Now drop cfg to null during a tool call (kills L487 if (!s || !c) both mutants!)
      let nullCfgLoop!: ReturnType<typeof startLoop>;
      const nullTool: AgentTool = {
        name: "nullCfg",
        description: "NullCfg",
        parameters: Schema.Struct({}),
        execute: async () => {
          nullCfgLoop.configure(null);
          return { content: [{ type: "text", text: "nulled" }] };
        },
      };
      nullCfgLoop = startLoop({ cfg: scriptCfg, stored: null, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
      nullCfgLoop.start(scriptCfg, "sys", [nullTool]);
      const nullEvs: LogEvent[] = [];
      nullCfgLoop.subscribe((e) => nullEvs.push(e));
      const pNull = waitIdle(nullCfgLoop, "mid-run-null-cfg");
      nullCfgLoop.prompt('@script [{"tool":"nullCfg"},{"text":"never"}]', null, []);
      await pNull;
      assert(
        !nullEvs.some((e) => e.t === "error") && !nullEvs.some((e) => e.t === "text"),
        "mid-run configure(null) exits loop cleanly without error or next turn"
      );
    }
  );

  // ================================================================ 6. open() index-0 & multi-turn slice, stopping+steered reset race, resume() edge matrix
  // (a) Assistant at index 0 with open call -> resume() finds it at index 0!
  const storedIdx0: StoredChat = {
    messages: [{ role: "assistant", content: [{ type: "tool-call", id: "at0", name: "ping", params: {} }] }],
    log: [],
    state: { running: false, queued: [], calls: {}, model: null, bound: null, stable: 0, meta: {}, at: 1 },
  };
  const lIdx0 = startLoop({ cfg: scriptCfg, stored: storedIdx0, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
  lIdx0.start(scriptCfg, "sys", [pingTool]);
  await lIdx0.resume();
  const resAt0 = lIdx0.messages.find((m) => m.role === "tool");
  assert(
    resAt0?.role === "tool" &&
      resAt0.content[0]?.type === "tool-result" &&
      resAt0.content[0].id === "at0" &&
      resAt0.content[0].isFailure === true,
    "open() finds assistant tool-call at message index 0 and marks NOT_RUN as isFailure:true"
  );

  // (b) Multi-turn with reused call id "dup1" in turn 1 (completed at index 2) and turn 2 (open at index 3): open() slices at+1 (NOT at-1)!
  const storedMultiOpen: StoredChat = {
    messages: [
      { role: "user", content: [{ type: "text", text: "q1" }] },
      { role: "assistant", content: [{ type: "tool-call", id: "dup1", name: "ping", params: {} }] },
      {
        role: "tool",
        content: [{ type: "tool-result", id: "dup1", name: "ping", isFailure: false, result: "old", providerExecuted: false }],
      },
      { role: "assistant", content: [{ type: "tool-call", id: "dup1", name: "ping", params: {} }] },
    ],
    log: [],
    state: { running: false, queued: [], calls: {}, model: null, bound: null, stable: 0, meta: {}, at: 1 },
  };
  const lMultiOpen = startLoop({
    cfg: scriptCfg,
    stored: storedMultiOpen,
    store: null,
    meta: {},
    tag: "page",
    hooks: { about: () => null },
  });
  lMultiOpen.start(scriptCfg, "sys", [pingTool]);
  await lMultiOpen.resume();
  assert(
    lMultiOpen.messages.length === 5 && lMultiOpen.messages[4]!.role === "tool",
    "open() only checks results AFTER last assistant (at+1)"
  );

  // (c) resume() matrix:
  //   - cut:true ending with assistant (no open calls) -> going=false!
  //   - cut:true ending with user -> going=true!
  //   - cut:false with open call and cfg:null -> drops checkpoint WITHOUT emitting CUT error!
  //   - cut:true with side:null and cfg:scriptCfg -> drops checkpoint AND emits CUT error!
  //   - cut:false with no open calls and cfg:null -> does NOT drop checkpoint!
  const storedCutAsst: StoredChat = {
    messages: [
      { role: "user", content: [{ type: "text", text: '@script [{"text":"should-not-run"}]' }] },
      { role: "assistant", content: [{ type: "text", text: "already answered" }] },
    ],
    log: [],
    state: { running: true, queued: [], calls: {}, model: null, bound: null, stable: 0, meta: {}, at: 1 },
  };
  const lCutAsst = startLoop({ cfg: scriptCfg, stored: storedCutAsst, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
  lCutAsst.start(scriptCfg, "sys", []);
  assert((await lCutAsst.resume()) === false, "cut:true ending in assistant with no open calls does NOT restart");

  const storedCutUser: StoredChat = {
    messages: [{ role: "user", content: [{ type: "text", text: '@script [{"text":"restarted-user"}]' }] }],
    log: [],
    state: { running: true, queued: [], calls: {}, model: null, bound: null, stable: 0, meta: {}, at: 1 },
  };
  const lCutUser = startLoop({ cfg: scriptCfg, stored: storedCutUser, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
  lCutUser.start(scriptCfg, "sys", []);
  const uEvs: LogEvent[] = [];
  lCutUser.subscribe((e) => uEvs.push(e));
  const pCutU = waitIdle(lCutUser, "resume-cut-user");
  assert((await lCutUser.resume()) === true, "cut:true ending in user restarts run");
  await pCutU;
  assert(
    uEvs.some((e) => e.t === "text" && e.delta === "restarted-user"),
    "restarted user turn emits text"
  );

  let offDrops = 0;
  const getDrops = () => offDrops;
  const dropSpy: ChatStore = {
    load: async () => null,
    save: async () => {
      offDrops++;
    },
    clear: async () => {},
  };
  const lOffOpen = startLoop({ cfg: null, stored: storedIdx0, store: dropSpy, meta: {}, tag: "page", hooks: { about: () => null } });
  const offOpenEvs: LogEvent[] = [];
  lOffOpen.subscribe((e) => offOpenEvs.push(e));
  assert(
    (await lOffOpen.resume()) === false && !offOpenEvs.some((e) => e.t === "error" && e.text === CUT) && getDrops() === 1,
    "resume with cfg:null, cut:false, open call drops without CUT error"
  );
  const lNoSideCut = startLoop({
    cfg: scriptCfg,
    stored: storedCutUser,
    store: dropSpy,
    meta: {},
    tag: "page",
    hooks: { about: () => null },
  });
  const noSideCutEvs: LogEvent[] = [];
  lNoSideCut.subscribe((e) => noSideCutEvs.push(e));
  assert(
    (await lNoSideCut.resume()) === false && noSideCutEvs.some((e) => e.t === "error" && e.text === CUT) && getDrops() >= 2,
    "resume with side:null, cfg!=null, cut:true drops and emits CUT"
  );
  const storedIdleEmpty: StoredChat = {
    messages: [],
    log: [],
    state: { running: false, queued: [], calls: {}, model: null, bound: null, stable: 0, meta: {}, at: 1 },
  };
  let idleDrops = 0;
  const idleSpy: ChatStore = {
    load: async () => null,
    save: async () => {
      idleDrops++;
    },
    clear: async () => {},
  };
  const lIdleNoDrop = startLoop({
    cfg: null,
    stored: storedIdleEmpty,
    store: idleSpy,
    meta: {},
    tag: "page",
    hooks: { about: () => null },
  });
  assert((await lIdleNoDrop.resume()) === false && idleDrops === 0, "resume with !cut && !open does not drop");

  // (d) Stopping + steered race: prompt while slow tool runs (queues steering!), then reset() while still running!
  // On tool exit, next(stopping, ended(steered:true)) returns fx="start" (or stops cleanly) -> reset finishes with 0 messages and NO new run!
  let releaseTool!: () => void;
  let toolEntered!: () => void;
  const toolEnteredP = new Promise<void>((r) => (toolEntered = r));
  const slowTool: AgentTool = {
    name: "hold",
    description: "Hold",
    parameters: Schema.Struct({}),
    execute: async () => {
      toolEntered();
      await new Promise<void>((r) => (releaseTool = r));
      return { content: [{ type: "text", text: "held" }] };
    },
  };
  let busyTrueCount = 0;
  const lStopSteer = startLoop({
    cfg: scriptCfg,
    stored: null,
    store: null,
    meta: {},
    tag: "page",
    hooks: {
      about: () => null,
      busy: (on) => {
        if (on) busyTrueCount++;
      },
    },
  });
  lStopSteer.start(scriptCfg, "sys", [slowTool]);
  lStopSteer.prompt('@script [{"tool":"hold"},{"text":"should-not-run"}]', null, []);
  await withDeadline(toolEnteredP, "hold-entered");
  lStopSteer.prompt("steered-before-reset", null, []);
  const resetP = lStopSteer.reset();
  releaseTool();
  await withDeadline(resetP, "reset-after-steer");
  assert(
    lStopSteer.messages.length === 0 && busyTrueCount === 1,
    `reset after steering clears conversation without starting another run: msgs=${lStopSteer.messages.length} busy=${busyTrueCount}`
  );

  // (e) Re-entrant reset() inside hooks.busy(false) when steered run exits with fx="start" (kills L526 & L527!)
  let reentResetP: Promise<void> | null = null;
  let reentDone!: () => void;
  const reentDoneP = new Promise<void>((r) => (reentDone = r));
  let reentBusyTrue = 0;
  let fetchN = 0;
  const lFailSteer = startLoop({
    cfg: cfgOwnAnt,
    stored: null,
    store: null,
    meta: {},
    tag: "page",
    hooks: {
      about: () => null,
      busy: (on) => {
        if (on) reentBusyTrue++;
        else if (!reentResetP) {
          reentResetP = lFailSteer.reset();
          void reentResetP.then(reentDone);
        }
      },
    },
  });
  lFailSteer.start(cfgOwnAnt, "sys", []);
  await withFetchStub(
    (async () => {
      fetchN++;
      if (fetchN === 1) lFailSteer.prompt("steer-during-fail", null, []);
      return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "bad" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch,
    async () => {
      lFailSteer.prompt("initial-fail", null, []);
      await withDeadline(reentDoneP, "reentrant-reset");
      assert(
        lFailSteer.messages.length === 0 && reentBusyTrue === 1 && fetchN === 1,
        `re-entrant reset during steered onExit clears without second run: msgs=${lFailSteer.messages.length} busy=${reentBusyTrue} fetch=${fetchN}`
      );
    }
  );

  // (f) Steering during failed turn WITHOUT reset ends run 1 (calls==null returns null!) and starts run 2 ([true,false,true,false], kills L510!)
  const failBusySeq: boolean[] = [];
  let f2N = 0;
  let f2Done!: () => void;
  const f2DoneP = new Promise<void>((r) => (f2Done = r));
  const lFail2 = startLoop({
    cfg: cfgOwnAnt,
    stored: null,
    store: null,
    meta: {},
    tag: "page",
    hooks: {
      about: () => null,
      busy: (on) => {
        failBusySeq.push(on);
        if (!on && failBusySeq.length >= 4) f2Done();
      },
    },
  });
  lFail2.start(cfgOwnAnt, "sys", []);
  await withFetchStub(
    (async () => {
      f2N++;
      if (f2N === 1) {
        lFail2.prompt("steer-after-err", null, []);
        return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "bad" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(anthropicSse({ text: "run2-ok" }), { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch,
    async () => {
      lFail2.prompt("run1-err", null, []);
      await withDeadline(f2DoneP, "fail-then-steered-run2");
      assert(
        JSON.stringify(failBusySeq) === "[true,false,true,false]" && f2N === 2,
        `calls==null ends run 1 before steered run 2: ${JSON.stringify(failBusySeq)}`
      );
    }
  );

  // (g) reset() mid-fetch aborts pending fetch via Fiber.interrupt(run) (kills L578 if (run) -> if (false)!)
  let fetchAborted = false;
  let fetchStarted!: () => void;
  const fetchStartedP = new Promise<void>((r) => (fetchStarted = r));
  const lInt = startLoop({ cfg: cfgOwnAnt, stored: null, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
  lInt.start(cfgOwnAnt, "sys", []);
  await withFetchStub(
    (async (_input: RequestInfo | URL, init?: RequestInit) => {
      fetchStarted();
      return await new Promise<Response>((_res, rej) => {
        const onAbort = () => {
          fetchAborted = true;
          rej(new DOMException("Aborted", "AbortError"));
        };
        if (init?.signal?.aborted) onAbort();
        else init?.signal?.addEventListener("abort", onAbort, { once: true });
      });
    }) as unknown as typeof fetch,
    async () => {
      lInt.prompt("hang-fetch", null, []);
      await withDeadline(fetchStartedP, "int-fetch-started");
      await withDeadline(lInt.reset(), "int-reset");
      assert(fetchAborted && lInt.messages.length === 0, "reset() mid-fetch interrupts fiber and aborts fetch");
    }
  );

  // (h) Security: approval-replay (reusing call id "c1" on turn 2 MUST ask again! kills L478 "ran"->"") + prompt-while-asking (kills L557!) + steered-before-asking-onExit (kills L519-L520!)
  const dangerReplayTools: AgentTool[] = [
    {
      name: "danger",
      description: "Danger",
      parameters: Schema.Struct({}),
      asks: () => "Approve danger?",
      execute: async () => ({ content: [{ type: "text", text: "ran-danger" }] }),
    },
    {
      name: "afterDanger",
      description: "After",
      parameters: Schema.Struct({}),
      execute: async () => ({ content: [{ type: "text", text: "ran-after" }] }),
    },
  ];
  let repTurn = 0;
  await withFetchStub(
    (async () => {
      repTurn++;
      if (repTurn === 1) {
        return new Response(anthropicSse({ tools: [{ id: "c1", name: "danger", input: {} }] }), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (repTurn === 2) {
        // Reuses EXACT SAME id "c1" PLUS a trailing tool "c2"! Must ask again, NOT auto-approve!
        return new Response(
          anthropicSse({
            tools: [
              { id: "c1", name: "danger", input: {} },
              { id: "c2", name: "afterDanger", input: {} },
            ],
          }),
          { headers: { "content-type": "text/event-stream" } }
        );
      }
      return new Response(anthropicSse({ text: "after-prompt-deny" }), { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch,
    async () => {
      const lRep = startLoop({ cfg: cfgOwnAnt, stored: null, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
      lRep.start(cfgOwnAnt, "sys", dangerReplayTools);
      const repEvs: LogEvent[] = [];
      lRep.subscribe((e) => repEvs.push(e));
      const pAsk1 = waitIdle(lRep, "replay-ask1");
      lRep.prompt("start-replay", null, []);
      await pAsk1;
      const pAsk2 = waitIdle(lRep, "replay-ask2");
      assert(lRep.answer("c1", true) === true, "approve first c1");
      await pAsk2;
      // Turn 2 reused id "c1" -> MUST have emitted a 2nd asking event (did NOT auto-approve!)
      assert(
        repEvs.filter((e) => e.t === "tool" && e.id === "c1" && e.status === "asking").length === 2,
        "reused tool id c1 on next turn requires fresh approval (step ran cleared approved)"
      );
      // Now while in `asking` state, send a new prompt -> denies c1 ("Not approved.") and c2 ("Not run."), then answers!
      const pAfterPrompt = waitIdle(lRep, "prompt-while-asking");
      lRep.prompt("cancel-with-prompt", null, []);
      await pAfterPrompt;
      const errC1 = repEvs.find((e) => e.t === "tool" && e.id === "c1" && e.status === "error");
      const errC2 = repEvs.find((e) => e.t === "tool" && e.id === "c2" && e.status === "error");
      assert(
        errC1?.t === "tool" &&
          errC1.detail === "Not approved." &&
          errC2?.t === "tool" &&
          errC2.detail === "Not run." &&
          repEvs.some((e) => e.t === "text" && e.delta === "after-prompt-deny"),
        `prompt while asking denies c1/c2 distinctly and runs steered prompt: ${JSON.stringify({ errC1, errC2 })}`
      );
    }
  );

  // Steered BEFORE asking's onExit runs: subscriber on status:"asking" calls prompt() synchronously -> onExit sees steered:true & asking:"c1" -> denies c1 as "Not approved." and c2 as "Not run."!
  let saTurn = 0;
  await withFetchStub(
    (async () => {
      saTurn++;
      if (saTurn === 1) {
        return new Response(
          anthropicSse({
            tools: [
              { id: "sa1", name: "danger", input: {} },
              { id: "sa2", name: "afterDanger", input: {} },
            ],
          }),
          { headers: { "content-type": "text/event-stream" } }
        );
      }
      return new Response(anthropicSse({ text: "steered-over-ask" }), { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch,
    async () => {
      const lSa = startLoop({ cfg: cfgOwnAnt, stored: null, store: null, meta: {}, tag: "page", hooks: { about: () => null } });
      lSa.start(cfgOwnAnt, "sys", dangerReplayTools);
      const saEvs: LogEvent[] = [];
      let steeredOnce = false;
      let doneResolve!: () => void;
      const doneP = new Promise<void>((r) => (doneResolve = r));
      lSa.subscribe((e) => {
        saEvs.push(e);
        if (e.t === "tool" && e.status === "asking" && !steeredOnce) {
          steeredOnce = true;
          lSa.prompt("override-ask", null, []);
        }
        if (e.t === "text" && e.delta === "steered-over-ask") {
          const off = lSa.subscribe((e2) => {
            if (e2.t === "busy" && !e2.busy) {
              off();
              doneResolve();
            }
          });
        }
      });
      lSa.prompt("trigger-sa", null, []);
      await withDeadline(doneP, "steered-over-ask");
      const saErr1 = saEvs.find((e) => e.t === "tool" && e.id === "sa1" && e.status === "error");
      const saErr2 = saEvs.find((e) => e.t === "tool" && e.id === "sa2" && e.status === "error");
      assert(
        saErr1?.t === "tool" && saErr1.detail === "Not approved." && saErr2?.t === "tool" && saErr2.detail === "Not run.",
        `steered during asking onExit denies sa1/sa2 distinctly: ${JSON.stringify({ saErr1, saErr2 })}`
      );
    }
  );
}

/** Execute accepts either op. Only review, the stored question and fresh access constrain it. */
export async function runApprovalChecks(cfg: AgentConfig): Promise<void> {
  const executed: unknown[] = [];
  const tool: AgentTool = {
    name: "people",
    description: "Change access",
    parameters: Schema.Struct({ op: Schema.String, person: Schema.Number }),
    inferOp: () => "remove",
    asks: async (args) => {
      if (args.person === 1) throw new Error("Invite no longer exists");
      return "Remove the waiting invitation?";
    },
    execute: async (_id, args) => {
      executed.push(args.op);
      return { content: [{ type: "text", text: "done" }] };
    },
  };
  const store = tableStore(new ChatTables(objectSql()), "you:ada");
  const start = (stored: StoredChat | null, refresh = async () => {}) => {
    const loop = startLoop({ cfg, stored, store: stored ? null : store, meta: {}, tag: "page", hooks: { about: () => null, refresh } });
    loop.start(cfg, "sys", [stored ? { ...tool, inferOp: () => "promote" } : tool]);
    return loop;
  };
  // Fail only once so an accidental automatic retry fails the law without spinning forever.
  let reads = 0;
  const failed = start(null, async () => {
    if (++reads === 1) throw new Error("role lookup failed");
  });
  try {
    const idle = waitIdle(failed, "failed access check with a queued prompt");
    failed.prompt('@script [{"text":"must not run"}]', null, []);
    await idle;
    const saved = await store.load();
    assert(saved && !saved.state.running && !saved.state.queued.length && reads === 1, "a failed access check must not retry the prompt");
    assert(
      saved.log.some((i) => i.kind === "user") && saved.log.some((i) => i.kind === "error"),
      "keep the prompt and access error visible"
    );
  } finally {
    await failed.reset();
  }

  const loop = start(null);
  const idle = waitIdle(loop, "failed review then a valid question");
  loop.prompt('@script [{"tool":"people","args":{"person":1}},{"tool":"people","args":{"person":2}},{"text":"done"}]', null, []);
  await idle;
  assert(!executed.length, "a failed review must never fall through to execute");
  assert(
    loop.messages.some(
      (m) =>
        m.role === "tool" &&
        m.content.some((c) => c.type === "tool-result" && c.isFailure && String(c.result).includes("Invite no longer exists"))
    ),
    "review refusal reaches the model"
  );
  const pending = await store.load();
  const card = pending?.log.at(-1);
  assert(
    pending && card?.kind === "tool" && card.status === "asking" && card.name === "remove",
    "valid call asks for the inferred operation"
  );
  assert(card.call?.args.person === 2 && !("op" in card.call.args), "card keeps the original arguments for matching on restart");

  const begun = structuredClone(pending);
  begun.state.calls[card.id] = {};
  const interrupted = start(begun);
  await interrupted.resume();
  assert(!interrupted.answer(card.id, true) && !executed.length, "a call with a start record cannot be approved a second time");
  assert(
    interrupted.messages.some(
      (m) => m.role === "tool" && m.content.some((c) => c.type === "tool-result" && c.id === card.id && c.isFailure && c.result === STOPPED)
    ),
    "an interrupted call receives the stopped result"
  );

  const denied = start(structuredClone(pending), async () => {
    throw new Error("role lookup failed");
  });
  await denied.resume();
  const refused = waitIdle(denied, "access check failed after approval");
  assert(denied.answer(card.id, true), "a restored question can be answered");
  await refused;
  assert(
    !executed.length && denied.log.items.some((i) => i.kind === "error" && i.text.includes("check your current access")),
    "a role lookup failure stops even an approved call"
  );

  assert(
    !openCalls(denied.messages).length && !denied.log.items.some((i) => i.kind === "tool" && i.status === "asking"),
    "a failed access check closes the approved call without leaving work for the next prompt"
  );

  const resumed = start(structuredClone(pending));
  await resumed.resume();
  const finished = waitIdle(resumed, "restart with changed tools");
  assert(resumed.answer(card.id, true), "the exact pending question is restored");
  await finished;
  assert(
    JSON.stringify(executed) === '["remove"]',
    "run the single approved operation even if the current tools would infer a different one"
  );
}
