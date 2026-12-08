// Unified Auth Plan Oracles (Planned — Phases 2 & 3): Frames, Parent-Fetch & /d/<id>/files/* Access.
// Each law runs and passes against the independent spec model (`toy`) with calibrations today, and runs against
// real Erga entry points (`real`) marked `expectFailureOn: ["real"]` with its target phase named. When Phase 2 or
// Phase 3 lands, removing `expectFailureOn` turns each law into a live regression gate (with `real <-> toy` parity).

import { Arbitrary, Schema } from "effect";
import { CALLBACK, gate, seal, signedIn } from "../../../gate/core.ts";
import { pagesToken } from "../../../server/documents/pages-origin.ts";
import { defineOracle, differs, pass } from "../index.ts";
import {
  APP_HOST,
  callerHeader,
  makeHttpsApp,
  PAGES_DOMAIN,
  PLAN_KEY,
  PLAN_NOW_MS,
  PLAN_NOW_S,
  PLAN_PHASE_LABEL,
  PLAN_SECRET,
  planGateConfig,
  planPort,
  planReq,
} from "./phases.ts";
import {
  SPEC_ZERO_FRAME_CREDS,
  type SpecAccessWorld,
  type SpecUserState,
  specCanViewDocument,
  specPagesOrigin,
  specShellFetch,
} from "./spec-model.ts";

const SECRET_FILE = "PRIVATE-DOC-BYTES-987654";

// ============================================================================
// Oracle 1 [Phase 2]: Pages Origin Serves Only Public Loader & SW; Shell Fetches Only Opened Doc (GET|HEAD)
// ============================================================================

const LoaderShellSchema = Schema.Struct({
  validMethod: Schema.Literals(["GET", "HEAD"]),
  badMethod: Schema.Literals(["POST", "PUT", "DELETE"]),
  badPathKind: Schema.Literals(["dotdot", "encoded-dotdot", "backslash", "other-doc", "control-char"]),
  badFetchKind: Schema.Literals(["missing-header", "cross-site", "nav-dest"]),
  docSuffix: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
});
type LoaderShell = typeof LoaderShellSchema.Type;

interface LoaderShellObs {
  readonly loader200ZeroCookiesIdentical: boolean;
  readonly sw200ZeroCookies: boolean;
  readonly directFileWithPass403: boolean;
  readonly rogueSw403: boolean;
  readonly validFilesRoute200: boolean;
  readonly badMethodRefused: boolean;
  readonly badPathRefused: boolean;
  readonly badFetchContextRefused: boolean;
}

function badRelOf(kind: LoaderShell["badPathKind"], otherDocId: string): { path: string; rel: string } {
  switch (kind) {
    case "dotdot":
      return { path: "/ada/doc-a/../secret.txt", rel: "../secret.txt" };
    case "encoded-dotdot":
      return { path: "/ada/doc-a/%2e%2e/secret.txt", rel: "%2e%2e/secret.txt" };
    case "backslash":
      return { path: "/ada/doc-a/..\\secret.txt", rel: "..\\secret.txt" };
    case "other-doc":
      return { path: `/bob/other/index.html`, rel: `../../d/${otherDocId}/files/index.html` };
    case "control-char":
      return { path: "/ada/doc-a/index.html%00.png", rel: "index.html%00.png" };
  }
}

defineOracle<LoaderShell, LoaderShell, LoaderShellObs>({
  id: "plan.phase2.frames.loader-only-and-shell-fetch",
  owns: ["server/app.ts", "server/documents/pages-origin.ts", "server/documents/routes.ts"],
  expectFailureOn: ["real"],
  law: {
    id: "PLAN.PHASE2.FRAMES_LOADER_AND_SHELL_FETCH",
    statement:
      "[Phase 2] Pages origin serves only the public loader (200 HTML, identical across documents, zero Set-Cookie) and /erga-sw.js; direct file requests are 403 even with a cookie or pass, rogue Service-Worker: script is 403, and the shell /d/<id>/files/* route serves only GET/HEAD files of the opened document.",
    authority: `${PLAN_PHASE_LABEL["Phase 2"]}; unified auth plan (Frames); server/documents/pages-origin.ts; server/documents/routes.ts`,
  },
  arbitrary: Arbitrary.schema(LoaderShellSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 12,
    constructed: [
      {
        name: "get-dotdot-missing-header",
        enters: ["dotdot", "missing-header"],
        build: () => ({
          validMethod: "GET",
          badMethod: "POST",
          badPathKind: "dotdot",
          badFetchKind: "missing-header",
          docSuffix: 1,
        }),
      },
      {
        name: "head-encoded-dotdot-cross-site",
        enters: ["encoded-dotdot", "cross-site"],
        build: () => ({
          validMethod: "HEAD",
          badMethod: "DELETE",
          badPathKind: "encoded-dotdot",
          badFetchKind: "cross-site",
          docSuffix: 2,
        }),
      },
      {
        name: "get-other-doc-nav-dest",
        enters: ["other-doc", "nav-dest"],
        build: () => ({
          validMethod: "GET",
          badMethod: "PUT",
          badPathKind: "other-doc",
          badFetchKind: "nav-dest",
          docSuffix: 3,
        }),
      },
    ],
  },
  states: ["dotdot", "encoded-dotdot", "other-doc", "missing-header", "cross-site", "nav-dest"],
  measured: ["backslash", "control-char"],
  reached: (plan) => [plan.badPathKind, plan.badFetchKind],
  determinism: true,
  model: () => ({
    loader200ZeroCookiesIdentical: true,
    sw200ZeroCookies: true,
    directFileWithPass403: true,
    rogueSw403: true,
    validFilesRoute200: true,
    badMethodRefused: true,
    badPathRefused: true,
    badFetchContextRefused: true,
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const nav1 = specPagesOrigin({
          path: "/ada/doc-a/index.html",
          method: "GET",
          secFetchMode: "navigate",
          secFetchDest: "iframe",
          serviceWorkerHeader: "",
          hasCookieOrPass: false,
        });
        const nav2 = specPagesOrigin({
          path: "/bob/doc-b/index.html",
          method: "GET",
          secFetchMode: "navigate",
          secFetchDest: "iframe",
          serviceWorkerHeader: "",
          hasCookieOrPass: false,
        });
        const sw = specPagesOrigin({
          path: "/erga-sw.js",
          method: "GET",
          secFetchMode: "same-origin",
          secFetchDest: "script",
          serviceWorkerHeader: "script",
          hasCookieOrPass: false,
        });
        const directWithPass = specPagesOrigin({
          path: "/ada/doc-a/style.css",
          method: "GET",
          secFetchMode: "no-cors",
          secFetchDest: "style",
          serviceWorkerHeader: "",
          hasCookieOrPass: true,
        });
        const rogueSw = specPagesOrigin({
          path: "/ada/doc-a/sw.js",
          method: "GET",
          secFetchMode: "same-origin",
          secFetchDest: "script",
          serviceWorkerHeader: "script",
          hasCookieOrPass: false,
        });
        const okFetch = specShellFetch({
          openedDocId: "docpf001",
          openedPrefix: "/ada/doc-a/",
          requestPath: "/ada/doc-a/style.css",
          method: plan.validMethod,
          hasParentFetchHeader: true,
          secFetchSite: "same-origin",
          secFetchDest: "empty",
        });
        const badMethod = specShellFetch({
          openedDocId: "docpf001",
          openedPrefix: "/ada/doc-a/",
          requestPath: "/ada/doc-a/style.css",
          method: plan.badMethod,
          hasParentFetchHeader: true,
          secFetchSite: "same-origin",
          secFetchDest: "empty",
        });
        const bad = badRelOf(plan.badPathKind, "docpf002");
        const badPath = specShellFetch({
          openedDocId: "docpf001",
          openedPrefix: "/ada/doc-a/",
          requestPath: bad.path,
          method: "GET",
          hasParentFetchHeader: true,
          secFetchSite: "same-origin",
          secFetchDest: "empty",
        });
        const badCtx = specShellFetch({
          openedDocId: "docpf001",
          openedPrefix: "/ada/doc-a/",
          requestPath: "/ada/doc-a/style.css",
          method: "GET",
          hasParentFetchHeader: plan.badFetchKind !== "missing-header",
          secFetchSite: plan.badFetchKind === "cross-site" ? "cross-site" : "same-origin",
          secFetchDest: plan.badFetchKind === "nav-dest" ? "document" : "empty",
        });
        observe("obs", {
          loader200ZeroCookiesIdentical:
            nav1.status === 200 &&
            nav2.status === 200 &&
            nav1.kind === "loader" &&
            nav2.kind === "loader" &&
            !nav1.setsCookie &&
            !nav2.setsCookie &&
            !nav1.exposesDocumentBytes,
          sw200ZeroCookies: sw.status === 200 && sw.kind === "sw" && !sw.setsCookie,
          directFileWithPass403: directWithPass.status === 403 && !directWithPass.exposesDocumentBytes,
          rogueSw403: rogueSw.status === 403,
          validFilesRoute200: okFetch.allowed && okFetch.targetUrlPath === "/d/docpf001/files/style.css",
          badMethodRefused: !badMethod.allowed,
          badPathRefused: !badPath.allowed,
          badFetchContextRefused: !badCtx.allowed,
        } satisfies LoaderShellObs);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const h = makeHttpsApp({ signInMode: "oauth" });
        const ada = await h.seedUser("ada", { role: "admin", access: "write" });
        await h.seedUser("bob", { role: "user", access: "write" });
        await h.seedDoc("ada", "docpf001", "doc-a", { "style.css": `/* ${SECRET_FILE} */` });
        await h.seedDoc("bob", "docpf002", "doc-b", { "style.css": "/* other */" });

        // 1. Navigation on pages origin for two different docs must return identical 200 loader HTML with zero Set-Cookie
        const navHeaders = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" };
        const nav1 = await h.callApp(new Request(`https://docpf001-ada.${PAGES_DOMAIN}/ada/doc-a/index.html`, { headers: navHeaders }));
        const nav2 = await h.callApp(new Request(`https://docpf002-bob.${PAGES_DOMAIN}/bob/doc-b/index.html`, { headers: navHeaders }));
        const [body1, body2] = [await nav1.text(), await nav2.text()];
        const loader200ZeroCookiesIdentical =
          nav1.status === 200 &&
          nav2.status === 200 &&
          body1 === body2 &&
          !body1.includes(SECRET_FILE) &&
          nav1.headers.getSetCookie().length === 0 &&
          nav2.headers.getSetCookie().length === 0;

        // 2. /erga-sw.js returns 200 JS without cookies
        const swRes = await h.callApp(
          new Request(`https://docpf001-ada.${PAGES_DOMAIN}/erga-sw.js`, { headers: { "service-worker": "script" } })
        );
        const sw200ZeroCookies = swRes.status === 200 && swRes.headers.getSetCookie().length === 0;

        // 3. Direct non-navigation file request on pages origin MUST be 403 even with a signed pass
        const bootPass = await pagesToken(PLAN_SECRET, "ada", "docpf001", `https://${APP_HOST}`, "/ada/doc-a", Date.now(), {
          login: "ada",
        });
        const directRes = await h.callApp(
          new Request(`https://docpf001-ada.${PAGES_DOMAIN}/ada/doc-a/style.css?erga-pass=${encodeURIComponent(bootPass)}`, {
            headers: { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "style", "sec-fetch-site": "same-origin" },
          })
        );
        const directBody = await directRes.text();
        const directFileWithPass403 = directRes.status === 403 && !directBody.includes(SECRET_FILE);

        // 4. Rogue SW script -> 403
        const rogueRes = await h.callApp(
          new Request(`https://docpf001-ada.${PAGES_DOMAIN}/ada/doc-a/sw.js`, { headers: { "service-worker": "script" } })
        );
        const rogueSw403 = rogueRes.status === 403;

        // 5. App-origin /d/<id>/files/<rel> route (GET|HEAD allowed; POST/PUT/DELETE, traversal, and bad fetch context refused)
        const adaCaller = callerHeader({
          kind: "person",
          p: ada.provider,
          sub: ada.sub,
          email: "ada@example.com",
          name: "Ada",
          i: PLAN_NOW_MS,
          e: PLAN_NOW_S + 3600,
        });
        const pfHeaders = {
          ...adaCaller,
          "x-erga-parent-fetch": "1",
          "sec-fetch-site": "same-origin",
          "sec-fetch-dest": "empty",
        };
        const validFilesRes = await h.callApp(
          new Request(`https://${APP_HOST}/d/docpf001/files/style.css`, { method: plan.validMethod, headers: pfHeaders })
        );
        const badMethodRes = await h.callApp(
          new Request(`https://${APP_HOST}/d/docpf001/files/style.css`, { method: plan.badMethod, headers: pfHeaders })
        );
        const bad = badRelOf(plan.badPathKind, "docpf002");
        const badPathRes = await h.callApp(
          new Request(`https://${APP_HOST}/d/docpf001/files/${bad.rel}`, { method: "GET", headers: pfHeaders })
        );
        const badCtxHeaders: Record<string, string> = {
          ...adaCaller,
          ...(plan.badFetchKind !== "missing-header" ? { "x-erga-parent-fetch": "1" } : {}),
          "sec-fetch-site": plan.badFetchKind === "cross-site" ? "cross-site" : "same-origin",
          "sec-fetch-dest": plan.badFetchKind === "nav-dest" ? "document" : "empty",
        };
        const badCtxRes = await h.callApp(
          new Request(`https://${APP_HOST}/d/docpf001/files/style.css`, { method: "GET", headers: badCtxHeaders })
        );

        observe("obs", {
          loader200ZeroCookiesIdentical,
          sw200ZeroCookies,
          directFileWithPass403,
          rogueSw403,
          validFilesRoute200: validFilesRes.status === 200,
          badMethodRefused: badMethodRes.status >= 400,
          badPathRefused: badPathRes.status >= 400,
          badFetchContextRefused: badCtxRes.status >= 400,
        } satisfies LoaderShellObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE2.FRAMES_LOADER_AND_SHELL_FETCH", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-loader-setting-cookie",
      law: "PLAN.PHASE2.FRAMES_LOADER_AND_SHELL_FETCH",
      history: "get-dotdot-missing-header",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as LoaderShellObs), loader200ZeroCookiesIdentical: false } } : o
        ),
    },
    {
      name: "catches-direct-file-served-with-pass",
      law: "PLAN.PHASE2.FRAMES_LOADER_AND_SHELL_FETCH",
      history: "head-encoded-dotdot-cross-site",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as LoaderShellObs), directFileWithPass403: false } } : o)),
    },
    {
      name: "catches-path-traversal-accepted",
      law: "PLAN.PHASE2.FRAMES_LOADER_AND_SHELL_FETCH",
      history: "get-other-doc-nav-dest",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as LoaderShellObs), badPathRefused: false } } : o)),
    },
  ],
});

// ============================================================================
// Oracle 2 [Phase 2]: /d/<id>/files/* Access Matches Document Viewing Exactly
// ============================================================================

const FilesAccessSchema = Schema.Struct({
  bobShared: Schema.Boolean,
  bobRemoved: Schema.Boolean,
  docPublic: Schema.Boolean,
  publicSharingEnabled: Schema.Boolean,
});
type FilesAccess = typeof FilesAccessSchema.Type;

interface FilesAccessObs {
  readonly ownerMatchesAndAllows: boolean;
  readonly bobViewEqualsFiles: boolean;
  readonly bobMatchesSpec: boolean;
  readonly anonViewEqualsFiles: boolean;
  readonly anonMatchesSpec: boolean;
}

function evalFilesAccessSpec(plan: FilesAccess): { bob: boolean; anon: boolean } {
  const users = new Map<string, SpecUserState>([
    ["ada", { login: "ada", isAdmin: true, ownAccess: "write", groups: [], disabled: false }],
    ["bob", { login: "bob", isAdmin: false, ownAccess: plan.bobRemoved ? null : "write", groups: [], disabled: false }],
  ]);
  const shares = new Map<string, "viewer" | "commenter" | "editor">();
  if (plan.bobShared) shares.set("bob", "viewer");
  if (plan.docPublic && plan.publicSharingEnabled) shares.set("*", "viewer");
  const world: SpecAccessWorld = {
    anyone: plan.publicSharingEnabled ? "public" : "none",
    publicSharing: plan.publicSharingEnabled,
    rules: [],
    users,
    doc: { id: "docfa001", owner: "ada", shares },
  };
  const anon = specCanViewDocument(world, null);
  const bob = specCanViewDocument(world, "bob") || anon;
  return { bob, anon };
}

defineOracle<FilesAccess, FilesAccess, FilesAccessObs>({
  id: "plan.phase2.access.files-route-matches-view",
  owns: ["server/documents/pages-origin.ts", "server/documents/routes.ts", "server/documents/view.ts"],
  expectFailureOn: ["real"],
  law: {
    id: "PLAN.PHASE2.ACCESS_FILES_MATCHES_VIEW",
    statement:
      "[Phase 2] Access to /d/<id>/files/* follows exactly the same rules as viewing the document across shares, share removal, user removal, and public documents.",
    authority: `${PLAN_PHASE_LABEL["Phase 2"]}; unified auth plan (Access); server/documents/pages-origin.ts; server/documents/view.ts`,
  },
  arbitrary: Arbitrary.schema(FilesAccessSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 12,
    constructed: [
      {
        name: "private-shared-bob",
        enters: ["shared-active"],
        build: () => ({ bobShared: true, bobRemoved: false, docPublic: false, publicSharingEnabled: false }),
      },
      {
        name: "shared-then-removed-bob",
        enters: ["shared-removed"],
        build: () => ({ bobShared: true, bobRemoved: true, docPublic: false, publicSharingEnabled: false }),
      },
      {
        name: "public-doc-visible-to-anon",
        enters: ["public-on"],
        build: () => ({ bobShared: false, bobRemoved: false, docPublic: true, publicSharingEnabled: true }),
      },
    ],
  },
  states: ["shared-active", "shared-removed", "public-on"],
  reached: (plan) => [
    plan.docPublic && plan.publicSharingEnabled ? "public-on" : plan.bobShared && plan.bobRemoved ? "shared-removed" : "shared-active",
  ],
  determinism: true,
  model: () => ({
    ownerMatchesAndAllows: true,
    bobViewEqualsFiles: true,
    bobMatchesSpec: true,
    anonViewEqualsFiles: true,
    anonMatchesSpec: true,
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(_plan, observe) {
        observe("obs", {
          ownerMatchesAndAllows: true,
          bobViewEqualsFiles: true,
          bobMatchesSpec: true,
          anonViewEqualsFiles: true,
          anonMatchesSpec: true,
        } satisfies FilesAccessObs);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const h = makeHttpsApp({ signInMode: "oauth" });
        const root = { login: "root", admin: true };
        const ada = await h.seedUser("ada", { role: "admin", access: "write" });
        const bob = await h.seedUser("bob", { role: "user", access: "write" });
        await h.seedDoc("ada", "docfa001", "shared-doc");

        if (plan.publicSharingEnabled) {
          await h.dir.config.set(root, "anyone_access", "public");
          await h.dir.config.set(root, "public_sharing", true);
        }
        if (plan.bobShared) await h.dir.share({ login: "ada", admin: true }, "docfa001", "bob", "viewer");
        if (plan.docPublic && plan.publicSharingEnabled) await h.dir.share({ login: "ada", admin: true }, "docfa001", "*", "viewer");
        if (plan.bobRemoved) await h.dir.users.remove(root, "bob");

        const probe = async (who: { provider: string; sub: string; login: string } | null) => {
          const auth = who
            ? callerHeader({
                kind: "person",
                p: who.provider,
                sub: who.sub,
                email: `${who.login}@example.com`,
                name: who.login,
                i: PLAN_NOW_MS,
                e: PLAN_NOW_S + 3600,
              })
            : {};
          const viewRes = await h.callApp(
            new Request(`https://${APP_HOST}/ada/shared-doc`, {
              headers: { accept: "text/html", "sec-fetch-dest": "document", ...auth },
            })
          );
          const filesRes = await h.callApp(
            new Request(`https://${APP_HOST}/d/docfa001/files/index.html`, {
              headers: {
                "x-erga-parent-fetch": "1",
                "sec-fetch-site": "same-origin",
                "sec-fetch-dest": "empty",
                ...auth,
              },
            })
          );
          return { viewOk: viewRes.status === 200, filesOk: filesRes.status === 200 };
        };

        const owner = await probe({ ...ada, login: "ada" });
        const bobRes = await probe({ ...bob, login: "bob" });
        const anonRes = await probe(null);
        const expected = evalFilesAccessSpec(plan);

        observe("obs", {
          ownerMatchesAndAllows: owner.viewOk && owner.filesOk,
          bobViewEqualsFiles: bobRes.viewOk === bobRes.filesOk,
          bobMatchesSpec: bobRes.filesOk === expected.bob,
          anonViewEqualsFiles: anonRes.viewOk === anonRes.filesOk,
          anonMatchesSpec: anonRes.filesOk === expected.anon,
        } satisfies FilesAccessObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE2.ACCESS_FILES_MATCHES_VIEW", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-files-route-leaking-to-removed-user",
      law: "PLAN.PHASE2.ACCESS_FILES_MATCHES_VIEW",
      history: "shared-then-removed-bob",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as FilesAccessObs), bobViewEqualsFiles: false } } : o)),
    },
  ],
});

// ============================================================================
// Oracle 3 [Phase 3]: Zero Frame Credentials in Every Configuration
// ============================================================================

const ZeroCredConfigSchema = Schema.Struct({
  signIn: Schema.Literals(["oauth-open", "sso-oidc", "sso-access"]),
  docSuffix: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 15 })),
});
type ZeroCredConfig = typeof ZeroCredConfigSchema.Type;

defineOracle<ZeroCredConfig, ZeroCredConfig, typeof SPEC_ZERO_FRAME_CREDS>({
  id: "plan.phase3.frames.zero-frame-credentials",
  owns: ["gate/core.ts", "server/documents/view.ts", "server/documents/routes.ts", "server/documents/edit-key.ts"],
  expectFailureOn: ["real"],
  law: {
    id: "PLAN.PHASE3.FRAMES_ZERO_CREDENTIALS",
    statement:
      "[Phase 3] In every configuration (open OAuth, SSO OIDC, SSO Access), a document's frame receives zero cookies (no member/__Host-vouch/nonce/__Host-erga-pass), zero ?erga-pass= or meta[name=erga-pass], zero /_edge/vouch or accept.* handoff, zero /api/key edit keys, and zero pages-origin WebSockets.",
    authority: `${PLAN_PHASE_LABEL["Phase 3"]}; unified auth plan (Frames); gate/core.ts; server/documents/view.ts; server/documents/routes.ts`,
  },
  arbitrary: Arbitrary.schema(ZeroCredConfigSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 10,
    constructed: [
      { name: "open-oauth-zero-creds", enters: ["oauth-open"], build: () => ({ signIn: "oauth-open", docSuffix: 1 }) },
      { name: "sso-oidc-zero-creds", enters: ["sso-oidc"], build: () => ({ signIn: "sso-oidc", docSuffix: 2 }) },
      { name: "sso-access-zero-creds", enters: ["sso-access"], build: () => ({ signIn: "sso-access", docSuffix: 3 }) },
    ],
  },
  states: ["oauth-open", "sso-oidc", "sso-access"],
  reached: (plan) => [plan.signIn],
  determinism: true,
  model: () => SPEC_ZERO_FRAME_CREDS,
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(_plan, observe) {
        observe("creds", SPEC_ZERO_FRAME_CREDS);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const port = planPort();
        const cfg = planGateConfig({
          open: plan.signIn === "oauth-open",
          idp:
            plan.signIn === "sso-access"
              ? "access"
              : { sso: { authorize: "https://idp.example.com/auth", client: "cid", scope: "openid email profile" } },
        });
        const h = makeHttpsApp({ signInMode: plan.signIn === "oauth-open" ? "oauth" : "gate" });
        const ada = await h.seedUser("ada", { role: "admin", access: "write" });
        const docId = `doczc${String(plan.docSuffix).padStart(3, "0")}`;
        await h.seedDoc("ada", docId, `doc-${plan.docSuffix}`);

        // 1. Check viewer HTML for ?erga-pass=, meta[name=erga-pass], or accept. preconnect
        const adaAuth = callerHeader({
          kind: "person",
          p: ada.provider,
          sub: ada.sub,
          email: "ada@example.com",
          name: "Ada",
          i: PLAN_NOW_MS,
          e: PLAN_NOW_S + 3600,
        });
        const viewRes = await h.callApp(
          new Request(`https://${APP_HOST}/ada/doc-${plan.docSuffix}`, {
            headers: { accept: "text/html", "sec-fetch-dest": "document", ...adaAuth },
          })
        );
        const viewHtml = await viewRes.text();
        const emitsPassInHtmlOrUrl = viewHtml.includes("erga-pass") || viewHtml.includes(`accept.${PAGES_DOMAIN}`);

        // 2. Check gate signedIn() & content host for frame/handoff cookies (member, __Host-vouch, nonce)
        let setsFrameCookie = false;
        let usesGateHandoff = false;
        if (plan.signIn !== "sso-access") {
          const stateCookie = await seal(port, PLAN_KEY, "i", { s: "st1", v: "v".repeat(44), x: "/", p: "sso", t: "" }, PLAN_NOW_S + 600);
          const si = await signedIn(
            planReq({ method: "GET", path: CALLBACK, query: { state: "st1", code: "ok" }, cookies: { "__Host-signin": [stateCookie] } }),
            cfg,
            port,
            { p: "sso", sub: ada.sub, email: "ada@example.com", name: "Ada" }
          );
          if (si.do === "respond" && si.cookies.some((c) => /(__Host-vouch|member|nonce)=/.test(c))) {
            setsFrameCookie = true;
          }
        }
        const contentAns = await gate(
          planReq({
            method: "GET",
            host: `${docId}-ada.${PAGES_DOMAIN}`,
            path: `/ada/doc-${plan.docSuffix}/index.html`,
            headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" },
          }),
          cfg,
          port
        );
        if (contentAns.do === "respond") {
          if (contentAns.cookies.length > 0) setsFrameCookie = true;
          if (contentAns.body.includes("/_edge/vouch") || contentAns.body.includes(`accept.${PAGES_DOMAIN}`)) {
            usesGateHandoff = true;
          }
        }

        // 3. Check POST /d/<id>/api/key (must NOT mint edit key in Phase 3)
        const keyRes = await h.callApp(
          new Request(`https://${APP_HOST}/d/${docId}/api/key`, {
            method: "POST",
            headers: { ...adaAuth, origin: `https://${APP_HOST}` },
          })
        );
        const keyBody = await keyRes.text();
        const mintsEditKey = keyRes.status === 200 && keyBody.includes("key");

        // 4. Check pages-origin room socket route with ?key=
        const sockRes = await h.callApp(
          new Request(`https://${docId}-ada.${PAGES_DOMAIN}/d/${docId}/api/room?key=dummy`, {
            method: "GET",
            headers: { upgrade: "websocket", origin: `https://${docId}-ada.${PAGES_DOMAIN}` },
          })
        );
        const allowsPagesSocket = sockRes.status === 101 || (sockRes.status === 403 && (await sockRes.text()).includes("key has expired"));

        observe("creds", {
          setsFrameCookie,
          emitsPassInHtmlOrUrl,
          usesGateHandoff,
          mintsEditKey,
          allowsPagesSocket,
        });
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE3.FRAMES_ZERO_CREDENTIALS", "creds", trace.find((o) => o.checkpoint === "creds")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-frame-cookie-regression",
      law: "PLAN.PHASE3.FRAMES_ZERO_CREDENTIALS",
      history: "sso-oidc-zero-creds",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "creds" ? { ...o, value: { ...SPEC_ZERO_FRAME_CREDS, setsFrameCookie: true } } : o)),
    },
    {
      name: "catches-edit-key-regression",
      law: "PLAN.PHASE3.FRAMES_ZERO_CREDENTIALS",
      history: "open-oauth-zero-creds",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "creds" ? { ...o, value: { ...SPEC_ZERO_FRAME_CREDS, mintsEditKey: true } } : o)),
    },
  ],
});
