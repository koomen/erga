// Deep behavioral checks for server/operations/operation.ts wired into ops-docs-files-laws.ts.

import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { ConfigError, CredentialError, LOCKED, NotAllowed, NotFound } from "../../../server/directory/index.ts";
import { AuthError } from "../../../server/identity/index.ts";
import {
  actOf,
  approvalDocument,
  callDocument,
  described,
  findDocument,
  findWithRole,
  isSharedDocument,
  iso,
  namedDocument,
  offered,
  OperationError,
  pageLimit,
  platformOf,
  runInDocument,
  runOperation,
  said,
  turnDone,
  type Caller,
  type Operation,
} from "../../../server/operations/operation.ts";
import { DocumentBehind, DocumentReset } from "../../../server/platform.ts";
import { ROOT, server } from "../../../tests/helpers/app.ts";
import { disposeServer } from "./fixtures.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function safe(
  fn: () => Promise<unknown>
): Promise<{ ok: true; value: unknown } | { ok: false; status: number | null; message: string; offer?: string; err: unknown }> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    if (err instanceof OperationError) {
      return { ok: false, status: err.status, message: err.message, ...(err.offer ? { offer: err.offer } : {}), err };
    }
    return { ok: false, status: null, message: err instanceof Error ? err.message : String(err), err };
  }
}

export async function runOperationCoreChecks(): Promise<void> {
  // 1. Pure helpers: said, iso, pageLimit, isSharedDocument, platformOf, described, actOf
  assert(said("hello") === "hello", "said string");
  assert(said("a".repeat(250)).length === 200, "said clips at 200");
  assert(said(42) === "42", "said number");
  assert(said(undefined) === "(none)", "said undefined");
  assert(said({ a: 1 }) === '{"a":1}', "said object");

  assert(iso(1000) === "1970-01-01T00:00:01.000Z", "iso timestamp");
  assert(iso(0) === null && iso(null) === null && iso(undefined) === null, "iso nullish/zero");

  assert(pageLimit("", 20, 100) === 20, "pageLimit empty string fallback");
  assert(pageLimit(null, 20, 100) === 20 && pageLimit(undefined, 20) === 20, "pageLimit nullish fallback");
  assert(pageLimit("abc", 15, 50) === 15, "pageLimit NaN fallback");
  assert(pageLimit(0, 20, 100) === 1 && pageLimit(-5, 20, 100) === 1, "pageLimit floor 1");
  assert(pageLimit(3.9, 20, 100) === 3, "pageLimit truncates decimals");
  assert(pageLimit(200, 20, 50) === 50, "pageLimit clamps max");
  assert(pageLimit(200, 20) === 200, "pageLimit without max unclamped");

  assert(isSharedDocument(null) === false && isSharedDocument(123) === false, "isSharedDocument non-string");
  assert(
    isSharedDocument("/erga/shared") === true && isSharedDocument("https://a.example/erga/shared/?x=1#h") === true,
    "isSharedDocument true"
  );
  assert(isSharedDocument("/erga/other") === false, "isSharedDocument false");

  const s = server();
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.signedIn("bob", "Bob", { create: true });
    await s.dir.users.signedIn("cy", "Cy", { create: true });
    await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");
    const doc = (await s.dir.add({ id: "op111111", owner: "ada", title: "Alpha", slug: "alpha", created: 1000 })).doc;
    await s.dir.share({ login: "ada", admin: true }, doc.id, "bob", "viewer");

    const ada: Caller = { dir: s.dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT, platform: s.platform };
    const bob: Caller = { dir: s.dir, who: { login: "bob" }, name: "Bob", origin: ROOT, platform: s.platform };
    const cy: Caller = { dir: s.dir, who: { login: "cy" }, name: "Cy", origin: ROOT, platform: s.platform };

    // platformOf missing -> 501
    const noPlat = await safe(async () => platformOf({ ...ada, platform: undefined }));
    assert(!noPlat.ok && noPlat.status === 501 && noPlat.message.includes("reachable"), "platformOf missing 501");
    assert(platformOf(ada) === s.platform, "platformOf returns platform");

    // described with and without origin
    const dWithOrig = described(doc, ada);
    const dNoOrig = described(doc, { ...ada, origin: undefined });
    assert(dWithOrig.url === `${ROOT}/ada/alpha` && !("url" in dNoOrig), "described origin toggle");

    // actOf with/without via & token
    const actPlain = actOf({ ...ada, who: { login: "Ada" } });
    assert(actPlain.login === "ada" && !("via" in actPlain) && !("grant" in actPlain), "actOf plain");
    const actFull = actOf({
      ...ada,
      who: { login: "Ada", via: "mcp" },
      token: {
        id: "g-1",
        label: "L",
        scope: "documents",
        docId: null,
        expires: 9_000_000_000_000,
        created: 1,
        lastUsed: null,
        login: "ada",
      },
    });
    assert(actFull.login === "ada" && actFull.via === "mcp" && actFull.grant === "g-1", "actOf via + grant");

    // 2. offered(): wide+onlyDoc, admin+!actsAsAdmin (must NOT call off!), off returns reason vs null
    let offCalled = 0;
    const mkOp = (extra: Partial<Operation>): Operation =>
      ({
        name: "test_op",
        description: "t",
        parameters: {} as Operation["parameters"],
        run: async () => ({ ok: true }),
        ...extra,
      }) as Operation;

    assert(
      (await offered(mkOp({ wide: true }), { ...ada, who: { login: "ada", onlyDoc: doc.id } })) === false,
      "offered wide blocked by onlyDoc"
    );
    assert((await offered(mkOp({ wide: true }), ada)) === true, "offered wide allowed without onlyDoc");
    offCalled = 0;
    assert(
      (await offered(
        mkOp({
          admin: true,
          off: async () => {
            offCalled++;
            return null;
          },
        }),
        bob
      )) === false && offCalled === 0,
      "offered admin check runs before off()"
    );
    assert((await offered(mkOp({ off: async () => "disabled" }), ada)) === false, "offered off reason -> false");
    assert((await offered(mkOp({ off: async () => null }), ada)) === true, "offered off null -> true");

    // 3. runOperation: admin 403 messages (token, via, direct locked, non-admin), wide onlyDoc 403, off 403, all error translations
    const adminOp = mkOp({ name: "adm_x", admin: true });
    const admToken = await safe(() =>
      runOperation(
        adminOp,
        {},
        {
          ...ada,
          who: { login: "ada", admin: false },
          token: {
            id: "g1",
            label: "L",
            scope: "documents",
            docId: null,
            expires: 9_000_000_000_000,
            created: 1,
            lastUsed: null,
            login: "ada",
          },
        }
      )
    );
    assert(
      !admToken.ok && admToken.status === 403 && admToken.message === `adm_x needs an admin token: ${LOCKED}`,
      "admin token locked 403"
    );
    const admVia = await safe(() => runOperation(adminOp, {}, { ...ada, who: { login: "ada", admin: false, via: "agent" } }));
    assert(!admVia.ok && admVia.status === 403 && admVia.message.includes("your agent here has no admin power"), "admin via locked 403");
    const admDirect = await safe(() => runOperation(adminOp, {}, { ...ada, who: { login: "ada", admin: false } }));
    assert(!admDirect.ok && admDirect.status === 403 && admDirect.message === LOCKED, "admin direct locked 403");
    const admNon = await safe(() => runOperation(adminOp, {}, bob));
    assert(
      !admNon.ok && admNon.status === 403 && admNon.message === "adm_x is for the server's admins only, and bob isn't one.",
      "non-admin 403"
    );

    const wideOp = mkOp({ name: "wide_x", wide: true });
    const wideBlocked = await safe(() => runOperation(wideOp, {}, { ...ada, who: { login: "ada", onlyDoc: doc.id } }));
    assert(
      !wideBlocked.ok && wideBlocked.status === 403 && wideBlocked.message.includes("wide_x isn't for a document token"),
      "wide onlyDoc 403"
    );

    const offOp = mkOp({ off: async () => "turned off now" });
    const offBlocked = await safe(() => runOperation(offOp, {}, ada));
    assert(!offBlocked.ok && offBlocked.status === 403 && offBlocked.message === "turned off now", "off 403");

    // Error translations in runOperation
    const tOpErr = await safe(() =>
      runOperation(
        mkOp({
          run: async () => {
            throw new OperationError({ message: "op-err", status: 418 });
          },
        }),
        {},
        ada
      )
    );
    assert(!tOpErr.ok && tOpErr.status === 418 && tOpErr.message === "op-err", "OperationError passthrough");
    const tNotFound = await safe(() =>
      runOperation(
        mkOp({
          run: async () => {
            throw new NotFound({ message: "gone" });
          },
        }),
        {},
        ada
      )
    );
    assert(!tNotFound.ok && tNotFound.status === 404 && tNotFound.message === "gone", "NotFound -> 404");
    const tNotAllowedOffer = await safe(() =>
      runOperation(
        mkOp({
          run: async () => {
            throw new NotAllowed({ message: "no", offer: "upgrade" });
          },
        }),
        {},
        ada
      )
    );
    assert(!tNotAllowedOffer.ok && tNotAllowedOffer.status === 403 && tNotAllowedOffer.offer === "upgrade", "NotAllowed with offer");
    const tNotAllowedPlain = await safe(() =>
      runOperation(
        mkOp({
          run: async () => {
            throw new NotAllowed({ message: "no" });
          },
        }),
        {},
        ada
      )
    );
    assert(!tNotAllowedPlain.ok && tNotAllowedPlain.status === 403 && !("offer" in tNotAllowedPlain), "NotAllowed without offer");
    const tCfg = await safe(() =>
      runOperation(
        mkOp({
          run: async () => {
            throw new ConfigError({ message: "bad cfg" });
          },
        }),
        {},
        ada
      )
    );
    assert(!tCfg.ok && tCfg.status === 400 && tCfg.message === "bad cfg", "ConfigError -> 400");
    const tCred = await safe(() =>
      runOperation(
        mkOp({
          run: async () => {
            throw new CredentialError({ message: "bad cred" });
          },
        }),
        {},
        ada
      )
    );
    assert(!tCred.ok && tCred.status === 400 && tCred.message === "bad cred", "CredentialError -> 400");
    const tAuth = await safe(() =>
      runOperation(
        mkOp({
          run: async () => {
            throw new AuthError({ message: "bad auth" });
          },
        }),
        {},
        ada
      )
    );
    assert(!tAuth.ok && tAuth.status === 400 && tAuth.message === "bad auth", "AuthError -> 400");
    const tBehind = await safe(() =>
      runOperation(
        mkOp({
          run: async () => {
            throw new DocumentBehind("write");
          },
        }),
        {},
        ada
      )
    );
    assert(!tBehind.ok && tBehind.status === 503 && tBehind.message.includes("before the last update"), "DocumentBehind -> 503");
    // A deploy reset a document during a write (worker/objects/document-door.ts): try again, not "The tool failed" (500).
    const tReset = await safe(() =>
      runOperation(
        mkOp({
          run: async () => {
            throw new DocumentReset("write");
          },
        }),
        {},
        ada
      )
    );
    assert(!tReset.ok && tReset.status === 503 && tReset.message.includes("restarted for an update"), "DocumentReset -> 503");
    const tRaw = await safe(() =>
      runOperation(
        mkOp({
          run: async () => {
            throw new Error("unexpected");
          },
        }),
        {},
        ada
      )
    );
    assert(!tRaw.ok && tRaw.status === null && tRaw.message === "unexpected", "unknown Error rethrown raw");

    // 4. named / namedDocument / findDocument / findWithRole
    assert((await findDocument({ ...ada, here: doc.id }, undefined, "open")).id === doc.id, "ref undefined uses here");
    assert((await findDocument({ ...ada, here: doc.id }, "", "open")).id === doc.id, "ref empty string uses here");
    assert((await findDocument({ ...ada, here: "other999" }, doc.id, "open")).id === doc.id, "explicit ref overrides here");
    const badRefType = await safe(() => findDocument(ada, 123, "open"));
    assert(!badRefType.ok && badRefType.status === 400 && badRefType.message.includes("Name the document"), "non-string ref 400");
    const badRefBlank = await safe(() => findDocument(ada, "   ", "open"));
    assert(!badRefBlank.ok && badRefBlank.status === 400, "blank ref 400");
    assert((await findDocument(ada, `/d/${doc.id}`, "open")).id === doc.id, "/d/<id> resolution");
    assert((await findDocument(ada, "alpha", "open")).id === doc.id, "1-segment own slug resolution");
    const slashOnly = await safe(() => findDocument(ada, "/", "open"));
    assert(!slashOnly.ok && slashOnly.status === 404, "slash-only ref 404");

    // Verify ID.test and OWNER.test guard openAs from invalid inputs
    const openAsCalls: unknown[][] = [];
    const spyDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      openAs: async (...a: unknown[]) => {
        openAsCalls.push(a);
        return s.dir.openAs(...(a as Parameters<typeof s.dir.openAs>));
      },
    });
    const badId = await safe(() => findDocument({ ...ada, dir: spyDir }, "/d/not-valid-id!", "open"));
    assert(!badId.ok && badId.status === 404 && openAsCalls.length === 0, "ID.test skips openAs on invalid id");
    const badOwner = await safe(() => findDocument({ ...ada, dir: spyDir }, "/BAD_OWNER!/slug", "open"));
    assert(!badOwner.ok && badOwner.status === 404 && openAsCalls.length === 0, "OWNER.test skips openAs on invalid owner");

    // onlyDoc mismatch -> 403 exact message
    const wrongTok = await safe(() => findDocument({ ...ada, who: { login: "ada", onlyDoc: "other999" } }, doc.id, "open"));
    assert(
      !wrongTok.ok && wrongTok.status === 403 && wrongTok.message === "This token reaches one document only, and that isn't it.",
      "onlyDoc 403 exact"
    );

    // namedDocument works even with no role (cy has no access!)
    assert((await namedDocument(cy, doc.id)).id === doc.id, "namedDocument succeeds without role");

    // findWithRole exact messages for delete, share, comment, edit
    const rDel = await safe(() => findWithRole(bob, doc.id, "delete"));
    assert(!rDel.ok && rDel.status === 403 && rDel.message === "Only its owner can delete a document.", "delete refusal message");
    // Who may share comes with the role: a viewer does not.
    const reviewDelete = await safe(() => approvalDocument(bob, doc.id, "delete_document"));
    assert(
      !reviewDelete.ok && reviewDelete.status === 403 && reviewDelete.message === rDel.message,
      "a viewer cannot be asked to delete a document"
    );
    const bobOpens = await findWithRole(bob, doc.id, "open");
    assert(bobOpens.role === "viewer" && bobOpens.shares === false, "a viewer's role comes with shares: false");
    const rCom = await safe(() => findWithRole(bob, doc.id, "comment"));
    assert(
      !rCom.ok && rCom.status === 403 && rCom.message === "You can't see or add comments on that document.",
      "comment refusal message"
    );
    const rEdit = await safe(() => findWithRole(bob, doc.id, "edit"));
    assert(!rEdit.ok && rEdit.status === 403 && rEdit.message === "You can't edit that document.", "edit refusal message");

    // 5. callDocument, runInDocument, turnDone
    const ranDocs: string[] = [];
    const seenReqs: { url: string; method: string; turn: string | null; person: string | null; grant: string | null; body: string }[] = [];
    let nextFetch: (req: Request) => Promise<Response> = async () =>
      new Response(JSON.stringify({ ok: true, content: [{ type: "text", text: "ok" }] }), {
        headers: { "Content-Type": "application/json" },
      });
    const docPlat = {
      ...s.platform,
      docs: {
        ...s.platform.docs,
        fetch: async (_d: unknown, req: Request) => {
          const body = req.method === "POST" ? await req.clone().text() : "";
          seenReqs.push({
            url: req.url,
            method: req.method,
            turn: req.headers.get(DOC_HEADERS.turn),
            person: req.headers.get(DOC_HEADERS.person),
            grant: req.headers.get(DOC_HEADERS.grant),
            body,
          });
          return nextFetch(req);
        },
      },
    } as unknown as NonNullable<Caller["platform"]>;

    const cDoc: Caller = {
      ...ada,
      name: undefined,
      origin: undefined,
      platform: docPlat,
      turn: "turn-9",
      ranIn: (d) => ranDocs.push(d.id),
    };
    const rCall = await callDocument(cDoc, doc, "/api/ping", { method: "GET" });
    const personFallback = JSON.parse(decodeURIComponent(seenReqs[0]!.person ?? "{}")) as { login?: string; name?: string };
    assert(
      rCall.status === 200 &&
        ranDocs[0] === doc.id &&
        seenReqs[0]!.url === "https://erga.invalid/api/ping" &&
        seenReqs[0]!.turn === "turn-9" &&
        personFallback.name === "ada" &&
        seenReqs[0]!.grant === null,
      "callDocument fallback origin + name + null grant + ranIn + turn"
    );

    // Explicit origin, name, and token forwarded by callDocument & runInDocument
    const cFull: Caller = {
      ...cDoc,
      name: "Ada Real",
      origin: ROOT,
      token: {
        id: "g-77",
        label: "L",
        scope: "documents",
        docId: null,
        expires: 9_000_000_000_000,
        created: 1,
        lastUsed: null,
        login: "ada",
      },
    };
    await callDocument(cFull, doc, "/api/ping?x=1", { method: "GET" });
    const personExplicit = JSON.parse(decodeURIComponent(seenReqs.at(-1)!.person ?? "{}")) as { name?: string };
    assert(
      seenReqs.at(-1)!.url === `${ROOT}/api/ping?x=1` && personExplicit.name === "Ada Real" && seenReqs.at(-1)!.grant === "g-77",
      "callDocument forwards explicit origin, name, and grant"
    );

    // runInDocument: strips undefined keys, uses explicit origin, & succeeds
    const rOk = await runInDocument(cFull, doc, "write", { path: "a.html", content: "hi", extra: undefined });
    assert(
      rOk[0]?.type === "text" &&
        rOk[0].text === "ok" &&
        seenReqs.at(-1)!.url.startsWith(`${ROOT}/api/operations/write`) &&
        !seenReqs.at(-1)!.body.includes("extra"),
      "runInDocument ok, explicit origin & strips undefined"
    );

    // NoSuchOperation (404), BadRequest (400), OperationFailed (400)
    nextFetch = async () =>
      new Response(JSON.stringify({ _tag: "NoSuchOperation", ok: false, error: "no such op" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    const r404 = await safe(() => runInDocument(cDoc, doc, "nope", {}));
    assert(!r404.ok && r404.status === 404 && r404.message === "no such op", "runInDocument 404 NoSuchOperation");

    nextFetch = async () =>
      new Response(JSON.stringify({ _tag: "BadRequest", ok: false, error: "bad req" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    const r400 = await safe(() => runInDocument(cDoc, doc, "write", {}));
    assert(!r400.ok && r400.status === 400 && r400.message === "bad req", "runInDocument 400 BadRequest");

    nextFetch = async () =>
      new Response(JSON.stringify({ _tag: "OperationFailed", ok: false, error: "op failed" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    const r422 = await safe(() => runInDocument(cDoc, doc, "write", {}));
    assert(!r422.ok && r422.status === 400 && r422.message === "op failed", "runInDocument OperationFailed -> 400");

    // HTTP 400 untagged JSON error (boundary status >= 400), HTTP 409 JSON error, HTTP 502 non-JSON -> 500 fallback
    nextFetch = async () =>
      new Response(JSON.stringify({ error: "plain-400" }), { status: 400, headers: { "Content-Type": "application/json" } });
    const r400Plain = await safe(() => runInDocument(cDoc, doc, "write", {}));
    assert(!r400Plain.ok && r400Plain.status === 400 && r400Plain.message === "plain-400", "runInDocument plain 400 json error");

    nextFetch = async () =>
      new Response(JSON.stringify({ error: "conflict!" }), { status: 409, headers: { "Content-Type": "application/json" } });
    const r409 = await safe(() => runInDocument(cDoc, doc, "write", {}));
    assert(!r409.ok && r409.status === 409 && r409.message === "conflict!", "runInDocument 409 json error");

    nextFetch = async () => new Response("bad gateway", { status: 502 });
    const r502 = await safe(() => runInDocument(cDoc, doc, "write", {}));
    assert(!r502.ok && r502.status === 500 && r502.message === "The document answered 502.", "runInDocument 502 non-json -> 500");

    // Malformed 200 payload triggers non-HttpClientError decode error -> 500 with Error.message (not String(e))
    nextFetch = async () => new Response(JSON.stringify({ bad: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    const rDec = await safe(() => runInDocument(cDoc, doc, "write", {}));
    assert(
      !rDec.ok && rDec.status === 500 && rDec.message.length > 0 && !rDec.message.startsWith("SchemaError:"),
      `runInDocument decode failure -> 500 with e.message (got ${!rDec.ok ? rDec.message : "ok"})`
    );

    // Non-DocumentBehind transport error wrapped as OperationError(500), whereas DocumentBehind rethrown directly
    nextFetch = async () => {
      throw new Error("net down");
    };
    const rNet = await safe(() => runInDocument(cDoc, doc, "write", {}));
    assert(
      !rNet.ok && rNet.err instanceof OperationError && rNet.status === 500 && rNet.message === "The document answered 500.",
      "runInDocument non-DocumentBehind transport error -> OperationError 500"
    );

    nextFetch = async () => {
      throw new DocumentBehind("write");
    };
    const rBeh = await safe(() => runInDocument(cDoc, doc, "write", {}));
    assert(!rBeh.ok && rBeh.err instanceof DocumentBehind, "runInDocument rethrows DocumentBehind");

    // turnDone sends /api/turn-done and ignores errors
    seenReqs.length = 0;
    await turnDone({ ...cDoc, turn: undefined }, doc);
    assert(
      seenReqs.length === 1 && seenReqs[0]!.url.endsWith("/api/turn-done") && seenReqs[0]!.turn === null,
      "turnDone posts & omits turn header when absent"
    );
  } finally {
    await disposeServer(s);
  }
}
