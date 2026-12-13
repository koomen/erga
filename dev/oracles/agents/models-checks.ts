// Deep behavioral & provider-contract checks for agents/models.ts.
import { Effect, Redacted, Stream } from "effect";
import { AiError, LanguageModel, Prompt, type Response as AiResponse, Tool } from "effect/ai";
import {
  type AgentConfig,
  agentSettingsFrom,
  cutShort,
  DEFAULT_MODEL,
  descriptionKey,
  fit,
  fitPictures,
  type KeySource,
  languageModel,
  messagesFor,
  modelError,
  pageModel,
  passing,
  thinkingFrom,
} from "../../../agents/models.ts";
import type { FixedHistory } from "../index.ts";

export type ModelsDeepCase =
  | "models-settings-fit-and-description"
  | "models-providers-and-page-model"
  | "models-messages-and-thinking-from"
  | "models-fit-pictures-and-errors"
  | "models-script-and-cut-short";

export const MODELS_DEEP_CASES: readonly FixedHistory<ModelsDeepCase>[] = [
  { name: "models-settings-fit-and-description", history: "models-settings-fit-and-description" },
  { name: "models-providers-and-page-model", history: "models-providers-and-page-model" },
  { name: "models-messages-and-thinking-from", history: "models-messages-and-thinking-from" },
  { name: "models-fit-pictures-and-errors", history: "models-fit-pictures-and-errors" },
  { name: "models-script-and-cut-short", history: "models-script-and-cut-short" },
];

export function check(cond: unknown, label: string): void {
  if (!cond) throw new Error(`assertion failed: ${label}`);
}

export async function runModelsDeepCase(kind: ModelsDeepCase): Promise<boolean> {
  if (kind === "models-settings-fit-and-description") {
    // 1. fit(): wanted=null uses cfg.model when non-script, DEFAULT_MODEL when script
    const sonnetCfg: AgentConfig = {
      own: {},
      server: { anthropic: Redacted.make("sk-ant") },
      mode: "server",
      off: [],
      model: "sonnet",
      effort: "high",
    };
    check(
      fit(sonnetCfg, null) === "sonnet" &&
        fit(sonnetCfg, "haiku") === "haiku" &&
        fit({ ...sonnetCfg, model: "script" }, null) === DEFAULT_MODEL,
      "fit() respects explicit wanted, non-script cfg.model, and DEFAULT_MODEL for script"
    );

    // 2. agentSettingsFrom: dir && login guard, exact config keys, non-string env ignored, empty keys omitted, non-script effort preserved, Error vs string logging
    let personKeysCalls = 0;
    const seenConfigKeys: string[] = [];
    const noLoginDir: KeySource = {
      credentials: { opened: async (p) => ({ key: p === "anthropic" ? "" : null, unreadable: false }) },
      personKeys: {
        opened: async () => {
          personKeysCalls++;
          return { anthropic: "" };
        },
      },
      config: {
        get: async (k) => {
          seenConfigKeys.push(k);
          return k === "agent_models_off" ? ["haiku"] : "server";
        },
      },
    };
    const cfgNoLogin = await agentSettingsFrom(
      { ERGA_AGENT_MODEL: "sonnet", ERGA_AGENT_EFFORT: "high", ANTHROPIC_API_KEY: 12345, OPENAI_API_KEY: "sk-oa" },
      noLoginDir
    );
    check(
      !("missing" in cfgNoLogin) &&
        personKeysCalls === 0 &&
        seenConfigKeys.includes("agent_keys") &&
        seenConfigKeys.includes("agent_models_off") &&
        cfgNoLogin.effort === "high" &&
        cfgNoLogin.model === "sonnet" &&
        !("anthropic" in cfgNoLogin.server) &&
        Redacted.value(cfgNoLogin.server.openai!) === "sk-oa" &&
        JSON.stringify(cfgNoLogin.off) === '["haiku"]',
      "agentSettingsFrom skips personKeys without login, reads agent_models_off, ignores non-string/empty keys, and keeps non-script effort"
    );

    const cfgWithEmptyOwn = await agentSettingsFrom({ OPENAI_API_KEY: "sk-oa" }, noLoginDir, "ada");
    check(
      !("missing" in cfgWithEmptyOwn) && personKeysCalls === 1 && !("anthropic" in cfgWithEmptyOwn.own),
      "agentSettingsFrom omits empty own keys from cfg.own"
    );

    // Flaky credentials & personKeys throwing Error vs raw string
    const logs: string[] = [];
    const realLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    try {
      let credCount = 0;
      const errDir: KeySource = {
        credentials: {
          opened: async () => {
            credCount++;
            if (credCount === 1) throw new Error("cred-boom");
            throw "cred-str-boom";
          },
        },
        personKeys: {
          opened: async () => {
            throw "pk-str-boom";
          },
        },
        config: { get: async () => undefined },
      };
      await agentSettingsFrom({ ANTHROPIC_API_KEY: "sk-env" }, errDir, "ada");
      const errDir2: KeySource = {
        credentials: { opened: async () => ({ key: null, unreadable: false }) },
        personKeys: {
          opened: async () => {
            throw new Error("pk-err-boom");
          },
        },
        config: { get: async () => undefined },
      };
      await agentSettingsFrom({ ANTHROPIC_API_KEY: "sk-env" }, errDir2, "ada");
      check(
        logs.some((l) => l.includes("cred-boom") && !l.includes("Error: cred-boom")) &&
          logs.some((l) => l.includes("cred-str-boom")) &&
          logs.some((l) => l.includes("pk-str-boom")) &&
          logs.some((l) => l.includes("pk-err-boom") && !l.includes("Error: pk-err-boom")),
        "agentSettingsFrom logs Error.message and raw values cleanly on store read errors"
      );
    } finally {
      console.log = realLog;
    }

    // 3. descriptionKey: returns "" for script model even with server key; returns key for real model or missing cfg with server key
    const descScript = await descriptionKey(async () => ({ ...sonnetCfg, model: "script" }));
    const descReal = await descriptionKey(async () => sonnetCfg);
    const descMissingWithKey = await descriptionKey(async () => ({ missing: "own", server: { anthropic: Redacted.make("sk-m") } }));
    check(
      descScript === "" && descReal === "sk-ant" && descMissingWithKey === "sk-m",
      "descriptionKey returns '' for script, server key for real model and missing-with-server"
    );
    return true;
  }

  if (kind === "models-providers-and-page-model") {
    const realFetch = globalThis.fetch;
    const seen: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const rawBody = await req.text();
      seen.push({ url: req.url, headers: req.headers, body: (rawBody ? JSON.parse(rawBody) : {}) as Record<string, unknown> });
      return new Response(JSON.stringify({ error: { message: "stop" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    try {
      const cfg: AgentConfig = {
        own: {},
        server: {
          anthropic: Redacted.make("sk-ant"),
          openai: Redacted.make("sk-oa"),
          openrouter: Redacted.make("sk-or"),
          google: Redacted.make("sk-gg"),
        },
        mode: "server",
        off: [],
        model: "sonnet",
        effort: "low",
      };
      const tk = {
        tools: {
          ping: Tool.dynamic("ping", {
            description: "p",
            parameters: { type: "object", properties: { opt: { type: "string" } } } as never,
          }),
        },
        handle: () => Effect.die("no"),
      };
      const askWithTools = (layer: ReturnType<typeof languageModel>, withTools = true) =>
        Effect.runPromise(
          LanguageModel.generateText({
            prompt: Prompt.make([{ role: "user", content: [{ type: "text", text: "hi" }] }]),
            ...(withTools ? { toolkit: tk as never, disableToolCallResolution: true } : {}),
          }).pipe(Effect.provide(layer), Effect.result)
        );

      // failing() exact module/method & scriptModel(choice=null) label="script"
      const failRes = await askWithTools(languageModel({ ...cfg, server: {} }, "sonnet"), false);
      const failErr = failRes._tag === "Failure" && AiError.isAiError(failRes.failure) ? failRes.failure : null;
      const scriptNullRes = await Effect.runPromise(
        LanguageModel.generateText({
          prompt: Prompt.make([{ role: "user", content: [{ type: "text", text: '@script [{"model":true}]' }] }]),
        }).pipe(Effect.provide(languageModel(cfg, null)), Effect.result)
      );
      check(
        failErr?.module === "erga" &&
          failErr?.method === "streamText" &&
          scriptNullRes._tag === "Success" &&
          scriptNullRes.success.text === "script",
        "failing() tags module='erga'/method='streamText' and languageModel(cfg, null) uses 'script' label"
      );

      // Non-fast Anthropic, non-fast OpenAI (effort=low), OpenRouter, Google (effort=xhigh), plus pageModel non-fast Anthropic & OpenAI
      seen.length = 0;
      await askWithTools(languageModel(cfg, "sonnet"));
      await askWithTools(languageModel(cfg, "gpt-6.2-sol"));
      await askWithTools(languageModel(cfg, "kimi-k3"));
      await askWithTools(languageModel({ ...cfg, effort: "xhigh" }, "gemini-4-neon"));
      await askWithTools(languageModel({ ...cfg, effort: "xhigh" }, "gemini-3.8-flash"));
      await askWithTools(pageModel(cfg, "sonnet", 128)!, false);
      await askWithTools(pageModel(cfg, "gpt-6.2-sol", 128)!, false);
      await askWithTools(pageModel(cfg, "kimi-k3", 128)!, false);
      await askWithTools(pageModel(cfg, "gemini-4-neon", 128)!, false);

      const [antLm, oaLm, orLm, ggLm, ggFlashXhigh, antPg, oaPg, orPg, ggPg] = seen;
      const antThinking = antLm!.body.thinking as {
        type?: string;
        display?: string;
        block_binding?: { prefix_mismatch_behavior?: string };
      };
      const antBeta = antLm!.headers.get("anthropic-beta");
      const antPgBeta = antPg!.headers.get("anthropic-beta");
      const oaTools = oaLm!.body.tools as Array<{ strict?: boolean }> | undefined;
      const orTools = orLm!.body.tools as Array<{ function?: { strict?: boolean }; strict?: boolean }> | undefined;
      const ggTools = ggLm!.body.tools as Array<{ function?: { strict?: boolean }; strict?: boolean }> | undefined;
      check(
        antLm!.url.includes("anthropic.com") &&
          antLm!.body.speed === undefined &&
          antThinking?.type === "adaptive" &&
          antThinking?.display === "summarized" &&
          antThinking?.block_binding?.prefix_mismatch_behavior === "drop_block" &&
          antBeta === "thinking-binding-controls-2026-08-01" &&
          oaLm!.body.store === false &&
          oaLm!.body.service_tier === undefined &&
          (oaLm!.body.reasoning as { effort?: string })?.effort === "low" &&
          oaTools?.[0]?.strict !== true &&
          orLm!.url.includes("openrouter.ai") &&
          orTools?.[0]?.function?.strict !== true &&
          orTools?.[0]?.strict !== true &&
          ggLm!.url.includes("generativelanguage.googleapis.com") &&
          ggLm!.body.reasoning_effort === "xhigh" &&
          ggFlashXhigh!.body.reasoning_effort === "high" &&
          ggTools?.[0]?.function?.strict !== true &&
          antPg!.body.speed === undefined &&
          antPg!.body.max_tokens === 128 &&
          antPgBeta === null &&
          oaPg!.body.store === false &&
          oaPg!.body.service_tier === undefined &&
          orPg!.url.includes("openrouter.ai") &&
          ggPg!.body.reasoning_effort === "low",
        "languageModel and pageModel emit exact provider URLs, headers, non-fast flags, store=false, strict=false, adaptive thinking, and efforts"
      );
    } finally {
      globalThis.fetch = realFetch;
    }
    return true;
  }

  if (kind === "models-messages-and-thinking-from") {
    // 1. thinkingFrom(): strips ONLY Anthropic reasoning before `from` on assistant array messages
    const tfInput = [
      { role: "user", content: [{ type: "reasoning", text: "u", options: { anthropic: { info: 1 } } }] },
      { role: "assistant", content: "plain-string" },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "ant-old", options: { anthropic: { info: { sig: "s" } } } },
          { type: "reasoning", text: "ant-null", options: { anthropic: { info: null } } },
          { type: "reasoning", text: "oa-old", options: { openai: { itemId: "i1" } } },
          { type: "text", text: "keep-old" },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "ant-new", options: { anthropic: { info: { sig: "s2" } } } },
          { type: "text", text: "keep-new" },
        ],
      },
    ];
    const tfOut = thinkingFrom(tfInput, 3);
    const oldAsst = tfOut[2]!.content as Array<{ type: string; text?: string }>;
    const newAsst = tfOut[3]!.content as Array<{ type: string; text?: string }>;
    check(
      (tfOut[0]!.content as unknown[]).length === 1 &&
        tfOut[1]!.content === "plain-string" &&
        !oldAsst.some((p) => p.text === "ant-old") &&
        oldAsst.some((p) => p.text === "ant-null") &&
        oldAsst.some((p) => p.text === "oa-old") &&
        oldAsst.some((p) => p.text === "keep-old") &&
        newAsst.some((p) => p.text === "ant-new"),
      "thinkingFrom strips only Anthropic reasoning with non-null info on assistant array messages before index `from`"
    );

    // 2. messagesFor across ALL 4 providers: ownReasoning, whitespace filtering, trailing reasoning pop, 64-char ID dedup + reuse on tool-result, OpenRouter data: prefixing, Chat Completions tool image extraction & flush ordering
    const long64 = "a".repeat(64);
    const idRaw1 = `${long64}!`;
    const idRaw2 = `${long64}?`;
    const sample = [
      { role: "user", content: "   \n\t  " }, // whitespace string dropped!
      { role: "user", content: "hello-str" }, // non-empty string kept!
      {
        role: "user",
        content: [
          { type: "text", text: "   " }, // empty text part dropped!
          { type: "text", id: "bad!id", text: "u-text" }, // non-tool id NOT rewritten!
          { type: "file", mediaType: "image/png", data: "RAWB64" }, // OpenRouter adds data: prefix!
          { type: "file", mediaType: "application/pdf", data: "PDFB64" }, // non-image NOT prefixed!
          { type: "file", mediaType: "image/png", data: new Uint8Array([1, 2]) }, // non-string NOT prefixed!
          { type: "reasoning", text: "user-trail", options: { anthropic: { info: 1 } } }, // non-assistant trailing reasoning NOT popped!
        ],
      },
      {
        role: "assistant",
        content: [{ type: "reasoning", text: "only-reason", options: { anthropic: { info: 1 } } }], // becomes empty after trailing pop -> message dropped!
      },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "ant-ok", options: { anthropic: { info: 1 } } },
          { type: "reasoning", text: "ant-no", options: { anthropic: { info: null } } },
          { type: "reasoning", text: "oa-ok", options: { openai: { itemId: "rs_1" } } },
          { type: "reasoning", text: "gg-ok", options: { "openai-compat": { reasoningField: "reasoning_content" } } },
          { type: "reasoning", text: "or-ok", options: { openrouter: { x: 1 } } },
          { type: "tool-call", id: idRaw1, name: "f1", params: {} },
          { type: "tool-call", id: idRaw2, name: "f2", params: {} },
          { type: "reasoning", text: "trailing-ant", options: { anthropic: { info: 1 } } }, // trailing reasoning popped!
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: idRaw1,
            name: "f1",
            modelOutput: [
              { type: "text", text: "   " },
              { type: "text", text: "res1" },
              { type: "file", mediaType: "image/png", data: "TOOLIMG" },
              { type: "file", mediaType: "application/pdf", data: "TOOLPDF" },
            ],
          },
          { type: "tool-result", id: idRaw2, name: "f2" },
        ],
      },
      { role: "tool", content: [{ type: "tool-result", id: "c3", name: "f3", modelOutput: [{ type: "text", text: "res3" }] }] },
      { role: "user", content: [{ type: "text", text: "after-tools-arr" }] },
      { role: "user", content: "after-tools-str" },
    ];

    const cOut = messagesFor("opus", sample);
    const cUser = cOut[1]!.content as Array<{ type: string; id?: string; text?: string; data?: unknown }>;
    const cAsst = cOut[2]!.content as Array<{ type: string; id?: string; text?: string }>;
    const cTool = cOut[3]!.content as Array<{ type: string; id?: string; modelOutput?: Array<{ type: string; text?: string }> }>;
    const cCallIds = cAsst.filter((p) => p.type === "tool-call").map((p) => p.id!);
    const cResIds = cTool.filter((p) => p.type === "tool-result").map((p) => p.id!);
    check(
      cOut.length === 7 &&
        cOut[0]!.content === "hello-str" &&
        cUser.some((p) => p.type === "text" && p.id === "bad!id" && p.text === "u-text") &&
        !cUser.some((p) => p.type === "text" && p.text?.trim() === "") &&
        cUser.at(-1)?.type === "reasoning" &&
        cUser.some((p) => p.type === "file" && p.data === "RAWB64") &&
        cAsst
          .filter((p) => p.type === "reasoning")
          .map((p) => p.text)
          .join(",") === "ant-ok" &&
        cAsst.at(-1)?.type !== "reasoning" &&
        cCallIds[0] === long64 &&
        cCallIds[1]!.length === 64 &&
        cCallIds[1]!.endsWith("_2") &&
        cResIds[0] === cCallIds[0] &&
        cResIds[1] === cCallIds[1] &&
        !cTool[0]!.modelOutput!.some((o) => o.type === "text" && o.text?.trim() === "") &&
        !cOut.some((m) => JSON.stringify(m).includes("Attached image(s)")),
      "messagesFor(opus) filters Anthropic reasoning, trims empty text/turns, pops trailing assistant reasoning, maps <=64-char unique IDs across calls & results, and does not extract tool images"
    );

    const oaOut = messagesFor("gpt-6.2-sol", sample);
    const oaAsst = oaOut[2]!.content as Array<{ type: string; id?: string; text?: string }>;
    check(
      oaAsst
        .filter((p) => p.type === "reasoning")
        .map((p) => p.text)
        .join(",") === "oa-ok" &&
        oaAsst.find((p) => p.type === "tool-call")!.id === idRaw1 &&
        !oaOut.some((m) => JSON.stringify(m).includes("Attached image(s)")),
      "messagesFor(openai) keeps only OpenAI reasoning, preserves raw tool IDs, and does not extract tool images"
    );

    const ggOut = messagesFor("gemini-4-neon", sample);
    // Tool images from tool #1 wait across consecutive tool #2, then flush BEFORE "after-tools-arr"!
    const ggFlushIdx = ggOut.findIndex((m) => Array.isArray(m.content) && JSON.stringify(m.content).includes("Attached image(s)"));
    const ggAfterIdx = ggOut.findIndex((m) => Array.isArray(m.content) && JSON.stringify(m.content).includes("after-tools-arr"));
    const ggFlushParts = ggOut[ggFlushIdx]!.content as Array<{ type: string; text?: string; mediaType?: string; data?: string }>;
    check(
      ggFlushIdx === ggAfterIdx - 1 &&
        ggFlushParts[0]!.type === "text" &&
        ggFlushParts[0]!.text === "Attached image(s) from the tool result above:" &&
        ggFlushParts.length === 2 &&
        ggFlushParts[1]!.mediaType === "image/png" &&
        ggFlushParts[1]!.data === "TOOLIMG",
      "messagesFor(google) batches consecutive tool images and flushes only image/* parts before the next non-tool array message without data: prefix"
    );

    const orOut = messagesFor("kimi-k3", sample);
    const orUser = orOut[1]!.content as Array<{ type: string; mediaType?: string; data?: unknown }>;
    const orFlush = orOut.find((m) => Array.isArray(m.content) && JSON.stringify(m.content).includes("Attached image(s)"))!
      .content as Array<{ type: string; data?: string }>;
    check(
      orUser.some((p) => p.mediaType === "image/png" && p.data === "data:image/png;base64,RAWB64") &&
        orUser.some((p) => p.mediaType === "application/pdf" && p.data === "PDFB64") &&
        orUser.some((p) => p.data instanceof Uint8Array) &&
        orFlush.some((p) => p.data === "data:image/png;base64,TOOLIMG"),
      "messagesFor(openrouter) adds data: URL prefix only to raw base64 string image parts (including modelOutput)"
    );
    return true;
  }

  if (kind === "models-fit-pictures-and-errors") {
    // 1. fitPictures: exact data thresholds (high.data hit vs +1, low.data stop), non-image / non-string / string-content / cut boundary (`i < cut` vs `i <= cut`)
    const mb8 = 8 * 1024 * 1024;
    const chunk8 = "A".repeat(mb8);
    const chunk8Plus1 = `${chunk8}B`;
    // 6 * 8 MB = exact 48 MB (PICTURES.high.data), each <= 10 MB PICTURE.data -> NO eviction!
    const atHigh = [
      {
        role: "user",
        content: [
          { type: "file", mediaType: "image/png", data: chunk8 },
          { type: "file", mediaType: "image/png", data: chunk8 },
          { type: "file", mediaType: "image/png", data: chunk8 },
          { type: "file", mediaType: "application/pdf", data: chunk8 },
          { type: "text", mediaType: "image/png", data: chunk8 },
          { type: "file", mediaType: "image/png", data: new Uint8Array(8) },
        ],
      },
      {
        role: "user",
        content: [
          { type: "file", mediaType: "image/png", data: chunk8 },
          { type: "file", mediaType: "image/png", data: chunk8 },
          { type: "file", mediaType: "image/png", data: chunk8 },
        ],
      },
    ];
    check(fitPictures(atHigh) === atHigh, "fitPictures keeps images at exact PICTURES.high.data and ignores non-image/non-string files");

    // 1 * (8 MB + 1) + 5 * 8 MB = 48 MB + 1 -> evicts 3 images leaving exact 3 * 8 MB = 24 MB (PICTURES.low.data)!
    const overHigh = [
      { role: "user", content: "plain-str-msg" },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "before-cut" },
          { type: "text", text: "t0" },
        ],
      },
      {
        role: "user",
        content: [
          { type: "file", mediaType: "image/png", data: chunk8Plus1 },
          { type: "file", mediaType: "image/png", data: chunk8 },
          { type: "file", mediaType: "image/png", data: chunk8 },
        ],
      },
      { role: "tool", content: [{ type: "tool-result", id: "t1", name: "x" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "at-cut" },
          {
            type: "tool-result",
            id: "t2",
            name: "v",
            modelOutput: [
              { type: "file", mediaType: "image/png", data: chunk8 },
              { type: "file", mediaType: "image/png", data: chunk8 },
              { type: "file", mediaType: "image/png", data: chunk8 },
            ],
          },
        ],
      },
    ];
    const fitted = fitPictures(overHigh);
    const replacedPart = (fitted[2]!.content as Array<{ type: string; text?: string }>)[0]!;
    const beforeCutContent = fitted[1]!.content as Array<{ type: string }>;
    const atCutContent = fitted[4]!.content as Array<{ type: string; modelOutput?: Array<{ type: string }> }>;
    const keptAtCut = atCutContent[1]!.modelOutput!.filter((o) => o.type === "file");
    check(
      fitted[0]!.content === "plain-str-msg" &&
        replacedPart.type === "text" &&
        (replacedPart.text ?? "").includes("An old picture was here") &&
        !beforeCutContent.some((p) => p.type === "reasoning") &&
        atCutContent.some((p) => p.type === "reasoning") &&
        keptAtCut.length === 3,
      "fitPictures evicts over high.data down to exact low.data (3x8MB), sets replacement type='text', handles string/no-modelOutput messages, and strips reasoning strictly for i < cut"
    );

    // 2. passing() & modelError() across AiError, streamed Error/plain objects, AuthenticationError, asked > 1
    const rateAi = AiError.make({ module: "m", method: "s", reason: new AiError.RateLimitError({}) });
    const authAi = AiError.make({
      module: "m",
      method: "s",
      reason: new AiError.AuthenticationError({ kind: "InvalidKey", description: "bad auth" }),
    });
    const invAi = AiError.make({ module: "m", method: "s", reason: new AiError.InvalidRequestError({ description: "bad req" }) });
    const errWithType = Object.assign(new Error("real-err"), { type: "overloaded_error" });
    const streamedWithMsg = { type: "api_error", message: "upstream 500" };
    const streamedNonRetry = { type: "other_error", message: "nope" };
    check(
      passing(rateAi) === true &&
        passing(invAi) === false &&
        passing(errWithType) === false &&
        passing(null) === false &&
        passing({ type: 123 }) === false &&
        passing(streamedWithMsg) === true &&
        passing(streamedNonRetry) === false &&
        modelError(authAi).includes("Check the API key") &&
        modelError(rateAi, 3).includes("The agent asked 3 times.") &&
        modelError(rateAi, 1).startsWith("Rate limit exceeded.") &&
        modelError(streamedWithMsg, 2).includes("upstream 500.") &&
        modelError(streamedWithMsg, 2).includes("2 times") &&
        modelError(new Error("boom")).startsWith("boom.") &&
        !modelError(new Error("boom")).includes("does not accept"),
      "passing() and modelError() distinguish AiError retryability, streamed objects vs Error instances, auth errors, and asked > 1"
    );
    return true;
  }

  // models-script-and-cut-short
  // 1. cutShort() across every reason
  const mkFinish = (reason: string) =>
    ({ type: "finish", reason, usage: { inputTokens: {}, outputTokens: {} } }) as unknown as AiResponse.AnyPart;
  const nonFinish = { type: "text-delta", id: "t", delta: "hi" } as unknown as AiResponse.AnyPart;
  check(
    (cutShort([]) ?? "").includes("connection to the model closed") &&
      (cutShort([nonFinish]) ?? "").includes("connection to the model closed") &&
      (cutShort([nonFinish, mkFinish("length")]) ?? "").includes("length limit") &&
      (cutShort([mkFinish("content-filter")]) ?? "").includes("declined to answer") &&
      (cutShort([mkFinish("error")]) ?? "").includes("no reason given") &&
      (cutShort([mkFinish("unknown")]) ?? "").includes("no reason given") &&
      cutShort([mkFinish("stop")]) === null &&
      cutShort([mkFinish("tool-calls")]) === null,
    "cutShort() handles missing finish, length, content-filter, error, unknown, stop, and tool-calls accurately"
  );

  // 2. scriptModel: toParts (reasoning + more + tokens + tool-call without text + args), multi-turn assistant index (`at + 1`), `(script done)`, `inputs` with string & pdf+png, `error` module/method
  const scCfg: AgentConfig = { own: {}, server: {}, mode: "server", off: [], model: "script", effort: "medium" };
  const layer = languageModel(scCfg, "opus");
  const gen = (msgs: Prompt.MessageEncoded[], withTools = false) =>
    Effect.runPromise(
      LanguageModel.generateText({
        prompt: Prompt.make(msgs),
        ...(withTools
          ? {
              toolkit: {
                tools: { read: Tool.dynamic("read", { description: "r", parameters: { type: "object", properties: {} } as never }) },
                handle: () => Effect.die("no"),
              } as never,
              disableToolCallResolution: true,
            }
          : {}),
      }).pipe(Effect.provide(layer), Effect.result)
    );
  const strm = (msgs: Prompt.MessageEncoded[]) =>
    Effect.runPromise(
      Stream.runCollect(LanguageModel.streamText({ prompt: Prompt.make(msgs) })).pipe(Effect.provide(layer), Effect.result)
    );

  // Thinking + text + more + tokens (generateText exercises toParts; streamText checks ids 't'/'r' & usage)
  const rThink = await gen([
    {
      role: "user",
      content: [
        { type: "text", text: 'on "@script [{"text":"no"}]": @script [{"thinking":["a","b"],"text":"hi","more":"!","tokens":42}]' },
      ],
    },
  ]);
  const sThink = await strm([
    { role: "user", content: [{ type: "text", text: '@script [{"thinking":["a","b"],"text":"hi","more":"!","tokens":42}]' }] },
  ]);
  const rEmptyStep = await gen([{ role: "user", content: [{ type: "text", text: "@script [{}]" }] }]);
  const sParts = (sThink._tag === "Success" ? [...sThink.success] : []) as Array<{
    type: string;
    id?: string;
    delta?: string;
    usage?: { outputTokens?: { total?: number } };
  }>;
  check(
    rThink._tag === "Success" &&
      rThink.success.text === "hi!" &&
      rThink.success.reasoningText === "ab" &&
      rThink.success.usage.outputTokens.total === 42 &&
      rEmptyStep._tag === "Success" &&
      rEmptyStep.success.text === "" &&
      sParts.some((p) => p.type === "reasoning-start" && p.id === "r") &&
      sParts.some((p) => p.type === "reasoning-delta" && p.id === "r" && p.delta === "a") &&
      sParts.some((p) => p.type === "reasoning-end" && p.id === "r") &&
      sParts.some((p) => p.type === "text-start" && p.id === "t") &&
      sParts.some((p) => p.type === "text-delta" && p.id === "t" && p.delta === "hi") &&
      sParts.some((p) => p.type === "text-delta" && p.id === "t" && p.delta === "!") &&
      sParts.some((p) => p.type === "text-end" && p.id === "t") &&
      sParts.some((p) => p.type === "finish" && p.usage?.outputTokens?.total === 42),
    "scriptModel emits reasoning, text+more, exact ids, the last @script after words that quote one, empty step text, and token usage"
  );

  // Tool call with args and NO text, plus default empty args
  const rToolArgs = await gen(
    [{ role: "user", content: [{ type: "text", text: '@script [{"tool":"read","args":{"p":"a.html"}}]' }] }],
    true
  );
  const rToolNoArgs = await gen([{ role: "user", content: [{ type: "text", text: '@script [{"tool":"read"}]' }] }], true);
  const toolCallsOf = (r: Awaited<ReturnType<typeof gen>>) =>
    (r._tag === "Success" ? r.success.toolCalls : []) as ReadonlyArray<{ params: unknown }>;
  check(
    rToolArgs._tag === "Success" &&
      rToolArgs.success.text === "" &&
      toolCallsOf(rToolArgs).length === 1 &&
      (toolCallsOf(rToolArgs)[0]!.params as { p?: string }).p === "a.html" &&
      rToolNoArgs._tag === "Success" &&
      JSON.stringify(toolCallsOf(rToolNoArgs)[0]!.params) === "{}",
    "scriptModel tool-call omits text when absent and passes args or defaults to {}"
  );

  // Multi-turn step index counts only assistant messages AFTER @script, and returns "(script done)" past end
  const rStep2 = await gen([
    { role: "assistant", content: [{ type: "text", text: "prior-before-script" }] },
    { role: "user", content: [{ type: "text", text: '@script [{"text":"s0"},{"text":"s1"}]' }] },
    { role: "assistant", content: [{ type: "text", text: "s0" }] },
  ]);
  const rDone = await gen([
    { role: "user", content: [{ type: "text", text: '@script [{"text":"s0"}]' }] },
    { role: "assistant", content: [{ type: "text", text: "s0" }] },
  ]);
  // inputs with non-image file ignored + error module/method + system string content
  const rInputsFilter = await gen([
    { role: "system", content: "sys-str" },
    {
      role: "user",
      content: [
        { type: "text", text: '@script [{"inputs":true}]' },
        { type: "file", mediaType: "application/pdf", data: "AA" },
        { type: "file", mediaType: "image/jpeg", data: "BB" },
      ],
    },
  ]);
  const rErr = await gen([{ role: "user", content: [{ type: "text", text: '@script [{"error":"kaboom"}]' }] }]);
  const errAi = rErr._tag === "Failure" && AiError.isAiError(rErr.failure) ? rErr.failure : null;
  check(
    rStep2._tag === "Success" &&
      rStep2.success.text === "s1" &&
      rDone._tag === "Success" &&
      rDone.success.text === "(script done)" &&
      rInputsFilter._tag === "Success" &&
      rInputsFilter.success.text === '{"images":["image/jpeg"],"files":[]}' &&
      errAi?.module === "script" &&
      errAi?.method === "streamText",
    "scriptModel counts only post-script assistant turns, handles script-done, filters image/* inputs, and tags error module/method"
  );
  return true;
}
