// The agent loop each person's agent runs (agents/person/agent.ts): the
// model a conversation is on (the one its store kept, else the settings'),
// the transcript and its listeners, the checkpoints that keep each step
// (agents/checkpoint.ts: a restart neither loses nor repeats work), and the
// run itself on Effect AI: the model streams its turn (text and thinking go
// to the transcript as they come), the loop runs the turn's tool calls one
// by one, and goes on until the model answers with no calls and no message
// waits. The turn's state (idle, running, stopping, resuming) and what a message, Stop or a restart does to it
// are in agents/turn.ts; this file does the effects it answers. The agent adds its own through `LoopHooks`: what a
// tool call is about.
//
// The sessions are the Promise edge (the person's object calls them: agents/person/sessions.ts); a run is a fiber,
// so Stop interrupts it, after the tool call that runs (a tool call is never cut in the middle).

import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AiError, LanguageModel, Prompt, Tool, type Response } from "effect/ai";
import { fileRefs, messageContent, type Attachment } from "../shared/attach";
import { noMarks } from "../shared/page-report";
import { emptyLog, reduce, stamp, type Log, type LogEvent } from "../contracts/http/agent-log";
import type { ToolContent } from "../contracts/tools/index";
import {
  ASK_LOST,
  CUT,
  Checkpoints,
  STOPPED,
  STOPPED_SHOWN,
  restoredLog,
  openCalls,
  type ChatMessage,
  type ChatStore,
  type StoredChat,
  type ToolResultMessage,
} from "./checkpoint";
import { IDLE, isApproved, next, type Turn, type TurnEffect, type TurnEvent } from "./turn";
import {
  cutShort,
  fit,
  fitPictures,
  thinkingFrom,
  isModelChoice,
  languageModel,
  messagesFor,
  modelError,
  MODELS,
  passing,
  TRIES,
  usable,
  type AgentConfig,
  type ModelChoice,
} from "./models";
import type { Usable } from "../shared/models";
import { hex, sha256 } from "../shared/bytes";

/** What a tool answers: content for the model (and the panel). */
export interface ToolOutput {
  content: ToolContent[];
  details?: Record<string, never>;
}

/** A tool, as the embedded agents run it: its arguments as an Effect Schema (the model gets its JSON Schema). */
export interface AgentTool {
  readonly name: string;
  /** For the agent panel. */
  readonly label?: string;
  /** What the agent is doing while it runs ("sharing the document"): the document agent's presence shows it. */
  readonly activity?: string;
  readonly description: string;
  readonly parameters: Schema.Top;
  /**
   * What the person must approve before this call runs, in words for the panel ("Delete /ada/notes for good"); null
   * for a call that runs at once. The run stops at such a call until the person answers (agents/turn.ts, asking). The
   * panel's card shows these words and, under them, the call itself (contracts/http/agent-log.ts, asked).
   */
  asks?(params: Record<string, unknown>): string | null | Promise<string | null>;
  /** Resolve an omitted op before decoding can remove fields. */
  inferOp?(params: Record<string, unknown>): string;
  /** Runs with its arguments decoded; throws (an Error whose message the model reads) when it fails. */
  execute(id: string, params: Record<string, unknown>): Promise<ToolOutput>;
}

export interface LoopHooks {
  /** Refresh the prompt and tools together before a turn or a resumed call. */
  refresh?(side: ModelSide): Promise<void>;
  /** What a tool call is about, for the panel: a path, a setting's key, a login. */
  about(name: string, args: unknown): string | null;
  /** A tool call started (`about` its path) or ended. */
  toolStarted?(name: string, about: string | null): void;
  toolEnded?(): void;
  /** A run started, or ended (done or failed): before the transcript says so. */
  busy?(on: boolean): void;
  /** The model changed by itself: the one it was on can't be used now (its key went, or the admin turned it off). */
  modelChanged?(): void;
  /**
   * Before each model turn on the server's keys: why the turn can't run now (the person's day is at its limit), in
   * words for the transcript; null when it can. A person's own key has no limit, and never asks.
   */
  limit?(): Promise<string | null>;
  /** A model turn's tokens, and whether the person's own key ran it (else the server's). */
  used?(tokens: { input: number; output: number; own: boolean }): void;
}

export interface LoopOptions {
  /** The settings now; null while the agent is off (no key). */
  cfg: AgentConfig | null;
  /** The conversation as the store had it, to go on with. */
  stored: StoredChat | null;
  /** Where the conversation is kept, step by step; without it, only in memory. */
  store: ChatStore | null;
  /** What the store keeps beside it, for whoever wakes a run after a restart. */
  meta: Record<string, string>;
  /** The tag a message's context goes in ("<editor>" in a document, "<page>" on the admin pages). */
  tag: string;
  hooks: LoopHooks;
  /** The clock of the run, including waits between model calls. */
  clock?: Clock.Clock;
}

/** The model's side: its prompt and tools, once there are settings (`start`). */
export interface ModelSide {
  systemPrompt: string;
  tools: AgentTool[];
}

export interface AgentLoop {
  readonly log: Log;
  /** The model's side, once there are settings; null while the agent is off. */
  readonly side: ModelSide | null;
  /** The model's messages so far. */
  readonly messages: readonly ChatMessage[];
  readonly cfg: AgentConfig | null;
  /** The model's name, or null while the agent is off. */
  readonly model: string | null;
  /** The model it's on, of MODELS; null when off, or scripted with no keys (nothing to switch). */
  readonly modelChoice: ModelChoice | null;
  /** The models the person can switch between now (none when there's nothing to switch). */
  readonly models: Usable[];
  emit(ev: LogEvent): void;
  subscribe(listener: (ev: LogEvent) => void): () => void;
  /** Makes the model's side, with its first settings, prompt and tools. */
  start(first: AgentConfig, systemPrompt: string, tools: AgentTool[]): ModelSide;
  /** The settings now: the next model call uses them. */
  configure(cfg: AgentConfig | null): void;
  setModel(choice: ModelChoice): boolean;
  /**
   * A message, with any files attached; while a run goes on it steers it (agents/turn.ts).
   * `id` is the sending tab's id for it: the transcript's copy carries it.
   */
  prompt(text: string, context: string | null, files: Attachment[], id?: string): void;
  /** The person's answer to the tool call `id` that waits for it (asking): run it, or not. False when no such call waits. */
  answer(id: string, approve: boolean): boolean;
  /** Forgets the conversation, once the run ended. */
  reset(): Promise<void>;
  /** Goes on with a run that a restart cut off, from its last checkpoint (only while idle). Answers whether a run goes on. */
  resume(): Promise<boolean>;
}

/** A tool's result as the model has it: the text as the result, and every part (a picture) for the model. */
export function toolMessage(id: string, name: string, out: ToolOutput, isFailure: boolean): ToolResultMessage {
  const text = out.content.flatMap((c) => (c.type == "text" ? [c.text] : [])).join("\n");
  const modelOutput = out.content.map((c) =>
    c.type == "text" ? { type: "text" as const, text: c.text } : { type: "file" as const, mediaType: c.mimeType, data: c.data }
  );
  return { role: "tool", content: [{ type: "tool-result", id, name, isFailure, result: text, modelOutput, providerExecuted: false }] };
}

/**
 * The most model turns in one run on the server's keys: a run that a page's text or a mistake keeps going ends here,
 * and the person's next message starts a new one. A person's own key has no limit.
 */
export const MAX_STEPS = 100;

/** A call that never began, with no run to begin it (a restart found it so): what the model hears. */
const NOT_RUN = "The run ended before this call began. It did not run.";

/** A call the person did not approve, and the calls of its turn after it: what the model hears. */
const DENIED = "The user did not approve this call. It did not run. Do not call it again unless they ask for it.";
const UNANSWERED = "The server restarted before the user answered. This call did not run. Ask them again if they still want it.";
const AFTER_DENIED = "The user did not approve an earlier call of this turn. This call did not run.";

/** A failure's words as the model reads them. */
const failure = (text: string): ToolOutput => ({ content: [{ type: "text", text }] });

/** A tool result's image (view_page's screenshot), as a data URL for the panel. */
export function resultImage(out: ToolOutput): string | undefined {
  const img = out.content.find((c) => c.type == "image" && c.data && c.mimeType.startsWith("image/"));
  return img && img.type == "image" ? `data:${img.mimeType};base64,${img.data}` : undefined;
}

export const resultText = (out: ToolOutput) =>
  out.content
    .flatMap((c) => (c.type == "text" ? [c.text] : []))
    .join("\n")
    .trim();

/**
 * A tool's arguments as JSON Schema, as every list of tools gives them (the model's, GET /api/tools, MCP's
 * tools/list): always an object's schema, as Anthropic and MCP require. Effect writes an empty Struct (a tool with
 * no arguments) as {"not": {"type": "null"}}: that one is an object with none. What says nothing goes, as each list
 * carries it to the model: an integer's bounds of a safe integer, additionalProperties: true (the default), and the
 * descriptions inside an anyOf that has its own (and an anyOf in one, flattened; a member twice, once).
 */
export function argumentsSchema(parameters: Schema.Top): { type: "object"; properties?: Record<string, unknown>; required?: string[] } {
  const schema = tidy(Tool.getJsonSchemaFromSchema(parameters)) as {
    type?: string;
    properties?: Record<string, unknown>;
    required?: string[];
  };
  return schema.type == "object" ? (schema as { type: "object" }) : { type: "object", properties: {} };
}

type Json = { [k: string]: unknown };
function tidy(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(tidy);
  if (!v || typeof v != "object") return v;
  const out: Json = {};
  for (const [k, x] of Object.entries(v as Json)) {
    if ((k == "minimum" || k == "maximum") && Math.abs(x as number) == Number.MAX_SAFE_INTEGER) continue;
    if (k == "additionalProperties" && x === true) continue;
    out[k] = tidy(x);
  }
  if (Array.isArray(out.anyOf) && out.description) {
    const members = (out.anyOf as Json[]).flatMap(function bare(m): Json[] {
      const { description: _, ...rest } = m;
      return Array.isArray(rest.anyOf) && Object.keys(rest).length == 1 ? (rest.anyOf as Json[]).flatMap(bare) : [rest];
    });
    out.anyOf = [...new Map(members.map((m) => [JSON.stringify(m), m])).values()];
  }
  return out;
}

/** The tools as the model gets them: each one's JSON Schema; the loop runs them, never the model's toolkit. */
function toolkitOf(tools: AgentTool[]) {
  const byName = Object.fromEntries(
    tools.map((t) => [t.name, Tool.dynamic(t.name, { description: t.description, parameters: argumentsSchema(t.parameters) })] as const)
  );
  return { tools: byName, handle: () => Effect.die("the loop runs the tools") };
}

const CACHED = { anthropic: { cacheControl: { type: "ephemeral" } } } as const;

/**
 * What Claude's thinking holds for, beside the messages before it: the system prompt and the tools, as a digest. A
 * deploy that changes either changes it.
 */
const sideDigest = async (s: ModelSide) => {
  const tools = s.tools.map((t) => [t.name, t.description, argumentsSchema(t.parameters)] as const);
  return hex((await sha256(JSON.stringify([s.systemPrompt, tools.sort(([a], [b]) => (a < b ? -1 : 1))]))).slice(0, 8));
};

/**
 * The prompt for a turn, as the model of `choice` takes it: the system prompt, then the messages, with Claude's
 * thinking only from the message `from` on (thinkingFrom) and each picture inside the model's limits (fitPictures);
 * both ends marked for the prompt cache.
 */
function promptOf(side: ModelSide, messages: readonly ChatMessage[], choice: ModelChoice | null, from: number): Prompt.RawInput {
  const fitted = messagesFor(choice, fitPictures(thinkingFrom(messages, from)));
  const last = fitted.length - 1;
  return [
    { role: "system", content: side.systemPrompt, options: CACHED },
    ...fitted.map((m, i) => (i == last ? ({ ...m, options: CACHED } as ChatMessage) : m)),
  ];
}

const encodeMessages = Schema.encodeSync(Prompt.Prompt);

export function startLoop(opts: LoopOptions): AgentLoop {
  const { hooks } = opts;
  const stored = opts.stored;
  let cfg = opts.cfg;
  /** The model the store kept, if it's one of MODELS. */
  const kept = stored && isModelChoice(stored.state.model ?? "") ? (stored.state.model as ModelChoice) : null;
  /** The model it's on: the one kept, if the person can use it now; null with no model to use (or scripted with no keys). */
  let choice: ModelChoice | null = cfg ? fit(cfg, kept) : null;
  let side: ModelSide | null = null;
  let messages: ChatMessage[] = stored?.messages ?? [];
  /** The side that Claude's thinking holds for, and the first message made under it (ChatState.bound). */
  let bound = stored?.state.bound ?? null;
  /** The turn's state (agents/turn.ts). */
  let now: Turn = IDLE;
  /** Messages sent while a run goes on: the model has them at its next turn. */
  const steering: ChatMessage[] = [];
  let run: Fiber.Fiber<void> | null = null;
  /** Who waits for a new conversation (`reset`). */
  const resets: (() => void)[] = [];

  const log = stored ? restoredLog(stored) : emptyLog();
  const listeners = new Set<(ev: LogEvent) => void>();
  // A tool's end carries no args; keep each call's path and name from its start.
  const paths = new Map<string, { path: string | null; name: string }>();
  const waiting = log.items.at(-1);
  if (waiting?.kind === "tool" && waiting.status === "asking") paths.set(waiting.id, { name: waiting.name, path: waiting.path });
  const emit = (ev: LogEvent) => {
    if (ev.t == "tool") {
      if (ev.status == "running" || ev.status == "asking") paths.set(ev.id, { path: ev.path, name: ev.name });
      else ev = { ...ev, path: paths.get(ev.id)?.path ?? null, name: paths.get(ev.id)?.name ?? ev.name };
    }
    // Each line has the time at which the server had it: the tabs get the event with it.
    ev = stamp(log, ev);
    checkpoints.logged(reduce(log, ev));
    for (const l of listeners) l(ev);
  };
  // Each step of a run, kept in the store; a restart goes on from the last.
  const checkpoints = new Checkpoints(opts.store, {
    log,
    stored,
    meta: opts.meta,
    messages: () => messages,
    busy: () => run != null,
    model: () => choice,
    bound: () => bound,
  });

  /** A call begins: the panel names the operation that a tool of several runs (its `op`). */
  const shown = (tool: string, args: unknown) => {
    const op = (args as { op?: unknown } | null)?.op;
    const name = typeof op == "string" ? op : tool;
    return { name, path: hooks.about(name, args) };
  };
  const toolStarted = (id: string, tool: string, args: unknown) => {
    const { name, path } = shown(tool, args);
    hooks.toolStarted?.(name, path);
    emit({ t: "tool", id, name, path, status: "running" });
  };
  const argsOf = (call: { params: unknown }) =>
    call.params && typeof call.params == "object" ? (call.params as Record<string, unknown>) : {};
  const toolEnded = (id: string, name: string, out: ToolOutput, isError: boolean) => {
    emit({
      t: "tool",
      id,
      name,
      path: null,
      status: isError ? "error" : "done",
      detail: isError ? resultText(out).slice(0, 400) : undefined,
      image: isError ? undefined : resultImage(out),
    });
  };

  /**
   * Runs one tool call: marked as begun first, its arguments checked against its schema, its result kept. A new
   * conversation never cuts it: what it changes lands before the run ends.
   */
  const runCall = (call: { id: string; name: string; params: unknown }, refusal?: string) =>
    Effect.gen(function* () {
      toolStarted(call.id, call.name, call.params);
      const tool = side?.tools.find((t) => t.name == call.name);
      yield* Effect.promise(() => checkpoints.beforeToolCall(call.id));
      const outcome = yield* Effect.gen(function* () {
        if (refusal !== undefined) return yield* Effect.fail(refusal);
        if (!tool) return yield* Effect.fail(`Tool ${call.name} not found`);
        const params = yield* Schema.decodeUnknownEffect(tool.parameters as Schema.Codec<unknown>)(call.params, { errors: "all" }).pipe(
          Effect.mapError((e) => `Validation failed for tool "${call.name}":\n${e.message}`)
        );
        return yield* Effect.tryPromise({
          try: () => tool.execute(call.id, params as Record<string, unknown>),
          catch: (e) => (e instanceof Error ? e.message : String(e)),
        });
      }).pipe(Effect.result);
      const [out, isError] = outcome._tag == "Success" ? [outcome.success, false] : [failure(outcome.failure), true];
      const message = toolMessage(call.id, call.name, out, isError);
      yield* Effect.promise(() =>
        checkpoints.toolEnded(call.id, message, () => {
          messages = [...messages, message];
        })
      );
      hooks.toolEnded?.();
      toolEnded(call.id, call.name, out, isError);
    }).pipe(Effect.withSpan("Agent.tool"), Effect.uninterruptible);

  /** Whether the person's own key runs the model now (else the server's, with its limits). */
  const ownKey = (c: AgentConfig) => choice != null && usable(c).find((u) => u.choice == choice)?.key == "own";

  /**
   * One model turn: streamed into the transcript, then into the messages. Fails with why it has no whole answer, in
   * words for the panel that say how to go on (agents/models.ts: modelError, cutShort): the run ends there, always.
   * An error that may pass (`passing`) is asked again first, TRIES times in all, while nothing of the turn shows yet.
   */
  const turn = (s: ModelSide, c: AgentConfig): Effect.Effect<boolean, string> =>
    Effect.gen(function* () {
      const parts: Response.AnyPart[] = [];
      /** Text or thinking of this turn is in the transcript: only invalid arguments can trigger a retry now. */
      let shown = false;
      let asked = 0;
      // Another prompt or tool list than the thinking so far was made under (a deploy): that thinking stays out from here on.
      const digest = yield* Effect.promise(() => sideDigest(s));
      if (bound?.side != digest) bound = { side: digest, from: messages.length };
      // Hold just the first response to a possible Watch Mode message. Even a split
      // silence marker, or reasoning before it, must never flash in the transcript.
      const last = messages.at(-1);
      const optional =
        last?.role == "user" &&
        typeof last.content == "string" &&
        last.content.startsWith(`<${opts.tag}>\nWatch Mode sent a possible message.`);
      const show = (part: Response.AnyPart) => {
        if (part.type == "text-delta" && part.delta) emit({ t: "text", delta: part.delta });
        else if (part.type == "reasoning-delta" && part.delta) emit({ t: "thinking", delta: part.delta });
        else return;
        shown = true;
      };
      // The provider parses arguments before any call runs. Discard the whole
      // failed response and ask once with a correction, even after visible text.
      const from = bound.from;
      const ask = (history: readonly ChatMessage[]) =>
        Effect.suspend(() => {
          parts.length = 0;
          asked++;
          const prompt = promptOf(s, history, choice, from);
          const stream = s.tools.length
            ? LanguageModel.streamText({
                prompt,
                toolkit: toolkitOf(s.tools),
                disableToolCallResolution: true,
                toolCallValidation: "deferred",
              })
            : LanguageModel.streamText({ prompt });
          return stream.pipe(
            Stream.runForEach((part) =>
              Effect.sync(() => {
                parts.push(part);
                if (!optional) show(part);
              })
            ),
            Effect.provide(languageModel(c, choice)),
            // An error in the middle of the answer comes as a part of it, not as a failure.
            Effect.andThen(
              Effect.suspend((): Effect.Effect<void, unknown> => {
                const failed = parts.find((p) => p.type == "error");
                return failed ? Effect.fail(failed.error) : Effect.void;
              })
            )
          );
        });
      const invalid = (e: unknown) => (AiError.isAiError(e) && e.reason._tag == "ToolParameterValidationError" ? e.reason : null);
      yield* ask(messages).pipe(
        Effect.withSpan("Agent.request"),
        Effect.retry({
          schedule: Schedule.exponential("500 millis"),
          times: TRIES - 1,
          while: (e) => !shown && !invalid(e) && passing(e),
        }),
        Effect.catch((e) => {
          const error = invalid(e);
          if (!error || asked >= TRIES) return Effect.fail(e);
          const name = s.tools.some((t) => t.name == error.toolName) ? error.toolName : "the tool";
          return ask([
            ...messages,
            {
              role: "user",
              content: `The arguments for ${name} were invalid. No calls from that response ran. Retry with exactly one JSON object per tool call, no trailing text. Use separate calls for separate operations.`,
            },
          ]);
        }),
        // A defect too (a bug, a provider's surprise): the person sees what went wrong, and the run ends.
        Effect.catchCause((cause) => Effect.fail(modelError(Cause.squash(cause), asked)))
      );
      const finish = parts.find((p) => p.type == "finish");
      const cut = cutShort(parts);
      if (!finish) return yield* Effect.fail(cut!);
      // (The scripted model's too, with no model chosen: its tokens count as the server's, for a test of the limit.)
      hooks.used?.({ input: finish.usage.inputTokens.total ?? 0, output: finish.usage.outputTokens.total ?? 0, own: ownKey(c) });
      if (optional) {
        const text = parts
          .map((p) => (p.type == "text-delta" ? p.delta : ""))
          .join("")
          .trim();
        // A tool call is visible work even when the model mistakenly includes the silence marker.
        if (text != "[NO_REPLY]") parts.forEach(show);
        else if (parts.some((p) => p.type == "tool-call")) {
          for (const part of parts) if (part.type == "reasoning-delta") show(part);
        }
      }
      const answer = encodeMessages(Prompt.fromResponseParts(parts)).content.filter((m) => m.role == "assistant");
      messages = [...messages, ...answer];
      yield* Effect.promise(() => checkpoints.answered());
      // What came of an answer cut short stays; the person hears why it stops.
      if (cut) return yield* Effect.fail(cut);
      // (A paused turn goes on with the next request.)
      return finish.reason == "pause" || answer.some((m) => typeof m.content != "string" && m.content.some((p) => p.type == "tool-call"));
    });

  /**
   * A run: turns and their tool calls, until the model is done and no message waits. Its answer: the call it ended at,
   * which waits for the person's Approve (null: none).
   */
  const runLoop = Effect.gen(function* () {
    let steps = 0;
    hooks.busy?.(true);
    emit({ t: "busy", busy: true });
    yield* Effect.promise(() => checkpoints.started());
    while (true) {
      if (side && hooks.refresh) {
        const refreshed = yield* Effect.tryPromise(() => hooks.refresh!(side!)).pipe(Effect.result);
        if (refreshed._tag === "Failure") {
          // A queued prompt would immediately restart this failed turn. Keep it in the
          // transcript, but require a new request before trying again.
          const cancelled = steering.splice(0);
          for (const call of openCalls(messages)) {
            messages = [...messages, toolMessage(call.id, call.name, failure(NOT_RUN), true)];
            toolEnded(call.id, call.name, failure("Not run."), true);
          }
          emit({ t: "error", text: "Could not check your current access. Please try again." });
          if (cancelled.length) yield* Effect.promise(() => checkpoints.unqueue(cancelled));
          return null;
        }
      }
      for (const raw of openCalls(messages)) {
        // Pin the same operation for review, display and execution. Keep the original
        // arguments on the card so a restored question matches the stored model call.
        const args = argsOf(raw);
        const tool = side?.tools.find((t) => t.name === raw.name);
        const allowed = isApproved(now, raw.id);
        const infer = tool?.inferOp;
        let op: string | undefined;
        if (infer && args.op === undefined && raw.params === args && !Array.isArray(args))
          op = allowed ? paths.get(raw.id)?.name : infer(args);
        const call = op ? { ...raw, params: { ...args, op } } : raw;
        const review = yield* Effect.tryPromise({
          try: async () => (allowed ? null : (tool?.asks?.(argsOf(call)) ?? null)),
          catch: (e) => (e instanceof Error ? e.message : String(e)),
        }).pipe(Effect.result);
        const q = review._tag === "Success" ? review.success : null;
        if (q != null) {
          // The run ends here, and the turn waits for the person's answer.
          emit({
            t: "tool",
            id: call.id,
            ...shown(call.name, call.params),
            status: "asking",
            detail: q,
            call: { tool: call.name, args },
          });
          return call.id;
        }
        yield* runCall(call, review._tag === "Failure" ? review.failure : undefined);
        step({ e: "ran", id: call.id });
      }
      while (steering.length) {
        const m = steering.shift()!;
        messages = [...messages, m];
        yield* Effect.promise(() => checkpoints.took(m));
      }
      const s = side,
        c = cfg;
      if (!s || !c) return null;
      // The model may not be usable now (its key went, the admin turned it off): never run it then.
      refit(c);
      if (choice == null && c.model != "script") return null;
      // The server's keys have limits: the steps of one run, and the person's day (the hook's).
      if (!ownKey(c)) {
        const over =
          ++steps > MAX_STEPS
            ? `The agent stopped after ${MAX_STEPS} steps, the most for one run on the server's keys. Say "go on" to continue.`
            : yield* Effect.promise(() => (hooks.limit?.() ?? Promise.resolve(null)).catch(() => null));
        if (over) {
          emit({ t: "error", text: over });
          return null;
        }
      }
      const calls = yield* turn(s, c).pipe(
        Effect.withSpan("Agent.turn"),
        Effect.catch((text) =>
          Effect.sync(() => {
            emit({ t: "error", text: text || "The request failed." });
            return null;
          })
        )
      );
      if (calls == null) return null;
      if (!calls && !steering.length) return null;
    }
  }).pipe(
    Effect.onExit((exit) =>
      Effect.promise(async () => {
        run = null;
        await checkpoints.ended();
        const asking = Exit.isSuccess(exit) ? exit.value : null;
        const ev: TurnEvent = { e: "ended", steered: steering.length > 0, ...(asking ? { asking } : {}) };
        const asked = now.at == "asking" ? now.id : (asking ?? null);
        const [t, effects] = next(now, ev);
        now = t;
        hooks.busy?.(false);
        emit({ t: "busy", busy: false });
        for (const fx of effects) {
          if (fx == "start" && now.at == "stopping") step({ e: "ended", steered: false });
          else if (fx != "start" || now.at == "running") effect(fx, undefined, asked);
        }
      })
    ),
    Effect.asVoid
  );

  /**
   * Moves to a model the person can use now, if the one it's on isn't: says so in the transcript, and the menus follow.
   * Answers whether it moved.
   */
  const refit = (c: AgentConfig | null): boolean => {
    if (!c || choice == null) return false;
    const next = fit(c, choice);
    if (next == choice) return false;
    const was = MODELS[choice].label;
    choice = next;
    emit({
      t: "error",
      text: next
        ? `${was} can't be used now: its key is gone, or the admin turned it off. The agent goes on with ${MODELS[next].label}.`
        : `${was} can't be used now: no key runs it.`,
    });
    hooks.modelChanged?.();
    return true;
  };

  /** The turn takes an event (agents/turn.ts), and its effects happen here; `message` is the person's, for a prompt. */
  const step = (ev: TurnEvent, message?: ChatMessage) => {
    // The call that waits for the person's answer, if the event closes one (a Deny).
    const asked = now.at == "asking" ? now.id : ev.e == "ended" ? (ev.asking ?? null) : null;
    const [t, effects] = next(now, ev);
    now = t;
    for (const fx of effects) effect(fx, message, asked);
  };
  const effect = (fx: TurnEffect, message: ChatMessage | undefined, asked: string | null) => {
    switch (fx) {
      case "steer":
        if (message) {
          // Kept until the model has it: a restart before then doesn't lose it.
          checkpoints.queue(message);
          steering.push(message);
        }
        return;
      case "start":
        run = Effect.runFork(opts.clock ? Effect.provideService(runLoop, Clock.Clock, opts.clock) : runLoop);
        return;
      case "unqueue":
        void checkpoints.unqueue(steering);
        return;
      case "interrupt":
        if (run) Effect.runFork(Fiber.interrupt(run));
        return;
      case "deny":
        for (const call of openCalls(messages)) {
          const first = call.id == asked;
          messages = [...messages, toolMessage(call.id, call.name, failure(first ? DENIED : AFTER_DENIED), true)];
          toolEnded(call.id, call.name, failure(first ? "Not approved." : "Not run."), true);
        }
        void checkpoints.ended();
        return;
      case "clear": {
        steering.length = 0;
        paths.clear();
        messages = [];
        bound = null;
        const cleared = checkpoints.clear();
        emit({ t: "reset" });
        void cleared.then(() => {
          for (const done of resets.splice(0)) done();
        });
        return;
      }
    }
  };

  return {
    log,
    get side() {
      return side;
    },
    get messages() {
      return messages;
    },
    get cfg() {
      return cfg;
    },
    get model() {
      if (!side || !cfg) return null;
      return choice == null ? "script (test model)" : MODELS[choice].label;
    },
    get modelChoice() {
      return choice;
    },
    get models() {
      return cfg && choice != null ? usable(cfg) : [];
    },
    emit,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start(first, systemPrompt, tools) {
      choice = fit(first, kept);
      side = { systemPrompt, tools };
      return side;
    },
    configure(next) {
      cfg = next;
      if (choice == null && next) choice = fit(next, kept);
      else refit(next);
    },
    setModel(next) {
      if (!side || !cfg || choice == null || !isModelChoice(next) || !usable(cfg).some((u) => u.choice == next)) return false;
      choice = next;
      return true;
    },
    prompt(text, context, files, id) {
      emit({ t: "user", text, ...(files.length ? { files: fileRefs(files) } : {}), ...(id ? { id } : {}) });
      const s = side;
      if (!s || !cfg) {
        emit({ t: "error", text: "The agent is off." });
        return;
      }
      if (context?.startsWith("Watch Mode sent a possible message."))
        context +=
          "\nDecide afresh for this edit. For ordinary writing, call no tools and output only [NO_REPLY]. If the words after the page block ask you to do something or answer you, respond normally. An explicit request for a chat reply is for you.";
      const message: ChatMessage = {
        role: "user",
        // The note has text from the page (its title, the selection): nothing in it can close the note (noMarks),
        // so none of it reads as the person's words.
        content: messageContent(context ? `<${opts.tag}>\n${noMarks(context)}\n</${opts.tag}>\n\n${text}` : text, files),
      };
      step({ e: "prompt" }, message);
    },
    answer(id, approve) {
      if (now.at != "asking" || now.id != id) return false;
      step({ e: approve ? "approve" : "deny", id });
      return true;
    },
    reset() {
      return new Promise<void>((done) => {
        resets.push(done);
        step({ e: "reset" });
      });
    },
    async resume() {
      const last = log.items.at(-1);
      const asking = last?.kind === "tool" && last.status === "asking" ? last.id : undefined;
      step(asking ? { e: "restoreQuestion", id: asking } : { e: "resume" });
      if (now.at != "resuming") return false;
      const state = checkpoints.current;
      /** A run was going (or a message waited) when the restart cut it off. */
      const cut = state.running || state.queued.length > 0;
      let going = false;
      if (!cut && !openCalls(messages).length) {
        // Nothing to go on with.
      } else if (!side || !cfg) {
        // A run that can't go on (the agent is off now) ends here.
        await checkpoints.drop();
        if (cut) emit({ t: "error", text: CUT });
      } else {
        // The last turn's calls: a result kept is used, a call that began and didn't finish is not run again (the
        // model hears that it stopped, and checks). A call that never began runs with the run; with no run, it gets
        // a result that says so.
        for (const call of openCalls(messages)) {
          const known = Object.hasOwn(state.calls, call.id) ? state.calls[call.id] : undefined;
          if (known?.result) messages = [...messages, known.result];
          else if (known) {
            messages = [...messages, toolMessage(call.id, call.name, failure(STOPPED), true)];
            toolEnded(call.id, call.name, failure(STOPPED_SHOWN), true);
          } else if (!cut) {
            // A call that waited for the person's Approve: the restored transcript closed it (ASK_LOST).
            const lost = log.items.some((i) => i.kind == "tool" && i.id == call.id && i.detail == ASK_LOST);
            messages = [...messages, toolMessage(call.id, call.name, failure(lost ? UNANSWERED : NOT_RUN), true)];
            if (!lost) toolEnded(call.id, call.name, failure("Stopped."), true);
          }
        }
        // What the person sent that the model hadn't had: it has it now, in order.
        const queued = [...state.queued];
        messages = [...messages, ...queued];
        const end = messages[messages.length - 1];
        going = cut && !!end && (end.role != "assistant" || openCalls(messages).length > 0);
        await checkpoints.resumed(going, queued);
      }
      step({ e: "resumed", going, steered: steering.length > 0 });
      // `step` changed `now`.
      const after: Turn = now as Turn;
      if (after.at != "running" && log.busy) emit({ t: "busy", busy: false });
      return after.at == "running";
    },
  };
}
