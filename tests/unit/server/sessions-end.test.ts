// No admin removes an account: the one rule that is set decides who comes in, and an admin takes a user off the list
// of people (the account stays). A person's own sign-out ends their sign-ins at once, on every isolate, and bans
// nobody. A place on the list taken away, and given back, counts at once on every isolate too.

import * as Effect from "effect/Effect";
import { expect, setSystemTime, test } from "bun:test";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { endsFrom } from "../../../document/model/access.ts";
import { type Caller, withCaller } from "../../../gate/caller.ts";
import { ASK } from "../../../gate/core.ts";
import { Directory, type Param, type Sql } from "../../../server/directory/index.ts";
import { forwarded } from "../../../server/documents/routes.ts";
import { text } from "../../../server/http.ts";
import { sessionOf, signedOut } from "../../../server/identity/admit.ts";
import { Grants } from "../../../server/identity/grants.ts";
import { frontSignInDays, isAccessMode, isAlbMode, signInOf } from "../../../server/identity/mode.ts";
import type { Platform } from "../../../server/platform.ts";
import { grantEnds, roomChecks, tabFrom } from "../../../worker/objects/room-checks.ts";
import { memoryRefusals, RoomSocketQueue } from "../../../worker/objects/room-socket-queue.ts";
import { ROOT, server as app, signIn } from "../../helpers/app.ts";
import { memory } from "../../helpers/memory-sql.ts";

test("no admin removes an account or ends its sessions: no endpoint; set_user's Remove takes a user off the list, or deletes a waiting invite", async () => {
  const s = app();
  const root = { login: "tester", admin: true };
  await Effect.runPromise(s.dir.users.add(root, "ada", { role: "admin" }));
  await Effect.runPromise(s.dir.users.add(root, "bob", { role: "user" }));
  const waiter = await Effect.runPromise(s.dir.people.add(root, { provider: "sso", handle: "waiter@example.com", subject: null }, "user"));
  const { cookie } = await signIn(s, "ada");
  const post = (path: string, body: Record<string, unknown>) =>
    s.fetch(path, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json", Origin: ROOT },
      body: JSON.stringify(body),
    });

  expect((await post("/api/admin/remove", { login: "bob" })).status).toBe(404);
  expect((await post("/api/tools/set_user", { action: "bogus", login: "bob" })).status).toBe(400);
  // Remove names a waiting invite or a user: with neither, nothing. An admin stays on: admins always sign in.
  const grant = await Effect.runPromise(
    s.platform.grants.make({ login: "bob", provider: "github", subject: "7" }, "Bob CLI", { scope: "documents" })
  );
  expect((await post("/api/tools/set_user", { action: "remove" })).status).toBe(400);
  expect((await post("/api/tools/set_user", { action: "remove", login: "ada" })).status).toBe(403);
  expect((await post("/api/tools/set_user", { action: "remove", login: "nobody" })).status).toBe(404);
  expect(await s.dir.users.get("bob", { fresh: true })).toMatchObject({ role: "user", access: true, ended: 0 });
  expect(await s.dir.users.allowed("bob")).toBe(true);
  // With a login, it takes the user off the list of people: they sign in no more while the listed people do. The
  // account stays, with its role; its sessions are not ended, and its agents' grants are not revoked.
  const off = await post("/api/tools/set_user", { action: "remove", login: "bob" });
  expect([off.status, await off.json()]).toEqual([
    200,
    expect.objectContaining({ result: expect.objectContaining({ login: "bob", role: "user", roleLabel: "User" }) }),
  ]);
  expect(await s.dir.users.get("bob", { fresh: true })).toMatchObject({ role: "user", access: false, ended: 0 });
  expect(await s.dir.users.allowed("bob")).toBe(false);
  expect(await s.platform.grants.good({ p: "github", sub: "7", g: grant.id })).not.toBeNull();
  expect((await Effect.runPromise(s.dir.config.history(root, { limit: 1 }))).versions[0]).toMatchObject({
    by: "ada",
    changes: [{ key: "user", user: { login: "bob", event: "removed" } }],
  });
  // A waiting invite, by its id: deleted, and the changelog says so.
  const gone = await post("/api/tools/set_user", { action: "remove", person: waiter.id });
  expect([gone.status, await gone.json()]).toEqual([200, expect.objectContaining({ result: { removed: { person: waiter.id } } })]);
  expect(await Effect.runPromise(s.dir.people.list(root))).toEqual([]);
  const hist = await Effect.runPromise(s.dir.config.history(root, { limit: 3 }));
  expect(hist.versions[0]!.changes.map((c) => c.user)).toEqual([{ login: "Single sign-on waiter@example.com", event: "removed" }]);
});

test("a place on the list taken away and given back takes effect immediately across separate isolates without waiting for 10s cache expiry", async () => {
  const sql = memory();
  const root = { login: "root", admin: true };
  const isoA = new Directory(sql, { admins: ["root"], defaults: { sign_in: "people" } });
  const isoB = new Directory(sql, { admins: ["root"], defaults: { sign_in: "people" } });

  await Effect.runPromise(isoA.users.add(root, "bob", { role: "user" }));
  expect(await isoB.users.allowed("bob")).toBe(true);

  // Take bob off the list on Isolate A; prime Isolate B's 10s negative cache for both users & who can sign in.
  await Effect.runPromise(isoA.users.unlist(root, "bob"));
  isoB.users.forget("bob");
  isoB.forgetAccess("bob");
  expect(await isoB.users.allowed("bob")).toBe(false);
  expect(await isoB.users.signedIn("bob")).toBeNull();

  // Re-add bob on Isolate A: Isolate B admits bob immediately (0 ms) via allowed() and signedIn().
  await Effect.runPromise(isoA.users.setRole(root, "bob", "user"));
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
  const isoA = new Directory(baseSql, { admins: ["root"], defaults: { sign_in: "people" } });
  const isoB = new Directory(countedSql, { admins: ["root"], defaults: { sign_in: "people" } });

  await Effect.runPromise(isoA.users.add(root, "bob", { role: "user" }));
  await Effect.runPromise(
    isoA.identities.link("bob", {
      provider: "sso",
      subject: "sub-bob",
      handle: "bob@example.com",
      name: "Bob",
      emails: [{ email: "bob@example.com", verified: true }],
    })
  );

  const platformB = {
    dev: () => false,
    signIn: { mode: "gate", at: "inside", sso: { idp: "oidc" } },
    directory: isoB,
  } as unknown as Platform;

  const signInAt = Date.now() - 5_000;
  const reqFor = (i: number, path = "/api/tools/whoami") =>
    withCaller(
      new Request(`https://erga.example.com${path}`, {
        method: path == "/api/tools/whoami" ? "POST" : "GET",
      }),
      {
        kind: "person",
        p: "sso",
        sub: "sub-bob",
        email: "bob@example.com",
        name: "Bob",
        i,
        e: Math.floor(i / 1000) + 3600,
      }
    );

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
  // Taken off the list on Isolate A, while the listed people sign in: Isolate B refuses that sign-in at once.
  await Effect.runPromise(isoA.users.unlist(root, "bob"));
  expect(await sessionOf(platformB, reqFor(againAt + 1_000))).toBeNull();
  // Given back on Isolate A: Isolate B admits him at once, and holds no refusal on. Then taken away again.
  await Effect.runPromise(isoA.users.setRole(root, "bob", "user"));
  expect((await sessionOf(platformB, reqFor(againAt + 1_000)))?.login).toBe("bob");
  await Effect.runPromise(isoA.users.unlist(root, "bob"));
  expect(await sessionOf(platformB, reqFor(againAt + 1_000))).toBeNull();

  // 3. While anyone signs in, a sign-out on Isolate A still ends old sessions immediately on Isolate B, while a fresh
  //    sign-in after it is admitted by the rule that is set.
  await Effect.runPromise(isoA.config.set(root, "sign_in", "anyone"));
  const openSignIn = againAt + 2_000;
  expect((await sessionOf(platformB, reqFor(openSignIn)))?.login).toBe("bob");
  const openOut = openSignIn + 1_000;
  await isoA.users.endSessions("bob", openOut);
  const staleOpenReq = reqFor(openSignIn, "/api/tools/whoami");
  expect(await sessionOf(platformB, staleOpenReq)).toBeNull();
  expect(signedOut(platformB, staleOpenReq, text("ok", 200)).headers[ASK]).toBe("out");
  expect((await sessionOf(platformB, reqFor(openOut + 1_000)))?.login).toBe("bob");
});

test("the age of a person's last sign-in stops nothing of theirs: an agent's token and an open tab go on until the token ends, a revoke, or a role taken away", async () => {
  const root = { login: "root", admin: true };
  const sql = memory();
  const dir = new Directory(sql, { admins: ["root"], defaults: { sign_in: "people" } });
  await Effect.runPromise(dir.users.add(root, "bob", { role: "user" }));
  await Effect.runPromise(
    dir.identities.link("bob", {
      provider: "sso",
      subject: "sub-bob",
      handle: "bob@example.com",
      name: "Bob",
      emails: [{ email: "bob@example.com", verified: true }],
    })
  );
  const grants = new Grants(sql, dir);
  const grant = await Effect.runPromise(
    grants.make({ login: "bob", provider: "sso", subject: "sub-bob" }, "Claude Code", { scope: "documents" })
  );
  const platform = {
    dev: () => false,
    signIn: { mode: "gate", at: "inside", sso: { idp: "oidc" } },
    directory: dir,
    grants,
    pagesDomain: () => "pages.example.com",
  } as unknown as Platform;
  const HOUR = 3_600_000;
  const start = Date.now();
  const request = (caller: Caller) => withCaller(new Request("https://erga.example.com/api/tools/documents"), caller);
  const agent = () => sessionOf(platform, request({ kind: "agent", p: "sso", sub: "sub-bob", g: grant.id }));
  // Bob's browser, with a sign-in made `hours` ago (the gate ends a sign-in's cookie; the server asks no age).
  const bob = (hours: number) =>
    sessionOf(
      platform,
      request({ kind: "person", p: "sso", sub: "sub-bob", email: "bob@example.com", name: "Bob", i: Date.now() - hours * HOUR, e: 1e12 })
    );
  // An open tab sends a message to its document's room, with the room's own checks: whether the room takes it. (It
  // closes the tab when it does not.)
  const room = async (agent?: string) => {
    const seen = { taken: false, closed: 0 };
    const queue = new RoomSocketQueue<object>({
      refusals: memoryRefusals(),
      ...roomChecks(
        () => grants,
        () => dir
      ),
      onUnsure: () => {},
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
  try {
    // 20 days after his last sign-in: his agent's token, its open connection and his browser's open tab all go on.
    setSystemTime(new Date(start + 20 * 24 * HOUR));
    expect([(await agent())?.agent?.id ?? null, await grants.live("bob", grant.id), await room(), await room(grant.id)]).toEqual([
      grant.id,
      true,
      true,
      true,
    ]);
    expect((await bob(20 * 24))?.login).toBe("bob");
    // The token's own end stops the agent and its tab, and not his browser's.
    setSystemTime(new Date(grant.expires));
    expect([(await agent())?.agent?.id ?? null, await grants.live("bob", grant.id), await room(grant.id), await room()]).toEqual([
      null,
      false,
      false,
      true,
    ]);
    // A revoke closes the agent's tab, and not his browser's. A role taken away closes his browser's.
    setSystemTime(new Date(start));
    expect(await room(grant.id)).toBe(true);
    await grants.revoke("bob", grant.id);
    expect([await room(grant.id), await room()]).toEqual([false, true]);
    await Effect.runPromise(dir.users.add(root, "bob", { access: false }));
    expect(await room()).toBe(false);
  } finally {
    setSystemTime();
  }
});

test("a sign-in says when it ends, and its document hears it: the gate's end; behind the load balancer a sign-in's length from now; an agent's token's end, which the room reads again when it comes; nobody's request and what a browser claims say none", async () => {
  const sql = memory();
  // (The load balancer's session is locked into the setting: two days here.)
  const dir = new Directory(sql, { admins: ["root"], defaults: { anyone_sign_in: false }, locked: { sign_in_days: 2 } });
  await Effect.runPromise(dir.users.add({ login: "root", admin: true }, "bob", { role: "user" }));
  const id = { provider: "sso", subject: "sub-bob" };
  await Effect.runPromise(
    dir.identities.link("bob", {
      ...id,
      handle: "bob@example.com",
      name: "Bob",
      emails: [{ email: "bob@example.com", verified: true }],
    })
  );
  const grants = new Grants(sql, dir);
  const grant = await Effect.runPromise(grants.make({ login: "bob", ...id }, "Claude Code", { scope: "documents" }));
  const platform = (at: "inside" | "alb") =>
    ({
      dev: () => false,
      signIn: { mode: "gate", at, sso: { idp: "oidc" } },
      directory: dir,
      grants,
      pagesDomain: () => "pages.example.com",
    }) as unknown as Platform;
  const url = new URL("https://erga.example.com/d/abc/api/room");
  // The browser's own request claims an end: never what the document hears (the tab that its object makes).
  const request = (caller: Caller) => withCaller(new Request(url, { headers: { [DOC_HEADERS.ends]: "9" } }), caller);
  const heard = (session: Awaited<ReturnType<typeof sessionOf>>) =>
    tabFrom(forwarded(request({ kind: "none" }), url, "/api/room", session)).ends;
  const now = Date.now();
  const end = Math.floor(now / 1000) + 300;
  const bob = (at: "inside" | "alb") =>
    sessionOf(
      platform(at),
      request({ kind: "person", p: "sso", sub: "sub-bob", email: "bob@example.com", name: "Bob", i: now - 1000, e: end })
    );
  // Erga's own gate (and Cloudflare Access): the end that the gate gave the sign-in.
  const own = await bob("inside");
  expect([own?.login, own?.ends, heard(own)]).toEqual(["bob", end * 1000, end * 1000]);
  // The load balancer's proof ends in minutes: what opens now ends the setting's two days from now.
  const DAY = 24 * 3_600_000;
  const before = Date.now();
  const alb = await bob("alb");
  expect(alb!.ends! >= before + 2 * DAY && alb!.ends! <= Date.now() + 2 * DAY).toBe(true);
  expect(heard(alb)).toBe(alb!.ends!);
  // An agent's request says its token's end. When that comes the room asks the server for the end now (grantEnds):
  // the same one until then, a later one after a renewal, and none once the token has ended or was revoked, for
  // another person, or with no token.
  const agent = await sessionOf(platform("inside"), request({ kind: "agent", p: "sso", sub: "sub-bob", g: grant.id }));
  expect([agent?.agent?.id, agent?.ends, heard(agent)]).toEqual([grant.id, grant.expires, grant.expires]);
  const ends = grantEnds(() => grants);
  expect([await ends("bob", grant.id), await ends("BOB", grant.id), await ends("root", grant.id), await ends("bob", "")]).toEqual([
    grant.expires,
    grant.expires,
    null,
    null,
  ]);
  expect([await grants.ends("bob", grant.id, grant.expires - 1), await grants.ends("bob", grant.id, grant.expires)]).toEqual([
    grant.expires,
    null,
  ]);
  await sql.run("UPDATE agent_grants SET expires = ?1 WHERE id = ?2", grant.expires + DAY, grant.id);
  expect(await grants.ends("bob", grant.id, grant.expires)).toBe(grant.expires + DAY);
  await grants.revoke("bob", grant.id);
  expect(await ends("bob", grant.id)).toBeNull();
  expect(heard(null)).toBeUndefined();
  // The header: a number of milliseconds, or none.
  const read = (v?: string) => endsFrom(new Headers(v == null ? {} : { [DOC_HEADERS.ends]: v }));
  expect([read(), read(""), read("soon"), read("1700000000000")]).toEqual([undefined, undefined, undefined, 1_700_000_000_000]);
});

test("where a front holds the session (Cloudflare Access, the load balancer), a sign-in lasts the days of its hours, else what setup makes; elsewhere the admins say", () => {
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
  const access = { team: "example", aud: "a".repeat(64) };
  const cases: [string, number | null][] = [
    ["", null],
    [JSON.stringify({ oidc }), null],
    [JSON.stringify({ access }), 30],
    [JSON.stringify({ access: { ...access, hours: 8 } }), 1],
    [JSON.stringify({ access: { ...access, hours: 24 } }), 1],
    [JSON.stringify({ access: { ...access, hours: 25 } }), 2],
    [JSON.stringify({ access: { ...access, hours: 720 } }), 30],
    [JSON.stringify({ alb }), 7],
    [JSON.stringify({ alb: { ...alb, hours: 48 } }), 2],
    [JSON.stringify({ access: { ...access, hours: "8" } }), 30],
    [JSON.stringify({ access: { ...access, hours: 0 } }), 30],
    [JSON.stringify({ access: { ...access, hours: 1.5 } }), 30],
    [JSON.stringify({ access: { ...access, hours: 99_999 } }), 90],
  ];
  for (const [sso, days] of cases) {
    expect(frontSignInDays(sso)).toBe(days);
    const signIn = signInOf({
      sso,
      ssoSecret: "secret",
      oidc: "",
      oidcSecret: "",
      apps: { github: { clientId: "", secret: "" }, google: { clientId: "", secret: "" } },
      origins: { github: null, google: null },
    });
    expect(isAccessMode(signIn) || isAlbMode(signIn)).toBe(days != null);
  }
  // Not JSON at all: no front's session (and the server does not come up: signInOf throws).
  expect(frontSignInDays("{")).toBeNull();
});
