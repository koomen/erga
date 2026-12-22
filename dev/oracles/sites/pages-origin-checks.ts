// Comprehensive boundary checks for server/documents/pages-origin.ts and server/pages/worker.ts,
// imported by dev/oracles/sites/pages-origin-laws.ts.

import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";
import { ANYONE, type DocRow } from "../../../server/directory/index.ts";
import { FILE, isPagesSite, loadingFile, pagesHost, pagesOrigin, serveParentFetchFile } from "../../../server/documents/pages-origin.ts";
import { toWeb } from "../../../server/http.ts";
import {
  OWN_ACCOUNT,
  readerVersion,
  serveClear,
  serveParentFetchLoader,
  serveParentFetchWorker,
  serveWorker,
} from "../../../server/pages/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { signed } from "../../../server/signed.ts";
import { HOME_OWNER } from "../../../document/model/names.ts";
import type { Role } from "../../../document/model/access.ts";
import { sha256 } from "../../../shared/bytes.ts";
import { PAGE_HEADER, PAGES_VARY } from "../../../shared/offline.ts";

const PF_VARY = "X-Erga-Parent-Fetch, X-Erga-Page, Range, Cookie, Authorization, Sec-Fetch-Site, Sec-Fetch-Dest, Service-Worker";

const fail = (msg: string) => msg;

function assertPlain(res: Response, status: number, label: string): string | null {
  if (res.status !== status) return fail(`${label}: status ${res.status} != ${status}`);
  if (res.headers.get("content-type") !== "text/plain; charset=utf-8") return fail(`${label}: content-type`);
  if (res.headers.get("cache-control") !== "private, no-store") return fail(`${label}: cache-control`);
  if (res.headers.get("content-security-policy") !== "sandbox") return fail(`${label}: csp`);
  if (res.headers.get("x-content-type-options") !== "nosniff") return fail(`${label}: nosniff`);
  if (res.headers.get("vary") !== PF_VARY) return fail(`${label}: vary`);
  if (res.headers.get(OWN_ACCOUNT) !== "1") return fail(`${label}: own-account`);
  return null;
}

/** Thoroughly tests server/documents/pages-origin.ts across origin classification, loadingFile, loaded fast-path, roles/agent/view, wantVer/isPage, ETag/304, and response headers. */
export async function checkParentFetchBoundaries(): Promise<string | null> {
  // 1. Origin classification & FILE regex edges
  const localPlat = { pagesDomain: () => "localhost" } as unknown as Platform;
  const prodPlat = { pagesDomain: () => "pages.example.com" } as unknown as Platform;
  if (pagesOrigin("Ada", "abcd1234", new URL("http://localhost/p"), localPlat) !== "http://abcd1234-ada.localhost")
    return fail("pagesOrigin localhost no-port");
  if (pagesOrigin("Ada", "abcd1234", new URL("http://localhost:8787/p"), localPlat) !== "http://abcd1234-ada.localhost:8787")
    return fail("pagesOrigin localhost with port");
  if (pagesOrigin("Ada", "abcd1234", new URL("https://app.example.com/p"), prodPlat) !== "https://abcd1234-ada.pages.example.com")
    return fail("pagesOrigin prod");
  if (isPagesSite(new URL("https://pages.example.com/"), prodPlat)) return fail("isPagesSite bare domain");
  if (isPagesSite(new URL("https://notpages.example.com/"), prodPlat)) return fail("isPagesSite suffix without dot");
  if (!isPagesSite(new URL("https://abcd1234-ada.pages.example.com/"), prodPlat)) return fail("isPagesSite valid");
  if (pagesHost(new URL("https://pages.example.com/"), prodPlat) !== null) return fail("pagesHost bare domain");
  if (pagesHost(new URL("https://abcd1234-ada.other.example.com/"), prodPlat) !== null)
    return fail("pagesHost same-length wrong domain must not match");
  if (pagesHost(new URL("https://short-ada.pages.example.com/"), prodPlat) !== null) return fail("pagesHost short id");
  if (pagesHost(new URL(`https://abcd1234-${"a".repeat(40)}.pages.example.com/`), prodPlat) !== null)
    return fail("pagesHost invalid owner");
  const validHost = pagesHost(new URL("https://abcd1234-ada.pages.example.com/"), prodPlat);
  if (validHost?.id !== "abcd1234" || validHost?.owner !== "ada") return fail("pagesHost valid");
  const homeHost = pagesHost(new URL("https://abcd1234--home.pages.example.com/"), prodPlat);
  if (homeHost?.id !== "abcd1234" || homeHost?.owner !== HOME_OWNER) return fail("pagesHost home");
  if (!FILE.test("img/a.png") || !FILE.test("FILE.PDF") || FILE.test("index.html") || FILE.test("a.htm") || FILE.test("noext"))
    return fail("FILE regex");

  // 2. loadingFile(platform, id): invalid id skips load; valid id calls load once & swallows rejection
  const loadState = { calls: 0 };
  const loadCount = () => loadState.calls;
  const loadPlat = {
    directory: {
      load: (id: string) => {
        loadState.calls++;
        if (id === "ffff0000") return Promise.reject(new Error("boom"));
        return Promise.resolve({ doc: { id, owner: "ada", slug: "s", title: "T", created: 1, expires: null }, permissions: [] });
      },
    },
  } as unknown as Platform;
  if (loadingFile(loadPlat, "BAD!") !== null || loadCount() !== 0) return fail("loadingFile invalid id must skip load");
  const okLoad = loadingFile(loadPlat, "abcd1234");
  if (!okLoad || loadCount() !== 1 || (await okLoad)?.doc?.id !== "abcd1234") return fail("loadingFile valid id");
  const rejLoad = loadingFile(loadPlat, "ffff0000");
  if (!rejLoad || loadCount() !== 2) return fail("loadingFile rejected promise");
  await rejLoad.catch(() => {});

  // Helper platform for serveParentFetchFile
  const docRow = { id: "abcd1234", owner: "ada", slug: "notes", title: "Notes", created: 1, expires: null } as unknown as DocRow;
  const homeDoc = { id: "home0000", owner: HOME_OWNER, slug: "home", title: "Home", created: 1, expires: null } as unknown as DocRow;
  let dirGetCalls = 0;
  let dirAccessCalls = 0;
  let dirDecideCalls = 0;
  let dirSharingCalls = 0;
  let dirSignedOutCalls = 0;
  let dirLiveCalls = 0;
  /** What the files' endpoint asked of the two switches and of the link, signed out: each afresh, the link as the cookie names it. */
  const asked: { fresh: unknown[]; live: unknown[] } = { fresh: [], live: [] };
  let docFetchCalls = 0;
  const fwdState: { req: Request | null } = { req: null };
  let nextDoc: DocRow | null = docRow;
  let nextRole: Role | null = "owner";
  let nextSharing = false;
  let nextSignedOut = false;
  let nextLive = false;
  let nextDoResponse: (req: Request) => Response = () =>
    new Response("<!doctype html><h1>Hi</h1>", {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        ETag: '"v1"',
        "Content-Length": "26",
        "Content-Range": "bytes 0-25/26",
        "Accept-Ranges": "bytes",
      },
    });

  const plat = {
    pagesDomain: () => "pages.example.com",
    secret: "pf-secret",
    directory: {
      get: async () => {
        dirGetCalls++;
        return nextDoc;
      },
      access: async () => {
        dirAccessCalls++;
        return nextRole;
      },
      decide: async () => {
        dirDecideCalls++;
        return nextRole;
      },
      sharing: async () => {
        dirSharingCalls++;
        return nextSharing;
      },
      signedOutLinks: async (opts?: { fresh?: boolean }) => {
        dirSignedOutCalls++;
        asked.fresh.push(opts?.fresh);
        return nextSignedOut;
      },
      links: {
        live: async (held: unknown) => {
          dirLiveCalls++;
          asked.live.push(held);
          return nextLive;
        },
      },
    },
    docs: {
      fetch: async (_at: unknown, req: Request) => {
        docFetchCalls++;
        fwdState.req = req;
        return nextDoResponse(req);
      },
    },
  } as unknown as Platform;

  const adaSession: Session = { login: "ada", name: "Ada" };
  const pf = (
    rel: string,
    opts: {
      id?: string;
      method?: string;
      headers?: Record<string, string>;
      query?: string;
      session?: Session | null;
      loaded?: Parameters<typeof serveParentFetchFile>[6];
    } = {}
  ) => {
    const id = opts.id ?? "abcd1234";
    const url = new URL(`https://app.example.com/d/${id}/files/${rel}${opts.query ?? ""}`);
    const headers: Record<string, string> = {
      "x-erga-parent-fetch": "1",
      "sec-fetch-site": "same-origin",
      "sec-fetch-dest": "empty",
      ...(opts.headers ?? {}),
    };
    return serveParentFetchFile(
      new Request(url, { method: opts.method ?? "GET", headers }),
      url,
      id,
      rel,
      opts.session === undefined ? adaSession : opts.session,
      plat,
      opts.loaded
    );
  };

  // 3. Early guards + exact plain error headers + no DB touch on early reject
  const rPost = await pf("index.html", { method: "POST" });
  const ePost = assertPlain(rPost, 405, "post-405");
  if (ePost || !(await rPost.text())) return ePost ?? fail("post-405 empty body");

  const rNoPf = await serveParentFetchFile(
    new Request("https://app.example.com/d/abcd1234/files/index.html"),
    new URL("https://app.example.com/d/abcd1234/files/index.html"),
    "abcd1234",
    "index.html",
    adaSession,
    plat
  );
  const eNoPf = assertPlain(rNoPf, 403, "no-pf");
  if (eNoPf || !(await rNoPf.text())) return eNoPf ?? fail("no-pf empty body");

  const rWrongPf = await pf("index.html", { headers: { "x-erga-parent-fetch": "2" } });
  if (assertPlain(rWrongPf, 403, "wrong-pf")) return fail("wrong-pf");

  for (const badSite of ["cross-site", "same-site", "none"]) {
    const r = await pf("index.html", { headers: { "sec-fetch-site": badSite } });
    const e = assertPlain(r, 403, `site-${badSite}`);
    if (e || !(await r.text())) return e ?? fail(`site-${badSite} empty body`);
  }

  for (const badDest of ["document", "iframe", "frame", "script", "worker", "serviceworker"]) {
    const r = await pf("index.html", { headers: { "sec-fetch-dest": badDest } });
    const e = assertPlain(r, 403, `dest-${badDest}`);
    if (e || !(await r.text())) return e ?? fail(`dest-${badDest} empty body`);
  }

  const rSw = await pf("index.html", { headers: { "service-worker": "  SCRIPT  " } });
  if (assertPlain(rSw, 403, "sw-upper-trim")) return fail("sw-upper-trim");

  const rBadId = await pf("index.html", { id: "BAD!" });
  const eBadId = assertPlain(rBadId, 404, "bad-id");
  if (eBadId || !(await rBadId.text())) return eBadId ?? fail("bad-id empty body");

  const rTrav = await pf("../secret.txt");
  const eTrav = assertPlain(rTrav, 403, "bad-rel");
  if (eTrav || !(await rTrav.text())) return eTrav ?? fail("bad-rel empty body");

  if (dirGetCalls !== 0 || docFetchCalls !== 0) return fail("early guards must not hit directory or DO");

  // Missing sec-fetch-site & missing sec-fetch-dest are allowed (non-browser fetches)
  const rNoSec = await serveParentFetchFile(
    new Request("https://app.example.com/d/abcd1234/files/style.css", { headers: { "x-erga-parent-fetch": "1" } }),
    new URL("https://app.example.com/d/abcd1234/files/style.css"),
    "abcd1234",
    "style.css",
    adaSession,
    plat
  );
  if (rNoSec.status !== 200) return fail(`missing sec-fetch headers allowed: got ${rNoSec.status}`);

  // 4. Directory missing doc & loaded fast path (decide vs access, HOME_OWNER, signed out: nothing by ANYONE, a share link's reader)
  nextDoc = null;
  const rMissingDoc = await pf("index.html");
  if (assertPlain(rMissingDoc, 404, "missing-doc") || !(await rMissingDoc.text())) return fail("missing-doc");
  nextDoc = docRow;

  dirGetCalls = dirAccessCalls = dirDecideCalls = 0;
  const rLoadedNull = await pf("index.html", { loaded: Promise.resolve(null) });
  if (assertPlain(rLoadedNull, 404, "loaded-null") || dirGetCalls !== 0) return fail("loaded-null must not call directory.get");

  nextRole = null;
  const rLoadedDeny = await pf("index.html", {
    loaded: Promise.resolve({ doc: docRow, permissions: [{ login: "bob", role: "viewer" }] }),
  });
  const eLD = assertPlain(rLoadedDeny, 403, "loaded-decide-deny");
  if (eLD || !(await rLoadedDeny.text()) || dirDecideCalls !== 1 || dirAccessCalls !== 0 || dirGetCalls !== 0)
    return eLD ?? fail("loaded-decide-deny");

  // Loaded with permissions undefined falls back to directory.access
  nextRole = "owner";
  dirAccessCalls = dirDecideCalls = 0;
  const rLoadedNoPerm = await pf("style.css", {
    loaded: Promise.resolve({ doc: docRow, permissions: undefined as unknown as [] }),
  });
  if (rLoadedNoPerm.status !== 200 || dirAccessCalls !== 1 || dirDecideCalls !== 0) return fail("loaded undefined permissions fallback");

  // Signed-out HOME_OWNER is public without asking the directory anything (no switch, no link)
  const noneAsked = () => dirSharingCalls === 0 && dirSignedOutCalls === 0 && dirLiveCalls === 0;
  const forget = () => {
    dirSharingCalls = dirSignedOutCalls = dirLiveCalls = 0;
    asked.fresh.length = asked.live.length = 0;
  };
  forget();
  const rHome = await pf("style.css", {
    id: "home0000",
    session: null,
    loaded: Promise.resolve({ doc: homeDoc, permissions: [] }),
  });
  if (rHome.status !== 200 || !noneAsked()) return fail("HOME_OWNER public shortcut");

  // Signed out, a share with everyone (ANYONE) opens nothing: it is for people who are signed in. Whatever the
  // switches say, loaded or not, and with no question to the directory (no cookie of a link: nothing to ask).
  for (const [sharing, signedOut] of [
    [false, false],
    [true, false],
    [true, true],
  ]) {
    nextSharing = sharing;
    nextSignedOut = signedOut;
    nextLive = true;
    for (const loaded of [Promise.resolve({ doc: docRow, permissions: [{ login: ANYONE, role: "viewer" as Role }] }), undefined]) {
      forget();
      const rEveryone = await pf("style.css", { session: null, loaded });
      const eEv = assertPlain(rEveryone, 401, `anyone-signed-out sharing=${sharing} signedOut=${signedOut}`);
      if (eEv || (await rEveryone.text()) !== "Sign in first" || !noneAsked())
        return eEv ?? fail(`anyone-signed-out sharing=${sharing} signedOut=${signedOut} loaded=${!!loaded}`);
    }
  }

  // Signed-out loaded without ANYONE denies, as before
  forget();
  const rNoAnyone = await pf("style.css", {
    session: null,
    loaded: Promise.resolve({ doc: docRow, permissions: [{ login: "bob", role: "viewer" }] }),
  });
  if (assertPlain(rNoAnyone, 401, "loaded-no-anyone") || !noneAsked()) return fail("loaded-no-anyone");

  // Signed out, a share link's reader: the cookie the server made for this document (POST /s/: link-reader.ts), while
  // a link opens signed out (asked afresh) and the cookie's link is the document's now (asked of the links).
  const Held = signed("link-reader", Schema.Struct({ doc: Schema.String, hash: Schema.String }), 60);
  const hash = "a".repeat(64);
  const cookieOf = async (doc: string, secret = "pf-secret") => `__Host-erga_link_abcd1234=${await Held.seal(secret, { doc, hash })}`;
  const reader = async (cookie: string) => pf("style.css", { session: null, headers: { cookie } });
  nextSharing = false;
  nextSignedOut = nextLive = true;
  forget();
  const rReader = await reader(await cookieOf("abcd1234"));
  if (
    rReader.status !== 200 ||
    dirSignedOutCalls !== 1 ||
    dirLiveCalls !== 1 ||
    asked.fresh[0] !== true ||
    JSON.stringify(asked.live[0]) !== JSON.stringify({ doc: "abcd1234", hash }) ||
    dirSharingCalls !== 0
  )
    return fail(`link-reader reads: ${rReader.status} ${JSON.stringify(asked)}`);
  // The switch off: 401, and the link isn't asked for.
  nextSignedOut = false;
  forget();
  const rReaderOff = await reader(await cookieOf("abcd1234"));
  if (assertPlain(rReaderOff, 401, "link-reader-switch-off") || dirSignedOutCalls !== 1 || (dirLiveCalls as number) !== 0)
    return fail("link-reader-switch-off");
  // The link reset or gone: 401.
  nextSignedOut = true;
  nextLive = false;
  forget();
  const rReaderGone = await reader(await cookieOf("abcd1234"));
  if (assertPlain(rReaderGone, 401, "link-reader-link-gone") || dirLiveCalls !== 1) return fail("link-reader-link-gone");
  // Another document's cookie under this one's name, another server's signature, and no "__Host-": 401, nothing asked.
  nextLive = true;
  for (const [label, cookie] of [
    ["other-doc", await cookieOf("wxyz9876")],
    ["other-secret", await cookieOf("abcd1234", "another-secret")],
    ["no-prefix", (await cookieOf("abcd1234")).replace("__Host-", "")],
  ]) {
    forget();
    const r = await reader(cookie);
    if (assertPlain(r, 401, `link-reader-${label}`) || !noneAsked()) return fail(`link-reader-${label}`);
  }
  const readerCookie = await cookieOf("abcd1234");

  // Signed-in vs signed-out forwarded headers & cleanUrl query stripping & leading slash strip
  await pf("///index.html", {
    query: "?leak=1",
    session: adaSession,
    headers: { cookie: "__Host-erga=s", [PAGE_HEADER]: "1" },
  });
  if (!fwdState.req) return fail("missing forwarded");
  if (
    fwdState.req.headers.has("cookie") ||
    fwdState.req.headers.has("x-erga-parent-fetch") ||
    fwdState.req.headers.has("x-erga-page") ||
    fwdState.req.headers.get("x-erga-checked") !== null ||
    new URL(fwdState.req.url).pathname !== "/doc/index.html" ||
    new URL(fwdState.req.url).search !== ""
  )
    return fail("signed-in forwarded headers/url");

  await pf("index.html", { session: null, headers: { cookie: readerCookie, [PAGE_HEADER]: "1" } });
  if (fwdState.req.headers.get("x-erga-checked") !== "files" || fwdState.req.headers.has("cookie"))
    return fail("signed-out x-erga-checked=files, and the link's cookie is not forwarded");

  // 5. Role/agent/view flags + ETag suffixes + readerPage editor/worker flags
  const ver = readerVersion();
  const checkRoleMode = async (
    label: string,
    role: Role,
    session: Session,
    expectEditor: boolean,
    expectWorker: boolean,
    expectSuffix: string
  ) => {
    nextRole = role;
    const res = await pf("index.html", { session, headers: { [PAGE_HEADER]: "1" } });
    const html = await res.text();
    const etag = res.headers.get("etag");
    if (res.status !== 200) return fail(`${label}: status ${res.status}`);
    if (etag !== `"v1.${ver}${expectSuffix}"`) return fail(`${label}: etag ${etag} != "v1.${ver}${expectSuffix}"`);
    if (html.includes('<script type="importmap" data-erga>') !== expectEditor) return fail(`${label}: editor=${expectEditor}`);
    if (html.includes(`"worker":${expectWorker}`) !== true) return fail(`${label}: worker=${expectWorker}`);
    if (
      res.headers.get("content-length") !== null ||
      res.headers.get("content-range") !== null ||
      res.headers.get("accept-ranges") !== null
    )
      return fail(`${label}: range/length headers must be stripped on wrapped HTML`);
    if (res.headers.get("referrer-policy") !== "no-referrer" || res.headers.get("x-content-type-options") !== "nosniff")
      return fail(`${label}: security headers on HTML`);
    if (res.headers.get("cache-control") !== "private, no-cache") return fail(`${label}: cache-control on HTML`);
    return null;
  };
  const botGrant = {
    id: "a1",
    login: "ada",
    label: "Bot",
    scope: "documents" as const,
    docId: null,
    expires: 9_999_999_999_999,
    created: 1,
    lastUsed: null,
  };
  for (const err of [
    await checkRoleMode("owner", "owner", adaSession, true, true, "wpfo"),
    await checkRoleMode("editor", "editor", adaSession, true, true, "wpfo"),
    await checkRoleMode("commenter", "commenter", adaSession, true, true, "wpfo"),
    await checkRoleMode("viewer", "viewer", adaSession, false, true, "pfo"),
    await checkRoleMode("agent-owner", "owner", { ...adaSession, agent: botGrant }, false, true, "pfo"),
    await checkRoleMode("agent-commenter", "commenter", { ...adaSession, agent: botGrant }, false, true, "pfo"),
    await checkRoleMode("view-session", "viewer", { ...adaSession, view: true }, false, false, "v"),
    await checkRoleMode("view-editor", "owner", { ...adaSession, view: true }, true, false, "wv"),
  ]) {
    if (err) return err;
  }

  // 6. isPage, wantVer, Range, HEAD, non-HTML, 206, no-Content-Type, no-ETag
  nextRole = "owner";
  // GET with X-Erga-Page: 1 & no Range -> x-erga-ver: 1
  await pf("index.html", { headers: { [PAGE_HEADER]: "1" } });
  if (fwdState.req!.headers.get("x-erga-ver") !== "1") return fail("isPage sets x-erga-ver=1");

  // HEAD with X-Erga-Page: 1 -> isPage=false, wantVer=false, x-erga-ver deleted, not wrapped
  const rHeadPage = await pf("index.html", { method: "HEAD", headers: { [PAGE_HEADER]: "1", "x-erga-ver": "1" } });
  if (fwdState.req!.headers.has("x-erga-ver") || rHeadPage.headers.get("etag") !== '"v1"')
    return fail("HEAD with PAGE_HEADER must not set wantVer or rewrite ETag");

  // GET without X-Erga-Page + x-erga-ver: 1 (no Range) -> forwards x-erga-ver: 1, raw HTML not wrapped
  const rVerAsset = await pf("index.html", { headers: { "x-erga-ver": "1" } });
  const rVerBody = await rVerAsset.text();
  if (fwdState.req!.headers.get("x-erga-ver") !== "1" || rVerBody !== "<!doctype html><h1>Hi</h1>")
    return fail("GET without PAGE_HEADER with x-erga-ver=1");

  // GET without X-Erga-Page + x-erga-ver: 0 -> deletes x-erga-ver
  await pf("index.html", { headers: { "x-erga-ver": "0" } });
  if (fwdState.req!.headers.has("x-erga-ver")) return fail("x-erga-ver=0 must be deleted");

  // GET with Range + X-Erga-Page: 1 -> deletes x-erga-ver; 206 HTML is NOT wrapped
  nextDoResponse = () => new Response("<!doctype", { status: 206, headers: { "Content-Type": "text/html" } });
  const rRange206 = await pf("index.html", { headers: { [PAGE_HEADER]: "1", range: "bytes=0-8", "x-erga-ver": "1" } });
  if (fwdState.req!.headers.has("x-erga-ver") || rRange206.status !== 206 || (await rRange206.text()) !== "<!doctype")
    return fail("Range/206 must delete x-erga-ver and not wrap HTML");

  // GET with X-Erga-Page: 1 when DO returns text/css -> not wrapped, no Content-Disposition
  nextDoResponse = () => new Response("body{}", { status: 200, headers: { "Content-Type": "text/css" } });
  const rCssPage = await pf("style.css", { headers: { [PAGE_HEADER]: "1" } });
  if (
    rCssPage.status !== 200 ||
    (await rCssPage.text()) !== "body{}" ||
    rCssPage.headers.get("cache-control") !== "private, no-cache" ||
    rCssPage.headers.get("referrer-policy") !== "no-referrer" ||
    rCssPage.headers.get("x-content-type-options") !== "nosniff" ||
    rCssPage.headers.get("content-disposition") !== null
  )
    return fail("CSS with PAGE_HEADER");

  // GET with X-Erga-Page: 1 when DO returns no Content-Type -> not wrapped
  nextDoResponse = () => new Response("raw", { status: 200 });
  const rNoCt = await pf("blob.bin", { headers: { [PAGE_HEADER]: "1" } });
  if (rNoCt.status !== 200 || (await rNoCt.text()) !== "raw") return fail("missing Content-Type");

  // HTML page WITHOUT ETag -> no ETag emitted
  nextDoResponse = () => new Response("<!doctype html><p>no etag</p>", { status: 200, headers: { "Content-Type": "text/html" } });
  const rNoEtag = await pf("index.html", { headers: { [PAGE_HEADER]: "1" } });
  if (rNoEtag.status !== 200 || rNoEtag.headers.get("etag") !== null) return fail("HTML without ETag");

  // 7. If-None-Match multi-tag, weak tag, mismatch stripping, and 304 response headers
  nextDoResponse = () =>
    new Response(null, {
      status: 304,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        ETag: '"v1"',
        "Content-Length": "99",
        "Content-Range": "bytes 0-98/99",
        "Accept-Ranges": "bytes",
      },
    });
  const r304Multi = await pf("index.html", {
    headers: { [PAGE_HEADER]: "1", "if-none-match": `"other.bad", W/"v1.${ver}wpfo", "v2.${ver}wpfo"` },
  });
  if (
    fwdState.req!.headers.get("if-none-match") !== '"v1", "v2"' ||
    r304Multi.status !== 304 ||
    (await r304Multi.text()) !== "" ||
    r304Multi.headers.get("etag") !== `"v1.${ver}wpfo"` ||
    r304Multi.headers.get("content-length") !== null ||
    r304Multi.headers.get("content-range") !== null ||
    r304Multi.headers.get("accept-ranges") !== null
  )
    return fail(`304 multi-etag: forwarded=${fwdState.req!.headers.get("if-none-match")} status=${r304Multi.status}`);

  // Mismatched role suffix must DELETE if-none-match
  nextDoResponse = () =>
    new Response("<!doctype html><p>fresh</p>", { status: 200, headers: { "Content-Type": "text/html", ETag: '"v1"' } });
  const rMismatchInm = await pf("index.html", {
    headers: { [PAGE_HEADER]: "1", "if-none-match": `"v1.${ver}pfo"` },
  });
  if (fwdState.req!.headers.has("if-none-match") || rMismatchInm.status !== 200) return fail("mismatched ETag suffix must be deleted");

  // Non-page If-None-Match passes through untouched
  await pf("style.css", { headers: { "if-none-match": '"raw-css"' } });
  if (fwdState.req!.headers.get("if-none-match") !== '"raw-css"') return fail("non-page if-none-match passthrough");

  // 8. DO 403, DO 302 (with & without Location), DO 404 (page vs asset), PDF inline
  nextDoResponse = () => new Response("secret-do-403", { status: 403 });
  const rDo403 = await pf("index.html", { headers: { [PAGE_HEADER]: "1" } });
  const eDo403 = assertPlain(rDo403, 403, "do-403");
  const bDo403 = await rDo403.text();
  if (eDo403 || !bDo403 || bDo403.includes("secret-do-403")) return eDo403 ?? fail("do-403 body");

  nextDoResponse = () => new Response(null, { status: 302, headers: { Location: "sub/index.html" } });
  const rDo302 = await pf("sub");
  if (
    rDo302.status !== 204 ||
    rDo302.headers.get("x-erga-redirect") !== "sub/index.html" ||
    rDo302.headers.get("cache-control") !== "private, no-store" ||
    rDo302.headers.get("content-security-policy") !== "sandbox" ||
    rDo302.headers.get("x-content-type-options") !== "nosniff" ||
    rDo302.headers.get("vary") !== PF_VARY ||
    rDo302.headers.get(OWN_ACCOUNT) !== "1"
  )
    return fail("do-302 headers");

  nextDoResponse = () => new Response(null, { status: 302 });
  const rDo302Empty = await pf("sub");
  if (rDo302Empty.status !== 204 || rDo302Empty.headers.get("x-erga-redirect") !== "") return fail("do-302 missing location");

  nextDoResponse = () => new Response("missing", { status: 404 });
  const rPage404 = await pf("missing.html", { headers: { [PAGE_HEADER]: "1" } });
  const bPage404 = await rPage404.text();
  if (
    rPage404.status !== 404 ||
    rPage404.headers.get("content-type") !== "text/html; charset=utf-8" ||
    rPage404.headers.get("cache-control") !== "private, no-store" ||
    rPage404.headers.get("content-security-policy") !== "sandbox" ||
    rPage404.headers.get("x-erga-frame-csp") !== "frame-ancestors https://app.example.com" ||
    rPage404.headers.get("referrer-policy") !== "no-referrer" ||
    rPage404.headers.get("x-content-type-options") !== "nosniff" ||
    rPage404.headers.get("vary") !== PF_VARY ||
    rPage404.headers.get(OWN_ACCOUNT) !== "1" ||
    !bPage404.includes('href="/ada/notes/index.html"') ||
    !bPage404.includes('postMessage({type:"erga-missing"}')
  )
    return fail("missing-page 404 headers/body");

  const rAsset404 = await pf("missing.css");
  if (
    rAsset404.status !== 404 ||
    rAsset404.headers.get("cache-control") !== "private, no-store" ||
    rAsset404.headers.get("referrer-policy") !== "no-referrer" ||
    rAsset404.headers.get("x-content-type-options") !== "nosniff"
  )
    return fail("missing-asset 404 headers");

  nextDoResponse = () => new Response("%PDF-1.4", { status: 200, headers: { "Content-Type": "application/pdf; charset=binary" } });
  const rPdf = await pf("paper.pdf");
  if (
    rPdf.status !== 200 ||
    rPdf.headers.get("content-disposition") !== "inline" ||
    rPdf.headers.get("cache-control") !== "private, no-cache"
  )
    return fail("pdf inline headers");

  return null;
}

/** Thoroughly tests all 4 endpoints in server/pages/worker.ts: serveWorker, serveParentFetchWorker, serveParentFetchLoader, serveClear. */
export async function checkWorkerEndpoints(): Promise<string | null> {
  // 1. serveWorker (app-origin offline SW)
  const sw1 = toWeb(await serveWorker());
  const swBody = await sw1.text();
  const swEtag = sw1.headers.get("etag") ?? "";
  if (
    sw1.status !== 200 ||
    sw1.headers.get("content-type") !== "text/javascript; charset=utf-8" ||
    sw1.headers.get("cache-control") !== "no-cache" ||
    sw1.headers.get("x-content-type-options") !== "nosniff" ||
    sw1.headers.get("vary") !== "Service-Worker" ||
    sw1.headers.get("service-worker-allowed") !== "/" ||
    !/^"[A-Za-z0-9_-]+"$/.test(swEtag) ||
    !swBody.startsWith("(") ||
    !swBody.endsWith(")();\n")
  )
    return fail("serveWorker 200 headers/body");

  for (const inm of [swEtag, `W/${swEtag}`, `"other", W/${swEtag}`, "*"]) {
    const r304 = toWeb(await serveWorker(new Request("https://app.example.com/api/erga-sw.js", { headers: { "if-none-match": inm } })));
    if (
      r304.status !== 304 ||
      (await r304.text()) !== "" ||
      r304.headers.get("etag") !== swEtag ||
      r304.headers.get("vary") !== "Service-Worker"
    )
      return fail(`serveWorker 304 for ${inm}`);
  }
  const swMiss = toWeb(
    await serveWorker(new Request("https://app.example.com/api/erga-sw.js", { headers: { "if-none-match": '"wrong"' } }))
  );
  if (swMiss.status !== 200 || (await swMiss.text()) !== swBody) return fail("serveWorker ETag miss");

  // 2. serveParentFetchWorker (pages-origin parent-fetch SW)
  const pfSw = toWeb(await serveParentFetchWorker());
  const pfSwBody = await pfSw.text();
  const pfSwEtag = pfSw.headers.get("etag") ?? "";
  if (
    pfSw.status !== 200 ||
    pfSw.headers.get("content-type") !== "text/javascript; charset=utf-8" ||
    pfSw.headers.get("cache-control") !== "no-cache" ||
    pfSw.headers.get("x-content-type-options") !== "nosniff" ||
    pfSw.headers.get("service-worker-allowed") !== "/" ||
    pfSw.headers.get("vary") !== "Service-Worker" ||
    !/^"[A-Za-z0-9_-]+"$/.test(pfSwEtag) ||
    pfSwEtag === swEtag ||
    pfSwBody === swBody
  )
    return fail("serveParentFetchWorker 200 headers/body");

  for (const inm of [pfSwEtag, `W/${pfSwEtag}`, "*"]) {
    const r304 = toWeb(
      await serveParentFetchWorker(new Request("https://doc-ada.pages.example.com/erga-sw.js", { headers: { "if-none-match": inm } }))
    );
    if (
      r304.status !== 304 ||
      (await r304.text()) !== "" ||
      r304.headers.get("service-worker-allowed") !== "/" ||
      r304.headers.get("cache-control") !== "no-cache" ||
      r304.headers.get("x-content-type-options") !== "nosniff"
    )
      return fail(`serveParentFetchWorker 304 for ${inm}`);
  }
  const pfSwMiss = toWeb(
    await serveParentFetchWorker(new Request("https://doc-ada.pages.example.com/erga-sw.js", { headers: { "if-none-match": swEtag } }))
  );
  if (pfSwMiss.status !== 200) return fail("serveParentFetchWorker ETag miss");

  // 3. serveParentFetchLoader (prod origin, localhost+port fallback, CSP script sha256, 304, cache eviction >16)
  const lProd = toWeb(await serveParentFetchLoader("https://app-prod.example.com", null));
  const lProdHtml = await lProd.text();
  const lProdCsp = lProd.headers.get("content-security-policy") ?? "";
  const lProdEtag = lProd.headers.get("etag") ?? "";
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(lProdHtml);
  const expectedHash = scriptMatch ? Base64.encode(await sha256(scriptMatch[1]!)) : "";
  if (
    lProd.status !== 200 ||
    lProd.headers.get("content-type") !== "text/html; charset=utf-8" ||
    lProd.headers.get("cache-control") !== "public, no-cache" ||
    lProd.headers.get("referrer-policy") !== "no-referrer" ||
    lProd.headers.get("x-content-type-options") !== "nosniff" ||
    lProd.headers.get("vary") !== PAGES_VARY ||
    !/^"[A-Za-z0-9_-]+"$/.test(lProdEtag) ||
    !lProdCsp.includes("frame-ancestors https://app-prod.example.com") ||
    !expectedHash ||
    !lProdCsp.includes(`'sha256-${expectedHash}'`) ||
    !lProdHtml.includes("https://app-prod.example.com") ||
    lProdHtml.includes(",null)")
  )
    return fail("serveParentFetchLoader prod 200 headers/csp/hash");

  const lProd304 = toWeb(
    await serveParentFetchLoader(
      "https://app-prod.example.com",
      null,
      new Request("https://doc-ada.pages.example.com/erga-loader", { headers: { "if-none-match": `W/${lProdEtag}` } })
    )
  );
  if (
    lProd304.status !== 304 ||
    (await lProd304.text()) !== "" ||
    lProd304.headers.get("cache-control") !== "public, no-cache" ||
    lProd304.headers.get("etag") !== lProdEtag ||
    lProd304.headers.get("vary") !== PAGES_VARY
  )
    return fail("serveParentFetchLoader 304");

  const lProdMiss = toWeb(
    await serveParentFetchLoader(
      "https://app-prod.example.com",
      null,
      new Request("https://doc-ada.pages.example.com/erga-loader", { headers: { "if-none-match": '"mismatch"' } })
    )
  );
  if (lProdMiss.status !== 200 || (await lProdMiss.text()) !== lProdHtml) return fail("serveParentFetchLoader ETag miss");

  // Localhost fallback (appOrigin === null, localPort === ":8787" vs ":9999")
  const lLocal = toWeb(await serveParentFetchLoader(null, ":8787"));
  const lLocalHtml = await lLocal.text();
  const lLocalCsp = lLocal.headers.get("content-security-policy") ?? "";
  const lLocalEtag = lLocal.headers.get("etag") ?? "";
  if (
    lLocal.status !== 200 ||
    !lLocalCsp.includes("frame-ancestors http://localhost:8787 http://127.0.0.1:8787") ||
    !lLocalHtml.includes(":8787") ||
    lLocalHtml.includes("(null,") ||
    lLocalEtag === lProdEtag
  )
    return fail("serveParentFetchLoader localhost:8787 fallback");

  const lLocal2 = toWeb(await serveParentFetchLoader(null, ":9999"));
  if (lLocal2.headers.get("etag") === lLocalEtag || !(lLocal2.headers.get("content-security-policy") ?? "").includes(":9999"))
    return fail("serveParentFetchLoader distinct localPort");

  // Exercise loaderCache eviction (> 16 entries) and fresh cache misses
  const seenEtags = new Set<string>();
  for (let i = 0; i < 18; i++) {
    const origin = `https://cache-${i}.example.com`;
    const r = toWeb(await serveParentFetchLoader(origin, null));
    const etag = r.headers.get("etag") ?? "";
    if (r.status !== 200 || !(r.headers.get("content-security-policy") ?? "").includes(`frame-ancestors ${origin}`) || seenEtags.has(etag))
      return fail(`serveParentFetchLoader cache entry ${i}`);
    seenEtags.add(etag);
  }

  // 4. serveClear (prod origin, localhost+port, and default args)
  const cProd = toWeb(serveClear("https://app-prod.example.com", null));
  const cProdHtml = await cProd.text();
  if (
    cProd.status !== 200 ||
    cProd.headers.get("content-type") !== "text/html; charset=utf-8" ||
    cProd.headers.get("cache-control") !== "private, no-store" ||
    cProd.headers.get("content-security-policy") !== "frame-ancestors https://app-prod.example.com" ||
    cProd.headers.get("referrer-policy") !== "no-referrer" ||
    cProd.headers.get("x-content-type-options") !== "nosniff" ||
    cProd.headers.get("vary") !== PAGES_VARY ||
    !cProdHtml.includes("<!doctype html>") ||
    !cProdHtml.includes("<script>") ||
    !cProdHtml.includes("https://app-prod.example.com")
  )
    return fail("serveClear prod");

  const cLocal = toWeb(serveClear(null, ":8787"));
  const cLocalHtml = await cLocal.text();
  if (
    cLocal.headers.get("content-security-policy") !== "frame-ancestors http://localhost:8787 http://127.0.0.1:8787" ||
    !cLocalHtml.includes(":8787")
  )
    return fail("serveClear localhost:8787");

  const cDef = toWeb(serveClear());
  if (cDef.headers.get("content-security-policy") !== "frame-ancestors http://localhost http://127.0.0.1")
    return fail("serveClear defaults");

  return null;
}
