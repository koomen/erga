// Admin offboarding (POST /api/admin/offboard & set_user action "offboard") and instant cross-isolate re-add sign-in.

import { expect, test } from "bun:test";
import { seal } from "../../../gate/core.ts";
import { webPort } from "../../../gate/port.ts";
import { Directory } from "../../../server/directory/index.ts";
import { edgeKey } from "../../../server/identity/caller.ts";
import { VIA } from "../../../shared/attribution.ts";
import { ROOT, server as app, signIn } from "../../helpers/app.ts";
import { memory } from "../../helpers/memory-sql.ts";

test("POST /api/admin/offboard and set_user offboard end sessions, grants, waiting invites, and sockets; guard last admin", async () => {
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
  const noAuth = await s.fetch("/api/admin/offboard", {
    method: "POST",
    headers: { Cookie: "erga_signed_out=1", "Content-Type": "application/json", Origin: ROOT },
    body: JSON.stringify({ login: "bob" }),
  });
  expect(noAuth.status).toBe(401);

  // Non-admin -> 403
  const nonAdmin = await s.fetch("/api/admin/offboard", {
    method: "POST",
    headers: { Cookie: cyCookie, "Content-Type": "application/json", Origin: ROOT },
    body: JSON.stringify({ login: "bob" }),
  });
  expect(nonAdmin.status).toBe(403);

  // Cross-origin browser POST -> 403
  const crossOrigin = await s.fetch("/api/admin/offboard", {
    method: "POST",
    headers: { Cookie: adaCookie, "Content-Type": "application/json", Origin: "https://evil.example.org" },
    body: JSON.stringify({ login: "bob" }),
  });
  expect(crossOrigin.status).toBe(403);

  // Missing login and email -> 400
  const emptyBody = await s.fetch("/api/admin/offboard", {
    method: "POST",
    headers: { Cookie: adaCookie, "Content-Type": "application/json", Origin: ROOT },
    body: JSON.stringify({}),
  });
  expect(emptyBody.status).toBe(400);

  // Unknown user -> 404
  const unknown = await s.fetch("/api/admin/offboard", {
    method: "POST",
    headers: { Cookie: adaCookie, "Content-Type": "application/json", Origin: ROOT },
    body: JSON.stringify({ email: "nobody@example.com" }),
  });
  expect(unknown.status).toBe(404);

  // Seed active grant + expired Access client grant for bob (offboard must revoke BOTH so Access client cannot auto-renew).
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

  // Admin offboards bob by email.
  const res = await s.fetch("/api/admin/offboard", {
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

  // Changelog recorded `offboarded` and `/admin/changes` renders it.
  const hist = await s.dir.config.history(root, { limit: 5 });
  expect(hist.versions.some((v) => v.changes.some((c) => c.user?.login == "bob" && c.user?.event == "offboarded"))).toBe(true);
  const changesHtml = await (
    await s.fetch("/admin/changes", { headers: { Cookie: adaCookie, Accept: "text/html", "Sec-Fetch-Dest": "document" } })
  ).text();
  expect(changesHtml).toContain("offboarded");

  // set_user tool with action: "offboard" removes waiting invites by email too.
  const waiterRes = await s.fetch("/api/tools/set_user", {
    method: "POST",
    headers: { Cookie: adaCookie, "Content-Type": "application/json", Origin: ROOT },
    body: JSON.stringify({ action: "offboard", email: "waiter@example.com" }),
  });
  expect(waiterRes.status).toBe(200);
  expect(await waiterRes.json()).toMatchObject({
    ok: true,
    result: { offboarded: null, sessionsEnded: false, grantsRevoked: 0, waitingRemoved: 1 },
  });

  // Admin-scoped agent token can call POST /api/admin/offboard (with no Origin header) and records grant_id; documents-only token gets 403.
  const adaAdminGrant = await s.platform.grants.make({ login: "ada", provider: "github", subject: "1001" }, "Ops · ci", { scope: "admin" });
  const adaDocsGrant = await s.platform.grants.make({ login: "ada", provider: "github", subject: "1001" }, "Docs · ci", {
    scope: "documents",
  });
  const key = await edgeKey(s.platform.secret);
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const adminTok = await seal(webPort, key, "a", { p: "github", sub: "1001", g: adaAdminGrant.id }, exp);
  const docsTok = await seal(webPort, key, "a", { p: "github", sub: "1001", g: adaDocsGrant.id }, exp);

  const docsOff = await s.fetch("/api/admin/offboard", {
    method: "POST",
    headers: { Authorization: `Bearer ${docsTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ login: "cy" }),
  });
  expect(docsOff.status).toBe(403);

  const adminTokOff = await s.fetch("/api/admin/offboard", {
    method: "POST",
    headers: { Authorization: `Bearer ${adminTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ login: "cy" }),
  });
  expect(adminTokOff.status).toBe(200);
  expect((await s.dir.users.get("cy", { fresh: true }))?.access).toBeNull();
  const afterCy = await s.dir.config.history(root, { limit: 3 });
  expect(afterCy.versions[0]).toMatchObject({ by: "ada", via: VIA.token("Ops · ci"), grantId: adaAdminGrant.id });

  // Bootstrap admin (DEV_LOGIN = "tester") cannot be offboarded.
  const boot = await s.fetch("/api/admin/offboard", {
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
