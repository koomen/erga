// Deep boundary checks for people-config-laws.ts:
//   - checkAccountsBoundaries: delegates Users/People to people-accounts-checks.ts + Identities here
//   - checkSettingsBoundaries: server/directory/settings.ts

import * as Effect from "effect/Effect";
import { SIGN_IN_DAYS_MAX } from "../../../gate/core.ts";
import { Directory } from "../../../server/directory/directory.ts";
import { groupsOf, Identities, usernameFrom, vouchedEmails, type Vouched } from "../../../server/directory/identities.ts";
import type { Sql, Statement } from "../../../server/directory/model.ts";
import { ConfigError, deployedSettings, parseDeployed, ServerConfig, SETTINGS, type Settings } from "../../../server/directory/settings.ts";
import { NotAllowed, Users } from "../../../server/directory/users.ts";
import { AGENT_SERVICE_KINDS } from "../../../shared/agent-service.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { assert, checkUsersAndPeopleBoundaries, expectError } from "./people-accounts-checks.ts";

const ROOT = { login: "root", admin: true } as const;
const REAL_DATE_NOW = Date.now;

async function checkIdentitiesBoundaries(failures: string[]): Promise<void> {
  // 1. Pure helpers
  assert(failures, groupsOf(null).length === 0 && groupsOf('{"a":1}').length === 0, "groupsOf null & non-array");
  assert(failures, groupsOf('["g1", 2]').join(",") === "g1,2", "groupsOf array");
  assert(failures, usernameFrom("Élodie@example.com") === "e-lodie", "usernameFrom NFKD");
  assert(
    failures,
    vouchedEmails({
      emails: [
        { email: "A@Example.com", verified: true },
        { email: "a@example.com", verified: true },
        { email: "bad", verified: true },
      ],
    }).join(",") === "a@example.com",
    "vouchedEmails dedup & validate"
  );

  const sql = memory();
  const users = new Users(sql, ["root"]);
  const accessEvents: (string | undefined)[] = [];
  const pageEvents: string[][] = [];
  users.accessChanged = (l) => accessEvents.push(l);
  users.pagesChanged = async (k) => {
    pageEvents.push(k);
  };
  const ids = new Identities(sql, users);

  // 2. usernameProblem exact boundaries (empty, 39 ok, 40 bad, bad chars, reserved, inUse bootstrap)
  assert(failures, (await ids.usernameProblem("   ")) === "Choose a username.", "usernameProblem empty");
  assert(failures, (await ids.usernameProblem("a".repeat(39))) === null, "usernameProblem exact 39 ok");
  assert(failures, (await ids.usernameProblem("a".repeat(40)))?.includes("39"), "usernameProblem 40 rejected");
  assert(failures, (await ids.usernameProblem("bad_char"))?.includes("lowercase"), "usernameProblem bad char");
  assert(failures, (await ids.inUse("ROOT")) === true && (await ids.inUse("free-name")) === false, "inUse bootstrap admin");

  // 3. createAccount: invalid username, duplicate subject, 3 role modes (none, user+waited, admin), name fallback & truncation, batch race error
  const baseV: Vouched = {
    provider: "github",
    subject: "gh-ada",
    handle: "",
    name: "  " + "A".repeat(120),
    emails: [{ email: "ada@example.com", verified: true }],
    groups: ["org:acme"],
    picture: "https://avatars.githubusercontent.com/u/1",
  };
  await expectError(failures, () => Effect.runPromise(ids.createAccount("bad_name", baseV)), NotAllowed, "createAccount invalid username");

  // Mode 1: role="user" + waited row -> access=true, deletes people row, accessChanged(), pagesChanged(["user:ada", "person:55"])
  await sql.run("INSERT INTO people (id, provider, handle, role, created) VALUES (55, 'github', 'ada', 'user', 1)");
  accessEvents.length = 0;
  pageEvents.length = 0;
  const u1 = await Effect.runPromise(ids.createAccount("ada", baseV, { role: "user", waited: 55 }));
  const adaUser = await users.get(u1, { fresh: true });
  assert(
    failures,
    u1 === "ada" &&
      adaUser?.role === "user" &&
      adaUser?.access === true &&
      adaUser?.name === "A".repeat(100) &&
      (await sql.all("SELECT id FROM people WHERE id = 55")).length === 0 &&
      accessEvents.includes(undefined) &&
      pageEvents.some((k) => k.join(",") === "user:ada,person:55"),
    "createAccount role=user + waited"
  );
  // Duplicate subject refused with exact pre-check message (distinguishes L356 from catch L376)
  await expectError(
    failures,
    () => Effect.runPromise(ids.createAccount("ada2", baseV)),
    NotAllowed,
    "createAccount duplicate subject",
    (m) => m.includes("already signs in to an Erga account")
  );

  // Mode 2: role="admin" -> role=admin, access=false, accessChanged(), pagesChanged(["user:boss"])
  accessEvents.length = 0;
  pageEvents.length = 0;
  await Effect.runPromise(
    ids.createAccount(
      "boss",
      { provider: "github", subject: "gh-boss", handle: "boss", name: "   ", emails: [], groups: null, picture: undefined },
      { role: "admin" }
    )
  );
  const bossUser = await users.get("boss", { fresh: true });
  assert(
    failures,
    bossUser?.role === "admin" &&
      bossUser?.access === false &&
      bossUser?.name === "boss" &&
      accessEvents.includes(undefined) &&
      pageEvents.some((k) => k.join(",") === "user:boss"),
    "createAccount role=admin & blank name fallback"
  );

  // Mode 3: no role -> role=user, access=false, NO accessChanged(), pagesChanged(["user:grp"])
  accessEvents.length = 0;
  pageEvents.length = 0;
  await Effect.runPromise(ids.createAccount("grp", { provider: "github", subject: "gh-grp", handle: "grp", name: null, emails: [] }));
  const grpUser = await users.get("grp", { fresh: true });
  assert(
    failures,
    grpUser?.role === "user" &&
      grpUser?.access === false &&
      !accessEvents.includes(undefined) &&
      pageEvents.some((k) => k.join(",") === "user:grp"),
    "createAccount no role skips accessChanged"
  );

  // 4. find(): full hydration (all fields) vs null fields vs partial/orphan eviction
  await sql.run("UPDATE users SET added_by = 'root', added_via = 'web', sessions = 900 WHERE login = 'ada'");
  users.forget("ada");
  const fFull = await ids.find("github", "gh-ada");
  const uFull = await users.get("ada");
  assert(
    failures,
    fFull != null &&
      fFull.handle === null &&
      fFull.lastUsed != null &&
      fFull.sessionsEnded === 900 &&
      fFull.groups.join(",") === "org:acme" &&
      uFull?.name === "A".repeat(100) &&
      uFull?.access === true &&
      uFull?.addedBy === "root" &&
      uFull?.addedVia === "web" &&
      uFull?.lastSeen != null &&
      uFull?.avatar === "https://avatars.githubusercontent.com/u/1" &&
      uFull?.ended === 900,
    "identities.find full hydration"
  );

  await sql.run(
    "UPDATE users SET access = NULL, added_by = NULL, added_via = NULL, last_seen = NULL, avatar = NULL, sessions = 0 WHERE login = 'ada'"
  );
  await sql.run("UPDATE identities SET last_used = NULL WHERE provider = 'github' AND subject = 'gh-ada'");
  users.forget("ada");
  const fNull = await ids.find("github", "gh-ada");
  const uNull = await users.get("ada");
  assert(
    failures,
    fNull != null &&
      fNull.lastUsed === null &&
      fNull.sessionsEnded === 0 &&
      uNull?.access === false &&
      uNull?.addedBy === null &&
      uNull?.addedVia === null &&
      uNull?.lastSeen === null &&
      uNull?.avatar === null &&
      uNull?.ended === 0,
    "identities.find null fallbacks"
  );

  // Synthetic mock sql for partial JOIN rows (u_name=null fallback, u_role=null orphan, u_created=null orphan) & batch error
  const makePartialIds = (row: Record<string, unknown>) =>
    new Identities(
      {
        ...sql,
        all: async <T>() => [row as T],
        batch: async () => {
          throw new Error("UNIQUE constraint failed");
        },
      },
      users
    );
  const pNameNull = makePartialIds({
    provider: "github",
    subject: "s",
    login: "ada",
    handle: null,
    created: 1,
    last_used: null,
    u_login: "ada",
    u_name: null,
    u_role: "user",
    u_created: 1,
    u_sessions: null,
  });
  const fPartial = await pNameNull.find("github", "s");
  assert(failures, fPartial?.sessionsEnded === 0 && (await users.get("ada"))?.name === "ada", "find u_name/u_sessions null fallback");

  for (const partial of [
    { u_login: "ada", u_role: null, u_created: 1 },
    { u_login: "ada", u_role: "user", u_created: null },
  ]) {
    accessEvents.length = 0;
    const pOrph = makePartialIds({
      provider: "github",
      subject: "s",
      login: "ada",
      handle: null,
      created: 1,
      last_used: null,
      ...partial,
    });
    await pOrph.find("github", "s");
    assert(failures, accessEvents.includes("ada"), "find partial row evicts via else branch");
  }

  // 5. link: idempotent same account, second provider for byLogin (>1 identity), duplicate provider refused, null groups/handle
  const vAdaG: Vouched = {
    provider: "google",
    subject: "g-ada",
    handle: "ada@example.com",
    name: "Ada",
    emails: [],
    groups: null,
    picture: undefined,
  };
  await Effect.runPromise(ids.link("ada", vAdaG));
  await Effect.runPromise(ids.link("ada", vAdaG)); // idempotent
  await expectError(
    failures,
    () => Effect.runPromise(ids.link("ada", { ...vAdaG, subject: "g-ada-2" })),
    NotAllowed,
    "link duplicate provider refused",
    (m) => m.includes("already signs in with another")
  );
  const mapByLogin = await ids.byLogin();
  assert(failures, mapByLogin.get("ada")?.length === 2, "byLogin keeps multiple identities per login");
  assert(failures, (await ids.find("google", "g-ada"))?.groups.length === 0, "link null groups stores []");

  // 6. used: preserves handle & groups when empty/null; replaces when provided; clears avatar on undefined picture
  await ids.used({ provider: "github", subject: "gh-ada", handle: "", groups: null, picture: undefined });
  const afterU1 = await ids.find("github", "gh-ada");
  assert(
    failures,
    afterU1?.groups.join(",") === "org:acme" && (await users.get("ada"))?.avatar === null,
    "used preserves groups when null & clears avatar on undefined"
  );
  await ids.used({
    provider: "github",
    subject: "gh-ada",
    handle: "AdaNew",
    groups: ["org:new"],
    picture: "https://avatars.githubusercontent.com/u/2",
  });
  const afterU2 = await ids.find("github", "gh-ada");
  assert(
    failures,
    afterU2?.handle === "AdaNew" &&
      afterU2?.groups.join(",") === "org:new" &&
      (await users.get("ada"))?.avatar === "https://avatars.githubusercontent.com/u/2",
    "used updates handle, groups, avatar"
  );

  // 7. suggest: fallback to name, both empty -> "", all 49 slots taken -> "" (kills i < 50 -> i <= 50)
  assert(failures, (await ids.suggest({ handle: "@@@", name: "Grace Hopper" })) === "grace-hopper", "suggest falls back to name");
  assert(failures, (await ids.suggest({ handle: "@@@", name: null })) === "", "suggest both empty -> ''");
  const stmts: Statement[] = [["INSERT INTO users (login, name, role, created) VALUES ('full', 'F', 'user', 1)"]];
  for (let i = 2; i <= 49; i++) {
    stmts.push(["INSERT INTO users (login, name, role, created) VALUES (?1, 'F', 'user', 1)", `full${i}`]);
  }
  await sql.batch(stmts);
  assert(failures, (await ids.suggest({ handle: "full", name: "Full" })) === "", "suggest stops at 49 (never returns full50)");
}

export async function checkAccountsBoundaries(): Promise<string | null> {
  const failures: string[] = [];
  await checkUsersAndPeopleBoundaries(failures);
  await checkIdentitiesBoundaries(failures);
  return failures.length ? failures.join("; ") : null;
}

export async function checkSettingsBoundaries(): Promise<string | null> {
  const failures: string[] = [];

  // 1. All SETTINGS parsers: valid edge boundaries + invalid inputs
  assert(failures, SETTINGS.delete_docs_after_hours.parse(" NEVER ") === null, "delete_docs_after_hours never");
  assert(failures, SETTINGS.delete_docs_after_hours.parse(1) === 1, "delete_docs_after_hours min 1");
  assert(failures, SETTINGS.delete_docs_after_hours.parse(24 * 365) === 24 * 365, "delete_docs_after_hours max");
  await expectError(failures, () => SETTINGS.delete_docs_after_hours.parse(24 * 365 + 1), ConfigError, "delete_docs_after_hours > max");
  await expectError(failures, () => SETTINGS.delete_docs_after_hours.parse(1.5), ConfigError, "delete_docs_after_hours float");
  await expectError(failures, () => SETTINGS.delete_docs_after_hours.parse("24"), ConfigError, "delete_docs_after_hours string");

  assert(failures, SETTINGS.max_file_mb.parse(1) === 1 && SETTINGS.max_file_mb.parse(500) === 500, "max_file_mb bounds");
  await expectError(failures, () => SETTINGS.max_file_mb.parse(501), ConfigError, "max_file_mb > 500");
  await expectError(failures, () => SETTINGS.max_file_mb.parse(1.5), ConfigError, "max_file_mb float");
  await expectError(failures, () => SETTINGS.max_file_mb.parse("10"), ConfigError, "max_file_mb string");

  assert(failures, SETTINGS.max_project_gb.parse(1) === 1 && SETTINGS.max_project_gb.parse(1000) === 1000, "max_project_gb bounds");
  await expectError(failures, () => SETTINGS.max_project_gb.parse(0), ConfigError, "max_project_gb < 1");

  assert(failures, SETTINGS.document_llm_daily_usd.parse(0) === 0, "document_llm_daily_usd min 0");
  assert(failures, SETTINGS.document_llm_daily_usd.parse(100_000) === 100_000, "document_llm_daily_usd max 100000");
  await expectError(failures, () => SETTINGS.document_llm_daily_usd.parse(100_001), ConfigError, "document_llm_daily_usd > max");
  await expectError(failures, () => SETTINGS.document_llm_daily_usd.parse(Number.NaN), ConfigError, "document_llm_daily_usd NaN");
  await expectError(failures, () => SETTINGS.document_llm_daily_usd.parse("5"), ConfigError, "document_llm_daily_usd string");

  assert(
    failures,
    SETTINGS.document_llm_max_tokens.parse(1) === 1 && SETTINGS.document_llm_max_tokens.parse(32_000) === 32_000,
    "document_llm_max_tokens bounds"
  );
  await expectError(failures, () => SETTINGS.document_llm_max_tokens.parse(32_001), ConfigError, "document_llm_max_tokens > max");

  assert(failures, SETTINGS.document_llm_models.parse(["haiku"]).join(",") === "haiku", "modelList array");
  await expectError(failures, () => SETTINGS.document_llm_models.parse(123), ConfigError, "modelList non-array");
  await expectError(failures, () => SETTINGS.document_llm_models.parse([123]), ConfigError, "modelList non-string element");

  assert(failures, SETTINGS.usernames.parse(" GITHUB ") === "github" && SETTINGS.usernames.parse("choose") === "choose", "usernames valid");
  await expectError(
    failures,
    () => SETTINGS.usernames.parse(123),
    ConfigError,
    "usernames non-string",
    (m) => m.includes(", ")
  );

  assert(
    failures,
    SETTINGS.sign_in_days.parse(1) === 1 && SETTINGS.sign_in_days.parse(SIGN_IN_DAYS_MAX) === SIGN_IN_DAYS_MAX,
    "sign_in_days bounds"
  );
  await expectError(failures, () => SETTINGS.sign_in_days.parse(0), ConfigError, "sign_in_days < 1");

  assert(failures, SETTINGS.agent_keys.parse(" SERVER ") === "server" && SETTINGS.agent_keys.parse("own") === "own", "agent_keys valid");
  await expectError(failures, () => SETTINGS.agent_keys.parse(123), ConfigError, "agent_keys non-string");

  assert(
    failures,
    SETTINGS.agent_daily_tokens.parse(null) === null &&
      SETTINGS.agent_daily_tokens.parse(" OFF ") === null &&
      SETTINGS.agent_daily_tokens.parse(" no limit ") === null &&
      SETTINGS.agent_daily_tokens.parse(" NONE ") === null &&
      SETTINGS.agent_daily_tokens.parse(1) === 1 &&
      SETTINGS.agent_daily_tokens.parse(100_000_000_000) === 100_000_000_000,
    "agent_daily_tokens valid"
  );
  await expectError(failures, () => SETTINGS.agent_daily_tokens.parse(100_000_000_001), ConfigError, "agent_daily_tokens > max");
  await expectError(failures, () => SETTINGS.agent_daily_tokens.parse(1.5), ConfigError, "agent_daily_tokens float");
  await expectError(failures, () => SETTINGS.agent_daily_tokens.parse("bad"), ConfigError, "agent_daily_tokens string");

  assert(
    failures,
    SETTINGS.embedded_agent.parse(" BUILTIN ") === "builtin" && SETTINGS.embedded_agent.parse("service") === "service",
    "embedded_agent valid"
  );
  await expectError(
    failures,
    () => SETTINGS.embedded_agent.parse("bad"),
    ConfigError,
    "embedded_agent bad",
    (m) => m.includes(", ")
  );
  await expectError(failures, () => SETTINGS.embedded_agent.parse(123), ConfigError, "embedded_agent non-string");

  const firstKind = AGENT_SERVICE_KINDS[0]!;
  assert(failures, SETTINGS.agent_service_kind.parse(` ${firstKind.toUpperCase()} `) === firstKind, "agent_service_kind valid");
  await expectError(failures, () => SETTINGS.agent_service_kind.parse("bad"), ConfigError, "agent_service_kind bad");
  await expectError(failures, () => SETTINGS.agent_service_kind.parse(123), ConfigError, "agent_service_kind non-string");

  assert(
    failures,
    SETTINGS.agent_service_url.parse(null) === "" &&
      SETTINGS.agent_service_url.parse("") === "" &&
      SETTINGS.agent_service_url.parse("https://agents.example.com") === "https://agents.example.com",
    "agent_service_url valid"
  );
  await expectError(failures, () => SETTINGS.agent_service_url.parse(123), ConfigError, "agent_service_url non-string");
  await expectError(
    failures,
    () => SETTINGS.agent_service_url.parse("https://agents.example.com/path"),
    ConfigError,
    "agent_service_url path"
  );

  assert(
    failures,
    SETTINGS.agent_service_name.parse(null) === "" && SETTINGS.agent_service_name.parse("My Service") === "My Service",
    "agent_service_name valid"
  );
  await expectError(failures, () => SETTINGS.agent_service_name.parse(123), ConfigError, "agent_service_name non-string");
  await expectError(failures, () => SETTINGS.agent_service_name.parse("a".repeat(61)), ConfigError, "agent_service_name too long");

  // The connect address is a page of a site, on https (or this machine): the pane sends the person's browser to it.
  assert(
    failures,
    SETTINGS.agent_service_connect.parse(null) === "" &&
      SETTINGS.agent_service_connect.parse("") === "" &&
      SETTINGS.agent_service_connect.parse(" https://agents.example.com/connect/erga ") === "https://agents.example.com/connect/erga" &&
      SETTINGS.agent_service_connect.parse("http://localhost:4792/connect") === "http://localhost:4792/connect" &&
      SETTINGS.agent_service_connect.parse("http://127.0.0.1:4792/connect") === "http://127.0.0.1:4792/connect",
    "agent_service_connect valid"
  );
  await expectError(failures, () => SETTINGS.agent_service_connect.parse(123), ConfigError, "agent_service_connect non-string");
  for (const bad of [
    "javascript:alert(1)",
    "http://agents.example.com/connect",
    "/connect/erga",
    "https://user@agents.example.com/connect",
    "https://user:pw@agents.example.com/connect",
    "https://:pw@agents.example.com/connect",
    `https://agents.example.com/${"c".repeat(280)}`,
  ])
    await expectError(
      failures,
      () => SETTINGS.agent_service_connect.parse(bad),
      ConfigError,
      `agent_service_connect refuses ${bad.slice(0, 40)}`
    );
  assert(
    failures,
    SETTINGS.agent_service_connect.parse(`https://agents.example.com/${"c".repeat(273)}`).length == 300,
    "agent_service_connect takes 300 characters"
  );

  assert(
    failures,
    SETTINGS.agent_service_logo.parse(null) === "" &&
      SETTINGS.agent_service_logo.parse("https://agents.example.com/logo.svg") === "https://agents.example.com/logo.svg",
    "agent_service_logo valid"
  );
  await expectError(failures, () => SETTINGS.agent_service_logo.parse(123), ConfigError, "agent_service_logo non-string");
  await expectError(failures, () => SETTINGS.agent_service_logo.parse("javascript:alert(1)"), ConfigError, "agent_service_logo bad scheme");

  // 2. deployedSettings & parseDeployed edge errors
  await expectError(failures, () => deployedSettings(null as never), ConfigError, "deployedSettings(null)");
  await expectError(failures, () => deployedSettings("str" as never), ConfigError, "deployedSettings(string)");
  await expectError(
    failures,
    () => deployedSettings({ toString: 1 }),
    ConfigError,
    "deployedSettings proto key",
    (m) => m.includes(", ")
  );
  assert(failures, Object.keys(parseDeployed("   ")).length === 0, "parseDeployed whitespace -> {}");

  // 3. ServerConfig with custom settings (minimal vs full metadata), changed callback (+ throwing changed), ofRow, entry, set, reset, history, record, TTL, Interleaved retry
  let fakeNow = 1_800_000_000_000;
  Date.now = () => fakeNow;
  try {
    const sql = memory();
    const users = new Users(sql, ["root"]);
    const pages: string[][] = [];
    users.pagesChanged = async (k) => {
      pages.push(k);
    };
    const custom: Settings = {
      bare: {
        default: 10,
        parse: (v) => {
          if (typeof v !== "number") throw new ConfigError({ message: "must be number" });
          return v;
        },
      },
      rich: {
        label: "Rich",
        description: "Desc",
        values: "Vals",
        choices: ["a", "b"],
        placeholder: "a",
        default: "a",
        parse: (v) => {
          if (v !== "a" && v !== "b") throw new ConfigError({ message: "must be a or b" });
          return v;
        },
      },
      locked_k: {
        default: 1,
        parse: (v) => {
          if (typeof v !== "number") throw new ConfigError({ message: "must be number" });
          return v;
        },
      },
    };
    const changedCalls: [string, string][] = [];
    let throwInChanged = false;
    const cfg = new ServerConfig(sql, users, {
      settings: custom,
      locked: { locked_k: 99 },
      defaults: { bare: 20 },
      changed: async (k, by) => {
        changedCalls.push([k, by.login]);
        if (throwInChanged) throw new Error("hook-boom");
      },
    });

    // Optional metadata fields omitted on bare, present on rich
    const eBare = await Effect.runPromise(cfg.entry("bare"));
    assert(
      failures,
      eBare.value === 20 &&
        eBare.source === "default" &&
        eBare.locked === false &&
        !("description" in eBare) &&
        !("values" in eBare) &&
        !("label" in eBare) &&
        !("choices" in eBare) &&
        !("placeholder" in eBare),
      "entry omits undefined metadata & applies custom default"
    );
    const eRich = await Effect.runPromise(cfg.entry("rich"));
    assert(
      failures,
      eRich.description === "Desc" &&
        eRich.values === "Vals" &&
        eRich.label === "Rich" &&
        eRich.choices?.join(",") === "a,b" &&
        eRich.placeholder === "a",
      "entry includes present metadata"
    );
    const eLocked = await Effect.runPromise(cfg.entry("locked_k"));
    assert(failures, eLocked.locked === true && eLocked.source === "locked" && eLocked.deployed === 99, "entry locked fields");

    // Unknown & prototype setting refused
    await expectError(
      failures,
      () => Effect.runPromise(cfg.entry("no_such")),
      ConfigError,
      "entry unknown key",
      (m) => m.includes(", ")
    );
    await expectError(failures, () => Effect.runPromise(cfg.entry("toString")), ConfigError, "entry proto key");

    // set() with via/grant & without via/grant, return value, changed hook (incl. throwing hook), reset() changelog flag, idempotent set/reset
    const setRes = await Effect.runPromise(cfg.set({ login: "ROOT", admin: true, via: "their agent", grant: "g-set" }, "bare", 30));
    assert(
      failures,
      setRes != null &&
        setRes.value === 30 &&
        setRes.source === "set" &&
        setRes.locked === false &&
        setRes.updatedVia === "their agent" &&
        changedCalls.length === 1 &&
        changedCalls[0]![0] === "bare",
      "set returns ConfigEntry, stores updatedVia, fires changed"
    );
    // Set without via -> updatedVia === null; throwing changed hook does not fail set()
    const realLog = console.log;
    console.log = () => {};
    throwInChanged = true;
    const setRes2 = await Effect.runPromise(cfg.set(ROOT, "bare", 40));
    throwInChanged = false;
    console.log = realLog;
    assert(failures, setRes2.value === 40 && setRes2.updatedVia === null, "set without via & throwing changed still succeeds");
    // Reset returns entry, logs reset:true with via/grant
    const resetRes = await Effect.runPromise(cfg.reset({ login: "root", admin: true, via: "reset-via", grant: "g-rst" }, "bare"));
    assert(failures, resetRes != null && resetRes.value === 20 && resetRes.source === "default", "reset returns default ConfigEntry");

    // Corrupt stored row in SQL falls back to default on entry()
    await sql.run("INSERT OR REPLACE INTO server_config (key, value, updated) VALUES ('bare', '{corrupt', 1)");
    cfg.forget();
    const eCorrupt = await Effect.runPromise(cfg.entry("bare"));
    assert(failures, eCorrupt.source === "default" && eCorrupt.value === 20, "entry corrupt row falls back to default");
    await sql.run("DELETE FROM server_config WHERE key = 'bare'");
    cfg.forget();

    // history(): via, grantId, legacy change.via fallback, corrupt JSON changes, explicit limit & before vs Infinity
    await sql.run(
      `INSERT INTO server_config_versions (at, by, changes, via, grant_id) VALUES (10, 'root', '[{"key":"bare","from":1,"to":2,"via":"legacy-via"}]', NULL, NULL)`
    );
    await sql.run(`INSERT INTO server_config_versions (at, by, changes, via, grant_id) VALUES (11, 'root', '{bad-json', NULL, NULL)`);
    const histAll = await Effect.runPromise(cfg.history(ROOT));
    const vSet = histAll.versions.find((v) => v.grantId === "g-set");
    const vReset = histAll.versions.find((v) => v.grantId === "g-rst");
    const vNoVia = histAll.versions.find((v) => v.changes[0]?.to === 40);
    const vLegacy = histAll.versions.find((v) => v.via === "legacy-via");
    const vCorrupt = histAll.versions.find((v) => v.at === 11);
    assert(
      failures,
      vSet != null &&
        vSet.via === "their agent" &&
        vSet.changes.length === 1 &&
        !("reset" in vSet.changes[0]!) &&
        vReset != null &&
        vReset.via === "reset-via" &&
        vReset.changes[0]?.reset === true &&
        vNoVia != null &&
        !("via" in vNoVia) &&
        !("grantId" in vNoVia) &&
        vLegacy != null &&
        vCorrupt != null &&
        vCorrupt.changes.length === 0,
      "history via/grantId/reset/legacy-via/corrupt-json"
    );
    const histLim = await Effect.runPromise(cfg.history(ROOT, { limit: 2 }));
    const histInf = await Effect.runPromise(cfg.history(ROOT, { before: Number.POSITIVE_INFINITY, limit: 2 }));
    const histNanBef = await Effect.runPromise(cfg.history(ROOT, { before: Number.NaN, limit: 2 }));
    const histBef = await Effect.runPromise(cfg.history(ROOT, { before: histAll.versions[0]!.n, limit: 10 }));
    assert(
      failures,
      histLim.versions.length === 2 &&
        histInf.versions.length === 2 &&
        histNanBef.versions.length === 2 &&
        histBef.versions.every((v) => v.n < histAll.versions[0]!.n) &&
        histBef.versions.length === histAll.total - 1,
      "history limit & finite vs infinite/NaN before"
    );

    // record(): empty changes no-op, non-signIn pagesChanged([]), signIn pagesChanged(["auth:github", "auth:google"])
    const totalBefore = (await Effect.runPromise(cfg.history(ROOT))).total;
    pages.length = 0;
    await cfg.record("root", []);
    assert(failures, (await Effect.runPromise(cfg.history(ROOT))).total === totalBefore && pages.length === 0, "record([]) is no-op");
    await cfg.record("root", [{ key: "user", from: null, to: null, user: { login: "a", event: "added" } }]);
    assert(failures, pages.length === 1 && pages[0]!.length === 0, "record non-signIn calls pagesChanged([])");
    pages.length = 0;
    await cfg.record("root", [{ key: "sign-in", from: null, to: null, signIn: { provider: "github", event: "set" } }]);
    assert(failures, pages.length === 1 && pages[0]!.join(",") === "auth:github,auth:google", "record signIn notifies auth cards");

    // table() exact 10s TTL (< vs <=) & fresh:true
    await Effect.runPromise(cfg.set(ROOT, "bare", 55)); // warms cache via entry() at fakeNow
    await sql.run("UPDATE server_config SET value = '77' WHERE key = 'bare'");
    fakeNow += 9_999;
    assert(failures, (await cfg.get("bare")) === 55, "ServerConfig cache hit at dt=9999");
    assert(failures, (await cfg.get("bare", { fresh: true })) === 77, "ServerConfig fresh:true bypasses cache");
    await sql.run("UPDATE server_config SET value = '88' WHERE key = 'bare'");
    fakeNow += 10_000;
    assert(failures, (await cfg.get("bare")) === 88, "ServerConfig cache expires at exact dt=10000");

    // write() Interleaved retry: 1 transient drop succeeds on retry; persistent drop throws ConfigError
    let dropBatches = 1;
    const flakySql: Sql = {
      ...sql,
      batch: async (stmts: Statement[]) => {
        if (dropBatches > 0) {
          dropBatches--;
          return;
        }
        return sql.batch(stmts);
      },
    };
    const flakyCfg = new ServerConfig(flakySql, users, { settings: custom });
    const retried = await Effect.runPromise(flakyCfg.set(ROOT, "bare", 123));
    assert(failures, retried.value === 123 && dropBatches === 0, "write retries once on Interleaved");
    dropBatches = 10;
    await expectError(
      failures,
      () => Effect.runPromise(flakyCfg.set(ROOT, "bare", 124)),
      ConfigError,
      "write gives up after 5 Interleaved attempts",
      (m) => m.includes("too often")
    );
    assert(failures, dropBatches === 5, "write tries five times in all");
    // Non-Interleaved error from sql.batch must NOT be wrapped into ConfigError
    const brokenCfg = new ServerConfig(
      {
        ...sql,
        batch: async () => {
          throw new RangeError("disk-full");
        },
      },
      users,
      { settings: custom }
    );
    await expectError(
      failures,
      () => Effect.runPromise(brokenCfg.set(ROOT, "bare", 125)),
      RangeError,
      "write rethrows non-Interleaved error",
      (m) => m === "disk-full"
    );
  } finally {
    Date.now = REAL_DATE_NOW;
  }

  // Also cover Directory standalone default ServerConfig options (undefined settings/changed)
  const dir = new Directory(memory(), { admins: ["root"] });
  assert(failures, (await dir.config.get("max_file_mb")) === 100, "default Directory ServerConfig works");

  return failures.length ? failures.join("; ") : null;
}
