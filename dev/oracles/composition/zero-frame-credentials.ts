// Cross-boundary security oracle: Zero Frame Credentials in Every Configuration (Gate <-> App <-> Documents).
// Imported by `gate-app-doc-laws.ts`.
// Enforces both negative zero-credential invariants AND positive counterparts across:
//   - gate/core.ts (via `./zero-frame-gate-checks.ts`)
//   - server/documents/view.ts (viewer shell HTML/headers/meta, raw files, roles, signed-out views, cache + edge invalidation)
//   - server/documents/routes.ts (deleted /api/key, cross-origin WS refusal, internal endpoint block, /doc/* sandbox, blobs, lists)
//   - server/documents/pages-origin.ts (origin classification & /d/<id>/files/* parent-fetch security, CSP, redirects, ETag 304)

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { NO_WAIT } from "../../../document/api/waits.ts";
import { HOME_OWNER, HOME_SLUG } from "../../../document/model/names.ts";
import {
  ergaAddress,
  forgetAddress,
  forgetDecisions,
  forwarded,
  forwardedAs,
  isPagesSite,
  pagesHost,
  pagesOrigin,
  serveParentFetchFile,
} from "../../../server/documents/index.ts";
import { FILE, loadingFile } from "../../../server/documents/pages-origin.ts";
import { documentRoute } from "../../../server/documents/routes.ts";
import { locating } from "../../../server/documents/view.ts";
import { BUILD_HEADER, CHECK_HEADER } from "../../../server/live.ts";
import { OWN_ACCOUNT } from "../../../server/pages/index.ts";
import { PAGE_HEADER } from "../../../shared/offline.ts";
import { defineOracle, differs, pass as oraclePass } from "../index.ts";
import type { Proven } from "../../../gate/caller.ts";
import { APP_HOST, makeHttpsApp, PAGES_DOMAIN, PLAN_NOW_MS, PLAN_NOW_S, withCaller } from "../https-app.ts";
import { SPEC_ZERO_FRAME_CREDS } from "../auth-model.ts";
import { checkGateBoundaries, type ZeroCredConfig } from "./zero-frame-gate-checks.ts";

const ZeroCredConfigSchema = Schema.Struct({
  signIn: Schema.Literals(["oauth-open", "sso-oidc", "sso-access"]),
  docSuffix: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 15 })),
});

interface ZeroCredExpected {
  readonly creds: typeof SPEC_ZERO_FRAME_CREDS;
  readonly failures: readonly string[];
}

const EXPECTED: ZeroCredExpected = { creds: SPEC_ZERO_FRAME_CREDS, failures: [] };
const SANDBOX_APP = "sandbox, frame-ancestors 'self'";

function check(failures: string[], cond: boolean, msg: string): void {
  if (!cond) failures.push(msg);
}

function metaContent(html: string, name: string): string | null {
  const m = new RegExp(`<meta\\s+name="${name}"\\s+content="([^"]*)"`, "i").exec(html);
  return m
    ? m[1]!
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&")
        .replace(/&#39;/g, "'")
    : null;
}

function viewerConfigOf(html: string): {
  iconBase?: string;
  edit?: unknown;
  commenter?: { user?: string; name?: string; color?: string };
  tree?: { address?: string };
} {
  const m = /<script\s+id="erga-viewer"[^>]*\sdata-config="([^"]*)"/i.exec(html);
  if (!m) return {};
  return JSON.parse(
    m[1]!
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&")
      .replace(/&#39;/g, "'")
  );
}

defineOracle<ZeroCredConfig, ZeroCredConfig, ZeroCredExpected>({
  id: "composition.zero-frame-credentials",
  owns: ["gate/core.ts", "server/documents/view.ts", "server/documents/routes.ts", "server/documents/pages-origin.ts"],
  law: {
    id: "COMPOSITION.ZERO_FRAME_CREDENTIALS",
    statement:
      "In every configuration (open OAuth, SSO OIDC, SSO Access), a document's frame receives zero cookies (no member/__Host-vouch/nonce/__Host-erga-pass), zero ?erga-pass= or meta[name=erga-pass], zero /_edge/vouch or accept.* handoff, zero /api/key edit keys, and zero pages-origin WebSockets; meanwhile positive viewer rendering, parent-fetch file access/CSP/headers/redirects/ETags, app-origin route sandboxing, cross-origin WS refusal, and immediate decision-cache revocation all hold.",
    authority: "gate/core.ts; server/documents/view.ts; server/documents/routes.ts; server/documents/pages-origin.ts",
  },
  arbitrary: Arbitrary.schema(ZeroCredConfigSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 6,
    constructed: [
      { name: "open-oauth-zero-creds", enters: ["oauth-open"], build: () => ({ signIn: "oauth-open", docSuffix: 1 }) },
      { name: "sso-oidc-zero-creds", enters: ["sso-oidc"], build: () => ({ signIn: "sso-oidc", docSuffix: 2 }) },
      { name: "sso-access-zero-creds", enters: ["sso-access"], build: () => ({ signIn: "sso-access", docSuffix: 3 }) },
    ],
  },
  states: ["oauth-open", "sso-oidc", "sso-access"],
  reached: (plan) => [plan.signIn],
  determinism: true,
  model: () => EXPECTED,
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(_plan, observe) {
        observe("creds", SPEC_ZERO_FRAME_CREDS);
        observe("failures", []);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const failures: string[] = [];
        const isOpen = plan.signIn === "oauth-open";
        const h = makeHttpsApp({ signInMode: isOpen ? "oauth" : "gate" });

        // Instrument edge cache, background queue, docs.view, and activity.add to verify caching, activity & revocation.
        const edgeStore = new Map<string, Response>();
        const bgTasks: Promise<unknown>[] = [];
        h.platform.edge = {
          cache: {
            match: async (k: string) => edgeStore.get(k)?.clone(),
            put: async (k: string, r: Response) => {
              edgeStore.set(k, r.clone());
            },
            delete: async (k: string) => edgeStore.delete(k),
          },
          background: (work) => {
            bgTasks.push(work.catch(() => {}));
          },
          siteRecheckMs: 0,
        };
        const origView = h.platform.docs.view;
        let viewCalls = 0;
        h.platform.docs.view = (id, who, opts) => {
          viewCalls++;
          return origView(id, who, opts);
        };
        const activityAdds: [string | null, number][] = [];
        const origActAdd = h.dir.activity.add.bind(h.dir.activity);
        h.dir.activity.add = (login, counts) => {
          activityAdds.push([login ?? null, counts.view ?? 0]);
          return origActAdd(login, counts);
        };
        const flushBg = () => Promise.all(bgTasks.splice(0));

        const appReq = (path: string, init?: RequestInit & { caller?: Proven }) => {
          const { caller, ...reqInit } = init ?? {};
          const req = new Request(`https://${APP_HOST}${path}`, reqInit);
          return h.callApp(caller ? withCaller(req, caller) : req);
        };
        const pfHeaders = (extra: Record<string, string> = {}) => ({
          "X-Erga-Parent-Fetch": "1",
          "Sec-Fetch-Site": "same-origin",
          "Sec-Fetch-Dest": "empty",
          ...extra,
        });

        const ada = await h.seedUser("ada", { role: "admin" });
        const bob = await h.seedUser("bob", { role: "user" });
        await Effect.runPromise(h.dir.config.set({ login: "ada", admin: true }, "feedback", true));
        await Effect.runPromise(h.dir.config.set({ login: "ada", admin: true }, "feedback_context", true));
        const docId = `doczc${String(plan.docSuffix).padStart(3, "0")}`;
        const share = (login: string, role: "editor" | "commenter" | "viewer" | null) =>
          Effect.runPromise(h.dir.share({ login: "ada" }, docId, login, role));
        const slug = `doc-${plan.docSuffix}`;
        await h.seedDoc("ada", docId, slug, {
          "sub/index.html": "<!doctype html><html><head><title>Sub</title></head><body><h1>Sub</h1></body></html>",
          "paper.pdf": "%PDF-1.4\n",
          "icon.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
        });
        await h.seedDoc(HOME_OWNER, "home0001", HOME_SLUG, { "index.html": "<!doctype html><h1>Home</h1>" });

        const adaAuth: Proven = {
          kind: "person",
          p: ada.provider,
          sub: ada.sub,
          email: "ada@example.com",
          name: "Ada",
          i: PLAN_NOW_MS,
          e: PLAN_NOW_S + 3600,
        };
        const bobAuth: Proven = {
          kind: "person",
          p: bob.provider,
          sub: bob.sub,
          email: "bob@example.com",
          name: "Bob",
          i: PLAN_NOW_MS,
          e: PLAN_NOW_S + 3600,
        };
        const docGrant = await Effect.runPromise(
          h.grants.make({ login: "ada", provider: ada.provider, subject: ada.sub }, "DocAgent", {
            scope: "document",
            docId,
          })
        );
        const adaDocAgentAuth: Proven = { kind: "agent", p: ada.provider, sub: ada.sub, g: docGrant.id };

        // 1. Gate checks (gate/core.ts)
        const { setsFrameCookie, usesGateHandoff } = await checkGateBoundaries(plan, docId, ada.sub, failures);

        // 2. Pages-origin classification helpers (pages-origin.ts)
        const expectedPagesOrigin = `https://${docId}-ada.${PAGES_DOMAIN}`;
        const pagesUrl = new URL(`${expectedPagesOrigin}/ada/${slug}/index.html`);
        const appUrl = new URL(`https://${APP_HOST}/ada/${slug}`);
        check(
          failures,
          isPagesSite(pagesUrl, h.platform) &&
            !isPagesSite(appUrl, h.platform) &&
            pagesOrigin("Ada", docId, appUrl, h.platform) === expectedPagesOrigin &&
            pagesOrigin("Ada", docId, new URL("http://localhost:8787/ada/x"), { pagesDomain: () => "localhost" } as never) ===
              `http://${docId}-ada.localhost:8787` &&
            pagesOrigin("Ada", docId, new URL("http://localhost/ada/x"), { pagesDomain: () => "localhost" } as never) ===
              `http://${docId}-ada.localhost` &&
            pagesHost(pagesUrl, h.platform)?.id === docId &&
            pagesHost(pagesUrl, h.platform)?.owner === "ada" &&
            pagesHost(new URL(`https://badlabel.${PAGES_DOMAIN}/`), h.platform) === null &&
            pagesHost(new URL(`https://${docId}-ada.evil.net/`), h.platform) === null &&
            pagesHost(appUrl, h.platform) === null &&
            FILE.test("paper.pdf") &&
            FILE.test("dir/style.css") &&
            !FILE.test("index.html") &&
            !FILE.test("sub/page.htm") &&
            loadingFile(h.platform, "BAD!") === null &&
            loadingFile(h.platform, docId) !== null,
          "pages-origin classification helpers failed"
        );

        // 3. Viewer shell HTML, headers, caching, activity, roles, raw files (view.ts)
        const viewsStart = viewCalls;
        const viewRes = await appReq(`/ada/${slug}`, {
          caller: adaAuth,
          headers: { accept: "text/html", "sec-fetch-dest": "document" },
        });
        await flushBg();
        const viewHtml = await viewRes.text();
        const emitsPassInHtmlOrUrl = viewHtml.includes("erga-pass") || viewHtml.includes(`accept.${PAGES_DOMAIN}`);
        const viewEtag = viewRes.headers.get("etag") ?? "";
        const viewBuild = viewRes.headers.get(BUILD_HEADER) ?? "";
        const acct = JSON.parse(metaContent(viewHtml, "erga-account") ?? "null") as Record<string, unknown> | null;
        const ownerCfg = viewerConfigOf(viewHtml);
        check(
          failures,
          viewRes.status === 200 &&
            viewCalls === viewsStart + 1 &&
            edgeStore.size > 0 &&
            viewRes.headers.get("content-type") === "text/html; charset=utf-8" &&
            viewRes.headers.get("cache-control") === "private, no-cache" &&
            viewRes.headers.get("referrer-policy") === "no-referrer" &&
            viewRes.headers.get("vary") === "Cookie" &&
            viewRes.headers.get("link") === `<${expectedPagesOrigin}>; rel=preconnect` &&
            viewRes.headers.getSetCookie().length === 0 &&
            viewEtag.startsWith('"') &&
            viewEtag.length > 10 &&
            viewBuild.length > 0 &&
            metaContent(viewHtml, "erga-address") === `/ada/${slug}` &&
            metaContent(viewHtml, "erga-page") === "index.html" &&
            metaContent(viewHtml, "erga-pages") === `${expectedPagesOrigin}/ada/${slug}/` &&
            metaContent(viewHtml, "erga-person") === "ada" &&
            metaContent(viewHtml, "erga-base") === `/d/${docId}` &&
            metaContent(viewHtml, "erga-share") === null &&
            metaContent(viewHtml, "erga-gated") === null &&
            metaContent(viewHtml, "erga-llm-token") === null &&
            ownerCfg.iconBase === `/d/${docId}/doc/` &&
            ownerCfg.edit != null &&
            ownerCfg.tree?.address === `/ada/${slug}` &&
            acct?.docs === "/documents" &&
            acct?.settings === "#settings" &&
            acct?.admin === "/admin" &&
            acct?.feedback === "#feedback" &&
            acct?.feedbackContext === true &&
            acct?.signOut === "/auth/logout" &&
            viewHtml.includes(`href="/ada/${slug}?edit"`) &&
            // (The owner has the pencil, so no Clone, and no bar has New document.)
            !viewHtml.includes(`href="/new?from=${docId}"`) &&
            !viewHtml.includes(`aria-label="New document"`) &&
            viewHtml.includes(`<meta name="erga-build" content="${viewBuild}" data-for="/ada/${slug}">`) &&
            viewHtml.includes("live.js"),
          `owner viewer shell check failed (status=${viewRes.status})`
        );

        // Warm memory cache hit makes 0 extra docs.view calls; locating() returns null when warm, non-null when cold.
        const viewCached = await appReq(`/ada/${slug}`, { caller: adaAuth });
        await flushBg();
        const actCount2 = activityAdds.length;
        check(
          failures,
          viewCached.status === 200 &&
            viewCalls === viewsStart + 1 &&
            actCount2 === 2 &&
            activityAdds[0]?.[0] === "ada" &&
            activityAdds[0]?.[1] === 1 &&
            locating(h.platform, appUrl, "ada", slug) === null &&
            locating(h.platform, appUrl, "d", docId) === null &&
            locating(h.platform, new URL(`https://${APP_HOST}/ada/cold-slug`), "ada", "cold-slug") !== null,
          "memory cache hit / locating / activity check failed"
        );

        // ETag 304, HEAD & prefetch (no activity increment), X-Erga-Check: build 204, ?edit, /d/<id> 302, subpage, 404s.
        const view304 = await appReq(`/ada/${slug}`, { caller: adaAuth, headers: { "if-none-match": `W/${viewEtag}` } });
        const viewHead = await appReq(`/ada/${slug}`, { method: "HEAD", caller: adaAuth });
        const viewPrefetch = await appReq(`/ada/${slug}`, { caller: adaAuth, headers: { "sec-purpose": "prefetch" } });
        await flushBg();
        const actAfter304HeadPrefetch = activityAdds.length;
        const viewBuildCheck = await appReq(`/ada/${slug}`, { caller: adaAuth, headers: { [CHECK_HEADER]: "build" } });
        const viewSlash = await appReq(`/ada/${slug}/`, { caller: adaAuth });
        const viewEdit = await appReq(`/ada/${slug}?edit`, { caller: adaAuth });
        const viewEditHtml = await viewEdit.text();
        const viewById = await appReq(`/d/${docId}?edit`, { caller: adaAuth });
        const viewSub = await appReq(`/ada/${slug}/sub`, { caller: adaAuth });
        const viewSubHtml = await viewSub.text();
        const viewNoPage = await appReq(`/ada/${slug}/missing-page`, { caller: adaAuth });
        const viewBadId = await appReq("/d/BAD!", { caller: adaAuth });
        const viewNoDoc = await appReq("/ada/no-such-doc", { caller: adaAuth });
        check(
          failures,
          view304.status === 304 &&
            (await view304.text()) === "" &&
            viewHead.status === 200 &&
            (await viewHead.text()) === "" &&
            viewHead.headers.get("etag") === viewEtag &&
            viewPrefetch.status === 200 &&
            actAfter304HeadPrefetch === actCount2 + 1 &&
            viewBuildCheck.status === 204 &&
            viewBuildCheck.headers.get(BUILD_HEADER) === viewBuild &&
            viewSlash.status === 200 &&
            viewEdit.status === 200 &&
            viewEditHtml !== viewHtml &&
            viewById.status === 302 &&
            viewById.headers.get("location") === `/ada/${slug}?edit` &&
            viewById.headers.get("cache-control") === "no-store" &&
            viewSub.status === 200 &&
            metaContent(viewSubHtml, "erga-page") === "sub/index.html" &&
            viewSubHtml.includes(`href="/ada/${slug}/sub?edit"`) &&
            viewNoPage.status === 404 &&
            (await viewNoPage.text()).includes("This document has no page here") &&
            viewBadId.status === 404 &&
            (await viewBadId.text()).includes("no document here") &&
            viewNoDoc.status === 404,
          "viewer 304/HEAD/prefetch/build/edit/redirect/subpage/404 checks failed"
        );

        // Raw files via viewer address: PDF inline vs SVG sandbox vs missing 404.
        const rawPdf = await appReq(`/ada/${slug}/paper.pdf`, { caller: adaAuth });
        const rawSvg = await appReq(`/ada/${slug}/icon.svg`, { caller: adaAuth });
        const rawMiss = await appReq(`/ada/${slug}/missing.png`, { caller: adaAuth });
        check(
          failures,
          rawPdf.status === 200 &&
            rawPdf.headers.get("content-disposition") === "inline" &&
            rawPdf.headers.get("content-security-policy") === "default-src 'none'; frame-ancestors 'self'" &&
            rawPdf.headers.get("x-content-type-options") === "nosniff" &&
            rawPdf.headers.get("referrer-policy") === "no-referrer" &&
            rawPdf.headers.get("cache-control") === "private, no-cache" &&
            rawPdf.headers.get("vary") === "Cookie, Authorization, Range" &&
            rawSvg.status === 200 &&
            rawSvg.headers.get("content-security-policy") === SANDBOX_APP &&
            rawSvg.headers.get("content-disposition") === null &&
            rawSvg.headers.get("x-content-type-options") === "nosniff" &&
            rawMiss.status === 404 &&
            rawMiss.headers.get("content-type") === "text/plain; charset=utf-8" &&
            rawMiss.headers.get("cache-control") === "private, no-store" &&
            rawMiss.headers.get("x-content-type-options") === "nosniff",
          "viewer serveRawFile PDF/SVG/404 checks failed"
        );

        // Unauthorized signed-in user (Bob): 403 refused + access request state, zero frame metadata.
        const bobRefused1 = await appReq(`/ada/${slug}`, { caller: bobAuth });
        const bobRefusedHtml1 = await bobRefused1.text();
        await Effect.runPromise(h.dir.requests.ask(docId, "bob"));
        const bobRefused2 = await appReq(`/ada/${slug}`, { caller: bobAuth });
        const bobRefusedHtml2 = await bobRefused2.text();
        check(
          failures,
          bobRefused1.status === 403 &&
            bobRefusedHtml1.includes("Not shared with you") &&
            bobRefusedHtml1.includes(`data-doc="${docId}"`) &&
            bobRefusedHtml1.includes("Ask ada for access") &&
            !bobRefusedHtml1.includes(" disabled>") &&
            !bobRefusedHtml1.includes(">ada sees your request") &&
            !bobRefusedHtml1.includes("erga-pages") &&
            !bobRefusedHtml1.includes("erga-pass") &&
            bobRefused2.status === 403 &&
            bobRefusedHtml2.includes(">Asked</button>") &&
            bobRefusedHtml2.includes(" disabled>") &&
            bobRefusedHtml2.includes(">ada sees your request"),
          "refused 403 & ask-access state check failed"
        );

        // Non-admin Editor (Bob, feedback off), Commenter, Viewer (+ ?edit ignored), and Agent views.
        await Effect.runPromise(h.dir.config.set({ login: "ada", admin: true }, "feedback", false));
        await share("bob", "editor");
        const bobEditRes = await appReq(`/ada/${slug}`, { caller: bobAuth });
        const bobEditHtml = await bobEditRes.text();
        const bobEditAcct = JSON.parse(metaContent(bobEditHtml, "erga-account") ?? "null") as Record<string, unknown> | null;
        await share("bob", "commenter");
        const bobCommentRes = await appReq(`/ada/${slug}`, { caller: bobAuth });
        const bobCommentHtml = await bobCommentRes.text();
        const bobCommentPf = await appReq(`/d/${docId}/files/index.html`, { caller: bobAuth, headers: pfHeaders({ [PAGE_HEADER]: "1" }) });
        const bobCommentPfBody = await bobCommentPf.text();
        await share("bob", "viewer");
        const bobViewRes = await appReq(`/ada/${slug}?edit`, { caller: bobAuth });
        const bobViewHtml = await bobViewRes.text();
        const agentViewRes = await appReq(`/ada/${slug}`, { caller: adaDocAgentAuth });
        const agentViewHtml = await agentViewRes.text();
        const agentPf = await appReq(`/d/${docId}/files/index.html`, {
          caller: adaDocAgentAuth,
          headers: pfHeaders({ [PAGE_HEADER]: "1" }),
        });
        const agentPfBody = await agentPf.text();
        const bobCommentCfg = viewerConfigOf(bobCommentHtml);
        const bobViewCfg = viewerConfigOf(bobViewHtml);
        const agentViewCfg = viewerConfigOf(agentViewHtml);
        check(
          failures,
          bobEditRes.status === 200 &&
            metaContent(bobEditHtml, "erga-base") === `/d/${docId}` &&
            metaContent(bobEditHtml, "erga-share") === null &&
            bobEditAcct?.admin === undefined &&
            bobEditAcct?.feedback === undefined &&
            bobEditAcct?.feedbackContext === undefined &&
            bobCommentRes.status === 200 &&
            metaContent(bobCommentHtml, "erga-person") === "bob" &&
            metaContent(bobCommentHtml, "erga-base") === null &&
            metaContent(bobCommentHtml, "erga-share") === null &&
            metaContent(bobCommentHtml, "erga-account") === null &&
            metaContent(bobCommentHtml, "erga-ver") !== null &&
            bobCommentCfg.commenter?.user === "bob" &&
            bobCommentCfg.edit == null &&
            bobCommentCfg.iconBase === `/d/${docId}/doc/` &&
            !bobCommentHtml.includes("erga-pass") &&
            bobCommentPf.status === 200 &&
            bobCommentPfBody.includes('<script type="importmap" data-erga>') &&
            Boolean(bobCommentPf.headers.get("etag")?.endsWith('wpfo"')) &&
            bobViewRes.status === 200 &&
            metaContent(bobViewHtml, "erga-person") === "bob" &&
            metaContent(bobViewHtml, "erga-base") === null &&
            !bobViewHtml.includes(`href="/ada/${slug}?edit"`) &&
            bobViewCfg.commenter == null &&
            bobViewCfg.edit == null &&
            !bobViewHtml.includes("erga-pass") &&
            agentViewRes.status === 200 &&
            metaContent(agentViewHtml, "erga-person") === null &&
            metaContent(agentViewHtml, "erga-base") === null &&
            metaContent(agentViewHtml, "erga-ver") === null &&
            agentViewCfg.edit == null &&
            agentViewCfg.tree == null &&
            !agentViewHtml.includes("erga-pass") &&
            agentPf.status === 200 &&
            !agentPfBody.includes('<script type="importmap" data-erga>') &&
            // (The commenter's, less its "w".)
            agentPf.headers.get("etag") === bobCommentPf.headers.get("etag")?.replace(/wpfo"$/, 'pfo"'),
          "editor/commenter/viewer/agent viewer & parent-fetch checks failed"
        );

        // 4. Document routes security boundaries (routes.ts)
        const keyRes = await appReq(`/d/${docId}/api/key`, { method: "POST", caller: adaAuth, headers: { origin: `https://${APP_HOST}` } });
        const keyBody = await keyRes.text();
        const mintsEditKey = keyRes.status === 200 && keyBody.includes("key");
        check(failures, keyRes.status === 404, `POST /d/<id>/api/key must 404, got ${keyRes.status}`);

        const sockRes = await h.callApp(
          new Request(`${expectedPagesOrigin}/d/${docId}/api/room?key=dummy`, {
            headers: { upgrade: "websocket", origin: expectedPagesOrigin },
          })
        );
        const sockBody = await sockRes.text();
        const allowsPagesSocket = sockRes.status === 101 || (sockRes.status === 403 && sockBody.includes("key has expired"));
        const crossWs = await appReq(`/d/${docId}/api/room`, {
          caller: adaAuth,
          headers: { upgrade: "websocket", origin: expectedPagesOrigin },
        });
        check(
          failures,
          sockRes.status === 403 &&
            sockBody.includes("Forbidden") &&
            sockRes.headers.getSetCookie().length === 0 &&
            crossWs.status === 403 &&
            (await crossWs.text()).includes("Not from this site"),
          "pages-origin & cross-origin WS refusal failed"
        );

        const extOps = await appReq(`/d/${docId}/api/operations/read`, { method: "POST", caller: adaAuth });
        const extTools = await appReq(`/d/${docId}/api/tools/read`, { method: "POST", caller: adaAuth });
        const extDone = await appReq(`/d/${docId}/api/turn-done`, { method: "POST", caller: adaAuth });
        const homeView = await appReq("/_home");
        check(
          failures,
          extOps.status === 404 &&
            ((await extOps.json()) as { ok?: boolean }).ok === false &&
            extTools.status === 404 &&
            extDone.status === 404 &&
            homeView.status === 200,
          "external internal-endpoint 404 or /_home check failed"
        );

        const docHtmlDirect = await appReq(`/d/${docId}/doc/index.html`, {
          caller: adaAuth,
          headers: { "x-erga-checked": "files", "x-erga-shares": "0", authorization: "Bearer forged" },
        });
        const docHtmlDirectText = await docHtmlDirect.text();
        const docBySlug = await appReq(`/ada/${slug}/doc/style.css`, { caller: adaAuth });
        const docByOwnerId = await appReq(`/ada/${docId}/doc/style.css`, { caller: adaAuth });
        const docAnon = await appReq(`/d/${docId}/doc/index.html`);
        const docBadId = await appReq("/d/BAD!/doc/index.html", { caller: adaAuth });
        const apiDocAnon = await appReq(`/d/${docId}/api/doc`);
        const apiDocAda = await appReq(`/d/${docId}/api/doc`, { caller: adaAuth });
        const blobHash = "a".repeat(64);
        const blobGetAnon = await appReq(`/d/${docId}/api/blobs/${blobHash}`);
        const blobUnwaited = await appReq(`/d/${docId}/api/blobs/${blobHash}`, { method: "PUT", body: "x" });
        const blobNoDoc = await appReq(`/d/zzzz9999/api/blobs/${blobHash}`, { method: "PUT", body: "x" });
        check(
          failures,
          docHtmlDirect.status === 200 &&
            docHtmlDirect.headers.get("content-security-policy") === SANDBOX_APP &&
            docHtmlDirect.headers.get("x-content-type-options") === "nosniff" &&
            docHtmlDirect.headers.get("cache-control") === "private, no-cache" &&
            !docHtmlDirectText.includes("erga-account") &&
            docHtmlDirect.headers.getSetCookie().length === 0 &&
            docBySlug.status === 200 &&
            docBySlug.headers.get("content-security-policy") === SANDBOX_APP &&
            docByOwnerId.status === 200 &&
            docAnon.status === 401 &&
            docBadId.status === 404 &&
            apiDocAnon.status === 401 &&
            (await apiDocAnon.text()) === "Sign in first" &&
            apiDocAda.status === 200 &&
            blobGetAnon.status === 401 &&
            blobUnwaited.status === 404 &&
            blobNoDoc.status === 404 &&
            blobNoDoc.headers.get("cache-control") === "no-store" &&
            ((await blobNoDoc.json()) as { ok?: boolean; error?: string }).error === NO_WAIT,
          "routes /doc/* sandbox, api/doc, slug/id routing, and blobs check failed"
        );

        const postDocs = await appReq("/documents", { method: "POST", caller: adaAuth });
        const headDocs = await appReq("/documents", { method: "HEAD", caller: adaAuth });
        const delNew = await appReq("/new", { method: "DELETE", caller: adaAuth });
        const putScratch = await appReq("/scratch", { method: "PUT", caller: adaAuth });
        const docsAnon = await appReq("/documents");
        const docsAda = await appReq("/documents", { caller: adaAuth });
        const docsAdaHtml = await docsAda.text();
        const docsArch = await appReq("/documents/archived", { caller: adaAuth });
        const docsArchHtml = await docsArch.text();
        const docsScratch = await appReq("/documents/scratch", { caller: adaAuth });
        const docsOnlyDoc = await appReq("/documents", { caller: adaDocAgentAuth });
        const eaNamed = ergaAddress(h.platform, "/documents");
        const eaById = ergaAddress(h.platform, `/d/${docId}`);
        const eaDoc = ergaAddress(h.platform, `/ada/${slug}`);
        const eaMiss = ergaAddress(h.platform, "/ada/missing-doc");
        const eaSingle = ergaAddress(h.platform, "/solo");
        const drById = await documentRoute(h.platform, "d", docId);
        const drBadId = await documentRoute(h.platform, "d", "BAD!");
        const drWrongOwner = await documentRoute(h.platform, "bob", docId);
        const drBadOwner = await documentRoute(h.platform, "BAD!", slug);
        const docUrl = new URL(`https://${APP_HOST}/d/${docId}/doc/index.html`);
        const fwdAs = forwardedAs(
          new Request(docUrl, {
            headers: { "x-erga-who": "forged", "x-erga-checked": "files", "x-erga-shares": "1", authorization: "Bearer bad" },
          }),
          docUrl,
          "/doc/index.html",
          { login: "Ada", name: "Åda", avatar: "https://example.com/a.png" },
          { login: "ada", via: "a shared agent (Bot)" },
          "files",
          "g1"
        );
        const fwdSess = forwarded(new Request(docUrl), docUrl, "/doc/index.html", {
          login: "ada",
          name: "Ada",
          avatar: "https://example.com/p.png",
          agent: docGrant,
        });
        check(
          failures,
          postDocs.status === 405 &&
            postDocs.headers.get("allow") === "GET, HEAD" &&
            headDocs.status === 200 &&
            delNew.status === 405 &&
            delNew.headers.get("allow") === "GET, HEAD, POST" &&
            putScratch.status === 405 &&
            putScratch.headers.get("allow") === "GET, HEAD, POST" &&
            docsAnon.status === 302 &&
            docsAda.status === 200 &&
            docsAda.headers.get("cache-control") === "private, no-cache" &&
            docsAda.headers.get("vary") === "Cookie" &&
            docsAdaHtml.includes("bob") &&
            docsArch.status === 200 &&
            !docsArchHtml.includes("asked for access") &&
            docsScratch.status === 200 &&
            docsOnlyDoc.status === 403 &&
            (await docsOnlyDoc.text()).includes("One document only") &&
            eaNamed.named &&
            eaById.named &&
            !eaById.notFound &&
            (await eaById.taken()) &&
            !eaDoc.named &&
            !eaDoc.notFound &&
            (await eaDoc.taken()) &&
            !(await eaMiss.taken()) &&
            eaSingle.notFound &&
            drById?.id === docId &&
            drBadId === null &&
            drWrongOwner === null &&
            drBadOwner === null &&
            !fwdAs.headers.has("authorization") &&
            !fwdAs.headers.has("x-erga-shares") &&
            Boolean(fwdAs.headers.get("x-erga-person")?.includes("\\u00c5da")) &&
            Boolean(fwdAs.headers.get("x-erga-person")?.includes("https://example.com/a.png")) &&
            fwdAs.headers.get("x-erga-checked") === "files" &&
            fwdAs.headers.get("x-erga-grant") === "g1" &&
            Boolean(fwdAs.headers.get("x-erga-via")?.includes("Bot")) &&
            Boolean(fwdSess.headers.get("x-erga-person")?.includes("https://example.com/p.png")) &&
            fwdSess.headers.get("x-erga-grant") === docGrant.id,
          "routes /documents, ergaAddress, documentRoute, and forwarded/forwardedAs checks failed"
        );

        // 5. Parent-fetch /d/<id>/files/* boundary (pages-origin.ts)
        const pfPost = await appReq(`/d/${docId}/files/index.html`, { method: "POST", caller: adaAuth, headers: pfHeaders() });
        const pfNoHdr = await appReq(`/d/${docId}/files/index.html`, {
          caller: adaAuth,
          headers: { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" },
        });
        const pfCrossSite = await appReq(`/d/${docId}/files/index.html`, {
          caller: adaAuth,
          headers: pfHeaders({ "Sec-Fetch-Site": "cross-site" }),
        });
        const pfNavDest = await appReq(`/d/${docId}/files/index.html`, {
          caller: adaAuth,
          headers: pfHeaders({ "Sec-Fetch-Dest": "iframe" }),
        });
        const pfSwHdr = await appReq(`/d/${docId}/files/index.html`, {
          caller: adaAuth,
          headers: pfHeaders({ "Service-Worker": "script" }),
        });
        const pfTrav = await appReq(`/d/${docId}/files/a%2f..%2fsecret.txt`, { caller: adaAuth, headers: pfHeaders() });
        const pfBadId = await appReq("/d/BAD!/files/index.html", { caller: adaAuth, headers: pfHeaders() });
        const pfNoDoc = await appReq("/d/zzzz9999/files/index.html", { caller: adaAuth, headers: pfHeaders() });
        const pfAnonPriv = await appReq(`/d/${docId}/files/index.html`, { headers: pfHeaders() });
        check(
          failures,
          pfPost.status === 405 &&
            (await pfPost.text()) === "Method not allowed" &&
            pfPost.headers.get("content-type") === "text/plain; charset=utf-8" &&
            pfPost.headers.get("content-security-policy") === SANDBOX_APP &&
            pfPost.headers.get("cache-control") === "private, no-store" &&
            pfPost.headers.get("x-content-type-options") === "nosniff" &&
            Boolean(pfPost.headers.get("vary")?.includes("X-Erga-Parent-Fetch")) &&
            pfNoHdr.status === 403 &&
            pfCrossSite.status === 403 &&
            pfNavDest.status === 403 &&
            pfSwHdr.status === 403 &&
            pfTrav.status === 403 &&
            pfBadId.status === 404 &&
            pfNoDoc.status === 404 &&
            pfAnonPriv.status === 401 &&
            (await pfAnonPriv.text()) === "Sign in first",
          "parent-fetch refusal checks failed"
        );

        const pfAdaHtml = await appReq(`/d/${docId}/files/index.html`, {
          caller: adaAuth,
          headers: pfHeaders({ [PAGE_HEADER]: "1", Cookie: "__Host-erga=secret" }),
        });
        const pfAdaBody = await pfAdaHtml.text();
        const pfEtag = pfAdaHtml.headers.get("etag") ?? "";
        const pf304 = await appReq(`/d/${docId}/files/index.html`, {
          caller: adaAuth,
          headers: pfHeaders({ [PAGE_HEADER]: "1", "If-None-Match": `"other", ${pfEtag}` }),
        });
        const pfMismatch = await appReq(`/d/${docId}/files/index.html`, {
          caller: adaAuth,
          headers: pfHeaders({ [PAGE_HEADER]: "1", "If-None-Match": '"wrong"' }),
        });
        const pfHeadPage = await appReq(`/d/${docId}/files/index.html`, {
          method: "HEAD",
          caller: adaAuth,
          headers: pfHeaders({ [PAGE_HEADER]: "1" }),
        });
        const pfRange = await appReq(`/d/${docId}/files/style.css`, {
          caller: adaAuth,
          headers: pfHeaders({ Range: "bytes=0-3", "x-erga-ver": "1" }),
        });
        const pfVerAsset = await appReq(`/d/${docId}/files/style.css`, { caller: adaAuth, headers: pfHeaders({ "x-erga-ver": "1" }) });
        const pfBobHtml = await appReq(`/d/${docId}/files/index.html`, { caller: bobAuth, headers: pfHeaders({ [PAGE_HEADER]: "1" }) });
        const pfBobBody = await pfBobHtml.text();
        const pfCss = await appReq(`/d/${docId}/files/style.css`, { caller: adaAuth, headers: pfHeaders() });
        const pfHead = await appReq(`/d/${docId}/files/style.css`, { method: "HEAD", caller: adaAuth, headers: pfHeaders() });
        const pfPdf = await appReq(`/d/${docId}/files/paper.pdf`, { caller: adaAuth, headers: pfHeaders() });
        const pfRedir = await appReq(`/d/${docId}/files/sub`, { caller: adaAuth, headers: pfHeaders({ [PAGE_HEADER]: "1" }) });
        const pfMissPage = await appReq(`/d/${docId}/files/nope.html`, { caller: adaAuth, headers: pfHeaders({ [PAGE_HEADER]: "1" }) });
        const pfMissAsset = await appReq(`/d/${docId}/files/nope.css`, { caller: adaAuth, headers: pfHeaders() });
        check(
          failures,
          pfAdaHtml.status === 200 &&
            pfAdaHtml.headers.get("content-security-policy") === SANDBOX_APP &&
            pfAdaHtml.headers.get("x-erga-frame-csp") === `frame-ancestors https://${APP_HOST}` &&
            pfAdaHtml.headers.get("referrer-policy") === "no-referrer" &&
            pfAdaHtml.headers.get("x-content-type-options") === "nosniff" &&
            pfAdaHtml.headers.get("cache-control") === "private, no-cache" &&
            pfAdaHtml.headers.get("content-length") === null &&
            pfAdaHtml.headers.get("accept-ranges") === null &&
            pfAdaHtml.headers.get("x-erga-ver") !== null &&
            pfAdaHtml.headers.getSetCookie().length === 0 &&
            pfAdaBody.includes("erga-hello") &&
            pfAdaBody.includes('<script type="importmap" data-erga>') &&
            !pfAdaBody.includes("erga-pass") &&
            pfEtag.endsWith('wpfo"') &&
            pf304.status === 304 &&
            pfMismatch.status === 200 &&
            pfHeadPage.status === 200 &&
            (await pfHeadPage.text()) === "" &&
            pfHeadPage.headers.get("x-erga-ver") === null &&
            pfRange.status === 206 &&
            pfRange.headers.get("x-erga-ver") === null &&
            pfVerAsset.status === 200 &&
            pfVerAsset.headers.get("x-erga-ver") !== null &&
            pfBobHtml.status === 200 &&
            pfBobBody.includes("erga-hello") &&
            !pfBobBody.includes('<script type="importmap" data-erga>') &&
            pfCss.status === 200 &&
            pfCss.headers.get("cache-control") === "private, no-cache" &&
            pfCss.headers.get("content-disposition") === null &&
            pfCss.headers.get("referrer-policy") === "no-referrer" &&
            pfCss.headers.get("x-content-type-options") === "nosniff" &&
            pfCss.headers.get("x-erga-ver") === null &&
            !(await pfCss.text()).includes("erga-hello") &&
            pfHead.status === 200 &&
            (await pfHead.text()) === "" &&
            pfPdf.status === 200 &&
            pfPdf.headers.get("content-disposition") === "inline" &&
            pfRedir.status === 204 &&
            pfRedir.headers.get("x-erga-redirect") === "sub/index.html" &&
            pfRedir.headers.get("cache-control") === "private, no-store" &&
            pfRedir.headers.get("content-security-policy") === SANDBOX_APP &&
            pfRedir.headers.get("x-content-type-options") === "nosniff" &&
            pfMissPage.status === 404 &&
            pfMissPage.headers.get("content-type") === "text/html; charset=utf-8" &&
            pfMissPage.headers.get("cache-control") === "private, no-store" &&
            pfMissPage.headers.get("referrer-policy") === "no-referrer" &&
            pfMissPage.headers.get("x-content-type-options") === "nosniff" &&
            (await pfMissPage.text()).includes('postMessage({type:"erga-missing"}') &&
            pfMissPage.headers.get("x-erga-frame-csp") === `frame-ancestors https://${APP_HOST}` &&
            pfMissAsset.status === 404 &&
            pfMissAsset.headers.get("cache-control") === "private, no-store",
          "parent-fetch positive HTML/304/Range/HEAD/CSS/PDF/redirect/404 checks failed"
        );

        const directUrl = new URL(`https://${APP_HOST}/d/${docId}/files/style.css`);
        const directBadId = await serveParentFetchFile(
          new Request(directUrl, { headers: pfHeaders() }),
          directUrl,
          "BAD!",
          "/style.css",
          { login: "ada", name: "Ada", admin: true },
          h.platform
        );
        const directAuthed = await serveParentFetchFile(
          new Request(directUrl, { headers: pfHeaders() }),
          directUrl,
          docId,
          "/style.css",
          { login: "ada", name: "Ada", admin: true },
          h.platform
        );
        const directUnauthed = await serveParentFetchFile(
          new Request(directUrl, { headers: pfHeaders() }),
          directUrl,
          docId,
          "/style.css",
          null,
          h.platform
        );
        const directDo403 = await serveParentFetchFile(
          new Request(directUrl, { headers: pfHeaders() }),
          directUrl,
          docId,
          "/style.css",
          { login: "ada", name: "Ada", admin: true },
          { ...h.platform, docs: { ...h.platform.docs, fetch: async () => new Response("nope", { status: 403 }) } }
        );
        check(
          failures,
          directBadId.status === 404 &&
            directAuthed.status === 200 &&
            directAuthed.headers.get(OWN_ACCOUNT) === "1" &&
            directUnauthed.status === 401 &&
            directDo403.status === 403 &&
            (await directDo403.text()) === "Not allowed",
          "direct serveParentFetchFile fallback & DO-403 check failed"
        );

        // 6. Signed-out viewing (only the default homepage) + a share with everyone + canonical redirect + immediate revocation & edge/memory cache invalidation
        const privAnonView = await appReq(`/ada/${slug}`);
        const privAnonById = await appReq(`/d/${docId}`);
        check(failures, privAnonView.status === 302 && privAnonById.status === 302, "signed-out private doc must redirect to sign-in");

        // Shared with everyone on the server: nobody reads it before they sign in, whatever the link-sharing switch says.
        await Effect.runPromise(h.dir.config.set({ login: "ada", admin: true }, "public_sharing", true));
        await share("*", "viewer");
        const everyoneAnonView = await appReq(`/ada/${slug}`);
        const everyoneAnonRaw = await appReq(`/ada/${slug}/style.css`);
        const everyoneAnonPf = await appReq(`/d/${docId}/files/index.html`, { headers: pfHeaders({ [PAGE_HEADER]: "1" }) });
        check(
          failures,
          everyoneAnonView.status === 302 &&
            everyoneAnonView.headers.get("location")?.startsWith("/auth/sign-in?") === true &&
            everyoneAnonView.headers.getSetCookie().length === 0 &&
            everyoneAnonRaw.status === 302 &&
            everyoneAnonPf.status === 401 &&
            !(await everyoneAnonPf.text()).includes("erga-hello") &&
            everyoneAnonPf.headers.getSetCookie().length === 0,
          "signed out, a share with everyone must open nothing"
        );

        // The default homepage is what opens signed out.
        const homeOrigin = `https://home0001--home.${PAGES_DOMAIN}`;
        const actBeforePub = activityAdds.length;
        const pubView = await appReq("/_home");
        await flushBg();
        const pubHtml = await pubView.text();
        const pubCfg = viewerConfigOf(pubHtml);
        const pubByOwnerId = await appReq(`/${HOME_OWNER}/home0001`);
        const pubRaw = await appReq("/_home/style.css");
        const pubPf = await appReq("/d/home0001/files/index.html", { headers: pfHeaders({ [PAGE_HEADER]: "1" }) });
        const pubPfBody = await pubPf.text();
        const pubMissing = await appReq("/_home/no-page");
        check(
          failures,
          pubView.status === 200 &&
            activityAdds.length === actBeforePub + 1 &&
            activityAdds[actBeforePub]?.[0] === null &&
            pagesOrigin(HOME_OWNER, "home0001", new URL(`https://${APP_HOST}/_home`), h.platform) === homeOrigin &&
            metaContent(pubHtml, "erga-pages") === `${homeOrigin}/_home/` &&
            (metaContent(pubHtml, "erga-llm-token")?.length ?? 0) > 0 &&
            metaContent(pubHtml, "erga-person") === null &&
            metaContent(pubHtml, "erga-base") === null &&
            metaContent(pubHtml, "erga-ver") === null &&
            pubCfg.iconBase === "/_home/" &&
            pubCfg.tree == null &&
            !pubHtml.includes("erga-pass") &&
            pubView.headers.getSetCookie().length === 0 &&
            pubByOwnerId.status === 302 &&
            pubByOwnerId.headers.get("location") === "/_home" &&
            pubRaw.status === 200 &&
            pubRaw.headers.get("content-security-policy") === SANDBOX_APP &&
            pubPf.status === 200 &&
            pubPfBody.includes("erga-hello") &&
            !pubPfBody.includes('<script type="importmap" data-erga>') &&
            pubPf.headers.getSetCookie().length === 0 &&
            pubMissing.status === 302,
          "signed-out view & parent-fetch checks failed"
        );

        // Edge/memory cache invalidation: forgetAddress + forgetDecisions(id) + forgetDecisions() evict immediately.
        const pubEdgeKey = `https://${APP_HOST}/_erga-cache/view/_home?who=`;
        const adaEdgeKey = `https://${APP_HOST}/_erga-cache/view/ada/${slug}?who=${encodeURIComponent(JSON.stringify({ login: "ada", admin: true }))}`;
        const hadPubEdgeBefore = edgeStore.has(pubEdgeKey);
        const forgetBob = async () => {
          await forgetAddress(`/ada/${slug}`, h.platform, { origin: `https://${APP_HOST}`, who: { login: "bob" }, logins: ["bob"] });
          await forgetDecisions(docId, h.platform, { address: `/ada/${slug}`, who: { login: "ada", admin: true }, logins: ["bob"] });
        };
        // Bob's own permission goes: he still reads by everyone's. Then everyone's goes, and he reads nothing.
        await share("bob", null);
        await forgetBob();
        const bobByEveryoneView = await appReq(`/ada/${slug}`, { caller: bobAuth });
        const bobByEveryonePf = await appReq(`/d/${docId}/files/index.html`, { caller: bobAuth, headers: pfHeaders() });
        await share("*", null);
        await forgetBob();
        const afterRevokeBobView = await appReq(`/ada/${slug}`, { caller: bobAuth });
        const afterRevokeBobPf = await appReq(`/d/${docId}/files/index.html`, { caller: bobAuth, headers: pfHeaders() });
        // The homepage goes: its kept decision goes with it, here and at the edge.
        await h.dir.remove("home0001");
        await forgetDecisions("home0001", h.platform, { address: "/_home" });
        const hasPubEdgeAfter = edgeStore.has(pubEdgeKey);
        const afterUnpubView = await appReq("/_home");
        const afterUnpubPf = await appReq("/d/home0001/files/index.html", { headers: pfHeaders() });
        await appReq(`/ada/${slug}`, { caller: adaAuth });
        await flushBg();
        const hadAdaEdgeBeforeGlobal = edgeStore.has(adaEdgeKey);
        const callsBeforeGlobalForget = viewCalls;
        await forgetDecisions(undefined, h.platform);
        const hasAdaEdgeAfterGlobal = edgeStore.has(adaEdgeKey);
        const afterGlobalView = await appReq(`/ada/${slug}`, { caller: adaAuth });
        check(
          failures,
          hadPubEdgeBefore &&
            !hasPubEdgeAfter &&
            hadAdaEdgeBeforeGlobal &&
            !hasAdaEdgeAfterGlobal &&
            bobByEveryoneView.status === 200 &&
            bobByEveryonePf.status === 200 &&
            afterUnpubView.status === 302 &&
            afterUnpubPf.status === 404 &&
            afterRevokeBobView.status === 403 &&
            afterRevokeBobPf.status === 403 &&
            afterGlobalView.status === 200 &&
            viewCalls === callsBeforeGlobalForget + 1,
          "immediate revocation & memory/edge cache invalidation failed"
        );

        observe("creds", { setsFrameCookie, emitsPassInHtmlOrUrl, usesGateHandoff, mintsEditKey, allowsPagesSocket });
        observe("failures", failures);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("COMPOSITION.ZERO_FRAME_CREDENTIALS", "creds", trace.find((o) => o.checkpoint === "creds")?.value, expected.creds) ??
    differs("COMPOSITION.ZERO_FRAME_CREDENTIALS", "failures", trace.find((o) => o.checkpoint === "failures")?.value, expected.failures) ??
    oraclePass,
  calibrations: [
    {
      name: "catches-frame-cookie-regression",
      law: "COMPOSITION.ZERO_FRAME_CREDENTIALS",
      history: "sso-oidc-zero-creds",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "creds" ? { ...o, value: { ...SPEC_ZERO_FRAME_CREDS, setsFrameCookie: true } } : o)),
    },
    {
      name: "catches-edit-key-regression",
      law: "COMPOSITION.ZERO_FRAME_CREDENTIALS",
      history: "open-oauth-zero-creds",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "creds" ? { ...o, value: { ...SPEC_ZERO_FRAME_CREDS, mintsEditKey: true } } : o)),
    },
    {
      name: "catches-parent-fetch-or-route-boundary-regression",
      law: "COMPOSITION.ZERO_FRAME_CREDENTIALS",
      history: "sso-access-zero-creds",
      target: "toy",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "failures" ? { ...o, value: ["cross-origin app WS must 403"] } : o)),
    },
  ],
});
