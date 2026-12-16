// The settings' table remembered (server/directory/settings.ts, ServerConfig.confirm): a busy isolate (a document's
// room checks, every few seconds) reads it once while the settings' version, which the user's own query brings, stays
// the same; a change of a setting on another isolate is seen at the next such query; and with no such query the table
// is read again after 10 s, as before.

import * as Effect from "effect/Effect";
import { expect, setSystemTime, test } from "bun:test";
import { Directory, type Param, type Sql } from "../../../server/directory/index.ts";
import { memory } from "../../helpers/memory-sql";

test("room checks read the settings' table once while their version stays; another isolate's change is read at the next check; unconfirmed, after 10 s; at most 5 minutes in all", async () => {
  const sql = memory();
  const queries: string[] = [];
  const counted: Sql = { ...sql, all: <T>(q: string, ...p: Param[]) => (queries.push(q), sql.all<T>(q, ...p)) };
  const opts = { admins: ["root"], credentialSecret: "a-secret" };
  // Two isolates on one database: the document's object (counted) and a Worker where an admin changes a setting.
  const object = new Directory(counted, opts);
  const worker = new Directory(sql, opts);
  const root = { login: "root", admin: true };
  for (const login of ["ada", "bo"]) await Effect.runPromise(worker.users.add(root, login));
  const tableReads = () => queries.filter((q) => /^SELECT \* FROM server_config$|JOIN server_config c$/.test(q)).length;
  let clock = 1_000_000;
  const tick = (ms: number) => setSystemTime(new Date((clock += ms)));
  try {
    tick(0);
    // A minute of room checks, each after the remembered rows' 10 s: the table once.
    for (let i = 0; i < 7; i++) {
      if (i) tick(11_000);
      expect(await object.users.allowed("ada")).toBe(true);
      expect(await object.sharing()).toBe(false);
    }
    expect(tableReads()).toBe(1);

    // An admin turns sharing by link on, on the Worker, a moment after: the object's next read of a user (bo's check)
    // brings the new version, and the table is read again.
    await Effect.runPromise(worker.config.set(root, "public_sharing", true));
    expect(await object.sharing()).toBe(false);
    await object.users.allowed("bo");
    expect(await object.sharing()).toBe(true);
    expect(tableReads()).toBe(2);

    // A signed-in request's identity brings it too.
    worker.config.forget();
    await Effect.runPromise(worker.identities.link("ada", { provider: "github", subject: "a-1", handle: "ada", name: null, emails: [] }));
    await Effect.runPromise(worker.config.set(root, "public_sharing", false));
    expect(await object.identities.find("github", "a-1")).toMatchObject({ login: "ada" });
    expect(await object.sharing()).toBe(false);
    expect(tableReads()).toBe(3);

    // No query brings the version for 10 s: the table is read again, as before.
    tick(10_000);
    expect(await object.sharing()).toBe(false);
    expect(tableReads()).toBe(4);

    // Kept by its version alone, the table is read again after 5 minutes (a migration writes no version).
    for (let i = 0; i < 28; i++) {
      tick(11_000);
      await object.users.allowed(i % 2 ? "ada" : "bo");
      await object.sharing();
    }
    expect(tableReads()).toBe(5);
  } finally {
    setSystemTime();
  }
});
