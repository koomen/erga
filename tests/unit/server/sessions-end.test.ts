// No admin removes a user: the sign-in decides who comes in. A person's own sign-out ends their sign-ins at once, on
// every isolate, and bans nobody. A role taken away, and given back, counts at once on every isolate too.

import { expect, test } from "bun:test";
import { ASK, CALLER } from "../../../gate/core.ts";
import { writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { Directory, type Param, type Sql } from "../../../server/directory/index.ts";
import { text } from "../../../server/http.ts";
import { sessionOf, signedOut } from "../../../server/identity/admit.ts";
import type { Platform } from "../../../server/platform.ts";
import { ROOT, server as app, signIn } from "../../helpers/app.ts";
import { memory } from "../../helpers/memory-sql.ts";

test("no admin removes a user or ends their sessions: no endpoint and no set_user action; Remove deletes a waiting invite only", async () => {
  const s = app();
  const root = { login: "tester", admin: true };
  await s.dir.users.add(root, "ada", { role: "admin" });
  await s.dir.users.add(root, "bob", { role: "user", access: "write" });
  const waiter = await s.dir.people.add(root, { provider: "sso", handle: "waiter@example.com", subject: null }, "write");
  const { cookie } = await signIn(s, "ada");
  const post = (path: string, body: Record<string, unknown>) =>
    s.fetch(path, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json", Origin: ROOT },
      body: JSON.stringify(body),
    });

  expect((await post("/api/admin/remove", { login: "bob" })).status).toBe(404);
  expect((await post("/api/tools/set_user", { action: "bogus", login: "bob" })).status).toBe(400);
  // Remove takes no login: a user who signed in stays, with their role, their sessions and their agents' grants.
  const grant = await s.platform.grants.make({ login: "bob", provider: "github", subject: "7" }, "Bob CLI", { scope: "documents" });
  expect((await post("/api/tools/set_user", { action: "remove", login: "bob" })).status).toBe(400);
  expect(await s.dir.users.get("bob", { fresh: true })).toMatchObject({ role: "user", access: "write", ended: 0 });
  expect(await s.platform.grants.good({ p: "github", sub: "7", g: grant.id })).not.toBeNull();
  // A waiting invite, by its id: deleted, and the changelog says so.
  const gone = await post("/api/tools/set_user", { action: "remove", person: waiter.id });
  expect([gone.status, await gone.json()]).toEqual([200, expect.objectContaining({ result: { removed: { person: waiter.id } } })]);
  expect(await s.dir.people.list(root)).toEqual([]);
  const hist = await s.dir.config.history(root, { limit: 3 });
  expect(hist.versions[0]!.changes.map((c) => c.user)).toEqual([{ login: "Single sign-on waiter@example.com", event: "removed" }]);
});

test("a role taken away and given back takes effect immediately across separate isolates without waiting for 10s cache expiry", async () => {
  const sql = memory();
  const root = { login: "root", admin: true };
  const isoA = new Directory(sql, { admins: ["root"], defaults: { anyone_access: "none" } });
  const isoB = new Directory(sql, { admins: ["root"], defaults: { anyone_access: "none" } });

  await isoA.users.add(root, "bob", { role: "user", access: "write" });
  expect(await isoB.users.allowed("bob")).toBe(true);

  // Take bob's role away on Isolate A; prime Isolate B's 10s negative cache for both users & access rules.
  await isoA.users.add(root, "bob", { access: null });
  isoB.users.forget("bob");
  isoB.forgetAccess("bob");
  expect(await isoB.users.allowed("bob")).toBe(false);
  expect(await isoB.users.signedIn("bob")).toBeNull();

  // Re-add bob on Isolate A: Isolate B admits bob immediately (0 ms) via allowed() and signedIn().
  await isoA.users.setUserRole(root, "bob", "write");
  expect(await isoB.users.allowed("bob")).toBe(true);
  expect((await isoB.users.signedIn("bob"))?.login).toBe("bob");
});

test("a sign-out ends pre-existing browser sessions immediately across isolates with zero extra SQL queries on warm requests, and bans nobody", async () => {
  const baseSql = memory();
  let allCount = 0;
  const countedSql: Sql = {
    all: async <T = Record<string, unknown>>(q: string, ...params: Param[]) => {
      allCount++;
      return baseSql.all<T>(q, ...params);
    },
    run: (q: string, ...params: Param[]) => baseSql.run(q, ...params),
    batch: (stmts) => baseSql.batch(stmts),
  };

  const root = { login: "root", admin: true };
  const isoA = new Directory(baseSql, { admins: ["root"], defaults: { anyone_access: "none" } });
  const isoB = new Directory(countedSql, { admins: ["root"], defaults: { anyone_access: "none" } });

  await isoA.users.add(root, "bob", { role: "user", access: "write" });
  await isoA.identities.link("bob", {
    provider: "sso",
    subject: "sub-bob",
    handle: "bob@example.com",
    name: "Bob",
    emails: [{ email: "bob@example.com", verified: true }],
  });

  const platformB = {
    dev: () => false,
    signIn: { mode: "gate", at: "inside", sso: { idp: "oidc" } },
    directory: isoB,
  } as unknown as Platform;

  const signInAt = Date.now() - 5_000;
  const reqFor = (i: number, path = "/api/tools/whoami") =>
    new Request(`https://erga.example.com${path}`, {
      method: path == "/api/tools/whoami" ? "POST" : "GET",
      headers: {
        [CALLER]: writeCaller(
          {
            kind: "person",
            p: "sso",
            sub: "sub-bob",
            email: "bob@example.com",
            name: "Bob",
            i,
            e: Math.floor(i / 1000) + 3600,
          },
          webPort
        ),
      },
    });

  // Warm Isolate B's 10 s Users.known cache (first request populates cache + last_seen).
  expect((await sessionOf(platformB, reqFor(signInAt)))?.login).toBe("bob");
  // Second warm request must do only 1 SQL read (identities LEFT JOIN users) — zero extra queries for users!
  allCount = 0;
  expect((await sessionOf(platformB, reqFor(signInAt)))?.login).toBe("bob");
  expect(allCount).toBe(1);

  // 1. Cross-isolate sign-out (`endSessions`) on Isolate A stops Isolate B immediately (0 ms wait).
  const signOutAt = signInAt + 1_000;
  await isoA.users.endSessions("bob", signOutAt);
  const afterSignOutReq = reqFor(signInAt, "/documents");
  expect(await sessionOf(platformB, afterSignOutReq)).toBeNull();
  expect(signedOut(platformB, afterSignOutReq, text("ok", 200)).headers[ASK]).toBe("out");

  // Re-warm Isolate B with a newer sign-in (`i > signOutAt`).
  const freshAt = signOutAt + 1_000;
  expect((await sessionOf(platformB, reqFor(freshAt)))?.login).toBe("bob");

  // 2. A second sign-out on Isolate A stops Isolate B's warm, newer sign-in immediately too.
  const againAt = freshAt + 1_000;
  await isoA.users.endSessions("bob", againAt);
  const afterAgainApi = reqFor(freshAt, "/api/tools/whoami");
  expect(await sessionOf(platformB, afterAgainApi)).toBeNull();
  expect(signedOut(platformB, afterAgainApi, text("ok", 200)).headers[ASK]).toBe("out");
  // It bans nobody: a sign-in made after it (`i > againAt`) is admitted on Isolate B at once, with bob's own role.
  expect((await sessionOf(platformB, reqFor(againAt + 1_000)))?.login).toBe("bob");
  // His role taken away on Isolate A, with no domain/Anyone rule for him: Isolate B refuses that sign-in at once.
  await isoA.users.add(root, "bob", { access: null });
  expect(await sessionOf(platformB, reqFor(againAt + 1_000))).toBeNull();
  // Given back on Isolate A: Isolate B admits him at once, and holds no refusal on. Then taken away again.
  await isoA.users.setUserRole(root, "bob", "read");
  expect((await sessionOf(platformB, reqFor(againAt + 1_000)))?.login).toBe("bob");
  await isoA.users.add(root, "bob", { access: null });
  expect(await sessionOf(platformB, reqFor(againAt + 1_000))).toBeNull();

  // 3. With Anyone write, a sign-out on Isolate A still ends old sessions immediately on Isolate B, while a fresh
  //    sign-in after it is admitted per normal access rules.
  await isoA.config.set(root, "anyone_access", "write");
  const openSignIn = againAt + 2_000;
  expect((await sessionOf(platformB, reqFor(openSignIn)))?.login).toBe("bob");
  const openOut = openSignIn + 1_000;
  await isoA.users.endSessions("bob", openOut);
  const staleOpenReq = reqFor(openSignIn, "/api/tools/whoami");
  expect(await sessionOf(platformB, staleOpenReq)).toBeNull();
  expect(signedOut(platformB, staleOpenReq, text("ok", 200)).headers[ASK]).toBe("out");
  expect((await sessionOf(platformB, reqFor(openOut + 1_000)))?.login).toBe("bob");
});

test("the re-check (sign_in_recheck_hours): a sign-in older than its hours opens nothing, and its page goes by the provider and back; off, a sign-in's age refuses nobody; never behind Cloudflare Access or the load balancer", async () => {
  const root = { login: "root", admin: true };
  const dir = new Directory(memory(), { admins: ["root"], defaults: { anyone_access: "none" } });
  await dir.users.add(root, "bob", { role: "user", access: "write" });
  for (const provider of ["sso", "github"])
    await dir.identities.link("bob", {
      provider,
      subject: "sub-bob",
      handle: "bob@example.com",
      name: "Bob",
      emails: [{ email: "bob@example.com", verified: true }],
    });
  const on = (signIn: unknown) =>
    ({ dev: () => false, signIn, directory: dir, pagesDomain: () => "pages.example.com" }) as unknown as Platform;
  const gate = on({ mode: "gate", at: "inside", sso: { idp: "oidc" } });
  const open = on({ mode: "oauth", issuer: null });
  const HOUR = 3_600_000;
  // A request with a sign-in made `hours` ago: a page load (`dest` document), or a page's own request.
  const req = (hours: number, o: { path?: string; dest?: string; p?: string; host?: string } = {}) =>
    new Request(`https://${o.host ?? "erga.example.com"}${o.path ?? "/ada/notes?x=1"}`, {
      headers: {
        ...(o.dest ? { "sec-fetch-dest": o.dest } : {}),
        [CALLER]: writeCaller(
          { kind: "person", p: o.p ?? "sso", sub: "sub-bob", email: "bob@example.com", name: "Bob", i: Date.now() - hours * HOUR, e: 1e12 },
          webPort
        ),
      },
    });
  const answer = (platform: Platform, r: Request): (number | string | null)[] => {
    const a = signedOut(platform, r, text("for nobody", 401));
    return [a.status, a.headers.location ?? null, a.headers[ASK] ?? null];
  };

  // Off (the default): a sign-in of 89 days is its person's.
  expect((await sessionOf(gate, req(89 * 24, { dest: "document" })))?.login).toBe("bob");

  await dir.config.set(root, "sign_in_recheck_hours", 8);
  // Younger than half: in, on a page and on a request.
  expect((await sessionOf(gate, req(3, { dest: "document" })))?.login).toBe("bob");
  expect((await sessionOf(gate, req(7)))?.login).toBe("bob");
  // From half on, a page load goes by the provider early (the gate's own sign-in, back to the same address); a
  // page's own request is still its person's.
  const early = req(5, { dest: "document" });
  expect(await sessionOf(gate, early)).toBeNull();
  expect(answer(gate, early)).toEqual([302, "/_edge/sign-in?next=%2Fada%2Fnotes%3Fx%3D1", null]);
  expect((await sessionOf(gate, req(5)))?.login).toBe("bob");
  // Older than its hours: nobody, whatever it asks. A request keeps the answer that nobody gets, with no ask of the gate.
  for (const dest of [undefined, "empty", "iframe"]) {
    const r = req(9, { dest });
    expect(await sessionOf(gate, r)).toBeNull();
    expect(answer(gate, r)).toEqual([401, null, null]);
  }
  // Where anyone may come in, the page goes to the same provider's sign-in, with Erga's checks of it.
  const again = req(9, { dest: "document", p: "github" });
  expect(await sessionOf(open, again)).toBeNull();
  expect(answer(open, again)).toEqual([302, "/auth/github?next=%2Fada%2Fnotes%3Fx%3D1", null]);
  // A step of the sign-in itself, and a document's own origin, are never sent on: nobody's answer stays.
  for (const o of [{ path: "/auth/sign-in?canceled" }, { host: "abcd1234-ada.pages.example.com" }]) {
    const r = req(9, { dest: "document", ...o });
    expect(await sessionOf(gate, r)).toBeNull();
    expect(answer(gate, r)).toEqual([401, null, null]);
  }
  // A new sign-in is in at once.
  expect((await sessionOf(gate, req(0, { dest: "document" })))?.login).toBe("bob");
  // Behind Cloudflare Access and the load balancer the session is theirs: Erga refuses none for its age.
  for (const signIn of [
    { mode: "gate", at: "inside", sso: { idp: "access" } },
    { mode: "gate", at: "alb", alb: {} },
  ])
    expect((await sessionOf(on(signIn), req(89 * 24, { dest: "document" })))?.login).toBe("bob");
  // Off again: age refuses nobody.
  await dir.config.set(root, "sign_in_recheck_hours", null);
  dir.config.forget();
  expect((await sessionOf(gate, req(89 * 24)))?.login).toBe("bob");
});
