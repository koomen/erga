// Deep HTTP routing, security boundary, and header-sanitization oracles for server/documents/routes.ts and server/app.ts.
//
// Survivors: 320 of the 376 faults that gaps.ts plants in server/app.ts are caught. The count
// is of this file and sites/sites-pages-origin.oracle.test.ts together (the three laws that own app.ts).
//   - The `action` text of a row of ROUTES (24) and its `domain: "none"` (12, one in SIGN): the audit's words, which
//     tests/rules/agent-actions.test.ts reads. No answer depends on them.
//   - The `method` of a row at /auth/ (11): an /auth/ address is found by its path alone (routeAt), and its function
//     answers every method itself.
//   - The path of either /auth/username row (2): the other row answers the address, with the same function.
//   - The text of the two 403s, "A document's page can't register a service worker." and "Forbidden: document files
//     require Erga's viewer." (2): wording. The status and the headers are held.
//   - `if (answer.status == 101)` never taken (1): withAccount, withLive and withSecurity each return a 101 as it is.
//   - `"pages"` as "" (1): withSecurity asks only whether the kind is "site".
//   - `repo ? githubRepo(repo) : null` without the test (1): githubRepo(null) is null too.
//   - `url.pathname + url.search` as a minus (1): the tool swaps a + only between two numbers, so it plants nothing
//     here. The stranger's corner holds the address and the query all the same.
//   - `request.headers.get("sec-fetch-dest") ?? ""` without the "" (1): the pattern matches neither "" nor "null".
import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { withCaller } from "../../../gate/caller.ts";
import { ASK } from "../../../gate/core.ts";
import { DOC_HEADERS } from "../../../contracts/http/index.ts";
import { app } from "../../../server/app.ts";
import { documentRoute, documentRoutes, ergaAddress, forwarded, forwardedAs } from "../../../server/documents/routes.ts";
import { CurrentPlatform, fromWeb, toWeb } from "../../../server/http.ts";
import { APP_WORKER_PATH } from "../../../shared/assets.ts";
import { CLEAR_PATH, OWN_ACCOUNT, useAssets, WORKER_PATH } from "../../../server/pages/index.ts";
import { DOMAIN_SIGN_OUT } from "../../../server/identity/index.ts";
import { ERGA } from "../../../server/sites/domains.ts";
import { forgetSite } from "../../../server/sites/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { makeHttpsApp } from "../https-app.ts";
import { defineOracle, differs, pass, type Verdict } from "../index.ts";

const DOC_ID = "a1b2c3d4";

const TEST_GRANT = {
  id: "g1",
  login: "ada",
  label: "cli",
  scope: "documents" as const,
  docId: null,
  expires: 9_999_999_999_999,
  created: 1000,
  lastUsed: null,
};

function makeRoutePlatform(
  opts: {
    session?: Session | null;
    refusedAgent?: boolean;
    agents?: "off" | "bridge" | "oauth";
    privateHost?: string;
    domains?: string[];
    pagesDomain?: string;
    sharedPages?: string;
    accessMode?: boolean;
    liveDocId?: string | null;
    docExists?: boolean;
    docAccess?: string | null;
    docFetch?: (route: { id: string; owner: string }, req: Request) => Promise<Response>;
    outside?: (url: URL) => HttpServerResponse.HttpServerResponse | null;
    /** Whether the person is an admin. */
    admin?: boolean;
    /** The repository the deploys follow; null: the directory can't say. */
    repo?: string | null;
    /** The app's own host; "": the deploy names none. */
    appHost?: string;
    /** The published site's files other than index.html, and its _redirects rules. */
    siteFiles?: Record<string, string>;
    redirects?: { from: string; to: string; status: number }[];
    /** Every path asked of the static files, in order. */
    assetsAsked?: string[];
  } = {}
): Platform {
  const siteFiles: Record<string, string> = { "index.html": "<html><body>site-index</body></html>", ...opts.siteFiles };
  const doc = { id: DOC_ID, owner: "ada", slug: "notes", title: "Notes", pages: 1, scratch: false };
  const dir = {
    route: async (id: string) => (opts.docExists === false ? null : id === DOC_ID ? { id: DOC_ID, owner: "ada" } : null),
    locate: async (owner: string, slug: string) =>
      opts.docExists === false ? null : owner === "ada" && slug === "notes" ? { doc, canonical: true } : null,
    get: async (id: string) => (opts.docExists === false ? null : id === DOC_ID ? doc : null),
    access: async () => (opts.docAccess === undefined ? "owner" : opts.docAccess),
    users: {
      isAdmin: async () => opts.admin === true,
      actsAsAdmin: async () => opts.admin === true,
    },
    config: {
      get: async (k: string) => (k === "delete_docs_after_hours" ? 24 : k === "templates_off" ? [] : k === "feedback"),
    },
    requests: { waiting: async () => [] },
    deploys: {
      repo: async () => {
        if (opts.repo === null) throw new Error("no repository");
        return opts.repo ?? "github.com/example/erga";
      },
    },
    openAs: async () => (opts.docExists === false ? null : { doc, role: "owner" }),
  };
  return {
    secret: "test-secret",
    ...(opts.agents ? { agents: opts.agents } : {}),
    ...(opts.privateHost ? { oauth: { privateHost: opts.privateHost } } : {}),
    signIn: opts.accessMode
      ? { mode: "gate", at: "inside", sso: { idp: "access" } }
      : { mode: "oauth", origins: { github: "https://github.com" } },
    pagesDomain: () => opts.pagesDomain ?? "pages.erga.example",
    deploy: {
      app: opts.appHost ?? "erga.example",
      pages: opts.pagesDomain ?? "pages.erga.example",
      domains: opts.domains ?? ["docs.example"],
      version: "abc1234",
    },
    edge: { cache: null, siteRecheckMs: 60_000, background: () => {} },
    sessionOf: async () => (opts.session === undefined ? { login: "ada", name: "Ada" } : opts.session),
    dev: () => false,
    grants: {
      good: async () => (opts.refusedAgent ? null : { id: "g1", login: "ada", label: "cli", scope: "all", expires: Date.now() + 10_000 }),
    },
    own: { get: async () => undefined },
    assets: async (req: Request) => {
      const p = new URL(req.url).pathname;
      opts.assetsAsked?.push(p);
      if (p === "/_erga/editor-1a2b.html")
        return new Response("<html><body><script>1</script></body></html>", { status: 200, headers: { "content-type": "text/html" } });
      if (p === "/_erga/main-3c4d.js") return new Response("export {}", { status: 200, headers: { "content-type": "text/javascript" } });
      if (p === "/logo.png") return new Response("PNG", { status: 200, headers: { "content-type": "image/png" } });
      if (p.endsWith("theme.css")) return new Response("body{}", { status: 200, headers: { "content-type": "text/css" } });
      return new Response("Not found", { status: 404 });
    },
    site: () => ({
      served: async () =>
        opts.liveDocId
          ? {
              same: false,
              served: {
                page: {
                  gen: "g1",
                  docId: opts.liveDocId,
                  address: "/ada/notes",
                  before: "<html><body><h1>published</h1>",
                  after: "</body></html>",
                  files: Object.keys(siteFiles),
                  site: { redirects: opts.redirects ?? [] },
                  at: 1,
                  version: 1,
                },
                bars: false,
              },
            }
          : null,
      file: async (_gen: string, path: string) =>
        siteFiles[path] == null
          ? null
          : { bytes: new TextEncoder().encode(siteFiles[path]), type: path.endsWith(".html") ? "text/html; charset=utf-8" : "text/plain" },
    }),
    docs: {
      list: async () => [
        {
          id: DOC_ID,
          title: "Notes",
          owner: "ada",
          slug: "notes",
          role: "owner",
          modified: 1000,
          shares: { people: [], everyone: null, link: null, signedOut: false, sharers: "you" },
        },
      ],
      fetch: opts.docFetch ?? (async () => new Response("<h1>hi</h1>", { status: 200, headers: { "content-type": "text/html" } })),
    },
    directory: dir,
  } as unknown as Platform;
}

async function runDocRoute(req: Request, platform: Platform): Promise<Response> {
  return toWeb(
    await Effect.runPromise(
      documentRoutes.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req)),
        Effect.provideService(CurrentPlatform, platform)
      )
    )
  );
}

async function runApp(
  req: Request,
  platform: Platform,
  outside: (url: URL) => Effect.Effect<HttpServerResponse.HttpServerResponse | null> = () => Effect.succeed(null)
): Promise<Response> {
  return toWeb(
    await Effect.runPromise(
      app(outside).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req)),
        Effect.provideService(CurrentPlatform, platform)
      )
    )
  );
}

// ================================================================ 1. Document Routes & Keyed Forwarding (server/documents/routes.ts)

type DocRoutesCase =
  | "list-pages-and-methods"
  | "api-guards-and-key-issuance"
  | "keyed-pages-origin-and-blobs"
  | "helpers-erga-address-and-forwarded";

defineOracle<DocRoutesCase>({
  id: "api.routes.documents-deep",
  owns: ["server/documents/routes.ts"],
  law: {
    id: "API-DOCROUTES-DEEP-01",
    statement:
      "documentRoutes enforces method Allow headers, /documents list auth & onlyDoc refusal, /api/operations 404 JSON, POST /api/key origin & agent-token checks, keyed pages-origin cookie stripping & expiry, unauthenticated awaited blob PUTs, WS cross-origin refusal, sandbox CSP on HTML, and spoof-proof forwarded headers.",
    authority: "server/documents/routes.ts",
  },
  histories: {
    enumerated: [
      { name: "list-pages-and-methods", history: "list-pages-and-methods" },
      { name: "api-guards-and-key-issuance", history: "api-guards-and-key-issuance" },
      { name: "keyed-pages-origin-and-blobs", history: "keyed-pages-origin-and-blobs" },
      { name: "helpers-erga-address-and-forwarded", history: "helpers-erga-address-and-forwarded" },
    ],
  },
  states: ["list-pages-and-methods", "api-guards-and-key-issuance", "keyed-pages-origin-and-blobs", "helpers-erga-address-and-forwarded"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (kind, observe) => {
        observe("reach", kind);

        if (kind === "list-pages-and-methods") {
          const p = makeRoutePlatform();
          const rDelDocs = await runDocRoute(new Request("https://erga.example/documents", { method: "DELETE" }), p);
          const rDelNew = await runDocRoute(new Request("https://erga.example/new", { method: "DELETE" }), p);
          const rDelScratch = await runDocRoute(new Request("https://erga.example/scratch", { method: "DELETE" }), p);
          const rHeadDocs = await runDocRoute(new Request("https://erga.example/documents", { method: "HEAD" }), p);
          const rDocsOk = await runDocRoute(new Request("https://erga.example/documents"), p);
          const rArchOk = await runDocRoute(new Request("https://erga.example/documents/archived"), p);
          const rScratchOk = await runDocRoute(new Request("https://erga.example/documents/scratch"), p);
          const rSignedOut = await runDocRoute(new Request("https://erga.example/documents"), makeRoutePlatform({ session: null }));
          const rOnlyDoc = await runDocRoute(
            new Request("https://erga.example/documents"),
            makeRoutePlatform({ session: { login: "ada", name: "Ada", onlyDoc: DOC_ID } })
          );
          const rBadOwner = await runDocRoute(new Request("https://erga.example/!bad/notes"), p);
          const rBadDId = await runDocRoute(new Request("https://erga.example/d/short/api/other"), p);
          const rBadViewId = await runDocRoute(new Request("https://erga.example/d/short"), p);
          const ok =
            rDelDocs.status === 405 &&
            (await rDelDocs.text()) === "Method not allowed" &&
            rDelDocs.headers.get("allow") === "GET, HEAD" &&
            rDelNew.status === 405 &&
            rDelNew.headers.get("allow") === "GET, HEAD, POST" &&
            rDelScratch.status === 405 &&
            rDelScratch.headers.get("allow") === "GET, HEAD, POST" &&
            rHeadDocs.status === 200 &&
            rDocsOk.status === 200 &&
            rDocsOk.headers.get("cache-control") === "private, no-cache" &&
            rDocsOk.headers.get("vary") === "Cookie" &&
            rArchOk.status === 200 &&
            rScratchOk.status === 200 &&
            (rSignedOut.status === 302 || rSignedOut.status === 401) &&
            rOnlyDoc.status === 403 &&
            rBadOwner.status === 404 &&
            rBadDId.status === 404 &&
            rBadViewId.status === 404;
          observe("result", { ok });
          return;
        }

        if (kind === "api-guards-and-key-issuance") {
          const p = makeRoutePlatform();
          const rOps = await runDocRoute(new Request(`https://erga.example/d/${DOC_ID}/api/operations/read`, { method: "POST" }), p);
          const opsJson = (await rOps.json()) as { ok: boolean; error: string };
          const rNoSess = await runDocRoute(
            new Request(`https://erga.example/d/${DOC_ID}/api/files`),
            makeRoutePlatform({ session: null })
          );
          const rWsCross = await runDocRoute(
            new Request(`https://erga.example/d/${DOC_ID}/api/room`, {
              headers: { Upgrade: "websocket", Origin: "https://evil.example" },
            }),
            p
          );
          const rSandboxHtml = await runDocRoute(new Request(`https://erga.example/d/${DOC_ID}/doc/index.html`), p);
          const rKeepPrivate = await runDocRoute(
            new Request(`https://erga.example/d/${DOC_ID}/doc/data.json`),
            makeRoutePlatform({
              docFetch: async () =>
                new Response("{}", { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } }),
            })
          );
          const ok =
            rOps.status === 404 &&
            opsJson.ok === false &&
            opsJson.error.includes("/api/tools/<name>") &&
            rNoSess.status === 401 &&
            rWsCross.status === 403 &&
            rSandboxHtml.headers.get("content-security-policy") === "sandbox" &&
            rSandboxHtml.headers.get("x-content-type-options") === "nosniff" &&
            rSandboxHtml.headers.get("cache-control") === "private, no-cache" &&
            rSandboxHtml.headers.get(OWN_ACCOUNT) === "1" &&
            rKeepPrivate.headers.get("cache-control") === "no-store" &&
            rKeepPrivate.headers.get(OWN_ACCOUNT) === null;
          observe("result", { ok });
          return;
        }

        if (kind === "keyed-pages-origin-and-blobs") {
          const p = makeRoutePlatform({ session: null });
          // Unauthenticated /d/<id>/api/* returns 401 (legacy ?key= has zero effect)
          const rUnauthStart = await runDocRoute(new Request(`https://erga.example/d/${DOC_ID}/api/start?key=legacy`), p);
          const rUnauthOther = await runDocRoute(new Request(`https://erga.example/d/${DOC_ID}/api/other`), p);
          // Awaited blob PUT without session: existing doc succeeds with null person/who; missing doc -> 404 NO_WAIT
          let blobReq: Request | null = null;
          const rBlobOk = await runDocRoute(
            new Request(`https://erga.example/d/${DOC_ID}/api/blobs/${"a".repeat(64)}`, { method: "PUT", body: "abc" }),
            makeRoutePlatform({
              session: null,
              docFetch: async (_r, req) => {
                blobReq = req;
                return new Response("ok", { status: 200 });
              },
            })
          );
          const rBlobMiss = await runDocRoute(
            new Request(`https://erga.example/d/${DOC_ID}/api/blobs/${"a".repeat(64)}`, { method: "PUT", body: "abc" }),
            makeRoutePlatform({ session: null, docExists: false })
          );
          const ok =
            rUnauthStart.status === 401 &&
            rUnauthOther.status === 401 &&
            rBlobOk.status === 200 &&
            blobReq != null &&
            (blobReq as Request).headers.get(DOC_HEADERS.person) === null &&
            (blobReq as Request).headers.get(DOC_HEADERS.who) === null &&
            rBlobMiss.status === 404;
          observe("result", { ok });
          return;
        }

        // helpers-erga-address-and-forwarded
        const p = makeRoutePlatform();
        const eaNamed = ergaAddress(p, "/documents");
        const eaDoc = ergaAddress(p, "/ada/notes");
        const eaBad = ergaAddress(p, "/!bad/x");
        const drById = await documentRoute(p, "d", DOC_ID);
        const drBadId = await documentRoute(p, "d", "short");
        const drOwnerId = await documentRoute(p, "Ada", DOC_ID);
        const drOwnerSlug = await documentRoute(p, "ada", "notes");
        const drBadOwner = await documentRoute(p, "!bad", "notes");
        const spoof = new Request("https://erga.example/d/" + DOC_ID + "/api/files?x=1", {
          headers: {
            authorization: "Bearer secret",
            [DOC_HEADERS.person]: '{"id":"evil"}',
            [DOC_HEADERS.who]: '{"login":"evil","admin":true}',
            [DOC_HEADERS.checked]: "files",
            [DOC_HEADERS.access]: "edit",
            [DOC_HEADERS.ends]: "1",
            "x-erga-shares": "0",
          },
        });
        const fwd = forwarded(
          spoof,
          new URL(spoof.url),
          "/api/files",
          { login: "Ada", name: "Åda", avatar: "https://example.com/a.png", agent: TEST_GRANT },
          "files"
        );
        const fwdNoSess = forwardedAs(spoof, new URL(spoof.url), "/api/files", null, null);
        // A browser's session brings its sign-in's end to the document; an agent's, nobody's, and the browser's own header do not.
        const fwdBrowser = forwarded(spoof, new URL(spoof.url), "/api/room", { login: "Ada", name: "Åda", ends: 1_800_000_000_000 });
        const ok =
          eaNamed.named === true &&
          eaDoc.named === false &&
          eaDoc.notFound === false &&
          (await eaDoc.taken()) === true &&
          eaBad.notFound === true &&
          drById?.id === DOC_ID &&
          drBadId === null &&
          drOwnerId?.id === DOC_ID &&
          drOwnerSlug?.id === DOC_ID &&
          drBadOwner === null &&
          fwd.headers.get("authorization") === null &&
          fwd.headers.get(DOC_HEADERS.access) === null &&
          fwd.headers.get("x-erga-shares") === null &&
          (fwd.headers.get(DOC_HEADERS.person) ?? "").includes("\\u00c5da") &&
          fwd.headers.get(DOC_HEADERS.checked) === "files" &&
          fwd.headers.get(DOC_HEADERS.via) !== null &&
          fwd.headers.get(DOC_HEADERS.grant) === TEST_GRANT.id &&
          fwdBrowser.headers.get(DOC_HEADERS.grant) === null &&
          fwdBrowser.headers.get(DOC_HEADERS.ends) === "1800000000000" &&
          fwd.headers.get(DOC_HEADERS.ends) === null &&
          fwdNoSess.headers.get(DOC_HEADERS.ends) === null &&
          fwdNoSess.headers.get(DOC_HEADERS.person) === null &&
          fwdNoSess.headers.get(DOC_HEADERS.who) === null &&
          fwdNoSess.headers.get(DOC_HEADERS.checked) === null &&
          fwdNoSess.headers.get(DOC_HEADERS.access) === null &&
          fwdNoSess.headers.get("x-erga-shares") === null;
        observe("result", { ok });
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("API-DOCROUTES-DEEP-01", "result", res, exp, "documentRoutes check failed") ?? pass;
  },
  determinism: true,
});

// ================================================================ 2. App Shell, Custom Domains & Pages Sites (server/app.ts)

type AppDeepCase =
  | "refused-and-custom-domain"
  | "pages-site-guards"
  | "app-shell-account-and-routing"
  | "own-routes-answer-themselves"
  | "corner-live-and-browser-rules"
  | "published-site-admin-gate-and-file-list";

/** What a stranger gets at each address that server/app.ts answers itself: the status, and the words or the address it goes to. */
const OWN_ROUTES: readonly (readonly [method: string, path: string, status: number, says: string])[] = [
  // One provider is on: choosing goes straight to it.
  ["GET", "/auth/sign-in", 302, "/auth/github?next=%2F"],
  ["GET", "/auth/github", 503, "GitHub sign-in isn't set up"],
  ["GET", "/auth/google", 403, "Google sign-in is off"],
  // No issuer, no gate in front, no local development: these are not there.
  ["GET", "/auth/oidc", 404, "Not found"],
  ["GET", "/auth/sso", 404, "Not found"],
  ["GET", "/auth/dev", 404, "Not found"],
  ["GET", "/auth/domain-pass", 404, "Not found"],
  // The corner's Sign out is a link (a GET): it signs out. A POST from no page of the site's own is asked first.
  ["GET", "/auth/logout", 200, "Signing out…"],
  ["POST", "/auth/logout", 200, "Sign out of Erga"],
  ["GET", "/auth/signed-out", 200, "You signed out"],
  ["GET", "/auth/username", 400, "Sign-in expired"],
  ["POST", "/auth/username", 400, "Sign-in expired"],
  // The server has users: its setup is over, and a POST from no page of its own is refused before that.
  ["GET", "/setup", 410, "Setup is done"],
  ["GET", "/setup/github", 410, "Setup is done"],
  ["GET", "/setup/admin", 410, "Setup is done"],
  ["POST", "/setup/google", 403, "Forbidden"],
  ["POST", "/setup/deployer", 403, "Forbidden"],
  ["POST", "/setup/admin", 403, "Forbidden"],
  ["GET", "/oauth/authorize", 302, "/auth/sign-in?next=%2Foauth%2Fauthorize"],
  ["POST", "/oauth/authorize", 403, "Forbidden"],
  ["GET", "/oauth/device/done", 302, "/auth/sign-in?next=%2Foauth%2Fdevice%2Fdone"],
  ["POST", "/oauth/refresh", 401, "Sign in first"],
  ["GET", "/bridge/latest.json", 404, "Bridge bundle is not built"],
  ["GET", "/bridge/bridge.js", 404, "Bridge bundle is not built"],
  ["GET", "/bridge/install.sh", 200, 'SOURCE="https://app.example.com"'],
  // A HEAD is answered as its GET.
  ["HEAD", "/bridge/install.sh", 200, ""],
];

/** A method that an address's row doesn't name: the address is then a document's, like any other, and asks a stranger to sign in. */
const NOT_OWN: readonly (readonly [method: string, path: string])[] = [
  ["GET", "/setup/google"],
  ["POST", "/bridge/latest.json"],
  ["DELETE", "/oauth/refresh"],
];

const names = (checks: Record<string, boolean>) => {
  const failed = Object.entries(checks)
    .filter(([, v]) => !v)
    .map(([k]) => k);
  return failed.length ? { ok: false, failed } : { ok: true };
};

/** The account corner's opening tag in a page ("": the page has none). */
const cornerOf = (html: string) => /<div class="erga-account"[^>]*>/.exec(html)?.[0] ?? "";

defineOracle<AppDeepCase>({
  id: "api.app.deep-boundaries",
  owns: ["server/app.ts"],
  law: {
    id: "API-APP-DEEP-01",
    statement:
      "app() enforces refusedAgent 401, custom-domain shared/sign-out/llm/nothing isolation, pages-site service-worker/clear/warm/asset/shared guards, and app-origin account injection, live.js skipping on OWN_ACCOUNT/assets, root redirect, and outside/asset routing. Each address of its own table answers a stranger itself, by its method. The corner shows who asks (admin, feedback, the bridge's installer behind a gate), a page of the site's own follows a redeploy and runs only the server's scripts, and no other site frames the app. The Erga domain's published site answers after Erga's own addresses, to reads only. Every /admin address is the admins' only, before anything answers it. Only pages and shared parts read the editor's file list.",
    authority: "server/app.ts",
  },
  histories: {
    enumerated: [
      { name: "refused-and-custom-domain", history: "refused-and-custom-domain" },
      { name: "pages-site-guards", history: "pages-site-guards" },
      { name: "app-shell-account-and-routing", history: "app-shell-account-and-routing" },
      { name: "own-routes-answer-themselves", history: "own-routes-answer-themselves" },
      { name: "corner-live-and-browser-rules", history: "corner-live-and-browser-rules" },
      { name: "published-site-admin-gate-and-file-list", history: "published-site-admin-gate-and-file-list" },
    ],
  },
  states: [
    "refused-and-custom-domain",
    "pages-site-guards",
    "app-shell-account-and-routing",
    "own-routes-answer-themselves",
    "corner-live-and-browser-rules",
    "published-site-admin-gate-and-file-list",
  ],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (kind, observe) => {
        observe("reach", kind);
        useAssets({
          version: "test",
          files: {},
          deps: {},
          fonts: { preload: "", css: "" },
          shared: { "ui/theme.css": { sha256: "1".repeat(64), size: 6, type: "text/css" } },
        } as never);
        try {
          if (kind === "refused-and-custom-domain") {
            const agent = { kind: "agent" as const, p: "sso", sub: "s1", g: "g1" };
            const rRefused = await runApp(
              withCaller(new Request("https://erga.example/documents"), agent),
              makeRoutePlatform({ refusedAgent: true, session: null, agents: "bridge" })
            );
            const rRefusedOff = await runApp(
              withCaller(new Request("https://erga.example/documents"), agent),
              makeRoutePlatform({ refusedAgent: true, session: null, agents: "off", privateHost: "mcp.erga.example" })
            );
            const rRefusedPriv = await runApp(
              withCaller(new Request("https://mcp.erga.example/mcp", { method: "POST" }), agent),
              makeRoutePlatform({ refusedAgent: true, session: null, agents: "off", privateHost: "mcp.erga.example" })
            );
            // Custom domain with nothing live: shared part serves on GET/HEAD (not POST), /_erga/api/llm -> 404 nothing, /_erga/sign-out passes through
            const pNoLive = makeRoutePlatform({ domains: ["docs-empty.example"], liveDocId: null, session: null });
            const rCustShared = await runApp(new Request("https://docs-empty.example/erga/ui/theme.css"), pNoLive);
            const rCustSharedHead = await runApp(new Request("https://docs-empty.example/erga/ui/theme.css", { method: "HEAD" }), pNoLive);
            const rCustSharedPost = await runApp(new Request("https://docs-empty.example/erga/ui/theme.css", { method: "POST" }), pNoLive);
            const rCustNoLiveLlm = await runApp(new Request("https://docs-empty.example/_erga/api/llm"), pNoLive);
            const rCustSignOut = await runApp(new Request(`https://docs-empty.example${DOMAIN_SIGN_OUT}`), pNoLive);
            const rCustRoot = await runApp(new Request("https://docs-empty.example/"), pNoLive);
            // Custom domain with live doc: /_erga/api/llm reaches domainLlmApi (403 on cross-origin POST), root serves live site
            const pLive = makeRoutePlatform({ domains: ["docs-live.example"], liveDocId: DOC_ID, session: null });
            const rCustLiveRoot = await runApp(new Request("https://docs-live.example/"), pLive);
            const rCustLiveLlm = await runApp(
              new Request("https://docs-live.example/_erga/api/llm", { method: "POST", headers: { Origin: "https://evil.example" } }),
              pLive
            );
            const rCustUnknownErga = await runApp(new Request("https://docs-live.example/_erga/unknown"), pLive);
            const ok =
              rRefused.status === 401 &&
              (rRefused.headers.get("www-authenticate") ?? "").includes("resource_metadata=") &&
              (rRefused.headers.get("www-authenticate") ?? "").includes("invalid_token") &&
              rRefusedOff.status === 401 &&
              (rRefusedOff.headers.get("www-authenticate") ?? "").includes('realm="erga"') &&
              !(rRefusedOff.headers.get("www-authenticate") ?? "").includes("resource_metadata=") &&
              rRefusedPriv.status === 401 &&
              (rRefusedPriv.headers.get("www-authenticate") ?? "").includes("resource_metadata=") &&
              rCustShared.status === 200 &&
              rCustSharedHead.status === 200 &&
              rCustSharedPost.status === 404 &&
              rCustNoLiveLlm.status === 404 &&
              (rCustSignOut.status === 302 || rCustSignOut.status === 200) &&
              rCustRoot.status === 404 &&
              rCustLiveRoot.status === 200 &&
              rCustLiveLlm.status === 403 &&
              rCustUnknownErga.status === 404;
            observe("result", { ok });
            return;
          }

          if (kind === "pages-site-guards") {
            const pagesHost = `https://${DOC_ID}-ada.pages.erga.example`;
            const p = makeRoutePlatform({ session: null });
            const rSwOk = await runApp(new Request(`${pagesHost}${WORKER_PATH}`, { headers: { "Service-Worker": "script" } }), p);
            const rSwShared = await runApp(
              new Request(`https://shared.pages.erga.example${WORKER_PATH}`, { headers: { "Service-Worker": "script" } }),
              makeRoutePlatform({ session: null, sharedPages: "shared.pages.erga.example" })
            );
            const rClear = await runApp(new Request(`${pagesHost}${CLEAR_PATH}`), p);
            const rWarmRemoved = await runApp(new Request(`${pagesHost}/erga-warm`), p);
            const rDocSw = await runApp(new Request(`${pagesHost}/sw.js`, { headers: { "Service-Worker": "script" } }), p);
            const rSharedPart = await runApp(new Request(`${pagesHost}/erga/ui/theme.css`), p);
            const checks = {
              swOk: rSwOk.status === 200,
              swShared: rSwShared.status === 200,
              clear: rClear.status === 200,
              warmRemoved: rWarmRemoved.status === 403,
              docSw: rDocSw.status === 403,
              sharedPart: rSharedPart.status === 200,
            };
            const ok = Object.values(checks).every(Boolean);
            observe("result", {
              ok,
              ...(ok
                ? {}
                : {
                    failed: Object.entries(checks)
                      .filter(([, v]) => !v)
                      .map(([k]) => k),
                  }),
            });
            return;
          }

          if (kind === "own-routes-answer-themselves") {
            const h = makeHttpsApp();
            await h.seedUser("ada");
            const checks: Record<string, boolean> = {};
            for (const [method, path, status, says] of OWN_ROUTES) {
              const r = await h.callApp(new Request(`https://app.example.com${path}`, { method }));
              const shown = status === 302 ? r.headers.get("location") === says : (await r.text()).replaceAll("&#39;", "'").includes(says);
              checks[`${method} ${path}`] = r.status === status && shown;
            }
            for (const [method, path] of NOT_OWN) {
              const r = await h.callApp(new Request(`https://app.example.com${path}`, { method }));
              checks[`not ${method} ${path}`] =
                r.status === 302 && r.headers.get("location") === `/auth/sign-in?next=${encodeURIComponent(path)}&open=document`;
            }
            // The gate asks before it refreshes an agent's token: yes for an agent whose grant is good, with nothing kept.
            const refresh = (session: Session | null) =>
              runApp(new Request("https://erga.example/oauth/refresh", { method: "POST" }), makeRoutePlatform({ session }));
            const rAgent = await refresh({ login: "ada", name: "Ada", agent: TEST_GRANT } as Session);
            const rPerson = await refresh({ login: "ada", name: "Ada" });
            checks.refreshAgent =
              rAgent.status === 200 && rAgent.headers.get(ASK) === "refresh" && rAgent.headers.get("cache-control") === "no-store";
            checks.refreshPerson = rPerson.status === 401 && rPerson.headers.get(ASK) === null;
            observe("result", names(checks));
            return;
          }

          if (kind === "corner-live-and-browser-rules") {
            const page = async (path: string, p: Platform) => {
              const r = await runApp(new Request(`https://erga.example${path}`), p);
              return { r, text: await r.text(), csp: r.headers.get("content-security-policy") ?? "" };
            };
            const admin = await page("/documents", makeRoutePlatform({ admin: true }));
            const gated = await page("/documents", makeRoutePlatform({ accessMode: true }));
            const gatedNoRepo = await page("/documents", makeRoutePlatform({ accessMode: true, repo: null }));
            const stranger = await page("/zzz?q=1", makeRoutePlatform({ session: null }));
            const ownDoc = await page(`/d/${DOC_ID}/doc/index.html`, makeRoutePlatform());
            const editorHtml = await page("/_erga/editor-1a2b.html", makeRoutePlatform());
            const editorJs = await page("/_erga/main-3c4d.js", makeRoutePlatform());
            const build = admin.r.headers.get("x-erga-build") ?? "";
            const nonce = /; script-src 'nonce-([^']+)' 'strict-dynamic'$/.exec(admin.csp)?.[1] ?? "";
            const scripts = admin.text.match(/<script\b[^>]*>/g) ?? [];
            // A socket's answer (101) leaves the app as it came: the same Response, so its upgrade is not lost.
            const socket = new Response(null, { status: 101 });
            const through = async (answer: HttpServerResponse.HttpServerResponse) =>
              toWeb(
                await Effect.runPromise(
                  app(() => Effect.succeed(answer)).pipe(
                    Effect.provideService(
                      HttpServerRequest.HttpServerRequest,
                      HttpServerRequest.fromWeb(new Request("https://erga.example/socket"))
                    ),
                    Effect.provideService(CurrentPlatform, makeRoutePlatform())
                  )
                )
              );
            const made = await through(HttpServerResponse.empty({ status: 101 }));
            observe(
              "result",
              names({
                // Who you are, in the corner: an admin has Admin settings; feedback is on; no installer where no gate is in front.
                adminCorner:
                  admin.r.status === 200 &&
                  cornerOf(admin.text) === '<div class="erga-account" data-erga-account="in">' &&
                  admin.text.includes(">Admin settings</a>") &&
                  admin.text.includes('<a href="#feedback">'),
                // Behind a gate: no pasted tokens, and the bridge's installer at the repository the deploys follow.
                gatedCorner:
                  cornerOf(gated.text) ===
                    '<div class="erga-account" data-erga-account="in" data-erga-pasted-tokens="0" data-erga-bridge-install="https://github.com/example/erga/releases/download/bridge-latest/install.sh">' &&
                  !gated.text.includes(">Admin settings</a>"),
                gatedNoRepoCorner:
                  gatedNoRepo.r.status === 200 &&
                  cornerOf(gatedNoRepo.text) === '<div class="erga-account" data-erga-account="in" data-erga-pasted-tokens="0">',
                // A stranger's corner only signs in, and comes back to the same address and query.
                strangerCorner:
                  stranger.r.status === 404 &&
                  cornerOf(stranger.text) === '<div class="erga-account" data-erga-account="out">' &&
                  stranger.text.includes('href="/auth/sign-in?next=%2Fzzz%3Fq%3D1"'),
                ownDocNoCorner: ownDoc.r.status === 200 && cornerOf(ownDoc.text) === "",
                // A page of the site's own follows a redeploy; a document's own HTML and the editor's files do not.
                pageIsLive: /^[0-9a-f]{16}$/.test(build) && admin.text.includes(`<meta name="erga-build" content="${build}">`),
                ownDocNotLive: ownDoc.r.headers.get("x-erga-build") === null && !ownDoc.text.includes("erga-build"),
                editorFilesNotLive:
                  editorHtml.r.status === 200 &&
                  editorHtml.r.headers.get("x-erga-build") === null &&
                  !editorHtml.text.includes("erga-build"),
                // No other site frames the app; its pages run only the scripts the server wrote in; the editor's files are as built.
                pageRules:
                  admin.r.headers.get("x-frame-options") === "SAMEORIGIN" &&
                  admin.r.headers.get("strict-transport-security") === "max-age=31536000; includeSubDomains" &&
                  admin.csp.startsWith("frame-ancestors 'self'; object-src 'none'; base-uri 'self'; script-src 'nonce-") &&
                  nonce.length > 0 &&
                  scripts.length > 0 &&
                  scripts.every((tag) => tag.includes(`nonce="${nonce}"`)),
                editorFileRules:
                  editorHtml.r.headers.get("x-frame-options") === "SAMEORIGIN" &&
                  editorHtml.csp === "frame-ancestors 'self'; object-src 'none'; base-uri 'self'" &&
                  !editorHtml.text.includes(" nonce=") &&
                  editorJs.r.status === 200 &&
                  editorJs.csp === "frame-ancestors 'self'" &&
                  editorJs.r.headers.get("cache-control") === "public, max-age=31536000, immutable",
                socketPasses:
                  (await through(fromWeb(socket))) === socket && made.status === 101 && made.headers.get("x-frame-options") === null,
              })
            );
            return;
          }

          if (kind === "published-site-admin-gate-and-file-list") {
            const at = (path: string, init?: RequestInit) => new Request(`https://erga.example${path}`, init);
            // The Erga domain's published site: its page at /, its files at clean addresses, its redirects. Erga's own addresses win.
            const site = {
              liveDocId: DOC_ID,
              siteFiles: { "about.html": "<html><body>about-page</body></html>", "notes.txt": "plain-notes" },
              redirects: [
                { from: "/old", to: "/about", status: 302 },
                { from: "/documents", to: "/elsewhere", status: 302 },
              ],
            };
            const pOut = makeRoutePlatform({ session: null, ...site });
            const pIn = makeRoutePlatform(site);
            await forgetSite(pOut, new URL("https://erga.example/"), ERGA);
            const rRoot = await runApp(at("/"), pOut);
            const rRootHead = await runApp(at("/", { method: "HEAD" }), pOut);
            const rRootHeadIn = await runApp(at("/?x=1", { method: "HEAD" }), pIn);
            const rAbout = await runApp(at("/about"), pOut);
            const rAboutHead = await runApp(at("/about", { method: "HEAD" }), pOut);
            const rAboutPost = await runApp(at("/about", { method: "POST" }), pOut);
            const rOld = await runApp(at("/old"), pOut);
            const rDocsOut = await runApp(at("/documents"), pOut);
            const rDocsIn = await runApp(at("/documents"), pIn);
            const rFile = await runApp(at("/_home-files/g1/notes.txt"), pOut);
            await forgetSite(pOut, new URL("https://erga.example/"), ERGA);
            // Every /admin address is the admins' only, before anything answers it: also a route from outside the app.
            const report = (p: Platform, init?: RequestInit) =>
              runApp(at("/admin/report?x=1", init), p, (u) =>
                Effect.succeed(u.pathname === "/admin/report" ? HttpServerResponse.text("the-report") : null)
              );
            const rAdmin = await report(makeRoutePlatform({ admin: true }));
            const rUser = await report(makeRoutePlatform());
            const rUserPost = await report(makeRoutePlatform(), { method: "POST" });
            const rStranger = await report(makeRoutePlatform({ session: null }));
            const rStrangerPost = await report(makeRoutePlatform({ session: null }), { method: "POST" });
            const rAdminsAgent = await report(
              makeRoutePlatform({ admin: true, session: { login: "ada", name: "Ada", agent: TEST_GRANT } as Session })
            );
            // The API's addresses are the API's, with or without a slash at the end; a HEAD reads what a GET reads.
            const pNone = makeRoutePlatform({ session: null });
            const rMcp = await runApp(at("/mcp"), pNone);
            const rMcpSlash = await runApp(at("/mcp/"), pNone);
            const rApi = await runApp(at("/api"), pNone);
            const rTokens = await runApp(at("/tokens"), pNone);
            const rReleaseHead = await runApp(at("/api/release", { method: "HEAD" }), pNone);
            const rSharedHead = await runApp(at("/erga/ui/theme.css", { method: "HEAD" }), pNone);
            // Which requests read the editor's file list first: every page and shared part; not the files, the service
            // worker or a pages origin's loader, which answer without it.
            const pages = `https://${DOC_ID}-ada.pages.erga.example`;
            const reads = async (url: string, headers: Record<string, string> = {}) => {
              const asked: string[] = [];
              await runApp(new Request(url, { headers }), makeRoutePlatform({ session: null, assetsAsked: asked }));
              return asked.filter((path) => path === "/manifest.json").length;
            };
            const json = (r: Response) => (r.headers.get("content-type") ?? "").startsWith("application/json");
            observe(
              "result",
              names({
                root: rRoot.status === 200 && (await rRoot.text()).includes("<h1>published</h1>"),
                rootHead: rRootHead.status === 200 && (await rRootHead.text()) === "",
                rootHeadSignedIn: rRootHeadIn.status === 302 && rRootHeadIn.headers.get("location") === "/documents?x=1",
                sitePage: rAbout.status === 200 && (await rAbout.text()).includes("about-page") && rAboutHead.status === 200,
                sitePageReadOnly: rAboutPost.status === 404 && !(await rAboutPost.text()).includes("about-page"),
                siteRedirect: rOld.status === 302 && rOld.headers.get("location") === "/about",
                ergaWins:
                  rDocsOut.status === 302 &&
                  rDocsOut.headers.get("location") === "/auth/sign-in?next=%2Fdocuments" &&
                  rDocsIn.status === 200 &&
                  cornerOf(await rDocsIn.text()) !== "",
                siteFile:
                  rFile.status === 200 &&
                  (await rFile.text()) === "plain-notes" &&
                  rFile.headers.get("cache-control") === "public, max-age=31536000, immutable",
                adminOnly: rAdmin.status === 200 && (await rAdmin.text()) === "the-report",
                userRefused: rUser.status === 404 && !(await rUser.text()).includes("the-report") && rUserPost.status === 403,
                strangerRefused:
                  rStranger.status === 302 &&
                  rStranger.headers.get("location") === "/auth/sign-in?next=%2Fadmin%2Freport%3Fx%3D1" &&
                  rStrangerPost.status === 401,
                adminsAgentRefused: rAdminsAgent.status === 404 && !(await rAdminsAgent.text()).includes("the-report"),
                mcp: rMcp.status === 401 && json(rMcp) && rMcpSlash.status === 401 && json(rMcpSlash),
                api: rApi.status === 404 && json(rApi),
                // Nothing is at /tokens itself: its answer says where a person's tokens are.
                tokens: rTokens.status === 404 && (await rTokens.text()).includes('<a href="/documents#settings">'),
                headReads: rReleaseHead.status === 200 && json(rReleaseHead) && rSharedHead.status === 200,
                pagesReadList:
                  (await reads("https://erga.example/zzz")) === 1 && (await reads("https://erga.example/erga/ui/theme.css")) === 1,
                filesDoNot:
                  (await reads("https://erga.example/_erga/main-3c4d.js")) === 0 &&
                  (await reads("https://erga.example/logo.png")) === 0 &&
                  (await reads(`https://erga.example${APP_WORKER_PATH}`)) === 0,
                pagesOriginReadsForSharedOnly:
                  (await reads(`${pages}/erga/ui/theme.css`)) === 1 &&
                  (await reads(`${pages}/_erga/main-3c4d.js`)) === 0 &&
                  (await reads(`${pages}${WORKER_PATH}`)) === 0 &&
                  (await reads(`${pages}${CLEAR_PATH}`)) === 0 &&
                  (await reads(`${pages}/ada/notes/`, { "sec-fetch-mode": "navigate" })) === 0,
              })
            );
            return;
          }

          // app-shell-account-and-routing
          const pSignedIn = makeRoutePlatform({ accessMode: true });
          const pSignedOut = makeRoutePlatform({ session: null });
          const rRootIn = await runApp(new Request("https://erga.example/?foo=1"), pSignedIn);
          // (What this process remembers of the Erga domain's site is another test's: a file before this one published there.)
          await forgetSite(pSignedOut, new URL("https://erga.example/"), ERGA);
          const rRootOut = await runApp(new Request("https://erga.example/"), pSignedOut);
          const rLogo = await runApp(new Request("https://erga.example/logo.png"), pSignedOut);
          const rRelease = await runApp(new Request("https://erga.example/api/release"), pSignedOut);
          const rShared = await runApp(new Request("https://erga.example/erga/ui/theme.css"), pSignedOut);
          const rAdminDenied = await runApp(new Request("https://erga.example/admin"), pSignedIn);
          const rAgentRoute = await runApp(new Request("https://erga.example/api/agent"), pSignedOut);
          const rLlmRoute = await runApp(
            new Request("https://erga.example/api/llm", { method: "POST", headers: { Origin: "https://evil.example" } }),
            pSignedOut
          );
          const rLlmsTxt = await runApp(new Request("https://erga.example/llms.txt"), pSignedOut);
          const rNewsRoute = await runApp(new Request("https://erga.example/api/news"), pSignedOut);
          const rTokensRoute = await runApp(new Request("https://erga.example/tokens/new", { method: "POST" }), pSignedOut);
          const rOutside = await runApp(new Request("https://erga.example/healthz"), pSignedOut, (u) =>
            Effect.succeed(u.pathname === "/healthz" ? HttpServerResponse.text("ok-out") : null)
          );
          const rDocsHtml = await runApp(new Request("https://erga.example/documents"), pSignedIn);
          const docsText = await rDocsHtml.text();
          const rOwnDocHtml = await runApp(new Request(`https://erga.example/d/${DOC_ID}/doc/index.html`), pSignedIn);
          const ownText = await rOwnDocHtml.text();
          const checks = {
            rootIn: rRootIn.status === 302 && rRootIn.headers.get("location") === "/documents?foo=1",
            rootOut: rRootOut.status === 404,
            logo: rLogo.status === 200,
            release: rRelease.status === 200,
            shared: rShared.status === 200,
            adminDenied: rAdminDenied.status === 404,
            agentRoute: rAgentRoute.status === 401,
            llmRoute: rLlmRoute.status === 403,
            llmsTxt: rLlmsTxt.status === 200,
            newsRoute: rNewsRoute.status === 401,
            tokensRoute: rTokensRoute.status === 401 || rTokensRoute.status === 403,
            outside: rOutside.status === 200 && (await rOutside.text()) === "ok-out",
            docsHtml: rDocsHtml.status === 200 && docsText.includes("erga-account"),
            ownHtml: rOwnDocHtml.status === 200 && !ownText.includes("erga-account"),
          };
          const ok = Object.values(checks).every(Boolean);
          observe("result", {
            ok,
            ...(ok
              ? {}
              : {
                  failed: Object.entries(checks)
                    .filter(([, v]) => !v)
                    .map(([k]) => k),
                }),
          });
        } finally {
          useAssets(null);
        }
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("API-APP-DEEP-01", "result", res, exp, "app() boundary check failed") ?? pass;
  },
  determinism: true,
});
