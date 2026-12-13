// Deep boundary checks for isolate-caches-laws.ts:
//   - server/directory/identities.ts (full coverage of vouchedEmails, usernameFrom, groupsOf, find, of, byLogin, emails, link, used, usernameProblem, inUse, suggest, createAccount)
//   - server/documents/routes.ts (PAGES 405/Allow, listDocuments, ergaAddress, documentRoute, /_home, /api/operations|tools|turn-done, AWAITED PUT, WS origin & 101 trackRoom, sandbox/nosniff/OWN_ACCOUNT, forwarded/forwardedAs)
//   - server/directory/{users,directory}.ts exact TTL (< vs <= 10s), rememberRow/evictBefore, avatars, claimFirstAdmin, People.addUser, factsOf/forgetAccess
//   - the one sign-in rule across two isolates: a change of the rule, of the group, or of the list ends a person's access
//     at once where it was made, and on the other isolate after 10 s at the latest (her place on the list: at once)
//   - reuses checkParentFetchBoundaries (pages-origin.ts) and checkGrantsAdmitAndUsers + checkOneRuleBoundaries (admit/users/directory)

import * as Effect from "effect/Effect";
import { DOC_HEADERS } from "../../../contracts/http/index.ts";
import { type Proven, withCaller } from "../../../gate/caller.ts";
import { HOME_OWNER, HOME_SLUG } from "../../../document/model/names.ts";
import { Directory, NotAllowed } from "../../../server/directory/index.ts";
import { groupsOf, Identities, usernameFrom, vouchedEmails, type Vouched } from "../../../server/directory/identities.ts";
import { documentRoute, documentRoutes, ergaAddress, forwarded, forwardedAs } from "../../../server/documents/routes.ts";
import { runOn, toWeb } from "../../../server/http.ts";
import { sessionOf } from "../../../server/identity/admit.ts";
import { OWN_ACCOUNT } from "../../../server/pages/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { checkParentFetchBoundaries } from "../sites/pages-origin-checks.ts";
import { check, checkGrantsAdmitAndUsers } from "./grants-revocation-checks.ts";
import { checkOneRuleBoundaries } from "./sign-in-decides-checks.ts";

const ROOT = { login: "root", admin: true } as const;
const REAL_DATE_NOW = Date.now;

async function checkIdentitiesBoundaries(failures: string[]): Promise<void> {
  // 1. vouchedEmails, usernameFrom, groupsOf
  const emails = vouchedEmails({
    emails: [
      { email: "  Alice@Example.COM ", verified: true },
      { email: "alice@example.com", verified: true },
      { email: "unverified@example.com", verified: false },
      { email: "123+alice@users.noreply.github.com", verified: true },
      { email: "not-an-email", verified: true },
      { email: "bad@host", verified: true },
      { email: "bob@example.com", verified: true },
    ],
  });
  check(failures, JSON.stringify(emails) === JSON.stringify(["alice@example.com", "bob@example.com"]), `vouchedEmails: ${emails}`);

  check(failures, usernameFrom("Élodie.Smith+1@example.com") === "e-lodie-smith-1", "usernameFrom NFKD & @ split");
  check(failures, usernameFrom("---a---b---") === "a-b", "usernameFrom dash collapse/trim");
  check(failures, usernameFrom(`${"a".repeat(31)}-tail`) === "a".repeat(31), "usernameFrom 32-char trim trailing dash");
  check(failures, usernameFrom("@@@") === "", "usernameFrom empty");

  check(failures, groupsOf(null).length === 0 && groupsOf(undefined).length === 0 && groupsOf("").length === 0, "groupsOf nullish/empty");
  check(failures, groupsOf("{bad-json").length === 0 && groupsOf('{"a":1}').length === 0, "groupsOf invalid/non-array");
  check(failures, JSON.stringify(groupsOf('["g1", 2]')) === JSON.stringify(["g1", "2"]), "groupsOf array stringify");

  // 2. Identities class: find (full row, nullish fields, orphan eviction), of, byLogin, emails, link, used, usernameProblem, inUse, suggest, createAccount
  const sql = memory();
  const dir = new Directory(sql, { admins: ["root"], providers: ["github", "google"] });
  const ids = dir.identities;

  // Missing find
  check(failures, (await ids.find("github", "missing")) === null, "identities.find missing -> null");

  // createAccount: validation errors (empty, >39, invalid chars, --, a reserved name, bootstrap admin inUse)
  const hasProb = (p: string | null) => typeof p === "string" && p.length > 0;
  check(failures, hasProb(await ids.usernameProblem("   ")), "usernameProblem empty");
  check(failures, hasProb(await ids.usernameProblem("a".repeat(40))), "usernameProblem >39");
  check(failures, (await ids.usernameProblem("a".repeat(39))) === null, "usernameProblem exact 39 ok");
  check(failures, (await ids.usernameProblem("a")) === null, "usernameProblem 1-char ok");
  check(failures, hasProb(await ids.usernameProblem("bad_name")), "usernameProblem underscore");
  check(
    failures,
    hasProb(await ids.usernameProblem("-lead")) && hasProb(await ids.usernameProblem("trail-")),
    "usernameProblem leading/trailing dash"
  );
  check(failures, hasProb(await ids.usernameProblem("a--b")), "usernameProblem double dash");
  // A reserved name (shared/reserved-names.ts) makes no account, in any case; suggest steps past it.
  let threwReserved = "";
  try {
    await Effect.runPromise(
      ids.createAccount("Agent", { provider: "github", subject: "gh-agent", handle: "agent", name: null, emails: [] })
    );
  } catch (e) {
    threwReserved = e instanceof NotAllowed ? e.message : "";
  }
  check(failures, threwReserved === '"agent" is reserved: choose another.', `createAccount reserved: ${threwReserved}`);
  check(failures, (await ids.find("github", "gh-agent")) === null && !(await ids.inUse("agent")), "createAccount reserved writes nothing");
  check(failures, (await ids.suggest({ handle: "agent", name: null })) === "agent2", "suggest steps past a reserved name");
  check(failures, (await ids.inUse("ROOT")) === true, "inUse bootstrap admin");
  check(failures, (await ids.inUse("freeuser")) === false, "inUse unused name");

  // createAccount: normal user with waited waitlist row, avatar, emails, groups
  await sql.run("INSERT INTO people (id, provider, handle, role, created) VALUES (77, 'github', 'ada-gh', 'user', 1)");
  const vAda: Vouched = {
    provider: "github",
    subject: "gh-100",
    handle: "AdaGH",
    name: "  Ada Lovelace  ",
    emails: [
      { email: "Ada@Example.com", verified: true },
      { email: "ada@users.noreply.github.com", verified: true },
    ],
    groups: ["org:acme"],
    picture: "https://avatars.githubusercontent.com/u/100",
  };
  const createdLogin = await Effect.runPromise(ids.createAccount("  Ada  ", vAda, { role: "user", waited: 77 }));
  check(failures, createdLogin === "ada", `createAccount login: ${createdLogin}`);
  const waitedRows = await sql.all("SELECT id FROM people WHERE id = 77");
  check(failures, waitedRows.length === 0, "createAccount deletes waited people row");
  check(failures, JSON.stringify(await ids.emailsOf("ADA")) === JSON.stringify(["ada@example.com"]), "emailsOf after createAccount");

  // Duplicate username & duplicate identity rejected by createAccount
  let threwDupUser = false;
  try {
    await Effect.runPromise(ids.createAccount("ada", { ...vAda, subject: "gh-999" }));
  } catch (e) {
    threwDupUser = e instanceof NotAllowed;
  }
  check(failures, threwDupUser, "createAccount rejects taken username");
  let threwDupSub = false;
  try {
    await Effect.runPromise(ids.createAccount("ada2", vAda));
  } catch (e) {
    threwDupSub = e instanceof NotAllowed;
  }
  check(failures, threwDupSub, "createAccount rejects already-linked subject");

  // createAccount with admin role vs no role (group-only) & name fallback to login
  const admLogin = await Effect.runPromise(
    ids.createAccount("boss", { provider: "github", subject: "gh-boss", handle: "boss", name: "   ", emails: [] }, { role: "admin" })
  );
  const bossUser = await dir.users.get(admLogin, { fresh: true });
  check(
    failures,
    bossUser?.role === "admin" && bossUser?.name === "boss" && bossUser?.access === false,
    "createAccount admin & name fallback"
  );
  const grpLogin = await Effect.runPromise(
    ids.createAccount("grpuser", { provider: "github", subject: "gh-grp", handle: "grp", name: null, emails: [] })
  );
  const grpUser = await dir.users.get(grpLogin, { fresh: true });
  check(failures, grpUser?.role === "user" && grpUser?.access === false, "createAccount group-only user has access=false");

  // find() hydrates every field of Users.known
  await sql.run(
    "UPDATE users SET added_by = 'root', added_via = 'web', sessions = 555, avatar = 'https://avatars.githubusercontent.com/u/101' WHERE login = 'ada'"
  );
  dir.users.forget("ada");
  const foundAda = await ids.find("github", "gh-100");
  const hydratedAda = await dir.users.get("ada");
  check(
    failures,
    foundAda != null &&
      foundAda.login === "ada" &&
      foundAda.handle === "AdaGH" &&
      foundAda.lastUsed != null &&
      foundAda.sessionsEnded === 555 &&
      JSON.stringify(foundAda.groups) === JSON.stringify(["org:acme"]) &&
      hydratedAda?.name === "Ada Lovelace" &&
      hydratedAda?.addedBy === "root" &&
      hydratedAda?.addedVia === "web" &&
      hydratedAda?.avatar === "https://avatars.githubusercontent.com/u/101" &&
      hydratedAda?.lastSeen != null &&
      hydratedAda?.ended === 555,
    "identities.find full hydration"
  );

  // find() with null u_last_seen / last_used / added_by / added_via / avatar
  await sql.run("UPDATE users SET last_seen = NULL, sessions = 0, added_by = NULL, added_via = NULL, avatar = NULL WHERE login = 'ada'");
  await sql.run("UPDATE identities SET last_used = NULL WHERE provider = 'github' AND subject = 'gh-100'");
  dir.users.forget("ada");
  const foundNulls = await ids.find("github", "gh-100");
  const hydratedNulls = await dir.users.get("ada");
  check(
    failures,
    foundNulls != null &&
      foundNulls.lastUsed === null &&
      foundNulls.sessionsEnded === 0 &&
      hydratedNulls?.name === "Ada Lovelace" &&
      hydratedNulls?.lastSeen === null &&
      hydratedNulls?.addedBy === null &&
      hydratedNulls?.addedVia === null &&
      hydratedNulls?.avatar === null,
    "identities.find null fallbacks"
  );

  // link(): link second provider to ada, idempotent re-link, reject other account's subject, reject duplicate provider
  const vAdaGoogle: Vouched = {
    provider: "google",
    subject: "g-100",
    handle: "ada@example.com",
    name: "Ada",
    emails: [{ email: "ada-g@example.com", verified: true }],
    groups: ["workspace:example.com"],
    picture: "https://avatars.githubusercontent.com/u/102",
  };
  await Effect.runPromise(ids.link("ADA", vAdaGoogle));
  await Effect.runPromise(ids.link("ada", vAdaGoogle)); // idempotent
  let threwOtherAcct = false;
  try {
    await Effect.runPromise(ids.link("boss", vAdaGoogle));
  } catch (e) {
    threwOtherAcct = e instanceof NotAllowed;
  }
  let threwSameProv = false;
  try {
    await Effect.runPromise(ids.link("ada", { ...vAdaGoogle, subject: "g-200" }));
  } catch (e) {
    threwSameProv = e instanceof NotAllowed;
  }
  check(failures, threwOtherAcct && threwSameProv, "identities.link conflict guards");
  // A write that the database refuses (another sign-in took the account between the check and the write) is a refusal
  // with words, not a server fault. (createAccount's: tests/unit/server/accounts.test.ts.)
  const racing = new Identities(
    {
      ...sql,
      batch: async () => {
        throw new Error("UNIQUE constraint failed");
      },
    },
    dir.users
  );
  const lost = (run: Effect.Effect<unknown, NotAllowed>, words: string) =>
    Effect.runPromise(run).then(
      () => false,
      (e) => e instanceof NotAllowed && e.message.includes(words)
    );
  check(
    failures,
    await lost(racing.link("carol", { ...vAdaGoogle, subject: "g-300" }), ", or this "),
    "identities.link: a lost race is refused"
  );

  // of() & byLogin() & refreshEmails()
  const adaIds = await ids.of("ADA");
  const allByLogin = await ids.byLogin();
  check(
    failures,
    adaIds.length === 2 && adaIds[0]!.provider === "github" && adaIds[1]!.provider === "google" && allByLogin.get("ada")?.length === 2,
    "identities.of & byLogin"
  );
  await ids.refreshEmails("ada", { ...vAdaGoogle, emails: [{ email: "new@example.com", verified: true }] });
  check(
    failures,
    JSON.stringify(await ids.emailsOf("ada")) === JSON.stringify(["ada@example.com", "new@example.com"]),
    "identities.refreshEmails replaces per provider"
  );

  // used(): updates avatar (forgets user cache BEFORE find!), preserves handle/groups when null/empty, replaces groups when []
  await dir.users.get("ada"); // warm cache with old avatar
  await ids.used({
    provider: "google",
    subject: "g-100",
    handle: "",
    groups: null,
    picture: "https://avatars.githubusercontent.com/u/103",
  });
  const userAfterUsed = await dir.users.get("ada");
  const afterUsedKeep = await ids.find("google", "g-100");
  check(
    failures,
    afterUsedKeep?.handle === "ada@example.com" &&
      JSON.stringify(afterUsedKeep?.groups) === JSON.stringify(["workspace:example.com"]) &&
      userAfterUsed?.avatar === "https://avatars.githubusercontent.com/u/103",
    "identities.used preserves handle/groups when omitted & updates avatar"
  );
  // used() on missing subject does not crash (if (row) false branch)
  await ids.used({ provider: "google", subject: "nonexistent-sub", handle: "x", groups: null, picture: null });
  await ids.used({ provider: "google", subject: "g-100", handle: "ada2@example.com", groups: [], picture: null });
  const afterUsedClear = await ids.find("google", "g-100");
  check(
    failures,
    afterUsedClear?.handle === "ada2@example.com" && afterUsedClear?.groups.length === 0,
    "identities.used replaces handle & clears groups with []"
  );

  // inUse across documents.owner, permissions.login, slug_history.owner, orphan identity eviction in find()
  await sql.run("INSERT INTO documents (id, owner, slug, title, created) VALUES ('docinuse', 'docowner', 's', 'T', 1)");
  await sql.run("INSERT INTO permissions (doc_id, login, role, granted) VALUES ('docinuse', 'permuser', 'viewer', 1)");
  await sql.run("INSERT INTO slug_history (owner, slug, doc_id) VALUES ('histowner', 'old', 'docinuse')");
  await sql.run("INSERT INTO identities (provider, subject, login, handle, created) VALUES ('github', 'gh-orphan', 'orphan', 'o', 1)");
  check(
    failures,
    (await ids.inUse("docowner")) && (await ids.inUse("permuser")) && (await ids.inUse("histowner")) && (await ids.inUse("orphan")),
    "inUse checks documents, permissions, slug_history, identities"
  );
  const orphanRow = await ids.find("github", "gh-orphan");
  check(
    failures,
    orphanRow != null && orphanRow.login === "orphan" && orphanRow.sessionsEnded === 0,
    "identities.find orphan evicts & returns"
  );

  // suggest(): handle, taken -> handle2, empty handle falls back to name, both empty -> ""
  check(failures, (await ids.suggest({ handle: "ada@example.com", name: "Ada" })) === "ada2", "suggest appends 2 when taken");
  check(failures, (await ids.suggest({ handle: "", name: "Grace Hopper" })) === "grace-hopper", "suggest falls back to name");
  check(failures, (await ids.suggest({ handle: "@@@", name: "!!!" })) === "", "suggest empty -> ''");
}

async function checkDocumentRoutesBoundaries(failures: string[]): Promise<void> {
  const sql = memory();
  const dir = new Directory(sql, { admins: ["root"], defaults: { public_sharing: true } });
  await Effect.runPromise(dir.users.add(ROOT, "ada", { role: "admin" }));
  const { doc } = await dir.add({ id: "rt000001", owner: "ada", title: "My Doc", created: 1, expires: null });
  await dir.add({ id: "hm000001", owner: HOME_OWNER, title: "Home", created: 1, expires: null });

  let trackedRoom: [string, string, string | null] | null = null;
  let lastFetch: Request | null = null;
  let nextDocResp: () => Response = () =>
    new Response("<html>ok</html>", { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
  let curSession: Session | null = { login: "ada", name: "Ada" };

  const plat = {
    directory: dir,
    secret: "s".repeat(32),
    dev: () => false,
    pagesDomain: () => "pages.example.com",
    signIn: { mode: "oauth" },
    edge: { cache: null, background: (w: Promise<unknown>) => void w.catch(() => {}) },
    sessionOf: async () => curSession,
    personAgent: () => ({
      trackRoom: async (login: string, docId: string, grant: string | null) => {
        trackedRoom = [login, docId, grant];
      },
    }),
    docs: {
      list: async () => [],
      view: async () => null,
      fetch: async (_route: unknown, req: Request) => {
        lastFetch = req;
        return nextDocResp();
      },
    },
  } as unknown as Platform;

  const callRoutes = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const res = await runOn(documentRoutes, new Request(`https://app.example.com${path}`, init), plat);
    if (!res || typeof res !== "object") {
      failures.push(`documentRoutes returned non-response for ${path}`);
      return new Response("", { status: 500 });
    }
    return toWeb(res);
  };

  // 1. PAGES method guard (405 + Allow) & listDocuments (signed-out, onlyDoc 403, signed-in 200 with Cache-Control & Vary)
  const rDelDocs = await callRoutes("/documents", { method: "DELETE" });
  check(failures, rDelDocs.status === 405 && rDelDocs.headers.get("allow") === "GET, HEAD", "PAGES /documents 405 Allow");
  const rDelNew = await callRoutes("/new", { method: "DELETE" });
  check(failures, rDelNew.status === 405 && rDelNew.headers.get("allow") === "GET, HEAD, POST", "PAGES /new 405 Allow");

  curSession = null;
  const rListOut = await callRoutes("/documents");
  check(failures, rListOut.status === 302 || rListOut.status === 401, "listDocuments signed out");
  curSession = { login: "ada", name: "Ada", onlyDoc: "rt000001" };
  const rListOnlyDoc = await callRoutes("/documents");
  check(failures, rListOnlyDoc.status === 403, "listDocuments onlyDoc 403");
  curSession = { login: "ada", name: "Ada" };
  const rListIn = await callRoutes("/documents");
  check(
    failures,
    rListIn.status === 200 && rListIn.headers.get("cache-control") === "private, no-cache" && rListIn.headers.get("vary") === "Cookie",
    "listDocuments signed in 200"
  );
  const rListArch = await callRoutes("/documents/archived");
  const rListScratch = await callRoutes("/documents/scratch");
  check(failures, rListArch.status === 200 && rListScratch.status === 200, "listDocuments archived & scratch");

  // 2. ergaAddress & documentRoute (/d/<id>, /owner/<id>, /owner/<slug>, invalid)
  const eaNamed = ergaAddress(plat, "/documents");
  const eaDoc = ergaAddress(plat, `/ada/${doc.slug}`);
  const eaMissing = ergaAddress(plat, "/ada/nonexistent-slug");
  const eaSingle = ergaAddress(plat, "/single");
  check(
    failures,
    eaNamed.named &&
      !eaDoc.named &&
      !eaDoc.notFound &&
      (await eaDoc.taken()) === true &&
      (await eaMissing.taken()) === false &&
      eaSingle.notFound &&
      (await eaSingle.taken()) === false,
    "ergaAddress named/notFound/taken"
  );
  check(failures, (await documentRoute(plat, "d", "rt000001"))?.id === "rt000001", "documentRoute /d/<id>");
  check(failures, (await documentRoute(plat, "d", "BAD!")) === null, "documentRoute /d/bad");
  check(failures, (await documentRoute(plat, "bad_owner", "x")) === null, "documentRoute bad owner");
  check(failures, (await documentRoute(plat, "ADA", "rt000001"))?.id === "rt000001", "documentRoute /owner/<id>");
  check(failures, (await documentRoute(plat, "bob", "rt000001")) === null, "documentRoute wrong owner for id");
  check(failures, (await documentRoute(plat, "ada", doc.slug))?.id === "rt000001", "documentRoute /owner/<slug>");

  // 3. Invalid top-level path, invalid /d/<bad>, /api/{operations,tools,turn-done} 404
  const rBadOwner = await callRoutes("/bad_owner/slug/doc/a.txt");
  check(failures, rBadOwner.status === 404, "invalid owner path 404");
  const rBadIdView = await callRoutes("/d/BAD!");
  check(failures, rBadIdView.status === 404, "invalid /d/id viewing 404");
  const rBadIdDoc = await callRoutes("/d/BAD!/doc/a.txt");
  check(failures, rBadIdDoc.status === 404, "invalid /d/id doc 404");
  for (const blocked of ["/d/rt000001/api/operations/x", "/d/rt000001/api/tools/x", "/d/rt000001/api/turn-done"]) {
    const r = await callRoutes(blocked, { method: "POST" });
    check(failures, r.status === 404, `blocked internal route ${blocked}`);
  }

  // 4. PUT AWAITED blob upload (missing doc 404, existing doc strips caller -> forwards null person/who)
  const sha = "a".repeat(64);
  const rWaitMiss = await callRoutes(`/d/deadbeef/api/blobs/${sha}`, { method: "PUT", body: "x" });
  check(failures, rWaitMiss.status === 404 && rWaitMiss.headers.get("cache-control") === "no-store", "PUT AWAITED missing doc 404");
  nextDocResp = () => new Response("ok", { status: 200 });
  lastFetch = null;
  const rWaitOk = await callRoutes(`/d/rt000001/api/blobs/${sha}`, {
    method: "PUT",
    headers: { [DOC_HEADERS.who]: "forged", authorization: "Bearer secret" },
    body: "bytes",
  });
  check(
    failures,
    rWaitOk.status === 200 &&
      lastFetch != null &&
      !(lastFetch as Request).headers.has(DOC_HEADERS.who) &&
      !(lastFetch as Request).headers.has("authorization"),
    "PUT AWAITED existing doc forwards nobody"
  );

  // 5. WebSocket cross-origin 403 & same-origin 101 trackRoom + /d/<id>/doc/* headers (HTML vs non-HTML, private preserved)
  const rWsCross = await callRoutes("/d/rt000001/api/room", {
    headers: { upgrade: "websocket", origin: "https://evil.example.com" },
  });
  check(failures, rWsCross.status === 403, "WS cross-origin 403");

  // Same-origin WS upgrade 101 calls trackRoom (note: Web Response constructor rejects status 101, so fake response object)
  nextDocResp = () => ({ status: 101, headers: new Headers() }) as unknown as Response;
  trackedRoom = null;
  const wsRes = await runOn(
    documentRoutes,
    new Request("https://app.example.com/d/rt000001/api/room", {
      headers: { upgrade: "websocket", origin: "https://app.example.com" },
    }),
    plat
  );
  check(
    failures,
    wsRes != null && trackedRoom != null && trackedRoom[0] === "ada" && trackedRoom[1] === "rt000001" && trackedRoom[2] === null,
    "WS 101 calls trackRoom"
  );

  // /d/<id>/doc/*: HTML gets sandbox + nosniff + private, no-cache + OWN_ACCOUNT; non-HTML with no-store keeps no-store & no OWN_ACCOUNT
  nextDocResp = () => new Response("<h1>hi</h1>", { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
  const rDocHtml = await callRoutes("/d/rt000001/doc/index.html");
  check(
    failures,
    rDocHtml.status === 200 &&
      rDocHtml.headers.get("content-security-policy") === "sandbox" &&
      rDocHtml.headers.get("x-content-type-options") === "nosniff" &&
      rDocHtml.headers.get("cache-control") === "private, no-cache" &&
      rDocHtml.headers.get(OWN_ACCOUNT) === "1",
    "/d/<id>/doc HTML headers"
  );
  nextDocResp = () => new Response("css", { status: 200, headers: { "Content-Type": "text/css", "Cache-Control": "no-store" } });
  const rDocCss = await callRoutes("/d/rt000001/doc/a.css");
  check(
    failures,
    rDocCss.status === 200 && rDocCss.headers.get("cache-control") === "no-store" && rDocCss.headers.get(OWN_ACCOUNT) === null,
    "/d/<id>/doc CSS preserves no-store & omits OWN_ACCOUNT"
  );

  // /_home maps to HOME_OWNER/HOME_SLUG
  const rHomeDoc = await callRoutes(`/_home/doc/a.css`);
  check(failures, rHomeDoc.status === 200 && HOME_SLUG.length > 0, "/_home doc route");

  // 6. forwarded & forwardedAs: strips DOC_HEADERS + x-erga-shares + authorization; ASCII-escapes non-ASCII in headers; sets person/who/checked/grant/via
  const fwdUrl = new URL("https://app.example.com/d/rt000001/doc/a?k=1");
  const baseReq = new Request(fwdUrl, {
    headers: {
      [DOC_HEADERS.person]: "forged",
      [DOC_HEADERS.who]: "forged",
      [DOC_HEADERS.checked]: "files",
      [DOC_HEADERS.grant]: "forged",
      [DOC_HEADERS.via]: "forged",
      "x-erga-shares": "forged",
      authorization: "Bearer secret",
    },
  });
  const f1 = forwarded(
    baseReq,
    fwdUrl,
    "/doc/a",
    {
      login: "Ada",
      name: "Élodie",
      avatar: "https://avatars.example.com/a.png",
      agent: { id: "g1", login: "ada", label: "Bot", scope: "documents", docId: null, expires: 9e12, created: 1, lastUsed: null },
    },
    "files"
  );
  check(
    failures,
    new URL(f1.url).pathname === "/doc/a" &&
      new URL(f1.url).search === "?k=1" &&
      !f1.headers.has("x-erga-shares") &&
      !f1.headers.has("authorization") &&
      f1.headers.get(DOC_HEADERS.person)!.includes("\\u00c9lodie") &&
      f1.headers.get(DOC_HEADERS.person)!.includes('"avatar":"https://avatars.example.com/a.png"') &&
      f1.headers.get(DOC_HEADERS.checked) === "files" &&
      f1.headers.get(DOC_HEADERS.grant) === "g1" &&
      f1.headers.get(DOC_HEADERS.via)!.includes("Bot"),
    "forwarded strips forged headers & ASCII-encodes person/who/grant/via"
  );
  const fNull = forwardedAs(baseReq, fwdUrl, "/doc/a", null, null);
  check(
    failures,
    !fNull.headers.has(DOC_HEADERS.person) &&
      !fNull.headers.has(DOC_HEADERS.who) &&
      !fNull.headers.has(DOC_HEADERS.checked) &&
      !fNull.headers.has(DOC_HEADERS.grant) &&
      !fNull.headers.has(DOC_HEADERS.via),
    "forwardedAs(null) strips all internal headers"
  );
}

async function checkUsersAndDirTtlEdges(failures: string[]): Promise<void> {
  const sql = memory();
  let fakeNow = 1_800_000_000_000;
  Date.now = () => fakeNow;
  try {
    const dirA = new Directory(sql, { admins: ["root"], defaults: { public_sharing: true } });
    const dirB = new Directory(sql, { admins: ["root"], defaults: { public_sharing: true } });
    await Effect.runPromise(dirA.users.add(ROOT, "alice", { role: "user" }));
    await dirA.users.get("alice"); // warm Users.known at fakeNow
    await sql.run("UPDATE users SET name = 'AliceUpdated' WHERE login = 'alice'");

    // Exact REMEMBER_MS (10_000): at +9_999 still cached; at +10_000 MUST expire (kills < vs <=)
    fakeNow += 9_999;
    check(failures, (await dirA.users.get("alice"))?.name === "alice", "Users.get cached at dt=9999");
    fakeNow += 1;
    check(failures, (await dirA.users.get("alice"))?.name === "AliceUpdated", "Users.get expires at exact dt=10000");

    // evictBefore exact < vs <= boundary
    await dirB.users.endSessions("alice", fakeNow + 50);
    await dirA.users.get("alice", { fresh: true }); // warm with ended = fakeNow + 50
    await sql.run("UPDATE users SET name = 'AfterEvict' WHERE login = 'alice'");
    dirA.users.evictBefore("alice", fakeNow + 50); // equal -> NOT evicted
    check(failures, (await dirA.users.get("alice"))?.name === "AliceUpdated", "evictBefore equal does not evict");
    dirA.users.evictBefore("alice", fakeNow + 51); // greater -> evicted!
    check(failures, (await dirA.users.get("alice"))?.name === "AfterEvict", "evictBefore greater evicts");

    // rememberRow return value & eviction on role/access/ended change
    const rem = dirA.users.rememberRow({
      login: "alice",
      name: "Rem",
      role: "admin",
      access: null,
      created: 1,
      added_by: null,
      added_via: null,
      last_seen: null,
      avatar: "https://avatars.githubusercontent.com/u/104",
      sessions: fakeNow + 60,
    });
    check(failures, rem.login === "alice" && rem.role === "admin", "rememberRow returns User");

    // Users.avatars filters unsafe URLs
    await sql.run("UPDATE users SET avatar = 'https://avatars.githubusercontent.com/u/105' WHERE login = 'alice'");
    await Effect.runPromise(dirA.users.add(ROOT, "badav", { role: "user" }));
    await sql.run("UPDATE users SET avatar = 'javascript:alert(1)' WHERE login = 'badav'");
    const avs = await dirA.users.avatars(["alice", "badav"]);
    check(
      failures,
      avs.alice === "https://avatars.githubusercontent.com/u/105" && !("badav" in avs),
      "Users.avatars filters unsafe avatar"
    );

    // Directory.maySignIn exact 10s TTL, factsOf, factsOfVouched, forgetAccess
    await Effect.runPromise(dirA.rules.set(ROOT, { kind: "workspace", value: "example.com" }));
    await Effect.runPromise(dirA.setSignIn(ROOT, "group"));
    await Effect.runPromise(dirA.users.add(ROOT, "grp", { role: "user", access: false }));
    await sql.run(
      "INSERT INTO identities (provider, subject, login, handle, groups, created) VALUES ('google', 'g-grp', 'grp', 'g@example.com', '[\"workspace:example.com\"]', 1)"
    );
    const grpUser = (await dirA.users.get("grp", { fresh: true }))!;
    check(failures, JSON.stringify((await dirA.factsOf("grp")).groups) === JSON.stringify(["workspace:example.com"]), "factsOf");
    check(
      failures,
      JSON.stringify(
        dirA.factsOfVouched({ provider: "google", subject: "x", handle: "x", name: null, emails: [], groups: ["g"] }).groups
      ) === JSON.stringify(["g"]),
      "factsOfVouched"
    );
    check(failures, (await dirA.maySignIn(grpUser)) === true, "maySignIn warms Directory.known");
    await sql.run("UPDATE identities SET groups = '[]' WHERE login = 'grp'");
    fakeNow += 9_999;
    check(failures, (await dirA.maySignIn(grpUser)) === true, "maySignIn cached at dt=9999");
    fakeNow += 1;
    check(failures, (await dirA.maySignIn(grpUser)) === false, "maySignIn expires at exact dt=10000");

    // forgetAccess immediately drops cached verdict
    await sql.run("UPDATE identities SET groups = '[\"workspace:example.com\"]' WHERE login = 'grp'");
    check(failures, (await dirA.maySignIn(grpUser, { fresh: true })) === true, "maySignIn fresh re-admits");
    await sql.run("UPDATE identities SET groups = '[]' WHERE login = 'grp'");
    dirA.forgetAccess("GRP");
    check(failures, (await dirA.maySignIn(grpUser)) === false, "forgetAccess evicts Directory.known");

    // claim() first admin (when no admins exist vs when an admin exists)
    const emptySql = memory();
    const emptyDir = new Directory(emptySql, { admins: [] });
    await emptySql.run("INSERT INTO users (login, name, role, created) VALUES ('first', 'First', 'user', 1)");
    await emptySql.run("INSERT INTO users (login, name, role, created) VALUES ('second', 'Second', 'user', 1)");
    check(failures, (await emptyDir.users.hasAdmin()) === false, "hasAdmin false on empty dir");
    check(failures, (await emptyDir.users.claim("FIRST")) === true, "claim succeeds once");
    check(failures, (await emptyDir.users.hasAdmin()) === true, "hasAdmin true after claim");
    check(failures, (await emptyDir.users.claim("second")) === false, "claim fails when admin exists");
  } finally {
    Date.now = REAL_DATE_NOW;
  }
}

/**
 * The one sign-in rule on two isolates of one database. A changes the rule, the group and the list; alice, listed and
 * in workspace:example.com, asks with her browser session and with her agent's grant. Where the change was made the
 * next request has the new answer; on the other isolate the answer of before lasts 10 s at the most, and a place on
 * the list taken away refuses her browser's next request there too.
 */
async function checkRuleAcrossIsolates(failures: string[]): Promise<void> {
  let fakeNow = 1_800_000_000_000;
  Date.now = () => fakeNow;
  try {
    const sql = memory();
    await Effect.runPromise(new Directory(sql, { admins: ["root"] }).users.add(ROOT, "alice", { role: "user" }));
    await sql.run(
      "INSERT INTO identities (provider, subject, login, handle, groups, created) VALUES ('sso', 'sub-alice', 'alice', 'alice@example.com', '[\"workspace:example.com\"]', 1)"
    );
    const dirs = { A: new Directory(sql, { admins: ["root"] }), B: new Directory(sql, { admins: ["root"] }) };
    type Iso = keyof typeof dirs;
    const platform = (iso: Iso) =>
      ({
        directory: dirs[iso],
        secret: "secret-".repeat(6),
        dev: () => false,
        pagesDomain: () => "pages.example",
        signIn: { mode: "sso" },
        grants: { good: async () => ({ id: "g-alice", login: "alice", scope: "documents", label: "Agent" }) },
      }) as unknown as Platform;
    const asks = async (iso: Iso, caller: Proven, path: string) =>
      (await sessionOf(platform(iso), withCaller(new Request(`https://erga.example${path}`), caller))) != null;
    /** Her browser's next request, with the session she has. */
    const browser = (iso: Iso) =>
      asks(
        iso,
        { kind: "person", p: "sso", sub: "sub-alice", email: "alice@example.com", name: "Alice", i: fakeNow - 5, e: fakeNow / 1000 + 3600 },
        "/documents"
      );
    /** Her browser session, her agent's grant, and what an open tab's check asks: "in", "out", or which of them. */
    const seen = async (iso: Iso) => {
      const parts = {
        browser: await browser(iso),
        agent: await asks(iso, { kind: "agent", p: "erga", sub: "sub-alice", g: "g-alice" }, "/mcp"),
        openTab: await dirs[iso].users.allowed("alice"),
      };
      const all = Object.values(parts);
      return all.every(Boolean) ? "in" : all.some(Boolean) ? JSON.stringify(parts) : "out";
    };
    /**
     * A change on A: A's answer at once, and B's 10 s later (B answered just before the change, so it remembers).
     * `rule`: a change of the rule itself, which comes with each request's identity: B's answer to her browser's next
     * request is the new one at once.
     */
    const step = async (what: string, change: (dir: Directory) => Promise<unknown>, want: "in" | "out", rule = false) => {
      await seen("B");
      fakeNow += 1;
      await change(dirs.A);
      const here = await seen("A");
      check(failures, here === want, `${what}: on the isolate of the change, at once, she is ${here} (expected ${want})`);
      if (rule) {
        const there = (await browser("B")) ? "in" : "out";
        check(
          failures,
          there === want,
          `${what}: on the other isolate, her browser's next request, at once, is ${there} (expected ${want})`
        );
      }
      fakeNow += 10_000;
      const there = await seen("B");
      check(failures, there === want, `${what}: on the other isolate, 10 s later, she is ${there} (expected ${want})`);
    };
    check(failures, (await seen("A")) === "in" && (await seen("B")) === "in", "listed, under `people`: in on both isolates");
    await step("the rule is `group`, with no group", (d) => Effect.runPromise(d.setSignIn(ROOT, "group")), "out", true);
    await step("her group is the group", (d) => Effect.runPromise(d.rules.set(ROOT, { kind: "workspace", value: "example.com" })), "in");
    await step(
      "another group takes its place",
      (d) => Effect.runPromise(d.rules.set(ROOT, { kind: "workspace", value: "other.example.com" })),
      "out"
    );
    await step("her group again", (d) => Effect.runPromise(d.rules.set(ROOT, { kind: "workspace", value: "example.com" })), "in");
    await step("the group is taken away", (d) => Effect.runPromise(d.rules.clear(ROOT)), "out");
    await step("the rule is `people`, and she is listed", (d) => Effect.runPromise(d.setSignIn(ROOT, "people")), "in", true);
    await step("the rule is `anyone`", (d) => Effect.runPromise(d.setSignIn(ROOT, "anyone")), "in", true);
    await step("the rule is `people` again", (d) => Effect.runPromise(d.setSignIn(ROOT, "people")), "in", true);
    // Off the list: her browser's next request is refused on the other isolate too, with no wait.
    await seen("B");
    fakeNow += 1;
    await Effect.runPromise(dirs.A.users.unlist(ROOT, "alice"));
    const browserThere = await browser("B");
    check(failures, (await seen("A")) === "out", "off the list: out at once on the isolate of the change");
    check(failures, browserThere === false, "off the list: her browser session is refused at once on the other isolate");
    fakeNow += 10_000;
    check(failures, (await seen("B")) === "out", "off the list: out on the other isolate 10 s later, her agent's grant too");
    await step("the rule is `anyone`, and she is not listed", (d) => Effect.runPromise(d.setSignIn(ROOT, "anyone")), "in", true);
    await step("the rule is `people`, and she is not listed", (d) => Effect.runPromise(d.setSignIn(ROOT, "people")), "out", true);
  } finally {
    Date.now = REAL_DATE_NOW;
  }
}

export async function checkIsolateCachesBoundaries(): Promise<string | null> {
  const failures: string[] = [];
  await checkIdentitiesBoundaries(failures);
  await checkDocumentRoutesBoundaries(failures);
  await checkUsersAndDirTtlEdges(failures);
  await checkRuleAcrossIsolates(failures);
  const pfErr = await checkParentFetchBoundaries();
  if (pfErr) failures.push(`pages-origin: ${pfErr}`);
  await checkGrantsAdmitAndUsers("admin", failures);
  await checkOneRuleBoundaries(failures);
  return failures.length ? failures.join("; ") : null;
}
