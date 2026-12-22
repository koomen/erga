// Every tool an agent has on the server, as its person: a thin layer of names, descriptions and schemas over two
// kinds of operations. The server's operations (server/operations/: the same ones the front end calls over
// POST /api/tools/<name>), and the document's own operations (read, edit, call_edit, ... of
// document/api/operations.ts) for any document the caller names, run in that document as the caller's participant
// (`documentTools`). An agent sees them as a few tools, one for each kind of action (KINDS), whose `op` argument
// names the operation.
//
//   a person's own agent (agents/person/sessions.ts) every operation its person may use (the admin ones, with admin
//                        power, for an admin), and the document tools for any document
//   an outside agent     (server/api.ts: /api/tools, /mcp) every operation its token's person may use (the admin
//                        ones only with an admin token; none that reach beyond one document with a document token),
//                        and the document tools for any document
//
// The one exception to "an agent can do what its person can": an agent with a document token never has admin power,
// even an admin's (its Who has no `admin`). A secret is set only on its page, never in a conversation. The directory checks again on every call
// (Users.mustAdmin), so a tool list that's gone stale still can't do anything.

import { argumentsSchema, type AgentTool, type ToolOutput } from "./agent-tool.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  type Answer,
  type Caller,
  approvalDocument,
  findDocument,
  isSharedDocument,
  offered,
  type Operation,
  OperationError,
  OPERATIONS,
  operationAnswer,
  runInDocument,
  sharedTool,
  worded,
} from "../server/operations/index.ts";
import { OPERATIONS as DOCUMENT_OPERATIONS, type DocumentOperation } from "../document/api/operations.ts";
import { KINDS, type ToolKind } from "../contracts/tools/index.ts";

/** A tool, for any agent: an operation, or a document tool for any document. */
export type Tool = Omit<Operation, "ui" | "result"> & { readonly ui?: string; readonly result?: Schema.Top };

const DOCUMENT = "Its address, URL or id";
const ANY_DOCUMENT = Schema.String.annotate({ description: DOCUMENT });

/**
 * The document's operations that are tools by their own name. Not write's one file and diff_versions: the server's
 * operations write and versions call those (server/operations/: runInDocument), and no agent has them by these names.
 */
const documentOperations = (): DocumentOperation[] => DOCUMENT_OPERATIONS.filter((o) => o.name != "write" && o.name != "diff_versions");

/** The document tools, for any document: a `document` argument, and they run in it, as the caller's participant. */
let docTools: Tool[] | null = null;
export function documentTools(): Tool[] {
  return (docTools ??= documentOperations().map((op): Tool => docTool(op, ANY_DOCUMENT)));
}

/**
 * The same, for a person's own agent (agents/person/): `document` may be left out for the document open on their page
 * (Caller.here, as their message said).
 */
let docToolsHere: Tool[] | null = null;
export function documentToolsHere(): Tool[] {
  const optional = Schema.optionalKey(Schema.String.annotate({ description: `${DOCUMENT}; leave it out for the one open on the page` }));
  return (docToolsHere ??= documentOperations().map((op): Tool => docTool(op, optional)));
}

/**
 * A preview's edits (view_page's, eval_in_page's), as an agent reads them: edit's, named, not written out again. The
 * document's host checks them in full.
 */
const PREVIEW = Schema.optionalKey(
  Schema.Array(Schema.Record(Schema.String, Schema.Unknown)).annotate({
    description: "A preview of edit's edits, on a copy.",
  })
);

function docTool(spec: DocumentOperation, document: Schema.Top): Tool {
  const fields = (spec.parameters as Schema.Struct<Schema.Struct.Fields>).fields;
  return {
    name: spec.name,
    loose: true,
    description: spec.description,
    parameters: Schema.Struct({ document, ...fields, ...(spec.name != "edit" && "edits" in fields ? { edits: PREVIEW } : {}) }),
    result: spec.result,
    // (No `document`: the one open on the person's page, if their agent has one: findDocument.)
    // (Erga's shared parts, named as a document: read and grep read them there, and nothing changes them.)
    run: ({ document: ref, ...rest }, caller) =>
      isSharedDocument(ref)
        ? sharedTool(spec.name, rest, caller)
        : Effect.flatMap(findDocument(caller, ref, spec.changes ? "edit" : "open"), (doc) => runInDocument(caller, doc, spec.name, rest)),
  };
}

/** A tool's arguments as JSON Schema, as outside agents read them (GET /api/tools, MCP). */
type JsonSchema = { type: "object"; required?: string[]; properties?: Record<string, { enum?: string[] }> };
const schemas = new WeakMap<Tool, JsonSchema>();
export const jsonSchemaOf = (t: Tool): JsonSchema => {
  let s = schemas.get(t);
  if (!s) schemas.set(t, (s = argumentsSchema(t.parameters) as JsonSchema));
  return s;
};

// ---------------------------------------------------------------- the agents' tools: a few, each a kind of action (contracts/tools/kinds.ts)

/** A tool of several: `pick` finds the one its arguments name, with the rest of them. */
type Kind = Tool & {
  readonly ops: readonly string[];
  readonly pick: (args: Record<string, unknown>) => Effect.Effect<{ tool: Tool; args: Record<string, unknown> }, OperationError>;
};
export const isKind = (t: Tool): t is Kind => "pick" in t;
/** What a tool does: a kind's ops, or the one tool itself. */
export const opsOf = (t: Tool): readonly string[] => (isKind(t) ? t.ops : [t.name]);

const kinds = new Map<string, Kind>();
/** The kinds that have some of `tools`, each with only those (cached: the same ones give the same tools). */
function kindsOf(tools: Tool[], open: boolean): Kind[] {
  return KINDS.flatMap((k) => {
    const members = k.ops.flatMap((n) => tools.filter((t) => t.name == n));
    if (!members.length) return [];
    const key = `${open}:${k.name}:${members.map((t) => t.name).join(",")}`;
    let made = kinds.get(key);
    if (!made) kinds.set(key, (made = kindOf(k, members, open)));
    return [made];
  });
}

const fieldsOf = (t: Tool) => (t.parameters as Schema.Struct<Schema.Struct.Fields>).fields ?? {};
/** A field's schema without its optionalKey. */
const bare = (f: Schema.Top): Schema.Top =>
  (f.ast as { context?: { isOptional?: boolean } }).context?.isOptional ? (f as unknown as { schema: Schema.Top }).schema : f;

/**
 * One tool for `members`: `op` names one, and lists each with its arguments; the fields are all of theirs, optional
 * but where every one needs it (`document`, for an agent with no page open), and the one picked checks its own. A
 * field several have is one field, with all of their values, and the kind's own words for it (`fields`).
 */
function kindOf(k: ToolKind, members: Tool[], open: boolean): Kind {
  const ops = members.map((t) => t.name);
  const seen = new Map<string, { op: string; schema: Schema.Top; shape: string; description?: string; required: boolean }[]>();
  for (const t of members)
    for (const [key, f] of Object.entries(fieldsOf(t))) {
      const schema = bare(f as Schema.Top);
      const required = schema === f || (key == "document" && !open);
      const { description, ...shape } = (
        argumentsSchema(Schema.Struct({ x: schema })) as { properties: Record<string, { description?: string }> }
      ).properties.x;
      seen.set(key, [...(seen.get(key) ?? []), { op: t.name, schema, shape: JSON.stringify(shape), description, required }]);
    }
  // Each op on a line, with the arguments it takes: the fields then need no op's name.
  const line = (t: Tool) =>
    `${t.name}(${Object.keys(fieldsOf(t))
      .filter((f) => f != "document")
      .join(", ")}): ${t.description}`;
  const fields: Record<string, Schema.Top> = {
    op: Schema.optionalKey(Schema.Literals(ops).annotate({ description: members.map(line).join("\n") })),
  };
  for (const [key, all] of seen) {
    const shapes = [...new Map(all.map((v) => [v.shape, v.schema])).entries()];
    const enums = shapes.map(([s]) => JSON.parse(s) as { type?: string; enum?: string[] });
    const schema =
      shapes.length == 1
        ? shapes[0][1]
        : enums.every((e) => e.type == "string" && e.enum)
          ? Schema.Literals([...new Set(enums.flatMap((e) => e.enum!))])
          : Schema.Union(shapes.map(([, s]) => s));
    const said = new Map<string, string[]>();
    for (const v of all) if (v.description) said.set(v.description, [...(said.get(v.description) ?? []), v.op]);
    const own = k.fields?.[key];
    if (own && typeof own != "string") {
      fields[key] = Schema.optionalKey(own);
      continue;
    }
    const description =
      key == "document"
        ? `${DOCUMENT}${open ? " (default: the open one)" : ""}`
        : (own ?? (said.size <= 1 ? [...said.keys()][0] : [...said].map(([d, by]) => `${by.join(", ")}: ${d}`).join("\n")));
    const field = description ? schema.annotate({ description }) : schema;
    fields[key] = all.length == ops.length && all.every((v) => v.required) ? field : Schema.optionalKey(field);
  }
  return {
    name: k.name,
    // The ops in the first line too: an MCP app that shows only that line (a search of its tools' catalog, say) shows them.
    description: ops.length > 1 ? `${k.description} Ops: ${ops.join(", ")}.` : k.description,
    loose: true,
    admin: members.every((t) => t.admin),
    wide: members.every((t) => t.wide),
    parameters: Schema.Struct(fields),
    ops,
    pick: ({ op, ...args }) => {
      // Infer only when one schema accepts all the fields. Never override an explicit op.
      if (op === undefined && Object.keys(args).length) {
        const fits = members.filter(
          (t) => Object.keys(args).every((key) => Object.hasOwn(fieldsOf(t), key)) && Schema.is(t.parameters)(args)
        );
        if (fits.length === 1) return Effect.succeed({ tool: fits[0], args });
      }
      const tool = members.find((t) => t.name === (op === undefined ? ops[0] : op));
      return tool
        ? Effect.succeed({ tool, args })
        : Effect.fail(new OperationError({ message: `${k.name} has no op "${op}": its ops are ${ops.join(", ")}.`, status: 400 }));
    },
    run: () => {
      throw new Error("runTool runs the one it picks");
    },
  };
}

/** Every tool there is: the agents' (each kind, with all of its own), then each operation and document tool by its own name. */
export const allTools = (): Tool[] => [...kindsOf([...OPERATIONS, ...documentTools()], false), ...OPERATIONS, ...documentTools()];

/**
 * The tools a caller may use: the kinds of the operations it's offered (the admin ones only with admin power; none
 * that reach beyond one document for a document token), and of the document tools for any document (`open`: a
 * person's own agent's, which may leave `document` out for the one open on their page).
 */
export async function toolsFor(caller: Caller, open = false): Promise<Tool[]> {
  const ops: Tool[] = [];
  // A blocked admin operation stays discoverable. Its refusal explains how to unblock it.
  for (const op of OPERATIONS) if (await offered(op.admin ? { admin: true, wide: op.wide } : op, caller)) ops.push(op);
  return kindsOf([...ops, ...(open ? documentToolsHere() : documentTools())], open);
}

/**
 * A tool's arguments, checked as the tool takes them: the required ones there, and decoded by its schema (one that
 * checks its own: as they are). Not for one the caller may not use at all: its refusal comes first.
 */
const checked = Effect.fnUntraced(function* (
  tool: Tool,
  args: Record<string, unknown>,
  caller: Caller | null,
  kind?: string
): Effect.fn.Return<Record<string, unknown>, OperationError> {
  if (caller ? !(yield* Effect.promise(() => offered(tool, caller))) : tool.admin) return args;
  return yield* validate(tool, args, kind);
});

const validate = Effect.fnUntraced(function* (
  tool: Tool,
  given: Record<string, unknown>,
  kind?: string
): Effect.fn.Return<Record<string, unknown>, OperationError> {
  const schema = jsonSchemaOf(tool);
  const known = Object.keys(schema.properties ?? {});
  const args = yield* withPagePath(given, known);
  const missing = (schema.required ?? []).filter((key) => args[key] === undefined);
  const unknown = Object.keys(args).filter((key) => !known.includes(key));
  if (missing.length || unknown.length) {
    const quoted = (keys: string[]) => keys.map((k) => `"${k}"`).join(", ");
    return yield* new OperationError({
      message: [
        missing.length ? `${tool.name} needs ${quoted(missing)}.` : "",
        unknown.length ? `${tool.name} takes no ${quoted(unknown)}.` : "",
        `Usage: ${usage(tool, schema.required ?? [], known, kind)}.`,
        "The skill tool explains documents, paths and ops.",
      ]
        .filter(Boolean)
        .join(" "),
      status: 400,
    });
  }
  if (tool.loose) return args;
  return yield* Effect.try({
    try: () => Schema.decodeUnknownSync(tool.parameters as Schema.Codec<Record<string, unknown>>)(args, { errors: "all" }),
    catch: (e) => new OperationError({ message: `Validation failed for tool "${tool.name}":\n${(e as Error).message}`, status: 400 }),
  });
});

/** How to call a tool: `read(op="read", document, path, [limit])`, the required arguments first. */
const usage = (tool: Tool, required: string[], known: string[], kind?: string) =>
  `${kind ?? tool.name}(${[
    ...(kind ? [`op="${tool.name}"`] : []),
    ...required,
    ...known.filter((k) => !required.includes(k)).map((k) => `[${k}]`),
  ].join(", ")})`;

/**
 * A document named with a file in it (/ada/notes/index.html, or its URL), for a tool that takes `path` and got none:
 * the document, and the file as `path`.
 */
function withPagePath(args: Record<string, unknown>, known: string[]): Effect.Effect<Record<string, unknown>, OperationError> {
  const ref = args.document;
  if (typeof ref != "string" || args.path !== undefined || !known.includes("path")) return Effect.succeed(args);
  let at = ref.trim();
  try {
    at = new URL(at).pathname;
  } catch {
    /* not a URL */
  }
  const parts = at.split("/").filter(Boolean);
  const cut = parts[0] == "_home" ? 1 : 2;
  if (parts.length <= cut) return Effect.succeed(args);
  const decoded: string[] = [];
  for (const seg of parts.slice(cut)) {
    try {
      decoded.push(decodeURIComponent(seg));
    } catch {
      return Effect.fail(new OperationError({ message: `Invalid percent-encoding in document path "${ref}".`, status: 400 }));
    }
  }
  return Effect.succeed({ ...args, document: `/${parts.slice(0, cut).join("/")}`, path: decoded.join("/") });
}

/** What a tool that needs no one runs with: nothing of the directory. (One that reads it: a getter can only throw.) */
const NOBODY = new Proxy({} as Caller, {
  get: () => {
    throw new OperationError({ message: "This tool needs to know who's asking.", status: 500 });
  },
});

/**
 * One's answer, as `caller` (null: a tool that needs no one), or its refusal. A kind runs the one its `op` names, its
 * arguments checked (`checks`: any tool's, as an outside agent sends them, unchecked).
 */
export const toolAnswer = Effect.fnUntraced(function* (
  tool: Tool,
  args: Record<string, unknown>,
  caller: Caller | null,
  checks = false
): Effect.fn.Return<Answer, OperationError> {
  const kind = isKind(tool) ? tool.name : undefined;
  if (isKind(tool)) ({ tool, args } = yield* tool.pick(args));
  if (kind || checks) args = yield* checked(tool, args, caller, kind);
  if (caller) return yield* operationAnswer(tool as Operation, args, caller);
  if (tool.admin) return yield* new OperationError({ message: "Only an admin can do that.", status: 403 });
  return yield* Effect.mapError(tool.run(args, NOBODY), worded);
});

/** The same, as a promise that rejects with the refusal: for the agent loop, which is none of Effect's. */
export const runTool = (tool: Tool, args: Record<string, unknown>, caller: Caller | null, checks = false): Promise<Answer> =>
  Effect.runPromise(toolAnswer(tool, args, caller, checks));

/**
 * Tools as an embedded agent takes them (agents/agent-tool.ts), run as `caller` (a
 * function: the admin agent's admin, as they are now; null: tools that need no one). `guard` checks first (the person
 * still an admin, say).
 */
export function agentTools(
  tools: Tool[],
  caller: Caller | (() => Caller) | null,
  guard?: () => Promise<void>,
  afterTool?: (op: string, args: Record<string, unknown>, result: unknown, caller: Caller) => Promise<string | null>
): AgentTool[] {
  return tools.map((t) => ({
    name: t.name,
    label: t.label ?? t.name,
    activity: t.activity,
    description: t.description,
    parameters: t.parameters,
    inferOp: isKind(t) ? (params) => Effect.runSync(t.pick(params)).tool.name : undefined,
    asks: async (params) => {
      const { tool, args } = isKind(t) ? await Effect.runPromise(t.pick(params)) : { tool: t, args: params };
      if (!tool.asks) return null;
      const as = typeof caller === "function" ? caller() : caller;
      if (!as) return tool.asks(args);
      if (tool.admin && !(await as.dir.users.actsAsAdmin(as.who))) throw new Error("Only an admin can do that.");
      // Check the selected operation, not the union of its siblings' optional fields.
      const input = await Effect.runPromise(validate(tool, args, isKind(t) ? t.name : undefined));
      const off = await tool.off?.(as);
      if (off) throw new Error(off);
      const display = tool.beforeAsk ? await Effect.runPromise(tool.beforeAsk(input, as)) : input;
      if ("document" in fieldsOf(tool) && tool.asks(display) != null)
        return tool.asks({ ...display, document: await Effect.runPromise(approvalDocument(as, display.document, tool.name)) });
      return tool.asks(display);
    },
    execute: async (_id, params) => {
      await guard?.();
      const as = typeof caller == "function" ? caller() : caller;
      const raw = params as Record<string, unknown>;
      const picked = isKind(t) ? await Effect.runPromise(t.pick(raw)) : { tool: t, args: raw };
      const out = await runTool(t, raw, as).catch((e: unknown) => {
        throw new Error(e instanceof Error ? e.message : String(e));
      });
      if (afterTool && as) {
        const extra = await afterTool(picked.tool.name, picked.args, out, as).catch(() => null);
        if (extra) return toolResult(attachGuide(out, extra));
      }
      return toolResult(out);
    },
  }));
}

/** Attaches agent instructions onto a tool result without breaking JSON parsing of plain-object results (`create_document`, `ls`, multi-file `write`). */
export function attachGuide(out: unknown, guideNote: string): unknown {
  if (out && typeof out == "object" && !Array.isArray(out)) return { ...out, agentNotes: guideNote };
  if (Array.isArray(out) && out.every((c) => c && typeof c == "object" && "type" in c)) {
    return [...out, { type: "text", text: guideNote }];
  }
  return typeof out == "string" ? `${out}\n\n${guideNote}` : out;
}

/** A tool's answer as the agent loop takes it: the text for the model; content items as they are. */
export function toolResult(out: unknown): ToolOutput {
  if (Array.isArray(out) && out.every((c) => c && typeof c == "object" && "type" in c))
    return { content: out as ToolOutput["content"], details: {} };
  return { content: [{ type: "text" as const, text: typeof out == "string" ? out : JSON.stringify(out, null, 2) }], details: {} };
}
