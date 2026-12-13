// Proves that contracts/tools/ and contracts/http/ stay true to live server/document runtime behavior:
// 1. Every server operation (39) and document-host operation (12) matches its contract spec 1-to-1.
// 2. Real operation answers decode cleanly through `SERVER_TOOL_SPECS[name].result` and `ToolContentList`.
// 3. The server-to-document HttpApiClient (`runInDocument`, `turnDone`) and JSON HttpApi endpoints
//    (`AgentApi`, `PageLlmApi`, `NewsRowsApi`, `DeployViewApi`, `HealthApi`, `ReleaseApi`) decode and encode cleanly,
//    preserving exact wire error shapes with no extra `_tag` or `status` fields.

import * as Effect from "effect/Effect";
import { expect, test } from "bun:test";
import * as Schema from "effect/Schema";
import { Api } from "../../../contracts/http/document.ts";
import { WRITE_FILES } from "../../../contracts/tools/types.ts";
import { agentApi } from "../../../agents/person/routes.ts";
import { deploysRoutes } from "../../../worker/deploy-routes.ts";
import {
  AgentState,
  auditOf,
  ConversationResponse,
  DeployViewResponse,
  emptyLog,
  HealthReportSchema,
  HTTP_APIS,
  LlmStatusResponse,
  NewsRowsResponse,
  reduce,
  ReleaseResponse,
} from "../../../contracts/http/index.ts";
import { DOCUMENT_HOST_TOOL_SPECS, SERVER_TOOL_SPECS, ToolContentList, type ToolName } from "../../../contracts/tools/index.ts";
import { OPERATIONS as DOCUMENT_OPERATIONS } from "../../../document/api/operations.ts";
import { respond } from "../../../server/http.ts";
import { OPERATIONS, runInDocument, turnDone, type Caller } from "../../../server/operations/index.ts";
import { person, ROOT, runTool, server } from "../../helpers/app.ts";

test("changelog totals count whole changes", () => {
  const valid = Schema.is(SERVER_TOOL_SPECS.settings.result);
  expect(valid({ total: 0, changes: [] })).toBe(true);
  for (const total of [0.5, -1]) expect(valid({ total, changes: [] })).toBe(false);
});

test("undo and redo counts and turn changes must be whole", () => {
  const [schema] = Api.groups.work.endpoints.undoable.success;
  const valid = Schema.is(schema!);
  const turn = { changes: 1, files: [], version: null };
  const reply = { count: 1, redo: 0, turn };
  expect(valid(reply)).toBe(true);
  for (const patch of [{ count: 0.5 }, { redo: 0.5 }, { turn: { ...turn, changes: 0.5 } }])
    expect(valid({ ...reply, ...patch })).toBe(false);
});

test("a tool's blob size counts whole bytes", () => {
  const valid = Schema.is(WRITE_FILES);
  const file = (size: number) => ({ "pic.png": { blob: "a".repeat(64), size } });
  expect(valid(file(0))).toBe(true);
  for (const size of [0.5, -1]) expect(valid(file(size))).toBe(false);
});

test("every server and document operation matches its contract spec 1-to-1", () => {
  expect(OPERATIONS.map((o) => o.name).sort()).toEqual(Object.keys(SERVER_TOOL_SPECS).sort());
  expect(DOCUMENT_OPERATIONS.map((o) => o.name).sort()).toEqual(Object.keys(DOCUMENT_HOST_TOOL_SPECS).sort());
  for (const op of OPERATIONS) {
    const spec = SERVER_TOOL_SPECS[op.name as ToolName];
    if (op.name == "create_document") {
      expect(Object.keys((op.parameters as Schema.Struct<Schema.Struct.Fields>).fields).sort()).toEqual(
        Object.keys(spec.parameters.fields).sort()
      );
    } else {
      expect(op.parameters).toBe(spec.parameters);
    }
    expect(op.result).toBe(spec.result);
    expect(op.description).toBe(spec.description);
  }
  for (const op of DOCUMENT_OPERATIONS) {
    const spec = DOCUMENT_HOST_TOOL_SPECS[op.name as keyof typeof DOCUMENT_HOST_TOOL_SPECS];
    expect(op.parameters).toBe(spec.parameters);
    expect(op.result).toBe(spec.result);
  }
  const reflected = HTTP_APIS.flatMap(({ api, prefix }) => auditOf(api, prefix));
  expect(reflected.length).toBe(28);
  expect(reflected.some((r) => r.method == "POST" && r.path == "/api/agent/watch")).toBe(false);
  expect(reflected.every((r) => "action" in r)).toBe(true);
});

test("live server operation answers decode against SERVER_TOOL_SPECS[name].result", async () => {
  const s = server();
  const ada = await person(s);
  const call = async <K extends ToolName>(name: K, args: Record<string, unknown>, cookie?: string) => {
    const r = await runTool(s, name, args, cookie ? { cookie } : {});
    expect(r.status, `${name}: ${r.error ?? JSON.stringify(r.result)}`).toBe(200);
    return Schema.decodeUnknownSync(SERVER_TOOL_SPECS[name].result as Schema.Decoder<unknown>)(r.result);
  };

  // Document lifecycle + editor operations (as Ada)
  const created = (await call("create_document", { title: "Contract Check" }, ada.cookie)) as { id: string };
  await call("skill", {}, ada.cookie);
  await call("list_documents", {}, ada.cookie);
  await call("share_document", { document: created.id, login: "*", role: "viewer" }, ada.cookie);
  await call("rename_document", { document: created.id, title: "Renamed Check" }, ada.cookie);
  await call("ls", { document: created.id }, ada.cookie);
  await call("versions", { document: created.id }, ada.cookie);
  await call("whoami", {}, ada.cookie);
  await call("send_feedback", { text: "Looks great" }, ada.cookie);

  // Admin operations (as default dev admin "tester")
  await call("settings", {});
  await call("people", {});
  await call("analytics", { days: 7 });
  await call("sign_in", {});
  await call("deploys", {});
  await call("feedback", {});
  const adminDoc = (await call("create_document", { title: "Site" })) as { id: string };
  await call("set_publishing", { document: adminDoc.id, domain: "" });

  // Server-to-document HttpApiClient round-trip (runInDocument + turnDone)
  const route = (await s.platform.directory.route(created.id))!;
  const caller: Caller = { dir: s.platform.directory, who: { login: ada.login }, name: ada.login, origin: ROOT, platform: s.platform };
  const readOut = await Effect.runPromise(runInDocument(caller, route, "read", { path: "index.html" }));
  expect(Schema.decodeUnknownSync(ToolContentList)(readOut).length).toBeGreaterThan(0);
  const grepOut = await Effect.runPromise(runInDocument(caller, route, "grep", { pattern: "html" }));
  expect(Schema.decodeUnknownSync(ToolContentList)(grepOut).length).toBeGreaterThan(0);
  await expect(Effect.runPromise(runInDocument(caller, route, "no_such_op", {}))).rejects.toThrow(/no tool named "no_such_op"/);
  await turnDone(caller, route);
});

test("JSON HttpApi endpoints encode exact wire contracts (no stray _tag/status fields)", async () => {
  const s = server();
  const ada = await person(s);

  // ReleaseApi: GET /api/release
  const rel = await s.fetch("/api/release");
  expect(rel.status).toBe(200);
  expect(rel.headers.get("cache-control")).toBe("no-store");
  expect(Schema.decodeUnknownSync(ReleaseResponse)(await rel.json()).version).toBeString();

  // DeployViewApi: GET /admin/deploy/view (admin)
  const dv = await s.fetch("/admin/deploy/view");
  expect(dv.status).toBe(200);
  expect(Schema.decodeUnknownSync(DeployViewResponse)(await dv.json()).html).toBeString();

  // NewsRowsApi: GET /api/news/rows (200 empty keys + 400 unknown view with wire { error } only)
  const nrOk = await s.fetch("/api/news/rows?view=documents&keys=");
  expect(nrOk.status).toBe(200);
  expect(Schema.decodeUnknownSync(NewsRowsResponse)(await nrOk.json())).toEqual({ rows: {} });
  const nrBad = await s.fetch("/api/news/rows?view=nope");
  expect(nrBad.status).toBe(400);
  const nrBadBody = (await nrBad.json()) as Record<string, unknown>;
  expect(Object.keys(nrBadBody)).toEqual(["error"]);

  // PageLlmApi: GET /api/llm + POST /api/llm bad body (400 with { error, code: "error" }, no _tag/status)
  const llmStatus = await ada.get("/api/llm?document=missing", { headers: { Origin: ROOT } });
  expect(llmStatus.status).toBe(200);
  expect(Schema.decodeUnknownSync(LlmStatusResponse)(await llmStatus.json()).on).toBe(false);
  const llmBad = await ada.get("/api/llm", {
    method: "POST",
    headers: { Origin: ROOT, "Content-Type": "application/json" },
    body: JSON.stringify({ nope: true }),
  });
  expect(llmBad.status).toBe(400);
  expect(await llmBad.json()).toEqual({
    error: "The body must be { document, system?, messages: [{ role, content }], max_tokens? }.",
    code: "error",
  });

  // HealthApi: GET /api/health (200 healthy, 503 unhealthy)
  const env = { ERGA_UPLOAD: "u1" };
  const hOk = await respond(deploysRoutes(env), new Request(`${ROOT}/api/health`), s.platform);
  expect(hOk.status).toBe(200);
  expect(Schema.decodeUnknownSync(HealthReportSchema)(await hOk.json())).toMatchObject({ ok: true, upload: "u1" });

  const prevLocked = s.platform.directory.credentials.locked.bind(s.platform.directory.credentials);
  s.platform.directory.credentials.locked = async () => true;
  try {
    const hFail = await respond(deploysRoutes(env), new Request(`${ROOT}/api/health`), s.platform);
    expect(hFail.status).toBe(503);
    expect(Schema.decodeUnknownSync(HealthReportSchema)(await hFail.json()).ok).toBe(false);
  } finally {
    s.platform.directory.credentials.locked = prevLocked;
  }

  // AgentApi: GET /api/agent & GET /api/agent/conversation with tool log items (including nested undefined args)
  const log = emptyLog();
  reduce(log, {
    t: "tool",
    id: "c1",
    name: "edit",
    path: "index.html",
    status: "done",
    call: { tool: "edit", args: { x: 1, opt: undefined } },
  });
  const prevAgent = s.platform.personAgent;
  const prevSession = s.platform.sessionOf;
  s.platform.sessionOf = async () => ({ login: "tester", name: "Tester" });
  s.platform.personAgent = () =>
    ({
      agentState: async () => ({ enabled: true, model: "script", choice: null, thread: "embedded", models: [], log }),
      conversation: async () => log,
    }) as never;
  try {
    const ag = await respond(agentApi, new Request(`${ROOT}/api/agent?doc=abc12345`), s.platform);
    expect(ag.status).toBe(200);
    expect(Schema.decodeUnknownSync(AgentState)(await ag.json()).enabled).toBe(true);
    const conv = await respond(agentApi, new Request(`${ROOT}/api/agent/conversation?doc=abc12345`), s.platform);
    expect(conv.status).toBe(200);
    expect(Schema.decodeUnknownSync(ConversationResponse)(await conv.json()).log.items).toHaveLength(1);
  } finally {
    s.platform.personAgent = prevAgent;
    s.platform.sessionOf = prevSession;
  }
});
