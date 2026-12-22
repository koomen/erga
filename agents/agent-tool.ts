// A tool as the agent loop runs it (agents/run.ts), and its answer as the model and the panel have it. What the tools
// are is agents/tools.ts's.

import type * as Schema from "effect/Schema";
import { Tool } from "effect/ai";
import type { ToolContent } from "../contracts/tools/index";
import type { ToolResultMessage } from "./checkpoint";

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

/** A tool's result as the model has it: the text as the result, and every part (a picture) for the model. */
export function toolMessage(id: string, name: string, out: ToolOutput, isFailure: boolean): ToolResultMessage {
  const text = out.content.flatMap((c) => (c.type == "text" ? [c.text] : [])).join("\n");
  const modelOutput = out.content.map((c) =>
    c.type == "text" ? { type: "text" as const, text: c.text } : { type: "file" as const, mediaType: c.mimeType, data: c.data }
  );
  return { role: "tool", content: [{ type: "tool-result", id, name, isFailure, result: text, modelOutput, providerExecuted: false }] };
}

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
