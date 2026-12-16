// What the agents share of the model runtime: the models a person can switch between (shared/models.ts) and the
// keys that run them, the agent's configuration (from the stored keys, the Worker's bindings and the admin's
// settings), the model for a turn (each provider on Effect AI: Anthropic, OpenAI, OpenRouter, and Google through
// OpenAI-compatible Chat Completions), and the free scripted model the test suites run on (ERGA_AGENT_MODEL=script).

import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AiError, LanguageModel, type Prompt, type Response } from "effect/ai";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type { AnthropicLanguageModel } from "@effect/ai-anthropic";
import type { OpenAiLanguageModel } from "@effect/ai-openai";
import type { OpenAiClient as CompatClient, OpenAiLanguageModel as CompatLanguageModel } from "@effect/ai-openai-compat";
import type { OpenRouterLanguageModel } from "@effect/ai-openrouter";
import { CREDENTIALS, type Credentials, type PersonKeys } from "../server/directory/index.ts";
import {
  DEFAULT_MODEL,
  fitModel,
  MODELS,
  PROVIDERS,
  usableModels,
  type KeySetup,
  type ModelChoice,
  type Provider,
  type Usable,
} from "../shared/models.ts";
import { base64PictureSize, PICTURES, tooLarge } from "../shared/picture.ts";

export { DEFAULT_MODEL, isModelChoice, MODELS, type ModelChoice } from "../shared/models.ts";

type Keys = Partial<Record<Provider, Redacted.Redacted<string>>>;

export interface AgentConfig {
  /** The person's own keys, by provider. */
  own: Keys;
  /** The server's keys, by provider (stored on /admin/agents, else the deploy's Worker secret). */
  server: Keys;
  /** The agent_keys setting: "own" means the server's keys run nothing. */
  mode: "server" | "own";
  /** The agent_models_off setting: models a server key doesn't run. */
  off: readonly string[];
  /** The model sessions start on, or the scripted test model (every model is scripted then). */
  model: ModelChoice | "script";
  effort: string;
}

/** The agent's settings, or why it's off (no key it can use), with the server's keys (the descriptions of versions use Anthropic's). */
export type AgentSettings = AgentConfig | { readonly missing: string; readonly server?: Keys };

export const isScript = (cfg: AgentConfig) => cfg.model == "script";

const providersOf = (keys: Keys) => PROVIDERS.filter((p) => keys[p] && Redacted.value(keys[p]));
export const keySetup = (cfg: AgentConfig): KeySetup => ({
  own: providersOf(cfg.own),
  server: providersOf(cfg.server),
  mode: cfg.mode,
  off: cfg.off,
});

/** The models the person can use now, with whose key runs each. */
export const usable = (cfg: AgentConfig): Usable[] => usableModels(keySetup(cfg));

/** The model to be on: `wanted` if the person can use it, else the configured one, else the first they can. */
export const fit = (cfg: AgentConfig, wanted: ModelChoice | null): ModelChoice | null =>
  fitModel(keySetup(cfg), wanted ?? (cfg.model == "script" ? DEFAULT_MODEL : cfg.model));

/** The key that runs `choice` for this person now, or null: their own wins; a server key only as the settings allow. */
export function keyFor(cfg: AgentConfig, choice: ModelChoice): Redacted.Redacted<string> | null {
  const u = usable(cfg).find((x) => x.choice == choice);
  return u ? ((u.key == "own" ? cfg.own : cfg.server)[u.provider] ?? null) : null;
}

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** The agent's model and effort, from the Worker's bindings. */
const settings = Config.all({
  model: Config.withDefault(Config.Literals([...(Object.keys(MODELS) as ModelChoice[]), "script"], "ERGA_AGENT_MODEL"), DEFAULT_MODEL),
  effort: Config.withDefault(Config.Literals(EFFORTS, "ERGA_AGENT_EFFORT"), "medium"),
});

/** The model and effort from a provider (the Worker's bindings), or what's wrong with them. */
const modelFrom = (
  provider: ConfigProvider.ConfigProvider
): Effect.Effect<{ model: ModelChoice | "script"; effort: string } | { missing: string }> =>
  Effect.gen(function* () {
    const read = yield* Effect.result(settings.parse(provider));
    if (read._tag == "Success") return read.success;
    // "ERGA_AGENT_MODEL should be "opus-fast" or "opus" or ..."", not the schema's own wording.
    const m = /Expected (.+)\n\s*at \["(\w+)"\]/.exec(read.failure.message);
    return { missing: m ? `${m[2]} should be ${m[1].replaceAll(" | ", " or ")}` : read.failure.message };
  });

declare module "../server/platform.ts" {
  interface Platform {
    /**
     * The agents' settings as they are now: the server's keys (stored, else the deploy's), the admin's choices, and
     * `login`'s own keys (none without one); or why there's none. Read at each turn.
     */
    agentSettings(login?: string): Promise<AgentSettings>;
  }
}

/** What the agent pane says when the stored key doesn't open on this server. */
export const UNREADABLE_KEY =
  "the stored Anthropic API key doesn't open on this server: it was encrypted with another server's SECRETS_KEY. An admin pastes the key again on /admin/agents, or you add your own in Settings";

/** What the agent pane says when no key runs any model. */
const NO_KEY =
  "no API key is set (add your own in Settings, or an admin sets one on /admin/agents; locally, export ANTHROPIC_API_KEY before bun start, or put it in .dev.vars)";
const OWN_KEYS = "the admin asks each user to bring their own API key, and you have none yet. Add one in Settings, Agent";

/** Where the server's keys and the admin's choices are read: the directory's stored keys and its settings. */
export interface KeySource {
  credentials: Pick<Credentials, "opened">;
  personKeys: Pick<PersonKeys, "opened">;
  config: { get(key: "agent_keys" | "agent_models_off"): Promise<unknown> };
}

/**
 * The agents' settings, as they are now: each provider's key an admin stored on /admin/agents, else the Worker
 * secret of the same name in `env`; the admin's agent_keys and agent_models_off; and `login`'s own keys. Read at
 * each turn (a few rows of the database), so a key or a setting that changes reaches every agent at its next turn,
 * with no reload. No directory: the Worker secrets only.
 */
export async function agentSettingsFrom(env: object, dir: KeySource | null, login?: string): Promise<AgentSettings> {
  const vars = env as Record<string, unknown>;
  const chosen = await Effect.runPromise(modelFrom(ConfigProvider.fromUnknown(env)));
  if ("missing" in chosen) return chosen;
  // One read at a time would add up each stall of the database; these reads don't depend on each other.
  const none = { key: null, unreadable: false };
  const [stored, theirs, keys, turnedOff] = await Promise.all([
    Promise.all(
      PROVIDERS.map((p) =>
        dir
          ? dir.credentials.opened(p).catch((e: unknown) => {
              console.log(
                `couldn't read the stored ${CREDENTIALS[p].label}, so the Worker secret stands: ${e instanceof Error ? e.message : e}`
              );
              return none;
            })
          : none
      )
    ),
    dir && login
      ? dir.personKeys
          .opened(login)
          .catch((e: unknown) => (console.log(`couldn't read ${login}'s own keys: ${e instanceof Error ? e.message : e}`), {}))
      : {},
    dir?.config.get("agent_keys"),
    dir?.config.get("agent_models_off"),
  ]);
  const server: Keys = {};
  let unreadable = false;
  PROVIDERS.forEach((p, i) => {
    if (p == "anthropic" && stored[i].unreadable) unreadable = true;
    const key = stored[i].key ?? (typeof vars[CREDENTIALS[p].env] == "string" ? (vars[CREDENTIALS[p].env] as string) : "");
    if (key) server[p] = Redacted.make(key);
  });
  const own: Keys = {};
  for (const [p, key] of Object.entries(theirs) as [Provider, string][]) if (key) own[p] = Redacted.make(key);
  const mode = keys == "own" ? "own" : "server",
    off = Array.isArray(turnedOff) ? turnedOff.filter((m): m is string => typeof m == "string") : [];
  const cfg: AgentConfig = { own, server, mode, off, model: chosen.model, effort: chosen.model == "script" ? "medium" : chosen.effort };
  if (isScript(cfg) || usable(cfg).length) return cfg;
  return { missing: mode == "own" ? OWN_KEYS : unreadable ? UNREADABLE_KEY : NO_KEY, server };
}

/** A model that fails at once, with `why`: a turn asked for a model with no key (the loop checks first). */
const failing = (why: string): Layer.Layer<LanguageModel.LanguageModel> => {
  const fail = AiError.make({ module: "erga", method: "streamText", reason: new AiError.UnknownError({ description: why }) });
  return Layer.effect(LanguageModel.LanguageModel, LanguageModel.make({ generateText: () => fail, streamText: () => Stream.fail(fail) }));
};

/**
 * The model behind a conversation, for one turn, with the key and effort as they are now; or the scripted model.
 * Claude runs on Effect AI's Anthropic provider: adaptive thinking with summaries (so the panel can show them), the
 * effort, and fast mode (`speed: "fast"`: Opus 5.5 and Fable 5.2 take it with no beta header); tools go as plain JSON
 * Schema, not strict. OpenAI runs on `@effect/ai-openai` (Responses API), OpenRouter on `@effect/ai-openrouter`, and
 * Google Gemini on `@effect/ai-openai-compat` through Google's OpenAI-compatible address.
 *
 * Anthropic refuses a request for a thinking block made under another system prompt, tool list or earlier messages
 * ("bound to a different conversation"). The loop sends no such block that it knows of (thinkingFrom, fitPictures);
 * for one it doesn't know of, each request asks the API to drop the block and answer (`drop_block`, with BINDING).
 */
export function languageModel(cfg: AgentConfig, choice: ModelChoice | null): Layer.Layer<LanguageModel.LanguageModel> {
  if (isScript(cfg) || choice == null) return scriptModel(choice ? MODELS[choice].label : "script");
  const m: (typeof MODELS)[ModelChoice] & { fast?: boolean } = MODELS[choice];
  const apiKey = keyFor(cfg, choice);
  if (!apiKey) return failing(`${m.label} has no key to run it now`);
  if (m.provider == "openai")
    return openai(
      m.id,
      { store: false, strictJsonSchema: false, reasoning: { effort: effortOf(cfg.effort) }, ...(m.fast ? { service_tier: "fast" } : {}) },
      apiKey
    );
  if (m.provider == "openrouter") return openrouter(m.id, { strictJsonSchema: false, reasoning: { effort: effortOf(cfg.effort) } }, apiKey);
  if (m.provider == "google") return google(m.id, { strictJsonSchema: false, reasoning_effort: googleEffort(m.id, cfg.effort) }, apiKey);
  const config = {
    max_tokens: 64_000,
    thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } },
    output_config: { effort: cfg.effort },
    structuredOutputs: false,
    ...(m.fast ? { speed: "fast" } : {}),
  } as unknown as AnthropicConfig;
  return anthropic(m.id, config, apiKey, BINDING);
}

/** The value of the anthropic-beta header that lets a request set `thinking.block_binding`. */
const BINDING = "thinking-binding-controls-2026-08-01";
/** Google's OpenAI-compatible Gemini endpoint: supports `reasoning_effort` and `extra_content.google.thought_signature`. */
const GEMINI_API = "https://generativelanguage.googleapis.com/v1beta/openai";
/** Gemini 4 models that accept `xhigh` thinking; the other Gemini models top out at `high`. */
const GEMINI_XHIGH = new Set(["gemini-4-neon", "gemini-4-hydrogen"]);
/** OpenAI models that refuse `reasoning.effort: "none"`. */
const OPENAI_NO_NONE = new Set(["gpt-6.2-sol", "gpt-6.2-astra"]);

type Effort = (typeof EFFORTS)[number];
const effortOf = (effort: string): Exclude<Effort, "max"> =>
  effort == "max" ? "xhigh" : EFFORTS.includes(effort as Effort) ? (effort as Exclude<Effort, "max">) : "medium";
const googleEffort = (id: string, effort: string | null): string =>
  effort == null ? "low" : effort == "max" || effort == "xhigh" ? (GEMINI_XHIGH.has(id) ? "xhigh" : "high") : effortOf(effort);

/** The fetch of the moment: Effect's default is the first one it saw (a test's stub, say). */
export const fetchLayer = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.Fetch, ((input, init) => globalThis.fetch(input, init)) as typeof fetch))
);

// The providers' code is large (the APIs' generated schemas), and only a turn needs it: each loads at its first use,
// in a module of its own, so the Worker's start does not run it (tests/rules/worker-start.test.ts). On Cloudflare a
// new copy still reads it: the size of the whole upload has its own limit (tests/unit/deploy/deploy.test.ts).

/** Claude on Effect AI's Anthropic provider; `beta`: one more value of each request's anthropic-beta header. */
const anthropic = (
  model: string,
  config: AnthropicConfig,
  apiKey: Redacted.Redacted<string>,
  beta?: string
): Layer.Layer<LanguageModel.LanguageModel> =>
  Layer.unwrap(
    Effect.promise(() => import("@effect/ai-anthropic")).pipe(
      Effect.map(({ AnthropicClient, AnthropicLanguageModel }) =>
        AnthropicLanguageModel.layer({ model, config }).pipe(
          Layer.provide(
            AnthropicClient.layer({
              apiKey,
              transformClient: HttpClient.mapRequest((req) =>
                beta
                  ? HttpClientRequest.setHeader(req, "anthropic-beta", [req.headers["anthropic-beta"], beta].filter(Boolean).join(","))
                  : req
              ),
            })
          ),
          Layer.provide(fetchLayer)
        )
      )
    )
  );

/** OpenAI on Effect AI's Responses API provider. */
const openai = (model: string, config: OpenAiConfig, apiKey: Redacted.Redacted<string>): Layer.Layer<LanguageModel.LanguageModel> =>
  Layer.unwrap(
    Effect.promise(() => import("@effect/ai-openai")).pipe(
      Effect.map(({ OpenAiClient, OpenAiLanguageModel }) =>
        OpenAiLanguageModel.layer({ model, config }).pipe(Layer.provide(OpenAiClient.layer({ apiKey })), Layer.provide(fetchLayer))
      )
    )
  );

/** OpenRouter on Effect AI's OpenRouter provider. */
const openrouter = (model: string, config: OpenRouterConfig, apiKey: Redacted.Redacted<string>): Layer.Layer<LanguageModel.LanguageModel> =>
  Layer.unwrap(
    Effect.promise(() => import("@effect/ai-openrouter")).pipe(
      Effect.map(({ OpenRouterClient, OpenRouterLanguageModel }) =>
        OpenRouterLanguageModel.layer({ model, config }).pipe(Layer.provide(OpenRouterClient.layer({ apiKey })), Layer.provide(fetchLayer))
      )
    )
  );

// Trap: Gemini can stream a separate, unindexed tool_calls[0] for each call. The
// compat adapter appends arguments by index (defaulting to position in the chunk).
// Give each ID its own slot for this response. A delta without an ID continues
// the call at its wire index, or its position when the index is absent.
function geminiCalls(client: CompatClient.Service): CompatClient.Service {
  return {
    ...client,
    createResponseStream: (request) =>
      Effect.map(client.createResponseStream(request), ([response, stream]) => {
        const ids = new Map<string, number>(),
          slots = new Map<number, number>();
        let next = 0;
        return [
          response,
          Stream.map(stream, (event) => {
            if (event === "[DONE]" || !("choices" in event)) return event;
            const choices = event.choices.map((choice) => {
              const calls = choice.delta?.tool_calls;
              if (!calls?.length) return choice;
              const tool_calls = calls.map((call, position) => {
                const wire = call.index ?? position;
                const index = (call.id ? ids.get(call.id) : slots.get(wire)) ?? next++;
                if (call.id) ids.set(call.id, index);
                slots.set(wire, index);
                return { ...call, index };
              });
              return { ...choice, delta: { ...choice.delta, tool_calls } };
            });
            return { ...event, choices };
          }),
        ];
      }),
  };
}

/** Google Gemini on Effect AI's OpenAI-compatible Chat Completions provider. */
const google = (model: string, config: CompatConfig, apiKey: Redacted.Redacted<string>): Layer.Layer<LanguageModel.LanguageModel> =>
  Layer.unwrap(
    Effect.promise(() => import("@effect/ai-openai-compat")).pipe(
      Effect.map(({ OpenAiClient, OpenAiLanguageModel }) =>
        OpenAiLanguageModel.layer({ model, config }).pipe(
          Layer.updateService(OpenAiClient.OpenAiClient, geminiCalls),
          Layer.provide(OpenAiClient.layer({ apiKey, apiUrl: GEMINI_API })),
          Layer.provide(fetchLayer)
        )
      )
    )
  );

/**
 * The model a document's page calls as its visitor (agents/page-llm.ts), with the server's key, by one rule for every
 * model: at most `maxTokens` tokens out, no tools, the least thinking the model has (none, where it can be off; a
 * model that always thinks spends a part of `maxTokens` on it), and fast mode if `choice` is a fast one; or the
 * scripted model. Null: no server key runs `choice` now (the server has none for its provider, or each person brings
 * their own). The agents' models count for nothing here.
 */
export function pageModel(cfg: AgentConfig, choice: ModelChoice, maxTokens: number): Layer.Layer<LanguageModel.LanguageModel> | null {
  if (isScript(cfg)) return scriptModel(MODELS[choice].label);
  const m: (typeof MODELS)[ModelChoice] & { fast?: boolean } = MODELS[choice];
  const apiKey = cfg.mode == "server" ? cfg.server[m.provider] : undefined;
  if (!apiKey) return null;
  if (m.provider == "openai")
    return openai(
      m.id,
      {
        store: false,
        strictJsonSchema: false,
        max_output_tokens: maxTokens,
        ...(OPENAI_NO_NONE.has(m.id) ? {} : { reasoning: { effort: "none" } }),
        ...(m.fast ? { service_tier: "fast" } : {}),
      },
      apiKey
    );
  if (m.provider == "openrouter")
    return openrouter(
      m.id,
      {
        strictJsonSchema: false,
        max_completion_tokens: maxTokens,
        ...(m.id == "~x-ai/grok-latest" ? {} : { reasoning: { effort: "none" } }),
      },
      apiKey
    );
  if (m.provider == "google")
    return google(m.id, { strictJsonSchema: false, max_output_tokens: maxTokens, reasoning_effort: googleEffort(m.id, null) }, apiKey);
  const config = { max_tokens: maxTokens, structuredOutputs: false, ...(m.fast ? { speed: "fast" } : {}) } as unknown as AnthropicConfig;
  return anthropic(m.id, config, apiKey);
}

type Sent = {
  type?: string;
  id?: string;
  text?: string;
  mediaType?: string;
  data?: unknown;
  modelOutput?: readonly Sent[];
  options?: {
    anthropic?: { info?: unknown };
    openai?: { itemId?: string | null };
    "openai-compat"?: { reasoningField?: string | null; extraContent?: unknown };
    openrouter?: unknown;
  };
};

/**
 * The messages as the model of `choice` takes them, whichever model made them (the person switched models): each
 * API refuses a request for one part that it doesn't take.
 *
 * - A text with no words goes (Claude's before a tool call, a tool's empty result): Anthropic refuses the request
 *   for it.
 * - Each provider keeps only its own thinking blocks, and thinking after a turn's last words or call goes (Anthropic
 *   and OpenAI refuse it there). A turn with nothing left goes.
 * - Anthropic takes a tool call's id only in letters, digits, _ and -, 64 at most; another provider's (OpenAI's
 *   "call_…|fc_…") is rewritten the same way in the call and its result.
 * - OpenRouter expects a `data:` URL on image parts; Chat Completions providers (Google, OpenRouter) cannot carry
 *   images inside `role: "tool"`, so tool-result images follow as a user message.
 */
export function messagesFor<M extends { role: string; content: unknown }>(
  choice: ModelChoice | null,
  messages: readonly M[]
): readonly M[] {
  if (!choice) return messages;
  const to = MODELS[choice];
  const claude = to.provider == "anthropic";
  const chat = to.provider == "google" || to.provider == "openrouter";
  const ownReasoning = (p: Sent): boolean =>
    to.provider == "anthropic"
      ? p.options?.anthropic?.info != null
      : to.provider == "openai"
        ? p.options?.openai?.itemId != null
        : to.provider == "google"
          ? p.options?.["openai-compat"]?.reasoningField != null
          : p.options?.openrouter != null;
  const takes = (p: Sent): boolean => (p.type == "reasoning" ? ownReasoning(p) : p.type != "text" || !!p.text?.trim());
  const filePart = (p: Sent): Sent =>
    to.provider == "openrouter" &&
    p.type == "file" &&
    typeof p.data == "string" &&
    p.mediaType?.startsWith("image/") &&
    !/^(data:|https?:\/\/)/i.test(p.data)
      ? { ...p, data: `data:${p.mediaType};base64,${p.data}` }
      : p;
  const ids = new Map<string, string>();
  const used = new Set<string>();
  const mapId = (raw: string): string => {
    const seen = ids.get(raw);
    if (seen) return seen;
    const base = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "call";
    let nextId = base;
    for (let n = 2; used.has(nextId); n++) {
      const suffix = `_${n}`;
      nextId = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    }
    ids.set(raw, nextId);
    used.add(nextId);
    return nextId;
  };
  const id = (p: Sent): Sent => (claude && p.id && (p.type == "tool-call" || p.type == "tool-result") ? { ...p, id: mapId(p.id) } : p);
  const out: M[] = [];
  let pendingImages: Sent[] = [];
  const flushImages = () => {
    if (!pendingImages.length) return;
    out.push({
      role: "user",
      content: [{ type: "text", text: "Attached image(s) from the tool result above:" }, ...pendingImages],
    } as unknown as M);
    pendingImages = [];
  };
  for (const m of messages) {
    if (!Array.isArray(m.content)) {
      if (typeof m.content == "string" && !m.content.trim()) continue;
      if (m.role != "tool") flushImages();
      out.push(m);
      continue;
    }
    const content = (m.content as Sent[])
      .filter(takes)
      .map((p) => id(filePart(p.modelOutput ? { ...p, modelOutput: p.modelOutput.filter(takes).map(filePart) } : p)));
    if (m.role == "assistant") while (content.at(-1)?.type == "reasoning") content.pop();
    if (!content.length) continue;
    if (m.role != "tool") flushImages();
    out.push({ ...m, content });
    if (chat && m.role == "tool") {
      for (const p of content) {
        if (p.type == "tool-result" && p.modelOutput) {
          for (const o of p.modelOutput) {
            if (o.type == "file" && o.mediaType?.startsWith("image/")) pendingImages.push(o);
          }
        }
      }
    }
  }
  flushImages();
  return out;
}

/**
 * The messages without Claude's thinking in those before `from`: that thinking was made under another system prompt
 * or tool list (a deploy changed them), and Anthropic refuses it then. The thinking made since stays: the API takes a
 * conversation whose oldest thinking is gone.
 */
export const thinkingFrom = <M extends { role: string; content: unknown }>(messages: readonly M[], from: number): readonly M[] =>
  messages.map((m, i) =>
    i < from && m.role == "assistant" && Array.isArray(m.content)
      ? { ...m, content: (m.content as Sent[]).filter((p) => !(p.type == "reasoning" && p.options?.anthropic?.info != null)) }
      : m
  );

type AnthropicConfig = NonNullable<Parameters<typeof AnthropicLanguageModel.layer>[0]["config"]>;
type OpenAiConfig = NonNullable<Parameters<typeof OpenAiLanguageModel.layer>[0]["config"]>;
type OpenRouterConfig = NonNullable<Parameters<typeof OpenRouterLanguageModel.layer>[0]["config"]>;
type CompatConfig = NonNullable<Parameters<typeof CompatLanguageModel.layer>[0]["config"]>;
type Piece = { type?: string; mediaType?: string; data?: unknown; modelOutput?: readonly Piece[] };
const isPicture = (p: Piece) => p.type == "file" && typeof p.mediaType == "string" && p.mediaType.startsWith("image/");
/** The pictures of a message: a person's, and those in a tool's result. */
const picturesOf = (m: { content: unknown }): Piece[] =>
  Array.isArray(m.content)
    ? (m.content as Piece[]).flatMap((p) => (isPicture(p) ? [p] : p.type == "tool-result" ? (p.modelOutput ?? []).filter(isPicture) : []))
    : [];

/** Each picture measured one time (every request passes every picture of the conversation): why it's too large, and its base64 length. */
const measured = new WeakMap<Piece, { large: string | null; length: number }>();
function measure(p: Piece) {
  let m = measured.get(p);
  if (!m) {
    const data = typeof p.data == "string" ? p.data : "";
    m = { large: tooLarge(base64PictureSize(data), data.length), length: data.length };
    measured.set(p, m);
  }
  return m;
}

const OLD_PICTURE = "[An old picture was here. It left the conversation, which has many pictures. Take it again if you need it.]";

/**
 * The messages with every picture inside the rule (shared/picture.ts): what each request carries, so the model never
 * refuses one for a picture. A picture too large (one from before the rule: view_page, read and the panel give none
 * now) has words in its place, with its size. Over PICTURES.high together, the oldest have words in their place until
 * PICTURES.low is left. The same messages give the same answer, and more messages only take more pictures away at
 * the next `high`: so the request's start stays as the model's cache has it.
 *
 * A model's thinking holds only with the messages before it as it saw them (Anthropic refuses it otherwise): the
 * turns before the last time pictures left go without their thinking; all of them, with a picture too large.
 */
export function fitPictures<M extends { role: string; content: unknown }>(messages: readonly M[]): readonly M[] {
  const gone = new Map<Piece, string>();
  const kept: { part: Piece; length: number }[] = [];
  let data = 0,
    cut = 0;
  messages.forEach((m, i) => {
    for (const part of picturesOf(m)) {
      const { large, length } = measure(part);
      if (large) {
        gone.set(part, `[A picture was here. It is ${large}. Take it again if you need it: view_page gives a tall page in parts.]`);
        cut = Infinity;
        continue;
      }
      kept.push({ part, length });
      data += length;
      if (data <= PICTURES.high.data && kept.length <= PICTURES.high.count) continue;
      while (data > PICTURES.low.data || kept.length > PICTURES.low.count) {
        const old = kept.shift()!;
        data -= old.length;
        gone.set(old.part, OLD_PICTURE);
      }
      cut = Math.max(cut, i);
    }
  });
  if (!gone.size) return messages;
  const words = (p: Piece): Piece => (gone.has(p) ? ({ type: "text", text: gone.get(p)! } as Piece) : p);
  return messages.flatMap((m, i) => {
    if (!Array.isArray(m.content)) return [m];
    const content = (m.content as Piece[])
      .filter((p) => !(m.role == "assistant" && i < cut && p.type == "reasoning"))
      .map((p) => (p.type == "tool-result" && p.modelOutput ? { ...p, modelOutput: p.modelOutput.map(words) } : words(p)));
    return content.length ? [{ ...m, content }] : [];
  });
}

/** An error that Anthropic sends in the middle of its answer (the stream's "error" event): its type and words. */
const streamed = (e: unknown): { type: string; message: string } | null => {
  const x = e as { type?: unknown; message?: unknown } | null;
  return x && typeof x == "object" && !(e instanceof Error) && typeof x.type == "string"
    ? { type: x.type, message: typeof x.message == "string" ? x.message : x.type }
    : null;
};

/**
 * Whether the same request may pass a moment later: the model's service is overloaded or failed, a rate limit, a lost
 * connection. The loop asks again then (agents/run.ts); every other error ends the turn at once.
 */
export const passing = (e: unknown): boolean =>
  AiError.isAiError(e)
    ? e.isRetryable
    : ["overloaded_error", "api_error", "rate_limit_error", "timeout_error"].includes(streamed(e)?.type ?? "");

/** After an error, how the person goes on: the last words of each error in the panel. */
const GO_ON = 'Say "go on" to try again.';
const NEW = 'Say "go on" to try again. If the same error comes back, start a new conversation (the + above).';

/** An error of the model's, as the panel says it: the provider's own words, then how to go on. `asked`: how many times the loop asked. */
export function modelError(e: unknown, asked = 1): string {
  const words = (AiError.isAiError(e) ? e.reason.message : (streamed(e)?.message ?? (e instanceof Error ? e.message : String(e)))).trim();
  const tag = AiError.isAiError(e) ? e.reason._tag : "";
  const on =
    tag == "AuthenticationError" || tag == "QuotaExhaustedError"
      ? `Check the API key and its account (Settings, Agent), then say "go on".`
      : passing(e)
        ? `${asked > 1 ? `The agent asked ${asked} times. ` : ""}${GO_ON}`
        : tag == "InvalidRequestError"
          ? `Erga sent a request that the model's API does not accept. ${NEW}`
          : GO_ON;
  return `${words || "The request failed"}${/[.!?]$/.test(words) ? "" : "."} ${on}`;
}

/** How many times the loop asks the model for one turn, when the error may pass (`passing`). */
export const TRIES = 3;

/**
 * A model's turn that did not end as a whole answer, from its parts: why, in words for the panel, with how to go on;
 * null for a whole turn. An error in the middle of the stream is a part, not a failure, and a connection that closes
 * leaves no "finish": without this, such a turn ends with no word.
 */
export function cutShort(parts: readonly Response.AnyPart[]): string | null {
  const finish = parts.find((p) => p.type == "finish");
  if (!finish) return `The connection to the model closed before its answer ended. ${GO_ON}`;
  if (finish.reason == "length") return `The model's answer reached its length limit, and stops here. Say "go on" to continue.`;
  if (finish.reason == "content-filter")
    return "The model declined to answer this. Ask in another way, or start a new conversation (the + above).";
  if (finish.reason == "error" || finish.reason == "unknown") return `The model's answer ended with no reason given. ${GO_ON}`;
  return null;
}

/**
 * The scripted model, for tests. A message containing `@script` followed by
 * a JSON array of steps plays them in order, one per model call:
 *
 *   { "tool": "edit", "args": { ... } }   call a tool (with "text": say that first)
 *   { "text": "Done." }                   reply and end the turn
 *   { "error": "overloaded" }             fail the request
 *   { "inputs": true }                    reply with what the scripted message carried: {"images":["image/png"],"files":["a.csv"]}
 *   { "model": true }                     reply with the name of the model the person is on
 *   { "text": "Hi", "tokens": 5000 }      ... and say it used that many output tokens (a test of the limits)
 *   { "text": "Hi", "more": " there." }   ... in two pieces, as a reply that streams
 *
 * Any step may add "delay": ms, to wait before answering (so a test can act
 * between two tool calls), and "thinking": the deltas of a thinking block that comes first, each as a provider sends
 * it. Once the steps run out it says "(script done)".
 */
const Step = Schema.Struct({
  tool: Schema.optionalKey(Schema.String),
  args: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  text: Schema.optionalKey(Schema.String),
  thinking: Schema.optionalKey(Schema.Array(Schema.String)),
  error: Schema.optionalKey(Schema.String),
  delay: Schema.optionalKey(Schema.Finite),
  inputs: Schema.optionalKey(Schema.Boolean),
  model: Schema.optionalKey(Schema.Boolean),
  tokens: Schema.optionalKey(Schema.Finite),
  more: Schema.optionalKey(Schema.String),
});
const Steps = Schema.fromJsonString(Schema.Array(Step));
type Part = Response.StreamPartEncoded;

const said = (text: string, tokens?: number, more?: string): Part[] => [
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", delta: text },
  ...(more ? [{ type: "text-delta", id: "t", delta: more } as const] : []),
  { type: "text-end", id: "t" },
  { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: tokens == null ? {} : { total: tokens } } },
];

const scriptStep = Effect.fnUntraced(function* (prompt: Prompt.Prompt, model: string) {
  const msgs = prompt.content;
  const textOf = (m: Prompt.Message) =>
    typeof m.content == "string" ? m.content : m.content.map((c) => (c.type == "text" ? c.text : "")).join("");
  let at = msgs.length - 1;
  while (at >= 0 && !(msgs[at].role == "user" && textOf(msgs[at]).includes("@script"))) at--;
  if (at < 0) return said("(no script)");
  const text = textOf(msgs[at]);
  // Attached files come after the message: the script ends at the first blank line, then. (The last "@script": the
  // note before the message may quote the script, as a comment on text that holds one.)
  const src = text.slice(text.lastIndexOf("@script") + 7).trim();
  const steps = yield* Schema.decodeEffect(Steps)(src).pipe(
    Effect.catch(() => Schema.decodeEffect(Steps)(src.split("\n\n")[0])),
    Effect.catch((e) => Effect.succeed(`bad script: ${e.message}`))
  );
  if (typeof steps == "string") return said(steps);
  const step = steps[msgs.slice(at + 1).filter((m) => m.role == "assistant").length];
  if (step?.delay) yield* Effect.sleep(step.delay);
  if (!step) return said("(script done)");
  if (step.error)
    return yield* AiError.make({ module: "script", method: "streamText", reason: new AiError.UnknownError({ description: step.error }) });
  const thought: Part[] = step.thinking
    ? [
        { type: "reasoning-start", id: "r" },
        ...step.thinking.map((delta): Part => ({ type: "reasoning-delta", id: "r", delta })),
        { type: "reasoning-end", id: "r" },
      ]
    : [];
  if (step.tool)
    return [
      ...thought,
      ...(step.text ? said(step.text).slice(0, 3) : []),
      { type: "tool-call", id: `call-${crypto.randomUUID()}`, name: step.tool, params: step.args ?? {} },
      { type: "finish", reason: "tool-calls", usage: { inputTokens: {}, outputTokens: {} } },
    ] satisfies Part[];
  if (step.model) return said(model);
  if (step.inputs) {
    const m = msgs[at];
    const parts = typeof m.content == "string" ? [] : m.content;
    return said(
      JSON.stringify({
        images: parts.flatMap((c) => (c.type == "file" && c.mediaType.startsWith("image/") ? [c.mediaType] : [])),
        files: [...text.matchAll(/<file name="([^"]*)">/g)].map((x) => x[1]),
      })
    );
  }
  return [...thought, ...said(step.text ?? "", step.tokens, step.more)];
});

function toParts(stream: readonly Part[]): Response.PartEncoded[] {
  const out: Response.PartEncoded[] = [];
  let text = "";
  let reasoning = "";
  for (const p of stream) {
    if (p.type == "text-start") text = "";
    else if (p.type == "text-delta") text += p.delta;
    else if (p.type == "text-end") out.push({ type: "text", text });
    else if (p.type == "reasoning-start") reasoning = "";
    else if (p.type == "reasoning-delta") reasoning += p.delta;
    else if (p.type == "reasoning-end") out.push({ type: "reasoning", text: reasoning });
    else if (p.type == "tool-call" || p.type == "finish") out.push(p);
  }
  return out;
}

/** The scripted model, standing in for `model` (its name, for the step "model"). */
const scriptModel = (model: string) =>
  Layer.effect(
    LanguageModel.LanguageModel,
    LanguageModel.make({
      generateText: (options) => Effect.map(scriptStep(options.prompt, model), toParts),
      streamText: (options) => Stream.unwrap(Effect.map(scriptStep(options.prompt, model), (parts) => Stream.fromIterable(parts))),
    })
  );

/**
 * The key that the documents' versions' descriptions are written with (document/history/history.ts): the server's Anthropic
 * key, whose ever keys the agents use (the agent_keys setting); "" for none (a plain description).
 */
export async function descriptionKey(settings: () => Promise<AgentSettings>): Promise<string> {
  const cfg = await settings();
  if (!("missing" in cfg) && cfg.model == "script") return "";
  const key = cfg.server?.anthropic;
  return key ? Redacted.value(key) : "";
}
