// What the migrations of who may use the server make of a server that was (server/migrations/): 0004 dropped the
// server-wide read and write roles, and 0006 made sign-in one rule (the setting `sign_in`: anyone, the one group, or
// the listed people). Each on a database with the migrations before it, and the rows of a server of then.

import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { Directory, type RuleKind } from "../../../server/directory/index.ts";

test("migration 0004_drop_server_roles converts read/write users, waiting people, group rules, and anyone_access cleanly", async () => {
  const MIGRATIONS = new URL("../../../server/migrations/", import.meta.url).pathname;
  const files = readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith(".sql"))
    .sort();
  const runPre0004 = (anyoneAccess: string | null, publicSharing: string | null) => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    for (const f of files) {
      if (f === "0004_drop_server_roles.sql") break;
      db.exec(readFileSync(MIGRATIONS + f, "utf8"));
    }
    db.exec(`
      INSERT INTO users (login, name, role, access, created) VALUES
        ('ada', 'Ada', 'admin', NULL, 1),
        ('bo', 'Bo', 'user', 'read', 2),
        ('cy', 'Cy', 'user', 'write', 3),
        ('dee', 'Dee', 'user', NULL, 4);
      INSERT INTO people (provider, handle, subject, role, created, added_by, login) VALUES
        ('github', 'eve', '101', 'read', 10, 'ada', NULL),
        ('google', 'fay@example.com', NULL, 'write', 11, 'ada', NULL),
        ('google', 'gus@example.com', NULL, 'admin', 12, 'ada', NULL),
        ('sso', 'bo@example.com', NULL, 'read', 13, 'ada', 'bo');
      INSERT INTO access_rules (kind, value, access, created, added_by) VALUES
        ('workspace', 'example.com', 'read', 20, 'ada'),
        ('github_org', 'acme', 'write', 21, 'ada'),
        ('github_org', 'blocked', 'none', 22, 'ada'),
        ('everybody', '', 'read', 23, 'ada');
    `);
    if (anyoneAccess !== null) {
      db.query("INSERT INTO server_config (key, value, updated, updated_by) VALUES ('anyone_access', ?1, 30, 'ada')").run(anyoneAccess);
    }
    if (publicSharing !== null) {
      db.query("INSERT INTO server_config (key, value, updated, updated_by) VALUES ('public_sharing', ?1, 31, 'ada')").run(publicSharing);
    }
    db.exec(readFileSync(`${MIGRATIONS}0004_drop_server_roles.sql`, "utf8"));
    return db;
  };

  // Case 1: anyone_access = "read" -> anyone_sign_in = true, public_sharing preserved
  const dbRead = runPre0004('"read"', "true");
  expect(dbRead.query("SELECT login, role, access FROM users ORDER BY login").all()).toEqual([
    { login: "ada", role: "admin", access: null },
    { login: "bo", role: "user", access: "user" },
    { login: "cy", role: "user", access: "user" },
    { login: "dee", role: "user", access: null },
  ]);
  expect(dbRead.query("SELECT provider, handle, role, login FROM people ORDER BY id").all()).toEqual([
    { provider: "github", handle: "eve", role: "user", login: null },
    { provider: "google", handle: "fay@example.com", role: "user", login: null },
    { provider: "google", handle: "gus@example.com", role: "admin", login: null },
    { provider: "sso", handle: "bo@example.com", role: "user", login: "bo" },
  ]);
  expect(dbRead.query("SELECT kind, value FROM access_rules ORDER BY id").all()).toEqual([
    { kind: "workspace", value: "example.com" },
    { kind: "github_org", value: "acme" },
  ]);
  expect(dbRead.query("SELECT key, value FROM server_config ORDER BY key").all()).toEqual([
    { key: "anyone_sign_in", value: "true" },
    { key: "public_sharing", value: "true" },
  ]);
  // CHECK constraints enforce new schema (rejects old 'read'/'write' roles on people)
  expect(() =>
    dbRead.exec("INSERT INTO people (provider, handle, role, created) VALUES ('google', 'bad@example.com', 'read', 99)")
  ).toThrow();

  // Case 2: anyone_access = "none" with public_sharing = true -> anyone_sign_in = false AND public_sharing = false
  const dbNone = runPre0004('"none"', "true");
  expect(dbNone.query("SELECT key, value FROM server_config ORDER BY key").all()).toEqual([
    { key: "anyone_sign_in", value: "false" },
    { key: "public_sharing", value: "false" },
  ]);

  // Case 3: anyone_access = "public" with public_sharing = true -> anyone_sign_in = false, public_sharing stays true
  const dbPub = runPre0004('"public"', "true");
  expect(dbPub.query("SELECT key, value FROM server_config ORDER BY key").all()).toEqual([
    { key: "anyone_sign_in", value: "false" },
    { key: "public_sharing", value: "true" },
  ]);

  // Case 4: anyone_access = "write" -> anyone_sign_in = true
  const dbWrite = runPre0004('"write"', null);
  expect(dbWrite.query("SELECT key, value FROM server_config ORDER BY key").all()).toEqual([{ key: "anyone_sign_in", value: "true" }]);
});

test("migration 0007_sign_in_rule: a server takes the first rule that applied: anyone; else its first group, the one group; else the listed people", async () => {
  const MIGRATIONS = new URL("../../../server/migrations/", import.meta.url).pathname;
  const files = readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith(".sql"))
    .sort();
  /** A server as it was before the migration, with these rows, and then after it: what it has, and who signs in. */
  const migrated = async (anyone: string | null, groups: [kind: RuleKind, value: string][]) => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    for (const f of files) {
      if (f === "0007_sign_in_rule.sql") break;
      db.exec(readFileSync(MIGRATIONS + f, "utf8"));
    }
    // dee is in the first group, eli in the second; lu is listed, in no group; pat is neither.
    db.exec(`
      INSERT INTO users (login, name, role, access, created) VALUES
        ('ada', 'Ada', 'admin', NULL, 1), ('dee', 'Dee', 'user', NULL, 2), ('eli', 'Eli', 'user', NULL, 3),
        ('lu', 'Lu', 'user', 'user', 4), ('pat', 'Pat', 'user', NULL, 5);
      INSERT INTO identities (provider, subject, login, handle, created, last_used, groups) VALUES
        ('github', '2', 'dee', 'dee', 2, 2, '["github_org:zeta"]'), ('github', '3', 'eli', 'eli', 3, 3, '["github_org:acme"]'),
        ('github', '4', 'lu', 'lu', 4, 4, '[]'), ('github', '5', 'pat', 'pat', 5, 5, '[]');
      INSERT INTO server_config (key, value, updated, updated_by) VALUES ('public_sharing', 'true', 30, 'ada');
    `);
    if (anyone !== null)
      db.query(
        "INSERT INTO server_config (key, value, updated, updated_by, updated_via) VALUES ('anyone_sign_in', ?1, 31, 'ada', 'agent')"
      ).run(anyone);
    groups.forEach(([kind, value], i) =>
      db
        .query("INSERT INTO access_rules (kind, value, created, added_by, added_via) VALUES (?1, ?2, ?3, 'bo', NULL)")
        .run(kind, value, 20 + i)
    );
    db.exec(readFileSync(`${MIGRATIONS}0007_sign_in_rule.sql`, "utf8"));
    const bind = (params: unknown[]) => params as (string | number | null)[];
    const dir = new Directory(
      {
        all: async <T>(q: string, ...params: unknown[]) => db.query(q).all(...bind(params)) as T[],
        run: async (q, ...params) => void db.query(q).run(...bind(params)),
        batch: async (statements) => db.transaction(() => statements.forEach(([q, ...params]) => db.query(q).run(...bind(params))))(),
      },
      { providers: ["github"] }
    );
    const who = ["ada", "dee", "eli", "lu", "pat"];
    const may = await Promise.all(who.map((login) => dir.users.allowed(login)));
    return {
      config: db.query("SELECT key, value, updated, updated_by, updated_via FROM server_config ORDER BY key").all(),
      groups: db.query("SELECT kind, value FROM access_rules ORDER BY id").all(),
      signIn: await dir.signIn(),
      in: who.filter((_, i) => may[i]),
    };
  };
  const SHARING = { key: "public_sharing", value: "true", updated: 30, updated_by: "ada", updated_via: null };
  const ORGS: [RuleKind, string][] = [
    ["github_org", "zeta"],
    ["github_org", "acme"],
    ["workspace", "example.com"],
  ];

  // Anyone could sign in: anyone, as the admin set it. The first group stays, and decides nothing; the others go.
  expect(await migrated("true", ORGS)).toEqual({
    config: [SHARING, { key: "sign_in", value: '"anyone"', updated: 31, updated_by: "ada", updated_via: "agent" }],
    groups: [{ kind: "github_org", value: "zeta" }],
    signIn: "anyone",
    in: ["ada", "dee", "eli", "lu", "pat"],
  });
  expect(await migrated("true", [])).toMatchObject({ groups: [], signIn: "anyone", in: ["ada", "dee", "eli", "lu", "pat"] });
  // A few groups, and not anyone: the first one added is the one group (as who added it, then), and only its members
  // sign in: a member of a group that went, and a listed person outside the group, no more.
  for (const anyone of ["false", null])
    expect(await migrated(anyone, ORGS)).toEqual({
      config: [SHARING, { key: "sign_in", value: '"group"', updated: 20, updated_by: "bo", updated_via: null }],
      groups: [{ kind: "github_org", value: "zeta" }],
      signIn: "group",
      in: ["ada", "dee"],
    });
  // Neither: no row, so the rule a server starts with, the listed people.
  for (const anyone of ["false", null])
    expect(await migrated(anyone, [])).toEqual({ config: [SHARING], groups: [], signIn: "people", in: ["ada", "lu"] });
});
