// Deep rendering, role metadata isolation, scratch, ETag, HEAD, and activity checks for server/documents/view.ts.
// Survivors: render, the agent without its `roleMay(role, "open")`: a page is made for someone signed in only when the
// document gave them a role (address refuses the rest), and every role may open.
import * as Effect from "effect/Effect";
import { HOME_OWNER } from "../../../document/model/names.ts";
import { forgetDecisions, viewAddress } from "../../../server/documents/view.ts";
import { BUILD_HEADER, CHECK_HEADER } from "../../../server/live.ts";
import { OWN_ACCOUNT } from "../../../server/pages/index.ts";
import { EDITOR_ALLOW, PAGE_ALLOW } from "../../../server/pages/reader.ts";
import type { Session } from "../../../server/platform.ts";
import { check, makeViewHarness, runPublicView, runRoute } from "./view-cache-checks.ts";

export async function runViewRenderChecks(): Promise<boolean> {
  await forgetDecisions();
  const hGate = makeViewHarness({
    signInMode: "gate",
    repoValue: "github.com/example-org/erga",
    feedback: true,
    feedbackContext: true,
    deleteHours: 24,
  });
  const hOauth = makeViewHarness({
    signInMode: "oauth",
    repoValue: "github.com/example-org/erga",
    feedback: false,
    feedbackContext: true,
    deleteHours: 24,
  });
  try {
    await Effect.runPromise(hGate.dir.users.add({ login: "ada", admin: true }, "bo"));
    await Effect.runPromise(hOauth.dir.users.add({ login: "ada", admin: true }, "bo"));
    const scratchDoc = (
      await hGate.dir.add({
        id: "vrnd1111",
        owner: "ada",
        title: "Scratch",
        slug: "scratch-doc",
        slugSet: true,
        scratch: true,
        created: 1,
        expires: 99999,
      })
    ).doc;
    await hGate.dir.add({
      id: "vrnd2222",
      owner: "ada",
      title: "ScratchNoExp",
      slug: "scratch-noexp",
      slugSet: true,
      scratch: true,
      created: 1,
      expires: null,
    });
    const plainDoc = (
      await hOauth.dir.add({
        id: "vrnd3333",
        owner: "ada",
        title: "Plain",
        titleSet: true,
        slug: "plain-doc",
        slugSet: true,
        created: 1,
        expires: null,
      })
    ).doc;
    // Shared with everyone, which opens nothing signed out; the default homepage does.
    await Effect.runPromise(hOauth.dir.share({ login: "ada" }, plainDoc.id, "*", "viewer"));
    await hOauth.dir.add({ id: "vrndhome", owner: HOME_OWNER, title: "Home", slug: "home", slugSet: true, created: 1, expires: null });

    const adaSess: Session = { login: "Ada", name: "Ada", admin: true };
    const boSess: Session = { login: "bo", name: "Bo", admin: false };
    const boWithAvatar: Session = { login: "bo", name: "Bo", admin: false, avatar: "https://cdn.example/bo.png" };
    const boEmptyAvatar: Session = { login: "bo", name: "Bo", admin: false, avatar: "" };
    const agentSess: Session = {
      login: "ada",
      name: "Ada",
      admin: true,
      agent: { id: "g1", login: "ada", label: "bot", scope: "admin", docId: null, expires: 9_999_999_999_999, created: 1, lastUsed: null },
    };
    const viewSess: Session = { login: "ada", name: "Ada", admin: false, view: true };

    // 1. Gate owner on subpage with ?edit and without ?edit, admin+feedback+feedbackContext+bridgeInstall+scratch(hours=24)
    let currentRole: "owner" | "editor" | "commenter" | "viewer" = "owner";
    hGate.setViewHandler(async () => ({
      role: currentRole,
      ver: "v7",
      file: "sub/hello world.html",
      canonical: "sub/hello world",
      head: { title: "SubPage", icon: "icon.png" },
      quiet: false,
    }));
    const rOwnerView = await runRoute(
      viewAddress(adaSess, "ada", "scratch-doc", "sub/hello world", null),
      new Request("https://app.example/ada/scratch-doc/sub/hello%20world"),
      hGate.platform
    );
    const htmlOwner = await rOwnerView.text();
    const accMatch = /name="erga-account" content="([^"]+)"/.exec(htmlOwner);
    const accJson = accMatch ? JSON.parse(accMatch[1]!.replaceAll("&quot;", '"')) : null;
    check(
      rOwnerView.status === 200 &&
        hGate.repoCalls === 1 &&
        htmlOwner.includes('<meta name="erga-person" content="ada">') &&
        !htmlOwner.includes("erga-llm-token") &&
        htmlOwner.includes(`<meta name="erga-base" content="/d/${scratchDoc.id}">`) &&
        !htmlOwner.includes("erga-share") &&
        !htmlOwner.includes("erga-gated") &&
        accJson?.docs === "/documents" &&
        accJson?.settings === "#settings" &&
        accJson?.admin === "/admin" &&
        accJson?.feedback === "#feedback" &&
        accJson?.feedbackContext === true &&
        accJson?.signOut === "/auth/logout" &&
        htmlOwner.includes("https://github.com/example-org/erga/releases/download/") &&
        htmlOwner.includes(`/d/${scratchDoc.id}/doc/sub/icon.png`) &&
        htmlOwner.includes("/ada/scratch-doc/sub/hello%20world?edit") &&
        htmlOwner.includes('aria-pressed="false"') &&
        htmlOwner.includes(`allow="${PAGE_ALLOW}"`) &&
        htmlOwner.includes("Unsaved scratch documents are deleted in 24h") &&
        htmlOwner.includes("live.js") &&
        rOwnerView.headers.get("cache-control") === "private, no-cache" &&
        rOwnerView.headers.get("referrer-policy") === "no-referrer" &&
        rOwnerView.headers.get(OWN_ACCOUNT) === "1" &&
        rOwnerView.headers.get("vary") === "Cookie" &&
        (rOwnerView.headers.get("etag") ?? "").startsWith('"') &&
        (rOwnerView.headers.get("link") ?? "").includes("rel=preconnect"),
      "gate owner renders exact meta, account links, bridgeInstall, subpage edit link, scratch 24h tip, PAGE_ALLOW, and headers"
    );

    // ?other=1 (no ?edit) must stay in viewing mode (PAGE_ALLOW), whereas ?edit enters editing mode (EDITOR_ALLOW)!
    const rOwnerQuery = await runRoute(
      viewAddress(adaSess, "ada", "scratch-doc", "sub/hello world", null),
      new Request("https://app.example/ada/scratch-doc/sub/hello%20world?other=1"),
      hGate.platform
    );
    const htmlOwnerQuery = await rOwnerQuery.text();
    check(htmlOwnerQuery.includes(`allow="${PAGE_ALLOW}"`), "non-edit query param stays in viewing mode");

    const rOwnerEdit = await runRoute(
      viewAddress(adaSess, "ada", "scratch-doc", "sub/hello world", null),
      new Request("https://app.example/ada/scratch-doc/sub/hello%20world?edit"),
      hGate.platform
    );
    const htmlEdit = await rOwnerEdit.text();
    check(rOwnerEdit.status === 200 && htmlEdit.includes(`allow="${EDITOR_ALLOW}"`), "?edit switches frame to EDITOR_ALLOW editing mode");

    // Scratch with expires: null shows Save tip WITHOUT deletion hours; gate mode with repo=null omits data-erga-bridge-install
    hGate.setRepoValue(null);
    const rScratchNoExp = await runRoute(
      viewAddress(adaSess, "ada", "scratch-noexp", "sub/hello world", null),
      new Request("https://app.example/ada/scratch-noexp/sub/hello%20world"),
      hGate.platform
    );
    const htmlScratchNoExp = await rScratchNoExp.text();
    check(
      rScratchNoExp.status === 200 &&
        htmlScratchNoExp.includes("Save to your documents list.") &&
        !htmlScratchNoExp.includes("Unsaved scratch documents are deleted in") &&
        !htmlScratchNoExp.includes("data-erga-bridge-install="),
      "scratch expires:null shows Save tip without deletion hours and repo=null omits bridgeInstall"
    );
    hGate.setRepoValue("github.com/example-org/erga");

    // Agent session viewing scratch doc as owner must NOT get canShare (no scratchSave!) and must NOT get agent panel or ergaLayoutEarly!
    const rAgentScratch = await runRoute(
      viewAddress(agentSess, "ada", "scratch-doc", "sub/hello world", null),
      new Request("https://app.example/ada/scratch-doc/sub/hello%20world"),
      hGate.platform
    );
    const htmlAgentScratch = await rAgentScratch.text();
    check(
      !htmlAgentScratch.includes("Save to your documents list.") &&
        !htmlAgentScratch.includes("ergaLayoutEarly") &&
        !htmlAgentScratch.includes('id="agent-fab"'),
      "agent session on scratch doc gets no scratchSave (canShare=false) and no agent panel/layout"
    );

    // 2. Non-gate mode skips deploys.repo(), omits erga-gated, root index.html edit link has no extra slash, omits admin/feedback/scratchSave
    hOauth.setViewHandler(async () => ({
      role: currentRole,
      ver: "v2",
      file: "index.html",
      canonical: "",
      head: { icon: "fav.ico", title: "Original" },
      quiet: false,
    }));
    currentRole = "owner";
    const rOauthOwner = await runRoute(
      viewAddress(boSess, "ada", "plain-doc", "", null),
      new Request("https://app.example/ada/plain-doc"),
      hOauth.platform
    );
    const htmlOauthOwner = await rOauthOwner.text();
    const accOauth = JSON.parse(/name="erga-account" content="([^"]+)"/.exec(htmlOauthOwner)![1]!.replaceAll("&quot;", '"'));
    check(
      htmlOauthOwner.includes("<title>Plain</title>") &&
        htmlOauthOwner.includes('<meta name="erga-title" content="Plain" data-set="true">'),
      "the root tab starts with the pinned name and tells the viewer to keep it when the frame reports its head"
    );
    check(
      hOauth.repoCalls === 0 &&
        htmlOauthOwner.includes('href="/ada/plain-doc?edit"') &&
        !htmlOauthOwner.includes("erga-gated") &&
        !htmlOauthOwner.includes("Save to your documents list.") &&
        !("admin" in accOauth) &&
        !("feedback" in accOauth) &&
        !("feedbackContext" in accOauth),
      "oauth mode skips deploys.repo(), formats root edit link without slash, and omits erga-gated/admin/feedback/scratchSave"
    );

    // Viewer with ?edit cannot edit (no edit button, no editing mode, stays PAGE_ALLOW) and still gets agent panel!
    currentRole = "viewer";
    const rViewerEdit = await runRoute(
      viewAddress(boSess, "ada", "plain-doc", "", null),
      new Request("https://app.example/ada/plain-doc?edit"),
      hOauth.platform
    );
    const htmlViewerEdit = await rViewerEdit.text();
    check(
      !htmlViewerEdit.includes('href="/ada/plain-doc?edit"') &&
        !htmlViewerEdit.includes("erga-base") &&
        htmlViewerEdit.includes(`allow="${PAGE_ALLOW}"`) &&
        htmlViewerEdit.includes('id="agent-fab"') &&
        !htmlViewerEdit.includes("&quot;commenter&quot;"),
      "viewer with ?edit gets no edit button/base and nothing of the comments, stays PAGE_ALLOW, and still gets agent panel"
    );

    // 3. Editor (non-owner): has erga-base, NO erga-share, NO erga-gated, NO scratchSave
    currentRole = "editor";
    const rEditor = await runRoute(
      viewAddress(boSess, "ada", "scratch-doc", "sub/hello world", null),
      new Request("https://app.example/ada/scratch-doc/sub/hello%20world"),
      hGate.platform
    );
    const htmlEditor = await rEditor.text();
    check(
      htmlEditor.includes("erga-base") &&
        !htmlEditor.includes("erga-share") &&
        !htmlEditor.includes("erga-gated") &&
        !htmlEditor.includes("Save to your documents list.") &&
        !htmlEditor.includes("&quot;commenter&quot;"),
      "editor gets erga-base but not erga-share/erga-gated/scratchSave, and not the commenter's page"
    );

    const viewerCfgOf = (src: string) => {
      const m = /id="erga-viewer"[^>]*data-config="([^"]+)"/.exec(src);
      return m ? (JSON.parse(m[1]!.replaceAll("&quot;", '"')) as Record<string, any>) : {};
    };

    // 4. Commenter (with avatar vs empty avatar) vs Agent vs Server View session vs Signed-out Public
    currentRole = "commenter";
    const rCommAv = await runRoute(
      viewAddress(boWithAvatar, "ada", "plain-doc", "", null),
      new Request("https://app.example/ada/plain-doc"),
      hOauth.platform
    );
    const htmlCommAv = await rCommAv.text();
    const cfgCommAv = viewerCfgOf(htmlCommAv);
    const rCommNoAv = await runRoute(
      viewAddress(boEmptyAvatar, "ada", "plain-doc", "", null),
      new Request("https://app.example/ada/plain-doc"),
      hOauth.platform
    );
    const htmlCommNoAv = await rCommNoAv.text();
    const cfgCommNoAv = viewerCfgOf(htmlCommNoAv);
    check(
      !htmlCommAv.includes("erga-base") &&
        htmlCommAv.includes('<meta name="erga-ver" content="v2">') &&
        cfgCommAv.commenter?.avatar === "https://cdn.example/bo.png" &&
        cfgCommNoAv.commenter?.user === "bo" &&
        !("avatar" in cfgCommNoAv.commenter) &&
        cfgCommAv.tree?.address === "/ada/plain-doc",
      "commenter includes non-empty avatar, omits empty avatar & erga-base, and keeps live+tree"
    );

    currentRole = "owner";
    const rAgent = await runRoute(
      viewAddress(agentSess, "ada", "plain-doc", "", null),
      new Request("https://app.example/ada/plain-doc"),
      hOauth.platform
    );
    const htmlAgent = await rAgent.text();
    const cfgAgent = viewerCfgOf(htmlAgent);
    check(
      !htmlAgent.includes('name="erga-person"') &&
        !htmlAgent.includes('name="erga-base"') &&
        !htmlAgent.includes('name="erga-ver"') &&
        !htmlAgent.includes("ergaLayoutEarly") &&
        !("tree" in cfgAgent) &&
        !("commenter" in cfgAgent),
      "agent session omits erga-person, erga-base, erga-ver (live), ergaLayoutEarly, and tree"
    );

    currentRole = "viewer";
    const rViewSess = await runRoute(
      viewAddress(viewSess, "ada", "plain-doc", "", null),
      new Request("https://app.example/ada/plain-doc"),
      hOauth.platform
    );
    const htmlViewSess = await rViewSess.text();
    const cfgViewSess = viewerCfgOf(htmlViewSess);
    check(
      !htmlViewSess.includes('name="erga-person"') &&
        !htmlViewSess.includes('name="erga-ver"') &&
        cfgViewSess.tree?.address === "/ada/plain-doc",
      "view session omits erga-person and erga-ver (live) while keeping tree"
    );

    // The homepage's quiet view, signed out, is kept in the edge cache with no role, whatever the host said: nobody is
    // signed in, so a role there would be nobody's (and a later reader of it would give a stranger what it names).
    hOauth.setViewHandler(async () => ({
      role: "viewer",
      ver: "v2",
      file: "index.html",
      canonical: "",
      head: { icon: "fav.ico" },
      quiet: true,
    }));
    hOauth.activityAdds.length = 0;
    const rPub = await runPublicView(HOME_OWNER, "home", "", null, new Request("https://app.example/_home"), hOauth.platform);
    await Promise.all(hOauth.bgPromises.splice(0));
    const htmlPub = rPub ? await rPub.text() : "";
    const cfgPub = viewerCfgOf(htmlPub);
    const pubEdgeKey = `https://app.example/_erga-cache/view/_home?who=`;
    const pubEdgeBody = hOauth.edgeStore.map.get(pubEdgeKey)
      ? ((await hOauth.edgeStore.map.get(pubEdgeKey)!.clone().json()) as { d: object })
      : null;
    check(
      rPub !== null &&
        rPub.status === 200 &&
        htmlPub.includes('name="erga-llm-token"') &&
        !htmlPub.includes('name="erga-person"') &&
        htmlPub.includes('data-erga-account="out"') &&
        !htmlPub.includes('id="agent-fab"') &&
        !htmlPub.includes("ergaLayoutEarly") &&
        cfgPub.iconBase === "/_home/" &&
        htmlPub.includes("/_home/fav.ico") &&
        !!pubEdgeBody &&
        !("role" in pubEdgeBody.d) &&
        hOauth.activityAdds.length === 1 &&
        hOauth.activityAdds[0]![0] === null,
      "the homepage's signed-out view emits erga-llm-token, signed-out corner, public iconFiles, no agent, a kept decision with no role, and null-login view activity"
    );

    // A share link's reader, signed out: the same page with no token for the Document LLM API, and no decision kept.
    // With no cookie the document shared with everyone opens for nobody, and is not asked.
    const vBeforeNobody = hOauth.viewCalls;
    const rNobody = await runPublicView("ada", "plain-doc", "", null, new Request("https://app.example/ada/plain-doc"), hOauth.platform);
    check(rNobody === null && hOauth.viewCalls === vBeforeNobody, "signed out, a share with everyone opens nothing");
    const reader = await hOauth.readerOf(plainDoc.id);
    hOauth.activityAdds.length = 0;
    const putsBeforeLink = hOauth.edgeStore.putKeys.length;
    const rLink = await runPublicView(
      "ada",
      "plain-doc",
      "",
      null,
      new Request("https://app.example/ada/plain-doc", reader),
      hOauth.platform
    );
    await Promise.all(hOauth.bgPromises.splice(0));
    const htmlLink = rLink ? await rLink.text() : "";
    check(
      rLink !== null &&
        rLink.status === 200 &&
        !htmlLink.includes('name="erga-llm-token"') &&
        !htmlLink.includes('name="erga-person"') &&
        !htmlLink.includes("erga-base") &&
        htmlLink.includes('data-erga-account="out"') &&
        !htmlLink.includes('id="agent-fab"') &&
        viewerCfgOf(htmlLink).iconBase === "/ada/plain-doc/" &&
        htmlLink.includes("/ada/plain-doc/fav.ico") &&
        hOauth.edgeStore.putKeys.length === putsBeforeLink &&
        !hOauth.edgeStore.map.has("https://app.example/_erga-cache/view/ada/plain-doc?who=") &&
        hOauth.activityAdds.length === 1 &&
        hOauth.activityAdds[0]![0] === null,
      "a share link's reader gets the signed-out page with no erga-llm-token, public iconFiles, no agent, nothing kept, and null-login view activity"
    );

    // 5. ETag (non-undefined real digest) / 304 / HEAD / CHECK_HEADER=build / Sec-Purpose: prefetch vs non-prefetch / activity counts
    hOauth.setViewHandler(async () => ({
      role: "owner",
      ver: "v2",
      file: "index.html",
      canonical: "",
      head: { icon: "fav.ico" },
      quiet: false,
    }));
    hOauth.activityAdds.length = 0;
    const rGet = await runRoute(
      viewAddress(adaSess, "ada", "plain-doc", "", null),
      new Request("https://app.example/ada/plain-doc", { headers: { "Sec-Purpose": "other" } }),
      hOauth.platform
    );
    await Promise.all(hOauth.bgPromises.splice(0));
    const etag = rGet.headers.get("etag")!;
    check(
      etag.length > 10 &&
        etag !== '"undefined"' &&
        hOauth.activityAdds.length === 1 &&
        hOauth.activityAdds[0]![0] === "Ada" &&
        hOauth.activityAdds[0]![1].view === 1,
      "GET with non-prefetch Sec-Purpose computes real ETag and records view activity"
    );

    const rPrefetch = await runRoute(
      viewAddress(adaSess, "ada", "plain-doc", "", null),
      new Request("https://app.example/ada/plain-doc", { headers: { "Sec-Purpose": "prefetch" } }),
      hOauth.platform
    );
    const rHead = await runRoute(
      viewAddress(adaSess, "ada", "plain-doc", "", null),
      new Request("https://app.example/ada/plain-doc", { method: "HEAD" }),
      hOauth.platform
    );
    const rBuild = await runRoute(
      viewAddress(adaSess, "ada", "plain-doc", "", null),
      new Request("https://app.example/ada/plain-doc", { headers: { [CHECK_HEADER]: "build" } }),
      hOauth.platform
    );
    const r304 = await runRoute(
      viewAddress(adaSess, "ada", "plain-doc", "", null),
      new Request("https://app.example/ada/plain-doc", { headers: { "If-None-Match": `W/${etag}` } }),
      hOauth.platform
    );
    await Promise.all(hOauth.bgPromises.splice(0));
    check(
      rPrefetch.status === 200 &&
        rHead.status === 200 &&
        (await rHead.text()) === "" &&
        rHead.headers.get("content-type") === "text/html; charset=utf-8" &&
        rBuild.status === 204 &&
        (rBuild.headers.get(BUILD_HEADER) ?? "").length > 0 &&
        r304.status === 304 &&
        (await r304.text()) === "" &&
        hOauth.activityAdds.length === 2,
      "HEAD, 204 build check, 304 weak ETag, and prefetch activity exclusion work accurately"
    );
  } finally {
    await forgetDecisions();
  }
  return true;
}
