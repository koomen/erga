// Deep behavioral & fault-injection oracles for server/operations/{admin,deploys,publishing}.ts.
import { ConfigError, NotAllowed } from "../../../server/directory/index.ts";
import { ADMIN_OPERATIONS } from "../../../server/operations/admin.ts";
import { OperationError, type Caller, type Operation } from "../../../server/operations/operation.ts";
import type { Platform } from "../../../server/platform.ts";
import { defineOracle, differs, pass, type Verdict } from "../index.ts";

const findOp = (list: readonly Operation[], name: string): Operation => {
  const op = list.find((o) => o.name === name);
  if (!op) throw new Error(`missing op ${name}`);
  return op;
};

/** Whether `fn` was refused because the server's sign-in is single sign-on's (Directory.ownsSignIn). */
async function refusedBySso(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (e) {
    return e instanceof NotAllowed && e.message.startsWith("With single sign-on, ");
  }
}

async function expectErr(fn: () => Promise<unknown>, status: number, needle?: string): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (e) {
    return e instanceof OperationError && e.status === status && (!needle || e.message.includes(needle));
  }
}

// ================================================================ 1. Admin Operations (server/operations/admin.ts)

type AdminDeepCase = "settings-and-changes" | "set-setting-and-usernames" | "sign-in-and-clear-key" | "people-analytics-users-access";

function makeAdminCaller(
  overrides: {
    withPlatform?: boolean;
    withAuth?: boolean;
    authMode?: "gate" | "oauth";
    usernamesRule?: string;
    usernamesLocked?: boolean;
    signIn?: "anyone" | "group" | "people";
    /** Single sign-on: the server's own rule and its group don't change (Directory.ownsSignIn). */
    sso?: boolean;
    publicSharing?: boolean;
    publicLocked?: boolean;
    providersOn?: string[];
    configEntries?: Record<string, Record<string, unknown>>;
    setThrowsConfigOnce?: boolean;
    rules?: {
      id: number;
      kind: "workspace" | "github_org";
      value: string;
      created: number | null;
      addedBy: string;
      addedVia?: string;
    }[];
    onSet?: (key: string, val: unknown) => void;
    onSetSignIn?: (rule: string) => void;
    onSetGroup?: (group: { kind: string; value: string } | null) => void;
    onUnlist?: (login: string) => void;
    onRemovePerson?: (person: number) => void;
    onSetPublic?: (on: boolean) => void;
    onReset?: (key: string) => void;
  } = {}
): Caller {
  let thrownOnce = false;
  let currentSignIn = overrides.signIn ?? "people";
  let currentPublic = overrides.publicSharing ?? false;
  let currentUsernames = overrides.usernamesRule ?? "choose";
  const rules = overrides.rules ?? [
    { id: 7, kind: "workspace" as const, value: "example.com", created: 1000, addedBy: "ada", addedVia: "web" },
  ];
  const entryFor = (key: string) => ({
    key,
    label: `Label ${key}`,
    description: `Desc ${key}`,
    values: key === "usernames" ? ["choose", "email"] : undefined,
    value: key === "usernames" ? currentUsernames : key === "sign_in" ? currentSignIn : key === "public_sharing" ? currentPublic : 48,
    default: key === "sign_in" ? "people" : key === "public_sharing" ? true : "choose",
    source: "default",
    locked:
      key === "usernames" ? (overrides.usernamesLocked ?? false) : key === "public_sharing" ? (overrides.publicLocked ?? false) : false,
    deployed: undefined,
    updated: 1000,
    updatedBy: "ada",
    updatedVia: "web",
    ...(overrides.configEntries?.[key] ?? {}),
  });
  const ownsSignIn = () => {
    if (overrides.sso) throw new NotAllowed({ message: "With single sign-on, the organization's sign-in decides who is in." });
  };
  const dir = {
    signIn: async () => currentSignIn,
    sharing: async () => currentPublic,
    signedOutLinks: async () => false,
    org: async () => false,
    links: { count: async () => 3 },
    ownsSignIn,
    setSignIn: async (_who: unknown, rule: "anyone" | "group" | "people") => {
      ownsSignIn();
      currentSignIn = rule;
      overrides.onSetSignIn?.(rule);
      return rule;
    },
    setPublicSharing: async (_who: unknown, v: boolean) => {
      currentPublic = v;
      overrides.onSetPublic?.(v);
      return v;
    },
    addUser: async (_who: unknown, id: { provider: string; handle: string }, role: string) => ({
      person: { id: 9, provider: id.provider, handle: id.handle, role, created: 1000, addedBy: "ada", addedVia: "web" },
      note: "waiting",
    }),
    config: {
      history: async (_who: unknown, opts: { limit: number; before?: number }) => ({
        total: opts.before ? 1 : 2,
        versions: [{ n: 1, at: 1000, by: "ada", via: "mcp", changes: { feedback: true } }],
      }),
      list: async () => [entryFor("usernames"), entryFor("delete_docs_after_hours")],
      entry: async (k: string) => entryFor(k),
      get: async (k: string) => {
        if (k === "public_sharing") return currentPublic;
        if (k === "sign_in") return currentSignIn;
        if (k === "document_llm_daily_usd") return 10;
        if (k === "oauth_providers") return overrides.providersOn ?? ["google"];
        return null;
      },
      set: async (_who: unknown, k: string, v: unknown) => {
        if (overrides.setThrowsConfigOnce && !thrownOnce) {
          thrownOnce = true;
          throw new ConfigError({ message: "must be number" });
        }
        if (k === "usernames") currentUsernames = String(v);
        overrides.onSet?.(k, v);
        return { ...entryFor(k), value: v };
      },
      reset: async (_who: unknown, k: string) => {
        overrides.onReset?.(k);
        if (k === "sign_in") currentSignIn = "people";
        if (k === "public_sharing") currentPublic = true;
        return entryFor(k);
      },
    },
    credentials: {
      list: async () => [
        {
          name: "anthropic",
          label: "Anthropic",
          description: "Claude",
          set: true,
          last4: "9999",
          updated: 1000,
          updatedBy: "ada",
          updatedVia: "web",
          fallback: false,
          unreadable: true,
        },
      ],
      clear: async (_who: unknown, name: string) => ({ name, label: "Anthropic", set: false, fallback: true }),
    },
    pageLlm: {
      usedSince: async () => ({
        since: 1000,
        calls: 3,
        input: 100,
        output: 50,
        cost: 0.01234,
        docs: [{ docId: "d1", calls: 3, input: 100, output: 50, cost: 0.01234 }],
      }),
    },
    get: async (id: string) => ({ id, owner: "ada", slug: "a", title: "A" }),
    users: {
      isAdmin: async () => true,
      actsAsAdmin: async () => true,
      mustAdmin: async () => {},
      list: async () => [
        {
          login: "ada",
          name: "Ada",
          role: "admin",
          access: false,
          bootstrap: true,
          created: 1000,
          addedBy: "sys",
          addedVia: "init",
          lastSeen: 2000,
        },
        { login: "bob", name: "Bob", role: "user", access: true, bootstrap: false, created: null, addedBy: "ada", lastSeen: 2000 },
        { login: "implicit", name: "Imp", role: "user", access: false, bootstrap: false, created: 1000, addedBy: "ada", lastSeen: 2000 },
      ],
      setRole: async (_who: unknown, login: string, role: string) => ({
        login,
        name: login,
        role,
        access: role !== "admin",
        bootstrap: false,
        created: 1000,
        addedBy: "ada",
        lastSeen: 2000,
      }),
      unlist: async (_who: unknown, login: string) => {
        overrides.onUnlist?.(login);
        return { login, name: login, role: "user", access: false, bootstrap: false, created: 1000, addedBy: "ada", lastSeen: 2000 };
      },
      count: async () => 2,
      newest: async () => [{ login: "bob", name: "Bob", created: 2000, lastSeen: 2000 }],
    },
    people: {
      list: async () => [
        { id: 1, provider: "google", handle: "carol@example.com", role: "user", created: 1000, addedBy: "ada", addedVia: "web" },
      ],
      setRole: async (_who: unknown, id: number, role: string) => ({
        id,
        provider: "google",
        handle: "carol@example.com",
        role,
        created: 1000,
        addedBy: "ada",
      }),
      remove: async (_who: unknown, person: number) => {
        overrides.onRemovePerson?.(person);
      },
    },
    identities: {
      byLogin: async () => new Map([["ada", [{ provider: "google", handle: "ada@example.com" }]]]),
    },
    rules: {
      all: async () => rules,
      list: async () => rules,
      suggestions: async () => [],
      set: async (_who: unknown, r: { kind: string; value: string }) => {
        overrides.onSetGroup?.(r);
        return { id: 8, ...r, created: 1000, addedBy: "ada" };
      },
      clear: async () => {
        overrides.onSetGroup?.(null);
      },
    },
    deploys: {
      state: async () => ({ tracks: null, look: null, looked: null, auto: "off", latestRelease: null, ask: null, commits: [], jobs: [] }),
    },
    activity: {
      mergeFallbacks: async () => [],
      days: async () => [
        { day: 20_000, people: 1, views: 2, edits: 1, tokens: { server: { input: 10, output: 5 }, own: { input: 0, output: 0 } } },
      ],
      active: async () => ({
        people: [{ login: "ada", name: "Ada", created: 1000, lastSeen: 2000, days: 1, views: 2, edits: 1, tokens: 15 }],
        more: false,
      }),
      newest: async () => ({
        people: [{ login: "bob", name: "Bob", created: 2000, lastSeen: null, days: 0, views: 0, edits: 0, tokens: 0 }],
        more: false,
      }),
    },
  };
  const auth = {
    status: async () =>
      overrides.authMode === "gate"
        ? { mode: "gate" as const }
        : {
            mode: "oauth" as const,
            providers: overrides.providersOn ?? ["google"],
            apps: {
              github: {
                origin: "https://erga.example",
                provider: "github",
                check: { state: "off", summary: "off", reasons: [] },
                inUse: { clientId: null, source: "deploy", secretSet: false },
                homepageUrl: "https://erga.example",
                callbackUrl: "https://erga.example/cb",
                dev: false,
                deploy: { clientId: null, secretSet: false },
                page: null,
                pending: null,
                canStore: true,
                setup: [],
              },
              google: {
                origin: "https://erga.example",
                provider: "google",
                check: { state: "on", summary: "ready", reasons: [] },
                inUse: { clientId: "cid", source: "page", secretSet: true },
                homepageUrl: "https://erga.example",
                callbackUrl: "https://erga.example/cb",
                dev: true,
                deploy: { clientId: null, secretSet: false },
                page: { clientId: "cid", updated: 1000, updatedBy: "ada", updatedVia: "web" },
                pending: { clientId: "cid2", updated: 2000, updatedBy: "ada", test: "ok" },
                pendingCheck: { summary: "pending" },
                canStore: true,
                setup: [],
              },
            },
          },
    setProvider: async (_who: unknown, p: string, on: boolean) => (on ? [p] : []),
    discard: async () => ({ discarded: true }),
    clear: async (_who: unknown, force: boolean) => ({ cleared: true, force }),
  };
  const platform = {
    signIn:
      overrides.authMode === "gate"
        ? { mode: "gate" }
        : { mode: "oauth", github: { id: "g" }, google: { id: "gg" }, origins: { github: "https://github.com" } },
    deploy: { version: "abc1234", domains: [], deployer: null },
    directory: dir,
    own: {
      get: async (k: string) => {
        if (k !== "auth:providers") return undefined;
        const on = overrides.providersOn ?? ["google"];
        return { github: on.includes("github"), google: on.includes("google") };
      },
    },
  } as unknown as Platform;
  return {
    dir: dir as unknown as Caller["dir"],
    who: { login: "ada", admin: true },
    origin: "https://erga.example",
    ...(overrides.withPlatform === false ? {} : { platform }),
    ...(overrides.withAuth === false ? {} : { auth: auth as unknown as Caller["auth"] }),
  };
}

defineOracle<AdminDeepCase>({
  id: "api.ops.admin-deep",
  owns: ["server/operations/admin.ts"],
  law: {
    id: "API-ADMIN-DEEP-01",
    statement:
      "ADMIN_OPERATIONS enforce settings history/usage/usernames-inEffect (email only while the one group, a Workspace, decides who signs in), set_setting reset/JSON-coercion/keepsUsernames-428 for sign_in, sign_in/set_sign_in gate/oauth modes, clear_api_key, people/analytics filtering (one group or none, the one sign-in rule), set_user remove by person (the invite) or login (off the list), and set_access sign_in/group/no-group/public with their 428s and validation.",
    authority: "server/operations/admin.ts",
  },
  histories: {
    enumerated: [
      { name: "settings-and-changes", history: "settings-and-changes" },
      { name: "set-setting-and-usernames", history: "set-setting-and-usernames" },
      { name: "sign-in-and-clear-key", history: "sign-in-and-clear-key" },
      { name: "people-analytics-users-access", history: "people-analytics-users-access" },
    ],
  },
  states: ["settings-and-changes", "set-setting-and-usernames", "sign-in-and-clear-key", "people-analytics-users-access"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (kind, observe) => {
        observe("reach", kind);

        if (kind === "settings-and-changes") {
          const settingsOp = findOp(ADMIN_OPERATIONS, "settings");
          const chBefore = (await settingsOp.run({ changes: true, before: 5, limit: 10 }, makeAdminCaller())) as {
            total: number;
            changes: { via?: string }[];
          };
          const full = (await settingsOp.run(
            {},
            makeAdminCaller({ usernamesRule: "email", signIn: "anyone", providersOn: ["google"] })
          )) as {
            settings: { key: string; inEffect?: string; note?: string; locked: boolean }[];
            apiKeys: { unreadable?: string; updatedVia?: string }[];
            documentLlmApiUsage: { note: string };
            keysNote: string;
            about?: unknown;
          };
          const noPlat = (await settingsOp.run({}, makeAdminCaller({ withPlatform: false }))) as { about?: unknown };
          const unameEntry = full.settings.find((s) => s.key === "usernames");
          // The email rule is in effect only while the group (a Workspace here) decides who signs in: not while the
          // listed people do, though the group is set.
          const unameWith = async (signIn: "group" | "people") =>
            (
              (await settingsOp.run({}, makeAdminCaller({ usernamesRule: "email", signIn, providersOn: ["google"] }))) as {
                settings: { key: string; inEffect?: string; note?: string }[];
              }
            ).settings.find((s) => s.key === "usernames");
          const unameGroup = await unameWith("group");
          const unamePeople = await unameWith("people");
          const ok =
            chBefore.total === 1 &&
            chBefore.changes[0]?.via === "mcp" &&
            unameEntry?.inEffect === "choose" &&
            (unameEntry?.note ?? "").includes("Not in effect now") &&
            unameGroup !== undefined &&
            !("inEffect" in unameGroup) &&
            !("note" in unameGroup) &&
            unamePeople?.inEffect === "choose" &&
            (unamePeople?.note ?? "").includes("sign-in isn't limited to one group") &&
            typeof full.apiKeys[0]?.unreadable === "string" &&
            full.apiKeys[0]?.updatedVia === "web" &&
            full.documentLlmApiUsage.note.includes("UTC") &&
            full.keysNote.includes("/admin/agents") &&
            full.about !== undefined &&
            noPlat.about === undefined;
          observe("result", { ok });
          return;
        }

        if (kind === "set-setting-and-usernames") {
          const setOp = findOp(ADMIN_OPERATIONS, "set_setting");
          const askReset = setOp.asks?.({ key: "sign_in", reset: true, proceed: true }) ?? "";
          const askSet = setOp.asks?.({ key: "delete_docs_after_hours", value: 48 }) ?? "";
          const missingVal = await expectErr(() => setOp.run({ key: "delete_docs_after_hours" }, makeAdminCaller()), 400);
          // JSON.parse coercion: "48" -> 48; bad JSON rethrows; "\"str\"" rethrows
          let coerced: unknown;
          await setOp.run(
            { key: "delete_docs_after_hours", value: "48" },
            makeAdminCaller({ setThrowsConfigOnce: true, onSet: (_k, v) => (coerced = v) })
          );
          let badJsonThrew = false;
          try {
            await setOp.run({ key: "delete_docs_after_hours", value: "{bad" }, makeAdminCaller({ setThrowsConfigOnce: true }));
          } catch (e) {
            badJsonThrew = e instanceof ConfigError;
          }
          let quotedStrThrew = false;
          try {
            await setOp.run({ key: "delete_docs_after_hours", value: '"str"' }, makeAdminCaller({ setThrowsConfigOnce: true }));
          } catch (e) {
            quotedStrThrew = e instanceof ConfigError;
          }
          // Reset sign_in (default people) while anyone signs in (so email isn't in effect) resets it without touching public_sharing or asking
          let resetKey: string | null = null;
          let pubToggled: boolean | null = null;
          await setOp.run(
            { key: "sign_in", reset: true },
            makeAdminCaller({
              usernamesRule: "email",
              signIn: "anyone",
              publicSharing: true,
              providersOn: ["google"],
              onReset: (k) => (resetKey = k),
              onSetPublic: (v) => (pubToggled = v),
            })
          );
          // Reset sign_in to its default (people) while the group decides and usernames="email" returns 428 and resets
          // nothing, and falls back to choose with proceed:true
          let resetBlockedRan = false;
          const resetDefaultPeople428 = await expectErr(
            () =>
              setOp.run(
                { key: "sign_in", reset: true },
                makeAdminCaller({
                  usernamesRule: "email",
                  signIn: "group",
                  providersOn: ["google"],
                  onReset: () => (resetBlockedRan = true),
                })
              ),
            428
          );
          let resetFellBackToChoose = false;
          await setOp.run(
            { key: "sign_in", reset: true, proceed: true },
            makeAdminCaller({
              usernamesRule: "email",
              signIn: "group",
              providersOn: ["google"],
              onSet: (k, v) => {
                if (k === "usernames" && v === "choose") resetFellBackToChoose = true;
              },
            })
          );
          // Reset sign_in when its default is group: the usernames rule holds after it, so nothing asks and nothing falls back
          let resetToGroupKey: string | null = null;
          let resetToGroupFellBack = false;
          await setOp.run(
            { key: "sign_in", reset: true },
            makeAdminCaller({
              usernamesRule: "email",
              signIn: "group",
              providersOn: ["google"],
              configEntries: { sign_in: { default: "group" } },
              onReset: (k) => (resetToGroupKey = k),
              onSet: (k) => {
                if (k === "usernames") resetToGroupFellBack = true;
              },
            })
          );
          // Reset public_sharing (default true) while usernames="email" does NOT invoke keepsUsernames (no 428)
          let pubResetKey: string | null = null;
          await setOp.run(
            { key: "public_sharing", reset: true },
            makeAdminCaller({
              usernamesRule: "email",
              signIn: "group",
              publicSharing: false,
              providersOn: ["google"],
              onReset: (k) => (pubResetKey = k),
            })
          );
          // usernames rule validation: email rule refused unless the group decides who signs in (400: anyone, and the
          // listed people though a Workspace group is set; and a group that is a GitHub organization), and missing platform -> 404
          const emailRefused = (o: Parameters<typeof makeAdminCaller>[0]) =>
            expectErr(() => setOp.run({ key: "usernames", value: "email" }, makeAdminCaller(o)), 400, "Nothing changed");
          const ruleBlocked =
            (await emailRefused({ signIn: "anyone", providersOn: ["google"] })) &&
            (await emailRefused({ signIn: "people", providersOn: ["google"] })) &&
            (await emailRefused({ signIn: "group", providersOn: ["google"], rules: [] })) &&
            (await emailRefused({
              signIn: "group",
              providersOn: ["google"],
              rules: [{ id: 7, kind: "github_org", value: "example-org", created: 1000, addedBy: "ada" }],
            }));
          let emailSet: unknown;
          await setOp.run(
            { key: "usernames", value: "email" },
            makeAdminCaller({ signIn: "group", providersOn: ["google"], onSet: (k, v) => k === "usernames" && (emailSet = v) })
          );
          const ruleNoPlat = await expectErr(
            () => setOp.run({ key: "usernames", value: "email" }, makeAdminCaller({ withPlatform: false })),
            404
          );
          // keepsUsernames: changing sign_in from group to anyone or people while usernames="email" applies returns 428 and
          // sets nothing, and succeeds with proceed:true!
          let blockedSet: string | null = null;
          const blockedBy = (value: string) =>
            expectErr(
              () =>
                setOp.run(
                  { key: "sign_in", value },
                  makeAdminCaller({
                    usernamesRule: "email",
                    signIn: "group",
                    providersOn: ["google"],
                    onSetSignIn: (r) => (blockedSet = r),
                  })
                ),
              428
            );
          const ends428 = (await blockedBy("anyone")) && (await blockedBy("people")) && blockedSet === null;
          let fellBackToChoose = false;
          let ruleSet: string | null = null;
          const setEntry = (await setOp.run(
            { key: "sign_in", value: "anyone", proceed: true },
            makeAdminCaller({
              usernamesRule: "email",
              signIn: "group",
              providersOn: ["google"],
              onSetSignIn: (r) => (ruleSet = r),
              onSet: (k, v) => {
                if (k === "usernames" && v === "choose") fellBackToChoose = true;
              },
            })
          )) as { key: string; value: string };
          // The rule goes through Directory.setSignIn (which refuses it under single sign-on), never the bare setting
          let bareSet = false;
          let viaSetSignIn: string | null = null;
          await setOp.run(
            { key: "sign_in", value: "group" },
            makeAdminCaller({ onSet: (k) => k === "sign_in" && (bareSet = true), onSetSignIn: (r) => (viaSetSignIn = r) })
          );
          // With single sign-on the rule is not the server's: a set and a reset are refused, and nothing is written.
          let ssoWrote = false;
          const ssoCaller = () =>
            makeAdminCaller({
              sso: true,
              onSet: () => (ssoWrote = true),
              onSetSignIn: () => (ssoWrote = true),
              onReset: () => (ssoWrote = true),
            });
          const ssoRefused =
            (await refusedBySso(() => setOp.run({ key: "sign_in", reset: true }, ssoCaller()))) &&
            (await refusedBySso(() => setOp.run({ key: "sign_in", reset: true, proceed: true }, ssoCaller()))) &&
            (await refusedBySso(() => setOp.run({ key: "sign_in", value: "anyone" }, ssoCaller()))) &&
            !ssoWrote;
          const checks = {
            ssoRefused,
            askReset: askReset.includes("back to its default") && askReset.includes("usernames rule"),
            askSet: askSet.includes("Set the server's setting"),
            missingVal,
            coerced: coerced === 48,
            badJsonThrew,
            quotedStrThrew,
            resetKey: resetKey === "sign_in",
            resetDefaultPeople428: resetDefaultPeople428 && !resetBlockedRan,
            resetFellBackToChoose,
            resetToGroup: resetToGroupKey === "sign_in" && !resetToGroupFellBack,
            pubUntouched: pubToggled === null,
            pubResetKey: pubResetKey === "public_sharing",
            ruleBlocked,
            emailSet: emailSet === "email",
            ruleNoPlat,
            ends428,
            fellBackToChoose,
            ruleSet: ruleSet === "anyone" && setEntry.key === "sign_in" && setEntry.value === "anyone",
            viaSetSignIn: viaSetSignIn === "group" && !bareSet,
          };
          const ok = Object.values(checks).every(Boolean);
          observe("result", {
            ok,
            ...(ok
              ? {}
              : {
                  failed: Object.entries(checks)
                    .filter(([, v]) => !v)
                    .map(([k]) => k),
                }),
          });
          return;
        }

        if (kind === "sign-in-and-clear-key") {
          const clearOp = findOp(ADMIN_OPERATIONS, "clear_api_key");
          const clearAsk = clearOp.asks?.({ name: "anthropic" }) ?? "";
          const cleared = (await clearOp.run({ name: "anthropic" }, makeAdminCaller())) as { cleared: string; workerSecret: boolean };
          const signInOp = findOp(ADMIN_OPERATIONS, "sign_in");
          const gateRes = (await signInOp.run({}, makeAdminCaller({ authMode: "gate" }))) as { mode: string };
          const oauthRes = (await signInOp.run({}, makeAdminCaller({ authMode: "oauth" }))) as {
            mode: string;
            google: { clientIdFrom: string; setOnPage: { updatedVia?: string }; waitingForTestSignIn: { lastTest: string } };
          };
          const noAuthErr = await expectErr(() => signInOp.run({}, makeAdminCaller({ withAuth: false })), 404);
          const setSignOp = findOp(ADMIN_OPERATIONS, "set_sign_in");
          const askClear = setSignOp.asks?.({ provider: "google", action: "clear", force: true }) ?? "";
          const askDiscard = setSignOp.asks?.({ provider: "google", action: "discard" }) ?? "";
          const askOn = setSignOp.asks?.({ provider: "google", action: "on", proceed: true }) ?? "";
          const badProv = await expectErr(() => setSignOp.run({ provider: "nope", action: "on" }, makeAdminCaller()), 400);
          const badAct = await expectErr(() => setSignOp.run({ provider: "google", action: "bogus" }, makeAdminCaller()), 400);
          const rOn = (await setSignOp.run({ provider: "google", action: "on" }, makeAdminCaller())) as { providersOn: string[] };
          const rDisc = (await setSignOp.run({ provider: "google", action: "discard" }, makeAdminCaller())) as { discarded: boolean };
          const rClear = (await setSignOp.run({ provider: "google", action: "clear", force: true }, makeAdminCaller())) as {
            force: boolean;
          };
          const ok =
            clearAsk.includes("anthropic") &&
            cleared.cleared === "anthropic" &&
            cleared.workerSecret === true &&
            gateRes.mode === "gate" &&
            oauthRes.mode === "oauth" &&
            oauthRes.google.clientIdFrom === "/admin/auth" &&
            oauthRes.google.setOnPage.updatedVia === "web" &&
            oauthRes.google.waitingForTestSignIn.lastTest === "ok" &&
            noAuthErr &&
            askClear.includes("even if nobody can sign in") &&
            askDiscard.includes("Discard") &&
            askOn.includes("usernames rule") &&
            badProv &&
            badAct &&
            rOn.providersOn.includes("google") &&
            rDisc.discarded &&
            rClear.force;
          observe("result", { ok });
          return;
        }

        // people-analytics-users-access
        const peopleRes = (await findOp(ADMIN_OPERATIONS, "people").run({}, makeAdminCaller())) as {
          users: { login?: string; role?: string; roleLabel?: string; waiting?: boolean }[];
          group: { who: string; kind: string; value: string; addedVia?: string } | null;
          signIn: string;
          publicSharing: boolean;
          shareLinks: number;
          note: string;
        };
        const peopleNoGroup = (await findOp(ADMIN_OPERATIONS, "people").run({}, makeAdminCaller({ rules: [], signIn: "group" }))) as {
          group: unknown;
          signIn: string;
        };
        const anSummary = (await findOp(ADMIN_OPERATIONS, "analytics").run({ days: 7 }, makeAdminCaller())) as { note: string };
        const anActive = (await findOp(ADMIN_OPERATIONS, "analytics").run(
          { list: "active", offset: 0, limit: 5 },
          makeAdminCaller()
        )) as Record<string, unknown>;
        const userOp = findOp(ADMIN_OPERATIONS, "set_user");
        const uAskAdd = userOp.asks?.({ action: "add", handle: "x@example.com", role: "user" }) ?? "";
        const uAskRem = userOp.asks?.({ action: "remove", person: 1 }) ?? "";
        const uAskRemLogin = userOp.asks?.({ action: "remove", login: "bob" }) ?? "";
        const uAskRole = userOp.asks?.({ action: "role", person: 1, role: "admin" }) ?? "";
        const uAdd = (await userOp.run(
          { action: "add", provider: "google", handle: "x@example.com", role: "user" },
          makeAdminCaller()
        )) as {
          person?: { waiting: boolean };
        };
        const uRolePerson = (await userOp.run({ action: "role", person: 1, role: "admin" }, makeAdminCaller())) as { person: number };
        const uRoleLogin = (await userOp.run({ action: "role", login: "bob", role: "admin" }, makeAdminCaller())) as { role?: string };
        // Remove with a person deletes the waiting invite, and takes nobody off the list.
        const removed: { person: number[]; login: string[] } = { person: [], login: [] };
        const removing = () => makeAdminCaller({ onRemovePerson: (id) => removed.person.push(id), onUnlist: (l) => removed.login.push(l) });
        const uRemPerson = (await userOp.run({ action: "remove", person: 1 }, removing())) as { removed: { person: number } };
        const personOnly = removed.person.join() === "1" && removed.login.length === 0;
        // Remove with a login takes that user off the list of people who can sign in, and deletes no invite.
        const uRemLogin = (await userOp.run({ action: "remove", login: "bob" }, removing())) as { login?: string; role?: string };
        const loginOnly = removed.person.join() === "1" && removed.login.join() === "bob";
        const uRemNeither = await expectErr(() => userOp.run({ action: "remove" }, removing()), 400, "remove needs person");
        const uMissingArg = await expectErr(() => userOp.run({ action: "add", provider: "google" }, makeAdminCaller()), 400);
        const uBadAct = await expectErr(() => userOp.run({ action: "nope" }, makeAdminCaller()), 400);

        const accOp = findOp(ADMIN_OPERATIONS, "set_access");
        const aAskPub = accOp.asks?.({ action: "public", on: true }) ?? "";
        const aAskPubOff = accOp.asks?.({ action: "public", on: false }) ?? "";
        const aAskAnyone = accOp.asks?.({ action: "sign_in", rule: "anyone" }) ?? "";
        const aAskGroupRule = accOp.asks?.({ action: "sign_in", rule: "group" }) ?? "";
        const aAskPeople = accOp.asks?.({ action: "sign_in", rule: "people", proceed: true }) ?? "";
        const aAskGroup = accOp.asks?.({ action: "group", kind: "workspace", value: "example.com" }) ?? "";
        const aAskNoGroup = accOp.asks?.({ action: "group" }) ?? "";
        // The group: tidied, then set as the one group (AccessRules.set); with no value, taken away (AccessRules.clear).
        const groups: ({ kind: string; value: string } | null)[] = [];
        const grouping = (o: Parameters<typeof makeAdminCaller>[0] = {}) => makeAdminCaller({ ...o, onSetGroup: (g) => groups.push(g) });
        const aGroup = (await accOp.run({ action: "group", kind: "workspace", value: " @Acme.Example " }, grouping())) as {
          id: number;
          who: string;
        };
        const aNoGroup = await accOp.run({ action: "group" }, grouping());
        const aBlankGroup = await accOp.run({ action: "group", kind: "github_org", value: "  " }, grouping());
        const groupsSet = JSON.stringify(groups) === JSON.stringify([{ kind: "workspace", value: "acme.example" }, null, null]);
        const aGroupNoKind = await expectErr(
          () => accOp.run({ action: "group", value: "acme.example" }, grouping()),
          400,
          "group needs kind"
        );
        // While the group decides and usernames="email" applies: a GitHub organization, no group, or another rule
        // stops it (428, and nothing is set); another Workspace does not.
        const email: Parameters<typeof makeAdminCaller>[0] = { usernamesRule: "email", signIn: "group", providersOn: ["google"] };
        const a428 =
          (await expectErr(() => accOp.run({ action: "group", kind: "github_org", value: "example-org" }, grouping(email)), 428)) &&
          (await expectErr(() => accOp.run({ action: "group" }, grouping(email)), 428)) &&
          (await expectErr(() => accOp.run({ action: "sign_in", rule: "people" }, grouping(email)), 428)) &&
          (await expectErr(() => accOp.run({ action: "sign_in", rule: "anyone" }, grouping(email)), 428)) &&
          groups.length === 3;
        let fellBack: unknown[] = [];
        const falling = () => grouping({ ...email, onSet: (k, v) => k === "usernames" && fellBack.push(v) });
        await accOp.run({ action: "group", kind: "workspace", value: "other.example.com" }, falling());
        const otherWorkspaceKeeps = fellBack.length === 0 && groups.length === 4;
        await accOp.run({ action: "group", proceed: true }, falling());
        await accOp.run({ action: "group", kind: "github_org", value: "example-org", proceed: true }, falling());
        const proceeded = fellBack.join() === "choose,choose" && groups.length === 6 && groups[4] === null;
        fellBack = [];
        // While the listed people sign in, the group doesn't decide: nothing asks.
        await accOp.run({ action: "group" }, grouping({ usernamesRule: "email", signIn: "people", providersOn: ["google"] }));
        const idleGroup = groups.length === 7;

        // With single sign-on the group and the rule are not the server's: set, clear and a rule are refused.
        const ssoGroups: unknown[] = [];
        const ssoCaller = () => makeAdminCaller({ sso: true, onSetGroup: (g) => ssoGroups.push(g), onSetSignIn: (r) => ssoGroups.push(r) });
        const aSso =
          (await refusedBySso(() => accOp.run({ action: "group", kind: "workspace", value: "example.com" }, ssoCaller()))) &&
          (await refusedBySso(() => accOp.run({ action: "group" }, ssoCaller()))) &&
          (await refusedBySso(() => accOp.run({ action: "group", proceed: true }, ssoCaller()))) &&
          (await refusedBySso(() => accOp.run({ action: "sign_in", rule: "group" }, ssoCaller()))) &&
          ssoGroups.length === 0;

        const aSignIn = (await accOp.run({ action: "sign_in", rule: "anyone" }, makeAdminCaller())) as { before: string; signIn: string };
        const aSame = (await accOp.run({ action: "sign_in", rule: "group" }, makeAdminCaller({ signIn: "group" }))) as {
          before: string;
          signIn: string;
        };
        const aPub = (await accOp.run({ action: "public", on: true }, makeAdminCaller())) as { before: boolean; publicSharing: boolean };
        const aBadRule =
          (await expectErr(
            () => accOp.run({ action: "sign_in", rule: "everyone" }, makeAdminCaller()),
            400,
            "rule: anyone, group, people"
          )) &&
          (await expectErr(() => accOp.run({ action: "sign_in", rule: true }, makeAdminCaller()), 400, "rule: anyone, group, people")) &&
          (await expectErr(() => accOp.run({ action: "sign_in" }, makeAdminCaller()), 400, "sign_in needs rule"));
        const aBadPub = await expectErr(() => accOp.run({ action: "public", on: "yes" }, makeAdminCaller()), 400, "on: true or false");
        const aBadAct = await expectErr(
          () => accOp.run({ action: "nope" }, makeAdminCaller()),
          400,
          "action: sign_in, group, public or signed_out"
        );
        // The actions of before (add, remove, anyone) are no actions.
        let retiredRan = false;
        const retiredCaller = () =>
          makeAdminCaller({
            onSetGroup: () => (retiredRan = true),
            onSetSignIn: () => (retiredRan = true),
            onSetPublic: () => (retiredRan = true),
          });
        const aRetired =
          (await expectErr(() => accOp.run({ action: "add", kind: "workspace", value: "acme.example" }, retiredCaller()), 400)) &&
          (await expectErr(() => accOp.run({ action: "remove", id: 7 }, retiredCaller()), 400)) &&
          (await expectErr(() => accOp.run({ action: "anyone", on: true }, retiredCaller()), 400)) &&
          !retiredRan;

        const adaEntry = peopleRes.users.find((u) => u.login === "ada");
        const bobEntry = peopleRes.users.find((u) => u.login === "bob");
        const checks = {
          peopleUsers: peopleRes.users.length === 3 && !peopleRes.users.some((u) => u.login === "implicit"),
          adaEntry: adaEntry?.role === "admin" && adaEntry?.roleLabel === "Admin",
          bobEntry: bobEntry?.role === "user" && bobEntry?.roleLabel === "User",
          peopleGroup:
            peopleRes.group?.addedVia === "web" &&
            peopleRes.group.kind === "workspace" &&
            peopleRes.group.value === "example.com" &&
            peopleRes.group.who === "Google Workspace organization: example.com",
          peopleRule:
            peopleRes.signIn === "people" &&
            peopleRes.publicSharing === false &&
            peopleRes.shareLinks === 3 &&
            peopleRes.note.includes("signIn is the one rule"),
          peopleNote:
            peopleRes.note.includes("waiting: added, not signed in yet (use its id as person).") &&
            peopleRes.note.includes("bootstrap: the dev server's own admin (DEV_LOGIN), fixed.") &&
            peopleRes.note.endsWith("Tell the user the role labels (Admin, User)."),
          peopleShape: !("rules" in peopleRes) && !("anyoneSignIn" in peopleRes),
          peopleNoGroup: peopleNoGroup.group === null && peopleNoGroup.signIn === "group",
          analytics: anSummary.note.includes("UTC") && anActive != null,
          uAsks:
            uAskAdd.includes("Add the user") &&
            uAskRem === "Remove the waiting invite person 1" &&
            uAskRemLogin === "Take the user bob off the list of people who can sign in" &&
            uAskRole.includes("Change the role"),
          uAdd: uAdd.person?.waiting === true,
          uRole: uRolePerson.person === 1 && uRoleLogin.role === "admin",
          uRemPerson: uRemPerson.removed.person === 1 && personOnly,
          uRemLogin: uRemLogin.login === "bob" && uRemLogin.role === "user" && loginOnly,
          uRemNeither,
          uMissingArg,
          uBadAct,
          aAsks:
            aAskPub.includes("link sharing on") &&
            aAskPubOff.includes("link sharing off") &&
            aAskAnyone === "Let anyone sign in to the server" &&
            aAskGroupRule ===
              "Let only the members of the group sign in to the server: a share with everyone that a document kept while anyone could sign in counts again" &&
            aAskPeople.startsWith(
              "Let only the listed people sign in to the server: a share with everyone that a document kept while anyone could sign in counts again"
            ) &&
            aAskPeople.includes("usernames rule") &&
            aAskGroup === "Make workspace example.com the group whose members can sign in" &&
            aAskNoGroup === "Take away the group whose members can sign in",
          aGroup: aGroup.id === 8 && aGroup.who === "Google Workspace organization: acme.example",
          aNoGroup: JSON.stringify(aNoGroup) === '{"group":null}' && JSON.stringify(aBlankGroup) === '{"group":null}',
          groupsSet,
          aGroupNoKind,
          a428,
          otherWorkspaceKeeps,
          proceeded,
          idleGroup,
          aSso,
          aSignIn: aSignIn.before === "people" && aSignIn.signIn === "anyone",
          aSame: aSame.before === "group" && aSame.signIn === "group",
          aPub: aPub.before === false && aPub.publicSharing === true,
          aBadRule,
          aBadPub,
          aBadAct,
          aRetired,
        };
        const ok = Object.values(checks).every(Boolean);
        observe("result", {
          ok,
          ...(ok
            ? {}
            : {
                failed: Object.entries(checks)
                  .filter(([, v]) => !v)
                  .map(([k]) => k),
              }),
        });
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("API-ADMIN-DEEP-01", "result", res, exp, "ADMIN_OPERATIONS check failed") ?? pass;
  },
  determinism: true,
});
