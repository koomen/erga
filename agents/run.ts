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
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { fileRefs, messageContent, type Attachment } from "../shared/attach";
import { noMarks } from "../shared/page-report";
import { emptyLog, endOf, reduce, stamp, type Log, type LogEvent } from "../contracts/http/agent-log";
import { resultImage, resultText, toolMessage, type AgentTool, type ToolOutput } from "./agent-tool";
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
} from "./checkpoint";
import { modelTurn, sideDigest, type ModelSide } from "./model-turn";
import { IDLE, isApproved, next, type Turn, type TurnEffect, type TurnEvent } from "./turn";
import { fit, isModelChoice, MODELS, usable, type AgentConfig, type ModelChoice } from "./models";
import type { Usable } from "../shared/models";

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
  /** A call that will not run (again): the model hears `heard`, and the panel shows `shown` (null: it has a line for it already). */
  const closeCall = (call: { id: string; name: string }, heard: string, shown: string | null) => {
    messages = [...messages, toolMessage(call.id, call.name, failure(heard), true)];
    if (shown) toolEnded(call.id, call.name, failure(shown), true);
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
   * One model turn (agents/model-turn.ts): streamed into the transcript, then into the messages. Its answer: whether the
   * run goes on. Fails with why it has no whole answer, in words for the panel: the run ends there, always.
   */
  const turn = (s: ModelSide, c: AgentConfig): Effect.Effect<boolean, string> =>
    Effect.gen(function* () {
      // Another prompt or tool list than the thinking so far was made under (a deploy): that thinking stays out from here on.
      const digest = yield* Effect.promise(() => sideDigest(s));
      if (bound?.side != digest) bound = { side: digest, from: messages.length };
      const { finish, answer, cut } = yield* modelTurn({ side: s, cfg: c, choice: () => choice, messages, from: bound.from, emit });
      // (The scripted model's too, with no model chosen: its tokens count as the server's, for a test of the limit.)
      hooks.used?.({ input: finish.usage.inputTokens.total ?? 0, output: finish.usage.outputTokens.total ?? 0, own: ownKey(c) });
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
            closeCall(call, NOT_RUN, "Not run.");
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
      // The model has every message now, also those that waited when a restart cut the run off.
      for (const item of log.items.slice(endOf(log))) if (item.kind == "user" && item.id) emit({ t: "read", id: item.id });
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
          closeCall(call, first ? DENIED : AFTER_DENIED, first ? "Not approved." : "Not run.");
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
      const s = side;
      // During a run it waits for the step under way (its `read`, in the run).
      const waits = id && s && cfg && (now.at == "running" || now.at == "resuming");
      emit({
        t: "user",
        text,
        ...(files.length ? { files: fileRefs(files) } : {}),
        ...(id ? { id } : {}),
        ...(waits ? { waiting: "step" as const } : {}),
      });
      if (!s || !cfg) {
        emit({ t: "error", text: "The agent is off." });
        return;
      }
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
          else if (known) closeCall(call, STOPPED, STOPPED_SHOWN);
          else if (!cut) {
            // A call that waited for the person's Approve: the restored transcript closed it (ASK_LOST).
            const lost = log.items.some((i) => i.kind == "tool" && i.id == call.id && i.detail == ASK_LOST);
            closeCall(call, lost ? UNANSWERED : NOT_RUN, lost ? null : "Stopped.");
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
