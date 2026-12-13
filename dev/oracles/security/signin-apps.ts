// Erga Security Oracle for OAuth app management & pending test state machine (`server/identity/`):
//   - server/identity/app-test.ts (`testEnded`)
//   - server/identity/apps.ts (`AuthError`, `checkValues`, `AuthApps`, `inUse`, `saveApp`, `discardApp`, `clearApp`, `setupSteps`, `statusOf`, `cachedCheck`)

import { Arbitrary, Effect, Schema } from "effect";
import { NotAllowed, type SignInChange } from "../../../server/directory/index.ts";
import { type PendingTest, type TestEnd, testEnded } from "../../../server/identity/app-test.ts";
import {
  type AppContext,
  AuthApps,
  AuthError,
  type AuthStorage,
  cachedCheck,
  checkValues,
  clearApp,
  discardApp,
  inUse,
  saveApp,
  setupSteps,
  statusOf,
} from "../../../server/identity/apps.ts";
import { type AppCheck, type AppValues, CALLBACK_PATH, type Provider, PROVIDERS } from "../../../server/identity/providers.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

export function makeMemoryStorage() {
  const map = new Map<string, unknown>();
  let deletes = 0;
  let throwOnGet = false;
  const storage: AuthStorage = {
    async get(k) {
      if (throwOnGet) throw new Error("storage unavailable");
      return map.get(k);
    },
    async put(k, v) {
      map.set(k, structuredClone(v));
    },
    async delete(k) {
      deletes++;
      map.delete(k);
    },
  };
  return {
    storage,
    map,
    get deletes() {
      return deletes;
    },
    setThrowOnGet(v: boolean) {
      throwOnGet = v;
    },
  };
}

export async function catchAuthErr(
  fn: () => Promise<unknown> | unknown
): Promise<{ isAuth: boolean; status?: number; message: string } | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    if (e instanceof AuthError) return { isAuth: true, status: e.status, message: e.message };
    return { isAuth: false, message: e instanceof Error ? e.message : String(e) };
  }
}

export async function catchNotAllowed(fn: () => Promise<unknown> | unknown): Promise<{ isNotAllowed: boolean; message: string } | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    if (e instanceof NotAllowed) return { isNotAllowed: true, message: e.message };
    return { isNotAllowed: false, message: e instanceof Error ? e.message : String(e) };
  }
}

function validIdFor(p: Provider, suffix: string): string {
  return p === "github" ? `Ov23liTest${suffix}0001` : `1234567890-abcde${suffix.toLowerCase()}1234.apps.googleusercontent.com`;
}

// ===========================================================================
// ORACLE 1: `app-test.ts` and `apps.ts`
// ===========================================================================

const AppsCaseSchema = Schema.Struct({
  provider: Schema.Literals(["github", "google"]),
  secretKey: Schema.Literals(["secrets-key-alpha-01", "secrets-key-beta-02"]),
  actor: Schema.Literals(["Alice", "Bob"]),
  via: Schema.Literals(["none", "agent"]),
  dev: Schema.Boolean,
  origin: Schema.Literals(["https://erga.example.com", "https://docs.example.com"]),
});

type AppsCase = typeof AppsCaseSchema.Type;

function referenceTestEnded(s: PendingTest, e: { clientId: string; end: TestEnd; at: number }) {
  if (s.state === "none" || s.clientId !== e.clientId) return { next: s, effect: { do: "stale" } };
  const { end } = e;
  if (end.kind === "in" && end.admin) return { next: { state: "none" }, effect: { do: "promote", login: end.login } };
  const onlyAdmins = "only an admin's sign-in puts new values in use.";
  const by = end.kind === "in" ? end.login : end.kind === "new" ? end.handle : end.kind === "refused" ? end.who : undefined;
  const error =
    end.kind === "in"
      ? `${end.login} signed in, but ${onlyAdmins}`
      : end.kind === "new"
        ? `${end.handle} has no account here: ${onlyAdmins}`
        : end.kind === "refused"
          ? `${end.who} may not sign in here: ${onlyAdmins}`
          : end.error;
  const result = { at: e.at, ok: false, ...(by ? { by } : {}), error };
  return { next: { ...s, test: result }, effect: { do: "note", result } };
}

defineOracle({
  id: "security.identity.apps-and-test",
  owns: ["server/identity/app-test.ts", "server/identity/apps.ts"],
  law: {
    id: "oauth-apps-encryption-lockout-and-test-state-machine",
    statement:
      "testEnded transitions pending OAuth test sign-ins purely (promoting only on admin sign-in with matching clientId, noting non-admin/new/refused/provider failures, ignoring stale ends); checkValues validates provider shapes and 16-200 char printable secrets; AuthApps seals secrets with AES-GCM bound to provider+clientId and never leaks them via read/statusOf; pending replacements invalidate earlier approvals even within one millisecond; saveApp/discardApp/clearApp enforce anti-lockout pending/force rules; cachedCheck caches non-unknown checks within TTL with 50-entry FIFO eviction.",
    authority: "server/identity/apps.ts & server/identity/app-test.ts",
  },
  arbitrary: Arbitrary.schema(AppsCaseSchema),
  histories: {
    fixedSeeds: [3, 17, 42],
    runs: 8,
    fixed: [
      {
        name: "github-full-lifecycle",
        enters: [
          "app-test-all-transitions",
          "apps-check-values-boundaries",
          "apps-aad-and-key-isolation",
          "apps-save-lockout-pending-and-active",
          "apps-discard-and-clear-lockout",
          "apps-status-no-secret-leak",
          "apps-cached-check-ttl-unknown-fifo",
        ],
        history: {
          provider: "github",
          secretKey: "secrets-key-alpha-01",
          actor: "Alice",
          via: "agent",
          dev: false,
          origin: "https://erga.example.com",
        },
      },
      {
        name: "google-full-lifecycle-dev",
        history: {
          provider: "google",
          secretKey: "secrets-key-beta-02",
          actor: "Bob",
          via: "none",
          dev: true,
          origin: "https://docs.example.com",
        },
      },
    ],
  },
  states: [
    "app-test-all-transitions",
    "apps-check-values-boundaries",
    "apps-aad-and-key-isolation",
    "apps-save-lockout-pending-and-active",
    "apps-discard-and-clear-lockout",
    "apps-status-no-secret-leak",
    "apps-cached-check-ttl-unknown-fifo",
  ],
  model: (h: AppsCase) => {
    const testCases: { s: PendingTest; e: { clientId: string; end: TestEnd; at: number } }[] = [
      { s: { state: "none" }, e: { clientId: "c1", end: { kind: "in", login: "alice", admin: true }, at: 10 } },
      { s: { state: "waiting", clientId: "c1" }, e: { clientId: "c2", end: { kind: "in", login: "alice", admin: true }, at: 11 } },
      { s: { state: "waiting", clientId: "c1" }, e: { clientId: "c1", end: { kind: "in", login: "alice", admin: true }, at: 12 } },
      { s: { state: "waiting", clientId: "c1" }, e: { clientId: "c1", end: { kind: "in", login: "bob", admin: false }, at: 13 } },
      { s: { state: "waiting", clientId: "c1" }, e: { clientId: "c1", end: { kind: "new", handle: "carol" }, at: 14 } },
      { s: { state: "waiting", clientId: "c1" }, e: { clientId: "c1", end: { kind: "refused", who: "dave" }, at: 15 } },
      { s: { state: "waiting", clientId: "c1" }, e: { clientId: "c1", end: { kind: "provider", error: "access_denied" }, at: 16 } },
    ];
    const p = h.provider;
    const host = new URL(h.origin).host;
    return {
      appTest: testCases.map((tc) => referenceTestEnded(tc.s, tc.e)),
      providerHasNoByKey: true,
      validation: {
        trimmedOk: true,
        min16Ok: true,
        max200Ok: true,
        emptyIdErr: { isAuth: true, status: 400, message: "Paste the app's Client ID." },
        badIdErr: { isAuth: true, status: 400, message: `That isn't ${PROVIDERS[p].clientIdShape}` },
        emptySecretErr: { isAuth: true, status: 400, message: PROVIDERS[p].noSecret },
        short15Err: true,
        long201Err: true,
        spaceSecretErr: true,
        nonAsciiSecretErr: true,
      },
      storage: {
        canStoreWithoutKey: false,
        canStoreWithKey: true,
        keepWithoutKeyThrows: true,
        noPlaintextSecretInRaw: true,
        readHasNoSecretOrCipher: true,
        readUpdatedByLower: h.actor.toLowerCase(),
        readUpdatedViaMatches: h.via === "agent" ? "agent" : undefined,
        readViaKeyOmittedWhenNull: h.via === "none",
        valuesOpenOk: true,
        valuesWrongKeyNull: true,
        valuesNoKeyNull: true,
        valuesTamperedClientIdNull: true,
        valuesMovedProviderNull: true,
        promoteMismatchFalse: false,
        promoteMatchTrue: true,
        promoteStripsTest: true,
        noteMismatchNoop: true,
        keepActiveClearsPending: true,
        dropPendingKeepsActive: true,
        dropActiveKeepsPending: true,
        dropBothDeletesStorageKey: true,
      },
      policy: {
        inUseDeployWhenEmpty: "deploy",
        inUsePageWhenOpen: "page",
        inUseDeployWhenUnreadable: "deploy",
        saveNoKeyThrows: true,
        saveBrokenWithReasonsThrows: true,
        saveBrokenNoReasonsThrows: true,
        saveBrokenLeavesStateUntouched: true,
        saveWhenBrokenGoesActive: {
          kept: "active",
          message: `${PROVIDERS[p].label} accepts the values, and sign-in uses them now. Sign in with them to check the callback URL.`,
        },
        saveSameValuesGoesActive: { kept: "active", message: "These are the values in use already." },
        saveDiffSecretGoesPending: "pending",
        saveDiffClientGoesPending: "pending",
        discardNone: { discarded: false },
        discardSome: { discarded: true },
        clearNone: { cleared: false, message: "This server has no values from the page: it uses the deploy's." },
        clearRefusedWhenDeployBroken: true,
        clearForceSucceeds: { cleared: true, message: "Cleared: sign-in uses the deploy's values." },
        clearSucceedsWhenDeployWorks: true,
        clearOnlyPendingSucceeds: true,
        clearBrokenActiveSucceeds: true,
        loggedEvents: [
          "set",
          "set",
          "pending",
          "pending",
          "discarded",
          "cleared",
          "set",
          "cleared",
          "pending",
          "cleared",
          "set",
          "cleared",
        ],
      },
      status: {
        origin: h.origin,
        homepageUrl: h.origin,
        callbackUrl: `${h.origin}${CALLBACK_PATH}`,
        dev: h.dev,
        pageSecretLast4: "9876",
        deploySecretLast4Null: true,
        noFullSecretInStatusJson: true,
        workingSetupNull: true,
        brokenSetupHasHostAndEnv: { hasHost: host.length > 0, hasIdEnv: true, hasSecretEnv: true },
        pendingCheckPresent: true,
        pendingCheckNullWhenNone: true,
      },
      cache: {
        hitsWithinTtl: 1,
        refreshesAfterTtl: 2,
        distinctSecretDistinctKey: 3,
        unknownNotCached: 5,
        unknownEvictsStale: true,
        fifoEvictsAt50: true,
      },
    };
  },
  targets: [
    {
      name: "apps-and-test-real",
      kind: "real",
      drive: async (h: AppsCase, observe) => {
        const p = h.provider;
        const otherP: Provider = p === "github" ? "google" : "github";
        const by = { login: h.actor, ...(h.via === "agent" ? { via: "agent" as const } : {}) };

        // 1. app-test.ts exhaustive check
        const testCases: { s: PendingTest; e: { clientId: string; end: TestEnd; at: number } }[] = [
          { s: { state: "none" }, e: { clientId: "c1", end: { kind: "in", login: "alice", admin: true }, at: 10 } },
          { s: { state: "waiting", clientId: "c1" }, e: { clientId: "c2", end: { kind: "in", login: "alice", admin: true }, at: 11 } },
          { s: { state: "waiting", clientId: "c1" }, e: { clientId: "c1", end: { kind: "in", login: "alice", admin: true }, at: 12 } },
          { s: { state: "waiting", clientId: "c1" }, e: { clientId: "c1", end: { kind: "in", login: "bob", admin: false }, at: 13 } },
          { s: { state: "waiting", clientId: "c1" }, e: { clientId: "c1", end: { kind: "new", handle: "carol" }, at: 14 } },
          { s: { state: "waiting", clientId: "c1" }, e: { clientId: "c1", end: { kind: "refused", who: "dave" }, at: 15 } },
          { s: { state: "waiting", clientId: "c1" }, e: { clientId: "c1", end: { kind: "provider", error: "access_denied" }, at: 16 } },
        ];
        const appTest = testCases.map((tc) => testEnded(tc.s, tc.e));
        const providerEffect = appTest[6].effect;
        const providerHasNoByKey = providerEffect.do === "note" && !("by" in providerEffect.result);
        observe("reach", "app-test-all-transitions");

        // 2. checkValues boundaries
        const cid1 = validIdFor(p, "One");
        const cid2 = validIdFor(p, "Two");
        const sec1 = "secret-value-aa-9876";
        const sec2 = "secret-value-bb-5432";
        const trimmed = Effect.runSync(checkValues({ clientId: `  ${cid1}  `, secret: `  ${sec1}  ` }, p));
        const trimmedOk = trimmed.clientId === cid1 && trimmed.secret === sec1;
        const min16Ok = Effect.runSync(checkValues({ clientId: cid1, secret: "a".repeat(16) }, p)).secret.length === 16;
        const max200Ok = Effect.runSync(checkValues({ clientId: cid1, secret: "z".repeat(200) }, p)).secret.length === 200;
        const emptyIdErr = await catchAuthErr(() => Effect.runSync(checkValues({ clientId: "   ", secret: sec1 }, p)));
        const badIdErr = await catchAuthErr(() => Effect.runSync(checkValues({ clientId: "bad!", secret: sec1 }, p)));
        const emptySecretErr = await catchAuthErr(() => Effect.runSync(checkValues({ clientId: cid1, secret: "" }, p)));
        const short15Err =
          (await catchAuthErr(() => Effect.runSync(checkValues({ clientId: cid1, secret: "a".repeat(15) }, p))))?.isAuth === true;
        const long201Err =
          (await catchAuthErr(() => Effect.runSync(checkValues({ clientId: cid1, secret: "a".repeat(201) }, p))))?.isAuth === true;
        const spaceSecretErr =
          (await catchAuthErr(() => Effect.runSync(checkValues({ clientId: cid1, secret: "has space inside 1234" }, p))))?.isAuth === true;
        const nonAsciiSecretErr =
          (await catchAuthErr(() => Effect.runSync(checkValues({ clientId: cid1, secret: "secret-with-é-123456" }, p))))?.isAuth === true;
        observe("reach", "apps-check-values-boundaries");

        // 3. AuthApps encryption, AAD, promote, noteTest, drop
        const mem = makeMemoryStorage();
        const noKeyApps = new AuthApps(mem.storage, null);
        const apps = new AuthApps(mem.storage, h.secretKey);
        const wrongKeyApps = new AuthApps(mem.storage, "different-server-secrets-key");
        const keepWithoutKeyThrows =
          (await catchAuthErr(() => Effect.runPromise(noKeyApps.keep(p, "active", { clientId: cid1, secret: sec1 }, by))))?.isAuth === true;

        await Effect.runPromise(apps.keep(p, "active", { clientId: cid1, secret: sec1 }, by));
        const rawJson = JSON.stringify(mem.map.get(`auth:${p}`));
        const noPlaintextSecretInRaw = !rawJson.includes(sec1);
        const read1 = await apps.read(p);
        const readHasNoSecretOrCipher =
          read1.active !== null && !("secret" in read1.active) && !("iv" in read1.active) && !("data" in read1.active);
        const readViaKeyOmittedWhenNull = read1.active !== null && !("updatedVia" in read1.active);
        const opened = await apps.values(p, "active");
        const valuesOpenOk = opened?.clientId === cid1 && opened.secret === sec1;
        const valuesWrongKeyNull = (await wrongKeyApps.values(p, "active")) === null;
        const valuesNoKeyNull = (await noKeyApps.values(p, "active")) === null;

        // Tamper clientId (breaks AAD binding!)
        const rawCopy = structuredClone(mem.map.get(`auth:${p}`)) as { active: { clientId: string } };
        const tamperedMem = makeMemoryStorage();
        tamperedMem.map.set(`auth:${p}`, { active: { ...rawCopy.active, clientId: cid2 } });
        const valuesTamperedClientIdNull = (await new AuthApps(tamperedMem.storage, h.secretKey).values(p, "active")) === null;

        // Move ciphertext to other provider key (breaks provider AAD binding!)
        const crossProvMem = makeMemoryStorage();
        crossProvMem.map.set(`auth:${otherP}`, rawCopy);
        const valuesMovedProviderNull = (await new AuthApps(crossProvMem.storage, h.secretKey).values(otherP, "active")) === null;
        observe("reach", "apps-aad-and-key-isolation");

        // Pending, noteTest, promote
        await Effect.runPromise(apps.keep(p, "pending", { clientId: cid2, secret: sec2 }, by));
        await apps.noteTest(p, "wrong-cid", { at: 1, ok: false, error: "nope" });
        const noteMismatchNoop = (await apps.read(p)).pending?.test === undefined;
        await apps.noteTest(p, cid2, { at: 2, ok: false, error: "bad" });
        const promoteMismatchFalse = await apps.promote(p, "wrong-cid");
        const promoteMatchTrue = await apps.promote(p, cid2);
        const afterPromote = await apps.read(p);
        const promoteStripsTest =
          afterPromote.active?.clientId === cid2 && afterPromote.active.test === undefined && afterPromote.pending === null;

        // Keeping active clears stale pending
        await Effect.runPromise(apps.keep(p, "pending", { clientId: cid1, secret: sec1 }, by));
        await Effect.runPromise(apps.keep(p, "active", { clientId: cid1, secret: sec1 }, by));
        const keepActiveClearsPending = (await apps.read(p)).pending === null;

        // drop("pending"), drop("active"), drop("both")
        await Effect.runPromise(apps.keep(p, "pending", { clientId: cid2, secret: sec2 }, by));
        await apps.drop(p, "pending");
        const dropPendingKeepsActive = (await apps.read(p)).active !== null && (await apps.read(p)).pending === null;
        await Effect.runPromise(apps.keep(p, "pending", { clientId: cid2, secret: sec2 }, by));
        await apps.drop(p, "active");
        const dropActiveKeepsPending = (await apps.read(p)).active === null && (await apps.read(p)).pending !== null;
        const delBefore = mem.deletes;
        await apps.drop(p, "both");
        const dropBothDeletesStorageKey = mem.deletes === delBefore + 1 && !mem.map.has(`auth:${p}`);

        // 4. Policy: inUse, saveApp, discardApp, clearApp
        const pMem = makeMemoryStorage();
        const pApps = new AuthApps(pMem.storage, h.secretKey);
        const deployBroken: AppValues = { clientId: validIdFor(p, "Dep"), secret: "deploy-secret-bad-00" };
        const deployGood: AppValues = { clientId: validIdFor(p, "Dep"), secret: "deploy-secret-ok-123" };
        const loggedEvents: string[] = [];
        let workingSecrets = new Set<string>([sec1, sec2]);
        let checkReasons: string[] = ["Bad secret."];
        const mkCtx = (deploy: AppValues, appsInst = pApps): AppContext => ({
          apps: appsInst,
          provider: p,
          deploy,
          async check(v): Promise<AppCheck> {
            if (workingSecrets.has(v.secret)) return { state: "working", summary: "OK.", reasons: [], at: 100 };
            return { state: "misconfigured", summary: "Wrong.", reasons: checkReasons, at: 100 };
          },
          async log(_by, ch: SignInChange) {
            loggedEvents.push(ch.event);
          },
        });

        const inUseDeployWhenEmpty = (await inUse({ apps: pApps, provider: p, deploy: deployBroken })).source;
        const saveNoKeyThrows =
          (
            await catchAuthErr(() =>
              Effect.runPromise(saveApp(mkCtx(deployBroken, new AuthApps(pMem.storage, null)), { clientId: cid1, secret: sec1 }, by))
            )
          )?.isAuth === true;

        // Broken candidate with & without reasons -> throws, leaves storage & log untouched
        const badWithReasons = await catchAuthErr(() =>
          Effect.runPromise(saveApp(mkCtx(deployBroken), { clientId: cid1, secret: "wrong-secret-000000" }, by))
        );
        const saveBrokenWithReasonsThrows =
          badWithReasons?.isAuth === true && badWithReasons.message === "Wrong. Bad secret. Nothing changed.";
        checkReasons = [];
        const badNoReasons = await catchAuthErr(() =>
          Effect.runPromise(saveApp(mkCtx(deployBroken), { clientId: cid1, secret: "wrong-secret-000000" }, by))
        );
        const saveBrokenNoReasonsThrows = badNoReasons?.isAuth === true && badNoReasons.message === "Wrong. Nothing changed.";
        const saveBrokenLeavesStateUntouched = (await pApps.read(p)).active === null && loggedEvents.length === 0;

        // Current broken -> new working values go active immediately
        const saveWhenBrokenGoesActive = await Effect.runPromise(saveApp(mkCtx(deployBroken), { clientId: cid1, secret: sec1 }, by));
        const inUsePageWhenOpen = (await inUse({ apps: pApps, provider: p, deploy: deployBroken })).source;
        const inUseDeployWhenUnreadable = (
          await inUse({ apps: new AuthApps(pMem.storage, "wrong-key"), provider: p, deploy: deployBroken })
        ).source;

        // Same values when working -> active ("These are the values in use already.")
        const saveSameValuesGoesActive = await Effect.runPromise(saveApp(mkCtx(deployBroken), { clientId: cid1, secret: sec1 }, by));

        // Different secret (same clientId) when working -> pending!
        const saveDiffSecretGoesPending = (await Effect.runPromise(saveApp(mkCtx(deployBroken), { clientId: cid1, secret: sec2 }, by)))
          .kept;
        // Different clientId when working -> pending!
        const saveDiffClientGoesPending = (await Effect.runPromise(saveApp(mkCtx(deployBroken), { clientId: cid2, secret: sec2 }, by)))
          .kept;
        observe("reach", "apps-save-lockout-pending-and-active");

        // Status snapshot check BEFORE discarding pending
        const stWorking = await statusOf(mkCtx(deployBroken), { origin: h.origin, dev: h.dev, pagePlace: "on page" });
        const pendingCheckPresent = stWorking.pendingCheck?.state === "working";
        const pageSecretLast4 = stWorking.inUse.secretLast4;
        const noFullSecretInStatusJson =
          !JSON.stringify(stWorking).includes(sec1) &&
          !JSON.stringify(stWorking).includes(sec2) &&
          !JSON.stringify(stWorking).includes(deployBroken.secret);

        // discardApp (with pending, then with none)
        const discardSome = await discardApp(mkCtx(deployBroken), by);
        const discardNone = await discardApp(mkCtx(deployBroken), by);
        const stAfterDiscard = await statusOf(mkCtx(deployBroken), { origin: h.origin, dev: h.dev, pagePlace: "on page" });
        const pendingCheckNullWhenNone = stAfterDiscard.pendingCheck === null;

        // clearApp: refused when active works & deploy broken & !force
        const clearRefused = await catchAuthErr(() => Effect.runPromise(clearApp(mkCtx(deployBroken), by, false)));
        const clearRefusedWhenDeployBroken =
          clearRefused?.isAuth === true && clearRefused.message.includes("Clearing would stop sign-in for everyone");
        // force=true succeeds
        const clearForceSucceeds = await Effect.runPromise(clearApp(mkCtx(deployBroken), by, true));
        // clear when none -> cleared: false
        const clearNone = await Effect.runPromise(clearApp(mkCtx(deployBroken), by, false));

        // Status when falling back to broken deploy -> setupSteps populated & secretLast4 is null
        const stBroken = await statusOf(mkCtx(deployBroken), { origin: h.origin, dev: h.dev, pagePlace: "on page" });
        const steps = setupSteps({ origin: h.origin, pagePlace: "on page", provider: p });
        const deploySecretLast4Null = stBroken.inUse.secretLast4 === null && stBroken.inUse.source === "deploy";
        const brokenSetupHasHostAndEnv = {
          hasHost: Boolean(stBroken.setup?.some((s) => s.includes(new URL(h.origin).host))),
          hasIdEnv: steps.some((s) => s.includes(PROVIDERS[p].idEnv)),
          hasSecretEnv: steps.some((s) => s.includes(PROVIDERS[p].secretEnv)),
        };
        observe("reach", "apps-status-no-secret-leak");

        // clearApp succeeds without force when deploy works
        workingSecrets.add(deployGood.secret);
        await Effect.runPromise(saveApp(mkCtx(deployBroken), { clientId: cid1, secret: sec1 }, by));
        const clearSucceedsWhenDeployWorks = (await Effect.runPromise(clearApp(mkCtx(deployGood), by, false))).cleared;

        // clearApp with only pending succeeds
        await Effect.runPromise(pApps.keep(p, "pending", { clientId: cid2, secret: sec2 }, by));
        loggedEvents.push("pending");
        const clearOnlyPendingSucceeds = (await Effect.runPromise(clearApp(mkCtx(deployBroken), by, false))).cleared;

        // clearApp when active does NOT work succeeds even if deploy broken
        await Effect.runPromise(saveApp(mkCtx(deployBroken), { clientId: cid1, secret: sec1 }, by));
        workingSecrets = new Set();
        const clearBrokenActiveSucceeds = (await Effect.runPromise(clearApp(mkCtx(deployBroken), by, false))).cleared;
        observe("reach", "apps-discard-and-clear-lockout");

        // 5. cachedCheck: TTL, distinct key, unknown not cached & evicts stale, FIFO at 50
        const origNow = Date.now;
        let fakeNow = 10_000;
        Date.now = () => fakeNow;
        let calls = 0;
        let nextState: AppCheck["state"] = "working";
        try {
          // Two different secrets, one client ID and one tick. Only the second revision may be approved.
          await Effect.runPromise(apps.keep(p, "pending", { clientId: cid1, secret: sec1 }, by));
          const first = (await apps.read(p)).pending!;
          await Effect.runPromise(apps.keep(p, "pending", { clientId: cid1, secret: sec2 }, by));
          const second = (await apps.read(p)).pending!;
          if (first.updated !== fakeNow || second.updated !== first.updated + 1 || (await apps.promote(p, cid1, first.updated)))
            throw new Error("a second save in one millisecond must invalidate the earlier approval");
          if (!(await apps.promote(p, cid1, second.updated)) || (await apps.values(p, "active"))?.secret !== sec2)
            throw new Error("the current revision must promote the second secret");

          const fn = cachedCheck(async () => {
            calls++;
            return { state: nextState, summary: nextState, reasons: [], at: fakeNow };
          }, 1000);
          await fn({ clientId: "c1", secret: "s1" });
          fakeNow += 999;
          await fn({ clientId: "c1", secret: "s1" });
          const hitsWithinTtl = calls;
          fakeNow += 1; // exactly ttlMs elapsed -> expires!
          await fn({ clientId: "c1", secret: "s1" });
          const refreshesAfterTtl = calls;
          await fn({ clientId: "c1", secret: "s2" });
          const distinctSecretDistinctKey = calls;
          nextState = "unknown";
          fakeNow += 2000;
          await fn({ clientId: "c1", secret: "s1" }); // evicts stale c1/s1 and does not cache unknown
          await fn({ clientId: "c1", secret: "s1" }); // must call again!
          const unknownNotCached = calls;
          nextState = "working";
          const beforeEvictProbe = calls;
          await fn({ clientId: "c1", secret: "s1" }); // evicted -> re-fetches now!
          const unknownEvictsStale = calls === beforeEvictProbe + 1;

          // FIFO at 50: fresh cache, insert 50 keys k0..k49, then k50 evicts k0 while k1 stays cached!
          let fifoCalls = 0;
          const fifo = cachedCheck(async () => {
            fifoCalls++;
            return { state: "misconfigured", summary: "m", reasons: [], at: fakeNow };
          }, 60_000);
          for (let i = 0; i < 51; i++) await fifo({ clientId: `k${i}`, secret: "sec" });
          const after51 = fifoCalls;
          await fifo({ clientId: "k1", secret: "sec" }); // still cached
          const k1Hit = fifoCalls === after51;
          await fifo({ clientId: "k0", secret: "sec" }); // evicted!
          const k0Miss = fifoCalls === after51 + 1;
          observe("reach", "apps-cached-check-ttl-unknown-fifo");

          observe("out", {
            appTest,
            providerHasNoByKey,
            validation: {
              trimmedOk,
              min16Ok,
              max200Ok,
              emptyIdErr,
              badIdErr,
              emptySecretErr,
              short15Err,
              long201Err,
              spaceSecretErr,
              nonAsciiSecretErr,
            },
            storage: {
              canStoreWithoutKey: noKeyApps.canStore,
              canStoreWithKey: apps.canStore,
              keepWithoutKeyThrows,
              noPlaintextSecretInRaw,
              readHasNoSecretOrCipher,
              readUpdatedByLower: read1.active?.updatedBy,
              readUpdatedViaMatches: read1.active?.updatedVia,
              readViaKeyOmittedWhenNull,
              valuesOpenOk,
              valuesWrongKeyNull,
              valuesNoKeyNull,
              valuesTamperedClientIdNull,
              valuesMovedProviderNull,
              promoteMismatchFalse,
              promoteMatchTrue,
              promoteStripsTest,
              noteMismatchNoop,
              keepActiveClearsPending,
              dropPendingKeepsActive,
              dropActiveKeepsPending,
              dropBothDeletesStorageKey,
            },
            policy: {
              inUseDeployWhenEmpty,
              inUsePageWhenOpen,
              inUseDeployWhenUnreadable,
              saveNoKeyThrows,
              saveBrokenWithReasonsThrows,
              saveBrokenNoReasonsThrows,
              saveBrokenLeavesStateUntouched,
              saveWhenBrokenGoesActive,
              saveSameValuesGoesActive,
              saveDiffSecretGoesPending,
              saveDiffClientGoesPending,
              discardNone,
              discardSome,
              clearNone,
              clearRefusedWhenDeployBroken,
              clearForceSucceeds,
              clearSucceedsWhenDeployWorks,
              clearOnlyPendingSucceeds,
              clearBrokenActiveSucceeds,
              loggedEvents,
            },
            status: {
              origin: stWorking.origin,
              homepageUrl: stWorking.homepageUrl,
              callbackUrl: stWorking.callbackUrl,
              dev: stWorking.dev,
              pageSecretLast4,
              deploySecretLast4Null,
              noFullSecretInStatusJson,
              workingSetupNull: stWorking.setup === null,
              brokenSetupHasHostAndEnv,
              pendingCheckPresent,
              pendingCheckNullWhenNone,
            },
            cache: {
              hitsWithinTtl,
              refreshesAfterTtl,
              distinctSecretDistinctKey,
              unknownNotCached,
              unknownEvictsStale,
              fifoEvictsAt50: k1Hit && k0Miss,
            },
          });
        } finally {
          Date.now = origNow;
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("oauth-apps-encryption-lockout-and-test-state-machine", "out", obsOf(trace, "out"), exp, "apps/test diverged") ?? pass,
  calibrations: [
    {
      name: "tampered-aad-decrypt-leak-caught",
      law: "oauth-apps-encryption-lockout-and-test-state-machine",
      difference: "diverged",
      history: "github-full-lifecycle",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  storage: { ...(o.value as { storage: Record<string, unknown> }).storage, valuesTamperedClientIdNull: false },
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});
