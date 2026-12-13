// Boundary & protocol verification helpers for `dev/oracles/security/signin-providers-laws.ts`.
// Pure helper module (no defineOracle), covering sign-in route branches, CSRF/session-end guards,
// OAuth issuer/token/verification boundaries (including email_verified:false refusal), and provider checks.

import * as Effect from "effect/Effect";
import { type Proven, withCaller } from "../../../gate/caller.ts";
import { ASK, SIGN_IN } from "../../../gate/core.ts";
import { Directory, NotAllowed } from "../../../server/directory/index.ts";
import { runOn, toWeb, type Route } from "../../../server/http.ts";
import { AuthApps } from "../../../server/identity/apps.ts";
import { SIGNED_OUT } from "../../../server/identity/caller.ts";
import { cookieName } from "../../../server/identity/cookies.ts";
import { Grants } from "../../../server/identity/grants.ts";
import { CALLBACK_PATH, memberships, PROVIDERS } from "../../../server/identity/providers.ts";
import { chooseSignIn, exchange, signInFailed, signOut, startIssuerSignIn, startSignIn } from "../../../server/identity/sign-in.ts";
import type { Platform } from "../../../server/platform.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";

const ORIGIN = "https://erga.example.com";
const NOW_T = 1_800_000_000_000;

function check(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`signin-providers-checks: ${msg}`);
}

export async function runRoute(route: Route, request: Request, platform: Platform): Promise<Response> {
  const r = await runOn(route, request, platform);
  if (!r) throw new Error("route returned nullish response");
  return toWeb(r);
}

function makePlatform(
  dir: Directory,
  ownMap: Map<string, unknown>,
  opts: {
    mode?: "oauth" | "gate";
    ghApp?: { clientId: string; secret: string };
    ggApp?: { clientId: string; secret: string };
    issuer?: { label: string; idp: Record<string, unknown>; exchange: (x: unknown) => Promise<unknown> } | null;
    grants?: Grants;
  } = {}
): Platform {
  const own = {
    get: async (k: string) => ownMap.get(k),
    put: async (k: string, v: unknown) => void ownMap.set(k, v),
    delete: async (k: string) => void ownMap.delete(k),
  };
  return {
    secret: "signin-checks-secret",
    dev: (u: URL) => u.hostname === "localhost",
    directory: dir,
    ...(opts.grants ? { grants: opts.grants } : {}),
    own,
    signIn:
      opts.mode === "gate"
        ? {
            mode: "gate",
            at: "alb",
            alb: {
              signer: "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga/0123456789abcdef",
              issuer: "https://idp.example.com",
              client: "sso-c",
            },
            // Decoy issuer property to catch `mode == "oauth" && mode.issuer` -> `||`
            ...(opts.issuer ? { issuer: opts.issuer } : {}),
          }
        : {
            mode: "oauth",
            apps: {
              github: opts.ghApp ?? { clientId: "Ov23liTestApp0001", secret: "sec-gh" },
              google: opts.ggApp ?? { clientId: "1234-abcdefgh.apps.googleusercontent.com", secret: "sec-gg" },
            },
            origins: { github: "https://gh.test", google: "https://gg.test" },
            issuer: opts.issuer ?? null,
            devLogin: "devboss",
            encryptionKey: "enc-key",
          },
    deploy: { app: null, domains: [], version: null },
    pagesDomain: () => "pages.example.com",
  } as unknown as Platform;
}

export async function checkSignInAndProvidersBoundaries(): Promise<void> {
  const realFetch = globalThis.fetch;
  try {
    // ------------------------------------------------------------------ 1. sign-in.ts route boundaries
    {
      const sql = memory();
      const dir = new Directory(sql, {
        admins: ["koomen"],
        providers: ["github", "google", "sso"],
      });
      await Effect.runPromise(
        dir.identities.createAccount(
          "ada",
          { provider: "github", subject: "101", handle: "ada", name: "Ada", emails: [{ email: "ada@example.com", verified: true }] },
          { role: "admin" }
        )
      );
      await Effect.runPromise(
        dir.identities.createAccount(
          "bob",
          { provider: "github", subject: "202", handle: "bob", name: "Bob", emails: [] },
          { role: "user" }
        )
      );
      const grants = new Grants(sql, dir);
      const ownMap = new Map<string, unknown>();

      // 1a. chooseSignIn: single provider preserves next + Cache-Control: no-store;
      //     no providers renders "No sign-in is on here.";
      //     document vs canceled vs plain chooser headings/leads.
      ownMap.set("auth:providers", { github: true, google: false });
      const pOne = makePlatform(dir, ownMap);
      const rOne = await runRoute(chooseSignIn, new Request(`${ORIGIN}/auth/sign-in?next=/ada/notes`), pOne);
      check(
        rOne.status === 302 &&
          rOne.headers.get("location") === "/auth/github?next=%2Fada%2Fnotes" &&
          rOne.headers.get("cache-control") === "no-store",
        "chooseSignIn single choice must preserve next and set Cache-Control: no-store"
      );

      const docRequest = `${ORIGIN}/auth/sign-in?open=document&next=%2Fada%2Fnotes%3Fedit`;
      const oneDoc = await runRoute(chooseSignIn, new Request(docRequest), pOne);
      check(
        oneDoc.status === 200 && (await oneDoc.text()).includes(`erga-bridge connect '${ORIGIN}/ada/notes?edit'`),
        "a document fetch must reach bridge instructions even with just one provider"
      );

      const browser = await runRoute(chooseSignIn, new Request(docRequest, { headers: { "Sec-Fetch-Mode": "navigate" } }), pOne);
      check(
        browser.status === 302 && browser.headers.get("location") === "/auth/github?next=%2Fada%2Fnotes%3Fedit",
        "a browser still goes straight to the only provider"
      );

      ownMap.set("auth:providers", { github: false, google: false });
      const rNone = await runRoute(chooseSignIn, new Request(`${ORIGIN}/auth/sign-in`), pOne);
      const noneHtml = await rNone.text();
      check(
        rNone.status === 200 && noneHtml.includes("<title>Sign in") && noneHtml.includes("No sign-in is on here."),
        "chooseSignIn with no active providers must show 'No sign-in is on here.'"
      );

      ownMap.set("auth:providers", { github: true, google: true });
      const rPlain = await runRoute(chooseSignIn, new Request(`${ORIGIN}/auth/sign-in`), pOne);
      const plainHtml = await rPlain.text();
      check(
        rPlain.status === 200 &&
          plainHtml.includes("<title>Sign in") &&
          plainHtml.includes("Sign in to Erga") &&
          plainHtml.includes('<span class="providers">') &&
          !plainHtml.includes("/llms.txt") &&
          !plainHtml.includes('class="asked"') &&
          !plainHtml.includes('class="said"'),
        "plain chooseSignIn must render title, provider buttons, and 'Sign in to Erga' without asked/said lead"
      );

      const rDoc = await runRoute(chooseSignIn, new Request(`${ORIGIN}/auth/sign-in?open=document&next=/ada/notes?q=1`), pOne);
      const docHtml = await rDoc.text();
      check(
        rDoc.status === 200 &&
          docHtml.includes("Sign in to open this document") &&
          !docHtml.includes("Sign in to Erga") &&
          docHtml.includes('<p class="asked">erga.example.com/ada/notes</p>') &&
          docHtml.includes('<main class="plain"><p class="agent-help">') &&
          docHtml.includes(`${ORIGIN}/llms.txt`) &&
          docHtml.includes(`erga-bridge connect '${ORIGIN}/ada/notes?q=1'`),
        "the bridge instructions come first and keep the query out of the address under the heading"
      );

      const quoted = encodeURIComponent("/ada/it's-here?edit&x=<b>");
      const special = await runRoute(chooseSignIn, new Request(`${ORIGIN}/auth/sign-in?open=document&next=${quoted}`), pOne);
      check(
        (await special.text()).includes(`<code>erga-bridge connect '${ORIGIN}/ada/it'\\''s-here?edit&amp;x=&lt;b&gt;'</code>`),
        "the address stays one shell argument and cannot insert markup"
      );

      const rDocCanceled = await runRoute(
        chooseSignIn,
        new Request(`${ORIGIN}/auth/sign-in?open=document&canceled=1&next=/ada/notes`),
        pOne
      );
      const cancelHtml = await rDocCanceled.text();
      check(
        rDocCanceled.status === 200 &&
          cancelHtml.includes("Sign in to Erga") &&
          cancelHtml.includes('class="said"') &&
          !cancelHtml.includes('class="asked"') &&
          !cancelHtml.includes("Sign in to open this document"),
        "canceled chooser must override open=document and show canceled message"
      );

      // signInFailed must keep title and try-again copy while hiding internal reason.
      const failResp = toWeb(signInFailed("hidden-secret"));
      const failHtml = await failResp.text();
      check(
        failResp.status === 400 &&
          failHtml.includes("Sign-in didn&#39;t work") &&
          failHtml.includes('href="/auth/sign-in"') &&
          !failHtml.includes("hidden-secret"),
        "signInFailed must render generic error page and never leak internal reason"
      );

      // 1b. startSignIn: providerOff WITH another provider on vs NO other provider on;
      //     ?app=test bypasses providerOff; ?app=pending bypasses providerOff and adds &x=pending;
      //     ?app=pending without pending app -> 404 "Nothing to test";
      //     dev mode uses ?as= OR falls back to devLogin (sets session cookies, not _edge/sign-in).
      ownMap.set("auth:providers", { github: false, google: true });
      const rOffWithOther = await runRoute(startSignIn("github"), new Request(`${ORIGIN}/auth/github?next=/docs`), pOne);
      const offOtherHtml = await rOffWithOther.text();
      check(
        rOffWithOther.status === 403 &&
          offOtherHtml.includes('href="/auth/sign-in?next=%2Fdocs"') &&
          !offOtherHtml.includes("An admin turns it on"),
        "providerOff with another provider on must offer /auth/sign-in?next="
      );

      ownMap.set("auth:providers", { github: false, google: false });
      const rOffAlone = await runRoute(startSignIn("github"), new Request(`${ORIGIN}/auth/github?next=/docs`), pOne);
      const offAloneHtml = await rOffAlone.text();
      check(
        rOffAlone.status === 403 &&
          offAloneHtml.includes("An admin turns it on at /admin/auth.") &&
          !offAloneHtml.includes('href="/auth/sign-in'),
        "providerOff with no other provider on must direct admin to /admin/auth"
      );

      const rOffTest = await runRoute(startSignIn("github"), new Request(`${ORIGIN}/auth/github?app=test&next=/docs`), pOne);
      check(
        rOffTest.status === 302 &&
          rOffTest.headers.get("location") === `${SIGN_IN}?idp=github&next=%2Fdocs` &&
          rOffTest.headers.get("cache-control") === "no-store",
        "startSignIn ?app=test must bypass providerOff and redirect without &x=pending"
      );

      const rPendMissing = await runRoute(startSignIn("github"), new Request(`${ORIGIN}/auth/github?app=pending`), pOne);
      check(
        rPendMissing.status === 404 && (await rPendMissing.text()).includes("Nothing to test"),
        "startSignIn ?app=pending without pending app must return 404 'Nothing to test'"
      );

      await Effect.runPromise(
        new AuthApps(pOne.own, "enc-key").keep(
          "github",
          "pending",
          { clientId: "Ov23liPending0002", secret: "p".repeat(24) },
          { login: "ada" }
        )
      );
      const rPendOk = await runRoute(startSignIn("github"), new Request(`${ORIGIN}/auth/github?app=pending&next=/docs`), pOne);
      check(
        rPendOk.status === 302 &&
          rPendOk.headers.get("location") === `${SIGN_IN}?idp=github&next=%2Fdocs&x=pending` &&
          rPendOk.headers.get("cache-control") === "no-store",
        "startSignIn ?app=pending with pending app must redirect with &x=pending and no-store"
      );

      // Dev host: with ?as=ada vs default devLogin (no ?as=), both sign in locally (not /_edge/sign-in) with exact sub in cookie.
      const cookieSub = (r: Response): string | null => {
        for (const c of r.headers.getSetCookie()) {
          const val = c.split(";")[0]?.split("=")[1];
          const parts = val?.split(".");
          if (!parts || parts.length !== 3) continue;
          try {
            const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as { p?: string; sub?: string };
            if (payload.p === "dev" && typeof payload.sub === "string") return payload.sub;
          } catch {}
        }
        return null;
      };
      const rDevAs = await runRoute(startSignIn("github"), new Request("http://localhost:4712/auth/github?as=ada&next=/docs"), pOne);
      const rDevDef = await runRoute(startSignIn("github"), new Request("http://localhost:4712/auth/github?next=/docs"), pOne);
      check(
        rDevAs.status === 302 &&
          rDevAs.headers.get("location") === "/docs" &&
          cookieSub(rDevAs) === "ada" &&
          rDevDef.status === 302 &&
          rDevDef.headers.get("location") === "/docs" &&
          cookieSub(rDevDef) === "devboss",
        `startSignIn on dev host must sign in locally using ?as= or devLogin fallback (got ${cookieSub(rDevAs)} / ${cookieSub(rDevDef)})`
      );

      // 1c. startIssuerSignIn sets Cache-Control: no-store.
      const pOidc = makePlatform(dir, ownMap, {
        issuer: {
          label: "Corp",
          idp: {},
          exchange: async () => ({ p: "oidc", sub: "oidc-1", email: "ada@example.com", name: "Ada" }),
        },
      });
      const rOidc = await runRoute(startIssuerSignIn, new Request(`${ORIGIN}/auth/oidc?next=/docs`), pOidc);
      check(
        rOidc.status === 302 &&
          rOidc.headers.get("location") === `${SIGN_IN}?idp=oidc&next=%2Fdocs` &&
          rOidc.headers.get("cache-control") === "no-store",
        "startIssuerSignIn must redirect to idp=oidc with Cache-Control: no-store"
      );

      // 1d. exchange():
      //     - OIDC success in oauth mode returns identity
      //     - OIDC idp in gate mode (even with decoy issuer) -> 404
      //     - GitHub idp when oauth issuer is present -> runs GitHub, NOT OIDC
      //     - Unknown idp in oauth mode -> 404; GitHub idp in gate mode -> 404
      //     - Missing active app -> 503; missing pending app -> 404
      //     - Pending test sign-in uses pending clientId, handles all failure reason fallbacks (who null, error only, empty token, error_description),
      //       records testedSignIn, and promotes pending on admin success (while normal sign-in does NOT promote pending)
      //     - A Google sign-in with no refresh token goes on: nothing sends it round for consent
      const rOidcEx = await runOn(
        exchange({ do: "exchange", idp: "oidc", code: "c", redirect: `${ORIGIN}/cb`, verifier: "v", next: "/docs", x: "" }),
        new Request(`${ORIGIN}/_edge/callback`),
        pOidc
      );
      check("identity" in rOidcEx, "OIDC exchange success must return identity");

      const pGateDecoy = makePlatform(dir, ownMap, {
        mode: "gate",
        issuer: { label: "Decoy", idp: {}, exchange: async () => ({ p: "oidc", sub: "x", email: "", name: "X" }) },
      });
      const rGateOidc = toWeb(
        (await runOn(
          exchange({ do: "exchange", idp: "oidc", code: "c", redirect: `${ORIGIN}/cb`, verifier: "v", next: "/", x: "" }),
          new Request(`${ORIGIN}/_edge/callback`),
          pGateDecoy
        )) as never
      );
      const rGateGh = toWeb(
        (await runOn(
          exchange({ do: "exchange", idp: "github", code: "c", redirect: `${ORIGIN}/cb`, verifier: "v", next: "/", x: "" }),
          new Request(`${ORIGIN}/_edge/callback`),
          pGateDecoy
        )) as never
      );
      const rBogusIdp = toWeb(
        (await runOn(
          exchange({ do: "exchange", idp: "bogus", code: "c", redirect: `${ORIGIN}/cb`, verifier: "v", next: "/", x: "" }),
          new Request(`${ORIGIN}/_edge/callback`),
          pOidc
        )) as never
      );
      check(
        rGateOidc.status === 404 && rGateGh.status === 404 && rBogusIdp.status === 404,
        "exchange must return 404 in gate mode (even with decoy issuer) and for unknown idp"
      );

      // GitHub exchange when OIDC issuer is present must route to GitHub (not OIDC).
      let seenClientId = "";
      globalThis.fetch = (async (u: unknown, init?: RequestInit) => {
        if (String(u).includes("/access_token")) {
          seenClientId = (JSON.parse(String(init?.body ?? "{}")) as { client_id?: string }).client_id ?? "";
          return Response.json({ access_token: "gho_ok" });
        }
        return Response.json({ id: 101, login: "ada", name: "Ada" });
      }) as unknown as typeof fetch;
      ownMap.set("auth:providers", { github: true, google: true });
      const rGhWithOidc = await runOn(
        exchange({ do: "exchange", idp: "github", code: "c", redirect: `${ORIGIN}/cb`, verifier: "v", next: "/docs", x: "" }),
        new Request(`${ORIGIN}/_edge/callback`),
        pOidc
      );
      // Normal (non-pending) sign-in must use active clientId and MUST NOT consume pending app (even if pending shares active's clientId!).
      const pendingStillThere = (await new AuthApps(pOidc.own, "enc-key").read("github")).pending;
      check(
        "identity" in rGhWithOidc && seenClientId === "Ov23liTestApp0001" && pendingStillThere?.clientId === "Ov23liPending0002",
        "non-pending exchange must use active app, not OIDC issuer, and leave pending app untouched"
      );
      {
        const sameIdOwn = new Map<string, unknown>([["auth:providers", { github: true, google: true }]]);
        const pSameId = makePlatform(dir, sameIdOwn);
        const sameApps = new AuthApps(pSameId.own, "enc-key");
        await Effect.runPromise(
          sameApps.keep("github", "pending", { clientId: "Ov23liTestApp0001", secret: "r".repeat(24) }, { login: "ada" })
        );
        const rNormalSame = await runOn(
          exchange({ do: "exchange", idp: "github", code: "c", redirect: `${ORIGIN}/cb`, verifier: "v", next: "/docs", x: "" }),
          new Request(`${ORIGIN}/_edge/callback`),
          pSameId
        );
        check(
          "identity" in rNormalSame && (await sameApps.read("github")).pending?.clientId === "Ov23liTestApp0001",
          "normal non-pending sign-in must never promote a pending app sharing the active clientId"
        );
        // Non-pending token failure must render generic signInFailed page (NOT "Test sign-in failed") and NOT record pending.test.
        globalThis.fetch = (async () => Response.json({ error: "bad_verification_code" })) as unknown as typeof fetch;
        const rNormFail = toWeb(
          (await runOn(
            exchange({ do: "exchange", idp: "github", code: "c", redirect: `${ORIGIN}/cb`, verifier: "v", next: "/", x: "" }),
            new Request(`${ORIGIN}/_edge/callback`),
            pSameId
          )) as never
        );
        const normFailHtml = await rNormFail.text();
        check(
          rNormFail.status === 400 &&
            normFailHtml.includes("Sign-in didn&#39;t work") &&
            !normFailHtml.includes("Test sign-in failed") &&
            (await sameApps.read("github")).pending?.test === undefined,
          "non-pending token failure must render generic failure page and never touch pending.test"
        );
      }

      // Missing active app -> 503; missing pending app -> 404.
      const emptyOwn = new Map<string, unknown>();
      const pNoApp = makePlatform(dir, emptyOwn, { ghApp: { clientId: "", secret: "" }, ggApp: { clientId: "", secret: "" } });
      const rNoActive = toWeb(
        (await runOn(
          exchange({ do: "exchange", idp: "github", code: "c", redirect: `${ORIGIN}/cb`, verifier: "v", next: "/", x: "" }),
          new Request(`${ORIGIN}/_edge/callback`),
          pNoApp
        )) as never
      );
      const rNoPending = toWeb(
        (await runOn(
          exchange({ do: "exchange", idp: "github", code: "c", redirect: `${ORIGIN}/cb`, verifier: "v", next: "/", x: "pending" }),
          new Request(`${ORIGIN}/_edge/callback`),
          pNoApp
        )) as never
      );
      check(rNoActive.status === 503 && rNoPending.status === 404, "exchange with missing active/pending app must return 503/404");

      // Pending test failures: capture exact recorded reason for all 4 fallbacks (who null, error_description, error only, empty).
      const appsHelper = new AuthApps(pOidc.own, "enc-key");
      const testFailureCases: { tokResp: unknown; whoResp: unknown; expectSubstr: string }[] = [
        { tokResp: { access_token: "t1" }, whoResp: {}, expectSubstr: "it didn't say who signed in" },
        { tokResp: { error: "bad_code", error_description: "desc-wins" }, whoResp: {}, expectSubstr: "desc-wins" },
        { tokResp: { error: "only_err" }, whoResp: {}, expectSubstr: "only_err" },
        { tokResp: {}, whoResp: {}, expectSubstr: "no reason given" },
      ];
      for (const tc of testFailureCases) {
        globalThis.fetch = (async (u: unknown, init?: RequestInit) => {
          if (String(u).includes("/access_token")) {
            seenClientId = (JSON.parse(String(init?.body ?? "{}")) as { client_id?: string }).client_id ?? "";
            return Response.json(tc.tokResp);
          }
          return Response.json(tc.whoResp);
        }) as unknown as typeof fetch;
        const rFail = toWeb(
          (await runOn(
            exchange({ do: "exchange", idp: "github", code: "c", redirect: `${ORIGIN}/cb`, verifier: "v", next: "/", x: "pending" }),
            new Request(`${ORIGIN}/_edge/callback`),
            pOidc
          )) as never
        );
        const fText = await rFail.text();
        const rec = (await appsHelper.read("github")).pending?.test;
        check(
          rFail.status === 400 &&
            seenClientId === "Ov23liPending0002" &&
            fText.includes("Test sign-in failed") &&
            rec?.ok === false &&
            (rec.error ?? "").includes(tc.expectSubstr),
          `pending test failure must record provider error '${tc.expectSubstr}' (got ${JSON.stringify(rec)})`
        );
      }

      // Pending test success as admin promotes pending app to active (kills `testing ? tested : undefined -> undefined`).
      globalThis.fetch = (async (u: unknown) =>
        String(u).includes("/access_token")
          ? Response.json({ access_token: "gho_ok" })
          : Response.json({ id: 101, login: "ada", name: "Ada" })) as unknown as typeof fetch;
      const rPromoted = await runOn(
        exchange({ do: "exchange", idp: "github", code: "c", redirect: `${ORIGIN}/cb`, verifier: "v", next: "/admin/auth", x: "pending" }),
        new Request(`${ORIGIN}/_edge/callback`),
        pOidc
      );
      const afterPromote = await appsHelper.read("github");
      check(
        "identity" in rPromoted && afterPromote.active?.clientId === "Ov23liPending0002" && afterPromote.pending === null,
        "admin pending test sign-in must promote pending app to active"
      );

      // A Google sign-in that brought no refresh token is not sent round for consent.
      globalThis.fetch = (async (u: unknown) =>
        String(u).endsWith("/token")
          ? Response.json({ access_token: "gtok" })
          : Response.json({ sub: "g-no-email", name: "NoMail" })) as unknown as typeof fetch;
      const rNoToken = await runOn(
        exchange({ do: "exchange", idp: "google", code: "c", redirect: `${ORIGIN}/cb`, verifier: "v", next: "/docs", x: "" }),
        new Request(`${ORIGIN}/_edge/callback`),
        pOidc
      );
      check(
        "identity" in rNoToken || !(toWeb(rNoToken as never).headers.get("location") ?? "").includes("x=consent"),
        "a Google sign-in with no refresh token must not be sent to consent"
      );

      // 1e. signOut security boundaries:
      //     - Cross-site confirm page renders title, button copy, and /auth/logout form action
      //     - Same-site POST by an AGENT (session!=null, who.kind==="agent") must NOT end user's browser sessions!
      //     - Same-site POST by an anonymous or unknown person (session===null) must NOT end sessions or crash!
      //     - Same-site POST on prod host does NOT set SIGNED_OUT cookie; on dev host DOES set SIGNED_OUT=1 cookie!
      let endCalls = 0;
      const origEnd = dir.users.endSessions.bind(dir.users);
      dir.users.endSessions = async (login: string, at: number) => {
        endCalls++;
        return origEnd(login, at);
      };
      const pWithGrants = makePlatform(dir, ownMap, { grants });
      const agentGrant = await Effect.runPromise(
        grants.make({ login: "ada", provider: "github", subject: "101" }, "cli", { scope: "documents" })
      );

      const rCross = await runRoute(
        signOut,
        new Request(`${ORIGIN}/auth/logout`, { headers: { "sec-fetch-site": "cross-site" } }),
        pWithGrants
      );
      const crossHtml = await rCross.text();
      check(
        rCross.status === 200 &&
          crossHtml.includes("<title>Sign out") &&
          crossHtml.includes("Sign out of Erga") &&
          crossHtml.includes('action="/auth/logout"'),
        "cross-site signOut must render confirmation form for /auth/logout"
      );

      const agentCaller: Proven = { kind: "agent", p: "github", sub: "101", g: agentGrant.id };
      const rAgentOut = await runRoute(
        signOut,
        withCaller(new Request(`${ORIGIN}/auth/logout`, { method: "POST", headers: { origin: ORIGIN } }), agentCaller),
        pWithGrants
      );
      check(rAgentOut.status === 200 && endCalls === 0, "agent token calling /auth/logout must NOT end person's browser sessions");

      const rAnonOut = await runRoute(
        signOut,
        new Request(`${ORIGIN}/auth/logout`, { method: "POST", headers: { origin: ORIGIN } }),
        pWithGrants
      );
      const unkPerson: Proven = { kind: "person", p: "github", sub: "99999", email: "", name: "Ghost", i: NOW_T, e: NOW_T / 1000 + 3600 };
      const rUnkOut = await runRoute(
        signOut,
        withCaller(new Request(`${ORIGIN}/auth/logout`, { method: "POST", headers: { origin: ORIGIN } }), unkPerson),
        pWithGrants
      );
      check(rAnonOut.status === 200 && rUnkOut.status === 200 && endCalls === 0, "anonymous/unknown signOut must not call endSessions");

      const adaCaller: Proven = { kind: "person", p: "github", sub: "101", email: "", name: "Ada", i: NOW_T, e: NOW_T / 1000 + 3600 };
      const rProdOut = await runRoute(
        signOut,
        withCaller(new Request(`${ORIGIN}/auth/logout`, { method: "POST", headers: { origin: ORIGIN } }), adaCaller),
        pWithGrants
      );
      const prodOutHtml = await rProdOut.text();
      const prodCookies = rProdOut.headers.getSetCookie().join(";");
      check(
        rProdOut.status === 200 &&
          rProdOut.headers.get(ASK) === "out" &&
          endCalls === 1 &&
          prodOutHtml.includes("<title>Signing out") &&
          !prodCookies.includes(`${SIGNED_OUT}=`),
        "prod same-site signOut must ask out, end sessions, render Signing out, and NOT set SIGNED_OUT cookie"
      );

      const devOutReq = withCaller(
        new Request("http://localhost:4712/auth/logout", { method: "POST", headers: { origin: "http://localhost:4712" } }),
        adaCaller
      );
      const rDevOut = await runRoute(signOut, devOutReq, pWithGrants);
      const devCookies = rDevOut.headers.getSetCookie().join(";");
      check(
        rDevOut.status === 200 && devCookies.includes(`${cookieName(devOutReq, SIGNED_OUT)}=1`),
        `dev same-site signOut must set ${cookieName(devOutReq, SIGNED_OUT)}=1 cookie (got ${devCookies})`
      );
    }

    // ------------------------------------------------------------------ 2. providers.ts boundaries
    {
      const ghApp = { clientId: "Ov23liTestApp0001", secret: "sec-gh" };
      const ggApp = { clientId: "1234-abcdefgh.apps.googleusercontent.com", secret: "sec-gg" };

      // 2a. answerIn Error vs non-Error throw + timeout on both GitHub & Google, plus default fetch & custom origin on check().
      const errFetch = (async () => {
        throw new Error("boom-net");
      }) as unknown as typeof fetch;
      const ghErr = await PROVIDERS.github.check(ghApp, { fetch: errFetch });
      const nonErrFetch = (async () => {
        throw "raw-net-err";
      }) as unknown as typeof fetch;
      const ghNonErr = await PROVIDERS.github.check(ghApp, { fetch: nonErrFetch });
      const ggNonErr = await PROVIDERS.google.check(ggApp, { fetch: nonErrFetch });
      check(
        ghErr.state === "unknown" &&
          ghErr.summary.includes("(boom-net)") &&
          ghNonErr.state === "unknown" &&
          ghNonErr.summary.includes("raw-net-err") &&
          ggNonErr.state === "unknown" &&
          ggNonErr.summary.includes("raw-net-err"),
        "provider.check must preserve Error.message and wrap non-Error throws via String(e)"
      );

      const hangFetch = ((_u: unknown, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => rej(new Error("aborted")));
        })) as unknown as typeof fetch;
      const ghTimeout = await PROVIDERS.github.check(ghApp, { fetch: hangFetch, timeoutMs: 15 });
      const ggTimeout = await PROVIDERS.google.check(ggApp, { fetch: hangFetch, timeoutMs: 15 });
      check(
        ghTimeout.state === "unknown" &&
          ghTimeout.summary.includes("didn't answer the check in time") &&
          ggTimeout.state === "unknown" &&
          ggTimeout.summary.includes("didn't answer the check in time"),
        "provider.check must honor timeoutMs and return timeout unknown summary"
      );

      // Custom origin + default globalThis.fetch + exact request headers/methods on github.check and google.check.
      const seenReqs: { url: string; method: string; accept: string | null; ct: string | null; ua: string | null }[] = [];
      globalThis.fetch = (async (u: unknown, init?: RequestInit) => {
        const h = new Headers(init?.headers);
        seenReqs.push({
          url: String(u),
          method: init?.method ?? "GET",
          accept: h.get("accept"),
          ct: h.get("content-type"),
          ua: h.get("user-agent"),
        });
        return Response.json({ error: String(u).includes("gh.test") ? "bad_verification_code" : "invalid_grant" });
      }) as unknown as typeof fetch;
      const ghDefFetch = await PROVIDERS.github.check(ghApp, { origin: "https://gh.test" });
      const ggDefFetch = await PROVIDERS.google.check(ggApp, { origin: "https://gg.test" });
      check(
        ghDefFetch.state === "working" &&
          ghDefFetch.summary.includes("GitHub accepts") &&
          ggDefFetch.state === "working" &&
          ggDefFetch.summary.includes("Google accepts") &&
          seenReqs.length === 2 &&
          seenReqs[0]!.url === "https://gh.test/login/oauth/access_token" &&
          seenReqs[0]!.method === "POST" &&
          seenReqs[0]!.accept === "application/json" &&
          seenReqs[0]!.ct === "application/json" &&
          seenReqs[0]!.ua === "Erga" &&
          seenReqs[1]!.url === "https://gg.test/token" &&
          seenReqs[1]!.method === "POST" &&
          seenReqs[1]!.accept === "application/json" &&
          seenReqs[1]!.ct === "application/x-www-form-urlencoded",
        "check() must use custom origin, default fetch, and exact POST headers"
      );

      // Detailed summary/reasons/branch checks for every GitHub & Google check() outcome (including 400 fallback & Not Found body).
      const fOf = (r: Response) => (async () => r) as unknown as typeof fetch;
      const ghNoId = await PROVIDERS.github.check({ clientId: "", secret: "" });
      const ghBodyNotFound = await PROVIDERS.github.check(ghApp, { fetch: fOf(Response.json({ error: "Not Found" })) });
      const ghWrongSec = await PROVIDERS.github.check(ghApp, { fetch: fOf(Response.json({ error: "incorrect_client_credentials" })) });
      const ghNoSec = await PROVIDERS.github.check(
        { clientId: ghApp.clientId, secret: "" },
        { fetch: fOf(Response.json({ error: "incorrect_client_credentials" })) }
      );
      const gh429 = await PROVIDERS.github.check(ghApp, { fetch: fOf(new Response("{}", { status: 429 })) });
      const gh500 = await PROVIDERS.github.check(ghApp, { fetch: fOf(new Response("{}", { status: 500 })) });
      const gh400Desc = await PROVIDERS.github.check(ghApp, {
        fetch: fOf(Response.json({ error: "odd_err", error_description: "odd detail" }, { status: 400 })),
      });
      const gh400Plain = await PROVIDERS.github.check(ghApp, { fetch: fOf(new Response("{}", { status: 400 })) });
      check(
        ghNoId.summary.includes("No GitHub OAuth app") &&
          ghNoId.reasons[0] === "No client ID." &&
          ghBodyNotFound.state === "misconfigured" &&
          ghBodyNotFound.summary.includes("GitHub has no OAuth app") &&
          ghBodyNotFound.reasons.length === 1 &&
          ghWrongSec.summary === "The client secret is wrong." &&
          ghWrongSec.reasons[0]!.includes("Generate a new one") &&
          ghNoSec.summary === "The app has no client secret here." &&
          ghNoSec.reasons[0] === "The client ID is right, but there is no client secret." &&
          gh429.summary.includes("couldn't check the app now (429)") &&
          gh500.summary.includes("couldn't check the app now (500)") &&
          gh400Desc.state === "unknown" &&
          gh400Desc.summary.includes('"odd_err"') &&
          gh400Desc.reasons[0] === "odd detail" &&
          gh400Plain.state === "unknown" &&
          gh400Plain.summary.includes("status 400") &&
          gh400Plain.reasons.length === 0,
        "github.check summaries and reasons failed"
      );

      const ggNoId = await PROVIDERS.google.check({ clientId: "", secret: "" });
      const ggNotFound = await PROVIDERS.google.check(ggApp, {
        fetch: fOf(Response.json({ error: "invalid_client", error_description: "The OAuth client was not found." })),
      });
      const ggWrongSec = await PROVIDERS.google.check(ggApp, {
        fetch: fOf(Response.json({ error: "invalid_client", error_description: "Unauthorized" })),
      });
      const ggNoSec = await PROVIDERS.google.check(
        { clientId: ggApp.clientId, secret: "" },
        { fetch: fOf(Response.json({ error: "invalid_client" })) }
      );
      const gg429 = await PROVIDERS.google.check(ggApp, { fetch: fOf(new Response("{}", { status: 429 })) });
      const gg500 = await PROVIDERS.google.check(ggApp, { fetch: fOf(new Response("{}", { status: 500 })) });
      const gg400Desc = await PROVIDERS.google.check(ggApp, {
        fetch: fOf(Response.json({ error: "odd_g", error_description: "g detail" }, { status: 400 })),
      });
      const gg400Plain = await PROVIDERS.google.check(ggApp, { fetch: fOf(new Response("{}", { status: 400 })) });
      check(
        ggNoId.summary.includes("No Google OAuth client") &&
          ggNoId.reasons[0] === "No client ID." &&
          ggNotFound.summary.includes("Google has no OAuth client") &&
          ggNotFound.reasons.length === 1 &&
          ggWrongSec.summary === "The client secret is wrong." &&
          ggWrongSec.reasons[0]!.includes("Google Cloud Console") &&
          ggNoSec.summary === "The client has no secret here." &&
          ggNoSec.reasons[0] === "The client ID is right, but there is no client secret." &&
          gg429.summary.includes("couldn't check the client now (429)") &&
          gg500.summary.includes("couldn't check the client now (500)") &&
          gg400Desc.state === "unknown" &&
          gg400Desc.summary.includes('"odd_g"') &&
          gg400Desc.reasons[0] === "g detail" &&
          gg400Plain.state === "unknown" &&
          gg400Plain.summary.includes("status 400") &&
          gg400Plain.reasons.length === 0,
        "google.check summaries and reasons failed"
      );

      // 2b. memberships non-array JSON returns [], network fail returns null; default production URLs (origin=null) for GitHub & Google.
      const seenUrls: { url: string; method: string; accept: string | null; ct: string | null; ua: string | null; auth: string | null }[] =
        [];
      globalThis.fetch = (async (u: unknown, init?: RequestInit) => {
        const h = new Headers(init?.headers);
        seenUrls.push({
          url: String(u),
          method: init?.method ?? "GET",
          accept: h.get("accept"),
          ct: h.get("content-type"),
          ua: h.get("user-agent"),
          auth: h.get("authorization"),
        });
        if (String(u).includes("/memberships/orgs")) return Response.json({ not: "an-array" });
        if (String(u).endsWith("/user")) return Response.json({ id: 7, login: "Ada", name: "   " });
        if (String(u).endsWith("/userinfo"))
          return Response.json({ sub: "g-7", email: "a@example.com", email_verified: false, name: "  " });
        return Response.json({ access_token: "ok-tok" });
      }) as unknown as typeof fetch;

      const nonArrM = await memberships("https://api.github.com", "tok");
      const ghProdWho = await PROVIDERS.github.who(null, "tok", { groups: false });
      const ggProdWhoUnverified = await PROVIDERS.google.who(null, "tok", { groups: false });
      const ghProdTok = await PROVIDERS.github.token(null, ghApp, "c", `${ORIGIN}/cb`, "v");
      const ggProdTok = await PROVIDERS.google.token(null, ggApp, "c", `${ORIGIN}/cb`, "v");
      check(
        Array.isArray(nonArrM) &&
          nonArrM.length === 0 &&
          ghProdWho !== null &&
          ghProdWho.provider === "github" &&
          ghProdWho.name === null &&
          ghProdWho.groups === null &&
          ggProdWhoUnverified !== null &&
          ggProdWhoUnverified.provider === "google" &&
          ggProdWhoUnverified.name === null &&
          ggProdWhoUnverified.emails.length === 1 &&
          ggProdWhoUnverified.emails[0]!.verified === false &&
          ghProdTok.access_token === "ok-tok" &&
          ggProdTok.access_token === "ok-tok" &&
          seenUrls[1]!.url === "https://api.github.com/user" &&
          seenUrls[2]!.url === "https://openidconnect.googleapis.com/v1/userinfo" &&
          seenUrls[2]!.accept === "application/json" &&
          seenUrls[3]!.url === "https://github.com/login/oauth/access_token" &&
          seenUrls[3]!.method === "POST" &&
          seenUrls[3]!.accept === "application/json" &&
          seenUrls[3]!.ct === "application/json" &&
          seenUrls[3]!.ua === "Erga" &&
          seenUrls[4]!.url === "https://oauth2.googleapis.com/token" &&
          seenUrls[4]!.ct === "application/x-www-form-urlencoded",
        "production default URLs, headers, unverified Google email, and null name/groups checks failed"
      );

      // 2c. Google email_verified === true (boolean) vs missing email (handle falls back to sub, emails=[]);
      //     GitHub who rejects non-number id or missing login; token handles non-object JSON & network error.
      globalThis.fetch = (async () =>
        Response.json({ sub: "g-bool", email: "b@example.com", email_verified: true, name: "Bool" })) as unknown as typeof fetch;
      const ggBoolVer = await PROVIDERS.google.who("https://gg.test", "tok", { groups: false });
      globalThis.fetch = (async () => Response.json({ sub: "g-nomail", name: "NoMail" })) as unknown as typeof fetch;
      const ggNoMail = await PROVIDERS.google.who("https://gg.test", "tok", { groups: false });
      globalThis.fetch = (async () => Response.json({ id: "str-id", login: "ada" })) as unknown as typeof fetch;
      const ghStrId = await PROVIDERS.github.who("https://gh.test", "tok", { groups: false });
      globalThis.fetch = (async () => Response.json({ id: 5, login: "" })) as unknown as typeof fetch;
      const ghNoLogin = await PROVIDERS.github.who("https://gh.test", "tok", { groups: false });
      globalThis.fetch = (async () => new Response("null", { status: 200 })) as unknown as typeof fetch;
      const ghNullTok = await PROVIDERS.github.token("https://gh.test", ghApp, "c", `${ORIGIN}/cb`, "v");
      const ggNullTok = await PROVIDERS.google.token("https://gg.test", ggApp, "c", `${ORIGIN}/cb`, "v");
      globalThis.fetch = (async () => {
        throw new Error("dns-fail");
      }) as unknown as typeof fetch;
      const ghUnreach = await PROVIDERS.github.token("https://gh.test", ghApp, "c", `${ORIGIN}/cb`, "v");
      const ggUnreach = await PROVIDERS.google.token("https://gg.test", ggApp, "c", `${ORIGIN}/cb`, "v");
      check(
        ggBoolVer?.emails[0]?.verified === true &&
          ggBoolVer.name === "Bool" &&
          ggNoMail?.handle === "g-nomail" &&
          ggNoMail.emails.length === 0 &&
          ghStrId === null &&
          ghNoLogin === null &&
          ghNullTok.error === "bad_response" &&
          ggNullTok.error === "bad_response" &&
          ghUnreach.error === "unreachable" &&
          ghUnreach.error_description === "dns-fail" &&
          ggUnreach.error === "unreachable" &&
          ggUnreach.error_description === "dns-fail",
        "who/token validation boundaries failed"
      );

      // 2d. GitHub manifest.of full shape + manifest.values security boundaries (invalid code never calls fetch, POST method, non-ok/missing fields refused).
      const man = PROVIDERS.github.manifest!.of(ORIGIN, `${ORIGIN}/back`);
      check(
        Array.isArray(man.callback_urls) &&
          man.callback_urls.length === 1 &&
          man.callback_urls[0] === `${ORIGIN}${CALLBACK_PATH}` &&
          man.request_oauth_on_install === false &&
          (man.hook_attributes as { active?: boolean }).active === false,
        "github.manifest.of callback_urls/flags failed"
      );

      let manFetches = 0;
      let manMethod = "";
      globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
        manFetches++;
        manMethod = init?.method ?? "GET";
        return Response.json({ client_id: "Iv1.ok", client_secret: "sec-ok" });
      }) as unknown as typeof fetch;
      const badMan = await PROVIDERS.github.manifest!.values("https://gh.test", "../bad");
      check(
        typeof badMan === "string" && badMan.length > 0 && manFetches === 0,
        "manifest.values must reject bad code before calling fetch"
      );

      const okMan = await PROVIDERS.github.manifest!.values("https://gh.test", "validcode_1234");
      check(typeof okMan === "object" && manMethod === "POST", "manifest.values must use POST");

      for (const [badFn, expectSub] of [
        [
          async () => new Response(JSON.stringify({ client_id: "Iv1.ok", client_secret: "sec-ok", message: "bad man" }), { status: 400 }),
          "(bad man)",
        ],
        [async () => new Response(JSON.stringify({ client_id: "Iv1.ok" }), { status: 502 }), "(502)"],
        [async () => Response.json({ client_secret: "sec-ok" }), "(200)"],
        [
          async () => {
            throw new Error("net");
          },
          "(no answer)",
        ],
      ] as [() => Promise<Response>, string][]) {
        globalThis.fetch = badFn as unknown as typeof fetch;
        const r = await PROVIDERS.github.manifest!.values("https://gh.test", "validcode_1234");
        check(
          typeof r === "string" && r.includes("GitHub did not give") && r.includes(expectSub),
          `manifest.values must refuse non-ok/incomplete credentials with ${expectSub} (got ${String(r)})`
        );
      }

      // 2e. GitHub lookup: Basic Auth only when BOTH clientId & secret present; rate-limit 403/429 + remaining=0 + reset formatting vs generic failure.
      let lookupAuth: string | null = null;
      globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
        lookupAuth = new Headers(init?.headers).get("authorization");
        return Response.json({ id: 42, login: "ada", type: "User" });
      }) as unknown as typeof fetch;
      await Effect.runPromise(PROVIDERS.github.lookup!("https://gh.test", ghApp, "ada"));
      check(
        lookupAuth === `Basic ${btoa(`${ghApp.clientId}:${ghApp.secret}`)}`,
        "lookup must send Basic auth when app has clientId and secret"
      );
      await Effect.runPromise(PROVIDERS.github.lookup!("https://gh.test", { clientId: ghApp.clientId, secret: "" }, "ada"));
      check(lookupAuth === null, "lookup must omit Basic auth when secret is empty");
      await Effect.runPromise(PROVIDERS.github.lookup!("https://gh.test", null, "ada"));
      check(lookupAuth === null, "lookup must omit Basic auth when app is null");

      const lookupErr = async (fn: () => Promise<Response>): Promise<string> => {
        globalThis.fetch = fn as unknown as typeof fetch;
        try {
          await Effect.runPromise(PROVIDERS.github.lookup!("https://gh.test", ghApp, "ada"));
          return "";
        } catch (e) {
          check(e instanceof NotAllowed, "lookup error must be NotAllowed");
          return (e as NotAllowed).message;
        }
      };
      const rlWithReset = await lookupErr(
        async () => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" } })
      );
      const rl429NoReset = await lookupErr(async () => new Response("{}", { status: 429, headers: { "x-ratelimit-remaining": "0" } }));
      const err403NotRl = await lookupErr(async () => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "5" } }));
      const err500 = await lookupErr(async () => new Response("{}", { status: 500 }));
      const errNet = await lookupErr(async () => {
        throw new Error("offline");
      });
      check(
        rlWithReset.includes("2027-01-15 08:00 UTC") &&
          rl429NoReset === "GitHub's rate limit stops this lookup: try again in an hour." &&
          err403NotRl.includes('GitHub didn\'t answer for "ada" (status 403)') &&
          err500.includes('GitHub didn\'t answer for "ada" (status 500)') &&
          errNet.includes('GitHub didn\'t answer for "ada" (no answer)'),
        `lookup error messages failed: ${JSON.stringify({ rlWithReset, rl429NoReset, err403NotRl, err500, errNet })}`
      );
    }
  } finally {
    globalThis.fetch = realFetch;
  }
}
