// Cloudflare Access agent lifecycle on the server:
// - First call with an Access OAuth JWT (oauth.client_id) auto-creates a safe default "documents" grant
//   (never admin, even for an admin user), race-safe under concurrent first calls.
// - Revoking that grant stops the agent immediately (401) and never auto-recreates a grant for that client_id.
// - A new oauth_client_id for the same user gets a fresh "documents" grant.
// - An agent for a user who has never signed into Erga in a browser gets 401 (no auto account creation).
// - Pasted API tokens (POST /tokens/new) are refused (403) behind Access; whoami returns pastedTokens: false.
// - POST /tokens/scope lets browser admins upgrade/downgrade between "documents" and "admin" with changelog,
//   and refuses non-admins, all agents (including admin agents), cross-origin requests, and document-scoped grants.
// - GET /oauth/device/done renders the one-time code copy card behind Access; Erga OAuth authorize/device return 404.
// - /llms.txt and guideFor (skill) point to GitHub Releases bridge-latest when deploy_spec names a GitHub repo.

import * as Effect from "effect/Effect";
import { describe, expect, test } from "bun:test";
import { ACCESS_OPEN } from "../../../gate/core.ts";
import { ssoOf } from "../../../gate/sso.ts";
import { server as app } from "../../helpers/app";
import { browser } from "../../helpers/gate.ts";

const SHELL = "erga.example";
const ORIGIN = `https://${SHELL}`;
const JSON_POST = { "content-type": "application/json", origin: ORIGIN };
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

let teamCounter = 0;

async function accessServer() {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const jwks = { keys: [{ ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1" }] };
  const access = { team: `access-agents-team-${++teamCounter}`, aud: "c3".repeat(32) };
  const certs = (async () => Response.json(jwks)) as unknown as typeof fetch;

  const s = app();
  (s.platform as { signIn: unknown }).signIn = {
    mode: "gate",
    at: "inside",
    sso: ssoOf(JSON.stringify({ access }), "", certs),
    devLogin: null,
    encryptionKey: "local:secret",
  };
  (s.platform.deploy as { app: string | null }).app = SHELL;
  const admin = { login: "tester", admin: true };
  await Effect.runPromise(s.dir.setSignIn(admin, "anyone"));
  await Effect.runPromise(s.dir.config.set(admin, "usernames", "email"));

  const proof = async (claims: object) => {
    const signed = `${b64({ alg: "RS256", kid: "k1" })}.${b64({
      iss: `https://${access.team}.cloudflareaccess.com`,
      aud: [access.aud],
      exp: Math.floor(Date.now() / 1000) + 600,
      ...claims,
    })}`;
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(signed));
    return `${signed}.${Buffer.from(sig).toString("base64url")}`;
  };

  const bypassed = (path: string) => ACCESS_OPEN.some((open) => path == open || path.startsWith(`${open}/`));
  const behind = (jwt: string | null) => (request: Request) => {
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.delete("cf-access-jwt-assertion");
    if (jwt && url.host == SHELL && !bypassed(url.pathname)) headers.set("cf-access-jwt-assertion", jwt);
    return s.fetch(request.url, new Request(request, { headers }));
  };

  const mcpCall = async (jwt: string | null, op: string, ua = "erga-bridge/0.1.0") => {
    const res = await behind(jwt)(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": ua },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "documents", arguments: { op } } }),
      })
    );
    const text = await res.text();
    let parsed: unknown = null;
    try {
      const rpc = JSON.parse(text) as { result?: { content?: { text?: string }[] } };
      const inner = rpc.result?.content?.[0]?.text;
      parsed = inner ? JSON.parse(inner) : inner;
    } catch {
      parsed = text;
    }
    return { status: res.status, text, parsed };
  };

  return { s, proof, behind, mcpCall };
}

describe("Cloudflare Access agent grants and scope management", () => {
  test("first Access OAuth agent call creates one Documents-only grant even for an admin, is concurrency-safe, and never recreates after revoke", async () => {
    const { s, proof, behind, mcpCall } = await accessServer();
    const adaBrowserJwt = await proof({ sub: "sub-ada", email: "ada@example.com", name: "Ada Lovelace" });
    const b = browser(behind(adaBrowserJwt));

    // Before Ada has ever signed in via browser, an Access agent cannot auto-create her account.
    const adaAgentJwt = await proof({
      sub: "sub-ada",
      email: "ada@example.com",
      name: "Ada Lovelace",
      oauth: { client_id: "cf-client-ada-1" },
    });
    expect((await mcpCall(adaAgentJwt, "whoami")).status).toBe(401);

    // Ada signs into Erga in her browser and is promoted to admin.
    expect((await b.go(`${ORIGIN}/documents`)).status).toBe(200);
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));

    // Concurrent first calls with the same oauth.client_id create exactly ONE safe "documents" grant (never admin!).
    const [r1, r2, r3] = await Promise.all([
      mcpCall(adaAgentJwt, "whoami", "erga-bridge/0.2.0"),
      mcpCall(adaAgentJwt, "whoami", "erga-bridge/0.2.0"),
      mcpCall(adaAgentJwt, "whoami", "erga-bridge/0.2.0"),
    ]);
    expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 200]);
    const p1 = r1.parsed as { adminPower: boolean; pastedTokens: boolean; token: { id: string; label: string; scope: string } };
    expect(p1).toMatchObject({
      adminPower: false,
      pastedTokens: false,
      token: { label: "Erga Bridge", scope: "documents" },
    });
    expect((r2.parsed as typeof p1).token.id).toBe(p1.token.id);
    expect((r3.parsed as typeof p1).token.id).toBe(p1.token.id);
    const listed = await s.platform.grants.list("ada", 20, 0);
    expect(listed.grants.length).toBe(1);

    // Revoking the grant stops the agent immediately, and subsequent calls never recreate a grant for that client_id.
    const rev = await b.go(`${ORIGIN}/api/tools/revoke`, {
      method: "POST",
      dest: "empty",
      headers: JSON_POST,
      body: JSON.stringify({ token: p1.token.id }),
    });
    expect(rev.status).toBe(200);
    expect((await mcpCall(adaAgentJwt, "whoami")).status).toBe(401);
    expect((await mcpCall(adaAgentJwt, "whoami")).status).toBe(401);

    // A brand-new oauth.client_id (e.g. re-registering via DCR) gets a fresh "documents" grant with a label from User-Agent.
    const adaAgent2Jwt = await proof({
      sub: "sub-ada",
      email: "ada@example.com",
      name: "Ada Lovelace",
      oauth: { client_id: "cf-client-ada-2" },
    });
    const rNew = await mcpCall(adaAgent2Jwt, "whoami", "Claude-Code/1.2.3");
    expect(rNew.status).toBe(200);
    expect(rNew.parsed).toMatchObject({
      adminPower: false,
      token: { label: "Claude Code", scope: "documents" },
    });
  });

  test("POST /tokens/scope upgrades and downgrades an Access agent grant for browser admins only, and refuses agents, non-admins, and cross-origin", async () => {
    const { s, proof, behind, mcpCall } = await accessServer();
    const adaJwt = await proof({ sub: "sub-ada", email: "ada@example.com", name: "Ada" });
    const boJwt = await proof({ sub: "sub-bo", email: "bo@example.com", name: "Bo" });
    const adaBrowser = browser(behind(adaJwt));
    const boBrowser = browser(behind(boJwt));
    await adaBrowser.go(`${ORIGIN}/documents`);
    await boBrowser.go(`${ORIGIN}/documents`);
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));

    // Pasted tokens are disabled behind Access.
    const pasted = await adaBrowser.go(`${ORIGIN}/tokens/new`, {
      method: "POST",
      dest: "empty",
      headers: JSON_POST,
      body: JSON.stringify({ label: "Manual", scope: "documents" }),
    });
    expect(pasted.status).toBe(403);

    // Ada's agent connects -> starts as "documents" (adminPower: false).
    const adaAgentJwt = await proof({ sub: "sub-ada", email: "ada@example.com", oauth: { client_id: "cf-ada-scope" } });
    const boAgentJwt = await proof({ sub: "sub-bo", email: "bo@example.com", oauth: { client_id: "cf-bo-scope" } });
    const adaFirst = await mcpCall(adaAgentJwt, "whoami");
    const boFirst = await mcpCall(boAgentJwt, "whoami");
    const adaGrantId = (adaFirst.parsed as { token: { id: string } }).token.id;
    const boGrantId = (boFirst.parsed as { token: { id: string } }).token.id;
    expect((adaFirst.parsed as { adminPower: boolean }).adminPower).toBe(false);

    // An agent can NEVER call POST /tokens/scope to escalate itself.
    const selfEscalate = await behind(adaAgentJwt)(
      new Request(`${ORIGIN}/tokens/scope`, {
        method: "POST",
        headers: JSON_POST,
        body: JSON.stringify({ id: adaGrantId, scope: "admin" }),
      })
    );
    expect(selfEscalate.status).toBe(403);

    // Cross-origin POST /tokens/scope is refused.
    const crossOrigin = await behind(adaJwt)(
      new Request(`${ORIGIN}/tokens/scope`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: JSON.stringify({ id: adaGrantId, scope: "admin" }),
      })
    );
    expect(crossOrigin.status).toBe(403);

    // Non-admin browser user cannot upgrade their agent to admin.
    const nonAdminUp = await boBrowser.go(`${ORIGIN}/tokens/scope`, {
      method: "POST",
      dest: "empty",
      headers: JSON_POST,
      body: JSON.stringify({ id: boGrantId, scope: "admin" }),
    });
    expect(nonAdminUp.status).toBe(403);

    // Browser admin upgrades their agent from "documents" to "admin" -> takes effect immediately!
    const up = await adaBrowser.go(`${ORIGIN}/tokens/scope`, {
      method: "POST",
      dest: "empty",
      headers: JSON_POST,
      body: JSON.stringify({ id: adaGrantId, scope: "admin" }),
    });
    expect(up.status).toBe(200);
    expect((await mcpCall(adaAgentJwt, "whoami")).parsed).toMatchObject({
      adminPower: true,
      token: { id: adaGrantId, scope: "admin" },
    });

    // Even with admin scope, the agent STILL cannot call POST /tokens/scope!
    const adminAgentScope = await behind(adaAgentJwt)(
      new Request(`${ORIGIN}/tokens/scope`, {
        method: "POST",
        headers: JSON_POST,
        body: JSON.stringify({ id: adaGrantId, scope: "documents" }),
      })
    );
    expect(adminAgentScope.status).toBe(403);

    // Browser admin downgrades the agent back to "documents".
    const down = await adaBrowser.go(`${ORIGIN}/tokens/scope`, {
      method: "POST",
      dest: "empty",
      headers: JSON_POST,
      body: JSON.stringify({ id: adaGrantId, scope: "documents" }),
    });
    expect(down.status).toBe(200);
    expect((await mcpCall(adaAgentJwt, "whoami")).parsed).toMatchObject({
      adminPower: false,
      token: { id: adaGrantId, scope: "documents" },
    });

    // Document-scoped grant cannot be widened via POST /tokens/scope.
    const { doc } = await s.dir.add({ id: "doc12345", owner: "ada", title: "Private doc", created: 1, expires: null });
    const docGrant = await Effect.runPromise(
      s.platform.grants.make({ login: "ada", provider: "sso", subject: "sub-ada" }, "One doc", {
        scope: "document",
        docId: doc.id,
      })
    );
    const widenDoc = await adaBrowser.go(`${ORIGIN}/tokens/scope`, {
      method: "POST",
      dest: "empty",
      headers: JSON_POST,
      body: JSON.stringify({ id: docGrant.id, scope: "admin" }),
    });
    expect(widenDoc.status).toBe(403);
  });

  test("/oauth/device/done shows one-time code card behind Access, Erga OAuth pages return 404, and /llms.txt + skill use GitHub Releases", async () => {
    const { s, proof, behind } = await accessServer();
    const adaJwt = await proof({ sub: "sub-ada", email: "ada@example.com", name: "Ada" });
    const adaBrowser = browser(behind(adaJwt));
    await adaBrowser.go(`${ORIGIN}/documents`);
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));

    // Seed deploy_spec so the server knows its tracked GitHub repo for GitHub Releases bridge install URL.
    await s.sql.run("INSERT INTO deploy_spec (id, spec, at) VALUES (1, ?1, 1)", JSON.stringify({ repo: "github.com/example/erga" }));

    // /oauth/device/done?code=... renders the copyable code card behind Access without touching device_codes.
    const done = await adaBrowser.go(`${ORIGIN}/oauth/device/done?code=CF-CODE-1234&state=st1`);
    expect(done.status).toBe(200);
    const doneHtml = await done.text();
    expect(doneHtml).toContain("CF-CODE-1234");
    expect(doneHtml).toContain("Copy this code to your terminal");

    // ?error=access_denied renders the denied card.
    const denied = await adaBrowser.go(`${ORIGIN}/oauth/device/done?error=access_denied&error_description=User+denied`);
    expect(denied.status).toBe(200);
    expect(await denied.text()).toContain("The agent was not signed in.");

    // Erga's own OAuth authorize and device pages return 404 behind Access.
    expect((await adaBrowser.go(`${ORIGIN}/oauth/authorize?client_id=x`)).status).toBe(404);
    expect((await adaBrowser.go(`${ORIGIN}/oauth/device`)).status).toBe(404);

    // /llms.txt uses the GitHub Releases bridge-latest install URL and hides Bearer API tokens.
    const llms = await behind(adaJwt)(new Request(`${ORIGIN}/llms.txt`));
    expect(llms.status).toBe(200);
    const llmsBody = await llms.text();
    expect(llmsBody).toContain("https://github.com/example/erga/releases/download/bridge-latest/install.sh");
    expect(llmsBody).not.toContain("Authorization: Bearer");

    // Agent guideFor (skill) points to GitHub Releases and tells locked admins to grant Admin power in Settings.
    const agentJwt = await proof({ sub: "sub-ada", email: "ada@example.com", oauth: { client_id: "cf-skill-1" } });
    const skillRes = await behind(agentJwt)(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "skill", arguments: {} } }),
      })
    );
    expect(skillRes.status).toBe(200);
    const skillText = ((await skillRes.json()) as { result: { content: { text: string }[] } }).result.content[0].text;
    expect(skillText).toContain("https://github.com/example/erga/releases/download/bridge-latest/install.sh");
    expect(skillText).toContain("grant Admin power in Settings");

    // Account corner on /documents sets data-erga-pasted-tokens="0" and data-erga-bridge-install.
    const docsHtml = await (await adaBrowser.go(`${ORIGIN}/documents`)).text();
    expect(docsHtml).toContain('data-erga-pasted-tokens="0"');
    expect(docsHtml).toContain('data-erga-bridge-install="https://github.com/example/erga/releases/download/bridge-latest/install.sh"');
  });

  test("EXTERNAL_AGENTS=off blocks Access agent JWTs and /oauth/device/done; bridge keeps both enabled", async () => {
    const { s, proof, behind, mcpCall } = await accessServer();
    const adaJwt = await proof({ sub: "sub-ada", email: "ada@example.com", name: "Ada" });
    const agentJwt = await proof({ sub: "sub-ada", email: "ada@example.com", oauth: { client_id: "cf-mode-1" } });
    const adaBrowser = browser(behind(adaJwt));
    await adaBrowser.go(`${ORIGIN}/documents`);

    // Bridge mode behind Access keeps Access agent JWTs, /mcp, and /oauth/device/done working.
    (s.platform as { agents?: string }).agents = "bridge";
    expect((await adaBrowser.go(`${ORIGIN}/oauth/device/done?code=BRIDGE-OK&state=st1`)).status).toBe(200);
    expect((await mcpCall(agentJwt, "whoami")).status).toBe(200);
    expect((await behind(agentJwt)(new Request(`${ORIGIN}/api/tools`))).status).toBe(200);

    // Off mode refuses Access agent JWTs with 401 on normal APIs and returns 404 on agent paths.
    (s.platform as { agents?: string }).agents = "off";
    expect((await behind(agentJwt)(new Request(`${ORIGIN}/api/tools`))).status).toBe(401);
    expect((await adaBrowser.go(`${ORIGIN}/oauth/device/done?code=OFF-NO&state=st1`)).status).toBe(404);
    expect((await adaBrowser.go(`${ORIGIN}/mcp`, { method: "POST", dest: "empty", headers: JSON_POST, body: "{}" })).status).toBe(404);
    expect(
      (
        await adaBrowser.go(`${ORIGIN}/tokens/scope`, {
          method: "POST",
          dest: "empty",
          headers: JSON_POST,
          body: JSON.stringify({ id: "g1", scope: "admin" }),
        })
      ).status
    ).toBe(404);
  });
});
