// Behavioral oracles for System 6 (The Agents): shared/models, agents/models, agents/run, agents/page-llm.
//
// Below the standard: 25% of the faults planted in shared/models.ts are caught (29 of 114).
import { Arbitrary, Effect, Redacted, Schema } from "effect";
import { AiError, LanguageModel, Prompt, type Response as AiResponse } from "effect/ai";
import { HttpServerRequest } from "effect/http";
import { ChatTables, tableStore } from "../../../agents/chat-store.ts";
import type { ChatMessage } from "../../../agents/checkpoint.ts";
import {
  type AgentConfig,
  cutShort,
  descriptionKey,
  fit,
  keyFor,
  languageModel,
  messagesFor,
  modelError,
  passing,
  thinkingFrom,
  usable,
} from "../../../agents/models.ts";
import { capped, isPageLlmPath, pageLlmApi } from "../../../agents/page-llm.ts";
import { type AgentTool, argumentsSchema, resultImage, resultText, startLoop, toolMessage } from "../../../agents/run.ts";
import { type CallState, countedTokens } from "../../../server/directory/index.ts";
import { CurrentPlatform, toWeb } from "../../../server/http.ts";
import type { Platform } from "../../../server/platform.ts";
import {
  DEFAULT_MODEL,
  fitModel,
  isModelChoice,
  MODELS,
  MODELS_OFF_AT_FIRST,
  type ModelChoice,
  PROVIDERS,
  type Provider,
  pageLlmChoices,
  usableModels,
} from "../../../shared/models.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass, type Verdict, violation } from "../index.ts";

// ================================================================ 1. Model Availability & Selection (shared/models.ts)

const ProviderSubset = Schema.Array(Schema.Literals([...PROVIDERS])).check(Schema.isMaxLength(4));
const ChoiceSchema = Schema.Literals(Object.keys(MODELS) as [ModelChoice, ...ModelChoice[]]);

const KeySetupPlanSchema = Schema.Struct({
  own: ProviderSubset,
  server: ProviderSubset,
  mode: Schema.Literals(["server", "own"]),
  off: Schema.Array(ChoiceSchema).check(Schema.isMaxLength(5)),
  wanted: Schema.NullOr(ChoiceSchema),
  pageOn: Schema.Array(ChoiceSchema).check(Schema.isMaxLength(5)),
});

type KeySetupPlan = typeof KeySetupPlanSchema.Type;

function modelExpected(p: KeySetupPlan) {
  const allChoices = Object.keys(MODELS) as ModelChoice[];
  const ownSet = new Set<Provider>(p.own);
  const srvSet = new Set<Provider>(p.server);
  const offSet = new Set<string>(p.off);
  const onSet = new Set<string>(p.pageOn);

  const usableList = allChoices.flatMap((choice): { choice: ModelChoice; provider: Provider; key: "own" | "server" }[] => {
    const info = MODELS[choice];
    if (ownSet.has(info.provider)) return [{ choice, provider: info.provider, key: "own" as const }];
    if (p.mode === "server" && srvSet.has(info.provider) && !offSet.has(choice)) {
      return [{ choice, provider: info.provider, key: "server" as const }];
    }
    return [];
  });
  const names = usableList.map((u) => u.choice);
  const fitted = p.wanted && names.includes(p.wanted) ? p.wanted : names.includes(DEFAULT_MODEL) ? DEFAULT_MODEL : (names[0] ?? null);
  const pageChoices = allChoices.filter((m) => p.mode === "server" && srvSet.has(MODELS[m].provider) && onSet.has(m));
  return { usableList, fitted, pageChoices };
}

defineOracle<KeySetupPlan>({
  id: "agents.shared-models.selection",
  owns: ["shared/models.ts"],
  law: {
    id: "AGENTS-MODELS-SEL-01",
    statement:
      "usableModels gives own keys precedence over server/off/mode, fitModel picks wanted > DEFAULT_MODEL > first usable > null, pageLlmChoices requires server mode + server key + explicit allowlist (ignoring off and own keys), and MODELS_OFF_AT_FIRST contains exactly the non-default fast models.",
    authority: "shared/models.ts and tests/unit/agents/model-keys.test.ts",
  },
  arbitrary: Arbitrary.schema(KeySetupPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "own-overrides-mode-and-off",
        enters: ["own-wins", "wanted-kept"],
        build: () => ({
          own: ["anthropic"],
          server: ["openai"],
          mode: "own",
          off: ["opus", "opus-fast"],
          wanted: "opus",
          pageOn: ["haiku"],
        }),
      },
      {
        name: "server-falls-back-to-default",
        enters: ["fallback-default", "page-choices"],
        build: () => ({
          own: [],
          server: ["anthropic"],
          mode: "server",
          off: ["haiku"],
          wanted: "gpt-6-luna",
          pageOn: ["haiku", "sonnet"],
        }),
      },
      {
        name: "server-falls-back-to-first",
        enters: ["fallback-first"],
        build: () => ({
          own: [],
          server: ["google"],
          mode: "server",
          off: [],
          wanted: "opus",
          pageOn: ["gemini-4-neon"],
        }),
      },
      {
        name: "no-keys-returns-null",
        enters: ["none-usable"],
        build: () => ({ own: [], server: [], mode: "server", off: [], wanted: "opus", pageOn: ["haiku"] }),
      },
    ],
  },
  states: ["own-wins", "wanted-kept", "fallback-default", "fallback-first", "none-usable", "page-choices"],
  model: modelExpected,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (p, observe) => {
        const list = usableModels(p).map((u) => ({ choice: u.choice, provider: u.provider, key: u.key }));
        const fitted = fitModel(p, p.wanted);
        const pageChoices = pageLlmChoices(p, p.pageOn);
        const fastNonDefault = (Object.keys(MODELS) as ModelChoice[]).filter(
          (m) => "fast" in MODELS[m] && MODELS[m].fast && m !== DEFAULT_MODEL
        );
        const offAtFirstOk = JSON.stringify(MODELS_OFF_AT_FIRST) === JSON.stringify(fastNonDefault);
        const isChoiceOk = isModelChoice(DEFAULT_MODEL) && !isModelChoice("no-such-model");

        if (list.some((u) => u.key === "own")) observe("reach", "own-wins");
        if (p.wanted && fitted === p.wanted) observe("reach", "wanted-kept");
        else if (fitted === DEFAULT_MODEL) observe("reach", "fallback-default");
        else if (fitted !== null) observe("reach", "fallback-first");
        else observe("reach", "none-usable");
        if (pageChoices.length > 0) observe("reach", "page-choices");

        observe("result", { usableList: list, fitted, pageChoices, offAtFirstOk, isChoiceOk });
      },
    },
  ],
  check: (_p, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value as ReturnType<typeof modelExpected> & {
      offAtFirstOk: boolean;
      isChoiceOk: boolean;
    };
    if (!res.offAtFirstOk) return violation("AGENTS-MODELS-SEL-01", "result", "MODELS_OFF_AT_FIRST mismatch");
    if (!res.isChoiceOk) return violation("AGENTS-MODELS-SEL-01", "result", "isModelChoice check failed");
    return (
      differs(
        "AGENTS-MODELS-SEL-01",
        "result",
        { usableList: res.usableList, fitted: res.fitted, pageChoices: res.pageChoices },
        exp,
        "shared/models selection differs from specification"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "own-mode-leaks-page-choices",
      law: "AGENTS-MODELS-SEL-01",
      difference: "shared/models selection differs",
      history: "own-overrides-mode-and-off",
      corrupt: (trace) => {
        const i = trace.findIndex((o) => o.checkpoint === "result");
        if (i >= 0) trace[i] = { checkpoint: "result", value: { ...(trace[i]!.value as object), pageChoices: ["haiku"] } };
        return trace;
      },
    },
  ],
  determinism: true,
});

// ================================================================ 2. Message Adaptation & Script Model (agents/models.ts)

const MsgAdaptPlanSchema = Schema.Struct({
  choice: Schema.Literals(["opus", "gpt-6.2-sol", "gemini-4-neon", "kimi-k3"]),
  toolCount: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
  imageAt: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  includeBlankString: Schema.Boolean,
  includeCollidingIds: Schema.Boolean,
  includeTrailingReasoning: Schema.Boolean,
  foreignReasoning: Schema.Boolean,
});

type MsgAdaptPlan = typeof MsgAdaptPlanSchema.Type;

function hasContiguousToolResults(msgs: readonly { role: string; content: unknown }[]): boolean {
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!;
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    const callCount = (m.content as { type?: string }[]).filter((p) => p.type === "tool-call").length;
    if (!callCount) continue;
    for (let j = 1; j <= callCount; j++) {
      if (msgs[i + j]?.role !== "tool") return false;
    }
  }
  return true;
}

defineOracle<MsgAdaptPlan>({
  id: "agents.models.messages-for",
  owns: ["agents/models.ts"],
  law: {
    id: "AGENTS-MODELS-MSG-01",
    statement:
      "messagesFor keeps all tool results contiguous after multi-tool assistant turns (flushing Chat Completions user image messages after the tool block), maps distinct tool-call IDs injectively to valid Anthropic /^[a-zA-Z0-9_-]{1,64}$/ IDs matching call and result, strips blank string & text content, strips trailing/foreign reasoning, and adds data: URLs for OpenRouter images.",
    authority: "agents/models.ts (`messagesFor`, `thinkingFrom`) and tests/unit/agents/model-switch.test.ts",
  },
  arbitrary: Arbitrary.schema(MsgAdaptPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "gemini-multi-tool-early-image",
        enters: ["multi-tool-image-contiguous", "blank-string-stripped"],
        build: () => ({
          choice: "gemini-4-neon",
          toolCount: 3,
          imageAt: 0,
          includeBlankString: true,
          includeCollidingIds: false,
          includeTrailingReasoning: true,
          foreignReasoning: true,
        }),
      },
      {
        name: "openrouter-image-data-url",
        enters: ["openrouter-data-url", "multi-tool-image-contiguous"],
        build: () => ({
          choice: "kimi-k3",
          toolCount: 2,
          imageAt: 0,
          includeBlankString: false,
          includeCollidingIds: false,
          includeTrailingReasoning: false,
          foreignReasoning: false,
        }),
      },
      {
        name: "anthropic-colliding-and-long-ids",
        enters: ["anthropic-id-injective", "blank-string-stripped"],
        build: () => ({
          choice: "opus",
          toolCount: 3,
          imageAt: 1,
          includeBlankString: true,
          includeCollidingIds: true,
          includeTrailingReasoning: true,
          foreignReasoning: true,
        }),
      },
      {
        name: "openai-reasoning-and-blank",
        enters: ["openai-adapted"],
        build: () => ({
          choice: "gpt-6.2-sol",
          toolCount: 2,
          imageAt: 0,
          includeBlankString: true,
          includeCollidingIds: false,
          includeTrailingReasoning: true,
          foreignReasoning: true,
        }),
      },
    ],
  },
  states: ["multi-tool-image-contiguous", "openrouter-data-url", "anthropic-id-injective", "blank-string-stripped", "openai-adapted"],
  model: () => ({
    contiguous: true,
    noBlankString: true,
    noBlankTextPart: true,
    noTrailingReasoning: true,
    idsMatchAndDistinct: true,
    anthropicIdsValid: true,
    openRouterDataUrlsOk: true,
    thinkingFromStripsOld: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (p, observe) => {
        const rawIds = p.includeCollidingIds ? ["call|1", "call:1", `call_${"a".repeat(60)}_1`] : ["call_1", "call_2", "call_3"];
        const ids = rawIds.slice(0, p.toolCount);
        const imgIdx = Math.min(p.imageAt, p.toolCount - 1);
        const reasoningPart = p.foreignReasoning
          ? { type: "reasoning" as const, text: "foreign", options: { openai: { itemId: "rs_1" } } }
          : { type: "reasoning" as const, text: "claude", options: { anthropic: { info: { type: "thinking", signature: "sig" } } } };

        const calls = ids.map((id, i) => ({ type: "tool-call" as const, id, name: i === imgIdx ? "view_page" : "read", params: {} }));
        const tools: ChatMessage[] = ids.map((id, i) => ({
          role: "tool" as const,
          content: [
            {
              type: "tool-result" as const,
              id,
              name: i === imgIdx ? "view_page" : "read",
              isFailure: false,
              result: "ok",
              providerExecuted: false,
              modelOutput:
                i === imgIdx
                  ? [{ type: "file" as const, mediaType: "image/png", data: "iVBORw==" }]
                  : [
                      { type: "text" as const, text: "   " },
                      { type: "text" as const, text: "ok" },
                    ],
            },
          ],
        })) as ChatMessage[];

        const convo: ChatMessage[] = [
          ...(p.includeBlankString ? [{ role: "user" as const, content: "   \n\t" }] : []),
          { role: "user" as const, content: [{ type: "text" as const, text: "Check" }] },
          {
            role: "assistant" as const,
            content: [
              reasoningPart,
              { type: "text" as const, text: "   " },
              ...calls,
              ...(p.includeTrailingReasoning ? [reasoningPart] : []),
            ],
          } as unknown as ChatMessage,
          ...tools,
          { role: "assistant" as const, content: [{ type: "text" as const, text: "Done." }] },
        ];

        const out = messagesFor(p.choice, convo);
        const contiguous = hasContiguousToolResults(out);
        const noBlankString = !out.some((m) => typeof m.content === "string" && !m.content.trim());
        const noBlankTextPart = !out.some(
          (m) =>
            Array.isArray(m.content) &&
            (m.content as { type?: string; text?: string }[]).some((part) => part.type === "text" && !part.text?.trim())
        );
        const noTrailingReasoning = !out.some(
          (m) => m.role === "assistant" && Array.isArray(m.content) && (m.content as { type?: string }[]).at(-1)?.type === "reasoning"
        );

        const assistant = out.find((m) => m.role === "assistant")!;
        const callIds = (Array.isArray(assistant?.content) ? assistant.content : [])
          .filter((part: { type?: string }) => part.type === "tool-call")
          .map((part: { id?: string }) => part.id!);
        const resIds = out
          .filter((m) => m.role === "tool")
          .flatMap((m) =>
            (Array.isArray(m.content) ? m.content : [])
              .filter((part: { type?: string }) => part.type === "tool-result")
              .map((part: { id?: string }) => part.id!)
          );
        const idsMatchAndDistinct =
          callIds.length === p.toolCount && new Set(callIds).size === p.toolCount && JSON.stringify(callIds) === JSON.stringify(resIds);
        const re = /^[a-zA-Z0-9_-]{1,64}$/;
        const anthropicIdsValid = p.choice !== "opus" || callIds.every((id) => re.test(id));
        const openRouterDataUrlsOk =
          p.choice !== "kimi-k3" ||
          out.some(
            (m) =>
              m.role === "user" &&
              Array.isArray(m.content) &&
              (m.content as { type?: string; data?: string }[]).some(
                (part) => part.type === "file" && typeof part.data === "string" && part.data.startsWith("data:image/png;base64,")
              )
          );

        const stripped = thinkingFrom(
          [
            {
              role: "assistant",
              content: [
                { type: "reasoning", text: "old", options: { anthropic: { info: { type: "thinking", signature: "s" } } } },
                { type: "text", text: "hi" },
              ],
            },
            {
              role: "assistant",
              content: [
                { type: "reasoning", text: "new", options: { anthropic: { info: { type: "thinking", signature: "s" } } } },
                { type: "text", text: "now" },
              ],
            },
          ],
          1
        );
        const thinkingFromStripsOld =
          !(stripped[0]!.content as { type: string }[]).some((x) => x.type === "reasoning") &&
          (stripped[1]!.content as { type: string }[]).some((x) => x.type === "reasoning");

        if (p.choice !== "opus" && p.choice !== "gpt-6.2-sol" && p.toolCount >= 2 && imgIdx < p.toolCount - 1) {
          observe("reach", "multi-tool-image-contiguous");
        }
        if (p.choice === "kimi-k3") observe("reach", "openrouter-data-url");
        if (p.choice === "opus" && p.includeCollidingIds) observe("reach", "anthropic-id-injective");
        if (p.includeBlankString) observe("reach", "blank-string-stripped");
        if (p.choice === "gpt-6.2-sol") observe("reach", "openai-adapted");

        observe("result", {
          contiguous,
          noBlankString,
          noBlankTextPart,
          noTrailingReasoning,
          idsMatchAndDistinct,
          anthropicIdsValid,
          openRouterDataUrlsOk,
          thinkingFromStripsOld,
        });
      },
    },
  ],
  check: (_p, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("AGENTS-MODELS-MSG-01", "result", res, exp, "messagesFor violated provider adaptation law") ?? pass;
  },
  calibrations: [
    {
      name: "split-tool-results-by-image",
      law: "AGENTS-MODELS-MSG-01",
      difference: "messagesFor violated",
      history: "gemini-multi-tool-early-image",
      corrupt: (trace) => {
        const i = trace.findIndex((o) => o.checkpoint === "result");
        if (i >= 0) trace[i] = { checkpoint: "result", value: { ...(trace[i]!.value as object), contiguous: false } };
        return trace;
      },
    },
  ],
  determinism: true,
});

// 2b. scriptModel generateText + helpers (agents/models.ts)

defineOracle<{ prompt: string; kind: "text" | "reasoning-and-text" | "error-helpers" }>({
  id: "agents.models.script-and-helpers",
  owns: ["agents/models.ts"],
  law: {
    id: "AGENTS-MODELS-SCRIPT-01",
    statement:
      "scriptModel.generateText emits valid Effect AI Response.PartEncoded parts (never failing with InvalidOutputError), and passing/modelError/cutShort/usable/fit/keyFor/descriptionKey uphold their contracts.",
    authority: "agents/models.ts (`scriptModel`, `passing`, `modelError`, `cutShort`, `keyFor`, `descriptionKey`)",
  },
  histories: {
    enumerated: [
      { name: "script-text", history: { prompt: '@script [{"text":"Hello","more":" world"}]', kind: "text" } },
      {
        name: "script-reasoning",
        history: { prompt: '@script [{"thinking":["step 1"," step 2"],"text":"Answer"}]', kind: "reasoning-and-text" },
      },
      { name: "error-helpers", history: { prompt: '@script [{"text":"ok"}]', kind: "error-helpers" } },
    ],
  },
  states: ["script-text", "script-reasoning", "error-helpers"],
  model: (h) =>
    h.kind === "text"
      ? { ok: true, text: "Hello world", reasoning: "" }
      : h.kind === "reasoning-and-text"
        ? { ok: true, text: "Answer", reasoning: "step 1 step 2" }
        : { ok: true, text: "helpers-ok", reasoning: "" },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const cfg: AgentConfig = { own: {}, server: {}, mode: "server", off: [], model: "script", effort: "medium" };
        if (h.kind === "error-helpers") {
          observe("reach", "error-helpers");
          const cfgWithKey: AgentConfig = {
            own: { openai: Redacted.make("sk-own") },
            server: { anthropic: Redacted.make("sk-srv") },
            mode: "server",
            off: ["haiku"],
            model: "sonnet",
            effort: "medium",
          };
          const cfgScriptKeys: AgentConfig = { ...cfgWithKey, model: "script" };
          const okKey = Redacted.value(keyFor(cfgWithKey, "gpt-6-luna")!) === "sk-own" && keyFor(cfgWithKey, "haiku") === null;
          const okUsable =
            usable(cfgWithKey).some((u) => u.choice === "opus") &&
            fit(cfgWithKey, "opus") === "opus" &&
            fit(cfgWithKey, null) === "sonnet" &&
            fit(cfgScriptKeys, null) === DEFAULT_MODEL;
          const descScript = await descriptionKey(async () => cfg);
          const descLive = await descriptionKey(async () => cfgWithKey);
          const transient = AiError.make({
            module: "m",
            method: "s",
            reason: new AiError.RateLimitError({}),
          });
          const perm = AiError.make({
            module: "m",
            method: "s",
            reason: new AiError.AuthenticationError({ kind: "InvalidKey", description: "bad" }),
          });
          const streamedOverload = { type: "overloaded_error", message: "Overloaded" };
          const cutLen = cutShort([
            { type: "finish", reason: "length", usage: { inputTokens: {}, outputTokens: {} } } as unknown as AiResponse.AnyPart,
          ]);
          const cutFilter = cutShort([
            { type: "finish", reason: "content-filter", usage: { inputTokens: {}, outputTokens: {} } } as unknown as AiResponse.AnyPart,
          ]);
          const cutErr = cutShort([
            { type: "finish", reason: "error", usage: { inputTokens: {}, outputTokens: {} } } as unknown as AiResponse.AnyPart,
          ]);
          const cutStop = cutShort([
            { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } } as unknown as AiResponse.AnyPart,
          ]);
          const cutNone = cutShort([]);
          const allOk =
            okKey &&
            okUsable &&
            descScript === "" &&
            descLive === "sk-srv" &&
            passing(transient) &&
            passing(streamedOverload) &&
            !passing(perm) &&
            modelError(transient, 3).includes("3 times") &&
            modelError(perm, 1).includes("API key") &&
            cutLen !== null &&
            cutFilter !== null &&
            cutErr !== null &&
            cutStop === null &&
            cutNone !== null;
          observe("result", { ok: allOk, text: allOk ? "helpers-ok" : "helpers-failed", reasoning: "" });
          return;
        }
        observe("reach", h.kind === "text" ? "script-text" : "script-reasoning");
        const layer = languageModel(cfg, "opus-fast");
        const res = await Effect.runPromise(
          LanguageModel.generateText({
            prompt: Prompt.make([{ role: "user", content: [{ type: "text", text: h.prompt }] }]),
          }).pipe(Effect.provide(layer), Effect.result)
        );
        if (res._tag === "Success") {
          observe("result", { ok: true, text: res.success.text, reasoning: res.success.reasoningText ?? "" });
        } else {
          observe("result", { ok: false, text: res.failure.reason._tag, reasoning: "" });
        }
      },
    },
  ],
  check: (_h, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("AGENTS-MODELS-SCRIPT-01", "result", res, exp, "scriptModel or model helpers failed") ?? pass;
  },
  determinism: true,
});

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

// ================================================================ 3. Agent Loop Runtime (agents/run.ts)

type RunScenario =
  | { readonly kind: "stopping-forgets-messages"; readonly msg: string }
  | { readonly kind: "deny-hook-pairing"; readonly how: "deny" | "prompt" }
  | { readonly kind: "busy-false-after-asking"; readonly allow: boolean }
  | { readonly kind: "helpers" };

defineOracle<RunScenario>({
  id: "agents.run.loop-contracts",
  owns: ["agents/run.ts"],
  law: {
    id: "AGENTS-RUN-01",
    statement:
      "startLoop discards prompts sent during stopping without persisting them to checkpoints, never invokes hooks.toolEnded without hooks.toolStarted on denied calls, transitions to asking before emitting busy:false so immediate loop.answer() succeeds, and compiles/formats tool schemas and outputs cleanly.",
    authority: "agents/run.ts and tests/unit/agents/agent-turn.test.ts",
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

// ================================================================ 4. Document LLM API (agents/page-llm.ts)

type PageLlmScenario =
  | { readonly fault: "ok" }
  | { readonly fault: "mid-stream-error" }
  | { readonly fault: "dropped-before-finish" }
  | { readonly fault: "cross-origin" }
  | { readonly fault: "guest-denied" }
  | { readonly fault: "agent-token-denied" }
  | { readonly fault: "doc-off" }
  | { readonly fault: "no-key" }
  | { readonly fault: "over-limit" };

function sseFor(fault: "ok" | "mid-stream-error" | "dropped-before-finish"): string {
  const start =
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n` +
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } })}\n\n`;
  if (fault === "ok") {
    return (
      start +
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n` +
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } })}\n\n` +
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
    );
  }
  if (fault === "mid-stream-error") {
    return (
      start +
      `event: error\ndata: ${JSON.stringify({ type: "error", request_id: "req_1", error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`
    );
  }
  return start;
}

defineOracle<PageLlmScenario>({
  id: "agents.page-llm.api-and-stream-integrity",
  owns: ["agents/page-llm.ts"],
  law: {
    id: "AGENTS-PAGELLM-01",
    statement:
      "pageLlmApi enforces origin, guest sign-in, and rate limits, and fails with HTTP 502 while keeping reserved tokens whenever an upstream SSE stream emits an error part or closes before a finish part.",
    authority: "agents/page-llm.ts and tests/unit/agents/page-llm.test.ts",
  },
  histories: {
    enumerated: [
      { name: "ok", history: { fault: "ok" } },
      { name: "mid-stream-error", history: { fault: "mid-stream-error" } },
      { name: "dropped-before-finish", history: { fault: "dropped-before-finish" } },
      { name: "cross-origin", history: { fault: "cross-origin" } },
      { name: "guest-denied", history: { fault: "guest-denied" } },
      { name: "agent-token-denied", history: { fault: "agent-token-denied" } },
      { name: "doc-off", history: { fault: "doc-off" } },
      { name: "no-key", history: { fault: "no-key" } },
      { name: "over-limit", history: { fault: "over-limit" } },
    ],
  },
  states: [
    "ok",
    "mid-stream-error",
    "dropped-before-finish",
    "cross-origin",
    "guest-denied",
    "agent-token-denied",
    "doc-off",
    "no-key",
    "over-limit",
  ],
  model: (s) => {
    switch (s.fault) {
      case "ok":
        return { status: 200, code: null, billedPositive: true, text: "Hello", helpersOk: true };
      case "mid-stream-error":
      case "dropped-before-finish":
        return { status: 502, code: "error", billedPositive: true, text: null, helpersOk: true };
      case "cross-origin":
        return { status: 403, code: "error", billedPositive: false, text: null, helpersOk: true };
      case "guest-denied":
      case "agent-token-denied":
        return { status: 401, code: "sign_in", billedPositive: false, text: null, helpersOk: true };
      case "doc-off":
      case "no-key":
        return { status: 403, code: "off", billedPositive: false, text: null, helpersOk: true };
      case "over-limit":
        return { status: 429, code: "limit", billedPositive: false, text: null, helpersOk: true };
    }
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (s, observe) => {
        observe("reach", s.fault);
        const helpersOk =
          isPageLlmPath("/api/llm") &&
          !isPageLlmPath("/api/llm/other") &&
          capped(undefined, 512) === 512 &&
          capped(9999, 512) === 512 &&
          capped(0, 512) === 1;

        let writtenState: CallState | null = null;
        const realFetch = globalThis.fetch;
        if (s.fault === "ok" || s.fault === "mid-stream-error" || s.fault === "dropped-before-finish") {
          const body = sseFor(s.fault);
          globalThis.fetch = (async () =>
            new Response(body, { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
        }
        try {
          const cfg: AgentConfig = {
            own: {},
            server: { anthropic: Redacted.make("sk-ant-test") },
            mode: "server",
            off: [],
            model: "haiku",
            effort: "medium",
          };
          const platform = {
            secret: "test-secret",
            deploy: { domains: [] },
            edge: { cache: null, siteRecheckMs: 60_000, background: () => {} },
            site: () => ({ served: async () => null }),
            signIn: { mode: "gate" },
            sessionOf: async () =>
              s.fault === "guest-denied"
                ? null
                : s.fault === "agent-token-denied"
                  ? { login: "ada", name: "Ada", agent: { id: "g1", label: "cli" } }
                  : { login: "ada", name: "Ada" },
            agentSettings: async () => (s.fault === "no-key" ? { missing: "no key" } : cfg),
            directory: {
              get: async () => ({ id: "doc1", owner: "ada", slug: "notes", test: false }),
              access: async () => "owner",
              isPublic: async () => false,
              config: {
                get: async (k: string) =>
                  k === "document_llm_api"
                    ? true
                    : k === "document_llm_daily_usd"
                      ? 10
                      : k === "document_llm_models"
                        ? ["haiku"]
                        : k === "document_llm_max_tokens"
                          ? 512
                          : false,
              },
              pageLlm: {
                setting: async () =>
                  s.fault === "doc-off" ? { on: false, model: "haiku", who: "signed_in" } : { on: true, model: "haiku", who: "signed_in" },
                used: async () => (s.fault === "over-limit" ? { requests: 999999, tokens: 0 } : { requests: 0, tokens: 0 }),
                usedByGuests: async () => ({ requests: 0, tokens: 0 }),
                start: async () => "call-1",
                write: async (_id: string, state: CallState) => {
                  writtenState = state;
                },
              },
            },
          } as unknown as Platform;

          const origin = s.fault === "cross-origin" ? "https://evil.example" : "https://erga.example";
          const request = new Request("https://erga.example/api/llm", {
            method: "POST",
            headers: { Origin: origin, "Content-Type": "application/json" },
            body: JSON.stringify({ document: "doc1", messages: [{ role: "user", content: "Hi" }] }),
          });
          const httpRes = await Effect.runPromise(
            pageLlmApi.pipe(
              Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
              Effect.provideService(CurrentPlatform, platform)
            )
          );
          const webRes = toWeb(httpRes);
          const jsonBody = (await webRes.json().catch(() => null)) as { code?: string; text?: string } | null;
          const counted = writtenState ? countedTokens(writtenState) : { input: 0, output: 0 };
          observe("result", {
            status: webRes.status,
            code: jsonBody?.code ?? null,
            billedPositive: counted.input + counted.output > 0,
            text: jsonBody?.text ?? null,
            helpersOk,
          });
        } finally {
          globalThis.fetch = realFetch;
        }
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("AGENTS-PAGELLM-01", "result", res, exp, "pageLlmApi response or billing diverged") ?? pass;
  },
  calibrations: [
    {
      name: "truncated-stream-returns-200-zero-tokens",
      law: "AGENTS-PAGELLM-01",
      difference: "pageLlmApi response",
      history: "dropped-before-finish",
      corrupt: (trace) => {
        const i = trace.findIndex((o) => o.checkpoint === "result");
        if (i >= 0)
          trace[i] = { checkpoint: "result", value: { status: 200, code: null, billedPositive: false, text: "Hello", helpersOk: true } };
        return trace;
      },
    },
  ],
  determinism: true,
});
