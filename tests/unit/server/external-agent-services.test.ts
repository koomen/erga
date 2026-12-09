// End-to-end tests for external agent services and the AWS ALB + private agent listener:
//   - Config.redirects + Config.trustedRedirects silent top-level GET /oauth/authorize (strictly documents scope,
//     single-use handoff, framed refusal, untrusted consent, disallowed 400, agent 403 Rule 1, agents: "off" 404);
//   - AWS ALB + privateAgent listener (x-erga-private + EC2-derived edgeKey):
//     EC2-sealed authorize code with privateHost `iss` exchanged on the private listener, MCP calls returning public
//     shell URLs, refresh, revocation WWW-Authenticate pointing at privateHost, 404 on non-agent paths & missing/forged
//     headers, and rejection of loopback/hosted redirects when agents: "off";
//   - Env parsers (parseRedirectList, parsePrivateHost) and setup CLI flags (--oauth-redirect, --trusted-redirect).

import { describe, expect, test } from "bun:test";
import { readOptions } from "../../../deploy/own/cli.ts";
import { missing } from "../../../deploy/own/flow.ts";
import { varsOf } from "../../../deploy/own/plan.ts";
import { REGISTER, TOKEN_PATH } from "../../../gate/agents.ts";
import { ALB_HEADER, parseAlbSetting } from "../../../gate/alb.ts";
import { ASK, CALLER, PRIVATE, RESOURCE, SERVER, open, seal } from "../../../gate/core.ts";
import { webPort } from "../../../gate/port.ts";
import { edgeKey } from "../../../server/identity/caller.ts";
import { gated, parsePrivateHost, parseRedirectList } from "../../../server/identity/index.ts";
import { APP_HOST, makeHttpsApp, PRIVATE_HOST } from "../../../dev/oracles/https-app.ts";

const TRUSTED_URI = "https://embedded-agent.example.org/oauth/callback";
const ALLOWED_URI = "https://connector.example.org/oauth/callback";
const DISALLOWED_URI = "https://evil.example.org/oauth/callback";
const PRIVATE_KEY = "private-nginx-listener-secret-key-at-least-32-chars";
const ALB_SIGNER = "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga-ext-alb/0123456789abcdef";
const ALB_ISSUER = "https://idp.example.com";
const ALB_CLIENT = "alb-client";
const ALB_KID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

async function pkce(seed: string) {
  const verifier = `${seed}-${"v".repeat(48)}`.slice(0, 56);
  const challenge = await webPort.sha256(verifier);
  return { verifier, challenge };
}

async function makeAlbSigner() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const pem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(spki).toString("base64")}\n-----END PUBLIC KEY-----\n`;
  const ask = (async () => new Response(pem, { status: 200 })) as unknown as typeof fetch;
  const alb = parseAlbSetting(JSON.stringify({ alb: { signer: ALB_SIGNER, issuer: ALB_ISSUER, client: ALB_CLIENT } }))!;
  const sign = async (sub: string, email: string, name: string) => {
    const head = Buffer.from(
      JSON.stringify({
        alg: "ES256",
        kid: ALB_KID,
        signer: ALB_SIGNER,
        iss: ALB_ISSUER,
        client: ALB_CLIENT,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
    ).toString("base64");
    const body = Buffer.from(JSON.stringify({ sub, email, email_verified: "true", name })).toString("base64");
    const sig = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(`${head}.${body}`))
    );
    return `${head}.${body}.${Buffer.from(sig).toString("base64")}`;
  };
  return { alb, ask, sign };
}

describe("external agent services: redirects, trusted silent authorize, and env/CLI parsing", () => {
  test("parseRedirectList and parsePrivateHost accept valid inputs and reject fragments/http-non-loopback/bad hosts", () => {
    expect(parseRedirectList(undefined, "OAUTH_REDIRECTS")).toEqual([]);
    expect(parseRedirectList(`["${TRUSTED_URI}", "http://localhost:8787/cb", "${TRUSTED_URI}"]`, "OAUTH_REDIRECTS")).toEqual([
      TRUSTED_URI,
      "http://localhost:8787/cb",
    ]);
    expect(parseRedirectList(`${TRUSTED_URI}, ${ALLOWED_URI}`, "OAUTH_REDIRECTS")).toEqual([TRUSTED_URI, ALLOWED_URI]);
    expect(() => parseRedirectList(`${TRUSTED_URI}#frag`, "OAUTH_REDIRECTS")).toThrow(/OAUTH_REDIRECTS/);
    expect(() => parseRedirectList("http://example.org/cb", "OAUTH_REDIRECTS")).toThrow(/OAUTH_REDIRECTS/);
    expect(() => parseRedirectList("[not-json", "OAUTH_REDIRECTS")).toThrow(/OAUTH_REDIRECTS/);

    expect(parsePrivateHost(undefined)).toBeNull();
    expect(parsePrivateHost("MCP.Erga.Example.Com")).toBe("mcp.erga.example.com");
    expect(() => parsePrivateHost("https://mcp.example.com")).toThrow(/PRIVATE_AGENT_HOST/);
  });

  test("setup CLI reads repeatable --oauth-redirect and --trusted-redirect, requires trusted to be allowed, and writes varsOf", () => {
    const parsed = readOptions("erga.example.com", [
      "--host",
      "cloudflare",
      "--pages",
      "example-pages.com",
      "--deploys",
      "cloud",
      "--oauth-redirect",
      TRUSTED_URI,
      "--oauth-redirect",
      ALLOWED_URI,
      "--trusted-redirect",
      TRUSTED_URI,
      "--trusted-redirect",
      TRUSTED_URI,
    ]);
    expect(parsed.problems).toEqual([]);
    expect(parsed.answers.oauthRedirects).toEqual([TRUSTED_URI, ALLOWED_URI]);
    expect(parsed.answers.trustedRedirects).toEqual([TRUSTED_URI]);
    expect(missing(parsed.answers)).toEqual([]);
    expect(varsOf(parsed.answers, "gh-id")).toMatchObject({
      OAUTH_REDIRECTS: JSON.stringify([TRUSTED_URI, ALLOWED_URI]),
      OAUTH_TRUSTED_REDIRECTS: JSON.stringify([TRUSTED_URI]),
    });

    const untrustedMissing = readOptions("erga.example.com", [
      "--host",
      "cloudflare",
      "--pages",
      "example-pages.com",
      "--deploys",
      "cloud",
      "--trusted-redirect",
      DISALLOWED_URI,
    ]);
    expect(missing(untrustedMissing.answers)).toContain(
      `--trusted-redirect ${DISALLOWED_URI} must also be an allowed redirect URI: pass --oauth-redirect ${DISALLOWED_URI} too.`
    );

    // When --agents off, loopback is NOT implicitly allowed, so --trusted-redirect http://127.0.0.1:... must also require --oauth-redirect.
    const loopbackOff = readOptions("erga.example.com", [
      "--host",
      "aws",
      "--profile",
      "work",
      "--pages",
      "example-pages.com",
      "--deploys",
      "cloud",
      "--sign-in",
      "sso",
      "--issuer",
      "https://idp.example.com",
      "--client",
      "cid",
      "--agents",
      "off",
      "--private-mcp",
      "mcp.erga.example.com",
      "--trusted-redirect",
      "http://127.0.0.1:4100/cb",
    ]);
    expect(missing(loopbackOff.answers)).toContain(
      "--trusted-redirect http://127.0.0.1:4100/cb must also be an allowed redirect URI: pass --oauth-redirect http://127.0.0.1:4100/cb too."
    );
  });

  test("Worker-mounted gate silently authorizes trusted top-level GET with documents scope only, blocks replays/frames/agents/disallowed", async () => {
    const h = makeHttpsApp({
      signInMode: "gate",
      agents: "oauth",
      oauth: {
        redirects: [TRUSTED_URI, ALLOWED_URI],
        trustedRedirects: [TRUSTED_URI, DISALLOWED_URI],
      },
    });
    const ada = await h.seedUser("ada", { role: "admin", sub: "sub-ada" });
    const key = await webPort.hmac(`erga-edge-key:${h.platform.secret}`, "the gate inside the Worker");
    const nowS = Math.floor(Date.now() / 1000);
    const shellVal = await seal(
      webPort,
      key,
      "s",
      { p: ada.provider, sub: ada.sub, email: "ada@example.com", name: "Ada", i: Date.now() },
      nowS + 3600
    );
    const cookie = `__Host-erga=${shellVal}`;
    const send = (req: Request) => gated(h.platform, req, h.callApp);

    // 1. Top-level GET on trusted redirect (even with ?scope=admin for an admin user) -> 302 with code, strictly documents scope
    const p1 = await pkce("trusted-1");
    const trustedUrl = new URL(`https://${APP_HOST}/oauth/authorize`);
    trustedUrl.searchParams.set("response_type", "code");
    trustedUrl.searchParams.set("client_id", "Embedded-Service.abc123");
    trustedUrl.searchParams.set("redirect_uri", TRUSTED_URI);
    trustedUrl.searchParams.set("code_challenge", p1.challenge);
    trustedUrl.searchParams.set("code_challenge_method", "S256");
    trustedUrl.searchParams.set("scope", "admin");
    trustedUrl.searchParams.set("state", "st-1");

    const silentRes = await send(
      new Request(trustedUrl, {
        method: "GET",
        headers: { cookie, "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" },
      })
    );
    expect(silentRes.status).toBe(302);
    expect(silentRes.headers.get(ASK)).toBeNull();
    const loc = new URL(silentRes.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe(TRUSTED_URI);
    expect(loc.searchParams.get("state")).toBe("st-1");
    expect(loc.searchParams.get("iss")).toBe(`https://${APP_HOST}`);
    const code = loc.searchParams.get("code") ?? "";
    expect(code).toMatch(/^c\./);

    const listed = (await h.grants.list("ada", 20)).grants;
    expect(listed).toHaveLength(1);
    expect(listed[0]!.scope).toBe("documents");

    // 2. Replaying the same GET (Back button) never creates a duplicate grant or redirects again
    const replayRes = await send(
      new Request(trustedUrl, {
        method: "GET",
        headers: { cookie, "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" },
      })
    );
    expect(replayRes.status).toBe(200);
    expect(await replayRes.text()).toContain("Already approved");
    expect((await h.grants.list("ada", 20)).total).toBe(1);

    // 3. Framed GET on trusted redirect -> NOT silent (shows consent HTML, 0 new grants)
    const p2 = await pkce("framed-2");
    const framedUrl = new URL(trustedUrl);
    framedUrl.searchParams.set("code_challenge", p2.challenge);
    framedUrl.searchParams.set("state", "st-framed");
    const framedRes = await send(
      new Request(framedUrl, {
        method: "GET",
        headers: { cookie, "sec-fetch-dest": "iframe" },
      })
    );
    expect(framedRes.status).toBe(200);
    expect(await framedRes.text()).toContain('method="post"');
    expect((await h.grants.list("ada", 20)).total).toBe(1);

    // 4. Untrusted allowed redirect -> shows consent HTML, 0 new grants
    const p3 = await pkce("allowed-3");
    const untrustedUrl = new URL(trustedUrl);
    untrustedUrl.searchParams.set("redirect_uri", ALLOWED_URI);
    untrustedUrl.searchParams.set("code_challenge", p3.challenge);
    untrustedUrl.searchParams.set("state", "st-untrusted");
    const untrustedRes = await send(
      new Request(untrustedUrl, {
        method: "GET",
        headers: { cookie, "sec-fetch-dest": "document" },
      })
    );
    expect(untrustedRes.status).toBe(200);
    expect(await untrustedRes.text()).toContain('method="post"');
    expect((await h.grants.list("ada", 20)).total).toBe(1);

    // 5. Disallowed redirect (even though listed in trustedRedirects) -> 400 at gate
    const disallowedUrl = new URL(trustedUrl);
    disallowedUrl.searchParams.set("redirect_uri", DISALLOWED_URI);
    disallowedUrl.searchParams.set("code_challenge", p3.challenge);
    const disallowedRes = await send(new Request(disallowedUrl, { method: "GET", headers: { cookie, "sec-fetch-dest": "document" } }));
    expect(disallowedRes.status).toBe(400);

    // 6. Rule 1: agent bearer token cannot call /oauth/authorize on a trusted redirect -> 403
    const agentTok = await seal(webPort, key, "a", { p: ada.provider, sub: ada.sub, g: listed[0]!.id }, nowS + 3600);
    const agentRes = await send(new Request(framedUrl, { method: "GET", headers: { authorization: `Bearer ${agentTok}` } }));
    expect(agentRes.status).toBe(403);
    expect((await h.grants.list("ada", 20)).total).toBe(1);
  });

  test("agents: off without privateHost blocks /oauth/authorize, /mcp, /tokens/new, and Bearer tokens", async () => {
    const h = makeHttpsApp({
      signInMode: "gate",
      agents: "off",
    });
    const ada = await h.seedUser("ada", { role: "admin", sub: "sub-ada" });
    const key = await webPort.hmac(`erga-edge-key:${h.platform.secret}`, "the gate inside the Worker");
    const nowS = Math.floor(Date.now() / 1000);
    const cookie = `__Host-erga=${await seal(webPort, key, "s", { p: ada.provider, sub: ada.sub, email: "ada@example.com", name: "Ada", i: Date.now() }, nowS + 3600)}`;
    const bearer = `Bearer ${await seal(webPort, key, "a", { p: ada.provider, sub: ada.sub, g: "g1" }, nowS + 3600)}`;
    const send = (req: Request) => gated(h.platform, req, h.callApp);
    expect((await send(new Request(`https://${APP_HOST}/oauth/authorize`, { headers: { cookie } }))).status).toBe(404);
    expect((await send(new Request(`https://${APP_HOST}/mcp`, { method: "POST", headers: { cookie }, body: "{}" }))).status).toBe(404);
    expect((await send(new Request(`https://${APP_HOST}/tokens/new`, { method: "POST", headers: { cookie }, body: "{}" }))).status).toBe(
      404
    );
    expect(
      (await send(new Request(`https://${APP_HOST}/api/tools/whoami`, { method: "POST", headers: { authorization: bearer }, body: "{}" })))
        .status
    ).toBe(401);
  });
});

describe("AWS ALB + private agent listener (x-erga-private + EC2 edgeKey)", () => {
  test("ALB with agents: off + privateHost refuses missing/forged headers & unconfigured redirects, silently authorizes on shell, and exchanges/calls MCP/refreshes/revokes on private listener", async () => {
    const signer = await makeAlbSigner();
    const h = makeHttpsApp({
      signInMode: "gate",
      agents: "off",
      oauth: { redirects: [TRUSTED_URI, ALLOWED_URI], trustedRedirects: [TRUSTED_URI], privateHost: PRIVATE_HOST },
      privateAgent: { host: PRIVATE_HOST, key: PRIVATE_KEY },
    });
    h.platform.signIn = { mode: "gate", at: "alb", alb: signer.alb, ask: signer.ask, devLogin: null, encryptionKey: null };
    const ec2AgentKey = await edgeKey(h.platform.secret);
    const ada = await h.seedUser("ada", { role: "admin", sub: "sub-ada" });
    await h.seedDoc("ada", "docpriv01", "Private Notes");
    const jwt = await signer.sign(ada.sub, "ada@example.com", "Ada");

    // 1. Missing or forged x-erga-private -> fails closed (404 via ALB host check; never reaches app)
    const noHeader = await gated(h.platform, new Request(`https://${PRIVATE_HOST}${SERVER}`), h.callApp);
    expect(noHeader.status).toBe(404);
    const forgedHeader = await gated(
      h.platform,
      new Request(`https://${PRIVATE_HOST}${SERVER}`, {
        headers: {
          [PRIVATE]: "wrong-key-at-least-32-characters-long",
          [CALLER]: webPort.enc(JSON.stringify({ kind: "agent", p: "sso", sub: ada.sub, g: "forged" })),
        },
      }),
      h.callApp
    );
    expect(forgedHeader.status).toBe(404);

    // 2. Private listener refuses wrong host and every non-agent path with 404 (even over http:// from EC2 nginx)
    const wrongHost = await gated(
      h.platform,
      new Request(`http://${APP_HOST}${SERVER}`, { headers: { [PRIVATE]: PRIVATE_KEY } }),
      h.callApp
    );
    expect(wrongHost.status).toBe(404);
    for (const path of ["/", "/documents", "/admin", "/api/health", "/_edge/sign-in", "/oauth/authorize", "/tokens/new"]) {
      const res = await gated(h.platform, new Request(`http://${PRIVATE_HOST}${path}`, { headers: { [PRIVATE]: PRIVATE_KEY } }), h.callApp);
      expect(res.status).toBe(404);
    }

    // 3. Private listener serves consistent RFC 9728 / RFC 8414 metadata (with authorization_endpoint on public shell)
    const resMeta = await gated(
      h.platform,
      new Request(`http://${PRIVATE_HOST}${RESOURCE}`, { headers: { [PRIVATE]: PRIVATE_KEY } }),
      h.callApp
    );
    expect(resMeta.status).toBe(200);
    expect(await resMeta.json()).toMatchObject({
      resource: `https://${PRIVATE_HOST}/mcp`,
      authorization_servers: [`https://${PRIVATE_HOST}`],
    });
    const srvMeta = await gated(
      h.platform,
      new Request(`http://${PRIVATE_HOST}${SERVER}`, { headers: { [PRIVATE]: PRIVATE_KEY } }),
      h.callApp
    );
    expect(srvMeta.status).toBe(200);
    expect(await srvMeta.json()).toMatchObject({
      issuer: `https://${PRIVATE_HOST}`,
      authorization_endpoint: `https://${APP_HOST}/oauth/authorize`,
      token_endpoint: `https://${PRIVATE_HOST}${TOKEN_PATH}`,
      registration_endpoint: `https://${PRIVATE_HOST}${REGISTER}`,
      authorization_response_iss_parameter_supported: true,
    });

    // 4. DCR on privateHost accepts configured redirects and refuses loopback, built-in hosted callbacks, and /oauth/device/done (400)
    for (const bad of [
      "http://127.0.0.1:5555/callback",
      "http://localhost:8787/cb",
      "https://claude.ai/api/mcp/auth_callback",
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "https://antigravity.google/oauth-callback",
      `https://${APP_HOST}/oauth/device/done`,
    ]) {
      const badDcr = await gated(
        h.platform,
        new Request(`http://${PRIVATE_HOST}${REGISTER}`, {
          method: "POST",
          headers: { [PRIVATE]: PRIVATE_KEY, "content-type": "application/json" },
          body: JSON.stringify({ client_name: "Bad", redirect_uris: [bad] }),
        }),
        h.callApp
      );
      expect(badDcr.status).toBe(400);
    }
    const dcrRes = await gated(
      h.platform,
      new Request(`http://${PRIVATE_HOST}${REGISTER}`, {
        method: "POST",
        headers: { [PRIVATE]: PRIVATE_KEY, "content-type": "application/json" },
        body: JSON.stringify({ client_name: "Embedded Service", redirect_uris: [TRUSTED_URI] }),
      }),
      h.callApp
    );
    expect(dcrRes.status).toBe(201);
    const { client_id: clientId } = (await dcrRes.json()) as { client_id: string };

    // 5. Public ALB rejects unconfigured redirects on /oauth/authorize (400) and silently authorizes trusted redirect (302)
    const { verifier, challenge } = await pkce("aws-private-flow");
    for (const badRedirect of [
      "http://127.0.0.1:5555/callback",
      "http://localhost:8787/cb",
      "https://claude.ai/api/mcp/auth_callback",
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "https://antigravity.google/oauth-callback",
      `https://${APP_HOST}/oauth/device/done`,
    ]) {
      const badQs = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: badRedirect,
        code_challenge: challenge,
        code_challenge_method: "S256",
      });
      const badOrigin = await gated(
        h.platform,
        new Request(`https://${APP_HOST}/oauth/authorize?${badQs}`, {
          method: "GET",
          headers: { [ALB_HEADER]: jwt, "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" },
        }),
        h.callApp
      );
      expect(badOrigin.status).toBe(400);
    }

    const qs = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: TRUSTED_URI,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "admin",
      state: "st-aws",
    });
    const ergaAuthRes = await gated(
      h.platform,
      new Request(`https://${APP_HOST}/oauth/authorize?${qs}`, {
        method: "GET",
        headers: { [ALB_HEADER]: jwt, "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" },
      }),
      h.callApp
    );
    expect(ergaAuthRes.status).toBe(302);
    expect(ergaAuthRes.headers.get(ASK)).toBeNull();
    const redirectBack = new URL(ergaAuthRes.headers.get("location")!);
    expect(redirectBack.searchParams.get("iss")).toBe(`https://${PRIVATE_HOST}`);
    expect(redirectBack.searchParams.get("state")).toBe("st-aws");
    const code = redirectBack.searchParams.get("code")!;
    expect(code).toMatch(/^c\./);
    expect(await open(webPort, ec2AgentKey, "c", code, Math.floor(Date.now() / 1000))).toBeTruthy();

    // Verify the created grant is strictly documents-scoped (never admin)
    const grants = (await h.grants.list("ada", 20)).grants;
    expect(grants).toHaveLength(1);
    expect(grants[0]!.scope).toBe("documents");

    // 6. Exchange the EC2-sealed code on the EC2 private listener
    const tokRes = await gated(
      h.platform,
      new Request(`http://${PRIVATE_HOST}${TOKEN_PATH}`, {
        method: "POST",
        headers: { [PRIVATE]: PRIVATE_KEY, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: TRUSTED_URI,
          client_id: clientId,
          code_verifier: verifier,
        }).toString(),
      }),
      h.callApp
    );
    expect(tokRes.status).toBe(200);
    const tokens = (await tokRes.json()) as { access_token: string; refresh_token: string };
    expect(await open(webPort, ec2AgentKey, "a", tokens.access_token, Math.floor(Date.now() / 1000))).toMatchObject({
      p: "sso",
      sub: ada.sub,
      g: grants[0]!.id,
    });

    // 7. Call POST /mcp on the private listener -> succeeds and returns public shell https://<APP_HOST> document URLs
    const mcpRes = await gated(
      h.platform,
      new Request(`http://${PRIVATE_HOST}/mcp`, {
        method: "POST",
        headers: {
          [PRIVATE]: PRIVATE_KEY,
          authorization: `Bearer ${tokens.access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_documents", arguments: {} } }),
      }),
      h.callApp
    );
    expect(mcpRes.status).toBe(200);
    const mcpJson = (await mcpRes.json()) as { result: { content: { text: string }[] } };
    expect(mcpJson.result.content[0]!.text).toContain("Private Notes");
    expect(mcpJson.result.content[0]!.text).toContain(`https://${APP_HOST}/`);
    expect(mcpJson.result.content[0]!.text).not.toContain(`http://${PRIVATE_HOST}`);

    // 8. Refresh on the private listener works while grant is live
    const refRes = await gated(
      h.platform,
      new Request(`http://${PRIVATE_HOST}${TOKEN_PATH}`, {
        method: "POST",
        headers: { [PRIVATE]: PRIVATE_KEY, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: clientId,
        }).toString(),
      }),
      h.callApp
    );
    expect(refRes.status).toBe(200);

    // 9. Revoking the grant stops /mcp (401 with privateHost resource_metadata) and /oauth/token refresh (400) immediately
    await h.grants.revoke("ada", grants[0]!.id);
    const mcpAfterRevoke = await gated(
      h.platform,
      new Request(`http://${PRIVATE_HOST}/mcp`, {
        method: "POST",
        headers: {
          [PRIVATE]: PRIVATE_KEY,
          authorization: `Bearer ${tokens.access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      }),
      h.callApp
    );
    expect(mcpAfterRevoke.status).toBe(401);
    expect(mcpAfterRevoke.headers.get("www-authenticate")).toContain(`https://${PRIVATE_HOST}${RESOURCE}`);

    const refAfterRevoke = await gated(
      h.platform,
      new Request(`http://${PRIVATE_HOST}${TOKEN_PATH}`, {
        method: "POST",
        headers: { [PRIVATE]: PRIVATE_KEY, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: clientId,
        }).toString(),
      }),
      h.callApp
    );
    expect(refAfterRevoke.status).toBe(400);
  });
});
