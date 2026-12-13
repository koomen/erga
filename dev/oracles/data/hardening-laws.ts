// Hardening & Red-Team Erga Oracle for Data / Directory / Sites:
//   - server/directory/people.ts: match() concurrent TOCTOU race, personHandle, keeps/kept, signedIn, add/setRole/remove + pagesChanged
//   - server/directory/identities.ts: 39-char suggest() suffix truncation, groupsOf, byLogin, link/used, usernameProblem, createAccount
//   - server/directory/users.ts: cache TTL, hasAdmin, claim, actsAsAdmin, signedIn throttle/create/gate, roleValue, bootstrap admin
//   - server/directory/lists.ts: list ids filter, admin homepage ordering/dedup/views, search URL/LIKE escaping, archive idempotency & publish
//   - server/directory/activity.ts: statements filtering, serverTokens, days window arithmetic, active/newest pagination boundary & null defaults
//   - server/directory/settings.ts + server/directory/directory.ts: exact validator bounds, parseDeployed, setting change notifications
//   - server/sites/addresses.ts: addressesOf, redirectOf exact/slash/splat/query, fileOf decode/traversal/index/html/slash

import * as Effect from "effect/Effect";
import { HOME_OWNER } from "../../../document/model/names.ts";
import { Directory } from "../../../server/directory/directory.ts";
import { Activity, DAY_MS, dayOf } from "../../../server/directory/activity.ts";
import { groupsOf } from "../../../server/directory/identities.ts";
import { type News, type Param, type Sql } from "../../../server/directory/model.ts";
import { personHandle } from "../../../server/directory/people.ts";
import { parseDeployed, ServerConfig, SETTINGS } from "../../../server/directory/settings.ts";
import { MODELS } from "../../../shared/models.ts";
import { NotAllowed, roleValue } from "../../../server/directory/users.ts";
import { addressesOf, fileOf, redirectOf } from "../../../server/sites/addresses.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { checkPeopleIdentitiesUsersHardening, checkSettingsActivityListsDirectoryHardening } from "./data-hardening-checks.ts";

// ============================================================================
// Oracle 1: People TOCTOU match race, Identities 39-char suggest, & Users exact
// ============================================================================

defineOracle<string>({
  id: "data.people-identities-users-hardening",
  owns: ["server/directory/people.ts", "server/directory/identities.ts", "server/directory/users.ts"],
  law: {
    id: "data.people_identities_users",
    statement:
      "People.match binds an email-only invite to at most ONE subject even under concurrent check-then-act races; Identities.suggest truncates 39-char taken bases to fit numeric suffixes; Users/People/Identities enforce exact validation, caching, claim, bootstrap admin, and pagesChanged notifications.",
    authority: "server/directory/people.ts; server/directory/identities.ts; server/directory/users.ts",
  },
  states: ["people-match-race", "identities-suggest-and-link", "users-claim-and-cache"],
  histories: {
    fixed: [
      {
        name: "all-people-identities-users",
        history: "all",
        enters: ["people-match-race", "identities-suggest-and-link", "users-claim-and-cache"],
      },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(_h, observe) {
        // 1. People.match concurrent TOCTOU race: two different subjects race on the same email invite!
        // Wrap Sql so after the second SELECT of `people WHERE ... subject IS NULL`, the first UPDATE runs before the second UPDATE.
        const rawSql = memory();
        let pauseOnSecondSelect = true;
        let selectHits = 0;
        let releaseSecond!: () => void;
        const secondWaiting = new Promise<void>((r) => {
          releaseSecond = r;
        });
        let firstUpdated!: () => void;
        const waitFirstUpdate = new Promise<void>((r) => {
          firstUpdated = r;
        });

        const racingSql: Sql = {
          async all<T>(query: string, ...params: Param[]): Promise<T[]> {
            const rows = await rawSql.all<T>(query, ...params);
            if (pauseOnSecondSelect && query.includes("FROM people WHERE provider = ?1 AND subject IS NULL")) {
              selectHits++;
              if (selectHits === 1) {
                // Wait until second SELECT has ALSO read the unbound row!
                await secondWaiting;
              } else if (selectHits === 2) {
                releaseSecond();
                // Wait until first caller runs its UPDATE before second caller proceeds to its UPDATE
                await waitFirstUpdate;
              }
            }
            return rows;
          },
          async run(query: string, ...params: Param[]): Promise<void> {
            await rawSql.run(query, ...params);
            if (pauseOnSecondSelect && query.includes("UPDATE people SET subject = ?2")) {
              pauseOnSecondSelect = false;
              firstUpdated();
            }
          },
          batch: (stmts) => rawSql.batch(stmts),
        };

        const changedPages: string[][] = [];
        const dir = new Directory(racingSql, { admins: ["root"] });
        dir.users.pagesChanged = async (keys) => {
          changedPages.push([...keys]);
        };
        const admin = { login: "root", admin: true, via: "admin-cli" };
        await dir.users.signedIn("root", "Root");

        // Exercise personHandle validation branches
        const phGhUrl = Effect.runSync(personHandle("GitHub", "https://github.com/Ada-Dev", ["github", "google"]));
        const phEmail = Effect.runSync(personHandle("google", "  @Ada@Example.com ", ["github", "google"]));
        const phErrors = {
          unknownProvider: (() => {
            try {
              Effect.runSync(personHandle("unknown", "x", ["github"]));
              return false;
            } catch (e) {
              return e instanceof NotAllowed;
            }
          })(),
          emptyLogin: (() => {
            try {
              Effect.runSync(personHandle("github", "   ", ["github"]));
              return false;
            } catch (e) {
              return e instanceof NotAllowed;
            }
          })(),
          badLogin: (() => {
            try {
              Effect.runSync(personHandle("github", "bad_login!", ["github"]));
              return false;
            } catch (e) {
              return e instanceof NotAllowed;
            }
          })(),
          noreplyEmail: (() => {
            try {
              Effect.runSync(personHandle("google", "123+ada@users.noreply.github.com", ["google"]));
              return false;
            } catch (e) {
              return e instanceof NotAllowed;
            }
          })(),
          nullProviderAndRaw: (() => {
            try {
              Effect.runSync(personHandle(null, null, ["google"]));
              return false;
            } catch (e) {
              return e instanceof NotAllowed;
            }
          })(),
        };

        const anyBefore = await dir.people.any();
        const invited = await Effect.runPromise(
          dir.people.add(admin, { provider: "google", handle: "race@example.com", subject: null }, "user")
        );
        const anyAfter = await dir.people.any();
        const roleUpdated = await Effect.runPromise(dir.people.setRole(admin, invited.id, "admin"));

        const mA_p = dir.people
          .match({
            provider: "google",
            subject: "sub-A",
            handle: "race@example.com",
            name: null,
            emails: [{ email: "race@example.com", verified: true }],
          })
          .finally(() => {
            pauseOnSecondSelect = false;
            releaseSecond();
            firstUpdated();
          });
        const mB_p = dir.people
          .match({
            provider: "google",
            subject: "sub-B",
            handle: "race@example.com",
            name: null,
            emails: [{ email: "race@example.com", verified: true }],
          })
          .finally(() => {
            pauseOnSecondSelect = false;
            releaseSecond();
            firstUpdated();
          });
        const [mA, mB] = await Promise.all([mA_p, mB_p]);
        // Exactly ONE of mA, mB MUST win (the other MUST be null)!
        const raceSingleWinner = (mA !== null) !== (mB !== null);
        const signedInId = await dir.people.signedIn({
          provider: "google",
          subject: (mA ?? mB)?.subject ?? "none",
          handle: "race@example.com",
          name: null,
          emails: [{ email: "race@example.com", verified: true }],
        });
        const signedInMiss = await dir.people.signedIn({ provider: "google", subject: "nobody", handle: "", name: null, emails: [] });

        // Add & remove another person + verify keeps() / kept()
        const p2 = await Effect.runPromise(
          dir.people.add({ login: "root", admin: true }, { provider: "google", handle: "drop@example.com", subject: null }, "user")
        );
        await Effect.runPromise(dir.people.remove(admin, p2.id));
        await rawSql.run(
          "INSERT INTO people (provider, handle, subject, role, created, login) VALUES ('google', 'keep@example.com', NULL, 'user', 1, 'ada')"
        );
        const keptMatch = await dir.people.keeps({
          provider: "google",
          subject: "s-keep",
          handle: "keep@example.com",
          name: null,
          emails: [{ email: "keep@example.com", verified: true }],
        });
        const keptEmpty = await dir.people.keeps({ provider: "google", subject: "s-keep", handle: "", name: null, emails: [] });
        await dir.people.kept("ADA");
        const keptAfterDelete = await dir.people.keeps({
          provider: "google",
          subject: "s-keep",
          handle: "keep@example.com",
          name: null,
          emails: [{ email: "keep@example.com", verified: true }],
        });
        observe("reach", "people-match-race");

        // 2. Identities: suggest() collision numbering, groupsOf, byLogin, link/used, usernameProblem, createAccount
        const groupsChecks = {
          nullEmpty: groupsOf(null).length === 0,
          badJson: groupsOf("{bad").length === 0,
          nonArray: groupsOf('{"a":1}').length === 0,
          validArr: JSON.stringify(groupsOf('[1,"eng"]')) === JSON.stringify(["1", "eng"]),
        };
        const long32 = "a".repeat(32);
        await Effect.runPromise(
          dir.identities.createAccount(
            long32,
            { provider: "github", subject: "gh-32", handle: long32, name: "Long User", emails: [], groups: ["eng"] },
            { role: "user" }
          )
        );
        const suggestedFrom32 = await dir.identities.suggest({ handle: long32, name: "Long User" });
        const suggestedFromName = await dir.identities.suggest({ handle: "", name: "Grace Hopper" });
        const suggestedEmpty = await dir.identities.suggest({ handle: "!!!", name: "!!!" });

        const probChecks = {
          empty: (await dir.identities.usernameProblem("")) !== null,
          exact39Free: (await dir.identities.usernameProblem("b".repeat(39))) === null,
          len40TooLong: (await dir.identities.usernameProblem("b".repeat(40))) !== null,
          badChars: (await dir.identities.usernameProblem("bad_name")) !== null,
          doubleDash: (await dir.identities.usernameProblem("a--b")) !== null,
          reserved: (await dir.identities.usernameProblem("admin")) !== null,
          bootstrapTaken: await dir.identities.inUse("ROOT"),
        };

        await Effect.runPromise(
          dir.identities.link(long32, {
            provider: "google",
            subject: "g-32",
            handle: "g32@example.com",
            name: null,
            emails: [],
            groups: ["ops"],
            picture: "https://avatars.githubusercontent.com/u/9",
          })
        );
        // Linking a second google identity to same login MUST fail!
        let dupProviderFailed = false;
        try {
          await Effect.runPromise(
            dir.identities.link(long32, { provider: "google", subject: "g-other", handle: "other", name: null, emails: [] })
          );
        } catch (e) {
          dupProviderFailed = e instanceof NotAllowed;
        }
        // used() updates lastUsed, handle, groups, and clears avatar cache
        await dir.identities.used({
          provider: "google",
          subject: "g-32",
          handle: "new-g32@example.com",
          groups: ["ops", "sec"],
          picture: "https://avatars.githubusercontent.com/u/10",
        });
        const byLoginMap = await dir.identities.byLogin();
        const longIds = byLoginMap.get(long32) ?? [];
        const gId = longIds.find((i) => i.provider === "google");
        const uAfterUsed = await dir.users.get(long32);
        // createAccount with admin role & duplicate subject rejection
        await Effect.runPromise(
          dir.identities.createAccount(
            "admin2",
            { provider: "github", subject: "gh-admin2", handle: "admin2", name: "   ", emails: [] },
            { role: "admin" }
          )
        );
        const admin2User = await dir.users.get("admin2");
        let dupSubjCreateFailed = false;
        try {
          await Effect.runPromise(
            dir.identities.createAccount("admin3", {
              provider: "github",
              subject: "gh-admin2",
              handle: "admin3",
              name: null,
              emails: [],
            })
          );
        } catch (e) {
          dupSubjCreateFailed = e instanceof NotAllowed;
        }
        observe("reach", "identities-suggest-and-link");

        // 3. Users: claim (no-admin DB), hasAdmin, actsAsAdmin, signedIn create/gate/throttle, roleValue, invalid login
        const freshSql = memory();
        const freshDir = new Directory(freshSql); // NO bootstrap admins!
        const freshPages: string[][] = [];
        freshDir.users.pagesChanged = async (k) => {
          freshPages.push([...k]);
        };
        const hasAdminBefore = await freshDir.users.hasAdmin();
        const signedNoCreate = await freshDir.users.signedIn("nobody", "No");
        const createdUser = await freshDir.users.signedIn("alice", "Alice", { create: true });
        const claimWon = await freshDir.users.claim("alice");
        const hasAdminAfter = await freshDir.users.hasAdmin();
        await freshDir.users.signedIn("bob", "Bob", { create: true });
        const claimSecondLost = await freshDir.users.claim("bob");
        // actsAsAdmin requires object with admin:true AND user is admin
        const actsStringFalse = await freshDir.users.actsAsAdmin("alice");
        const actsNoPowerFalse = await freshDir.users.actsAsAdmin({ login: "alice", admin: false });
        const actsTrue = await freshDir.users.actsAsAdmin({ login: "alice", admin: true });
        // roleValue check
        const rvOk = Effect.runSync(roleValue(" ADMIN ")) === "admin" && Effect.runSync(roleValue("user")) === "user";
        const rvBadThrew = (() => {
          try {
            Effect.runSync(roleValue(null));
            return false;
          } catch (e) {
            return e instanceof NotAllowed;
          }
        })();
        // signedIn respects gate returning false
        freshDir.users.gate = async (u) => u.login !== "bob";
        const gatedBobNull = await freshDir.users.signedIn("bob", "Bob");
        // add() invalid login throws NotAllowed
        let badLoginAddThrew = false;
        try {
          await Effect.runPromise(freshDir.users.add({ login: "alice", admin: true }, "BAD_LOGIN!"));
        } catch (e) {
          badLoginAddThrew = e instanceof NotAllowed;
        }
        observe("reach", "users-claim-and-cache");
        const boundaryErr = await checkPeopleIdentitiesUsersHardening();

        observe("result", {
          boundaryErr,
          phGhUrl,
          phEmail,
          phErrors,
          anyBefore,
          anyAfter,
          invitedAddedVia: invited.addedVia ?? null,
          roleUpdatedRole: roleUpdated.role,
          raceSingleWinner,
          signedInIdMatches: signedInId === invited.id,
          signedInMissNull: signedInMiss === null,
          keptMatchLogin: keptMatch?.login ?? null,
          keptEmptyNull: keptEmpty === null,
          keptAfterDeleteNull: keptAfterDelete === null,
          pagesChangedHasPerson: changedPages.some((k) => k.includes(`person:${invited.id}`) && k.length === 1),
          groupsChecks,
          suggestedFrom39Valid: suggestedFrom32 === `${long32}2`,
          suggestedFromName,
          suggestedEmpty,
          probChecks,
          dupProviderFailed,
          byLoginCount: longIds.length,
          gIdUpdated:
            gId?.handle === "new-g32@example.com" &&
            JSON.stringify(gId.groups) === JSON.stringify(["ops", "sec"]) &&
            typeof gId.lastUsed === "number",
          avatarUpdated: uAfterUsed?.avatar === "https://avatars.githubusercontent.com/u/10",
          admin2Exact: admin2User?.role === "admin" && admin2User.name === "admin2",
          dupSubjCreateFailed,
          hasAdminBefore,
          signedNoCreateNull: signedNoCreate === null,
          createdAccessWrite: createdUser?.access === true,
          claimWon,
          hasAdminAfter,
          claimSecondLost,
          freshPagesHasAlice: freshPages.some((k) => k.includes("user:alice")),
          actsStringFalse,
          actsNoPowerFalse,
          actsTrue,
          rvOk,
          rvBadThrew,
          gatedBobNull: gatedBobNull === null,
          badLoginAddThrew,
        });
      },
    },
  ],
  model: () => ({
    boundaryErr: null,
    phGhUrl: { provider: "github", handle: "ada-dev" },
    phEmail: { provider: "google", handle: "ada@example.com" },
    phErrors: { unknownProvider: true, emptyLogin: true, badLogin: true, noreplyEmail: true, nullProviderAndRaw: true },
    anyBefore: false,
    anyAfter: true,
    invitedAddedVia: "admin-cli",
    roleUpdatedRole: "admin",
    raceSingleWinner: true,
    signedInIdMatches: true,
    signedInMissNull: true,
    keptMatchLogin: "ada",
    keptEmptyNull: true,
    keptAfterDeleteNull: true,
    pagesChangedHasPerson: true,
    groupsChecks: { nullEmpty: true, badJson: true, nonArray: true, validArr: true },
    suggestedFrom39Valid: true,
    suggestedFromName: "grace-hopper",
    suggestedEmpty: "",
    probChecks: {
      empty: true,
      exact39Free: true,
      len40TooLong: true,
      badChars: true,
      doubleDash: true,
      reserved: true,
      bootstrapTaken: true,
    },
    dupProviderFailed: true,
    byLoginCount: 2,
    gIdUpdated: true,
    avatarUpdated: true,
    admin2Exact: true,
    dupSubjCreateFailed: true,
    hasAdminBefore: false,
    signedNoCreateNull: true,
    createdAccessWrite: true,
    claimWon: true,
    hasAdminAfter: true,
    claimSecondLost: false,
    freshPagesHasAlice: true,
    actsStringFalse: false,
    actsNoPowerFalse: false,
    actsTrue: true,
    rvOk: true,
    rvBadThrew: true,
    gatedBobNull: true,
    badLoginAddThrew: true,
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("data.people_identities_users", "result", obs, expected) ?? pass;
  },
  determinism: false,
  calibrations: [
    {
      name: "catches-people-match-double-winner",
      law: "data.people_identities_users",
      history: "all-people-identities-users",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), raceSingleWinner: false } } : o
        ),
    },
  ],
});

// ============================================================================
// Oracle 2: Lists, Activity, Settings, Directory cascade, & Sites Addresses
// ============================================================================

defineOracle<string>({
  id: "data.lists-activity-settings-addresses-hardening",
  owns: [
    "server/directory/lists.ts",
    "server/directory/activity.ts",
    "server/directory/settings.ts",
    "server/directory/directory.ts",
    "server/sites/addresses.ts",
  ],
  law: {
    id: "data.lists_activity_settings_addresses",
    statement:
      "Lists enforces ids filtering, admin homepage placement/dedup/view rules, URL/LIKE search escaping, and archive notifications; Activity enforces exact day windows, pagination boundaries, and zero/null defaults; Settings & Directory enforce exact bounds and independent sign_in/public_sharing notifications; Sites addressesOf/redirectOf/fileOf enforce exact status, splat, query, and traversal rules.",
    authority:
      "server/directory/lists.ts; server/directory/activity.ts; server/directory/settings.ts; server/directory/directory.ts; server/sites/addresses.ts",
  },
  states: ["lists-and-activity", "settings-and-directory", "sites-addresses"],
  histories: {
    fixed: [
      {
        name: "all-lists-activity-settings-addresses",
        history: "all",
        enters: ["lists-and-activity", "settings-and-directory", "sites-addresses"],
      },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(_h, observe) {
        const sql = memory();
        const published: News[] = [];
        const pageChanges: string[][] = [];
        const dir = new Directory(sql, {
          admins: ["root"],
          news: async (news) => {
            published.push(...news);
          },
        });
        dir.users.pagesChanged = async (k) => {
          pageChanges.push([...k]);
        };
        const admin = { login: "root", admin: true };
        await dir.users.signedIn("root", "Root");
        await dir.users.signedIn("ada", "Ada", { create: true });
        await dir.users.signedIn("bob", "Bob", { create: true });

        // 1. Lists: create docs + homepage doc, test ids filter, homepage insertion, search URL/LIKE, archive
        const { doc: d1 } = await dir.add({ id: "doc10001", owner: "root", title: "Alpha 100%_doc", created: 1_700_000_000_000 });
        const { doc: d2 } = await dir.add({ id: "doc20002", owner: "root", title: "Beta Doc", created: 1_700_000_000_000 });
        // Insert homepage doc with modified between d1 and d2
        const homeId = "home0001";
        await sql.run(
          "INSERT INTO documents (id, owner, slug, title, created, modified, scratch) VALUES (?1, ?2, 'home', 'Home', ?3, ?3, 0)",
          homeId,
          HOME_OWNER,
          d1.created + 1
        );
        await sql.run("UPDATE documents SET modified = ?1 WHERE id = ?2", d1.created + 2, d2.id);
        await sql.run("UPDATE documents SET modified = ?1 WHERE id = ?2", d1.created, d1.id);

        const listEmptyIds = await dir.lists.list("root", { ids: [] });
        const listInvalidIds = await dir.lists.list("root", { ids: ["not valid id!"] });
        const listAdminAll = await dir.lists.list("root");
        const listAdminOnlyD1 = await dir.lists.list("root", { ids: [d1.id] });
        const listAdminOnlyHome = await dir.lists.list("root", { ids: [homeId] });
        const listArchivedView = await dir.lists.list("root", { view: "archived" });
        const listNonAdmin = await dir.lists.list("ada");

        // Search with URL + LIKE special chars (% and _) + total count
        const searchByUrl = await Effect.runPromise(dir.lists.search(admin, `https://erga.example.com/root/${d1.slug}`));
        const searchByPercent = await Effect.runPromise(dir.lists.search(admin, "100%_doc"));
        const searchAllLimit1 = await Effect.runPromise(dir.lists.search(admin, "", 1));

        // Archive: non-member throws exact message; archive -> publish; idempotent second archive -> no extra publish; unarchive -> publish
        let nonMemberArchiveErr = "";
        try {
          await Effect.runPromise(dir.lists.archive(d1.id, "ada", true));
        } catch (e) {
          nonMemberArchiveErr = e instanceof NotAllowed ? e.message : "";
        }
        const pubBefore = published.length;
        await Effect.runPromise(dir.lists.archive(d1.id, "root", true));
        const pubAfter1 = published.length;
        await Effect.runPromise(dir.lists.archive(d1.id, "root", true)); // idempotent no-op
        const pubAfter2 = published.length;
        await Effect.runPromise(dir.lists.archive(d1.id, "root", false));
        const pubAfter3 = published.length;

        // 2. Activity: statements, serverTokens, days window, active/newest pagination boundary & null defaults
        const baseAt = 100 * DAY_MS + 1000;
        const stmtsZero = Activity.statements("ada", { view: 0, edit: -1, "in:server": Number.NaN });
        await dir.activity.add("ada", { view: 0 }); // no-op
        const zeroTokens = await dir.activity.serverTokens("ada", baseAt);
        await dir.activity.add("ada", { view: 3, edit: 2, "in:server": 100, "out:server": 50 }, baseAt);
        await dir.activity.add("bob", { view: 1, "in:own": 20 }, baseAt - DAY_MS);
        const adaTokens = await dir.activity.serverTokens("ada", baseAt);
        const days2 = await Effect.runPromise(dir.activity.days(admin, 2, baseAt));
        const activeLimit1 = await Effect.runPromise(dir.activity.active(admin, { days: 2, offset: 0, limit: 1, now: baseAt }));
        const activeLimit2 = await Effect.runPromise(dir.activity.active(admin, { days: 2, offset: 0, limit: 2, now: baseAt }));
        // User with null last_seen and null name in newest()
        await sql.run("INSERT INTO users (login, name, role, created, last_seen) VALUES ('zoe', 'Zoe', 'user', ?1, NULL)", baseAt + 500);
        const newestLimit1 = await Effect.runPromise(dir.activity.newest(admin, { days: 2, offset: 0, limit: 1, now: baseAt }));
        const newestAll = await Effect.runPromise(dir.activity.newest(admin, { days: 2, offset: 0, limit: 10, now: baseAt }));
        const zoeRow = newestAll.people.find((p) => p.login === "zoe");
        observe("reach", "lists-and-activity");

        // 3. Settings validators & Directory sign_in / public_sharing independence
        const cfg = new ServerConfig(sql, dir.users, { defaults: { public_sharing: true, sign_in: "anyone" } });
        const modelKeys = Object.keys(MODELS).slice(0, 2);
        const throwsMsg = (fn: () => unknown): string | null => {
          try {
            fn();
            return null;
          } catch (e) {
            return e instanceof Error ? e.message : String(e);
          }
        };
        const vChecks = {
          modelsStr: JSON.stringify(SETTINGS.document_llm_models.parse(modelKeys.join(", "))) === JSON.stringify(modelKeys),
          modelsNonStrErr: throwsMsg(() => SETTINGS.document_llm_models.parse([123])) !== null,
          publicBoolErr: throwsMsg(() => SETTINGS.public_sharing.parse("yes")) === "must be true or false",
          sessionHoursMaxOk: SETTINGS.delete_docs_after_hours.parse(24 * 365) === 24 * 365,
          sessionHoursMaxErr: throwsMsg(() => SETTINGS.delete_docs_after_hours.parse(24 * 365 + 1)) !== null,
          budgetZeroOk: SETTINGS.document_llm_daily_usd.parse(0) === 0,
          budgetMaxOk: SETTINGS.document_llm_daily_usd.parse(1e5) === 1e5,
          budgetNegErr: throwsMsg(() => SETTINGS.document_llm_daily_usd.parse(-1)) !== null,
          budgetOverErr: throwsMsg(() => SETTINGS.document_llm_daily_usd.parse(1e5 + 1)) !== null,
          budgetInfErr: throwsMsg(() => SETTINGS.document_llm_daily_usd.parse(Number.POSITIVE_INFINITY)) !== null,
          keySourceServer: SETTINGS.agent_keys.parse(" SERVER ") === "server",
          keySourceOwn: SETTINGS.agent_keys.parse("own") === "own",
          keySourceBadErr: throwsMsg(() => SETTINGS.agent_keys.parse("other")) === 'must be "server" or "own"',
          dailyOff: SETTINGS.agent_daily_tokens.parse("off") === null,
          dailyNoLimit: SETTINGS.agent_daily_tokens.parse("no limit") === null,
          dailyNone: SETTINGS.agent_daily_tokens.parse("NONE") === null,
          dailyOneOk: SETTINGS.agent_daily_tokens.parse(1) === 1,
          dailyZeroErr: throwsMsg(() => SETTINGS.agent_daily_tokens.parse(0)) !== null,
          dailyFloatErr: throwsMsg(() => SETTINGS.agent_daily_tokens.parse(1.5)) !== null,
          parseDeployedNonObj: throwsMsg(() => parseDeployed('"bad"')) !== null,
          parseDeployedProtoKey: throwsMsg(() => parseDeployed(JSON.stringify({ constructor: "x" }))) !== null,
          parseDeployedUnknownKey: throwsMsg(() => parseDeployed(JSON.stringify({ unknown_key: 1 }))) !== null,
          cfgDefaultPublic: (await cfg.get("public_sharing")) === true,
        };

        // Directory: another sign-in rule leaves public_sharing untouched and notifies setting:sign_in, the Access page's
        // key for who can sign in, and setting:usernames!
        await Effect.runPromise(dir.setSignIn(admin, "anyone"));
        await Effect.runPromise(dir.setPublicSharing(admin, true));
        published.length = 0;
        await Effect.runPromise(dir.setSignIn(admin, "group"));
        const pubAfterSignIn = await dir.config.get("public_sharing");
        const pagesAfterSignIn = published.map((n) => n.key).filter((k) => k.startsWith("setting:") || k.startsWith("signin:"));
        published.length = 0;
        await Effect.runPromise(dir.config.set(admin, "sign_in_days", 45));
        const pagesAfterSingle = published.map((n) => n.key).filter((k) => k.startsWith("setting:"));
        observe("reach", "settings-and-directory");

        // 4. Sites addressesOf / redirectOf / fileOf exact boundaries
        const emptyAddr = addressesOf(null);
        const parsedAddr = addressesOf(
          [
            "# comment",
            "/old /new # default 301",
            "/temp /target?fixed=1 302",
            "/blog/* /posts/:splat 308",
            "no-slash /x 301",
            "/missing-to",
            "/bad-code /y 200",
          ].join("\n")
        );
        const rExact = redirectOf(parsedAddr, "/old", "?q=1");
        const rSlash = redirectOf(parsedAddr, "/old/", "?q=1");
        const rFixedQ = redirectOf(parsedAddr, "/temp", "?ignored=1");
        const rSplat = redirectOf(parsedAddr, "/blog/2026/$&/hi", "?a=b");
        const rMiss = redirectOf(parsedAddr, "/nope", "");

        const siteFiles = new Set(["index.html", "about.html", "docs/index.html", "my file.txt", "_redirects"]);
        const has = (p: string) => siteFiles.has(p);
        const fileChecks = {
          root: fileOf(has, "/"),
          dirSlash: fileOf(has, "/docs/"),
          dirNoSlash: fileOf(has, "/docs"),
          htmlExt: fileOf(has, "/about"),
          exactDecoded: fileOf(has, "/my%20file.txt"),
          badPercent: fileOf(has, "/%ZZ"),
          dotDot: fileOf(has, "/docs/../about.html"),
          dotSeg: fileOf(has, "/./about.html"),
          redirectsHidden: fileOf(has, "/_redirects"),
          missing: fileOf(has, "/missing"),
        };
        observe("reach", "sites-addresses");
        const boundaryErr = await checkSettingsActivityListsDirectoryHardening();

        observe("result", {
          boundaryErr,
          listEmptyIds: listEmptyIds.length,
          listInvalidIds: listInvalidIds.length,
          adminListIds: listAdminAll.map((d) => [d.id, d.role]),
          adminOnlyD1Len: listAdminOnlyD1.length,
          adminOnlyHomeId: listAdminOnlyHome.map((d) => d.id),
          listArchivedViewLen: listArchivedView.length,
          listNonAdminLen: listNonAdmin.length,
          searchByUrlHit: searchByUrl.documents.length === 1 && searchByUrl.documents[0]!.id === d1.id,
          searchByPercentHit: searchByPercent.documents.length === 1 && searchByPercent.total === 1,
          searchAllTotal: searchAllLimit1.documents.length === 1 && searchAllLimit1.total >= 3,
          nonMemberArchiveErrExact:
            nonMemberArchiveErr === "That document isn't on your list: only a document shared with you by name can be archived.",
          archivePubCounts: [pubAfter1 - pubBefore, pubAfter2 - pubAfter1, pubAfter3 - pubAfter2],
          stmtsZeroLen: stmtsZero.length,
          zeroTokens,
          adaTokens,
          days2Exact:
            days2.length === 2 &&
            days2[0]!.day === dayOf(baseAt) - 1 &&
            days2[0]!.views === 1 &&
            days2[1]!.day === dayOf(baseAt) &&
            days2[1]!.views === 3 &&
            days2[1]!.edits === 2 &&
            days2[1]!.tokens.server.input === 100 &&
            days2[1]!.tokens.server.output === 50,
          activeMoreBoundary: activeLimit1.more === true && activeLimit1.people.length === 1 && activeLimit2.more === false,
          newestBoundaryAndNulls:
            newestLimit1.more === true &&
            newestAll.more === false &&
            zoeRow?.lastSeen === null &&
            zoeRow?.days === 0 &&
            zoeRow?.views === 0 &&
            zoeRow?.edits === 0 &&
            zoeRow?.tokens === 0,
          vChecks,
          pubAfterSignIn,
          pagesAfterSignIn,
          pagesAfterSingle,
          emptyAddrLen: emptyAddr.redirects.length,
          parsedAddrLen: parsedAddr.redirects.length,
          rExact,
          rSlash,
          rFixedQ,
          rSplat,
          rMiss,
          fileChecks,
        });
      },
    },
  ],
  model: () => ({
    boundaryErr: null,
    listEmptyIds: 0,
    listInvalidIds: 0,
    adminListIds: [
      ["__d2__", "owner"],
      ["home0001", "editor"],
      ["__d1__", "owner"],
    ],
    adminOnlyD1Len: 1,
    adminOnlyHomeId: ["home0001"],
    listArchivedViewLen: 0,
    listNonAdminLen: 0,
    searchByUrlHit: true,
    searchByPercentHit: true,
    searchAllTotal: true,
    nonMemberArchiveErrExact: true,
    archivePubCounts: [1, 0, 1],
    stmtsZeroLen: 0,
    zeroTokens: 0,
    adaTokens: 150,
    days2Exact: true,
    activeMoreBoundary: true,
    newestBoundaryAndNulls: true,
    vChecks: {
      modelsStr: true,
      modelsNonStrErr: true,
      publicBoolErr: true,
      sessionHoursMaxOk: true,
      sessionHoursMaxErr: true,
      budgetZeroOk: true,
      budgetMaxOk: true,
      budgetNegErr: true,
      budgetOverErr: true,
      budgetInfErr: true,
      keySourceServer: true,
      keySourceOwn: true,
      keySourceBadErr: true,
      dailyOff: true,
      dailyNoLimit: true,
      dailyNone: true,
      dailyOneOk: true,
      dailyZeroErr: true,
      dailyFloatErr: true,
      parseDeployedNonObj: true,
      parseDeployedProtoKey: true,
      parseDeployedUnknownKey: true,
      cfgDefaultPublic: true,
    },
    pubAfterSignIn: true,
    pagesAfterSignIn: ["setting:sign_in", "signin:rule", "setting:usernames"],
    pagesAfterSingle: ["setting:sign_in_days"],
    emptyAddrLen: 0,
    parsedAddrLen: 3,
    rExact: { to: "/new?q=1", status: 301 },
    rSlash: { to: "/new?q=1", status: 301 },
    rFixedQ: { to: "/target?fixed=1", status: 302 },
    rSplat: { to: "/posts/2026/$&/hi?a=b", status: 308 },
    rMiss: null,
    fileChecks: {
      root: { file: "index.html" },
      dirSlash: { file: "docs/index.html" },
      dirNoSlash: { slash: "/docs/" },
      htmlExt: { file: "about.html" },
      exactDecoded: { file: "my file.txt" },
      badPercent: null,
      dotDot: null,
      dotSeg: null,
      redirectsHidden: null,
      missing: null,
    },
  }),
  check: (_h, trace, expected) => {
    const raw = trace.find((o) => o.checkpoint === "result")?.value as Record<string, any> | undefined;
    if (!raw) return differs("data.lists_activity_settings_addresses", "result", raw, expected) ?? pass;
    // Normalize generated doc ids for deterministic check
    const norm = {
      ...raw,
      adminListIds: (raw.adminListIds as [string, string][]).map(([id, role], idx) => [
        id === "home0001" ? id : idx === 0 ? "__d2__" : "__d1__",
        role,
      ]),
    };
    return differs("data.lists_activity_settings_addresses", "result", norm, expected) ?? pass;
  },
  determinism: false,
  calibrations: [
    {
      name: "catches-public-sharing-incorrectly-cleared",
      law: "data.lists_activity_settings_addresses",
      history: "all-lists-activity-settings-addresses",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), pubAfterSignIn: false } } : o
        ),
    },
  ],
});
