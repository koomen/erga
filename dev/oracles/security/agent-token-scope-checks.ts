// Protocol & boundary verification helpers for `security.agent-token-and-doc-scope`.
// Pure helper module (no defineOracle), imported only by `dev/oracles/security/agent-auth-fixes-laws.ts`.
// Exercises `server/operations/operation.ts`, `agents/tools.ts`, and (via `grants-revocation-checks.ts`) `grants.ts` + `admit.ts`.

import { checkDocumentTokenShares } from "./document-token-shares-checks.ts";
import * as Schema from "effect/Schema";
import {
  agentTools,
  allTools,
  documentTools,
  documentToolsHere,
  jsonSchemaOf,
  opsOf,
  runTool,
  type Tool,
  toolResult,
  toolsFor,
} from "../../../agents/tools.ts";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { HOME_OWNER, HOME_SLUG } from "../../../document/model/names.ts";
import { ConfigError, CredentialError, Directory, LOCKED, NotAllowed, NotFound, type Route } from "../../../server/directory/index.ts";
import { AuthError, Grants } from "../../../server/identity/index.ts";
import {
  actOf,
  type Caller,
  callDocument,
  described,
  findDocument,
  findWithRole,
  isSharedDocument,
  iso,
  namedDocument,
  offered,
  type Operation,
  OperationError,
  pageLimit,
  platformOf,
  runInDocument,
  runOperation,
  SHARED_READ_ONLY,
  said,
  turnDone,
} from "../../../server/operations/operation.ts";
import { DocumentBehind, type Platform } from "../../../server/platform.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { check, checkGrantsAdmitAndUsers } from "./grants-revocation-checks.ts";

async function catchOpErr(fn: () => Promise<unknown>): Promise<OperationError | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    return e instanceof OperationError ? e : null;
  }
}

async function catchAny(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return null;
  } catch (e) {
    return e;
  }
}

/** Exercises `server/operations/operation.ts` across auth/admin/wide/off, error mapping, path resolution, roles, and document RPC. */
async function checkOperationBoundaries(failures: string[]): Promise<void> {
  const sql = memory();
  const dir = new Directory(sql, { admins: ["root"] });
  const root = { login: "root", admin: true };
  await dir.users.add(root, "ada");
  await dir.users.setRole(root, "ada", "admin");
  await dir.users.add(root, "bob");
  await dir.users.add(root, "cara");
  await dir.users.add(root, "dave");
  await dir.identities.link("ada", {
    provider: "google",
    subject: "sub-ada",
    handle: "ada@example.com",
    name: "Ada",
    emails: [{ email: "ada@example.com", verified: true }],
  });
  const now = 1_770_000_000_000;
  const { doc: docA } = await dir.add({ id: "aaaa2222", owner: "ada", title: "Alpha Notes", created: now });
  const { doc: docB } = await dir.add({ id: "bbbb3333", owner: "ada", title: "Beta Notes", created: now });
  const { doc: homeDoc } = await dir.add({ id: "hhhh4444", owner: HOME_OWNER, slug: HOME_SLUG, title: "Home", created: now });
  await dir.share({ login: "ada", admin: true }, docA.id, "bob", "editor");
  await dir.share({ login: "ada", admin: true }, docA.id, "cara", "viewer");
  const grants = new Grants(sql, dir);
  const docGrant = await grants.make({ login: "ada", provider: "google", subject: "sub-ada" }, "DocBot", {
    scope: "document",
    docId: docA.id,
  });

  // 1. offered(): wide+onlyDoc, admin-before-off short-circuit, off callback, actsAsAdmin.
  let offChecks = 0;
  const adminOffOp: Operation = {
    name: "admin_off_test",
    description: "test",
    admin: true,
    ui: "test",
    result: Schema.String,
    parameters: Schema.Struct({}),
    off: async () => {
      offChecks++;
      return "turned off";
    },
    run: async () => "ok",
  };
  const wideOp: Operation = {
    name: "wide_test",
    description: "test",
    wide: true,
    ui: "test",
    result: Schema.String,
    parameters: Schema.Struct({}),
    run: async () => "wide-ok",
  };
  const plainOp: Operation = {
    name: "plain_test",
    description: "test",
    ui: "test",
    result: Schema.String,
    parameters: Schema.Struct({}),
    run: async () => "plain-ok",
  };
  const adaAdmin: Caller = { dir, who: { login: "ada", admin: true }, origin: "https://erga.example.com" };
  const adaNoAdmin: Caller = { dir, who: { login: "ada" } };
  const adaViaNoAdmin: Caller = { dir, who: { login: "ada", via: "claude" } };
  const adaDocToken: Caller = { dir, who: { login: "ada", onlyDoc: docA.id, via: "docbot" }, token: docGrant };
  const bobUser: Caller = { dir, who: { login: "bob" } };
  const caraViewer: Caller = { dir, who: { login: "cara" } };
  const daveNone: Caller = { dir, who: { login: "dave" } };

  const offeredBobAdmin = await offered(adminOffOp, bobUser);
  const offCallsAfterBob = offChecks;
  const offeredAdaNoAdmin = await offered(adminOffOp, adaNoAdmin);
  const offCallsAfterAdaNoAdmin = offChecks;
  const offeredAdaAdminOff = await offered(adminOffOp, adaAdmin);
  const offCallsAfterAdaAdmin = offChecks;
  const offeredAdaAdminOn = await offered({ ...adminOffOp, off: async () => null }, adaAdmin);
  const offeredWideDoc = await offered(wideOp, adaDocToken);
  const offeredWideNormal = await offered(wideOp, bobUser);
  const offeredPlainDoc = await offered(plainOp, adaDocToken);
  check(
    failures,
    offeredBobAdmin === false &&
      offCallsAfterBob === 0 &&
      offeredAdaNoAdmin === false &&
      offCallsAfterAdaNoAdmin === 0 &&
      offeredAdaAdminOff === false &&
      offCallsAfterAdaAdmin === 1 &&
      offeredAdaAdminOn === true &&
      offeredWideDoc === false &&
      offeredWideNormal === true &&
      offeredPlainDoc === true,
    "operation.ts offered() checks failed"
  );

  // 2. runOperation(): all 4 admin denial messages, wide denial, off refusal (never runs), and all 7 error conversions + unknown rethrow.
  const eAdminToken = await catchOpErr(() => runOperation(adminOffOp, {}, adaDocToken));
  const eAdminVia = await catchOpErr(() => runOperation(adminOffOp, {}, adaViaNoAdmin));
  const eAdminDirect = await catchOpErr(() => runOperation(adminOffOp, {}, adaNoAdmin));
  const eAdminBob = await catchOpErr(() => runOperation(adminOffOp, {}, bobUser));
  const eWideDoc = await catchOpErr(() => runOperation(wideOp, {}, adaDocToken));
  let ranOffOp = false;
  const eOff = await catchOpErr(() =>
    runOperation(
      {
        ...plainOp,
        off: async () => "feature disabled",
        run: async () => {
          ranOffOp = true;
          return "bad";
        },
      },
      {},
      adaAdmin
    )
  );
  const runOk = await runOperation(plainOp, {}, adaAdmin);
  const origOpErr = new OperationError({ message: "keep-me", status: 409 });
  const eOpPass = await catchOpErr(() => runOperation({ ...plainOp, run: async () => Promise.reject(origOpErr) }, {}, adaAdmin));
  const eNotFound = await catchOpErr(() =>
    runOperation({ ...plainOp, run: async () => Promise.reject(new NotFound({ message: "nf" })) }, {}, adaAdmin)
  );
  const eNotAllowed = await catchOpErr(() =>
    runOperation({ ...plainOp, run: async () => Promise.reject(new NotAllowed({ message: "na" })) }, {}, adaAdmin)
  );
  const eConfig = await catchOpErr(() =>
    runOperation({ ...plainOp, run: async () => Promise.reject(new ConfigError({ message: "cfg" })) }, {}, adaAdmin)
  );
  const eCred = await catchOpErr(() =>
    runOperation({ ...plainOp, run: async () => Promise.reject(new CredentialError({ message: "cred" })) }, {}, adaAdmin)
  );
  const eAuth = await catchOpErr(() =>
    runOperation({ ...plainOp, run: async () => Promise.reject(new AuthError({ message: "auth" })) }, {}, adaAdmin)
  );
  const eBehind = await catchOpErr(() =>
    runOperation({ ...plainOp, run: async () => Promise.reject(new DocumentBehind("r1")) }, {}, adaAdmin)
  );
  const eUnknown = await catchAny(() => runOperation({ ...plainOp, run: async () => Promise.reject(new TypeError("boom")) }, {}, adaAdmin));
  check(
    failures,
    eAdminToken?.status === 403 &&
      eAdminToken.message.includes("needs an admin token") &&
      eAdminToken.message.includes(LOCKED) &&
      eAdminVia?.status === 403 &&
      eAdminVia.message.includes("/admin") &&
      eAdminDirect?.status === 403 &&
      eAdminDirect.message === LOCKED &&
      eAdminBob?.status === 403 &&
      eAdminBob.message.includes("admins only") &&
      eAdminBob.message.includes("bob") &&
      eWideDoc?.status === 403 &&
      eWideDoc.message.includes("document token") &&
      eOff?.status === 403 &&
      eOff.message === "feature disabled" &&
      !ranOffOp &&
      runOk === "plain-ok" &&
      eOpPass === origOpErr &&
      eOpPass?.status === 409 &&
      eOpPass.message === "keep-me" &&
      eNotFound?.status === 404 &&
      eNotFound.message === "nf" &&
      eNotAllowed?.status === 403 &&
      eNotAllowed.message === "na" &&
      eConfig?.status === 400 &&
      eConfig.message === "cfg" &&
      eCred?.status === 400 &&
      eCred.message === "cred" &&
      eAuth?.status === 400 &&
      eAuth.message === "auth" &&
      eBehind?.status === 503 &&
      eUnknown instanceof TypeError &&
      !(eUnknown instanceof OperationError),
    "operation.ts runOperation() denial and error-mapping checks failed"
  );

  // 3. Pure helpers: said, iso, pageLimit, platformOf, isSharedDocument, described, actOf.
  const longStr = "x".repeat(250);
  const platErr = (() => {
    try {
      platformOf(adaAdmin);
      return null;
    } catch (e) {
      return e instanceof OperationError ? e : null;
    }
  })();
  const fakePlat = { docs: {} } as unknown as Platform;
  const descWithOrigin = described(docA, adaAdmin);
  const descNoOrigin = described(docA, adaNoAdmin);
  const actPlain = actOf({ dir, who: { login: "Ada" } });
  const actFull = actOf({ dir, who: { login: "Ada", via: "cli" }, token: docGrant });
  check(
    failures,
    said("hi") === "hi" &&
      said(longStr).length === 200 &&
      said({ a: 1 }) === '{"a":1}' &&
      said(undefined) === "(none)" &&
      iso(null) === null &&
      iso(undefined) === null &&
      iso(0) === null &&
      iso(now) === new Date(now).toISOString() &&
      pageLimit(undefined, 25, 100) === 25 &&
      pageLimit(null, 25, 100) === 25 &&
      pageLimit("", 25, 100) === 25 &&
      pageLimit("nan", 25, 100) === 25 &&
      pageLimit(Number.POSITIVE_INFINITY, 25, 100) === 25 &&
      pageLimit(0, 25, 100) === 1 &&
      pageLimit(-9, 25, 100) === 1 &&
      pageLimit(0.4, 25, 100) === 1 &&
      pageLimit(3.9, 25, 100) === 3 &&
      pageLimit("7", 25, 100) === 7 &&
      pageLimit(150, 25, 100) === 100 &&
      pageLimit(150, 25) === 150 &&
      platErr?.status === 501 &&
      platformOf({ ...adaAdmin, platform: fakePlat }) === fakePlat &&
      isSharedDocument(null) === false &&
      isSharedDocument(42) === false &&
      isSharedDocument("/erga/shared") === true &&
      isSharedDocument("  erga/shared/  ") === true &&
      isSharedDocument("https://erga.example.com/erga/shared?v=1#top") === true &&
      isSharedDocument("/erga/shared/slides") === false &&
      isSharedDocument("/ada/alpha-notes") === false &&
      descWithOrigin.id === docA.id &&
      descWithOrigin.url === `https://erga.example.com${descWithOrigin.address}` &&
      !("url" in descNoOrigin) &&
      actPlain.login === "ada" &&
      !("via" in actPlain) &&
      !("grant" in actPlain) &&
      actFull.login === "ada" &&
      actFull.via === "cli" &&
      actFull.grant === docGrant.id,
    "operation.ts pure helper checks failed"
  );

  // 4. namedDocument / findDocument / findWithRole: shared 403, caller.here fallback, blank 400, _home, /d/<id>, URL, owner/slug, own slug, invalid/missing 404, onlyDoc 403, all roleMay refusal messages.
  const eShared = await catchOpErr(() => namedDocument(adaAdmin, "/erga/shared"));
  const eBlank = await catchOpErr(() => namedDocument(adaAdmin, "   "));
  const eNonStr = await catchOpErr(() => namedDocument(adaAdmin, 123));
  const byHereNull = await namedDocument({ ...adaAdmin, here: docA.id }, null);
  const byHereEmpty = await namedDocument({ ...adaAdmin, here: docA.id }, "");
  const byExplicitBeatsHere = await namedDocument({ ...adaAdmin, here: docA.id }, docB.id);
  const byHome = await namedDocument(adaAdmin, "https://erga.example.com/_home?a=1#h");
  const byDPath = await namedDocument(adaAdmin, `/d/${docA.id}?k=v#top`);
  const byOwnerSlug = await namedDocument(adaAdmin, `/ada/${docA.slug}`);
  const byIdOne = await namedDocument(adaAdmin, docA.id);
  const byOwnSlug = await namedDocument(adaAdmin, docA.slug);
  const byDaveNoRole = await namedDocument(daveNone, docA.id);
  const eSlashOnly = await catchOpErr(() => namedDocument(adaAdmin, "/"));
  const eBadId = await catchOpErr(() => namedDocument(adaAdmin, "/d/bad!id"));
  const eBadOwner = await catchOpErr(() => namedDocument(adaAdmin, "/BAD_OWNER/alpha"));
  const eMissingDoc = await catchOpErr(() => namedDocument(adaAdmin, "zzzz9999"));
  const eOnlyDocOther = await catchOpErr(() => namedDocument(adaDocToken, docB.id));
  const okOnlyDocOwn = await namedDocument(adaDocToken, docA.id);
  const viewerOpen = await findWithRole(caraViewer, docA.id, "open");
  const eBobDelete = await catchOpErr(() => findDocument(bobUser, docA.id, "delete"));
  // An editor by name shares it (the owner lets editors, at the start); through a token of another document, nothing.
  const bobShares = (await findWithRole(bobUser, docA.id, "open")).shares;
  const eBobShare = await catchOpErr(() => findWithRole({ ...bobUser, who: { ...bobUser.who, onlyDoc: docB.id } }, docA.id, "open"));
  const eDaveComment = await catchOpErr(() => findDocument(daveNone, docA.id, "comment"));
  const eCaraEdit = await catchOpErr(() => findDocument(caraViewer, docA.id, "edit"));
  const eDaveOpen = await catchOpErr(() => findDocument(daveNone, docA.id, "open"));
  check(
    failures,
    eShared?.status === 403 &&
      eShared.message === SHARED_READ_ONLY &&
      eBlank?.status === 400 &&
      eNonStr?.status === 400 &&
      byHereNull.id === docA.id &&
      byHereEmpty.id === docA.id &&
      byExplicitBeatsHere.id === docB.id &&
      byHome.id === homeDoc.id &&
      byDPath.id === docA.id &&
      byOwnerSlug.id === docA.id &&
      byIdOne.id === docA.id &&
      byOwnSlug.id === docA.id &&
      byDaveNoRole.id === docA.id &&
      eSlashOnly?.status === 404 &&
      eBadId?.status === 404 &&
      eBadOwner?.status === 404 &&
      eMissingDoc?.status === 404 &&
      eOnlyDocOther?.status === 403 &&
      eOnlyDocOther.message.includes("one document only") &&
      okOnlyDocOwn.id === docA.id &&
      viewerOpen.doc.id === docA.id &&
      viewerOpen.role === "viewer" &&
      eBobDelete?.status === 403 &&
      eBobDelete.message.includes("owner") &&
      eBobDelete.message.includes("delete") &&
      bobShares === true &&
      viewerOpen.shares === false &&
      eBobShare?.status === 403 &&
      eDaveComment?.status === 403 &&
      eDaveComment.message.includes("comments") &&
      eCaraEdit?.status === 403 &&
      eCaraEdit.message === "You can't edit that document." &&
      eDaveOpen?.status === 403 &&
      eDaveOpen.message === "You can't open that document.",
    "operation.ts namedDocument/findDocument/findWithRole checks failed"
  );

  // 5. callDocument, runInDocument, turnDone: headers, ranIn, undefined stripping, all HTTP error branches, DocumentBehind passthrough, turnDone ignore.
  const route: Route = { id: docA.id, owner: "ada" };
  const ranInDocs: string[] = [];
  const captured: { url: string; method: string; turn: string | null; grant: string | null; person: string | null; body: string }[] = [];
  let responder: (req: Request) => Promise<Response> = async () => Response.json({ ok: true, content: [{ type: "text", text: "ok" }] });
  const rpcPlat = {
    docs: {
      fetch: async (_doc: Route, req: Request) => {
        const body = req.method === "POST" ? await req.clone().text() : "";
        captured.push({
          url: req.url,
          method: req.method,
          turn: req.headers.get(DOC_HEADERS.turn),
          grant: req.headers.get(DOC_HEADERS.grant),
          person: req.headers.get(DOC_HEADERS.person),
          body,
        });
        return responder(req);
      },
    },
  } as unknown as Platform;

  const rpcCaller: Caller = {
    dir,
    who: { login: "ada", via: "docbot", onlyDoc: docA.id },
    name: "Ada L",
    origin: "https://erga.example.com",
    platform: rpcPlat,
    token: docGrant,
    turn: "turn-99",
    ranIn: (d) => ranInDocs.push(d.id),
  };
  await callDocument(rpcCaller, route, "/api/check?x=1", { method: "GET" });
  const call1 = captured[captured.length - 1];
  const minCaller: Caller = { dir, who: { login: "bob" }, platform: rpcPlat };
  await callDocument(minCaller, route, "/api/check", { method: "GET" });
  const call2 = captured[captured.length - 1];

  // runInDocument: success + strips undefined keys
  const runContent = await runInDocument(rpcCaller, route, "read", { path: "index.html", omit: undefined });
  const runReq = captured[captured.length - 1];

  // runInDocument: NoSuchOperation (404), OperationFailed (400), BadRequest (400), 403 JSON error, 422 plain, 502 plain, DocumentBehind, generic transport error
  responder = async () => Response.json({ _tag: "NoSuchOperation", ok: false, error: "no such op" }, { status: 404 });
  const eRpc404 = await catchOpErr(() => runInDocument(rpcCaller, route, "nope", {}));
  responder = async () => Response.json({ _tag: "OperationFailed", ok: false, error: "edit miss" }, { status: 400 });
  const eRpc400Op = await catchOpErr(() => runInDocument(rpcCaller, route, "edit", {}));
  responder = async () => Response.json({ _tag: "BadRequest", ok: false, error: "bad payload" }, { status: 400 });
  const eRpc400Bad = await catchOpErr(() => runInDocument(rpcCaller, route, "edit", {}));
  responder = async () => Response.json({ error: "forbidden by host" }, { status: 403 });
  const eRpc403 = await catchOpErr(() => runInDocument(rpcCaller, route, "edit", {}));
  responder = async () => new Response("plain 400", { status: 400, headers: { "content-type": "text/plain" } });
  const eRpc400Plain = await catchOpErr(() => runInDocument(rpcCaller, route, "edit", {}));
  responder = async () => new Response("not json", { status: 422, headers: { "content-type": "text/plain" } });
  const eRpc422 = await catchOpErr(() => runInDocument(rpcCaller, route, "edit", {}));
  responder = async () => new Response("bad gateway", { status: 502, headers: { "content-type": "text/plain" } });
  const eRpc502 = await catchOpErr(() => runInDocument(rpcCaller, route, "edit", {}));
  responder = async () => {
    throw new DocumentBehind("req-behind");
  };
  const eRpcBehind = await catchAny(() => runInDocument(rpcCaller, route, "edit", {}));
  responder = async () => {
    throw new Error("socket reset");
  };
  const eRpcNet = await catchOpErr(() => runInDocument(rpcCaller, route, "edit", {}));

  // turnDone: posts /api/turn-done and ignores transport failures
  responder = async () => Response.json({ ok: true });
  await turnDone(rpcCaller, route);
  const doneReq = captured[captured.length - 1];
  responder = async () => {
    throw new Error("ignored");
  };
  await turnDone(rpcCaller, route);

  check(
    failures,
    ranInDocs.includes(docA.id) &&
      call1?.url === "https://erga.example.com/api/check?x=1" &&
      call1.turn === "turn-99" &&
      call1.grant === docGrant.id &&
      Boolean(call1.person?.includes('"name":"Ada L"')) &&
      call2?.url === "https://erga.invalid/api/check" &&
      call2.turn === null &&
      call2.grant === null &&
      Boolean(call2.person?.includes('"name":"bob"')) &&
      runContent.length === 1 &&
      runContent[0]?.type === "text" &&
      runContent[0].text === "ok" &&
      runReq?.url === "https://erga.example.com/api/operations/read" &&
      runReq.body === '{"path":"index.html"}' &&
      eRpc404?.status === 404 &&
      eRpc404.message === "no such op" &&
      eRpc400Op?.status === 400 &&
      eRpc400Op.message === "edit miss" &&
      eRpc400Bad?.status === 400 &&
      eRpc400Bad.message === "bad payload" &&
      eRpc400Plain?.status === 400 &&
      eRpc400Plain.message === "The document answered 400." &&
      eRpc403?.status === 403 &&
      eRpc403.message === "forbidden by host" &&
      eRpc422?.status === 422 &&
      eRpc422.message === "The document answered 422." &&
      eRpc502?.status === 500 &&
      eRpc502.message === "The document answered 502." &&
      eRpcBehind instanceof DocumentBehind &&
      eRpcNet?.status === 500 &&
      doneReq?.url === "https://erga.example.com/api/turn-done" &&
      doneReq.method === "POST",
    "operation.ts callDocument/runInDocument/turnDone checks failed"
  );
}

/** Exercises `agents/tools.ts` across documentTools, kinds/toolsFor/allTools, withPagePath, checked, runTool, agentTools, and toolResult. */
async function checkAgentsToolsBoundaries(failures: string[]): Promise<void> {
  const sql = memory();
  const dir = new Directory(sql, { admins: ["root"] });
  const root = { login: "root", admin: true };
  await dir.users.add(root, "ada");
  await dir.users.setRole(root, "ada", "admin");
  await dir.users.add(root, "bob");
  await dir.users.add(root, "cara");
  const now = 1_770_000_000_000;
  const { doc: docA } = await dir.add({ id: "aaaa2222", owner: "ada", title: "Alpha", created: now });
  const { doc: docB } = await dir.add({ id: "bbbb3333", owner: "ada", title: "Beta", created: now });
  const { doc: homeDoc } = await dir.add({ id: "hhhh4444", owner: HOME_OWNER, slug: HOME_SLUG, title: "Home", created: now });
  await dir.share({ login: "ada", admin: true }, docA.id, "cara", "viewer");

  const rpcCalls: { docId: string; url: string; body: Record<string, unknown> }[] = [];
  const fakePlat = {
    deploy: { version: null, domains: [], app: null, deployer: null },
    docs: {
      fetch: async (doc: Route, req: Request) => {
        const body = req.method === "POST" ? (JSON.parse(await req.clone().text()) as Record<string, unknown>) : {};
        rpcCalls.push({ docId: doc.id, url: req.url, body });
        return Response.json({ ok: true, content: [{ type: "text", text: `ran:${doc.id}` }] });
      },
    },
  } as unknown as Platform;

  const adaAdmin: Caller = { dir, who: { login: "ada", admin: true }, platform: fakePlat, origin: "https://erga.example.com" };
  const adaDocToken: Caller = { dir, who: { login: "ada", onlyDoc: docA.id, via: "docbot" }, platform: fakePlat };
  const bobUser: Caller = { dir, who: { login: "bob" }, platform: fakePlat };
  const caraViewer: Caller = { dir, who: { login: "cara" }, platform: fakePlat };

  // 1. documentTools() & documentToolsHere() & jsonSchemaOf()
  const dt1 = documentTools();
  const dt2 = documentTools();
  const dth1 = documentToolsHere();
  const dth2 = documentToolsHere();
  const dtNames = dt1.map((t) => t.name);
  const readDocTool = dt1.find((t) => t.name === "read")!;
  const editDocTool = dt1.find((t) => t.name === "edit")!;
  const viewPageTool = dt1.find((t) => t.name === "view_page");
  const readHereTool = dth1.find((t) => t.name === "read")!;
  const sRead1 = jsonSchemaOf(readDocTool);
  const sRead2 = jsonSchemaOf(readDocTool);
  const sReadHere = jsonSchemaOf(readHereTool);
  const sView = viewPageTool ? jsonSchemaOf(viewPageTool) : null;
  check(
    failures,
    dt1 === dt2 &&
      dth1 === dth2 &&
      !dtNames.includes("write") &&
      !dtNames.includes("diff_versions") &&
      dtNames.includes("read") &&
      dtNames.includes("edit") &&
      sRead1 === sRead2 &&
      (sRead1.required ?? []).includes("document") &&
      !(sReadHere.required ?? []).includes("document") &&
      (sView == null || "edits" in (sView.properties ?? {})),
    "tools.ts documentTools/documentToolsHere/jsonSchemaOf checks failed"
  );

  // 2. docTool.run: shared doc (read dispatches to sharedTool -> 404 missing part, edit -> 403), viewer open ok vs viewer edit 403, docToken on docA ok vs docB 403.
  const sharedMissing = await catchOpErr(() => runTool(readDocTool, { document: "/erga/shared", path: "no-such-part" }, adaDocToken));
  const sharedEditErr = await catchOpErr(() => runTool(editDocTool, { document: "/erga/shared", path: "x" }, adaAdmin));
  const caraReadOk = await runTool(readDocTool, { document: docA.id, path: "index.html" }, caraViewer);
  const caraEditErr = await catchOpErr(() => runTool(editDocTool, { document: docA.id, path: "index.html" }, caraViewer));
  const docTokenOwnOk = await runTool(readDocTool, { document: docA.id, path: "index.html" }, adaDocToken);
  const docTokenOtherErr = await catchOpErr(() => runTool(readDocTool, { document: docB.id, path: "index.html" }, adaDocToken));
  check(
    failures,
    sharedMissing?.status === 404 &&
      sharedMissing.message.includes("shared part") &&
      sharedEditErr?.status === 403 &&
      Array.isArray(caraReadOk) &&
      caraEditErr?.status === 403 &&
      caraEditErr.message === "You can't edit that document." &&
      Array.isArray(docTokenOwnOk) &&
      docTokenOtherErr?.status === 403,
    "tools.ts docTool shared/viewer/docToken permission checks failed"
  );

  // 3. toolsFor(caller, open), allTools(), opsOf(), kindOf schema/description/required/admin/wide/pick/run.
  const adminClosed = await toolsFor(adaAdmin, false);
  const adminClosedAgain = await toolsFor(adaAdmin, false);
  const adminOpen = await toolsFor(adaAdmin, true);
  const bobClosed = await toolsFor(bobUser, false);
  const docClosed = await toolsFor(adaDocToken, false);
  const all = allTools();
  const readKindClosed = adminClosed.find((t) => t.name === "read")!;
  const readKindOpen = adminOpen.find((t) => t.name === "read")!;
  const docsKindClosed = adminClosed.find((t) => t.name === "documents")!;
  const pageKindClosed = adminClosed.find((t) => t.name === "page")!;
  const peopleKindClosed = adminClosed.find((t) => t.name === "people")!;
  const allReadKind = all.find((t) => t.name === "read")!;
  const readKindSchemaClosed = jsonSchemaOf(readKindClosed);
  const readKindSchemaOpen = jsonSchemaOf(readKindOpen);
  const allReadSchema = jsonSchemaOf(allReadKind);
  const pageSchema = jsonSchemaOf(pageKindClosed);
  const peopleSchema = jsonSchemaOf(peopleKindClosed);
  const readDocPropClosed = (readKindSchemaClosed.properties as Record<string, { description?: string }>)?.document;
  const readDocPropOpen = (readKindSchemaOpen.properties as Record<string, { description?: string }>)?.document;
  const pageStepProp = (pageSchema.properties as Record<string, { description?: string; anyOf?: unknown[] }>)?.step;
  const peopleRoleProp = (peopleSchema.properties as Record<string, { enum?: string[]; description?: string }>)?.role;
  const adminOnlyKind = adminClosed.find((t) => t.admin);
  const bobHasAdminKind = adminOnlyKind ? bobClosed.some((t) => t.name === adminOnlyKind.name) : false;
  const adminOpsInBob = bobClosed.flatMap((t) => [...opsOf(t)]).filter((n) => n === "manage_people" || n === "manage_auth");
  const docOps = docClosed.flatMap((t) => [...opsOf(t)]);
  const kindDirectRunErr = await catchAny(async () => readKindClosed.run({}, adaAdmin));
  const badOpErr = await catchOpErr(() => runTool(readKindClosed, { op: "nonexistent_op" }, adaAdmin));
  // open=false requires `document` even when caller.here is set; open=true allows omitting `document` via caller.here!
  const closedOmitDocErr = await catchOpErr(() => runTool(readKindClosed, { op: "read", path: "a.html" }, { ...adaAdmin, here: docA.id }));
  await runTool(readKindOpen, { op: "read", path: "a.html" }, { ...adaAdmin, here: docA.id });
  const openOmitDocCall = rpcCalls[rpcCalls.length - 1];
  // Kind usage names the kind (`documents(op="delete_document", ...)`), not just the op name!
  const docsMissingErr = await catchOpErr(() => runTool(docsKindClosed, { op: "delete_document" }, adaAdmin));
  // withPagePath: exact 2-part `/owner/slug` (`parts.length === cut`) must NOT fabricate `path: ""`; non-string document must NOT throw trim error!
  const twoPartNoPathErr = await catchOpErr(() => runTool(readKindClosed, { op: "read", document: `/ada/${docA.slug}` }, adaAdmin));
  const nonStrDocErr = await catchOpErr(() => runTool(readKindClosed, { op: "read", document: 123 as unknown as string }, adaAdmin));

  // Default op (omitting `op` picks ops[0]) + withPagePath splitting (/owner/slug/file%201, /_home/index.html, bad %ZZ, already-has-path, 2-part unchanged).
  rpcCalls.length = 0;
  await runTool(readKindClosed, { op: "read", document: `/ada/${docA.slug}/sub/file%201.txt` }, adaAdmin);
  const splitCall = rpcCalls[rpcCalls.length - 1];
  await runTool(readKindClosed, { op: "read", document: "https://erga.example.com/_home/index.html?x=1" }, adaAdmin);
  const homeSplitCall = rpcCalls[rpcCalls.length - 1];
  await runTool(readKindClosed, { op: "read", document: `/ada/${docA.slug}`, path: "explicit.html" }, adaAdmin);
  const explicitPathCall = rpcCalls[rpcCalls.length - 1];
  const badPctErr = await catchOpErr(() => runTool(readKindClosed, { op: "read", document: `/ada/${docA.slug}/%ZZ` }, adaAdmin));
  // Omitting `op` on readKindClosed defaults to ops[0] ("read"), and missing `path` formats kind usage (`op="read"`).
  const defaultOpName = opsOf(readKindClosed)[0];
  const kindMissingPathErr = await catchOpErr(() => runTool(readKindClosed, { document: docA.id }, adaAdmin));
  await runTool(readKindClosed, { document: docA.id, path: "default.html" }, adaAdmin);
  const defaultOpCall = rpcCalls[rpcCalls.length - 1];

  check(
    failures,
    all.length > adminClosed.length &&
      adminClosed[0] === adminClosedAgain[0] &&
      (allReadSchema.required ?? []).includes("document") &&
      (pageStepProp?.description ?? "").includes("presentation step") &&
      Array.isArray(peopleRoleProp?.enum) &&
      (peopleRoleProp?.enum?.length ?? 0) >= 2 &&
      !bobHasAdminKind &&
      closedOmitDocErr?.status === 400 &&
      closedOmitDocErr.message.includes('needs "document"') &&
      openOmitDocCall?.docId === docA.id &&
      docsMissingErr?.status === 400 &&
      docsMissingErr.message.includes('Usage: documents(op="delete_document"') &&
      twoPartNoPathErr?.status === 400 &&
      twoPartNoPathErr.message.includes('needs "path"') &&
      nonStrDocErr?.status === 400 &&
      opsOf(readDocTool).length === 1 &&
      opsOf(readDocTool)[0] === "read" &&
      opsOf(readKindClosed).length > 1 &&
      readKindClosed.description.includes("Ops:") &&
      (readKindSchemaClosed.required ?? []).includes("document") &&
      !(readKindSchemaOpen.required ?? []).includes("document") &&
      !(readDocPropClosed?.description ?? "").includes("default: the open one") &&
      (readDocPropOpen?.description ?? "").includes("default: the open one") &&
      adminOnlyKind != null &&
      adminOpsInBob.length === 0 &&
      !docOps.includes("list_documents") &&
      !docOps.includes("manage_people") &&
      kindDirectRunErr instanceof Error &&
      kindDirectRunErr.message.includes("runTool") &&
      badOpErr?.status === 400 &&
      badOpErr.message.includes("nonexistent_op") &&
      splitCall?.docId === docA.id &&
      splitCall.body.path === "sub/file 1.txt" &&
      homeSplitCall?.docId === homeDoc.id &&
      homeSplitCall.body.path === "index.html" &&
      explicitPathCall?.docId === docA.id &&
      explicitPathCall.body.path === "explicit.html" &&
      badPctErr?.status === 400 &&
      badPctErr.message.includes("percent-encoding") &&
      kindMissingPathErr?.status === 400 &&
      kindMissingPathErr.message.includes(`op="${defaultOpName}"`) &&
      defaultOpCall?.url.endsWith(`/api/operations/${defaultOpName}`),
    "tools.ts toolsFor/kindOf/withPagePath/defaultOp checks failed"
  );

  // 4. checked() & runTool() & runChecked(): missing/unknown args, non-loose schema validation, loose skips decode, security ordering (403 before 400), caller=null admin 403 & NOBODY 500, checks=false vs true.
  const strictTool: Tool = {
    name: "strict_t",
    description: "strict",
    parameters: Schema.Struct({ reqArg: Schema.String, optArg: Schema.optionalKey(Schema.Number) }),
    run: async (args) => args,
  };
  const docNoPathTool: Tool = {
    name: "doc_no_path_t",
    description: "takes document without path",
    parameters: Schema.Struct({ document: Schema.String }),
    run: async (args) => args,
  };
  const looseTool: Tool = {
    name: "loose_t",
    description: "loose",
    loose: true,
    parameters: Schema.Struct({ reqArg: Schema.String }),
    run: async (args) => args,
  };
  const adminStrictTool: Tool = {
    name: "admin_strict_t",
    description: "admin strict",
    admin: true,
    parameters: Schema.Struct({ reqArg: Schema.String }),
    run: async () => "secret",
  };
  const nobodyTouchTool: Tool = {
    name: "touch_caller_t",
    description: "reads caller",
    parameters: Schema.Struct({}),
    run: async (_args, c) => String(c.who.login),
  };
  const nobodyFreeTool: Tool = {
    name: "free_t",
    description: "no caller",
    parameters: Schema.Struct({}),
    run: async () => "free-ok",
  };

  const eMissing = await catchOpErr(() => runTool(strictTool, {}, adaAdmin, true));
  const eUnknown = await catchOpErr(() => runTool(strictTool, { reqArg: "a", extra: 1 }, adaAdmin, true));
  const eBoth = await catchOpErr(() => runTool(strictTool, { extra: 1 }, adaAdmin, true));
  const eDecode = await catchOpErr(() => runTool(strictTool, { reqArg: "a", optArg: "not-a-num" }, adaAdmin, true));
  const strictOk = await runTool(strictTool, { reqArg: "ok", optArg: 5 }, adaAdmin, true);
  const docNoPathOk = await runTool(docNoPathTool, { document: "/ada/alpha/sub.html" }, adaAdmin, true);
  const looseOk = await runTool(looseTool, { reqArg: 999 }, adaAdmin, true);
  const uncheckedOk = await runTool(strictTool, { extra: 1 }, adaAdmin, false);
  // Security ordering: non-admin with MISSING args gets 403 (NOT 400), and caller=null on admin tool gets 403!
  const eBobAdminMissing = await catchOpErr(() => runTool(adminStrictTool, {}, bobUser, true));
  const eNullAdmin = await catchOpErr(() => runTool(adminStrictTool, {}, null, true));
  const eNullTouch = await catchOpErr(() => runTool(nobodyTouchTool, {}, null, true));
  const nullFreeOk = await runTool(nobodyFreeTool, {}, null, true);

  check(
    failures,
    eMissing?.status === 400 &&
      eMissing.message.includes('needs "reqArg"') &&
      !eMissing.message.includes("takes no") &&
      eMissing.message.includes("Usage: strict_t(reqArg, [optArg])") &&
      eMissing.message.includes("The skill tool explains") &&
      eUnknown?.status === 400 &&
      eUnknown.message.includes('takes no "extra"') &&
      !eUnknown.message.includes("needs ") &&
      eBoth?.status === 400 &&
      eBoth.message.includes("needs") &&
      eBoth.message.includes("takes no") &&
      eDecode?.status === 400 &&
      eDecode.message.includes('Validation failed for tool "strict_t"') &&
      (strictOk as { reqArg?: string; optArg?: number })?.optArg === 5 &&
      (docNoPathOk as { document?: string; path?: unknown })?.document === "/ada/alpha/sub.html" &&
      (docNoPathOk as { path?: unknown })?.path === undefined &&
      (looseOk as { reqArg?: unknown })?.reqArg === 999 &&
      (uncheckedOk as { extra?: number })?.extra === 1 &&
      eBobAdminMissing?.status === 403 &&
      eNullAdmin?.status === 403 &&
      eNullAdmin.message.includes("Only an admin") &&
      eNullTouch?.status === 500 &&
      eNullTouch.message.includes("who's asking") &&
      nullFreeOk === "free-ok",
    "tools.ts checked/runTool/runChecked security-ordering and validation checks failed"
  );

  // 5. agentTools(tools, caller | () => Caller, guard) & toolResult(): asks (kind + plain + bad op), guard blocking before execute, lazy caller fn, error wrapping, toolResult all branches.
  let guardFires = 0;
  let guardBlock = false;
  let activeCaller: Caller = adaAdmin;
  const askTool: Tool = {
    name: "ask_t",
    label: "Ask Label",
    description: "asks",
    parameters: Schema.Struct({ target: Schema.String }),
    asks: (a) => (a.target ? `Confirm ${a.target}` : null),
    run: async (a, c) => `${c.who.login}:${a.target}`,
  };
  const failStrTool: Tool = {
    name: "fail_str_t",
    description: "throws non-error",
    parameters: Schema.Struct({}),
    run: async () => {
      throw "raw-boom";
    },
  };
  const failErrTool: Tool = {
    name: "fail_err_t",
    description: "throws Error",
    parameters: Schema.Struct({}),
    run: async () => {
      throw new Error("plain-boom");
    },
  };
  const wrapped = agentTools(
    [askTool, failStrTool, failErrTool, readKindClosed, docsKindClosed],
    () => activeCaller,
    async () => {
      guardFires++;
      if (guardBlock) throw new Error("guard-blocked");
    }
  );
  const [wAsk, wFail, wFailErr, wReadKind, wDocsKind] = wrapped;
  const askRes = await wAsk.asks?.({ target: "doc1" });
  const askNone = await catchAny(async () => wAsk.asks?.({}));
  const askBadOp = await catchAny(async () => wReadKind.asks?.({ op: "bogus" }));
  const askValidKind = await wReadKind.asks?.({ op: "read", document: docA.id });
  const askKindDelete = await wDocsKind.asks?.({ op: "delete_document", document: docA.id });
  const exec1 = await wAsk.execute("id1", { target: "doc1" });
  activeCaller = bobUser;
  const exec2 = await wAsk.execute("id2", { target: "doc2" });
  guardBlock = true;
  const guardErr = await catchAny(() => wAsk.execute("id3", { target: "doc3" }));
  guardBlock = false;
  const nonErrWrapped = await catchAny(() => wFail.execute("id4", {}));
  const errWrapped = await catchAny(() => wFailErr.execute("id4b", {}));
  // Static caller object variant
  const staticWrapped = agentTools([strictTool], adaAdmin);
  const staticExec = await staticWrapped[0].execute("id5", { reqArg: "s" });

  // toolResult() all branches
  const trStr = toolResult("hello");
  const trObj = toolResult({ a: 1 });
  const trItems = toolResult([{ type: "text", text: "raw-item" }]);
  const trNonItems = toolResult([1, 2]);
  const trEmptyObjArr = toolResult([{}]);

  check(
    failures,
    wAsk.label === "Ask Label" &&
      wFail.label === "fail_str_t" &&
      askRes === "Confirm doc1" &&
      askNone instanceof OperationError &&
      askBadOp instanceof OperationError &&
      askValidKind === null &&
      typeof askKindDelete === "string" &&
      askKindDelete.includes(docA.title) &&
      exec1.content[0]?.type === "text" &&
      exec1.content[0].text === "ada:doc1" &&
      exec2.content[0]?.type === "text" &&
      exec2.content[0].text === "bob:doc2" &&
      guardFires === 5 &&
      guardErr instanceof Error &&
      guardErr.message === "guard-blocked" &&
      nonErrWrapped instanceof Error &&
      nonErrWrapped.message === "raw-boom" &&
      errWrapped instanceof Error &&
      errWrapped.message === "plain-boom" &&
      staticExec.content[0]?.type === "text" &&
      staticExec.content[0].text.includes('"reqArg": "s"') &&
      trStr.content[0]?.type === "text" &&
      trStr.content[0].text === "hello" &&
      trObj.content[0]?.type === "text" &&
      trObj.content[0].text === '{\n  "a": 1\n}' &&
      trItems.content[0]?.type === "text" &&
      trItems.content[0].text === "raw-item" &&
      trNonItems.content[0]?.type === "text" &&
      trNonItems.content[0].text === "[\n  1,\n  2\n]" &&
      trEmptyObjArr.content[0]?.type === "text" &&
      trEmptyObjArr.content[0].text === "[\n  {}\n]",
    "tools.ts agentTools/toolResult checks failed"
  );
}

/** Runs full boundary verification across `server/operations/operation.ts`, `agents/tools.ts`, `server/identity/grants.ts`, and `server/identity/admit.ts`. */
export async function checkAgentTokenAndDocScopeBoundaries(failures: string[]): Promise<void> {
  await checkOperationBoundaries(failures);
  await checkAgentsToolsBoundaries(failures);
  await checkGrantsAdmitAndUsers("document", failures);
  await checkDocumentTokenShares(failures);
}
