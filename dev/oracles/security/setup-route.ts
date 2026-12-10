// Erga Security Oracle for First-Admin Server Setup (`server/identity/setup.ts`):
//   - CSRF origin check on POST
//   - One-time signed link redemption, replay protection, spent-link window cap, and erga_setup cookie pass
//   - Permanent 410 closure once an admin exists (except dev preview)
//   - GitHub manifest callback (state CSRF check, code exchange, AuthError handling, zero secret echo)
//   - Google OAuth setup form (AuthError handling, clientId preservation, zero secret echo)
//   - Deployer token pass-through (trimmed, never stored locally or echoed, ?skip, ready head slice)
//   - First-admin claim (session & non-agent enforcement, 409 race, cookie clearing on win)
//   - OAuth vs Gate (SSO) setup rows & HTML escaping in `tokenSteps` / `TOKEN_FIELD`

import { Arbitrary, Schema } from "effect";
import { withCaller } from "../../../gate/caller.ts";
import { Directory } from "../../../server/directory/index.ts";
import { runOn, toWeb } from "../../../server/http.ts";
import { AuthApps } from "../../../server/identity/apps.ts";
import { setupRoute, settingUp, TOKEN_FIELD, tokenSteps } from "../../../server/identity/setup.ts";
import { SetupLink } from "../../../server/identity/setup-link.ts";
import type { DeployerSays, Platform, Session } from "../../../server/platform.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

const SetupCaseSchema = Schema.Struct({
  origin: Schema.Literals(["https://fresh.example.com", "https://setup.example.com"]),
  adminLogin: Schema.Literals(["alice", "bob"]),
  ssoEmail: Schema.Literals(["ada@example.com", ""]),
});

type SetupCase = typeof SetupCaseSchema.Type;

let setupSeq = 0;

function extractCookiePair(res: Response, name: string): string | null {
  const sc = res.headers.get("set-cookie") ?? "";
  const m = new RegExp(`(?:^|,\\s*)${name}=([^;]+)`).exec(sc);
  return m ? `${name}=${m[1]}` : null;
}

defineOracle({
  id: "security.identity.setup-route",
  owns: ["server/identity/setup.ts"],
  law: {
    id: "setup-link-one-time-csrf-closure-and-secret-hygiene",
    statement:
      "setupRoute enforces same-origin on POST, closes with 410 once any admin exists (except dev mode), redeems signed one-time setup links exactly once (capping spent history at 51) into an erga_setup cookie pass, validates GitHub manifest state and Google/deployer inputs without storing deployer tokens or echoing secrets, enforces non-agent person sessions on /setup/admin (clearing the pass on claim and returning 409 on race loss), and HTML-escapes tokenSteps.",
    authority: "server/identity/setup.ts",
  },
  arbitrary: Arbitrary.schema(SetupCaseSchema),
  histories: {
    fixedSeeds: [4, 29],
    runs: 6,
    fixed: [
      {
        name: "fresh-oauth-and-sso-full-setup",
        enters: [
          "setup-csrf-and-link-replay",
          "setup-github-manifest-and-google",
          "setup-deployer-passthrough-and-skip",
          "setup-admin-claim-and-410-closure",
          "setup-gate-sso-and-dev-preview",
        ],
        history: { origin: "https://fresh.example.com", adminLogin: "alice", ssoEmail: "ada@example.com" },
      },
      {
        name: "empty-sso-identity-and-bob-admin",
        history: { origin: "https://setup.example.com", adminLogin: "bob", ssoEmail: "" },
      },
    ],
  },
  states: [
    "setup-csrf-and-link-replay",
    "setup-github-manifest-and-google",
    "setup-deployer-passthrough-and-skip",
    "setup-admin-claim-and-410-closure",
    "setup-gate-sso-and-dev-preview",
  ],
  model: (h: SetupCase) => ({
    guards: {
      postBadOrigin403: 403,
      postMissingOrigin403: 403,
      noLinkNoCookie410: 410,
      badLink410: 410,
      settingUpFalseWithoutCookie: false,
      redeemLink302: 302,
      redeemLocation: "/setup",
      redeemNoStore: true,
      redeemSetCookie: true,
      settingUpTrueWithCookie: true,
      replayWithoutCookie410: 410,
      replayWithCookie302: 302,
      spentWindowCappedAt51: 51,
      headSetup200: 200,
      unknownPath404: 404,
    },
    oauthFlow: {
      initialStates: { github: "next", google: "next", deployer: "waiting", admin: "waiting" },
      githubBadState400: 400,
      githubBadCode400: 400,
      githubFailedCheck400NoSecret: true,
      githubValid303: 303,
      afterGithubStates: { github: "done", google: "optional", deployer: "next", admin: "next" },
      googleInvalid400PreservesIdHidesSecret: true,
      googleValid303: 303,
      afterGoogleStates: { github: "done", google: "done" },
    },
    deployerFlow: {
      skipQueryShowsSkippedNoSkipBtn: true,
      deployerError400HidesToken: true,
      deployerValid303ReceivesTrimmedTokenAndStoresNothing: true,
      readyRowShowsDoneAnd12CharHead: true,
      noDeployerRedirects303: 303,
      tokenStepsEscapedAndFieldPassword: true,
    },
    adminClaimAndClosure: {
      getAdminNoSessionRedirects302: { status: 302, loc: "/auth/sign-in?next=/setup/admin" },
      postAdminAgentRedirects303: { status: 303, loc: "/auth/sign-in?next=/setup/admin" },
      claimRaceLost409: 409,
      claimSuccess303ClearsCookie: true,
      settingUpFalseAfterAdmin: false,
      closedAfterAdmin410: 410,
      devPreviewStill200WhenAdminExists: 200,
    },
    gateMode: {
      githubRedirect302: 302,
      googleRedirect303: 303,
      gateHasNoProviderRows: true,
      gateTitleBecomeAdmin: true,
      gateShowsPassedEmailMatch: h.ssoEmail ? `, as <b>${h.ssoEmail}</b>` : "organization's sign-in.",
      personSessionShowsLogin: true,
    },
  }),
  targets: [
    {
      name: "setup-route-real",
      kind: "real",
      drive: async (h: SetupCase, observe) => {
        const id = ++setupSeq;
        const ghOrigin = `https://gh-setup-${id}.example.com`;
        const ggOrigin = `https://gg-setup-${id}.example.com`;
        const ghOkId = "Ov23liSetupGh001";
        const ghOkSec = "gh-setup-secret-ok01";
        const ghBadSec = "gh-setup-secret-bad1";
        const ggOkId = "12345678-setupgg01.apps.googleusercontent.com";
        const ggOkSec = "gg-setup-secret-ok01";
        const ggBadSec = "gg-setup-secret-bad1";

        const origFetch = globalThis.fetch;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url === `${ghOrigin}/api/app-manifests/goodcode1234/conversions`) {
            return Response.json({ client_id: ghOkId, client_secret: ghOkSec });
          }
          if (url === `${ghOrigin}/api/app-manifests/badcheck1234/conversions`) {
            return Response.json({ client_id: ghOkId, client_secret: ghBadSec });
          }
          if (url === `${ghOrigin}/login/oauth/access_token`) {
            const b = JSON.parse(String(init?.body ?? "{}")) as { client_secret?: string };
            return Response.json({ error: b.client_secret === ghOkSec ? "bad_verification_code" : "incorrect_client_credentials" });
          }
          if (url === `${ggOrigin}/token`) {
            const params = new URLSearchParams(String(init?.body ?? ""));
            return Response.json({ error: params.get("client_secret") === ggOkSec ? "invalid_grant" : "invalid_client" });
          }
          throw new Error(`Unexpected setup fetch: ${url}`);
        }) as unknown as typeof fetch;

        try {
          const ownMap = new Map<string, unknown>();
          const own = {
            get: async (k: string) => ownMap.get(k),
            put: async (k: string, v: unknown) => void ownMap.set(k, structuredClone(v)),
            delete: async (k: string) => void ownMap.delete(k),
          };
          const dir = new Directory(memory(), { admins: [], providers: ["github", "google", "sso"] });
          let currentSession: Session | null = null;
          let deployerState: DeployerSays = { ok: true, ready: false, head: null, version: "1", renewed: null };
          let deployerReceived: string[] = [];
          let deployerEnabled = true;

          const mkPlatform = (mode: "oauth" | "gate" = "oauth"): Platform =>
            ({
              secret: "setup-secret-key-01",
              dev: (u: URL) => u.hostname === "localhost",
              directory: dir,
              own,
              sessionOf: async () => currentSession,
              deploy: {
                live: false,
                deployer: deployerEnabled
                  ? {
                      account: "acct123",
                      worker: "erga-w",
                      ask: async (token?: string): Promise<DeployerSays> => {
                        if (token === undefined) return deployerState;
                        deployerReceived.push(token);
                        if (token === "cf-good-token-999") {
                          deployerState = { ok: true, ready: true, head: "abcdef0123456789ffff", version: "1", renewed: null };
                          return deployerState;
                        }
                        return { ok: false, why: "Token too broad" };
                      },
                    }
                  : null,
              },
              signIn:
                mode === "gate"
                  ? {
                      mode: "gate",
                      at: "alb",
                      alb: {
                        signer: "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/e/1",
                        issuer: "https://idp.example.com",
                        client: "c",
                      },
                      devLogin: null,
                      encryptionKey: "setup-enc-key-01",
                    }
                  : {
                      mode: "oauth",
                      apps: { github: { clientId: "", secret: "" }, google: { clientId: "", secret: "" } },
                      origins: { github: ghOrigin, google: ggOrigin },
                      issuer: null,
                      devLogin: null,
                      encryptionKey: "setup-enc-key-01",
                    },
            }) as unknown as Platform;

          const callSetupReq = async (platform: Platform, req: Request): Promise<Response> => {
            const r = await runOn(setupRoute, req, platform);
            if (!r) throw new Error("setupRoute returned nullish response");
            return toWeb(r);
          };
          const callSetup = (platform: Platform, path: string, init: RequestInit = {}) =>
            callSetupReq(platform, new Request(`${h.origin}${path}`, init));

          const p = mkPlatform("oauth");

          // 1. CSRF & Link redemption & replay protection & spent cap
          const postBadOrigin403 = (
            await callSetup(p, "/setup/google", { method: "POST", headers: { origin: "https://evil.example.com" } })
          ).status;
          const postMissingOrigin403 = (await callSetup(p, "/setup/google", { method: "POST" })).status;
          const noLinkNoCookie410 = (await callSetup(p, "/setup")).status;
          const badLink410 = (await callSetup(p, "/setup?t=tampered.token")).status;
          const settingUpFalseWithoutCookie = await settingUp(p, new Request(`${h.origin}/setup`));

          // Pre-seed 55 spent links to verify .slice(-50) caps stored history at 51
          ownMap.set(
            "setup:links",
            Array.from({ length: 55 }, (_, i) => `old-${i}`)
          );
          const linkToken = await SetupLink.seal(p.secret, { n: "nonce-fresh-1" });
          const redeemRes = await callSetup(p, `/setup?t=${encodeURIComponent(linkToken)}`);
          const cookie = extractCookiePair(redeemRes, "erga_setup")!;
          const spentWindowCappedAt51 = ((ownMap.get("setup:links") as string[]) ?? []).length;
          const settingUpTrueWithCookie = await settingUp(p, new Request(`${h.origin}/setup`, { headers: { cookie } }));
          const replayWithoutCookie410 = (await callSetup(p, `/setup?t=${encodeURIComponent(linkToken)}`)).status;
          const replayWithCookieRes = await callSetup(p, `/setup?t=${encodeURIComponent(linkToken)}`, { headers: { cookie } });
          const replayWithCookie302 =
            replayWithCookieRes.status === 302 && replayWithCookieRes.headers.get("location") === "/setup" ? 302 : 0;
          const headSetup200 = (await callSetup(p, "/setup", { method: "HEAD", headers: { cookie } })).status;
          const unknownPath404 = (await callSetup(p, "/setup/unknown", { headers: { cookie } })).status;
          observe("reach", "setup-csrf-and-link-replay");

          // 2. OAuth initial page, GitHub manifest, Google form
          const stateOf = (htmlStr: string, step: string) =>
            new RegExp(`data-step="${step}" data-state="([^"]+)"`).exec(htmlStr)?.[1] ?? "";
          const page0Html = await (await callSetup(p, "/setup", { headers: { cookie } })).text();
          const initialStates = {
            github: stateOf(page0Html, "github"),
            google: stateOf(page0Html, "google"),
            deployer: stateOf(page0Html, "deployer"),
            admin: stateOf(page0Html, "admin"),
          };
          const ghState = /settings\/apps\/new\?state=([^"&]+)/.exec(page0Html)?.[1] ?? "";
          const decodedGhState = decodeURIComponent(ghState);

          const githubBadState400 = (await callSetup(p, "/setup/github?state=bogus&code=goodcode1234", { headers: { cookie } })).status;
          const githubBadCode400 = (
            await callSetup(p, `/setup/github?state=${encodeURIComponent(decodedGhState)}&code=bad`, { headers: { cookie } })
          ).status;
          const ghFailRes = await callSetup(p, `/setup/github?state=${encodeURIComponent(decodedGhState)}&code=badcheck1234`, {
            headers: { cookie },
          });
          const ghFailHtml = await ghFailRes.text();
          const githubFailedCheck400NoSecret =
            ghFailRes.status === 400 && ghFailHtml.includes('class="problem"') && !ghFailHtml.includes(ghBadSec);

          const ghOkRes = await callSetup(p, `/setup/github?state=${encodeURIComponent(decodedGhState)}&code=goodcode1234`, {
            headers: { cookie },
          });
          const githubValid303 = ghOkRes.status === 303 && ghOkRes.headers.get("location") === "/setup" ? 303 : 0;
          const pageAfterGh = await (await callSetup(p, "/setup", { headers: { cookie } })).text();
          const afterGithubStates = {
            github: stateOf(pageAfterGh, "github"),
            google: stateOf(pageAfterGh, "google"),
            deployer: stateOf(pageAfterGh, "deployer"),
            admin: stateOf(pageAfterGh, "admin"),
          };

          const formHeaders = { cookie, origin: h.origin, "content-type": "application/x-www-form-urlencoded" };
          const ggFailRes = await callSetup(p, "/setup/google", {
            method: "POST",
            headers: formHeaders,
            body: new URLSearchParams({ clientId: ggOkId, secret: ggBadSec }).toString(),
          });
          const ggFailHtml = await ggFailRes.text();
          const googleInvalid400PreservesIdHidesSecret =
            ggFailRes.status === 400 &&
            ggFailHtml.includes(`value="${ggOkId}"`) &&
            !ggFailHtml.includes(ggBadSec) &&
            ggFailHtml.includes('class="problem"');

          const ggOkRes = await callSetup(p, "/setup/google", {
            method: "POST",
            headers: formHeaders,
            body: new URLSearchParams({ clientId: ggOkId, secret: ggOkSec }).toString(),
          });
          const googleValid303 = ggOkRes.status === 303 && ggOkRes.headers.get("location") === "/setup" ? 303 : 0;
          const pageAfterGg = await (await callSetup(p, "/setup", { headers: { cookie } })).text();
          const afterGoogleStates = {
            github: stateOf(pageAfterGg, "github"),
            google: stateOf(pageAfterGg, "google"),
          };
          observe("reach", "setup-github-manifest-and-google");

          // 3. Deployer flow: ?skip, error without echoing token, valid trimmed token (never stored), ready 12-char head, no deployer
          const skipHtml = await (await callSetup(p, "/setup?skip", { headers: { cookie } })).text();
          const skipQueryShowsSkippedNoSkipBtn =
            stateOf(skipHtml, "deployer") === "skipped" && skipHtml.includes("<b>Skipped.</b>") && !skipHtml.includes('href="/setup?skip"');

          const depErrRes = await callSetup(p, "/setup/deployer", {
            method: "POST",
            headers: formHeaders,
            body: new URLSearchParams({ token: "cf-bad-token-secret-xyz" }).toString(),
          });
          const depErrHtml = await depErrRes.text();
          const deployerError400HidesToken =
            depErrRes.status === 400 && depErrHtml.includes("Token too broad") && !depErrHtml.includes("cf-bad-token-secret-xyz");

          const depOkRes = await callSetup(p, "/setup/deployer", {
            method: "POST",
            headers: formHeaders,
            body: new URLSearchParams({ token: "  cf-good-token-999  " }).toString(),
          });
          const deployerValid303ReceivesTrimmedTokenAndStoresNothing =
            depOkRes.status === 303 &&
            depOkRes.headers.get("location") === "/setup" &&
            deployerReceived.includes("cf-good-token-999") &&
            !JSON.stringify([...ownMap.entries()]).includes("cf-good-token-999");

          const readyHtml = await (await callSetup(p, "/setup", { headers: { cookie } })).text();
          const readyRowShowsDoneAnd12CharHead =
            stateOf(readyHtml, "deployer") === "done" &&
            readyHtml.includes("<code>abcdef012345</code>") &&
            !readyHtml.includes("abcdef0123456789");

          deployerEnabled = false;
          const noDepRes = await callSetup(mkPlatform("oauth"), "/setup/deployer", {
            method: "POST",
            headers: formHeaders,
            body: new URLSearchParams({ token: "x" }).toString(),
          });
          const noDeployerRedirects303 = noDepRes.status === 303 && noDepRes.headers.get("location") === "/setup" ? 303 : 0;
          deployerEnabled = true;

          const escapedSteps = tokenSteps("acct<x>", "wk<y>");
          const tokenStepsEscapedAndFieldPassword =
            escapedSteps.includes("acct&lt;x&gt;") &&
            escapedSteps.includes("wk&lt;y&gt;-deployer") &&
            !escapedSteps.includes("<x>") &&
            TOKEN_FIELD.includes('type="password"');
          observe("reach", "setup-deployer-passthrough-and-skip");

          // 4. Gate mode (SSO) + logged-in person preview BEFORE claiming admin
          const gateP = mkPlatform("gate");
          const gateGhRes = await callSetup(gateP, "/setup/github", { headers: { cookie } });
          const gateGithub302 = gateGhRes.status === 302 && gateGhRes.headers.get("location") === "/setup" ? 302 : 0;
          const gateGgRes = await callSetup(gateP, "/setup/google", { method: "POST", headers: formHeaders, body: "" });
          const gateGoogle303 = gateGgRes.status === 303 && gateGgRes.headers.get("location") === "/setup" ? 303 : 0;
          const gateReq = withCaller(new Request(`${h.origin}/setup`, { headers: { cookie } }), {
            kind: "person",
            p: "sso",
            sub: "s1",
            email: h.ssoEmail,
            name: "",
            i: 1,
            e: 9999999999,
          });
          const gateHtml = await (await callSetupReq(gateP, gateReq)).text();
          const gateHasNoProviderRows = !gateHtml.includes('data-step="github"') && !gateHtml.includes('data-step="google"');
          const gateTitleBecomeAdmin = gateHtml.includes("<h2>Become the admin</h2>");
          const gateShowsPassedEmailMatch = h.ssoEmail
            ? gateHtml.includes(`, as <b>${h.ssoEmail}</b>`)
              ? `, as <b>${h.ssoEmail}</b>`
              : "missing"
            : gateHtml.includes("organization's sign-in.")
              ? "organization's sign-in."
              : "missing";

          // Person session shown on /setup; agent session ignored
          currentSession = { login: h.adminLogin, name: h.adminLogin, admin: false };
          const withPersonHtml = await (await callSetup(p, "/setup", { headers: { cookie } })).text();
          const personSessionShowsLogin = withPersonHtml.includes(`signed in as <b>${h.adminLogin}</b>`);

          // 5. /setup/admin claim flows & permanent 410 closure & dev preview
          currentSession = null;
          const getNoSessRes = await callSetup(p, "/setup/admin", { headers: { cookie } });
          currentSession = {
            login: h.adminLogin,
            name: h.adminLogin,
            admin: false,
            agent: { id: "g1", name: "bot", scope: "read" } as unknown as Session["agent"],
          };
          const postAgentRes = await callSetup(p, "/setup/admin", { method: "POST", headers: formHeaders });

          // Seed person account in directory so claim() can promote it, first test 409 race
          await dir.identities.createAccount(
            h.adminLogin,
            {
              provider: "github",
              subject: "gh-1",
              handle: h.adminLogin,
              name: h.adminLogin,
              emails: [{ email: `${h.adminLogin}@example.com`, verified: true }],
            },
            { role: "user" }
          );
          currentSession = { login: h.adminLogin, name: h.adminLogin, admin: false };
          const origClaim = dir.users.claim.bind(dir.users);
          dir.users.claim = async () => false;
          const claimRaceLost409 = (await callSetup(p, "/setup/admin", { method: "POST", headers: formHeaders })).status;
          dir.users.claim = origClaim;

          const claimOkRes = await callSetup(p, "/setup/admin", { method: "POST", headers: formHeaders });
          const claimSuccess303ClearsCookie =
            claimOkRes.status === 303 &&
            claimOkRes.headers.get("location") === "/" &&
            (claimOkRes.headers.get("set-cookie") ?? "").includes("Max-Age=0");
          const settingUpFalseAfterAdmin = await settingUp(p, new Request(`${h.origin}/setup`, { headers: { cookie } }));
          const closedAfterAdmin410 = (await callSetup(p, "/setup", { headers: { cookie } })).status;

          // Dev preview still renders 200 on localhost even when admin exists and no cookie is sent!
          const devRes = await callSetupReq(p, new Request("http://localhost:8787/setup"));
          const devPreviewStill200WhenAdminExists = devRes.status;
          // Ensure saved encrypted apps are intact in storage
          const savedGh = await new AuthApps(own, "setup-enc-key-01").values("github", "active");
          if (savedGh?.clientId !== ghOkId) throw new Error("GitHub app not persisted");
          observe("reach", "setup-admin-claim-and-410-closure");
          observe("reach", "setup-gate-sso-and-dev-preview");

          observe("out", {
            guards: {
              postBadOrigin403,
              postMissingOrigin403,
              noLinkNoCookie410,
              badLink410,
              settingUpFalseWithoutCookie,
              redeemLink302: redeemRes.status,
              redeemLocation: redeemRes.headers.get("location"),
              redeemNoStore: (redeemRes.headers.get("cache-control") ?? "").includes("no-store"),
              redeemSetCookie: Boolean(cookie),
              settingUpTrueWithCookie,
              replayWithoutCookie410,
              replayWithCookie302,
              spentWindowCappedAt51,
              headSetup200,
              unknownPath404,
            },
            oauthFlow: {
              initialStates,
              githubBadState400,
              githubBadCode400,
              githubFailedCheck400NoSecret,
              githubValid303,
              afterGithubStates,
              googleInvalid400PreservesIdHidesSecret,
              googleValid303,
              afterGoogleStates,
            },
            deployerFlow: {
              skipQueryShowsSkippedNoSkipBtn,
              deployerError400HidesToken,
              deployerValid303ReceivesTrimmedTokenAndStoresNothing,
              readyRowShowsDoneAnd12CharHead,
              noDeployerRedirects303,
              tokenStepsEscapedAndFieldPassword,
            },
            adminClaimAndClosure: {
              getAdminNoSessionRedirects302: { status: getNoSessRes.status, loc: getNoSessRes.headers.get("location") },
              postAdminAgentRedirects303: { status: postAgentRes.status, loc: postAgentRes.headers.get("location") },
              claimRaceLost409,
              claimSuccess303ClearsCookie,
              settingUpFalseAfterAdmin,
              closedAfterAdmin410,
              devPreviewStill200WhenAdminExists,
            },
            gateMode: {
              githubRedirect302: gateGithub302,
              googleRedirect303: gateGoogle303,
              gateHasNoProviderRows,
              gateTitleBecomeAdmin,
              gateShowsPassedEmailMatch,
              personSessionShowsLogin,
            },
          });
        } finally {
          globalThis.fetch = origFetch;
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("setup-link-one-time-csrf-closure-and-secret-hygiene", "out", obsOf(trace, "out"), exp, "setup route diverged") ?? pass,
  calibrations: [
    {
      name: "setup-link-replay-caught",
      law: "setup-link-one-time-csrf-closure-and-secret-hygiene",
      difference: "diverged",
      history: "fresh-oauth-and-sso-full-setup",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  guards: { ...(o.value as { guards: Record<string, unknown> }).guards, replayWithoutCookie410: 302 },
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});
