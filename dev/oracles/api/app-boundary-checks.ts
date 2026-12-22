// Targeted behavioral & security checks for contracts/http/routes.ts and server/app.ts.
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";
import { auditOf, pathPattern, routeAt, routeFor } from "../../../contracts/http/index.ts";
import { ASK, REFRESH } from "../../../gate/core.ts";
import { app, type Outside } from "../../../server/app.ts";
import { pagesOrigin } from "../../../server/documents/index.ts";
import { runOn, toWeb } from "../../../server/http.ts";
import { DOMAIN_SIGN_OUT } from "../../../server/identity/index.ts";
import { ADMIN_VIEWS, OWN_VIEWS } from "../../../server/news/routes.ts";
import { APP_WORKER_PATH } from "../../../shared/assets.ts";
import { assetManifest, CLEAR_PATH, OWN_ACCOUNT, useAssets, WORKER_PATH } from "../../../server/pages/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { DOMAIN_LLM_PATH } from "../../../agents/page-llm.ts";
import { LIVE_FILES } from "../../../server/sites/index.ts";
import { PAGES_VARY } from "../../../shared/offline.ts";
import { calling, MANIFEST, mint, ROOT, server, signedOut, signIn } from "../../../tests/helpers/app.ts";
import { until } from "../../../tests/helpers/until.ts";
import type { FixedHistory } from "../index.ts";
import { disposeServer } from "./fixtures.ts";

export type AppBoundaryCase = "routes-contracts-edge" | "app-sw-refused-and-custom-domain" | "app-pages-origin-account-and-dispatch";

export function check(cond: unknown, label: string): void {
  if (!cond) throw new Error(`assertion failed: ${label}`);
}

export const ADA_SESSION: Session = { login: "ada", name: "Ada", admin: true };
export const ADA_AGENT_SESSION: Session = {
  login: "ada",
  name: "Ada",
  admin: false,
  agent: { id: "g-1", login: "ada", label: "t", scope: "documents", docId: null, expires: 9_999_999_999_999, created: 1, lastUsed: null },
};
export const ADA_ADMIN_AGENT_SESSION: Session = {
  login: "ada",
  name: "Ada",
  admin: true,
  agent: { id: "g-m1", login: "ada", label: "mcp", scope: "admin", docId: null, expires: 9_999_999_999_999, created: 1, lastUsed: null },
};

export function asSession(platform: Platform, session: Session | null): Platform {
  return { ...platform, sessionOf: async () => session } as unknown as Platform;
}

const NO_OUTSIDE: Outside = () => Effect.succeed(null);

/** Runs server/app.ts via runOn() so return-nullish mutants fail immediately instead of hanging in HttpEffect. */
export async function runAppRaw(
  req: Request,
  platform: Platform,
  outside: Outside = NO_OUTSIDE
): Promise<HttpServerResponse.HttpServerResponse> {
  const res = await runOn(app(outside), req, platform);
  if (!res) throw new Error("app() returned null/undefined HttpServerResponse");
  return res;
}

export async function runApp(req: Request, platform: Platform, outside: Outside = NO_OUTSIDE): Promise<Response> {
  return toWeb(await runAppRaw(req, platform, outside));
}

export const APP_BOUNDARY_CASES: readonly FixedHistory<AppBoundaryCase>[] = [
  { name: "routes-contracts-edge", history: "routes-contracts-edge" },
  { name: "app-sw-refused-and-custom-domain", history: "app-sw-refused-and-custom-domain" },
  { name: "app-pages-origin-account-and-dispatch", history: "app-pages-origin-account-and-dispatch" },
];

export async function runAppBoundaryCase(kind: AppBoundaryCase): Promise<boolean> {
  if (kind === "routes-contracts-edge") {
    const rows = [
      { method: "GET" as const, path: "/x/<id>/tail/<rest>", action: "a", domain: "none" as const, exempt: "t" },
      { method: "POST" as const, path: "/y/:slug", action: "b", domain: "none" as const, exempt: "t" },
    ];
    check(routeAt(rows, "/nope") === null, "routeAt returns strict null when unmatched");
    check(routeFor(rows, "GET", "/x/123/tail/a/b/c")?.params.rest === "a/b/c", "trailing param captures nested path");
    const m = pathPattern("/y/:slug").re.exec("/y/hello/world");
    check(m !== null && m[1] === "hello/world", "trailing :slug matches nested segments");
    check(routeFor(rows, "POST", "/y/hello/world")?.params.slug === "hello/world", "routeFor trailing :slug captures");
    check(routeFor(rows, "GET", "/y/hello") === null, "routeFor rejects wrong method");

    // auditOf with an endpoint that has NO Audited annotation returns { method, path } cleanly
    const plainApi = HttpApi.make("plain").add(
      HttpApiGroup.make("g").add(HttpApiEndpoint.get("ping", "/ping", { success: Schema.String }))
    );
    const reflected = auditOf(plainApi, "/p");
    check(
      reflected.length === 1 && reflected[0]!.method === "GET" && reflected[0]!.path === "/p/ping" && !("action" in reflected[0]!),
      "auditOf reflects unannotated endpoint without action"
    );
    return true;
  }

  if (kind === "app-sw-refused-and-custom-domain") {
    const s = server({
      domains: ["custom.example"],
      assets: {
        "/erga/erga.css": "body { color: #111; }",
        "/logo.png": "PNGDATA",
        "/_erga/main-aaaa1111.js": "console.log(1);",
      },
    });
    try {
      const ada = await signIn(s, "ada");
      await s.dir.users.signedIn("ada", "Ada", { create: true });
      await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
      const doc = (await s.dir.add({ id: "docsw111", owner: "ada", title: "Site", slug: "site", created: 1000 })).doc;
      await s.platform.docs.create(doc, { "index.html": "<h1>Custom</h1>", "about.html": "<h1>About</h1>" }, "index.html", {
        expires: null,
      });
      await Effect.runPromise(s.dir.setPublicSharing({ login: "ada", admin: true }, true));
      await Effect.runPromise(s.dir.share({ login: "ada" }, doc.id, "*", "viewer"));

      // 1. refusedAgent: revoked agent token returns 401 with WWW-Authenticate (oauth true vs off vs privateHost)
      const minted = await mint(s, ada.cookie, { label: "rev", scope: "documents" });
      await s.platform.grants.revoke("ada", minted.id);
      const rRev = await s.fetch("/api/tools", { headers: { Authorization: `Bearer ${minted.token}` } });
      check(
        rRev.status === 401 &&
          (rRev.headers.get("www-authenticate") ?? "").includes("resource_metadata=") &&
          (rRev.headers.get("www-authenticate") ?? "").includes('error="invalid_token"'),
        "revoked agent gets 401 with resource_metadata and invalid_token"
      );
      // With agents mode "off" and non-private host -> oauth=false (realm="erga"), with privateHost -> oauth=true!
      const revokedCallerReq = calling(`${ROOT}/api/tools`, {
        kind: "agent",
        p: "github",
        sub: "1",
        g: minted.id,
      });
      const pAgentsOff = {
        ...s.platform,
        signIn: { ...s.platform.signIn, mode: "gate" as const },
        agents: "off" as const,
        oauth: { privateHost: "priv.example" },
      } as unknown as Platform;
      const rRevOff = await runApp(revokedCallerReq, pAgentsOff);
      check(
        rRevOff.status === 401 &&
          (rRevOff.headers.get("www-authenticate") ?? "").includes('Bearer realm="erga"') &&
          (rRevOff.headers.get("www-authenticate") ?? "").includes('error="invalid_token"'),
        "revoked agent with agents=off gets realm=erga"
      );
      const rRevPriv = await runApp(
        calling("https://priv.example/api/tools", {
          kind: "agent",
          p: "github",
          sub: "1",
          g: minted.id,
        }),
        pAgentsOff
      );
      check(
        rRevPriv.status === 401 && (rRevPriv.headers.get("www-authenticate") ?? "").includes("resource_metadata="),
        "revoked agent on privateHost still advertises resource_metadata"
      );

      // 2. Service-Worker: script guard (L148-L160)
      const pWithDeployApp = {
        ...s.platform,
        deploy: { ...s.platform.deploy, app: "app.example" },
        pagesDomain: () => "pages.example",
      } as unknown as Platform;
      const assertSwBlocked = async (url: string, method = "GET", swHdr = "script", plat = pWithDeployApp) => {
        const r = await runApp(new Request(url, { method, headers: { "Service-Worker": swHdr } }), plat);
        const body = await r.text();
        check(
          r.status === 403 &&
            body === "A document's page can't register a service worker." &&
            r.headers.get("cache-control") === "no-store" &&
            r.headers.get("x-content-type-options") === "nosniff" &&
            r.headers.get("vary") === "Service-Worker",
          `SW blocked on ${method} ${url} (${swHdr})`
        );
      };
      await assertSwBlocked(`http://custom.example${APP_WORKER_PATH}`, "GET", "script", s.platform);
      await assertSwBlocked(`https://app.example/sw.js`, "GET", " Script ");
      await assertSwBlocked(`https://app.example${APP_WORKER_PATH}`, "POST", "script");
      await assertSwBlocked(`https://wrong.example${APP_WORKER_PATH}`, "GET", "script");
      // Allowed: GET & HEAD on deploy.app, GET on pages origin, and GET when deploy.app is null
      const rSwGet = await runApp(
        new Request(`https://app.example${APP_WORKER_PATH}`, { headers: { "Service-Worker": "script" } }),
        pWithDeployApp
      );
      const rSwHead = await runApp(
        new Request(`https://app.example${APP_WORKER_PATH}`, { method: "HEAD", headers: { "Service-Worker": "script" } }),
        pWithDeployApp
      );
      const rSwPages = await runApp(
        new Request(`https://docsw111-ada.pages.example${WORKER_PATH}`, { headers: { "Service-Worker": "script" } }),
        pWithDeployApp
      );
      const rSwLocal = await runApp(new Request(`${ROOT}${APP_WORKER_PATH}`, { headers: { "Service-Worker": "script" } }), s.platform);
      check(
        rSwGet.status === 200 &&
          rSwHead.status === 200 &&
          rSwPages.status === 200 &&
          rSwLocal.status === 200 &&
          rSwPages.headers.get("service-worker-allowed") === "/" &&
          rSwGet.headers.get("service-worker-allowed") === "/" &&
          rSwLocal.headers.get("service-worker-allowed") === "/",
        "SW allowed on app/pages worker GET/HEAD and pagesSite serves parent-fetch worker"
      );

      // 3. Custom domain routing (L161-L173)
      const rCustSharedGet = await runApp(new Request("http://custom.example/erga/text.js"), s.platform);
      const rCustSharedHead = await runApp(new Request("http://custom.example/erga/text.js", { method: "HEAD" }), s.platform);
      const rCustSharedPost = await runApp(new Request("http://custom.example/erga/text.js", { method: "POST" }), s.platform);
      check(rCustSharedGet.status === 200 && rCustSharedHead.status === 200, "custom domain serves shared /erga/* on GET/HEAD");
      check(rCustSharedPost.status !== 200, "custom domain does not serve shared /erga/* on POST");
      // Unpublished custom domain: /about -> 404, /_erga/llm -> 404 nothing, /_erga/pass -> 404 nothing, /_erga/sign-out -> passes through!
      const rCustUnpub = await runApp(new Request("http://custom.example/about"), s.platform);
      const rCustLlmUnpub = await runApp(
        new Request(`http://custom.example${DOMAIN_LLM_PATH}`, { method: "POST", body: "{}" }),
        s.platform
      );
      const rCustPassUnpub = await runApp(new Request("http://custom.example/_erga/pass"), s.platform);
      const rCustSignOut = await runApp(new Request(`http://custom.example${DOMAIN_SIGN_OUT}`), s.platform);
      check(
        rCustUnpub.status === 404 && rCustLlmUnpub.status === 404 && rCustPassUnpub.status === 404,
        "unpublished custom domain returns 404"
      );
      check(
        rCustSignOut.status === 302 || rCustSignOut.status === 303 || rCustSignOut.status === 200,
        "DOMAIN_SIGN_OUT passes through even unpublished"
      );

      // Publish doc to custom.example -> / serves published HTML, /_erga/llm reaches domainLlmApi, /_erga/sign-in reaches domainSignIn!
      const custSite = s.platform.site("custom.example");
      await custSite.link({ doc: doc.id, bars: false, replace: true, by: "ada" });
      await custSite.publish(doc.id, "ada");
      await until(async () => (await custSite.status()).state == "published");
      const rCustLive = await runApp(new Request("http://custom.example/"), s.platform);
      const rCustLlmLive = await runApp(
        new Request(`http://custom.example${DOMAIN_LLM_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
        s.platform
      );
      const rCustPassLive = await runApp(new Request("http://custom.example/_erga/pass"), s.platform);
      const rCustBogusLive = await runApp(new Request("http://custom.example/_erga/unknown-path"), s.platform);
      check(rCustLive.status === 200 && (await rCustLive.text()).includes("Custom"), "published custom domain serves files");
      check(rCustLlmLive.status !== 404, "published custom domain routes DOMAIN_LLM_PATH to domainLlmApi");
      check(
        rCustPassLive.status === 403 && rCustBogusLive.status === 404,
        "published custom domain routes domainSignIn and 404s unknown /_erga/*"
      );
    } finally {
      await disposeServer(s);
    }
    return true;
  }

  // app-pages-origin-account-and-dispatch
  const s = server({
    assets: {
      "/erga/erga.css": "body { color: #111; }",
      "/logo.png": "PNGDATA",
      "/_erga/main-aaaa1111.js": "console.log(1);",
    },
  });
  try {
    const [ada, bob] = await Promise.all([signIn(s, "ada"), signIn(s, "bob")]);
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.signedIn("bob", "Bob", { create: true });
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
    const doc = (await s.dir.add({ id: "docpg111", owner: "ada", title: "Home", slug: "home", created: 1000 })).doc;
    await s.platform.docs.create(doc, { "index.html": "<h1>Published</h1>", "about.html": "<h1>AboutPage</h1>" }, "index.html", {
      expires: null,
    });
    await Effect.runPromise(s.dir.setPublicSharing({ login: "ada", admin: true }, true));
    await Effect.runPromise(s.dir.share({ login: "ada" }, doc.id, "*", "viewer"));
    const pageOrig = pagesOrigin(doc.owner, doc.id, new URL(ROOT), s.platform);

    // 1. loadAssets skip conditions (L177)
    const prevManifest = assetManifest();
    let manifestFetches = 0;
    const origAssets = s.platform.assets;
    const pCounting = {
      ...s.platform,
      assets: async (req: Request) => {
        if (new URL(req.url).pathname === "/manifest.json") {
          manifestFetches++;
          return new Response(JSON.stringify(MANIFEST), { status: 200, headers: { "content-type": "application/json" } });
        }
        return origAssets(req);
      },
    } as unknown as Platform;
    try {
      useAssets(null);
      await runApp(new Request(`${ROOT}/logo.png`), pCounting);
      await runApp(new Request(`${ROOT}/_erga/main-aaaa1111.js`), pCounting);
      await runApp(new Request(`${ROOT}${APP_WORKER_PATH}`), pCounting);
      await runApp(new Request(`${pageOrig}/erga-loader`), pCounting);
      await runApp(new Request(`${pageOrig}${CLEAR_PATH}`), pCounting);
      check(manifestFetches === 0, "loadAssets skipped on assets, worker, and non-shared pages origin");
      await runApp(new Request(`${pageOrig}/erga/text.js`), pCounting);
      check(manifestFetches === 1, "loadAssets ran on pages origin shared part");
      useAssets(null);
      await runApp(new Request(`${ROOT}/api/release`), pCounting);
      check(manifestFetches === 2, "loadAssets ran on regular app route");
    } finally {
      useAssets(prevManifest);
    }

    // 2. Pages origin routes (L185, L363-L390): pagesAppOrigin & localPort matrix for CLEAR_PATH & /erga-loader
    const pProdPages = {
      ...s.platform,
      deploy: { ...s.platform.deploy, app: "erga.example" },
      pagesDomain: () => "pages.example",
    } as unknown as Platform;
    const pProdNoApp = {
      ...s.platform,
      deploy: { ...s.platform.deploy, app: null },
      pagesDomain: () => "pages.example",
    } as unknown as Platform;
    const pLocalApp = {
      ...s.platform,
      deploy: { ...s.platform.deploy, app: "localhost" },
    } as unknown as Platform;
    const checkPagesFrame = async (path: string) => {
      // Non-local with deploy.app (even http:// request forces https://deploy.app and no port)
      const rProd = await runApp(new Request(`http://docpg111-ada.pages.example:8443${path}`), pProdPages);
      const cspProd = rProd.headers.get("content-security-policy") ?? "";
      check(
        rProd.status === 200 && cspProd.includes("frame-ancestors https://erga.example") && !cspProd.includes(":8443"),
        `${path} prod deploy.app forces https:// without port`
      );
      // Local with deploy.app + port -> keeps http:// and :4400
      const rLocAppPort = await runApp(new Request(`http://docpg111-ada.localhost:4400${path}`), pLocalApp);
      const cspLocAppPort = rLocAppPort.headers.get("content-security-policy") ?? "";
      check(
        rLocAppPort.status === 200 && cspLocAppPort.includes("frame-ancestors http://localhost:4400"),
        `${path} local deploy.app preserves protocol and port`
      );
      // Local with deploy.app + NO port -> no trailing colon
      const rLocAppNoPort = await runApp(new Request(`http://docpg111-ada.localhost${path}`), pLocalApp);
      const cspLocAppNoPort = rLocAppNoPort.headers.get("content-security-policy") ?? "";
      check(
        rLocAppNoPort.status === 200 &&
          cspLocAppNoPort.includes("frame-ancestors http://localhost") &&
          !cspLocAppNoPort.includes("http://localhost:"),
        `${path} local deploy.app omits colon when port absent`
      );
      // Local with deploy.app=null + port -> localPort=":4400"
      const rLocNoAppPort = await runApp(new Request(`http://docpg111-ada.localhost:4400${path}`), s.platform);
      const cspLocNoAppPort = rLocNoAppPort.headers.get("content-security-policy") ?? "";
      check(
        rLocNoAppPort.status === 200 && cspLocNoAppPort.includes("frame-ancestors http://localhost:4400 http://127.0.0.1:4400"),
        `${path} local null deploy.app embeds :4400`
      );
      // Local with deploy.app=null + NO port -> localPort=null
      const rLocNoAppNoPort = await runApp(new Request(`http://docpg111-ada.localhost${path}`), s.platform);
      const cspLocNoAppNoPort = rLocNoAppNoPort.headers.get("content-security-policy") ?? "";
      check(
        rLocNoAppNoPort.status === 200 &&
          cspLocNoAppNoPort.includes("frame-ancestors http://localhost http://127.0.0.1") &&
          !cspLocNoAppNoPort.includes("http://localhost:"),
        `${path} local null deploy.app omits port when absent`
      );
      // Non-local with deploy.app=null + port -> localPort=null (must NOT leak :8443!)
      const rProdNoAppPort = await runApp(new Request(`https://docpg111-ada.pages.example:8443${path}`), pProdNoApp);
      const cspProdNoAppPort = rProdNoAppPort.headers.get("content-security-policy") ?? "";
      check(rProdNoAppPort.status === 200 && !cspProdNoAppPort.includes(":8443"), `${path} non-local null deploy.app ignores port`);
    };
    await checkPagesFrame(CLEAR_PATH);
    await checkPagesFrame("/erga-loader");
    const rClearPost = await runApp(new Request(`${pageOrig}${CLEAR_PATH}`, { method: "POST" }), s.platform);
    check(rClearPost.status === 403, "CLEAR_PATH POST refused 403");

    const rPagesAsset = await runApp(new Request(`${pageOrig}/_erga/main-aaaa1111.js`), s.platform);
    const rPagesSharedGet = await runApp(new Request(`${pageOrig}/erga/text.js`), s.platform);
    const rPagesSharedHead = await runApp(new Request(`${pageOrig}/erga/text.js`, { method: "HEAD" }), s.platform);
    const rPagesSharedPost = await runApp(new Request(`${pageOrig}/erga/text.js`, { method: "POST" }), s.platform);
    check(
      rPagesAsset.status === 200 && rPagesSharedGet.status === 200 && rPagesSharedHead.status === 200 && rPagesSharedPost.status === 403,
      "pages origin assets & shared parts"
    );

    const rNavLoader = await runApp(new Request(`${pageOrig}/erga-loader`), s.platform);
    const rNavMode = await runApp(new Request(`${pageOrig}/`, { headers: { "Sec-Fetch-Mode": "navigate" } }), s.platform);
    const rNavIframe = await runApp(new Request(`${pageOrig}/`, { headers: { "Sec-Fetch-Dest": "iframe" } }), s.platform);
    const rNavPost = await runApp(new Request(`${pageOrig}/erga-loader`, { method: "POST" }), s.platform);
    const rPagesDeny = await runApp(new Request(`${pageOrig}/secret.json`), s.platform);
    const rPagesProdDeny = await runApp(new Request("https://docpg111-ada.pages.example/secret.json"), pProdPages);
    check(rNavLoader.status === 200 && rNavMode.status === 200 && rNavIframe.status === 200, "pages origin nav requests serve loader");
    check(rNavPost.status === 403, "POST /erga-loader refused 403");
    check(
      rPagesDeny.status === 403 &&
        (await rPagesDeny.text()) === "Forbidden: document files require Erga's viewer." &&
        rPagesDeny.headers.get("cache-control") === "no-store" &&
        rPagesDeny.headers.get("x-content-type-options") === "nosniff" &&
        rPagesDeny.headers.get("vary") === PAGES_VARY &&
        !rPagesDeny.headers.has("x-frame-options") &&
        rPagesProdDeny.status === 403 &&
        rPagesProdDeny.headers.has("strict-transport-security"),
      "pages origin direct file gets 403 with exact headers and pages security policy"
    );

    // 3. 101 WebSocket pass-through (L182) & outside(url) short-circuit (L410-L411)
    const r101 = await runAppRaw(new Request(`${ROOT}/outside-ws`), s.platform, (u) =>
      Effect.succeed(u.pathname === "/outside-ws" ? HttpServerResponse.empty({ status: 101 }) : null)
    );
    check(r101.status === 101, "101 response passes through app() unchanged");
    const rOut = await runApp(new Request(`${ROOT}/outside-ok`), s.platform, (u) =>
      Effect.succeed(u.pathname === "/outside-ok" ? HttpServerResponse.text("from-outside") : null)
    );
    check(rOut.status === 200 && (await rOut.text()) === "from-outside", "outside() response short-circuits route()");

    // 4. withAccount (gate repo -> bridgeInstall, repo error caught, oauth mode skips repo, signed-out skips account) & own/isAsset skip withLive & nonce
    let repoCalls = 0;
    let repoMode: "slug" | "throw" = "slug";
    const pGate = {
      ...s.platform,
      signIn: { ...s.platform.signIn, mode: "gate" as const },
      directory: {
        ...s.platform.directory,
        deploys: {
          ...s.platform.directory.deploys,
          repo: async () => {
            repoCalls++;
            if (repoMode === "throw") throw new Error("repo-err");
            return "github.com/example-org/erga";
          },
        },
      },
    } as unknown as Platform;
    const htmlOutside: Outside = () =>
      Effect.succeed(
        HttpServerResponse.text("<!doctype html><html><head></head><body><script>1</script></body></html>", { contentType: "text/html" })
      );
    const ownHtmlOutside: Outside = () =>
      Effect.succeed(
        HttpServerResponse.text("<!doctype html><html><head></head><body>hi</body></html>", {
          contentType: "text/html",
          headers: { [OWN_ACCOUNT]: "1" },
        })
      );
    const rAccGate = await runApp(new Request(`${ROOT}/outside-html`), asSession(pGate, ADA_SESSION), htmlOutside);
    const bodyAccGate = await rAccGate.text();
    check(
      rAccGate.status === 200 &&
        repoCalls === 1 &&
        bodyAccGate.includes("data-erga-bridge-install=") &&
        bodyAccGate.includes('nonce="') &&
        (rAccGate.headers.get("content-security-policy") ?? "").includes("nonce-"),
      "gated signed-in HTML gets account, bridgeInstall, live, and script nonce"
    );
    repoMode = "throw";
    const rAccRepoErr = await runApp(new Request(`${ROOT}/outside-html`), asSession(pGate, ADA_SESSION), htmlOutside);
    check(rAccRepoErr.status === 200 && !(await rAccRepoErr.text()).includes("data-erga-bridge-install="), "repo throw caught cleanly");
    const repoBeforeOauth = repoCalls;
    const pOauthSpy = { ...pGate, signIn: { ...pGate.signIn, mode: "oauth" as const } } as unknown as Platform;
    const rAccOauth = await runApp(new Request(`${ROOT}/outside-html`), asSession(pOauthSpy, ADA_SESSION), htmlOutside);
    check(rAccOauth.status === 200 && repoCalls === repoBeforeOauth, "non-gate mode skips deploys.repo()");
    const rAccSignedOut = await runApp(new Request(`${ROOT}/outside-html`), asSession(pGate, null), htmlOutside);
    check(
      rAccSignedOut.status === 200 && !(await rAccSignedOut.text()).includes('"login":"ada"'),
      "signed-out page has no signed-in account"
    );
    const rOwnHtml = await runApp(new Request(`${ROOT}/outside-own`), asSession(pGate, ADA_SESSION), ownHtmlOutside);
    const ownBody = await rOwnHtml.text();
    check(
      rOwnHtml.status === 200 && !ownBody.includes("live.js") && !ownBody.includes("erga-account"),
      "OWN_ACCOUNT skips account and live.js"
    );

    // Assets (/logo.png, /_erga/*): skip live & pass nonce=false to withSecurity("site", false)
    const rLogo = await runApp(new Request(`${ROOT}/logo.png`), s.platform);
    const rErgaAsset = await runApp(new Request(`${ROOT}/_erga/main-aaaa1111.js`), s.platform);
    check(
      rLogo.status === 200 &&
        rErgaAsset.status === 200 &&
        !(rLogo.headers.get("content-security-policy") ?? "").includes("nonce-") &&
        !(rErgaAsset.headers.get("content-security-policy") ?? "").includes("nonce-"),
      "assets served without script nonce"
    );

    // 5. All route() dispatch branches (L392-L437)
    const rRelGet = await runApp(new Request(`${ROOT}/api/release`), s.platform);
    const rRelHead = await runApp(new Request(`${ROOT}/api/release`, { method: "HEAD" }), s.platform);
    const rRelPost = await runApp(new Request(`${ROOT}/api/release`, { method: "POST" }), s.platform);
    check(rRelGet.status === 200 && rRelHead.status === 200 && rRelPost.status === 404, "/api/release GET/HEAD only");

    // /auth/* uses routeAt (POST /auth/sign-in still enters chooseSignIn), non-/auth/ uses routeFor (GET REFRESH -> 404, HEAD -> GET)
    const rAuthPost = await runApp(new Request(`${ROOT}/auth/sign-in`, { method: "POST" }), s.platform);
    const rRefreshGet = await runApp(new Request(`${ROOT}${REFRESH}`, { method: "GET" }), asSession(s.platform, ADA_AGENT_SESSION));
    const rBridgeHead = await runApp(new Request(`${ROOT}/bridge/latest.json`, { method: "HEAD" }), s.platform);
    const rRefreshNoAuth = await runApp(new Request(`${ROOT}${REFRESH}`, { method: "POST", headers: signedOut() }), s.platform);
    const rRefreshBrowser = await runApp(new Request(`${ROOT}${REFRESH}`, { method: "POST" }), asSession(s.platform, ADA_SESSION));
    const rRefreshAgent = await runApp(new Request(`${ROOT}${REFRESH}`, { method: "POST" }), asSession(s.platform, ADA_AGENT_SESSION));
    check(rAuthPost.status !== 404 && rRefreshGet.status === 404, "/auth/* uses routeAt while non-/auth/* enforces method via routeFor");
    check(rBridgeHead.status === 200 || rBridgeHead.status === 404, "HEAD /bridge/latest.json dispatched via HEAD->GET");
    check(
      rRefreshNoAuth.status === 401 &&
        (await rRefreshNoAuth.text()) === "Sign in first" &&
        rRefreshBrowser.status === 401 &&
        rRefreshAgent.status === 200 &&
        rRefreshAgent.headers.get(ASK) === "refresh" &&
        rRefreshAgent.headers.get("cache-control") === "no-store",
      "REFRESH enforces agent session"
    );

    // Shared parts, /admin gate BEFORE outside(), /, LIVE_FILES, /api/agent, /api/llm, /api/news, /llms.txt, /tokens, Erga published site fallback
    const rSharedGet = await runApp(new Request(`${ROOT}/erga/text.js`), s.platform);
    const rSharedHead = await runApp(new Request(`${ROOT}/erga/text.js`, { method: "HEAD" }), s.platform);
    check(rSharedGet.status === 200 && rSharedHead.status === 200, "app origin serves shared parts");

    const probeOutside: Outside = (u) => Effect.succeed(u.pathname === "/admin/probe" ? HttpServerResponse.text("outside-admin-ok") : null);
    const rAdminBobOut = await runApp(
      new Request(`${ROOT}/admin/probe`),
      asSession(s.platform, { login: "bob", name: "Bob", admin: false }),
      probeOutside
    );
    const rAdminAdaOut = await runApp(new Request(`${ROOT}/admin/probe`), asSession(s.platform, ADA_SESSION), probeOutside);
    const rAdminBob = await s.fetch("/admin", { headers: { Cookie: bob.cookie } });
    const rAdminAda = await s.fetch("/admin", { headers: { Cookie: ada.cookie } });
    check(
      rAdminBobOut.status === 404 &&
        rAdminAdaOut.status === 200 &&
        (await rAdminAdaOut.text()) === "outside-admin-ok" &&
        rAdminBob.status === 404 &&
        rAdminAda.status === 200,
      "/admin enforced by adminGate before outside()"
    );

    // `/` signed-in -> 302 /documents?q=1; `/` signed-out unpublished -> 404; `POST /` -> not redirected
    const rHomeSignedIn = await s.fetch("/?q=1", { headers: { Cookie: ada.cookie } });
    const rHomeHead = await s.fetch("/?q=2", { method: "HEAD", headers: { Cookie: ada.cookie } });
    const rHomeSignedOut = await s.fetch("/", { headers: signedOut() });
    const rHomePost = await s.fetch("/", { method: "POST", headers: { Cookie: ada.cookie, Origin: ROOT } });
    check(
      rHomeSignedIn.status === 302 && rHomeSignedIn.headers.get("location") === "/documents?q=1",
      "/ signed-in redirects to /documents"
    );
    check(rHomeHead.status === 302 && rHomeHead.headers.get("location") === "/documents?q=2", "HEAD / signed-in redirects");
    check(rHomeSignedOut.status === 404 && rHomePost.status !== 302, "/ signed-out unpublished 404 and POST not redirected");

    // Publish doc to ERGA domain -> `/` signed-out returns 200, `/about` returns 200 (not erga.named), `POST /about` skips site, `/documents` (erga.named) skips site!
    const ergaSite = s.platform.site("");
    await ergaSite.link({ doc: doc.id, bars: false, replace: true, by: "ada" });
    await ergaSite.publish(doc.id, "ada");
    await until(async () => (await ergaSite.status()).state == "published");
    const rRootPub = await s.fetch("/", { headers: signedOut() });
    const rSiteAbout = await s.fetch("/about", { headers: signedOut() });
    const rSitePost = await s.fetch("/about", { method: "POST", headers: signedOut() });
    check(rRootPub.status === 200 && (await rRootPub.text()).includes("Published"), "published ERGA root served");
    check(rSiteAbout.status === 200 && (await rSiteAbout.text()).includes("AboutPage"), "published ERGA site path served");
    check(rSitePost.status === 404, "POST skips serveSitePath");

    const rSiteMiss = await runApp(new Request(`${ROOT}/no-such-site-page-xyz`), asSession(s.platform, null));
    check(rSiteMiss.status === 404, "unmatched site path falls through cleanly without null response");

    const rLiveFile = await runApp(new Request(`${ROOT}${LIVE_FILES}missing/index.html`), asSession(s.platform, null));
    const rAgentPath = await runApp(new Request(`${ROOT}/api/agent/bridge`), asSession(s.platform, ADA_SESSION));
    const rPageLlm = await s.fetch("/api/llm", { method: "POST", headers: signedOut(), body: "{}" });
    const rNewsExact = await s.fetch("/api/news", { headers: signedOut() });
    // Every live view of an admin page is an admin's only, whatever row is asked (the Sites row names each domain's
    // document and who linked it; the Sharing switches say who set them). The route asks, so no view can forget.
    for (const view of Object.keys(ADMIN_VIEWS)) {
      const rows = `/api/news/rows?view=${view}&keys=user:ada,setting:sites,setting:public_sharing`;
      check((await s.fetch(rows, { headers: { Cookie: bob.cookie } })).status === 403, `non-admin live rows of ${view} must return 403`);
      check((await s.fetch(rows, { headers: { Cookie: ada.cookie } })).status === 200, `admin can read the live rows of ${view}`);
    }
    // (A new view is an admin's unless it is one of a person's own lists, named here.)
    check(
      Object.keys(OWN_VIEWS).join() === "documents,documents-archived,documents-scratch",
      "the person's own live views are their document lists"
    );
    const rNewsSub = await s.fetch("/api/news/rows", { headers: signedOut() });
    const rLlms = await s.fetch("/llms.txt", { headers: signedOut() });
    const rApiBare = await runApp(new Request(`${ROOT}/api`), asSession(s.platform, null));
    const rTokensIn = await runApp(new Request(`${ROOT}/tokens`), asSession(s.platform, ADA_SESSION));
    check(
      rLiveFile.status === 404 && (await rLiveFile.text()) === "Not found" && rLiveFile.headers.get("cache-control") === "no-store",
      "LIVE_FILES routed to serveLiveFile"
    );
    check(rAgentPath.status !== 404 && !(await rAgentPath.text()).includes("/mcp"), "isAgentPath routed to agentApi");
    check(rPageLlm.status === 401 || rPageLlm.status === 403 || rPageLlm.status === 400, "isPageLlmPath routed");
    check(rNewsExact.status === 401 || rNewsExact.status === 400 || rNewsExact.status === 426, "/api/news routed");
    check(rNewsSub.status === 401 || rNewsSub.status === 400 || rNewsSub.status === 404, "/api/news/* routed");
    check(rLlms.status === 200 && (await rLlms.text()).includes("/mcp"), "/llms.txt routed");
    check(rApiBare.status === 404 && (await rApiBare.text()).includes("/mcp"), "/api routed to serverApi");
    check(rTokensIn.status === 404 && (await rTokensIn.text()).includes("Your tokens are in Settings"), "/tokens routed to tokensRoutes");
  } finally {
    await disposeServer(s);
  }
  return true;
}
