// Deep boundary checks for people-config-laws.ts:
//   - checkUsersAndPeopleBoundaries: server/directory/{users,people}.ts

import * as Effect from "effect/Effect";
import type { Param, Sql } from "../../../server/directory/model.ts";
import { Identities } from "../../../server/directory/identities.ts";
import { People, personHandle } from "../../../server/directory/people.ts";
import { LOCKED, NotAllowed, NotFound, roleValue, type User, Users } from "../../../server/directory/users.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";

const ROOT = { login: "root", admin: true } as const;
const REAL_DATE_NOW = Date.now;

export function assert(failures: string[], cond: unknown, label: string): void {
  if (!cond) failures.push(label);
}

export async function expectError<E extends Error>(
  failures: string[],
  fn: () => unknown | Promise<unknown>,
  ctor: new (...args: never[]) => E,
  label: string,
  checkMsg?: (msg: string) => boolean
): Promise<void> {
  try {
    await fn();
    failures.push(`${label}: did not throw`);
  } catch (e) {
    if (!(e instanceof ctor)) {
      failures.push(`${label}: wrong error ${e instanceof Error ? e.constructor.name : String(e)}`);
      return;
    }
    if (checkMsg && !checkMsg(e.message)) failures.push(`${label}: unexpected message "${e.message}"`);
  }
}

async function checkUsersBoundaries(failures: string[]): Promise<void> {
  // 1. roleValue & bootstrap admin constructor normalization
  assert(failures, Effect.runSync(roleValue(" ADMIN ")) === "admin" && Effect.runSync(roleValue("user")) === "user", "roleValue valid");
  await expectError(
    failures,
    () => Effect.runSync(roleValue(null)),
    NotAllowed,
    "roleValue(null)",
    (m) => m.length > 0
  );
  await expectError(
    failures,
    () => Effect.runSync(roleValue(undefined)),
    NotAllowed,
    "roleValue(undefined)",
    (m) => m.length > 0
  );

  const sql = memory();
  let fakeNow = 1_800_000_000_000;
  Date.now = () => fakeNow;
  try {
    let sqlReads = 0;
    const trackedSql: Sql = {
      ...sql,
      all: <T>(q: string, ...p: Param[]) => {
        sqlReads++;
        return sql.all<T>(q, ...p);
      },
    };
    const users = new Users(trackedSql, ["  Root  ", "", "   ", "zzboot", "aaboot"]);
    const accessEvents: (string | undefined)[] = [];
    const pageEvents: string[][] = [];
    users.accessChanged = (login) => accessEvents.push(login);
    users.pagesChanged = async (keys) => {
      pageEvents.push(keys);
    };

    assert(failures, users.isBootstrapAdmin("ROOT") && !users.isBootstrapAdmin("") && !users.isBootstrapAdmin("ada"), "isBootstrapAdmin");

    // 2. hasAdmin with bootstrap admins returns true without querying SQL
    sqlReads = 0;
    assert(failures, (await users.hasAdmin()) === true && sqlReads === 0, "hasAdmin short-circuits with bootstrap admins");

    // 3. Users.get exact 10s TTL (< vs <=) & fresh bypass & accessChanged
    await Effect.runPromise(users.add(ROOT, "ada", { role: "user", name: "Ada" }));
    await users.get("ada"); // warm cache at fakeNow
    await sql.run("UPDATE users SET name = 'AdaSQL' WHERE login = 'ada'");
    fakeNow += 9_999;
    assert(failures, (await users.get("ada"))?.name === "Ada", "Users.get cached at dt=9999");
    accessEvents.length = 0;
    assert(failures, (await users.get("ada", { fresh: true }))?.name === "AdaSQL", "Users.get fresh bypasses cache");
    assert(failures, accessEvents.length === 1 && accessEvents[0] === "ada", "Users.get fresh calls accessChanged");
    await sql.run("UPDATE users SET name = 'AdaExpired' WHERE login = 'ada'");
    fakeNow += 10_000;
    assert(failures, (await users.get("ada"))?.name === "AdaExpired", "Users.get expires at exact dt=10000");

    // 4. Users.allowed: cached positive hit vs cached negative re-read vs gate retry with { fresh: true }
    let gateCalls: { login: string; fresh?: boolean }[] = [];
    let gatePolicy: (u: { login: string }, fresh?: boolean) => boolean = () => true;
    users.gate = async (u, opts) => {
      gateCalls.push({ login: u.login, fresh: opts?.fresh });
      return gatePolicy(u, opts?.fresh);
    };
    sqlReads = 0;
    gateCalls = [];
    assert(
      failures,
      (await users.allowed("ada")) === true && sqlReads === 0 && gateCalls.length === 1 && gateCalls[0]!.fresh === undefined,
      "allowed cached positive hit"
    );

    // Cached null miss -> row inserted in SQL -> allowed re-reads fresh and returns true!
    assert(failures, (await users.get("latecomer")) === null, "cache null for latecomer");
    await sql.run("INSERT INTO users (login, name, role, access, created) VALUES ('latecomer', 'Late', 'user', 'user', 1)");
    assert(failures, (await users.allowed("latecomer")) === true, "allowed re-reads fresh after cached null");
    assert(failures, (await users.allowed("never-exists")) === false, "allowed false for missing user");

    // Gate refuses cached user, admits on fresh retry with { fresh: true }
    gateCalls = [];
    gatePolicy = (_u, fresh) => Boolean(fresh);
    assert(
      failures,
      (await users.allowed("ada")) === true && gateCalls.length === 2 && gateCalls[0]!.fresh === undefined && gateCalls[1]!.fresh === true,
      "allowed retries gate with fresh:true"
    );
    gatePolicy = () => false;
    assert(failures, (await users.allowed("ada")) === false, "allowed false when fresh gate refuses");
    gatePolicy = () => true;

    // 5. rememberRow exact change detection & return value + evictBefore exact < vs <=
    const rem1 = users.rememberRow({
      login: "ada",
      name: "AdaRem",
      role: "user",
      access: "user",
      created: 10,
      added_by: "root",
      added_via: "their agent",
      last_seen: 1234,
      avatar: null,
      sessions: 500,
    });
    assert(
      failures,
      rem1 != null && rem1.login === "ada" && rem1.addedVia === "their agent" && rem1.lastSeen === 1234 && rem1.ended === 500,
      "rememberRow returns full User"
    );
    // Identical ended/role/access -> must NOT fire accessChanged!
    accessEvents.length = 0;
    users.rememberRow({
      login: "ada",
      name: "AdaRem2",
      role: "user",
      access: "user",
      created: 10,
      added_by: "root",
      added_via: null,
      last_seen: null,
      avatar: null,
      sessions: 500,
    });
    assert(failures, accessEvents.length === 0, "rememberRow unchanged does not evict access");
    const cachedNullFields = await users.get("ada");
    assert(failures, cachedNullFields?.addedVia === null && cachedNullFields?.lastSeen === null, "fromRow null added_via & last_seen");

    // Higher ended -> fires accessChanged
    users.rememberRow({
      login: "ada",
      name: "AdaRem2",
      role: "user",
      access: "user",
      created: 10,
      added_by: null,
      added_via: null,
      last_seen: null,
      avatar: null,
      sessions: 501,
    });
    assert(failures, accessEvents.length === 1 && accessEvents[0] === "ada", "rememberRow higher ended evicts");

    // Role change -> fires accessChanged
    accessEvents.length = 0;
    users.rememberRow({
      login: "ada",
      name: "AdaRem2",
      role: "admin",
      access: "user",
      created: 10,
      added_by: null,
      added_via: null,
      last_seen: null,
      avatar: null,
      sessions: 501,
    });
    assert(failures, accessEvents.length === 1, "rememberRow role change evicts");

    // Access change -> fires accessChanged
    accessEvents.length = 0;
    users.rememberRow({
      login: "ada",
      name: "AdaRem2",
      role: "admin",
      access: null,
      created: 10,
      added_by: null,
      added_via: null,
      last_seen: null,
      avatar: null,
      sessions: 501,
    });
    assert(failures, accessEvents.length === 1, "rememberRow access change evicts");

    // evictBefore exact boundary (<= does not evict, > evicts)
    await sql.run("UPDATE users SET name = 'AfterEvictBefore', sessions = 501 WHERE login = 'ada'");
    accessEvents.length = 0;
    users.evictBefore("ADA", 501);
    assert(failures, accessEvents.length === 0 && (await users.get("ada"))?.name === "AdaRem2", "evictBefore equal does not evict");
    users.evictBefore("ADA", 500);
    assert(failures, accessEvents.length === 0 && (await users.get("ada"))?.name === "AdaRem2", "evictBefore lower does not evict");
    users.evictBefore("ADA", 502);
    assert(failures, accessEvents.length === 1 && (await users.get("ada"))?.name === "AfterEvictBefore", "evictBefore greater evicts");
    accessEvents.length = 0;
    users.evictBefore("unknown-login", 999);
    assert(failures, accessEvents.length === 0, "evictBefore unknown login no-op");

    // 6. endSessions default now + accessChanged
    accessEvents.length = 0;
    await users.endSessions("ADA");
    assert(failures, accessEvents.includes("ada") && (await users.get("ada"))?.ended === fakeNow, "endSessions updates sessions & evicts");

    // 7. signedIn: unknown cached null fresh-lookup, missing null, gate retry, 5-min throttle, background, bootstrap first sign-in, create:true, 100-char name truncation
    assert(failures, (await users.get("ghost-wait")) === null, "warm negative cache for ghost-wait");
    assert(failures, (await users.signedIn("ghost-wait", "Ghost")) === null, "signedIn unknown returns null");
    await sql.run("INSERT INTO users (login, name, role, access, created) VALUES ('ghost-wait', 'Ghost', 'user', 'user', 1)");
    const foundGhost = await users.signedIn("ghost-wait", "Ghost");
    assert(failures, foundGhost != null && foundGhost.login === "ghost-wait", "signedIn refreshes cached null miss");

    // Gate denies first then allows on fresh retry (verify fresh:true passed!), vs denies both
    gateCalls = [];
    gatePolicy = (_u, fresh) => Boolean(fresh);
    assert(
      failures,
      (await users.signedIn("ghost-wait", "Ghost")) != null && gateCalls.at(-1)?.fresh === true,
      "signedIn retries gate with fresh:true"
    );
    gatePolicy = () => false;
    assert(failures, (await users.signedIn("ghost-wait", "Ghost")) === null, "signedIn returns null when fresh gate denies");
    // The row too is read again after a refusal: what another isolate wrote since counts at once.
    await sql.run("UPDATE users SET role = 'admin' WHERE login = 'ghost-wait'");
    gatePolicy = (u) => (u as User).role === "admin";
    assert(
      failures,
      (await users.signedIn("ghost-wait", "Ghost"))?.role === "admin",
      "signedIn reads the row again after the gate refused the one remembered"
    );
    await sql.run("UPDATE users SET role = 'user' WHERE login = 'ghost-wait'");
    gatePolicy = () => true;

    // Cold Users instance respects user.lastSeen when seenAt is empty, and respects seenAt when DB last_seen is NULL
    await sql.run("UPDATE users SET last_seen = ?1 WHERE login = 'ghost-wait'", fakeNow);
    const coldUsers = new Users(sql, ["root"]);
    const warmAt = fakeNow;
    fakeNow += 5 * 60_000 - 1; // dt = 299,999 < 300,000 -> throttled by user.lastSeen!
    const coldThrottled = await coldUsers.signedIn("ghost-wait", "Ghost");
    const [rowCold] = await sql.all<{ last_seen: number }>("SELECT last_seen FROM users WHERE login = 'ghost-wait'");
    assert(
      failures,
      coldThrottled?.lastSeen === warmAt && rowCold?.last_seen === warmAt,
      "signedIn throttles via user.lastSeen when seenAt empty"
    );

    // Fast path 5-minute SEEN_EVERY_MS throttle & background callback & keptAt preservation
    await users.get("ghost-wait", { fresh: true }); // warms known.at = fakeNow (warmAt + 299,999)
    fakeNow += 6_000; // dt from lastSeen >= 300,000, while known.at is 6s old
    const bgWork: Promise<unknown>[] = [];
    const bgRes = await users.signedIn("ghost-wait", "Ghost", { background: (w) => bgWork.push(w) });
    assert(failures, bgWork.length === 1 && bgRes?.lastSeen === fakeNow, "signedIn background updates at >= 5m");
    await Promise.all(bgWork);
    const [rowAfterBg] = await sql.all<{ last_seen: number }>("SELECT last_seen FROM users WHERE login = 'ghost-wait'");
    assert(failures, rowAfterBg?.last_seen === fakeNow, "signedIn background wrote last_seen to SQL");
    // keptAt preserved: advancing 4,000ms reaches original known.at + 10,000ms -> cache MUST expire (not wait for bgRes + 10,000ms)
    await sql.run("UPDATE users SET name = 'GhostKeptAt' WHERE login = 'ghost-wait'");
    fakeNow += 4_000;
    assert(failures, (await users.get("ghost-wait"))?.name === "GhostKeptAt", "signedIn preserves known.at (keptAt) on last_seen update");
    await sql.run("UPDATE users SET name = 'Ghost', last_seen = NULL WHERE login = 'ghost-wait'");
    await users.get("ghost-wait", { fresh: true });
    // Now user.lastSeen is NULL in DB, but seenAt has the recent timestamp -> must still throttle!
    const seenAtThrottled = await users.signedIn("ghost-wait", "Ghost");
    const [rowStillNull] = await sql.all<{ last_seen: number | null }>("SELECT last_seen FROM users WHERE login = 'ghost-wait'");
    assert(
      failures,
      seenAtThrottled != null && rowStillNull?.last_seen === null,
      "signedIn throttles via seenAt when user.lastSeen is null"
    );

    // Direct await path (no background) at next 5m
    fakeNow += 5 * 60_000;
    const syncRes = await users.signedIn("ghost-wait", null);
    const [rowAfterSync] = await sql.all<{ last_seen: number }>("SELECT last_seen FROM users WHERE login = 'ghost-wait'");
    assert(failures, syncRes?.lastSeen === fakeNow && rowAfterSync?.last_seen === fakeNow, "signedIn awaits write without background");

    // Bootstrap admin first sign-in (created === 0 -> creates row as admin, access: false, pagesChanged, NO accessChanged)
    accessEvents.length = 0;
    pageEvents.length = 0;
    const bootSigned = await users.signedIn("root", "Root Name");
    assert(
      failures,
      bootSigned != null &&
        bootSigned.role === "admin" &&
        bootSigned.access === false &&
        bootSigned.created > 0 &&
        bootSigned.name === "Root Name" &&
        pageEvents.some((k) => k.join(",") === "user:root") &&
        accessEvents.filter((x) => x === undefined).length === 0,
      "signedIn bootstrap admin first sign-in"
    );
    // Their row says admin (a server that no longer names them still has them as one), and it is made with no name given too.
    const zzSigned = await users.signedIn("zzboot", null);
    assert(
      failures,
      (await new Users(sql, []).get("root"))?.role === "admin" && zzSigned != null && zzSigned.created > 0 && zzSigned.name === "zzboot",
      "a bootstrap admin's first sign-in makes their row, as an admin, with a name or without"
    );

    // create:true new user -> role user, access true, accessChanged(), pagesChanged(["user:newdev"]), 100-char truncation
    accessEvents.length = 0;
    pageEvents.length = 0;
    const longName = `  ${"N".repeat(120)}  `;
    const devNew = await users.signedIn("newdev", longName, { create: true });
    assert(
      failures,
      devNew != null &&
        devNew.role === "user" &&
        devNew.access === true &&
        devNew.name === "N".repeat(100) &&
        accessEvents.includes(undefined) &&
        pageEvents.some((k) => k.join(",") === "user:newdev"),
      "signedIn create:true new user"
    );

    // Existing user with create:true and changed name -> updates name, does NOT fire accessChanged() or pagesChanged!
    accessEvents.length = 0;
    pageEvents.length = 0;
    const devRenamed = await users.signedIn("newdev", "New Dev", { create: true });
    assert(
      failures,
      devRenamed?.name === "New Dev" && !accessEvents.includes(undefined) && pageEvents.length === 0,
      "signedIn existing user rename skips accessChanged & pagesChanged"
    );

    // 8. avatars: empty list (0 SQL queries), >90 chunking, literal "*" row ignored, unsafe avatar filtered
    sqlReads = 0;
    assert(failures, Object.keys(await users.avatars([])).length === 0 && sqlReads === 0, "avatars([]) makes 0 SQL queries");
    await sql.run(
      "INSERT INTO users (login, name, role, created, avatar) VALUES ('*', 'Star', 'user', 1, 'https://avatars.githubusercontent.com/u/1')"
    );
    const bulkLogins: string[] = ["*"];
    for (let i = 0; i < 95; i++) {
      const l = `av${i}`;
      bulkLogins.push(l, l.toUpperCase());
    }
    await sql.run(
      "INSERT INTO users (login, name, role, created, avatar) VALUES ('av0', 'A', 'user', 1, 'https://avatars.githubusercontent.com/u/10')"
    );
    await sql.run(
      "INSERT INTO users (login, name, role, created, avatar) VALUES ('av94', 'B', 'user', 1, 'https://avatars.githubusercontent.com/u/94')"
    );
    await sql.run("INSERT INTO users (login, name, role, created, avatar) VALUES ('av50', 'C', 'user', 1, 'javascript:alert(1)')");
    const avMap = await users.avatars(bulkLogins);
    assert(
      failures,
      avMap.av0 === "https://avatars.githubusercontent.com/u/10" &&
        avMap.av94 === "https://avatars.githubusercontent.com/u/94" &&
        !("*" in avMap) &&
        !("av50" in avMap),
      "avatars chunks >90, skips *, filters unsafe"
    );

    // 9. list: merges pending bootstrap admins sorted alphabetically & deduplicated
    const listed = await Effect.runPromise(users.list(ROOT));
    const logins = listed.map((u) => u.login);
    assert(
      failures,
      logins.join(",") === [...logins].sort((a, b) => a.localeCompare(b)).join(",") &&
        logins.filter((l) => l === "aaboot").length === 1 &&
        logins[logins.length - 1] === "zzboot" &&
        logins.filter((l) => l === "root").length === 1 &&
        listed.find((u) => u.login === "aaboot")?.created === 0 &&
        listed.find((u) => u.login === "root")!.created > 0,
      "list merges pending bootstrap admins sorted"
    );

    // 10. add: invalid login, bootstrap admin demotion refused, default role, via/grant changelog, added vs role event, fromRow bootstrap override
    await expectError(failures, () => Effect.runPromise(users.add(ROOT, "bad_login!")), NotAllowed, "add invalid login");
    await expectError(failures, () => Effect.runPromise(users.add(ROOT, "aaboot")), NotAllowed, "add bootstrap default user refused");
    await expectError(
      failures,
      () => Effect.runPromise(users.add(ROOT, "aaboot", { role: "user" })),
      NotAllowed,
      "add bootstrap user refused"
    );
    pageEvents.length = 0;
    const addedBoot = await Effect.runPromise(
      users.add({ login: "root", admin: true, via: "their agent", grant: "g-add" }, "aaboot", { role: "admin" })
    );
    assert(
      failures,
      addedBoot.role === "admin" && addedBoot.addedVia === "their agent" && pageEvents.some((k) => k.join(",") === "user:aaboot"),
      "add bootstrap as admin succeeds"
    );
    const [bootLog] = await sql.all<{ changes: string; via: string | null; grant_id: string | null }>(
      "SELECT changes, via, grant_id FROM server_config_versions ORDER BY n DESC LIMIT 1"
    );
    const bootChanges = JSON.parse(bootLog!.changes) as { key: string; user: { login: string; event: string; role: string } }[];
    assert(
      failures,
      bootChanges[0]?.key === "user" &&
        bootChanges[0]?.user.event === "added" &&
        bootChanges[0]?.user.role === "admin" &&
        bootLog?.via === "their agent" &&
        bootLog?.grant_id === "g-add",
      "add pending bootstrap logs added event with via/grant"
    );
    // Re-add existing user (had.created != 0) -> logs event:"role", supports access:false
    const reAdded = await Effect.runPromise(users.add(ROOT, "ada", { role: "admin", access: false }));
    const [reAddLog] = await sql.all<{ changes: string; via: string | null }>(
      "SELECT changes, via FROM server_config_versions ORDER BY n DESC LIMIT 1"
    );
    const reAddChanges = JSON.parse(reAddLog!.changes) as { user: { event: string; role: string } }[];
    assert(
      failures,
      reAdded.role === "admin" && reAdded.access === false && reAddChanges[0]?.user.event === "role" && reAddLog?.via === null,
      "add existing user logs role event & access:false"
    );
    // Bootstrap admin with SQL role='user' still returns role='admin' via fromRow
    await sql.run("UPDATE users SET role = 'user' WHERE login = 'aaboot'");
    assert(failures, (await users.get("aaboot", { fresh: true }))?.role === "admin", "fromRow enforces bootstrap admin role");

    // 11. setRole: NotFound, idempotent admin (0 writes/logs/pages), bootstrap refused, regular user->user allowed, access preservation on promote vs demote, mustKeepAnAdmin self vs other message
    await expectError(
      failures,
      () => Effect.runPromise(users.setRole(ROOT, "no-such-user", "admin")),
      NotFound,
      "setRole missing -> NotFound"
    );
    const vCountBefore = (await sql.all("SELECT n FROM server_config_versions")).length;
    pageEvents.length = 0;
    const sameAdmin = await Effect.runPromise(users.setRole(ROOT, "ada", "admin"));
    assert(
      failures,
      sameAdmin.role === "admin" &&
        (await sql.all("SELECT n FROM server_config_versions")).length === vCountBefore &&
        pageEvents.length === 0,
      "setRole idempotent admin skips write & pagesChanged"
    );
    await expectError(
      failures,
      () => Effect.runPromise(users.setRole(ROOT, "root", "user")),
      NotAllowed,
      "setRole bootstrap demote refused"
    );

    // Promote group-only user (access:false) -> admin keeps access:false; explicit user (access:true) -> admin keeps access:true; demote admin -> access:true
    await Effect.runPromise(users.add(ROOT, "grponly", { role: "user", access: false }));
    pageEvents.length = 0;
    const promGrp = await Effect.runPromise(users.setRole(ROOT, "grponly", "admin"));
    assert(failures, promGrp.role === "admin" && promGrp.access === false, "setRole promote group user keeps access:false");
    const demGrp = await Effect.runPromise(users.setRole(ROOT, "grponly", "user"));
    assert(failures, demGrp.role === "user" && demGrp.access === true, "setRole demote admin sets access:true");
    pageEvents.length = 0;
    const promExp = await Effect.runPromise(users.setRole(ROOT, "grponly", "admin"));
    assert(failures, promExp.role === "admin" && promExp.access === true, "setRole promote explicit user keeps access:true");
    const [srLog] = await sql.all<{ changes: string }>("SELECT changes FROM server_config_versions ORDER BY n DESC LIMIT 1");
    assert(
      failures,
      (JSON.parse(srLog!.changes) as { key: string; user: { event: string; role: string } }[])[0]?.user.event === "role" &&
        pageEvents.some((k) => k.join(",") === "user:grponly"),
      "setRole logs role event & pagesChanged"
    );

    // 12. Dedicated non-bootstrap Users for hasAdmin false, claim, isAdmin/actsAsAdmin/mustAdmin, and mustKeepAnAdmin self vs other
    const sql2 = memory();
    const u2 = new Users(sql2, []);
    const u2Access: (string | undefined)[] = [];
    const u2Pages: string[][] = [];
    u2.accessChanged = (l) => u2Access.push(l);
    u2.pagesChanged = async (k) => {
      u2Pages.push(k);
    };
    assert(failures, (await u2.hasAdmin()) === false, "hasAdmin strictly false on empty DB");
    // Claiming nonexistent user while no admin exists returns false and does not call accessChanged() or pagesChanged!
    u2Access.length = 0;
    u2Pages.length = 0;
    assert(
      failures,
      (await u2.claim("nobody-here")) === false && !u2Access.includes(undefined) && u2Pages.length === 0,
      "claim missing user on empty DB skips won callbacks"
    );
    await sql2.run("INSERT INTO users (login, name, role, access, created) VALUES ('solo', 'Solo', 'user', 'user', 1)");
    await sql2.run("INSERT INTO users (login, name, role, access, created) VALUES ('reg', 'Reg', 'user', 'user', 1)");
    u2Access.length = 0;
    u2Pages.length = 0;
    assert(failures, (await u2.claim("SOLO")) === true, "claim first admin succeeds");
    assert(
      failures,
      u2Access.includes(undefined) && u2Pages.some((k) => k.join(",") === "user:solo"),
      "claim fires accessChanged & pagesChanged"
    );
    const [claimLog] = await sql2.all<{ changes: string }>("SELECT changes FROM server_config_versions");
    const claimCh = JSON.parse(claimLog!.changes) as { key: string; user: { login: string; event: string; role: string } }[];
    assert(
      failures,
      claimCh[0]?.key === "user" &&
        claimCh[0]?.user.login === "solo" &&
        claimCh[0]?.user.event === "role" &&
        claimCh[0]?.user.role === "admin",
      "claim logs exact role=admin entry"
    );
    // Second claim when admin already exists -> strictly false, 0 extra callbacks/logs
    u2Access.length = 0;
    u2Pages.length = 0;
    assert(
      failures,
      (await u2.claim("reg")) === false && u2Access.length === 0 && u2Pages.length === 0,
      "claim when admin exists is no-op"
    );

    // isAdmin & actsAsAdmin & mustAdmin exact error messages
    assert(failures, (await u2.isAdmin("solo")) === true && (await u2.isAdmin({ login: "solo" })) === true, "isAdmin string & Actor");
    assert(failures, (await u2.actsAsAdmin("solo")) === false, "actsAsAdmin string strictly false");
    assert(failures, (await u2.actsAsAdmin({ login: "solo" })) === false, "actsAsAdmin missing admin:true false");
    assert(failures, (await u2.actsAsAdmin({ login: "solo", admin: true })) === true, "actsAsAdmin admin:true true");
    await expectError(
      failures,
      () => Effect.runPromise(u2.mustAdmin({ login: "solo" })),
      NotAllowed,
      "mustAdmin LOCKED",
      (m) => m === LOCKED
    );
    await expectError(
      failures,
      () => Effect.runPromise(u2.mustAdmin({ login: "reg", admin: true })),
      NotAllowed,
      "mustAdmin non-admin",
      (m) => m === "Only an admin can do that."
    );

    // Regular user -> user with sole admin MUST succeed (mustKeepAnAdmin not called)
    const regStays = await Effect.runPromise(u2.setRole({ login: "solo", admin: true }, "reg", "user"));
    assert(failures, regStays.role === "user", "setRole non-admin -> user allowed when only 1 admin");

    // Self-demotion of sole admin -> message starts with "You're"
    await expectError(
      failures,
      () => Effect.runPromise(u2.setRole({ login: "SOLO", admin: true }, "solo", "user")),
      NotAllowed,
      "mustKeepAnAdmin self",
      (m) => m.startsWith("You're the last admin")
    );
    // Other-demotion of sole admin (cached admin actor whose DB row was already demoted while reg became sole admin) -> "reg is the last admin"
    await u2.get("solo"); // cache solo as admin
    await sql2.run("UPDATE users SET role = 'user' WHERE login = 'solo'");
    // With 0 admins in SQL (solo cached as admin), setting non-admin reg -> user MUST NOT call mustKeepAnAdmin!
    const regNoAdmins = await Effect.runPromise(u2.setRole({ login: "solo", admin: true }, "reg", "user"));
    assert(failures, regNoAdmins.role === "user", "setRole non-admin -> user never invokes mustKeepAnAdmin");
    await sql2.run("UPDATE users SET role = 'admin' WHERE login = 'reg'");
    await expectError(
      failures,
      () => Effect.runPromise(u2.setRole({ login: "solo", admin: true }, "reg", "user")),
      NotAllowed,
      "mustKeepAnAdmin other",
      (m) => m.startsWith("reg is the last admin")
    );
  } finally {
    Date.now = REAL_DATE_NOW;
  }
}

async function checkPeopleBoundaries(failures: string[]): Promise<void> {
  // 1. personHandle validation across login & email providers
  await expectError(
    failures,
    () => Effect.runSync(personHandle("gitlab", "ada", ["github", "google"])),
    NotAllowed,
    "personHandle unknown provider"
  );
  await expectError(failures, () => Effect.runSync(personHandle(null, "ada", ["github"])), NotAllowed, "personHandle null provider");
  await expectError(
    failures,
    () => Effect.runSync(personHandle("github", "ada", ["google"])),
    NotAllowed,
    "personHandle disallowed provider"
  );
  await expectError(
    failures,
    () => Effect.runSync(personHandle("github", "   ", ["github"])),
    NotAllowed,
    "personHandle empty login",
    (m) => m.includes("login")
  );
  await expectError(
    failures,
    () => Effect.runSync(personHandle("github", null, ["github"])),
    NotAllowed,
    "personHandle null login",
    (m) => m.includes("login")
  );
  await expectError(
    failures,
    () => Effect.runSync(personHandle("google", "   ", ["google"])),
    NotAllowed,
    "personHandle empty email",
    (m) => m.includes("email")
  );
  await expectError(
    failures,
    () => Effect.runSync(personHandle("github", "bad_login!", ["github"])),
    NotAllowed,
    "personHandle invalid login"
  );
  await expectError(
    failures,
    () => Effect.runSync(personHandle("google", "not-an-email", ["google"])),
    NotAllowed,
    "personHandle invalid email"
  );
  assert(
    failures,
    Effect.runSync(personHandle("github", "@Octo-Cat", ["github"])).handle === "octo-cat" &&
      Effect.runSync(personHandle("google", "Ada@Example.com", ["google"])).handle === "ada@example.com",
    "personHandle valid login & email"
  );

  // 2. People class: any, add, list, get, setRole, remove, match (multi-email, empty, no-match, race loser), keeps (multi-email, empty), signedIn (no-match & match)
  const sql = memory();
  const users = new Users(sql, ["root"]);
  const pages: string[][] = [];
  users.pagesChanged = async (k) => {
    pages.push(k);
  };
  const people = new People(sql, users, new Identities(sql, users), [], null);

  assert(failures, (await people.any()) === false, "people.any strictly false when empty");

  // Add with subject & via, and without subject/via
  pages.length = 0;
  const p1 = await Effect.runPromise(
    people.add(
      { login: "root", admin: true, via: "their agent", grant: "g-p1" },
      { provider: "github", handle: "octo", subject: "gh-1" },
      "user"
    )
  );
  assert(
    failures,
    p1.subject === "gh-1" && p1.addedVia === "their agent" && pages.some((k) => k.join(",") === `person:${p1.id}`),
    "people.add with subject & via"
  );
  const [addLog] = await sql.all<{ changes: string; via: string | null; grant_id: string | null }>(
    "SELECT changes, via, grant_id FROM server_config_versions ORDER BY n DESC LIMIT 1"
  );
  const addCh = JSON.parse(addLog!.changes) as { key: string; user: { login: string; event: string; role: string } }[];
  assert(
    failures,
    addCh[0]?.key === "user" &&
      addCh[0]?.user.event === "added" &&
      addCh[0]?.user.role === "user" &&
      addLog?.via === "their agent" &&
      addLog?.grant_id === "g-p1",
    "people.add changelog"
  );

  const p2 = await Effect.runPromise(people.add(ROOT, { provider: "google", handle: "two@example.com", subject: null }, "user"));
  assert(failures, p2.subject === null && !("addedVia" in p2), "people.add null subject & omits addedVia");
  assert(failures, (await people.any()) === true, "people.any true when waiting");

  // setRole persists to SQL, logs role, calls pagesChanged
  pages.length = 0;
  const p2Upd = await Effect.runPromise(people.setRole(ROOT, p2.id, "admin"));
  const p2FromDb = await people.get(p2.id);
  const [roleLog] = await sql.all<{ changes: string }>("SELECT changes FROM server_config_versions ORDER BY n DESC LIMIT 1");
  const roleCh = JSON.parse(roleLog!.changes) as { user: { event: string; role: string } }[];
  assert(
    failures,
    p2Upd.role === "admin" &&
      p2FromDb?.role === "admin" &&
      roleCh[0]?.user.event === "role" &&
      roleCh[0]?.user.role === "admin" &&
      pages.some((k) => k.join(",") === `person:${p2.id}`),
    "people.setRole persists & logs & notifies"
  );

  // match: empty emails -> null, unmatched email -> null, 2 emails (2nd matches!) -> binds subject, other subject loses -> null
  assert(
    failures,
    (await people.match({ provider: "google", subject: "g-none", handle: "", name: null, emails: [] })) === null,
    "people.match empty emails -> null"
  );
  assert(
    failures,
    (await people.match({
      provider: "google",
      subject: "g-none",
      handle: "",
      name: null,
      emails: [{ email: "nobody@example.com", verified: true }],
    })) === null,
    "people.match unmatched email -> null"
  );
  const matchedTwo = await people.match({
    provider: "google",
    subject: "g-two",
    handle: "two@example.com",
    name: "Two",
    emails: [
      { email: "first@example.com", verified: true },
      { email: "two@example.com", verified: true },
    ],
  });
  assert(failures, matchedTwo?.id === p2.id && matchedTwo.subject === "g-two", "people.match multi-email binds subject");

  // Simulate lost subject race in match: UPDATE no-op because another subject already won
  await Effect.runPromise(people.add(ROOT, { provider: "google", handle: "race@example.com", subject: null }, "user"));
  const raceSql: Sql = {
    ...sql,
    run: async (q: string, ...p: Param[]) => {
      if (q.startsWith("UPDATE people SET subject")) {
        // Pretend another signer already claimed it with 'g-other'
        await sql.run("UPDATE people SET subject = 'g-other' WHERE id = ?1", p[0]!);
        return;
      }
      return sql.run(q, ...p);
    },
  };
  const racePeople = new People(raceSql, users, new Identities(raceSql, users), [], null);
  const raceLoser = await racePeople.match({
    provider: "google",
    subject: "g-loser",
    handle: "race@example.com",
    name: "Race",
    emails: [{ email: "race@example.com", verified: true }],
  });
  assert(failures, raceLoser === null, "people.match race loser returns null");

  // keeps: empty emails -> null, 2 emails (2nd matches!) -> returns {id, login}
  await sql.run(
    "INSERT INTO people (provider, handle, subject, role, created, login) VALUES ('sso', 'keep2@example.com', NULL, 'user', 1, 'ada')"
  );
  assert(
    failures,
    (await people.keeps({ provider: "sso", subject: "s1", handle: "", name: null, emails: [] })) === null,
    "people.keeps empty emails -> null"
  );
  const keptHit = await people.keeps({
    provider: "sso",
    subject: "s1",
    handle: "",
    name: null,
    emails: [
      { email: "miss@example.com", verified: true },
      { email: "keep2@example.com", verified: true },
    ],
  });
  assert(failures, keptHit?.login === "ada", "people.keeps multi-email hit");

  // signedIn: unmatched -> null & no pagesChanged; matched -> deletes & notifies
  pages.length = 0;
  assert(
    failures,
    (await people.signedIn({ provider: "github", subject: "gh-missing", handle: "", name: null, emails: [] })) === null &&
      pages.length === 0,
    "people.signedIn unmatched -> null"
  );
  const sId = await people.signedIn({ provider: "github", subject: "gh-1", handle: "octo", name: "Octo", emails: [] });
  assert(failures, sId === p1.id && pages.some((k) => k.join(",") === `person:${p1.id}`), "people.signedIn deletes & notifies");

  // remove: logs removed WITHOUT role property, notifies pagesChanged
  pages.length = 0;
  await Effect.runPromise(people.remove(ROOT, p2.id));
  const [remLog] = await sql.all<{ changes: string }>("SELECT changes FROM server_config_versions ORDER BY n DESC LIMIT 1");
  const remCh = JSON.parse(remLog!.changes) as { key: string; user: { event: string; role?: string } }[];
  assert(
    failures,
    remCh[0]?.key === "user" &&
      remCh[0]?.user.event === "removed" &&
      !("role" in remCh[0]!.user) &&
      pages.some((k) => k.join(",") === `person:${p2.id}`),
    "people.remove logs removed without role & notifies"
  );
}

/** A reserved name (shared/reserved-names.ts) is no new account's: by an admin, by local development's sign-in. One from before stays, and is named. */
async function checkReservedNames(failures: string[]): Promise<void> {
  const sql = memory();
  const users = new Users(sql, ["root"]);
  const reservedSays = (name: string, reads?: string) => (m: string) =>
    m === (reads ? `"${name}" reads as "${reads}", which is reserved: choose another.` : `"${name}" is reserved: choose another.`);
  await expectError(failures, () => Effect.runPromise(users.add(ROOT, "agent")), NotAllowed, "add reserved name", reservedSays("agent"));
  await expectError(
    failures,
    () => Effect.runPromise(users.add(ROOT, " Admin ")),
    NotAllowed,
    "add reserved name, any case",
    reservedSays("admin")
  );
  await expectError(
    failures,
    () => Effect.runPromise(users.add(ROOT, "adm1n")),
    NotAllowed,
    "add a name that reads as reserved",
    reservedSays("adm1n", "admin")
  );
  assert(
    failures,
    (await users.signedIn("mcp", "Mcp", { create: true })) === null && (await users.signedIn("r00t", null, { create: true })) === null,
    "signedIn create:true makes no account under a reserved name"
  );
  assert(
    failures,
    (await users.signedIn("mcpx", null, { create: true }))?.login === "mcpx",
    "signedIn create:true: a free name gets its account"
  );
  assert(
    failures,
    JSON.stringify((await sql.all<{ login: string }>("SELECT login FROM users ORDER BY login")).map((r) => r.login)) === '["mcpx"]',
    "no row under a reserved name"
  );
  assert(failures, (await users.reserved()).length === 0, "reserved(): none held");
  // Accounts from before the names were reserved: they sign in, an admin changes their role, and reserved() names them.
  await sql.run("INSERT INTO users (login, name, role, access, created) VALUES ('support', 'Support', 'user', 'user', 1)");
  await sql.run("INSERT INTO users (login, name, role, access, created) VALUES ('agent', 'Agent', 'user', 'user', 1)");
  assert(failures, (await users.signedIn("support", null, { create: true }))?.login === "support", "an account from before signs in");
  assert(
    failures,
    (await Effect.runPromise(users.add(ROOT, "support", { role: "admin" }))).role === "admin",
    "add changes the role of an account from before"
  );
  assert(failures, JSON.stringify(await users.reserved()) === '["agent","support"]', "reserved(): the accounts that hold one, sorted");
}

export async function checkUsersAndPeopleBoundaries(failures: string[]): Promise<void> {
  await checkReservedNames(failures);
  await checkUsersBoundaries(failures);
  await checkPeopleBoundaries(failures);
}
