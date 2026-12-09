// No admin removes a user: the sign-in decides who comes in. A person's own sign-out ends their sign-ins at once, on
// every isolate, and bans nobody. A role taken away, and given back, counts at once on every isolate too.

import { expect, setSystemTime, test } from "bun:test";
import { ASK, CALLER } from "../../../gate/core.ts";
import { writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { Directory, type Param, type Sql } from "../../../server/directory/index.ts";
import { text } from "../../../server/http.ts";
import { sessionOf, signedOut } from "../../../server/identity/admit.ts";
import { Grants } from "../../../server/identity/grants.ts";
import { frontSession, isAccessMode, isAlbMode, signInOf } from "../../../server/identity/mode.ts";
import type { Platform } from "../../../server/platform.ts";
import { roomChecks } from "../../../worker/objects/room-checks.ts";
import { RoomSocketQueue } from "../../../worker/objects/room-socket-queue.ts";
import { ROOT, server as app, signIn } from "../../helpers/app.ts";
import { memory } from "../../helpers/memory-sql.ts";

test("no admin removes a user or ends their sessions: no endpoint and no set_user action; Remove deletes a waiting invite only", async () => {
  const s = app();
  const root = { login: "tester", admin: true };
  await s.dir.users.add(root, "ada", { role: "admin" });
  await s.dir.users.add(root, "bob", { role: "user" });
  const waiter = await s.dir.people.add(root, { provider: "sso", handle: "waiter@example.com", subject: null }, "user");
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
  expect(await s.dir.users.get("bob", { fresh: true })).toMatchObject({ role: "user", access: true, ended: 0 });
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
  const isoA = new Directory(sql, { admins: ["root"], defaults: { anyone_sign_in: false } });
  const isoB = new Directory(sql, { admins: ["root"], defaults: { anyone_sign_in: false } });

  await isoA.users.add(root, "bob", { role: "user" });
  expect(await isoB.users.allowed("bob")).toBe(true);

  // Take bob's access away on Isolate A; prime Isolate B's 10s negative cache for both users & access rules.
  await isoA.users.add(root, "bob", { access: false });
  isoB.users.forget("bob");
  isoB.forgetAccess("bob");
  expect(await isoB.users.allowed("bob")).toBe(false);
  expect(await isoB.users.signedIn("bob")).toBeNull();

  // Re-add bob on Isolate A: Isolate B admits bob immediately (0 ms) via allowed() and signedIn().
  await isoA.users.setRole(root, "bob", "user");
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
  const isoA = new Directory(baseSql, { admins: ["root"], defaults: { anyone_sign_in: false } });
  const isoB = new Directory(countedSql, { admins: ["root"], defaults: { anyone_sign_in: false } });

  await isoA.users.add(root, "bob", { role: "user" });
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
  // His explicit access taken away on Isolate A, with no domain/Anyone rule for him: Isolate B refuses that sign-in at once.
  await isoA.users.add(root, "bob", { access: false });
  expect(await sessionOf(platformB, reqFor(againAt + 1_000))).toBeNull();
  // Given back on Isolate A: Isolate B admits him at once, and holds no refusal on. Then taken away again.
  await isoA.users.setRole(root, "bob", "user");
  expect((await sessionOf(platformB, reqFor(againAt + 1_000)))?.login).toBe("bob");
  await isoA.users.add(root, "bob", { access: false });
  expect(await sessionOf(platformB, reqFor(againAt + 1_000))).toBeNull();

  // 3. With Anyone can sign in on, a sign-out on Isolate A still ends old sessions immediately on Isolate B, while a fresh
  //    sign-in after it is admitted per normal access rules.
  await isoA.config.set(root, "anyone_sign_in", true);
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
  const sql = memory();
  const dir = new Directory(sql, { admins: ["root"], defaults: { anyone_sign_in: false } });
  await dir.users.add(root, "bob", { role: "user" });
  for (const provider of ["sso", "github"])
    await dir.identities.link("bob", {
      provider,
      subject: "sub-bob",
      handle: "bob@example.com",
      name: "Bob",
      emails: [{ email: "bob@example.com", verified: true }],
    });
  const on = (signIn: unknown, directory = dir) =>
    ({ dev: () => false, signIn, directory, pagesDomain: () => "pages.example.com" }) as unknown as Platform;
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
  // Behind Cloudflare Access and the load balancer the session is theirs (the server's directory knows it from the
  // sign-in's setting): Erga refuses none for its age.
  for (const [frontSession, signIn] of [
    ["access", { mode: "gate", at: "inside", sso: { idp: "access" } }],
    ["alb", { mode: "gate", at: "alb", alb: {} }],
  ] as const) {
    const locked = { sign_in_recheck_hours: 8 };
    const fronts = new Directory(sql, { admins: ["root"], defaults: { anyone_sign_in: false }, locked, frontSession });
    expect((await sessionOf(on(signIn, fronts), req(89 * 24, { dest: "document" })))?.login).toBe("bob");
  }
  // Off again: age refuses nobody.
  await dir.config.set(root, "sign_in_recheck_hours", null);
  dir.config.forget();
  expect((await sessionOf(gate, req(89 * 24)))?.login).toBe("bob");
});

test("the re-check follows a person: their agents' tokens and open connections count only while their last sign-in is younger than its hours, and again after the next one", async () => {
  const root = { login: "root", admin: true };
  const sql = memory();
  const dir = new Directory(sql, { admins: ["root"], defaults: { anyone_sign_in: false } });
  await dir.users.add(root, "bob", { role: "user" });
  await dir.identities.link("bob", {
    provider: "sso",
    subject: "sub-bob",
    handle: "bob@example.com",
    name: "Bob",
    emails: [{ email: "bob@example.com", verified: true }],
  });
  const grants = new Grants(sql, dir);
  const grant = await grants.make({ login: "bob", provider: "sso", subject: "sub-bob" }, "Claude Code", { scope: "documents" });
  const platform = {
    dev: () => false,
    signIn: { mode: "gate", at: "inside", sso: { idp: "oidc" } },
    directory: dir,
    grants,
    pagesDomain: () => "pages.example.com",
  } as unknown as Platform;
  const HOUR = 3_600_000;
  const start = Date.now();
  const request = (caller: Parameters<typeof writeCaller>[0]) =>
    new Request("https://erga.example.com/api/tools/documents", { headers: { [CALLER]: writeCaller(caller, webPort) } });
  const agent = () => sessionOf(platform, request({ kind: "agent", p: "sso", sub: "sub-bob", g: grant.id }));
  // Bob's browser, with a sign-in made `hours` ago.
  const bob = (hours: number) =>
    sessionOf(
      platform,
      request({ kind: "person", p: "sso", sub: "sub-bob", email: "bob@example.com", name: "Bob", i: Date.now() - hours * HOUR, e: 1e12 })
    );
  // Bob's browser's open tab sends a message to its document's room, with the room's own checks: whether the room takes
  // it. (It closes the tab when it does not.)
  const room = async (of: Directory = dir, agent?: string) => {
    const seen = { taken: false, closed: 0 };
    const queue = new RoomSocketQueue<object>({
      ...roomChecks(
        () => grants,
        () => of
      ),
      onRevoked: () => void seen.closed++,
    });
    await queue.message(
      {},
      () => ({ who: { login: "bob" }, grant: agent }),
      async () => void (seen.taken = true)
    );
    expect(seen.closed).toBe(seen.taken ? 0 : 1);
    return seen.taken;
  };
  // Their agent's token, its open connection (the room's and the bridge's ask `live`), and a browser's open tab.
  const counts = async () => [(await agent())?.agent?.id ?? null, await grants.live("bob", grant.id), await room()];
  const all = [grant.id, true, true];
  const none = [null, false, false];
  // What the database is asked of the identities' checks: each write of a last check, and each read of one for a connection.
  const asked = { writes: 0, reads: 0 };
  const { run, all: read } = sql;
  sql.run = (q, ...p) => {
    if (q.startsWith("UPDATE identities SET last_used")) asked.writes++;
    return run.call(sql, q, ...p);
  };
  sql.all = ((q: string, ...p: Parameters<typeof read> extends [string, ...infer P] ? P : never) => {
    if (q.startsWith("SELECT MAX(COALESCE(last_used")) asked.reads++;
    return read.call(sql, q, ...p);
  }) as typeof read;
  try {
    // Off: a last sign-in of 20 days counts.
    setSystemTime(new Date(start + 20 * 24 * HOUR));
    expect(await counts()).toEqual(all);

    // On, at 8 hours: nothing of Bob's counts, since his last sign-in is 20 days old.
    await dir.config.set(root, "sign_in_recheck_hours", 8);
    expect(await counts()).toEqual(none);
    // His old browser gives him no new check, whatever it asks.
    expect(await bob(20 * 24)).toBeNull();
    expect(await counts()).toEqual(none);

    // He signs in again (the gate made the sign-in by itself: its first request here is his check): all count again,
    // with no new token. That is the one write of a check so far.
    expect(asked.writes).toBe(0);
    expect((await bob(0))?.login).toBe("bob");
    expect(asked.writes).toBe(1);
    expect(await counts()).toEqual(all);
    // 7 hours later they still count. A request of the same sign-in writes nothing, and a connection's check asks
    // the database nothing while the check it has is young.
    setSystemTime(new Date(Date.now() + 7 * HOUR));
    const reads = asked.reads;
    expect((await bob(7))?.login).toBe("bob");
    expect(await counts()).toEqual(all);
    expect([asked.writes, asked.reads - reads]).toEqual([1, 0]);
    // After 8 hours without him, they stop again: at 8 hours to the millisecond, not before.
    const signedIn = Date.now() - 7 * HOUR;
    expect([await dir.recheck.lately("bob", signedIn + 8 * HOUR - 1), await dir.recheck.lately("bob", signedIn + 8 * HOUR)]).toEqual([
      true,
      false,
    ]);
    expect([dir.recheck.counts(signedIn, "8", signedIn + 8 * HOUR - 1), dir.recheck.counts(signedIn, "8", signedIn + 8 * HOUR)]).toEqual([
      true,
      false,
    ]);
    setSystemTime(new Date(Date.now() + HOUR));
    expect(await counts()).toEqual(none);
    // A sign-in within a minute of the check kept is the same one (the callback wrote it): no write.
    await dir.recheck.passed("sso", "sub-bob", { i: signedIn + 59_000, e: 1e12 }, signedIn, "8");
    expect(asked.writes).toBe(1);

    // A person with no identity (local development's people) has no provider to check with: they count.
    expect(await dir.recheck.lately("root")).toBe(true);
    // Behind the load balancer Erga knows no time of a sign-in: the age of a check stops nothing there.
    const locked = { sign_in_recheck_hours: 8 };
    const front = (frontSession: "access" | "alb") =>
      new Directory(sql, { admins: ["root"], defaults: { anyone_sign_in: false }, locked, frontSession });
    const alb = front("alb");
    expect([await new Grants(sql, alb).live("bob", grant.id), await alb.recheck.lately("bob"), await room(alb)]).toEqual([
      true,
      true,
      true,
    ]);
    expect((await new Grants(sql, alb).good({ p: "sso", sub: "sub-bob", g: grant.id }))?.id).toBe(grant.id);
    // (Each request is a new sign-in there: none is written as a check.)
    await alb.recheck.passed("sso", "sub-bob", { i: Date.now(), e: Date.now() / 1000 + 3600 }, 0, null);
    expect(asked.writes).toBe(1);

    // Behind Cloudflare Access the setting is the hours of Access's session (8 here), and Bob's check is his session
    // there. Access signs his agent in by itself and asks nobody about it again: Erga does. His last check is old, so
    // his agent is nobody, its connection is closed, and his open tab too.
    const access = front("access");
    const signIn = { mode: "gate", at: "inside", sso: { idp: "access" } };
    const behind = { ...platform, signIn, directory: access, grants: new Grants(sql, access) } as unknown as Platform;
    const viaAccess = async () => [
      (await sessionOf(behind, request({ kind: "agent", p: "access", sub: "sub-bob", g: "", c: "client-1" })))?.login ?? null,
      await behind.grants.live("bob", grant.id),
      await room(access),
    ];
    // Bob's browser comes by Access, which gave him a session of `hours`.
    const comes = async (hours: number) => {
      const e = Math.floor(Date.now() / 1000) + hours * 3600;
      const caller = { kind: "person", p: "access", sub: "sub-bob", email: "bob@example.com", name: "Bob", i: Date.now(), e } as const;
      return (await sessionOf(behind, request(caller)))?.login;
    };
    expect(await viaAccess()).toEqual([null, false, false]);
    // He opens a page. Access's session is longer than the setting says (24 hours, not 8): all of his counts until
    // that session ends, not for 8 hours, and with no question to anyone.
    expect(await comes(24)).toBe("bob");
    expect(asked.writes).toBe(2);
    expect(await viaAccess()).toEqual(["bob", true, true]);
    setSystemTime(new Date(Date.now() + 24 * HOUR - 2000));
    expect(await viaAccess()).toEqual(["bob", true, true]);
    setSystemTime(new Date(Date.now() + 3000));
    expect(await viaAccess()).toEqual([null, false, false]);
    // A session shorter than the setting says (1 hour): until its own end. A request of the same session writes nothing.
    expect(await comes(1)).toBe("bob");
    expect(await comes(1)).toBe("bob");
    expect(asked.writes).toBe(3);
    setSystemTime(new Date(Date.now() + HOUR - 2000));
    expect(await viaAccess()).toEqual(["bob", true, true]);
    setSystemTime(new Date(Date.now() + 3000));
    expect(await viaAccess()).toEqual([null, false, false]);
    // (Back to a sign-in of Erga's own that counts, for the rest.)
    expect((await bob(0))?.login).toBe("bob");

    // Off again: all count.
    await dir.config.set(root, "sign_in_recheck_hours", null);
    dir.config.forget();
    expect(await counts()).toEqual(all);
    // (The room's other checks stay. An agent's tab is its grant's: revoked, the room closes it, and not Bob's browser's.
    // A person whose role is taken away loses their open tab.)
    expect(await room(dir, grant.id)).toBe(true);
    await grants.revoke("bob", grant.id);
    expect([await room(dir, grant.id), await room()]).toEqual([false, true]);
    await dir.users.add(root, "bob", { access: false });
    expect(await room()).toBe(false);
  } finally {
    setSystemTime();
  }
});

test("a front's own session is the re-check exactly where the sign-in is Cloudflare Access or the load balancer; its hours are the sign-in setting's, else what setup makes", () => {
  const oidc = {
    issuer: "https://id.example.com",
    authorize: "https://id.example.com/a",
    token: "https://id.example.com/t",
    client: "erga",
  };
  const alb = {
    signer: "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/erga/50dc6c495c0c9188",
    issuer: "https://id.example.com",
    client: "erga",
  };
  const cases: [string, number | null][] = [
    ["", null],
    [JSON.stringify({ oidc }), null],
    [JSON.stringify({ access: { team: "example", aud: "a".repeat(64) } }), 24],
    [JSON.stringify({ access: { team: "example", aud: "a".repeat(64), hours: 8 } }), 8],
    [JSON.stringify({ alb }), 168],
    [JSON.stringify({ alb: { ...alb, hours: 48 } }), 48],
    [JSON.stringify({ access: { team: "example", aud: "a".repeat(64), hours: "8" } }), 24],
  ];
  for (const [sso, hours] of cases) {
    expect(frontSession(sso)?.hours ?? null).toBe(hours);
    expect(frontSession(sso)?.front ?? null).toBe(hours == null ? null : sso.includes('"access"') ? "access" : "alb");
    const signIn = signInOf({
      sso,
      ssoSecret: "secret",
      oidc: "",
      oidcSecret: "",
      apps: { github: { clientId: "", secret: "" }, google: { clientId: "", secret: "" } },
      origins: { github: null, google: null },
    });
    expect(isAccessMode(signIn) || isAlbMode(signIn)).toBe(hours != null);
  }
  // Not JSON at all: no front's session (and the server does not come up: signInOf throws).
  expect(frontSession("{")).toBeNull();
});
