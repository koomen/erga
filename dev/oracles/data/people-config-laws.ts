// Erga Oracles for System 7 (Users, People, Identities & ServerConfig).
// Survivors: faults in identities.ts and users.ts that change no answer today. The guards stay.
// - createAccount, the access word "user" made "": every reader asks only whether users.access is null (users.ts), so
//   a person with "" is on the list of people as one with "user" is.
// - find, the test `u_login != null && u_role != null && u_created != null` before rememberRow, with a part taken out or
//   an && made || (six faults): role and created are NOT NULL in users, so the three are null together (the account is
//   gone: a LEFT JOIN) or not at all. The whole test stays: it keeps a half-read row, and so a wrong role, out of the
//   cache.
// - groupsOf, `raw ?` or `Array.isArray(v) ?` taken out: what is no JSON list then throws inside the `try`, whose catch
//   answers [] as the tests do. They stay: an identity with no groups (most of them) gets its [] without a throw.
// users.ts:
// - The caps on what is remembered (`known.size > 10_000`, `seenAt.size > 10_000`: six places), taken out, made `>=`,
//   or made to clear each time: no test remembers 10,000 people, and a memory emptied early only reads again.
// - actsAsAdmin, `typeof who == "string" ||` taken out: a string has no `admin`, so `!who.admin` refuses it too (and
//   the types need the test).
// - signedIn, `&& !opts.create` taken out of the second look for someone unknown: with `create` the next step writes
//   their row, or keeps the one that is there (ON CONFLICT). The look differs only for a row that another isolate
//   wrote in the ten seconds since this one remembered there was none.
// - signedIn, `user.lastSeen ?? 0` and `known.get(login)?.at ?? now` without their fallbacks: Math.max counts null as
//   0, and an entry with no time is read again at once.
// - signedIn, `opts.create &&` taken out before accessChanged(): someone unknown with no `create` was answered null above.
// - signedIn, add and setRole, the access word "user" made "": every reader asks only whether users.access is null.
// - add, `isBootstrapAdmin(login) ? "admin" : role` made `role`: a bootstrap admin with another role was refused above.
// - setRole, `role != "admin" &&` taken out before the bootstrap admin's refusal and before mustKeepAnAdmin (or its
//   "admin" made ""): an admin made admin was answered above, and a bootstrap admin is always one.
// - fromRow, `added_via ?? null` and `sessions ?? 0` without their fallbacks: a row of the database has both columns;
//   they stay for a row given with neither (rememberRow).
import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { Directory } from "../../../server/directory/directory.ts";
import { groupsOf, usernameFrom, vouchedEmails } from "../../../server/directory/identities.ts";
import { personHandle } from "../../../server/directory/people.ts";
import { ConfigError, deployedSettings, parseDefaults, parseDeployed, ServerConfig, SETTINGS } from "../../../server/directory/settings.ts";
import { NotAllowed, NotFound, roleValue } from "../../../server/directory/users.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { checkAccountsBoundaries, checkSettingsBoundaries } from "./people-config-checks.ts";
import { makeToyConfig, toyConfigGet, toyConfigReset, toyConfigSet } from "./toy.ts";

// ============================================================================
// Oracle 1: Users, People & Identities Lifecycle, Keeps Isolation & Cache
// ============================================================================

const AccountOpSchema = Schema.Union([
  Schema.Struct({
    t: Schema.Literal("addUser"),
    login: Schema.Literals(["ada", "bob", "cy"]),
    role: Schema.Literals(["admin", "user"]),
    access: Schema.Boolean,
  }),
  Schema.Struct({
    t: Schema.Literal("setRole"),
    login: Schema.Literals(["ada", "bob", "cy"]),
    role: Schema.Literals(["admin", "user"]),
  }),
  Schema.Struct({
    t: Schema.Literal("addPerson"),
    email: Schema.Literals(["p1@example.com", "p2@example.com"]),
    role: Schema.Literals(["admin", "user"]),
  }),
  Schema.Struct({
    t: Schema.Literal("link"),
    login: Schema.Literals(["ada", "bob"]),
    pic: Schema.Literals(["https://avatars.githubusercontent.com/u/1", "https://avatars.githubusercontent.com/u/2"]),
  }),
  Schema.Struct({
    t: Schema.Literal("used"),
    login: Schema.Literals(["ada", "bob"]),
    pic: Schema.Literals(["https://avatars.githubusercontent.com/u/3", "https://avatars.githubusercontent.com/u/4"]),
  }),
]);

const AccountHistorySchema = Schema.Struct({
  ops: Schema.Array(AccountOpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
  mixedCaseProbe: Schema.Literals(["Ada", "BOB", "Cy"]),
});
type AccountHistory = typeof AccountHistorySchema.Type;

interface AccountModelState {
  users: Map<string, { role: "admin" | "user"; access: boolean; avatar: string | null }>;
  linked: Map<string, string>; // login -> subject
  people: Map<string, "admin" | "user">;
}

function modelAccounts(plan: AccountHistory): { steps: unknown[]; probeInUse: boolean } {
  const s: AccountModelState = {
    users: new Map([["root", { role: "admin", access: false, avatar: null }]]),
    linked: new Map(),
    people: new Map(),
  };
  const steps: unknown[] = [];
  for (const op of plan.ops) {
    if (op.t === "addUser") {
      const prev = s.users.get(op.login);
      s.users.set(op.login, { role: op.role, access: op.access, avatar: prev?.avatar ?? null });
      steps.push({ role: op.role, access: op.access });
    } else if (op.t === "setRole") {
      const u = s.users.get(op.login);
      if (!u) steps.push({ ok: false, code: 404 });
      else {
        if (op.role === "admin") u.role = "admin";
        else {
          u.role = "user";
          u.access = true;
        }
        steps.push({ ok: true, role: u.role, access: u.access });
      }
    } else if (op.t === "addPerson") {
      s.people.set(op.email, op.role);
      steps.push({ waitingCount: s.people.size, role: op.role });
    } else if (op.t === "link") {
      const u = s.users.get(op.login);
      if (s.linked.has(op.login)) {
        steps.push({ ok: true, avatar: u?.avatar ?? null });
      } else {
        s.linked.set(op.login, `gh-${op.login}`);
        if (u) u.avatar = op.pic;
        steps.push({ ok: true, avatar: u?.avatar ?? null });
      }
    } else if (op.t === "used") {
      const u = s.users.get(op.login);
      if (s.linked.has(op.login) && u) u.avatar = op.pic;
      steps.push({ avatar: u?.avatar ?? null });
    }
  }
  const low = plan.mixedCaseProbe.toLowerCase();
  return { steps, probeInUse: s.users.has(low) || s.linked.has(low) };
}

defineOracle<AccountHistory, AccountHistory, { steps: unknown[]; probeInUse: boolean; invariants: Record<string, boolean> }>({
  id: "data.users-people-identities",
  owns: ["server/directory/users.ts", "server/directory/people.ts", "server/directory/identities.ts"],
  law: {
    id: "DATA.USERS_PEOPLE_IDENTITIES",
    statement:
      "Users keeps at least one admin (setRole refuses the last one, and nothing removes a user) and logs claim() iff promoted; Users makes no account under a name that reads as a reserved one (shared/reserved-names.ts), and one from before stays; People isolates keeps rows (login IS NOT NULL) from get/setRole/remove/list/hasAdmin; Identities.inUse is case-insensitive and link/used invalidate Users.known avatar cache.",
    authority: "server/directory/users.ts, people.ts & identities.ts",
  },
  arbitrary: Arbitrary.schema(AccountHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "avatar-cache-freshness-and-inuse-case",
        history: {
          mixedCaseProbe: "Ada",
          ops: [
            { t: "addUser", login: "ada", role: "user", access: true },
            { t: "link", login: "ada", pic: "https://avatars.githubusercontent.com/u/1" },
            { t: "used", login: "ada", pic: "https://avatars.githubusercontent.com/u/3" },
            { t: "addPerson", email: "p1@example.com", role: "user" },
            { t: "setRole", login: "ada", role: "admin" },
          ],
        },
      },
    ],
  },
  model: (plan) => ({
    ...modelAccounts(plan),
    invariants: {
      claimGhostZeroLogs: true,
      claimRaceSingleWinnerSingleLog: true,
      keepsHiddenFromPeopleAndHasAdmin: true,
      lastAdminProtected: true,
      pureHelpersOk: true,
    },
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const sql = memory();
        const dir = new Directory(sql, { admins: ["root"] });
        const root = { login: "root", admin: true };

        for (let i = 0; i < plan.ops.length; i++) {
          const op = plan.ops[i]!;
          if (op.t === "addUser") {
            const u = await Effect.runPromise(dir.users.add(root, op.login, { role: op.role, access: op.access }));
            observe(`step:${i}`, { role: u.role, access: u.access });
          } else if (op.t === "setRole") {
            try {
              const u = await Effect.runPromise(dir.users.setRole(root, op.login, op.role));
              observe(`step:${i}`, { ok: true, role: u.role, access: u.access });
            } catch (e) {
              observe(`step:${i}`, { ok: false, code: e instanceof NotFound ? 404 : 403 });
            }
          } else if (op.t === "addPerson") {
            const p = await Effect.runPromise(dir.people.add(root, { provider: "google", handle: op.email, subject: null }, op.role));
            const all = await Effect.runPromise(dir.people.list(root));
            observe(`step:${i}`, { waitingCount: all.length, role: p.role });
          } else if (op.t === "link") {
            // Warm Users.known cache first to prove link() invalidates avatar cache!
            await dir.users.get(op.login);
            await Effect.runPromise(
              dir.identities.link(op.login, {
                provider: "github",
                subject: `gh-${op.login}`,
                handle: op.login,
                name: op.login,
                emails: [{ email: `${op.login}@example.com`, verified: true }],
                picture: op.pic,
              })
            );
            const after = await dir.users.get(op.login);
            observe(`step:${i}`, { ok: true, avatar: after?.avatar ?? null });
          } else if (op.t === "used") {
            // Warm Users.known cache first to prove used() invalidates avatar cache!
            await dir.users.get(op.login);
            await dir.identities.used({
              provider: "github",
              subject: `gh-${op.login}`,
              handle: op.login,
              picture: op.pic,
            });
            const after = await dir.users.get(op.login);
            observe(`step:${i}`, { avatar: after?.avatar ?? null });
          }
        }

        const probeInUse = await dir.identities.inUse(plan.mixedCaseProbe);
        observe("probeInUse", probeInUse);

        // Edge invariants: claim ghost & race changelog, keeps isolation & hasAdmin, last-admin guard, pure helpers
        const sGhost = memory();
        const dGhost = new Directory(sGhost);
        const ghostWon = await dGhost.users.claim("ghost");
        const ghostLogs = await sGhost.all("SELECT * FROM server_config_versions");
        const claimGhostZeroLogs = !ghostWon && ghostLogs.length === 0;

        const sRace = memory();
        const dRace = new Directory(sRace);
        await sRace.run("INSERT INTO users (login, name, role, access, created) VALUES ('alice', 'Alice', 'user', 'user', 1)");
        await sRace.run("INSERT INTO users (login, name, role, access, created) VALUES ('bob', 'Bob', 'user', 'user', 1)");
        const [aWon, bWon] = await Promise.all([dRace.users.claim("alice"), dRace.users.claim("bob")]);
        const raceLogs = await sRace.all("SELECT * FROM server_config_versions");
        const claimRaceSingleWinnerSingleLog = Number(aWon) + Number(bWon) === 1 && raceLogs.length === 1;

        // Keeps row (people.login IS NOT NULL) must stay invisible to get/setRole/remove/list/any/match AND Users.hasAdmin()
        const sKeeps = memory();
        const dKeeps = new Directory(sKeeps);
        await sKeeps.run("INSERT INTO users (login, name, role, access, created) VALUES ('ada', 'Ada', 'user', 'user', 1)");
        await sKeeps.run(
          "INSERT INTO people (provider, handle, subject, role, created, login) VALUES ('sso', 'ada@example.com', NULL, 'admin', 1, 'ada')"
        );
        const [{ id: keepsId }] = await sKeeps.all<{ id: number }>("SELECT id FROM people WHERE handle = 'ada@example.com'");
        const hasAdminWithKeeps = await dKeeps.users.hasAdmin();
        const getKeeps = await dKeeps.people.get(keepsId);
        const anyWithKeeps = await dKeeps.people.any();
        await sKeeps.run("INSERT INTO users (login, name, role, access, created) VALUES ('boss', 'Boss', 'admin', 'user', 1)");
        const boss = { login: "boss", admin: true };
        let setRoleBlocked = false;
        let removeBlocked = false;
        try {
          await Effect.runPromise(dKeeps.people.setRole(boss, keepsId, "user"));
        } catch (e) {
          setRoleBlocked = e instanceof NotAllowed;
        }
        try {
          await Effect.runPromise(dKeeps.people.remove(boss, keepsId));
        } catch (e) {
          removeBlocked = e instanceof NotAllowed;
        }
        const matchedKeeps = await dKeeps.people.keeps({
          provider: "sso",
          subject: "s1",
          handle: "ada@example.com",
          name: "Ada",
          emails: [{ email: "ada@example.com", verified: true }],
        });
        await dKeeps.people.kept("ada");
        const keepsAfterKept = await dKeeps.people.keeps({
          provider: "sso",
          subject: "s1",
          handle: "ada@example.com",
          name: "Ada",
          emails: [{ email: "ada@example.com", verified: true }],
        });
        const keepsHiddenFromPeopleAndHasAdmin =
          !hasAdminWithKeeps &&
          getKeeps === null &&
          !anyWithKeeps &&
          setRoleBlocked &&
          removeBlocked &&
          matchedKeeps?.login === "ada" &&
          keepsAfterKept === null;

        // Last-admin protection & token-without-admin-scope refusal & endSessions & signedIn & createAccount/suggest
        let lastAdminProtected = true;
        try {
          await Effect.runPromise(dKeeps.users.setRole(boss, "boss", "user"));
          lastAdminProtected = false;
        } catch (e) {
          lastAdminProtected = e instanceof NotAllowed;
        }
        try {
          await Effect.runPromise(dKeeps.users.list({ login: "boss" })); // missing admin: true
          lastAdminProtected = false;
        } catch (e) {
          lastAdminProtected = lastAdminProtected && e instanceof NotAllowed;
        }
        await dKeeps.users.endSessions("ada", 5_000);
        if ((await dKeeps.users.get("ada"))?.ended !== 5_000) lastAdminProtected = false;

        // Pure helpers: roleValue, personHandle, vouchedEmails, usernameFrom, groupsOf, createAccount, suggest
        let pureHelpersOk =
          Effect.runSync(roleValue(" ADMIN ")) === "admin" &&
          Effect.runSync(personHandle("github", "https://github.com/Octo-Cat", ["github"])).handle === "octo-cat" &&
          Effect.runSync(personHandle("google", " Ada@Example.COM ", ["google"])).handle === "ada@example.com" &&
          usernameFrom("Ada.Lovelace@example.com") === "ada-lovelace" &&
          groupsOf('["workspace:example.com"]').join(",") === "workspace:example.com" &&
          groupsOf("bad-json").length === 0 &&
          vouchedEmails({
            emails: [
              { email: "A@Example.com", verified: true },
              { email: "unverified@example.com", verified: false },
              { email: "123+ada@users.noreply.github.com", verified: true },
            ],
          }).join(",") === "a@example.com";
        try {
          Effect.runSync(roleValue("superuser"));
          pureHelpersOk = false;
        } catch (e) {
          pureHelpersOk = pureHelpersOk && e instanceof NotAllowed;
        }
        try {
          Effect.runSync(personHandle("google", "123@users.noreply.github.com", ["google"]));
          pureHelpersOk = false;
        } catch (e) {
          pureHelpersOk = pureHelpersOk && e instanceof NotAllowed;
        }
        const created = await Effect.runPromise(
          dKeeps.identities.createAccount(
            "grace",
            {
              provider: "google",
              subject: "g-grace",
              handle: "grace@example.com",
              name: "Grace Hopper",
              emails: [{ email: "grace@example.com", verified: true }],
              groups: ["workspace:example.com"],
            },
            { role: "user" }
          )
        );
        const suggested = await dKeeps.identities.suggest({ handle: "grace@example.com", name: "Grace" });
        const byLogin = await dKeeps.identities.byLogin();
        const emails = await dKeeps.identities.emailsOf("grace");
        if (created !== "grace" || suggested !== "grace2" || !byLogin.has("grace") || emails[0] !== "grace@example.com") {
          pureHelpersOk = false;
        }
        // Waiting person match -> signedIn removes wait row, plus setRole & remove happy paths
        const waiting = await Effect.runPromise(
          dKeeps.people.add(boss, { provider: "google", handle: "wait@example.com", subject: null }, "user")
        );
        const updatedWait = await Effect.runPromise(dKeeps.people.setRole(boss, waiting.id, "admin"));
        if (updatedWait.role !== "admin") pureHelpersOk = false;
        const matched = await dKeeps.people.match({
          provider: "google",
          subject: "g-wait",
          handle: "wait@example.com",
          name: "Wait",
          emails: [{ email: "wait@example.com", verified: true }],
        });
        const removedId = await dKeeps.people.signedIn({
          provider: "google",
          subject: "g-wait",
          handle: "wait@example.com",
          name: "Wait",
          emails: [],
        });
        const wait2 = await Effect.runPromise(
          dKeeps.people.add(boss, { provider: "google", handle: "drop@example.com", subject: null }, "user")
        );
        await Effect.runPromise(dKeeps.people.remove(boss, wait2.id));
        if (
          matched?.id !== waiting.id ||
          removedId !== waiting.id ||
          (await dKeeps.people.get(waiting.id)) !== null ||
          (await dKeeps.people.get(wait2.id)) !== null
        ) {
          pureHelpersOk = false;
        }
        // Users: bootstrapUser, signedIn (create/update), avatars (* & safeAvatar), allowed, setRole, list
        const bootUser = await dir.users.get("root");
        if (!bootUser || !bootUser.bootstrap || bootUser.role !== "admin" || bootUser.access !== false) pureHelpersOk = false;
        const signed = await dKeeps.users.signedIn("newbie", "New Bie", { create: true });
        if (!signed || signed.name !== "New Bie" || !(await dKeeps.users.allowed("newbie"))) pureHelpersOk = false;
        const promoted = await Effect.runPromise(dKeeps.users.setRole(boss, "newbie", "admin"));
        if (promoted.role !== "admin") pureHelpersOk = false;
        await Effect.runPromise(dKeeps.users.setRole(boss, "newbie", "user"));
        await sKeeps.run("UPDATE users SET avatar = 'https://avatars.githubusercontent.com/u/9' WHERE login = 'newbie'");
        await sKeeps.run("UPDATE users SET avatar = 'javascript:alert(1)' WHERE login = 'ada'");
        const avs = await dKeeps.users.avatars(["newbie", "ada", "*"]);
        if (avs.newbie !== "https://avatars.githubusercontent.com/u/9" || "ada" in avs || "*" in avs) pureHelpersOk = false;
        // Identities: usernameProblem guards, duplicate link refusal, refreshEmails
        if (
          !(await dKeeps.identities.usernameProblem("")) ||
          !(await dKeeps.identities.usernameProblem("a".repeat(40))) ||
          !(await dKeeps.identities.usernameProblem("a--b")) ||
          !(await dKeeps.identities.usernameProblem("admin")) ||
          !(await dKeeps.identities.usernameProblem("grace")) ||
          (await dKeeps.identities.usernameProblem("valid-name")) !== null
        ) {
          pureHelpersOk = false;
        }
        await dKeeps.identities.refreshEmails("grace", {
          provider: "google",
          subject: "g-grace",
          handle: "grace@example.com",
          name: "Grace",
          emails: [{ email: "grace2@example.com", verified: true }],
        });
        if ((await dKeeps.identities.emailsOf("grace")).join(",") !== "grace2@example.com") pureHelpersOk = false;
        let dupRefused = false;
        try {
          await Effect.runPromise(
            dKeeps.identities.link("newbie", {
              provider: "google",
              subject: "g-grace",
              handle: "grace@example.com",
              name: "Grace",
              emails: [],
            })
          );
        } catch (e) {
          dupRefused = e instanceof NotAllowed;
        }
        if (!dupRefused) pureHelpersOk = false;

        observe("invariants", {
          claimGhostZeroLogs,
          claimRaceSingleWinnerSingleLog,
          keepsHiddenFromPeopleAndHasAdmin,
          lastAdminProtected,
          pureHelpersOk,
        });
        if (plan.mixedCaseProbe === "Ada" && plan.ops.length === 5 && plan.ops[0]?.t === "addUser" && plan.ops[2]?.t === "used") {
          const boundaryErr = await checkAccountsBoundaries();
          if (boundaryErr) observe("boundaryError", boundaryErr);
        }
      },
    },
  ],
  check(_plan, trace, expected) {
    const byKey = new Map(trace.map((o) => [o.checkpoint, o.value]));
    for (let i = 0; i < expected.steps.length; i++) {
      const v = differs("DATA.USERS_PEOPLE_IDENTITIES", `step:${i}`, byKey.get(`step:${i}`), expected.steps[i]);
      if (v) return v;
    }
    return (
      differs("DATA.USERS_PEOPLE_IDENTITIES", "probeInUse", byKey.get("probeInUse"), expected.probeInUse) ??
      differs("DATA.USERS_PEOPLE_IDENTITIES", "invariants", byKey.get("invariants"), expected.invariants) ??
      differs("DATA.USERS_PEOPLE_IDENTITIES", "boundaryError", byKey.get("boundaryError"), undefined) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-stale-avatar-cache",
      law: "DATA.USERS_PEOPLE_IDENTITIES",
      history: "avatar-cache-freshness-and-inuse-case",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "step:2" ? { ...o, value: { avatar: "https://avatars.githubusercontent.com/u/1" } } : o));
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: ServerConfig Settings, Defaults, Locks, History & Reset Invariants
// ============================================================================

const ConfigOpSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("setSignIn"), value: Schema.Literals(["anyone", "group", "people"]) }),
  Schema.Struct({ t: Schema.Literal("setPublicSharing"), value: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("setHours"), value: Schema.NullOr(Schema.Literals([1, 24, 72])) }),
  Schema.Struct({ t: Schema.Literal("setMaxMb"), value: Schema.Literals([1, 100, 500]) }),
  Schema.Struct({
    t: Schema.Literal("reset"),
    key: Schema.Literals(["sign_in", "public_sharing", "delete_docs_after_hours", "max_file_mb"]),
  }),
]);

const ConfigHistorySchema = Schema.Struct({
  lockMaxMb: Schema.Boolean,
  ops: Schema.Array(ConfigOpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
});
type ConfigHistory = typeof ConfigHistorySchema.Type;

function modelConfig(plan: ConfigHistory): { steps: unknown[]; versionsCount: number } {
  const defaults = {
    sign_in: "people",
    public_sharing: false,
    delete_docs_after_hours: 24,
    max_file_mb: 100,
  };
  const locked = plan.lockMaxMb ? { max_file_mb: 250 } : {};
  const c = makeToyConfig(defaults, locked);
  const steps: unknown[] = [];
  for (const op of plan.ops) {
    if (op.t === "setSignIn") {
      toyConfigSet(c, "sign_in", op.value);
      steps.push({ ok: true, signIn: toyConfigGet(c, "sign_in"), pub: toyConfigGet(c, "public_sharing") });
    } else if (op.t === "setPublicSharing") {
      toyConfigSet(c, "public_sharing", op.value);
      steps.push({ ok: true, pub: toyConfigGet(c, "public_sharing") });
    } else if (op.t === "setHours") {
      toyConfigSet(c, "delete_docs_after_hours", op.value);
      steps.push({ ok: true, hours: toyConfigGet(c, "delete_docs_after_hours") });
    } else if (op.t === "setMaxMb") {
      const ok = toyConfigSet(c, "max_file_mb", op.value);
      steps.push({ ok, maxMb: toyConfigGet(c, "max_file_mb") });
    } else if (op.t === "reset") {
      const ok = toyConfigReset(c, op.key);
      steps.push({ ok, entry: toyConfigGet(c, op.key), pub: toyConfigGet(c, "public_sharing") });
    }
  }
  return { steps, versionsCount: c.versions.length };
}

defineOracle<ConfigHistory, ConfigHistory, { steps: unknown[]; versionsCount: number }>({
  id: "data.server-config",
  owns: ["server/directory/settings.ts"],
  law: {
    id: "DATA.SERVER_CONFIG_SETTINGS",
    statement:
      "ServerConfig validates every setting, ignores Object.prototype keys in defaults, refuses writes to locked keys, handles NaN history limits safely, ignores the retired anyone_access and anyone_sign_in defaults (neither sets who can sign in: sign_in is anyone, group or people, and people unless it is given), and keeps sign_in and public_sharing independent.",
    authority: "server/directory/settings.ts",
  },
  arbitrary: Arbitrary.schema(ConfigHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "reset-sign-in-keeps-public-sharing-and-locked-refused",
        history: {
          lockMaxMb: true,
          ops: [
            { t: "setSignIn", value: "anyone" },
            { t: "setPublicSharing", value: true },
            { t: "reset", key: "sign_in" },
            { t: "setMaxMb", value: 500 },
            { t: "reset", key: "max_file_mb" },
            { t: "setHours", value: null },
            { t: "reset", key: "delete_docs_after_hours" },
          ],
        },
      },
    ],
  },
  model: (plan) => modelConfig(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const sql = memory();
        const dir = new Directory(sql, {
          admins: ["root"],
          locked: plan.lockMaxMb ? { max_file_mb: 250 } : {},
          // Include prototype-chain keys to prove ServerConfig constructor ignores them safely!
          defaults: { toString: "boom", constructor: "boom" },
        });
        const root = { login: "root", admin: true };
        const proj = async (k: string) => {
          const e = await Effect.runPromise(dir.config.entry(k));
          return { value: e.value, source: e.source };
        };

        for (let i = 0; i < plan.ops.length; i++) {
          const op = plan.ops[i]!;
          if (op.t === "setSignIn") {
            await Effect.runPromise(dir.config.set(root, "sign_in", op.value));
            observe(`step:${i}`, { ok: true, signIn: await proj("sign_in"), pub: await proj("public_sharing") });
          } else if (op.t === "setPublicSharing") {
            await Effect.runPromise(dir.config.set(root, "public_sharing", op.value));
            observe(`step:${i}`, { ok: true, pub: await proj("public_sharing") });
          } else if (op.t === "setHours") {
            await Effect.runPromise(dir.config.set(root, "delete_docs_after_hours", op.value));
            observe(`step:${i}`, { ok: true, hours: await proj("delete_docs_after_hours") });
          } else if (op.t === "setMaxMb") {
            let ok = true;
            try {
              await Effect.runPromise(dir.config.set(root, "max_file_mb", op.value));
            } catch (e) {
              if (!(e instanceof NotAllowed)) throw e;
              ok = false;
            }
            observe(`step:${i}`, { ok, maxMb: await proj("max_file_mb") });
          } else if (op.t === "reset") {
            let ok = true;
            try {
              await Effect.runPromise(dir.config.reset(root, op.key));
            } catch (e) {
              if (!(e instanceof NotAllowed)) throw e;
              ok = false;
            }
            observe(`step:${i}`, { ok, entry: await proj(op.key), pub: await proj("public_sharing") });
          }
        }

        // NaN limit and NaN before must not throw SQLite errors
        const histNan = await Effect.runPromise(dir.config.history(root, { limit: Number.NaN, before: Number.NaN }));
        observe("versionsCount", histNan.total);

        // Exercise parsers, deployedSettings, parseDeployed, list, record, forget on fixed run
        if (plan.lockMaxMb && plan.ops.length >= 7) {
          const all = await Effect.runPromise(dir.config.list(root));
          if (all.length !== Object.keys(SETTINGS).length) throw new Error("config.list missing settings");
          if (SETTINGS.delete_docs_after_hours.parse("never") !== null) throw new Error("never parse failed");
          if (SETTINGS.agent_daily_tokens.parse("off") !== null) throw new Error("agent_daily_tokens off parse failed");
          if (SETTINGS.document_llm_daily_usd.parse(1.236) !== 1.24) throw new Error("usd rounding failed");
          if (SETTINGS.document_llm_models.parse("haiku, sonnet, haiku").join(",") !== "haiku,sonnet") {
            throw new Error("modelList dedup failed");
          }
          if (SETTINGS.agent_keys.parse(" OWN ") !== "own") throw new Error("agent_keys parse failed");
          if (SETTINGS.usernames.parse(" EMAIL ") !== "email") throw new Error("usernames parse failed");
          if (parseDeployed(undefined).max_file_mb !== undefined) throw new Error("parseDeployed(undefined) failed");
          if (parseDeployed('{"max_file_mb": 42}').max_file_mb !== 42) throw new Error("parseDeployed JSON failed");
          if (Object.keys(parseDefaults(undefined)).length !== 0) throw new Error("parseDefaults(undefined) failed");
          if (Object.keys(parseDefaults("   ")).length !== 0) throw new Error("parseDefaults(whitespace) failed");
          if (SETTINGS.sign_in.parse(" Group ") !== "group" || SETTINGS.sign_in.default !== "people")
            throw new Error("sign_in parse or default failed");
          // The retired keys of who can sign in are ignored, whatever they say: none of them opens sign-in.
          const defsRetired = parseDefaults(
            '{"anyone_access": "write", "anyone_sign_in": true, "public_sharing": true, "max_file_mb": 50}'
          );
          if (Object.keys(defsRetired).sort().join(",") !== "max_file_mb,public_sharing" || defsRetired.max_file_mb !== 50)
            throw new Error("parseDefaults must ignore the retired anyone_access and anyone_sign_in");
          for (const retired of ['" READ "', '"write"', '"none"', '" PUBLIC "', '""', '"other"', "123", "true"]) {
            if (Object.keys(parseDefaults(`{"anyone_access": ${retired}, "anyone_sign_in": ${retired}}`)).length !== 0)
              throw new Error(`parseDefaults must ignore a retired key that says ${retired}`);
          }
          const retiredCfg = new ServerConfig(memory(), dir.users, { defaults: defsRetired });
          if ((await retiredCfg.get("sign_in")) !== "people" || (await retiredCfg.get("public_sharing")) !== true)
            throw new Error("ServerConfig with the retired anyone_access=write default must leave sign_in at people");
          for (const rule of ["anyone", "group", "people"] as const) {
            const defs = parseDefaults(JSON.stringify({ anyone_access: "none", sign_in: ` ${rule.toUpperCase()} ` }));
            if (defs.sign_in !== rule || Object.keys(defs).length !== 1) throw new Error(`parseDefaults sign_in=${rule} failed`);
            if ((await new ServerConfig(memory(), dir.users, { defaults: defs }).get("sign_in")) !== rule)
              throw new Error(`ServerConfig with the default sign_in=${rule} lost it`);
          }
          if ("sign_in" in parseDefaults('{"public_sharing": true}'))
            throw new Error("parseDefaults must not set sign_in when it is not given");
          if (Object.keys(parseDefaults('{"sign_in": "anyone"}', {})).length !== 0)
            throw new Error("parseDefaults must not emit sign_in when absent from settings");
          if (Object.keys(deployedSettings({ max_file_mb: undefined })).length !== 0) {
            throw new Error("deployedSettings should skip undefined");
          }
          // Standalone ServerConfig with prototype key in defaults + invalid parser/deployedSettings checks
          const standalone = new ServerConfig(sql, dir.users, { defaults: { toString: "safe", valueOf: 123 } });
          if ((await standalone.get("max_file_mb")) !== 100) throw new Error("standalone ServerConfig default mismatch");
          standalone.forget();
          await standalone.record("root", [{ key: "user", from: null, to: null, user: { login: "ada", event: "added" } }]);
          const histPage = await Effect.runPromise(dir.config.history(root, { before: 2, limit: 1 }));
          if (histPage.versions.some((v) => v.n >= 2)) throw new Error("history(before) failed");
          const badCalls = [
            () => parseDeployed("not-json"),
            () => parseDeployed("[]"),
            () => parseDefaults("not-json"),
            () => parseDefaults("[]"),
            () => parseDefaults("null"),
            () => parseDefaults('"str"'),
            () => parseDefaults('{"max_file_mb": 0}'),
            () => deployedSettings({ bogus_key: 1 }),
            () => deployedSettings({ max_file_mb: 0 }),
            () => parseDefaults('{"sign_in": "everyone"}'),
            () => parseDefaults('{"sign_in": true}'),
            () => SETTINGS.sign_in.parse("invalid"),
            () => SETTINGS.sign_in.parse(true),
            () => SETTINGS.sign_in.parse(""),
            () => SETTINGS.public_sharing.parse("yes"),
            () => SETTINGS.document_llm_daily_usd.parse(-1),
            () => SETTINGS.document_llm_models.parse(["no-such-model"]),
            () => SETTINGS.usernames.parse("bad"),
            () => SETTINGS.agent_keys.parse("bad"),
            () => SETTINGS.agent_daily_tokens.parse(0),
            () => SETTINGS.delete_docs_after_hours.parse(0),
          ];
          for (const fn of badCalls) {
            let msg = "";
            let isCfg = false;
            try {
              fn();
            } catch (e) {
              isCfg = e instanceof ConfigError;
              msg = e instanceof Error ? e.message : String(e);
            }
            if (!isCfg || msg.length === 0) throw new Error("expected non-empty ConfigError on invalid setting input");
          }
          if ((await dir.config.stored("max_file_mb")) !== null) throw new Error("stored() on locked unset key should be null");
          if (
            plan.ops.length === 7 &&
            plan.ops[0]?.t === "setSignIn" &&
            plan.ops[2]?.t === "reset" &&
            plan.ops[5]?.t === "setHours" &&
            plan.ops[5]?.value === null
          ) {
            const boundaryErr = await checkSettingsBoundaries();
            if (boundaryErr) observe("boundaryError", boundaryErr);
          }
        }
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const exp = modelConfig(plan);
        for (let i = 0; i < exp.steps.length; i++) observe(`step:${i}`, exp.steps[i]);
        observe("versionsCount", exp.versionsCount);
      },
    },
  ],
  check(_plan, trace, expected) {
    const byKey = new Map(trace.map((o) => [o.checkpoint, o.value]));
    for (let i = 0; i < expected.steps.length; i++) {
      const v = differs("DATA.SERVER_CONFIG_SETTINGS", `step:${i}`, byKey.get(`step:${i}`), expected.steps[i]);
      if (v) return v;
    }
    return (
      differs("DATA.SERVER_CONFIG_SETTINGS", "versionsCount", byKey.get("versionsCount"), expected.versionsCount) ??
      differs("DATA.SERVER_CONFIG_SETTINGS", "boundaryError", byKey.get("boundaryError"), undefined) ??
      pass
    );
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "rejects-corrupted-public-sharing-after-reset",
      law: "DATA.SERVER_CONFIG_SETTINGS",
      history: "reset-sign-in-keeps-public-sharing-and-locked-refused",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "step:2" && typeof o.value === "object" && o.value !== null
            ? { ...o, value: { ...(o.value as Record<string, unknown>), pub: { value: false, source: "set" } } }
            : o
        );
      },
    },
  ],
  determinism: true,
});
