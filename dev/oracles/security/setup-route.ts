// Erga Security Oracle for First-Admin Server Setup (`server/identity/setup.ts`):
//   - CSRF origin check on POST
//   - One-time signed link redemption, replay protection, spent-link window cap, and erga_setup cookie pass
//   - Permanent 410 closure once an admin exists (except dev preview)
//   - GitHub manifest callback (state CSRF check, code exchange, AuthError handling, zero secret echo)
//   - Google OAuth setup form (AuthError handling, clientId preservation, zero secret echo)
//   - Deployer token pass-through (trimmed, never stored locally or echoed, ?skip, ready head slice)
//   - First-admin claim (session & non-agent enforcement, 409 race, cookie clearing on win)
//   - OAuth vs Gate (SSO) setup rows & HTML escaping in `tokenSteps` / `TOKEN_FIELD`
//   - Which step the page opens, each step's chip and title, a refusal in its own row, and what a step offers to do
//
// Survivors: 229 of the 264 faults that gaps.ts plants in server/identity/setup.ts are caught.
//   - The names "setup" and "setup-github" of the two signed kinds (2): a name only keeps one kind of signed string
//     from opening as another (server/signed.ts signs the name with the claims), and "" is a name no other kind has.
//   - CHIP's five words (5): the word in a step's chip. The law reads a step's state from `data-state`, not the word.
//   - `origin + CALLBACK_PATH` (1): the tool counts a `+` only between numbers, so one between strings is never run.
//   - `return false` as no value in spend (1): its one caller reads `!spend(...)`, and no value is false there too.
//   - `url.searchParams.get("code") ?? ""` (1): the provider tests the code with a pattern of 8 to 80 characters, and
//     "null" (4 characters) fails it as "" does.
//   - `deployer?.ask() ?? null` (1), `deployer && says` as `||` (1): what the deployer says is missing exactly when
//     the server has no deployer, and the page reads it only with `&&`, `?.` and `!!`.
//   - `set && mode == "oauth"` as `||` (1): `set` is null exactly when the mode is not "oauth".
//   - `o.problem.clientId ?? ""` (1): setApp gives a Google problem its client ID always.
//   - The words of a page that refuses: the two of gone, the two of closed, the two of 409, "Forbidden" and
//     "Not found" (8). The law holds each one's status.
//   - The frame of the page: the crumb "Setup" and its list, the title "Setup", the stylesheet's name "setup" (4),
//     and `agent: false` as true (1): with no session the bars have no agent panel either way.
//   - Words of a step: the two texts of a done provider, "below" in Google's steps, the admin step's "no admin yet"
//     and "First set up", and the three of the "later" line (8). The law holds each step's state, its title, which
//     one is open, its alerts and what it offers to do, not its prose.

import * as Effect from "effect/Effect";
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

/**
 * The page's steps as the person sees them, in order: each one's chip, which one is open, and a "!" for each alert in
 * it. The titles, and what the alerts say.
 */
function stepsOf(html: string): { rows: string[]; titles: string[]; alerts: string[] } {
  const steps = html
    .split('<li><details name="step"')
    .slice(1)
    .map((li) => ({
      head: / data-step="(\w+)" data-state="(\w+)"( open)?>/.exec(li),
      title: /<h2>([^<]*)<\/h2>/.exec(li)?.[1] ?? "",
      alerts: [...li.matchAll(/<p class="problem" role="alert">([^<]*)<\/p>/g)].map((m) => m[1]),
    }));
  return {
    rows: steps.map((r) => `${r.head?.[1]} [${r.head?.[2]}]${r.head?.[3] ?? ""}${r.alerts.map(() => " !").join("")}`),
    titles: steps.map((r) => r.title),
    alerts: steps.flatMap((r) => r.alerts),
  };
}

defineOracle({
  id: "security.identity.setup-route",
  owns: ["server/identity/setup.ts"],
  law: {
    id: "setup-link-one-time-csrf-closure-and-secret-hygiene",
    statement:
      "setupRoute enforces same-origin on POST, closes with 410 once any admin exists (except dev mode), redeems signed one-time setup links exactly once (capping spent history at 51) into an erga_setup cookie pass, validates GitHub manifest state and Google/deployer inputs without storing deployer tokens or echoing secrets, enforces non-agent person sessions on /setup/admin (clearing the pass on claim and returning 409 on race loss), and HTML-escapes tokenSteps. A link opens the page at /setup alone, also a new server's first; the page opens the step with a problem, else the first that is next, shows a refusal in its own row, offers a done step nothing to do again, and fails when the failure is no refusal of the values.",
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
      // A new server's first link: its storage has no list of used links yet.
      firstLinkOfANewServer: { status: 302, location: "/setup" },
      // The link opens the page at /setup alone: at another address it is not used up.
      linkAtAnotherAddress: { there: 410, thenAtSetup: 302 },
    },
    // What the page shows at each point: the open step is the one with a problem, else the first that is next.
    steps: {
      titles: ["Set up GitHub sign-in", "Set up Google sign-in", "Turn on automatic updates", "Sign in as the admin"],
      fresh: ["github [next] open", "google [next]", "deployer [waiting]", "admin [waiting]"],
      freshOffersNoAdminYet: true,
      githubAnswerNotForThisPage: {
        rows: ["github [next] open !", "google [next]", "deployer [waiting]", "admin [waiting]"],
        alerts: ["That answer from GitHub was not for this page. Try again."],
      },
      githubGaveNoCode: {
        rows: ["github [next] open !", "google [next]", "deployer [waiting]", "admin [waiting]"],
        // What the provider's own code said of the answer is in the row.
        alerts: ["GitHub&#39;s answer has no code for the app."],
      },
      afterGithub: ["github [done]", "google [optional]", "deployer [next] open", "admin [next]"],
      // A step that is done offers nothing to do again; the last step's sign-in comes back to /setup/admin.
      afterGithubOffers: { githubForm: false, googleForm: true, skip: true, skippedNote: false, signInBackToAdmin: true },
      // Signed in at the provider, with no account here yet: still the provider's button, not the organization's words.
      providersPersonWithNoAccount: { signInBackToAdmin: true, organizationWords: false, become: false },
      googleRefused: ["github [done]", "google [optional] open !", "deployer [next]", "admin [next]"],
      // A failure that is no refusal of the values (own storage is down) is no row's problem: the request fails.
      storageDownOnSave: "failed",
      afterGoogleOffersGoogleForm: false,
      deployerNotReady: { rows: ["github [done]", "google [done]", "deployer [next] open !", "admin [next]"], alerts: ["No token yet"] },
      deployerRefusedWhileNotReady: {
        rows: ["github [done]", "google [done]", "deployer [next] open !", "admin [next]"],
        alerts: ["Token too broad"],
      },
      readyWithNoHead: true,
      noDeployer: ["github [done]", "google [done]", "admin [next] open"],
      // Another new server, where Google is set up first: GitHub is optional then, and the last step is next.
      googleFirst: {
        signedInWithNothingSetUp: { admin: "admin [waiting]", become: false },
        rows: ["github [optional]", "google [done]", "deployer [done]", "admin [next] open"],
      },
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
          let ownIsDown = false;
          const storeOf = (map: Map<string, unknown>) => ({
            get: async (k: string) => map.get(k),
            put: async (k: string, v: unknown) => {
              if (ownIsDown) throw new Error("own storage is down: internal-detail-77");
              map.set(k, structuredClone(v));
            },
            delete: async (k: string) => void map.delete(k),
          });
          const own = storeOf(ownMap);
          const dir = new Directory(memory(), { admins: [], providers: ["github", "google", "sso"] });
          let currentSession: Session | null = null;
          let deployerState: DeployerSays = { ok: true, ready: false, head: null, version: "1", renewed: null };
          let deployerReceived: string[] = [];
          let deployerEnabled = true;

          const mkPlatform = (mode: "oauth" | "gate" = "oauth", store = own): Platform =>
            ({
              secret: "setup-secret-key-01",
              dev: (u: URL) => u.hostname === "localhost",
              directory: dir,
              own: store,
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

          const firstLink = await SetupLink.seal(p.secret, { n: "nonce-first-0" });
          const firstLinkRes = await callSetup(p, `/setup?t=${encodeURIComponent(firstLink)}`);
          const firstLinkOfANewServer = { status: firstLinkRes.status, location: firstLinkRes.headers.get("location") };
          const otherLink = encodeURIComponent(await SetupLink.seal(p.secret, { n: "nonce-elsewhere-2" }));
          const linkAtAnotherAddress = {
            there: (await callSetup(p, `/setup/github?t=${otherLink}`)).status,
            thenAtSetup: (await callSetup(p, `/setup?t=${otherLink}`)).status,
          };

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
          const fresh = stepsOf(page0Html);
          const freshOffersNoAdminYet = !page0Html.includes('action="/setup/admin"') && !page0Html.includes("/auth/");

          const badStateRes = await callSetup(p, "/setup/github?state=bogus&code=goodcode1234", { headers: { cookie } });
          const githubBadState400 = badStateRes.status;
          const badState = stepsOf(await badStateRes.text());
          const badCodeRes = await callSetup(p, `/setup/github?state=${encodeURIComponent(decodedGhState)}&code=bad`, {
            headers: { cookie },
          });
          const githubBadCode400 = badCodeRes.status;
          const badCode = stepsOf(await badCodeRes.text());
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

          const signInBackToAdmin = 'href="/auth/github?next=%2Fsetup%2Fadmin"';
          const afterGithubOffers = {
            githubForm: pageAfterGh.includes("/settings/apps/new"),
            googleForm: pageAfterGh.includes('action="/setup/google"'),
            skip: pageAfterGh.includes('href="/setup?skip"'),
            skippedNote: pageAfterGh.includes("<b>Skipped.</b>"),
            signInBackToAdmin: pageAfterGh.includes(signInBackToAdmin),
          };
          const noAccountHtml = await (
            await callSetupReq(
              p,
              withCaller(new Request(`${h.origin}/setup`, { headers: { cookie } }), {
                kind: "person",
                p: "github",
                sub: "gh-77",
                email: "new@example.com",
                name: "New Person",
                i: 1,
                e: 9999999999,
              })
            )
          ).text();
          const providersPersonWithNoAccount = {
            signInBackToAdmin: noAccountHtml.includes(signInBackToAdmin),
            organizationWords: noAccountHtml.includes("organization"),
            become: noAccountHtml.includes('action="/setup/admin"'),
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

          const googleRefused = stepsOf(ggFailHtml).rows;
          const saveGoogle = () =>
            callSetup(p, "/setup/google", {
              method: "POST",
              headers: formHeaders,
              body: new URLSearchParams({ clientId: ggOkId, secret: ggOkSec }).toString(),
            });
          ownIsDown = true;
          const storageDownOnSave = await saveGoogle().then(
            (r) => `answered ${r.status}`,
            () => "failed"
          );
          ownIsDown = false;
          const ggOkRes = await saveGoogle();
          const googleValid303 = ggOkRes.status === 303 && ggOkRes.headers.get("location") === "/setup" ? 303 : 0;
          const pageAfterGg = await (await callSetup(p, "/setup", { headers: { cookie } })).text();
          const afterGoogleStates = {
            github: stateOf(pageAfterGg, "github"),
            google: stateOf(pageAfterGg, "google"),
          };
          const afterGoogleOffersGoogleForm = pageAfterGg.includes('action="/setup/google"');
          observe("reach", "setup-github-manifest-and-google");

          // The deployer itself says why it is not ready: its row says so. A token that it refuses then shows that
          // refusal alone.
          const quiet = deployerState;
          deployerState = { ok: false, why: "No token yet" };
          const notReady = stepsOf(await (await callSetup(p, "/setup", { headers: { cookie } })).text());
          const refusedNotReady = stepsOf(
            await (
              await callSetup(p, "/setup/deployer", {
                method: "POST",
                headers: { cookie, origin: h.origin, "content-type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({ token: "cf-bad-token-secret-abc" }).toString(),
              })
            ).text()
          );
          deployerState = quiet;
          deployerReceived = [];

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

          // A deployer that is ready and names no commit, and a server that has no deployer at all.
          const withHead = deployerState;
          deployerState = { ok: true, ready: true, head: null, version: "1", renewed: null };
          const readyWithNoHead = (await (await callSetup(p, "/setup", { headers: { cookie } })).text()).includes(
            "<p>Ready. New releases deploy automatically."
          );
          deployerState = withHead;

          deployerEnabled = false;
          const noDeployer = stepsOf(await (await callSetup(mkPlatform("oauth"), "/setup", { headers: { cookie } })).text()).rows;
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

          // Another new server (its own storage), where the person sets up Google first.
          const second = mkPlatform("oauth", storeOf(new Map()));
          currentSession = { login: h.adminLogin, name: h.adminLogin, admin: false };
          const nothingSetHtml = await (await callSetup(second, "/setup", { headers: { cookie } })).text();
          currentSession = null;
          await callSetup(second, "/setup/google", {
            method: "POST",
            headers: formHeaders,
            body: new URLSearchParams({ clientId: ggOkId, secret: ggOkSec }).toString(),
          });
          const googleFirst = {
            signedInWithNothingSetUp: {
              admin: stepsOf(nothingSetHtml).rows.at(-1),
              become: nothingSetHtml.includes('action="/setup/admin"'),
            },
            rows: stepsOf(await (await callSetup(second, "/setup", { headers: { cookie } })).text()).rows,
          };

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
          await Effect.runPromise(
            dir.identities.createAccount(
              h.adminLogin,
              {
                provider: "github",
                subject: "gh-1",
                handle: h.adminLogin,
                name: h.adminLogin,
                emails: [{ email: `${h.adminLogin}@example.com`, verified: true }],
              },
              { role: "user" }
            )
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
              firstLinkOfANewServer,
              linkAtAnotherAddress,
            },
            steps: {
              titles: fresh.titles,
              fresh: fresh.rows,
              freshOffersNoAdminYet,
              githubAnswerNotForThisPage: { rows: badState.rows, alerts: badState.alerts },
              githubGaveNoCode: { rows: badCode.rows, alerts: badCode.alerts },
              afterGithub: stepsOf(pageAfterGh).rows,
              afterGithubOffers,
              providersPersonWithNoAccount,
              googleRefused,
              storageDownOnSave,
              afterGoogleOffersGoogleForm,
              deployerNotReady: { rows: notReady.rows, alerts: notReady.alerts },
              deployerRefusedWhileNotReady: { rows: refusedNotReady.rows, alerts: refusedNotReady.alerts },
              readyWithNoHead,
              noDeployer,
              googleFirst,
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
