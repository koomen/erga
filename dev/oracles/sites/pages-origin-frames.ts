// Frames, parent-fetch & /d/<id>/files/* access oracles, imported by dev/oracles/sites/pages-origin-laws.ts.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { Directory } from "../../../server/directory/directory.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { APP_HOST, asCaller, makeHttpsApp, PAGES_DOMAIN, PLAN_NOW_MS, PLAN_NOW_S } from "../https-app.ts";
import { type SpecAccessWorld, type SpecUserState, specCanViewDocument, specPagesOrigin, specShellFetch } from "../auth-model.ts";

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
  id: "sites.frames.loader-only-and-shell-fetch",
  owns: ["server/app.ts", "server/documents/pages-origin.ts", "server/documents/routes.ts"],
  law: {
    id: "SITES.FRAMES.LOADER_AND_SHELL_FETCH",
    statement:
      "Pages origin serves only the public loader (200 HTML, identical across documents, zero Set-Cookie) and /erga-sw.js; direct file requests are 403 even with a cookie or pass, rogue Service-Worker: script is 403, and the shell /d/<id>/files/* route serves only GET/HEAD files of the opened document.",
    authority: "server/app.ts; server/documents/pages-origin.ts; server/documents/routes.ts",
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
        const ada = await h.seedUser("ada", { role: "admin" });
        await h.seedUser("bob", { role: "user" });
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

        // 3. Direct non-navigation file request on pages origin MUST be 403 even with a pass query param
        const bootPass = "legacy-pass-token";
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
        const adaCaller = {
          kind: "person" as const,
          p: ada.provider,
          sub: ada.sub,
          email: "ada@example.com",
          name: "Ada",
          i: PLAN_NOW_MS,
          e: PLAN_NOW_S + 3600,
        };
        const pfHeaders = {
          "x-erga-parent-fetch": "1",
          "sec-fetch-site": "same-origin",
          "sec-fetch-dest": "empty",
        };
        const validFilesRes = await h.callApp(
          asCaller(`https://${APP_HOST}/d/docpf001/files/style.css`, adaCaller, { method: plan.validMethod, headers: pfHeaders })
        );
        const badMethodRes = await h.callApp(
          asCaller(`https://${APP_HOST}/d/docpf001/files/style.css`, adaCaller, { method: plan.badMethod, headers: pfHeaders })
        );
        const bad = badRelOf(plan.badPathKind, "docpf002");
        const badPathRes = await h.callApp(
          asCaller(`https://${APP_HOST}/d/docpf001/files/${bad.rel}`, adaCaller, { method: "GET", headers: pfHeaders })
        );
        const badCtxHeaders: Record<string, string> = {
          ...(plan.badFetchKind !== "missing-header" ? { "x-erga-parent-fetch": "1" } : {}),
          "sec-fetch-site": plan.badFetchKind === "cross-site" ? "cross-site" : "same-origin",
          "sec-fetch-dest": plan.badFetchKind === "nav-dest" ? "document" : "empty",
        };
        const badCtxRes = await h.callApp(
          asCaller(`https://${APP_HOST}/d/docpf001/files/style.css`, adaCaller, { method: "GET", headers: badCtxHeaders })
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
    differs("SITES.FRAMES.LOADER_AND_SHELL_FETCH", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-loader-setting-cookie",
      law: "SITES.FRAMES.LOADER_AND_SHELL_FETCH",
      history: "get-dotdot-missing-header",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as LoaderShellObs), loader200ZeroCookiesIdentical: false } } : o
        ),
    },
    {
      name: "catches-direct-file-served-with-pass",
      law: "SITES.FRAMES.LOADER_AND_SHELL_FETCH",
      history: "head-encoded-dotdot-cross-site",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as LoaderShellObs), directFileWithPass403: false } } : o)),
    },
    {
      name: "catches-path-traversal-accepted",
      law: "SITES.FRAMES.LOADER_AND_SHELL_FETCH",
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
  bobRoleCleared: Schema.Boolean,
  /** The owner shared it with everyone who can sign in ("*"), while only the listed people could. */
  everyoneShared: Schema.Boolean,
  /** After that, the admins let anyone sign in: a share with everyone counts nothing there (and is not deleted). */
  anyoneSignsIn: Schema.Boolean,
  /**
   * Whether the browser where nobody is signed in opened the document's share link: "reads" while a link opens signed
   * out, "switch-off" after the admins turned that off again (the cookie stays in the browser), "none" with no link.
   */
  anonLink: Schema.Literals(["none", "reads", "switch-off"]),
});
type FilesAccess = typeof FilesAccessSchema.Type;

interface FilesAccessObs {
  readonly ownerMatchesAndAllows: boolean;
  readonly bobViewEqualsFiles: boolean;
  readonly bobMatchesSpec: boolean;
  readonly anonViewEqualsFiles: boolean;
  readonly anonMatchesSpec: boolean;
}

/**
 * Who views the document. Signed in: the owner, a person it is shared with, and, while not everyone may sign in,
 * everyone it is shared with by "*", each only if the sign-in rule admits them. Signed out: nobody by "*"; only the
 * browser that opened the share link, while a link opens signed out.
 */
function evalFilesAccessSpec(plan: FilesAccess): { bob: boolean; anon: boolean } {
  const users = new Map<string, SpecUserState>([
    ["ada", { login: "ada", isAdmin: true, ownAccess: true, groups: [] }],
    ["bob", { login: "bob", isAdmin: false, ownAccess: !plan.bobRoleCleared, groups: [] }],
  ]);
  const shares = new Map<string, "viewer" | "commenter" | "editor">();
  if (plan.bobShared) shares.set("bob", "viewer");
  if (plan.everyoneShared) shares.set("*", "viewer");
  const world: SpecAccessWorld = {
    signIn: plan.anyoneSignsIn ? "anyone" : "people",
    group: null,
    sso: false,
    users,
    doc: { id: "docfa001", owner: "ada", shares },
  };
  return { bob: specCanViewDocument(world, "bob"), anon: plan.anonLink == "reads" };
}

/** Each run's reader asks from an address of its own: POST /s/ counts its tries by address (link-reader.ts). */
let readers = 0;

defineOracle<FilesAccess, FilesAccess, FilesAccessObs>({
  id: "sites.frames.files-route-matches-view",
  owns: ["server/documents/pages-origin.ts", "server/documents/routes.ts", "server/documents/view.ts"],
  law: {
    id: "SITES.FRAMES.FILES_MATCHES_VIEW",
    statement:
      "Access to /d/<id>/files/* follows exactly the same rules as viewing the document across shares, share removal, user removal, a share with everyone who can sign in (nothing where anyone may sign in, and nothing signed out), and a share link's reader who is not signed in.",
    authority: "server/documents/pages-origin.ts; server/documents/routes.ts; server/documents/view.ts",
  },
  arbitrary: Arbitrary.schema(FilesAccessSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 12,
    constructed: [
      {
        name: "private-shared-bob",
        enters: ["shared-active"],
        build: () => ({ bobShared: true, bobRoleCleared: false, everyoneShared: false, anyoneSignsIn: false, anonLink: "none" }),
      },
      {
        name: "shared-then-role-cleared-bob",
        enters: ["shared-role-cleared"],
        build: () => ({ bobShared: true, bobRoleCleared: true, everyoneShared: false, anyoneSignsIn: false, anonLink: "none" }),
      },
      {
        name: "everyone-doc-visible-to-bob-not-to-anon",
        enters: ["everyone-on"],
        build: () => ({ bobShared: false, bobRoleCleared: false, everyoneShared: true, anyoneSignsIn: false, anonLink: "none" }),
      },
      {
        name: "everyone-doc-inert-where-anyone-signs-in",
        enters: ["everyone-inert"],
        build: () => ({ bobShared: false, bobRoleCleared: false, everyoneShared: true, anyoneSignsIn: true, anonLink: "none" }),
      },
      {
        name: "link-reader-visible-to-anon",
        enters: ["link-reader"],
        build: () => ({ bobShared: false, bobRoleCleared: false, everyoneShared: true, anyoneSignsIn: false, anonLink: "reads" }),
      },
      {
        name: "link-reader-out-with-the-switch-off",
        enters: ["link-reader-off"],
        build: () => ({ bobShared: false, bobRoleCleared: false, everyoneShared: false, anyoneSignsIn: false, anonLink: "switch-off" }),
      },
    ],
  },
  states: ["shared-active", "shared-role-cleared", "everyone-on", "everyone-inert", "link-reader", "link-reader-off"],
  reached: (plan) => [
    ...(plan.everyoneShared ? [plan.anyoneSignsIn ? "everyone-inert" : "everyone-on"] : []),
    ...(plan.anonLink == "reads" ? ["link-reader"] : plan.anonLink == "switch-off" ? ["link-reader-off"] : []),
    ...(plan.bobShared ? [plan.bobRoleCleared ? "shared-role-cleared" : "shared-active"] : []),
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
        const owns = { login: "ada", admin: true };
        const ada = await h.seedUser("ada", { role: "admin" });
        const bob = await h.seedUser("bob", { role: "user" });
        await h.seedDoc("ada", "docfa001", "shared-doc");

        if (plan.bobShared) await Effect.runPromise(h.dir.share(owns, "docfa001", "bob", "viewer"));
        // (Made while only the listed people sign in: where anyone may, the server refuses it.)
        if (plan.everyoneShared) await Effect.runPromise(h.dir.share(owns, "docfa001", "*", "viewer"));
        if (plan.bobRoleCleared) await Effect.runPromise(h.dir.users.add(root, "bob", { access: false }));
        // The browser where nobody is signed in opens the share link, as the link's page does: POST /s/ with the token.
        let anonCookie = "";
        if (plan.anonLink != "none") {
          await Effect.runPromise(h.dir.config.set(root, "public_sharing", true));
          await Effect.runPromise(h.dir.config.set(root, "signed_out_links", true));
          // (The harness's directory has no key to seal a link with: another isolate of the same database, which has
          // one, makes the link.)
          const keyed = new Directory(h.sql, { admins: ["root"], providers: ["github", "google"], credentialSecret: "local:secret" });
          await Effect.runPromise(keyed.share(owns, "docfa001", "/s", "viewer"));
          const opened = await h.callApp(
            asCaller(
              `https://${APP_HOST}/s/`,
              { kind: "none" },
              {
                method: "POST",
                headers: { origin: `https://${APP_HOST}`, "x-forwarded-for": `files-view-${++readers}` },
                body: (await keyed.links.token("docfa001"))!,
              }
            )
          );
          anonCookie = opened.headers
            .getSetCookie()
            .map((c) => c.split(";")[0])
            .join("; ");
          if (opened.status != 200 || !anonCookie.startsWith("__Host-erga_link_docfa001="))
            throw new Error(`the share link did not open signed out: ${opened.status} ${anonCookie.split("=")[0]}`);
          if (plan.anonLink == "switch-off") await Effect.runPromise(h.dir.config.set(root, "signed_out_links", false));
        }
        if (plan.anyoneSignsIn) await Effect.runPromise(h.dir.config.set(root, "sign_in", "anyone"));

        const probe = async (who: { provider: string; sub: string; login: string } | null) => {
          const caller = who
            ? {
                kind: "person" as const,
                p: who.provider,
                sub: who.sub,
                email: `${who.login}@example.com`,
                name: who.login,
                i: PLAN_NOW_MS,
                e: PLAN_NOW_S + 3600,
              }
            : ({ kind: "none" } as const);
          const cookie: Record<string, string> = who || !anonCookie ? {} : { cookie: anonCookie };
          const viewRes = await h.callApp(
            asCaller(`https://${APP_HOST}/ada/shared-doc`, caller, {
              headers: { accept: "text/html", "sec-fetch-dest": "document", ...cookie },
            })
          );
          const filesRes = await h.callApp(
            asCaller(`https://${APP_HOST}/d/docfa001/files/index.html`, caller, {
              headers: {
                "x-erga-parent-fetch": "1",
                "sec-fetch-site": "same-origin",
                "sec-fetch-dest": "empty",
                ...cookie,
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
    differs("SITES.FRAMES.FILES_MATCHES_VIEW", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-files-route-leaking-to-user-with-no-role",
      law: "SITES.FRAMES.FILES_MATCHES_VIEW",
      history: "shared-then-role-cleared-bob",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as FilesAccessObs), bobViewEqualsFiles: false } } : o)),
    },
    {
      // A share with everyone is for people who are signed in: signed out, it opens nothing.
      name: "catches-a-share-with-everyone-read-signed-out",
      law: "SITES.FRAMES.FILES_MATCHES_VIEW",
      history: "everyone-doc-visible-to-bob-not-to-anon",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as FilesAccessObs), anonMatchesSpec: false } } : o)),
    },
    {
      name: "catches-a-share-with-everyone-that-counts-where-anyone-signs-in",
      law: "SITES.FRAMES.FILES_MATCHES_VIEW",
      history: "everyone-doc-inert-where-anyone-signs-in",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as FilesAccessObs), bobMatchesSpec: false } } : o)),
    },
  ],
});
