// Deep behavioral and fault-injection oracles for agents/models.ts and agents/page-llm.ts.
import { Effect, Redacted, Stream } from "effect";
import { AiError, LanguageModel, Prompt, type Response as AiResponse, Tool } from "effect/ai";
import { HttpServerRequest } from "effect/http";
import {
  type AgentConfig,
  agentSettingsFrom,
  cutShort,
  descriptionKey,
  fit,
  fitPictures,
  type KeySource,
  keyFor,
  languageModel,
  messagesFor,
  modelError,
  pageModel,
  passing,
  UNREADABLE_KEY,
} from "../../../agents/models.ts";
import { domainLlmApi, pageLlmApi } from "../../../agents/page-llm.ts";
import { type CallState, countedTokens, PAGE_LLM_LIMITS } from "../../../server/directory/index.ts";
import { CurrentPlatform, toWeb } from "../../../server/http.ts";
import type { Platform } from "../../../server/platform.ts";
import { pageToken } from "../../../server/sites/index.ts";
import { DEFAULT_PAGE_LLM_MODEL, MODELS } from "../../../shared/models.ts";
import { PICTURES } from "../../../shared/picture.ts";
import { defineOracle, differs, type FixedHistory, pass, type Verdict, violation } from "../index.ts";
import { MODELS_DEEP_CASES, type ModelsDeepCase, runModelsDeepCase } from "./models-checks.ts";
import { PAGELLM_DEEP_CASES, type PageLlmDeepCase, runPageLlmDeepCase } from "./page-llm-checks.ts";

function sseText(text: string, stopReason = "end_turn"): string {
  return (
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "m1",
        type: "message",
        role: "assistant",
        model: "claude-haiku-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    })}\n\n` +
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n` +
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n` +
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } })}\n\n` +
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
  );
}

function bigPngBase64(): string {
  const b = new Uint8Array(30);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  b[18] = (4000 >> 8) & 0xff;
  b[19] = 4000 & 0xff;
  b[23] = 100;
  return Buffer.from(b).toString("base64");
}

// ================================================================ 1. Models Runtime, Settings, FitPictures & Providers (agents/models.ts)

type ModelsScenario =
  | { readonly kind: "settings-from" }
  | { readonly kind: "fit-pictures" }
  | { readonly kind: "provider-requests" }
  | { readonly kind: "script-and-errors" }
  | { readonly kind: "messages-all-providers" };

defineOracle<ModelsScenario>({
  id: "agents.models.full-contracts",
  owns: ["agents/models.ts", "agents/script-model.ts"],
  law: {
    id: "AGENTS-MODELS-02",
    statement:
      "agentSettingsFrom, fitPictures, languageModel, pageModel, scriptModel, messagesFor, and modelError uphold all provider routing, key-fallback, image-eviction, and error-formatting contracts.",
    authority: "agents/models.ts, agents/script-model.ts",
  },
  histories: {
    enumerated: [
      { name: "settings-from", history: { kind: "settings-from" } },
      { name: "fit-pictures", history: { kind: "fit-pictures" } },
      { name: "provider-requests", history: { kind: "provider-requests" } },
      { name: "script-and-errors", history: { kind: "script-and-errors" } },
      { name: "messages-all-providers", history: { kind: "messages-all-providers" } },
    ],
  },
  states: ["settings-from", "fit-pictures", "provider-requests", "script-and-errors", "messages-all-providers"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (s, observe) => {
        observe("reach", s.kind);

        if (s.kind === "settings-from") {
          const badModel = await agentSettingsFrom({ ERGA_AGENT_MODEL: "bogus" }, null);
          const noKeys = await agentSettingsFrom({}, null);
          const envScript = await agentSettingsFrom({ ERGA_AGENT_MODEL: "script", ERGA_AGENT_EFFORT: "high" }, null);
          const unreadableDir: KeySource = {
            credentials: {
              opened: async (p) => (p === "anthropic" ? { key: null, unreadable: true } : { key: null, unreadable: false }),
            },
            personKeys: { opened: async () => ({}) },
            config: { get: async (k) => (k === "agent_keys" ? "server" : ["haiku", 123]) },
          };
          const unreadable = await agentSettingsFrom({}, unreadableDir, "ada");
          const ownModeDir: KeySource = {
            credentials: { opened: async () => ({ key: "sk-srv", unreadable: false }) },
            personKeys: { opened: async () => ({}) },
            config: { get: async (k) => (k === "agent_keys" ? "own" : []) },
          };
          const ownMissing = await agentSettingsFrom({}, ownModeDir, "ada");
          const flakyDir: KeySource = {
            credentials: {
              opened: async () => {
                throw new Error("cred-err");
              },
            },
            personKeys: {
              opened: async () => {
                throw new Error("pk-err");
              },
            },
            config: { get: async (k) => (k === "agent_keys" ? "server" : ["haiku", 99]) },
          };
          const fallbackEnv = await agentSettingsFrom({ ANTHROPIC_API_KEY: "sk-env" }, flakyDir, "ada");
          const ownOkDir: KeySource = {
            credentials: {
              opened: async (p) => (p === "openai" ? { key: "sk-oa-db", unreadable: false } : { key: null, unreadable: false }),
            },
            personKeys: { opened: async () => ({ google: "sk-goog-own" }) },
            config: { get: async (k) => (k === "agent_keys" ? "server" : ["haiku"]) },
          };
          const merged = await agentSettingsFrom({}, ownOkDir, "ada");
          const descMissing = await descriptionKey(async () => ({ missing: "own", server: { anthropic: Redacted.make("sk-desc") } }));
          const descNone = await descriptionKey(async () => ({ missing: "none" }));
          const ok =
            "missing" in badModel &&
            badModel.missing.includes("ERGA_AGENT_MODEL should be") &&
            badModel.missing.includes(" or ") &&
            !badModel.missing.includes(" | ") &&
            "missing" in noKeys &&
            noKeys.missing.includes("no API key is set") &&
            !("missing" in envScript) &&
            envScript.effort === "medium" &&
            "missing" in unreadable &&
            unreadable.missing === UNREADABLE_KEY &&
            "missing" in ownMissing &&
            ownMissing.missing.includes("bring their own API key") &&
            !("missing" in fallbackEnv) &&
            Redacted.value(fallbackEnv.server.anthropic!) === "sk-env" &&
            JSON.stringify(fallbackEnv.off) === '["haiku"]' &&
            !("missing" in merged) &&
            Redacted.value(merged.own.google!) === "sk-goog-own" &&
            Redacted.value(merged.server.openai!) === "sk-oa-db" &&
            descMissing === "sk-desc" &&
            descNone === "";
          observe("result", { ok });
          return;
        }

        if (s.kind === "fit-pictures") {
          const plain = [{ role: "user", content: "hi" }];
          const sameRef = fitPictures(plain) === plain;
          const oversized = [
            { role: "assistant", content: [{ type: "reasoning", text: "old-think" }] },
            { role: "user", content: [{ type: "file", mediaType: "image/png", data: bigPngBase64() }] },
            {
              role: "assistant",
              content: [
                { type: "reasoning", text: "later-think" },
                { type: "text", text: "ok" },
              ],
            },
          ];
          const fittedBig = fitPictures(oversized);
          const many: { role: string; content: unknown }[] = [
            {
              role: "assistant",
              content: [
                { type: "reasoning", text: "early-think" },
                { type: "text", text: "a" },
              ],
            },
          ];
          for (let i = 0; i <= PICTURES.high.count; i++) {
            many.push({
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  id: `t${i}`,
                  name: "view",
                  modelOutput: [{ type: "file", mediaType: "image/png", data: "AAAA" }],
                },
              ],
            });
          }
          many.push({
            role: "assistant",
            content: [
              { type: "reasoning", text: "late-think" },
              { type: "text", text: "b" },
            ],
          });
          const fittedMany = fitPictures(many);
          const remainingImgs = fittedMany.flatMap((m) =>
            Array.isArray(m.content)
              ? (m.content as { type?: string; modelOutput?: { type?: string }[] }[]).flatMap((p) =>
                  p.type === "tool-result" ? (p.modelOutput ?? []).filter((o) => o.type === "file") : []
                )
              : []
          );
          const firstAssistant = fittedMany[0]!.content as { type: string }[];
          const lastAssistant = fittedMany.at(-1)!.content as { type: string }[];
          const ok =
            sameRef &&
            fittedBig.length === 2 &&
            JSON.stringify(fittedBig[0]).includes("A picture was here") &&
            !(fittedBig[1]!.content as { type: string }[]).some((p) => p.type === "reasoning") &&
            remainingImgs.length === PICTURES.low.count &&
            !firstAssistant.some((p) => p.type === "reasoning") &&
            lastAssistant.some((p) => p.type === "reasoning");
          observe("result", { ok });
          return;
        }

        if (s.kind === "provider-requests") {
          const realFetch = globalThis.fetch;
          const seen: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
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
              model: "opus-fast",
              effort: "max",
            };
            const ping = (layer: ReturnType<typeof languageModel>) =>
              Effect.runPromise(
                LanguageModel.generateText({
                  prompt: Prompt.make([{ role: "user", content: [{ type: "text", text: "hi" }] }]),
                }).pipe(Effect.provide(layer), Effect.result)
              );
            const noKeyCfg: AgentConfig = { ...cfg, server: {} };
            const failRes = await ping(languageModel(noKeyCfg, "sonnet"));
            const nullPageOwn = pageModel({ ...cfg, mode: "own" }, "sonnet", 100);
            const scriptPage = await ping(pageModel({ ...cfg, model: "script" }, "sonnet", 100)!);
            await ping(languageModel(cfg, "opus-fast"));
            await ping(languageModel(cfg, "gpt-6-luna-fast"));
            await ping(languageModel(cfg, "kimi-k3"));
            await ping(languageModel(cfg, "gemini-4-neon"));
            await ping(languageModel({ ...cfg, effort: "max" }, "gemini-3.8-flash"));
            await ping(languageModel({ ...cfg, effort: "unknown" }, "gemini-3.8-flash"));
            await ping(pageModel(cfg, "opus-fast", 256)!);
            await ping(pageModel(cfg, "gpt-6.2-sol", 256)!);
            await ping(pageModel(cfg, "gpt-6-luna-fast", 256)!);
            await ping(pageModel(cfg, "grok", 256)!);
            await ping(pageModel(cfg, "kimi-k3", 256)!);
            await ping(pageModel(cfg, "gemini-4-neon", 256)!);
            const antLm = seen[0]!;
            const oaLm = seen[1]!;
            const ggXhigh = seen[3]!;
            const ggHigh = seen[4]!;
            const ggFallback = seen[5]!;
            const antPage = seen[6]!;
            const oaSolPage = seen[7]!;
            const oaLunaPage = seen[8]!;
            const grokPage = seen[9]!;
            const kimiPage = seen[10]!;
            const ggPage = seen[11]!;
            const ok =
              failRes._tag === "Failure" &&
              nullPageOwn === null &&
              scriptPage._tag === "Success" &&
              (antLm.headers.get("anthropic-beta") ?? "").includes("thinking-binding-controls") &&
              antLm.body.speed === "fast" &&
              oaLm.body.service_tier === "fast" &&
              (oaLm.body.reasoning as { effort?: string } | undefined)?.effort === "xhigh" &&
              ggXhigh.url.includes("generativelanguage.googleapis.com") &&
              ggXhigh.body.reasoning_effort === "xhigh" &&
              ggHigh.body.reasoning_effort === "high" &&
              ggFallback.body.reasoning_effort === "medium" &&
              antPage.body.max_tokens === 256 &&
              antPage.body.speed === "fast" &&
              oaSolPage.body.reasoning === undefined &&
              oaLunaPage.body.service_tier === "fast" &&
              (oaLunaPage.body.reasoning as { effort?: string } | undefined)?.effort === "none" &&
              grokPage.body.reasoning === undefined &&
              (kimiPage.body.reasoning as { effort?: string } | undefined)?.effort === "none" &&
              ggPage.body.reasoning_effort === "low" &&
              Redacted.value(keyFor(cfg, "sonnet")!) === "sk-ant" &&
              Redacted.value(keyFor({ ...cfg, own: { anthropic: Redacted.make("sk-own-a") } }, "sonnet")!) === "sk-own-a" &&
              keyFor({ ...cfg, off: ["haiku"] }, "haiku") === null &&
              fit(cfg, "sonnet") === "sonnet" &&
              fit(cfg, null) === "opus-fast" &&
              fit({ ...cfg, model: "script" }, null) === "opus-fast";
            observe("result", { ok });
          } finally {
            globalThis.fetch = realFetch;
          }
          return;
        }

        if (s.kind === "script-and-errors") {
          const cfg: AgentConfig = { own: {}, server: {}, mode: "server", off: [], model: "script", effort: "medium" };
          const ask = (content: Prompt.UserMessagePartEncoded[], choice: "opus" | null = "opus") =>
            Effect.runPromise(
              LanguageModel.generateText({ prompt: Prompt.make([{ role: "user", content }]) }).pipe(
                Effect.provide(languageModel(cfg, choice)),
                Effect.result
              )
            );
          const rNoScript = await ask([{ type: "text", text: "plain" }], null);
          const rBadScript = await ask([{ type: "text", text: "@script not-json" }]);
          const rSplitScript = await ask([{ type: "text", text: '@script [{"model":true}]\n\n<file name="a.csv">x</file>' }]);
          const rInputs = await ask([
            { type: "text", text: '@script [{"inputs":true}]\n\n<file name="a.csv">x</file>' },
            { type: "file", mediaType: "image/png", data: "AAAA" },
          ]);
          const rErr = await ask([{ type: "text", text: '@script [{"error":"boom"}]' }]);
          const tk = {
            tools: { read: Tool.dynamic("read", { description: "r", parameters: { type: "object", properties: {} } as never }) },
            handle: () => Effect.die("no"),
          };
          const rToolText = await Effect.runPromise(
            Stream.runCollect(
              LanguageModel.streamText({
                prompt: Prompt.make([
                  { role: "user", content: [{ type: "text", text: '@script [{"tool":"read","text":"checking","delay":1}]' }] },
                ]),
                toolkit: tk as never,
                disableToolCallResolution: true,
              })
            ).pipe(Effect.provide(languageModel(cfg, "opus")), Effect.result)
          );
          const toolParts = (rToolText._tag === "Success" ? [...rToolText.success] : []) as readonly {
            type: string;
            delta?: string;
            name?: string;
          }[];
          const invErr = AiError.make({ module: "m", method: "s", reason: new AiError.InvalidRequestError({ description: "bad req." }) });
          const quotaErr = AiError.make({ module: "m", method: "s", reason: new AiError.QuotaExhaustedError({}) });
          const streamNoMsg = { type: "rate_limit_error" };
          const cutUnknown = cutShort([
            { type: "finish", reason: "unknown", usage: { inputTokens: {}, outputTokens: {} } } as unknown as AiResponse.AnyPart,
          ]);
          const ok =
            rNoScript._tag === "Success" &&
            rNoScript.success.text === "(no script)" &&
            rBadScript._tag === "Success" &&
            rBadScript.success.text.startsWith("bad script:") &&
            rSplitScript._tag === "Success" &&
            rSplitScript.success.text === MODELS.opus.label &&
            rInputs._tag === "Success" &&
            rInputs.success.text === '{"images":["image/png"],"files":["a.csv"]}' &&
            rErr._tag === "Failure" &&
            toolParts.some((p) => p.type === "text-delta" && p.delta === "checking") &&
            toolParts.some((p) => p.type === "tool-call" && p.name === "read") &&
            passing(streamNoMsg) &&
            !passing(new Error("boom")) &&
            modelError(invErr, 1).includes("does not accept") &&
            !modelError(invErr, 1).includes("..") &&
            modelError(quotaErr, 1).includes("Check the API key") &&
            modelError(streamNoMsg, 1).includes("rate_limit_error.") &&
            !modelError(streamNoMsg, 1).includes("1 times") &&
            modelError(new Error("plain"), 1).includes("plain.") &&
            modelError("str-err", 1).includes("str-err.") &&
            modelError("", 1).includes("The request failed.") &&
            cutUnknown !== null;
          observe("result", { ok });
          return;
        }

        // messages-all-providers
        const msgs = [
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "g", options: { "openai-compat": { reasoningField: "reasoning_content" } } },
              { type: "reasoning", text: "r", options: { openrouter: { x: 1 } } },
              { type: "tool-call", id: "!!!", name: "a", params: {} },
              { type: "tool-call", id: "???", name: "b", params: {} },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                id: "!!!",
                name: "a",
                modelOutput: [
                  { type: "file", mediaType: "image/png", data: "data:image/png;base64,AA" },
                  { type: "file", mediaType: "image/png", data: "https://example.com/a.png" },
                ],
              },
            ],
          },
          { role: "tool", content: [{ type: "tool-result", id: "???", name: "b", modelOutput: [{ type: "text", text: "ok" }] }] },
        ];
        const sameNull = messagesFor(null, msgs) === msgs;
        const forGoogle = messagesFor("gemini-4-neon", msgs);
        const forOr = messagesFor("kimi-k3", msgs);
        const forClaude = messagesFor("opus", msgs);
        const gReasons = (forGoogle[0]!.content as { type: string; text?: string }[]).filter((p) => p.type === "reasoning");
        const rReasons = (forOr[0]!.content as { type: string; text?: string }[]).filter((p) => p.type === "reasoning");
        const cIds = (forClaude[0]!.content as { type: string; id?: string }[]).filter((p) => p.type === "tool-call").map((p) => p.id);
        const orUser = forOr.find((m) => m.role === "user")?.content as { type: string; data?: string }[];
        const ok =
          sameNull &&
          gReasons.length === 1 &&
          gReasons[0]!.text === "g" &&
          rReasons.length === 1 &&
          rReasons[0]!.text === "r" &&
          JSON.stringify(cIds) === '["___","____2"]' &&
          orUser.some((p) => p.data === "data:image/png;base64,AA") &&
          orUser.some((p) => p.data === "https://example.com/a.png");
        observe("result", { ok });
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("AGENTS-MODELS-02", "result", res, exp, "agents/models contract check failed") ?? pass;
  },
  determinism: true,
});

// ================================================================ 2. Document LLM API Full Matrix (agents/page-llm.ts)

type PageLlmMatrixCase =
  | "status-on-off-signedout"
  | "method-and-origin"
  | "custom-domain-live-and-other"
  | "guest-full-flow"
  | "limits-and-budget"
  | "validation-and-decide-branches";

defineOracle<PageLlmMatrixCase>({
  id: "agents.page-llm.full-matrix",
  owns: ["agents/page-llm.ts"],
  law: {
    id: "AGENTS-PAGELLM-02",
    statement:
      "pageLlmApi and domainLlmApi enforce GET/POST method & Origin rules, custom-domain document isolation, guest token + Sec-Fetch-Site + aggregate/per-IP/server/spend limits, payload size & role validation, and admin/model/budget decide checks.",
    authority: "agents/page-llm.ts",
  },
  histories: {
    enumerated: [
      { name: "status-on-off-signedout", history: "status-on-off-signedout" },
      { name: "method-and-origin", history: "method-and-origin" },
      { name: "custom-domain-live-and-other", history: "custom-domain-live-and-other" },
      { name: "guest-full-flow", history: "guest-full-flow" },
      { name: "limits-and-budget", history: "limits-and-budget" },
      { name: "validation-and-decide-branches", history: "validation-and-decide-branches" },
    ],
  },
  states: [
    "status-on-off-signedout",
    "method-and-origin",
    "custom-domain-live-and-other",
    "guest-full-flow",
    "limits-and-budget",
    "validation-and-decide-branches",
  ],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (kind, observe) => {
        observe("reach", kind);
        const realFetch = globalThis.fetch;
        let sseBody = () => sseText("Hi");
        globalThis.fetch = (async () =>
          new Response(sseBody(), {
            headers: { "content-type": "text/event-stream" },
          })) as unknown as typeof fetch;
        try {
          const baseCfg: AgentConfig = {
            own: {},
            server: { anthropic: Redacted.make("sk-ant") },
            mode: "server",
            off: [],
            model: "haiku",
            effort: "medium",
          };
          const makePlatform = (
            overrides: {
              domains?: string[];
              cloudflare?: boolean;
              liveDocId?: string | null;
              session?: { login: string; name: string } | null;
              docFound?: boolean;
              access?: string | null;
              apiOn?: boolean;
              budget?: number;
              models?: string[];
              guestsOn?: boolean;
              setting?: { on: boolean; model: string; who: "signed_in" | "all" };
              mineUsed?: { requests: number; tokens: number };
              guestsUsed?: { requests: number; tokens: number };
              allUsed?: { requests: number; tokens: number };
              startId?: string | null;
              cfg?: AgentConfig | { missing: string };
              onWrite?: (s: CallState) => void;
            } = {}
          ) =>
            ({
              secret: "test-secret",
              deploy: { domains: overrides.domains ?? [], cloudflare: overrides.cloudflare ?? false },
              edge: { cache: null, siteRecheckMs: 60_000, background: () => {} },
              site: () => ({
                served: async () =>
                  overrides.liveDocId
                    ? {
                        same: false,
                        served: {
                          page: {
                            gen: "g1",
                            docId: overrides.liveDocId,
                            address: "/ada/notes",
                            before: "",
                            after: "",
                            files: ["index.html"],
                            site: { redirects: [] },
                            at: 1,
                            version: 1,
                          },
                          bars: false,
                        },
                      }
                    : null,
              }),
              signIn: { mode: "gate" },
              sessionOf: async () => (overrides.session === undefined ? { login: "ada", name: "Ada" } : overrides.session),
              agentSettings: async () => overrides.cfg ?? baseCfg,
              directory: {
                get: async (id: string) => (overrides.docFound === false ? null : { id, owner: "ada", slug: "notes", test: false }),
                access: async () => (overrides.access === undefined ? "owner" : overrides.access),
                config: {
                  get: async (k: string) =>
                    k === "document_llm_api"
                      ? (overrides.apiOn ?? true)
                      : k === "document_llm_daily_usd"
                        ? (overrides.budget ?? 10)
                        : k === "document_llm_models"
                          ? (overrides.models ?? ["haiku", DEFAULT_PAGE_LLM_MODEL])
                          : k === "document_llm_max_tokens"
                            ? 512
                            : k === "document_llm_guests"
                              ? (overrides.guestsOn ?? false)
                              : false,
                },
                pageLlm: {
                  setting: async () => overrides.setting ?? { on: true, model: "haiku", who: "signed_in" },
                  used: async (_at: number, login?: string) =>
                    login ? (overrides.mineUsed ?? { requests: 0, tokens: 0 }) : (overrides.allUsed ?? { requests: 0, tokens: 0 }),
                  usedByGuests: async () => overrides.guestsUsed ?? { requests: 0, tokens: 0 },
                  start: async () => (overrides.startId === undefined ? "call-1" : overrides.startId),
                  write: async (_id: string, st: CallState) => overrides.onWrite?.(st),
                },
              },
            }) as unknown as Platform;

          const callRoute = async (route: typeof pageLlmApi, req: Request, platform: Platform) => {
            const res = toWeb(
              await Effect.runPromise(
                route.pipe(
                  Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req)),
                  Effect.provideService(CurrentPlatform, platform)
                )
              )
            );
            return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
          };

          if (kind === "status-on-off-signedout") {
            const rOn = await callRoute(pageLlmApi, new Request("https://erga.example/api/llm?document=doc1"), makePlatform());
            const rOff = await callRoute(
              pageLlmApi,
              new Request("https://erga.example/api/llm?document=doc1"),
              makePlatform({ session: null })
            );
            const ok =
              rOn.status === 200 &&
              rOn.body?.on === true &&
              rOn.body?.model === MODELS.haiku.label &&
              rOn.body?.signedIn === true &&
              rOn.body?.providers === undefined &&
              rOff.status === 200 &&
              rOff.body?.on === false &&
              rOff.body?.signedIn === false &&
              Array.isArray(rOff.body?.providers);
            observe("result", { ok });
            return;
          }

          if (kind === "method-and-origin") {
            const p = makePlatform();
            const rNoOrigPost = await callRoute(pageLlmApi, new Request("https://erga.example/api/llm", { method: "POST", body: "{}" }), p);
            const rPut = await callRoute(
              pageLlmApi,
              new Request("https://erga.example/api/llm", { method: "PUT", headers: { Origin: "https://erga.example" } }),
              p
            );
            const rBadJson = await callRoute(
              pageLlmApi,
              new Request("https://erga.example/api/llm", {
                method: "POST",
                headers: { Origin: "https://erga.example", "Content-Type": "application/json" },
                body: JSON.stringify({ wrong: true }),
              }),
              p
            );
            const ok = rNoOrigPost.status === 403 && rPut.status === 405 && rBadJson.status === 400 && rBadJson.body?.code === "error";
            observe("result", { ok });
            return;
          }

          if (kind === "custom-domain-live-and-other") {
            const p = makePlatform({
              domains: ["docs.example"],
              liveDocId: "doc1",
              session: null,
              guestsOn: true,
              setting: { on: true, model: "haiku", who: "all" },
            });
            const tok = await pageToken("test-secret", "doc1", Date.now());
            const rOtherStatus = await callRoute(domainLlmApi, new Request("https://docs.example/_erga/api/llm?document=doc2"), p);
            const rOtherAsk = await callRoute(
              domainLlmApi,
              new Request("https://docs.example/_erga/api/llm", {
                method: "POST",
                headers: { Origin: "https://docs.example", "Content-Type": "application/json" },
                body: JSON.stringify({ document: "doc2", messages: [{ role: "user", content: "hi" }], token: tok }),
              }),
              p
            );
            const rLiveAsk = await callRoute(
              domainLlmApi,
              new Request("https://docs.example/_erga/api/llm", {
                method: "POST",
                headers: { Origin: "https://docs.example", "Content-Type": "application/json" },
                body: JSON.stringify({ document: "doc1", system: "Be brief", messages: [{ role: "user", content: "hi" }], token: tok }),
              }),
              p
            );
            const ok =
              rOtherStatus.status === 200 &&
              rOtherStatus.body?.on === false &&
              rOtherAsk.status === 403 &&
              rOtherAsk.body?.code === "off" &&
              rLiveAsk.status === 200 &&
              rLiveAsk.body?.text === "Hi";
            observe("result", { ok });
            return;
          }

          if (kind === "guest-full-flow") {
            const tok = await pageToken("test-secret", "doc1", Date.now());
            const startedLogins: string[] = [];
            const site = { domains: ["docs.example"], liveDocId: "doc1", session: null, guestsOn: true };
            /** A published site with guests on, behind Cloudflare or another front: each call it starts says who is counted. */
            const tracked = (cloudflare: boolean, logins: string[]) => {
              const p = makePlatform({ ...site, cloudflare, setting: { on: true, model: "haiku", who: "all" } });
              (p.directory.pageLlm as unknown as { start: (a: { login: string }) => Promise<string> }).start = async (a) => {
                logins.push(a.login);
                return "call-1";
              };
              return p;
            };
            const pTracked = tracked(true, startedLogins);
            // Behind another front a guest writes Cloudflare's header itself: it is not read, so a new address in it
            // is no new guest. The guest is the last address of X-Forwarded-For, which that front adds.
            const proxied: string[] = [];
            const pProxied = tracked(false, proxied);
            const post = (headers: Record<string, string>, token?: string, maxTokens?: number, p = pTracked) =>
              callRoute(
                domainLlmApi,
                new Request("https://docs.example/_erga/api/llm", {
                  method: "POST",
                  headers: { Origin: "https://docs.example", "Content-Type": "application/json", ...headers },
                  body: JSON.stringify({
                    document: "doc1",
                    messages: [{ role: "user", content: "hi" }],
                    ...(token ? { token } : {}),
                    ...(maxTokens != null ? { max_tokens: maxTokens } : {}),
                  }),
                }),
                p
              );
            for (const [own, forwarded] of [
              ["203.0.113.5", "198.51.100.1, 198.51.100.9"],
              ["203.0.113.6", "198.51.100.2, 198.51.100.9"],
              ["203.0.113.7", "198.51.100.9, 198.51.100.8"],
            ])
              await post({ "CF-Connecting-IP": own, "X-Forwarded-For": forwarded }, tok, undefined, pProxied);
            const rCrossSite = await post({ "Sec-Fetch-Site": "cross-site" }, tok);
            const rBadTok = await post({ "Sec-Fetch-Site": "same-origin" }, "bad-token");
            const rOk = await post({ "Sec-Fetch-Site": "same-origin", "CF-Connecting-IP": "203.0.113.5" }, tok, 128);
            const rOkNoIp = await post({ "Sec-Fetch-Site": "same-origin" }, tok);
            const rAgentTok = await callRoute(
              pageLlmApi,
              new Request("https://erga.example/api/llm", {
                method: "POST",
                headers: { Origin: "https://erga.example", "Content-Type": "application/json" },
                body: JSON.stringify({ document: "doc1", messages: [{ role: "user", content: "hi" }] }),
              }),
              makePlatform({ session: { login: "ada", name: "Ada", agent: { id: "g1", label: "cli" } } as never })
            );
            const rWhoSignedIn = await callRoute(
              domainLlmApi,
              new Request("https://docs.example/_erga/api/llm", {
                method: "POST",
                headers: { Origin: "https://docs.example", "Content-Type": "application/json" },
                body: JSON.stringify({ document: "doc1", messages: [{ role: "user", content: "hi" }], token: tok }),
              }),
              makePlatform({ ...site, setting: { on: true, model: "haiku", who: "signed_in" } })
            );
            const rGuestUnseen = await callRoute(
              pageLlmApi,
              new Request("https://erga.example/api/llm", {
                method: "POST",
                headers: { Origin: "https://erga.example", "Content-Type": "application/json" },
                body: JSON.stringify({ document: "doc1", messages: [{ role: "user", content: "hi" }], token: tok }),
              }),
              makePlatform({ session: null, guestsOn: true, setting: { on: true, model: "haiku", who: "all" } })
            );
            const ok =
              rCrossSite.status === 403 &&
              rBadTok.status === 403 &&
              String(rBadTok.body?.error ?? "").includes("Reload") &&
              rOk.status === 200 &&
              rOk.body?.text === "Hi" &&
              rOkNoIp.status === 200 &&
              startedLogins.length === 2 &&
              startedLogins[0]!.startsWith("ip:") &&
              startedLogins[1]!.startsWith("ip:") &&
              startedLogins[0] !== startedLogins[1] &&
              proxied.length === 3 &&
              proxied[0] === proxied[1] &&
              proxied[0] !== proxied[2] &&
              !startedLogins.includes(proxied[0]!) &&
              rAgentTok.status === 401 &&
              rWhoSignedIn.status === 401 &&
              rWhoSignedIn.body?.code === "sign_in" &&
              rGuestUnseen.status === 401 &&
              rGuestUnseen.body?.code === "sign_in";
            observe("result", { ok });
            return;
          }

          if (kind === "limits-and-budget") {
            const tok = await pageToken("test-secret", "doc1", Date.now());
            const post = (p: Platform) =>
              callRoute(
                pageLlmApi,
                new Request("https://erga.example/api/llm", {
                  method: "POST",
                  headers: { Origin: "https://erga.example", "Content-Type": "application/json" },
                  body: JSON.stringify({
                    document: "doc1",
                    messages: [{ role: "user", content: "hi" }],
                  }),
                }),
                p
              );
            const rGuestsCap = await callRoute(
              domainLlmApi,
              new Request("https://docs.example/_erga/api/llm", {
                method: "POST",
                headers: { Origin: "https://docs.example", "Content-Type": "application/json" },
                body: JSON.stringify({ document: "doc1", messages: [{ role: "user", content: "hi" }], token: tok }),
              }),
              makePlatform({
                domains: ["docs.example"],
                liveDocId: "doc1",
                session: null,
                guestsOn: true,
                setting: { on: true, model: "haiku", who: "all" },
                guestsUsed: { requests: PAGE_LLM_LIMITS.guests.requests, tokens: 0 },
              })
            );
            const rServerCap = await post(makePlatform({ allUsed: { requests: PAGE_LLM_LIMITS.server.requests, tokens: 0 } }));
            const rSpendCap = await post(makePlatform({ startId: null }));
            const rBudgetZero = await post(makePlatform({ budget: 0 }));
            const rAdminOff = await post(makePlatform({ apiOn: false }));
            const ok =
              rGuestsCap.status === 429 &&
              String(rGuestsCap.body?.error ?? "").includes("aren't signed in") &&
              rServerCap.status === 429 &&
              String(rServerCap.body?.error ?? "").includes("server's limit") &&
              rSpendCap.status === 429 &&
              String(rSpendCap.body?.error ?? "").includes("spend limit") &&
              rBudgetZero.status === 403 &&
              rBudgetZero.body?.code === "off" &&
              rAdminOff.status === 403 &&
              rAdminOff.body?.code === "off";
            observe("result", { ok });
            return;
          }

          // validation-and-decide-branches
          const postBody = (body: Record<string, unknown>, p = makePlatform()) =>
            callRoute(
              pageLlmApi,
              new Request("https://erga.example/api/llm", {
                method: "POST",
                headers: { Origin: "https://erga.example", "Content-Type": "application/json" },
                body: JSON.stringify(body),
              }),
              p
            );
          const rEmptyMsgs = await postBody({ document: "doc1", messages: [] });
          const rLastAsst = await postBody({ document: "doc1", messages: [{ role: "assistant", content: "hi" }] });
          const rExactMsgs = await postBody({
            document: "doc1",
            messages: Array.from({ length: PAGE_LLM_LIMITS.messages }, () => ({ role: "user", content: "x" })),
          });
          const rTooMany = await postBody({
            document: "doc1",
            messages: Array.from({ length: PAGE_LLM_LIMITS.messages + 1 }, () => ({ role: "user", content: "x" })),
          });
          const rExactChars = await postBody({
            document: "doc1",
            system: "s".repeat(PAGE_LLM_LIMITS.inputChars - 1),
            messages: [{ role: "user", content: "x" }],
          });
          const rTooLong = await postBody({
            document: "doc1",
            system: "s".repeat(PAGE_LLM_LIMITS.inputChars),
            messages: [{ role: "user", content: "x" }],
          });
          const rNoDoc = await postBody(
            { document: "doc1", messages: [{ role: "user", content: "x" }] },
            makePlatform({ docFound: false })
          );
          const rDocOff = await postBody(
            { document: "doc1", messages: [{ role: "user", content: "x" }] },
            makePlatform({ setting: { on: false, model: "haiku", who: "signed_in" } })
          );
          const rMissingCfg = await postBody(
            { document: "doc1", messages: [{ role: "user", content: "x" }] },
            makePlatform({ cfg: { missing: "no key" } })
          );
          const rUnseen = await postBody({ document: "doc1", messages: [{ role: "user", content: "x" }] }, makePlatform({ access: null }));
          const rModelOff = await postBody(
            { document: "doc1", messages: [{ role: "user", content: "x" }] },
            makePlatform({ models: ["sonnet"] })
          );
          const rFallbackModel = await postBody(
            { document: "doc1", messages: [{ role: "user", content: "x" }] },
            makePlatform({ setting: { on: true, model: "unknown-model", who: "signed_in" } })
          );
          const rOwnModeNoKey = await postBody(
            { document: "doc1", messages: [{ role: "user", content: "x" }] },
            makePlatform({ cfg: { ...baseCfg, mode: "own" } })
          );
          let errState: CallState | null = null;
          sseBody = () => sseText("Hi", "invalid_reason");
          const rFinishErr = await postBody(
            { document: "doc1", messages: [{ role: "user", content: "x" }] },
            makePlatform({ onWrite: (st) => (errState = st) })
          );
          const billed = errState ? countedTokens(errState) : { input: 0, output: 0 };
          const ok =
            rEmptyMsgs.status === 400 &&
            rLastAsst.status === 400 &&
            rExactMsgs.status === 200 &&
            rTooMany.status === 400 &&
            rExactChars.status === 200 &&
            rTooLong.status === 400 &&
            rNoDoc.status === 403 &&
            rDocOff.status === 403 &&
            rMissingCfg.status === 403 &&
            rUnseen.status === 403 &&
            rModelOff.status === 403 &&
            rFallbackModel.status === 200 &&
            rOwnModeNoKey.status === 403 &&
            rFinishErr.status === 502 &&
            billed.input + billed.output > 0;
          observe("result", { ok });
        } finally {
          globalThis.fetch = realFetch;
        }
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("AGENTS-PAGELLM-02", "result", res, exp, "page-llm matrix check failed") ?? pass;
  },
  determinism: true,
});

// ================================================================ 3. Deep Models & Page-LLM Contracts

type DeepCase = ModelsDeepCase | PageLlmDeepCase;

const DEEP_CASES: readonly FixedHistory<DeepCase>[] = [...MODELS_DEEP_CASES, ...PAGELLM_DEEP_CASES];

defineOracle<DeepCase, DeepCase, { ok: true }>({
  id: "agents.models-pagellm-deep",
  owns: ["agents/models.ts", "agents/script-model.ts", "agents/page-llm.ts"],
  law: {
    id: "AGENTS-MODELS-PAGELLM-DEEP",
    statement:
      "agents/models.ts enforces settings/fit/descriptionKey, exact provider payloads/headers/efforts, thinkingFrom/messagesFor cross-provider filtering and ID rewriting, fitPictures thresholds, and passing/modelError/cutShort; agents/script-model.ts enforces scriptModel; agents/page-llm.ts enforces visitor vs guest limits, config/status/origin/method errors, prompt forwarding, and SSE stream failure/usage accounting.",
    authority: "agents/models.ts; agents/script-model.ts; agents/page-llm.ts",
  },
  histories: { fixed: DEEP_CASES },
  model: () => ({ ok: true as const }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(kind, observe) {
        const ok = kind.startsWith("models-")
          ? await runModelsDeepCase(kind as ModelsDeepCase)
          : await runPageLlmDeepCase(kind as PageLlmDeepCase);
        observe("result", { ok });
      },
    },
  ],
  check(_input, trace) {
    return (trace[0]?.value as { ok?: boolean })?.ok ? pass : violation("AGENTS-MODELS-PAGELLM-DEEP", "result", "deep check failed");
  },
});
