// Effect 4 Oracles for Document, Editor, Shared Parts, and Site Pages Operations.
// Owned targets: server/operations/operation.ts, server/operations/documents.ts, server/operations/editor.ts,
//                server/operations/shared.ts, server/operations/pages.ts.

import { Arbitrary, Schema } from "effect";
import { SERVER_TOOL_SPECS } from "../../../contracts/tools/index.ts";
import { HOME_OWNER, HOME_SLUG } from "../../../document/model/names.ts";
import { ADMIN_PAGES } from "../../../server/admin/index.ts";
import {
  findDocument,
  isSharedDocument,
  OPERATIONS,
  OperationError,
  runOperation,
  sharedTool,
  type Caller,
} from "../../../server/operations/index.ts";
import { sitePages } from "../../../server/operations/pages.ts";
import { MANIFEST, ROOT, server } from "../../../tests/helpers/app.ts";
import { defineOracle, differs, type OracleTarget, pass, violation } from "../index.ts";
import { disposeServer } from "./fixtures.ts";
import { runDocumentsCreateSaveShareWriteChecks, runDocumentsGuideWhoamiListChecks } from "./ops-documents-checks.ts";
import { runEditorDeepChecks, runSharedDeepChecks } from "./ops-editor-shared-checks.ts";
import { runOperationCoreChecks } from "./ops-operation-checks.ts";
import { runShareLinkChecks } from "./ops-share-link-checks.ts";

const op = (name: string) => OPERATIONS.find((o) => o.name === name)!;

const SHARED_CSS = "/* Erga look. */\n:root { --ink: #111; }\n";
const SHARED_CANVAS = "// Canvas helper.\nexport const box = 1;\n";
const SHARED_MANIFEST = {
  ...MANIFEST,
  shared: {
    "erga.css": { size: SHARED_CSS.length, type: "text/css; charset=utf-8", about: "Erga look.", sha256: "0".repeat(64) },
    "canvas/helper.js": {
      size: SHARED_CANVAS.length,
      type: "text/javascript; charset=utf-8",
      about: "Canvas helper.",
      sha256: "1".repeat(64),
    },
    "room.js": { size: 500, type: "text/javascript; charset=utf-8", about: "Room lib.", library: "room.js" },
  },
};

async function safe<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; status: number | null; message: string }> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    if (e instanceof OperationError) return { ok: false, status: e.status, message: e.message };
    return { ok: false, status: null, message: e instanceof Error ? e.message : String(e) };
  }
}

function makeServer() {
  return server({
    manifest: SHARED_MANIFEST,
    assets: { "/erga/erga.css": SHARED_CSS, "/erga/canvas/helper.js": SHARED_CANVAS },
  });
}

function callerFor(s: ReturnType<typeof server>, login: string, admin: boolean, extra: Partial<Caller> = {}): Caller {
  return {
    dir: s.dir,
    who: { login, ...(admin ? { admin: true } : {}) },
    name: login,
    origin: ROOT,
    platform: s.platform,
    ...extra,
  };
}

// ============================================================================
// Oracle 1: Document Resolution, Replace Prototype Safety, Pagination & Site Pages
// ============================================================================

const DOC_CASES = [
  "find_relative_query",
  "find_relative_hash",
  "find_full_url_query",
  "find_home_alias",
  "shared_with_query",
  "write_replace_constructor",
  "write_replace_toString",
  "write_validation_and_blob",
  "list_documents_limit_and_filters",
  "whoami_limit_and_shape",
  "create_validation_errors",
  "create_and_save_scratch",
  "share_and_request_access",
  "delete_open_doc_409",
  "site_pages_exact",
  "revoke_validation_and_missing",
] as const;
const DocOpsCaseSchema = Schema.Struct({ kind: Schema.Literals(DOC_CASES) });
type DocOpsCase = typeof DocOpsCaseSchema.Type;

function modelDocOps(c: DocOpsCase) {
  switch (c.kind) {
    case "find_relative_query":
    case "find_relative_hash":
    case "find_full_url_query":
      return { ok: true, docId: "doc11111" };
    case "find_home_alias":
      return { ok: true, docId: "home1111" };
    case "shared_with_query":
      return { isShared: true, rejectedWriteStatus: 403 };
    case "write_replace_constructor":
    case "write_replace_toString":
      return { stillPresent: false, hasIndex: true };
    case "write_validation_and_blob":
      return { neitherStatus: 400, bothStatus: 400, emptyFilesStatus: 400, badBlobStatus: 400, badBase64Status: 400 };
    case "list_documents_limit_and_filters":
      return { monotonic: true, len0: 1, len1: 1, more1: 2, queryLen: 1, allNonAdmin: 403, allAdminCount: 3 };
    case "whoami_limit_and_shape":
      return { monotonic: true, len0: 1, len1: 1, more1: 2, login: "ada", adminPower: true };
    case "create_validation_errors":
      return { scratchSlug: 400, badTemplate: 400, bothFromTemplate: 400, noIndex: 400, nonHtmlIndex: 400, blobOnCreate: 400 };
    case "create_and_save_scratch":
      return { savedOnce: true, savedTitle: "Kept", secondStatus: 409 };
    case "share_and_request_access":
      return { emptyShare: 400, loginNoRole: 400, reqOk: true, reqOwnerConflict: 409, sharedBob: true, revokedBob: true };
    case "delete_open_doc_409":
      return { status: 409 };
    case "site_pages_exact":
      return {
        userPaths: ["/documents", "#settings", "#shortcuts"],
        userLabels: ["Documents", "Settings", "Keyboard shortcuts"],
        adminCount: 3 + ADMIN_PAGES.length,
        adminGroupsOk: true,
      };
    case "revoke_validation_and_missing":
      return { neither: 400, both: 400, missing: 404 };
  }
}

const realDocOpsTarget: OracleTarget<DocOpsCase> = {
  name: "real",
  kind: "real",
  async drive(c, observe) {
    const s = makeServer();
    try {
      await s.dir.users.signedIn("ada", "Ada", { create: true });
      await s.dir.users.signedIn("bob", "Bob", { create: true });
      await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");
      const doc = (await s.dir.add({ id: "doc11111", owner: "ada", title: "Notes", slug: "notes", created: 1000 })).doc;
      const ada = callerFor(s, "ada", true);
      const bob = callerFor(s, "bob", false);

      switch (c.kind) {
        case "find_relative_query":
        case "find_relative_hash":
        case "find_full_url_query": {
          const ref =
            c.kind === "find_relative_query"
              ? "/ada/notes?edit"
              : c.kind === "find_relative_hash"
                ? "/ada/notes#slide2"
                : `${ROOT}/ada/notes?edit`;
          const r = await safe(() => findDocument(ada, ref, "open"));
          observe("res", { ok: r.ok, docId: r.ok ? r.value.id : null });
          return;
        }
        case "find_home_alias": {
          await s.dir.add({ id: "home1111", owner: HOME_OWNER, title: "Home", slug: HOME_SLUG, created: 1000 });
          const r = await safe(() => findDocument(ada, "/_home?edit", "open"));
          observe("res", { ok: r.ok, docId: r.ok ? r.value.id : null });
          return;
        }
        case "shared_with_query": {
          const isShared = isSharedDocument("/erga/shared?v=1");
          const r = await safe(() => findDocument(ada, "/erga/shared?v=1", "edit"));
          observe("res", { isShared, rejectedWriteStatus: r.ok ? 200 : r.status });
          return;
        }
        case "write_replace_constructor":
        case "write_replace_toString": {
          const protoName = c.kind === "write_replace_constructor" ? "constructor" : "toString";
          await s.platform.docs.create(doc, { "index.html": "<h1>Notes</h1>", [protoName]: "stale" }, "index.html", { expires: null });
          // (The write tool's files go as "seen": an agent's file changes the text that it read. uploads.ts.)
          let how: unknown = null;
          const docs = {
            ...s.platform.docs,
            write: (...a: Parameters<typeof s.platform.docs.write>) => ((how = a[5]), s.platform.docs.write(...a)),
          };
          const seen = { ...ada, platform: { ...s.platform, docs } } as unknown as typeof ada;
          await runOperation(op("write"), { document: doc.id, replace: true, files: { "index.html": "<h1>Clean</h1>" } }, seen);
          if (how !== "seen") throw new Error('the write tool\'s files must go as "seen"');
          const paths = await s.platform.docs.paths(doc);
          observe("res", { stillPresent: paths.includes(protoName), hasIndex: paths.includes("index.html") });
          return;
        }
        case "write_validation_and_blob": {
          await s.platform.docs.create(doc, { "index.html": "<h1>Notes</h1>" }, "index.html", { expires: null });
          const neither = await safe(() => runOperation(op("write"), { document: doc.id }, ada));
          const both = await safe(() => runOperation(op("write"), { document: doc.id, path: "a.html", files: { "a.html": "x" } }, ada));
          const empty = await safe(() => runOperation(op("write"), { document: doc.id, files: {} }, ada));
          const badBlob = await safe(() => runOperation(op("write"), { document: doc.id, files: { "x.bin": { blob: "not-hex" } } }, ada));
          const badB64 = await safe(() => runOperation(op("write"), { document: doc.id, files: { "x.bin": { base64: "%%%!" } } }, ada));
          observe("res", {
            neitherStatus: neither.ok ? 200 : neither.status,
            bothStatus: both.ok ? 200 : both.status,
            emptyFilesStatus: empty.ok ? 200 : empty.status,
            badBlobStatus: badBlob.ok ? 200 : badBlob.status,
            badBase64Status: badB64.ok ? 200 : badB64.status,
          });
          return;
        }
        case "list_documents_limit_and_filters": {
          await s.dir.add({ id: "doc22222", owner: "ada", title: "Alpha Spec", slug: "alpha-spec", created: 2000 });
          await s.dir.add({ id: "doc33333", owner: "ada", title: "Three", slug: "three", created: 3000 });
          const r0 = (await runOperation(op("list_documents"), { limit: 0 }, ada)) as { documents: unknown[]; moreDocuments: number };
          const r1 = (await runOperation(op("list_documents"), { limit: 1 }, ada)) as { documents: unknown[]; moreDocuments: number };
          const rq = (await runOperation(op("list_documents"), { query: "alpha" }, ada)) as { documents: unknown[] };
          const nonAdminAll = await safe(() => runOperation(op("list_documents"), { all: true }, bob));
          const adminAll = (await runOperation(op("list_documents"), { all: true }, ada)) as { documents: unknown[] };
          observe("res", {
            monotonic: r0.documents.length <= r1.documents.length,
            len0: r0.documents.length,
            len1: r1.documents.length,
            more1: r1.moreDocuments,
            queryLen: rq.documents.length,
            allNonAdmin: nonAdminAll.ok ? 200 : nonAdminAll.status,
            allAdminCount: adminAll.documents.length,
          });
          return;
        }
        case "whoami_limit_and_shape": {
          await s.platform.grants.make({ login: "ada", provider: "github", subject: "1" }, "T1", { scope: "documents" });
          await s.platform.grants.make({ login: "ada", provider: "github", subject: "1" }, "T2", { scope: "documents" });
          await s.platform.grants.make({ login: "ada", provider: "github", subject: "1" }, "T3", { scope: "documents" });
          const r0 = (await runOperation(op("whoami"), { limit: 0 }, ada)) as { tokens: unknown[]; login: string; adminPower: boolean };
          const r1 = (await runOperation(op("whoami"), { limit: 1 }, ada)) as { tokens: unknown[]; moreTokens: number };
          observe("res", {
            monotonic: r0.tokens.length <= r1.tokens.length,
            len0: r0.tokens.length,
            len1: r1.tokens.length,
            more1: r1.moreTokens,
            login: r0.login,
            adminPower: r0.adminPower,
          });
          return;
        }
        case "create_validation_errors": {
          const scratchSlug = await safe(() => runOperation(op("create_document"), { scratch: true, slug: "nope" }, ada));
          const badTemplate = await safe(() => runOperation(op("create_document"), { template: "nonexistent" }, ada));
          const bothFromTemplate = await safe(() => runOperation(op("create_document"), { template: "slides", from: doc.id }, ada));
          const noIndex = await safe(() => runOperation(op("create_document"), { files: { "style.css": "body{}" } }, ada));
          const nonHtmlIndex = await safe(() =>
            runOperation(op("create_document"), { files: { "style.css": "body{}" }, index: "style.css" }, ada)
          );
          const blobOnCreate = await safe(() =>
            runOperation(op("create_document"), { files: { "index.html": "<h1>x</h1>", "a.bin": { blob: "0".repeat(64) } } }, ada)
          );
          observe("res", {
            scratchSlug: scratchSlug.ok ? 200 : scratchSlug.status,
            badTemplate: badTemplate.ok ? 200 : badTemplate.status,
            bothFromTemplate: bothFromTemplate.ok ? 200 : bothFromTemplate.status,
            noIndex: noIndex.ok ? 200 : noIndex.status,
            nonHtmlIndex: nonHtmlIndex.ok ? 200 : nonHtmlIndex.status,
            blobOnCreate: blobOnCreate.ok ? 200 : blobOnCreate.status,
          });
          return;
        }
        case "create_and_save_scratch": {
          const made = (await runOperation(op("create_document"), { scratch: true, title: "Tmp" }, ada)) as { id: string };
          const first = await safe(() => runOperation(op("save_document"), { document: made.id, title: "Kept" }, ada));
          const second = await safe(() => runOperation(op("save_document"), { document: made.id }, ada));
          observe("res", {
            savedOnce: first.ok,
            savedTitle: first.ok ? (first.value as { saved: { title: string } }).saved.title : null,
            secondStatus: second.ok ? 200 : second.status,
          });
          return;
        }
        case "share_and_request_access": {
          const emptyShare = await safe(() => runOperation(op("share_document"), { document: doc.id }, ada));
          const loginNoRole = await safe(() => runOperation(op("share_document"), { document: doc.id, login: "bob" }, ada));
          const req = await safe(() => runOperation(op("request_access"), { document: doc.id }, bob));
          const reqOwner = await safe(() => runOperation(op("request_access"), { document: doc.id }, ada));
          const sh = (await runOperation(op("share_document"), { document: doc.id, login: "@bob", role: "viewer" }, ada)) as {
            permissions: { login: string; role: string }[];
          };
          const rev = (await runOperation(op("share_document"), { document: doc.id, login: "bob", role: "none" }, ada)) as {
            permissions: { login: string }[];
          };
          observe("res", {
            emptyShare: emptyShare.ok ? 200 : emptyShare.status,
            loginNoRole: loginNoRole.ok ? 200 : loginNoRole.status,
            reqOk: req.ok,
            reqOwnerConflict: reqOwner.ok ? 200 : reqOwner.status,
            sharedBob: sh.permissions.some((p) => p.login === "bob" && p.role === "viewer"),
            revokedBob: !rev.permissions.some((p) => p.login === "bob"),
          });
          return;
        }
        case "delete_open_doc_409": {
          const r = await safe(() => runOperation(op("delete_document"), { document: doc.id }, { ...ada, here: doc.id }));
          observe("res", { status: r.ok ? 200 : r.status });
          return;
        }
        case "site_pages_exact": {
          const adminPages = await sitePages(ada);
          const userPages = await sitePages(bob);
          observe("res", {
            userPaths: userPages.map((p) => p.path),
            userLabels: userPages.map((p) => p.label),
            adminCount: adminPages.length,
            adminGroupsOk:
              userPages.every((p) => p.group === "Pages") &&
              adminPages
                .slice(3)
                .every((p, i) => p.group === "Admin" && p.path === ADMIN_PAGES[i]!.path && p.label === ADMIN_PAGES[i]!.label),
          });
          return;
        }
        case "revoke_validation_and_missing": {
          const neither = await safe(() => runOperation(op("revoke"), {}, ada));
          const both = await safe(() => runOperation(op("revoke"), { token: "x", api_key: "anthropic" }, ada));
          const missing = await safe(() => runOperation(op("revoke"), { token: "nonexistent-tok" }, ada));
          observe("res", {
            neither: neither.ok ? 200 : neither.status,
            both: both.ok ? 200 : both.status,
            missing: missing.ok ? 200 : missing.status,
          });
          return;
        }
      }
    } finally {
      await disposeServer(s);
    }
  },
};

defineOracle({
  id: "api.ops-doc-ref-and-pagination",
  owns: ["server/operations/operation.ts", "server/operations/documents.ts", "server/operations/pages.ts"],
  law: {
    id: "ops-doc-pagination",
    statement:
      "findDocument and isSharedDocument strip query/hash on relative paths consistently with URLs; write({ replace: true }) removes Object.prototype-named files absent from own keys; pagination limit:0 is monotonic (<= limit:1); create/save/share/delete/revoke/sitePages enforce their contracts.",
    authority: "server/operations/operation.ts; server/operations/documents.ts; server/operations/pages.ts",
  },
  arbitrary: Arbitrary.schema(DocOpsCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 14,
    constructed: DOC_CASES.map((kind) => ({ name: kind, enters: [kind], build: () => ({ kind }) })),
  },
  states: [...DOC_CASES],
  model: modelDocOps,
  reached: (c) => new Set([c.kind]),
  targets: [realDocOpsTarget],
  check: (_c, trace, expected) => differs("ops-doc-pagination", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-replace-proto-shadowing",
      law: "ops-doc-pagination",
      history: "write_replace_constructor",
      corrupt: (t) => t.map((o) => ({ ...o, value: { stillPresent: true, hasIndex: true } })),
    },
    {
      name: "catches-limit-zero-jump",
      law: "ops-doc-pagination",
      history: "list_documents_limit_and_filters",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ...(o.value as object), monotonic: false, len0: 3 } })),
    },
  ],
  determinism: false,
});

// ============================================================================
// Oracle 2: Editor & Shared Parts Operations (mv, cp, ls, lsShared, set_head, versions)
// ============================================================================

const EDITOR_CASES = [
  "mv_same_doc_index",
  "mv_cross_doc_index_400",
  "mv_cross_doc_regular_file",
  "cp_self_and_into_dir",
  "ls_dotdot_400",
  "ls_file_as_dir_404",
  "ls_empty_folder_and_glob",
  "ls_root_dot_200",
  "ls_shared_dotdot_400",
  "ls_shared_folder_empty_glob_200",
  "ls_shared_missing_folder_404",
  "copy_shared_conforms_schema",
  "shared_tool_read_glob_lib_missing",
  "shared_tool_grep_modes",
  "rename_and_rm_and_set_head",
  "versions_viewer_403_and_owner_200",
] as const;
const EditorSharedCaseSchema = Schema.Struct({ kind: Schema.Literals(EDITOR_CASES) });
type EditorSharedCase = typeof EditorSharedCaseSchema.Type;

function modelEditorShared(c: EditorSharedCase) {
  switch (c.kind) {
    case "mv_same_doc_index":
      return { refusedOrRemoved: true, sameStatusAsNoToDoc: true };
    case "mv_cross_doc_index_400":
      return { status: 400 };
    case "mv_cross_doc_regular_file":
      return { ok: true, inSrc: false, inDst: true, removedHasExtra: true };
    case "cp_self_and_into_dir":
      return { selfStatus: 400, dirWritten: ["sub/extra.html"] };
    case "ls_dotdot_400":
      return { status: 400 };
    case "ls_file_as_dir_404":
      return { status: 404 };
    case "ls_empty_folder_and_glob":
      return { emptyStatus: 200, emptyCount: 0, globPaths: ["extra.html"] };
    case "ls_root_dot_200":
      return { status: 200, hasIndex: true, canEdit: true };
    case "ls_shared_dotdot_400":
      return { status: 400 };
    case "ls_shared_folder_empty_glob_200":
      return { status: 200, entryCount: 0, canEdit: false };
    case "ls_shared_missing_folder_404":
      return { status: 404 };
    case "copy_shared_conforms_schema":
      return { conformsToCopyResult: true, written: ["copied.css"], noDocStatus: 400 };
    case "shared_tool_read_glob_lib_missing":
      return { readOk: true, globOk: true, libMentionsImport: true, missingStatus: 404, editStatus: 403 };
    case "shared_tool_grep_modes":
      return { matched: true, literalMatched: true, noMatchText: "No matches.", badRegexStatus: 400 };
    case "rename_and_rm_and_set_head":
      return { renameEmpty: 400, renamedTitle: "New Title", headEmpty: 400, headTitle: "Custom Tab", headNonPage: 404, rmOk: true };
    case "versions_viewer_403_and_owner_200":
      return { viewerStatus: 403, ownerStatus: 200, canEdit: true };
  }
}

const realEditorSharedTarget: OracleTarget<EditorSharedCase> = {
  name: "real",
  kind: "real",
  async drive(c, observe) {
    const s = makeServer();
    try {
      await s.dir.users.signedIn("ada", "Ada", { create: true });
      await s.dir.users.signedIn("bob", "Bob", { create: true });
      await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");
      const doc1 = (await s.dir.add({ id: "doc11111", owner: "ada", title: "One", slug: "one", created: 1000 })).doc;
      const doc2 = (await s.dir.add({ id: "doc22222", owner: "ada", title: "Two", slug: "two", created: 2000 })).doc;
      await s.platform.docs.create(
        doc1,
        { "index.html": "<!doctype html><html><head></head><body><h1>One</h1></body></html>", "extra.html": "<h1>Extra</h1>" },
        "index.html",
        { expires: null }
      );
      await s.platform.docs.create(doc2, { "index.html": "<h1>Two</h1>" }, "index.html", { expires: null });
      await s.dir.share({ login: "ada", admin: true }, doc1.id, "bob", "viewer");
      const ada = callerFor(s, "ada", true);
      const bob = callerFor(s, "bob", false);

      switch (c.kind) {
        case "mv_same_doc_index": {
          const withoutToDoc = await safe(() => runOperation(op("mv"), { document: doc1.id, from: "index.html", to: "moved.html" }, ada));
          const withToDoc = await safe(() =>
            runOperation(op("mv"), { document: doc1.id, from: "index.html", to: "moved.html", to_document: doc1.id }, ada)
          );
          const paths = await s.platform.docs.paths(doc1);
          observe("res", {
            refusedOrRemoved: !withToDoc.ok || !paths.includes("index.html"),
            sameStatusAsNoToDoc: (withToDoc.ok ? 200 : withToDoc.status) === (withoutToDoc.ok ? 200 : withoutToDoc.status),
          });
          return;
        }
        case "mv_cross_doc_index_400": {
          const r = await safe(() =>
            runOperation(op("mv"), { document: doc1.id, from: "index.html", to: "other.html", to_document: doc2.id }, ada)
          );
          observe("res", { status: r.ok ? 200 : r.status });
          return;
        }
        case "mv_cross_doc_regular_file": {
          const r = await safe(() =>
            runOperation(op("mv"), { document: doc1.id, from: "extra.html", to: "moved.html", to_document: doc2.id }, ada)
          );
          const p1 = await s.platform.docs.paths(doc1);
          const p2 = await s.platform.docs.paths(doc2);
          observe("res", {
            ok: r.ok,
            inSrc: p1.includes("extra.html"),
            inDst: p2.includes("moved.html"),
            removedHasExtra: r.ok && Boolean((r.value as { removed?: string[] }).removed?.includes("extra.html")),
          });
          return;
        }
        case "cp_self_and_into_dir": {
          const self = await safe(() => runOperation(op("cp"), { document: doc1.id, from: "extra.html", to: "extra.html" }, ada));
          const into = (await runOperation(op("cp"), { document: doc1.id, from: "extra.html", to: "sub/" }, ada)) as { written: string[] };
          observe("res", { selfStatus: self.ok ? 200 : self.status, dirWritten: into.written });
          return;
        }
        case "ls_dotdot_400": {
          const r = await safe(() => runOperation(op("ls"), { document: doc1.id, path: ".." }, ada));
          observe("res", { status: r.ok ? 200 : r.status });
          return;
        }
        case "ls_file_as_dir_404": {
          const r = await safe(() => runOperation(op("ls"), { document: doc1.id, path: "index.html" }, ada));
          observe("res", { status: r.ok ? 200 : r.status });
          return;
        }
        case "ls_empty_folder_and_glob": {
          await runOperation(op("new"), { document: doc1.id, path: "drafts/" }, ada);
          const empty = await safe(() => runOperation(op("ls"), { document: doc1.id, path: "drafts" }, ada));
          const gl = (await runOperation(op("ls"), { document: doc1.id, glob: "extra.*" }, ada)) as { entries: { path: string }[] };
          observe("res", {
            emptyStatus: empty.ok ? 200 : empty.status,
            emptyCount: empty.ok ? (empty.value as { entries: unknown[] }).entries.length : -1,
            globPaths: gl.entries.map((e) => e.path),
          });
          return;
        }
        case "ls_root_dot_200": {
          const r = await safe(() => runOperation(op("ls"), { document: doc1.id, path: "." }, ada));
          const val = r.ok ? (r.value as { entries: { path: string }[]; canEdit: boolean }) : null;
          observe("res", {
            status: r.ok ? 200 : r.status,
            hasIndex: Boolean(val?.entries.some((e) => e.path === "index.html")),
            canEdit: Boolean(val?.canEdit),
          });
          return;
        }
        case "ls_shared_dotdot_400": {
          const r = await safe(() => runOperation(op("ls"), { document: "/erga/shared", path: ".." }, ada));
          observe("res", { status: r.ok ? 200 : r.status });
          return;
        }
        case "ls_shared_folder_empty_glob_200": {
          const r = await safe(() => runOperation(op("ls"), { document: "/erga/shared", path: "canvas", glob: "*.css" }, ada));
          const val = r.ok ? (r.value as { entries: unknown[]; canEdit: boolean }) : null;
          observe("res", { status: r.ok ? 200 : r.status, entryCount: val ? val.entries.length : -1, canEdit: Boolean(val?.canEdit) });
          return;
        }
        case "ls_shared_missing_folder_404": {
          const r = await safe(() => runOperation(op("ls"), { document: "/erga/shared", path: "does-not-exist" }, ada));
          observe("res", { status: r.ok ? 200 : r.status });
          return;
        }
        case "copy_shared_conforms_schema": {
          const out = (await runOperation(
            op("cp"),
            { document: "/erga/shared", from: "erga.css", to: "copied.css", to_document: doc1.id },
            ada
          )) as { written: string[] };
          const noDoc = await safe(() => runOperation(op("cp"), { document: "/erga/shared", from: "erga.css", to: "x.css" }, ada));
          let conforms = true;
          try {
            Schema.decodeUnknownSync(SERVER_TOOL_SPECS.cp.result as Schema.Codec<unknown>)(out);
          } catch {
            conforms = false;
          }
          observe("res", { conformsToCopyResult: conforms, written: out.written, noDocStatus: noDoc.ok ? 200 : noDoc.status });
          return;
        }
        case "shared_tool_read_glob_lib_missing": {
          const rd = await safe(() => sharedTool("read", { path: "erga.css", offset: 1, limit: 2 }, ada));
          const gl = await safe(() => sharedTool("read", { path: "*.css" }, ada));
          const lib = await safe(() => sharedTool("read", { path: "room.js" }, ada));
          const miss = await safe(() => sharedTool("read", { path: "nope.css" }, ada));
          const ed = await safe(() => sharedTool("edit", { path: "erga.css" }, ada));
          observe("res", {
            readOk: rd.ok && rd.value[0]?.type === "text" && rd.value[0].text.includes("--ink"),
            globOk: gl.ok && gl.value[0]?.type === "text" && gl.value[0].text.includes("[erga.css]"),
            libMentionsImport: lib.ok && lib.value[0]?.type === "text" && lib.value[0].text.includes("Import it"),
            missingStatus: miss.ok ? 200 : miss.status,
            editStatus: ed.ok ? 200 : ed.status,
          });
          return;
        }
        case "shared_tool_grep_modes": {
          const gr = await safe(() => sharedTool("grep", { pattern: "--INK", ignoreCase: true, glob: "*.css" }, ada));
          const lit = await safe(() => sharedTool("grep", { pattern: "{ --ink", literal: true }, ada));
          const none = await safe(() => sharedTool("grep", { pattern: "zzz_never_matches" }, ada));
          const bad = await safe(() => sharedTool("grep", { pattern: "[unclosed" }, ada));
          observe("res", {
            matched: gr.ok && gr.value[0]?.type === "text" && gr.value[0].text.includes("erga.css:2:"),
            literalMatched: lit.ok && lit.value[0]?.type === "text" && lit.value[0].text.includes("erga.css:2:"),
            noMatchText: none.ok && none.value[0]?.type === "text" ? none.value[0].text : null,
            badRegexStatus: bad.ok ? 200 : bad.status,
          });
          return;
        }
        case "rename_and_rm_and_set_head": {
          const renameEmpty = await safe(() => runOperation(op("rename_document"), { document: doc1.id }, ada));
          const renamed = (await runOperation(op("rename_document"), { document: doc1.id, title: "New Title" }, ada)) as { title: string };
          const headEmpty = await safe(() => runOperation(op("set_head"), { document: doc1.id }, ada));
          const headUp = (await runOperation(op("set_head"), { document: doc1.id, title: "Custom Tab" }, ada)) as {
            head: { title?: string };
          };
          const headNonPage = await safe(() => runOperation(op("set_head"), { document: doc1.id, path: "style.css", title: "X" }, ada));
          const rm = await safe(() => runOperation(op("rm"), { document: doc1.id, path: "extra.html" }, ada));
          observe("res", {
            renameEmpty: renameEmpty.ok ? 200 : renameEmpty.status,
            renamedTitle: renamed.title,
            headEmpty: headEmpty.ok ? 200 : headEmpty.status,
            headTitle: headUp.head.title ?? null,
            headNonPage: headNonPage.ok ? 200 : headNonPage.status,
            rmOk: rm.ok,
          });
          return;
        }
        case "versions_viewer_403_and_owner_200": {
          const viewer = await safe(() => runOperation(op("versions"), { document: doc1.id }, bob));
          const owner = await safe(() => runOperation(op("versions"), { document: doc1.id }, ada));
          observe("res", {
            viewerStatus: viewer.ok ? 200 : viewer.status,
            ownerStatus: owner.ok ? 200 : owner.status,
            canEdit: owner.ok ? Boolean((owner.value as { canEdit: boolean }).canEdit) : false,
          });
          return;
        }
      }
    } finally {
      await disposeServer(s);
    }
  },
};

defineOracle({
  id: "api.ops-editor-and-shared",
  owns: ["server/operations/editor.ts", "server/operations/shared.ts"],
  law: {
    id: "ops-editor-shared",
    statement:
      "mv with same to_document never silently copies index.html; ls and lsShared reject '..' with 400, reject regular files as folders with 404, return 200 empty entries for existing folders with non-matching globs; cp from /erga/shared conforms to CopyResult; sharedTool permits read/grep and refuses mutations 403; rename/rm/set_head/versions enforce validation and access.",
    authority: "server/operations/editor.ts; server/operations/shared.ts; contracts/tools/editor.ts",
  },
  arbitrary: Arbitrary.schema(EditorSharedCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 14,
    constructed: EDITOR_CASES.map((kind) => ({ name: kind, enters: [kind], build: () => ({ kind }) })),
  },
  states: [...EDITOR_CASES],
  model: modelEditorShared,
  reached: (c) => new Set([c.kind]),
  targets: [realEditorSharedTarget],
  check: (_c, trace, expected) => {
    const obs = trace[0]?.value;
    if (obs === undefined) return violation("ops-editor-shared", "res", "missing observation");
    return differs("ops-editor-shared", "res", obs, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-copy-shared-schema-drift",
      law: "ops-editor-shared",
      history: "copy_shared_conforms_schema",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ...(o.value as object), conformsToCopyResult: false } })),
    },
    {
      name: "catches-ls-dotdot-allowed",
      law: "ops-editor-shared",
      history: "ls_dotdot_400",
      corrupt: (t) => t.map((o) => ({ ...o, value: { status: 200 } })),
    },
  ],
  determinism: false,
});

// ============================================================================
// Oracle 3: What ls and versions say a person may do, against the directory's own answer
// ============================================================================
//
// ls and versions take the caller's role from the document's lookup (findWithRole), and ask the directory nothing more.
// The law: after any shares, changes of role, removals, changes of who can sign in (anyone, or not) and changes of an account, they
// say what `Directory.may` says when it is asked for each action on its own (the old way), and one with no share gets
// nothing.

const FLAG_PEOPLE = ["ada", "bob", "cy", "bob-token-here", "bob-token-elsewhere"] as const;
type FlagPerson = (typeof FLAG_PEOPLE)[number];
const GRANT = Schema.Literals(["editor", "commenter", "viewer"]);
const SHARED_WITH = Schema.Literals(["bob", "cy", "*"]);
const FlagStepSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("share"), to: SHARED_WITH, role: GRANT }),
  Schema.Struct({ op: Schema.Literal("unshare"), to: SHARED_WITH }),
  // Who can sign in: the listed people (on), where a share with everyone ("*") counts, or anyone (off), where it doesn't.
  Schema.Struct({ op: Schema.Literal("org"), on: Schema.Boolean }),
  // The account's own server role (admin, user, or no explicit access: none caps document roles).
  Schema.Struct({ op: Schema.Literal("account"), who: Schema.Literals(["bob", "cy"]), to: Schema.Literals(["admin", "user", "none"]) }),
]);
// `single`: the document is one file from disk, which nobody edits here.
const FlagsPlanSchema = Schema.Struct({ single: Schema.Boolean, steps: Schema.Array(FlagStepSchema).check(Schema.isMaxLength(6)) });
type FlagsPlan = typeof FlagsPlanSchema.Type;
type Grant = typeof GRANT.Type;

/** What one person is told. `old`: the directory's answer to see, edit and share, each asked on its own. */
interface Flags {
  old: [boolean, boolean, boolean];
  ls: number | { canEdit: boolean; publishing: boolean; access: "all" | "viewers" | "none" };
  versions: number;
}
/** What ls says to one who may do that much, by the old answers. */
const lsFor = ([open, edit, share]: Flags["old"], single: boolean): Flags["ls"] =>
  open ? { canEdit: edit && !single, publishing: edit && !single, access: share ? "all" : edit && !single ? "viewers" : "none" } : 403;
type FlagsNow = Record<FlagPerson, Flags>;

const RANKS = { viewer: 1, commenter: 2, editor: 3, owner: 4 } as const;

/** The toy: the shares, who can sign in and the accounts, and from them each person's flags after each step. */
function modelFlags(plan: FlagsPlan): FlagsNow[] {
  const shares = new Map<string, Grant>();
  let org = true;
  const flagsOf = (person: FlagPerson): Flags => {
    const login = person == "ada" ? "ada" : person == "cy" ? "cy" : "bob";
    const own = shares.get(login);
    const anyone = org ? shares.get("*") : undefined;
    let role: keyof typeof RANKS | null =
      login == "ada" ? "owner" : own && anyone ? (RANKS[own] >= RANKS[anyone] ? own : anyone) : (own ?? anyone ?? null);
    if (person == "bob-token-elsewhere") role = null;
    const old: Flags["old"] = [role != null, role != null && RANKS[role] >= RANKS.editor, role == "owner"];
    return { old, ls: lsFor(old, plan.single), versions: old[1] ? 200 : 403 };
  };
  const now = () => Object.fromEntries(FLAG_PEOPLE.map((p) => [p, flagsOf(p)])) as FlagsNow;
  const out = [now()];
  for (const s of plan.steps) {
    if (s.op == "share" && (s.to != "*" || org)) shares.set(s.to, s.role);
    else if (s.op == "unshare") shares.delete(s.to);
    else if (s.op == "org") org = s.on;
    out.push(now());
  }
  return out;
}

const realFlagsTarget: OracleTarget<FlagsPlan> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const s = makeServer();
    try {
      const admin = { login: "tester", admin: true };
      for (const login of ["ada", "bob", "cy"]) await s.dir.users.signedIn(login, login, { create: true });
      for (const login of ["bob", "cy"]) await s.dir.users.setRole(admin, login, "user");
      const doc = (await s.dir.add({ id: "doc11111", owner: "ada", title: "One", slug: "one", created: 1000 })).doc;
      const other = (await s.dir.add({ id: "doc22222", owner: "ada", title: "Two", slug: "two", created: 2000 })).doc;
      await s.platform.docs.create(doc, { "index.html": "<h1>One</h1>" }, "index.html", { expires: null });
      const docs = s.platform.docs;
      const platform = plan.single
        ? {
            ...s.platform,
            docs: { ...docs, tree: async (d: Parameters<typeof docs.tree>[0]) => ({ ...(await docs.tree(d))!, single: true }) },
          }
        : s.platform;
      const as = (login: string, onlyDoc?: string) =>
        callerFor(s, login, false, { platform, who: { login, ...(onlyDoc ? { onlyDoc } : {}) } });
      const callers: Record<FlagPerson, Caller> = {
        ada: as("ada"),
        bob: as("bob"),
        cy: as("cy"),
        "bob-token-here": as("bob", doc.id),
        "bob-token-elsewhere": as("bob", other.id),
      };
      const flagsOf = async (c: Caller): Promise<Flags> => {
        const [open, edit, share] = await Promise.all((["open", "edit", "share"] as const).map((a) => s.dir.may(c.who, a, doc)));
        const ls = await safe(() => runOperation(op("ls"), { document: doc.id }, c));
        const versions = await safe(() => runOperation(op("versions"), { document: doc.id }, c));
        const got = ls.ok ? (ls.value as { canEdit: boolean; access?: { permissions?: unknown } }) : null;
        return {
          old: [open!, edit!, share!],
          // (A key that is there with nothing in it counts as there: the answer names only what the person may see.)
          ls: got
            ? {
                canEdit: got.canEdit,
                publishing: "publishing" in got,
                access: got.access?.permissions ? "all" : "access" in got ? "viewers" : "none",
              }
            : (ls as { status: number }).status,
          versions: versions.ok ? 200 : (versions.status ?? 0),
        };
      };
      const look = async () => {
        const now = {} as FlagsNow;
        for (const p of FLAG_PEOPLE) now[p] = await flagsOf(callers[p]);
        observe("flags", now);
      };
      await look();
      for (const step of plan.steps) {
        if (step.op == "share") await s.dir.share({ login: "ada" }, doc.id, step.to, step.role).catch(() => {});
        else if (step.op == "unshare") await s.dir.share({ login: "ada" }, doc.id, step.to, null);
        else if (step.op == "org") await s.dir.setSignIn(admin, step.on ? "people" : "anyone");
        else if (step.to == "none") await s.dir.users.add(admin, step.who, { access: false });
        else await s.dir.users.setRole(admin, step.who, step.to);
        await look();
      }
    } finally {
      await disposeServer(s);
    }
  },
};

const FLAG_LAW = "ops-flags-from-the-lookup";
const FLAG_STATES = [
  "owner",
  "editor",
  "commenter",
  "viewer",
  "by-everyone-only",
  "unshared-gets-nothing",
  "anyone-signs-in-everyone-gets-nothing",
  "token-of-another-document-gets-nothing",
  "server-role-never-caps-doc-role",
  "single-file-nobody-edits",
];

defineOracle<FlagsPlan, FlagsPlan, FlagsNow[]>({
  id: "api.ops-flags-from-the-lookup",
  owns: ["server/operations/editor.ts", "server/operations/operation.ts"],
  law: {
    id: FLAG_LAW,
    statement:
      "After any shares, changes of role, removals of a share, changes of who can sign in (a share with everyone counts only while not anyone can) and changes of an account, ls and versions tell each person what Directory.may answers for each action asked on its own: ls opens for one who may see; canEdit and publishing are for one who may edit (nobody, in a document that is one file from disk); the full access list is for one who may share, the viewers' part for another who may edit; versions are for one who may edit. One with no share, with a share taken away, with only a link that is switched off, or with a token of another document, gets nothing.",
    authority:
      "server/directory/directory.ts (may, access, decide); server/operations/operation.ts (findWithRole); server/operations/editor.ts (ls, versions)",
  },
  arbitrary: Arbitrary.schema(FlagsPlanSchema),
  histories: {
    fixedSeeds: [3],
    runs: 12,
    fixed: [
      {
        name: "each-role-then-unshared",
        enters: ["owner", "editor", "commenter", "viewer", "unshared-gets-nothing", "token-of-another-document-gets-nothing"],
        history: {
          single: false,
          steps: [
            { op: "share", to: "bob", role: "viewer" },
            { op: "share", to: "bob", role: "commenter" },
            { op: "share", to: "bob", role: "editor" },
            { op: "unshare", to: "bob" },
          ],
        },
      },
      {
        name: "everyone-then-anyone-signs-in",
        enters: ["by-everyone-only", "anyone-signs-in-everyone-gets-nothing"],
        history: {
          single: false,
          steps: [
            { op: "share", to: "*", role: "editor" },
            { op: "share", to: "bob", role: "viewer" },
            { op: "org", on: false },
            { op: "share", to: "*", role: "viewer" },
            { op: "org", on: true },
            { op: "unshare", to: "*" },
          ],
        },
      },
      {
        name: "an-editor-whose-server-role-changes",
        enters: ["server-role-never-caps-doc-role"],
        history: {
          single: false,
          steps: [
            { op: "share", to: "bob", role: "editor" },
            { op: "account", who: "bob", to: "admin" },
            { op: "account", who: "bob", to: "user" },
            { op: "account", who: "bob", to: "none" },
            { op: "unshare", to: "bob" },
          ],
        },
      },
      {
        name: "one-file-from-disk",
        enters: ["single-file-nobody-edits"],
        history: {
          single: true,
          steps: [
            { op: "share", to: "bob", role: "editor" },
            { op: "share", to: "cy", role: "viewer" },
          ],
        },
      },
    ],
  },
  states: FLAG_STATES,
  model: modelFlags,
  reached: (plan, _trace, expected) => {
    const seen = new Set<string>(plan.single ? ["single-file-nobody-edits"] : []);
    expected.forEach((now, i) => {
      const step = plan.steps[i - 1];
      for (const p of FLAG_PEOPLE) {
        const f = now[p];
        const had = i > 0 && expected[i - 1]![p].old[0];
        if (p == "ada") seen.add("owner");
        else if (p == "bob-token-elsewhere") seen.add("token-of-another-document-gets-nothing");
        else if (typeof f.ls == "number") {
          if (had && step?.op == "unshare") seen.add("unshared-gets-nothing");
          if (had && step?.op == "org") seen.add("anyone-signs-in-everyone-gets-nothing");
        } else if (f.old[1]) seen.add("editor");
        else seen.add("viewer");
      }
    });
    const shares = new Map<string, string>();
    const changed = new Set<string>();
    let org = true;
    for (const s of plan.steps) {
      if (s.op == "share" && (s.to != "*" || org)) shares.set(s.to, s.role);
      else if (s.op == "unshare") shares.delete(s.to);
      else if (s.op == "org") org = s.on;
      else if (s.op == "account") changed.add(s.who);
      if ([...shares.values()].includes("commenter")) seen.add("commenter");
      if (org && shares.has("*") && !(shares.has("bob") && shares.has("cy"))) seen.add("by-everyone-only");
      for (const who of ["bob", "cy"]) if (changed.has(who) && shares.get(who) == "editor") seen.add("server-role-never-caps-doc-role");
    }
    return seen;
  },
  targets: [realFlagsTarget],
  check: (plan, trace, expected) => {
    const got = trace.filter((o) => o.checkpoint == "flags").map((o) => o.value as FlagsNow);
    // The law itself, on what the server said: the lookup's flags are the directory's own answers.
    for (const [i, now] of got.entries())
      for (const p of FLAG_PEOPLE) {
        const { old, ls, versions } = now[p];
        const bad = differs(FLAG_LAW, `flags[${i}].${p}`, { ls, versions }, { ls: lsFor(old, plan.single), versions: old[1] ? 200 : 403 });
        if (bad) return bad;
      }
    return differs(FLAG_LAW, "flags", got, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-a-viewer-told-it-may-edit",
      law: FLAG_LAW,
      history: "each-role-then-unshared",
      corrupt: (t) => {
        const at = t.findIndex((o, i) => i > 0 && o.checkpoint == "flags");
        return t.map((o, i) =>
          i == at
            ? {
                ...o,
                value: {
                  ...(o.value as FlagsNow),
                  bob: { ...(o.value as FlagsNow).bob, ls: { canEdit: true, publishing: true, access: "viewers" } },
                },
              }
            : o
        );
      },
    },
    {
      name: "catches-an-unshared-person-who-still-opens",
      law: FLAG_LAW,
      history: "each-role-then-unshared",
      corrupt: (t) =>
        t.map((o, i) =>
          i == t.length - 1
            ? {
                ...o,
                value: {
                  ...(o.value as FlagsNow),
                  bob: { ...(o.value as FlagsNow).bob, ls: { canEdit: false, publishing: false, access: "none" } },
                },
              }
            : o
        ),
    },
  ],
  determinism: false,
});

defineOracle<"op" | "docs-a" | "docs-b" | "editor" | "shared" | "links">({
  id: "api.ops-docs-files-deep",
  owns: ["server/operations/operation.ts", "server/operations/documents.ts", "server/operations/editor.ts", "server/operations/shared.ts"],
  law: {
    id: "ops-docs-files-deep",
    statement:
      "Operation dispatch, document CRUD/LLM/file limits, editor file/version ops, shared-part read/grep/copy, and a document's share link (who reads it, whom it opens for) enforce all contracts.",
    authority: "server/operations/operation.ts; server/operations/documents.ts; server/operations/editor.ts; server/operations/shared.ts",
  },
  histories: {
    enumerated: (["op", "docs-a", "docs-b", "editor", "shared", "links"] as const).map((h) => ({ name: h, history: h })),
  },
  states: ["op", "docs-a", "docs-b", "editor", "shared", "links"],
  model: () => ({ ok: true as const }),
  reached: (c) => new Set([c]),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c, observe) {
        if (c === "op") await runOperationCoreChecks();
        else if (c === "docs-a") await runDocumentsGuideWhoamiListChecks();
        else if (c === "docs-b") await runDocumentsCreateSaveShareWriteChecks();
        else if (c === "editor") await runEditorDeepChecks();
        else if (c === "links") await runShareLinkChecks();
        else await runSharedDeepChecks();
        observe("res", { ok: true as const });
      },
    },
  ],
  check: (_c, trace, expected) => differs("ops-docs-files-deep", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-deep-failure",
      law: "ops-docs-files-deep",
      history: "op",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ok: false } })),
    },
  ],
  determinism: true,
});
