// Unified admin Remove (POST /api/admin/remove & set_user action "remove") and instant cross-isolate session stop & re-add.

import { expect, test } from "bun:test";
import { ASK, CALLER, seal } from "../../../gate/core.ts";
import { writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { Directory, type Param, type Sql } from "../../../server/directory/index.ts";
import { text } from "../../../server/http.ts";
import { removed, sessionOf, signedOut } from "../../../server/identity/admit.ts";
import { edgeKey } from "../../../server/identity/caller.ts";
import type { Platform } from "../../../server/platform.ts";
import { VIA } from "../../../shared/attribution.ts";
import { ROOT, server as app, signIn } from "../../helpers/app.ts";
import { memory } from "../../helpers/memory-sql.ts";

test("POST /api/admin/remove and set_user remove end sessions, grants, waiting invites, and sockets; guard last admin", async () => {
  const evicted: string[] = [];
  const s = app();
  s.dir.users.userRemoved = async (login) => {
    evicted.push(login);
  };
  const root = { login: "tester", admin: true };
  await s.dir.users.add(root, "ada", { role: "admin" });
  await s.dir.users.add(root, "bob", { role: "user", access: "write" });
  await s.dir.users.add(root, "cy", { role: "user", access: "write" });
  await s.sql.run(
    "INSERT INTO identities (provider, subject, login, handle, created) VALUES ('sso', 'sub-bob', 'bob', 'bob@example.com', 1)"
  );
  await s.sql.run("INSERT INTO emails (login, provider, subject, email, seen) VALUES ('bob', 'sso', 'sub-bob', 'bob@example.com', 1)");
  await s.dir.people.add(root, { provider: "sso", handle: "waiter@example.com", subject: null }, "write");

  const { cookie: adaCookie } = await signIn(s, "ada");
  const { cookie: cyCookie } = await signIn(s, "cy");

  // Unauthenticated (signed out of local dev login) -> 401
  const noAuth = await s.fetch("/api/admin/remove", {
    method: "POST",
    headers: { Cookie: "erga_signed_out=1", "Content-Type": "application/json", Origin: ROOT },
    body: JSON.stringify({ login: "bob" }),
  });
  expect(noAuth.status).toBe(401);

  // Non-admin -> 403
  const nonAdmin = await s.fetch("/api/admin/remove", {
    method: "POST",
    headers: { Cookie: cyCookie, "Content-Type": "application/json", Origin: ROOT },
    body: JSON.stringify({ login: "bob" }),
  });
  expect(nonAdmin.status).toBe(403);

  // Cross-origin browser POST -> 403
  const crossOrigin = await s.fetch("/api/admin/remove", {
    method: "POST",
    headers: { Cookie: adaCookie, "Content-Type": "application/json", Origin: "https://evil.example.org" },
    body: JSON.stringify({ login: "bob" }),
  });
  expect(crossOrigin.status).toBe(403);

  // Missing login and email -> 400
  const emptyBody = await s.fetch("/api/admin/remove", {
    method: "POST",
    headers: { Cookie: adaCookie, "Content-Type": "application/json", Origin: ROOT },
    body: JSON.stringify({}),
  });
  expect(emptyBody.status).toBe(400);

  // Unknown user -> 404
  const unknown = await s.fetch("/api/admin/remove", {
    method: "POST",
    headers: { Cookie: adaCookie, "Content-Type": "application/json", Origin: ROOT },
    body: JSON.stringify({ email: "nobody@example.com" }),
  });
  expect(unknown.status).toBe(404);

  // Separate legacy action is gone: only the single Remove endpoint and set_user action "remove" exist.
  const removedAction = await s.fetch("/api/tools/set_user", {
    method: "POST",
    headers: { Cookie: adaCookie, "Content-Type": "application/json", Origin: ROOT },
    body: JSON.stringify({ action: "bogus", login: "bob" }),
  });
  expect(removedAction.status).toBe(400);

  // Seed active grant + expired Access client grant for bob (remove must revoke BOTH so Access client cannot auto-renew).
  const bobDocGrant = await s.platform.grants.make({ login: "bob", provider: "sso", subject: "sub-bob" }, "Bob CLI", {
    scope: "documents",
  });
  const expiredAccess = await s.platform.grants.forAccessClient(
    { p: "access", sub: "sub-bob", c: "cf-bob-1" },
    "bob",
    "Bob Bridge",
    1_000_000
  );
  expect(expiredAccess).not.toBeNull();

  // Admin removes bob by email via POST /api/admin/remove.
  const res = await s.fetch("/api/admin/remove", {
    method: "POST",
    headers: { Cookie: adaCookie, "Content-Type": "application/json", Origin: ROOT },
    body: JSON.stringify({ email: "BOB@EXAMPLE.COM" }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { ok: boolean; login: string; sessionsEnded: boolean; grantsRevoked: number };
  expect(body).toMatchObject({ ok: true, login: "bob", sessionsEnded: true, grantsRevoked: 2 });
  expect(evicted).toContain("bob");

  // Bob's grants are revoked, and expired Access client grant cannot auto-renew.
  expect(await s.platform.grants.good({ p: "sso", sub: "sub-bob", g: bobDocGrant.id })).toBeNull();
  expect(await s.platform.grants.forAccessClient({ p: "access", sub: "sub-bob", c: "cf-bob-1" }, "bob", "Bob Bridge")).toBeNull();

  // Changelog recorded `removed` and `/admin/changes` renders it.
  const hist = await s.dir.config.history(root, { limit: 5 });
  expect(hist.versions.some((v) => v.changes.some((c) => c.user?.login == "bob" && c.user?.event == "removed"))).toBe(true);
  const changesHtml = await (
    await s.fetch("/admin/changes", { headers: { Cookie: adaCookie, Accept: "text/html", "Sec-Fetch-Dest": "document" } })
  ).text();
  expect(changesHtml).toContain("removed");

  // set_user tool with action: "remove" clears waiting invites by email too.
  const waiterRes = await s.fetch("/api/tools/set_user", {
    method: "POST",
    headers: { Cookie: adaCookie, "Content-Type": "application/json", Origin: ROOT },
    body: JSON.stringify({ action: "remove", email: "waiter@example.com" }),
  });
  expect(waiterRes.status).toBe(200);
  expect(await waiterRes.json()).toMatchObject({
    ok: true,
    result: { removed: null, sessionsEnded: false, grantsRevoked: 0, waitingRemoved: 1 },
  });

  // Admin-scoped agent token can call POST /api/admin/remove (with no Origin header) and records grant_id; documents-only token gets 403.
  const adaAdminGrant = await s.platform.grants.make({ login: "ada", provider: "github", subject: "1001" }, "Ops · ci", { scope: "admin" });
  const adaDocsGrant = await s.platform.grants.make({ login: "ada", provider: "github", subject: "1001" }, "Docs · ci", {
    scope: "documents",
  });
  const key = await edgeKey(s.platform.secret);
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const adminTok = await seal(webPort, key, "a", { p: "github", sub: "1001", g: adaAdminGrant.id }, exp);
  const docsTok = await seal(webPort, key, "a", { p: "github", sub: "1001", g: adaDocsGrant.id }, exp);

  const docsRem = await s.fetch("/api/admin/remove", {
    method: "POST",
    headers: { Authorization: `Bearer ${docsTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ login: "cy" }),
  });
  expect(docsRem.status).toBe(403);

  const adminTokRem = await s.fetch("/api/admin/remove", {
    method: "POST",
    headers: { Authorization: `Bearer ${adminTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ login: "cy" }),
  });
  expect(adminTokRem.status).toBe(200);
  expect((await s.dir.users.get("cy", { fresh: true }))?.access).toBeNull();
  const afterCy = await s.dir.config.history(root, { limit: 3 });
  expect(afterCy.versions[0]).toMatchObject({ by: "ada", via: VIA.token("Ops · ci"), grantId: adaAdminGrant.id });

  // Bootstrap admin (DEV_LOGIN = "tester") cannot be removed.
  const boot = await s.fetch("/api/admin/remove", {
    method: "POST",
    headers: { Cookie: adaCookie, "Content-Type": "application/json", Origin: ROOT },
    body: JSON.stringify({ login: "tester" }),
  });
  expect(boot.status).toBe(403);
});

test("re-adding a removed user takes effect immediately across separate isolates without waiting for 10s cache expiry", async () => {
  const sql = memory();
  const root = { login: "root", admin: true };
  const isoA = new Directory(sql, { admins: ["root"], defaults: { anyone_access: "none" } });
  const isoB = new Directory(sql, { admins: ["root"], defaults: { anyone_access: "none" } });

  await isoA.users.add(root, "bob", { role: "user", access: "write" });
  expect(await isoB.users.allowed("bob")).toBe(true);

  // Remove bob on Isolate A; prime Isolate B's 10s negative cache for both users & access rules.
  await isoA.users.remove(root, "bob");
  isoB.users.forget("bob");
  isoB.forgetAccess("bob");
  expect(await isoB.users.allowed("bob")).toBe(false);
  expect(await isoB.users.signedIn("bob")).toBeNull();

  // Re-add bob on Isolate A: Isolate B admits bob immediately (0 ms) via allowed() and signedIn().
  await isoA.users.setUserRole(root, "bob", "write");
  expect(await isoB.users.allowed("bob")).toBe(true);
  expect((await isoB.users.signedIn("bob"))?.login).toBe("bob");
});

test("remove and sign-out end pre-existing browser sessions immediately across isolates with zero extra SQL queries on warm requests", async () => {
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
    signIn: { mode: "gate", at: "inside" },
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
  expect(signedOut(afterSignOutReq, text("ok", 200)).headers[ASK]).toBe("out");

  // Re-warm Isolate B with a newer sign-in (`i > signOutAt`).
  const freshAt = signOutAt + 1_000;
  expect((await sessionOf(platformB, reqFor(freshAt)))?.login).toBe("bob");
  expect(await removed(platformB, { p: "sso", sub: "sub-bob" }, new URL("https://erga.example.com/documents"))).toBe(false);

  // 2. Cross-isolate admin remove on Isolate A stops Isolate B immediately (0 ms wait), even with warm cache.
  const removeAt = freshAt + 1_000;
  await isoA.users.remove(root, "bob", removeAt);
  const afterRemoveApi = reqFor(freshAt, "/api/tools/whoami");
  expect(await sessionOf(platformB, afterRemoveApi)).toBeNull();
  expect(signedOut(afterRemoveApi, text("ok", 200)).headers[ASK]).toBe("out");
  // Isolate B's gate deny list (`removed`) also reflects the removal immediately via `evictBefore`.
  expect(await removed(platformB, { p: "sso", sub: "sub-bob" }, new URL("https://erga.example.com/documents"))).toBe(true);
  // Even a post-remove timestamp (`i > removeAt`) stays refused on Isolate B when no domain/Anyone rule admits bob.
  expect(await sessionOf(platformB, reqFor(removeAt + 1_000))).toBeNull();

  // 3. With Anyone write enabled, cross-isolate remove STILL ends old sessions immediately on Isolate B,
  //    while a fresh post-remove sign-in is admitted per normal access rules.
  await isoA.config.set(root, "anyone_access", "write");
  const openSignIn = removeAt + 2_000;
  expect((await sessionOf(platformB, reqFor(openSignIn)))?.login).toBe("bob");
  const openRemove = openSignIn + 1_000;
  await isoA.users.remove(root, "bob", openRemove);
  const staleOpenReq = reqFor(openSignIn, "/api/tools/whoami");
  expect(await sessionOf(platformB, staleOpenReq)).toBeNull();
  expect(signedOut(staleOpenReq, text("ok", 200)).headers[ASK]).toBe("out");
  expect((await sessionOf(platformB, reqFor(openRemove + 1_000)))?.login).toBe("bob");
});
