// The scripted model, for tests (agents/models.ts runs it with ERGA_AGENT_MODEL=script). A message containing `@script`
// followed by a JSON array of steps plays them in order, one per model call:
//
//   { "tool": "edit", "args": { ... } }   call a tool (with "text": say that first)
//   { "text": "Done." }                   reply and end the turn
//   { "error": "overloaded" }             fail the request
//   { "inputs": true }                    reply with what the scripted message carried: {"images":["image/png"],"files":["a.csv"]}
//   { "model": true }                     reply with the name of the model the person is on
//   { "text": "Hi", "tokens": 5000 }      ... and say it used that many output tokens (a test of the limits)
//   { "text": "Hi", "more": " there." }   ... in two pieces, as a reply that streams
//
// Any step may add "delay": ms, to wait before answering (so a test can act between two tool calls), and "thinking": the
// deltas of a thinking block that comes first, each as a provider sends it. Once the steps run out it says "(script done)".

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AiError, LanguageModel, type Prompt, type Response } from "effect/ai";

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
export const scriptModel = (model: string) =>
  Layer.effect(
    LanguageModel.LanguageModel,
    LanguageModel.make({
      generateText: (options) => Effect.map(scriptStep(options.prompt, model), toParts),
      streamText: (options) => Stream.unwrap(Effect.map(scriptStep(options.prompt, model), (parts) => Stream.fromIterable(parts))),
    })
  );
