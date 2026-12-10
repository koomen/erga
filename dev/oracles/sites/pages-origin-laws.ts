// Erga Sites Oracle 1: Pages-Origin Isolation, Rogue SW / Direct-File Boundaries & Parent-Fetch File Endpoint.
// Owns: server/documents/pages-origin.ts, server/app.ts, server/pages/worker.ts.
//
// server/app.ts: the `Survivors:` comment at the top of api/routes-app-deep-laws.ts counts this file and
// that one together.

import { Arbitrary, Schema } from "effect";
import { FILE, isPagesSite, pagesHost, pagesOrigin, serveParentFetchFile } from "../../../server/documents/pages-origin.ts";
import { OWN_ACCOUNT } from "../../../server/pages/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { signed } from "../../../server/signed.ts";
import { HOME_OWNER } from "../../../document/model/names.ts";
import { PAGE_HEADER } from "../../../shared/offline.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import "./pages-origin-frames.ts";
import { APP_HOST, makeHttpsApp, PAGES_DOMAIN } from "../https-app.ts";
import { specPagesOrigin } from "../auth-model.ts";
import { checkParentFetchBoundaries, checkWorkerEndpoints } from "./pages-origin-checks.ts";
import { toyIsPagesSite, toyPagesHost, toyPagesOrigin, type ToyPagesPlatform } from "./toy.ts";

const con = <H>(name: string, build: () => H) => ({ name, bases: 1, enters: [] as readonly string[], build });

// ============================================================================
// Oracle 1: Pages-Origin Isolation (`pages-origin.ts`)
// ============================================================================

const PagesIsoPlanSchema = Schema.Struct({
  urlStr: Schema.Literals([
    "https://abcd1234-ada.pages.example.com/ada/notes/index.html",
    "https://abcd1234-ada.sub.app.example.com/ada/notes/style.css",
    "http://abcd1234-ada.localhost:8787/_home/index.html",
    "http://localhost:8787/ada/notes/index.html",
    "http://abcd1234-ada.internal:8787/ada/notes/index.html",
    "https://shared.example.com/ada/notes/index.html",
    "https://abcd1234-ada.shared.example.com/ada/notes/index.html",
    "https://app.example.com/ada/notes/index.html",
    "https://badlabel.pages.example.com/ada/notes/index.html",
  ]),
  pagesDomain: Schema.Literals(["pages.example.com", "sub.app.example.com", "localhost", "internal", "shared.example.com"]),
  owner: Schema.Literals(["Ada", "-home", "bob"]),
});
type PagesIsoPlan = Schema.Schema.Type<typeof PagesIsoPlanSchema>;

interface PagesIsoObs {
  readonly isPages: boolean;
  readonly originForDoc: string;
  readonly hostDoc: { owner: string; id: string } | null;
}

function makeFakePagesPlatform(p: ToyPagesPlatform): Platform {
  return {
    pagesDomain: () => p.pagesDomain,
  } as unknown as Platform;
}

function evalToyPagesIso(p: PagesIsoPlan): PagesIsoObs {
  const url = new URL(p.urlStr);
  const tp: ToyPagesPlatform = { pagesDomain: p.pagesDomain };
  return {
    isPages: toyIsPagesSite(url, tp),
    originForDoc: toyPagesOrigin(p.owner, "abcd1234", url, tp),
    hostDoc: toyPagesHost(url, tp),
  };
}

const iso = (o: Partial<PagesIsoPlan> = {}): PagesIsoPlan => ({
  urlStr: "https://abcd1234-ada.pages.example.com/ada/notes/index.html",
  pagesDomain: "pages.example.com",
  owner: "Ada",
  ...o,
});

defineOracle<PagesIsoPlan, PagesIsoPlan, PagesIsoObs>({
  id: "sites.pages-origin-isolation",
  owns: ["server/documents/pages-origin.ts"],
  law: {
    id: "pages-origin-isolation",
    statement: "Origin classification (isPagesSite, pagesOrigin, pagesHost) isolates per-document subdomains identically to the model.",
    authority: "server/documents/pages-origin.ts",
  },
  arbitrary: Arbitrary.schema(PagesIsoPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      con("per-document-pages-subdomain", () => iso()),
      con("localhost-subdomain-preserves-port", () =>
        iso({
          urlStr: "http://abcd1234-ada.localhost:8787/_home/index.html",
          pagesDomain: "localhost",
          owner: "-home",
        })
      ),
      con("bad-label-rejected-by-pagesHost", () => iso({ urlStr: "https://badlabel.pages.example.com/ada/notes/index.html" })),
    ],
  },
  model: (p) => evalToyPagesIso(p),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(p, observe) {
        const url = new URL(p.urlStr);
        const plat = makeFakePagesPlatform({ pagesDomain: p.pagesDomain });
        observe("iso", {
          isPages: isPagesSite(url, plat),
          originForDoc: pagesOrigin(p.owner, "abcd1234", url, plat),
          hostDoc: pagesHost(url, plat),
        } satisfies PagesIsoObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(p, observe) {
        observe("iso", evalToyPagesIso(p));
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check(_p, trace, expected) {
    const obs = trace[0]!.value as PagesIsoObs;
    return differs("pages-origin-isolation", "iso", obs, expected) ?? pass;
  },
});

// ============================================================================
// Oracle 2: `serveParentFetchFile` Security & Wrapping (`pages-origin.ts`)
// ============================================================================

const ParentFetchPlanSchema = Schema.Struct({
  scenario: Schema.Literals([
    "missingHeader403",
    "crossSite403",
    "navDest403",
    "swScriptHeader403",
    "badId404",
    "badRelTraversal403",
    "postMethod405",
    "privateSignedOut401",
    "privateNoAccess403",
    "htmlPageEdit",
    "htmlPageReadOnly",
    "homePageSignedOut",
    "linkReaderPage",
    "linkReaderOff401",
    "assetCss",
    "assetPdfInline",
    "docRedirect302To204",
    "notModified304",
    "missingPage404",
    "missingAsset404",
    "boundaries",
  ]),
  shared: Schema.Boolean,
});
type ParentFetchPlan = Schema.Schema.Type<typeof ParentFetchPlanSchema>;

interface ParentFetchObs {
  readonly status: number;
  readonly cacheControl: string | null;
  readonly csp: string | null;
  readonly frameCsp: string | null;
  readonly vary: string | null;
  readonly ownAccount: string | null;
  readonly contentDisposition: string | null;
  readonly redirectHeader: string | null;
  readonly hasSetCookie: boolean;
  readonly hasReader: boolean;
  readonly readerEditor: boolean;
  readonly hasMissingPostMessage: boolean;
  readonly forwardedNoCookie: boolean;
  readonly forwardedNoPfHeader: boolean;
  readonly forwardedChecked: string | null;
  readonly viewCalls: number;
  readonly fileRegexOk: boolean;
  readonly boundaryError: string | null;
}

defineOracle<ParentFetchPlan, ParentFetchPlan, null>({
  id: "sites.parent-fetch-files",
  owns: ["server/documents/pages-origin.ts"],
  law: {
    id: "parent-fetch-file-security",
    statement:
      "serveParentFetchFile enforces X-Erga-Parent-Fetch, same-origin Sec-Fetch-Site, non-navigation Sec-Fetch-Dest, rejects Service-Worker: script, enforces directory access (signed out: only the default homepage, and a document by the cookie of its share link while a link opens signed out), strips Cookie/internal headers before forwarding, sets CSP: sandbox + X-Erga-Frame-CSP + Vary + private Cache-Control + zero Set-Cookie, translates 302 to 204 X-Erga-Redirect, wraps HTML pages with readerPage, and transforms ETags for 304.",
    authority: "server/documents/pages-origin.ts",
  },
  arbitrary: Arbitrary.schema(ParentFetchPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 36,
    constructed: [
      con("missing-pf-header-403", () => ({ scenario: "missingHeader403", shared: false })),
      con("cross-site-403", () => ({ scenario: "crossSite403", shared: false })),
      con("nav-dest-403", () => ({ scenario: "navDest403", shared: false })),
      con("sw-script-header-403", () => ({ scenario: "swScriptHeader403", shared: false })),
      con("bad-id-404", () => ({ scenario: "badId404", shared: false })),
      con("bad-rel-traversal-403", () => ({ scenario: "badRelTraversal403", shared: false })),
      con("post-method-405", () => ({ scenario: "postMethod405", shared: false })),
      con("private-signed-out-401", () => ({ scenario: "privateSignedOut401", shared: false })),
      con("private-no-access-403", () => ({ scenario: "privateNoAccess403", shared: false })),
      con("html-page-editor", () => ({ scenario: "htmlPageEdit", shared: false })),
      con("html-page-viewer-shared", () => ({ scenario: "htmlPageReadOnly", shared: true })),
      con("home-page-signed-out-single-do", () => ({ scenario: "homePageSignedOut", shared: false })),
      con("link-reader-page-single-do", () => ({ scenario: "linkReaderPage", shared: false })),
      con("link-reader-switch-off-401", () => ({ scenario: "linkReaderOff401", shared: false })),
      con("asset-css", () => ({ scenario: "assetCss", shared: false })),
      con("asset-pdf-inline", () => ({ scenario: "assetPdfInline", shared: false })),
      con("doc-302-to-204-redirect", () => ({ scenario: "docRedirect302To204", shared: false })),
      con("html-etag-304", () => ({ scenario: "notModified304", shared: false })),
      con("missing-page-styled-404", () => ({ scenario: "missingPage404", shared: false })),
      con("missing-asset-404", () => ({ scenario: "missingAsset404", shared: false })),
      con("comprehensive-parent-fetch-boundaries", () => ({ scenario: "boundaries", shared: false })),
    ],
  },
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(p, observe) {
        if (p.scenario === "boundaries") {
          const boundaryError = await checkParentFetchBoundaries();
          observe("pf", {
            status: 200,
            cacheControl: "private, no-cache",
            csp: "sandbox",
            frameCsp: "frame-ancestors https://app.example.com",
            vary: "X-Erga-Parent-Fetch, Service-Worker",
            ownAccount: "1",
            contentDisposition: null,
            redirectHeader: null,
            hasSetCookie: false,
            hasReader: false,
            readerEditor: false,
            hasMissingPostMessage: false,
            forwardedNoCookie: true,
            forwardedNoPfHeader: true,
            forwardedChecked: null,
            viewCalls: 0,
            fileRegexOk: true,
            boundaryError,
          } satisfies ParentFetchObs);
          return;
        }
        let forwardedReq: Request | null = null;
        let viewCalls = 0;
        // Signed out: the default homepage (its owner is nobody's account), or a document by its share link's cookie.
        const byLink = p.scenario === "linkReaderPage" || p.scenario === "linkReaderOff401";
        const signedOut = p.scenario === "privateSignedOut401" || p.scenario === "homePageSignedOut" || byLink;
        const owner = p.scenario === "homePageSignedOut" ? HOME_OWNER : "ada";
        const docRow = { id: "abcd1234", owner, slug: "notes", title: "Notes", created: 1, expires: null };
        const plat = {
          pagesDomain: () => "pages.example.com",
          secret: "pf-secret",
          directory: {
            get: async (id: string) => (id === "abcd1234" ? docRow : null),
            access: async () => (p.scenario === "privateNoAccess403" ? null : p.scenario === "htmlPageReadOnly" ? "viewer" : "owner"),
            signedOutLinks: async () => p.scenario !== "linkReaderOff401",
            links: { live: async (held: { doc: string }) => held.doc === "abcd1234" },
          },
          docs: {
            view: async () => {
              viewCalls++;
              return { role: "viewer", ver: "v1", file: "index.html", canonical: "", quiet: true };
            },
            fetch: async (_at: unknown, req: Request) => {
              forwardedReq = req;
              if (p.scenario === "missingPage404" || p.scenario === "missingAsset404") return new Response("missing", { status: 404 });
              if (p.scenario === "docRedirect302To204") return new Response(null, { status: 302, headers: { Location: "sub/index.html" } });
              if (p.scenario === "notModified304") {
                const inm = req.headers.get("if-none-match");
                return new Response(null, {
                  status: inm === '"v1"' ? 304 : 200,
                  headers: { "Content-Type": "text/html; charset=utf-8", ETag: '"v1"' },
                });
              }
              if (p.scenario === "assetCss") return new Response("body{}", { status: 200, headers: { "Content-Type": "text/css" } });
              if (p.scenario === "assetPdfInline")
                return new Response("%PDF-1.4", { status: 200, headers: { "Content-Type": "application/pdf" } });
              return new Response("<!doctype html><h1>Hi</h1>", {
                status: 200,
                headers: { "Content-Type": "text/html; charset=utf-8", ETag: '"v1"' },
              });
            },
          },
        } as unknown as Platform;

        const session: Session | null = signedOut ? null : { login: "ada", name: "Ada" };
        const id = p.scenario === "badId404" ? "BAD!" : "abcd1234";
        const rel =
          p.scenario === "badRelTraversal403"
            ? "../secret.txt"
            : p.scenario === "assetCss" || p.scenario === "missingAsset404"
              ? "style.css"
              : p.scenario === "assetPdfInline"
                ? "paper.pdf"
                : p.scenario === "docRedirect302To204"
                  ? "sub"
                  : "index.html";
        const method = p.scenario === "postMethod405" ? "POST" : "GET";
        const link = byLink
          ? await signed("link-reader", Schema.Struct({ doc: Schema.String, hash: Schema.String }), 60).seal("pf-secret", {
              doc: "abcd1234",
              hash: "a".repeat(64),
            })
          : null;
        const headers: Record<string, string> = {
          Cookie: `__Host-erga=secret${link ? `; __Host-erga_link_abcd1234=${link}` : ""}`,
          "Sec-Fetch-Site": p.scenario === "crossSite403" ? "cross-site" : "same-origin",
          "Sec-Fetch-Dest": p.scenario === "navDest403" ? "iframe" : "empty",
        };
        if (p.scenario !== "missingHeader403") headers["X-Erga-Parent-Fetch"] = "1";
        if (p.scenario === "swScriptHeader403") headers["Service-Worker"] = "script";
        if (
          p.scenario === "htmlPageEdit" ||
          p.scenario === "htmlPageReadOnly" ||
          p.scenario === "homePageSignedOut" ||
          byLink ||
          p.scenario === "missingPage404" ||
          p.scenario === "notModified304"
        ) {
          headers[PAGE_HEADER] = "1";
        }

        const url = new URL(`https://app.example.com/d/${id}/files/${rel}`);
        if (p.scenario === "notModified304") {
          const first = await serveParentFetchFile(new Request(url, { method, headers }), url, id, rel, session, plat);
          headers["If-None-Match"] = first.headers.get("etag") ?? "";
        }
        const res = await serveParentFetchFile(new Request(url, { method, headers }), url, id, rel, session, plat);
        const body = await res.text();
        observe("pf", {
          status: res.status,
          cacheControl: res.headers.get("cache-control"),
          csp: res.headers.get("content-security-policy"),
          frameCsp: res.headers.get("x-erga-frame-csp"),
          vary: res.headers.get("vary"),
          ownAccount: res.headers.get(OWN_ACCOUNT),
          contentDisposition: res.headers.get("content-disposition"),
          redirectHeader: res.headers.get("x-erga-redirect"),
          hasSetCookie: res.headers.getSetCookie().length > 0,
          hasReader: body.includes("erga-hello"),
          readerEditor: body.includes('<script type="importmap" data-erga>'),
          hasMissingPostMessage: body.includes('postMessage({type:"erga-missing"}'),
          forwardedNoCookie: !forwardedReq || !(forwardedReq as Request).headers.has("cookie"),
          forwardedNoPfHeader: !forwardedReq || !(forwardedReq as Request).headers.has("x-erga-parent-fetch"),
          forwardedChecked: forwardedReq ? (forwardedReq as Request).headers.get("x-erga-checked") : null,
          viewCalls,
          fileRegexOk: FILE.test("img/a.png") && !FILE.test("index.html") && !FILE.test("a.htm"),
          boundaryError: null,
        } satisfies ParentFetchObs);
      },
    },
  ],
  check(p, trace) {
    const o = trace[0]!.value as ParentFetchObs;
    if (o.boundaryError !== null)
      return violation("parent-fetch-file-security", "boundaries", `parent-fetch boundary check failed: ${o.boundaryError}`, {
        actual: o.boundaryError,
        expected: null,
      });
    if (!o.fileRegexOk) return violation("parent-fetch-file-security", "FILE", "FILE regex check failed", { actual: o, expected: true });
    if (o.hasSetCookie)
      return violation("parent-fetch-file-security", "set-cookie", "parent-fetch must never set cookies", { actual: o, expected: false });
    if (o.csp !== "sandbox")
      return violation("parent-fetch-file-security", "csp", `missing sandbox CSP: ${o.csp}`, { actual: o.csp, expected: "sandbox" });
    if (!o.cacheControl?.startsWith("private,"))
      return violation("parent-fetch-file-security", "cache-control", `missing private Cache-Control: ${o.cacheControl}`, {
        actual: o.cacheControl,
        expected: "private, ...",
      });
    if (!o.vary?.includes("X-Erga-Parent-Fetch") || !o.vary.includes("Service-Worker"))
      return violation("parent-fetch-file-security", "vary", `incomplete Vary: ${o.vary}`, {
        actual: o.vary,
        expected: "includes X-Erga-Parent-Fetch & Service-Worker",
      });
    if (o.ownAccount !== "1")
      return violation("parent-fetch-file-security", "own-account", "missing own-account header", { actual: o.ownAccount, expected: "1" });
    if (!o.forwardedNoCookie || !o.forwardedNoPfHeader)
      return violation("parent-fetch-file-security", "forwarded", "internal/cookie headers leaked to DO", { actual: o, expected: true });

    const expect403 = [
      "missingHeader403",
      "crossSite403",
      "navDest403",
      "swScriptHeader403",
      "badRelTraversal403",
      "privateNoAccess403",
    ].includes(p.scenario);
    if (expect403 && o.status !== 403)
      return violation("parent-fetch-file-security", "status", `expected 403, got ${o.status}`, { actual: o.status, expected: 403 });
    if (p.scenario === "postMethod405" && o.status !== 405)
      return violation("parent-fetch-file-security", "status", `expected 405, got ${o.status}`, { actual: o.status, expected: 405 });
    if ((p.scenario === "privateSignedOut401" || p.scenario === "linkReaderOff401") && o.status !== 401)
      return violation("parent-fetch-file-security", "status", `expected 401, got ${o.status}`, { actual: o.status, expected: 401 });
    if (p.scenario === "badId404" && o.status !== 404)
      return violation("parent-fetch-file-security", "status", `expected 404, got ${o.status}`, { actual: o.status, expected: 404 });
    if (
      p.scenario === "htmlPageEdit" &&
      (o.status !== 200 || !o.hasReader || !o.readerEditor || o.frameCsp !== "frame-ancestors https://app.example.com")
    )
      return violation("parent-fetch-file-security", "html-edit", "editor HTML response violated contract", { actual: o, expected: 200 });
    if (p.scenario === "htmlPageReadOnly" && (o.status !== 200 || !o.hasReader || o.readerEditor))
      return violation("parent-fetch-file-security", "html-viewer", "viewer HTML response violated contract", { actual: o, expected: 200 });
    if (
      (p.scenario === "homePageSignedOut" || p.scenario === "linkReaderPage") &&
      (o.status !== 200 || !o.hasReader || o.readerEditor || o.forwardedChecked !== "files" || o.viewCalls !== 0)
    )
      return violation("parent-fetch-file-security", "signed-out-page", "signed-out HTML response violated contract", {
        actual: o,
        expected: 200,
      });
    if (p.scenario === "assetCss" && (o.status !== 200 || o.hasReader || o.frameCsp !== "frame-ancestors https://app.example.com"))
      return violation("parent-fetch-file-security", "css", "CSS response violated contract", { actual: o, expected: 200 });
    if (p.scenario === "assetPdfInline" && (o.status !== 200 || o.contentDisposition !== "inline"))
      return violation("parent-fetch-file-security", "pdf", "PDF must be served inline", { actual: o, expected: "inline" });
    if (p.scenario === "docRedirect302To204" && (o.status !== 204 || o.redirectHeader !== "sub/index.html"))
      return violation("parent-fetch-file-security", "redirect", "DO 302 must translate to 204 + X-Erga-Redirect", {
        actual: o,
        expected: 204,
      });
    if (p.scenario === "notModified304" && o.status !== 304)
      return violation("parent-fetch-file-security", "etag-304", "304 ETag response failed", { actual: o.status, expected: 304 });
    if (
      p.scenario === "missingPage404" &&
      (o.status !== 404 || !o.hasMissingPostMessage || o.frameCsp !== "frame-ancestors https://app.example.com")
    )
      return violation("parent-fetch-file-security", "missing-page", "missing page should return styled 404 with erga-missing", {
        actual: o,
        expected: 404,
      });
    if (p.scenario === "missingAsset404" && (o.status !== 404 || o.cacheControl !== "private, no-store"))
      return violation("parent-fetch-file-security", "missing-asset", "missing asset should return 404 private, no-store", {
        actual: o,
        expected: 404,
      });
    return pass;
  },
  calibrations: [
    {
      name: "catches-parent-fetch-boundary-regression",
      law: "parent-fetch-file-security",
      history: "comprehensive-parent-fetch-boundaries",
      target: "real",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pf" ? { ...o, value: { ...(o.value as ParentFetchObs), boundaryError: "simulated-regression" } } : o
        ),
    },
  ],
});

// ============================================================================
// Oracle 3: Pages-Origin Service Worker & Unauthenticated Direct-File Boundaries
// ============================================================================

const PagesProbeSchema = Schema.Struct({
  kind: Schema.Literals([
    "erga-sw",
    "rogue-sw-root",
    "rogue-sw-nested",
    "direct-css",
    "direct-js",
    "direct-html-fetch",
    "loader",
    "navigate",
    "into-iframe",
    "into-frame",
    "into-document",
    "editor-file",
    "library",
  ]),
  method: Schema.Literals(["GET", "HEAD"]),
  docSuffix: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
  /** The host a service worker's script is asked at. Every other probe is a pages origin's. */
  host: Schema.Literals(["pages", "app", "stray", "domain"]),
  /** Whether the deploy names the app's host. */
  appKnown: Schema.Boolean,
});
type PagesProbe = typeof PagesProbeSchema.Type;

interface PagesProbeObs {
  readonly status: number;
  readonly setsCookie: boolean;
  readonly leakedBody: boolean;
  /** The Content-Type, without its charset. */
  readonly type: string;
  readonly cache: string | null;
  readonly nosniff: boolean;
  /** Service-Worker-Allowed: the scope a pages origin's worker may take. */
  readonly swScope: string | null;
  /** Whether a cache keeps the answer apart from a service worker's request (Vary). */
  readonly variesBySw: boolean;
  readonly workerError: string | null;
}

const SECRET_BODY = "TOP-SECRET-DOCUMENT-CONTENT";
const SITE_DOMAIN = "site.example.org";

type Mode = "same-origin" | "navigate";
type Dest = "script" | "style" | "empty" | "iframe" | "frame" | "document";

function probePath(plan: PagesProbe): {
  path: string;
  swHeader: "script" | "";
  dest: Dest;
  mode: Mode;
  method: string;
  host: PagesProbe["host"];
} {
  const slug = `doc-${plan.docSuffix}`;
  const sw = (path: string) => ({
    path,
    swHeader: "script" as const,
    dest: "script" as const,
    mode: "same-origin" as const,
    method: plan.method,
    host: plan.host,
  });
  const file = (path: string, dest: Dest) => ({
    path,
    swHeader: "" as const,
    dest,
    mode: "same-origin" as const,
    method: plan.method,
    host: "pages" as const,
  });
  const page = `/ada/${slug}/index.html`;
  switch (plan.kind) {
    case "erga-sw":
      return sw("/erga-sw.js");
    case "rogue-sw-root":
      return sw(`/ada/${slug}/sw.js`);
    case "rogue-sw-nested":
      return sw(`/ada/${slug}/sub/evil-sw.js`);
    case "direct-css":
      return file(`/ada/${slug}/style.css`, "style");
    case "direct-js":
      return file(`/ada/${slug}/app.js`, "script");
    case "direct-html-fetch":
      return file(page, "empty");
    // A browser opens a page with a GET, so the loader's probes are GETs. (To a HEAD the model gives the loader and
    // the server a 403: not held here.)
    case "loader":
      return { ...file("/erga-loader", "empty"), method: "GET" };
    case "navigate":
      return { ...file(page, "empty"), mode: "navigate", method: "GET" };
    case "into-iframe":
      return { ...file(page, "iframe"), method: "GET" };
    case "into-frame":
      return { ...file(page, "frame"), method: "GET" };
    case "into-document":
      return { ...file(page, "document"), method: "GET" };
    case "editor-file":
      return file("/_erga/main-aaaa1111.js", "script");
    case "library":
      return file("/erga/room.js", "script");
  }
}

/**
 * What a probe gets. A service worker's script is Erga's own only (/erga-sw.js): on a pages origin, and on the app's
 * host (where the deploy names none, on any host of the Erga domain), never on a custom domain. Erga's own files (the
 * editor's, the libraries) are public on a pages origin too. The rest is the pages origin's rule (specPagesOrigin).
 */
function specProbe(plan: PagesProbe): PagesProbeObs {
  const p = probePath(plan);
  const answer = (status: number, type: string, cache: string, more: Partial<PagesProbeObs> = {}): PagesProbeObs => ({
    status,
    setsCookie: false,
    leakedBody: false,
    type,
    cache,
    nosniff: true,
    swScope: null,
    variesBySw: true,
    workerError: null,
    ...more,
  });
  if (p.host !== "pages")
    return p.path === "/erga-sw.js" && p.host !== "domain" && (p.host === "app" || !plan.appKnown)
      ? answer(200, "text/javascript", "no-cache")
      : answer(403, "text/plain", "no-store");
  // (These static files have no type of their own.)
  if (plan.kind === "editor-file") return answer(200, "", "public, max-age=31536000, immutable", { variesBySw: false });
  if (plan.kind === "library") return answer(200, "text/javascript", "no-cache", { variesBySw: false });
  const d = specPagesOrigin({
    path: p.path,
    method: p.method,
    secFetchMode: p.mode,
    secFetchDest: p.dest,
    serviceWorkerHeader: p.swHeader,
    hasCookieOrPass: false,
  });
  const more = { setsCookie: d.setsCookie, leakedBody: d.exposesDocumentBytes };
  if (d.kind === "sw") return answer(d.status, "text/javascript", "no-cache", { ...more, swScope: "/" });
  if (d.kind === "loader") return answer(d.status, "text/html", "public, no-cache", more);
  return answer(d.status, "text/plain", "no-store", more);
}

const probe = (kind: PagesProbe["kind"], o: Partial<PagesProbe> = {}) => ({
  name: [kind, o.host, o.appKnown === false ? "no-app" : "", o.method === "HEAD" ? "head" : ""].filter(Boolean).join("-"),
  enters: [kind] as readonly string[],
  build: (): PagesProbe => ({ kind, method: "GET", docSuffix: 7, host: "pages", appKnown: true, ...o }),
});

defineOracle<PagesProbe, PagesProbe, PagesProbeObs>({
  id: "sites.pages-rogue-sw-and-direct-file",
  owns: ["server/app.ts", "server/documents/pages-origin.ts", "server/pages/worker.ts"],
  law: {
    id: "pages-rogue-sw-and-direct-file",
    statement:
      "On a document's pages origin, /erga-sw.js returns 200 JS without cookies, any other path with Service-Worker: script returns 403, a navigation gets the one public loader, Erga's own files are public, and any other direct file request returns 403 without leaking document bytes. Off the pages origins a service worker's script is /erga-sw.js on the app's host only.",
    authority: "server/app.ts; server/documents/pages-origin.ts; server/pages/worker.ts",
  },
  arbitrary: Arbitrary.schema(PagesProbeSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 24,
    constructed: [
      { ...probe("erga-sw"), name: "erga-sw-get" },
      { ...probe("rogue-sw-root"), name: "rogue-sw-root" },
      { ...probe("rogue-sw-nested"), name: "rogue-sw-nested" },
      { ...probe("direct-css"), name: "direct-css-403" },
      { ...probe("direct-js", { method: "HEAD" }), name: "direct-js-head-403" },
      { ...probe("direct-html-fetch"), name: "direct-html-fetch-403" },
      // What opens a page gets the loader: its own address, a navigation, a frame's or a tab's request.
      probe("loader"),
      probe("navigate"),
      probe("into-iframe"),
      probe("into-frame"),
      probe("into-document"),
      // Erga's own files, a HEAD too.
      probe("editor-file"),
      probe("library", { method: "HEAD" }),
      // A service worker's script off the pages origins.
      probe("erga-sw", { host: "app", method: "HEAD" }),
      probe("rogue-sw-root", { host: "app" }),
      probe("erga-sw", { host: "stray" }),
      probe("erga-sw", { host: "stray", appKnown: false }),
      probe("erga-sw", { host: "domain" }),
      probe("erga-sw", { host: "domain", appKnown: false }),
    ],
  },
  states: [
    "erga-sw",
    "rogue-sw-root",
    "rogue-sw-nested",
    "direct-css",
    "direct-js",
    "direct-html-fetch",
    "loader",
    "navigate",
    "into-iframe",
    "into-frame",
    "into-document",
    "editor-file",
    "library",
  ],
  determinism: true,
  model: specProbe,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        observe("reach", plan.kind);
        const h = makeHttpsApp({ appHost: plan.appKnown ? APP_HOST : "" });
        Object.assign(h.platform.deploy, { domains: [SITE_DOMAIN] });
        await h.seedUser("ada");
        const docId = `doc${String(plan.docSuffix).padStart(5, "0")}`;
        const slug = `doc-${plan.docSuffix}`;
        await h.seedDoc("ada", docId, slug, {
          "index.html": `<!doctype html><html><body>${SECRET_BODY}</body></html>`,
          "style.css": `/* ${SECRET_BODY} */`,
          "app.js": `console.log(${JSON.stringify(SECRET_BODY)});`,
          "sw.js": `self.addEventListener("fetch", () => {}); // ${SECRET_BODY}`,
          "sub/evil-sw.js": `// ${SECRET_BODY}`,
        });
        const p = probePath(plan);
        const headers: Record<string, string> = {
          "sec-fetch-mode": p.mode,
          "sec-fetch-dest": p.dest,
          "sec-fetch-site": "same-origin",
        };
        if (p.swHeader) headers["service-worker"] = p.swHeader;
        const hosts = { pages: `${docId}-ada.${PAGES_DOMAIN}`, app: APP_HOST, stray: "stray.example.org", domain: SITE_DOMAIN };
        const res = await h.callApp(new Request(`https://${hosts[p.host]}${p.path}`, { method: p.method, headers }));
        const body = await res.text();
        const workerError = plan.kind === "erga-sw" ? await checkWorkerEndpoints() : null;
        observe("result", {
          status: res.status,
          setsCookie: res.headers.getSetCookie().length > 0,
          leakedBody: body.includes(SECRET_BODY),
          type: (res.headers.get("content-type") ?? "").split(";")[0]!,
          cache: res.headers.get("cache-control"),
          nosniff: res.headers.get("x-content-type-options") === "nosniff",
          swScope: res.headers.get("service-worker-allowed"),
          variesBySw: (res.headers.get("vary") ?? "").includes("Service-Worker"),
          workerError,
        } satisfies PagesProbeObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        observe("reach", plan.kind);
        observe("result", specProbe(plan));
      },
    },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.find((o) => o.checkpoint === "result")?.value,
  },
  check: (plan, trace, expected) =>
    differs("pages-rogue-sw-and-direct-file", plan.kind, trace.find((o) => o.checkpoint === "result")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-rogue-sw-200",
      law: "pages-rogue-sw-and-direct-file",
      history: "rogue-sw-root",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "result" ? { ...o, value: { ...(o.value as PagesProbeObs), status: 200 } } : o)),
    },
    {
      name: "catches-direct-file-leak",
      law: "pages-rogue-sw-and-direct-file",
      history: "direct-css-403",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as PagesProbeObs), status: 200, leakedBody: true } } : o
        ),
    },
    {
      name: "catches-cookie-on-sw",
      law: "pages-rogue-sw-and-direct-file",
      history: "erga-sw-get",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "result" ? { ...o, value: { ...(o.value as PagesProbeObs), setsCookie: true } } : o)),
    },
  ],
});

// ============================================================================
// Oracle 5: Pages-Origin /erga-clear & /erga-loader app-origin scheme & port
// ============================================================================

const ClearOriginPlanSchema = Schema.Struct({
  path: Schema.Literals(["/erga-clear", "/erga-loader"]),
  scheme: Schema.Literals(["http", "https"]),
  appHost: Schema.Literals(["", "127.0.0.1", "localhost", "app.example.com"]),
  port: Schema.Literals(["", ":54321"]),
});
type ClearOriginPlan = Schema.Schema.Type<typeof ClearOriginPlanSchema>;

defineOracle<ClearOriginPlan, ClearOriginPlan, { status: number; expectedCsp: string; expectedCall: string }>({
  id: "sites.pages-clear-and-loader-origin",
  owns: ["server/app.ts", "server/pages/worker.ts"],
  law: {
    id: "pages-clear-and-loader-origin",
    statement:
      "On a document's pages origin, /erga-clear and /erga-loader preserve http and port when served locally with deploy.app set, fall back to localhost/127.0.0.1 when unset, and use https://<deploy.app> on non-local hosts. Their script gets the app's origin, or the local port alone when the deploy names no app: never both.",
    authority: "server/app.ts; server/pages/worker.ts",
  },
  arbitrary: Arbitrary.schema(ClearOriginPlanSchema),
  histories: {
    fixedSeeds: [0],
    runs: 20,
    constructed: [
      {
        name: "local-clear-with-port",
        enters: ["local-http"],
        build: () => ({ path: "/erga-clear", scheme: "http", appHost: "127.0.0.1", port: ":54321" }),
      },
      {
        name: "local-loader-with-port",
        enters: ["local-http"],
        build: () => ({ path: "/erga-loader", scheme: "http", appHost: "127.0.0.1", port: ":54321" }),
      },
      {
        name: "local-no-app-with-port",
        enters: ["local-no-app"],
        build: () => ({ path: "/erga-clear", scheme: "http", appHost: "", port: ":54321" }),
      },
      {
        name: "prod-clear-https",
        enters: ["prod-https"],
        build: () => ({ path: "/erga-clear", scheme: "https", appHost: "app.example.com", port: "" }),
      },
    ],
  },
  states: ["local-http", "local-no-app", "prod-https"],
  determinism: true,
  model: (plan) => {
    const local = plan.appHost !== "app.example.com";
    if (!plan.appHost) {
      return {
        status: 200,
        expectedCsp: `frame-ancestors http://localhost${plan.port} http://127.0.0.1${plan.port}`,
        expectedCall: `("",${JSON.stringify(plan.port)});`,
      };
    }
    const origin = local ? `${plan.scheme}://${plan.appHost}${plan.port}` : `https://${plan.appHost}`;
    return { status: 200, expectedCsp: `frame-ancestors ${origin}`, expectedCall: `(${JSON.stringify(origin)},"");` };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const local = plan.appHost !== "app.example.com";
        observe("reach", !plan.appHost ? "local-no-app" : local ? "local-http" : "prod-https");
        const h = makeHttpsApp({ appHost: plan.appHost, pagesDomain: local ? "localhost" : PAGES_DOMAIN });
        const host = local ? `doc00001-ada.localhost${plan.port}` : `doc00001-ada.${PAGES_DOMAIN}`;
        const url = `${plan.scheme}://${host}${plan.path}`;
        const res = await h.callApp(new Request(url, { headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" } }));
        const csp = res.headers.get("content-security-policy") ?? "";
        const body = await res.text();
        observe("res", { status: res.status, csp, body });
      },
    },
  ],
  check: (_plan, trace, expected) => {
    const r = trace.find((o) => o.checkpoint === "res")?.value as { status: number; csp: string; body: string } | undefined;
    if (!r) return violation("pages-clear-and-loader-origin", "res", "missing response");
    if (r.status !== expected.status) return differs("pages-clear-and-loader-origin", "status", r.status, expected.status)!;
    if (!r.csp.includes(expected.expectedCsp)) return differs("pages-clear-and-loader-origin", "csp", r.csp, expected.expectedCsp)!;
    if (!r.body.includes(expected.expectedCall)) return differs("pages-clear-and-loader-origin", "body", r.body, expected.expectedCall)!;
    return pass;
  },
});
