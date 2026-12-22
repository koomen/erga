// One turn of the model for the agent loop (agents/run.ts): the prompt as the model takes it, its answer streamed to the
// transcript as it comes, and asked again when an error may pass. The loop keeps the answer and runs its calls.

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AiError, LanguageModel, Prompt, Tool, type Response } from "effect/ai";
import type { LogEvent } from "../contracts/http/agent-log";
import { hex, sha256 } from "../shared/bytes";
import { argumentsSchema, type AgentTool } from "./agent-tool";
import type { ChatMessage } from "./checkpoint";
import {
  cutShort,
  fitPictures,
  languageModel,
  messagesFor,
  modelError,
  passing,
  thinkingFrom,
  TRIES,
  type AgentConfig,
  type ModelChoice,
} from "./models";

/** The model's side: its prompt and tools, once there are settings (`start`). */
export interface ModelSide {
  systemPrompt: string;
  tools: AgentTool[];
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
export const sideDigest = async (s: ModelSide) => {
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

/**
 * Asks the model for its next turn: streamed into the transcript (`emit`). `cut`: why the answer stops short of a whole
 * one (null: it is whole). Fails with why there is no answer, in words for the panel that say how to go on
 * (agents/models.ts: modelError, cutShort). An error that may pass (`passing`) is asked again first, TRIES times in all,
 * while nothing of the turn shows yet.
 */
export function modelTurn(turn: {
  side: ModelSide;
  cfg: AgentConfig;
  /** The model it is on, at each request: the person may change it meanwhile. */
  choice(): ModelChoice | null;
  messages: readonly ChatMessage[];
  /** The first message whose thinking goes along (thinkingFrom). */
  from: number;
  emit(ev: LogEvent): void;
}) {
  const { side, cfg, choice, messages, from, emit } = turn;
  return Effect.gen(function* () {
    const parts: Response.AnyPart[] = [];
    /** Text or thinking of this turn is in the transcript: only invalid arguments can trigger a retry now. */
    let shown = false;
    let asked = 0;
    // The provider parses arguments before any call runs. Discard the whole
    // failed response and ask once with a correction, even after visible text.
    const ask = (history: readonly ChatMessage[]) =>
      Effect.suspend(() => {
        parts.length = 0;
        asked++;
        const prompt = promptOf(side, history, choice(), from);
        const stream = side.tools.length
          ? LanguageModel.streamText({
              prompt,
              toolkit: toolkitOf(side.tools),
              disableToolCallResolution: true,
              toolCallValidation: "deferred",
            })
          : LanguageModel.streamText({ prompt });
        return stream.pipe(
          Stream.runForEach((part) =>
            Effect.sync(() => {
              parts.push(part);
              if (part.type == "text-delta" && part.delta) emit({ t: "text", delta: part.delta });
              else if (part.type == "reasoning-delta" && part.delta) emit({ t: "thinking", delta: part.delta });
              else return;
              shown = true;
            })
          ),
          Effect.provide(languageModel(cfg, choice())),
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
        const name = side.tools.some((t) => t.name == error.toolName) ? error.toolName : "the tool";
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
    return { finish, answer: encodeMessages(Prompt.fromResponseParts(parts)).content.filter((m) => m.role == "assistant"), cut };
  });
}
