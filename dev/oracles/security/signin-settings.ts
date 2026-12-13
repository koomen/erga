// Erga Security Oracle for OAuth & gate sign-in settings (`server/identity/settings.ts`).
// Imported by dev/oracles/security/signin-providers-laws.ts.
//
// Survivors: 147 of the 171 faults that gaps.ts plants in server/identity/settings.ts are caught.
//   - Words of a refusal (6): the gate's message (1), " or " between providers' names (2), the setup page's summary
//     and reasons (3). The law holds that each is refused, not what it says.
//   - `e instanceof Error ? e.message : e` in the two lines logged when own storage fails (4): the log's words.
//   - `if (!on.length)` never (1): with no other provider on, none works either, so the next check refuses it.
//   - `by.via ?? null` and `by.grant ?? null` without the `?? null` (2): the changelog's record takes nothing as null.
//   - `by.via ?? undefined` in mustAdmin's actor (2): mustAdmin reads only the login and `admin`.
//   - "waiting" and "none" as "" (2): testEnded asks only whether the state is "none", and a state with no client ID
//     matches no test, so it is stale either way.
//   - `if (effect.do == "note")` always (1): a stale test names values that do not wait, and noteTest writes only for
//     the values that wait.
//   - "active" as "" in accountLookup and in setProvider's check (2): any name but "pending" reads the values in use.
//     It differs only while own storage fails, where signInApp's own answer (the deploy's) is held.
//   - `?? { clientId: "", secret: "" }` (1): for "active", signInApp gives the values in use or the deploy's, not null.
//   - `now.source == "page" && deploy.clientId && deploy.secret` in signInApp, always or with `||` (3): a deploy that
//     lacks a value does not check as working, so the page's values are used either way; only the provider is asked
//     once more, which this law does not count.

import * as Effect from "effect/Effect";
import { agentTools, toolsFor } from "../../../agents/tools.ts";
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
      "settings enforces gate vs OAuth mode boundaries, admin-only access on every authOps method, automatic fallback to working deploy credentials when page values are misconfigured or storage fails, testedSignIn promotion/note rules, accountLookup provider restrictions, anti-lockout provider toggle rules (working check, at least one working alternative, caller identity protection, none of them for turning on), and setup app activation. Only an admin with an alternative usable on this host can skip the test. Failure to read enabled providers blocks the skip. Approval must still match the pending revision at promotion. A provider is asked once a minute for the same values, at its own origin; values saved while a test sign-in ran are not put in use; and each change has one line in the changelog, with who made it and through which agent.",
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
      // The same values again within a minute: no request to the provider.
      requestsForSameValuesAgain: 0,
      // A provider at another origin says the page's values work: they are in use there, whatever the first origin said.
      checkedAtItsOwnOrigin: "Ov23liPageBad001",
    },
    tested: {
      staleReturnsFalse: false,
      nonAdminNotesTestAndFalse: true,
      // Other values were saved while the test ran: nothing goes in use, and the new values still wait.
      valuesChangedDuringTest: { inUseNow: false, inUse: "Ov23liPageBad001", waiting: "Ov23liRaceVal001" },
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
      turnOnOwnProviderOk: { github: true, google: true },
      devModeAllowsTurningOnBroken: true,
    },
    setupAndOps: {
      appsSetZeroHttpCalls: true,
      appsSetBefore: { github: true, google: false },
      setUpAppRejectsBroken: true,
      setUpAppActivatesAndEnablesProvider: { github: true, google: true },
      setUpKeptBy: "setup",
      oauthStatusOkAndSecretFree: true,
      opsSaveDiscardClearWork: true,
    },
    // Each change to the sign-in, in order: who made it (and through which agent), and what changed. A refusal, a
    // change to the state there is already, and a test that put nothing in use leave no line.
    changelog: h.logThrows
      ? []
      : [
          "alice: sign-in github tested Ov23liPageOk0001",
          "alice: sign-in google on",
          "bob (their agent, gr-bob-1): sign-in github off",
          "alice: sign-in github on",
          "alice: sign-in google on",
          "setup: sign-in google set 12345678-googleok1234.apps.googleusercontent.com",
          "alice: sign-in github pending Ov23liPageOk0001",
          "alice: sign-in github discarded Ov23liPageOk0001",
          "alice: sign-in google cleared",
          "alice: sign-in github pending Ov23liPageOk0001",
          "bob (their agent, gr-bob-1): sign-in github skipped Ov23liPageOk0001",
          "bob: sign-in google pending 12345678-googleok1234.apps.googleusercontent.com",
          "alice: sign-in google skipped 12345678-googleok1234.apps.googleusercontent.com",
        ],
  }),
  targets: [
    {
      name: "settings-real",
      kind: "real",
      drive: async (h: SettingsCase, observe) => {
        const runId = ++settingsRunSeq;
        const ghOrigin = `https://gh-${h.tag}-${runId}.example.com`;
        const ggOrigin = `https://gg-${h.tag}-${runId}.example.com`;
        // GitHub at another origin (an Enterprise server), where every app works.
        const ghMoved = `https://ghe-${h.tag}-${runId}.example.com`;
        const ghRace: AppValues = { clientId: "Ov23liRaceVal001", secret: "gh-race-secret-ok123" };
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
          if (url === `${ghMoved}/login/oauth/access_token`) return Response.json({ error: "bad_verification_code" });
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
          await Effect.runPromise(dir.users.add({ login: "alice", admin: true }, "alice", { role: "admin" }));
          await Effect.runPromise(
            dir.identities.createAccount(
              "bob",
              {
                provider: "google",
                subject: "g-bob",
                handle: "bob@example.com",
                name: "Bob",
                emails: [{ email: "bob@example.com", verified: true }],
              },
              { role: "admin" }
            )
          );
          await Effect.runPromise(dir.users.add({ login: "alice", admin: true }, "carol", { role: "user" }));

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
          const adminBobAgent = { login: "bob", admin: true, via: "their agent", grant: "gr-bob-1" };
          const nonAdminCarol = { login: "carol", admin: false };
          const adminWithFlagFalse = { login: "alice", admin: false };

          // 1. Gate mode checks
          const gateMem = makeMemoryStorage();
          const gateP = mkPlatform(gateMem, { mode: "gate" });
          const gateOps = authOps(gateP, "https://erga.example.com");
          const gateStatus = await Effect.runPromise(gateOps.status(adminAlice));
          const gateChoices = await signInChoices(gateP);
          // No caller reaches it with a gate in front (each asks the mode first): it throws, as an assert does.
          const gateSignInAppRefused = await signInApp(gateP, "active", "github").then(
            () => false,
            () => true
          );
          const gateSaveRefused =
            (await catchAuthErr(() => Effect.runPromise(gateOps.save(adminAlice, ghPageOk, "github"))))?.isAuth === true;
          const gateSetProvRefused =
            (await catchAuthErr(() => Effect.runPromise(gateOps.setProvider(adminAlice, "google", true))))?.isAuth === true;
          const gateDiscardRefused = (await catchAuthErr(() => Effect.runPromise(gateOps.discard(adminAlice, "github"))))?.isAuth === true;
          const gateClearRefused =
            (await catchAuthErr(() => Effect.runPromise(gateOps.clear(adminAlice, false, "github"))))?.isAuth === true;
          const gateLookupRefused =
            (await catchNotAllowed(() => Effect.runPromise(accountLookup(() => gateP)("github", "octocat"))))?.isNotAllowed === true;
          observe("reach", "settings-gate-mode-refusals");

          // 2. authOps admin enforcement (all 5 methods reject non-admin AND admin:false!)
          const mem = makeMemoryStorage();
          const p = mkPlatform(mem, { withIssuer: h.withIssuer });
          const ops = authOps(p, "https://erga.example.com");
          const checkAll5Refused = async (caller: { login: string; admin: boolean }) => {
            const results = await Promise.all([
              catchNotAllowed(() => Effect.runPromise(ops.status(caller))),
              catchNotAllowed(() => Effect.runPromise(ops.setProvider(caller, "google", true))),
              catchNotAllowed(() => Effect.runPromise(ops.save(caller, ghPageOk, "github"))),
              catchNotAllowed(() => Effect.runPromise(ops.discard(caller, "github"))),
              catchNotAllowed(() => Effect.runPromise(ops.clear(caller, false, "github"))),
            ]);
            return results.every((r) => r?.isNotAllowed === true);
          };
          const nonAdminAll5Refused = await checkAll5Refused(nonAdminCarol);
          const adminFalseAll5Refused = await checkAll5Refused(adminWithFlagFalse);
          observe("reach", "settings-auth-ops-admin-enforcement");

          // 3. signInApp fallback behavior
          const pendingNullInitially = (await signInApp(p, "pending", "github")) === null;
          const apps = new AuthApps(mem.storage, "enc-key-settings-1");
          await Effect.runPromise(apps.keep("github", "active", ghPageOk, adminAlice));
          const pageUsedWhenWorking = (await signInApp(p, "active", "github"))?.clientId;
          // Misconfigured page values + working deploy -> falls back to deploy!
          await Effect.runPromise(apps.keep("github", "active", ghPageBad, adminAlice));
          const fallbackToDeployWhenPageBroken = (await signInApp(p, "active", "github"))?.clientId;
          // Misconfigured page values + broken deploy -> stays on page values!
          const pBrokenDeploy = mkPlatform(mem, { ghDeploy: ghDeployBad });
          const staysPageWhenDeployAlsoBroken = (await signInApp(pBrokenDeploy, "active", "github"))?.clientId;
          const fetchesBeforeRepeat = fetchCount;
          await signInApp(p, "active", "github");
          const requestsForSameValuesAgain = fetchCount - fetchesBeforeRepeat;
          const checkedAtItsOwnOrigin = (await signInApp(mkPlatform(mem, { ghOriginOverride: ghMoved }), "active", "github"))?.clientId;
          // Storage read failure -> active returns deploy, pending returns null!
          mem.setThrowOnGet(true);
          const storageErrorActiveFallsBackToDeploy = (await signInApp(p, "active", "github"))?.clientId;
          const storageErrorPendingReturnsNull = (await signInApp(p, "pending", "github")) === null;
          mem.setThrowOnGet(false);
          observe("reach", "settings-signin-app-deploy-fallback");

          // 4. testedSignIn (stale, non-admin note, admin promote, second promote false)
          await Effect.runPromise(apps.keep("github", "pending", ghPageOk, adminAlice));
          const staleReturnsFalse = await testedSignIn(p, "wrong-id", { kind: "in", login: "alice", admin: true }, "github");
          const nonAdminRes = await testedSignIn(p, ghPageOk.clientId, { kind: "in", login: "carol", admin: false }, "github");
          const pendingReadAfterNote = (await apps.read("github")).pending;
          const nonAdminNotesTestAndFalse =
            nonAdminRes === false && pendingReadAfterNote?.test?.ok === false && pendingReadAfterNote.test.by === "carol";
          // An admin's test of these values ends; between its read of what waits and putting it in use, another admin's
          // save of other values lands.
          let landing: (() => Promise<void>) | null = () => Effect.runPromise(apps.keep("github", "pending", ghRace, adminBob));
          const racing = {
            ...mem,
            storage: {
              ...mem.storage,
              get: async (k: string) => {
                // (A copy, as a server's storage gives: the save that lands does not change what was read.)
                const read = structuredClone(await mem.storage.get(k));
                const land = landing;
                landing = null;
                await land?.();
                return read;
              },
            },
          };
          const inUseNow = await testedSignIn(mkPlatform(racing), ghPageOk.clientId, { kind: "in", login: "alice", admin: true }, "github");
          const afterRace = await apps.read("github");
          const valuesChangedDuringTest = { inUseNow, inUse: afterRace.active?.clientId, waiting: afterRace.pending?.clientId };
          await Effect.runPromise(apps.keep("github", "pending", ghPageOk, adminAlice));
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
          const githubFound = await Effect.runPromise(lookup("github", "octocat"));
          const githubMissingNull = (await Effect.runPromise(lookup("github", "nobody"))) === null;
          const googleRefused =
            (await catchNotAllowed(() => Effect.runPromise(lookup("google", "bob@example.com"))))?.isNotAllowed === true;
          const unknownRefused = (await catchNotAllowed(() => Effect.runPromise(lookup("unknown-prov", "x"))))?.isNotAllowed === true;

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
          const bogusProviderRefused =
            (await catchAuthErr(() => Effect.runPromise(ops.setProvider(adminAlice, "bogus" as Provider, true))))?.isAuth === true;
          const noopWhenSameState = await Effect.runPromise(ops.setProvider(adminAlice, "github", true));
          // Turn on Google when broken -> refused
          const turnOnBrokenRefused =
            (await catchAuthErr(() => Effect.runPromise(ops.setProvider(adminAlice, "google", true))))?.isAuth === true;
          // Turn off GitHub when it is the only one on -> refused
          const turnOffOnlyProviderRefused =
            (await catchAuthErr(() => Effect.runPromise(ops.setProvider(adminAlice, "github", false))))?.isAuth === true;
          // Set Google to broken app, force-enable in storage, try turning off GitHub -> refused (other on provider broken!)
          await Effect.runPromise(apps.keep("google", "active", ggBad, adminAlice));
          await mem.storage.put("auth:providers", { github: true, google: true });
          const turnOffWhenOtherBrokenRefused =
            (await catchAuthErr(() => Effect.runPromise(ops.setProvider(adminBob, "github", false))))?.isAuth === true;
          // Now give Google working app & reset providers to default, turn on Google via ops -> succeeds!
          await mem.storage.delete("auth:providers");
          await Effect.runPromise(apps.keep("google", "active", ggOk, adminAlice));
          const turnOnWorkingOk = await Effect.runPromise(ops.setProvider(adminAlice, "google", true));
          // Alice (no identity row -> fallback github) tries to turn off github -> refused!
          const turnOffOwnProviderNoIdentityFallbackRefused =
            (await catchAuthErr(() => Effect.runPromise(ops.setProvider(adminAlice, "github", false))))?.isAuth === true;
          // Bob (explicit google identity) tries to turn off google -> refused!
          const turnOffOwnProviderExplicitIdentityRefused =
            (await catchAuthErr(() => Effect.runPromise(ops.setProvider(adminBob, "google", false))))?.isAuth === true;
          // Bob (google identity) turns off github -> succeeds!
          const turnOffByOtherProviderAdminOk = await Effect.runPromise(ops.setProvider(adminBobAgent, "github", false));
          // Alice, whose account signs in with GitHub, turns GitHub on again: the lock-out rules are for turning off only.
          const turnOnOwnProviderOk = await Effect.runPromise(ops.setProvider(adminAlice, "github", true));
          // Dev mode allows turning on a broken provider without live check
          const devMem = makeMemoryStorage();
          const devP = mkPlatform(devMem, { devLogin: "alice" });
          const devOps = authOps(devP, "http://localhost:8787");
          const devOn = await Effect.runPromise(devOps.setProvider(adminAlice, "google", true));
          const devModeAllowsTurningOnBroken = devOn.google === true;
          observe("reach", "settings-set-provider-lockout-guards");

          // 7. appsSet, setUpApp, authOps.status / save / discard / clear
          const setupMem = makeMemoryStorage();
          const setupP = mkPlatform(setupMem, { ghDeploy: ghDeployOk, ggDeploy: { clientId: "", secret: "" } });
          const fetchesBeforeAppsSet = fetchCount;
          const appsSetBefore = await appsSet(setupP);
          const appsSetZeroHttpCalls = fetchCount === fetchesBeforeAppsSet;
          const setUpAppRejectsBroken = (await catchAuthErr(() => Effect.runPromise(setUpApp(setupP, "google", ggBad))))?.isAuth === true;
          await Effect.runPromise(setUpApp(setupP, "google", ggOk));
          const setUpAppActivatesAndEnablesProvider = await providersOn(setupP);
          const setUpKeptBy = (await new AuthApps(setupMem.storage, "enc-key-settings-1").read("google")).active?.updatedBy;

          const st = await Effect.runPromise(authOps(setupP, "https://erga.example.com").status(adminAlice));
          const stJson = JSON.stringify(st);
          const oauthStatusOkAndSecretFree =
            st.mode === "oauth" &&
            st.apps.github.inUse.clientId === ghDeployOk.clientId &&
            st.apps.google.inUse.clientId === ggOk.clientId &&
            !stJson.includes(ghDeployOk.secret) &&
            !stJson.includes(ggOk.secret);

          const setupOps = authOps(setupP, "https://erga.example.com");
          const saved = await Effect.runPromise(setupOps.save(adminAlice, ghPageOk, "github"));
          const discarded = await Effect.runPromise(setupOps.discard(adminAlice, "github"));
          const cleared = await Effect.runPromise(setupOps.clear(adminAlice, true, "google"));
          const opsSaveDiscardClearWork = saved.kept === "pending" && discarded.discarded === true && cleared.cleared === true;
          observe("reach", "settings-setup-app-and-apps-set");

          // A linked, enabled alternative has to work for this admin at execution, even after review.
          const skipMem = makeMemoryStorage();
          // A dev login is a way in on localhost only. These requests use a non-dev host.
          const skipP = mkPlatform(skipMem, { withIssuer: true, devLogin: "alice" });
          const kept = new AuthApps(skipMem.storage, "enc-key-settings-1");
          await Effect.runPromise(kept.keep("google", "active", ggOk, adminBob));
          const skipOps = authOps(skipP, "https://erga.example.com");
          const both = { github: true, google: true };
          await skipMem.storage.put("auth:providers", both);
          const savedApp = await Effect.runPromise(skipOps.save(adminAlice, ghPageOk, "github"));
          const status = await Effect.runPromise(skipOps.status(adminBob));
          if (
            status.mode !== "oauth" ||
            savedApp.kept !== "pending" ||
            !status.apps.github.pending ||
            (await signInApp(skipP, "active", "github"))?.clientId !== ghDeployOk.clientId
          )
            throw new Error("test sign-in is the default");
          const version = status.apps.github.pending.updated;
          const caller = { dir, who: adminBobAgent, name: "Bob", auth: skipOps };
          const settings = agentTools(await toolsFor(caller, true), caller).find((t) => t.name === "settings")!;
          const read = (await settings.execute("read", { op: "sign_in" })).content[0];
          if (read?.type !== "text" || read.text.includes(ghPageOk.secret)) throw new Error("the agent must never see the secret");
          const waiting = JSON.parse(read.text).github.waitingForTestSignIn;
          if (waiting.pendingVersion !== version || waiting.skipTestBlocked !== null)
            throw new Error("sign_in must name the pending version");
          const args = { op: "set_sign_in", provider: "github", action: "skip_test", pendingVersion: waiting.pendingVersion };
          const missing = await catchAuthErr(() => settings.asks!({ op: "set_sign_in", provider: "github", action: "skip_test" }));
          if (!missing?.message.includes("pendingVersion")) throw new Error("a missing revision must tell the agent which field to supply");
          const stale = await catchAuthErr(() => settings.asks!({ ...args, pendingVersion: version - 1 }));
          if (!stale?.message.includes("pending values changed")) throw new Error("do not offer approval for a stale replacement");
          const question = await settings.asks!(args);
          if (
            !question?.includes(ghPageOk.clientId) ||
            !question.includes("without test sign-in") ||
            !question.includes("People may be unable to sign in with GitHub")
          )
            throw new Error("approval must name the pending client and warn about lost sign-in");
          if (!(await catchAuthErr(() => Effect.runPromise(skipOps.skipTest(adminAlice, "github", version))))?.isAuth)
            throw new Error("neither dev login on a non-dev host nor unlinked providers can rescue GitHub-only Alice");
          const local = await Effect.runPromise(authOps(skipP, "http://localhost:8787").status(adminAlice));
          if (local.mode !== "oauth" || local.apps.github.skipTestBlocked !== null) throw new Error("dev login works on a dev host");
          if (!(await catchNotAllowed(() => Effect.runPromise(skipOps.skipTest(nonAdminCarol, "github", version))))?.isNotAllowed)
            throw new Error("only an admin can skip a test");
          await skipMem.storage.put("auth:providers", { ...both, google: false });
          const blocked = (await settings.execute("blocked", { op: "sign_in" })).content[0];
          const refused = await catchAuthErr(() => settings.execute("skip", { ...args, force: true }));
          if (blocked?.type !== "text" || JSON.parse(blocked.text).github.waitingForTestSignIn.skipTestBlocked !== refused?.message)
            throw new Error("sign_in must report the lockout reason shown on a refused skip");
          if (!refused?.message.includes("Test sign-in") || !(await catchAuthErr(() => settings.asks!(args))))
            throw new Error("disabled alternative blocks review and execution, even with force");
          await skipMem.storage.put("auth:providers", both);
          await Effect.runPromise(kept.keep("google", "active", ggBad, adminBob));
          if (!(await catchAuthErr(() => Effect.runPromise(skipOps.skipTest(adminBob, "github", version))))?.isAuth)
            throw new Error("a broken alternative cannot rescue Bob");
          await Effect.runPromise(kept.keep("google", "active", ggOk, adminBob));
          if ((await signInApp(skipP, "pending", "github"))?.secret !== ghPageOk.secret)
            throw new Error("refusal must preserve pending values");
          await settings.execute("skip", args);
          if ((await signInApp(skipP, "active", "github"))?.secret !== ghPageOk.secret || (await kept.read("github")).pending)
            throw new Error("agent skip must promote only the pending GitHub app");
          if (!(await catchAuthErr(() => settings.execute("again", args)))) throw new Error("an old approval must not be reusable");
          // A secret-only Google rotation is also a replacement.
          const rotated = { ...ggOk, secret: ghPageOk.secret };
          const googleSave = await Effect.runPromise(skipOps.save(adminBob, rotated, "google"));
          const google = (await kept.read("google")).pending;
          if (googleSave.kept !== "pending" || !google) throw new Error("a changed secret must wait");
          if (!(await catchAuthErr(() => Effect.runPromise(skipOps.skipTest(adminBob, "google", google.updated))))?.isAuth)
            throw new Error("Google is Bob's only sign-in");
          if (!(await catchAuthErr(() => Effect.runPromise(skipOps.skipTest(adminAlice, "google", google.updated - 1))))?.isAuth)
            throw new Error("a stale page cannot promote changed credentials");
          await Effect.runPromise(
            dir.identities.link("bob", { provider: OIDC, subject: "oidc-bob", name: "Bob", handle: "bob@example.com", emails: [] })
          );
          const linked = await Effect.runPromise(skipOps.status(adminBob));
          if (linked.mode !== "oauth" || linked.apps.google.skipTestBlocked !== null) throw new Error("a linked issuer is another way in");
          const noIssuer = authOps(mkPlatform(skipMem), "https://erga.example.com");
          if (!(await catchAuthErr(() => Effect.runPromise(noIssuer.skipTest(adminBob, "google", google.updated))))?.isAuth)
            throw new Error("a linked identity cannot sign in after its issuer is removed");

          // The provider check happens after the status snapshot, before promotion.
          // Only that storage read is interrupted. Reading the app itself still works.
          const duringCheck = (interrupt: () => Promise<void>) =>
            authOps(
              {
                ...skipP,
                own: {
                  ...skipP.own,
                  async get(key) {
                    if (key === "auth:providers") await interrupt();
                    return skipP.own.get(key);
                  },
                },
              },
              "https://erga.example.com"
            );
          const unavailable = duringCheck(async () => {
            throw new Error("provider settings unavailable");
          });
          const failure = await catchAuthErr(() => Effect.runPromise(unavailable.skipTest(adminAlice, "google", google.updated)));
          if (failure?.message !== "provider settings unavailable" || (await kept.read("google")).pending?.updated !== google.updated)
            throw new Error("a failed provider read must not assume GitHub is on");

          // Another admin rotates the secret under the same public client ID during the check.
          const newer = { ...ggOk, secret: ghDeployOk.secret };
          const changed = duringCheck(() => Effect.runPromise(kept.keep("google", "pending", newer, adminBob)));
          const raced = await catchAuthErr(() => Effect.runPromise(changed.skipTest(adminAlice, "google", google.updated)));
          const latest = (await kept.read("google")).pending;
          if (
            !raced?.isAuth ||
            !latest ||
            latest.updated === google.updated ||
            (await kept.values("google", "active"))?.secret !== ggOk.secret ||
            (await kept.values("google", "pending"))?.secret !== newer.secret
          )
            throw new Error("a skip must not promote a replacement that arrived during the access check");
          await Effect.runPromise(skipOps.skipTest(adminAlice, "google", latest.updated));
          if ((await signInApp(skipP, "active", "google"))?.secret !== newer.secret) throw new Error("page skip promotes the new secret");
          // The changelog an admin reads on the admin page, oldest first.
          const changelog = (await Effect.runPromise(dir.config.history(adminAlice, { limit: 100 }))).versions.reverse().flatMap((v) =>
            v.changes
              .filter((c) => c.signIn)
              .map((c) => {
                const how = v.via ? ` (${v.via}, ${v.grantId ?? "no grant"})` : "";
                const to = c.signIn?.clientId ? ` ${c.signIn.clientId}` : "";
                return `${v.by}${how}: ${c.key} ${c.signIn?.provider} ${c.signIn?.event}${to}`;
              })
          );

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
              requestsForSameValuesAgain,
              checkedAtItsOwnOrigin,
            },
            tested: {
              staleReturnsFalse,
              nonAdminNotesTestAndFalse,
              valuesChangedDuringTest,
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
              turnOnOwnProviderOk,
              devModeAllowsTurningOnBroken,
            },
            setupAndOps: {
              appsSetZeroHttpCalls,
              appsSetBefore,
              setUpAppRejectsBroken,
              setUpAppActivatesAndEnablesProvider,
              setUpKeptBy,
              oauthStatusOkAndSecretFree,
              opsSaveDiscardClearWork,
            },
            changelog,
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
