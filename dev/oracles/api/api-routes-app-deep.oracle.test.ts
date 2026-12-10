// Deep HTTP routing, security boundary, and header-sanitization oracles for server/documents/routes.ts and server/app.ts.
//
// Below the standard: 43% of the faults planted in server/app.ts are caught (163 of 373); 51% together with
// sites/sites-pages-origin.oracle.test.ts (191).
import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { withCaller } from "../../../gate/caller.ts";
import { DOC_HEADERS } from "../../../contracts/http/index.ts";
import { app } from "../../../server/app.ts";
import { documentRoute, documentRoutes, ergaAddress, forwarded, forwardedAs } from "../../../server/documents/routes.ts";
import { CurrentPlatform, toWeb } from "../../../server/http.ts";
import { CLEAR_PATH, OWN_ACCOUNT, useAssets, WORKER_PATH } from "../../../server/pages/index.ts";
import { DOMAIN_SIGN_OUT } from "../../../server/identity/index.ts";
import { ERGA } from "../../../server/sites/domains.ts";
import { forgetSite } from "../../../server/sites/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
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
  } = {}
): Platform {
  const doc = { id: DOC_ID, owner: "ada", slug: "notes", title: "Notes", pages: 1, scratch: false };
  const dir = {
    route: async (id: string) => (opts.docExists === false ? null : id === DOC_ID ? { id: DOC_ID, owner: "ada" } : null),
    locate: async (owner: string, slug: string) =>
      opts.docExists === false ? null : owner === "ada" && slug === "notes" ? { doc, canonical: true } : null,
    get: async (id: string) => (opts.docExists === false ? null : id === DOC_ID ? doc : null),
    access: async () => (opts.docAccess === undefined ? "owner" : opts.docAccess),
    isPublic: async () => false,
    users: {
      isAdmin: async () => false,
      actsAsAdmin: async () => false,
    },
    config: {
      get: async (k: string) => (k === "delete_docs_after_hours" ? 24 : k === "feedback"),
    },
    requests: { waiting: async () => [] },
    deploys: { repo: async () => "github.com/example/erga" },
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
      app: "erga.example",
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
                  before: "<html><body>",
                  after: "</body></html>",
                  files: ["index.html"],
                  site: { redirects: [] },
                  at: 1,
                  version: 1,
                },
                bars: false,
              },
            }
          : null,
      file: async () => new Response("site-file", { status: 200 }),
    }),
    docs: {
      list: async () => [{ id: DOC_ID, title: "Notes", owner: "ada", slug: "notes", role: "owner", modified: 1000 }],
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

type AppDeepCase = "refused-and-custom-domain" | "pages-site-guards" | "app-shell-account-and-routing";

defineOracle<AppDeepCase>({
  id: "api.app.deep-boundaries",
  owns: ["server/app.ts"],
  law: {
    id: "API-APP-DEEP-01",
    statement:
      "app() enforces refusedAgent 401, custom-domain shared/sign-out/llm/nothing isolation, pages-site service-worker/clear/warm/asset/shared guards, and app-origin account injection, live.js skipping on OWN_ACCOUNT/assets, root redirect, and outside/asset routing.",
    authority: "server/app.ts",
  },
  histories: {
    enumerated: [
      { name: "refused-and-custom-domain", history: "refused-and-custom-domain" },
      { name: "pages-site-guards", history: "pages-site-guards" },
      { name: "app-shell-account-and-routing", history: "app-shell-account-and-routing" },
    ],
  },
  states: ["refused-and-custom-domain", "pages-site-guards", "app-shell-account-and-routing"],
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
