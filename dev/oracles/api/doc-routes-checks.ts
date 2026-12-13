// Targeted behavioral & security checks for server/documents/routes.ts.
import * as Effect from "effect/Effect";
import { DOC_HEADERS } from "../../../contracts/http/index.ts";
import { NO_WAIT } from "../../../document/api/waits.ts";
import { HOME_OWNER, HOME_SLUG } from "../../../document/model/names.ts";
import { documentRoute, documentRoutes, ergaAddress, forwarded, forwardedAs, PAGES } from "../../../server/documents/routes.ts";
import { runOn, toWeb } from "../../../server/http.ts";
import { OWN_ACCOUNT } from "../../../server/pages/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { mint, ROOT, server, signedOut, signIn } from "../../../tests/helpers/app.ts";
import type { FixedHistory } from "../index.ts";
import { ADA_AGENT_SESSION, ADA_SESSION, asSession, check } from "./app-boundary-checks.ts";
import { disposeServer } from "./fixtures.ts";

export type DocRoutesCase = "doc-pages-lists-and-methods" | "doc-viewing-blobs-pf-ws-headers-and-forwarded";

async function runDocRoutesRaw(req: Request, platform: Platform) {
  const res = await runOn(documentRoutes, req, platform);
  if (!res) throw new Error("documentRoutes returned null/undefined");
  return res;
}

async function runDocRoutes(req: Request, platform: Platform): Promise<Response> {
  return toWeb(await runDocRoutesRaw(req, platform));
}

export const DOC_ROUTES_CASES: readonly FixedHistory<DocRoutesCase>[] = [
  { name: "doc-pages-lists-and-methods", history: "doc-pages-lists-and-methods" },
  { name: "doc-viewing-blobs-pf-ws-headers-and-forwarded", history: "doc-viewing-blobs-pf-ws-headers-and-forwarded" },
];

export async function runDocRoutesCase(kind: DocRoutesCase): Promise<boolean> {
  if (kind === "doc-pages-lists-and-methods") {
    const s = server();
    try {
      const ada = await signIn(s, "ada");
      await s.dir.users.signedIn("ada", "Ada", { create: true });
      const doc = (await s.dir.add({ id: "doclst11", owner: "ada", title: "Notes", slug: "notes", created: 1000 })).doc;
      await s.platform.docs.create(doc, { "index.html": "<h1>Notes</h1>" }, "index.html", { expires: null });
      const docTok = (await mint(s, ada.cookie, { label: "one", scope: "document", doc: doc.id })).token;

      // 1. PAGES method enforcement: GET/HEAD on all 5, POST ONLY on /new & /scratch, 405 with exact Allow & body otherwise
      const pAda = asSession(s.platform, ADA_SESSION);
      const rDocsHead = await runDocRoutes(new Request(`${ROOT}/documents`, { method: "HEAD" }), pAda);
      const rDocsPost = await runDocRoutes(new Request(`${ROOT}/documents`, { method: "POST" }), pAda);
      const rNewDelete = await runDocRoutes(new Request(`${ROOT}/new`, { method: "DELETE" }), pAda);
      const rScratchPost = await s.fetch("/scratch", { method: "POST", headers: { Cookie: ada.cookie, Origin: ROOT } });
      const rScratchDelete = await runDocRoutes(new Request(`${ROOT}/scratch`, { method: "DELETE" }), pAda);
      check(rDocsHead.status === 200, "HEAD /documents allowed");
      check(
        rDocsPost.status === 405 && (await rDocsPost.text()) === "Method not allowed" && rDocsPost.headers.get("allow") === "GET, HEAD",
        "POST /documents 405 Allow: GET, HEAD"
      );
      check(rNewDelete.status === 405 && rNewDelete.headers.get("allow") === "GET, HEAD, POST", "DELETE /new 405 Allow: GET, HEAD, POST");
      check(rScratchPost.status === 302 || rScratchPost.status === 303, "POST /scratch allowed");
      check(
        rScratchDelete.status === 405 && rScratchDelete.headers.get("allow") === "GET, HEAD, POST",
        "DELETE /scratch 405 Allow: GET, HEAD, POST"
      );

      // 1b. A share link's page (/s/#<token>): the same for everyone, since no server sees the token, but for its word
      // that someone is signed in (its script asks as them only then: signed out it asks nothing the server refuses);
      // never kept; its script, and the sign-in that comes back to it, hidden until the script shows it. Only at /s/.
      const [rLinkIn, rLinkOut] = await Promise.all([
        s.fetch("/s/", { headers: { Cookie: ada.cookie } }),
        runDocRoutes(new Request(`${ROOT}/s/`, { headers: signedOut() }), s.platform),
      ]);
      const [linkIn, linkOut] = await Promise.all([rLinkIn.text(), rLinkOut.text()]);
      // (Each answer's script has its own nonce.)
      const part = (html: string) => html.slice(html.indexOf("<main"), html.indexOf("</main>")).replace(/ nonce="[^"]*"/g, "");
      const SAYS = '<span id="open-link" role="status" data-signed-in ';
      check(
        rLinkIn.status === 200 &&
          rLinkOut.status === 200 &&
          part(linkIn).includes(SAYS) &&
          !linkOut.includes("data-signed-in") &&
          part(linkIn).replace(SAYS, '<span id="open-link" role="status" ') === part(linkOut),
        "/s/ answers everyone the same, but for whether someone is signed in"
      );
      check(/\bno-store\b/.test(rLinkOut.headers.get("cache-control") ?? ""), "/s/ is never kept");
      check(
        part(linkOut).includes('<span id="open-link" role="status"') &&
          part(linkOut).includes('<a class="new" id="open-link-sign-in" href="/auth/sign-in?next=%2Fs%2F" hidden>Sign in</a>') &&
          part(linkOut).includes("sessionStorage") &&
          part(linkOut).includes('"ls"'),
        "/s/ has its status line, its hidden sign-in back to /s/, and the script that sends the token to ls"
      );
      // (POST /s/ is the link's page alone, signed out: dev/oracles/security/link-reader-cookie-laws.ts.)
      const rLinkPost = await runDocRoutes(new Request(`${ROOT}/s/`, { method: "POST", body: "a-token" }), pAda);
      check(
        rLinkPost.status === 403 && (await rLinkPost.text()).includes("Only this site's own pages may do this."),
        "POST /s/ from no page of this site: 403"
      );
      const rLinkPut = await runDocRoutes(new Request(`${ROOT}/s/`, { method: "PUT" }), pAda);
      check(rLinkPut.status === 405 && rLinkPut.headers.get("allow") === "GET, HEAD, POST", "PUT /s/ 405 Allow: GET, HEAD, POST");
      check((await runDocRoutes(new Request(`${ROOT}/s`), pAda)).status === 404, "/s is no page");
      const eLink = [
        ergaAddress(s.platform, "/s/"),
        ergaAddress(s.platform, "/s"),
        ergaAddress(s.platform, "/s/plan"),
        ergaAddress(s.platform, "/x/s/"),
      ];
      check(eLink.map((e) => e.named).join() === "true,false,false,false", "only /s/ itself is Erga's page by name");
      // (Its row in the list of what a caller may do: opening a link is ls.)
      const linkRow = PAGES.find((r) => r.path == "/s/");
      check(
        linkRow?.method === "GET" &&
          linkRow.action === "Open a document by its share link" &&
          linkRow.domain === "document" &&
          linkRow.tool === "ls",
        "/s/ is a read of a document, by ls"
      );

      // 2. listDocuments: signed-out redirect, onlyDoc token 403, waiting requests ONLY on "documents" view, gate mode, headers
      const rDocsSignedOut = await runDocRoutes(new Request(`${ROOT}/documents`, { headers: signedOut() }), s.platform);
      check(
        rDocsSignedOut.status === 302 && (rDocsSignedOut.headers.get("location") ?? "").includes("/auth/sign-in"),
        "signed-out /documents redirects"
      );
      const rDocsOnlyDoc = await s.fetch("/documents", { headers: { Authorization: `Bearer ${docTok}` } });
      const onlyDocTxt = await rDocsOnlyDoc.text();
      check(
        rDocsOnlyDoc.status === 403 &&
          onlyDocTxt.includes("One document only") &&
          onlyDocTxt.includes("This token is for one document: it can't list others."),
        "onlyDoc token refused 403 on /documents with exact title and message"
      );

      let waitingCalls = 0;
      const origWaiting = s.platform.directory.requests.waiting.bind(s.platform.directory.requests);
      const pTracked = {
        ...s.platform,
        signIn: { ...s.platform.signIn, mode: "gate" as const },
        directory: {
          ...s.platform.directory,
          requests: {
            ...s.platform.directory.requests,
            waiting: async (login: string) => {
              waitingCalls++;
              return origWaiting(login);
            },
          },
        },
      } as unknown as Platform;
      const rListMain = await runDocRoutes(new Request(`${ROOT}/documents`), asSession(pTracked, ADA_SESSION));
      const htmlGate = await rListMain.text();
      check(
        rListMain.status === 200 &&
          waitingCalls === 1 &&
          rListMain.headers.get("cache-control") === "private, no-cache" &&
          rListMain.headers.get("vary") === "Cookie",
        "/documents queries waiting and sets private, no-cache + Vary: Cookie"
      );
      const rListOauth = await runDocRoutes(new Request(`${ROOT}/documents`), asSession(s.platform, ADA_SESSION));
      const htmlOauth = await rListOauth.text();
      // The Share dialog's row for everyone on the server is the same behind a gate and not: there, hidden and with no
      // words, until the server's answer says whether it has an organization and by what name (ls: access.organization).
      const orgRow = `<div class="share-row" hidden>`;
      const orgWords = `<label class="who" for="share-org"><span></span><small></small></label>`;
      check(
        rListOauth.status === 200 &&
          [htmlGate, htmlOauth].every(
            (h) => h.includes(orgRow) && h.includes(orgWords) && !/Anyone (with the address|who can sign in)/.test(h)
          ),
        "/documents has the organization's row hidden and wordless, behind a gate and not"
      );
      const rListArch = await runDocRoutes(new Request(`${ROOT}/documents/archived`), asSession(pTracked, ADA_SESSION));
      const rListScr = await runDocRoutes(new Request(`${ROOT}/documents/scratch`), asSession(pTracked, ADA_SESSION));
      check(
        rListArch.status === 200 && rListScr.status === 200 && waitingCalls === 1,
        "/documents/archived and /scratch skip requests.waiting"
      );
    } finally {
      await disposeServer(s);
    }
    return true;
  }

  // doc-viewing-blobs-pf-ws-headers-and-forwarded
  const s = server();
  try {
    await Promise.all([signIn(s, "ada"), signIn(s, "bob")]);
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.signedIn("bob", "Bob", { create: true });
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
    const doc = (await s.dir.add({ id: "docrt111", owner: "ada", title: "Doc", slug: "my-doc", created: 1000 })).doc;
    await s.platform.docs.create(doc, { "index.html": "<h1>Doc</h1>", "sub/page.html": "<h1>Sub</h1>" }, "index.html", { expires: null });
    const pubDoc = (await s.dir.add({ id: "docpub11", owner: "ada", title: "Pub", slug: "pub-doc", created: 1000 })).doc;
    await s.platform.docs.create(pubDoc, { "index.html": "<h1>Public</h1>" }, "index.html", { expires: null });
    await Effect.runPromise(s.dir.setPublicSharing({ login: "ada", admin: true }, true));
    await Effect.runPromise(s.dir.share({ login: "ada" }, pubDoc.id, "*", "viewer"));
    const homeDoc = (await s.dir.add({ id: "dochome1", owner: HOME_OWNER, title: "Home", slug: HOME_SLUG, created: 1000 })).doc;
    await s.platform.docs.create(homeDoc, { "index.html": "<h1>HomeDoc</h1>" }, "index.html", { expires: null });
    const pAda = asSession(s.platform, ADA_SESSION);

    // 1. /admin delegation inside documentRoutes, /_home rewrite, invalid first -> notFound(), invalid /d/<bad-id> -> 404
    const rAdmin = await runDocRoutes(new Request(`${ROOT}/admin`), pAda);
    check(rAdmin.status === 200, "documentRoutes delegates /admin");
    const rHome = await runDocRoutes(new Request(`${ROOT}/_home`), pAda);
    check(rHome.status === 200 && (await rHome.text()).includes(homeDoc.id), "/_home rewrites to HOME_OWNER/HOME_SLUG");
    const rHomeSub = await runDocRoutes(new Request(`${ROOT}/_home/sub`), pAda);
    check(rHomeSub.status === 200 || rHomeSub.status === 302 || rHomeSub.status === 404, "/_home/sub rewrites cleanly");
    const rOneSeg = await runDocRoutes(new Request(`${ROOT}/onlyone`), pAda);
    const rBadFirst = await runDocRoutes(new Request(`${ROOT}/BAD!/slug`), pAda);
    const rGoodDIdView = await runDocRoutes(new Request(`${ROOT}/d/${doc.id}`), pAda);
    const rBadDIdView = await runDocRoutes(new Request(`${ROOT}/d/NOT_AN_ID`), pAda);
    const rBadDIdApi = await runDocRoutes(new Request(`${ROOT}/d/NOT_AN_ID/api/doc`), pAda);
    const rMissSlugApi = await runDocRoutes(new Request(`${ROOT}/ada/no-such-slug/api/doc`), pAda);
    check(rOneSeg.status === 404 && rBadFirst.status === 404, "single segment and bad owner return 404");
    check(
      rGoodDIdView.status === 302 && rGoodDIdView.headers.get("location") === "/ada/my-doc",
      "valid /d/<id> viewing redirects to canonical address"
    );
    const badDIdHtml = await rBadDIdView.text();
    check(
      rBadDIdView.status === 404 && badDIdHtml.includes("Not found") && badDIdHtml.includes("no document here"),
      "bad /d/<id> viewing returns 404 Not found page"
    );
    check(rBadDIdApi.status === 404 && (await rBadDIdApi.text()) === "No such document", "bad /d/<id>/api/doc returns 404 text");
    check(rMissSlugApi.status === 404 && (await rMissSlugApi.text()) === "No such document", "missing /<owner>/<slug>/api/doc returns 404");

    // 2. Viewing: a document shared with everyone on the server opens for nobody signed out (sign-in, why=document) and
    // for bob signed in (200); signed-out private redirects with why=document, signed-in /ada/my-doc opens (200)
    const rPubOut = await runDocRoutes(new Request(`${ROOT}/ada/pub-doc`, { headers: signedOut() }), s.platform);
    const rPubBob = await runDocRoutes(
      new Request(`${ROOT}/ada/pub-doc`),
      asSession(s.platform, { ...ADA_SESSION, login: "bob", admin: false })
    );
    const path = "/ada/my-doc?edit&tab=1";
    const rPrivOut = await runDocRoutes(new Request(ROOT + path, { headers: signedOut() }), s.platform);
    check(rPrivOut.headers.get("cache-control") === "no-store", "a signed-out document redirect must never be cached");
    const hint = await rPrivOut.text();
    const rPrivIn = await runDocRoutes(new Request(`${ROOT}/ada/my-doc`), pAda);
    check(
      rPubOut.status === 302 && /\/auth\/sign-in.*document/.test(rPubOut.headers.get("location") ?? ""),
      "signed out, a doc shared with everyone asks for the sign-in"
    );
    check(rPubBob.status === 200, "signed in, bob opens the doc shared with everyone 200");
    check(
      rPrivOut.status === 302 &&
        rPrivOut.headers.get("location") === `/auth/sign-in?next=${encodeURIComponent(path)}&open=document` &&
        rPrivOut.headers.get("link") === '</llms.txt>; rel="help"' &&
        hint.includes(`${ROOT}/llms.txt`) &&
        hint.includes(`erga-bridge connect '${ROOT}${path}'`),
      "signed-out private doc redirects to sign-in and tells agents how to connect to that exact URL"
    );
    check(rPrivIn.status === 200, "signed-in owner views doc 200");

    // 2b. Parallel pre-load invariants (L80 locating on viewing, L82 loadingFile on GET/HEAD pfFile with header=1 ONLY)
    let sessionResolved = false;
    let routeCallsBeforeSession = 0;
    let getCallsBeforeSession = 0;
    const pPreloadSpy = {
      ...s.platform,
      sessionOf: async () => {
        await Promise.resolve();
        await Promise.resolve();
        sessionResolved = true;
        return ADA_SESSION;
      },
      directory: Object.assign(Object.create(s.platform.directory), {
        route: async (id: string) => {
          if (!sessionResolved) routeCallsBeforeSession++;
          return s.platform.directory.route(id);
        },
        load: async (id: string) => {
          if (!sessionResolved) getCallsBeforeSession++;
          return s.platform.directory.load(id);
        },
        locate: async (owner: string, slug: string) => {
          if (!sessionResolved) routeCallsBeforeSession++;
          return s.platform.directory.locate(owner, slug);
        },
      }),
    } as unknown as Platform;
    const resetPreload = () => {
      sessionResolved = false;
      routeCallsBeforeSession = 0;
      getCallsBeforeSession = 0;
    };
    resetPreload();
    await runDocRoutes(new Request(`${ROOT}/ada/fresh-preload-slug`), pPreloadSpy);
    check(routeCallsBeforeSession >= 1, "viewing starts locating before sessionOf resolves");
    resetPreload();
    await runDocRoutes(new Request(`${ROOT}/ada/fresh-preload-api/api/doc`), pPreloadSpy);
    check(routeCallsBeforeSession === 0 && getCallsBeforeSession === 0, "non-viewing API skips locating & loadingFile");
    resetPreload();
    await runDocRoutes(new Request(`${ROOT}/d/${doc.id}/files/index.html`, { headers: { "x-erga-parent-fetch": "1" } }), pPreloadSpy);
    check(getCallsBeforeSession >= 1, "GET pfFile with header=1 pre-starts loadingFile");
    resetPreload();
    await runDocRoutes(
      new Request(`${ROOT}/d/${doc.id}/files/index.html`, { method: "HEAD", headers: { "x-erga-parent-fetch": "1" } }),
      pPreloadSpy
    );
    check(getCallsBeforeSession >= 1, "HEAD pfFile with header=1 pre-starts loadingFile");
    resetPreload();
    await runDocRoutes(new Request(`${ROOT}/d/${doc.id}/files/index.html`, { headers: { "x-erga-parent-fetch": "0" } }), pPreloadSpy);
    check(getCallsBeforeSession === 0, "pfFile with wrong header skips loadingFile");
    resetPreload();
    await runDocRoutes(
      new Request(`${ROOT}/d/${doc.id}/files/index.html`, { method: "POST", headers: { "x-erga-parent-fetch": "1" } }),
      pPreloadSpy
    );
    check(getCallsBeforeSession === 0, "POST pfFile skips loadingFile");

    // 3. PUT /d/<id>/api/blobs/<64hex>: missing doc -> 404 NO_WAIT + no-store (never calls docs.fetch); existing doc forwards (null, null) without session; non-blob PUT & GET require auth
    const hash64 = "a".repeat(64);
    let blobFetchCount = 0;
    let blobFwdHeaders: Headers | null = null;
    const pSpyBlob = {
      ...s.platform,
      docs: {
        ...s.platform.docs,
        fetch: async (r: { id: string; owner: string }, req: Request) => {
          blobFetchCount++;
          blobFwdHeaders = req.headers;
          return s.platform.docs.fetch(r, req);
        },
      },
    } as unknown as Platform;
    const rBlobMissing = await runDocRoutes(
      new Request(`${ROOT}/d/zzzz9999/api/blobs/${hash64}`, { method: "PUT", headers: signedOut(), body: "bytes" }),
      pSpyBlob
    );
    check(
      rBlobMissing.status === 404 &&
        blobFetchCount === 0 &&
        ((await rBlobMissing.json()) as { error?: string }).error === NO_WAIT &&
        rBlobMissing.headers.get("cache-control") === "no-store",
      "PUT blob on missing doc returns 404 NO_WAIT with no-store without calling docs.fetch"
    );
    const rBlobExists = await runDocRoutes(
      new Request(`${ROOT}/d/${doc.id}/api/blobs/${hash64}`, {
        method: "PUT",
        headers: { ...signedOut(), [DOC_HEADERS.who]: '{"login":"spoof"}' },
        body: "bytes",
      }),
      pSpyBlob
    );
    check(
      rBlobExists.status !== 401 &&
        blobFetchCount === 1 &&
        blobFwdHeaders !== null &&
        !(blobFwdHeaders as Headers).has(DOC_HEADERS.who) &&
        !(blobFwdHeaders as Headers).has(DOC_HEADERS.person),
      "PUT blob forwards null person/who even without session"
    );
    const rBlobGetOut = await runDocRoutes(new Request(`${ROOT}/d/${doc.id}/api/blobs/${hash64}`, { headers: signedOut() }), pSpyBlob);
    const rNonBlobPutOut = await runDocRoutes(
      new Request(`${ROOT}/d/${doc.id}/api/doc`, { method: "PUT", headers: signedOut(), body: "{}" }),
      pSpyBlob
    );
    check(rBlobGetOut.status === 401 && rNonBlobPutOut.status === 401 && blobFetchCount === 1, "GET blob and non-blob PUT require sign-in");

    // 4. pfFile (/d/<id>/files/* and bare /d/<id>/files): GET with & without x-erga-parent-fetch: 1, HEAD, and POST falls through to session auth
    const rPfGet = await runDocRoutes(
      new Request(`${ROOT}/d/${doc.id}/files/index.html`, { headers: { "x-erga-parent-fetch": "1" } }),
      pAda
    );
    const rPfBare = await runDocRoutes(new Request(`${ROOT}/d/${doc.id}/files`, { headers: { "x-erga-parent-fetch": "1" } }), pAda);
    const rPfHead = await runDocRoutes(
      new Request(`${ROOT}/d/${doc.id}/files/index.html`, { method: "HEAD", headers: { "x-erga-parent-fetch": "1" } }),
      pAda
    );
    const rPfNoHdr = await runDocRoutes(new Request(`${ROOT}/d/${doc.id}/files/index.html`), pAda);
    const rPfPostOut = await runDocRoutes(
      new Request(`${ROOT}/d/${doc.id}/files/index.html`, { method: "POST", headers: signedOut() }),
      s.platform
    );
    check(
      rPfGet.status === 200 && rPfBare.status === 200 && rPfHead.status === 200 && rPfNoHdr.status === 403,
      "pfFile GET/bare/HEAD serves document file and requires header"
    );
    check(rPfPostOut.status === 401 || rPfPostOut.status === 405, "POST pfFile does not bypass auth");

    // 5. Unauthenticated /d/<id>/api/doc -> 401 (never hits docs.fetch); cross-origin non-WS allowed; WebSocket cross-origin -> 403; WS without Origin allowed; same-origin WS 101 calls trackRoom (person null vs agent grantId, and no personAgent)
    const rApiOut = await runDocRoutes(new Request(`${ROOT}/d/${doc.id}/api/doc`, { headers: signedOut() }), pSpyBlob);
    check(
      rApiOut.status === 401 && blobFetchCount === 1 && (await rApiOut.text()) === "Sign in first",
      "unauthenticated /api/doc returns 401 before docs.fetch"
    );
    const rHttpCross = await runDocRoutes(
      new Request(`${ROOT}/d/${doc.id}/api/doc`, { headers: { Origin: "https://evil.example" } }),
      pAda
    );
    check(rHttpCross.status !== 403, "non-WS request with cross Origin not blocked by WS origin guard");
    const rWsCross = await runDocRoutes(
      new Request(`${ROOT}/d/${doc.id}/api/room`, { headers: { Upgrade: "WebSocket", Origin: "https://evil.example" } }),
      pAda
    );
    check(rWsCross.status === 403 && (await rWsCross.text()) === "Not from this site", "cross-origin WS upgrade refused 403");

    const trackedRooms: Array<[string, string, string | null]> = [];
    const baseWs101 = {
      ...s.platform,
      docs: {
        ...s.platform.docs,
        fetch: async () => ({ status: 101, statusText: "Switching Protocols", headers: new Headers(), body: null }) as unknown as Response,
      },
      personAgent: (_login: string) => ({
        trackRoom: async (login: string, docId: string, grantId: string | null) => {
          trackedRooms.push([login, docId, grantId]);
        },
      }),
    } as unknown as Platform;
    const pWs101 = asSession(baseWs101, { login: "Ada", name: "Ada", admin: true });
    const rWsSame = await runDocRoutesRaw(
      new Request(`${ROOT}/d/${doc.id}/api/room`, { headers: { Upgrade: "websocket", Origin: ROOT } }),
      pWs101
    );
    const wsSameRaw = (rWsSame.body as { body?: { status?: number } }).body;
    check(
      wsSameRaw?.status === 101 &&
        trackedRooms.length === 1 &&
        trackedRooms[0]![0] === "ada" &&
        trackedRooms[0]![1] === doc.id &&
        trackedRooms[0]![2] === null,
      "101 /api/room calls trackRoom with null grant for person"
    );
    // Agent session passes grantId; missing Origin still upgrades; missing personAgent does not crash
    const rWsAgentNoOrigin = await runDocRoutesRaw(
      new Request(`${ROOT}/d/${doc.id}/api/room`, { headers: { Upgrade: "websocket" } }),
      asSession(baseWs101, ADA_AGENT_SESSION)
    );
    check(
      (rWsAgentNoOrigin.body as { body?: { status?: number } }).body?.status === 101 &&
        trackedRooms.length === 2 &&
        trackedRooms[1]![2] === "g-1",
      "101 /api/room without Origin upgrades and passes agent grantId"
    );
    const pWsNoAgent = asSession({ ...baseWs101, personAgent: undefined } as unknown as Platform, ADA_SESSION);
    const rWsNoPa = await runDocRoutesRaw(
      new Request(`${ROOT}/d/${doc.id}/api/room`, { headers: { Upgrade: "websocket", Origin: ROOT } }),
      pWsNoAgent
    );
    check((rWsNoPa.body as { body?: { status?: number } }).body?.status === 101, "101 /api/room succeeds without personAgent");
    // 101 on non-room path does NOT call trackRoom
    const rWsOther = await runDocRoutesRaw(
      new Request(`${ROOT}/d/${doc.id}/api/events`, { headers: { Upgrade: "websocket", Origin: ROOT } }),
      pWs101
    );
    check(
      (rWsOther.body as { body?: { status?: number } }).body?.status === 101 && trackedRooms.length === 2,
      "101 non-room path skips trackRoom"
    );

    // 6. Response hardening (L153-L159): CSP sandbox, nosniff, Cache-Control default vs preserve private/no-store, OWN_ACCOUNT only on text/html
    let upstreamRes = new Response("<p>hi</p>", { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
    const pCustomUpstream = asSession(
      {
        ...s.platform,
        docs: { ...s.platform.docs, fetch: async () => upstreamRes },
      } as unknown as Platform,
      ADA_SESSION
    );
    const rHtmlUp = await runDocRoutes(new Request(`${ROOT}/d/${doc.id}/doc/index.html`), pCustomUpstream);
    check(
      rHtmlUp.headers.get("content-security-policy") === "sandbox" &&
        rHtmlUp.headers.get("x-content-type-options") === "nosniff" &&
        rHtmlUp.headers.get("cache-control") === "private, no-cache" &&
        rHtmlUp.headers.get(OWN_ACCOUNT) === "1",
      "HTML doc response hardened with sandbox, nosniff, private no-cache, OWN_ACCOUNT"
    );
    upstreamRes = new Response('{"a":1}', {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "private, max-age=60" },
    });
    const rJsonPrivate = await runDocRoutes(new Request(`${ROOT}/d/${doc.id}/api/doc`), pCustomUpstream);
    check(
      rJsonPrivate.headers.get("cache-control") === "private, max-age=60" && !rJsonPrivate.headers.has(OWN_ACCOUNT),
      "JSON response omits OWN_ACCOUNT and preserves private Cache-Control"
    );
    upstreamRes = new Response("ok", { status: 200, headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });
    const rNoStore = await runDocRoutes(new Request(`${ROOT}/d/${doc.id}/api/doc`), pCustomUpstream);
    check(rNoStore.headers.get("cache-control") === "no-store", "no-store Cache-Control preserved");

    // 7. ergaAddress & documentRoute (fast-path route() vs locate() spy, d/<id>, d/<bad>, BAD! owner, <owner>/<id> match vs wrong owner, <owner>/<slug>)
    let drRouteCalls = 0;
    let drLocateCalls = 0;
    const pDrSpy = {
      ...s.platform,
      directory: Object.assign(Object.create(s.platform.directory), {
        route: async (id: string) => {
          drRouteCalls++;
          return s.platform.directory.route(id);
        },
        locate: async (owner: string, slug: string) => {
          drLocateCalls++;
          return s.platform.directory.locate(owner, slug);
        },
      }),
    } as unknown as Platform;
    const eSingle = ergaAddress(s.platform, "/onlyone");
    const eBad = ergaAddress(s.platform, "/BAD!/slug");
    const eByD = ergaAddress(s.platform, `/d/${doc.id}`);
    check(
      eSingle.notFound === true &&
        eBad.notFound === true &&
        eByD.named === true &&
        eByD.notFound === false &&
        (await eByD.taken()) === true,
      "ergaAddress flags"
    );
    check((await documentRoute(pDrSpy, "d", doc.id))?.id === doc.id && drRouteCalls === 1 && drLocateCalls === 0, "documentRoute d/<id>");
    check((await documentRoute(pDrSpy, "d", "NOT_AN_ID")) === null && drRouteCalls === 1, "documentRoute d/<bad> skips route()");
    check((await documentRoute(pDrSpy, "BAD!", "my-doc")) === null && drLocateCalls === 0, "documentRoute bad owner skips locate()");
    check(
      (await documentRoute(pDrSpy, "ADA", doc.id))?.id === doc.id && drRouteCalls === 2 && drLocateCalls === 0,
      "documentRoute <OWNER>/<id> uses route() fast path without locate()"
    );
    check(
      (await documentRoute(pDrSpy, "bob", doc.id)) === null && drRouteCalls === 3 && drLocateCalls === 1,
      "documentRoute <wrong-owner>/<id> falls through to locate() and returns null"
    );
    check(
      (await documentRoute(pDrSpy, "ADA", "my-doc"))?.id === doc.id && drRouteCalls === 3 && drLocateCalls === 2,
      "documentRoute <OWNER>/<slug> skips route() and uses locate()"
    );

    // 8. forwarded() & forwardedAs() full header coverage (null session, avatar, grant, checked="files", who.via, ascii 4-digit hex padding)
    const baseReq = new Request(`${ROOT}/d/${doc.id}/api/doc?x=1`, {
      headers: { Authorization: "Bearer secret", "x-erga-shares": "spoof", [DOC_HEADERS.checked]: "files", [DOC_HEADERS.grant]: "spoof-g" },
    });
    const fNull = forwarded(baseReq, new URL(baseReq.url), "/api/doc", null);
    check(
      !fNull.headers.has("authorization") &&
        !fNull.headers.has("x-erga-shares") &&
        !fNull.headers.has(DOC_HEADERS.person) &&
        !fNull.headers.has(DOC_HEADERS.who) &&
        !fNull.headers.has(DOC_HEADERS.checked) &&
        !fNull.headers.has(DOC_HEADERS.grant),
      "forwarded(null) strips all spoofed headers"
    );
    const fChecked = forwarded(baseReq, new URL(baseReq.url), "/api/files/index.html", null, "files");
    check(fChecked.headers.get(DOC_HEADERS.checked) === "files", "forwarded sets checked=files");
    const sessFull: Session = {
      login: "Ada",
      name: "Ada\u00a0Test",
      avatar: "https://cdn.example/a.png",
      admin: false,
      agent: {
        id: "g-99",
        label: "CLI",
        login: "ada",
        scope: "documents",
        docId: null,
        expires: 9_999_999_999_999,
        created: 1,
        lastUsed: null,
      },
    };
    const fFull = forwarded(baseReq, new URL(baseReq.url), "/api/doc", sessFull);
    const pJson = JSON.parse(fFull.headers.get(DOC_HEADERS.person) ?? "{}");
    check(
      pJson.id === "ada" &&
        pJson.avatar === "https://cdn.example/a.png" &&
        (fFull.headers.get(DOC_HEADERS.person) ?? "").includes("\\u00a0") &&
        fFull.headers.get(DOC_HEADERS.grant) === "g-99" &&
        fFull.headers.has(DOC_HEADERS.via),
      "forwarded sets avatar, ascii \\u00a0, grant, and via"
    );
    const sessPlain: Session = { login: "bob", name: "Bob", admin: false, avatar: "" };
    const fPlain = forwarded(baseReq, new URL(baseReq.url), "/api/doc", sessPlain);
    check(
      !("avatar" in JSON.parse(fPlain.headers.get(DOC_HEADERS.person) ?? "{}")) &&
        !fPlain.headers.has(DOC_HEADERS.grant) &&
        !fPlain.headers.has(DOC_HEADERS.via),
      "forwarded omits empty avatar/grant/via"
    );
    const fAsEmptyAvatar = forwardedAs(baseReq, new URL(baseReq.url), "/api/doc", { login: "bob", name: "Bob", avatar: "" }, null);
    check(!("avatar" in JSON.parse(fAsEmptyAvatar.headers.get(DOC_HEADERS.person) ?? "{}")), "forwardedAs omits empty avatar");
    // Also verify forwardedAs directly with person=null and who=null
    const fAsNull = forwardedAs(baseReq, new URL(baseReq.url), "/api/doc", null, null);
    check(!fAsNull.headers.has(DOC_HEADERS.person) && !fAsNull.headers.has(DOC_HEADERS.who), "forwardedAs(null, null) omits person & who");
  } finally {
    await disposeServer(s);
  }
  return true;
}
