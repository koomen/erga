// Every tool, in every list of tools, gives its arguments as an object's JSON Schema ({"type": "object", ...}): MCP
// clients refuse a tools/list with any other (Claude Code did, for the tools with no arguments), and so does the
// Anthropic API for the model's tools. The lists: MCP's tools/list and GET /api/tools
// (server/api.ts), the admin agent's, and the request to the model.

import * as Effect from "effect/Effect";
import { expect, spyOn, test } from "bun:test";
import * as Schema from "effect/Schema";
import { Directory } from "../../../server/directory/index.ts";
import type { Platform } from "../../../server/platform";
import { Grants, sessionOf } from "../../../server/identity/index.ts";
import { serverApi } from "../../../server/api";
import { respond } from "../../../server/http";
import { agentTools, allTools, jsonSchemaOf } from "../../../agents/tools";
import { KINDS } from "../../../contracts/tools/index";
import { argumentsSchema } from "../../../agents/agent-tool";
import { calling, mcp, person, server as app } from "../../helpers/app";
import { memory } from "../../helpers/memory-sql";

const ORIGIN = "https://erga.test";
type Listed = { name: string; schema: { type?: string } };

/** The tools whose schema isn't an object's, by name (none, when all is well). */
const notObjects = (tools: Listed[]) =>
  tools.filter((t) => t.schema?.type != "object").map((t) => `${t.name}: ${JSON.stringify(t.schema)}`);

async function server() {
  const sql = memory();
  const dir = new Directory(sql, { admins: ["ada"] });
  const grants = new Grants(sql, dir);
  const platform = {
    directory: dir,
    grants,
    signIn: { mode: "oauth" },
    sessionOf: (request: Request) => sessionOf(platform, request),
    dev: () => false,
    deploy: { version: null, domains: [], app: null, deployer: null },
  } as unknown as Platform;
  const ada = { login: "ada", provider: "github", subject: "1001" };
  const grant = await Effect.runPromise(grants.make(ada, "Ada's", { scope: "admin" }));
  // As Ada's agent with that grant (the gate names it so).
  const agent = { kind: "agent" as const, p: ada.provider, sub: ada.subject, g: grant.id };
  const call = (path: string, init: RequestInit = {}) =>
    respond(
      serverApi,
      calling(`${ORIGIN}${path}`, agent, { ...init, headers: { "Content-Type": "application/json", ...init.headers } }),
      platform
    );
  return { call };
}

test("GET /api/tools and MCP's tools/list: the few agents' tools, each loaded at once, each inputSchema an object's", async () => {
  const { call } = await server();
  const rest = (await (await call("/api/tools")).json()) as { tools: { name: string; parameters: { type?: string } }[] };
  expect(rest.tools.map((t) => t.name)).toEqual(KINDS.map((k) => k.name));
  expect(notObjects(rest.tools.map((t) => ({ name: t.name, schema: t.parameters })))).toEqual([]);
  const mcp = (await (
    await call("/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })
  ).json()) as {
    result: { tools: { name: string; description: string; inputSchema: { type?: string }; _meta?: Record<string, unknown> }[] };
  };
  expect(mcp.result.tools.map((t) => t.name)).toEqual(KINDS.map((k) => k.name));
  // The read tool's first line names its ops, for an MCP app that shows only that line.
  expect(mcp.result.tools.find((t) => t.name == "read")!.description).toMatch(
    /Ops: read, ls, grep, versions, document_api, comments, comment_image, mention_people\.$/
  );
  expect(notObjects(mcp.result.tools.map((t) => ({ name: t.name, schema: t.inputSchema })))).toEqual([]);
  // Claude Code loads the tools every agent uses at once, not behind its tool search; the admins' wait for a search.
  expect(mcp.result.tools.filter((t) => t._meta?.["anthropic/alwaysLoad"] === true).map((t) => t.name)).toEqual([
    "documents",
    "read",
    "edit",
    "page",
  ]);
  // A tool with no arguments: an object with none.
  expect(jsonSchemaOf(allTools().find((t) => t.name == "sign_in")!) as unknown).toEqual({ type: "object", properties: {} });
});

test("every tool of the registry, the admin agent's own and the model's: an object's schema", () => {
  expect(notObjects(allTools().map((t) => ({ name: t.name, schema: jsonSchemaOf(t) })))).toEqual([]);
  const admin = agentTools(allTools(), null);
  expect(notObjects(admin.map((t) => ({ name: t.name, schema: argumentsSchema(t.parameters) })))).toEqual([]);
  expect(argumentsSchema(Schema.Struct({}))).toEqual({ type: "object", properties: {} });
});

test("/mcp serves the same tools as a stateless MCP server: initialize, a notification, tools/list, tools/call (a tool's failure is isError, each call one line in the log); it needs the token too", async () => {
  const s = app();
  const p = await person(s);
  const token = await p.token();
  const logged = spyOn(console, "log").mockImplementation(() => {});
  try {
    let m = await mcp(s, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    expect(m.body?.result?.protocolVersion).toBe("2025-06-18");
    expect(m.body.result.capabilities.tools).toBeTruthy();
    expect((await mcp(s, token, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    m = await mcp(s, token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const listed = (m.body?.result?.tools ?? []) as {
      name: string;
      inputSchema: { required?: string[]; properties: { op: { description: string } } };
    }[];
    expect(
      listed
        .find((x) => x.name == "documents")
        ?.inputSchema.properties.op.description.split("\n")
        .map((l: string) => l.split("(")[0])
    ).toContain("create_document");
    expect(listed.find((x) => x.name == "edit")?.inputSchema.required).toContain("document");
    m = await mcp(s, token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "create_document",
        arguments: { title: "Made over MCP", files: { "index.html": "<h1>Made over MCP</h1>\n<p>Hello.</p>" } },
      },
    });
    const made = JSON.parse(m.body?.result?.content?.[0]?.text ?? "{}") as { id: string; address: string };
    expect(made.address).toBe(`/${p.login}/made-over-mcp`);
    expect(await (await p.get(`/d/${made.id}/doc/index.html`)).text()).toContain("Hello.");
    m = await mcp(s, token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "delete_document", arguments: { document: "/nobody/nothing" } },
    });
    expect(m.body?.result?.isError).toBe(true);
    // The server's log: the tool, its time and ok or error, and never its arguments.
    const lines = logged.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(lines).toMatch(/mcp create_document \d+ ms ok/);
    expect(lines).toMatch(/mcp delete_document \d+ ms error/);
    expect(lines).not.toContain("/nobody/nothing");
    expect((await s.fetch("/mcp", { method: "POST", body: "{}" })).status).toBe(401);
  } finally {
    logged.mockRestore();
  }
});
