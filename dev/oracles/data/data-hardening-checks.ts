// Deep boundary checks for server/directory/{people,settings,activity,lists,identities,users,directory}.ts
// and server/sites/addresses.ts, imported by dev/oracles/data/hardening-laws.ts.

import * as Effect from "effect/Effect";
import { HOME_OWNER } from "../../../document/model/names.ts";
import { Activity, DAY_MS, dayOf } from "../../../server/directory/activity.ts";
import { Directory } from "../../../server/directory/directory.ts";
import { vouchedEmails } from "../../../server/directory/identities.ts";
import type { Param, Sql } from "../../../server/directory/model.ts";
import { personHandle } from "../../../server/directory/people.ts";
import {
  ConfigError,
  deployedSettings,
  integer,
  parseDefaults,
  parseDeployed,
  ServerConfig,
  SETTINGS,
} from "../../../server/directory/settings.ts";
import { NotAllowed } from "../../../server/directory/users.ts";
import { addressesOf, fileOf, redirectOf } from "../../../server/sites/addresses.ts";
import { MODELS } from "../../../shared/models.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";

const fail = (msg: string) => msg;

const errMsg = (fn: () => unknown): { cls: string; msg: string } | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return { cls: e instanceof ConfigError ? "ConfigError" : e instanceof NotAllowed ? "NotAllowed" : "Other", msg: (e as Error).message };
  }
};

const asyncErr = async (fn: () => Promise<unknown>): Promise<{ cls: string; msg: string } | null> => {
  try {
    await fn();
    return null;
  } catch (e) {
    return { cls: e instanceof ConfigError ? "ConfigError" : e instanceof NotAllowed ? "NotAllowed" : "Other", msg: (e as Error).message };
  }
};

/** Deep checks for People, Identities, and Users boundaries (Oracle 1). */
export async function checkPeopleIdentitiesUsersHardening(): Promise<string | null> {
  // 1. personHandle exact error messages & provider list enforcement
  const eUnk = errMsg(() => Effect.runSync(personHandle("github", "ada", ["google"])));
  if (!eUnk || eUnk.cls !== "NotAllowed" || !eUnk.msg.includes("google")) return fail("personHandle rejects disabled provider");
  const eTwo = errMsg(() => Effect.runSync(personHandle("nope", "ada", ["github", "google"])));
  if (!eTwo || !eTwo.msg.includes("github or google")) return fail("personHandle ' or ' join");
  const eEmptyLogin = errMsg(() => Effect.runSync(personHandle("github", "", ["github"])));
  if (!eEmptyLogin || eEmptyLogin.msg !== "Give the GitHub login.") return fail(`empty login msg: ${eEmptyLogin?.msg}`);
  const eEmptyEmail = errMsg(() => Effect.runSync(personHandle("google", " ", ["google"])));
  if (!eEmptyEmail || eEmptyEmail.msg !== "Give the account's email address.") return fail(`empty email msg: ${eEmptyEmail?.msg}`);
  const eBadEmail = errMsg(() => Effect.runSync(personHandle("google", "not-an-email", ["google"])));
  if (!eBadEmail || eBadEmail.cls !== "NotAllowed") return fail("bad email rejected");
  // Google has no profile URL to take a login from: the address stays as typed, also one that holds the word "undefined".
  const pNoProfile = Effect.runSync(personHandle("google", "Undefined@Example.com", ["google"]));
  if (pNoProfile.provider !== "google" || pNoProfile.handle !== "undefined@example.com") return fail("google email normalized");

  // 2. vouchedEmails filtering (verified, lowercase, dedup, excludes noreply & invalid)
  const ve = vouchedEmails({
    emails: [
      { email: "ADA@Example.com", verified: true },
      { email: "ada@example.com", verified: true },
      { email: "unverified@example.com", verified: false },
      { email: "123+ada@users.noreply.github.com", verified: true },
      { email: "bad-email", verified: true },
    ],
  });
  if (JSON.stringify(ve) !== JSON.stringify(["ada@example.com"])) return fail(`vouchedEmails: ${JSON.stringify(ve)}`);

  // 3. People CRUD, list sorting, addedVia omission, multi-email match/keeps, non-admin guards, changelog events
  const sql = memory();
  const pageEvents: string[][] = [];
  const dir = new Directory(sql, { admins: ["root"] });
  dir.users.pagesChanged = async (ks) => void pageEvents.push([...ks]);
  const admin = { login: "root", admin: true, via: "admin-cli" };
  const adminPlain = { login: "root", admin: true };
  const nonAdmin = { login: "ada", admin: false };
  await dir.users.signedIn("root", "Root");
  await dir.users.signedIn("ada", "Ada", { create: true });

  if ((await asyncErr(() => Effect.runPromise(dir.people.list(nonAdmin))))?.cls !== "NotAllowed") return fail("people.list admin-only");
  if (
    (
      await asyncErr(() =>
        Effect.runPromise(dir.people.add(nonAdmin, { provider: "google", handle: "x@example.com", subject: null }, "user"))
      )
    )?.cls !== "NotAllowed"
  )
    return fail("people.add admin-only");
  if ((await asyncErr(() => Effect.runPromise(dir.people.setRole(nonAdmin, 1, "admin"))))?.cls !== "NotAllowed")
    return fail("people.setRole admin-only");
  if ((await asyncErr(() => Effect.runPromise(dir.people.remove(nonAdmin, 1))))?.cls !== "NotAllowed")
    return fail("people.remove admin-only");
  if ((await dir.people.get(9999)) !== null) return fail("people.get missing -> null");
  if ((await asyncErr(() => Effect.runPromise(dir.people.setRole(admin, 9999, "admin"))))?.cls !== "NotAllowed")
    return fail("setRole missing -> NotAllowed");
  if ((await asyncErr(() => Effect.runPromise(dir.people.remove(admin, 9999))))?.cls !== "NotAllowed")
    return fail("remove missing -> NotAllowed");

  const pB = await Effect.runPromise(dir.people.add(adminPlain, { provider: "google", handle: "b@example.com", subject: null }, "user"));
  const pA = await Effect.runPromise(dir.people.add(admin, { provider: "github", handle: "a-dev", subject: "gh-1" }, "admin"));
  if ("addedVia" in pB || pA.addedVia !== "admin-cli") return fail("people addedVia presence vs omission");
  const listed = await Effect.runPromise(dir.people.list(admin));
  if (listed.length !== 2 || listed[0]!.handle !== "a-dev" || listed[1]!.handle !== "b@example.com") return fail("people.list sort");

  // Multi-email match & keeps exercise `IN (?2, ?3)` join (", ")!
  const matchedMulti = await dir.people.match({
    provider: "google",
    subject: "g-sub-b",
    handle: "b@example.com",
    name: null,
    emails: [
      { email: "first@example.com", verified: true },
      { email: "b@example.com", verified: true },
    ],
  });
  if (!matchedMulti || matchedMulti.id !== pB.id || matchedMulti.subject !== "g-sub-b") return fail("people.match multi-email");
  // A sign-in with no verified address is matched by the provider's id alone, in one read and no write: a person bound
  // to that id (the second call), and nobody.
  const asked: string[] = [];
  const { all, run } = sql;
  sql.all = (q, ...p) => (asked.push(q), all(q, ...p));
  sql.run = (q, ...p) => (asked.push(q), run(q, ...p));
  const matchedBound = await dir.people.match({ provider: "google", subject: "g-sub-b", handle: "", name: null, emails: [] });
  await dir.people.match({ provider: "google", subject: "g-nobody", handle: "", name: null, emails: [] });
  Object.assign(sql, { all, run });
  if (!matchedBound || matchedBound.id !== pB.id) return fail("people.match bound subject");
  if (asked.length !== 2 || asked.some((q) => !q.startsWith("SELECT")))
    return fail(`people.match by the id alone asked: ${asked.join(" | ")}`);
  // Non-matching email returns null
  if (
    (await dir.people.match({
      provider: "google",
      subject: "g-nobody",
      handle: "",
      name: null,
      emails: [{ email: "miss@example.com", verified: true }],
    })) !== null
  )
    return fail("people.match miss -> null");

  // signedIn notifies exact [`person:${id}`] and deletes row
  pageEvents.length = 0;
  const sId = await dir.people.signedIn({ provider: "google", subject: "g-sub-b", handle: "", name: null, emails: [] });
  if (sId !== pB.id || (await dir.people.get(pB.id)) !== null || JSON.stringify(pageEvents) !== JSON.stringify([[`person:${pB.id}`]]))
    return fail("people.signedIn deletes & notifies person:<id>");

  // keeps() with 2 emails + login IS NOT NULL hidden from get/list
  await sql.run(
    "INSERT INTO people (provider, handle, subject, role, created, login) VALUES ('google', 'k2@example.com', NULL, 'user', 1, 'ada')"
  );
  const kMulti = await dir.people.keeps({
    provider: "google",
    subject: "s-k",
    handle: "",
    name: null,
    emails: [
      { email: "no@example.com", verified: true },
      { email: "k2@example.com", verified: true },
    ],
  });
  if (!kMulti || kMulti.login !== "ada" || (await dir.people.get(kMulti.id)) !== null)
    return fail("people.keeps multi-email & hidden from get");

  // Verify changelog recorded added, role, removed events
  await Effect.runPromise(dir.people.setRole(admin, pA.id, "user"));
  await Effect.runPromise(dir.people.remove(admin, pA.id));
  const hist = await Effect.runPromise(dir.config.history(admin, { limit: 10 }));
  const events = hist.versions.flatMap((v) => v.changes.map((c) => c.user?.event)).filter(Boolean);
  if (!events.includes("added") || !events.includes("role") || !events.includes("removed"))
    return fail(`people changelog events: ${JSON.stringify(events)}`);

  // 4. Identities.find full hydrated user row + Users.get exact 10s TTL (< vs <=), fresh:true, & rememberRow/evictBefore accessChanged
  await Effect.runPromise(
    dir.identities.createAccount(
      "carol",
      {
        provider: "github",
        subject: "gh-carol",
        handle: "carol",
        name: "Carol",
        emails: [],
        groups: ["eng"],
        picture: "https://avatars.githubusercontent.com/u/77",
      },
      { role: "user" }
    )
  );
  await sql.run("UPDATE identities SET last_used = NULL WHERE subject = 'gh-carol'");
  await sql.run(
    "UPDATE users SET last_seen = 12345, sessions = 500, access = 'write', added_by = 'root', added_via = 'setup', avatar = 'https://avatars.githubusercontent.com/u/77' WHERE login = 'carol'"
  );
  // Seed stale user cache first so identities.find() MUST hydrate fresh rememberRow()!
  dir.users.rememberRow({
    login: "carol",
    name: "StaleCarol",
    role: "user",
    access: null,
    created: 1,
    added_by: null,
    added_via: null,
    last_seen: null,
    avatar: null,
    sessions: 0,
  });
  const foundMiss = await dir.identities.find("github", "no-such-subj");
  if (foundMiss !== null) return fail("identities.find miss -> null");
  const foundHit = await dir.identities.find("github", "gh-carol");
  const hydrated = await dir.users.get("carol");
  if (
    !foundHit ||
    foundHit.lastUsed !== null ||
    foundHit.sessionsEnded !== 500 ||
    !hydrated ||
    hydrated.login !== "carol" ||
    hydrated.name !== "Carol" ||
    hydrated.role !== "user" ||
    hydrated.access !== true ||
    hydrated.avatar !== "https://avatars.githubusercontent.com/u/77" ||
    hydrated.addedBy !== "root" ||
    hydrated.addedVia !== "setup" ||
    hydrated.lastSeen !== 12345 ||
    hydrated.ended !== 500
  )
    return fail("identities.find hydrated user fields");
  // Orphan identity (user row deleted) must evict cached user & return sessionsEnded=0!
  await sql.run("INSERT INTO identities (provider, subject, login, handle, created) VALUES ('github', 'gh-orphan', 'orphan', 'orphan', 1)");
  dir.users.rememberRow({
    login: "orphan",
    name: "Orphan",
    role: "user",
    access: null,
    created: 1,
    added_by: null,
    added_via: null,
    last_seen: null,
    avatar: null,
    sessions: 0,
  });
  const orphanHit = await dir.identities.find("github", "gh-orphan");
  if (!orphanHit || orphanHit.sessionsEnded !== 0 || (await dir.users.get("orphan")) !== null)
    return fail("orphan identity evicts cached user");
  await sql.run("UPDATE users SET last_seen = NULL WHERE login = 'carol'");
  await dir.identities.find("github", "gh-carol");
  const hydratedNullSeen = await dir.users.get("carol");
  if (!hydratedNullSeen || hydratedNullSeen.lastSeen !== null) return fail("identities.find null lastSeen");

  // Users.get exact 10s TTL boundary (< 10_000 cache hit vs == 10_000 miss) + fresh:true + rememberRow/evictBefore
  const origNow = Date.now;
  let now = 2_000_000_000_000;
  Date.now = () => now;
  try {
    const u1 = await dir.users.get("carol", { fresh: true });
    if (!u1 || u1.name !== "Carol") return fail("users.get fresh load");
    await sql.run("UPDATE users SET name = 'Carol2' WHERE login = 'carol'");
    now += 9_999;
    const uCached = await dir.users.get("carol");
    if (!uCached || uCached.name !== "Carol") return fail("users.get at 9999ms must hit cache");
    const uFresh = await dir.users.get("carol", { fresh: true });
    if (!uFresh || uFresh.name !== "Carol2") return fail("users.get fresh:true bypasses cache");
    await sql.run("UPDATE users SET name = 'Carol3' WHERE login = 'carol'");
    now += 10_000;
    const uExpired = await dir.users.get("carol");
    if (!uExpired || uExpired.name !== "Carol3") return fail("users.get at exact 10000ms must reload");
    const ac = { count: 0 };
    dir.users.accessChanged = () => {
      ac.count++;
    };
    const baseRow = {
      login: "carol",
      name: "Carol3",
      role: "user" as const,
      access: "write",
      created: uExpired.created,
      added_by: "root",
      added_via: "setup",
      last_seen: null,
      avatar: null,
      sessions: 500,
    };
    dir.users.rememberRow(baseRow);
    const afterSame = ac.count;
    dir.users.rememberRow({ ...baseRow, sessions: 500 });
    if (ac.count !== afterSame) return fail("rememberRow same ended/role/access must not fire accessChanged");
    dir.users.rememberRow({ ...baseRow, sessions: 999 });
    if (ac.count !== afterSame + 1) return fail("rememberRow higher ended must fire accessChanged");
    dir.users.evictBefore("carol", 999);
    if (ac.count !== afterSame + 1) return fail("evictBefore equal ended must not evict");
    dir.users.evictBefore("carol", 1000);
    if (ac.count !== afterSame + 2) return fail("evictBefore higher ended must evict");
  } finally {
    Date.now = origNow;
  }

  return null;
}

/** Deep checks for Settings, Activity, Lists, Directory, and Sites Addresses (Oracle 2). */
export async function checkSettingsActivityListsDirectoryHardening(): Promise<string | null> {
  const sql = memory();
  const changedCalls: string[] = [];
  const pageNotifs: string[][] = [];
  const permNotifs: string[] = [];
  const dir = new Directory(sql, {
    admins: ["root"],
    local: true,
    providers: ["github", "google"],
    permissionsChanged: async (id) => void permNotifs.push(id),
    lookup: (_p, login) => Effect.succeed({ subject: `sub-${login}`, handle: login }),
  });
  dir.users.pagesChanged = async (ks) => void pageNotifs.push([...ks]);
  const admin = { login: "root", admin: true, via: "agent-ui", grant: "g-1" };
  const nonAdmin = { login: "ada", admin: false };
  await dir.users.signedIn("root", "Root");
  await dir.users.signedIn("ada", "Ada", { create: true });
  await dir.users.signedIn("bob", "Bob", { create: true });

  // 1. Settings: every validator exact bounds + parseDeployed/parseDefaults/deployedSettings
  const mKeys = Object.keys(MODELS);
  if (JSON.stringify(SETTINGS.document_llm_models.parse([mKeys[0]!, mKeys[0]!])) !== JSON.stringify([mKeys[0]!]))
    return fail("modelList array dedup");
  if (errMsg(() => SETTINGS.document_llm_models.parse(123))?.msg !== "must be a list of model names")
    return fail("modelList non-array error");
  if (!errMsg(() => SETTINGS.document_llm_models.parse(["bogus-model"]))?.msg.includes('has "bogus-model"'))
    return fail("modelList unknown model error");

  const intCheck = integer(1, 10);
  if (
    intCheck(1) !== 1 ||
    intCheck(10) !== 10 ||
    !errMsg(() => intCheck(0)) ||
    !errMsg(() => intCheck(11)) ||
    !errMsg(() => intCheck(2.5)) ||
    !errMsg(() => intCheck("5"))
  )
    return fail("integer(1,10) exact bounds");

  if (
    SETTINGS.delete_docs_after_hours.parse(null) !== null ||
    SETTINGS.delete_docs_after_hours.parse(" NEVER ") !== null ||
    SETTINGS.delete_docs_after_hours.parse(1) !== 1 ||
    !errMsg(() => SETTINGS.delete_docs_after_hours.parse(0)) ||
    !errMsg(() => SETTINGS.delete_docs_after_hours.parse("yes"))
  )
    return fail("delete_docs_after_hours bounds");

  if (
    SETTINGS.document_llm_daily_usd.parse(1.236) !== 1.24 ||
    errMsg(() => SETTINGS.document_llm_daily_usd.parse("5"))?.msg !== "must be a number of US dollars from 0 to 100000 (0: no call runs)"
  )
    return fail("document_llm_daily_usd rounding & message");

  if (
    SETTINGS.usernames.parse(" GITHUB ") !== "github" ||
    SETTINGS.usernames.parse("email") !== "email" ||
    SETTINGS.usernames.parse("choose") !== "choose" ||
    !errMsg(() => SETTINGS.usernames.parse("bad")) ||
    !errMsg(() => SETTINGS.usernames.parse(1))
  )
    return fail("usernames parser");

  if (
    SETTINGS.agent_daily_tokens.parse(null) !== null ||
    SETTINGS.agent_daily_tokens.parse(100_000_000_000) !== 100_000_000_000 ||
    errMsg(() => SETTINGS.agent_daily_tokens.parse(100_000_000_001))?.msg !==
      "must be a whole number from 1 to 100000000000 (tokens), or null for no limit" ||
    !errMsg(() => SETTINGS.agent_daily_tokens.parse("bad"))
  )
    return fail("agent_daily_tokens bounds & message");

  if (
    SETTINGS.embedded_agent.parse(" SERVICE ") !== "service" ||
    !errMsg(() => SETTINGS.embedded_agent.parse("bad")) ||
    SETTINGS.agent_service_kind.parse(" QUARTERMASTER ") !== "quartermaster" ||
    !errMsg(() => SETTINGS.agent_service_kind.parse("bad")) ||
    SETTINGS.agent_service_url.parse(null) !== "" ||
    SETTINGS.agent_service_url.parse("https://agents.example.com") !== "https://agents.example.com" ||
    errMsg(() => SETTINGS.agent_service_url.parse(123))?.msg !== "must be a string" ||
    !errMsg(() => SETTINGS.agent_service_url.parse("http://evil.example.com")) ||
    SETTINGS.agent_service_name.parse(null) !== "" ||
    SETTINGS.agent_service_name.parse("Bot") !== "Bot" ||
    errMsg(() => SETTINGS.agent_service_name.parse(123))?.msg !== "must be a string" ||
    !errMsg(() => SETTINGS.agent_service_name.parse("x".repeat(61))) ||
    SETTINGS.agent_service_logo.parse(null) !== "" ||
    SETTINGS.agent_service_logo.parse("https://agents.example.com/logo.svg") !== "https://agents.example.com/logo.svg" ||
    errMsg(() => SETTINGS.agent_service_logo.parse(123))?.msg !== "must be a string" ||
    !errMsg(() => SETTINGS.agent_service_logo.parse("javascript:alert(1)"))
  )
    return fail("agent_service_* parsers");

  // parseDeployed / parseDefaults / deployedSettings
  if (Object.keys(parseDeployed(undefined)).length !== 0 || Object.keys(parseDeployed("  ")).length !== 0)
    return fail("parseDeployed empty");
  if (!errMsg(() => parseDeployed("{bad")) || !errMsg(() => deployedSettings([] as unknown as Record<string, unknown>)))
    return fail("parseDeployed invalid JSON / array");
  if (Object.keys(deployedSettings({ max_file_mb: undefined })).length !== 0) return fail("deployedSettings skips undefined");
  if (!errMsg(() => deployedSettings({ max_file_mb: -1 }))?.msg.includes("the deploy fixes max_file_mb"))
    return fail("deployedSettings wraps parse error");
  // Retired keys an older deploy still carries (anyone_access, anyone_sign_in) are ignored: none sets who can sign in.
  const withRetired = parseDefaults(JSON.stringify({ retired_key: 1, anyone_access: "write", anyone_sign_in: true, max_file_mb: 50 }));
  if (
    Object.keys(parseDefaults(undefined)).length !== 0 ||
    !errMsg(() => parseDefaults("{bad")) ||
    !errMsg(() => parseDefaults("[]")) ||
    Object.keys(withRetired).join(",") !== "max_file_mb" ||
    withRetired.max_file_mb !== 50 ||
    Object.keys(parseDefaults(JSON.stringify({ anyone_access: "public" }))).length !== 0 ||
    parseDefaults(JSON.stringify({ anyone_access: "write", sign_in: " People " })).sign_in !== "people" ||
    !errMsg(() => parseDefaults(JSON.stringify({ sign_in: "everyone" })))?.msg.includes("must be one of: anyone, group, people")
  )
    return fail("parseDefaults retired keys & validation");

  // ServerConfig full lifecycle: locked, ofRow, entry, list, set, reset, TTL cache + forget, history, record, changed error swallow, Interleaved retry
  let failChangedOnce = true;
  const cfg = new ServerConfig(sql, dir.users, {
    locked: { max_file_mb: 250 },
    defaults: { max_project_gb: 20, retired_ignored: true },
    changed: async (k) => {
      changedCalls.push(k);
      if (failChangedOnce) {
        failChangedOnce = false;
        throw new Error("listener boom");
      }
    },
  });
  if (!cfg.isLocked("max_file_mb") || cfg.isLocked("max_project_gb")) return fail("isLocked");
  const lockedEntry = await Effect.runPromise(cfg.entry("max_file_mb"));
  if (lockedEntry.source !== "locked" || !lockedEntry.locked || lockedEntry.deployed !== 250) return fail("locked entry");
  if ((await asyncErr(() => Effect.runPromise(cfg.list(nonAdmin))))?.cls !== "NotAllowed") return fail("config.list admin-only");
  if ((await asyncErr(() => Effect.runPromise(cfg.set(nonAdmin, "max_project_gb", 30))))?.cls !== "NotAllowed")
    return fail("config.set admin-only");
  if ((await asyncErr(() => Effect.runPromise(cfg.set(admin, "max_file_mb", 10))))?.cls !== "NotAllowed")
    return fail("config.set locked rejected");
  if ((await asyncErr(() => Effect.runPromise(cfg.reset(admin, "max_file_mb"))))?.cls !== "NotAllowed")
    return fail("config.reset locked rejected");
  if ((await asyncErr(() => Effect.runPromise(cfg.set(admin, "max_project_gb", 0))))?.cls !== "ConfigError")
    return fail("config.set invalid value");
  if ((await asyncErr(() => Effect.runPromise(cfg.entry("no_such_key"))))?.cls !== "ConfigError")
    return fail("unknown setting -> ConfigError");

  const listedCfg = await Effect.runPromise(cfg.list(admin));
  if (listedCfg.length !== Object.keys(SETTINGS).length) return fail("config.list returns all settings");

  // set() succeeds even when `changed` throws; repeating same value writes no duplicate version; reset() writes reset:true
  const setE = await Effect.runPromise(cfg.set(admin, "max_project_gb", 33));
  if (setE.source !== "set" || setE.value !== 33 || setE.updatedBy !== "root" || setE.updatedVia !== "agent-ui")
    return fail("config.set entry");
  const hist1 = await Effect.runPromise(cfg.history(admin, { limit: Number.NaN }));
  await Effect.runPromise(cfg.set(admin, "max_project_gb", 33)); // no-op change -> no new version!
  const hist2 = await Effect.runPromise(cfg.history(admin, { limit: 100 }));
  if (hist2.total !== hist1.total) return fail("config.set same value must not create version");
  const resetE = await Effect.runPromise(cfg.reset(admin, "max_project_gb"));
  if (resetE.source !== "default" || resetE.value !== 20) return fail("config.reset back to default");
  const hist3 = await Effect.runPromise(cfg.history(admin, { limit: 1, before: hist2.versions[0]!.n + 10 }));
  if (hist3.versions.length !== 1 || hist3.versions[0]!.changes[0]?.reset !== true || hist3.versions[0]!.grantId !== "g-1")
    return fail("config.reset version has reset:true & grantId");

  // Corrupt stored value falls back to default; cache TTL (< 10s) & forget()
  const origNow = Date.now;
  let now = 2_100_000_000_000;
  Date.now = () => now;
  try {
    await cfg.get("max_project_gb", { fresh: true });
    await sql.run("INSERT OR REPLACE INTO server_config (key, value, updated, updated_by) VALUES ('max_project_gb', '44', 1, 'root')");
    now += 9_999;
    if ((await cfg.get("max_project_gb")) !== 20) return fail("config cache hit at 9999ms");
    cfg.forget();
    if ((await cfg.get("max_project_gb")) !== 44) return fail("config.forget reloads DB");
    await sql.run("UPDATE server_config SET value = '{bad' WHERE key = 'max_project_gb'");
    now += 10_000;
    if ((await cfg.get("max_project_gb")) !== 20) return fail("corrupt config row falls back to default at 10000ms");

    // remember(): a stored row that another query just read answers get() with no query (the database has no sign_in
    // row: people), for under 10s and only while the table was not read later; fresh asks the database; a locked key
    // keeps the deploy's value; a corrupt or missing row is the default; set(), reset() and forget() drop it
    cfg.remember("sign_in", '"anyone"');
    if ((await cfg.get("sign_in")) !== "anyone") return fail("config.remember answers get");
    if ((await cfg.get("sign_in", { fresh: true })) !== "people")
      return fail("config.get fresh asks the database, not what was remembered");
    cfg.remember("sign_in", '"anyone"');
    now += 9_999;
    if ((await cfg.get("sign_in")) !== "anyone") return fail("config.remember holds at 9999ms");
    now += 1;
    if ((await cfg.get("sign_in")) !== "people") return fail("config.remember is over at 10000ms");
    cfg.remember("sign_in", '"group"');
    now += 1;
    await cfg.get("max_project_gb", { fresh: true });
    if ((await cfg.get("sign_in")) !== "people") return fail("a table read later than the remembered row answers");
    for (const drop of [
      () => cfg.forget(),
      () => Effect.runPromise(cfg.set(admin, "max_project_gb", 21)),
      () => Effect.runPromise(cfg.reset(admin, "max_project_gb")),
    ]) {
      cfg.remember("sign_in", '"group"');
      if ((await cfg.get("sign_in")) !== "group") return fail("config.remember answers get again");
      await drop();
      if ((await cfg.get("sign_in")) !== "people") return fail("forget/set/reset drop the remembered row");
    }
    cfg.remember("max_file_mb", "10");
    cfg.remember("sign_in", "{bad");
    if ((await cfg.get("max_file_mb")) !== 250 || (await cfg.get("sign_in")) !== "people")
      return fail("a remembered row of a locked key, or a corrupt one, is the deploy's value or the default");
    cfg.remember("sign_in", null);
    if ((await cfg.get("sign_in")) !== "people") return fail("a remembered missing row is the default");
    // (Also of a setting that takes null for a value: no row is its default, never null.)
    cfg.remember("delete_docs_after_hours", null);
    if ((await cfg.get("delete_docs_after_hours")) !== 24)
      return fail("a remembered missing row of a setting that takes null is the default");
    // sign_in takes only its three rules, in any case: anything else is refused as a setting's value is
    if ((await asyncErr(() => Effect.runPromise(cfg.set(admin, "sign_in", 5))))?.msg !== "sign_in must be one of: anyone, group, people.")
      return fail("sign_in refuses a number as a setting does");
    if ((await Effect.runPromise(cfg.set(admin, "sign_in", " Group "))).value !== "group") return fail("sign_in takes a rule in any case");
    await Effect.runPromise(cfg.reset(admin, "sign_in"));
    cfg.forget();
  } finally {
    Date.now = origNow;
  }

  // record() empty no-op, signIn pagesChanged vs non-signIn, legacy change.via & corrupt changes JSON in history()
  pageNotifs.length = 0;
  await cfg.record("root", []);
  if (pageNotifs.length !== 0) return fail("record([]) is no-op");
  await cfg.record("ROOT", [{ key: "sign-in", from: null, to: null, signIn: { provider: "github", event: "on" } }], 5000);
  if (JSON.stringify(pageNotifs.at(-1)) !== JSON.stringify(["auth:github", "auth:google"]))
    return fail("record signIn notifies auth cards");
  await sql.run("INSERT INTO server_config_versions (at, by, changes, via) VALUES (1, 'root', '{bad-json', NULL)");
  await sql.run(
    'INSERT INTO server_config_versions (at, by, changes, via) VALUES (2, \'root\', \'[{"key":"x","from":1,"to":2,"via":"legacy-via"}]\', NULL)'
  );
  const histCorrupt = await Effect.runPromise(cfg.history(admin, { limit: 2 }));
  if (histCorrupt.versions[0]!.via !== "legacy-via" || histCorrupt.versions[1]!.changes.length !== 0)
    return fail("history legacy via & corrupt changes fallback");
  if ((await asyncErr(() => Effect.runPromise(cfg.history(nonAdmin))))?.cls !== "NotAllowed") return fail("config.history admin-only");

  // Optimistic concurrency retry (Interleaved): fail 1st read-after-write, succeed on 2nd; then fail all 5 -> ConfigError
  let tamperLeft = 1;
  const raceSql: Sql = {
    all: async <T>(q: string, ...p: Param[]) => {
      const rows = await sql.all<T>(q, ...p);
      if (
        tamperLeft > 0 &&
        q.includes("FROM server_config WHERE key = ?1") &&
        rows.length === 1 &&
        (rows[0] as { value?: string }).value === "77"
      ) {
        tamperLeft--;
        return [{ ...(rows[0] as object), value: "99" }] as T[];
      }
      return rows;
    },
    run: (q, ...p) => sql.run(q, ...p),
    batch: (s) => sql.batch(s),
  };
  const raceCfg = new ServerConfig(raceSql, dir.users);
  if ((await Effect.runPromise(raceCfg.set(admin, "max_project_gb", 77))).value !== 77)
    return fail("Interleaved retry succeeds on 2nd try");
  tamperLeft = 10;
  const tooOften = await asyncErr(() => Effect.runPromise(raceCfg.set(admin, "max_project_gb", 77)));
  if (!tooOften || tooOften.cls !== "ConfigError" || !tooOften.msg.includes("changing too often"))
    return fail("Interleaved 5 failures -> ConfigError");

  // 2. Activity: loginOf invalid/uppercase/null, fractional rounding, gap day, anonymous excluded from people, safeAvatar filtering, non-admin guards, created=0 excluded
  const baseAt = 200 * DAY_MS + 1000;
  const stmts = Activity.statements("ADA", { view: 1.6, edit: Number.POSITIVE_INFINITY }, baseAt);
  if (stmts.length !== 1 || stmts[0]![2] !== "ada" || stmts[0]![4] !== 2) return fail("Activity.statements login/round/finite");
  const stmtsBad = Activity.statements("bad login!", { view: 1 }, baseAt);
  if (stmtsBad.length !== 1 || stmtsBad[0]![2] !== "") return fail("Activity.statements invalid login -> ''");
  await dir.activity.add(null, { view: 5, "in:own": 10, "out:own": 20 }, baseAt - 2 * DAY_MS);
  // Row strictly OUTSIDE 3-day window (baseAt - 3*DAY_MS) must NOT be counted in active/newest 3-day window!
  await dir.activity.add("ada", { view: 99, edit: 99, "in:server": 999 }, baseAt - 3 * DAY_MS);
  await dir.activity.add("ada", { view: 2, edit: 1, "in:server": 40, "out:server": 60 }, baseAt);
  await sql.run("UPDATE users SET avatar = 'https://avatars.githubusercontent.com/u/1', last_seen = 777 WHERE login = 'ada'");
  await sql.run("UPDATE users SET avatar = 'https://evil.example/x.png' WHERE login = 'bob'");
  await sql.run("INSERT INTO users (login, name, role, created, last_seen) VALUES ('zero', 'Zero', 'user', 0, NULL)");
  if ((await asyncErr(() => Effect.runPromise(dir.activity.days(nonAdmin, 3, baseAt))))?.cls !== "NotAllowed")
    return fail("activity.days admin-only");
  if (
    (await asyncErr(() => Effect.runPromise(dir.activity.active(nonAdmin, { days: 3, offset: 0, limit: 5, now: baseAt }))))?.cls !==
    "NotAllowed"
  )
    return fail("activity.active admin-only");
  if (
    (await asyncErr(() => Effect.runPromise(dir.activity.newest(nonAdmin, { days: 3, offset: 0, limit: 5, now: baseAt }))))?.cls !==
    "NotAllowed"
  )
    return fail("activity.newest admin-only");

  const d3 = await Effect.runPromise(dir.activity.days(admin, 3, baseAt));
  if (
    d3.length !== 3 ||
    d3[0]!.day !== dayOf(baseAt) - 2 ||
    d3[0]!.people !== 0 ||
    d3[0]!.views !== 5 ||
    d3[0]!.tokens.own.input !== 10 ||
    d3[0]!.tokens.own.output !== 20 ||
    d3[1]!.views !== 0 ||
    d3[2]!.people !== 1 ||
    d3[2]!.tokens.server.input !== 40 ||
    d3[2]!.tokens.server.output !== 60
  )
    return fail("activity.days 3-day window & anon people exclusion");
  const actPage = await Effect.runPromise(dir.activity.active(admin, { days: 3, offset: 0, limit: 1, now: baseAt }));
  const adaAct = actPage.people[0];
  if (
    actPage.more !== false ||
    actPage.people.length !== 1 ||
    !adaAct ||
    adaAct.name !== "Ada" ||
    adaAct.days !== 1 ||
    adaAct.views !== 2 ||
    adaAct.edits !== 1 ||
    adaAct.tokens !== 100 ||
    adaAct.avatar !== "https://avatars.githubusercontent.com/u/1" ||
    adaAct.lastSeen !== 777
  )
    return fail("activity.active window/counts/safeAvatar/lastSeen");
  const newPage = await Effect.runPromise(dir.activity.newest(admin, { days: 3, offset: 0, limit: 3, now: baseAt }));
  const adaNew = newPage.people.find((p) => p.login === "ada");
  if (
    newPage.more !== false ||
    newPage.people.length !== 3 ||
    !adaNew ||
    adaNew.name !== "Ada" ||
    adaNew.days !== 1 ||
    adaNew.views !== 2 ||
    adaNew.edits !== 1 ||
    adaNew.tokens !== 100 ||
    newPage.people.some((p) => p.login === "zero") ||
    newPage.people.find((p) => p.login === "bob")?.avatar !== null
  )
    return fail("activity.newest window/counts/more/excludes created=0 & strips unsafe avatar");

  // 3. Lists & Directory: scratch view, full dir.add fields (slug/titleSet/slugSet/modified/expires/pages/everyone), find, share/permissionsChanged, keepHealth, removedDomains, homepage at index 0 & end & dedup, search invalid URL / by id / clamping / non-admin, archive uppercase
  const { doc: docA } = await dir.add({
    id: "doca0001",
    owner: "root",
    slug: "custom",
    title: "DocA",
    titleSet: true,
    slugSet: true,
    created: 1_700_000_001_000,
    modified: 1_700_000_005_000,
    expires: 1_800_000_000_000,
    pages: 3,
    everyone: "viewer",
  });
  if (
    docA.slug !== "custom" ||
    !docA.titleSet ||
    !docA.slugSet ||
    docA.modified !== 1_700_000_005_000 ||
    docA.expires !== 1_800_000_000_000 ||
    docA.pages !== 3
  )
    return fail("directory.add preserves slug/titleSet/slugSet/modified/expires/pages");
  const permsA = await dir.permissions(docA.id);
  if (!permsA.some((p) => p.login === "*" && p.role === "viewer")) return fail("directory.add everyone=viewer");
  permNotifs.length = 0;
  await Effect.runPromise(dir.share(admin, docA.id, "ada", "editor"));
  if (!permNotifs.includes(docA.id)) return fail("directory.share fires permissionsChanged");
  await Effect.runPromise(dir.share(admin, docA.id, "ada", null));
  if (
    (await dir.find(docA.id))?.id !== docA.id ||
    (await dir.find("/root/custom"))?.id !== docA.id ||
    (await dir.find(`https://erga.example/d/${docA.id}`))?.id !== docA.id ||
    (await dir.find("http://[bad")) !== null
  )
    return fail("directory.find id/path/url/invalid");
  await dir.keepHealth({ ok: true, version: "1.0", checks: { db: true } }, 555);
  await sql.run("INSERT INTO removed_domains (domain, at) VALUES ('old.example.com', 1)");
  if (JSON.stringify(await dir.removedDomains()) !== JSON.stringify(["old.example.com"])) return fail("removedDomains");
  await dir.forgetRemovedDomain("old.example.com");
  if ((await dir.removedDomains()).length !== 0) return fail("forgetRemovedDomain");

  const { doc: docS } = await dir.add({
    id: "docs0001",
    owner: "root",
    title: "Scratch1",
    titleSet: false,
    slugSet: false,
    scratch: true,
    created: 1_700_000_002_000,
  });
  if (docS.titleSet || docS.slugSet) return fail("directory.add titleSet=false slugSet=false");
  const scratchList = await dir.lists.list("root", { view: "scratch" });
  if (scratchList.length !== 1 || scratchList[0]!.id !== "docs0001") return fail("lists scratch view");
  const dupId = await dir.add({ id: "doca0001", owner: "root", title: "DocA", created: 1_700_000_001_000 });
  if (dupId.doc.id !== docA.id) return fail("directory.add existing id returns existing");
  // Insert homepage older than all docs -> placed at end (`at < 0`)!
  await sql.run(
    "INSERT INTO documents (id, owner, slug, title, created, modified, scratch) VALUES ('home9999', ?1, 'home', 'Home', 100, 100, 0)",
    HOME_OWNER
  );
  const withHomeEnd = await dir.lists.list("root");
  if (withHomeEnd.at(-1)!.id !== "home9999") return fail("lists homepage older than all placed at end");
  // Admin with explicit permission on homepage does NOT duplicate it
  await sql.run("INSERT INTO permissions (doc_id, login, role, granted) VALUES ('home9999', 'root', 'editor', 1)");
  const dedupHome = await dir.lists.list("root");
  if (dedupHome.filter((d) => d.id === "home9999").length !== 1) return fail("lists homepage dedup when permitted");

  if ((await asyncErr(() => Effect.runPromise(dir.lists.search(nonAdmin, ""))))?.cls !== "NotAllowed")
    return fail("lists.search admin-only");
  const badUrlSearch = await Effect.runPromise(dir.lists.search(admin, "http://[invalid", Number.NaN));
  const idSearch = await Effect.runPromise(dir.lists.search(admin, docA.id, 0));
  if (badUrlSearch.total !== 0 || idSearch.documents.length !== 1 || idSearch.documents[0]!.id !== docA.id)
    return fail("lists.search bad URL, id match & limit clamp");
  await Effect.runPromise(dir.lists.archive(docA.id, "ROOT", true));
  if ((await dir.lists.list("root", { view: "archived" })).length !== 1) return fail("lists.archive uppercase login");

  // 4. Sites addresses: exact rule does NOT match subpath (kills endsWith("*")), backslash & control char & lone . / .. in fileOf
  const addr = addressesOf("/exact /dest 301\n/pre/* /out/:splat 302");
  if (redirectOf(addr, "/exact/sub", "") !== null) return fail("exact rule must not match subpath");
  if (redirectOf(addr, "/pre/a/b", "")?.to !== "/out/a/b") return fail("wildcard rule matches subpath");
  const has = (p: string) => p === "ok.txt";
  const okRes = fileOf(has, "/ok.txt");
  if (
    fileOf(has, "/a\\b") !== null ||
    fileOf(has, "/a\x01b") !== null ||
    fileOf(has, "/..") !== null ||
    fileOf(has, "/.") !== null ||
    !okRes ||
    !("file" in okRes) ||
    okRes.file !== "ok.txt"
  )
    return fail("fileOf backslash/control/dot/dotdot/ok");

  return null;
}
