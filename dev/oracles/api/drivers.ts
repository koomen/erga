// Dual-target drivers (real in-memory server + pure ToyApi) and Schema arbitraries for dev/oracles/api/.

import { Arbitrary, Schema } from "effect";
import { pathPattern, routeAt, routeFor } from "../../../contracts/http/routes.ts";
import { ROOT, signedOut } from "../../../tests/helpers/app.ts";
import type { OracleTarget } from "../index.ts";
import {
  classifyRoleError,
  disposeServer,
  getAuthFixture,
  getDocOpsFixture,
  getMcpFixture,
  getRouteFixture,
  projectToolList,
  resetAuthFixture,
  setupBaseToy,
} from "./fixtures.ts";
import { compileRoutePattern, matchRoute, matchRouteAt, TOY_ORIGIN, type ToyDocRole, type ToyPrincipal, type ToyScope } from "./toy.ts";

// ---------------------------------------------------------------- Oracle 1: Authz Lifecycle

const CallerActor = Schema.Literals(["signedOut", "adaBrowser", "bobBrowser", "adaDocTok", "adaDocsTok", "adaAdminTok", "bobDocsTok"]);
type CallerActor = typeof CallerActor.Type;

const AuthStep = Schema.Union([
  Schema.Struct({ tag: Schema.Literal("list_tools"), actor: CallerActor }),
  Schema.Struct({ tag: Schema.Literal("whoami"), actor: CallerActor, withOrigin: Schema.Boolean }),
  Schema.Struct({
    tag: Schema.Literal("call_admin_op"),
    actor: CallerActor,
    op: Schema.Literals(["settings", "people", "set_publishing"]),
    withOrigin: Schema.Boolean,
  }),
  Schema.Struct({
    tag: Schema.Literal("call_wide_op"),
    actor: CallerActor,
    op: Schema.Literals(["list_documents", "list_all", "send_feedback"]),
    withOrigin: Schema.Boolean,
  }),
  Schema.Struct({ tag: Schema.Literal("read_doc"), actor: CallerActor, which: Schema.Literals(["A", "B"]), withOrigin: Schema.Boolean }),
  Schema.Struct({
    tag: Schema.Literal("mint_token"),
    actor: CallerActor,
    scope: Schema.Literals(["document", "documents", "admin"]),
    withOrigin: Schema.Boolean,
  }),
  Schema.Struct({
    tag: Schema.Literal("widen_scope"),
    actor: CallerActor,
    targetGrant: Schema.Literals(["adaDocTok", "adaDocsTok"]),
    toScope: Schema.Literals(["documents", "admin"]),
  }),
  Schema.Struct({ tag: Schema.Literal("set_secret"), actor: CallerActor, withOrigin: Schema.Boolean }),
  Schema.Struct({ tag: Schema.Literal("get_admin"), actor: CallerActor }),
  Schema.Struct({ tag: Schema.Literal("get_llms"), actor: CallerActor }),
  Schema.Struct({ tag: Schema.Literal("demote_ada") }),
  Schema.Struct({ tag: Schema.Literal("promote_ada") }),
  Schema.Struct({ tag: Schema.Literal("revoke_tok"), targetGrant: Schema.Literals(["adaDocTok", "adaDocsTok", "adaAdminTok"]) }),
  Schema.Struct({ tag: Schema.Literal("toggle_feedback"), on: Schema.Boolean }),
]);

export const AuthHistorySchema = Schema.Struct({ steps: Schema.Array(AuthStep).check(Schema.isMinLength(1), Schema.isMaxLength(8)) });
export type AuthHistory = typeof AuthHistorySchema.Type;
export const authHistoryArb = Arbitrary.schema(AuthHistorySchema);

export type StepObs = {
  readonly idx: number;
  readonly tag: string;
  readonly status: number;
  readonly ok: boolean;
  readonly bodyOk?: boolean;
  readonly wwwAuth?: boolean;
  readonly invalidToken?: boolean;
  readonly adminPower?: boolean;
  readonly hasTokensList?: boolean;
  readonly hasHttpApi?: boolean;
  readonly tools?: { name: string; ops: string[] }[];
};

const principalForToy = (actor: CallerActor, grants: Record<string, string>): ToyPrincipal =>
  actor === "signedOut"
    ? { kind: "signedOut" }
    : actor === "adaBrowser"
      ? { kind: "browser", login: "ada" }
      : actor === "bobBrowser"
        ? { kind: "browser", login: "bob" }
        : { kind: "token", grantId: grants[actor]! };

export const realAuthTarget: OracleTarget<AuthHistory> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const f = await getAuthFixture();
    await resetAuthFixture(f);
    const { s, adaCookie, bobCookie, docA, docB, tokens } = f;
    if (plan.steps.some((st) => st.tag === "read_doc" && st.which === "A"))
      await s.platform.docs.create(docA, { "index.html": "<h1>Alpha</h1><p>hello</p>" }, "index.html", { expires: null });
    if (plan.steps.some((st) => st.tag === "read_doc" && st.which === "B"))
      await s.platform.docs.create(docB, { "index.html": "<h1>Beta</h1><p>world</p>" }, "index.html", { expires: null });
    try {
      const hdrs = (actor: CallerActor, withOrigin: boolean): Record<string, string> => ({
        ...(actor === "signedOut"
          ? signedOut()
          : actor === "adaBrowser"
            ? { Cookie: adaCookie }
            : actor === "bobBrowser"
              ? { Cookie: bobCookie }
              : { Authorization: `Bearer ${tokens[actor]!.token}` }),
        ...(withOrigin ? { Origin: ROOT } : {}),
      });
      const inv = (r: Response) =>
        (r.headers.get("www-authenticate") ?? "").includes('error="invalid_token"') ? { invalidToken: true as const } : {};
      const postTool = async (i: number, tag: string, actor: CallerActor, withOrigin: boolean, tool: string, payload: unknown) => {
        const r = await s.fetch(`/api/tools/${tool}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...hdrs(actor, withOrigin) },
          body: JSON.stringify(payload),
        });
        const body = (await r.json().catch(() => ({}))) as { ok?: boolean; result?: { adminPower?: boolean; tokens?: unknown[] } };
        observe("step", {
          idx: i,
          tag,
          status: r.status,
          ok: r.ok && body.ok === true,
          bodyOk: body.ok,
          wwwAuth: r.headers.has("www-authenticate"),
          ...inv(r),
          ...(tag === "whoami" && body.result
            ? { adminPower: Boolean(body.result.adminPower), hasTokensList: Array.isArray(body.result.tokens) }
            : {}),
        });
      };

      for (let i = 0; i < plan.steps.length; i++) {
        const st = plan.steps[i]!;
        if (st.tag === "demote_ada") {
          await s.dir.users.setUserRole({ login: "tester", admin: true }, "ada", "write");
          observe("step", { idx: i, tag: st.tag, status: 200, ok: true });
        } else if (st.tag === "promote_ada") {
          await s.dir.users.setUserRole({ login: "tester", admin: true }, "ada", "admin");
          observe("step", { idx: i, tag: st.tag, status: 200, ok: true });
        } else if (st.tag === "revoke_tok") {
          const ok = await s.platform.grants.revoke("ada", tokens[st.targetGrant]!.id);
          observe("step", { idx: i, tag: st.tag, status: ok ? 200 : 404, ok });
        } else if (st.tag === "toggle_feedback") {
          await s.dir.config.set({ login: "tester", admin: true }, "feedback", st.on);
          observe("step", { idx: i, tag: st.tag, status: 200, ok: true });
        } else if (st.tag === "list_tools") {
          const r = await s.fetch("/api/tools", { headers: hdrs(st.actor, false) });
          const b = (await r.json().catch(() => ({}))) as {
            ok?: boolean;
            tools?: { name: string; parameters?: { properties?: { op?: { enum?: string[] } } } }[];
          };
          observe("step", {
            idx: i,
            tag: st.tag,
            status: r.status,
            ok: r.ok && b.ok === true,
            bodyOk: b.ok,
            wwwAuth: r.headers.has("www-authenticate"),
            ...inv(r),
            ...(b.tools ? { tools: projectToolList(b.tools) } : {}),
          });
        } else if (st.tag === "whoami") await postTool(i, st.tag, st.actor, st.withOrigin, "whoami", {});
        else if (st.tag === "call_admin_op")
          await postTool(i, st.tag, st.actor, st.withOrigin, st.op, st.op === "set_publishing" ? { document: docA.id, domain: "" } : {});
        else if (st.tag === "call_wide_op")
          await postTool(
            i,
            st.tag,
            st.actor,
            st.withOrigin,
            st.op === "list_all" ? "list_documents" : st.op,
            st.op === "list_all" ? { all: true } : st.op === "send_feedback" ? { text: "great editor" } : {}
          );
        else if (st.tag === "read_doc")
          await postTool(i, st.tag, st.actor, st.withOrigin, "ls", { document: st.which === "A" ? docA.id : docB.id });
        else if (st.tag === "mint_token") {
          const r = await s.fetch("/tokens/new", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...hdrs(st.actor, st.withOrigin) },
            body: JSON.stringify({ label: "probe", scope: st.scope, ...(st.scope === "document" ? { doc: docA.id } : {}) }),
          });
          observe("step", {
            idx: i,
            tag: st.tag,
            status: r.status,
            ok: r.status === 200 && Boolean(r.headers.get("x-erga-token")),
            ...inv(r),
          });
        } else if (st.tag === "widen_scope") {
          const r = await s.fetch("/tokens/scope", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...hdrs(st.actor, true) },
            body: JSON.stringify({ id: tokens[st.targetGrant]!.id, scope: st.toScope }),
          });
          observe("step", { idx: i, tag: st.tag, status: r.status, ok: r.status === 200, ...inv(r) });
        } else if (st.tag === "set_secret") {
          const r = await s.fetch("/admin/credentials", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded", ...hdrs(st.actor, st.withOrigin) },
            body: new URLSearchParams({ name: "anthropic", value: "sk-ant-api03-example-secret-key-1234" }).toString(),
          });
          observe("step", { idx: i, tag: st.tag, status: r.status, ok: r.status === 200, ...inv(r) });
        } else if (st.tag === "get_admin") {
          const r = await s.fetch("/admin", { headers: hdrs(st.actor, false) });
          observe("step", { idx: i, tag: st.tag, status: r.status, ok: r.status === 200, ...inv(r) });
        } else if (st.tag === "get_llms") {
          const r = await s.fetch("/llms.txt", { headers: hdrs(st.actor, false) });
          const txt = await r.text();
          observe("step", {
            idx: i,
            tag: st.tag,
            status: r.status,
            ok: r.status === 200,
            ...(r.status === 200 ? { hasHttpApi: txt.includes("/api/tools") } : {}),
            ...inv(r),
          });
        }
      }
    } finally {
      await disposeServer(s);
    }
  },
};

export const toyAuthTarget: OracleTarget<AuthHistory> = {
  name: "toy",
  kind: "toy",
  drive(plan, observe) {
    const toy = setupBaseToy();
    const grants: Record<string, string> = {
      adaDocTok: toy.mintGrant({ kind: "browser", login: "ada" }, "document", "docaaaa1").grant!.id,
      adaDocsTok: toy.mintGrant({ kind: "browser", login: "ada" }, "documents").grant!.id,
      adaAdminTok: toy.mintGrant({ kind: "browser", login: "ada" }, "admin").grant!.id,
      bobDocsTok: toy.mintGrant({ kind: "browser", login: "bob" }, "documents").grant!.id,
    };
    const postTool = (i: number, tag: string, p: ToyPrincipal, withOrigin: boolean, tool: string, payload: unknown) => {
      const r = toy.httpApi({
        principal: p,
        method: "POST",
        path: `/api/tools/${tool}`,
        origin: withOrigin ? TOY_ORIGIN : null,
        rawBody: JSON.stringify(payload),
      });
      const b = r.body as { adminPower?: boolean; wide?: boolean } | undefined;
      observe("step", {
        idx: i,
        tag,
        status: r.status,
        ok: r.ok,
        bodyOk: r.bodyOk,
        wwwAuth: r.wwwAuth,
        ...(r.invalidToken ? { invalidToken: true } : {}),
        ...(tag === "whoami" && b ? { adminPower: Boolean(b.adminPower), hasTokensList: Boolean(b.wide) } : {}),
      });
    };

    for (let i = 0; i < plan.steps.length; i++) {
      const st = plan.steps[i]!;
      if (st.tag === "demote_ada") {
        toy.setAdmin("ada", false);
        observe("step", { idx: i, tag: st.tag, status: 200, ok: true });
        continue;
      }
      if (st.tag === "promote_ada") {
        toy.setAdmin("ada", true);
        observe("step", { idx: i, tag: st.tag, status: 200, ok: true });
        continue;
      }
      if (st.tag === "revoke_tok") {
        const ok = toy.revokeGrant(grants[st.targetGrant]!);
        observe("step", { idx: i, tag: st.tag, status: ok ? 200 : 404, ok });
        continue;
      }
      if (st.tag === "toggle_feedback") {
        toy.feedbackOn = st.on;
        observe("step", { idx: i, tag: st.tag, status: 200, ok: true });
        continue;
      }
      const p = principalForToy(st.actor, grants);
      if (st.tag === "list_tools") {
        const r = toy.httpApi({ principal: p, method: "GET", path: "/api/tools" });
        const tools = (r.body as { tools?: { name: string; ops: string[] }[] } | undefined)?.tools;
        observe("step", {
          idx: i,
          tag: st.tag,
          status: r.status,
          ok: r.ok,
          bodyOk: r.bodyOk,
          wwwAuth: r.wwwAuth,
          ...(r.invalidToken ? { invalidToken: true } : {}),
          ...(tools ? { tools: projectToolList(tools) } : {}),
        });
      } else if (st.tag === "whoami") postTool(i, st.tag, p, st.withOrigin, "whoami", {});
      else if (st.tag === "call_admin_op")
        postTool(i, st.tag, p, st.withOrigin, st.op, st.op === "set_publishing" ? { document: "docaaaa1", domain: "" } : {});
      else if (st.tag === "call_wide_op")
        postTool(
          i,
          st.tag,
          p,
          st.withOrigin,
          st.op === "list_all" ? "list_documents" : st.op,
          st.op === "list_all" ? { all: true } : st.op === "send_feedback" ? { text: "great editor" } : {}
        );
      else if (st.tag === "read_doc") postTool(i, st.tag, p, st.withOrigin, "ls", { document: st.which === "A" ? "docaaaa1" : "docbbbb2" });
      else if (st.tag === "mint_token") {
        const { refusedAgent } = toy.admit(p);
        if (refusedAgent) observe("step", { idx: i, tag: st.tag, status: 401, ok: false, invalidToken: true });
        else {
          const r = toy.mintGrant(p, st.scope as ToyScope, st.scope === "document" ? "docaaaa1" : null, st.withOrigin ? TOY_ORIGIN : null);
          observe("step", { idx: i, tag: st.tag, status: r.status, ok: r.status === 200 });
        }
      } else if (st.tag === "widen_scope") {
        const { refusedAgent } = toy.admit(p);
        if (refusedAgent) observe("step", { idx: i, tag: st.tag, status: 401, ok: false, invalidToken: true });
        else {
          const status = toy.setGrantScope(p, grants[st.targetGrant]!, st.toScope, TOY_ORIGIN);
          observe("step", { idx: i, tag: st.tag, status, ok: status === 200 });
        }
      } else if (st.tag === "set_secret" || st.tag === "get_admin") {
        const { refusedAgent } = toy.admit(p);
        const status = toy.adminRoute(
          p,
          st.tag === "set_secret" ? "POST" : "GET",
          st.tag === "set_secret" && st.withOrigin ? TOY_ORIGIN : null
        );
        observe("step", { idx: i, tag: st.tag, status, ok: status === 200, ...(refusedAgent ? { invalidToken: true } : {}) });
      } else if (st.tag === "get_llms") {
        const r = toy.httpApi({ principal: p, method: "GET", path: "/llms.txt" });
        observe("step", {
          idx: i,
          tag: st.tag,
          status: r.status,
          ok: r.ok,
          ...(r.status === 200 ? { hasHttpApi: Boolean((r.body as { hasHttpApi?: boolean })?.hasHttpApi) } : {}),
          ...(r.invalidToken ? { invalidToken: true } : {}),
        });
      }
    }
  },
};

// ---------------------------------------------------------------- Oracle 2: Document Resolution, Ops & Upload

const DocRefForm = Schema.Literals(["id", "d_id", "owner_slug", "url", "bare_slug", "shared_path", "shared_url", "missing", "nonexistent"]);
const DocOpKind = Schema.Literals([
  "ls",
  "read",
  "read_missing",
  "write",
  "rename_document",
  "share_document",
  "delete_document",
  "archive_document",
  "request_access",
  "comments_viewer",
]);
const EnvelopeCase = Schema.Literals([
  "none",
  "bad_json",
  "array_args_loose",
  "scalar_args_loose",
  "unknown_arg",
  "slash_name_bad_json",
  "unknown_tool",
  "wrong_method_tools_out",
  "wrong_method_tools_sub_out",
  "wrong_method_tools_in",
  "unknown_api_out",
  "empty_cl0",
  "head_tools",
]);
const UploadCase = Schema.Literals([
  "none",
  "json_create",
  "json_update",
  "json_empty",
  "json_bad",
  "cookie_refused",
  "multipart_create_mixed",
  "multipart_update_keep",
  "multipart_update_replace",
  "multipart_bad_field",
]);

export const DocOpsHistorySchema = Schema.Struct({
  bobRoleOnA: Schema.Literals(["editor", "commenter", "viewer", "none"]),
  actor: Schema.Literals(["ada", "bob", "adaDocTokA", "adaDocTokB"]),
  refForm: DocRefForm,
  op: DocOpKind,
  envelopeCase: EnvelopeCase,
  uploadCase: UploadCase,
});
export type DocOpsHistory = typeof DocOpsHistorySchema.Type;
export const docOpsArb = Arbitrary.schema(DocOpsHistorySchema);

export type DocObs = {
  readonly opStatus: number;
  readonly opOk: boolean;
  readonly opErrorTag?: string;
  readonly opDocId?: string;
  readonly opHasText?: boolean;
  readonly envStatus: number;
  readonly envWwwAuth?: boolean;
  readonly uploadStatus: number;
  readonly uploadOk: boolean;
  readonly uploadKeptIndex?: boolean;
};

const formatDocRef = (form: typeof DocRefForm.Type, docId: string, owner: string, slug: string): string =>
  ({
    id: docId,
    d_id: `/d/${docId}`,
    owner_slug: `/${owner}/${slug}`,
    url: `${ROOT}/${owner}/${slug}`,
    bare_slug: slug,
    shared_path: "/erga/shared",
    shared_url: `${ROOT}/erga/shared`,
    missing: "",
    nonexistent: "/ada/does-not-exist",
  })[form];

function opCallSpec(op: typeof DocOpKind.Type, ref: string): { tool: string; args: Record<string, unknown> } {
  if (op === "read") return { tool: "read", args: { document: ref, path: ref.includes("shared") ? "erga.css" : "index.html" } };
  if (op === "read_missing") return { tool: "read", args: { document: ref, path: "nope.html" } };
  if (op === "write") return { tool: "write", args: { document: ref, path: "index.html", content: "<h1>Edited</h1>" } };
  if (op === "rename_document") return { tool: "rename_document", args: { document: ref, title: "Renamed" } };
  if (op === "share_document") return { tool: "share_document", args: { document: ref, login: "tester", role: "viewer" } };
  if (op === "comments_viewer") return { tool: "comments", args: { document: ref } };
  return { tool: op, args: { document: ref } };
}

const ENV_SPECS: Record<
  Exclude<typeof EnvelopeCase.Type, "none">,
  { method: string; path: string; body?: string; cl0?: boolean; out?: boolean }
> = {
  bad_json: { method: "POST", path: "/api/tools/whoami", body: "{bad" },
  array_args_loose: { method: "POST", path: "/api/tools/create_document", body: "[]" },
  scalar_args_loose: { method: "POST", path: "/api/tools/create_document", body: '"hello"' },
  unknown_arg: { method: "POST", path: "/api/tools/whoami", body: '{"bogus":1}' },
  slash_name_bad_json: { method: "POST", path: "/api/tools/foo/bar", body: "{bad" },
  unknown_tool: { method: "POST", path: "/api/tools/no_such_tool", body: "{}" },
  wrong_method_tools_out: { method: "DELETE", path: "/api/tools", out: true },
  wrong_method_tools_sub_out: { method: "GET", path: "/api/tools/whoami", out: true },
  wrong_method_tools_in: { method: "DELETE", path: "/api/tools" },
  unknown_api_out: { method: "GET", path: "/api/does-not-exist", out: true },
  empty_cl0: { method: "POST", path: "/api/tools/whoami", cl0: true },
  head_tools: { method: "HEAD", path: "/api/tools" },
};

export const realDocOpsTarget: OracleTarget<DocOpsHistory> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const { s, adaCookie, adaDocs, bobDocs, adaDocA, adaDocB } = await getDocOpsFixture();
    await disposeServer(s);
    for (const tbl of ["permissions", "slug_history", "access_requests", "documents"]) await s.sql.run(`DELETE FROM ${tbl}`);
    const docA = (await s.dir.add({ id: "docaaaa1", owner: "ada", title: "Alpha", slug: "alpha", created: 1000 })).doc;
    const docB = (await s.dir.add({ id: "docbbbb2", owner: "bob", title: "Beta", slug: "beta", created: 1000 })).doc;
    await s.dir.share({ login: "bob" }, docB.id, "ada", "viewer");
    if (plan.bobRoleOnA !== "none") await s.dir.share({ login: "ada", admin: true }, docA.id, "bob", plan.bobRoleOnA);

    if (
      ["json_update", "multipart_update_keep", "multipart_update_replace"].includes(plan.uploadCase) ||
      ["ls", "read", "read_missing", "write", "rename_document"].includes(plan.op)
    ) {
      await s.platform.docs.create(docA, { "index.html": "<h1>Alpha</h1><p>hello</p>", "old.html": "<p>old</p>" }, "index.html", {
        expires: null,
      });
    }
    try {
      const effectiveActor = plan.op === "comments_viewer" ? "bob" : plan.actor;
      if (plan.op === "comments_viewer" && (plan.bobRoleOnA === "editor" || plan.bobRoleOnA === "commenter"))
        await s.dir.share({ login: "ada", admin: true }, docA.id, "bob", "viewer");
      const tok =
        effectiveActor === "ada" ? adaDocs : effectiveActor === "bob" ? bobDocs : effectiveActor === "adaDocTokA" ? adaDocA : adaDocB;
      const spec = opCallSpec(plan.op, formatDocRef(plan.refForm, docA.id, "ada", "alpha"));
      const r1 = await s.fetch(`/api/tools/${spec.tool}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify(spec.args),
      });
      const b1 = (await r1.json().catch(() => ({}))) as { ok?: boolean; error?: string; result?: any };
      const opErrorTag = r1.status === 403 ? classifyRoleError(b1.error) : undefined;
      const opDocId =
        r1.ok && b1.ok
          ? plan.op === "archive_document"
            ? b1.result?.archived?.id
            : plan.op === "delete_document"
              ? b1.result?.deleted?.id
              : plan.op === "rename_document"
                ? b1.result?.id
                : undefined
          : undefined;
      const opHasText =
        plan.op === "read" && r1.ok && b1.ok
          ? Array.isArray(b1.result) && typeof b1.result[0]?.text === "string" && b1.result[0].text.length > 0
          : undefined;

      let envStatus = 200;
      let envWwwAuth: boolean | undefined;
      if (plan.envelopeCase !== "none") {
        const es = ENV_SPECS[plan.envelopeCase];
        const hdr: Record<string, string> = es.out ? signedOut() : { Authorization: `Bearer ${adaDocs}` };
        if (es.body !== undefined) hdr["Content-Type"] = "application/json";
        if (es.cl0) hdr["Content-Length"] = "0";
        const r = await s.fetch(es.path, { method: es.method, headers: hdr, ...(es.body !== undefined ? { body: es.body } : {}) });
        envStatus = r.status;
        envWwwAuth = r.headers.has("www-authenticate");
      }

      let uploadStatus = 200;
      let uploadOk = true;
      let uploadKeptIndex: boolean | undefined;
      if (["json_create", "json_update", "json_empty", "json_bad", "cookie_refused"].includes(plan.uploadCase)) {
        const hdr: Record<string, string> =
          plan.uploadCase === "cookie_refused"
            ? { Cookie: adaCookie, Origin: ROOT, "Content-Type": "application/json" }
            : {
                Authorization: `Bearer ${plan.uploadCase === "json_create" || plan.uploadCase === "json_update" ? tok : adaDocs}`,
                "Content-Type": "application/json",
              };
        const body =
          plan.uploadCase === "json_bad"
            ? "{not-json"
            : plan.uploadCase === "json_empty"
              ? JSON.stringify({ files: {} })
              : plan.uploadCase === "json_update"
                ? JSON.stringify({ document: docA.id, files: { "index.html": "<h1>Up2</h1>" } })
                : JSON.stringify({ title: "Up", files: { "index.html": "<h1>Up</h1>" } });
        const r = await s.fetch("/api/upload", { method: "POST", headers: hdr, body });
        const jb = (await r.json().catch(() => ({}))) as { ok?: boolean; created?: boolean; updated?: boolean };
        uploadStatus = r.status;
        uploadOk =
          r.ok &&
          jb.ok === true &&
          (plan.uploadCase === "json_create" ? jb.created === true : plan.uploadCase === "json_update" ? jb.updated === true : true);
      } else if (plan.uploadCase === "multipart_create_mixed") {
        const fd = new FormData();
        fd.append("title", "Multi");
        fd.append("file", new File(["<h1>Multi</h1>"], "index.html", { type: "text/html" }));
        fd.append("pic.png", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe])], "pic.png", { type: "image/png" }));
        const r = await s.fetch("/api/upload", { method: "POST", headers: { Authorization: `Bearer ${adaDocs}` }, body: fd });
        const jb = (await r.json().catch(() => ({}))) as { ok?: boolean; created?: boolean; id?: string };
        let textReadable = false;
        if (jb.id) {
          const rd = await s.fetch("/api/tools/read", {
            method: "POST",
            headers: { Authorization: `Bearer ${adaDocs}`, "Content-Type": "application/json" },
            body: JSON.stringify({ document: jb.id, path: "index.html" }),
          });
          const rb = (await rd.json().catch(() => ({}))) as { ok?: boolean; result?: { text?: string }[] };
          textReadable = Boolean(rb.ok && rb.result?.[0]?.text?.includes("Multi"));
        }
        uploadStatus = r.status;
        uploadOk = r.ok && jb.ok === true && jb.created === true && textReadable;
      } else if (plan.uploadCase === "multipart_update_keep" || plan.uploadCase === "multipart_update_replace") {
        if (await s.dir.get(docA.id)) {
          const keep = plan.uploadCase === "multipart_update_keep";
          const fd = new FormData();
          fd.append("document", docA.id);
          fd.append("replace", keep ? "false" : "true");
          fd.append("extra.html", new File(["<h1>Extra</h1>"], "extra.html", { type: "text/html" }));
          const r = await s.fetch("/api/upload", { method: "POST", headers: { Authorization: `Bearer ${adaDocs}` }, body: fd });
          const jb = (await r.json().catch(() => ({}))) as { ok?: boolean; updated?: boolean };
          uploadStatus = r.status;
          uploadOk = r.ok && jb.ok === true && jb.updated === true;
          if (uploadOk) uploadKeptIndex = (await s.platform.docs.paths(docA)).includes("old.html");
        }
      } else if (plan.uploadCase === "multipart_bad_field") {
        const fd = new FormData();
        fd.append("bogus_field", "nope");
        const r = await s.fetch("/api/upload", { method: "POST", headers: { Authorization: `Bearer ${adaDocs}` }, body: fd });
        uploadStatus = r.status;
        uploadOk = r.ok;
      }

      observe("docops", {
        opStatus: r1.status,
        opOk: r1.ok && b1.ok === true,
        ...(opErrorTag ? { opErrorTag } : {}),
        ...(opDocId ? { opDocId } : {}),
        ...(opHasText !== undefined ? { opHasText } : {}),
        envStatus,
        ...(envWwwAuth !== undefined ? { envWwwAuth } : {}),
        uploadStatus,
        uploadOk,
        ...(uploadKeptIndex !== undefined ? { uploadKeptIndex } : {}),
      });
    } finally {
      await disposeServer(s);
    }
  },
};

export const toyDocOpsTarget: OracleTarget<DocOpsHistory> = {
  name: "toy",
  kind: "toy",
  drive(plan, observe) {
    const toy = setupBaseToy();
    toy.shareDoc("docbbbb2", "ada", "viewer");
    if (plan.bobRoleOnA !== "none") toy.shareDoc("docaaaa1", "bob", plan.bobRoleOnA as ToyDocRole);
    const effectiveActor = plan.op === "comments_viewer" ? "bob" : plan.actor;
    if (plan.op === "comments_viewer" && (plan.bobRoleOnA === "editor" || plan.bobRoleOnA === "commenter"))
      toy.shareDoc("docaaaa1", "bob", "viewer");

    const gAdaDocs = toy.mintGrant({ kind: "browser", login: "ada" }, "documents").grant!.id;
    const gBobDocs = toy.mintGrant({ kind: "browser", login: "bob" }, "documents").grant!.id;
    const gAdaDocA = toy.mintGrant({ kind: "browser", login: "ada" }, "document", "docaaaa1").grant!.id;
    const gAdaDocB = toy.mintGrant({ kind: "browser", login: "ada" }, "document", "docbbbb2").grant!.id;
    const p: ToyPrincipal = {
      kind: "token",
      grantId:
        effectiveActor === "ada" ? gAdaDocs : effectiveActor === "bob" ? gBobDocs : effectiveActor === "adaDocTokA" ? gAdaDocA : gAdaDocB,
    };
    const pAdaDocs: ToyPrincipal = { kind: "token", grantId: gAdaDocs };

    const spec = opCallSpec(plan.op, formatDocRef(plan.refForm, "docaaaa1", "ada", "alpha"));
    const r1 = toy.httpApi({ principal: p, method: "POST", path: `/api/tools/${spec.tool}`, rawBody: JSON.stringify(spec.args) });
    const opDocId =
      r1.ok && ["archive_document", "delete_document", "rename_document"].includes(plan.op)
        ? (r1.body as { docId?: string } | undefined)?.docId
        : undefined;
    const opHasText = plan.op === "read" && r1.ok ? Boolean((r1.body as { text?: string } | undefined)?.text) : undefined;

    let envStatus = 200;
    let envWwwAuth: boolean | undefined;
    if (plan.envelopeCase !== "none") {
      const es = ENV_SPECS[plan.envelopeCase];
      const r = toy.httpApi({
        principal: es.out ? { kind: "signedOut" } : pAdaDocs,
        method: es.method,
        path: es.path,
        rawBody: es.body ?? "",
      });
      envStatus = r.status;
      envWwwAuth = Boolean(r.wwwAuth);
    }

    let uploadStatus = 200;
    let uploadOk = true;
    let uploadKeptIndex: boolean | undefined;
    if (["json_create", "json_update", "json_empty", "json_bad", "cookie_refused", "multipart_create_mixed"].includes(plan.uploadCase)) {
      const pr: ToyPrincipal =
        plan.uploadCase === "cookie_refused"
          ? { kind: "browser", login: "ada" }
          : plan.uploadCase === "json_create" || plan.uploadCase === "json_update"
            ? p
            : pAdaDocs;
      const body =
        plan.uploadCase === "json_bad"
          ? "{not-json"
          : plan.uploadCase === "json_empty"
            ? JSON.stringify({ files: {} })
            : plan.uploadCase === "json_update"
              ? JSON.stringify({ document: "docaaaa1", files: { "index.html": "<h1>Up2</h1>" } })
              : JSON.stringify({ title: "Up", files: { "index.html": "<h1>Up</h1>" } });
      const r = toy.httpApi({ principal: pr, method: "POST", path: "/api/upload", origin: TOY_ORIGIN, rawBody: body });
      uploadStatus = r.status;
      uploadOk = r.ok;
    } else if (plan.uploadCase === "multipart_update_keep" || plan.uploadCase === "multipart_update_replace") {
      if (toy.docs.has("docaaaa1")) {
        const keep = plan.uploadCase === "multipart_update_keep";
        const r = toy.httpApi({
          principal: pAdaDocs,
          method: "POST",
          path: "/api/upload",
          rawBody: JSON.stringify({ document: "docaaaa1", replace: !keep, files: { "extra.html": "<h1>Extra</h1>" } }),
        });
        uploadStatus = r.status;
        uploadOk = r.ok;
        if (uploadOk) uploadKeptIndex = keep;
      }
    } else if (plan.uploadCase === "multipart_bad_field") {
      uploadStatus = 400;
      uploadOk = false;
    }

    observe("docops", {
      opStatus: r1.status,
      opOk: r1.ok,
      ...(r1.errorTag ? { opErrorTag: r1.errorTag } : {}),
      ...(opDocId ? { opDocId } : {}),
      ...(opHasText !== undefined ? { opHasText } : {}),
      envStatus,
      ...(envWwwAuth !== undefined ? { envWwwAuth } : {}),
      uploadStatus,
      uploadOk,
      ...(uploadKeptIndex !== undefined ? { uploadKeptIndex } : {}),
    });
  },
};

// ---------------------------------------------------------------- Oracle 3: MCP Protocol & Parity

const McpCaller = Schema.Literals(["signedOut", "adaBrowser", "adaDocTok", "adaDocsTok", "adaAdminTok", "revokedTok"]);
const McpRequestKind = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("http_method"), method: Schema.Literals(["GET", "DELETE"]) }),
  Schema.Struct({ kind: Schema.Literal("parse_error") }),
  Schema.Struct({ kind: Schema.Literal("invalid_rpc"), id: Schema.NullOr(Schema.Int) }),
  Schema.Struct({
    kind: Schema.Literal("notification"),
    method: Schema.Literals(["notifications/initialized", "ping"]),
    nullId: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("initialize"),
    protocolVersion: Schema.Literals(["2025-06-18", "2025-03-26", "2024-11-05", "1999-01-01"]),
  }),
  Schema.Struct({ kind: Schema.Literal("ping") }),
  Schema.Struct({ kind: Schema.Literal("tools_list_parity") }),
  Schema.Struct({
    kind: Schema.Literal("tools_call"),
    name: Schema.Literals(["skill", "whoami", "settings", "list_documents", "no_such_tool"]),
    badArgs: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("unknown_method") }),
  Schema.Struct({ kind: Schema.Literal("batch_mixed") }),
]);

export const McpHistorySchema = Schema.Struct({ caller: McpCaller, req: McpRequestKind });
export type McpHistory = typeof McpHistorySchema.Type;
export const mcpArb = Arbitrary.schema(McpHistorySchema);

export type McpObs = {
  readonly status: number;
  readonly hasResourceMeta?: boolean;
  readonly invalidToken?: boolean;
  readonly allowPost?: boolean;
  readonly rpcErrorCode?: number;
  readonly protocolVersion?: string;
  readonly listChanged?: boolean;
  readonly serverName?: string;
  readonly toolsParity?: boolean;
  readonly alwaysLoadMap?: Record<string, boolean>;
  readonly toolIsError?: boolean;
  readonly toolRawText?: boolean;
  readonly batchLen?: number;
};

function buildMcpPayload(req: McpHistory["req"]): { method: string; body: string } {
  if (req.kind === "http_method") return { method: req.method, body: "" };
  if (req.kind === "parse_error") return { method: "POST", body: "{not json" };
  if (req.kind === "invalid_rpc")
    return { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", ...(req.id !== null ? { id: req.id } : {}) }) };
  if (req.kind === "notification")
    return { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: req.method, ...(req.nullId ? { id: null } : {}) }) };
  if (req.kind === "initialize")
    return {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: req.protocolVersion } }),
    };
  if (req.kind === "ping") return { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: "p1", method: "ping" }) };
  if (req.kind === "tools_list_parity") return { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) };
  if (req.kind === "tools_call")
    return {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: req.name, arguments: req.badArgs ? [1, 2] : {} },
      }),
    };
  if (req.kind === "unknown_method") return { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "resources/list" }) };
  return {
    method: "POST",
    body: JSON.stringify([
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 10, method: "ping" },
      { jsonrpc: "2.0", id: 11, method: "nope/x" },
    ]),
  };
}

export const realMcpTarget: OracleTarget<McpHistory> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const { s, adaCookie, docTok, docsTok, adminTok, revTok } = await getMcpFixture();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(plan.caller === "signedOut"
        ? signedOut()
        : plan.caller === "adaBrowser"
          ? { Cookie: adaCookie }
          : {
              Authorization: `Bearer ${plan.caller === "adaDocTok" ? docTok : plan.caller === "adaDocsTok" ? docsTok : plan.caller === "adaAdminTok" ? adminTok : revTok}`,
            }),
    };
    const { method, body } = buildMcpPayload(plan.req);
    const r = await s.fetch("/mcp", { method, headers, ...(method === "POST" ? { body } : {}) });
    const www = r.headers.get("www-authenticate") ?? "";
    const out: Record<string, unknown> = { status: r.status };
    if (r.status === 401) {
      out.hasResourceMeta = www.includes("resource_metadata=");
      if (www.includes('error="invalid_token"')) out.invalidToken = true;
    }
    if (r.status === 405) out.allowPost = r.headers.get("allow") === "POST";
    if (r.status === 200 || r.status === 400) {
      const j = (await r.json().catch(() => null)) as any;
      if (Array.isArray(j)) out.batchLen = j.length;
      else if (j?.error) out.rpcErrorCode = j.error.code;
      else if (plan.req.kind === "initialize" && j?.result) {
        out.protocolVersion = j.result.protocolVersion;
        out.listChanged = j.result.capabilities?.tools?.listChanged;
        out.serverName = j.result.serverInfo?.name;
      } else if (plan.req.kind === "tools_list_parity" && j?.result?.tools) {
        const restJson = (await (await s.fetch("/api/tools", { headers })).json()) as { tools: any[] };
        out.toolsParity =
          JSON.stringify(projectToolList(j.result.tools.map((t: any) => ({ name: t.name, parameters: t.inputSchema })))) ===
          JSON.stringify(projectToolList(restJson.tools));
        out.alwaysLoadMap = Object.fromEntries(
          j.result.tools
            .map((t: any) => [t.name, Boolean(t._meta?.["anthropic/alwaysLoad"])])
            .sort((a: [string, boolean], b: [string, boolean]) => a[0].localeCompare(b[0]))
        );
      } else if (plan.req.kind === "tools_call" && j?.result) {
        out.toolIsError = Boolean(j.result.isError);
        if (!j.result.isError) {
          const txt = String(j.result.content?.[0]?.text ?? "");
          out.toolRawText = !txt.startsWith("{") && !txt.startsWith('"');
        }
      }
    }
    observe("mcp", out);
  },
};

export const toyMcpTarget: OracleTarget<McpHistory> = {
  name: "toy",
  kind: "toy",
  drive(plan, observe) {
    const toy = setupBaseToy();
    const gDoc = toy.mintGrant({ kind: "browser", login: "ada" }, "document", "docaaaa1").grant!.id;
    const gDocs = toy.mintGrant({ kind: "browser", login: "ada" }, "documents").grant!.id;
    const gAdmin = toy.mintGrant({ kind: "browser", login: "ada" }, "admin").grant!.id;
    const gRev = toy.mintGrant({ kind: "browser", login: "ada" }, "documents").grant!.id;
    toy.revokeGrant(gRev);
    const p: ToyPrincipal =
      plan.caller === "signedOut"
        ? { kind: "signedOut" }
        : plan.caller === "adaBrowser"
          ? { kind: "browser", login: "ada" }
          : {
              kind: "token",
              grantId:
                plan.caller === "adaDocTok" ? gDoc : plan.caller === "adaDocsTok" ? gDocs : plan.caller === "adaAdminTok" ? gAdmin : gRev,
            };
    const { method, body } = buildMcpPayload(plan.req);
    const r = toy.httpApi({ principal: p, method, path: "/mcp", rawBody: body });
    const out: Record<string, unknown> = { status: r.status };
    if (r.status === 401) {
      out.hasResourceMeta = true;
      if (r.invalidToken) out.invalidToken = true;
    }
    if (r.status === 405) out.allowPost = true;
    if ((r.status === 200 || r.status === 400) && r.body) {
      const j = r.body as any;
      if (Array.isArray(j)) out.batchLen = j.length;
      else if (j.error) out.rpcErrorCode = j.error.code;
      else if (plan.req.kind === "initialize" && j.result) {
        out.protocolVersion = j.result.protocolVersion;
        out.listChanged = j.result.listChanged;
        out.serverName = j.result.serverInfo?.name;
      } else if (plan.req.kind === "tools_list_parity" && j.result?.tools) {
        const restTools = (
          toy.httpApi({ principal: p, method: "GET", path: "/api/tools" }).body as { tools: { name: string; ops: string[] }[] }
        ).tools;
        out.toolsParity = JSON.stringify(projectToolList(j.result.tools)) === JSON.stringify(projectToolList(restTools));
        out.alwaysLoadMap = Object.fromEntries(
          j.result.tools
            .map((t: any) => [t.name, Boolean(t.alwaysLoad)])
            .sort((a: [string, boolean], b: [string, boolean]) => a[0].localeCompare(b[0]))
        );
      } else if (plan.req.kind === "tools_call" && j.result) {
        out.toolIsError = Boolean(j.result.isError);
        if (!j.result.isError) out.toolRawText = Boolean(j.result.rawText);
      }
    }
    observe("mcp", out);
  },
};

// ---------------------------------------------------------------- Oracle 4: Route Dispatch & fromPage

const Segment = Schema.Literals(["alpha", "beta", "v1.0", "sub", "file.png", "a+b", "x"]);
export const RouteHistorySchema = Schema.Struct({
  queryMethod: Schema.Literals(["GET", "POST", "PUT", "DELETE"]),
  queryKind: Schema.Literals([
    "static_dot",
    "static_dot_fake",
    "mid_param",
    "mid_param_slash",
    "colon_param",
    "tail_single",
    "tail_nested",
    "unmatched",
  ]),
  seg1: Segment,
  seg2: Segment,
  fromPageCase: Schema.Literals(["pages_origin_post", "pages_origin_get", "app_origin_signed_out"]),
});
export type RouteHistory = typeof RouteHistorySchema.Type;
export const routeArb = Arbitrary.schema(RouteHistorySchema);

const TEST_ROUTES = [
  { method: "GET", path: "/llms.txt", id: "llms", action: "llms", domain: "none" as const, exempt: "test" },
  { method: "POST", path: "/api/tools/<name>", id: "tool", action: "tool", domain: "none" as const, exempt: "test" },
  { method: "GET", path: "/d/<id>/api/start", id: "start", action: "start", domain: "none" as const, exempt: "test" },
  { method: "PUT", path: "/api/files/<path>", id: "files", action: "files", domain: "none" as const, exempt: "test" },
  { method: "GET", path: "/items/:itemId/info", id: "colon", action: "colon", domain: "none" as const, exempt: "test" },
] as const;

const queryPathOf = (h: RouteHistory): string =>
  ({
    static_dot: "/llms.txt",
    static_dot_fake: "/llmsXtxt",
    mid_param: `/d/${h.seg1}/api/start`,
    mid_param_slash: `/d/${h.seg1}/${h.seg2}/api/start`,
    colon_param: `/items/${h.seg1}/info`,
    tail_single: `/api/files/${h.seg1}`,
    tail_nested: `/api/files/${h.seg1}/${h.seg2}`,
    unmatched: `/nope/${h.seg1}`,
  })[h.queryKind];

export type RouteObs = {
  readonly matchedId: string | null;
  readonly params: Record<string, string> | null;
  readonly routeAtId: string | null;
  readonly patternMatchesSelf: boolean;
  readonly fromPageStatus: number;
  readonly fromPageBodyOk: boolean;
};

export const realRouteTarget: OracleTarget<RouteHistory> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const path = queryPathOf(plan);
    const found = routeFor(TEST_ROUTES, plan.queryMethod, path);
    const at = routeAt(TEST_ROUTES, path);
    const patternMatchesSelf = found ? pathPattern(found.route.path).re.test(path) : true;
    const { s, docId, pageOrig } = await getRouteFixture();

    const c = plan.fromPageCase;
    const base = c === "app_origin_signed_out" ? ROOT : pageOrig;
    const tool = c === "pages_origin_get" ? "comments" : "comment";
    const method = c === "pages_origin_get" ? "GET" : "POST";
    const r = await s.fetch(`${base}/api/tools/${tool}?doc=${docId}&key=legacy-key`, {
      method,
      headers: {
        Origin: pageOrig,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
        ...(c === "app_origin_signed_out" ? signedOut() : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify({ action: "resolve" }) } : {}),
    });
    const parsed = (await r.json().catch(() => ({}))) as { ok?: boolean };
    observe("route", {
      matchedId: found?.route.id ?? null,
      params: found?.params ?? null,
      routeAtId: at?.id ?? null,
      patternMatchesSelf,
      fromPageStatus: r.status,
      fromPageBodyOk: Boolean(parsed.ok),
    });
  },
};

export const toyRouteTarget: OracleTarget<RouteHistory> = {
  name: "toy",
  kind: "toy",
  drive(plan, observe) {
    const path = queryPathOf(plan);
    const found = matchRoute(TEST_ROUTES, plan.queryMethod, path);
    const at = matchRouteAt(TEST_ROUTES, path);
    const patternMatchesSelf = found ? compileRoutePattern(found.route.path).re.test(path) : true;
    const toy = setupBaseToy();
    const c = plan.fromPageCase;
    const fp = toy.httpApi({
      principal: { kind: "signedOut" },
      method: c === "pages_origin_get" ? "GET" : "POST",
      path: c === "pages_origin_get" ? "/api/tools/comments" : "/api/tools/comment",
      rawBody: JSON.stringify({ action: "resolve" }),
      fromPage: c !== "app_origin_signed_out",
    });
    observe("route", {
      matchedId: found?.route.id ?? null,
      params: found?.params ?? null,
      routeAtId: at?.id ?? null,
      patternMatchesSelf,
      fromPageStatus: fp.status,
      fromPageBodyOk: Boolean(fp.bodyOk),
    });
  },
};
