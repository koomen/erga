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
  realAuthTarget,
  realDocOpsTarget,
  type StepObs,
  toyAuthTarget,
  toyDocOpsTarget,
} from "./drivers.ts";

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

// ============================================================================
// Oracle 4: Route Pattern Dispatch (`contracts/http/routes.ts`) & Pages-Origin API Refusal
// ============================================================================
