// Deep behavioral checks for server/operations/documents.ts wired into ops-docs-files-laws.ts.

import * as Effect from "effect/Effect";
import { ADMIN_OFF, ANYONE, modelOff } from "../../../server/directory/index.ts";
import { accessOf, addFile, DOCUMENT_OPERATIONS, guideFor, guideForToolCall, viewersOf } from "../../../server/operations/documents.ts";
import { OperationError, runOperation, type Caller, type Operation } from "../../../server/operations/operation.ts";
import { DEFAULT_PAGE_LLM_MODEL, MODELS } from "../../../shared/models.ts";
import guide from "../../../templates/AGENTS.md" with { type: "text" };
import { ROOT, server } from "../../../tests/helpers/app.ts";
import { disposeServer } from "./fixtures.ts";

export const docOp = (name: string): Operation => {
  const found = DOCUMENT_OPERATIONS.find((o) => o.name === name);
  if (!found) throw new Error(`missing doc op ${name}`);
  return found;
};

const askText = (op: Operation, args: Record<string, unknown>): string | null => op.asks!(args);

export function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

export async function safe(
  fn: () => Promise<unknown>
): Promise<{ ok: true; value: unknown } | { ok: false; status: number | null; message: string }> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    if (err instanceof OperationError) return { ok: false, status: err.status, message: err.message };
    return { ok: false, status: null, message: err instanceof Error ? err.message : String(err) };
  }
}

export async function runDocumentsGuideWhoamiListChecks(): Promise<void> {
  const s = server();
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.signedIn("bob", "Bob", { create: true });
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
    const doc1 = (await s.dir.add({ id: "d1111111", owner: "ada", title: "One", slug: "one", created: 1000 })).doc;
    await s.dir.add({ id: "d2222222", owner: "ada", title: "Two", slug: "two", created: 2000 });
    await s.dir.add({ id: "d3333333", owner: "bob", title: "Three", slug: "three", created: 3000 });

    const ada: Caller = { dir: s.dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT, platform: s.platform };
    const bob: Caller = { dir: s.dir, who: { login: "bob" }, name: "Bob", origin: ROOT, platform: s.platform };

    // 1. guideFor / skill: unlocked admin, locked admin (accessMode vs non-access), onlyDoc, origin/no-origin, gated repo, topic guides
    const gAdmin = (await runOperation(docOp("skill"), {}, ada)) as string;
    assert(
      gAdmin.includes(`## Remote MCP (${ROOT})`) &&
        gAdmin.includes("Acting as Ada (ada) — admin power.") &&
        gAdmin.includes("Pass `op` explicitly") &&
        gAdmin.includes("target documents with `document`") &&
        gAdmin.includes("curl -fsSL") &&
        gAdmin.includes("# Erga documents"),
      "guideFor admin unlocked"
    );
    assert(!gAdmin.includes(guide.trim()), "wide remote MCP manual omits unconditional text-editor rules");
    assert(!gAdmin.includes("without admin power") && !gAdmin.includes("document token"), "guideFor admin omits locked/onlyDoc");

    const topicPageApi = (await runOperation(docOp("skill"), { topic: "page-api" }, ada)) as string;
    const topicSteps = (await runOperation(docOp("skill"), { topic: "steps" }, ada)) as string;
    const topicLlm = (await runOperation(docOp("skill"), { topic: "llm-api" }, ada)) as string;
    assert(
      topicPageApi.includes("ergaEditor.call") &&
        topicPageApi.includes("# Custom page APIs") &&
        topicSteps.includes("/erga/steps.js") &&
        topicLlm.includes("window.ergaLLM"),
      "skill(topic=page-api|steps|llm-api) returns extension guides"
    );

    // Embedded sub-page in `document` (/ada/canvas/notes.html) and `onlyDoc` sub-page fallback both resolve sub-page text-editor mode!
    const canvasMade = (await runOperation(docOp("create_document"), { template: "canvas", title: "Board" }, ada)) as {
      id: string;
      address: string;
    };
    await runOperation(
      docOp("write"),
      { document: canvasMade.id, path: "notes.html", content: "<!doctype html><h1>Notes</h1><p>Hi</p>" },
      ada
    );
    const subSeen = new Set<string>();
    const subInjected = await guideForToolCall({
      op: "read",
      args: { document: `${canvasMade.address}/notes.html?edit` },
      result: [{ type: "text", text: "ok" }],
      caller: ada,
      seenFor: () => subSeen,
    });
    assert(
      !!subInjected?.text.includes("# Erga text editor") && !!subInjected?.text.includes("# Template: Canvas"),
      "guideForToolCall splits embedded sub-page path from document ref"
    );
    const onlyDocSeen = new Set<string>(["template:canvas"]);
    const onlyDocSub = await guideForToolCall({
      op: "read",
      args: { path: "notes.html" },
      result: [{ type: "text", text: "ok" }],
      caller: { ...ada, who: { login: "ada", onlyDoc: canvasMade.id } },
      seenFor: () => onlyDocSeen,
    });
    assert(
      !!onlyDocSub?.text.includes("# Erga text editor") && !onlyDocSub?.text.includes("# Template: Canvas"),
      "guideForToolCall injects text-editor guide for onlyDoc token touching a text-editor sub-page"
    );
    await s.dir.remove(canvasMade.id);

    const gNoOrigin = await guideFor({
      ...bob,
      name: undefined,
      origin: undefined,
      platform: undefined,
      who: { login: "bob", onlyDoc: doc1.id },
    });
    assert(
      gNoOrigin.includes(`Acting as bob (bob) — document token for id ${doc1.id}, shares only by name.`) &&
        !gNoOrigin.includes("— admin power") &&
        !gNoOrigin.includes("without admin power") &&
        !gNoOrigin.includes("Documents only access") &&
        !gNoOrigin.includes("curl -fsSL") &&
        gNoOrigin.split(guide.trim()).length === 2,
      "guideFor non-admin no origin + no platform + onlyDoc includes document text-editor guide once"
    );

    const gLockedOauth = await guideFor({ ...ada, who: { login: "ada", admin: false } });
    assert(
      gLockedOauth.includes("Connect an agent on an admin page") && !gLockedOauth.includes("— admin power"),
      "guideFor admin locked oauth"
    );

    const accessPlat = {
      ...s.platform,
      signIn: { mode: "gate" as const, at: "inside" as const, sso: { idp: "access" as const } },
    } as unknown as Caller["platform"];
    let repoCalls = 0;
    const repoDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      deploys: Object.assign(Object.create(Object.getPrototypeOf(s.dir.deploys)), s.dir.deploys, {
        repo: async () => {
          repoCalls++;
          return "github.com/example/erga";
        },
      }),
    });
    // Without origin, deploys.repo() is NOT called even on gated server
    await guideFor({ ...ada, origin: undefined, dir: repoDir, platform: accessPlat });
    assert(repoCalls === 0, "guideFor skips deploys.repo without origin");

    const gLockedAccess = await guideFor({ ...ada, dir: repoDir, platform: accessPlat, who: { login: "ada", admin: false } });
    assert(
      gLockedAccess.includes("Documents only access") && gLockedAccess.includes("github.com/example/erga"),
      "guideFor admin locked accessMode + gated repo"
    );
    // Gated with repo=null falls back to /bridge/install.sh
    const nullRepoDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      deploys: Object.assign(Object.create(Object.getPrototypeOf(s.dir.deploys)), s.dir.deploys, {
        repo: async () => null,
      }),
    });
    const gNullRepo = await guideFor({ ...ada, dir: nullRepoDir, platform: accessPlat });
    assert(gNullRepo.includes(`${ROOT}/bridge/install.sh`), "guideFor gated repo=null falls back to server installUrl");

    // 2. whoami: name/origin/via/token/yours/docId/offset/moreTokens/onlyDoc/unreadable personKeys
    const g1 = await s.platform.grants.make({ login: "ada", provider: "github", subject: "1" }, "Tok1", { scope: "documents" });
    const g2 = await s.platform.grants.make({ login: "ada", provider: "github", subject: "1" }, "Tok2", {
      scope: "document",
      docId: doc1.id,
    });
    const g3 = await s.platform.grants.make({ login: "ada", provider: "github", subject: "1" }, "Tok3", { scope: "documents" });

    const keyDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      personKeys: {
        list: async () => [
          { name: "anthropic", label: "Anthropic", set: true, last4: "9999", updated: 1000, unreadable: true },
          { name: "openai", label: "OpenAI", set: false, last4: null, updated: null, unreadable: false },
        ],
        clear: (_w: unknown, name: string) => Effect.sync(() => ({ name, label: "Anthropic" })),
      },
    });
    const wFull = (await runOperation(
      docOp("whoami"),
      { limit: 2, offset: 1 },
      {
        ...ada,
        dir: keyDir,
        who: { login: "ada", admin: true, via: "mcp" },
        token: {
          id: g2.id,
          label: "Tok2",
          scope: "document",
          docId: doc1.id,
          expires: 9_000_000_000_000,
          created: 1,
          lastUsed: null,
          login: "ada",
        },
      }
    )) as {
      name?: string;
      server?: string;
      via?: string;
      token?: { id: string; document?: string };
      tokens?: { id: string; document?: string; yours?: boolean }[];
      moreTokens?: number;
      apiKeys?: { name: string; unreadable?: string }[];
    };
    assert(wFull.name === "Ada" && wFull.server === ROOT && wFull.via === "mcp", "whoami name/server/via");
    assert(wFull.token?.id === g2.id && wFull.token.document === doc1.id, "whoami token with docId");
    assert(wFull.moreTokens === 0, `expected moreTokens 0 with total 3, offset 1, limit 2; got ${wFull.moreTokens}`);
    const tokYours = wFull.tokens!.find((t) => t.id === g2.id);
    const tokOther = wFull.tokens!.find((t) => t.id !== g2.id);
    assert(
      tokYours?.yours === true && tokYours.document === doc1.id && !("yours" in tokOther!) && !("document" in tokOther!),
      "whoami tokens yours & docId"
    );
    assert(
      String(wFull.apiKeys![0]!.unreadable).includes("Settings, Agent") && !("unreadable" in wFull.apiKeys![1]!),
      "whoami apiKeys unreadable toggle"
    );

    // whoami with token whose docId is null omits token.document
    const wTokNoDoc = (await runOperation(
      docOp("whoami"),
      {},
      {
        ...ada,
        token: {
          id: g1.id,
          label: "Tok1",
          scope: "documents",
          docId: null,
          expires: 9_000_000_000_000,
          created: 1,
          lastUsed: null,
          login: "ada",
        },
      }
    )) as { token?: Record<string, unknown> };
    assert(wTokNoDoc.token?.id === g1.id && !("document" in wTokNoDoc.token), "whoami token omits document when docId is null");

    // whoami without name/origin/via/token + with onlyDoc (narrow)
    const wNarrow = (await runOperation(
      docOp("whoami"),
      {},
      { ...ada, name: undefined, origin: undefined, who: { login: "ada", onlyDoc: doc1.id } }
    )) as Record<string, unknown>;
    assert(!("name" in wNarrow) && !("server" in wNarrow) && !("via" in wNarrow) && !("token" in wNarrow), "whoami omits absent fields");
    assert(!("tokens" in wNarrow) && !("apiKeys" in wNarrow) && !("pages" in wNarrow), "whoami onlyDoc omits wide fields");

    // 3. list_documents: all non-admin exact 403, all admin moreDocuments, scratch/archived/documents views, url/expires/onDisk/here
    const allNon = await safe(() => runOperation(docOp("list_documents"), { all: true }, bob));
    assert(
      !allNon.ok && allNon.status === 403 && allNon.message === "Only an admin with admin power can list everyone's documents (all).",
      "list_documents all non-admin exact 403"
    );
    const allLim = (await runOperation(docOp("list_documents"), { all: true, limit: 1 }, ada)) as {
      documents: unknown[];
      moreDocuments: number;
    };
    assert(allLim.documents.length === 1 && allLim.moreDocuments === 2, "list_documents all moreDocuments");

    const seenViews: string[] = [];
    const listPlat = {
      ...s.platform,
      docs: {
        ...s.platform.docs,
        list: async (_login: string, opts: { view: string }) => {
          seenViews.push(opts.view);
          return [
            { id: doc1.id, title: "One", owner: "ada", slug: "one", role: "owner", modified: 1000, expires: 5000, path: "/tmp/one" },
            { id: "d2222222", title: "Two", owner: "ada", slug: "two", role: "owner", modified: 2000, expires: null, path: null },
          ];
        },
      },
    } as unknown as Caller["platform"];
    const lDocs = (await runOperation(docOp("list_documents"), {}, { ...ada, platform: listPlat, here: doc1.id })) as {
      documents: Record<string, unknown>[];
    };
    assert(seenViews.at(-1) === "documents", "list_documents default view=documents");
    assert(
      lDocs.documents[0]!.url === `${ROOT}/ada/one` &&
        typeof lDocs.documents[0]!.expires === "string" &&
        lDocs.documents[0]!.onDisk === "/tmp/one" &&
        lDocs.documents[0]!.here === true,
      "list_documents fields present"
    );
    assert(
      !("expires" in lDocs.documents[1]!) && !("onDisk" in lDocs.documents[1]!) && !("here" in lDocs.documents[1]!),
      "list_documents fields omitted"
    );

    const lNoOrig = (await runOperation(docOp("list_documents"), { scratch: true }, { ...ada, origin: undefined, platform: listPlat })) as {
      documents: Record<string, unknown>[];
    };
    assert(seenViews.at(-1) === "scratch" && !("url" in lNoOrig.documents[0]!), "list_documents scratch view & no origin");
    await runOperation(docOp("list_documents"), { archived: true }, { ...ada, platform: listPlat });
    assert(seenViews.at(-1) === "archived", "list_documents archived view");

    // 4. archive / unarchive & revoke (asks + api_key + valid token)
    const arch = (await runOperation(docOp("archive_document"), { document: doc1.id }, ada)) as { archived: { id: string } };
    const unarch = (await runOperation(docOp("unarchive_document"), { document: doc1.id }, ada)) as { unarchived: { id: string } };
    assert(arch.archived.id === doc1.id && unarch.unarchived.id === doc1.id, "archive/unarchive");

    const revOp = docOp("revoke");
    assert(askText(revOp, { api_key: "anthropic" }) === "Remove your anthropic API key", "revoke asks api_key");
    assert(askText(revOp, { token: "t1" }) === "Revoke the token t1", "revoke asks token");
    const revNeither = await safe(() => runOperation(revOp, {}, ada));
    assert(
      !revNeither.ok && revNeither.message === "Give a token's id (token) or a provider (api_key): one of them.",
      "revoke neither exact 400"
    );
    const revKey = (await runOperation(revOp, { api_key: "anthropic" }, { ...ada, dir: keyDir })) as { removed: string; label: string };
    assert(revKey.removed === "anthropic" && revKey.label === "Anthropic", "revoke api_key");
    const revTok = (await runOperation(revOp, { token: g1.id }, ada)) as { revoked: string };
    assert(revTok.revoked === g1.id, "revoke token succeeds");
    void g3;
  } finally {
    await disposeServer(s);
  }
}

export async function runDocumentsCreateSaveShareWriteChecks(): Promise<void> {
  // 1. Direct addFile boundary checks (2MB single, 50MB total, 2000 files, UTF-8 bytes vs Uint8Array, writable/configurable)
  const out1: Record<string, unknown> = {};
  const t1 = addFile(out1 as never, "utf8.txt", "é", 0);
  const d1 = Object.getOwnPropertyDescriptor(out1, "utf8.txt");
  assert(t1 === 2 && d1?.writable === true && d1?.configurable === true, "addFile counts UTF-8 bytes & writable/configurable");
  const t2 = addFile(out1 as never, "bin.dat", new Uint8Array(10), t1);
  assert(t2 === 12, "addFile counts Uint8Array bytes");

  const twoMb = "a".repeat(2_000_000);
  const outMax: Record<string, unknown> = {};
  assert(addFile(outMax as never, "exact.txt", twoMb, 0) === 2_000_000, "exact 2MB file allowed");
  const overFile = await safe(async () => addFile({} as never, "big.txt", `${twoMb}x`, 0));
  assert(!overFile.ok && overFile.status === 413, "2MB+1 file -> 413");

  assert(addFile({} as never, "tot.txt", twoMb, 48_000_000) === 50_000_000, "exact 50MB total allowed");
  const overTot = await safe(async () => addFile({} as never, "tot.txt", "x", 50_000_000));
  assert(!overTot.ok && overTot.status === 413, "50MB+1 total -> 413");

  const many: Record<string, unknown> = {};
  for (let i = 0; i < 2000; i++) addFile(many as never, `f${i}.txt`, "x", i);
  assert(Object.keys(many).length === 2000, "2000 files allowed");
  const overCount = await safe(async () => addFile(many as never, "f2000.txt", "x", 2000));
  assert(!overCount.ok && overCount.status === 413, "2001 files -> 413");

  // 2. asks() for delete_document & share_document
  const delOp = docOp("delete_document");
  assert(askText(delOp, { document: "d1" }) === "Delete d1 for good", "delete_document asks named");
  assert(askText(delOp, {}) === "Delete the document open on the page for good", "delete_document asks unnamed");

  const shareOp = docOp("share_document");
  assert(
    askText(shareOp, { document: "d1", login: "bob", add_user: true }) === "Let bob sign in to this server, and share d1 with them",
    "share asks add_user"
  );
  assert(
    askText(shareOp, { document: "d1", login: "*", role: "viewer" }) === "Share d1 with everyone who can sign in to this server (viewer)",
    "share asks * role"
  );
  assert(
    askText(shareOp, { document: "d1", login: "*" }) === "Share d1 with everyone who can sign in to this server",
    "share asks * without role"
  );
  assert(askText(shareOp, { document: "d1", login: "*", role: "none" }) === null, "share asks * none -> null");
  assert(askText(shareOp, { document: "d1", login: "bob", role: "viewer" }) === null, "share asks person -> null");

  const s = server();
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.signedIn("bob", "Bob", { create: true });
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
    const doc = (await s.dir.add({ id: "cr111111", owner: "ada", title: "Src", slug: "src", created: 1000 })).doc;
    await s.platform.docs.create(doc, { "index.html": "<h1>Src</h1>", "a.txt": "hi" }, "index.html", { expires: null });
    await s.dir.share({ login: "ada", admin: true }, doc.id, "bob", "editor");

    const ada: Caller = { dir: s.dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT, platform: s.platform };
    const bob: Caller = { dir: s.dir, who: { login: "bob" }, name: "Bob", origin: ROOT, platform: s.platform };

    // 3. create_document: exact validation messages, blank template + from, uploaded files ({text}, {base64}, explicit index, non-string index/title/slug), startingFiles null 404, makeDoc null 500, expires text
    const createOp = docOp("create_document");
    const scSlug = await safe(() => runOperation(createOp, { scratch: true, slug: "s" }, ada));
    assert(!scSlug.ok && scSlug.message === "A scratch document's address is random until it's saved: no slug.", "scratch slug exact 400");
    const bothFT = await safe(() => runOperation(createOp, { template: "slides", from: doc.id }, ada));
    assert(!bothFT.ok && bothFT.message === "Give a template or a document to copy (from), not both.", "from+template exact 400");
    const badTpl = await safe(() => runOperation(createOp, { template: "nope" }, ada));
    assert(!badTpl.ok && badTpl.message.includes(", "), "bad template lists templates with comma");
    const badTitle = await safe(() => runOperation(createOp, { title: 123 }, ada));
    assert(!badTitle.ok && badTitle.message === "title must be a string.", "non-string title 400");
    const badSlug = await safe(() => runOperation(createOp, { slug: 123 }, ada));
    assert(!badSlug.ok && badSlug.message === "slug must be a string.", "non-string slug 400");
    const badFilesArr = await safe(() => runOperation(createOp, { files: [] }, ada));
    assert(
      !badFilesArr.ok && badFilesArr.status === 400 && badFilesArr.message === "files must be an object of paths to contents.",
      "array files exact 400"
    );
    const badFileNull = await safe(() => runOperation(createOp, { files: { "index.html": null } }, ada));
    assert(!badFileNull.ok && badFileNull.status === 400, "null file value 400 (no TypeError)");
    const badFileBlob = await safe(() => runOperation(createOp, { files: { "index.html": { blob: "a".repeat(64) } } }, ada));
    assert(
      !badFileBlob.ok && badFileBlob.status === 400 && badFileBlob.message.includes('a new document takes no {"blob"}'),
      "create_document rejects blob ref 400"
    );
    const badFileVal = await safe(() => runOperation(createOp, { files: { "index.html": 42 } }, ada));
    assert(!badFileVal.ok && badFileVal.status === 400, "invalid file value 400");
    const badIdxType = await safe(() => runOperation(createOp, { files: { "index.html": "<h1>x</h1>" }, index: 42 }, ada));
    assert(!badIdxType.ok && badIdxType.status === 400 && badIdxType.message === "index must be a path.", "non-string index 400");
    const noIdxFiles = await safe(() => runOperation(createOp, { files: { "a.css": "x", "b.js": "y" } }, ada));
    assert(!noIdxFiles.ok && noIdxFiles.message.includes("a.css, b.js"), "missing index lists files joined by comma");
    const missIdx = await safe(() => runOperation(createOp, { files: { "index.html": "<h1>x</h1>" }, index: "other.html" }, ada));
    assert(!missIdx.ok && missIdx.status === 400 && missIdx.message.includes("isn't among the files"), "missing named index 400");

    // Copy from doc with template="blank" (treated as no template!) -> includes from & expires ("unless someone edits it")
    const copied = (await runOperation(createOp, { template: "blank", from: doc.id }, ada)) as {
      id: string;
      from?: string;
      expires?: string;
    };
    assert(
      copied.from === doc.id && String(copied.expires).includes("unless someone edits it"),
      "create copy with blank template + expires text"
    );

    // Scratch doc expires text mentions save_document
    const scMade = (await runOperation(createOp, { scratch: true }, ada)) as { id: string; expires?: string; from?: string };
    assert(
      String(scMade.expires).includes("unless someone saves it (save_document)") && !("from" in scMade),
      "scratch expires text & omits from"
    );

    // Valid non-blank template ("slides") & uploaded scratch doc (has expires!) & uploaded default index.html
    const tplMade = (await runOperation(createOp, { template: "slides" }, ada)) as { id: string; files: string[] };
    assert(tplMade.id.length > 0 && tplMade.files.includes("index.html"), "create with valid template slides");
    const upScratch = (await runOperation(createOp, { scratch: true, files: { "index.html": "<h1>UpSc</h1>" } }, ada)) as {
      page: string;
      expires?: string;
    };
    assert(upScratch.page === "index.html" && typeof upScratch.expires === "string", "uploaded scratch keeps expires & default index.html");

    // Uploaded non-scratch doc with {text}, {base64} (with spaces), and explicit index="home.html" -> omits expires!
    const upMade = (await runOperation(
      createOp,
      {
        files: {
          "home.html": { text: "<h1>Home</h1>" },
          "pic.bin": { base64: " A Q I D " },
        },
        index: "home.html",
      },
      ada
    )) as { id: string; page: string; files: string[]; expires?: string };
    assert(
      upMade.page === "home.html" && upMade.files.includes("pic.bin") && !("expires" in upMade),
      "uploaded text+base64+index omits expires"
    );

    // startingFiles returns null (snapshot null) -> 404
    const noSnapPlat = {
      ...s.platform,
      docs: { ...s.platform.docs, snapshot: async () => null },
    } as unknown as Caller["platform"];
    const noCopy = await safe(() => runOperation(createOp, { from: doc.id }, { ...ada, platform: noSnapPlat }));
    assert(!noCopy.ok && noCopy.status === 404 && noCopy.message.includes("nothing there you can copy"), "startingFiles null -> 404");

    // makeDoc returns null (dir.add always says taken) -> 500
    const takenDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      add: async () => ({ doc: null, taken: true }),
    });
    const takenPlat = { ...s.platform, directory: takenDir } as unknown as Caller["platform"];
    const noSlot = await safe(() => runOperation(createOp, {}, { ...ada, dir: takenDir, platform: takenPlat }));
    assert(!noSlot.ok && noSlot.status === 500 && noSlot.message.includes("Couldn't pick an address"), "makeDoc null -> 500");

    // 4. save_document: non-owner 403, exact 409 on non-scratch, titleSet true vs false, rename error 400, fallback dir.get null & name null
    const saveOp = docOp("save_document");
    await s.dir.share({ login: "ada", admin: true }, scMade.id, "bob", "editor");
    const nonOwnerSave = await safe(() => runOperation(saveOp, { document: scMade.id }, bob));
    assert(!nonOwnerSave.ok && nonOwnerSave.status === 403 && nonOwnerSave.message.includes("Only its owner"), "save non-owner 403");
    const alreadySaved = await safe(() => runOperation(saveOp, { document: doc.id }, ada));
    assert(
      !alreadySaved.ok &&
        alreadySaved.status === 409 &&
        alreadySaved.message === "That document is saved already: it isn't a scratch document.",
      "save already saved exact 409"
    );

    const renameCalls: { person: { name: string }; patch: Record<string, unknown> }[] = [];
    const saveFailPlat = {
      ...s.platform,
      docs: {
        ...s.platform.docs,
        rename: async (_d: unknown, person: { name: string }, patch: Record<string, unknown>) => {
          renameCalls.push({ person, patch });
          return { ok: false as const, error: "bad rename" };
        },
      },
    } as unknown as Caller["platform"];
    const sc2 = (await runOperation(createOp, { scratch: true, title: "SetTitle" }, ada)) as { id: string };
    const saveFail = await safe(() => runOperation(saveOp, { document: sc2.id }, { ...ada, name: undefined, platform: saveFailPlat }));
    assert(!saveFail.ok && saveFail.status === 400 && saveFail.message === "bad rename", "save rename error 400");
    assert(renameCalls[0]!.person.name === "ada" && !("title" in renameCalls[0]!.patch), "save name fallback & titleSet omits title");

    // Scratch doc with titleSet=false sends title:null; explicit trimmed title sends title string & caller.name
    await safe(() => runOperation(saveOp, { document: scMade.id }, { ...ada, platform: saveFailPlat }));
    assert(
      renameCalls.at(-1)!.person.name === "Ada" && renameCalls.at(-1)!.patch.title === null,
      "save titleSet=false sends title:null & caller.name"
    );
    const scTrim = (await runOperation(createOp, { scratch: true }, ada)) as { id: string };
    await safe(() => runOperation(saveOp, { document: scTrim.id, title: "  Trimmed  " }, { ...ada, platform: saveFailPlat }));
    assert(renameCalls.at(-1)!.patch.title === "Trimmed", "save trims explicit title");

    // save forgets r.name.address when rename returns a new address
    const saveDeleted: string[] = [];
    const sc3 = (await runOperation(createOp, { scratch: true }, ada)) as { id: string };
    const fallPlat = {
      ...s.platform,
      edge: {
        ...s.platform.edge,
        cache: {
          match: async () => undefined,
          put: async () => {},
          delete: async (req: Request | string) => {
            saveDeleted.push(typeof req === "string" ? req : req.url);
            return true;
          },
        },
      },
      directory: Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, { get: async () => null }),
      docs: { ...s.platform.docs, rename: async () => ({ ok: true as const, name: undefined }) },
    } as unknown as Caller["platform"];
    const savedFall = (await runOperation(saveOp, { document: sc3.id }, { ...ada, platform: fallPlat })) as { saved: { id: string } };
    assert(savedFall.saved.id === sc3.id, "save fallback when dir.get null & name undefined");

    const sc4 = (await runOperation(createOp, { scratch: true }, ada)) as { id: string };
    saveDeleted.length = 0;
    const namedSavePlat = {
      ...fallPlat,
      docs: { ...s.platform.docs, rename: async () => ({ ok: true as const, name: { address: "/ada/custom-saved" } }) },
    } as unknown as Caller["platform"];
    await runOperation(saveOp, { document: sc4.id }, { ...ada, platform: namedSavePlat });
    assert(
      saveDeleted.some((u) => u.includes("custom-saved")),
      "save forgets r.name.address when returned"
    );

    // 5. delete_document: exact 409 on here, return value, docs.delete true vs false (directory.remove called only on false)
    const delHere = await safe(() => runOperation(delOp, { document: doc.id }, { ...ada, here: doc.id }));
    assert(!delHere.ok && delHere.status === 409 && delHere.message.includes("open on the user's page"), "delete here exact 409");

    const removedIds: string[] = [];
    const mkDelPlat = (deleted: boolean) =>
      ({
        ...s.platform,
        directory: Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
          remove: async (id: string) => {
            removedIds.push(id);
            return s.dir.remove(id);
          },
        }),
        docs: { ...s.platform.docs, delete: async () => deleted },
      }) as unknown as Caller["platform"];
    const dDel1 = (await s.dir.add({ id: "del11111", owner: "ada", title: "D1", slug: "d1", created: 1000 })).doc;
    const dDel2 = (await s.dir.add({ id: "del22222", owner: "ada", title: "D2", slug: "d2", created: 1000 })).doc;
    const rDel1 = (await runOperation(delOp, { document: dDel1.id }, { ...ada, platform: mkDelPlat(true) })) as {
      deleted: { id: string };
    };
    assert(rDel1.deleted.id === dDel1.id && removedIds.length === 0, "delete returning true returns deleted & skips directory.remove");
    const rDel2 = (await runOperation(delOp, { document: dDel2.id }, { ...ada, platform: mkDelPlat(false) })) as {
      deleted: { id: string };
    };
    assert(rDel2.deleted.id === dDel2.id && removedIds[0] === dDel2.id, "delete returning false calls directory.remove");

    // 6. request_access exact return & conflict message
    const reqOp = docOp("request_access");
    const reqConf = await safe(() => runOperation(reqOp, { document: doc.id }, ada));
    assert(
      !reqConf.ok && reqConf.status === 409 && reqConf.message === "You already have access to that document.",
      "request_access conflict exact"
    );
    await s.dir.users.signedIn("dan", "Dan", { create: true });
    const reqOk = (await runOperation(reqOp, { document: doc.id }, { ...ada, who: { login: "dan" } })) as { asked: string; note: string };
    assert(reqOk.asked === "ada" && reqOk.note.includes("ada sees the request"), "request_access return shape");

    // 7. share_document, viewersOf, accessOf (LLM API enable/models/guests/editor access/add_user/email/notUsers)
    const shEmpty = await safe(() => runOperation(shareOp, { document: doc.id }, ada));
    assert(
      !shEmpty.ok && shEmpty.message === "Give a login and a role, editors_share, llm_api, llm_api_model or llm_api_who.",
      "share empty exact 400"
    );
    const shHalf = await safe(() => runOperation(shareOp, { document: doc.id, login: "dan" }, ada));
    assert(!shHalf.ok && shHalf.message === "Give a login and its role (editor, viewer or none) together.", "share half exact 400");

    // (Who shares it beside the owner: ops-editors-share-checks.ts.)

    // Mock agentSettings: mode="server", anthropic key only, script model, null cfg, missing cfg
    const keyPlat = (cfg: unknown) => ({ ...s.platform, agentSettings: async () => cfg }) as unknown as Caller["platform"];
    const anthropicOnly = keyPlat({
      mode: "server",
      model: "sonnet",
      server: { anthropic: true, openai: false, google: false },
    });
    const scriptCfg = keyPlat({
      mode: "server",
      model: "script",
      server: { anthropic: false, openai: false, google: false },
    });
    const missingCfg = keyPlat({ missing: true });
    const nullCfg = keyPlat(null);

    await Effect.runPromise(s.dir.config.set(ada.who, "document_llm_api", false));
    const llmOff = await safe(() => runOperation(shareOp, { document: doc.id, llm_api: true }, { ...ada, platform: anthropicOnly }));
    assert(!llmOff.ok && llmOff.status === 409 && llmOff.message === ADMIN_OFF, "llm_api off -> 409 ADMIN_OFF");
    const vOff = await viewersOf({ ...ada, platform: anthropicOnly }, doc);
    assert(vOff.llmApi.note === ADMIN_OFF, "viewersOf disabled note");

    await Effect.runPromise(s.dir.config.set(ada.who, "document_llm_api", true));
    await Effect.runPromise(s.dir.config.set(ada.who, "document_llm_guests", false));
    await Effect.runPromise(s.dir.config.set(ada.who, "document_llm_models", ["haiku"]));

    // script model keys all providers even when server flags are false; null cfg yields 0 models
    const vScript = await viewersOf({ ...ada, platform: scriptCfg }, doc);
    assert(vScript.llmApi.models.includes("haiku"), "script model treats all providers as keyed");
    const vNull = await viewersOf({ ...ada, platform: nullCfg }, doc);
    assert(vNull.llmApi.models.length === 0, "null agentSettings yields no models");

    // Unavailable model: keyed provider (anthropic) -> modelOff; unkeyed provider (openai) -> "no API key that runs"
    const mOff = await safe(() =>
      runOperation(shareOp, { document: doc.id, llm_api_model: "sonnet" }, { ...ada, platform: anthropicOnly })
    );
    assert(!mOff.ok && mOff.status === 409 && mOff.message === modelOff("sonnet"), "keyed disabled model -> modelOff");
    const mNoKey = await safe(() =>
      runOperation(shareOp, { document: doc.id, llm_api_model: "gpt-6-luna" }, { ...ada, platform: anthropicOnly })
    );
    assert(
      !mNoKey.ok && mNoKey.status === 409 && mNoKey.message.includes(`no API key that runs ${MODELS["gpt-6-luna"].label}`),
      "unkeyed model -> no API key"
    );

    // Editor turns on llm_api with who="all" (when default model isn't in offered models -> picks first offered model!)
    const bobLlm = (await runOperation(
      shareOp,
      { document: doc.id, llm_api: true, llm_api_who: "all" },
      { ...bob, platform: anthropicOnly }
    )) as { llmApi: { on: boolean; model: string; who: string; note?: string }; permissions?: unknown };
    assert(
      bobLlm.llmApi.on === true && bobLlm.llmApi.model === "haiku" && bobLlm.llmApi.who === "all",
      "llm_api picks first offered model & updates who"
    );
    assert(
      String(bobLlm.llmApi.note).includes("viewers who aren't signed in") && "permissions" in bobLlm,
      "an editor by name gets the list & guests-off note"
    );

    // Omitting llm_api / llm_api_model / llm_api_who preserves existing values; owner without login STILL gets permissions!
    await Effect.runPromise(s.dir.config.set(ada.who, "document_llm_models", ["sonnet", "haiku", DEFAULT_PAGE_LLM_MODEL]));
    const keepLlm = (await runOperation(shareOp, { document: doc.id, llm_api_who: "all" }, { ...ada, platform: anthropicOnly })) as {
      llmApi: { on: boolean; model: string; who: string };
      permissions?: unknown[];
    };
    assert(
      keepLlm.llmApi.on === true && keepLlm.llmApi.model === "haiku" && keepLlm.llmApi.who === "all" && Array.isArray(keepLlm.permissions),
      "omitting llm_api & model preserves had; owner without login gets permissions"
    );
    const setModel = (await runOperation(shareOp, { document: doc.id, llm_api_model: "sonnet" }, { ...ada, platform: anthropicOnly })) as {
      llmApi: { on: boolean; model: string; who: string };
    };
    assert(
      setModel.llmApi.on === true && setModel.llmApi.model === "sonnet" && setModel.llmApi.who === "all",
      "explicit model updates model & preserves on/who"
    );

    // When doc has no stored model yet and server offers DEFAULT_PAGE_LLM_MODEL (not at index 0), turning on picks DEFAULT_PAGE_LLM_MODEL
    const docDef = (await s.dir.add({ id: "df111111", owner: "ada", title: "Def", slug: "def", created: 1000 })).doc;
    const pickDef = (await runOperation(shareOp, { document: docDef.id, llm_api: true }, { ...ada, platform: scriptCfg })) as {
      llmApi: { model: string };
    };
    assert(pickDef.llmApi.model === DEFAULT_PAGE_LLM_MODEL, "llm_api prefers DEFAULT_PAGE_LLM_MODEL when offered");

    // Guests on -> note omitted; missing agentSettings -> models=[] -> unavailable note when on, NO note when off!
    await Effect.runPromise(s.dir.config.set(ada.who, "document_llm_guests", true));
    const vOn = await viewersOf({ ...ada, platform: anthropicOnly }, doc);
    assert(vOn.llmApi.model === "sonnet" && !("note" in vOn.llmApi), "viewersOf returns valid stored model & omits note when healthy");
    const vMiss = await viewersOf({ ...ada, platform: missingCfg }, doc);
    assert(typeof vMiss.llmApi.note === "string" && vMiss.llmApi.models.length === 0, "viewersOf missing cfg has no models & note when on");

    // Default model when stored model is invalid & !on omits note even when model unavailable
    await s.dir.pageLlm.set(doc.id, { on: false, model: "invalid-model", who: "signed_in" });
    const vDef = await viewersOf({ ...ada, platform: missingCfg }, doc);
    assert(
      vDef.llmApi.model === DEFAULT_PAGE_LLM_MODEL && !("note" in vDef.llmApi),
      "invalid stored model falls back to default & !on omits note even with missingCfg"
    );

    // Who a share with "*" would be with is answered with or without one: everyone on this server (no name is set).
    await s.dir.setPublicSharing(ada.who, true);
    const accBeforeStar = await accessOf(ada, doc);
    assert(
      JSON.stringify(accBeforeStar.organization) === '{"name":null}' && !("anyoneWithLink" in accBeforeStar),
      `organization without * share: ${JSON.stringify(accBeforeStar.organization)}`
    );

    // Share with "*", email (loginsOf), add_user true/false, role none -> null; verify forgetDecisions cache keys!
    await Effect.runPromise(
      s.dir.identities.link("dan", {
        provider: "google",
        subject: "dan-sub",
        handle: "dan@example.com",
        name: "Dan",
        emails: [{ email: "dan@example.com", verified: true }],
      })
    );
    const shareCalls: { login: string; role: unknown; add?: boolean }[] = [];
    const loginsOfArgs: string[] = [];
    const shareDeleted: string[] = [];
    const spyShareDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      share: async (w: unknown, id: string, l: string, r: unknown, opts?: { add?: boolean }) => {
        shareCalls.push({ login: l, role: r, add: opts?.add });
        return s.dir.share(w as never, id, l, r as never, opts);
      },
      identities: Object.assign(Object.create(Object.getPrototypeOf(s.dir.identities)), s.dir.identities, {
        loginsOf: async (email: string) => {
          loginsOfArgs.push(email);
          return s.dir.identities.loginsOf(email);
        },
      }),
    });
    const spySharePlat = {
      ...s.platform,
      edge: {
        ...s.platform.edge,
        cache: {
          match: async () => undefined,
          put: async () => {},
          delete: async (req: Request | string) => {
            shareDeleted.push(typeof req === "string" ? req : req.url);
            return true;
          },
        },
      },
    } as unknown as Caller["platform"];
    await runOperation(
      shareOp,
      { document: doc.id, login: "*", role: "viewer" },
      { ...ada, dir: spyShareDir, platform: spySharePlat, who: { login: "ada", admin: true, via: "mcp" } }
    );
    assert(
      shareCalls.at(-1)!.role === "viewer" &&
        shareCalls.at(-1)!.add === false &&
        loginsOfArgs.length === 0 &&
        !shareDeleted.some((u) => u.includes("u=*")),
      "share * passes add:false & empty logins to forgetDecisions"
    );
    shareDeleted.length = 0;
    await runOperation(
      shareOp,
      { document: doc.id, login: "dan@example.com", role: "viewer", add_user: true },
      { ...ada, dir: spyShareDir, platform: spySharePlat }
    );
    assert(
      shareCalls.at(-1)!.add === true && loginsOfArgs[0] === "dan@example.com" && shareDeleted.some((u) => u.includes("dan")),
      "share email passes add:true, calls loginsOf & forgets resolved login"
    );
    await runOperation(shareOp, { document: doc.id, login: "dan", role: "none" }, { ...ada, dir: spyShareDir, platform: spySharePlat });
    assert(shareCalls.at(-1)!.role === null, "share role none passes null");

    const acc = await accessOf(ada, doc);
    assert(JSON.stringify(acc.organization) === '{"name":null}', "organization with * shared");
    const pStar = acc.permissions.find((p) => p.login === ANYONE)!;
    assert(pStar.grantedBy === "ada" && pStar.grantedVia === "mcp", "accessOf grantedBy & grantedVia");
    assert(!acc.notUsers.includes(ANYONE), "ANYONE never in notUsers");

    // Permission with null grantedBy/grantedVia omits those keys
    const nullMetaDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      permissions: async () => [{ login: "bob", role: "editor", granted: 1000, grantedBy: null, grantedVia: null }],
    });
    const accNullMeta = await accessOf({ ...ada, dir: nullMetaDir }, doc);
    assert(
      !("grantedBy" in accNullMeta.permissions[0]!) && !("grantedVia" in accNullMeta.permissions[0]!),
      "accessOf omits null grantedBy/grantedVia"
    );

    // User not allowed appears in notUsers
    const notAllowedDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      users: Object.assign(Object.create(Object.getPrototypeOf(s.dir.users)), s.dir.users, {
        allowed: async (login: string) => login !== "bob",
      }),
    });
    const accNot = await accessOf({ ...ada, dir: notAllowedDir }, doc);
    assert(accNot.notUsers.includes("bob") && !accNot.notUsers.includes(ANYONE), "disallowed user in notUsers");

    // 8. write: single file delegation, replace:true with empty files succeeds, blob ref with valid/invalid size, waiting/unapplied/writer/dir.get fallback
    const writeOp = docOp("write");
    const wNeither = await safe(() => runOperation(writeOp, { document: doc.id }, ada));
    assert(
      !wNeither.ok && wNeither.message === "Give one file (path, with content or content_base64), or files.",
      "write neither exact 400"
    );
    const wEmpty = await safe(() => runOperation(writeOp, { document: doc.id, files: {} }, ada));
    assert(!wEmpty.ok && wEmpty.message === "Nothing to do: files is empty.", "write empty exact 400");

    // Single file delegates to runInDocument (docs.fetch /api/operations/write)
    let singlePath = "";
    const singlePlat = {
      ...s.platform,
      docs: {
        ...s.platform.docs,
        fetch: async (_d: unknown, req: Request) => {
          singlePath = new URL(req.url).pathname;
          return new Response(JSON.stringify({ ok: true, content: [{ type: "text", text: "wrote 1" }] }), {
            headers: { "Content-Type": "application/json" },
          });
        },
      },
    } as unknown as Caller["platform"];
    const wOne = (await runOperation(
      writeOp,
      { document: doc.id, path: "a.txt", content: "updated" },
      { ...ada, platform: singlePlat }
    )) as {
      type: string;
      text: string;
    }[];
    assert(singlePath === "/api/operations/write" && wOne[0]!.text === "wrote 1", "write single file delegates to runInDocument");

    // Multi-file with replace: true & files: {} (removes existing files -> NOT empty!) + blob ref + waiting + unapplied + writer capture + dir.get null fallback
    const capturedWrite: { last: { files: Record<string, unknown>; remove: string[]; writer: unknown } | null } = { last: null };
    const multiPlat = {
      ...s.platform,
      directory: Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, { get: async () => null }),
      docs: {
        ...s.platform.docs,
        paths: async () => ["index.html", "old.txt"],
        write: async (_d: unknown, files: Record<string, unknown>, remove: string[], _by: unknown, writer: unknown) => {
          capturedWrite.last = { files, remove, writer };
          return {
            written: Object.keys(files),
            removed: remove,
            refused: [],
            unapplied: [{ path: "old.txt", reason: "locked" }],
            waiting: [{ path: "b.bin", hash: "a".repeat(64) }],
          };
        },
      },
    } as unknown as Caller["platform"];

    const wReplaceEmpty = (await runOperation(
      writeOp,
      { document: doc.id, replace: true, files: {} },
      { ...ada, name: undefined, origin: undefined, platform: multiPlat }
    )) as { id: string; removed: string[]; note?: string; upload?: string };
    assert(
      wReplaceEmpty.id === doc.id && capturedWrite.last!.remove.length === 2 && capturedWrite.last!.writer === undefined,
      "replace empty files removes existing & omits writer without origin"
    );
    assert(
      typeof wReplaceEmpty.note === "string" && typeof wReplaceEmpty.upload === "string",
      "write includes unapplied note & upload guide"
    );

    // Valid blob ref (uppercase trimmed -> lowercase, valid size vs non-integer/zero/negative -> 0, descriptor writable/configurable) + origin writer
    await runOperation(
      writeOp,
      {
        document: doc.id,
        files: {
          "b1.bin": { blob: ` ${"A".repeat(64)} `, size: 42 },
          "b2.bin": { blob: "b".repeat(64), size: -5 },
          "b3.bin": { blob: "c".repeat(64), size: 1.5 },
          "b4.bin": { blob: "d".repeat(64), size: 0 },
        },
      },
      { ...ada, name: undefined, platform: multiPlat }
    );
    const f1 = capturedWrite.last!.files["b1.bin"] as { hash: string; size: number };
    const f2 = capturedWrite.last!.files["b2.bin"] as { hash: string; size: number };
    const f3 = capturedWrite.last!.files["b3.bin"] as { hash: string; size: number };
    const f4 = capturedWrite.last!.files["b4.bin"] as { hash: string; size: number };
    const bd1 = Object.getOwnPropertyDescriptor(capturedWrite.last!.files, "b1.bin");
    assert(
      f1.hash === "a".repeat(64) && f1.size === 42 && f2.size === 0 && f3.size === 0 && f4.size === 0 && bd1?.writable && bd1?.configurable,
      "write decodes blob hash, int>0 size & writable/configurable descriptor"
    );
    const wr = capturedWrite.last!.writer as unknown as { name: string; origin: string };
    assert(wr.name === "ada" && wr.origin === ROOT, "write passes writer with origin & name fallback");

    // replace:true keeps files present in payload, uses caller.name, uses fresh directory.get title, omits upload when not waiting
    const freshPlat = {
      ...multiPlat!,
      directory: Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
        get: async () => ({ ...doc, title: "FreshTitle" }),
      }),
      docs: {
        ...multiPlat!.docs,
        write: async (_d: unknown, files: Record<string, unknown>, remove: string[], _by: unknown, writer: unknown) => {
          capturedWrite.last = { files, remove, writer };
          return { written: Object.keys(files), removed: remove, refused: [] };
        },
      },
    } as unknown as Caller["platform"];
    const wKeep = (await runOperation(
      writeOp,
      { document: doc.id, replace: true, files: { "index.html": "<h1>Keep</h1>" } },
      { ...ada, name: "Ada Real", platform: freshPlat }
    )) as { title: string; upload?: string };
    const keepLast = capturedWrite.last as unknown as { remove: string[]; writer: { name: string } };
    assert(
      wKeep.title === "FreshTitle" &&
        !("upload" in wKeep) &&
        keepLast.remove.length === 1 &&
        keepLast.remove[0] === "old.txt" &&
        keepLast.writer.name === "Ada Real",
      "write replace keeps present files, uses fresh dir.get, caller.name & omits upload"
    );

    // 2000 blob refs succeed vs 2001 blob refs -> 413
    const blobs2000: Record<string, { blob: string; size: number }> = {};
    for (let i = 0; i < 2000; i++) blobs2000[`b${i}.bin`] = { blob: "a".repeat(64), size: 1 };
    await runOperation(writeOp, { document: doc.id, files: blobs2000 }, { ...ada, platform: freshPlat });
    const blobs2001 = { ...blobs2000, "b2000.bin": { blob: "a".repeat(64), size: 1 } };
    const overBlobs = await safe(() => runOperation(writeOp, { document: doc.id, files: blobs2001 }, { ...ada, platform: freshPlat }));
    assert(!overBlobs.ok && overBlobs.status === 413, "2001 blob refs -> 413");
  } finally {
    await disposeServer(s);
  }
}
