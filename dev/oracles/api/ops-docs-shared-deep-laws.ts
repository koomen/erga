// Deep behavioral & adversarial oracles for server/operations/documents.ts and server/operations/shared.ts.
import { Redacted } from "effect";
import type { FileData } from "../../../document/life/document.ts";
import { DOCUMENT_OPERATIONS, accessOf, addFile, cleanFilePath, guideFor, viewersOf } from "../../../server/operations/documents.ts";
import { OperationError, type Caller, type Operation } from "../../../server/operations/operation.ts";
import { copyShared, grepShared, lsShared, readShared, sharedTool } from "../../../server/operations/shared.ts";
import { useAssets } from "../../../server/pages/assets.ts";
import type { Platform } from "../../../server/platform.ts";
import { defineOracle, differs, pass, type Verdict } from "../index.ts";

const opOf = (name: string): Operation => {
  const op = DOCUMENT_OPERATIONS.find((o) => o.name === name);
  if (!op) throw new Error(`missing op ${name}`);
  return op;
};

async function expectOpErr(fn: () => Promise<unknown>, status: number, needle?: string): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (e) {
    return e instanceof OperationError && e.status === status && (!needle || e.message.includes(needle));
  }
}

function makeDocCaller(
  overrides: {
    login?: string;
    name?: string;
    origin?: string;
    here?: string;
    onlyDoc?: string;
    via?: string;
    isAdmin?: boolean;
    actsAsAdmin?: boolean;
    accessMode?: boolean;
    mayDelete?: boolean;
    mayOpen?: boolean;
    mayShare?: boolean;
    sharing?: boolean;
    doc?: { id: string; owner: string; slug: string; title: string; scratch?: boolean; titleSet?: boolean; expires?: number | null };
    docsList?: Record<string, unknown>[];
    searchResult?: { documents: Record<string, unknown>[]; total: number };
    grants?: {
      id: string;
      label: string;
      scope: string;
      docId?: string | null;
      expires: number;
      created: number;
      lastUsed: number | null;
    }[];
    grantsTotal?: number;
    revokeOk?: boolean;
    token?: { id: string; label: string; scope: string; docId?: string | null; expires: number };
    deleteResult?: boolean;
    renameResult?: { ok: true } | { ok: false; error: string };
    writeResult?: {
      written: string[];
      refused: { path: string; why: string }[];
      waiting?: { path: string; sha256: string; size: number }[];
    };
    paths?: string[];
    makeDocFails?: boolean;
    llmEnabled?: boolean;
    llmGuests?: boolean;
    llmModels?: string[];
    llmSetting?: { on: boolean; model: string; who: "signed_in" | "all" };
    agentCfg?: unknown;
    onWrite?: (files: Record<string, FileData>, remove: string[]) => void;
    onRemove?: (id: string) => void;
    onShare?: (login: string, role: string | null) => void;
    onLlmSet?: (s: { on: boolean; model: string; who: string }) => void;
  } = {}
): Caller {
  const doc = overrides.doc ?? {
    id: "doc1",
    owner: "ada",
    slug: "notes",
    title: "Notes",
    scratch: false,
    titleSet: false,
    expires: null,
  };
  const dir = {
    get: async (id: string) => (id === doc.id ? doc : null),
    openAs: async (_who: unknown, _kind: string, ref: string) =>
      ref === doc.id || ref === doc.slug
        ? { doc, role: overrides.mayDelete === false ? "editor" : "owner", shares: overrides.mayDelete !== false }
        : null,
    find: async (_owner: string, slug: string) => (slug === doc.slug ? doc : null),
    route: async (id: string) => (id === doc.id ? { id: doc.id, owner: doc.owner } : null),
    may: async (_who: unknown, action: string) =>
      action === "delete"
        ? (overrides.mayDelete ?? true)
        : action === "open"
          ? (overrides.mayOpen ?? true)
          : action === "share"
            ? (overrides.mayShare ?? true)
            : true,
    sharing: async () => overrides.sharing ?? true,
    signedOutLinks: async () => false,
    org: async () => false,
    links: { token: async () => null, holders: async () => [] },
    remove: async (id: string) => overrides.onRemove?.(id),
    share: async (_who: unknown, _id: string, login: string, role: string | null) => overrides.onShare?.(login, role),
    permissions: async () => [
      { login: "bob", role: "editor", granted: 1000, grantedBy: "ada", grantedVia: "web" },
      { login: "*", role: "viewer", granted: 2000 },
    ],
    requests: {
      ask: async () => {},
      waiting: async () => [{ login: "carol", asked: 3000 }],
    },
    users: {
      isAdmin: async () => overrides.isAdmin ?? false,
      actsAsAdmin: async () => overrides.actsAsAdmin ?? false,
      allowed: async (l: string) => l !== "bob",
      avatars: async () => ({ bob: "https://example.com/bob.png" }),
    },
    lists: {
      search: async () => overrides.searchResult ?? { documents: [{ id: "d1" }], total: 5 },
      archive: async () => {},
    },
    personKeys: {
      list: async () => [{ name: "anthropic", label: "Anthropic", set: true, last4: "1234", updated: 1000, unreadable: true }],
      clear: async (_w: unknown, name: string) => ({ name, label: "Anthropic" }),
    },
    pageLlm: {
      setting: async () => overrides.llmSetting ?? { on: true, model: "haiku", who: "all" },
      set: async (_id: string, s: { on: boolean; model: string; who: string }) => overrides.onLlmSet?.(s),
    },
    config: {
      get: async (k: string) =>
        k === "document_llm_api"
          ? (overrides.llmEnabled ?? true)
          : k === "document_llm_guests"
            ? (overrides.llmGuests ?? false)
            : k === "document_llm_models"
              ? (overrides.llmModels ?? ["haiku"])
              : k === "delete_docs_after_hours"
                ? 24
                : null,
    },
    deploys: { repo: async () => "github.com/example/erga" },
    add: async (row: Record<string, unknown>) =>
      overrides.makeDocFails ? { doc: null, added: false } : { doc: { ...doc, ...row }, added: true },
  };
  const platform = {
    signIn: overrides.accessMode ? { mode: "gate", at: "inside", sso: { idp: "access" } } : { mode: "oauth" },
    deploy: { domains: [] },
    site: () => ({ status: async () => ({ state: "free", doc: null, bars: false, live: null, error: null, by: null }) }),
    directory: dir,
    agentSettings: async () =>
      overrides.agentCfg ?? {
        own: {},
        server: { anthropic: Redacted.make("sk-ant") },
        mode: "server",
        off: [],
        model: "haiku",
        effort: "medium",
      },
    grants: {
      list: async () => ({
        grants: overrides.grants ?? [{ id: "t1", label: "CLI", scope: "all", docId: "doc1", expires: 9000, created: 1000, lastUsed: 2000 }],
        total: overrides.grantsTotal ?? 4,
      }),
      revoke: async () => overrides.revokeOk ?? true,
    },
    docs: {
      list: async () =>
        overrides.docsList ?? [
          { id: "doc1", title: "Alpha", owner: "ada", slug: "alpha", role: "owner", modified: 5000, expires: 9000, path: "/tmp/a" },
          { id: "doc2", title: "Beta", owner: "ada", slug: "beta", role: "editor", modified: 4000 },
        ],
      create: async () => !overrides.makeDocFails,
      seed: async () => true,
      keep: async () => {},
      rename: async () => overrides.renameResult ?? { ok: true },
      delete: async () => overrides.deleteResult ?? true,
      paths: async () => overrides.paths ?? ["index.html", "old.css"],
      write: async (_d: unknown, files: Record<string, FileData>, remove: string[]) => {
        overrides.onWrite?.(files, remove);
        return overrides.writeResult ?? { written: Object.keys(files), refused: [] };
      },
      fetch: async () => new Response(JSON.stringify({ ok: true, content: [{ type: "text", text: "ok" }] }), { status: 200 }),
    },
  } as unknown as Platform;
  return {
    dir: dir as unknown as Caller["dir"],
    who: {
      login: overrides.login ?? "ada",
      ...(overrides.onlyDoc ? { onlyDoc: overrides.onlyDoc } : {}),
      ...(overrides.via ? { via: overrides.via } : {}),
    },
    ...(overrides.name ? { name: overrides.name } : {}),
    ...(overrides.origin !== undefined ? (overrides.origin ? { origin: overrides.origin } : {}) : { origin: "https://erga.example" }),
    ...(overrides.here ? { here: overrides.here } : {}),
    ...(overrides.token ? { token: overrides.token as Caller["token"] } : {}),
    platform,
  };
}

// ================================================================ 1. Document Operations (server/operations/documents.ts)

type DocsDeepCase =
  | "guide-and-whoami"
  | "list-save-delete-archive-request"
  | "create-and-share"
  | "write-decode-and-security"
  | "revoke-and-addfile-limits";

defineOracle<DocsDeepCase>({
  id: "api.ops.documents-deep",
  owns: ["server/operations/documents.ts"],
  law: {
    id: "API-DOCS-DEEP-01",
    statement:
      "DOCUMENT_OPERATIONS enforce guideFor roles, whoami pagination & onlyDoc redaction, list_documents admin/view/filter bounds, create/save/delete/share/revoke validations, and safe decodeFiles (no __proto__ mutation, MAX_FILES enforced on blobs).",
    authority: "server/operations/documents.ts",
  },
  histories: {
    enumerated: [
      { name: "guide-and-whoami", history: "guide-and-whoami" },
      { name: "list-save-delete-archive-request", history: "list-save-delete-archive-request" },
      { name: "create-and-share", history: "create-and-share" },
      { name: "write-decode-and-security", history: "write-decode-and-security" },
      { name: "revoke-and-addfile-limits", history: "revoke-and-addfile-limits" },
    ],
  },
  states: [
    "guide-and-whoami",
    "list-save-delete-archive-request",
    "create-and-share",
    "write-decode-and-security",
    "revoke-and-addfile-limits",
  ],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (kind, observe) => {
        observe("reach", kind);

        if (kind === "guide-and-whoami") {
          const gAdmin = await guideFor(makeDocCaller({ name: "Ada", actsAsAdmin: true, isAdmin: true, accessMode: true }));
          const gPlain = await guideFor(makeDocCaller({ origin: "" }));
          const gLockedAccess = await guideFor(makeDocCaller({ isAdmin: true, actsAsAdmin: false, accessMode: true, onlyDoc: "d9" }));
          const gLockedOauth = await guideFor(makeDocCaller({ isAdmin: true, actsAsAdmin: false, accessMode: false, origin: "" }));
          const skillRes = await opOf("skill").run({}, makeDocCaller());
          const whoWide = (await opOf("whoami").run(
            { limit: 1, offset: 1 },
            makeDocCaller({
              name: "Ada",
              via: "mcp",
              accessMode: false,
              token: { id: "t1", label: "CLI", scope: "all", docId: "doc1", expires: 9000 },
            })
          )) as Record<string, unknown>;
          const whoScoped = (await opOf("whoami").run({}, makeDocCaller({ onlyDoc: "doc1", origin: "" }))) as Record<string, unknown>;
          const tokens = whoWide.tokens as Record<string, unknown>[];
          const apiKeys = whoWide.apiKeys as Record<string, unknown>[];
          const ok =
            gAdmin.includes("Erga (https://erga.example) as Ada (ada)") &&
            gAdmin.includes("the server too") &&
            gAdmin.includes("erga-bridge") &&
            gAdmin.includes("example/erga") &&
            gPlain.startsWith("Erga as ada (ada):") &&
            !gPlain.includes("the server too") &&
            !gPlain.includes("no admin power") &&
            !gPlain.includes("one document only") &&
            gLockedAccess.includes("Documents only access") &&
            gLockedAccess.includes("one document only (id d9)") &&
            gLockedOauth.includes("no admin power") &&
            !gLockedOauth.includes("erga-bridge") &&
            typeof skillRes === "string" &&
            whoWide.name === "Ada" &&
            whoWide.server === "https://erga.example" &&
            whoWide.via === "mcp" &&
            whoWide.pastedTokens === true &&
            whoWide.moreTokens === 2 &&
            tokens[0]?.yours === true &&
            tokens[0]?.document === "doc1" &&
            typeof apiKeys[0]?.unreadable === "string" &&
            whoScoped.tokens === undefined &&
            whoScoped.apiKeys === undefined &&
            whoScoped.server === undefined;
          observe("result", { ok });
          return;
        }

        if (kind === "list-save-delete-archive-request") {
          const listOp = opOf("list_documents");
          const nonAdminAll = await expectOpErr(() => listOp.run({ all: true }, makeDocCaller()), 403, "admin power");
          const adminAll = (await listOp.run({ all: true, query: "x", limit: 10 }, makeDocCaller({ actsAsAdmin: true }))) as {
            moreDocuments: number;
          };
          const listMine = (await listOp.run({ query: "alpha", limit: 1 }, makeDocCaller({ here: "doc1" }))) as {
            documents: Record<string, unknown>[];
            moreDocuments: number;
          };
          const listAllMine = (await listOp.run({ limit: 1, scratch: true }, makeDocCaller())) as {
            documents: Record<string, unknown>[];
            moreDocuments: number;
          };
          const listArch = (await listOp.run({ archived: true }, makeDocCaller({ origin: "" }))) as {
            documents: Record<string, unknown>[];
          };
          const saveOp = opOf("save_document");
          const saveNoOwner = await expectOpErr(() => saveOp.run({ document: "/ada/notes" }, makeDocCaller({ mayDelete: false })), 403);
          const saveNotScratch = await expectOpErr(() => saveOp.run({ document: "/ada/notes" }, makeDocCaller()), 409, "saved already");
          const scratchDoc = { id: "doc1", owner: "ada", slug: "notes", title: "Temp", scratch: true, titleSet: false };
          const saveBadRename = await expectOpErr(
            () =>
              saveOp.run(
                { document: "/ada/notes", title: "New" },
                makeDocCaller({ doc: scratchDoc, renameResult: { ok: false, error: "bad" } })
              ),
            400,
            "bad"
          );
          const saveOk = (await saveOp.run({ document: "/ada/notes", title: "Kept" }, makeDocCaller({ doc: scratchDoc }))) as {
            saved?: unknown;
          };
          const delOp = opOf("delete_document");
          const delAskNamed = delOp.asks?.({ document: "/ada/notes" }) ?? "";
          const delAskHere = delOp.asks?.({}) ?? "";
          const delHere = await expectOpErr(
            () => delOp.run({ document: "/ada/notes" }, makeDocCaller({ here: "doc1" })),
            409,
            "documents list"
          );
          let removedId: string | null = null;
          await delOp.run(
            { document: "/ada/notes" },
            makeDocCaller({
              deleteResult: false,
              onRemove: (id) => {
                removedId = id;
              },
            })
          );
          const archRes = (await opOf("archive_document").run({ document: "/ada/notes" }, makeDocCaller())) as Record<string, unknown>;
          const unarchRes = (await opOf("unarchive_document").run({ document: "/ada/notes" }, makeDocCaller())) as Record<string, unknown>;
          const reqOp = opOf("request_access");
          const reqAlready = await expectOpErr(() => reqOp.run({ document: "/ada/notes" }, makeDocCaller({ mayOpen: true })), 409);
          const reqOk = (await reqOp.run({ document: "/ada/notes" }, makeDocCaller({ mayOpen: false }))) as { asked: string };
          const ok =
            nonAdminAll &&
            adminAll.moreDocuments === 4 &&
            listMine.documents.length === 1 &&
            listMine.documents[0]?.here === true &&
            listMine.documents[0]?.onDisk === "/tmp/a" &&
            listMine.documents[0]?.url === "https://erga.example/ada/alpha" &&
            listAllMine.moreDocuments === 1 &&
            listArch.documents[0]?.url === undefined &&
            saveNoOwner &&
            saveNotScratch &&
            saveBadRename &&
            saveOk.saved != null &&
            delAskNamed.includes("/ada/notes") &&
            delAskHere.includes("document open on the page") &&
            delHere &&
            removedId === "doc1" &&
            "archived" in archRes &&
            "unarchived" in unarchRes &&
            reqAlready &&
            reqOk.asked === "ada";
          observe("result", { ok });
          return;
        }

        if (kind === "create-and-share") {
          const createOp = opOf("create_document");
          const scratchSlugErr = await expectOpErr(() => createOp.run({ scratch: true, slug: "my-slug" }, makeDocCaller()), 400);
          const bothTmplFrom = await expectOpErr(() => createOp.run({ template: "slides", from: "/ada/notes" }, makeDocCaller()), 400);
          const badTmpl = await expectOpErr(() => createOp.run({ template: "does-not-exist" }, makeDocCaller()), 400);
          const noIndex = await expectOpErr(() => createOp.run({ files: { "a.css": "body{}" } }, makeDocCaller()), 400, "no page");
          const badIndexExt = await expectOpErr(() => createOp.run({ files: { "a.css": "body{}" }, index: "a.css" }, makeDocCaller()), 400);
          const missingIndex = await expectOpErr(
            () => createOp.run({ files: { "a.html": "<p/>" }, index: "b.html" }, makeDocCaller()),
            400
          );
          const badIndexType = await expectOpErr(() => createOp.run({ files: { "index.html": "<p/>" }, index: 42 }, makeDocCaller()), 400);
          const badTitleType = await expectOpErr(() => createOp.run({ files: { "index.html": "<p/>" }, title: 99 }, makeDocCaller()), 400);
          const blobOnCreate = await expectOpErr(
            () => createOp.run({ files: { "index.html": "<p/>", "a.bin": { blob: "a".repeat(64) } } }, makeDocCaller()),
            400,
            "takes no"
          );
          const makeFail = await expectOpErr(
            () => createOp.run({ files: { "index.html": "<p/>" } }, makeDocCaller({ makeDocFails: true })),
            500
          );
          const createdScratch = (await createOp.run(
            { scratch: true, files: { "index.html": { text: "<p>hi</p>" }, "a.bin": { base64: "QUFB" } } },
            makeDocCaller()
          )) as { expires?: string; page: string };
          const shareOp = opOf("share_document");
          const shareAskWildcard = shareOp.asks?.({ document: "/ada/notes", login: "*", role: "viewer" }) ?? "";
          const shareAskNone = shareOp.asks?.({ document: "/ada/notes", login: "*", role: "none" });
          const shareEmpty = await expectOpErr(() => shareOp.run({ document: "/ada/notes" }, makeDocCaller()), 400);
          const shareHalf = await expectOpErr(() => shareOp.run({ document: "/ada/notes", login: "bob" }, makeDocCaller()), 400);
          const shareAdminOff = await expectOpErr(
            () => shareOp.run({ document: "/ada/notes", llm_api: true }, makeDocCaller({ llmEnabled: false })),
            409
          );
          const shareNoKey = await expectOpErr(
            () => shareOp.run({ document: "/ada/notes", llm_api_model: "gpt-6-luna" }, makeDocCaller({ llmModels: ["haiku"] })),
            409,
            "no API key"
          );
          const shareModelOff = await expectOpErr(
            () => shareOp.run({ document: "/ada/notes", llm_api_model: "sonnet" }, makeDocCaller({ llmModels: ["haiku"] })),
            409
          );
          let sharedRole: string | null | undefined;
          let setLlm: { on: boolean; model: string; who: string } | null = null;
          const sharedOut = (await shareOp.run(
            { document: "/ada/notes", login: "@bob", role: "none", llm_api: true, llm_api_who: "all" },
            makeDocCaller({
              onShare: (_l, r) => (sharedRole = r),
              onLlmSet: (s) => (setLlm = s),
            })
          )) as { permissions?: unknown[]; llmApi?: { note?: string } };
          const viewerNoteOff = await viewersOf(makeDocCaller({ llmEnabled: false }), {
            id: "doc1",
            owner: "ada",
            slug: "notes",
            title: "N",
          } as never);
          const acc = await accessOf(makeDocCaller(), { id: "doc1", owner: "ada", slug: "notes", title: "N" } as never);
          const ok =
            scratchSlugErr &&
            bothTmplFrom &&
            badTmpl &&
            noIndex &&
            badIndexExt &&
            missingIndex &&
            badIndexType &&
            badTitleType &&
            blobOnCreate &&
            makeFail &&
            createdScratch.page === "index.html" &&
            (createdScratch.expires ?? "").includes("save_document") &&
            shareAskWildcard == "Share /ada/notes with everyone who can sign in to this server (viewer)" &&
            shareAskNone === null &&
            shareEmpty &&
            shareHalf &&
            shareAdminOff &&
            shareNoKey &&
            shareModelOff &&
            sharedRole === null &&
            setLlm !== null &&
            (sharedOut.llmApi?.note ?? "").includes("sign in first") &&
            viewerNoteOff.llmApi.note !== undefined &&
            acc.notUsers.includes("bob") &&
            acc.requests.length === 1 &&
            acc.organization === null &&
            !("anyoneWithLink" in acc);
          observe("result", { ok });
          return;
        }

        if (kind === "write-decode-and-security") {
          const writeOp = opOf("write");
          const neitherErr = await expectOpErr(() => writeOp.run({ document: "/ada/notes" }, makeDocCaller()), 400);
          const bothErr = await expectOpErr(
            () => writeOp.run({ document: "/ada/notes", path: "a.txt", files: { "b.txt": "x" } }, makeDocCaller()),
            400
          );
          const emptyFilesErr = await expectOpErr(() => writeOp.run({ document: "/ada/notes", files: {} }, makeDocCaller()), 400);
          const arrayFilesErr = await expectOpErr(() => writeOp.run({ document: "/ada/notes", files: [] }, makeDocCaller()), 400);
          const badBase64Err = await expectOpErr(
            () => writeOp.run({ document: "/ada/notes", files: { "a.bin": { base64: "%%%notbase64" } } }, makeDocCaller()),
            400
          );
          const badBlobHex = await expectOpErr(
            () => writeOp.run({ document: "/ada/notes", files: { "a.bin": { blob: "xyz" } } }, makeDocCaller()),
            400
          );
          const badValErr = await expectOpErr(() => writeOp.run({ document: "/ada/notes", files: { "a.txt": 123 } }, makeDocCaller()), 400);
          const oneFileRes = await writeOp.run({ document: "/ada/notes", path: "a.txt", content: "hi" }, makeDocCaller());
          let capturedFiles: Record<string, FileData> | null = null;
          let capturedRemove: string[] = [];
          const writeRes = (await writeOp.run(
            {
              document: "/ada/notes",
              replace: true,
              files: { "index.html": "<p>new</p>", "img.bin": { blob: "a".repeat(64), size: 12 } },
            },
            makeDocCaller({
              writeResult: { written: ["index.html"], refused: [], waiting: [{ path: "img.bin", sha256: "a".repeat(64), size: 12 }] },
              onWrite: (f, r) => {
                capturedFiles = f;
                capturedRemove = r;
              },
            })
          )) as { upload?: string };
          // Adversarial 1: __proto__ key with { blob } must NOT mutate prototype and must be an own enumerable key
          let protoCaptured: Record<string, FileData> | null = null;
          const protoPayload = JSON.parse(`{"__proto__":{"blob":"${"b".repeat(64)}","size":10}}`);
          await writeOp.run({ document: "/ada/notes", files: protoPayload }, makeDocCaller({ onWrite: (f) => (protoCaptured = f) }));
          const protoOwn = protoCaptured != null && Object.hasOwn(protoCaptured, "__proto__");
          const protoUnmutated = protoCaptured != null && Object.getPrototypeOf(protoCaptured) === Object.prototype;
          // Adversarial 2: >2000 blob refs must hit MAX_FILES (413), not bypass limit
          const tooManyBlobs: Record<string, { blob: string; size: number }> = {};
          const h = "c".repeat(64);
          for (let i = 0; i <= 2000; i++) tooManyBlobs[`f${i}.bin`] = { blob: h, size: 1 };
          const blobsCapped413 = await expectOpErr(
            () => writeOp.run({ document: "/ada/notes", files: tooManyBlobs }, makeDocCaller()),
            413
          );
          const ok =
            neitherErr &&
            bothErr &&
            emptyFilesErr &&
            arrayFilesErr &&
            badBase64Err &&
            badBlobHex &&
            badValErr &&
            oneFileRes != null &&
            capturedFiles != null &&
            JSON.stringify(capturedRemove) === '["old.css"]' &&
            (writeRes.upload ?? "").includes("curl -T") &&
            protoOwn &&
            protoUnmutated &&
            blobsCapped413;
          observe("result", { ok });
          return;
        }

        // revoke-and-addfile-limits
        const revOp = opOf("revoke");
        const askKey = revOp.asks?.({ api_key: "anthropic" }) ?? "";
        const askTok = revOp.asks?.({ token: "t1" }) ?? "";
        const revBoth = await expectOpErr(() => revOp.run({ token: "t1", api_key: "anthropic" }, makeDocCaller()), 400);
        const revNone = await expectOpErr(() => revOp.run({}, makeDocCaller()), 400);
        const revKey = (await revOp.run({ api_key: "anthropic" }, makeDocCaller())) as { removed: string };
        const revMissing = await expectOpErr(() => revOp.run({ token: "t9" }, makeDocCaller({ revokeOk: false })), 404);
        const revOk = (await revOp.run({ token: "t1" }, makeDocCaller())) as { revoked: string };
        const badPath = (() => {
          try {
            cleanFilePath("../etc/passwd");
            return false;
          } catch (e) {
            return e instanceof OperationError && e.status === 400;
          }
        })();
        const overFile = (() => {
          try {
            addFile({}, "big.bin", new Uint8Array(2_000_001), 0);
            return false;
          } catch (e) {
            return e instanceof OperationError && e.status === 413;
          }
        })();
        const overTotal = (() => {
          try {
            addFile({}, "a.bin", new Uint8Array(10), 50_000_000);
            return false;
          } catch (e) {
            return e instanceof OperationError && e.status === 413;
          }
        })();
        const ok =
          askKey.includes("API key") &&
          askTok.includes("Revoke the token") &&
          revBoth &&
          revNone &&
          revKey.removed === "anthropic" &&
          revMissing &&
          revOk.revoked === "t1" &&
          badPath &&
          overFile &&
          overTotal;
        observe("result", { ok });
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("API-DOCS-DEEP-01", "result", res, exp, "DOCUMENT_OPERATIONS check failed") ?? pass;
  },
  determinism: true,
});

// ================================================================ 2. Shared Parts Operations (server/operations/shared.ts)

type SharedDeepCase = "ls-and-read" | "grep-and-tool" | "copy-blobs-and-dirs" | "proto-key-rejection";

defineOracle<SharedDeepCase>({
  id: "api.ops.shared-deep",
  owns: ["server/operations/shared.ts"],
  law: {
    id: "API-SHARED-DEEP-01",
    statement:
      "lsShared, readShared, grepShared, copyShared, and sharedTool uphold directory/glob filtering, byte/match caps, blob deduplication, read-only guards, and reject Object.prototype keys as 404 without asset fetches.",
    authority: "server/operations/shared.ts",
  },
  histories: {
    enumerated: [
      { name: "ls-and-read", history: "ls-and-read" },
      { name: "grep-and-tool", history: "grep-and-tool" },
      { name: "copy-blobs-and-dirs", history: "copy-blobs-and-dirs" },
      { name: "proto-key-rejection", history: "proto-key-rejection" },
    ],
  },
  states: ["ls-and-read", "grep-and-tool", "copy-blobs-and-dirs", "proto-key-rejection"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (kind, observe) => {
        observe("reach", kind);
        const manifest = {
          version: "test",
          files: {},
          shared: {
            "ui/theme.css": { sha256: "1".repeat(64), size: 40, type: "text/css", about: "Theme styles" },
            "ui/big.txt": { sha256: "2".repeat(64), size: 60_000, type: "text/plain" },
            "ui/extra.txt": { sha256: "3".repeat(64), size: 20, type: "text/plain" },
            "libs/room.js": { sha256: "4".repeat(64), size: 1200, type: "application/javascript", library: true, about: "Room lib" },
            "assets/font.woff2": { sha256: "5".repeat(64), size: 8, type: "font/woff2", at: "/_erga/shared/font.woff2" },
          },
        };
        useAssets(manifest as never);
        let assetFetches = 0;
        let writtenFiles: Record<string, FileData> = {};
        let failAsset = false;
        let blobHit = false;
        const makeSharedCaller = (opts: { origin?: string; here?: string; withBlobs?: boolean } = {}): Caller => {
          const base = makeDocCaller({
            origin: opts.origin,
            here: opts.here,
            paths: ["vendor/old.txt", "ui/theme.css"],
            writeResult: { written: ["ui/theme.css", "assets/font.woff2"], refused: [{ path: "locked.bin", why: "locked" }] },
            onWrite: (f) => {
              writtenFiles = f;
            },
          });
          (base.platform as unknown as Record<string, unknown>).assets = async (req: Request) => {
            assetFetches++;
            if (failAsset) return new Response("nope", { status: 404 });
            const p = new URL(req.url).pathname;
            if (p.endsWith("theme.css")) return new Response("body { color: red; }\n.long-" + "x".repeat(320), { status: 200 });
            if (p.endsWith("big.txt")) return new Response(`${"a".repeat(30)}\n`.repeat(2000), { status: 200 });
            if (p.endsWith("extra.txt")) return new Response("match\n".repeat(120), { status: 200 });
            if (p.endsWith("font.woff2")) return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
            return new Response("not found", { status: 404 });
          };
          (base.platform as unknown as Record<string, unknown>).blobs =
            opts.withBlobs === false
              ? undefined
              : () => ({
                  head: async () => (blobHit ? { size: 8 } : null),
                  put: async () => {},
                  get: async () => null,
                });
          return base;
        };

        try {
          if (kind === "ls-and-read") {
            const c = makeSharedCaller();
            const cNoOrig = makeSharedCaller({ origin: "" });
            const lsRoot = lsShared({ path: "./" }, c);
            const lsSlash = lsShared({ path: "///" }, cNoOrig);
            const lsUi = lsShared({ path: "ui", glob: "*.css" }, c);
            const lsMissing = await expectOpErr(async () => lsShared({ path: "nope" }, c), 404);
            const rLib = await readShared({ path: "libs/room.js" }, c);
            const rBin = await readShared({ path: "assets/font.woff2" }, c);
            const rTxt = await readShared({ path: "/ui/theme.css", offset: 1, limit: 1 }, c);
            const rGlob = await readShared({ path: "ui/*" }, c);
            const rGlobNone = await expectOpErr(() => readShared({ path: "none/*.md" }, c), 404);
            const rMissing = await expectOpErr(() => readShared({ path: "nope.txt" }, c), 404);
            const ok =
              lsRoot.title === "Erga's shared parts" &&
              lsRoot.url === "https://erga.example/erga/shared" &&
              lsSlash.url === undefined &&
              lsRoot.entries.some((e) => e.kind === "library") &&
              lsRoot.entries.some((e) => e.kind === "file") &&
              lsUi.entries.length === 1 &&
              lsUi.entries[0]?.path === "ui/theme.css" &&
              lsMissing &&
              rLib[0]?.type === "text" &&
              rLib[0].text.includes("can't be copied") &&
              rBin[0]?.type === "text" &&
              rBin[0].text.includes("isn't text") &&
              rTxt[0]?.type === "text" &&
              rTxt[0].text.includes("body { color: red; }") &&
              rGlob[0]?.type === "text" &&
              rGlob[0].text.includes("not shown. Read it by its path.") &&
              rGlobNone &&
              rMissing;
            observe("result", { ok });
            return;
          }

          if (kind === "grep-and-tool") {
            const c = makeSharedCaller();
            const badRe = await expectOpErr(() => grepShared({ pattern: "[" }, c), 400, "bad pattern");
            const lit = await grepShared({ pattern: "{ color", literal: true, ignoreCase: true, glob: "ui/*.css" }, c);
            const longCut = await grepShared({ pattern: "long-" }, c);
            const capped100 = await grepShared({ pattern: "match" }, c);
            const noMatch = await grepShared({ pattern: "zzzz-no-match" }, c);
            const viaRead = await sharedTool("read", { path: "ui/theme.css" }, c);
            const viaGrep = await sharedTool("grep", { pattern: "color" }, c);
            const refusedEdit = await expectOpErr(async () => sharedTool("edit", {}, c), 403);
            const ok =
              badRe &&
              lit[0]?.type === "text" &&
              lit[0].text.includes("ui/theme.css:1:") &&
              longCut[0]?.type === "text" &&
              longCut[0].text.includes("…") &&
              capped100[0]?.type === "text" &&
              capped100[0].text.includes("[First 100 matches.]") &&
              noMatch[0]?.type === "text" &&
              noMatch[0].text === "No matches." &&
              viaRead.length === 1 &&
              viaGrep.length === 1 &&
              refusedEdit;
            observe("result", { ok });
            return;
          }

          if (kind === "copy-blobs-and-dirs") {
            const c = makeSharedCaller();
            const noDst = await expectOpErr(() => copyShared({ from: "ui/theme.css" }, c), 400);
            const noSrc = await expectOpErr(() => copyShared({ from: "nope", to_document: "/ada/notes" }, c), 404);
            // Copy with existing blob in store (head hit)
            blobHit = true;
            const rHit = await copyShared({ from: "assets/font.woff2", to: "vendor", to_document: "/ada/notes" }, c);
            const hitFile = writtenFiles["vendor/font.woff2"] as { hash?: string } | undefined;
            // Copy without blob store (raw Uint8Array) + here fallback
            blobHit = false;
            const rRaw = await copyShared(
              { from: "assets/font.woff2", to: "raw.woff2" },
              makeSharedCaller({ here: "doc1", withBlobs: false })
            );
            const rawFile = writtenFiles["raw.woff2"];
            // Copy binary with asset fetch failure -> 404
            failAsset = true;
            const rFail = await expectOpErr(
              () => copyShared({ from: "assets/font.woff2", to: "f.woff2", to_document: "/ada/notes" }, c),
              404
            );
            failAsset = false;
            // Copy whole folder "." into "." -> excludes library, computes replaced & refused
            const rAll = await copyShared({ from: ".", to: "./", to_document: "/ada/notes" }, c);
            const ok =
              noDst &&
              noSrc &&
              hitFile?.hash === "5".repeat(64) &&
              rHit.from.address === "/erga/shared" &&
              rawFile instanceof Uint8Array &&
              rRaw.written.length > 0 &&
              rFail &&
              !("libs/room.js" in writtenFiles) &&
              rAll.replaced.includes("ui/theme.css") &&
              (rAll.refused?.some((r) => r.path === "locked.bin") ?? false);
            observe("result", { ok });
            return;
          }

          // proto-key-rejection: Object.prototype keys must throw 404 immediately with ZERO asset fetches!
          const c = makeSharedCaller();
          assetFetches = 0;
          const rCtor = await expectOpErr(() => readShared({ path: "constructor" }, c), 404);
          const rToStr = await expectOpErr(() => readShared({ path: "toString" }, c), 404);
          const ok = rCtor && rToStr && assetFetches === 0;
          observe("result", { ok });
        } finally {
          useAssets(null);
        }
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("API-SHARED-DEEP-01", "result", res, exp, "shared operations check failed") ?? pass;
  },
  determinism: true,
});
