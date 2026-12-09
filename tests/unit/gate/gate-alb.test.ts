// Gate model journeys, attacker checks, and PrivateLink integration for AWS ALB SSO.
// Models AWS ALB's exact 6 listener rules + default 404 in front of Erga's direct `fromAlb()` boundary (`gate/alb.ts`),
// verifying zero unauthenticated internet hits to EC2, sign-out without re-login loop, CSRF defense under ALB's
// hardcoded `SameSite=None`, direct-to-EC2 forged-JWT rejection, and PrivateLink `:8082` key unification (no GATE_EDGE_KEY).

import { describe, expect, test } from "bun:test";
import {
  ALB_COOKIE_PREFIX,
  ALB_HEADER,
  ALB_HEADERS,
  ALB_STRIP_HEADERS,
  albOf,
  fromAlb,
  parseAlbSetting,
  SIGNED_OUT_HTML,
} from "../../../gate/alb.ts";
import { callerOf, withCaller } from "../../../gate/caller.ts";
import { ASK, PRIVATE, SIGNED_OUT_AT } from "../../../gate/core.ts";
import { webPort } from "../../../gate/port.ts";
import { gated } from "../../../server/identity/index.ts";
import { isAlbMode, signInOf } from "../../../server/identity/mode.ts";
import { overHttps } from "../../../shared/http.ts";
import { APP_HOST, makeHttpsApp, PRIVATE_HOST } from "../../../dev/oracles/https-app.ts";

const SIGNER = "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga-model-alb/0123456789abcdef";
const ISSUER = "https://idp.example.com";
const CLIENT = "alb-client";
const KID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

async function makeKeyPair() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const pem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(spki).toString("base64")}\n-----END PUBLIC KEY-----\n`;
  return { privateKey: pair.privateKey, pem };
}

async function signJwt(key: CryptoKey, sub: string, email: string, name: string, signer = SIGNER) {
  const head = Buffer.from(
    JSON.stringify({ alg: "ES256", kid: KID, signer, iss: ISSUER, client: CLIENT, exp: Math.floor(Date.now() / 1000) + 3600 })
  ).toString("base64");
  const body = Buffer.from(JSON.stringify({ sub, email, email_verified: "true", name })).toString("base64");
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${head}.${body}`))
  );
  return `${head}.${body}.${Buffer.from(sig).toString("base64")}`;
}

/** Exact model of Erga's 6 AWS ALB listener rules + default 404 (zero unauth rules forward to EC2). */
async function albListener(
  request: Request,
  appHost: string,
  albKey: CryptoKey,
  forward: (req: Request) => Promise<Response>
): Promise<Response> {
  const url = new URL(request.url);
  // Rule 1: reject client-supplied X-Forwarded-Host
  if (request.headers.has("x-forwarded-host")) return new Response("Bad Request", { status: 400 });
  // Default: unknown host -> 404
  if (url.host.toLowerCase() != appHost) return new Response("Not Found", { status: 404 });
  // Rule 10: static GET /auth/signed-out -> 200 HTML (never reaches EC2)
  if (request.method == "GET" && url.pathname == SIGNED_OUT_AT)
    return new Response(SIGNED_OUT_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });

  // ALB strips any client-supplied x-amzn-oidc-* headers
  const headers = new Headers(request.headers);
  for (const h of ALB_HEADERS) headers.delete(h);
  const hasCookie = new RegExp(`(?:^|;\\s*)${ALB_COOKIE_PREFIX}-0=ada(?:;|$)`).test(headers.get("cookie") ?? "");
  const denyOnUnauth =
    /^\/(api\/|mcp($|\/)|llms\.txt$|d\/[^/]+\/files\/)/.test(url.pathname) ||
    headers.get("upgrade")?.toLowerCase() == "websocket" ||
    /^(POST|PUT|PATCH|DELETE)$/.test(request.method);

  if (!hasCookie) {
    if (denyOnUnauth) return new Response("Unauthorized", { status: 401 });
    // Rule 30: authenticate -> 302 to IdP
    return new Response(null, { status: 302, headers: { location: `${ISSUER}/authorize?client_id=${CLIENT}` } });
  }
  headers.set(ALB_HEADER, await signJwt(albKey, "sub-ada", "ada@example.com", "Ada"));
  return forward(new Request(request, { headers }));
}

describe("gate model: AWS ALB front door", () => {
  test("zero unauthenticated internet requests reach EC2, sign-out clears ALB shards without login loop, and SameSite=None CSRF is blocked", async () => {
    // Keep ALB_STRIP_HEADERS strictly aligned with ALB's boundary headers (`x-erga-gate`, `x-erga-private`, `x-amzn-oidc-*`).
    expect([...ALB_STRIP_HEADERS] as string[]).toEqual([ASK, PRIVATE, ...ALB_HEADERS]);

    const alb = await makeKeyPair();
    const attacker = await makeKeyPair();
    const ask = (async () => new Response(alb.pem, { status: 200 })) as unknown as typeof fetch;
    const albCfg = parseAlbSetting(
      JSON.stringify({ alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT, end: `${ISSUER}/logout`, logoutParam: "logout_uri" } })
    )!;
    expect(albCfg).not.toBeNull();
    const parsedSignIn = signInOf({
      sso: JSON.stringify({ alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT } }),
      ssoSecret: "",
      oidc: "",
      oidcSecret: "",
      apps: { github: { clientId: "", secret: "" }, google: { clientId: "", secret: "" } },
      origins: { github: null, google: null },
    });
    expect(parsedSignIn).toEqual({ mode: "gate", at: "alb", alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT } });
    expect(isAlbMode(parsedSignIn)).toBe(true);

    const reached: string[] = [];
    const ec2 = (r: Request) =>
      fromAlb(r, { alb: albCfg, shell: APP_HOST, ask }, async (req) => {
        reached.push(`${req.method} ${new URL(req.url).pathname}`);
        if (new URL(req.url).pathname == "/auth/logout") return new Response("bye", { status: 200, headers: { [ASK]: "out" } });
        return new Response("ok", { status: 200 });
      });
    const internet = (r: Request) => albListener(r, APP_HOST, alb.privateKey, ec2);

    // 1. Unauthenticated internet sweep -> zero EC2 hits
    expect((await internet(new Request(`https://${APP_HOST}/documents`))).status).toBe(302);
    expect((await internet(new Request(`https://${APP_HOST}/api/health`))).status).toBe(401);
    expect((await internet(new Request(`https://${APP_HOST}/api/tools/whoami`))).status).toBe(401);
    expect((await internet(new Request(`https://${APP_HOST}/mcp`))).status).toBe(401);
    expect((await internet(new Request(`https://${APP_HOST}/llms.txt`))).status).toBe(401);
    expect((await internet(new Request(`https://${APP_HOST}/d/doc1/files/a.txt`))).status).toBe(401);
    expect((await internet(new Request(`https://${APP_HOST}/d/doc1/ws`, { headers: { upgrade: "websocket" } }))).status).toBe(401);
    expect((await internet(new Request(`https://${APP_HOST}/documents`, { method: "POST" }))).status).toBe(401);
    expect((await internet(new Request(`https://${APP_HOST}/`, { headers: { "x-forwarded-host": "evil.example.org" } }))).status).toBe(400);
    expect((await internet(new Request("https://my-alb-123.us-west-2.elb.amazonaws.com/"))).status).toBe(404);
    const signedOutRes = await internet(new Request(`https://${APP_HOST}${SIGNED_OUT_AT}`));
    expect(signedOutRes.status).toBe(200);
    expect(await signedOutRes.text()).toBe(SIGNED_OUT_HTML);
    expect(reached).toEqual([]);

    // 2. Forged x-amzn-oidc-data direct-to-EC2 (bypassing ALB) is rejected cryptographically
    const forged = await signJwt(attacker.privateKey, "sub-ada", "ada@example.com", "Ada");
    expect((await ec2(new Request(`https://${APP_HOST}/documents`, { headers: { [ALB_HEADER]: forged } }))).status).toBe(401);
    expect(reached).toEqual([]);

    // 3. Authenticated browser: GET succeeds, cross-site POST under SameSite=None is blocked 403, same-origin logout clears all 4 shards
    const cookie = `${ALB_COOKIE_PREFIX}-0=ada`;
    expect((await internet(new Request(`https://${APP_HOST}/documents`, { headers: { cookie } }))).status).toBe(200);
    expect(
      (
        await internet(
          new Request(`https://${APP_HOST}/api/tools/create`, {
            method: "POST",
            headers: { cookie, "sec-fetch-site": "cross-site", origin: "https://evil.example.org" },
          })
        )
      ).status
    ).toBe(403);
    const out = await internet(
      new Request(`https://${APP_HOST}/auth/logout`, {
        method: "POST",
        headers: { cookie, "sec-fetch-site": "same-origin", origin: `https://${APP_HOST}` },
      })
    );
    expect(out.status).toBe(200);
    const outCleared = out.headers.getSetCookie().filter((c) => c.startsWith(`${ALB_COOKIE_PREFIX}-`));
    expect(outCleared).toHaveLength(4);
    for (const c of outCleared) {
      expect(c).toContain("Max-Age=-1");
      expect(c).not.toContain("Max-Age=0");
      expect(c).toContain("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
    }
  });

  test("ALB mode with PrivateLink (:8082) shares EC2 edgeKey with zero GATE_EDGE_KEY and strips ALB headers on :8082", async () => {
    const alb = await makeKeyPair();
    const ask = (async () => new Response(alb.pem, { status: 200 })) as unknown as typeof fetch;
    const albCfg = parseAlbSetting(
      JSON.stringify({ alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT, end: `${ISSUER}/logout`, logoutParam: "logout_uri" } })
    )!;
    const trusted = "https://agent.example.org/callback";
    const privKey = "private-agent-listener-secret-key-at-least-32-chars";
    const h = makeHttpsApp({
      signInMode: "gate",
      agents: "off",
      oauth: { redirects: [trusted], trustedRedirects: [trusted], privateHost: PRIVATE_HOST },
    });
    h.platform.signIn = { mode: "gate", at: "alb", alb: albCfg, ask, devLogin: null, encryptionKey: null };
    // Notice: NO edgeKey set — PrivateLink shares edgeKey(platform.secret) directly with the ALB in-process gate!
    h.platform.privateAgent = { host: PRIVATE_HOST, key: privKey };
    await h.seedUser("ada", { role: "admin", sub: "sub-ada" });

    const jwt = await signJwt(alb.privateKey, "sub-ada", "ada@example.com", "Ada");
    const verifier = "alb-privatelink-pkce-verifier-0123456789abcdef";
    const challenge = await webPort.sha256(verifier);

    // 1. Signed-in ALB browser silently authorizes trusted PrivateLink agent on /oauth/authorize -> 302 with code + privateHost iss
    const authUrl = new URL(`https://${APP_HOST}/oauth/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", "Agent.abc123");
    authUrl.searchParams.set("redirect_uri", trusted);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", "st-1");
    const authRes = await gated(
      h.platform,
      new Request(authUrl, { headers: { [ALB_HEADER]: jwt, "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" } }),
      h.callApp
    );
    expect(authRes.status).toBe(302);
    const loc = new URL(authRes.headers.get("location")!);
    expect(loc.searchParams.get("iss")).toBe(`https://${PRIVATE_HOST}`);
    const code = loc.searchParams.get("code")!;
    expect(code).toBeTruthy();

    // 2. PrivateLink (:8082) exchanges that code using the shared EC2-derived key (no GATE_EDGE_KEY) and calls /mcp
    const tokRes = await gated(
      h.platform,
      new Request(`http://${PRIVATE_HOST}/oauth/token`, {
        method: "POST",
        headers: { [PRIVATE]: privKey, [ALB_HEADER]: jwt, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: trusted,
          client_id: "Agent.abc123",
        }).toString(),
      }),
      h.callApp
    );
    expect(tokRes.status).toBe(200);
    const { access_token } = (await tokRes.json()) as { access_token: string };
    expect(access_token).toBeTruthy();

    // 3. PrivateLink (:8082) /mcp rejects ALB header alone (no Bearer token) -> 401
    const noBearer = await gated(
      h.platform,
      new Request(`http://${PRIVATE_HOST}/mcp`, {
        method: "POST",
        headers: { [PRIVATE]: privKey, [ALB_HEADER]: jwt, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      h.callApp
    );
    expect(noBearer.status).toBe(401);
    expect(noBearer.headers.get("www-authenticate")).toContain(PRIVATE_HOST);

    // 4. PrivateLink (:8082) /mcp accepts the exchanged Bearer token -> 200
    const mcpRes = await gated(
      h.platform,
      new Request(`http://${PRIVATE_HOST}/mcp`, {
        method: "POST",
        headers: { [PRIVATE]: privKey, authorization: `Bearer ${access_token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      h.callApp
    );
    expect(mcpRes.status).toBe(200);

    // 4b. PrivateLink /oauth/authorize behind ALB refuses duplicate encoded query keys (F3), unconfigured redirects (F4),
    //     and non-GET/POST methods (405), and supports POST deny (302 access_denied).
    const dupRes = await gated(
      h.platform,
      new Request(
        `https://${APP_HOST}/oauth/authorize?response_type=code&client_id=Agent.1&client%5Fid=Evil&redirect_uri=${encodeURIComponent(trusted)}&code_challenge=${challenge}&code_challenge_method=S256`,
        { headers: { [ALB_HEADER]: jwt } }
      ),
      h.callApp
    );
    expect(dupRes.status).toBe(400);
    const badRedirRes = await gated(
      h.platform,
      new Request(
        `https://${APP_HOST}/oauth/authorize?response_type=code&client_id=Agent.1&redirect_uri=${encodeURIComponent("http://localhost:9999/cb")}&code_challenge=${challenge}&code_challenge_method=S256`,
        { headers: { [ALB_HEADER]: jwt } }
      ),
      h.callApp
    );
    expect(badRedirRes.status).toBe(400);
    const putAuthRes = await gated(
      h.platform,
      new Request(authUrl, {
        method: "PUT",
        headers: { [ALB_HEADER]: jwt, "sec-fetch-site": "same-origin", origin: `https://${APP_HOST}` },
      }),
      h.callApp
    );
    expect(putAuthRes.status).toBe(405);
    const denyAuthUrl = new URL(authUrl);
    denyAuthUrl.searchParams.set("code_challenge", await webPort.sha256("alb-privatelink-deny-verifier-0123456789abcdef"));
    const denyRes = await gated(
      h.platform,
      new Request(denyAuthUrl, {
        method: "POST",
        headers: {
          [ALB_HEADER]: jwt,
          "sec-fetch-site": "same-origin",
          origin: `https://${APP_HOST}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "answer=deny",
      }),
      h.callApp
    );
    expect(denyRes.status).toBe(302);
    expect(new URL(denyRes.headers.get("location")!).searchParams.get("error")).toBe("access_denied");

    // 5. Sign-out via POST /auth/logout arriving over plain HTTP to celld (rewritten via overHttps as worker/index.ts does):
    //    Origin: https://<app> passes CSRF, all 4 ALB shards clear with Secure; SameSite=None, and IdP return URL is https://.
    const rawLogout = new Request(`http://${APP_HOST}/auth/logout`, {
      method: "POST",
      headers: { [ALB_HEADER]: jwt, "sec-fetch-site": "same-origin", origin: `https://${APP_HOST}` },
    });
    const outRes = await gated(h.platform, new Request(overHttps(rawLogout.url)!, rawLogout), h.callApp);
    expect(outRes.status).toBe(200);
    const cleared = outRes.headers.getSetCookie().filter((c) => c.startsWith(`${ALB_COOKIE_PREFIX}-`));
    expect(cleared).toHaveLength(4);
    for (const c of cleared) {
      expect(c).toContain("Max-Age=-1");
      expect(c).not.toContain("Max-Age=0");
      expect(c).toContain("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
      expect(c).toContain("Secure; SameSite=None");
    }
    const outHtml = await outRes.text();
    expect(outHtml).toContain(`${ISSUER}/logout`);
    expect(outHtml).toContain("logout_uri=");
    expect(outHtml).toContain(encodeURIComponent(`https://${APP_HOST}${SIGNED_OUT_AT}`));

    // 6. ALB target-group health probe arriving as http://10.80.1.5:8080/api/health (rewritten via overHttps) passes gate,
    // while unauthenticated public-Host /api/health directly to EC2 is refused with 401.
    const rawHealth = new Request("http://10.80.1.5:8080/api/health");
    const healthRes = await gated(h.platform, new Request(overHttps(rawHealth.url)!, rawHealth), async () => new Response("ok"));
    expect(healthRes.status).toBe(200);
    const pubHealth = new Request(`http://${APP_HOST}/api/health`);
    const pubHealthRes = await gated(h.platform, new Request(overHttps(pubHealth.url)!, pubHealth), async () => new Response("ok"));
    expect(pubHealthRes.status).toBe(401);
  });

  test("cross-site WebSockets, cross-site non-nav GETs without Origin, empty deploy.app, and /api/agent/events are refused", async () => {
    const alb = await makeKeyPair();
    const ask = (async () => new Response(alb.pem, { status: 200 })) as unknown as typeof fetch;
    const albCfg = parseAlbSetting(JSON.stringify({ alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT } }))!;
    const jwt = await signJwt(alb.privateKey, "sub-ada", "ada@example.com", "Ada");
    const trusted = "https://agent.example.org/callback";
    const challenge = await webPort.sha256("alb-cross-site-pkce-verifier-0123456789abcdef");

    const reached: string[] = [];
    const boundary = (req: Request, shell = APP_HOST) =>
      fromAlb(
        req,
        {
          alb: albCfg,
          shell,
          ask,
          privateHost: PRIVATE_HOST,
          redirects: [trusted],
          trustedRedirects: [trusted],
          edgeKey: () => "edge-key-for-cross-site-test-0123456789",
        },
        async (r) => {
          reached.push(`${r.method} ${new URL(r.url).pathname}`);
          return new Response("ok", { status: 200 });
        }
      );

    // 1. Cross-site WebSocket upgrade with valid x-amzn-oidc-data is refused (403) on every socket route before upstream runs.
    const socketRoutes = ["/api/agent/events", "/api/news", "/d/doc1/api/room", "/d/doc1/api/events", "/api/agent/bridge"];
    for (const path of socketRoutes) {
      const res = await boundary(
        new Request(`https://${APP_HOST}${path}`, {
          headers: {
            [ALB_HEADER]: jwt,
            upgrade: "websocket",
            origin: "https://evil.example.org",
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "websocket",
          },
        })
      );
      expect(res.status).toBe(403);
    }
    // Also refused when Origin is present and mismatched even without Sec-Fetch-Site, or when Origin is missing on a WebSocket upgrade.
    for (const headers of [
      { [ALB_HEADER]: jwt, upgrade: "websocket", origin: "https://evil.example.org" },
      { [ALB_HEADER]: jwt, upgrade: "websocket", origin: "null" },
      { [ALB_HEADER]: jwt, upgrade: "websocket" },
      { [ALB_HEADER]: jwt, origin: "https://evil.example.org" },
    ] as Record<string, string>[]) {
      const res = await boundary(new Request(`https://${APP_HOST}/api/agent/events`, { headers }));
      expect(res.status).toBe(403);
    }

    // 2. Cross-site requests WITHOUT an Origin header (Sec-Fetch-Site: cross-site / same-site, not a top-level document navigation):
    //    blocks SameSite=None subresource XS-Leaks (<img>, <script>, <iframe>, no-cors fetch) and hidden <img> to silent /oauth/authorize.
    const authPath = `/oauth/authorize?response_type=code&client_id=Agent.1&redirect_uri=${encodeURIComponent(trusted)}&code_challenge=${challenge}&code_challenge_method=S256`;
    for (const [path, headers] of [
      [
        "/d/doc1/files/secret.png",
        { [ALB_HEADER]: jwt, "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" },
      ],
      [
        "/d/doc1/files/app.js",
        { [ALB_HEADER]: jwt, "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "script" },
      ],
      ["/documents", { [ALB_HEADER]: jwt, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }],
      ["/api/agent", { [ALB_HEADER]: jwt, "sec-fetch-site": "same-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "empty" }],
      [authPath, { [ALB_HEADER]: jwt, "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" }],
    ] as const) {
      expect((await boundary(new Request(`https://${APP_HOST}${path}`, { headers }))).status).toBe(403);
    }
    expect(reached).toEqual([]);

    // 3. Legitimate same-origin WebSockets and top-level cross-site / same-site GET document navigations still pass.
    const sameOriginWs = await boundary(
      new Request(`https://${APP_HOST}/api/agent/events`, {
        headers: {
          [ALB_HEADER]: jwt,
          upgrade: "websocket",
          origin: `https://${APP_HOST}`,
          "sec-fetch-site": "same-origin",
          "sec-fetch-mode": "websocket",
        },
      })
    );
    expect(sameOriginWs.status).toBe(200);
    for (const site of ["cross-site", "same-site"] as const) {
      const nav = await boundary(
        new Request(`https://${APP_HOST}${authPath}`, {
          headers: { [ALB_HEADER]: jwt, "sec-fetch-site": site, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
        })
      );
      expect(nav.status).toBe(200);
    }

    // 4. Fail closed when deploy.app is unset under ALB SSO (never falls back to url.host).
    const h = makeHttpsApp({ signInMode: "gate", agents: "off" });
    h.platform.signIn = { mode: "gate", at: "alb", alb: albCfg, ask, devLogin: null, encryptionKey: null };
    h.platform.deploy.app = null;
    await h.seedUser("ada", { role: "admin", sub: "sub-ada" });
    let hit = false;
    const noAppRes = await gated(h.platform, new Request(`https://${APP_HOST}/documents`, { headers: { [ALB_HEADER]: jwt } }), async () => {
      hit = true;
      return new Response("ok");
    });
    expect(noAppRes.status).toBe(404);
    expect(hit).toBe(false);

    // 5. App-layer /api/agent/events route (every front) enforces Upgrade: websocket and same-origin Origin.
    h.platform.deploy.app = APP_HOST;
    const nonWs = await gated(
      h.platform,
      new Request(`https://${APP_HOST}/api/agent/events`, {
        headers: { [ALB_HEADER]: jwt, "sec-fetch-site": "same-origin", origin: `https://${APP_HOST}` },
      }),
      h.callApp
    );
    expect(nonWs.status).toBe(426);
    // Non-ALB gate (`at: "inside"`): cross-origin WebSocket to /api/agent/events is refused 403 by the route itself.
    const cf = makeHttpsApp({ signInMode: "gate", agents: "off" });
    await cf.seedUser("ada", { role: "admin", sub: "sub-ada" });
    const cfCaller = {
      kind: "person" as const,
      p: "sso",
      sub: "sub-ada",
      email: "ada@example.com",
      name: "Ada",
      i: Date.now(),
      e: Math.floor(Date.now() / 1000) + 3600,
    };
    const cfCrossWs = await cf.callApp(
      withCaller(
        new Request(`https://${APP_HOST}/api/agent/events`, {
          headers: { upgrade: "websocket", origin: "https://evil.example.org" },
        }),
        cfCaller
      )
    );
    expect(cfCrossWs.status).toBe(403);
    const cfNonWs = await cf.callApp(
      withCaller(
        new Request(`https://${APP_HOST}/api/agent/events`, {
          headers: { origin: `https://${APP_HOST}` },
        }),
        cfCaller
      )
    );
    expect(cfNonWs.status).toBe(426);
  });

  test("ALB --email-claim: reads email from signed claim after required prefix, fails closed on mismatch, unset unchanged", async () => {
    const alb = await makeKeyPair();
    const attacker = await makeKeyPair();
    const ask = (async () => new Response(alb.pem, { status: 200 })) as unknown as typeof fetch;
    const signClaims = async (key: CryptoKey, claims: Record<string, unknown>) => {
      const head = Buffer.from(
        JSON.stringify({ alg: "ES256", kid: KID, signer: SIGNER, iss: ISSUER, client: CLIENT, exp: Math.floor(Date.now() / 1000) + 3600 })
      ).toString("base64");
      const body = Buffer.from(JSON.stringify(claims)).toString("base64");
      const sig = new Uint8Array(
        await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${head}.${body}`))
      );
      return `${head}.${body}.${Buffer.from(sig).toString("base64")}`;
    };

    const withClaim = parseAlbSetting(
      JSON.stringify({ alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT, email: { claim: "username", prefix: "idp_" } } })
    )!;
    expect(withClaim.email).toEqual({ claim: "username", prefix: "idp_" });
    const parsedSignIn = signInOf({
      sso: JSON.stringify({ alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT, email: { claim: "username", prefix: "idp_" } } }),
      ssoSecret: "",
      oidc: "",
      oidcSecret: "",
      apps: { github: { clientId: "", secret: "" }, google: { clientId: "", secret: "" } },
      origins: { github: null, google: null },
    });
    expect(parsedSignIn).toEqual({ mode: "gate", at: "alb", alb: withClaim });

    // Invalid email claim configs fail parseAlbSetting closed.
    for (const badEmail of [
      "username:idp_",
      [],
      { claim: "", prefix: "idp_" },
      { claim: "1bad", prefix: "idp_" },
      { claim: "username", prefix: "" },
      { claim: "username", prefix: "bad@prefix" },
      { claim: "username", prefix: "bad:prefix" },
    ]) {
      expect(() => parseAlbSetting(JSON.stringify({ alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT, email: badEmail } }))).toThrow(
        'bad "email"'
      );
    }

    const callWith = async (cfg: typeof withClaim, jwt: string) => {
      let caller: Record<string, unknown> | null = null;
      const req = new Request(`https://${APP_HOST}/documents`, { headers: { [ALB_HEADER]: jwt } });
      const proof = await albOf(req, cfg, ask);
      const res = await fromAlb(req, { alb: cfg, shell: APP_HOST, ask }, async (uReq) => {
        caller = callerOf(uReq) as unknown as Record<string, unknown>;
        return new Response("ok", { status: 200 });
      });
      return { proof, res, caller };
    };

    // 1. Set and present: email read from signed claim after required prefix (lowercased), even with no email/email_verified.
    const present = await callWith(
      withClaim,
      await signClaims(alb.privateKey, { sub: "sub-1", username: "idp_Ada@Example.COM", name: "Ada" })
    );
    expect(present.proof).toMatchObject({ p: "sso", sub: "sub-1", email: "ada@example.com", name: "Ada" });
    expect(present.res.status).toBe(200);
    expect(present.caller).toMatchObject({ kind: "person", sub: "sub-1", email: "ada@example.com" });

    // 2. Set and missing: fails closed (null / 401), never falls back to c.email + email_verified.
    const missing = await callWith(
      withClaim,
      await signClaims(alb.privateKey, { sub: "sub-1", email: "ada@example.com", email_verified: "true" })
    );
    expect(missing.proof).toBeNull();
    expect(missing.res.status).toBe(401);
    expect(missing.caller).toBeNull();

    // 3. Wrong prefix (other prefix, missing prefix, wrong case): fails closed.
    for (const bad of ["other_ada@example.com", "ada@example.com", "IDP_ada@example.com"]) {
      const got = await callWith(withClaim, await signClaims(alb.privateKey, { sub: "sub-1", username: bad }));
      expect(got.proof).toBeNull();
      expect(got.res.status).toBe(401);
      expect(got.caller).toBeNull();
    }

    // 4. Not an email after prefix (or non-string claim): fails closed.
    for (const bad of ["idp_ada", "idp_", "idp_ada@localhost", "idp_a b@example.com", 42]) {
      const got = await callWith(withClaim, await signClaims(alb.privateKey, { sub: "sub-1", username: bad }));
      expect(got.proof).toBeNull();
      expect(got.res.status).toBe(401);
      expect(got.caller).toBeNull();
    }

    // 5. Unsigned / forged JWT carrying matching claim: rejected before claim read.
    const forged = await callWith(withClaim, await signClaims(attacker.privateKey, { sub: "sub-1", username: "idp_ada@example.com" }));
    expect(forged.proof).toBeNull();
    expect(forged.res.status).toBe(401);
    expect(forged.caller).toBeNull();

    // 6. Unset: today's behaviour unchanged (email + email_verified true/"true", unverified cleared to "", custom claim ignored).
    const withoutClaim = parseAlbSetting(JSON.stringify({ alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT } }))!;
    expect(Object.hasOwn(withoutClaim, "email")).toBe(false);
    const verifiedBool = await callWith(
      withoutClaim,
      await signClaims(alb.privateKey, { sub: "sub-2", email: "ada@example.com", email_verified: true, username: "idp_other@example.com" })
    );
    expect(verifiedBool.res.status).toBe(200);
    expect(verifiedBool.proof?.email).toBe("ada@example.com");
    const verifiedStr = await callWith(
      withoutClaim,
      await signClaims(alb.privateKey, { sub: "sub-2", email: "ada@example.com", email_verified: "true" })
    );
    expect(verifiedStr.res.status).toBe(200);
    expect(verifiedStr.proof?.email).toBe("ada@example.com");
    const unverified = await callWith(
      withoutClaim,
      await signClaims(alb.privateKey, { sub: "sub-2", email: "ada@example.com", username: "idp_ada@example.com" })
    );
    expect(unverified.res.status).toBe(200);
    expect(unverified.proof?.email).toBe("");
  });
});
