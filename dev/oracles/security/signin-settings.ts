// Erga Security Oracle for OAuth & gate sign-in settings (`server/identity/settings.ts`).

import { Arbitrary, Schema } from "effect";
import { Directory } from "../../../server/directory/index.ts";
import { AuthApps } from "../../../server/identity/apps.ts";
import { type AppValues, type Provider, PROVIDERS } from "../../../server/identity/providers.ts";
import {
  accountLookup,
  appsSet,
  authOps,
  providersOn,
  type SignInPlatform,
  setUpApp,
  signInApp,
  signInChoices,
  testedSignIn,
} from "../../../server/identity/settings.ts";
import { OIDC, SIGN_IN_PROVIDERS, SSO } from "../../../shared/sign-in.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { catchAuthErr, catchNotAllowed, makeMemoryStorage } from "./signin-apps.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ===========================================================================
// ORACLE: `settings.ts` (signInApp fallback, testedSignIn, accountLookup, providersOn, setProvider lockout, setUpApp, authOps)
// ===========================================================================

const SettingsCaseSchema = Schema.Struct({
  tag: Schema.Literals(["case-a", "case-b"]),
  withIssuer: Schema.Boolean,
  issuerLabel: Schema.Literals(["Corp SSO", "Okta"]),
  logThrows: Schema.Boolean,
});

type SettingsCase = typeof SettingsCaseSchema.Type;

let settingsRunSeq = 0;

defineOracle({
  id: "security.identity.settings",
  owns: ["server/identity/settings.ts"],
  law: {
    id: "sign-in-settings-fallback-lockout-and-admin-auth",
    statement:
      "settings enforces gate vs OAuth mode boundaries, admin-only access on every authOps method, automatic fallback to working deploy credentials when page values are misconfigured or storage fails, testedSignIn promotion/note rules, accountLookup provider restrictions, anti-lockout provider toggle rules (working check, at least one working alternative, caller identity protection), and setup app activation.",
    authority: "server/identity/settings.ts",
  },
  arbitrary: Arbitrary.schema(SettingsCaseSchema),
  histories: {
    fixedSeeds: [9, 31],
    runs: 6,
    fixed: [
      {
        name: "oauth-and-gate-full-matrix",
        enters: [
          "settings-gate-mode-refusals",
          "settings-signin-app-deploy-fallback",
          "settings-tested-signin-promote-and-note",
          "settings-account-lookup-and-choices",
          "settings-set-provider-lockout-guards",
          "settings-setup-app-and-apps-set",
          "settings-auth-ops-admin-enforcement",
        ],
        history: { tag: "case-a", withIssuer: true, issuerLabel: "Corp SSO", logThrows: false },
      },
      {
        name: "no-issuer-changelog-error-resilient",
        history: { tag: "case-b", withIssuer: false, issuerLabel: "Okta", logThrows: true },
      },
    ],
  },
  states: [
    "settings-gate-mode-refusals",
    "settings-signin-app-deploy-fallback",
    "settings-tested-signin-promote-and-note",
    "settings-account-lookup-and-choices",
    "settings-set-provider-lockout-guards",
    "settings-setup-app-and-apps-set",
    "settings-auth-ops-admin-enforcement",
  ],
  model: (h: SettingsCase) => ({
    gate: {
      statusMode: "gate",
      choices: [{ id: SSO, label: SIGN_IN_PROVIDERS[SSO].label }],
      signInAppRefused: true,
      saveRefused: true,
      setProviderRefused: true,
      discardRefused: true,
      clearRefused: true,
      lookupRefused: true,
    },
    adminGuards: {
      nonAdminAll5Refused: true,
      adminFalseAll5Refused: true,
    },
    signInAppFallback: {
      pendingNullInitially: true,
      pageUsedWhenWorking: "Ov23liPageOk0001",
      fallbackToDeployWhenPageBroken: "Ov23liDeployOk01",
      staysPageWhenDeployAlsoBroken: "Ov23liPageBad001",
      storageErrorActiveFallsBackToDeploy: "Ov23liDeployOk01",
      storageErrorPendingReturnsNull: true,
    },
    tested: {
      staleReturnsFalse: false,
      nonAdminNotesTestAndFalse: true,
      adminPromotesAndReturnsTrue: true,
      secondPromoteReturnsFalse: false,
    },
    lookupAndChoices: {
      githubFound: { subject: "42", handle: "octocat" },
      githubMissingNull: true,
      googleRefused: true,
      unknownRefused: true,
      defaultProvidersOn: { github: true, google: false },
      partialProvidersMerged: { github: true, google: true },
      storageErrorFallbackDefault: { github: true, google: false },
      choices: h.withIssuer
        ? [
            { id: "github", label: PROVIDERS.github.label },
            { id: "google", label: PROVIDERS.google.label },
            { id: OIDC, label: h.issuerLabel },
          ]
        : [
            { id: "github", label: PROVIDERS.github.label },
            { id: "google", label: PROVIDERS.google.label },
          ],
    },
    setProvider: {
      bogusProviderRefused: true,
      noopWhenSameState: { github: true, google: false },
      turnOnBrokenRefused: true,
      turnOnWorkingOk: { github: true, google: true },
      turnOffOnlyProviderRefused: true,
      turnOffWhenOtherBrokenRefused: true,
      turnOffOwnProviderNoIdentityFallbackRefused: true,
      turnOffOwnProviderExplicitIdentityRefused: true,
      turnOffByOtherProviderAdminOk: { github: false, google: true },
      devModeAllowsTurningOnBroken: true,
    },
    setupAndOps: {
      appsSetZeroHttpCalls: true,
      appsSetBefore: { github: true, google: false },
      setUpAppRejectsBroken: true,
      setUpAppActivatesAndEnablesProvider: { github: true, google: true },
      oauthStatusOkAndSecretFree: true,
      opsSaveDiscardClearWork: true,
    },
  }),
  targets: [
    {
      name: "settings-real",
      kind: "real",
      drive: async (h: SettingsCase, observe) => {
        const runId = ++settingsRunSeq;
        const ghOrigin = `https://gh-${h.tag}-${runId}.example.com`;
        const ggOrigin = `https://gg-${h.tag}-${runId}.example.com`;
        const ghDeployOk: AppValues = { clientId: "Ov23liDeployOk01", secret: "gh-deploy-secret-ok1" };
        const ghDeployBad: AppValues = { clientId: "Ov23liDeployBd01", secret: "gh-deploy-secret-bd1" };
        const ghPageOk: AppValues = { clientId: "Ov23liPageOk0001", secret: "gh-page-secret-ok123" };
        const ghPageBad: AppValues = { clientId: "Ov23liPageBad001", secret: "gh-page-secret-bad12" };
        const ggOk: AppValues = {
          clientId: "12345678-googleok1234.apps.googleusercontent.com",
          secret: "gg-client-secret-ok1",
        };
        const ggBad: AppValues = {
          clientId: "12345678-googlebd1234.apps.googleusercontent.com",
          secret: "gg-client-secret-bd1",
        };

        const workingSet = new Set<string>([ghDeployOk.secret, ghPageOk.secret, ggOk.secret]);
        let fetchCount = 0;
        const origFetch = globalThis.fetch;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          fetchCount++;
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url === `${ghOrigin}/login/oauth/access_token`) {
            const body = JSON.parse(String(init?.body ?? "{}")) as { client_id?: string; client_secret?: string };
            if (workingSet.has(body.client_secret ?? "")) return Response.json({ error: "bad_verification_code" });
            return Response.json({ error: "incorrect_client_credentials" });
          }
          if (url === `${ghOrigin}/api/users/octocat`) {
            return Response.json({ id: 42, login: "octocat", type: "User" });
          }
          if (url === `${ghOrigin}/api/users/nobody`) {
            return new Response("not found", { status: 404 });
          }
          if (url === `${ggOrigin}/token`) {
            const params = new URLSearchParams(String(init?.body ?? ""));
            if (workingSet.has(params.get("client_secret") ?? "")) return Response.json({ error: "invalid_grant" });
            return Response.json({ error: "invalid_client", error_description: "Unauthorized" });
          }
          throw new Error(`Unexpected fetch URL: ${url}`);
        }) as unknown as typeof fetch;

        try {
          const dir = new Directory(memory(), { admins: ["alice"], providers: ["github", "google", "sso"] });
          // Create alice (no explicit identity -> fallback provider "github"), bob (google identity), carol (non-admin)
          await dir.users.add({ login: "alice", admin: true }, "alice", { role: "admin" });
          await dir.identities.createAccount(
            "bob",
            {
              provider: "google",
              subject: "g-bob",
              handle: "bob@example.com",
              name: "Bob",
              emails: [{ email: "bob@example.com", verified: true }],
            },
            { role: "admin" }
          );
          await dir.users.add({ login: "alice", admin: true }, "carol", { role: "user" });

          if (h.logThrows) {
            dir.config.record = async () => {
              throw new Error("changelog unavailable");
            };
          }

          const mkPlatform = (
            mem: ReturnType<typeof makeMemoryStorage>,
            opts: {
              mode?: "oauth" | "gate";
              ghDeploy?: AppValues;
              ggDeploy?: AppValues;
              devLogin?: string | null;
              withIssuer?: boolean;
              ghOriginOverride?: string;
              ggOriginOverride?: string;
            } = {}
          ): SignInPlatform => ({
            deploy: { live: false, deployer: null } as unknown as SignInPlatform["deploy"],
            directory: dir,
            own: mem.storage,
            dev: (u) => u.hostname === "localhost",
            signIn:
              opts.mode === "gate"
                ? {
                    mode: "gate",
                    at: "alb",
                    alb: {
                      signer: "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/e/1",
                      issuer: "https://idp.example.com",
                      client: "c",
                    },
                    devLogin: null,
                    encryptionKey: "enc-key",
                  }
                : {
                    mode: "oauth",
                    apps: { github: opts.ghDeploy ?? ghDeployOk, google: opts.ggDeploy ?? { clientId: "", secret: "" } },
                    origins: { github: opts.ghOriginOverride ?? ghOrigin, google: opts.ggOriginOverride ?? ggOrigin },
                    issuer: opts.withIssuer
                      ? ({ label: h.issuerLabel } as unknown as Extract<SignInPlatform["signIn"], { mode: "oauth" }>["issuer"])
                      : null,
                    devLogin: opts.devLogin ?? null,
                    encryptionKey: "enc-key-settings-1",
                  },
          });

          const adminAlice = { login: "alice", admin: true };
          const adminBob = { login: "bob", admin: true };
          const nonAdminCarol = { login: "carol", admin: false };
          const adminWithFlagFalse = { login: "alice", admin: false };

          // 1. Gate mode checks
          const gateMem = makeMemoryStorage();
          const gateP = mkPlatform(gateMem, { mode: "gate" });
          const gateOps = authOps(gateP, "https://erga.example.com");
          const gateStatus = await gateOps.status(adminAlice);
          const gateChoices = await signInChoices(gateP);
          const gateSignInAppRefused = (await catchAuthErr(() => signInApp(gateP, "active", "github")))?.isAuth === true;
          const gateSaveRefused = (await catchAuthErr(() => gateOps.save(adminAlice, ghPageOk, "github")))?.isAuth === true;
          const gateSetProvRefused = (await catchAuthErr(() => gateOps.setProvider(adminAlice, "google", true)))?.isAuth === true;
          const gateDiscardRefused = (await catchAuthErr(() => gateOps.discard(adminAlice, "github")))?.isAuth === true;
          const gateClearRefused = (await catchAuthErr(() => gateOps.clear(adminAlice, false, "github")))?.isAuth === true;
          const gateLookupRefused = (await catchNotAllowed(() => accountLookup(() => gateP)("github", "octocat")))?.isNotAllowed === true;
          observe("reach", "settings-gate-mode-refusals");

          // 2. authOps admin enforcement (all 5 methods reject non-admin AND admin:false!)
          const mem = makeMemoryStorage();
          const p = mkPlatform(mem, { withIssuer: h.withIssuer });
          const ops = authOps(p, "https://erga.example.com");
          const checkAll5Refused = async (caller: { login: string; admin: boolean }) => {
            const results = await Promise.all([
              catchNotAllowed(() => ops.status(caller)),
              catchNotAllowed(() => ops.setProvider(caller, "google", true)),
              catchNotAllowed(() => ops.save(caller, ghPageOk, "github")),
              catchNotAllowed(() => ops.discard(caller, "github")),
              catchNotAllowed(() => ops.clear(caller, false, "github")),
            ]);
            return results.every((r) => r?.isNotAllowed === true);
          };
          const nonAdminAll5Refused = await checkAll5Refused(nonAdminCarol);
          const adminFalseAll5Refused = await checkAll5Refused(adminWithFlagFalse);
          observe("reach", "settings-auth-ops-admin-enforcement");

          // 3. signInApp fallback behavior
          const pendingNullInitially = (await signInApp(p, "pending", "github")) === null;
          const apps = new AuthApps(mem.storage, "enc-key-settings-1");
          await apps.keep("github", "active", ghPageOk, adminAlice);
          const pageUsedWhenWorking = (await signInApp(p, "active", "github"))?.clientId;
          // Misconfigured page values + working deploy -> falls back to deploy!
          await apps.keep("github", "active", ghPageBad, adminAlice);
          const fallbackToDeployWhenPageBroken = (await signInApp(p, "active", "github"))?.clientId;
          // Misconfigured page values + broken deploy -> stays on page values!
          const pBrokenDeploy = mkPlatform(mem, { ghDeploy: ghDeployBad });
          const staysPageWhenDeployAlsoBroken = (await signInApp(pBrokenDeploy, "active", "github"))?.clientId;
          // Storage read failure -> active returns deploy, pending returns null!
          mem.setThrowOnGet(true);
          const storageErrorActiveFallsBackToDeploy = (await signInApp(p, "active", "github"))?.clientId;
          const storageErrorPendingReturnsNull = (await signInApp(p, "pending", "github")) === null;
          mem.setThrowOnGet(false);
          observe("reach", "settings-signin-app-deploy-fallback");

          // 4. testedSignIn (stale, non-admin note, admin promote, second promote false)
          await apps.keep("github", "pending", ghPageOk, adminAlice);
          const staleReturnsFalse = await testedSignIn(p, "wrong-id", { kind: "in", login: "alice", admin: true }, "github");
          const nonAdminRes = await testedSignIn(p, ghPageOk.clientId, { kind: "in", login: "carol", admin: false }, "github");
          const pendingReadAfterNote = (await apps.read("github")).pending;
          const nonAdminNotesTestAndFalse =
            nonAdminRes === false && pendingReadAfterNote?.test?.ok === false && pendingReadAfterNote.test.by === "carol";
          const adminPromotesAndReturnsTrue = await testedSignIn(
            p,
            ghPageOk.clientId,
            { kind: "in", login: "alice", admin: true },
            "github"
          );
          const secondPromoteReturnsFalse = await testedSignIn(p, ghPageOk.clientId, { kind: "in", login: "alice", admin: true }, "github");
          observe("reach", "settings-tested-signin-promote-and-note");

          // 5. accountLookup & providersOn & signInChoices
          const lookup = accountLookup(() => p);
          const githubFound = await lookup("github", "octocat");
          const githubMissingNull = (await lookup("github", "nobody")) === null;
          const googleRefused = (await catchNotAllowed(() => lookup("google", "bob@example.com")))?.isNotAllowed === true;
          const unknownRefused = (await catchNotAllowed(() => lookup("unknown-prov", "x")))?.isNotAllowed === true;

          const defaultProvidersOn = await providersOn(p);
          await mem.storage.put("auth:providers", { google: true });
          const partialProvidersMerged = await providersOn(p);
          const choices = await signInChoices(p);
          mem.setThrowOnGet(true);
          const storageErrorFallbackDefault = await providersOn(p);
          mem.setThrowOnGet(false);
          await mem.storage.delete("auth:providers");
          observe("reach", "settings-account-lookup-and-choices");

          // 6. setProvider anti-lockout rules
          const bogusProviderRefused = (await catchAuthErr(() => ops.setProvider(adminAlice, "bogus" as Provider, true)))?.isAuth === true;
          const noopWhenSameState = await ops.setProvider(adminAlice, "github", true);
          // Turn on Google when broken -> refused
          const turnOnBrokenRefused = (await catchAuthErr(() => ops.setProvider(adminAlice, "google", true)))?.isAuth === true;
          // Turn off GitHub when it is the only one on -> refused
          const turnOffOnlyProviderRefused = (await catchAuthErr(() => ops.setProvider(adminAlice, "github", false)))?.isAuth === true;
          // Set Google to broken app, force-enable in storage, try turning off GitHub -> refused (other on provider broken!)
          await apps.keep("google", "active", ggBad, adminAlice);
          await mem.storage.put("auth:providers", { github: true, google: true });
          const turnOffWhenOtherBrokenRefused = (await catchAuthErr(() => ops.setProvider(adminBob, "github", false)))?.isAuth === true;
          // Now give Google working app & reset providers to default, turn on Google via ops -> succeeds!
          await mem.storage.delete("auth:providers");
          await apps.keep("google", "active", ggOk, adminAlice);
          const turnOnWorkingOk = await ops.setProvider(adminAlice, "google", true);
          // Alice (no identity row -> fallback github) tries to turn off github -> refused!
          const turnOffOwnProviderNoIdentityFallbackRefused =
            (await catchAuthErr(() => ops.setProvider(adminAlice, "github", false)))?.isAuth === true;
          // Bob (explicit google identity) tries to turn off google -> refused!
          const turnOffOwnProviderExplicitIdentityRefused =
            (await catchAuthErr(() => ops.setProvider(adminBob, "google", false)))?.isAuth === true;
          // Bob (google identity) turns off github -> succeeds!
          const turnOffByOtherProviderAdminOk = await ops.setProvider(adminBob, "github", false);
          // Dev mode allows turning on a broken provider without live check
          const devMem = makeMemoryStorage();
          const devP = mkPlatform(devMem, { devLogin: "alice" });
          const devOps = authOps(devP, "http://localhost:8787");
          const devOn = await devOps.setProvider(adminAlice, "google", true);
          const devModeAllowsTurningOnBroken = devOn.google === true;
          observe("reach", "settings-set-provider-lockout-guards");

          // 7. appsSet, setUpApp, authOps.status / save / discard / clear
          const setupMem = makeMemoryStorage();
          const setupP = mkPlatform(setupMem, { ghDeploy: ghDeployOk, ggDeploy: { clientId: "", secret: "" } });
          const fetchesBeforeAppsSet = fetchCount;
          const appsSetBefore = await appsSet(setupP);
          const appsSetZeroHttpCalls = fetchCount === fetchesBeforeAppsSet;
          const setUpAppRejectsBroken = (await catchAuthErr(() => setUpApp(setupP, "google", ggBad)))?.isAuth === true;
          await setUpApp(setupP, "google", ggOk);
          const setUpAppActivatesAndEnablesProvider = await providersOn(setupP);

          const st = await authOps(setupP, "https://erga.example.com").status(adminAlice);
          const stJson = JSON.stringify(st);
          const oauthStatusOkAndSecretFree =
            st.mode === "oauth" &&
            st.apps.github.inUse.clientId === ghDeployOk.clientId &&
            st.apps.google.inUse.clientId === ggOk.clientId &&
            !stJson.includes(ghDeployOk.secret) &&
            !stJson.includes(ggOk.secret);

          const setupOps = authOps(setupP, "https://erga.example.com");
          const saved = await setupOps.save(adminAlice, ghPageOk, "github");
          const discarded = await setupOps.discard(adminAlice, "github");
          const cleared = await setupOps.clear(adminAlice, true, "google");
          const opsSaveDiscardClearWork = saved.kept === "pending" && discarded.discarded === true && cleared.cleared === true;
          observe("reach", "settings-setup-app-and-apps-set");

          observe("out", {
            gate: {
              statusMode: gateStatus.mode,
              choices: gateChoices,
              signInAppRefused: gateSignInAppRefused,
              saveRefused: gateSaveRefused,
              setProviderRefused: gateSetProvRefused,
              discardRefused: gateDiscardRefused,
              clearRefused: gateClearRefused,
              lookupRefused: gateLookupRefused,
            },
            adminGuards: {
              nonAdminAll5Refused,
              adminFalseAll5Refused,
            },
            signInAppFallback: {
              pendingNullInitially,
              pageUsedWhenWorking,
              fallbackToDeployWhenPageBroken,
              staysPageWhenDeployAlsoBroken,
              storageErrorActiveFallsBackToDeploy,
              storageErrorPendingReturnsNull,
            },
            tested: {
              staleReturnsFalse,
              nonAdminNotesTestAndFalse,
              adminPromotesAndReturnsTrue,
              secondPromoteReturnsFalse,
            },
            lookupAndChoices: {
              githubFound,
              githubMissingNull,
              googleRefused,
              unknownRefused,
              defaultProvidersOn,
              partialProvidersMerged,
              storageErrorFallbackDefault,
              choices,
            },
            setProvider: {
              bogusProviderRefused,
              noopWhenSameState,
              turnOnBrokenRefused,
              turnOnWorkingOk,
              turnOffOnlyProviderRefused,
              turnOffWhenOtherBrokenRefused,
              turnOffOwnProviderNoIdentityFallbackRefused,
              turnOffOwnProviderExplicitIdentityRefused,
              turnOffByOtherProviderAdminOk,
              devModeAllowsTurningOnBroken,
            },
            setupAndOps: {
              appsSetZeroHttpCalls,
              appsSetBefore,
              setUpAppRejectsBroken,
              setUpAppActivatesAndEnablesProvider,
              oauthStatusOkAndSecretFree,
              opsSaveDiscardClearWork,
            },
          });
        } finally {
          globalThis.fetch = origFetch;
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("sign-in-settings-fallback-lockout-and-admin-auth", "out", obsOf(trace, "out"), exp, "settings diverged") ?? pass,
  calibrations: [
    {
      name: "lockout-own-provider-off-caught",
      law: "sign-in-settings-fallback-lockout-and-admin-auth",
      difference: "diverged",
      history: "oauth-and-gate-full-matrix",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  setProvider: {
                    ...(o.value as { setProvider: Record<string, unknown> }).setProvider,
                    turnOffOwnProviderExplicitIdentityRefused: false,
                  },
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});
