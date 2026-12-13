// Erga Sites Oracle 4: Published Site Serving, Custom-Domain Isolation & Edge Cache SWR.
// Owns: server/sites/serve.ts.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { Directory } from "../../../server/directory/index.ts";
import { respond, runOn, toWeb } from "../../../server/http.ts";
import { OWN_ACCOUNT } from "../../../server/pages/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { ERGA } from "../../../server/sites/domains.ts";
import { TOKEN_SLOT } from "../../../server/sites/llm-token.ts";
import { forgetSite, liveDoc, nothing, serveDomain, serveLiveFile, serveRoot, serveSitePath } from "../../../server/sites/serve.ts";
import { STALE_MAX_MS, tagOf, type LivePage } from "../../../server/sites/snapshot.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, pass, violation } from "../index.ts";
import { checkSiteServeBoundaries } from "./serve-checks.ts";

const con = <H>(name: string, build: () => H) => ({ name, bases: 1, enters: [] as readonly string[], build });

// ============================================================================
// Oracle 10: Published Site Serving, Security & Cache Invalidation (`serve.ts`)
// ============================================================================

const ServePlanSchema = Schema.Struct({
  scenario: Schema.Literals([
    "ergaRootWithBarsAndSignedInEditor",
    "customDomainNoControlsAndLlmBase",
    "doubleSlashFolderNoOpenRedirect",
    "liveFileSecurityCacheAndHead",
    "forgetSiteDuringInFlightRefreshDoesNotResurrect",
    "unsettledRefreshDoesNotBlockAndBadShapeKeep",
    "redirectsAnd404HtmlAndTakenPrecedence",
    "headAndNonHtmlAndNothing",
    "edgeCacheFreshStaleExpiredAndCorrupt",
  ]),
  bars: Schema.Boolean,
  hasAppHost: Schema.Boolean,
});
type ServePlan = Schema.Schema.Type<typeof ServePlanSchema>;

interface ServeObs {
  readonly ok: boolean;
  readonly detail: string;
}

const SAMPLE_PAGE: LivePage = {
  gen: "g1",
  docId: "abcd1234",
  address: "/ada/site",
  before: `<!doctype html><html><head><script>init(${JSON.stringify(TOKEN_SLOT)})</script><style>/*erga:band*/</style></head><body><h1>Live</h1>`,
  after: "</body></html>",
  files: ["index.html", "about.html", "blog/index.html", "style.css", "404.html", "_redirects"],
  site: {
    redirects: [
      { from: "/old", to: "/about", status: 301 },
      { from: "/docs/*", to: "/blog/:splat", status: 302 },
    ],
  },
  at: 1,
  version: 5,
};

defineOracle<ServePlan, ServePlan, null>({
  id: "sites.serve",
  owns: ["server/sites/serve.ts"],
  law: {
    id: "site-serve-security-and-cache",
    statement:
      "serveRoot/serveSitePath/serveDomain/serveLiveFile enforce Erga vs custom domain isolation, show Edit controls only to editors on Erga domain, never emit protocol-relative open redirects on //folder, never serve _redirects or path-traversal via /_home-files/, handle edge cache fresh/SWR/expired/corrupt states, never let an unsettled in-flight refresh() block later requests, and prevent stale in-flight refresh() from resurrecting a forgotten site.",
    authority: "server/sites/serve.ts",
  },
  arbitrary: Arbitrary.schema(ServePlanSchema),
  histories: {
    fixedSeeds: [0],
    runs: 28,
    constructed: [
      con("erga-root-bars-on-editor", () => ({ scenario: "ergaRootWithBarsAndSignedInEditor", bars: true, hasAppHost: true })),
      con("erga-root-bars-off", () => ({ scenario: "ergaRootWithBarsAndSignedInEditor", bars: false, hasAppHost: true })),
      con("custom-domain-with-app-host", () => ({ scenario: "customDomainNoControlsAndLlmBase", bars: true, hasAppHost: true })),
      con("custom-domain-without-app-host", () => ({ scenario: "customDomainNoControlsAndLlmBase", bars: true, hasAppHost: false })),
      con("double-slash-folder-no-open-redirect", () => ({ scenario: "doubleSlashFolderNoOpenRedirect", bars: false, hasAppHost: true })),
      con("live-file-security-cache-head", () => ({ scenario: "liveFileSecurityCacheAndHead", bars: false, hasAppHost: true })),
      con("forget-site-during-refresh-no-resurrection", () => ({
        scenario: "forgetSiteDuringInFlightRefreshDoesNotResurrect",
        bars: false,
        hasAppHost: true,
      })),
      con("unsettled-refresh-does-not-block-and-keep", () => ({
        scenario: "unsettledRefreshDoesNotBlockAndBadShapeKeep",
        bars: false,
        hasAppHost: true,
      })),
      con("redirects-404-taken", () => ({ scenario: "redirectsAnd404HtmlAndTakenPrecedence", bars: true, hasAppHost: true })),
      con("head-non-html-nothing", () => ({ scenario: "headAndNonHtmlAndNothing", bars: false, hasAppHost: true })),
      con("edge-cache-fresh-swr-expired-corrupt", () => ({
        scenario: "edgeCacheFreshStaleExpiredAndCorrupt",
        bars: false,
        hasAppHost: true,
      })),
    ],
  },
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(p, observe) {
        const sql = memory();
        const dir = new Directory(sql, { admins: ["ada"] });
        await Effect.runPromise(dir.users.add({ login: "ada", admin: true }, "bo"));
        await dir.add({ id: "abcd1234", owner: "ada", title: "Site", created: 1, expires: null, slug: "site", slugSet: true });

        const edgeCache = new Map<string, Response>();
        const bg: Promise<unknown>[] = [];
        let servedState: { page: LivePage; bars: boolean } | null = { page: SAMPLE_PAGE, bars: p.bars };
        let returnBadShape = false;
        let siteCalls = 0;
        let holdRefresh = false;
        let refreshEnteredResolve!: () => void;
        let refreshEntered = new Promise<void>((r) => {
          refreshEnteredResolve = r;
        });
        let releaseRefreshResolve!: () => void;
        let releaseRefresh = new Promise<void>((r) => {
          releaseRefreshResolve = r;
        });
        let session: Session | null = null;
        const domain = `site-${p.scenario.slice(0, 8).toLowerCase()}.example.com`;
        const rootUrl = new URL("https://app.example.com/");

        const plat = {
          secret: "serve-secret",
          sessionOf: async () => session,
          deploy: { domains: [domain], app: p.hasAppHost ? "app.example.com" : null, version: "v" },
          signIn: { mode: "oauth" },
          directory: dir,
          edge: {
            cache: {
              match: async (k: string) => edgeCache.get(k)?.clone(),
              put: async (k: string, r: Response) => {
                edgeCache.set(k, r.clone());
              },
              delete: async (k: string) => edgeCache.delete(k),
            },
            background: (pr: Promise<unknown>) => {
              bg.push(pr.catch(() => {}));
            },
            siteRecheckMs: 5000,
          },
          site: () => ({
            served: async (known?: string | null) => {
              siteCalls++;
              if (holdRefresh) {
                refreshEnteredResolve();
                await releaseRefresh;
              }
              if (returnBadShape) return { same: false, served: { invalid: true } };
              if (!servedState) return null;
              return known === tagOf(servedState) ? { same: true, tag: known } : { same: false, served: servedState };
            },
            file: async (_gen: string, path: string) => {
              if (!SAMPLE_PAGE.files.includes(path)) return null;
              const type = path.endsWith(".html") ? "text/html; charset=utf-8" : path.endsWith(".css") ? "text/css" : "text/plain";
              const content = path.endsWith(".html")
                ? `<!doctype html><html><head><script type="module" src="/erga/steps.js"></script></head><body><p>${path}</p></body></html>`
                : `raw:${path}`;
              return { bytes: new TextEncoder().encode(content), type };
            },
          }),
        } as unknown as Platform;

        await forgetSite(plat, rootUrl, ERGA);
        await forgetSite(plat, rootUrl, domain);

        let out: ServeObs = { ok: true, detail: "ok" };

        if (p.scenario === "ergaRootWithBarsAndSignedInEditor") {
          session = { login: "ada", name: "Ada", admin: true };
          const resRaw = await runOn(serveRoot, new Request("https://app.example.com/"), plat);
          const res = resRaw ? toWeb(resRaw) : null;
          const html = res ? await res.text() : "";
          const aboutRaw = await runOn(
            serveSitePath({ notFound: false, taken: async () => false }),
            new Request("https://app.example.com/about"),
            plat
          );
          const about = aboutRaw ? toWeb(aboutRaw) : null;
          const aboutHtml = about ? await about.text() : "";
          const docId = await liveDoc(plat, new URL("https://app.example.com/"));
          // On Erga domain, serveSitePath("/") must return null (serveRoot owns /)
          const rootViaSitePath = await runOn(
            serveSitePath({ notFound: false, taken: async () => false }),
            new Request("https://app.example.com/"),
            plat
          );
          const ok =
            res?.status === 200 &&
            docId === "abcd1234" &&
            rootViaSitePath === null &&
            !html.includes(JSON.stringify(TOKEN_SLOT)) &&
            html.includes("<erga-controls") === p.bars &&
            html.includes("erga-edit-button") === p.bars &&
            html.includes("padding-top") === p.bars &&
            res.headers.get("cache-control") === "private, no-cache" &&
            res.headers.get("server-timing") === 'site;desc="site"' &&
            res.headers.get(OWN_ACCOUNT) === "1" &&
            about?.status === 200 &&
            aboutHtml.includes("<erga-controls") === p.bars &&
            aboutHtml.includes("/ada/site/about?edit") === p.bars &&
            about.headers.get("cache-control") === "private, no-cache";
          out = { ok, detail: ok ? "ok" : "ergaRoot/about bars/edit mismatch" };
        } else if (p.scenario === "customDomainNoControlsAndLlmBase") {
          const res = await respond(serveDomain(domain), new Request(`https://${domain}/`), plat);
          const html = await res.text();
          const post = await respond(serveDomain(domain), new Request(`https://${domain}/`, { method: "POST" }), plat);
          const libExpected = p.hasAppHost ? 'src="https://app.example.com/erga/steps.js"' : 'src="/erga/steps.js"';
          const ok =
            res.status === 200 &&
            html.includes('"/_erga"') &&
            html.includes(libExpected) &&
            !html.includes("<erga-controls") &&
            res.headers.get("cache-control") === "no-cache" &&
            post.status === 404 &&
            (await post.text()) === "";
          out = { ok, detail: ok ? "ok" : `custom domain mismatch: hasLib=${html.includes(libExpected)}` };
        } else if (p.scenario === "doubleSlashFolderNoOpenRedirect") {
          const rCustom = await respond(serveDomain(domain), new Request(`https://${domain}//blog?q=1`), plat);
          const locCustom = rCustom.headers.get("location") ?? "";
          const rErgaRaw = await runOn(
            serveSitePath({ notFound: false, taken: async () => false }),
            new Request("https://app.example.com//blog?q=1"),
            plat
          );
          const rErga = rErgaRaw ? toWeb(rErgaRaw) : null;
          const locErga = rErga?.headers.get("location") ?? "";
          const ok =
            rCustom.status === 301 &&
            locCustom === "/blog/?q=1" &&
            !locCustom.startsWith("//") &&
            rErga?.status === 301 &&
            locErga === "/blog/?q=1" &&
            !locErga.startsWith("//");
          out = { ok, detail: ok ? "ok" : `open redirect on //blog: custom=${locCustom} erga=${locErga}` };
        } else if (p.scenario === "liveFileSecurityCacheAndHead") {
          const redir = await respond(serveLiveFile, new Request("https://app.example.com/_home-files/g1/_redirects"), plat);
          const trav = await respond(serveLiveFile, new Request("https://app.example.com/_home-files/g1/%2e%2e/style.css"), plat);
          const badPct = await respond(serveLiveFile, new Request("https://app.example.com/_home-files/g1/%ZZ"), plat);
          const miss = await respond(serveLiveFile, new Request("https://app.example.com/_home-files/g1/missing.png"), plat);
          const css1 = await respond(serveLiveFile, new Request("https://app.example.com/_home-files/g1/style.css"), plat);
          await Promise.all(bg);
          // Second fetch hits edgeCache (both GET and HEAD!)
          const css2 = await respond(serveLiveFile, new Request("https://app.example.com/_home-files/g1/style.css"), plat);
          const cssHead = await respond(
            serveLiveFile,
            new Request("https://app.example.com/_home-files/g1/style.css", { method: "HEAD" }),
            plat
          );
          const post = await respond(
            serveLiveFile,
            new Request("https://app.example.com/_home-files/g1/style.css", { method: "POST" }),
            plat
          );
          const ok =
            redir.status === 404 &&
            redir.headers.get("cache-control") === "no-store" &&
            trav.status === 404 &&
            badPct.status === 404 &&
            miss.status === 404 &&
            miss.headers.get("cache-control") === "no-store" &&
            css1.status === 200 &&
            (await css1.text()) === "raw:style.css" &&
            css1.headers.get("x-content-type-options") === "nosniff" &&
            css1.headers.get("content-security-policy") === "frame-ancestors 'self'" &&
            (css1.headers.get("cache-control") ?? "").includes("immutable") &&
            css2.status === 200 &&
            (await css2.text()) === "raw:style.css" &&
            cssHead.status === 200 &&
            (await cssHead.text()) === "" &&
            post.status === 404;
          out = { ok, detail: ok ? "ok" : `liveFile failed: redir=${redir.status} miss=${miss.status} css2=${css2.status}` };
        } else if (p.scenario === "forgetSiteDuringInFlightRefreshDoesNotResurrect") {
          const first = await respond(serveDomain(domain), new Request(`https://${domain}/about`), plat);
          if (first.status !== 200) {
            out = { ok: false, detail: "initial serve failed" };
          } else {
            (plat.edge as { siteRecheckMs: number }).siteRecheckMs = 0;
            holdRefresh = true;
            const inFlight = respond(serveDomain(domain), new Request(`https://${domain}/about`), plat);
            await refreshEntered;
            await forgetSite(plat, rootUrl, domain);
            holdRefresh = false;
            releaseRefreshResolve();
            await inFlight;
            servedState = null;
            (plat.edge as { siteRecheckMs: number }).siteRecheckMs = 5000;
            const after = await respond(serveDomain(domain), new Request(`https://${domain}/about`), plat);
            out = {
              ok: after.status === 404,
              detail: after.status === 404 ? "ok" : `stale in-flight refresh resurrected unpublished site: status=${after.status}`,
            };
          }
        } else if (p.scenario === "unsettledRefreshDoesNotBlockAndBadShapeKeep") {
          // A disconnected request whose refresh() never settles must not block a later request (celld #317)
          holdRefresh = true;
          void respond(serveDomain(domain), new Request(`https://${domain}/about`), plat);
          await refreshEntered;
          holdRefresh = false;
          const bounded2 = await new Promise<Response | "hung">((resolve) => {
            const t = setTimeout(() => resolve("hung"), 400);
            respond(serveDomain(domain), new Request(`https://${domain}/about`), plat).then(
              (r) => {
                clearTimeout(t);
                resolve(r);
              },
              () => {
                clearTimeout(t);
                resolve("hung");
              }
            );
          });
          const unblocked = bounded2 !== "hung" && bounded2.status === 200 && siteCalls === 2;
          // Now site returns invalid shape -> settle returns "keep", keeping existing memo copy!
          returnBadShape = true;
          (plat.edge as { siteRecheckMs: number }).siteRecheckMs = 0;
          const rKeep = await respond(serveDomain(domain), new Request(`https://${domain}/about`), plat);
          // Now site returns null -> clears memo & cache!
          returnBadShape = false;
          servedState = null;
          const rGone = await respond(serveDomain(domain), new Request(`https://${domain}/about`), plat);
          const ok = unblocked && rKeep.status === 200 && rGone.status === 404 && !edgeCache.has(`https://${domain}/_home-files/served`);
          out = { ok, detail: ok ? "ok" : `unblocked=${unblocked} keep=${rKeep.status} gone=${rGone.status}` };
        } else if (p.scenario === "redirectsAnd404HtmlAndTakenPrecedence") {
          const takenRes = await runOn(
            serveSitePath({ notFound: false, taken: async () => true }),
            new Request("https://app.example.com/about"),
            plat
          );
          const r1 = await respond(serveDomain(domain), new Request(`https://${domain}/old?x=1`), plat);
          const r2 = await respond(serveDomain(domain), new Request(`https://${domain}/docs/intro`), plat);
          const r404 = await respond(serveDomain(domain), new Request(`https://${domain}/nope`), plat);
          const ok =
            takenRes === null &&
            r1.status === 301 &&
            r1.headers.get("location") === "/about?x=1" &&
            r2.status === 302 &&
            r2.headers.get("location") === "/blog/intro" &&
            r404.status === 404 &&
            (await r404.text()).includes("404.html");
          out = { ok, detail: ok ? "ok" : "redirects/404/taken failed" };
        } else if (p.scenario === "headAndNonHtmlAndNothing") {
          const headRootRaw = await runOn(serveRoot, new Request("https://app.example.com/", { method: "HEAD" }), plat);
          const headRoot = headRootRaw ? toWeb(headRootRaw) : null;
          const css = await respond(serveDomain(domain), new Request(`https://${domain}/style.css`), plat);
          const headCss = await respond(serveDomain(domain), new Request(`https://${domain}/style.css`, { method: "HEAD" }), plat);
          const n = nothing();
          const ok =
            headRoot?.status === 200 &&
            (await headRoot.text()) === "" &&
            css.status === 200 &&
            (await css.text()) === "raw:style.css" &&
            headCss.status === 200 &&
            (await headCss.text()) === "" &&
            n.status === 404 &&
            n.headers.get("cache-control") === "no-store";
          const boundaryErr = !p.bars && p.hasAppHost ? await checkSiteServeBoundaries() : null;
          out = { ok: ok && !boundaryErr, detail: boundaryErr ?? (ok ? "ok" : "head/non-html/nothing failed") };
        } else {
          // edgeCacheFreshStaleExpiredAndCorrupt:
          // 1. Fresh edge cache entry (isolate memo empty) -> serves from cache with 0 site calls!
          const key = `https://${domain}/_home-files/served`;
          edgeCache.set(
            key,
            new Response(JSON.stringify({ page: SAMPLE_PAGE, bars: false }), {
              headers: { "Content-Type": "application/json", "x-checked": String(Date.now()) },
            })
          );
          const rCache = await respond(serveDomain(domain), new Request(`https://${domain}/about`), plat);
          const fromCache = rCache.status === 200 && siteCalls === 0;
          // 2. Stale-while-revalidate (age = 10s >= 5s recheckMs, < 60s STALE_MAX_MS) -> serves from cache AND triggers background refresh!
          await forgetSite(plat, rootUrl, domain);
          edgeCache.set(
            key,
            new Response(JSON.stringify({ page: SAMPLE_PAGE, bars: false }), {
              headers: { "Content-Type": "application/json", "x-checked": String(Date.now() - 10_000) },
            })
          );
          const rSwr = await respond(serveDomain(domain), new Request(`https://${domain}/about`), plat);
          await Promise.all(bg);
          const swrRefreshed = rSwr.status === 200 && siteCalls === 1;
          // 3. Too old (age >= STALE_MAX_MS) -> bypasses cache and asks site directly!
          await forgetSite(plat, rootUrl, domain);
          edgeCache.set(
            key,
            new Response(JSON.stringify({ page: SAMPLE_PAGE, bars: false }), {
              headers: { "Content-Type": "application/json", "x-checked": String(Date.now() - STALE_MAX_MS - 1000) },
            })
          );
          const rExp = await respond(serveDomain(domain), new Request(`https://${domain}/about`), plat);
          const expAsked = rExp.status === 200 && siteCalls === 2;
          // 4. Corrupt JSON in edge cache -> safely ignored and falls back to site!
          await forgetSite(plat, rootUrl, domain);
          edgeCache.set(key, new Response("{bad-json", { headers: { "x-checked": String(Date.now()) } }));
          const rBad = await respond(serveDomain(domain), new Request(`https://${domain}/about`), plat);
          const badFallback = rBad.status === 200 && siteCalls === 3;
          const ok = fromCache && swrRefreshed && expAsked && badFallback;
          out = {
            ok,
            detail: ok ? "ok" : `edge cache states failed: fromCache=${fromCache} swr=${swrRefreshed} exp=${expAsked} bad=${badFallback}`,
          };
        }

        await Promise.all(bg);
        await forgetSite(plat, rootUrl, ERGA);
        await forgetSite(plat, rootUrl, domain);
        observe("serve", out);
      },
    },
  ],
  check(_p, trace) {
    const o = trace[0]!.value as ServeObs;
    return o.ok ? pass : violation("site-serve-security-and-cache", "serve", o.detail, { actual: o, expected: { ok: true } });
  },
});
