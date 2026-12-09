// Erga Security Oracle 4b: Sign-In, Exchange, SSO, Sign-Out & OAuth Providers.
// Owns: server/identity/sign-in.ts, server/identity/providers.ts.

import { Arbitrary, Schema } from "effect";
import { type Proven, withCaller } from "../../../gate/caller.ts";
import { ASK, SIGN_IN } from "../../../gate/core.ts";
import { Directory, NotAllowed } from "../../../server/directory/index.ts";
import { respond, runOn, toWeb } from "../../../server/http.ts";
import { AuthApps } from "../../../server/identity/apps.ts";
import { memberships, providerOf, PROVIDERS } from "../../../server/identity/providers.ts";
import {
  chooseSignIn,
  exchange,
  signedOutPage,
  signInFailed,
  signOut,
  ssoSignIn,
  startIssuerSignIn,
  startSignIn,
} from "../../../server/identity/sign-in.ts";
import type { Platform } from "../../../server/platform.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";

const con = <H>(name: string, _enters: readonly string[], build: () => H) => ({ name, bases: 1, enters: [] as readonly string[], build });
const ORIGIN = "https://erga.example.com";
const NOW_T = 1_800_000_000_000;

const SignInProvPlanSchema = Schema.Struct({
  signInCase: Schema.Literals([
    "chooseOneRedirects",
    "chooseCanceledShowsPage",
    "chooseDocumentShowsPath",
    "chooseNoneShowsEmpty",
    "startOauthOk",
    "startOauthOff403",
    "startOauthPending404",
    "startOauthNotSetUp503",
    "startOauthDev",
    "startGate404",
    "startOidcOk",
    "startOidcMissing404",
    "exchangeGoogleIssMixup",
    "exchangeGithubTokenFail",
    "exchangeGithubPendingFail",
    "exchangeOidcFail",
    "exchangeGoogleConsentOnce",
    "exchangeGoogleConsentDone",
    "exchangeGoogleTokenKept",
    "exchangeGoogleRecheckOff",
    "exchangeGoogleKeepsOld",
    "exchangeGithubNoDetour",
    "ssoSignInValid",
    "ssoSignInNoPerson",
    "ssoInOauth404",
    "signOutCrossSiteConfirm",
    "signOutSameSiteEndsSessions",
    "signedOutPageAnon",
    "signedOutPageEnd",
    "signedOutPagePersonRedirects",
  ]),
  providerCase: Schema.Literals([
    "githubCheckWorking",
    "githubCheckNotSetUp",
    "githubCheck404",
    "githubCheckWrongSecret",
    "githubCheckNoSecret",
    "githubCheck500",
    "githubCheckNetworkErr",
    "googleCheckWorking",
    "googleCheckNotSetUp",
    "googleCheckNotFound",
    "googleCheckWrongSecret",
    "googleCheckNoSecret",
    "googleCheck429",
    "tokenHtml502",
    "whoHtml502",
    "whoNullJson",
    "whoNonOkJson",
    "lookupValid",
    "lookup404",
    "lookupOrgNotAllowed",
    "lookupRateLimited",
    "manifestBadCode",
    "manifestValid",
    "membershipsDedupe",
    "googleRefreshToken",
  ]),
});
type SignInProvPlan = Schema.Schema.Type<typeof SignInProvPlanSchema>;

interface SignInProvObs {
  readonly signInStatus: number;
  readonly signInAsk: string | null;
  readonly signInLocation: string | null;
  readonly sessionsEnded: boolean;
  /** How many refresh tokens the server keeps afterwards. */
  readonly signInKept: number;
  readonly providerOk: boolean;
  readonly providerState: string;
}

defineOracle<SignInProvPlan, SignInProvPlan, { ok: true }>({
  id: "security.sign-in-and-providers",
  owns: ["server/identity/sign-in.ts", "server/identity/providers.ts"],
  law: {
    id: "sign-in-and-providers",
    statement:
      "sign-in routes enforce mode boundaries, safeNext, RFC 9207 issuer mix-up checks, secret-free error pages, and CSRF confirmation on /auth/logout; providers handle non-JSON 502/null/non-OK responses without crashing and reject prototype keys and invalid manifest codes; Google's sign-in asks for a refresh token, through its consent page, only in the one more sign-in that brings it, and of its answers to a refresh token only its own invalid_grant is a no; with the re-check on, a Google sign-in that brought no refresh token, of a person with none here, goes once more through Google's consent page, and one that brought a token keeps it, encrypted; a sign-in with a provider that the server asks nothing (GitHub) goes straight on.",
    authority: "server/identity/sign-in.ts & server/identity/providers.ts",
  },
  arbitrary: Arbitrary.schema(SignInProvPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      con("google-refresh-token-asked-and-answered", [], () => ({
        signInCase: "startOauthOk",
        providerCase: "googleRefreshToken",
      })),
      con("google-no-token-goes-by-consent-once", [], () => ({
        signInCase: "exchangeGoogleConsentOnce",
        providerCase: "membershipsDedupe",
      })),
      con("google-no-token-after-consent-signs-in", [], () => ({
        signInCase: "exchangeGoogleConsentDone",
        providerCase: "membershipsDedupe",
      })),
      con("google-token-is-kept", [], () => ({
        signInCase: "exchangeGoogleTokenKept",
        providerCase: "membershipsDedupe",
      })),
      con("google-no-token-keeps-the-one-there", [], () => ({
        signInCase: "exchangeGoogleKeepsOld",
        providerCase: "membershipsDedupe",
      })),
      con("github-sign-in-makes-no-detour", [], () => ({
        signInCase: "exchangeGithubNoDetour",
        providerCase: "membershipsDedupe",
      })),
      con("google-recheck-off-keeps-and-asks-nothing", [], () => ({
        signInCase: "exchangeGoogleRecheckOff",
        providerCase: "membershipsDedupe",
      })),
      con("providers-html-502-token-no-crash", [], () => ({
        signInCase: "exchangeGoogleIssMixup",
        providerCase: "tokenHtml502",
      })),
      con("providers-html-502-who-no-crash", [], () => ({
        signInCase: "exchangeGithubTokenFail",
        providerCase: "whoHtml502",
      })),
      con("providers-null-json-who-no-crash", [], () => ({
        signInCase: "exchangeGithubPendingFail",
        providerCase: "whoNullJson",
      })),
      con("providers-non-ok-json-who-rejected", [], () => ({
        signInCase: "signOutCrossSiteConfirm",
        providerCase: "whoNonOkJson",
      })),
      con("sign-out-same-site-ends-sessions", [], () => ({
        signInCase: "signOutSameSiteEndsSessions",
        providerCase: "lookupOrgNotAllowed",
      })),
      con("manifest-path-traversal-rejected", [], () => ({
        signInCase: "chooseOneRedirects",
        providerCase: "manifestBadCode",
      })),
      con("signed-out-page-and-rate-limit", [], () => ({
        signInCase: "signedOutPageEnd",
        providerCase: "lookupRateLimited",
      })),
      con("sso-and-oidc-routes", [], () => ({
        signInCase: "ssoSignInValid",
        providerCase: "googleCheckWrongSecret",
      })),
      con("start-oauth-ok-and-github-working", [], () => ({
        signInCase: "startOauthOk",
        providerCase: "githubCheckWorking",
      })),
      con("choose-doc-and-google-working", [], () => ({
        signInCase: "chooseDocumentShowsPath",
        providerCase: "googleCheckWorking",
      })),
      con("provider-metadata-and-who-success", [], () => ({
        signInCase: "startOidcOk",
        providerCase: "membershipsDedupe",
      })),
      con("start-oauth-off-and-github-wrong-secret", [], () => ({
        signInCase: "startOauthOff403",
        providerCase: "githubCheckWrongSecret",
      })),
      con("start-oauth-dev-and-google-not-found", [], () => ({
        signInCase: "startOauthDev",
        providerCase: "googleCheckNotFound",
      })),
      con("choose-canceled-and-lookup-valid", [], () => ({
        signInCase: "chooseCanceledShowsPage",
        providerCase: "lookupValid",
      })),
      con("signed-out-person-and-manifest-valid", [], () => ({
        signInCase: "signedOutPagePersonRedirects",
        providerCase: "manifestValid",
      })),
    ],
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (plan, observe) => {
        // (The directory, as the Worker makes it where anyone may come in: Google is asked of a person who is away.)
        const sql = memory();
        const dir = new Directory(sql, {
          admins: ["koomen"],
          providers: ["github", "google", "sso"],
          renewal: { secret: "enc-key", ask: { google: async () => ({ is: "unknown" }) } },
        });
        const googleCase = plan.signInCase.startsWith("exchangeGoogle") && plan.signInCase !== "exchangeGoogleIssMixup";
        if ((googleCase && plan.signInCase !== "exchangeGoogleRecheckOff") || plan.signInCase === "exchangeGithubNoDetour")
          await dir.config.set({ login: "koomen", admin: true }, "sign_in_recheck_hours", 8);
        // (A token is there from the person's sign-in before.)
        if (plan.signInCase === "exchangeGoogleKeepsOld") await dir.recheck.keep("google", "g-new", "rt-1");
        await dir.identities.createAccount(
          "ada",
          {
            provider: "sso",
            subject: "sub-ada",
            handle: "ada@example.com",
            name: "Ada",
            emails: [{ email: "ada@example.com", verified: true }],
          },
          { role: "user" }
        );
        let sessionsEnded = false;
        const origEnd = dir.users.endSessions.bind(dir.users);
        dir.users.endSessions = async (login: string, at: number) => {
          sessionsEnded = true;
          return origEnd(login, at);
        };

        const isGate =
          plan.signInCase === "startGate404" || plan.signInCase === "ssoSignInValid" || plan.signInCase === "ssoSignInNoPerson";
        const hasOidc = plan.signInCase === "startOidcOk" || plan.signInCase === "exchangeOidcFail";
        const hasGithubApp = plan.signInCase !== "startOauthNotSetUp503" && plan.signInCase !== "chooseNoneShowsEmpty";
        const githubOn = plan.signInCase !== "startOauthOff403" && plan.signInCase !== "chooseNoneShowsEmpty";
        const ownMap = new Map<string, unknown>();
        const own = {
          get: async (k: string) => ownMap.get(k),
          put: async (k: string, v: unknown) => void ownMap.set(k, v),
          delete: async (k: string) => void ownMap.delete(k),
        };
        if (!githubOn) ownMap.set("auth:providers", { github: false, google: false });
        if (plan.signInCase === "chooseDocumentShowsPath" || googleCase) ownMap.set("auth:providers", { github: true, google: true });
        if (plan.signInCase === "exchangeGithubPendingFail") {
          await new AuthApps(own, "enc-key").keep(
            "github",
            "pending",
            { clientId: "Ov23liPending0001", secret: "s".repeat(24) },
            { login: "ada" }
          );
        }

        const platform = {
          secret: "signin-secret",
          dev: (u: URL) => u.hostname === "localhost",
          directory: dir,
          own,
          signIn: isGate
            ? {
                mode: "gate",
                at: "alb",
                alb: {
                  signer: "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga/0123456789abcdef",
                  issuer: "https://idp.example.com",
                  client: "sso-c",
                },
              }
            : {
                mode: "oauth",
                apps: {
                  github: hasGithubApp ? { clientId: "Ov23liTestApp0001", secret: "sec-gh" } : { clientId: "", secret: "" },
                  google:
                    plan.signInCase === "chooseDocumentShowsPath" || googleCase
                      ? { clientId: "1234-abcdefgh.apps.googleusercontent.com", secret: "sec-g" }
                      : { clientId: "", secret: "" },
                },
                origins: { github: "https://gh.test", google: "https://gg.test" },
                issuer: hasOidc ? { label: "Corp", idp: {}, exchange: async () => null } : null,
                devLogin: "ada",
                encryptionKey: "enc-key",
              },
          deploy: { app: null, domains: [], version: null },
          pagesDomain: () => "pages.example.com",
        } as unknown as Platform;

        const realFetch = globalThis.fetch;
        let signResp: Response;
        try {
          globalThis.fetch = (async () =>
            Response.json({ error: "bad_verification_code", error_description: "expired" })) as unknown as typeof fetch;
          if (plan.signInCase === "chooseOneRedirects") {
            signResp = await respond(chooseSignIn, new Request(`${ORIGIN}/auth/sign-in?next=//evil.example`), platform);
          } else if (plan.signInCase === "chooseCanceledShowsPage") {
            signResp = await respond(chooseSignIn, new Request(`${ORIGIN}/auth/sign-in?canceled=1`), platform);
          } else if (plan.signInCase === "chooseDocumentShowsPath") {
            signResp = await respond(chooseSignIn, new Request(`${ORIGIN}/auth/sign-in?open=document&next=/ada/notes`), platform);
          } else if (plan.signInCase === "chooseNoneShowsEmpty") {
            signResp = await respond(chooseSignIn, new Request(`${ORIGIN}/auth/sign-in`), platform);
          } else if (plan.signInCase === "startOauthOk") {
            signResp = await respond(startSignIn("github"), new Request(`${ORIGIN}/auth/github?next=/docs`), platform);
          } else if (plan.signInCase === "startOauthOff403") {
            signResp = await respond(startSignIn("github"), new Request(`${ORIGIN}/auth/github`), platform);
          } else if (plan.signInCase === "startOauthPending404") {
            signResp = await respond(startSignIn("github"), new Request(`${ORIGIN}/auth/github?app=pending`), platform);
          } else if (plan.signInCase === "startOauthNotSetUp503") {
            signResp = await respond(startSignIn("github"), new Request(`${ORIGIN}/auth/github?app=test`), platform);
          } else if (plan.signInCase === "startOauthDev") {
            signResp = await respond(startSignIn("github"), new Request(`http://localhost:4712/auth/github?as=ada`), platform);
          } else if (plan.signInCase === "startGate404") {
            signResp = await respond(startSignIn("github"), new Request(`${ORIGIN}/auth/github`), platform);
          } else if (plan.signInCase === "startOidcOk" || plan.signInCase === "startOidcMissing404") {
            signResp = await respond(startIssuerSignIn, new Request(`${ORIGIN}/auth/oidc?next=/docs`), platform);
          } else if (plan.signInCase === "exchangeGoogleIssMixup") {
            const r = await runOn(
              exchange({
                do: "exchange",
                idp: "google",
                code: "c",
                redirect: `${ORIGIN}/_edge/callback`,
                verifier: "v",
                next: "/",
                x: "",
                iss: "https://evil-issuer.example",
              }),
              new Request(`${ORIGIN}/_edge/callback`),
              platform
            );
            signResp = toWeb(r as never);
          } else if (plan.signInCase === "exchangeGithubTokenFail" || plan.signInCase === "exchangeGithubPendingFail") {
            const r = await runOn(
              exchange({
                do: "exchange",
                idp: "github",
                code: "c",
                redirect: `${ORIGIN}/_edge/callback`,
                verifier: "v",
                next: "/",
                x: plan.signInCase === "exchangeGithubPendingFail" ? "pending" : "",
              }),
              new Request(`${ORIGIN}/_edge/callback`),
              platform
            );
            signResp = toWeb(r as never);
          } else if (plan.signInCase === "exchangeGithubNoDetour") {
            // GitHub gives no refresh token, and the server asks it nothing: its sign-in goes straight on.
            globalThis.fetch = (async (url: unknown) =>
              String(url).endsWith("/user")
                ? Response.json({ id: 5, login: "newgh", name: "New" })
                : Response.json({ access_token: "tok" })) as unknown as typeof fetch;
            const r = await runOn(
              exchange({
                do: "exchange",
                idp: "github",
                code: "c",
                redirect: `${ORIGIN}/_edge/callback`,
                verifier: "v",
                next: "/docs",
                x: "",
              }),
              new Request(`${ORIGIN}/_edge/callback`),
              platform
            );
            signResp = "identity" in r ? new Response(null, { status: 200 }) : toWeb(r as never);
          } else if (googleCase) {
            // Google's answers to a sign-in's code: a refresh token only in the one case, and who signed in.
            globalThis.fetch = (async (url: unknown) =>
              String(url).endsWith("/token")
                ? Response.json({
                    access_token: "tok",
                    ...(plan.signInCase === "exchangeGoogleTokenKept" ? { refresh_token: "rt-1" } : {}),
                  })
                : Response.json({ sub: "g-new", email: "new@example.com", email_verified: true, name: "New" })) as unknown as typeof fetch;
            const r = await runOn(
              exchange({
                do: "exchange",
                idp: "google",
                code: "c",
                redirect: `${ORIGIN}/_edge/callback`,
                verifier: "v",
                next: "/docs",
                x: plan.signInCase === "exchangeGoogleConsentDone" ? "consent" : "",
              }),
              new Request(`${ORIGIN}/_edge/callback`),
              platform
            );
            // (A person for the gate to sign in is no page: 200 here.)
            signResp = "identity" in r ? new Response(null, { status: 200 }) : toWeb(r as never);
          } else if (plan.signInCase === "exchangeOidcFail") {
            const r = await runOn(
              exchange({ do: "exchange", idp: "oidc", code: "c", redirect: `${ORIGIN}/_edge/callback`, verifier: "v", next: "/", x: "" }),
              new Request(`${ORIGIN}/_edge/callback`),
              platform
            );
            signResp = toWeb(r as never);
          } else if (plan.signInCase === "ssoSignInValid") {
            const c: Proven = {
              kind: "person",
              p: "sso",
              sub: "sub-ada",
              email: "ada@example.com",
              name: "Ada",
              i: NOW_T,
              e: NOW_T / 1000 + 3600,
            };
            signResp = await respond(ssoSignIn, withCaller(new Request(`${ORIGIN}/auth/sso?next=/docs`), c), platform);
          } else if (plan.signInCase === "ssoSignInNoPerson" || plan.signInCase === "ssoInOauth404") {
            signResp = await respond(ssoSignIn, new Request(`${ORIGIN}/auth/sso`), platform);
          } else if (plan.signInCase === "signOutCrossSiteConfirm") {
            signResp = await respond(
              signOut,
              new Request(`${ORIGIN}/auth/logout`, { headers: { "sec-fetch-site": "cross-site" } }),
              platform
            );
          } else if (plan.signInCase === "signOutSameSiteEndsSessions") {
            await dir.identities.createAccount(
              "ada2",
              { provider: "github", subject: "77", handle: "ada2", name: "Ada2", emails: [] },
              { role: "user" }
            );
            const c: Proven = { kind: "person", p: "github", sub: "77", email: "", name: "Ada2", i: NOW_T, e: NOW_T / 1000 + 3600 };
            signResp = await respond(
              signOut,
              withCaller(new Request(`${ORIGIN}/auth/logout`, { method: "POST", headers: { origin: ORIGIN } }), c),
              platform
            );
          } else if (plan.signInCase === "signedOutPageAnon") {
            signResp = await respond(signedOutPage, new Request(`${ORIGIN}/auth/signed-out`), platform);
          } else if (plan.signInCase === "signedOutPageEnd") {
            signResp = await respond(signedOutPage, new Request(`${ORIGIN}/auth/signed-out?end=1`), platform);
          } else {
            const c: Proven = { kind: "person", p: "github", sub: "1", email: "", name: "A", i: NOW_T, e: NOW_T / 1000 + 3600 };
            signResp = await respond(signedOutPage, withCaller(new Request(`${ORIGIN}/auth/signed-out`), c), platform);
          }
          const failed = toWeb(signInFailed("secret-internal-reason"));
          if ((await failed.text()).includes("secret-internal-reason")) throw new Error("signInFailed leaked internal reason");
        } finally {
          globalThis.fetch = realFetch;
        }

        let providerOk =
          providerOf("github") === "github" &&
          providerOf("google") === "google" &&
          providerOf("toString") === null &&
          providerOf("__proto__") === null &&
          providerOf(123) === null;
        let providerState = "ok";

        const fakeFetch = (resp: Response | Error) =>
          (async () => {
            if (resp instanceof Error) throw resp;
            return resp;
          }) as unknown as typeof fetch;

        const ghApp = { clientId: "Ov23liTestApp0001", secret: "sec" };
        const ggApp = { clientId: "1234-abcdefgh.apps.googleusercontent.com", secret: "sec" };

        try {
          switch (plan.providerCase) {
            case "githubCheckWorking":
              providerState = (await PROVIDERS.github.check(ghApp, { fetch: fakeFetch(Response.json({ error: "bad_verification_code" })) }))
                .state;
              break;
            case "githubCheckNotSetUp":
              providerState = (await PROVIDERS.github.check({ clientId: "", secret: "" })).state;
              break;
            case "githubCheck404":
              providerState = (await PROVIDERS.github.check(ghApp, { fetch: fakeFetch(new Response("{}", { status: 404 })) })).state;
              break;
            case "githubCheckWrongSecret":
              providerState = (
                await PROVIDERS.github.check(ghApp, { fetch: fakeFetch(Response.json({ error: "incorrect_client_credentials" })) })
              ).state;
              break;
            case "githubCheckNoSecret":
              providerState = (
                await PROVIDERS.github.check(
                  { clientId: ghApp.clientId, secret: "" },
                  { fetch: fakeFetch(Response.json({ error: "incorrect_client_credentials" })) }
                )
              ).state;
              break;
            case "githubCheck500":
              providerState = (await PROVIDERS.github.check(ghApp, { fetch: fakeFetch(new Response("err", { status: 500 })) })).state;
              break;
            case "githubCheckNetworkErr":
              providerState = (await PROVIDERS.github.check(ghApp, { fetch: fakeFetch(new Error("offline")) })).state;
              break;
            case "googleCheckWorking":
              providerState = (await PROVIDERS.google.check(ggApp, { fetch: fakeFetch(Response.json({ error: "invalid_grant" })) })).state;
              break;
            case "googleCheckNotSetUp":
              providerState = (await PROVIDERS.google.check({ clientId: "", secret: "" })).state;
              break;
            case "googleCheckNotFound":
              providerState = (
                await PROVIDERS.google.check(ggApp, {
                  fetch: fakeFetch(Response.json({ error: "invalid_client", error_description: "The OAuth client was not found." })),
                })
              ).state;
              break;
            case "googleCheckWrongSecret":
              providerState = (
                await PROVIDERS.google.check(ggApp, {
                  fetch: fakeFetch(Response.json({ error: "invalid_client", error_description: "Unauthorized" })),
                })
              ).state;
              break;
            case "googleCheckNoSecret":
              providerState = (
                await PROVIDERS.google.check(
                  { clientId: ggApp.clientId, secret: "" },
                  { fetch: fakeFetch(Response.json({ error: "invalid_client", error_description: "Unauthorized" })) }
                )
              ).state;
              break;
            case "googleCheck429":
              providerState = (await PROVIDERS.google.check(ggApp, { fetch: fakeFetch(new Response("{}", { status: 429 })) })).state;
              break;
            case "googleRefreshToken": {
              // What the sign-in asks Google: a refresh token, through its consent page, only in the one more sign-in
              // that brings it. GitHub is asked for none, and answers none.
              const asks = (refresh: string | null) => JSON.stringify(PROVIDERS.google.authorize({ groups: false, refresh }));
              const consent = { scope: "openid email profile", prompt: "consent", access_type: "offline" };
              const gh = PROVIDERS.github.authorize({ groups: false, refresh: "a@example.com" });
              providerOk =
                providerOk &&
                asks(null) === JSON.stringify({ scope: "openid email profile", prompt: "select_account" }) &&
                asks("a@example.com") === JSON.stringify({ ...consent, login_hint: "a@example.com" }) &&
                asks("") === JSON.stringify(consent) &&
                JSON.stringify(gh) === JSON.stringify({ scope: "read:user", allow_signup: "false" }) &&
                !("renew" in PROVIDERS.github);
              // The question of a refresh token, and each answer: only Google's own no is one.
              const sent: { url: string; method: string; form: URLSearchParams }[] = [];
              const renewed = async (answer: Response | Error) => {
                globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
                  sent.push({ url: String(url), method: init?.method ?? "", form: new URLSearchParams(String(init?.body)) });
                  if (answer instanceof Error) throw answer;
                  return answer;
                }) as unknown as typeof fetch;
                return JSON.stringify(await PROVIDERS.google.renew!("https://gg.test", ggApp, "rt-1"));
              };
              const answered = (status: number, body: unknown) =>
                renewed(new Response(typeof body == "string" ? body : JSON.stringify(body), { status }));
              const good = JSON.stringify({ is: "good", refresh: null });
              const unknown = JSON.stringify({ is: "unknown" });
              providerOk =
                providerOk &&
                (await answered(200, { access_token: "at", id_token: "unused" })) === good &&
                (await answered(200, { access_token: "at", refresh_token: "rt-2" })) === JSON.stringify({ is: "good", refresh: "rt-2" }) &&
                (await answered(400, { error: "invalid_grant" })) === JSON.stringify({ is: "gone" }) &&
                (await answered(401, { error: "invalid_client" })) === unknown &&
                (await answered(401, { error: "invalid_grant" })) === unknown &&
                (await answered(200, { error: "invalid_grant" })) === unknown &&
                (await answered(200, {})) === unknown &&
                (await answered(503, "busy")) === unknown &&
                (await answered(302, { access_token: "at" })) === unknown &&
                (await renewed(new Error("down"))) === unknown &&
                sent.length === 10 &&
                sent.every(
                  (r) =>
                    r.url === "https://gg.test/token" &&
                    r.method === "POST" &&
                    [...r.form.keys()].sort().join() === "client_id,client_secret,grant_type,refresh_token" &&
                    r.form.get("grant_type") === "refresh_token" &&
                    r.form.get("refresh_token") === "rt-1" &&
                    r.form.get("client_id") === ggApp.clientId &&
                    r.form.get("client_secret") === "sec"
                );
              // A sign-in's code is still traded as a code, and its answer's refresh token comes through.
              sent.length = 0;
              globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
                sent.push({ url: String(url), method: init?.method ?? "", form: new URLSearchParams(String(init?.body)) });
                return Response.json({ access_token: "at", refresh_token: "rt-1" });
              }) as unknown as typeof fetch;
              const tok = await PROVIDERS.google.token("https://gg.test", ggApp, "c", `${ORIGIN}/cb`, "v");
              providerOk =
                providerOk && tok.refresh_token === "rt-1" && sent.length === 1 && sent[0]!.form.get("grant_type") === "authorization_code";
              providerState = "refresh-ok";
              break;
            }
            case "tokenHtml502": {
              globalThis.fetch = fakeFetch(new Response("<html>502 Bad Gateway</html>", { status: 502 }));
              const t1 = await PROVIDERS.github.token("https://gh.test", ghApp, "c", `${ORIGIN}/cb`, "v");
              const t2 = await PROVIDERS.google.token("https://gg.test", ggApp, "c", `${ORIGIN}/cb`, "v");
              providerOk = providerOk && !t1.access_token && !t2.access_token && Boolean(t1.error) && Boolean(t2.error);
              providerState = "safe-502";
              break;
            }
            case "whoHtml502": {
              globalThis.fetch = fakeFetch(new Response("<html>502</html>", { status: 502 }));
              const w1 = await PROVIDERS.github.who("https://gh.test", "tok", { groups: false });
              const w2 = await PROVIDERS.google.who("https://gg.test", "tok", { groups: false });
              providerOk = providerOk && w1 === null && w2 === null;
              providerState = "safe-who-502";
              break;
            }
            case "whoNullJson": {
              globalThis.fetch = fakeFetch(new Response("null", { status: 200, headers: { "content-type": "application/json" } }));
              const w1 = await PROVIDERS.github.who("https://gh.test", "tok", { groups: false });
              const w2 = await PROVIDERS.google.who("https://gg.test", "tok", { groups: false });
              providerOk = providerOk && w1 === null && w2 === null;
              providerState = "safe-who-null";
              break;
            }
            case "whoNonOkJson": {
              globalThis.fetch = fakeFetch(
                new Response(JSON.stringify({ id: 1, login: "spoof", sub: "spoof" }), {
                  status: 401,
                  headers: { "content-type": "application/json" },
                })
              );
              const w1 = await PROVIDERS.github.who("https://gh.test", "tok", { groups: false });
              const w2 = await PROVIDERS.google.who("https://gg.test", "tok", { groups: false });
              providerOk = providerOk && w1 === null && w2 === null;
              providerState = "safe-who-401";
              break;
            }
            case "lookupValid": {
              globalThis.fetch = fakeFetch(Response.json({ id: 42, login: "ada", type: "User" }));
              const u = await PROVIDERS.github.lookup!("https://gh.test", ghApp, "ada");
              providerOk = providerOk && u?.subject === "42" && u?.handle === "ada";
              providerState = "lookup-ok";
              break;
            }
            case "lookup404": {
              globalThis.fetch = fakeFetch(new Response("", { status: 404 }));
              const u = await PROVIDERS.github.lookup!("https://gh.test", ghApp, "nobody");
              providerOk = providerOk && u === null;
              providerState = "lookup-404";
              break;
            }
            case "lookupOrgNotAllowed": {
              globalThis.fetch = fakeFetch(Response.json({ id: 99, login: "acme", type: "Organization" }));
              try {
                await PROVIDERS.github.lookup!("https://gh.test", ghApp, "acme");
                providerOk = false;
              } catch (e) {
                providerOk = providerOk && e instanceof NotAllowed;
              }
              providerState = "lookup-org-refused";
              break;
            }
            case "lookupRateLimited": {
              globalThis.fetch = fakeFetch(
                new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" } })
              );
              try {
                await PROVIDERS.github.lookup!("https://gh.test", ghApp, "ada");
                providerOk = false;
              } catch (e) {
                providerOk = providerOk && e instanceof NotAllowed;
              }
              providerState = "lookup-rate-limited";
              break;
            }
            case "manifestBadCode": {
              const res = await PROVIDERS.github.manifest!.values("https://gh.test", "../admin");
              providerOk = providerOk && typeof res === "string";
              providerState = "manifest-rejected";
              break;
            }
            case "manifestValid": {
              globalThis.fetch = fakeFetch(Response.json({ client_id: "Iv1.12345678", client_secret: "sec-123" }));
              const res = await PROVIDERS.github.manifest!.values("https://gh.test", "goodcode_1234");
              providerOk = providerOk && typeof res === "object" && res.clientId === "Iv1.12345678";
              providerState = "manifest-ok";
              break;
            }
            case "membershipsDedupe": {
              globalThis.fetch = (async (input: string | URL | Request) => {
                const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
                if (u.includes("/user/memberships/orgs")) {
                  return Response.json([
                    { state: "active", organization: { login: "Acme" } },
                    { state: "active", organization: { login: "acme" } },
                    { state: "pending", organization: { login: "PendingOrg" } },
                  ]);
                }
                if (u.endsWith("/user")) return Response.json({ id: 77, login: "Ada", name: " Ada L " });
                if (u.includes("/v1/userinfo")) {
                  return Response.json({
                    sub: "g-77",
                    email: "Ada@Example.COM",
                    email_verified: "true",
                    name: " Ada ",
                    hd: "Example.COM",
                  });
                }
                return Response.json({ access_token: "tok-ok" });
              }) as unknown as typeof fetch;
              const m = await memberships("https://gh.test/api", "tok");
              const ghWho = await PROVIDERS.github.who("https://gh.test", "tok", { groups: true });
              const ggWho = await PROVIDERS.google.who("https://gg.test", "tok", { groups: false });
              const ghTok = await PROVIDERS.github.token("https://gh.test", ghApp, "c", `${ORIGIN}/cb`, "v");
              const ggTok = await PROVIDERS.google.token("https://gg.test", ggApp, "c", `${ORIGIN}/cb`, "v");
              const ghMan = PROVIDERS.github.manifest!.of(ORIGIN, `${ORIGIN}/back`);
              const ghSetup = PROVIDERS.github.setup({ name: "Erga", origin: ORIGIN, pagePlace: "below" });
              const ggSetup = PROVIDERS.google.setup({ name: "Erga", origin: ORIGIN, pagePlace: "below" });
              providerOk =
                providerOk &&
                m.length === 1 &&
                m[0] === "acme" &&
                ghWho?.subject === "77" &&
                ghWho.handle === "ada" &&
                ghWho.groups?.[0] === "github_org:acme" &&
                ggWho?.subject === "g-77" &&
                ggWho.emails[0]?.verified === true &&
                ggWho.groups?.[0] === "workspace:example.com" &&
                ghTok.access_token === "tok-ok" &&
                ggTok.access_token === "tok-ok" &&
                PROVIDERS.github.authorize({ groups: true, refresh: null }).scope === "read:user read:org" &&
                PROVIDERS.github.authorize({ groups: false, refresh: null }).scope === "read:user" &&
                PROVIDERS.google.authorize({ groups: false, refresh: null }).scope === "openid email profile" &&
                PROVIDERS.github.authorizeUrl(null) === "https://github.com/login/oauth/authorize" &&
                PROVIDERS.google.authorizeUrl(null) === "https://accounts.google.com/o/oauth2/v2/auth" &&
                PROVIDERS.github.manifest!.action(null) === "https://github.com/settings/apps/new" &&
                ghMan.public === false &&
                ghSetup.length === 4 &&
                ggSetup.length === 5;
              providerState = "memberships-ok";
              break;
            }
          }
        } finally {
          globalThis.fetch = realFetch;
        }

        const tokens = await sql.all<{ refresh: string }>("SELECT refresh FROM sign_in_tokens");
        if (tokens.some((t) => t.refresh.includes("rt-1"))) throw new Error("a refresh token is kept in the clear");
        observe("signin-prov", {
          signInKept: tokens.length,
          signInStatus: signResp.status,
          signInAsk: signResp.headers.get(ASK),
          signInLocation: signResp.headers.get("location"),
          sessionsEnded,
          providerOk,
          providerState,
        } satisfies SignInProvObs);
      },
    },
  ],
  check: (plan, trace) => {
    const obs = trace.find((t) => t.checkpoint === "signin-prov")?.value as SignInProvObs | undefined;
    if (!obs) return violation("driver-crashed", "signin-prov", `driver threw during ${plan.signInCase}/${plan.providerCase}`);
    if (!obs.providerOk) return violation("provider-safety", "providerOk", `provider case ${plan.providerCase} failed`);
    const expState: Record<string, string> = {
      githubCheckWorking: "working",
      githubCheckNotSetUp: "not_set_up",
      githubCheck404: "misconfigured",
      githubCheckWrongSecret: "misconfigured",
      githubCheckNoSecret: "misconfigured",
      githubCheck500: "unknown",
      githubCheckNetworkErr: "unknown",
      googleCheckWorking: "working",
      googleCheckNotSetUp: "not_set_up",
      googleCheckNotFound: "misconfigured",
      googleCheckWrongSecret: "misconfigured",
      googleCheckNoSecret: "misconfigured",
      googleCheck429: "unknown",
    };
    if (expState[plan.providerCase] && obs.providerState !== expState[plan.providerCase]) {
      return differs("provider-check-state", "providerState", obs.providerState, expState[plan.providerCase]) ?? pass;
    }
    const expSignStatus: Record<string, number> = {
      chooseOneRedirects: 302,
      chooseCanceledShowsPage: 200,
      chooseDocumentShowsPath: 200,
      chooseNoneShowsEmpty: 200,
      startOauthOk: 302,
      startOauthOff403: 403,
      startOauthPending404: 404,
      startOauthNotSetUp503: 503,
      startOauthDev: 302,
      startGate404: 404,
      startOidcOk: 302,
      startOidcMissing404: 404,
      exchangeGoogleIssMixup: 400,
      exchangeGithubTokenFail: 400,
      exchangeGithubPendingFail: 400,
      exchangeOidcFail: 400,
      exchangeGoogleConsentOnce: 302,
      exchangeGoogleConsentDone: 200,
      exchangeGoogleTokenKept: 200,
      exchangeGoogleRecheckOff: 200,
      exchangeGoogleKeepsOld: 200,
      exchangeGithubNoDetour: 200,
      ssoSignInValid: 302,
      ssoSignInNoPerson: 400,
      ssoInOauth404: 404,
      signOutCrossSiteConfirm: 200,
      signOutSameSiteEndsSessions: 200,
      signedOutPageAnon: 200,
      signedOutPageEnd: 200,
      signedOutPagePersonRedirects: 302,
    };
    if (obs.signInStatus !== expSignStatus[plan.signInCase]) {
      return differs("signin-status", "signInStatus", obs.signInStatus, expSignStatus[plan.signInCase]) ?? pass;
    }
    if (plan.signInCase === "chooseOneRedirects") {
      return differs("choose-safe-next", "signInLocation", obs.signInLocation, "/auth/github?next=%2F") ?? pass;
    }
    if (plan.signInCase === "startOauthOk") {
      return differs("start-oauth", "signInLocation", obs.signInLocation, `${SIGN_IN}?idp=github&next=%2Fdocs`) ?? pass;
    }
    if (plan.signInCase === "startOidcOk") {
      return differs("start-oidc", "signInLocation", obs.signInLocation, `${SIGN_IN}?idp=oidc&next=%2Fdocs`) ?? pass;
    }
    // With the re-check on, a Google sign-in that brought no refresh token, of a person with none here, goes once
    // more, through Google's consent page; one that brought a token keeps it, encrypted; nothing else keeps one.
    // A sign-in that brought none, of a person with one here, keeps that one and goes straight on.
    const kept = plan.signInCase === "exchangeGoogleTokenKept" || plan.signInCase === "exchangeGoogleKeepsOld" ? 1 : 0;
    if (obs.signInKept !== kept) return differs("refresh-token-kept", "signInKept", obs.signInKept, kept) ?? pass;
    if (plan.signInCase === "exchangeGoogleConsentOnce") {
      const to = `${SIGN_IN}?idp=google&x=consent&hint=new%40example.com&next=%2Fdocs`;
      return differs("google-consent-once", "signInLocation", obs.signInLocation, to) ?? pass;
    }
    if ((plan.signInCase.startsWith("exchangeGoogle") || plan.signInCase === "exchangeGithubNoDetour") && obs.signInLocation !== null)
      return differs("google-no-sign-in-more", "signInLocation", obs.signInLocation, null) ?? pass;
    if (plan.signInCase === "ssoSignInValid") {
      return differs("sso-valid", "signInLocation", obs.signInLocation, "/docs") ?? pass;
    }
    if (plan.signInCase === "signOutCrossSiteConfirm" && (obs.signInAsk !== null || obs.sessionsEnded)) {
      return violation("signout-csrf", "signOut", "cross-site signOut must not ask out or end sessions");
    }
    if (plan.signInCase === "signOutSameSiteEndsSessions" && (obs.signInAsk !== "out" || !obs.sessionsEnded)) {
      return violation("signout-ok", "signOut", "same-site signOut must ask out and end sessions");
    }
    if (plan.signInCase === "signedOutPageEnd") return differs("signedout-end", "signInAsk", obs.signInAsk, null) ?? pass;
    if (plan.signInCase === "signedOutPagePersonRedirects") {
      return differs("signedout-person", "status-loc", [obs.signInStatus, obs.signInLocation], [302, "/"]) ?? pass;
    }
    return pass;
  },
});
