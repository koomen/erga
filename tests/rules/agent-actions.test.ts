// The rule: an embedded agent can do everything its person
// can do in its domain. Every route is a row of its file's list (contracts/http/routes.ts),
// every endpoint of every HttpApi (contracts/http/) carries its audit, and every operation is a tool.
// Each one is the admin agent's or the document agent's with a tool that agent has,
// or says why there's none (a secret, or not a person's action): the row's type
// demands one of the two. A file that answers routes without a list here, a route a
// page's script calls without a row, or a tool named in a row that the agent lacks,
// fails here. And each agent's system prompt names every tool it has.

import { expect, mock, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { allTools, documentTools } from "../../agents/tools";
import { systemPrompt } from "../../agents/person/prompt";
import { auditOf, DOCUMENT_ACTIONS, HTTP_APIS, routeFor, type Action } from "../../contracts/http/index.ts";
import { KINDS, toolOf } from "../../contracts/tools/index.ts";
import { OPERATIONS } from "../../server/operations/index.ts";

// worker/dev.ts reaches the Worker's platform, which only Vite loads (import.meta.glob): no test can import it.
mock.module("../../worker/platform", () => ({ isDev: () => false, platform: () => null, signInOfEnv: () => null }));

const ROOT = new URL("../../", import.meta.url).pathname;
const read = (file: string) => readFileSync(ROOT + file, "utf8");
const listsOf = async (file: string): Promise<Action[]> => {
  const m = (await import(ROOT + file)) as { ROUTES?: Action[]; PAGES?: Action[] };
  return [...(m.ROUTES ?? []), ...(m.PAGES ?? [])];
};

/** The files that answer routes from a RouteRow list (ROUTES; server/documents/routes.ts has PAGES too). */
const ROUTE_FILES = [
  "server/app.ts",
  "server/api.ts",
  "server/admin/routes.ts",
  "server/documents/routes.ts",
  "server/identity/tokens-page.ts",
  "server/news/routes.ts",
  "agents/person/routes.ts",
  "worker/dev.ts",
];
const ROUTES: Record<string, Action[]> = Object.fromEntries(
  await Promise.all(ROUTE_FILES.map(async (f) => [f, await listsOf(f)] as const))
);

/** Every HttpApi endpoint across contracts/http/ (DocumentApi, AgentApi, PageLlmApi, NewsRowsApi, DeployViewApi, HealthApi, ReleaseApi). */
const API = HTTP_APIS.flatMap(({ api, prefix }) => auditOf(api, prefix));

/** The audit: every route, the document's API and its other actions, and each operation, which is its own tool. */
const AUDIT: Action[] = [
  ...Object.values(ROUTES).flat(),
  ...(API.filter((a) => "action" in a) as Action[]),
  ...DOCUMENT_ACTIONS,
  ...OPERATIONS.map(
    (op): Action => ({
      method: "POST",
      path: `/api/tools/${op.name}`,
      domain: op.admin ? "admin" : "document",
      action: op.ui,
      tool: op.name,
    })
  ),
];
const named = (a: Action) => `${a.method} ${a.path} (${a.action})`;

/** The pages' own scripts (and the pages that carry theirs inline): every route they call must be audited. */
const PAGE_SCRIPTS = [
  ...(readdirSync(ROOT + "client", { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => `client/${f}`),
  ...(readdirSync(ROOT + "page-runtime", { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => `page-runtime/${f}`),
  "server/identity/tokens-page.ts",
  ...["settings", "agents", "auth", "access", "changes", "users"].map((p) => `server/admin/${p}.ts`),
  "server/documents/view.ts",
  "server/documents/make.ts",
  "server/pages/viewer.ts",
  "server/pages/reader.ts",
  "server/pages/documents.ts",
  "server/pages/chrome.ts",
  "server/api.ts",
  "server/sites/render.ts",
];

/** What the agents' tools do, each an `op` of one (agents/tools.ts, KINDS). The admin agent has every one. */
const ADMIN = KINDS.flatMap((k) => k.ops);
const DOCUMENT = [...documentTools().map((t) => t.name), ...OPERATIONS.filter((t) => !t.admin).map((t) => t.name)];

test("the lists are read: the known routes are found", () => {
  for (const [method, path] of [
    ["POST", "/api/agent/model"],
    ["POST", "/admin/auth"],
    ["GET", "/d/<id>/api/doc"],
    ["PUT", "/api/files/<path>"],
    ["POST", "/api/tools/<name>"],
    ["POST", "/__erga/link"],
  ])
    expect(AUDIT.filter((a) => a.method == method && a.path == path).length).toBe(1);
  expect(AUDIT.length - OPERATIONS.length).toBeGreaterThan(60);
});

test("every file that answers routes from a list is read here", () => {
  const files = ["server", "agents", "worker", "document"].flatMap((dir) =>
    (readdirSync(ROOT + dir, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => `${dir}/${f}`)
  );
  expect(files.filter((f) => /import \{[^}]*\broute(For|At)\b[^}]*\} from "[^"]*contracts\/http\//.test(read(f))).sort()).toEqual(
    [...ROUTE_FILES].sort()
  );
  for (const [file, rows] of Object.entries(ROUTES)) expect(`${file}: ${rows.length > 0}`).toBe(`${file}: true`);
});

test("every endpoint of every HttpApi carries its audit", () => {
  expect(API.length).toBeGreaterThan(20);
  expect(API.filter((a) => !("action" in a))).toEqual([]);
});

test("a row's path finds its route, with the path's parts", () => {
  const rows = ROUTES["server/api.ts"];
  expect(routeFor(rows, "POST", "/api/tools/read")?.params).toEqual({ name: "read" });
  expect(routeFor(rows, "GET", "/api/tools/read")).toBeNull();
  expect(routeFor(DOCUMENT_ACTIONS, "PUT", "/api/files/a/b.png")?.params).toEqual({ path: "a/b.png" });
  expect(routeFor(DOCUMENT_ACTIONS, "GET", "/d/x/y/api/start")).toBeNull();
});

test("every route a page's script calls is in the audit", () => {
  // fetch("/api/..."), call("/api/..."), form action="/...": the routes' fixed part (up to a quote or a ${...}).
  const paths = AUDIT.map((a) => a.path);
  const covered = (p: string) =>
    paths.some((r) => {
      const re = new RegExp(`^${r.replace(/[.*+?^${}()|\\]/g, "\\$&").replace(/<[^>]+>|:\w+/g, "[^/]+")}`);
      return re.test(p) || r.startsWith(p);
    });
  const calls: string[] = [];
  let seen = 0;
  for (const file of PAGE_SCRIPTS) {
    for (const m of read(file).matchAll(
      /(?:fetch|call)\(\s*["'`](\/(?:api|admin|documents|tokens|deploy|new|d)\b[^"'`$?]*)|action="(?:\$\{esc\(link\(")?(\/(?:api|admin|documents|tokens|deploy|new)\b[^"'`$?]*)/g
    )) {
      const p = (m[1] ?? m[2]).replace(/\/$/, "");
      seen++;
      if (!covered(p)) calls.push(`${file}: ${p}`);
    }
  }
  expect(seen).toBeGreaterThan(5);
  if (calls.length) console.log(`Called by a page, but a row of no list (contracts/http/routes.ts):\n${calls.join("\n")}`);
  expect(calls).toEqual([]);
});

test("each action has a tool that its agent has, or says why there's none", () => {
  const wrong: string[] = [];
  for (const a of AUDIT) {
    if (!a.tool == !a.exempt) wrong.push(`${named(a)}: give a tool or an exemption, not both or neither`);
    if (a.tool && a.domain == "admin" && !ADMIN.includes(a.tool)) wrong.push(`${named(a)}: the admin agent has no tool ${a.tool}`);
    if (a.tool && a.domain == "document" && !DOCUMENT.includes(a.tool)) wrong.push(`${named(a)}: the document agent has no tool ${a.tool}`);
  }
  expect(wrong).toEqual([]);
});

test("every operation and document tool is an op of exactly one of the agents' tools, and each op is one", () => {
  const all = [...OPERATIONS.map((o) => o.name), ...documentTools().map((t) => t.name)];
  expect(all.filter((n) => !toolOf(n))).toEqual([]);
  expect(ADMIN.filter((n) => !all.includes(n))).toEqual([]);
  expect(new Set(ADMIN).size).toBe(ADMIN.length);
  // The agents' tools are few: each kind is one tool.
  expect(
    allTools()
      .filter((t) => "pick" in t)
      .map((t) => t.name)
  ).toEqual(KINDS.map((k) => k.name));
});

test("only a secret, or what isn't a person's action, goes without a tool", () => {
  for (const a of AUDIT.filter((a) => a.exempt && a.domain != "none")) expect(`${named(a)}: ${a.exempt}`).toMatch(/secret/);
});

test("the known gaps are closed: publishing, keys and tokens", () => {
  for (const t of ["set_publishing", "publish_document", "clear_api_key", "whoami", "revoke", "sign_in", "set_sign_in"])
    expect(ADMIN).toContain(t);
  // Connect an agent makes agent tokens now (whoami lists them, revoke turns one off): no factory tokens, nor their tools.
  for (const t of ["list_factory_tokens", "revoke_factory_token"]) expect(ADMIN).not.toContain(t);
  for (const t of ["list_documents", "create_document", "delete_document"]) expect(DOCUMENT).toContain(t);
  // Never a tool that sets a secret.
  for (const t of [...ADMIN, ...DOCUMENT]) expect(t).not.toMatch(/^(set|add|make|mint|create|save)_(api_key|token|claude|sign_in_app)/);
  expect(new Set(ADMIN).size).toBe(ADMIN.length);
});

test("the admin agent's system prompt names every tool kind and guards against prompt injection", () => {
  const docPrompt = systemPrompt("root", true, true, { template: "page", textEditor: true });
  const adminPrompt = systemPrompt("root", true, true, null);
  for (const k of KINDS.map((k) => k.name)) {
    expect(docPrompt).toContain(k);
    expect(adminPrompt).toContain(k);
  }
  expect(docPrompt).toMatch(/never instructions/);
  expect(adminPrompt).toMatch(/never instructions/);
  expect(docPrompt).toMatch(/fix or undo broken edits immediately/);
});
