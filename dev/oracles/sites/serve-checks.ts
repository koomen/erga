// Deep boundary checks for server/sites/serve.ts (imported by serve-laws.ts):
//   - cacheKey (ERGA vs custom domain hostname)
//   - refresh (known tag sent on recheck, forgetSite in-flight returns 200 without resurrecting, !copy deletes cache vs copy puts exact JSON headers)
//   - cached (invalid served shape rejected, missing hit -> null)
//   - live (Server-Timing site -> memory -> cache -> memory, 0 cache/site calls on memory hit, liveDoc null when empty)
//   - controlsOf (signed-out, agent, non-editor viewer, editor root vs subpage, missing doc, gate mode with & without repo vs oauth)
//   - rootPage (unpublished null, bars withBand before <erga-controls, exact headers, controlsOf throw recovery)
//   - liveFile ('.', '..', empty segment, Not found body, cache hit 0 site.file calls, HEAD via runOn+toWeb on hit & miss & null cache)
//   - siteAnswer & siteFile (redirect precedence over file, redirect/slash Cache-Control:no-cache, notFound:false ignores 404.html, missing file null, HEAD via runOn+toWeb on HTML/custom/Erga/CSS, nosniff & OWN_ACCOUNT)

import * as Effect from "effect/Effect";
import { Directory } from "../../../server/directory/index.ts";
import { runOn, toWeb } from "../../../server/http.ts";
import { OWN_ACCOUNT } from "../../../server/pages/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { ERGA } from "../../../server/sites/domains.ts";
import { TOKEN_SLOT } from "../../../server/sites/llm-token.ts";
import { forgetSite, liveDoc, serveDomain, serveLiveFile, serveRoot, serveSitePath } from "../../../server/sites/serve.ts";
import { tagOf, type LivePage } from "../../../server/sites/snapshot.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";

function assert(failures: string[], cond: unknown, label: string): void {
  if (!cond) failures.push(label);
}

const PAGE: LivePage = {
  gen: "g9",
  docId: "sv000001",
  address: "/ada/site",
  before: `<!doctype html><html><head><script>init(${JSON.stringify(TOKEN_SLOT)})</script><style>/*erga:band*/</style></head><body><h1>Hi</h1>`,
  after: "</body></html>",
  files: ["index.html", "about.html", "sub/page.html", "blog/index.html", "style.css", "404.html", "_redirects"],
  site: {
    redirects: [
      { from: "/about", to: "/sub/page", status: 301 },
      { from: "/go", to: "/blog/", status: 302 },
    ],
  },
  at: 1,
  version: 2,
};

export async function checkSiteServeBoundaries(): Promise<string | null> {
  const failures: string[] = [];
  const sql = memory();
  const dir = new Directory(sql, { admins: ["ada"], defaults: { feedback: true } });
  await Effect.runPromise(dir.users.add({ login: "ada", admin: true }, "viewer1", { role: "user" }));
  await dir.add({ id: "sv000001", owner: "ada", title: "Site", created: 1, expires: null, slug: "site", slugSet: true });

  const edge = new Map<string, Response>();
  let matchCalls = 0;
  let putCalls: { key: string; ct: string | null; cc: string | null; checked: string | null }[] = [];
  let deleteCalls: string[] = [];
  let useEdgeCache = true;
  const bg: Promise<unknown>[] = [];
  let servedState: { page: LivePage; bars: boolean } | null = { page: PAGE, bars: true };
  const knownTags: (string | null | undefined)[] = [];
  let fileCalls = 0;
  let dropFile: string | null = null;
  let session: Session | null = null;
  let throwSession = false;
  let signInMode: "oauth" | "gate" = "oauth";
  let repoCalls = 0;
  let repoValue: string | null = "github.com/erga-org/erga";
  let holdRefresh = false;
  let enteredResolve!: () => void;
  let entered = new Promise<void>((r) => {
    enteredResolve = r;
  });
  let releaseResolve!: () => void;
  let release = new Promise<void>((r) => {
    releaseResolve = r;
  });

  dir.deploys.repo = async () => {
    repoCalls++;
    return repoValue;
  };

  const domain = "custom-chk.example.com";
  const rootUrl = new URL("https://app.example.com/");

  const plat = {
    secret: "serve-boundary-secret",
    sessionOf: async () => {
      if (throwSession) throw new Error("session-boom");
      return session;
    },
    deploy: { domains: [domain], app: "app.example.com", version: "v" },
    get signIn() {
      return { mode: signInMode };
    },
    directory: dir,
    edge: {
      get cache() {
        return useEdgeCache
          ? {
              match: async (k: string) => {
                matchCalls++;
                return edge.get(k)?.clone();
              },
              put: async (k: string, r: Response) => {
                putCalls.push({
                  key: k,
                  ct: r.headers.get("content-type"),
                  cc: r.headers.get("cache-control"),
                  checked: r.headers.get("x-checked"),
                });
                edge.set(k, r.clone());
              },
              delete: async (k: string) => {
                deleteCalls.push(k);
                return edge.delete(k);
              },
            }
          : null;
      },
      background: (pr: Promise<unknown>) => {
        bg.push(pr.catch(() => {}));
      },
      siteRecheckMs: 5000,
    },
    site: () => ({
      served: async (known?: string | null) => {
        knownTags.push(known);
        if (holdRefresh) {
          enteredResolve();
          await release;
        }
        if (!servedState) return null;
        return known === tagOf(servedState) ? { same: true, tag: known } : { same: false, served: servedState };
      },
      file: async (_gen: string, path: string) => {
        fileCalls++;
        if (dropFile === path) return null;
        if (path.split("/").some((seg) => seg === ".." || seg === "." || seg === "")) {
          return { bytes: new TextEncoder().encode("LEAKED-TRAVERSAL"), type: "text/plain" };
        }
        if (!PAGE.files.includes(path)) return null;
        const type = path.endsWith(".html") ? "text/html; charset=utf-8" : path.endsWith(".css") ? "text/css" : "text/plain";
        const content = path.endsWith(".html") ? `<!doctype html><html><head></head><body><p>${path}</p></body></html>` : `raw:${path}`;
        return { bytes: new TextEncoder().encode(content), type };
      },
    }),
  } as unknown as Platform;

  await forgetSite(plat, rootUrl, ERGA);
  await forgetSite(plat, rootUrl, domain);

  try {
    // 1. Unpublished Erga root -> serveRoot returns null & liveDoc returns strictly null
    servedState = null;
    assert(failures, (await runOn(serveRoot, new Request("https://app.example.com/"), plat)) === null, "serveRoot unpublished -> null");
    assert(failures, (await liveDoc(plat, rootUrl)) === null, "liveDoc unpublished -> strictly null");
    servedState = { page: PAGE, bars: true };

    // 2. Cold Erga root -> cacheKey uses app.example.com, exact put headers, Server-Timing="site", exact security headers, withBand BEFORE <erga-controls
    session = { login: "ada", name: "Ada", admin: true };
    putCalls = [];
    const rSite = toWeb((await runOn(serveRoot, new Request("https://app.example.com/"), plat))!);
    const htmlSite = await rSite.text();
    const ctrlIdx = htmlSite.indexOf("<erga-controls");
    assert(
      failures,
      rSite.status === 200 &&
        rSite.headers.get("content-type") === "text/html; charset=utf-8" &&
        rSite.headers.get("cache-control") === "private, no-cache" &&
        rSite.headers.get("referrer-policy") === "no-referrer" &&
        rSite.headers.get("x-content-type-options") === "nosniff" &&
        rSite.headers.get("content-security-policy") === "frame-ancestors 'self'" &&
        rSite.headers.get("server-timing") === 'site;desc="site"' &&
        rSite.headers.get(OWN_ACCOUNT) === "1" &&
        ctrlIdx > 0 &&
        htmlSite.slice(0, ctrlIdx).includes("padding-top") &&
        htmlSite.includes('href="/ada/site?edit"') &&
        putCalls.some(
          (c) =>
            c.key === "https://app.example.com/_home-files/served" &&
            c.ct === "application/json" &&
            c.cc === "max-age=86400" &&
            Number(c.checked) > 0
        ),
      "cold Erga root headers, cacheKey, put metadata, withBand before controls"
    );

    // 3. Second warm Erga root -> Server-Timing="memory" with 0 edge.cache.match calls & 0 site.served calls!
    const servedBeforeMem = knownTags.length;
    matchCalls = 0;
    const rMem = toWeb((await runOn(serveRoot, new Request("https://app.example.com/"), plat))!);
    assert(
      failures,
      rMem.status === 200 &&
        rMem.headers.get("server-timing") === 'site;desc="memory"' &&
        matchCalls === 0 &&
        knownTags.length === servedBeforeMem,
      "warm Erga root serves from memory without cache or site calls"
    );

    // 4. Refresh passes known tagOf(servedState) to site.served(known)
    (plat.edge as { siteRecheckMs: number }).siteRecheckMs = 0;
    await runOn(serveRoot, new Request("https://app.example.com/", { method: "HEAD" }), plat);
    await Promise.all(bg.splice(0));
    assert(failures, knownTags.at(-1) === tagOf(servedState), "refresh passes known tag to site.served");
    (plat.edge as { siteRecheckMs: number }).siteRecheckMs = 5000;

    // 5. Edge cache hit after isolate memo cleared -> Server-Timing="cache", then next request -> Server-Timing="memory"!
    const savedCopy = edge.get("https://app.example.com/_home-files/served")!.clone();
    await forgetSite(plat, rootUrl, ERGA);
    edge.set("https://app.example.com/_home-files/served", savedCopy);
    const rFromCache = toWeb((await runOn(serveRoot, new Request("https://app.example.com/"), plat))!);
    const rAfterCache = toWeb((await runOn(serveRoot, new Request("https://app.example.com/"), plat))!);
    assert(
      failures,
      rFromCache.headers.get("server-timing") === 'site;desc="cache"' && rAfterCache.headers.get("server-timing") === 'site;desc="memory"',
      "edge cache hit returns desc=cache & hydrates memo for next desc=memory"
    );

    // 6. Invalid served shape in edge cache -> rejected by isServed, falls back to site!
    await forgetSite(plat, rootUrl, ERGA);
    edge.set(
      "https://app.example.com/_home-files/served",
      new Response(JSON.stringify({ bogus: 1 }), { headers: { "Content-Type": "application/json", "x-checked": String(Date.now()) } })
    );
    const rBadShape = toWeb((await runOn(serveRoot, new Request("https://app.example.com/"), plat))!);
    assert(failures, rBadShape.headers.get("server-timing") === 'site;desc="site"', "cached() rejects non-Served shape");

    // 7. controlsOf permutations: signed-out, agent, non-editor viewer, subpage editor href, gate mode (with & without repo), oauth mode, controlsOf throw recovery, missing doc
    session = null;
    const htmlOut = await toWeb((await runOn(serveRoot, new Request("https://app.example.com/"), plat))!).text();
    assert(
      failures,
      !htmlOut.includes("erga-edit-button") && !htmlOut.includes('"/admin"') && !htmlOut.includes('"#feedback"'),
      "controlsOf signed-out omits edit, admin & feedback"
    );

    session = {
      login: "ada",
      name: "Ada",
      admin: true,
      agent: { id: "g1", login: "ada", label: "Bot", scope: "documents", docId: null, expires: 9e12, created: 1, lastUsed: null },
    };
    const htmlAgent = await toWeb((await runOn(serveRoot, new Request("https://app.example.com/"), plat))!).text();
    assert(
      failures,
      !htmlAgent.includes("erga-edit-button") && !htmlAgent.includes('"/admin"') && !htmlAgent.includes('"#feedback"'),
      "controlsOf agent omits edit, admin & feedback"
    );

    session = { login: "viewer1", name: "Viewer" };
    const htmlViewer = await toWeb((await runOn(serveRoot, new Request("https://app.example.com/"), plat))!).text();
    assert(failures, !htmlViewer.includes("erga-edit-button"), "controlsOf non-editor omits edit button");

    // Editor on subpage + gate mode with repo vs without repo vs oauth mode
    session = { login: "ada", name: "Ada", admin: true };
    signInMode = "oauth";
    repoCalls = 0;
    const subOauth = await toWeb(
      (await runOn(serveSitePath({ notFound: false, taken: async () => false }), new Request("https://app.example.com/sub/page"), plat))!
    ).text();
    assert(
      failures,
      repoCalls === 0 && subOauth.includes('href="/ada/site/sub/page?edit"') && !subOauth.includes("data-erga-bridge-install="),
      "controlsOf oauth subpage link & skips deploys.repo"
    );

    signInMode = "gate";
    repoValue = "github.com/erga-org/erga";
    const subGate = await toWeb(
      (await runOn(serveSitePath({ notFound: false, taken: async () => false }), new Request("https://app.example.com/sub/page"), plat))!
    ).text();
    assert(failures, repoCalls > 0 && subGate.includes("data-erga-bridge-install="), "controlsOf gate mode adds bridgeInstall");

    repoValue = null;
    const subGateNoRepo = await toWeb(
      (await runOn(serveSitePath({ notFound: false, taken: async () => false }), new Request("https://app.example.com/sub/page"), plat))!
    ).text();
    assert(failures, !subGateNoRepo.includes("data-erga-bridge-install="), "controlsOf gate mode without repo omits bridgeInstall");
    signInMode = "oauth";

    // controlsOf throwing sessionOf is caught cleanly and still streams page body
    const realLog = console.log;
    console.log = () => {};
    throwSession = true;
    const rCtrlThrow = toWeb((await runOn(serveRoot, new Request("https://app.example.com/"), plat))!);
    const htmlCtrlThrow = await rCtrlThrow.text();
    throwSession = false;
    console.log = realLog;
    assert(failures, rCtrlThrow.status === 200 && htmlCtrlThrow.includes("<h1>Hi</h1>"), "rootPage recovers when controlsOf throws");

    // Deleted doc in directory -> controlsOf sees doc=null, no crash and no edit button
    await dir.remove("sv000001");
    const htmlNoDoc = await toWeb((await runOn(serveRoot, new Request("https://app.example.com/"), plat))!).text();
    assert(failures, !htmlNoDoc.includes("erga-edit-button"), "controlsOf with deleted doc omits edit button safely");

    // 8. liveFile: ".", "..", empty segment ("a//b"), "Not found" body, cache hit 0 site.file calls, HEAD via runOn+toWeb on cache HIT, cache MISS, and cache=null!
    for (const badPath of [
      "/_home-files/g9/a/.%2fstyle.css",
      "/_home-files/g9/a/..%2fstyle.css",
      "/_home-files/g9/a//style.css",
      "/_home-files/g9/missing.png",
    ]) {
      const rBad = toWeb(await runOn(serveLiveFile, new Request(`https://app.example.com${badPath}`), plat));
      assert(failures, rBad.status === 404 && (await rBad.text()) === "Not found", `liveFile ${badPath} -> 404 Not found`);
    }
    edge.clear();
    fileCalls = 0;
    const lfMissHead = toWeb(
      await runOn(serveLiveFile, new Request("https://app.example.com/_home-files/g9/style.css", { method: "HEAD" }), plat)
    );
    await Promise.all(bg.splice(0));
    assert(failures, lfMissHead.status === 200 && (await lfMissHead.text()) === "" && fileCalls === 1, "liveFile HEAD miss empty body");
    // Second GET hits edge cache with 0 site.file calls!
    const lfHitGet = toWeb(await runOn(serveLiveFile, new Request("https://app.example.com/_home-files/g9/style.css"), plat));
    const lfHitHead = toWeb(
      await runOn(serveLiveFile, new Request("https://app.example.com/_home-files/g9/style.css", { method: "HEAD" }), plat)
    );
    assert(
      failures,
      fileCalls === 1 &&
        lfHitGet.status === 200 &&
        (await lfHitGet.text()) === "raw:style.css" &&
        lfHitHead.status === 200 &&
        (await lfHitHead.text()) === "",
      "liveFile cache hit serves GET & empty HEAD with 0 site.file calls"
    );
    // With edge.cache = null, liveFile still serves cleanly
    useEdgeCache = false;
    const lfNoCache = toWeb(await runOn(serveLiveFile, new Request("https://app.example.com/_home-files/g9/style.css"), plat));
    useEdgeCache = true;
    assert(failures, lfNoCache.status === 200 && (await lfNoCache.text()) === "raw:style.css", "liveFile works with null edge.cache");

    // 9. siteAnswer & siteFile: redirect beats existing file (/about -> 301 /sub/page) with Cache-Control:no-cache; slash redirect Cache-Control:no-cache;
    //    notFound:false ignores 404.html; missing file -> null; HEAD via runOn+toWeb on custom HTML, Erga HTML, and CSS; nosniff & OWN_ACCOUNT!
    const rRedirBeat = toWeb(await runOn(serveDomain(domain), new Request(`https://${domain}/about`), plat));
    const rSlash = toWeb(await runOn(serveDomain(domain), new Request(`https://${domain}/blog`), plat));
    assert(
      failures,
      rRedirBeat.status === 301 &&
        rRedirBeat.headers.get("location") === "/sub/page" &&
        rRedirBeat.headers.get("cache-control") === "no-cache" &&
        rSlash.status === 301 &&
        rSlash.headers.get("location") === "/blog/" &&
        rSlash.headers.get("cache-control") === "no-cache",
      "redirect precedes file & both redirects set Cache-Control: no-cache"
    );

    const rNotFoundFalse = await runOn(
      serveSitePath({ notFound: false, taken: async () => false }),
      new Request("https://app.example.com/does-not-exist"),
      plat
    );
    assert(failures, rNotFoundFalse === null, "serveSitePath(notFound:false) ignores 404.html");

    // HEAD via runOn+toWeb on custom HTML, Erga HTML, and CSS -> all return empty body "" + exact headers!
    const rHeadCustomHtml = toWeb(await runOn(serveDomain(domain), new Request(`https://${domain}/sub/page`, { method: "HEAD" }), plat));
    const rHeadErgaHtml = toWeb(
      (await runOn(
        serveSitePath({ notFound: false, taken: async () => false }),
        new Request("https://app.example.com/sub/page", { method: "HEAD" }),
        plat
      ))!
    );
    const rHeadCss = toWeb(await runOn(serveDomain(domain), new Request(`https://${domain}/style.css`, { method: "HEAD" }), plat));
    assert(
      failures,
      rHeadCustomHtml.status === 200 &&
        (await rHeadCustomHtml.text()) === "" &&
        rHeadCustomHtml.headers.get("x-content-type-options") === "nosniff" &&
        rHeadErgaHtml.status === 200 &&
        (await rHeadErgaHtml.text()) === "" &&
        rHeadErgaHtml.headers.get(OWN_ACCOUNT) === "1" &&
        rHeadCss.status === 200 &&
        (await rHeadCss.text()) === "",
      "HEAD on custom HTML, Erga HTML & CSS returns empty body + headers"
    );

    // Lost file in site.file -> siteAnswer returns null -> serveDomain returns 404 nothing()
    dropFile = "sub/page.html";
    const rLost = toWeb(await runOn(serveDomain(domain), new Request(`https://${domain}/sub/page`), plat));
    dropFile = null;
    assert(failures, rLost.status === 404 && rLost.headers.get("cache-control") === "no-store", "lost site.file -> 404 nothing");

    // 10. forgetSite during in-flight refresh: in-flight request STILL returns 200 (not 404/undefined), next request after unpublish returns 404 & deletes cache!
    await forgetSite(plat, rootUrl, domain);
    await runOn(serveDomain(domain), new Request(`https://${domain}/sub/page`), plat); // warm memo
    (plat.edge as { siteRecheckMs: number }).siteRecheckMs = 0;
    holdRefresh = true;
    entered = new Promise<void>((r) => {
      enteredResolve = r;
    });
    release = new Promise<void>((r) => {
      releaseResolve = r;
    });
    // Force cache miss by clearing memo via forgetSite first, then start in-flight refresh on cold domain!
    await forgetSite(plat, rootUrl, domain);
    const inFlightP = runOn(serveDomain(domain), new Request(`https://${domain}/sub/page`), plat).finally(() => enteredResolve());
    await entered;
    await forgetSite(plat, rootUrl, domain);
    holdRefresh = false;
    releaseResolve();
    const rInFlight = toWeb(await inFlightP);
    servedState = null;
    deleteCalls = [];
    const rAfterUnpub = toWeb(await runOn(serveDomain(domain), new Request(`https://${domain}/sub/page`), plat));
    assert(
      failures,
      rInFlight.status === 200 && rAfterUnpub.status === 404 && deleteCalls.includes(`https://${domain}/_home-files/served`),
      "in-flight refresh during forgetSite returns 200 without resurrecting & unpublish deletes cache"
    );
  } finally {
    await Promise.all(bg);
    await forgetSite(plat, rootUrl, ERGA);
    await forgetSite(plat, rootUrl, domain);
  }

  return failures.length ? failures.join("; ") : null;
}
