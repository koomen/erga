// Effect 4 Oracles for HTTP Routing, App Boundaries, Document Routes, and Strict API/MCP Contracts.
// Owned targets: contracts/http/routes.ts, server/app.ts, server/documents/routes.ts, server/api.ts.

import { Arbitrary, Schema } from "effect";
import { auditOf, HTTP_APIS, pathPattern, routeAt, routeFor, type Action } from "../../../contracts/http/index.ts";
import { ergaAddress, forwardedAs, pagesOrigin } from "../../../server/documents/index.ts";
import { documentRoute } from "../../../server/documents/routes.ts";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { mint, ROOT, server, signedOut, signIn } from "../../../tests/helpers/app.ts";
import { defineOracle, differs, type OracleTarget, pass, violation } from "../index.ts";
import { disposeServer } from "./fixtures.ts";

// ============================================================================
// Oracle 1: Pure Route Pattern Matching & HttpApi Audit Reflection
// ============================================================================

const RouteProbeSchema = Schema.Struct({
  kind: Schema.Literals([
    "regex_meta_exact",
    "regex_meta_fake",
    "mid_param_one",
    "mid_param_slash",
    "tail_catchall_nested",
    "colon_param_method_mismatch",
    "first_match_wins",
    "audit_reflection",
  ]),
  segA: Schema.Literals(["alpha", "doc12345", "v1.2"]),
  segB: Schema.Literals(["sub", "file.png", "index.html"]),
});
type RouteProbe = typeof RouteProbeSchema.Type;

const SAMPLE_ROWS: readonly (Action & { readonly id: string })[] = [
  { id: "meta", method: "GET", path: "/a.b+c/v[1]", action: "meta", domain: "none", exempt: "test" },
  { id: "mid", method: "POST", path: "/d/<id>/api/key", action: "mid", domain: "none", exempt: "test" },
  { id: "tail", method: "PUT", path: "/api/files/<path>", action: "tail", domain: "none", exempt: "test" },
  { id: "colon", method: "GET", path: "/items/:slug/info", action: "colon", domain: "none", exempt: "test" },
  { id: "first", method: "POST", path: "/api/tools/read", action: "first", domain: "none", exempt: "test" },
  { id: "second", method: "POST", path: "/api/tools/<name>", action: "second", domain: "none", exempt: "test" },
];

function modelRouteProbe(p: RouteProbe) {
  switch (p.kind) {
    case "regex_meta_exact":
      return { forId: "meta", atId: "meta", params: {} };
    case "regex_meta_fake":
      return { forId: null, atId: null, params: null };
    case "mid_param_one":
      return { forId: "mid", atId: "mid", params: { id: p.segA } };
    case "mid_param_slash":
      return { forId: null, atId: null, params: null };
    case "tail_catchall_nested":
      return { forId: "tail", atId: "tail", params: { path: `${p.segA}/${p.segB}` } };
    case "colon_param_method_mismatch":
      return { forId: null, atId: "colon", params: null };
    case "first_match_wins":
      return { forId: "first", atId: "first", params: {} };
    case "audit_reflection":
      return { allAudited: true, minCount: true };
  }
}

const realRouteProbe: OracleTarget<RouteProbe> = {
  name: "real",
  kind: "real",
  drive(p, observe) {
    if (p.kind === "audit_reflection") {
      const reflected = HTTP_APIS.flatMap(({ api, prefix }) => auditOf(api, prefix));
      observe("res", {
        allAudited: reflected.every((r) => "action" in r && typeof r.action === "string" && r.action.length > 0),
        minCount: reflected.length > 20,
      });
      return;
    }
    const query =
      p.kind === "regex_meta_exact"
        ? { m: "GET", path: "/a.b+c/v[1]" }
        : p.kind === "regex_meta_fake"
          ? { m: "GET", path: "/axbbbc/v1" }
          : p.kind === "mid_param_one"
            ? { m: "POST", path: `/d/${p.segA}/api/key` }
            : p.kind === "mid_param_slash"
              ? { m: "POST", path: `/d/${p.segA}/${p.segB}/api/key` }
              : p.kind === "tail_catchall_nested"
                ? { m: "PUT", path: `/api/files/${p.segA}/${p.segB}` }
                : p.kind === "colon_param_method_mismatch"
                  ? { m: "DELETE", path: `/items/${p.segA}/info` }
                  : { m: "POST", path: "/api/tools/read" };
    // Verify pathPattern itself compiles cleanly without throwing
    for (const r of SAMPLE_ROWS) pathPattern(r.path);
    const rf = routeFor(SAMPLE_ROWS, query.m, query.path);
    const ra = routeAt(SAMPLE_ROWS, query.path);
    observe("res", { forId: rf?.route.id ?? null, atId: ra?.id ?? null, params: rf?.params ?? null });
  },
};

defineOracle({
  id: "api.routes-and-audit-reflection",
  owns: ["contracts/http/routes.ts"],
  law: {
    id: "routes-contract",
    statement:
      "pathPattern escapes all regex metacharacters, mid-path params match one segment only, trailing params catch nested paths, routeFor enforces method exactness with first-match precedence, routeAt ignores method, and auditOf reflects every HttpApi endpoint with an audit annotation.",
    authority: "contracts/http/routes.ts",
  },
  arbitrary: Arbitrary.schema(RouteProbeSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: (
      [
        "regex_meta_exact",
        "regex_meta_fake",
        "mid_param_one",
        "mid_param_slash",
        "tail_catchall_nested",
        "colon_param_method_mismatch",
        "first_match_wins",
        "audit_reflection",
      ] as const
    ).map((kind) => ({
      name: kind,
      enters: [kind],
      build: () => ({ kind, segA: "alpha" as const, segB: "file.png" as const }),
    })),
  },
  states: [
    "regex_meta_exact",
    "regex_meta_fake",
    "mid_param_one",
    "mid_param_slash",
    "tail_catchall_nested",
    "colon_param_method_mismatch",
    "first_match_wins",
    "audit_reflection",
  ],
  model: modelRouteProbe,
  reached: (p) => new Set([p.kind]),
  targets: [realRouteProbe],
  check: (_p, trace, expected) => differs("routes-contract", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-regex-meta-unescaped",
      law: "routes-contract",
      history: "regex_meta_fake",
      corrupt: (t) => t.map((o) => ({ ...o, value: { forId: "meta", atId: "meta", params: {} } })),
    },
    {
      name: "catches-unaudited-endpoint",
      law: "routes-contract",
      history: "audit_reflection",
      corrupt: (t) => t.map((o) => ({ ...o, value: { allAudited: false, minCount: true } })),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: App & Document Routes Security Boundaries
// ============================================================================

const BoundaryCaseSchema = Schema.Struct({
  kind: Schema.Literals([
    "turn_done_exact",
    "turn_done_slash",
    "internal_ops_blocked",
    "pages_delete_documents",
    "pages_post_documents",
    "pages_get_documents",
    "pages_delete_new",
    "pages_post_new_same_origin",
    "key_missing_origin",
    "key_foreign_origin",
    "key_agent_token",
    "key_valid_origin",
    "pages_keyed_op_no_doc_no_fallthrough",
    "pages_keyed_op_bad_doc_no_fallthrough",
    "pages_sw_script_blocked",
    "mcp_trailing_slash",
    "erga_address_and_doc_route",
    "forwarded_sanitizes_headers",
  ]),
});
type BoundaryCase = typeof BoundaryCaseSchema.Type;

let cachedBoundaryServer: Promise<{
  s: ReturnType<typeof server>;
  adaCookie: string;
  bobCookie: string;
  adaTok: string;
  docId: string;
  pageOrig: string;
}> | null = null;

function getBoundaryFixture() {
  return (cachedBoundaryServer ??= (async () => {
    const s = server();
    await s.dir.config.set({ login: "tester", admin: true }, "parent_fetch_frames", false);
    const [ada, bob] = await Promise.all([signIn(s, "ada"), signIn(s, "bob")]);
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.signedIn("bob", "Bob", { create: true });
    const doc = (await s.dir.add({ id: "doc11111", owner: "ada", title: "Notes", slug: "notes", created: 1000 })).doc;
    await s.platform.docs.create(doc, { "index.html": "<h1>Notes</h1>" }, "index.html", { expires: null });
    const adaTok = (await mint(s, ada.cookie, { label: "t", scope: "documents" })).token;
    const pageOrig = pagesOrigin(doc.owner, doc.id, new URL(ROOT), s.platform);
    return { s, adaCookie: ada.cookie, bobCookie: bob.cookie, adaTok, docId: doc.id, pageOrig };
  })());
}

function modelBoundary(c: BoundaryCase) {
  switch (c.kind) {
    case "turn_done_exact":
    case "turn_done_slash":
    case "internal_ops_blocked":
      return { status: 404, okFalse: true };
    case "pages_delete_documents":
    case "pages_post_documents":
      return { status: 405, allowGet: true };
    case "pages_get_documents":
      return { status: 200 };
    case "pages_delete_new":
      return { status: 405, allowPost: true };
    case "pages_post_new_same_origin":
      return { status: 302 };
    case "key_missing_origin":
    case "key_foreign_origin":
    case "key_agent_token":
      return { status: 403 };
    case "key_valid_origin":
      return { status: 200, hasKey: true };
    case "pages_keyed_op_no_doc_no_fallthrough":
    case "pages_keyed_op_bad_doc_no_fallthrough":
      return { status: 401, okFalse: true };
    case "pages_sw_script_blocked":
      return { status: 403 };
    case "mcp_trailing_slash":
      return { status: 200, isJsonRpc: true };
    case "erga_address_and_doc_route":
      return { namedDocs: true, namedDoc: false, takenExisting: true, takenMissing: false, resolvedId: "doc11111", badOwnerNull: true };
    case "forwarded_sanitizes_headers":
      return { authStripped: true, whoReplaced: true, nonAsciiEscaped: true };
  }
}

const realBoundaryTarget: OracleTarget<BoundaryCase> = {
  name: "real",
  kind: "real",
  async drive(c, observe) {
    const { s, adaCookie, adaTok, docId, pageOrig } = await getBoundaryFixture();
    switch (c.kind) {
      case "turn_done_exact":
      case "turn_done_slash":
      case "internal_ops_blocked": {
        const path =
          c.kind === "turn_done_exact"
            ? `/d/${docId}/api/turn-done`
            : c.kind === "turn_done_slash"
              ? `/d/${docId}/api/turn-done/`
              : `/d/${docId}/api/operations/read`;
        const r = await s.fetch(path, { method: "POST", headers: { Cookie: adaCookie }, body: "{}" });
        const b = (await r.json().catch(() => ({}))) as { ok?: boolean };
        observe("res", { status: r.status, okFalse: b.ok === false });
        return;
      }
      case "pages_delete_documents":
      case "pages_post_documents": {
        const method = c.kind === "pages_delete_documents" ? "DELETE" : "POST";
        const r = await s.fetch("/documents", { method, headers: { Cookie: adaCookie, Origin: ROOT } });
        observe("res", { status: r.status, allowGet: (r.headers.get("allow") ?? "").includes("GET") });
        return;
      }
      case "pages_get_documents": {
        const r = await s.fetch("/documents", { headers: { Cookie: adaCookie } });
        observe("res", { status: r.status });
        return;
      }
      case "pages_delete_new": {
        const r = await s.fetch("/new", { method: "DELETE", headers: { Cookie: adaCookie, Origin: ROOT } });
        observe("res", { status: r.status, allowPost: (r.headers.get("allow") ?? "").includes("POST") });
        return;
      }
      case "pages_post_new_same_origin": {
        const r = await s.fetch("/new", { method: "POST", headers: { Cookie: adaCookie, Origin: ROOT } });
        observe("res", { status: r.status });
        return;
      }
      case "key_missing_origin": {
        const r = await s.fetch(`/d/${docId}/api/key`, { method: "POST", headers: { Cookie: adaCookie } });
        observe("res", { status: r.status });
        return;
      }
      case "key_foreign_origin": {
        const r = await s.fetch(`/d/${docId}/api/key`, {
          method: "POST",
          headers: { Cookie: adaCookie, Origin: "https://evil.example.org" },
        });
        observe("res", { status: r.status });
        return;
      }
      case "key_agent_token": {
        const r = await s.fetch(`/d/${docId}/api/key`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adaTok}`, Origin: ROOT },
        });
        observe("res", { status: r.status });
        return;
      }
      case "key_valid_origin": {
        const r = await s.fetch(`/d/${docId}/api/key`, { method: "POST", headers: { Cookie: adaCookie, Origin: ROOT } });
        const b = (await r.json().catch(() => ({}))) as { key?: string };
        observe("res", { status: r.status, hasKey: typeof b.key === "string" && b.key.length > 0 });
        return;
      }
      case "pages_keyed_op_no_doc_no_fallthrough":
      case "pages_keyed_op_bad_doc_no_fallthrough": {
        const q = c.kind === "pages_keyed_op_no_doc_no_fallthrough" ? "key=anything" : "doc=zzzz9999&key=anything";
        const r = await s.fetch(`${pageOrig}/api/tools/comments?${q}`, {
          method: "POST",
          headers: { ...signedOut(), Origin: pageOrig, "Content-Type": "application/json" },
          body: "{}",
        });
        const b = (await r.json().catch(() => ({}))) as { ok?: boolean };
        observe("res", { status: r.status, okFalse: b.ok === false });
        return;
      }
      case "pages_sw_script_blocked": {
        const r = await s.fetch(`${pageOrig}/sw.js`, { headers: { ...signedOut(), "Service-Worker": "script" } });
        observe("res", { status: r.status });
        return;
      }
      case "mcp_trailing_slash": {
        const r = await s.fetch("/mcp/", {
          method: "POST",
          headers: { Authorization: `Bearer ${adaTok}`, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        });
        const b = (await r.json().catch(() => null)) as { jsonrpc?: string; id?: unknown } | null;
        observe("res", { status: r.status, isJsonRpc: b?.jsonrpc === "2.0" && b?.id === 1 });
        return;
      }
      case "erga_address_and_doc_route": {
        const aDocs = ergaAddress(s.platform, "/documents");
        const aExisting = ergaAddress(s.platform, "/ada/notes");
        const aMissing = ergaAddress(s.platform, "/ada/missing-slug");
        const resolved = await documentRoute(s.platform, "ada", "notes");
        const badOwner = await documentRoute(s.platform, "NOT VALID!", "notes");
        observe("res", {
          namedDocs: aDocs.named,
          namedDoc: aExisting.named,
          takenExisting: await aExisting.taken(),
          takenMissing: await aMissing.taken(),
          resolvedId: resolved?.id ?? null,
          badOwnerNull: badOwner === null,
        });
        return;
      }
      case "forwarded_sanitizes_headers": {
        const spoof = new Request(`${ROOT}/d/${docId}/api/doc`, {
          headers: { Authorization: "Bearer secret", [DOC_HEADERS.who]: '{"login":"evil","admin":true}' },
        });
        const fwd = forwardedAs(spoof, new URL(spoof.url), "/api/doc", { login: "ada", name: "Ada — café" }, { login: "ada" });
        const personHdr = fwd.headers.get(DOC_HEADERS.person) ?? "";
        const whoHdr = fwd.headers.get(DOC_HEADERS.who) ?? "";
        observe("res", {
          authStripped: !fwd.headers.has("authorization"),
          whoReplaced: whoHdr === '{"login":"ada"}',
          nonAsciiEscaped: /^[\x20-\x7e]+$/.test(personHdr) && personHdr.includes("\\u"),
        });
        return;
      }
    }
  },
};

defineOracle({
  id: "api.app-and-doc-routes-boundaries",
  owns: ["server/app.ts", "server/documents/routes.ts", "server/api.ts"],
  law: {
    id: "app-doc-boundaries",
    statement:
      "Internal document host routes (/api/turn-done with or without trailing slash, /api/operations, /api/tools) are blocked 404, PAGES routes enforce allowed HTTP methods (405), POST /d/<id>/api/key requires same-origin Origin and non-agent session, pages-origin keyed comment calls never fall through to normal serverApi, /mcp/ matches /mcp, and forwardedAs strips spoofed auth headers.",
    authority: "server/documents/routes.ts; server/app.ts; server/api.ts",
  },
  arbitrary: Arbitrary.schema(BoundaryCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 36,
    constructed: (
      [
        "turn_done_exact",
        "turn_done_slash",
        "internal_ops_blocked",
        "pages_delete_documents",
        "pages_post_documents",
        "pages_get_documents",
        "pages_delete_new",
        "pages_post_new_same_origin",
        "key_missing_origin",
        "key_foreign_origin",
        "key_agent_token",
        "key_valid_origin",
        "pages_keyed_op_no_doc_no_fallthrough",
        "pages_keyed_op_bad_doc_no_fallthrough",
        "pages_sw_script_blocked",
        "mcp_trailing_slash",
        "erga_address_and_doc_route",
        "forwarded_sanitizes_headers",
      ] as const
    ).map((kind) => ({ name: kind, enters: [kind], build: () => ({ kind }) })),
  },
  states: [
    "turn_done_exact",
    "turn_done_slash",
    "internal_ops_blocked",
    "pages_delete_documents",
    "pages_post_documents",
    "pages_get_documents",
    "pages_delete_new",
    "pages_post_new_same_origin",
    "key_missing_origin",
    "key_foreign_origin",
    "key_agent_token",
    "key_valid_origin",
    "pages_keyed_op_no_doc_no_fallthrough",
    "pages_keyed_op_bad_doc_no_fallthrough",
    "pages_sw_script_blocked",
    "mcp_trailing_slash",
    "erga_address_and_doc_route",
    "forwarded_sanitizes_headers",
  ],
  model: modelBoundary,
  reached: (c) => new Set([c.kind]),
  targets: [realBoundaryTarget],
  check: (_c, trace, expected) => differs("app-doc-boundaries", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-turn-done-slash-bypass",
      law: "app-doc-boundaries",
      history: "turn_done_slash",
      corrupt: (t) => t.map((o) => ({ ...o, value: { status: 200, okFalse: false } })),
    },
    {
      name: "catches-key-missing-origin-allowed",
      law: "app-doc-boundaries",
      history: "key_missing_origin",
      corrupt: (t) => t.map((o) => ({ ...o, value: { status: 200 } })),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 3: Strict HTTP/MCP Edge Cases & Upload Parsing (server/api.ts)
// ============================================================================

const ApiEdgeSchema = Schema.Struct({
  kind: Schema.Literals([
    "doc_token_default_op_rest",
    "doc_token_default_op_mcp",
    "non_admin_settings_bogus_op",
    "non_admin_people_bogus_op",
    "malformed_pct_single",
    "malformed_pct_utf8",
    "empty_post_no_cl_whoami",
    "empty_post_no_cl_skill",
    "mcp_empty_batch",
    "mcp_null_id_responds",
    "mcp_object_id_nullified",
    "mcp_array_id_nullified",
    "mcp_wrong_jsonrpc_version",
    "upload_dead_template_rejected",
    "upload_uppercase_multipart_accepted",
  ]),
});
type ApiEdge = typeof ApiEdgeSchema.Type;

function modelApiEdge(c: ApiEdge) {
  switch (c.kind) {
    case "doc_token_default_op_rest":
    case "doc_token_default_op_mcp":
      return { advertisedFirstOp: "save_document", status: 200, ok: true };
    case "non_admin_settings_bogus_op":
    case "non_admin_people_bogus_op":
      return { status: 403, leakedAdminOps: false };
    case "malformed_pct_single":
    case "malformed_pct_utf8":
      return { status: 400, okFalse: true };
    case "empty_post_no_cl_whoami":
    case "empty_post_no_cl_skill":
      return { status: 200, ok: true };
    case "mcp_empty_batch":
    case "mcp_object_id_nullified":
    case "mcp_array_id_nullified":
      return { status: 200, code: -32600, id: null };
    case "mcp_wrong_jsonrpc_version":
      return { status: 200, code: -32600, id: 1 };
    case "mcp_null_id_responds":
      return { status: 200, hasBody: true, id: null };
    case "upload_dead_template_rejected":
      return { status: 400, okFalse: true };
    case "upload_uppercase_multipart_accepted":
      return { status: 200, created: true };
  }
}

const realApiEdgeTarget: OracleTarget<ApiEdge> = {
  name: "real",
  kind: "real",
  async drive(c, observe) {
    const s = server();
    try {
      const [ada, bob] = await Promise.all([signIn(s, "ada"), signIn(s, "bob")]);
      await s.dir.users.signedIn("ada", "Ada", { create: true });
      await s.dir.users.signedIn("bob", "Bob", { create: true });
      await s.dir.users.setUserRole({ login: "tester", admin: true }, "ada", "admin");
      const adaDocs = (await mint(s, ada.cookie, { label: "docs", scope: "documents" })).token;

      if (c.kind === "doc_token_default_op_rest" || c.kind === "doc_token_default_op_mcp") {
        const created = await s.fetch("/api/tools/create_document", {
          method: "POST",
          headers: { Cookie: ada.cookie, Origin: ROOT, "Content-Type": "application/json" },
          body: JSON.stringify({ scratch: true, title: "Scratch" }),
        });
        const docId = ((await created.json()) as { result: { id: string } }).result.id;
        const tok = (await mint(s, ada.cookie, { label: "doc", scope: "document", doc: docId })).token;
        const listRes = await s.fetch("/api/tools", { headers: { Authorization: `Bearer ${tok}` } });
        const listJson = (await listRes.json()) as {
          tools: { name: string; parameters?: { properties?: { op?: { enum?: string[] } } } }[];
        };
        const advertisedFirstOp = listJson.tools.find((t) => t.name === "documents")?.parameters?.properties?.op?.enum?.[0] ?? null;
        if (c.kind === "doc_token_default_op_rest") {
          const r = await s.fetch("/api/tools/documents", {
            method: "POST",
            headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
            body: JSON.stringify({ document: docId }),
          });
          const b = (await r.json().catch(() => ({}))) as { ok?: boolean };
          observe("res", { advertisedFirstOp, status: r.status, ok: r.ok && b.ok === true });
        } else {
          const r = await s.fetch("/mcp", {
            method: "POST",
            headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "documents", arguments: { document: docId } },
            }),
          });
          const b = (await r.json()) as { result?: { isError?: boolean } };
          observe("res", { advertisedFirstOp, status: b.result?.isError ? 403 : 200, ok: !b.result?.isError });
        }
        return;
      }

      if (c.kind === "non_admin_settings_bogus_op" || c.kind === "non_admin_people_bogus_op") {
        const tool = c.kind === "non_admin_settings_bogus_op" ? "settings" : "people";
        const r = await s.fetch(`/api/tools/${tool}`, {
          method: "POST",
          headers: { Cookie: bob.cookie, Origin: ROOT, "Content-Type": "application/json" },
          body: JSON.stringify({ op: "bogus_probe" }),
        });
        const b = (await r.json().catch(() => ({}))) as { error?: string };
        observe("res", { status: r.status, leakedAdminOps: /set_setting|set_user|deploy/.test(b.error ?? "") });
        return;
      }

      if (c.kind === "malformed_pct_single" || c.kind === "malformed_pct_utf8") {
        const raw = c.kind === "malformed_pct_single" ? "%" : "%E0%A4%A";
        const r = await s.fetch(`/api/tools/${raw}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adaDocs}`, "Content-Type": "application/json" },
          body: "{}",
        });
        const b = (await r.json().catch(() => ({}))) as { ok?: boolean };
        observe("res", { status: r.status, okFalse: b.ok === false });
        return;
      }

      if (c.kind === "empty_post_no_cl_whoami" || c.kind === "empty_post_no_cl_skill") {
        const tool = c.kind === "empty_post_no_cl_whoami" ? "whoami" : "skill";
        const r = await s.fetch(`/api/tools/${tool}`, { method: "POST", headers: { Authorization: `Bearer ${adaDocs}` } });
        const b = (await r.json().catch(() => ({}))) as { ok?: boolean };
        observe("res", { status: r.status, ok: r.ok && b.ok === true });
        return;
      }

      if (c.kind.startsWith("mcp_")) {
        const body =
          c.kind === "mcp_empty_batch"
            ? "[]"
            : c.kind === "mcp_null_id_responds"
              ? JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" })
              : c.kind === "mcp_object_id_nullified"
                ? JSON.stringify({ jsonrpc: "2.0", id: { bad: 1 }, method: "ping" })
                : c.kind === "mcp_array_id_nullified"
                  ? JSON.stringify({ jsonrpc: "2.0", id: [1], method: "ping" })
                  : JSON.stringify({ jsonrpc: "1.0", id: 1, method: "ping" });
        const r = await s.fetch("/mcp", {
          method: "POST",
          headers: { Authorization: `Bearer ${adaDocs}`, "Content-Type": "application/json" },
          body,
        });
        const txt = await r.text();
        const j = txt ? (JSON.parse(txt) as { id?: unknown; error?: { code?: number } }) : null;
        if (c.kind === "mcp_null_id_responds") observe("res", { status: r.status, hasBody: txt.length > 0, id: j ? j.id : "missing" });
        else observe("res", { status: r.status, code: j?.error?.code ?? null, id: j ? j.id : "missing" });
        return;
      }

      if (c.kind === "upload_dead_template_rejected") {
        const fd = new FormData();
        fd.append("template", "nonexistent_template_xyz");
        fd.append("index.html", new File(["<h1>Hi</h1>"], "index.html"));
        const r = await s.fetch("/api/upload", { method: "POST", headers: { Authorization: `Bearer ${adaDocs}` }, body: fd });
        const b = (await r.json().catch(() => ({}))) as { ok?: boolean };
        observe("res", { status: r.status, okFalse: b.ok === false });
        return;
      }

      const boundary = "----OracleBound";
      const body =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="index.html"; filename="index.html"\r\n` +
        `Content-Type: text/html\r\n\r\n` +
        `<h1>Hi</h1>\r\n` +
        `--${boundary}--\r\n`;
      const r = await s.fetch("/api/upload", {
        method: "POST",
        headers: { Authorization: `Bearer ${adaDocs}`, "Content-Type": `MULTIPART/FORM-DATA; boundary=${boundary}` },
        body,
      });
      const b = (await r.json().catch(() => ({}))) as { ok?: boolean; created?: boolean };
      observe("res", { status: r.status, created: b.ok === true && b.created === true });
    } finally {
      await disposeServer(s);
    }
  },
};

defineOracle({
  id: "api.http-mcp-strict-boundaries",
  owns: ["server/api.ts", "server/app.ts"],
  law: {
    id: "http-mcp-strict",
    statement:
      "Document-scoped token default op runs first offered op (save_document); non-admin admin-kind calls fail 403 before op lookup; malformed percent-encoding fails 400 JSON; empty POST without Content-Length succeeds 200; MCP enforces JSON-RPC 2.0 (empty batch -32600, id:null response, invalid id -> null, jsonrpc:'2.0'); /api/upload rejects dead template field and parses Content-Type case-insensitively.",
    authority: "server/api.ts; JSON-RPC 2.0 §§4-6; RFC 9110 §8.3.1",
  },
  arbitrary: Arbitrary.schema(ApiEdgeSchema),
  histories: {
    fixedSeeds: [0],
    runs: 30,
    constructed: (
      [
        "doc_token_default_op_rest",
        "doc_token_default_op_mcp",
        "non_admin_settings_bogus_op",
        "non_admin_people_bogus_op",
        "malformed_pct_single",
        "malformed_pct_utf8",
        "empty_post_no_cl_whoami",
        "empty_post_no_cl_skill",
        "mcp_empty_batch",
        "mcp_null_id_responds",
        "mcp_object_id_nullified",
        "mcp_array_id_nullified",
        "mcp_wrong_jsonrpc_version",
        "upload_dead_template_rejected",
        "upload_uppercase_multipart_accepted",
      ] as const
    ).map((kind) => ({ name: kind, enters: [kind], build: () => ({ kind }) })),
  },
  states: [
    "doc_token_default_op_rest",
    "doc_token_default_op_mcp",
    "non_admin_settings_bogus_op",
    "non_admin_people_bogus_op",
    "malformed_pct_single",
    "malformed_pct_utf8",
    "empty_post_no_cl_whoami",
    "empty_post_no_cl_skill",
    "mcp_empty_batch",
    "mcp_null_id_responds",
    "mcp_object_id_nullified",
    "mcp_array_id_nullified",
    "mcp_wrong_jsonrpc_version",
    "upload_dead_template_rejected",
    "upload_uppercase_multipart_accepted",
  ],
  model: modelApiEdge,
  reached: (c) => new Set([c.kind]),
  targets: [realApiEdgeTarget],
  check: (_c, trace, expected) => {
    const obs = trace[0]?.value;
    if (obs === undefined) return violation("http-mcp-strict", "res", "missing observation");
    return differs("http-mcp-strict", "res", obs, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-empty-batch-202",
      law: "http-mcp-strict",
      history: "mcp_empty_batch",
      corrupt: (t) => t.map((o) => ({ ...o, value: { status: 202, code: null, id: null } })),
    },
    {
      name: "catches-non-admin-400-leak",
      law: "http-mcp-strict",
      history: "non_admin_settings_bogus_op",
      corrupt: (t) => t.map((o) => ({ ...o, value: { status: 400, leakedAdminOps: true } })),
    },
  ],
  determinism: false,
});
