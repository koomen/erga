// Deep behavioral & fault-injection oracles for server/operations/{admin,deploys,publishing}.ts.
import { ConfigError } from "../../../server/directory/index.ts";
import { ADMIN_OPERATIONS } from "../../../server/operations/admin.ts";
import { OperationError, type Caller, type Operation } from "../../../server/operations/operation.ts";
import type { Platform } from "../../../server/platform.ts";
import { defineOracle, differs, pass, type Verdict } from "../index.ts";

const findOp = (list: readonly Operation[], name: string): Operation => {
  const op = list.find((o) => o.name === name);
  if (!op) throw new Error(`missing op ${name}`);
  return op;
};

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
    anyone?: string;
    publicSharing?: boolean;
    publicLocked?: boolean;
    providersOn?: string[];
    configEntries?: Record<string, Record<string, unknown>>;
    setThrowsConfigOnce?: boolean;
    rules?: {
      id: number;
      kind: "workspace" | "github_org";
      value: string;
      access: "edit" | "view";
      created: number | null;
      addedBy: string;
      addedVia?: string;
    }[];
    onSet?: (key: string, val: unknown) => void;
    onSetAnyone?: (val: unknown) => void;
    onSetPublic?: (on: boolean) => void;
    onReset?: (key: string) => void;
  } = {}
): Caller {
  let thrownOnce = false;
  let currentAnyone = overrides.anyone ?? "none";
  let currentPublic = overrides.publicSharing ?? false;
  let currentUsernames = overrides.usernamesRule ?? "choose";
  const rules = overrides.rules ?? [
    { id: 7, kind: "workspace" as const, value: "example.com", access: "edit" as const, created: 1000, addedBy: "ada", addedVia: "web" },
  ];
  const entryFor = (key: string) => ({
    key,
    label: `Label ${key}`,
    description: `Desc ${key}`,
    values: key === "usernames" ? ["choose", "email"] : undefined,
    value: key === "usernames" ? currentUsernames : key === "anyone_access" ? currentAnyone : key === "public_sharing" ? currentPublic : 48,
    default: key === "anyone_access" ? "none" : key === "public_sharing" ? true : "choose",
    source: "default",
    locked:
      key === "usernames" ? (overrides.usernamesLocked ?? false) : key === "public_sharing" ? (overrides.publicLocked ?? false) : false,
    deployed: undefined,
    updated: 1000,
    updatedBy: "ada",
    updatedVia: "web",
    ...(overrides.configEntries?.[key] ?? {}),
  });
  const dir = {
    anyone: async () => currentAnyone,
    sharing: async () => currentPublic,
    setAnyone: async (_who: unknown, v: unknown) => {
      currentAnyone = String(v);
      overrides.onSetAnyone?.(v);
    },
    setPublicSharing: async (_who: unknown, v: boolean) => {
      currentPublic = v;
      overrides.onSetPublic?.(v);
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
        if (k === "anyone_access") return currentAnyone;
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
        if (k === "anyone_access") currentAnyone = "none";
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
    resolveTarget: async ({ login, email }: { login?: string; email?: string }) => ({
      login: login?.trim().toLowerCase() ?? email?.trim().toLowerCase() ?? null,
      waitingIds: [],
    }),
    users: {
      isAdmin: async () => true,
      actsAsAdmin: async () => true,
      mustAdmin: async () => {},
      list: async () => [
        {
          login: "ada",
          name: "Ada",
          role: "admin",
          access: null,
          bootstrap: true,
          created: 1000,
          addedBy: "sys",
          addedVia: "init",
          lastSeen: 2000,
        },
        { login: "bob", name: "Bob", role: null, access: "edit", bootstrap: false, created: null, addedBy: "ada", lastSeen: 2000 },
        { login: "implicit", name: "Imp", role: null, access: null, bootstrap: false, created: 1000, addedBy: "ada", lastSeen: 2000 },
      ],
      setUserRole: async (_who: unknown, login: string, role: string) => ({
        login,
        name: login,
        role: role === "admin" ? "admin" : null,
        access: role === "admin" ? null : role,
        bootstrap: false,
        created: 1000,
        addedBy: "ada",
        lastSeen: 2000,
      }),
      remove: async () => {},
      count: async () => 2,
      newest: async () => [{ login: "bob", name: "Bob", created: 2000, lastSeen: 2000 }],
    },
    people: {
      list: async () => [
        { id: 1, provider: "google", handle: "carol@example.com", role: "edit", created: 1000, addedBy: "ada", addedVia: "web" },
      ],
      setRole: async (_who: unknown, id: number, role: string) => ({
        id,
        provider: "google",
        handle: "carol@example.com",
        role,
        created: 1000,
        addedBy: "ada",
      }),
      remove: async () => {},
    },
    identities: {
      byLogin: async () => new Map([["ada", [{ provider: "google", handle: "ada@example.com" }]]]),
    },
    rules: {
      all: async () => rules,
      list: async () => rules,
      suggestions: async () => [],
      add: async (_who: unknown, r: { kind: string; value: string; access: string }) => ({ id: 8, ...r, created: 1000, addedBy: "ada" }),
      change: async (_who: unknown, id: number, access: string) => ({
        id,
        kind: "workspace",
        value: "example.com",
        access,
        created: 1000,
        addedBy: "ada",
      }),
      remove: async () => {},
    },
    deploys: {
      state: async () => ({ tracks: null, look: null, looked: null, auto: "off", latestRelease: null, ask: null, commits: [], jobs: [] }),
    },
    activity: {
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
      "ADMIN_OPERATIONS enforce settings history/usage/usernames-inEffect, set_setting reset/JSON-coercion/keepsUsernames-428, sign_in/set_sign_in gate/oauth modes, clear_api_key, people/analytics filtering, and set_user/set_access validation.",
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
            makeAdminCaller({ usernamesRule: "email", anyone: "write", providersOn: ["google"] })
          )) as {
            settings: { key: string; inEffect?: string; note?: string; locked: boolean }[];
            apiKeys: { unreadable?: string; updatedVia?: string }[];
            documentLlmApiUsage: { note: string };
            keysNote: string;
            about?: unknown;
          };
          const noPlat = (await settingsOp.run({}, makeAdminCaller({ withPlatform: false }))) as { about?: unknown };
          const unameEntry = full.settings.find((s) => s.key === "usernames");
          const ok =
            chBefore.total === 1 &&
            chBefore.changes[0]?.via === "mcp" &&
            unameEntry?.inEffect === "choose" &&
            (unameEntry?.note ?? "").includes("Not in effect now") &&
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
          const askReset = setOp.asks?.({ key: "anyone_access", reset: true, proceed: true }) ?? "";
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
          // Reset anyone_access turns off public_sharing when reset to "none" and unlocked
          let pubToggled: boolean | null = null;
          await setOp.run(
            { key: "anyone_access", reset: true },
            makeAdminCaller({ anyone: "edit", publicSharing: true, onSetPublic: (v) => (pubToggled = v) })
          );
          // Reset public_sharing when default is true & anyone is "none" calls setPublicSharing(true)
          let pubResetOn: boolean | null = null;
          await setOp.run(
            { key: "public_sharing", reset: true },
            makeAdminCaller({ anyone: "none", publicSharing: false, onSetPublic: (v) => (pubResetOn = v) })
          );
          // usernames rule validation: email rule refused when anyone != none (400), and missing platform -> 404
          const ruleBlocked = await expectErr(
            () => setOp.run({ key: "usernames", value: "email" }, makeAdminCaller({ anyone: "write", providersOn: ["google"] })),
            400,
            "Nothing changed"
          );
          const ruleNoPlat = await expectErr(
            () => setOp.run({ key: "usernames", value: "email" }, makeAdminCaller({ withPlatform: false })),
            404
          );
          // keepsUsernames: changing anyone_access from none -> write while usernames="email" applies returns 428, and succeeds with proceed:true!
          const ends428 = await expectErr(
            () =>
              setOp.run(
                { key: "anyone_access", value: "write" },
                makeAdminCaller({ usernamesRule: "email", anyone: "none", providersOn: ["google"] })
              ),
            428
          );
          let fellBackToChoose = false;
          await setOp.run(
            { key: "anyone_access", value: "write", proceed: true },
            makeAdminCaller({
              usernamesRule: "email",
              anyone: "none",
              providersOn: ["google"],
              onSet: (k, v) => {
                if (k === "usernames" && v === "choose") fellBackToChoose = true;
              },
            })
          );
          const checks = {
            askReset: askReset.includes("back to its default") && askReset.includes("usernames rule"),
            askSet: askSet.includes("Set the server's setting"),
            missingVal,
            coerced: coerced === 48,
            badJsonThrew,
            quotedStrThrew,
            pubToggled: pubToggled === false,
            pubResetOn: pubResetOn === true,
            ruleBlocked,
            ruleNoPlat,
            ends428,
            fellBackToChoose,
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
          users: { login?: string; waiting?: boolean }[];
          rules: { who: string; addedVia?: string }[];
        };
        const anSummary = (await findOp(ADMIN_OPERATIONS, "analytics").run({ days: 7 }, makeAdminCaller())) as { note: string };
        const anActive = (await findOp(ADMIN_OPERATIONS, "analytics").run(
          { list: "active", offset: 0, limit: 5 },
          makeAdminCaller()
        )) as Record<string, unknown>;
        const userOp = findOp(ADMIN_OPERATIONS, "set_user");
        const uAskAdd = userOp.asks?.({ action: "add", handle: "x@example.com", role: "edit" }) ?? "";
        const uAskRem = userOp.asks?.({ action: "remove", login: "bob" }) ?? "";
        const uAskRole = userOp.asks?.({ action: "role", person: 1, role: "admin" }) ?? "";
        const uAdd = (await userOp.run(
          { action: "add", provider: "google", handle: "x@example.com", role: "write" },
          makeAdminCaller()
        )) as {
          person?: { waiting: boolean };
        };
        const uRolePerson = (await userOp.run({ action: "role", person: 1, role: "read" }, makeAdminCaller())) as { person: number };
        const uRoleLogin = (await userOp.run({ action: "role", login: "bob", role: "admin" }, makeAdminCaller())) as { role?: string };
        const uRemPerson = (await userOp.run({ action: "remove", person: 1 }, makeAdminCaller())) as { removed: { person: number } };
        const uRemLogin = (await userOp.run({ action: "remove", login: "  Bob  " }, makeAdminCaller())) as { removed: string };
        const uMissingArg = await expectErr(() => userOp.run({ action: "add", provider: "google" }, makeAdminCaller()), 400);
        const uBadAct = await expectErr(() => userOp.run({ action: "nope" }, makeAdminCaller()), 400);

        const accOp = findOp(ADMIN_OPERATIONS, "set_access");
        const aAskPub = accOp.asks?.({ action: "public", on: true }) ?? "";
        const aAskAny = accOp.asks?.({ action: "anyone", level: "none" }) ?? "";
        const aAskAdd = accOp.asks?.({ action: "add", kind: "workspace", value: "example.com", access: "edit" }) ?? "";
        const aAskRem = accOp.asks?.({ action: "remove", id: 7 }) ?? "";
        const aAskChg = accOp.asks?.({ action: "change", id: 7, access: "view" }) ?? "";
        const aAdd = (await accOp.run({ action: "add", kind: "workspace", value: "acme.example", access: "write" }, makeAdminCaller())) as {
          id: number;
        };
        const aChg = (await accOp.run({ action: "change", id: 7, access: "read" }, makeAdminCaller())) as { from: string | null };
        const aRem = (await accOp.run({ action: "remove", id: 7 }, makeAdminCaller())) as { removed: { id: number } };
        const aAny = (await accOp.run({ action: "anyone", level: "read" }, makeAdminCaller())) as { before: string };
        const aPub = (await accOp.run({ action: "public", on: true }, makeAdminCaller())) as { before: boolean };
        const aBadPub = await expectErr(() => accOp.run({ action: "public", on: "yes" }, makeAdminCaller()), 400);
        const aBadAct = await expectErr(() => accOp.run({ action: "nope" }, makeAdminCaller()), 400);

        const ok =
          peopleRes.users.length === 3 &&
          !peopleRes.users.some((u) => u.login === "implicit") &&
          peopleRes.rules[0]?.addedVia === "web" &&
          anSummary.note.includes("UTC") &&
          anActive != null &&
          uAskAdd.includes("Add the user") &&
          uAskRem.includes("Remove the user") &&
          uAskRole.includes("Change the role") &&
          uAdd.person?.waiting === true &&
          uRolePerson.person === 1 &&
          uRoleLogin.role === "admin" &&
          uRemPerson.removed.person === 1 &&
          uRemLogin.removed === "bob" &&
          uMissingArg &&
          uBadAct &&
          aAskPub.includes("on") &&
          aAskAny.includes("public sharing goes off too") &&
          aAskAdd.includes("Add the access rule") &&
          aAskRem.includes("Remove the access rule") &&
          aAskChg.includes("Change the access rule") &&
          aAdd.id === 8 &&
          aChg.from !== null &&
          aRem.removed.id === 7 &&
          aAny.before === "none" &&
          aPub.before === false &&
          aBadPub &&
          aBadAct;
        observe("result", { ok });
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("API-ADMIN-DEEP-01", "result", res, exp, "ADMIN_OPERATIONS check failed") ?? pass;
  },
  determinism: true,
});
