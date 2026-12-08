// The server's one API: everything a person can do on the server, for their own pages and for every agent alike.
// The same operations, through the same route, with the same answers: with the person's session (their pages), or
// with one of their agent tokens (an outside agent: "Authorization: Bearer ...", which the gate checks: the app hears
// only whose agent it is, server/identity/admit.ts).
//
// The routes are ROUTES, at the end of this file. /tokens/new makes a token, for the Settings dialog
// (server/identity/tokens-page.ts).
//
// The app (server/app.ts) sends those paths here: each answer is an Effect
// (server/http.ts), with the platform that knows the agents' grants.
//
// The tools are agents/tools.ts's: the operations (server/operations/), and every document
// tool (read, edit, write, ...) with a `document` argument, run in that document's host as the person's agent. A
// document is always named by that argument, never by the URL.

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpServerResponse } from "effect/http";
import { type Platform, type Session, whoOf } from "./platform";
import { call, json, platform as currentPlatform, text, webRequest, type Route } from "./http.ts";
import { routeFor, type RouteRow } from "../contracts/http/routes.ts";
import { allTools, jsonSchemaOf, runTool, toolsFor, type Tool } from "../agents/tools";
import { addFile, type Caller, cleanFilePath, guideFor, OperationError } from "./operations/index.ts";
import { isPagesSite, keyedOp } from "./documents/index.ts";
import { KINDS, type ToolContent } from "../contracts/tools/index.ts";
import { actingAdmin, agentModeOf, authOps, type Grant, pastedTokensOn, removeUser } from "./identity/index.ts";
import { NotAllowed, NotFound } from "./directory/index.ts";
import { Base64 } from "effect/encoding";
import { RESOURCE } from "../gate/core.ts";
import { bridgeInstallUrl } from "../shared/bridge-install.ts";
import { formatProblemNotice, type PendingProblem } from "../shared/problem-hold.ts";
import { githubRepo } from "../shared/release-run.ts";

/** Who calls a tool here: the person signed in (their session, or an agent's token), the platform, and the server's origin. */
type ToolContext = Caller & { readonly session: Session; readonly platform: Platform; readonly origin: string };

/** A session as a caller of the operations. */
const callerOf = (platform: Platform, session: Session, origin: string): ToolContext => ({
  dir: platform.directory,
  who: whoOf(session),
  name: session.name,
  origin,
  auth: authOps(platform, origin),
  platform,
  session,
  ...(session.agent ? { token: session.agent } : {}),
});

/** The tools a caller may use. */
const listed = (ctx: Caller) => call(() => toolsFor(ctx));
/** A tool as an outside agent sees it: its arguments as JSON Schema. */
const specOf = (t: Tool): { name: string; description: string; parameters: unknown } => ({
  name: t.name,
  description: t.description,
  parameters: jsonSchemaOf(t),
});

const refuse = (message: string, status = 400) => Effect.fail(new OperationError({ message, status }));

/** Drains pending runtime page problems queued for this agent grant, if any. */
const drainPendingProblems = (platform: Platform, login: string, grantId?: string): Effect.Effect<PendingProblem[]> =>
  grantId && typeof platform.personAgent == "function"
    ? Effect.tryPromise({
        try: () => platform.personAgent(login.toLowerCase()).takeProblems?.(login.toLowerCase(), grantId) ?? Promise.resolve([]),
        catch: () => [],
      }).pipe(Effect.orElseSucceed(() => [] as PendingProblem[]))
    : Effect.succeed([] as PendingProblem[]);

/**
 * Runs a tool by name, as the caller: one of the agents' tools, or an operation or document tool by its own name (the
 * pages call the operations so); its answer as it is. A failure the caller can act on is an OperationError; any other a 500's.
 */
const runNamed = Effect.fnUntraced(function* (name: string, args: unknown, ctx: Caller) {
  const all = allTools().find((t) => t.name == name);
  if (!all)
    return yield* refuse(`There's no tool named "${name}". The tools are: ${(yield* listed(ctx)).map((t) => t.name).join(", ")}.`, 404);
  if (args == null) args = {};
  if (typeof args != "object" || Array.isArray(args)) return yield* refuse("The arguments must be a JSON object.");
  let tool = all;
  let callArgs = args as Record<string, unknown>;
  const kind = KINDS.find((k) => k.name == name);
  if (kind) {
    const offeredKind = (yield* listed(ctx)).find((t) => t.name == name);
    if (!offeredKind) callArgs = {};
    else if (typeof callArgs.op != "string" || !kind.ops.includes(callArgs.op)) tool = offeredKind;
  }
  return yield* Effect.tryPromise({
    try: () => runTool(tool, callArgs, ctx, true),
    catch: (e) => {
      if (e instanceof OperationError) return e;
      // (In the server's log: the answer alone, a 500, does not say what failed.)
      console.error(`erga: the tool ${name} failed: ${(e as Error)?.message ?? e}`);
      return new OperationError({ message: `The tool failed: ${(e as Error)?.message ?? e}`, status: 500 });
    },
  });
});

// ---------------------------------------------------------------- HTTP

const failure = (error: string, status: number) =>
  json({ ok: false, error }, status, status == 401 ? { "WWW-Authenticate": 'Bearer realm="erga"' } : {});
const NO_TOKEN = (origin: string) =>
  `This needs Erga's sign-in. Add Erga's MCP server, ${origin}/mcp, to your app (Claude Code): it signs you in through your user's browser. If you had a token, it expired or was revoked.`;
/**
 * No token, or one that doesn't work (`sent`: its grant was revoked or ended; the gate itself refuses a token that
 * isn't its own): a 401 that names /mcp's metadata, where an MCP app finds how to sign in (the gate answers it:
 * gate/core.ts).
 */
export const unauthorized = (origin: string, sent = false, oauth = true) =>
  json({ ok: false, error: NO_TOKEN(origin) }, 401, {
    "WWW-Authenticate": `${oauth ? `Bearer resource_metadata="${origin}${RESOURCE}"` : 'Bearer realm="erga"'}${sent ? ', error="invalid_token"' : ""}`,
  });

/** The body as JSON, as `schema` has it; or None, when it isn't JSON or isn't that. */
const body = <S extends Schema.Top>(schema: S) =>
  webRequest.pipe(
    Effect.flatMap((r) => call(() => r.text())),
    Effect.flatMap((t) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema as unknown as Schema.Codec<S["Type"]>))(t)),
    Effect.option
  );

/** The server's API (see the top of this file). */
export const serverApi: Route = Effect.gen(function* () {
  const request = yield* webRequest,
    platform = yield* currentPlatform;
  const url = new URL(request.url),
    path = url.pathname.replace(/\/+$/, "") || "/",
    origin = url.origin;
  const session = yield* call(() => platform.sessionOf(request));
  const agent = session?.agent ? (session as Session & { agent: Grant }) : null;
  // On a private MCP host, tool document links point to the public shell; WWW-Authenticate still names the private host.
  const toolOrigin =
    platform.oauth?.privateHost && url.host.toLowerCase() == platform.oauth.privateHost && platform.deploy.app
      ? `${url.protocol}//${platform.deploy.app}`
      : origin;
  // An agent token's caller (MCP is for tokens only).
  const ctx: ToolContext | null = agent && callerOf(platform, agent, toolOrigin);
  // A comment op from a document's page, with its edit key: before the session, which the pages origin has none of.
  const keyed = yield* call(() => keyedOp(platform, url));
  if (keyed) return yield* fromPage(keyed, path, platform, origin);
  // Pages origins never fall through to normal session/Bearer API routes when the edit key names no valid document.
  if (typeof platform.pagesDomain == "function" && isPagesSite(url, platform)) return failure("Sign in first.", 401);
  // (/mcp's function answers every method itself.)
  const method = path == "/mcp" ? "POST" : request.method == "HEAD" ? "GET" : request.method;
  const found = routeFor(ROUTES, method, path);
  if (found) return yield* found.route.run({ request, url, origin, platform, session, ctx }, found.params);
  if (path == "/api/tools" || path.startsWith("/api/tools/"))
    return signInFirst(session) ?? failure(`GET ${origin}/api/tools lists the tools; POST ${origin}/api/tools/<name> runs one.`, 404);
  return failure(`There's nothing at ${request.method} ${path}. Erga's MCP server is ${origin}/mcp.`, 404);
});

/** Who asks: their session (a person's, or an agent token's), and the token's caller (MCP and upload are for tokens only). */
interface Asked {
  readonly request: Request;
  readonly url: URL;
  readonly origin: string;
  readonly platform: Platform;
  readonly session: Session | null;
  readonly ctx: ToolContext | null;
}

/** The one API is for someone signed in: the answer to anyone else, or null. */
const signInFirst = (session: Session | null) => (session ? null : failure("Sign in first.", 401));

/** The operations and tools the caller may use, as JSON (name, description, JSON Schema). */
const listTools = ({ request, origin, platform, session }: Asked): Route =>
  Effect.gen(function* () {
    if (!session) return signInFirst(session)!;
    return json({ ok: true, tools: (yield* listed(callerOf(platform, session, origin))).map(specOf) });
  });

/**
 * Runs one, the body its arguments: {"ok": true, "result": ...} or {"ok": false, "error"}. A person's session acts from
 * this site's own pages only; a token from anywhere.
 */
const runOne = ({ request, origin, platform, session }: Asked, { name }: Record<string, string>): Route =>
  Effect.gen(function* () {
    if (!session) return signInFirst(session)!;
    if (name.includes("/")) return failure(`GET ${origin}/api/tools lists the tools; POST ${origin}/api/tools/<name> runs one.`, 404);
    // A person's session acts only from this site's own pages.
    // (A form another site posts as text/plain carries an Origin too: only this site's own is let through.)
    if (!session.agent && request.headers.get("origin") != origin) return failure("Only this site's own pages may do this.", 403);
    let decodedName: string;
    try {
      decodedName = decodeURIComponent(name);
    } catch {
      return failure("That tool address isn't valid.", 400);
    }
    const raw = yield* call(() => request.text());
    let args: unknown;
    if (raw.trim() != "") {
      const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(raw);
      if (parsed._tag == "None") return failure("The body must be the tool's arguments, as JSON.", 400);
      args = parsed.value;
    }
    return yield* runNamed(decodedName, args, callerOf(platform, session, origin)).pipe(
      Effect.flatMap((result) =>
        drainPendingProblems(platform, session.login, session.agent?.id).pipe(
          Effect.map((pending) => json({ ok: true, result, ...(pending.length ? { pendingProblems: pending } : {}) }))
        )
      ),
      Effect.catchTag("OperationError", (e) => Effect.succeed(failure(e.message, e.status)))
    );
  });

/** A folder of files as a document (multipart or JSON), or into one: for an HTTP client (curl -F), whose multipart body isn't an operation's JSON arguments. */
const uploadRoute = ({ request, origin, ctx }: Asked): Route => {
  if (!ctx) return Effect.succeed(unauthorized(origin));
  return upload(ctx).pipe(
    Effect.map((r) => json({ ok: true, ...r })),
    Effect.catchTag("OperationError", (e) =>
      Effect.succeed(failure(e.status == 500 ? e.message.replace(/^The tool failed/, "The upload failed") : e.message, e.status))
    )
  );
};

/**
 * POST /api/tools/comment or /api/tools/comments, ?doc=<id>&key=<edit key>, on the document's pages origin: the page's
 * editor there, which has no cookie (page-runtime/room/comments.ts). As the person the key names, on the key's document only, and only from
 * that document's page; the operation decides what they may do, as for any caller.
 */
const fromPage = Effect.fnUntraced(function* (
  keyed: NonNullable<Awaited<ReturnType<typeof keyedOp>>>,
  path: string,
  platform: Platform,
  origin: string
) {
  const request = yield* webRequest;
  // On the document's own origin, from its own page: a document's page calls no other origin (so no CORS here).
  if (new URL(request.url).origin != keyed.origin || request.headers.get("origin") != keyed.origin)
    return failure("Only this document's own page may do this.", 403);
  if (request.method != "POST") return json({ ok: false, error: "POST it." }, 405);
  if (!keyed.person || !keyed.who) return json({ ok: false, error: "This key has expired: reload the page." }, 403);
  const args = yield* body(Schema.Record(Schema.String, Schema.Unknown));
  const caller: Caller = { dir: platform.directory, who: keyed.who, name: keyed.person.name, origin, platform, fromPage: true };
  return yield* runNamed(
    path.slice("/api/tools/".length),
    { ...(args._tag == "Some" ? args.value : {}), document: keyed.doc.id },
    caller
  ).pipe(
    Effect.map((result) => json({ ok: true, result })),
    Effect.catchTag("OperationError", (e) => Effect.succeed(json({ ok: false, error: e.message }, e.status)))
  );
});

/** The upload's fields that aren't files, in a multipart body. */
const FIELDS = ["title", "slug", "index", "document"];

/**
 * POST /api/upload: a folder of files as a new document, or into an
 * existing one (`document`), from the command line. Multipart (each file a
 * part, named by its path; or named "file" with its path as the filename)
 * or JSON (create_document's or write's arguments).
 */
const upload = Effect.fnUntraced(function* (ctx: ToolContext) {
  const request = yield* webRequest;
  const type = request.headers.get("content-type") ?? "";
  let args: Record<string, unknown>;
  if (type.toLowerCase().startsWith("multipart/form-data")) {
    const form = yield* Effect.tryPromise({
      try: () => request.formData(),
      catch: () => new OperationError({ message: "That multipart body didn't parse.", status: 400 }),
    });
    const files: Record<string, string | Uint8Array> = {};
    let total = 0;
    args = {};
    for (const [key, value] of form.entries()) {
      if (typeof value == "string") {
        if (FIELDS.includes(key)) args[key] = value;
        else if (key == "replace") args.replace = value == "true" || value == "1";
        else
          return yield* refuse(
            `What's "${key}"? Send files as file parts (-F "path/in/site=@local/file"), and title, slug, index, document or replace as fields.`
          );
        continue;
      }
      const file = value as File;
      const p = key == "file" || key == "files" || key == "files[]" ? file.name : key;
      const bytes = new Uint8Array(yield* call(() => file.arrayBuffer()));
      total = yield* Effect.try({ try: () => addFile(files, cleanFilePath(p), bytes, total), catch: (e) => e as OperationError });
    }
    // Text files as text, so they're edited as text.
    for (const [p, data] of Object.entries(files))
      if (typeof data != "string" && /\.(html?|md|markdown|css|m?js|json|svg|txt|xml|csv)$/i.test(p)) {
        try {
          files[p] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data);
        } catch {
          /* left as bytes */
        }
      }
    args.files = Object.fromEntries(Object.entries(files).map(([p, d]) => [p, typeof d == "string" ? d : { base64: Base64.encode(d) }]));
  } else {
    const parsed = yield* body(Schema.Record(Schema.String, Schema.Unknown));
    if (parsed._tag == "None")
      return yield* refuse('Send the files as multipart/form-data, or JSON: {"files": {"index.html": "..."}, "title": "..."}.');
    args = { ...parsed.value };
  }
  if (args.document) return { updated: true, ...((yield* runNamed("write", { replace: true, ...args }, ctx)) as object) };
  if (!args.files || !Object.keys(args.files as object).length) return yield* refuse("No files: send at least the page (index.html).");
  return { created: true, ...((yield* runNamed("create_document", args, ctx)) as object) };
});

// ---------------------------------------------------------------- MCP

const MCP_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

/**
 * A JSON-RPC message, as far as the server reads it. (Effect's McpServer builds its tool list and its instructions
 * once; here both are each token's own, so the server answers MCP itself.)
 */
const RpcMessage = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
const decodeRpc = Schema.decodeUnknownOption(RpcMessage);

/**
 * POST /mcp: the tools as a stateless MCP server (Streamable HTTP): every
 * request stands alone, needs the token, and is answered as JSON; there's no
 * session and no stream (GET is refused, as the spec allows).
 */
const mcp = Effect.fnUntraced(function* (ctx: ToolContext | null, origin: string) {
  const request = yield* webRequest;
  const p = yield* currentPlatform;
  const agents = agentModeOf(p);
  if (agents == "off") return text("Not found", 404);
  const onPrivate = !!p.oauth?.privateHost && new URL(request.url).host.toLowerCase() == p.oauth.privateHost;
  // No token: the 401 that starts an MCP app's sign-in.
  if (!ctx) return unauthorized(origin, false, agents == "oauth" || onPrivate);
  if (request.method != "POST") return text("This MCP server answers POSTs only (stateless, no event stream).", 405, { Allow: "POST" });
  const parsed = yield* body(Schema.Unknown);
  if (parsed._tag == "None") return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  const batch = Array.isArray(parsed.value);
  if (batch && !(parsed.value as unknown[]).length)
    return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
  const answers = (yield* Effect.forEach(batch ? (parsed.value as unknown[]) : [parsed.value], (m) => rpc(m, ctx), {
    concurrency: "unbounded",
  })).filter((a) => a != null);
  if (!answers.length) return HttpServerResponse.empty({ status: 202 });
  return json(batch ? answers : answers[0]);
});

/** A tool's result as MCP's content items: a document tool's items as they are; an operation's answer as its JSON, in one text item. */
const contentOf = (out: unknown) =>
  Array.isArray(out) && out.every((c) => c && typeof c == "object" && "type" in c)
    ? (out as ToolContent[])
    : [{ type: "text", text: typeof out == "string" ? out : JSON.stringify(out, null, 2) }];

const rpcId = (v: unknown): string | number | null => (typeof v == "string" || (typeof v == "number" && Number.isFinite(v)) ? v : null);

const rpc = Effect.fnUntraced(function* (raw: unknown, ctx: ToolContext) {
  const decoded = decodeRpc(raw);
  const rawId = raw && typeof raw == "object" && !Array.isArray(raw) ? (raw as { id?: unknown }).id : undefined;
  if (decoded._tag == "None" || decoded.value.method === undefined)
    return { jsonrpc: "2.0", id: rpcId(rawId), error: { code: -32600, message: "Invalid request" } } as object;
  const m = decoded.value;
  // Notifications (initialized, cancelled...) omit `id` and need no answer.
  if (m.id === undefined) return null;
  const ok = (result: unknown): object => ({ jsonrpc: "2.0", id: m.id, result });
  switch (m.method) {
    case "initialize": {
      const asked = String(m.params?.protocolVersion ?? "");
      const instructions = yield* call(() => guideFor(ctx));
      return ok({
        protocolVersion: MCP_VERSIONS.includes(asked) ? asked : MCP_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "erga", title: "Erga", version: "1.0.0" },
        instructions,
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      // Claude Code hides an MCP server's tools behind its tool search: the ones every agent uses load at once; the admins'
      // wait, and so does skill (the manual: Claude Code has it already, as the instructions).
      return ok({
        tools: (yield* listed(ctx)).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: jsonSchemaOf(t),
          ...(t.admin || t.name == "skill" ? {} : { _meta: { "anthropic/alwaysLoad": true } }),
        })),
      });
    case "tools/call": {
      const name = String(m.params?.name ?? "");
      // One line in the server's log (wrangler tail) for each call: the tool, its time, ok or error.
      // Never its arguments: they can hold secrets.
      const started = Date.now();
      const logged = (outcome: "ok" | "error") =>
        Effect.sync(() => console.log(`mcp ${name.replace(/[^\w-]/g, "?").slice(0, 64)} ${Date.now() - started} ms ${outcome}`));
      return yield* runNamed(name, m.params?.arguments ?? {}, ctx).pipe(
        Effect.flatMap((result) =>
          drainPendingProblems(ctx.platform, ctx.who.login, ctx.token?.id).pipe(
            Effect.map((pending) => {
              const content = contentOf(result);
              if (!pending.length) return ok({ content });
              const note = pending.map((p) => formatProblemNotice(p)).join("\n");
              return ok({ content: [...content, { type: "text", text: note }], pendingProblems: pending });
            })
          )
        ),
        Effect.tap(() => logged("ok")),
        Effect.catchTag("OperationError", (e) =>
          logged("error").pipe(Effect.as(ok({ content: [{ type: "text", text: e.message }], isError: true })))
        ),
        Effect.tapCause(() => logged("error"))
      );
    }
    default:
      return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } } as object;
  }
});

/** /llms.txt: where a cold agent discovers how to connect (local bridge, remote MCP, or HTTP API). */
const llmsTxt = (origin: string, installUrl: string, pastedTokens: boolean) => `# Erga

Erga is a multiplayer HTML page editor. Pick how to connect:

## 1. Local bridge (recommended with shell access)
Keeps a live copy of a document's files on disk. Edit it: each save syncs.
Install if \`erga-bridge\` is missing:
  curl -fsSL ${installUrl} | sh
Mount it (prints the folder, "dir"):
  erga-bridge open <document-url>
Attach this session to the chat pane (or --new):
  erga-bridge connect <document-url>
Sign in: \`erga-bridge login\`
Stdio MCP tools: \`erga-bridge mcp\`

## 2. Remote MCP (no shell, no copy)
Streamable HTTP: ${origin}/mcp
Signs in via browser OAuth; its instructions and tools tell you the rest.${
  pastedTokens
    ? `

## 3. HTTP API (Bearer token)
GET ${origin}/api/tools lists tools; POST ${origin}/api/tools/<name> runs one with JSON.`
    : ""
}
`;

const RemoveUserBody = Schema.Struct({
  login: Schema.optionalKey(Schema.String),
  email: Schema.optionalKey(Schema.String),
});

/** Admin-only POST /api/admin/remove (by login or email): clears own role, ends sessions, revokes grants/refresh tokens, clears invites and closes live sockets. */
const removeUserRoute = ({ request, origin, platform, session }: Asked): Route =>
  Effect.gen(function* () {
    if (!session) return signInFirst(session)!;
    if (!session.agent && request.headers.get("origin") != origin) return failure("Only this site's own pages may do this.", 403);
    if (!(yield* call(() => actingAdmin(platform.directory.users, session)))) return failure("Only an admin can do that.", 403);
    const parsed = yield* body(RemoveUserBody);
    if (parsed._tag == "None") return failure("Send JSON with login or email.", 400);
    const login = parsed.value.login?.trim() || undefined;
    const email = parsed.value.email?.trim() || undefined;
    if (!login && !email) return failure("Give login or email.", 400);
    return yield* Effect.tryPromise({
      try: () => removeUser(platform, whoOf(session), { login, email }),
      catch: (e) => {
        if (e instanceof NotAllowed || e instanceof NotFound) return new OperationError({ message: e.message, status: e.status });
        return new OperationError({ message: `Remove failed: ${(e as Error)?.message ?? e}`, status: 500 });
      },
    }).pipe(
      Effect.map((out) => json({ ok: true, ...out })),
      Effect.catchTag("OperationError", (e) => Effect.succeed(failure(e.message, e.status)))
    );
  });

// ---------------------------------------------------------------- the routes

const API = "the API itself: each operation has its own row in the audit, with its tool";

export const ROUTES: readonly RouteRow<(a: Asked, params: Record<string, string>) => Route>[] = [
  {
    method: "GET",
    path: "/llms.txt",
    run: ({ origin }) =>
      Effect.gen(function* () {
        const p = yield* currentPlatform;
        const repo = p.signIn?.mode == "gate" ? yield* call(() => p.directory.deploys.repo().catch(() => null)) : null;
        const installUrl = bridgeInstallUrl(origin, repo ? githubRepo(repo) : null);
        return HttpServerResponse.text(llmsTxt(origin, installUrl, pastedTokensOn(p)), {
          contentType: "text/markdown; charset=utf-8",
          headers: { "Cache-Control": "no-cache" },
        });
      }),
    action: "A few lines that point an agent to the MCP server (/mcp) and /api/tools",
    domain: "none",
    exempt: "a fixed pointer for agents, not a person's action",
  },
  {
    method: "POST",
    path: "/mcp",
    // The same list and the same calls over MCP (stateless, Streamable HTTP, JSON answers), for a token: an adapter,
    // with no logic of its own. Without one, a 401 that starts an MCP app's sign-in in the browser
    // (server/identity/authorize.ts). An outside agent's manual is the tools' descriptions and the instructions `initialize` answers.
    run: ({ ctx, origin }) => mcp(ctx, origin),
    action: "The same tools over MCP, for an outside agent with a token",
    domain: "none",
    exempt: API,
  },
  {
    method: "GET",
    path: "/api/tools",
    run: listTools,
    action: "The operations a caller may use (the pages' and agents' API)",
    domain: "none",
    exempt: API,
  },
  { method: "POST", path: "/api/tools/<name>", run: runOne, action: "A page or an agent runs an operation", domain: "none", exempt: API },
  {
    method: "POST",
    path: "/api/upload",
    run: uploadRoute,
    action: "Upload a folder of files as a document, or into one, from an HTTP client (curl -F): multipart, so not an operation's JSON",
    domain: "document",
    tool: "create_document",
  },
  {
    method: "POST",
    path: "/api/admin/remove",
    run: removeUserRoute,
    action:
      "Remove a user by login or email: clear their role, end sessions, revoke agent grants and refresh tokens, clear invites and close live sockets",
    domain: "admin",
    tool: "set_user",
  },
];
