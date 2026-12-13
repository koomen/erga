// Grant lifecycle rules: capping at sign_in_days, single-document scope through /oauth/authorize (never widening),
// grant_id recorded beside `via` in server changelogs and document history, and Access client natural-expiry renewal.

import * as Effect from "effect/Effect";
import { expect, test } from "bun:test";
import { grantLabelFor } from "../../../bridge/core/auth.ts";
import { clientLabel } from "../../../gate/agents.ts";
import { Directory } from "../../../server/directory/index.ts";
import { gateConfig } from "../../../server/identity/caller.ts";
import { Grants, type Maker } from "../../../server/identity/grants.ts";
import type { Platform } from "../../../server/platform.ts";
import { VIA } from "../../../shared/attribution.ts";
import { ROOT, server as app, signIn } from "../../helpers/app.ts";
import { memory } from "../../helpers/memory-sql.ts";

const ada: Maker = { login: "ada", provider: "github", subject: "1001" };

test("grants cap at sign_in_days, /oauth/authorize supports single-document scope without widening, grant_id records in changelog & document history, and forAccessClient renews natural expiry", async () => {
  const s = app();
  const root = { login: "tester", admin: true };
  await Effect.runPromise(s.dir.users.add(root, "ada"));
  await Effect.runPromise(s.dir.users.setRole(root, "ada", "admin"));
  await Effect.runPromise(s.dir.config.set(root, "sign_in_days", 5));

  // 1. Grant cap at sign_in_days (5 days) for DB grants, /oauth/authorize page, and /tokens/new.
  const now = Date.now();
  const cappedDefault = await Effect.runPromise(s.platform.grants.make(ada, "Capped default", { scope: "documents" }));
  expect(cappedDefault.expires).toBeLessThanOrEqual(now + 5 * 86_400_000 + 5_000);
  const cappedOver = await Effect.runPromise(
    s.platform.grants.make(ada, "Capped over", {
      scope: "documents",
      expires: now + 20 * 86_400_000,
    })
  );
  expect(cappedOver.expires).toBeLessThanOrEqual(now + 5 * 86_400_000 + 5_000);
  const shortKept = await Effect.runPromise(
    s.platform.grants.make(ada, "Short kept", {
      scope: "documents",
      expires: now + 2 * 86_400_000,
    })
  );
  expect(shortKept.expires).toBeLessThan(now + 3 * 86_400_000);

  // 2. Single-document scope through /oauth/authorize (never widens to documents or admin).
  const one = await s.dir.add({ id: "doconly1", owner: "ada", title: "Spec Doc", created: 1, expires: null });
  const two = await s.dir.add({ id: "docother", owner: "ada", title: "Other Doc", created: 1, expires: null });
  await s.platform.docs.create(one.doc, { "index.html": "<h1>Spec</h1>" }, "index.html", { expires: null });
  await s.platform.docs.create(two.doc, { "index.html": "<h1>Other</h1>" }, "index.html", { expires: null });

  const { cookie } = await signIn(s, "ada");
  const b64 = (b: ArrayBuffer) => Buffer.from(b).toString("base64url");
  const verifier = b64(crypto.getRandomValues(new Uint8Array(40)).buffer);
  const challenge = b64(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const redirect = "http://127.0.0.1:49999/cb";
  const authPath = `/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: "Erga-Bridge~dev-box.abc123",
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-doc",
    scope: "document",
    doc: one.doc.id,
  }).toString()}`;
  const getDoc = await s.fetch(authPath, {
    headers: { Cookie: cookie, Accept: "text/html", "Sec-Fetch-Dest": "document" },
  });
  expect(getDoc.status).toBe(200);
  const getDocHtml = await getDoc.text();
  expect(getDocHtml).toContain("Erga Bridge · dev-box");
  expect(getDocHtml).toContain("5 days from now");
  expect(getDocHtml).toContain("One document:");
  expect(getDocHtml).toContain("Spec Doc");
  expect(getDocHtml).not.toContain('value="admin"');

  // Even if POST tries to tamper scope=admin, the grant stays locked to the single document.
  const approveDoc = await s.fetch(authPath, {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: ROOT,
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "answer=approve&scope=admin",
  });
  expect(approveDoc.status).toBe(302);
  const [docGrantRow] = await s.sql.all<{ id: string; label: string; scope: string; doc_id: string | null; expires: number }>(
    "SELECT id, label, scope, doc_id, expires FROM agent_grants WHERE label = 'Erga Bridge · dev-box'"
  );
  expect(docGrantRow).toMatchObject({ label: "Erga Bridge · dev-box", scope: "document", doc_id: one.doc.id });
  expect(Number(docGrantRow.expires)).toBeLessThanOrEqual(Date.now() + 5 * 86_400_000 + 5_000);

  // Unknown document on /oauth/authorize?scope=document:missing returns 403 and never widens.
  const badDoc = await s.fetch(
    `/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: "Test.abc123",
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "st-missing",
      scope: "document:nope1234",
    }).toString()}`,
    { headers: { Cookie: cookie, Accept: "text/html", "Sec-Fetch-Dest": "document" } }
  );
  expect(badDoc.status).toBe(403);

  // 3. grant_id recorded beside `via` in server_config_versions, /admin/changes, and document version history.
  const adminGrant = await Effect.runPromise(s.platform.grants.make(ada, "Ops Bot · ci", { scope: "admin" }));
  const adminAgent = { login: "ada", admin: true, via: VIA.token(adminGrant.label), grant: adminGrant.id };
  await Effect.runPromise(s.dir.config.set(adminAgent, "max_file_mb", 42));
  const hist = await Effect.runPromise(s.dir.config.history(root, { limit: 5 }));
  expect(hist.versions[0]).toMatchObject({ by: "ada", via: VIA.token("Ops Bot · ci"), grantId: adminGrant.id });
  const changesHtml = await (
    await s.fetch("/admin/changes", { headers: { Cookie: cookie, Accept: "text/html", "Sec-Fetch-Dest": "document" } })
  ).text();
  expect(changesHtml).toContain(`data-grant="${adminGrant.id}"`);

  // Document edit via grant records grantIds on the cut version.
  const editRes = await s.platform.docs.write(one.doc, { "index.html": "<h1>Edited by agent</h1>" }, [], {
    login: "ada",
    via: VIA.token("Erga Bridge · dev-box"),
    grant: docGrantRow.id,
  });
  expect(editRes.refused).toEqual([]);
  const restored = await s.platform.docs.restore(one.doc, "v1", {
    login: "ada",
    via: VIA.token("Erga Bridge · dev-box"),
    grant: docGrantRow.id,
  });
  expect(restored.ok).toBe(true);
  const vers = await s.platform.docs.versions(one.doc, { limit: 10 });
  expect(vers?.versions.some((v) => v.grantIds?.includes(docGrantRow.id))).toBe(true);

  // 4. forAccessClient renews naturally expired unrevoked grant in place (capped at sign_in_days), while revoked stays refused.
  const t0 = 1_800_000_000_000;
  const first = await s.platform.grants.forAccessClient({ p: "access", sub: "sub-ada", c: "cf-renew-1" }, "ada", "Bridge · laptop", t0);
  expect(first).not.toBeNull();
  expect(first!.expires).toBe(t0 + 5 * 86_400_000);
  // After natural expiry (revoked IS NULL), next call renews in place with same id and updated expires.
  const t1 = t0 + 6 * 86_400_000;
  const renewed = await s.platform.grants.forAccessClient({ p: "access", sub: "sub-ada", c: "cf-renew-1" }, "ada", "Bridge · laptop", t1);
  expect(renewed).not.toBeNull();
  expect(renewed!.id).toBe(first!.id);
  expect(renewed!.expires).toBe(t1 + 5 * 86_400_000);
  // Explicit revoke stays permanently refused even after the expiry window passes.
  expect(await s.platform.grants.revoke("ada", first!.id, null, t1 + 1000)).toBe(true);
  expect(
    await s.platform.grants.forAccessClient({ p: "access", sub: "sub-ada", c: "cf-renew-1" }, "ada", "Bridge · laptop", t1 + 2000)
  ).toBeNull();
});

test("per-host grant labels round-trip through /oauth/register and clientLabel", async () => {
  const s = app();
  const labeled = grantLabelFor("Erga Bridge", { host: "dev-laptop.local" });
  expect(labeled).toBe("Erga Bridge · dev-laptop");
  const reg = await s.fetch("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: labeled, redirect_uris: ["http://127.0.0.1:4321/callback"], token_endpoint_auth_method: "none" }),
  });
  expect(reg.status).toBe(201);
  const { client_id } = (await reg.json()) as { client_id: string };
  expect(clientLabel(client_id)).toBe("Erga Bridge · dev-laptop");
  expect(grantLabelFor("Erga Bridge", { grantName: "CI Runner · us-west" })).toBe("CI Runner · us-west");
});

test("lowering sign_in_days on one isolate immediately caps new grants and gateConfig hours on another isolate", async () => {
  const sql = memory();
  const root = { login: "root", admin: true };
  const isoA = new Directory(sql, { admins: ["root"] });
  const isoB = new Directory(sql, { admins: ["root"] });
  const grantsB = new Grants(sql, isoB);
  const platformB = {
    secret: "test-secret",
    directory: isoB,
    deploy: { app: "erga.example.com", domains: [], version: null },
    signIn: { mode: "oauth", apps: { github: { clientId: "", secret: "" }, google: { clientId: "", secret: "" } }, origins: {} },
    pagesDomain: () => "pages.example.com",
  } as unknown as Platform;

  // Warm Isolate B's 10 s ServerConfig cache with default sign_in_days (30).
  expect(await isoB.config.get("sign_in_days")).toBe(30);
  const cfgBefore = await gateConfig(platformB, new URL("https://erga.example.com/tokens/new"));
  expect(cfgBefore.hours).toBe(30 * 24);

  // Lower sign_in_days to 2 on Isolate A; Isolate B must see 2 immediately (0 ms wait).
  await Effect.runPromise(isoA.config.set(root, "sign_in_days", 2));
  const now = Date.now();
  const grant = await Effect.runPromise(
    grantsB.make(ada, "Capped across isolates", { scope: "documents", expires: now + 29 * 86_400_000 })
  );
  expect(grant.expires).toBeLessThanOrEqual(now + 2 * 86_400_000 + 5_000);
  expect(grant.expires).toBeGreaterThanOrEqual(now + 2 * 86_400_000 - 5_000);
  const cfgAfter = await gateConfig(platformB, new URL("https://erga.example.com/tokens/new"));
  expect(cfgAfter.hours).toBe(2 * 24);
});
