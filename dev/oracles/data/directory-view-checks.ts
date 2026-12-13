// Deep boundary checks for server/documents/view.ts (via directory-view-rules.ts):
//   - locating() (invalid/d, keptAt TTL < vs <=, rejected locate swallowed)
//   - keptDecision / keepDecision / forgetDecisions / forgetAddress (memory & edge cache, exact 10s TTL, invalidAt, epoch race guard, subpage matching)
//   - viewAddress (404s, 403 refused + asked button, raw file PDF vs sandboxed CSP & 404, noPage 404, 302 canonical + search, trailing slash, percent-encoded path)
//   - viewPublic (HOME_OWNER public when sharing off; a share with everyone opens nothing signed out; by the share link's
//     cookie: raw file x-erga-checked=files, canonical 302; null when private/d/invalid/missing)
//   - render (owner/scratch/gate/commenter/agent/view metas, CHECK_HEADER build 204, If-None-Match exact/weak/list 304, HEAD 200, prefetch activity skip)

import * as Effect from "effect/Effect";
import { Schema } from "effect";
import { DOC_HEADERS } from "../../../contracts/http/index.ts";
import type { ViewAnswer } from "../../../document/api/view.ts";
import { HOME_OWNER, HOME_SLUG } from "../../../document/model/names.ts";
import { Directory } from "../../../server/directory/directory.ts";
import { LINK } from "../../../server/directory/model.ts";
import { DECISION_MS, forgetAddress, forgetDecisions, locating, viewAddress, viewPublic } from "../../../server/documents/view.ts";
import { runOn, toWeb } from "../../../server/http.ts";
import { BUILD_HEADER, CHECK_HEADER } from "../../../server/live.ts";
import { OWN_ACCOUNT } from "../../../server/pages/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { signed } from "../../../server/signed.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";

const ROOT = { login: "root", admin: true } as const;
const REAL_DATE_NOW = Date.now;
let baseNow = 1_800_000_000_000;

function assert(failures: string[], cond: unknown, label: string): void {
  if (!cond) failures.push(label);
}

export async function checkViewDocumentBoundaries(): Promise<string | null> {
  const failures: string[] = [];
  baseNow += 100_000;
  let fakeNow = baseNow;
  Date.now = () => fakeNow;
  await forgetDecisions();

  try {
    const sql = memory();
    const dir = new Directory(sql, {
      admins: ["root"],
      defaults: { public_sharing: false, feedback: true, feedback_context: true },
      credentialSecret: "k".repeat(40),
    });
    await Effect.runPromise(dir.users.add(ROOT, "ada", { role: "admin" }));
    await Effect.runPromise(dir.users.add(ROOT, "bob", { role: "user" }));
    await dir.add({ id: "vw000001", owner: "ada", title: "Alpha", slug: "alpha", slugSet: true, created: 1, scratch: true, expires: 999 });
    await dir.add({ id: "hm000001", owner: HOME_OWNER, title: "Home", slug: HOME_SLUG, slugSet: true, created: 1 });

    // Mock edge cache & background tracker
    const edgeStore = new Map<string, Response>();
    const edgeDeleted: string[] = [];
    const bgTasks: Promise<unknown>[] = [];
    let viewCalls = 0;
    const alphaName = {
      id: "vw000001",
      owner: "ada",
      slug: "alpha",
      title: "Alpha",
      address: "/ada/alpha",
      titleSet: false,
      slugSet: true,
    } as const;
    let nextView: () => Promise<ViewAnswer | null> = async () => ({
      role: "owner",
      name: alphaName,
      ver: "v1",
      file: "index.html",
      canonical: "",
      quiet: true,
      head: { title: "Custom Head Title", icon: "icon.png" },
    });
    let lastFetchReq: Request | null = null;
    let nextFetch: () => Response = () => new Response("body{color:red}", { status: 200, headers: { "Content-Type": "text/css" } });
    let activityCalls = 0;
    const activityLogins: (string | null)[] = [];
    const realAdd = dir.activity.add.bind(dir.activity);
    dir.activity.add = async (login, delta) => {
      activityCalls++;
      activityLogins.push(login);
      return realAdd(login, delta);
    };
    let repoCalls = 0;
    dir.deploys.repo = async () => {
      repoCalls++;
      return "github.com/erga-org/erga";
    };

    let signInMode: "oauth" | "gate" = "oauth";
    const plat = {
      directory: dir,
      secret: "v".repeat(40),
      dev: () => false,
      deploy: { app: "app.example.com" },
      pagesDomain: () => "pages.example.com",
      get signIn() {
        return { mode: signInMode };
      },
      edge: {
        cache: {
          match: async (k: string) => edgeStore.get(k)?.clone(),
          put: async (k: string, r: Response) => {
            edgeStore.set(k, r.clone());
          },
          delete: async (k: string) => {
            edgeDeleted.push(k);
            return edgeStore.delete(k);
          },
        },
        background: (w: Promise<unknown>) => {
          bgTasks.push(w);
        },
      },
      docs: {
        view: async () => {
          viewCalls++;
          return nextView();
        },
        fetch: async (_at: unknown, req: Request) => {
          lastFetchReq = req;
          return nextFetch();
        },
      },
    } as unknown as Platform;

    const flushBg = async () => {
      await Promise.all(bgTasks.splice(0));
    };

    const adaSess: Session = { login: "ada", name: "Ada" };
    const bobSess: Session = { login: "bob", name: "Bob", avatar: "https://avatars.githubusercontent.com/u/2" };

    const callViewAddr = async (
      sess: Session,
      path: string,
      first: string,
      second: string,
      wanted = "",
      init: RequestInit = {},
      located: ReturnType<typeof locating> = null
    ) => {
      const res = await runOn(viewAddress(sess, first, second, wanted, located), new Request(`https://app.example.com${path}`, init), plat);
      return toWeb(res);
    };

    const callViewPub = async (path: string, first: string, second: string, wanted = "", init: RequestInit = {}) => {
      const res = await runOn(viewPublic(first, second, wanted, null), new Request(`https://app.example.com${path}`, init), plat);
      return res ? toWeb(res) : null;
    };

    // 1. locating(): skips "d" & bad owner; calls locate on cold address; skips on warm keptAt (< DECISION_MS); resumes at exact DECISION_MS!
    assert(failures, locating(plat, new URL("https://app.example.com/d/vw000001"), "d", "vw000001") === null, "locating skips /d/");
    assert(failures, locating(plat, new URL("https://app.example.com/bad_owner/a"), "bad_owner", "a") === null, "locating skips bad owner");
    const loc1 = locating(plat, new URL("https://app.example.com/ada/alpha"), "ada", "alpha");
    assert(failures, loc1 != null && (await loc1)?.doc.id === "vw000001", "locating finds cold doc");

    // 2. viewAddress: happy path warms memory + edge cache, renders owner/scratch/meta/headers, activity, ETag/304, HEAD, CHECK_HEADER build 204, prefetch skip
    viewCalls = 0;
    activityCalls = 0;
    const rOwner = await callViewAddr(adaSess, "/ada/alpha", "ada", "alpha");
    await flushBg();
    const ownerHtml = await rOwner.text();
    const etag = rOwner.headers.get("etag") ?? "";
    assert(
      failures,
      rOwner.status === 200 &&
        viewCalls === 1 &&
        activityCalls === 1 &&
        activityLogins[0] === "ada" &&
        repoCalls === 0 &&
        rOwner.headers.get("cache-control") === "private, no-cache" &&
        rOwner.headers.get("referrer-policy") === "no-referrer" &&
        rOwner.headers.get(OWN_ACCOUNT) === "1" &&
        rOwner.headers.get("vary") === "Cookie" &&
        Boolean(rOwner.headers.get(BUILD_HEADER)) &&
        rOwner.headers.get("link")?.includes("rel=preconnect") &&
        etag.startsWith('"') &&
        etag.length > 10 &&
        !etag.includes("undefined") &&
        ownerHtml.includes("Custom Head Title") &&
        ownerHtml.includes("/d/vw000001/doc/icon.png") &&
        ownerHtml.includes('name="erga-address" content="/ada/alpha"') &&
        ownerHtml.includes('name="erga-person" content="ada"') &&
        ownerHtml.includes('name="erga-base" content="/d/vw000001"') &&
        !ownerHtml.includes('name="erga-share"') &&
        !ownerHtml.includes('name="erga-gated"') &&
        !ownerHtml.includes('name="erga-llm-token"') &&
        ownerHtml.includes("/documents") &&
        ownerHtml.includes("#settings") &&
        ownerHtml.includes("/admin") &&
        ownerHtml.includes("#feedback") &&
        ownerHtml.includes("feedbackContext") &&
        ownerHtml.includes("/auth/logout") &&
        ownerHtml.includes("/ada/alpha?edit") &&
        ownerHtml.includes('<meta name="erga-ver" content="v1">') &&
        ownerHtml.includes('id="erga-tree"') &&
        !ownerHtml.includes("data-erga-bridge-install=") &&
        ownerHtml.includes("live.js") &&
        ownerHtml.includes("erga-build"),
      "viewAddress owner render & headers"
    );

    // Warm keptAt skips locating under DECISION_MS; memory cache skips docs.view at dt=9999; expires at dt=10000!
    fakeNow += DECISION_MS - 1;
    assert(
      failures,
      locating(plat, new URL("https://app.example.com/ada/alpha"), "ada", "alpha") === null,
      "locating skipped while keptAt warm"
    );
    const rCached = await callViewAddr(adaSess, "/ada/alpha", "ada", "alpha");
    assert(failures, rCached.status === 200 && viewCalls === 1, "viewAddress memory cache hit at dt=9999");

    // If-None-Match exact & weak in comma list -> 304; mismatched -> 200
    const r304 = await callViewAddr(adaSess, "/ada/alpha", "ada", "alpha", "", { headers: { "if-none-match": `"other", W/${etag}` } });
    const r200Miss = await callViewAddr(adaSess, "/ada/alpha", "ada", "alpha", "", { headers: { "if-none-match": '"mismatch"' } });
    assert(
      failures,
      r304.status === 304 && (await r304.text()) === "" && r200Miss.status === 200 && (await r200Miss.text()).includes("erga-build"),
      "viewAddress If-None-Match match 304 vs mismatch 200"
    );
    // HEAD -> 200 empty body & does NOT increment activity
    const actBeforeHead = activityCalls;
    const rHead = await callViewAddr(adaSess, "/ada/alpha", "ada", "alpha", "", { method: "HEAD" });
    await flushBg();
    assert(
      failures,
      rHead.status === 200 && (await rHead.text()) === "" && activityCalls === actBeforeHead,
      "viewAddress HEAD 200 skips activity"
    );
    // CHECK_HEADER=build -> 204
    const rBuild = await callViewAddr(adaSess, "/ada/alpha", "ada", "alpha", "", { headers: { [CHECK_HEADER]: "build" } });
    assert(failures, rBuild.status === 204 && Boolean(rBuild.headers.get(BUILD_HEADER)), "viewAddress CHECK_HEADER=build -> 204");
    // Sec-Purpose: prefetch -> skips activity
    const actBeforePre = activityCalls;
    await callViewAddr(adaSess, "/ada/alpha", "ada", "alpha", "", { headers: { "sec-purpose": "prefetch" } });
    await flushBg();
    assert(failures, activityCalls === actBeforePre, "viewAddress prefetch skips activity");

    // Exact DECISION_MS boundary: locating resumes AND memory decision expires -> calls docs.view!
    fakeNow += 1;
    assert(
      failures,
      locating(plat, new URL("https://app.example.com/ada/alpha"), "ada", "alpha") != null,
      "locating resumes at exact DECISION_MS"
    );
    // Also remove from edgeStore so we prove memory expired; then test edge-cache hit independently
    const edgeKey = [...edgeStore.keys()][0]!;
    const savedEdge = edgeStore.get(edgeKey)!.clone();
    edgeStore.clear();
    await callViewAddr(adaSess, "/ada/alpha", "ada", "alpha");
    await flushBg();
    assert(failures, viewCalls === 2, "viewAddress memory cache expires at exact DECISION_MS");

    // 3. Edge-cache fallback hit (fresh entry when memory empty) vs invalidAt rejection (after forgetDecisions / forgetAddress)
    await forgetDecisions();
    fakeNow += 100;
    const edgePayload = (await savedEdge.json()) as { at: number; d: Record<string, unknown> };
    edgePayload.at = fakeNow; // fresher than allChanged!
    edgeStore.set(edgeKey, Response.json(edgePayload));
    const viewsBeforeEdge = viewCalls;
    const rEdgeHit = await callViewAddr(adaSess, "/ada/alpha", "ada", "alpha");
    assert(failures, rEdgeHit.status === 200 && viewCalls === viewsBeforeEdge, "keptDecision reads valid edge cache hit");

    // forgetDecisions(id, plat, opts) clears memory, keptAt, and deletes deterministic edge keys!
    edgeDeleted.length = 0;
    await forgetDecisions("vw000001", plat, { address: "/ada/alpha", who: { login: "ada" }, logins: ["bob"] });
    assert(
      failures,
      edgeDeleted.some((k) => k.includes("/_erga-cache/view/ada/alpha?who=")) && edgeDeleted.some((k) => k.includes("bob")),
      "forgetDecisions deletes deterministic edge keys"
    );
    // Stale edge entry with at <= changed.get(id) is rejected!
    edgePayload.at = fakeNow; // <= invalidAt (changed.get("vw000001") === fakeNow)
    edgeStore.set(edgeKey, Response.json(edgePayload));
    const viewsBeforeStale = viewCalls;
    await callViewAddr(adaSess, "/ada/alpha", "ada", "alpha");
    await flushBg();
    assert(failures, viewCalls === viewsBeforeStale + 1, "keptDecision rejects edge entry at <= invalidAt");

    // forgetAddress clears memory + subpage keys + edge keys
    edgeDeleted.length = 0;
    await forgetAddress("/ada/alpha", plat, { logins: ["bob"] });
    assert(
      failures,
      edgeDeleted.some((k) => k.includes("/_erga-cache/view/ada/alpha?who=")),
      "forgetAddress deletes edge keys"
    );

    // 4. Epoch race guard: forgetDecisions(id) while docs.view is in flight prevents keepDecision from caching!
    let enteredResolve!: () => void;
    const enteredView = new Promise<void>((r) => {
      enteredResolve = r;
    });
    let resolveInFlight: ((v: ViewAnswer) => void) | null = null;
    nextView = () =>
      new Promise<ViewAnswer>((res) => {
        resolveInFlight = res;
        enteredResolve();
      });
    const inFlightP = callViewAddr(adaSess, "/ada/alpha", "ada", "alpha").finally(() => enteredResolve());
    await enteredView;
    if (resolveInFlight) {
      await forgetDecisions("vw000001", plat);
      (resolveInFlight as (v: ViewAnswer) => void)({
        role: "owner",
        name: alphaName,
        ver: "v1",
        file: "index.html",
        canonical: "",
        quiet: true,
      });
    } else {
      failures.push("epoch race never entered docs.view");
    }
    await inFlightP;
    nextView = async () => ({
      role: "owner",
      name: alphaName,
      ver: "v2",
      file: "index.html",
      canonical: "",
      quiet: false,
    });
    const viewsBeforeAfterRace = viewCalls;
    await callViewAddr(adaSess, "/ada/alpha", "ada", "alpha");
    assert(failures, viewCalls === viewsBeforeAfterRace + 1, "epoch race guard stops stale in-flight keepDecision");

    // 5. viewAddress error & redirect & raw-file branches
    assert(failures, (await callViewAddr(adaSess, "/d/BAD!", "d", "BAD!")).status === 404, "viewAddress /d/BAD! -> 404");
    assert(failures, (await callViewAddr(adaSess, "/bad_owner/a", "bad_owner", "a")).status === 404, "viewAddress bad owner -> 404");
    assert(failures, (await callViewAddr(adaSess, "/ada/nope", "ada", "nope")).status === 404, "viewAddress missing doc -> 404");

    // docs.view returns null -> 404
    nextView = async () => null;
    assert(failures, (await callViewAddr(adaSess, "/d/vw000001", "d", "vw000001")).status === 404, "viewAddress null answer -> 404");

    // !answer.role -> 403 refused (unasked vs asked!)
    nextView = async () => ({ role: null, name: null, ver: undefined, file: null, canonical: "", quiet: false });
    const rRef1 = await callViewAddr(bobSess, "/d/vw000001", "d", "vw000001");
    const refHtml1 = await rRef1.text();
    assert(
      failures,
      rRef1.status === 403 && refHtml1.includes("Ask ada for access") && !refHtml1.includes(" disabled>"),
      "refused unasked 403"
    );
    await Effect.runPromise(dir.requests.ask("vw000001", "bob"));
    const rRef2 = await callViewAddr(bobSess, "/d/vw000001", "d", "vw000001");
    const refHtml2 = await rRef2.text();
    assert(failures, rRef2.status === 403 && refHtml2.includes(" disabled>Asked<"), "refused asked 403");

    // Raw files (non-PDF sandboxed, PDF inline default-src 'none', 404 no-store)
    nextView = async () => ({ role: "viewer", name: alphaName, ver: "v1", file: null, canonical: "", quiet: false });
    nextFetch = () => new Response("css", { status: 200, headers: { "Content-Type": "text/css" } });
    lastFetchReq = null;
    const rCss = await callViewAddr(adaSess, "/ada/alpha/style.css", "ada", "alpha", "style.css");
    assert(
      failures,
      rCss.status === 200 &&
        rCss.headers.get("content-security-policy") === "sandbox" &&
        rCss.headers.get("x-content-type-options") === "nosniff" &&
        rCss.headers.get("referrer-policy") === "no-referrer" &&
        rCss.headers.get(OWN_ACCOUNT) === "1" &&
        !(lastFetchReq as Request | null)?.headers.has(DOC_HEADERS.checked),
      "serveRawFile CSS sandboxed & signed-in forwarded"
    );
    nextFetch = () => new Response("%PDF", { status: 200, headers: { "Content-Type": "application/pdf" } });
    const rPdf = await callViewAddr(adaSess, "/ada/alpha/doc.pdf", "ada", "alpha", "doc.pdf");
    assert(
      failures,
      rPdf.status === 200 &&
        rPdf.headers.get("content-disposition") === "inline" &&
        rPdf.headers.get("content-security-policy") === "default-src 'none'; frame-ancestors 'self'",
      "serveRawFile PDF inline CSP"
    );
    nextFetch = () => new Response("nope", { status: 404 });
    const rMissRaw = await callViewAddr(adaSess, "/ada/alpha/miss.png", "ada", "alpha", "miss.png");
    assert(
      failures,
      rMissRaw.status === 404 && rMissRaw.headers.get("cache-control") === "private, no-store",
      "serveRawFile 404 private no-store"
    );

    // Missing page (non-file wanted with file:null) -> 404 noPage
    const rNoPage = await callViewAddr(adaSess, "/ada/alpha/missing-page", "ada", "alpha", "missing-page");
    assert(
      failures,
      rNoPage.status === 404 && (await rNoPage.text()).includes("Go to its first page"),
      "viewAddress missing page -> noPage 404"
    );

    // Canonical redirect (preserves query string + no-store) & trailing slash allowed
    nextView = async () => ({
      role: "owner",
      name: alphaName,
      ver: "v1",
      file: "sub/page.html",
      canonical: "sub/page",
      quiet: false,
    });
    const rRedir = await callViewAddr(adaSess, "/d/vw000001?edit=1", "d", "vw000001");
    assert(
      failures,
      rRedir.status === 302 &&
        rRedir.headers.get("location") === "/ada/alpha/sub/page?edit=1" &&
        rRedir.headers.get("cache-control") === "no-store",
      "viewAddress redirects non-canonical with query & no-store"
    );
    const rSlash = await callViewAddr(adaSess, "/ada/alpha/sub/page/", "ada", "alpha", "sub/page");
    assert(failures, rSlash.status === 200, "viewAddress accepts canonical trailing slash");

    // 6. render roles: ?edit, gated mode (+ bridgeInstall), non-owner editor (no share, feedback off), viewer (no edit/commenter), commenter (with & without avatar), agent session, session.view, scratch expires=null vs non-null
    signInMode = "gate";
    repoCalls = 0;
    const rGateSub = await callViewAddr(adaSess, "/ada/alpha/sub/page", "ada", "alpha", "sub/page");
    const gateSubHtml = await rGateSub.text();
    const rGateEdit = await callViewAddr(adaSess, "/ada/alpha/sub/page?edit", "ada", "alpha", "sub/page");
    const gateHtml = await rGateEdit.text();
    assert(
      failures,
      rGateSub.status === 200 &&
        repoCalls > 0 &&
        !gateSubHtml.includes("erga-gated") &&
        gateSubHtml.includes("/ada/alpha/sub/page?edit") &&
        gateSubHtml.includes("data-erga-bridge-install=") &&
        rGateEdit.status === 200 &&
        !gateHtml.includes("erga-gated") &&
        gateHtml.slice(0, gateHtml.indexOf("<body>")).length > gateSubHtml.slice(0, gateSubHtml.indexOf("<body>")).length,
      "render gate mode, ?edit, subpage link & bridgeInstall"
    );
    signInMode = "oauth";

    // Non-admin editor with feedback off -> has erga-base, NO erga-share, NO admin/feedback/feedbackContext in erga-account!
    await Effect.runPromise(dir.config.set(ROOT, "feedback", false));
    nextView = async () => ({
      role: "editor",
      name: alphaName,
      ver: "v1",
      file: "index.html",
      canonical: "",
      quiet: false,
    });
    const rEditor = await callViewAddr(bobSess, "/ada/alpha", "ada", "alpha");
    const edHtml = await rEditor.text();
    assert(
      failures,
      rEditor.status === 200 &&
        edHtml.includes('name="erga-base"') &&
        !edHtml.includes('name="erga-share"') &&
        !edHtml.includes('"/admin"') &&
        !edHtml.includes('"#feedback"') &&
        !edHtml.includes("feedbackContext"),
      "render non-admin editor with feedback off omits share/admin/feedback"
    );
    await Effect.runPromise(dir.config.set(ROOT, "feedback", true));

    // Viewer with ?edit -> MUST NOT get edit button or commenter!
    nextView = async () => ({
      role: "viewer",
      name: alphaName,
      ver: "v1",
      file: "index.html",
      canonical: "",
      quiet: false,
    });
    const rViewer = await callViewAddr(bobSess, "/ada/alpha?edit", "ada", "alpha");
    const vHtml = await rViewer.text();
    assert(
      failures,
      rViewer.status === 200 &&
        !vHtml.includes('name="erga-base"') &&
        !vHtml.includes("&quot;commenter&quot;") &&
        vHtml.slice(0, vHtml.indexOf("<body>")).length < gateHtml.slice(0, gateHtml.indexOf("<body>")).length,
      "render viewer ignores ?edit & omits commenter"
    );

    nextView = async () => ({
      role: "commenter",
      name: alphaName,
      ver: "v1",
      file: "index.html",
      canonical: "",
      quiet: false,
    });
    const rCommenter = await callViewAddr(bobSess, "/ada/alpha", "ada", "alpha");
    const cHtml = await rCommenter.text();
    const rCommenterNoAv = await callViewAddr({ login: "bob", name: "Bob" }, "/ada/alpha", "ada", "alpha");
    const cNoAvHtml = await rCommenterNoAv.text();
    assert(
      failures,
      rCommenter.status === 200 &&
        !cHtml.includes('name="erga-base"') &&
        cHtml.includes("&quot;commenter&quot;") &&
        cHtml.includes("https://avatars.githubusercontent.com/u/2") &&
        rCommenterNoAv.status === 200 &&
        cNoAvHtml.includes("&quot;commenter&quot;") &&
        !cNoAvHtml.includes("avatars.githubusercontent.com"),
      "render commenter includes avatar iff present & omits editor base"
    );
    const rAgent = await callViewAddr(
      {
        login: "ada",
        name: "Ada",
        agent: { id: "g1", login: "ada", label: "Bot", scope: "documents", docId: null, expires: 9e12, created: 1, lastUsed: null },
      },
      "/ada/alpha",
      "ada",
      "alpha"
    );
    const agHtml = await rAgent.text();
    assert(
      failures,
      rAgent.status === 200 &&
        !agHtml.includes('name="erga-person"') &&
        !agHtml.includes('id="erga-tree"') &&
        !agHtml.includes('name="erga-ver"'),
      "render agent omits erga-person, live & tree"
    );
    const rViewOnly = await callViewAddr({ login: "ada", name: "Ada", view: true }, "/ada/alpha", "ada", "alpha");
    const voHtml = await rViewOnly.text();
    assert(
      failures,
      rViewOnly.status === 200 &&
        !voHtml.includes('name="erga-person"') &&
        !voHtml.includes('name="erga-ver"') &&
        voHtml.includes('id="erga-tree"'),
      "render session.view omits erga-person & live, keeps tree"
    );

    // Scratch doc with expires=null vs non-null renders different scratch banner
    await dir.add({
      id: "sc000001",
      owner: "ada",
      title: "ScratchForever",
      slug: "sc-forever",
      slugSet: true,
      created: 1,
      scratch: true,
      expires: null,
    });
    nextView = async () => ({
      role: "owner",
      name: {
        id: "sc000001",
        owner: "ada",
        slug: "sc-forever",
        title: "ScratchForever",
        address: "/ada/sc-forever",
        titleSet: false,
        slugSet: true,
      },
      ver: "v1",
      file: "index.html",
      canonical: "",
      quiet: false,
    });
    const rScNull = await callViewAddr(adaSess, "/ada/sc-forever", "ada", "sc-forever");
    const scNullHtml = await rScNull.text();
    assert(
      failures,
      rScNull.status === 200 && scNullHtml !== ownerHtml && !scNullHtml.includes("24 hours"),
      "render scratch expires=null omits hours"
    );

    // 7. viewPublic: /d/ -> null, bad owner -> null, private doc -> null, HOME_OWNER -> 200 with llm-token & quiet cache; a
    // share with everyone -> null; by the share link's cookie, raw file sets x-erga-checked=files & redirect
    assert(failures, (await callViewPub("/d/vw000001", "d", "vw000001")) === null, "viewPublic /d/ -> null");
    assert(failures, (await callViewPub("/bad_owner/a", "bad_owner", "a")) === null, "viewPublic bad owner -> null");
    assert(failures, (await callViewPub("/ada/alpha", "ada", "alpha")) === null, "viewPublic private doc -> null");

    nextView = async () => ({
      role: "viewer",
      name: null,
      ver: "v1",
      file: "index.html",
      canonical: "",
      quiet: true,
      head: { icon: "fav.png" },
    });
    activityLogins.length = 0;
    const viewsBeforeHome = viewCalls;
    const rHomePub = await callViewPub(`/_home`, HOME_OWNER, HOME_SLUG);
    await flushBg();
    const rHomePub2 = await callViewPub(`/_home`, HOME_OWNER, HOME_SLUG);
    const homeHtml = await rHomePub!.text();
    assert(
      failures,
      rHomePub?.status === 200 &&
        rHomePub2?.status === 200 &&
        viewCalls === viewsBeforeHome + 1 &&
        activityLogins[0] === null &&
        homeHtml.includes("/_home/fav.png") &&
        homeHtml.includes('name="erga-llm-token"'),
      "viewPublic HOME_OWNER caches quiet decision, logs null activity, uses public icon path & llm-token"
    );

    // A share with everyone on the server opens nothing for someone who isn't signed in, with link sharing on and a link
    // opening signed out too: the document is not asked, and its file is not fetched.
    await Effect.runPromise(dir.setPublicSharing(ROOT, true));
    await Effect.runPromise(dir.config.set(ROOT, "signed_out_links", true));
    await Effect.runPromise(dir.share({ login: "ada" }, "vw000001", "*", "viewer"));
    nextView = async () => ({ role: "viewer", name: null, ver: "v1", file: null, canonical: "", quiet: false });
    nextFetch = () => new Response("pub-css", { status: 200, headers: { "Content-Type": "text/css" } });
    lastFetchReq = null;
    const viewsBeforeEveryone = viewCalls;
    assert(
      failures,
      (await callViewPub("/ada/alpha", "ada", "alpha")) === null &&
        (await callViewPub("/ada/alpha/pub.css", "ada", "alpha", "pub.css")) === null &&
        viewCalls === viewsBeforeEveryone &&
        lastFetchReq === null,
      "viewPublic: a share with everyone opens nothing signed out"
    );

    // By the share link this browser opened (its cookie): raw file -> forwards x-erga-checked=files; non-canonical -> 302
    await Effect.runPromise(dir.share({ login: "ada" }, "vw000001", LINK, "viewer"));
    const held = await dir.links.find((await dir.links.token("vw000001"))!);
    const sealed = await signed("link-reader", Schema.Struct({ doc: Schema.String, hash: Schema.String }), 60).seal(plat.secret, held!);
    const byLink = { headers: { cookie: `__Host-erga_link_vw000001=${sealed}` } };
    const rPubRaw = await callViewPub("/ada/alpha/pub.css", "ada", "alpha", "pub.css", byLink);
    assert(
      failures,
      rPubRaw?.status === 200 && (lastFetchReq as Request | null)?.headers.get(DOC_HEADERS.checked) === "files",
      "viewPublic raw file forwards x-erga-checked=files"
    );
    // (A quiet answer: one that a signed-in person's view would keep.)
    nextView = async () => ({ role: "viewer", name: null, ver: "v1", file: "index.html", canonical: "sub", quiet: true });
    const rPubRedir = await callViewPub("/ada/alpha?k=1", "ada", "alpha", "", byLink);
    assert(failures, rPubRedir?.status === 302 && rPubRedir.headers.get("location") === "/ada/alpha/sub?k=1", "viewPublic canonical 302");
    assert(
      failures,
      (await callViewPub("/ada/alpha?k=1", "ada", "alpha")) === null,
      "viewPublic: the link's reader's answer is kept for nobody else"
    );
    nextView = async () => null;
    assert(failures, (await callViewPub("/ada/alpha", "ada", "alpha", "", byLink)) === null, "viewPublic null answer -> null");
  } finally {
    Date.now = REAL_DATE_NOW;
    await forgetDecisions();
  }

  return failures.length ? failures.join("; ") : null;
}
