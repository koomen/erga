// End-to-end tests for external agent services and the AWS private agent listener:
//   - Config.redirects + Config.trustedRedirects silent top-level GET /oauth/authorize (strictly documents scope,
//     single-use handoff, framed refusal, untrusted consent, disallowed 400, agent 403 Rule 1, agents: "off" 404);
//   - AWS front gate + privateAgent listener (x-erga-private + EC2-derived edgeKey, distinct from CloudFront KVS):
//     EC2-sealed authorize code with privateHost `iss` exchanged on the private listener, MCP calls returning public
//     shell URLs, refresh, revocation WWW-Authenticate pointing at privateHost, 404 on non-agent paths, 403 on
//     missing/forged header, and cross-key rejection between CloudFront KVS and EC2 private agent signing keys;
//   - Env parsers (parseRedirectList, parsePrivateHost), setup CLI flags (--oauth-redirect, --trusted-redirect),
//     and AWS gateSettings / gateCode CloudFront Function budgets under 10,240 B with refused() == [].

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { gateCode, gateSettings } from "../../../deploy/hosts/aws/gate.ts";
import { readOptions } from "../../../deploy/own/cli.ts";
import { missing } from "../../../deploy/own/flow.ts";
import { varsOf } from "../../../deploy/own/plan.ts";
import { buildFunction, FUNCTION_MAX, refused } from "../../../gate/build.ts";
import { REGISTER, TOKEN_PATH } from "../../../gate/agents.ts";
import { ASK, CALLER, FRONT, PRIVATE, RESOURCE, SERVER, WIRE, open, seal } from "../../../gate/core.ts";
import { webPort } from "../../../gate/port.ts";
import { edgeKey } from "../../../server/identity/caller.ts";
import { gated, parsePrivateHost, parseRedirectList } from "../../../server/identity/index.ts";
import { APP_HOST, makeHttpsApp, PAGES_DOMAIN, PLAN_KEY, PRIVATE_HOST } from "../../../dev/oracles/plan/phases.ts";

const TRUSTED_URI = "https://embedded-agent.example.org/oauth/callback";
const ALLOWED_URI = "https://connector.example.org/oauth/callback";
const DISALLOWED_URI = "https://evil.example.org/oauth/callback";
const FRONT_KEY = "front-cloudfront-origin-secret-key-at-least-32-chars";
const PRIVATE_KEY = "private-nginx-listener-secret-key-at-least-32-chars";

async function pkce(seed: string) {
  const verifier = `${seed}-${"v".repeat(48)}`.slice(0, 56);
  const challenge = await webPort.sha256(verifier);
  return { verifier, challenge };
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
      signInAt: "inside",
      agents: "oauth",
      oauth: {
        redirects: [TRUSTED_URI, ALLOWED_URI],
        trustedRedirects: [TRUSTED_URI, DISALLOWED_URI],
      },
    });
    const ada = await h.seedUser("ada", { role: "admin", access: "write", sub: "sub-ada" });
    const edgeKey = await webPort.hmac(`erga-edge-key:${h.platform.secret}`, "the gate inside the Worker");
    const nowS = Math.floor(Date.now() / 1000);
    const shellVal = await seal(
      webPort,
      edgeKey,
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
    const agentTok = await seal(webPort, edgeKey, "a", { p: ada.provider, sub: ada.sub, g: listed[0]!.id }, nowS + 3600);
    const agentRes = await send(new Request(framedUrl, { method: "GET", headers: { authorization: `Bearer ${agentTok}` } }));
    expect(agentRes.status).toBe(403);
    expect((await h.grants.list("ada", 20)).total).toBe(1);
  });

  test("agents: off without privateHost blocks /oauth/authorize, /mcp, /tokens/new, Bearer, and folds all agent code out of CloudFront", async () => {
    const oidc = {
      issuer: "https://idp.example.com",
      authorize: "https://idp.example.com/authorize",
      token: "https://idp.example.com/token",
      clientId: "erga-client",
      end: "https://idp.example.com/logout",
    };
    const domains = { app: APP_HOST, appZone: "Z1", pages: PAGES_DOMAIN, pagesZone: "Z2" };
    const built = await gateCode("test-off", domains, oidc, "us-east-1", 30, "off", {});
    expect(Object.keys(built.functions).sort()).toEqual(["edge", "request", "response"]);
    expect(built.oauthLambda).toBeUndefined();
    for (const [part, code] of Object.entries(built.functions)) {
      expect(new TextEncoder().encode(code).length).toBeLessThanOrEqual(FUNCTION_MAX);
      expect(refused(code)).toEqual([]);
      expect(code).not.toMatch(/localhost|claude\.|chatgpt\.|antigravity\.|Not for an agent|resource_metadata|Bearer\\s\+/i);
      if (part != "edge") expect(code).not.toContain("/oauth/authorize");
    }

    const h = makeHttpsApp({
      signInMode: "gate",
      signInAt: "inside",
      agents: "off",
    });
    const ada = await h.seedUser("ada", { role: "admin", access: "write", sub: "sub-ada" });
    const edgeKey = await webPort.hmac(`erga-edge-key:${h.platform.secret}`, "the gate inside the Worker");
    const nowS = Math.floor(Date.now() / 1000);
    const cookie = `__Host-erga=${await seal(webPort, edgeKey, "s", { p: ada.provider, sub: ada.sub, email: "ada@example.com", name: "Ada", i: Date.now() }, nowS + 3600)}`;
    const bearer = `Bearer ${await seal(webPort, edgeKey, "a", { p: ada.provider, sub: ada.sub, g: "g1" }, nowS + 3600)}`;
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

  test("agents: off with privateHost blocks public agents & loopback/hosted redirects while serving private OAuth + /mcp for configured redirects", async () => {
    const oidc = {
      issuer: "https://idp.example.com",
      authorize: "https://idp.example.com/authorize",
      token: "https://idp.example.com/token",
      clientId: "erga-client",
      end: "https://idp.example.com/logout",
    };
    const domains = { app: APP_HOST, appZone: "Z1", pages: PAGES_DOMAIN, pagesZone: "Z2" };
    const extra = { redirects: [TRUSTED_URI, ALLOWED_URI], trustedRedirects: [TRUSTED_URI], privateHost: PRIVATE_HOST };
    const cfSettings = gateSettings(domains, oidc, 30, "off", extra);
    const built = await gateCode("test-off-priv", domains, oidc, "us-east-1", 30, "off", extra);
    expect(Object.keys(built.functions).sort()).toEqual(["edge", "request", "response"]);
    expect(built.oauthLambda).toBeUndefined();
    for (const code of Object.values(built.functions)) {
      expect(new TextEncoder().encode(code).length).toBeLessThanOrEqual(FUNCTION_MAX);
      expect(refused(code)).toEqual([]);
      expect(code).not.toMatch(/localhost|claude\.|chatgpt\.|antigravity\.|oauth\/device|Not for an agent|resource_metadata|Bearer\\s\+/i);
    }

    const dir = mkdtempSync(join(realpathSync(tmpdir()), "erga-off-priv-cf-"));
    try {
      mkdirSync(join(dir, "node_modules", "cloudfront"), { recursive: true });
      writeFileSync(join(dir, "node_modules", "cloudfront", "package.json"), '{"name":"cloudfront","type":"module","main":"index.js"}');
      writeFileSync(
        join(dir, "node_modules", "cloudfront", "index.js"),
        `export default { kvs: () => ({ get: async (k) => (k == "key" ? ${JSON.stringify(PLAN_KEY)} : null), exists: async () => false }) };`
      );
      const loadFn = async (part: "request" | "response") => {
        const file = join(dir, `${part}.mjs`);
        writeFileSync(file, await buildFunction(part, cfSettings, true));
        return (await import(file)).handler as (event: unknown) => Promise<Record<string, any>>;
      };
      const cfRequest = await loadFn("request");
      const cfResponse = await loadFn("response");

      const h = makeHttpsApp({
        signInMode: "gate",
        signInAt: "front",
        gateKey: FRONT_KEY,
        agents: "off",
        oauth: { redirects: [TRUSTED_URI, ALLOWED_URI], trustedRedirects: [TRUSTED_URI], privateHost: PRIVATE_HOST },
        privateAgent: { host: PRIVATE_HOST, key: PRIVATE_KEY },
      });
      const ec2AgentKey = await edgeKey(h.platform.secret);
      expect(ec2AgentKey).not.toBe(PLAN_KEY);
      const ada = await h.seedUser("ada", { role: "admin", access: "write", sub: "sub-ada" });
      await h.seedDoc("ada", "docoff01", "Off-Mode Private Doc");

      // 1. With agents: "off" + privateHost, CloudFront folds out all public agent/Bearer code (only browser
      //    /oauth/authorize stays for configured redirects), while the EC2 private listener serves metadata,
      //    DCR, token exchange, and /mcp strictly for configured redirects — refusing loopback, built-in
      //    hosted-connector callbacks, and /oauth/device/done with 400.
      const metaRes = await gated(
        h.platform,
        new Request(`http://${PRIVATE_HOST}${SERVER}`, { headers: { [PRIVATE]: PRIVATE_KEY } }),
        h.callApp
      );
      expect(metaRes.status).toBe(200);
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
          body: JSON.stringify({ client_name: "Private Service", redirect_uris: [TRUSTED_URI] }),
        }),
        h.callApp
      );
      expect(dcrRes.status).toBe(201);
      const { client_id: clientId } = (await dcrRes.json()) as { client_id: string };

      // 2. Public CloudFront blocks /mcp, /tokens/new, /api/agent/bridge, /.well-known/oauth-*, /oauth/register, /oauth/token (404),
      //    and rejects loopback & built-in hosted redirects on /oauth/authorize (400).
      const nowS = Math.floor(Date.now() / 1000);
      const shellCookie = await seal(
        webPort,
        PLAN_KEY,
        "s",
        { p: "sso", sub: ada.sub, email: "ada@example.com", name: "Ada", i: Date.now() },
        nowS + 3600
      );
      for (const blockedPath of ["/mcp", "/tokens/new", "/tokens/scope", "/api/agent/bridge", SERVER, REGISTER, TOKEN_PATH]) {
        const res = await cfRequest({
          context: { requestId: `cf-block-${blockedPath}` },
          request: {
            method: "GET",
            uri: blockedPath,
            querystring: {},
            headers: { host: { value: APP_HOST } },
            cookies: { "__Host-erga": { value: shellCookie } },
          },
        });
        expect(res.statusCode).toBe(404);
      }

      const { verifier, challenge } = await pkce("aws-off-priv");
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
        const badCfReq = await cfRequest({
          context: { requestId: "cf-bad-redir" },
          request: {
            method: "GET",
            uri: "/oauth/authorize",
            querystring: {
              response_type: { value: "code" },
              client_id: { value: clientId },
              redirect_uri: { value: encodeURIComponent(badRedirect) },
              code_challenge: { value: challenge },
              code_challenge_method: { value: "S256" },
            },
            headers: { host: { value: APP_HOST }, "sec-fetch-dest": { value: "document" } },
            cookies: { "__Host-erga": { value: shellCookie } },
          },
        });
        // CloudFront forwards authenticated /oauth/authorize to EC2 without x-erga-wire; EC2 rejects disallowed redirects with 400.
        expect(badCfReq.headers[WIRE]).toBeUndefined();
        const badOrigin = await gated(
          h.platform,
          new Request(`https://${APP_HOST}/oauth/authorize?${badQs}`, {
            method: "GET",
            headers: { [FRONT]: FRONT_KEY, [CALLER]: badCfReq.headers[CALLER].value, "sec-fetch-dest": "document" },
          }),
          h.callApp
        );
        expect(badOrigin.status).toBe(400);
      }

      // 3. Public CloudFront forwards authenticated /oauth/authorize without x-erga-wire; EC2 signs the code with its own key
      //    (distinct from CloudFront's KVS key) and returns 302 directly with iss=https://<privateHost>.
      const authCfReq = await cfRequest({
        context: { requestId: "cf-off-auth" },
        request: {
          method: "GET",
          uri: "/oauth/authorize",
          querystring: {
            response_type: { value: "code" },
            client_id: { value: clientId },
            redirect_uri: { value: encodeURIComponent(TRUSTED_URI) },
            code_challenge: { value: challenge },
            code_challenge_method: { value: "S256" },
            scope: { value: "admin" },
            state: { value: "st-off" },
          },
          headers: { host: { value: APP_HOST }, "sec-fetch-dest": { value: "document" } },
          cookies: { "__Host-erga": { value: shellCookie } },
        },
      });
      expect(authCfReq.headers[CALLER]?.value).toBeTruthy();
      expect(authCfReq.headers[WIRE]).toBeUndefined();

      const qs = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: TRUSTED_URI,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: "admin",
        state: "st-off",
      });
      const ergaAuthRes = await gated(
        h.platform,
        new Request(`https://${APP_HOST}/oauth/authorize?${qs}`, {
          method: "GET",
          headers: { [FRONT]: FRONT_KEY, [CALLER]: authCfReq.headers[CALLER].value, "sec-fetch-dest": "document" },
        }),
        h.callApp
      );
      expect(ergaAuthRes.status).toBe(302);
      expect(ergaAuthRes.headers.get(ASK)).toBeNull();
      const location = ergaAuthRes.headers.get("location")!;

      // CloudFront viewer-response passes EC2's 302 through untouched (no x-erga-gate ask, no x-erga-wire needed).
      const cfSigned = await cfResponse({
        context: { requestId: "cf-off-auth" },
        request: authCfReq,
        response: { statusCode: 302, headers: { location: { value: location } }, cookies: {} },
      });
      expect(cfSigned.statusCode).toBe(302);
      const redirectBack = new URL(cfSigned.headers.location.value);
      expect(redirectBack.searchParams.get("iss")).toBe(`https://${PRIVATE_HOST}`);
      const code = redirectBack.searchParams.get("code")!;
      // Key isolation: CloudFront's KVS key cannot verify EC2's private OAuth code, and EC2's key cannot forge a shell cookie!
      expect(await open(webPort, PLAN_KEY, "c", code, nowS)).toBeNull();
      expect(await open(webPort, ec2AgentKey, "c", code, nowS)).toBeTruthy();
      const forgedShellWithEc2Key = await seal(
        webPort,
        ec2AgentKey,
        "s",
        { p: "sso", sub: ada.sub, email: "ada@example.com", name: "Ada", i: Date.now() },
        nowS + 3600
      );
      const forgedCf = await cfRequest({
        context: { requestId: "cf-forged-ec2-key" },
        request: {
          method: "GET",
          uri: "/api/tools/whoami",
          querystring: {},
          headers: { host: { value: APP_HOST } },
          cookies: { "__Host-erga": { value: forgedShellWithEc2Key } },
        },
      });
      expect(forgedCf.statusCode).toBe(401);

      // 4. Exchange code on private listener -> /mcp works on privateHost, refreshes, and Bearer is STILL 401 on public CloudFront!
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

      const mcpRes = await gated(
        h.platform,
        new Request(`http://${PRIVATE_HOST}/mcp`, {
          method: "POST",
          headers: {
            [PRIVATE]: PRIVATE_KEY,
            authorization: `Bearer ${tokens.access_token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
        }),
        h.callApp
      );
      expect(mcpRes.status).toBe(200);
      const whoText = ((await mcpRes.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text;
      expect(JSON.parse(whoText)).toMatchObject({ login: "ada", adminPower: false });

      // The valid private-listener Bearer token MUST STILL be rejected on public CloudFront (401 without resource_metadata)!
      for (const uri of ["/api/tools/whoami", "/mcp"]) {
        const pubBearer = await cfRequest({
          context: { requestId: `cf-off-bearer-${uri}` },
          request: {
            method: "POST",
            uri,
            querystring: {},
            headers: { host: { value: APP_HOST }, authorization: { value: `Bearer ${tokens.access_token}` } },
            cookies: {},
          },
        });
        expect(pubBearer.statusCode).toBe(401);
        expect(pubBearer.headers?.["www-authenticate"]?.value).toBe('Bearer realm="erga", error="invalid_token"');
      }

      // Refresh works on privateHost, and revoking stops both /mcp and refresh immediately.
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

      const grants = (await h.grants.list("ada", 20)).grants;
      expect(grants).toHaveLength(1);
      expect(grants[0]!.scope).toBe("documents");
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
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AWS front gate + private agent listener (x-erga-private + separate EC2 signing key)", () => {
  test("CloudFront bridge+privateHost+trusted functions build under 10 KB, silently authorize on shell, and exchange/call MCP/refresh on private listener", async () => {
    const oidc = {
      issuer: "https://idp.example.com",
      authorize: "https://idp.example.com/authorize",
      token: "https://idp.example.com/token",
      clientId: "erga-client",
      end: "https://idp.example.com/logout",
    };
    const domains = { app: APP_HOST, appZone: "Z1", pages: PAGES_DOMAIN, pagesZone: "Z2" };
    const extra = { redirects: [TRUSTED_URI], trustedRedirects: [TRUSTED_URI], privateHost: PRIVATE_HOST };
    const cfSettings = gateSettings(domains, oidc, 30, "bridge", extra);
    const built = await gateCode("test-stack", domains, oidc, "us-east-1", 30, "bridge", extra);
    expect(Object.keys(built.functions).sort()).toEqual(["edge", "request", "response"]);
    expect(built.oauthLambda).toBeUndefined();
    for (const code of Object.values(built.functions)) {
      expect(new TextEncoder().encode(code).length).toBeLessThanOrEqual(FUNCTION_MAX);
      expect(refused(code)).toEqual([]);
    }

    // Load the built CloudFront request + response functions with PLAN_KEY (distinct from EC2's edgeKey(SESSION_SECRET)).
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "erga-priv-cf-"));
    try {
      mkdirSync(join(dir, "node_modules", "cloudfront"), { recursive: true });
      writeFileSync(join(dir, "node_modules", "cloudfront", "package.json"), '{"name":"cloudfront","type":"module","main":"index.js"}');
      writeFileSync(
        join(dir, "node_modules", "cloudfront", "index.js"),
        `export default { kvs: () => ({ get: async (k) => (k == "key" ? ${JSON.stringify(PLAN_KEY)} : null), exists: async () => false }) };`
      );
      const loadFn = async (part: "request" | "response") => {
        const file = join(dir, `${part}.mjs`);
        writeFileSync(file, await buildFunction(part, cfSettings, true));
        return (await import(file)).handler as (event: unknown) => Promise<Record<string, any>>;
      };
      const cfRequest = await loadFn("request");
      const cfResponse = await loadFn("response");

      const h = makeHttpsApp({
        signInMode: "gate",
        signInAt: "front",
        gateKey: FRONT_KEY,
        agents: "bridge",
        oauth: { redirects: [TRUSTED_URI], trustedRedirects: [TRUSTED_URI], privateHost: PRIVATE_HOST },
        privateAgent: { host: PRIVATE_HOST, key: PRIVATE_KEY },
      });
      const ec2AgentKey = await edgeKey(h.platform.secret);
      expect(ec2AgentKey).not.toBe(PLAN_KEY);
      const ada = await h.seedUser("ada", { role: "admin", access: "write", sub: "sub-ada" });
      await h.seedDoc("ada", "docpriv01", "Private Notes");

      // 1. Missing or forged x-erga-front / x-erga-private -> 403 fail closed
      const noHeader = await gated(h.platform, new Request(`https://${PRIVATE_HOST}${SERVER}`), h.callApp);
      expect(noHeader.status).toBe(403);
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
      expect(forgedHeader.status).toBe(403);

      // 2. Private listener refuses wrong host and every non-agent path with 404 (even over http:// from EC2 nginx)
      const wrongHost = await gated(
        h.platform,
        new Request(`http://${APP_HOST}${SERVER}`, { headers: { [PRIVATE]: PRIVATE_KEY } }),
        h.callApp
      );
      expect(wrongHost.status).toBe(404);
      for (const path of ["/", "/documents", "/admin", "/api/health", "/_edge/sign-in", "/oauth/authorize", "/tokens/new"]) {
        const res = await gated(
          h.platform,
          new Request(`http://${PRIVATE_HOST}${path}`, { headers: { [PRIVATE]: PRIVATE_KEY } }),
          h.callApp
        );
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

      // 4. Dynamic Client Registration works on privateHost for allowed redirects and refuses disallowed redirects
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

      // 5. Public CloudFront (bridge + privateHost) blocks public OAuth AS metadata (404) but allows /oauth/authorize
      const nowS = Math.floor(Date.now() / 1000);
      const shellCookie = await seal(
        webPort,
        PLAN_KEY,
        "s",
        { p: "sso", sub: ada.sub, email: "ada@example.com", name: "Ada", i: Date.now() },
        nowS + 3600
      );
      const pubMeta = await cfRequest({
        context: { requestId: "cf-pub-meta" },
        request: {
          method: "GET",
          uri: SERVER,
          querystring: {},
          headers: { host: { value: APP_HOST } },
          cookies: { "__Host-erga": { value: shellCookie } },
        },
      });
      expect(pubMeta.statusCode).toBe(404);

      const { verifier, challenge } = await pkce("aws-private-flow");
      const authQuery = {
        response_type: { value: "code" },
        client_id: { value: clientId },
        redirect_uri: { value: encodeURIComponent(TRUSTED_URI) },
        code_challenge: { value: challenge },
        code_challenge_method: { value: "S256" },
        scope: { value: "admin" },
        state: { value: "st-aws" },
      };
      const authCfReq = await cfRequest({
        context: { requestId: "cf-auth" },
        request: {
          method: "GET",
          uri: "/oauth/authorize",
          querystring: authQuery,
          headers: { host: { value: APP_HOST }, "sec-fetch-dest": { value: "document" } },
          cookies: { "__Host-erga": { value: shellCookie } },
        },
      });
      // CloudFront forwards to Erga with x-erga-caller and x-erga-wire
      expect(authCfReq.headers[CALLER]?.value).toBeTruthy();
      expect(authCfReq.headers[WIRE]?.value).toBeTruthy();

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
          headers: {
            [FRONT]: FRONT_KEY,
            [CALLER]: authCfReq.headers[CALLER].value,
            "sec-fetch-dest": "document",
          },
        }),
        h.callApp
      );
      // EC2 seals the private-listener PKCE code with its own key (`ec2AgentKey`) and returns 302 directly.
      expect(ergaAuthRes.status).toBe(302);
      expect(ergaAuthRes.headers.get(ASK)).toBeNull();
      const cfSigned = await cfResponse({
        context: { requestId: "cf-auth" },
        request: authCfReq,
        response: { statusCode: 302, headers: { location: { value: ergaAuthRes.headers.get("location")! } }, cookies: {} },
      });
      expect(cfSigned.statusCode).toBe(302);
      const redirectBack = new URL(cfSigned.headers.location.value);
      expect(redirectBack.searchParams.get("iss")).toBe(`https://${PRIVATE_HOST}`);
      expect(redirectBack.searchParams.get("state")).toBe("st-aws");
      const code = redirectBack.searchParams.get("code")!;
      expect(code).toMatch(/^c\./);
      expect(await open(webPort, PLAN_KEY, "c", code, nowS)).toBeNull();

      // Verify the created grant is strictly documents-scoped (never admin)
      const grants = (await h.grants.list("ada", 20)).grants;
      expect(grants).toHaveLength(1);
      expect(grants[0]!.scope).toBe("documents");

      // 6. Exchange the EC2-sealed code on the EC2 private listener (distinct key from CloudFront KVS!)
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
      expect(await open(webPort, PLAN_KEY, "a", tokens.access_token, Math.floor(Date.now() / 1000))).toBeNull();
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
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
