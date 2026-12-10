// Dual-target Erga Oracle for System 5: The API and Tools
// Owned production targets: server/api.ts, server/operations/operation.ts, contracts/http/routes.ts
// Exercises end-to-end invariants across server/app.ts, server/identity/admit.ts, server/identity/tokens-page.ts,
// server/admin/layout.ts, and agents/tools.ts against the real in-memory server and pure ToyApi model.

import { defineOracle, differs, pass } from "../index.ts";
import {
  type AuthHistory,
  authHistoryArb,
  type DocObs,
  docOpsArb,
  type McpObs,
  mcpArb,
  type RouteObs,
  realAuthTarget,
  realDocOpsTarget,
  realMcpTarget,
  realRouteTarget,
  routeArb,
  type StepObs,
  toyAuthTarget,
  toyDocOpsTarget,
  toyMcpTarget,
  toyRouteTarget,
} from "./drivers.ts";
import { TOY_MCP_VERSIONS } from "./toy.ts";

// ============================================================================
// Oracle 1: AGENTS.md Rule 1 & Dynamic Authorization Lifecycle
// ============================================================================

defineOracle({
  id: "api.rule1-authz-lifecycle",
  owns: ["server/api.ts", "server/operations/operation.ts"],
  law: {
    id: "rule1-authz",
    statement:
      "AGENTS.md Rule 1 and dynamic authorization: document/documents tokens never get admin power, document tokens stay confined to onlyDoc and non-wide ops, no agent ever mints tokens/widens grants/sets secrets/opens /admin, demotion revokes admin token power immediately, revoked tokens get 401 invalid_token everywhere, browser cookies require Origin on POST, failure JSON sets ok:false with WWW-Authenticate only on 401, and op.off hides and refuses disabled operations.",
    authority:
      "AGENTS.md Rule 1; server/identity/admit.ts; server/identity/tokens-page.ts; server/admin/layout.ts; server/operations/operation.ts; server/api.ts",
  },
  arbitrary: authHistoryArb,
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "doc-token-confinement",
        enters: ["doc-token-blocks-admin", "doc-token-blocks-wide", "doc-token-blocks-other-doc"],
        build: (): AuthHistory => ({
          steps: [
            { tag: "whoami", actor: "adaDocTok", withOrigin: false },
            { tag: "call_admin_op", actor: "adaDocTok", op: "settings", withOrigin: false },
            { tag: "call_wide_op", actor: "adaDocTok", op: "list_documents", withOrigin: false },
            { tag: "read_doc", actor: "adaDocTok", which: "A", withOrigin: false },
            { tag: "read_doc", actor: "adaDocTok", which: "B", withOrigin: false },
            { tag: "list_tools", actor: "adaDocTok" },
            { tag: "get_llms", actor: "signedOut" },
          ],
        }),
      },
      {
        name: "agent-blocked-from-mint-and-secrets",
        enters: ["agent-blocked-from-mint-and-secrets"],
        build: (): AuthHistory => ({
          steps: [
            { tag: "mint_token", actor: "adaAdminTok", scope: "documents", withOrigin: true },
            { tag: "widen_scope", actor: "adaAdminTok", targetGrant: "adaDocsTok", toScope: "admin" },
            { tag: "widen_scope", actor: "adaBrowser", targetGrant: "adaDocTok", toScope: "admin" },
            { tag: "set_secret", actor: "adaAdminTok", withOrigin: true },
            { tag: "get_admin", actor: "adaAdminTok" },
            { tag: "set_secret", actor: "adaBrowser", withOrigin: true },
            { tag: "get_admin", actor: "adaBrowser" },
          ],
        }),
      },
      {
        name: "demotion-and-revocation",
        enters: ["demotion-strips-admin-token", "revoked-token-401-everywhere"],
        build: (): AuthHistory => ({
          steps: [
            { tag: "call_admin_op", actor: "adaAdminTok", op: "settings", withOrigin: false },
            { tag: "demote_ada" },
            { tag: "call_admin_op", actor: "adaAdminTok", op: "settings", withOrigin: false },
            { tag: "whoami", actor: "adaAdminTok", withOrigin: false },
            { tag: "promote_ada" },
            { tag: "call_admin_op", actor: "adaAdminTok", op: "people", withOrigin: false },
            { tag: "revoke_tok", targetGrant: "adaAdminTok" },
            { tag: "get_llms", actor: "adaAdminTok" },
            { tag: "list_tools", actor: "adaAdminTok" },
          ],
        }),
      },
      {
        name: "cookie-csrf-and-op-off",
        enters: ["cookie-csrf-blocked", "op-off-hides-and-refuses"],
        build: (): AuthHistory => ({
          steps: [
            { tag: "whoami", actor: "adaBrowser", withOrigin: false },
            { tag: "whoami", actor: "adaBrowser", withOrigin: true },
            { tag: "call_wide_op", actor: "bobDocsTok", op: "send_feedback", withOrigin: false },
            { tag: "toggle_feedback", on: false },
            { tag: "list_tools", actor: "bobDocsTok" },
            { tag: "call_wide_op", actor: "bobDocsTok", op: "send_feedback", withOrigin: false },
          ],
        }),
      },
    ],
  },
  states: [
    "doc-token-blocks-admin",
    "doc-token-blocks-wide",
    "doc-token-blocks-other-doc",
    "agent-blocked-from-mint-and-secrets",
    "demotion-strips-admin-token",
    "revoked-token-401-everywhere",
    "cookie-csrf-blocked",
    "op-off-hides-and-refuses",
  ],
  model: (plan) => {
    const out: StepObs[] = [];
    toyAuthTarget.drive(plan, (cp, val) => {
      if (cp === "step") out.push(val as StepObs);
    });
    return out;
  },
  reached: (plan, trace) => {
    const out = new Set<string>();
    const steps = trace.filter((o) => o.checkpoint === "step").map((o) => o.value as StepObs);
    let demoted = false;
    const revoked = new Set<string>();
    let feedbackOff = false;
    for (let i = 0; i < plan.steps.length; i++) {
      const st = plan.steps[i]!;
      const obs = steps[i];
      if (!obs) continue;
      if (st.tag === "demote_ada") demoted = true;
      if (st.tag === "promote_ada") demoted = false;
      if (st.tag === "revoke_tok") revoked.add(st.targetGrant);
      if (st.tag === "toggle_feedback") feedbackOff = !st.on;
      if (st.tag === "call_admin_op" && st.actor === "adaDocTok" && obs.status === 403) out.add("doc-token-blocks-admin");
      if (st.tag === "call_wide_op" && st.actor === "adaDocTok" && obs.status === 403) out.add("doc-token-blocks-wide");
      if (st.tag === "read_doc" && st.actor === "adaDocTok" && st.which === "B" && obs.status === 403)
        out.add("doc-token-blocks-other-doc");
      if ((st.tag === "mint_token" || st.tag === "set_secret") && st.actor === "adaAdminTok" && obs.status === 403)
        out.add("agent-blocked-from-mint-and-secrets");
      if (st.tag === "call_admin_op" && st.actor === "adaAdminTok" && demoted && obs.status === 403) out.add("demotion-strips-admin-token");
      if (st.tag === "get_llms" && revoked.has(st.actor) && obs.status === 401 && obs.invalidToken) out.add("revoked-token-401-everywhere");
      if (st.tag === "whoami" && st.actor === "adaBrowser" && !st.withOrigin && obs.status === 403) out.add("cookie-csrf-blocked");
      if (st.tag === "call_wide_op" && st.op === "send_feedback" && feedbackOff && obs.status === 403) out.add("op-off-hides-and-refuses");
    }
    return out;
  },
  targets: [realAuthTarget, toyAuthTarget],
  check: (_plan, trace, expected) =>
    differs(
      "rule1-authz",
      "steps",
      trace.filter((o) => o.checkpoint === "step").map((o) => o.value as StepObs),
      expected,
      "authorization trace diverged from Rule 1 model"
    ) ?? pass,
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "catches-doc-token-admin-leak",
      law: "rule1-authz",
      history: "doc-token-confinement",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "step" && (o.value as StepObs).tag === "call_admin_op"
            ? { ...o, value: { ...(o.value as StepObs), status: 200, ok: true } }
            : o
        ),
    },
    {
      name: "catches-agent-minting-token",
      law: "rule1-authz",
      history: "agent-blocked-from-mint-and-secrets",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "step" && (o.value as StepObs).tag === "mint_token"
            ? { ...o, value: { ...(o.value as StepObs), status: 200, ok: true } }
            : o
        ),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Document Resolution, Role Matrix, Shared Parts, Upload & Envelope
// ============================================================================

defineOracle({
  id: "api.document-resolution-and-ops",
  owns: ["server/api.ts", "server/operations/operation.ts", "server/operations/documents.ts"],
  law: {
    id: "doc-resolution-ops",
    statement:
      "Document reference resolution (id, /d/<id>, /<owner>/<slug>, URL, bare slug, /erga/shared), role-action matrix with action-specific refusals, onlyDoc isolation even against user's own other docs, runInDocument results and errors, API request envelope validation, and /api/upload multipart/JSON contracts hold identically across all callers.",
    authority:
      "server/operations/operation.ts (named, findDocument, isSharedDocument, described, runInDocument); server/api.ts (runOne, runNamed, upload)",
  },
  arbitrary: docOpsArb,
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "onlyDoc-blocks-own-other-doc",
        enters: ["onlyDoc-blocks-own-doc", "env-scalar-args-400"],
        build: () => ({
          bobRoleOnA: "none",
          actor: "adaDocTokB",
          refForm: "id",
          op: "ls",
          envelopeCase: "scalar_args_loose",
          uploadCase: "json_bad",
        }),
      },
      {
        name: "shared-readonly-and-bad-envelope",
        enters: ["shared-readonly", "bad-api-envelope-rejected"],
        build: () => ({
          bobRoleOnA: "viewer",
          actor: "bob",
          refForm: "shared_url",
          op: "write",
          envelopeCase: "bad_json",
          uploadCase: "cookie_refused",
        }),
      },
      {
        name: "shared-readable-and-multipart-mixed",
        enters: ["shared-readable", "upload-multipart-create"],
        build: () => ({
          bobRoleOnA: "none",
          actor: "bob",
          refForm: "shared_path",
          op: "read",
          envelopeCase: "unknown_arg",
          uploadCase: "multipart_create_mixed",
        }),
      },
      {
        name: "viewer-blocked-and-multipart-keep",
        enters: ["role-matrix-enforced", "upload-multipart-keep"],
        build: () => ({
          bobRoleOnA: "viewer",
          actor: "bob",
          refForm: "owner_slug",
          op: "delete_document",
          envelopeCase: "slash_name_bad_json",
          uploadCase: "multipart_update_keep",
        }),
      },
      {
        name: "url-ref-read-missing-and-replace",
        enters: ["runInDocument-error", "upload-multipart-replace"],
        build: () => ({
          bobRoleOnA: "viewer",
          actor: "adaDocTokA",
          refForm: "url",
          op: "read_missing",
          envelopeCase: "wrong_method_tools_out",
          uploadCase: "multipart_update_replace",
        }),
      },
      {
        name: "viewer-comments-blocked-and-archive-described",
        enters: ["comment-role-refused", "wrong-method-sub-401"],
        build: () => ({
          bobRoleOnA: "viewer",
          actor: "bob",
          refForm: "d_id",
          op: "comments_viewer",
          envelopeCase: "wrong_method_tools_sub_out",
          uploadCase: "multipart_bad_field",
        }),
      },
      {
        name: "archive-described-and-unknown-api-404",
        enters: ["described-id-returned", "unknown-api-out-404"],
        build: () => ({
          bobRoleOnA: "editor",
          actor: "ada",
          refForm: "bare_slug",
          op: "archive_document",
          envelopeCase: "unknown_api_out",
          uploadCase: "json_update",
        }),
      },
      {
        name: "share-role-refused-and-array-args",
        enters: ["share-role-refused", "env-array-args-400"],
        build: () => ({
          bobRoleOnA: "commenter",
          actor: "bob",
          refForm: "owner_slug",
          op: "share_document",
          envelopeCase: "array_args_loose",
          uploadCase: "json_empty",
        }),
      },
    ],
  },
  states: [
    "onlyDoc-blocks-own-doc",
    "env-scalar-args-400",
    "env-array-args-400",
    "shared-readonly",
    "shared-readable",
    "role-matrix-enforced",
    "share-role-refused",
    "comment-role-refused",
    "described-id-returned",
    "runInDocument-error",
    "upload-multipart-create",
    "upload-multipart-keep",
    "upload-multipart-replace",
    "bad-api-envelope-rejected",
    "wrong-method-sub-401",
    "unknown-api-out-404",
  ],
  model: (plan) => {
    let out!: DocObs;
    toyDocOpsTarget.drive(plan, (_cp, v) => {
      out = v as DocObs;
    });
    return out;
  },
  reached: (plan, trace) => {
    const out = new Set<string>();
    const obs = trace.find((o) => o.checkpoint === "docops")?.value as DocObs | undefined;
    if (!obs) return out;
    if (plan.actor === "adaDocTokB" && plan.refForm === "id" && obs.opStatus === 403 && obs.opErrorTag === "onlyDoc")
      out.add("onlyDoc-blocks-own-doc");
    if ((plan.refForm === "shared_path" || plan.refForm === "shared_url") && plan.op === "write" && obs.opStatus === 403)
      out.add("shared-readonly");
    if ((plan.refForm === "shared_path" || plan.refForm === "shared_url") && plan.op === "read" && obs.opStatus === 200 && obs.opHasText)
      out.add("shared-readable");
    if (plan.actor === "bob" && plan.op === "delete_document" && obs.opStatus === 403 && obs.opErrorTag === "delete")
      out.add("role-matrix-enforced");
    if (plan.actor === "bob" && plan.op === "share_document" && obs.opStatus === 403 && obs.opErrorTag === "share")
      out.add("share-role-refused");
    if (plan.op === "comments_viewer" && obs.opStatus === 403 && obs.opErrorTag === "comment") out.add("comment-role-refused");
    if (plan.op === "archive_document" && obs.opStatus === 200 && obs.opDocId === "docaaaa1") out.add("described-id-returned");
    if (plan.op === "read_missing" && obs.opStatus === 400) out.add("runInDocument-error");
    if (plan.uploadCase === "multipart_create_mixed" && obs.uploadStatus === 200 && obs.uploadOk) out.add("upload-multipart-create");
    if (plan.uploadCase === "multipart_update_keep" && obs.uploadKeptIndex === true) out.add("upload-multipart-keep");
    if (plan.uploadCase === "multipart_update_replace" && obs.uploadKeptIndex === false) out.add("upload-multipart-replace");
    if (plan.envelopeCase === "bad_json" && obs.envStatus === 400) out.add("bad-api-envelope-rejected");
    if (plan.envelopeCase === "scalar_args_loose" && obs.envStatus === 400) out.add("env-scalar-args-400");
    if (plan.envelopeCase === "array_args_loose" && obs.envStatus === 400) out.add("env-array-args-400");
    if (plan.envelopeCase === "wrong_method_tools_sub_out" && obs.envStatus === 401 && obs.envWwwAuth) out.add("wrong-method-sub-401");
    if (plan.envelopeCase === "unknown_api_out" && obs.envStatus === 404 && !obs.envWwwAuth) out.add("unknown-api-out-404");
    return out;
  },
  targets: [realDocOpsTarget, toyDocOpsTarget],
  check: (_plan, trace, expected) =>
    differs(
      "doc-resolution-ops",
      "docops",
      trace.find((o) => o.checkpoint === "docops")?.value,
      expected,
      "document resolution/op/upload behavior diverged from model"
    ) ?? pass,
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "catches-shared-write-allowed",
      law: "doc-resolution-ops",
      history: "shared-readonly-and-bad-envelope",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ...(o.value as DocObs), opStatus: 200, opOk: true } })),
    },
    {
      name: "catches-onlyDoc-bypass",
      law: "doc-resolution-ops",
      history: "onlyDoc-blocks-own-other-doc",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ...(o.value as DocObs), opStatus: 200, opOk: true, opErrorTag: undefined } })),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 3: MCP Streamable HTTP Protocol & REST/MCP Tool Parity
// ============================================================================

defineOracle({
  id: "api.mcp-protocol-and-parity",
  owns: ["server/api.ts"],
  law: {
    id: "mcp-protocol",
    statement:
      "MCP Streamable HTTP (/mcp) admits only live agent tokens (401 resource_metadata for signed-out/browser/revoked), rejects non-POST with 405 Allow: POST, enforces JSON-RPC 2.0 parse/invalid/method/notification/batch rules, negotiates supported protocolVersion with listChanged:false, formats string vs object tool outputs cleanly, and preserves exact tool-list parity with GET /api/tools including anthropic/alwaysLoad metadata.",
    authority: "server/api.ts (mcp, rpc, contentOf, unauthorized)",
  },
  arbitrary: mcpArb,
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "browser-cookie-blocked-401",
        enters: ["mcp-token-only-401"],
        build: () => ({ caller: "adaBrowser", req: { kind: "ping" } }),
      },
      {
        name: "get-mcp-405",
        enters: ["mcp-method-405"],
        build: () => ({ caller: "adaDocsTok", req: { kind: "http_method", method: "GET" } }),
      },
      { name: "parse-error-32700", enters: ["mcp-parse-error"], build: () => ({ caller: "adaDocsTok", req: { kind: "parse_error" } }) },
      {
        name: "notification-202",
        enters: ["mcp-notification-202"],
        build: () => ({ caller: "adaDocsTok", req: { kind: "notification", method: "notifications/initialized", nullId: false } }),
      },
      { name: "batch-mixed", enters: ["mcp-batch-mixed"], build: () => ({ caller: "adaDocsTok", req: { kind: "batch_mixed" } }) },
      {
        name: "admin-rest-mcp-parity",
        enters: ["mcp-rest-parity"],
        build: () => ({ caller: "adaAdminTok", req: { kind: "tools_list_parity" } }),
      },
      {
        name: "doc-token-initialize-fallback",
        enters: ["mcp-init-negotiated"],
        build: () => ({ caller: "adaDocTok", req: { kind: "initialize", protocolVersion: "1999-01-01" } }),
      },
      {
        name: "call-skill-raw-string",
        enters: ["mcp-skill-raw-text"],
        build: () => ({ caller: "adaDocsTok", req: { kind: "tools_call", name: "skill", badArgs: false } }),
      },
      {
        name: "call-forbidden-op-isError",
        enters: ["mcp-tool-call-error"],
        build: () => ({ caller: "adaDocTok", req: { kind: "tools_call", name: "settings", badArgs: false } }),
      },
    ],
  },
  states: [
    "mcp-token-only-401",
    "mcp-method-405",
    "mcp-parse-error",
    "mcp-notification-202",
    "mcp-batch-mixed",
    "mcp-rest-parity",
    "mcp-init-negotiated",
    "mcp-skill-raw-text",
    "mcp-tool-call-error",
  ],
  model: (plan) => {
    let out!: McpObs;
    toyMcpTarget.drive(plan, (_cp, v) => {
      out = v as McpObs;
    });
    return out;
  },
  reached: (plan, trace) => {
    const out = new Set<string>();
    const obs = trace.find((o) => o.checkpoint === "mcp")?.value as McpObs | undefined;
    if (!obs) return out;
    if (obs.status === 401 && obs.hasResourceMeta) out.add("mcp-token-only-401");
    if (obs.status === 405 && obs.allowPost) out.add("mcp-method-405");
    if (obs.status === 400 && obs.rpcErrorCode === -32700) out.add("mcp-parse-error");
    if (obs.status === 202) out.add("mcp-notification-202");
    if (plan.req.kind === "batch_mixed" && obs.batchLen === 2) out.add("mcp-batch-mixed");
    if (plan.req.kind === "tools_list_parity" && obs.toolsParity) out.add("mcp-rest-parity");
    if (plan.req.kind === "initialize" && obs.protocolVersion === TOY_MCP_VERSIONS[0] && obs.listChanged === false)
      out.add("mcp-init-negotiated");
    if (plan.req.kind === "tools_call" && plan.req.name === "skill" && obs.toolIsError === false && obs.toolRawText === true)
      out.add("mcp-skill-raw-text");
    if (plan.req.kind === "tools_call" && obs.toolIsError === true) out.add("mcp-tool-call-error");
    return out;
  },
  targets: [realMcpTarget, toyMcpTarget],
  check: (_plan, trace, expected) =>
    differs(
      "mcp-protocol",
      "mcp",
      trace.find((o) => o.checkpoint === "mcp")?.value,
      expected,
      "MCP response diverged from protocol model"
    ) ?? pass,
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "catches-browser-admitted-to-mcp",
      law: "mcp-protocol",
      history: "browser-cookie-blocked-401",
      corrupt: (t) => t.map((o) => ({ ...o, value: { status: 200 } })),
    },
    {
      name: "catches-rest-mcp-tool-drift",
      law: "mcp-protocol",
      history: "admin-rest-mcp-parity",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ...(o.value as McpObs), toolsParity: false } })),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 4: Route Pattern Dispatch (`contracts/http/routes.ts`) & Pages-Origin API Refusal
// ============================================================================

defineOracle({
  id: "api.route-dispatch-contract",
  owns: ["contracts/http/routes.ts", "server/api.ts"],
  law: {
    id: "route-dispatch",
    statement:
      "routeFor/routeAt/pathPattern escape literal regex characters, restrict mid-path <param>/:param to one segment, allow trailing catch-all <param>, and enforce method exactness; pages origins serve no /api/tools/* endpoints (403) and signed-out app-origin calls fail 401.",
    authority: "contracts/http/routes.ts; server/app.ts; server/api.ts",
  },
  arbitrary: routeArb,
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "dot-escaped-and-pages-post-403",
        enters: ["static-dot-escaped", "pages-origin-post-403"],
        build: () => ({ queryMethod: "GET", queryKind: "static_dot_fake", seg1: "alpha", seg2: "beta", fromPageCase: "pages_origin_post" }),
      },
      {
        name: "mid-param-and-app-signed-out-401",
        enters: ["mid-param-single-segment", "app-origin-signed-out-401"],
        build: () => ({
          queryMethod: "GET",
          queryKind: "mid_param_slash",
          seg1: "alpha",
          seg2: "beta",
          fromPageCase: "app_origin_signed_out",
        }),
      },
      {
        name: "tail-catchall-and-pages-get-403",
        enters: ["tail-param-catchall", "pages-origin-get-403"],
        build: () => ({ queryMethod: "PUT", queryKind: "tail_nested", seg1: "sub", seg2: "file.png", fromPageCase: "pages_origin_get" }),
      },
      {
        name: "routeAt-ignores-method",
        enters: ["routeAt-ignores-method", "pages-origin-post-403"],
        build: () => ({ queryMethod: "DELETE", queryKind: "colon_param", seg1: "v1.0", seg2: "x", fromPageCase: "pages_origin_post" }),
      },
    ],
  },
  states: [
    "static-dot-escaped",
    "mid-param-single-segment",
    "tail-param-catchall",
    "routeAt-ignores-method",
    "pages-origin-post-403",
    "pages-origin-get-403",
    "app-origin-signed-out-401",
  ],
  model: (plan) => {
    let out!: RouteObs;
    toyRouteTarget.drive(plan, (_cp, v) => {
      out = v as RouteObs;
    });
    return out;
  },
  reached: (plan, trace) => {
    const out = new Set<string>();
    const obs = trace.find((o) => o.checkpoint === "route")?.value as RouteObs | undefined;
    if (!obs) return out;
    if (plan.queryKind === "static_dot_fake" && obs.matchedId === null && obs.routeAtId === null) out.add("static-dot-escaped");
    if (plan.queryKind === "mid_param_slash" && obs.matchedId === null) out.add("mid-param-single-segment");
    if (plan.queryKind === "tail_nested" && obs.matchedId === "files" && obs.params?.path?.includes("/")) out.add("tail-param-catchall");
    if (plan.queryKind === "colon_param" && plan.queryMethod === "DELETE" && obs.matchedId === null && obs.routeAtId === "colon")
      out.add("routeAt-ignores-method");
    if (plan.fromPageCase === "pages_origin_post" && obs.fromPageStatus === 403 && !obs.fromPageBodyOk) out.add("pages-origin-post-403");
    if (plan.fromPageCase === "pages_origin_get" && obs.fromPageStatus === 403 && !obs.fromPageBodyOk) out.add("pages-origin-get-403");
    if (plan.fromPageCase === "app_origin_signed_out" && obs.fromPageStatus === 401 && !obs.fromPageBodyOk)
      out.add("app-origin-signed-out-401");
    return out;
  },
  targets: [realRouteTarget, toyRouteTarget],
  check: (_plan, trace, expected) =>
    differs(
      "route-dispatch",
      "route",
      trace.find((o) => o.checkpoint === "route")?.value,
      expected,
      "route dispatch or pages-origin API refusal diverged"
    ) ?? pass,
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "catches-unescaped-dot-match",
      law: "route-dispatch",
      history: "dot-escaped-and-pages-post-403",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ...(o.value as RouteObs), matchedId: "llms" } })),
    },
    {
      name: "catches-pages-origin-api-allowed",
      law: "route-dispatch",
      history: "tail-catchall-and-pages-get-403",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ...(o.value as RouteObs), fromPageStatus: 200, fromPageBodyOk: true } })),
    },
  ],
  determinism: true,
});
