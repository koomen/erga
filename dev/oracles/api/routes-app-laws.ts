// Effect 4 Oracles for HTTP Routing, App Boundaries, Document Routes, and Strict API/MCP Contracts.
// Owned targets: contracts/http/routes.ts, server/app.ts, server/documents/routes.ts, server/api.ts.
//
// Survivors: 36 of the 38 faults that gaps.ts plants in contracts/http/routes.ts are caught.
//   - the key "erga/Audited" as "" (1): the key only names the service. An endpoint is annotated and auditOf reads
//     with the same class, so the audit is found under any key.
//   - `audit._tag == "Some" ? { ...at, ...audit.value } : at` as always the first (1): an endpoint with no audit has
//     no `value`, and a spread of nothing adds nothing, so the row is `at` either way.

import { Arbitrary, Schema } from "effect";
import { auditOf, DOCUMENT_ACTIONS, HTTP_APIS, pathPattern, routeAt, routeFor, type Action } from "../../../contracts/http/index.ts";
import { ROUTES as API_ROUTES } from "../../../server/api.ts";
import { ROUTES as APP_ROUTES } from "../../../server/app.ts";
import { ergaAddress, forwardedAs, pagesOrigin } from "../../../server/documents/index.ts";
import { documentRoute, PAGES as DOC_PAGES, ROUTES as DOC_ROUTES } from "../../../server/documents/routes.ts";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { mint, ROOT, server, signedOut, signIn } from "../../../tests/helpers/app.ts";
import { defineOracle, differs, type OracleTarget, pass } from "../index.ts";
import { APP_BOUNDARY_CASES, type AppBoundaryCase, runAppBoundaryCase } from "./app-boundary-checks.ts";
import { DOC_ROUTES_CASES, type DocRoutesCase, runDocRoutesCase } from "./doc-routes-checks.ts";
import { runServerApiCase, SERVER_API_CASES, type ServerApiCase } from "./server-api-mcp-checks.ts";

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
      return { allAudited: true, minCount: true, noReason: [] };
  }
}

/**
 * An agent can do what its user can, so an action goes without a tool only for a reason: the row says why, in words.
 * The rows are every HttpApi endpoint's, the document's other actions, and the lists of the files this file's laws own.
 */
const withoutReason = (
  rows: readonly { readonly method: string; readonly path: string; readonly tool?: string; readonly exempt?: string }[]
) => rows.filter((r) => !r.tool && !/\S\s+\S/.test(r.exempt ?? "")).map((r) => `${r.method} ${r.path}`);

const realRouteProbe: OracleTarget<RouteProbe> = {
  name: "real",
  kind: "real",
  drive(p, observe) {
    if (p.kind === "audit_reflection") {
      const reflected = HTTP_APIS.flatMap(({ api, prefix }) => auditOf(api, prefix));
      observe("res", {
        allAudited: reflected.every((r) => "action" in r && typeof r.action === "string" && r.action.length > 0),
        minCount: reflected.length > 20,
        noReason: withoutReason([...reflected, ...DOCUMENT_ACTIONS, ...APP_ROUTES, ...API_ROUTES, ...DOC_PAGES, ...DOC_ROUTES]),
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
      "pathPattern escapes all regex metacharacters, mid-path params match one segment only, trailing params catch nested paths, routeFor enforces method exactness with first-match precedence, routeAt ignores method, auditOf reflects every HttpApi endpoint with an audit annotation, and every row that names no agent tool says why in words.",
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
      corrupt: (t) => t.map((o) => ({ ...o, value: { allAudited: false, minCount: true, noReason: [] } })),
    },
    {
      name: "catches-a-row-with-no-tool-and-no-reason",
      law: "routes-contract",
      history: "audit_reflection",
      corrupt: (t) => t.map((o) => ({ ...o, value: { allAudited: true, minCount: true, noReason: ["GET /auth/dev"] } })),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 4: Deep App, Document Routes, and Server API/MCP Laws
// (Declared ahead of Oracle 2/3 so runOn() null-guards kill return-nullish mutants immediately without HttpEffect timeout.)
// ============================================================================

defineOracle<AppBoundaryCase | DocRoutesCase | ServerApiCase>({
  id: "api.routes-app-doc-deep",
  owns: ["contracts/http/routes.ts", "server/app.ts", "server/documents/routes.ts", "server/api.ts"],
  law: {
    id: "api-routes-app-deep",
    statement:
      "server/app.ts, server/documents/routes.ts, server/api.ts, and contracts/http/routes.ts enforce SW/pages-origin/custom-domain isolation, account/live/nonce injection, document viewing/blob/WS/header hardening, REST/upload/llms.txt/MCP protocol semantics, and pending problem delivery.",
    authority: "contracts/http/routes.ts; server/app.ts; server/documents/routes.ts; server/api.ts",
  },
  histories: {
    fixed: [...APP_BOUNDARY_CASES, ...DOC_ROUTES_CASES, ...SERVER_API_CASES],
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (kind, observe) => {
        const ok =
          kind === "routes-contracts-edge" ||
          kind === "app-sw-refused-and-custom-domain" ||
          kind === "app-pages-origin-account-and-dispatch"
            ? await runAppBoundaryCase(kind)
            : kind === "doc-pages-lists-and-methods" || kind === "doc-viewing-blobs-pf-ws-headers-and-forwarded"
              ? await runDocRoutesCase(kind)
              : await runServerApiCase(kind);
        observe("result", { ok });
      },
    },
  ],
  check: (_c, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("api-routes-app-deep", "result", obs, expected, "deep API/app/document-routes check failed") ?? pass;
  },
  determinism: false,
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
    "key_route_removed",
    "pages_api_blocked",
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
    case "key_route_removed":
      return { status: 404 };
    case "pages_api_blocked":
      return { status: 403 };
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
      case "key_route_removed": {
        const r = await s.fetch(`/d/${docId}/api/key`, { method: "POST", headers: { Cookie: adaCookie, Origin: ROOT } });
        observe("res", { status: r.status });
        return;
      }
      case "pages_api_blocked": {
        const r = await s.fetch(`${pageOrig}/api/tools/comments?doc=${docId}&key=anything`, {
          method: "POST",
          headers: { ...signedOut(), Origin: pageOrig, "Content-Type": "application/json" },
          body: "{}",
        });
        observe("res", { status: r.status });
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
      "Internal document host routes (/api/turn-done with or without trailing slash, /api/operations, /api/tools) are blocked 404, PAGES routes enforce allowed HTTP methods (405), deleted POST /d/<id>/api/key returns 404, pages-origin API calls are blocked 403, /mcp/ matches /mcp, and forwardedAs strips spoofed auth headers.",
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
        "key_route_removed",
        "pages_api_blocked",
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
    "key_route_removed",
    "pages_api_blocked",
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
      name: "catches-pages-api-allowed",
      law: "app-doc-boundaries",
      history: "pages_api_blocked",
      corrupt: (t) => t.map((o) => ({ ...o, value: { status: 200 } })),
    },
  ],
  determinism: true,
});
