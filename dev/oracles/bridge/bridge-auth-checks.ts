// Deep behavioral checks for bridge/core/auth.ts wired into bridge-client-mcp-auth.oracle.test.ts.

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AuthServer,
  cachedToken,
  clearToken,
  DEFAULT_ERGA_DIR,
  defaultOrigin,
  discoverAuth,
  ergaFetch,
  ergaHome,
  exchangeOAuthCode,
  getAccessToken,
  grantLabelFor,
  isRemoteSession,
  LoginCancelledError,
  login,
  normalizeOrigin,
  oauthRefresh,
  oauthRemote,
  registerOAuthClient,
  saveToken,
  shortHostname,
  shouldOpenBrowser,
  startOAuthLoopback,
  stateDir,
} from "../../../bridge/core/auth.ts";
import { DEVICE_DONE } from "../../../gate/core.ts";
import { settleFast } from "./bridge-client-checks.ts";
import { withControlledTimers, withEnv, withTempDir } from "./helpers.ts";

const fastFetch = (url: string) => fetch(url, { signal: AbortSignal.timeout(300) });

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function safe<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; err: unknown; message: string }> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    return { ok: false, err, message: err instanceof Error ? err.message : String(err) };
  }
}

const b64url = (buf: Uint8Array) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function runBridgeAuthDeepChecks(): Promise<void> {
  // 1. Pure helpers: shortHostname, grantLabelFor, normalizeOrigin, isRemoteSession, shouldOpenBrowser, ergaHome, stateDir
  assert(shortHostname("  My_Host.example.com  ") === "My_Host", "shortHostname strips domain & trims");
  assert(shortHostname("a!@#b--") === "a-b", "shortHostname sanitizes symbols & trims dashes");
  assert(shortHostname("...".repeat(3)) === "local" && shortHostname("   ") === "local", "shortHostname falls back to local");
  assert(shortHostname("x".repeat(50)).length === 32, "shortHostname clips at 32");

  assert(grantLabelFor("cli", { grantName: "  Custom Name  " }) === "Custom Name", "grantLabelFor explicit trimmed");
  assert(grantLabelFor("cli", { grantName: "x".repeat(100) }).length === 80, "grantLabelFor explicit clips 80");
  assert(grantLabelFor("   ", { host: "box.local" }) === "Erga Bridge · box", "grantLabelFor blank clientName fallback");
  assert(grantLabelFor("Agent · already", { host: "box" }) === "Agent · already", "grantLabelFor already qualified kept");
  assert(grantLabelFor(`${"a".repeat(80)} · b`).length === 80, "grantLabelFor qualified clips 80");
  assert(grantLabelFor("a".repeat(80), { host: "box" }).length === 80, "grantLabelFor composed clips 80");

  assert(normalizeOrigin("https://erga.example.com/a/b?q=1") === "https://erga.example.com", "normalizeOrigin strips path/query");
  assert(isRemoteSession({ SSH_CONNECTION: "1 2 3 4" }, "darwin") === true, "SSH_CONNECTION remote");
  assert(isRemoteSession({ SSH_CLIENT: "1 2 3" }, "darwin") === true, "SSH_CLIENT remote");
  assert(isRemoteSession({}, "win32") === false, "win32 local");
  assert(isRemoteSession({ DISPLAY: ":0" }, "linux") === false, "linux DISPLAY local");
  assert(shouldOpenBrowser({ open: true, env: {}, platform: "darwin" }) === true, "shouldOpenBrowser local true");
  assert(shouldOpenBrowser({ open: true, env: { ERGA_REMOTE: "1" }, platform: "darwin" }) === false, "shouldOpenBrowser remote false");

  const origin = "https://erga.example.com";
  const meta: AuthServer = {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    resource: origin,
  };
  const externalMeta: AuthServer = {
    issuer: "https://team.example.org",
    authorization_endpoint: "https://team.example.org/authorize",
    token_endpoint: "https://team.example.org/token",
    registration_endpoint: "https://team.example.org/register",
    resource: origin,
  };

  await withTempDir("erga-auth-deep-", async (home) => {
    await withEnv({ ERGA_HOME: undefined }, async () => {
      assert(ergaHome() === DEFAULT_ERGA_DIR, "ergaHome defaults to DEFAULT_ERGA_DIR");
    });
    await withEnv({ ERGA_HOME: home, ERGA_TOKEN: undefined, ERGA_SERVER: undefined }, async () => {
      assert(ergaHome() === home && stateDir() === join(home, "state"), "ergaHome & stateDir");

      // 2. readAuth / defaultOrigin edge cases: missing file, invalid JSON, null JSON, array tokens, ERGA_SERVER, latest expiresAt sort
      assert(
        cachedToken(origin, "missing") === null && defaultOrigin() === "http://localhost:4400",
        "missing auth.json returns null & defaultOrigin"
      );
      await withEnv({ ERGA_SERVER: "  https://env.example.com/docs  " }, async () => {
        assert(defaultOrigin() === "https://env.example.com", "defaultOrigin uses trimmed ERGA_SERVER");
      });
      saveToken({ origin: "https://old.example.com", clientName: "c1", clientId: "id1", accessToken: "t1", expiresAt: 100 });
      saveToken({ origin: "https://new.example.com", clientName: "c2", clientId: "id2", accessToken: "t2", expiresAt: 500 });
      assert(defaultOrigin() === "https://new.example.com", "defaultOrigin picks highest expiresAt");

      const authFile = join(home, "state", "auth.json");
      writeFileSync(authFile, "not json");
      assert(defaultOrigin() === "http://localhost:4400", "corrupt JSON falls back cleanly");
      writeFileSync(authFile, "null");
      assert(defaultOrigin() === "http://localhost:4400", "null JSON falls back cleanly");
      writeFileSync(authFile, JSON.stringify({ tokens: [] }));
      assert(defaultOrigin() === "http://localhost:4400", "array tokens falls back cleanly");
      writeFileSync(authFile, JSON.stringify({ tokens: "bad" }));
      assert(defaultOrigin() === "http://localhost:4400", "non-object tokens falls back cleanly");

      // 3. discoverAuth: redirect:manual, issuer explicit vs fallback, incomplete 200, 300/399/400 status boundaries, 401 custom resource_metadata, failing AS / missing fields
      let sawManual = false;
      const dNoIssuer = await discoverAuth(origin, async (_url, init) => {
        if (init?.redirect === "manual") sawManual = true;
        return Response.json({
          authorization_endpoint: "https://auth.example.net/authorize",
          token_endpoint: "https://auth.example.net/token",
          registration_endpoint: "https://auth.example.net/register",
        });
      });
      assert(
        sawManual && dNoIssuer.issuer === "https://auth.example.net" && dNoIssuer.resource === origin,
        "discoverAuth redirect:manual & issuer fallback"
      );
      const dWithIssuer = await discoverAuth(origin, async () =>
        Response.json({
          issuer: "https://explicit.example.net",
          authorization_endpoint: "https://auth.example.net/authorize",
          token_endpoint: "https://auth.example.net/token",
          registration_endpoint: "https://auth.example.net/register",
        })
      );
      assert(dWithIssuer.issuer === "https://explicit.example.net", "discoverAuth keeps explicit issuer");

      const dIncomplete = await safe(() =>
        discoverAuth(origin, async () => Response.json({ authorization_endpoint: `${origin}/a`, token_endpoint: `${origin}/t` }))
      );
      const dNoAuthEp = await safe(() =>
        discoverAuth(origin, async () => Response.json({ token_endpoint: `${origin}/t`, registration_endpoint: `${origin}/r` }))
      );
      const dNoTokEp = await safe(() =>
        discoverAuth(origin, async () => Response.json({ authorization_endpoint: `${origin}/a`, registration_endpoint: `${origin}/r` }))
      );
      assert(
        !dIncomplete.ok && dIncomplete.message.includes("incomplete OAuth metadata") && !dNoAuthEp.ok && !dNoTokEp.ok,
        "discoverAuth incomplete 200 throws on any missing endpoint"
      );

      // 300 (boundary >= 300) without WWW-Authenticate falls back to /.well-known/oauth-protected-resource, strips trailing slash from AS & uses cleanAs as issuer fallback
      const fetchedUrls: string[] = [];
      const d300 = await discoverAuth(origin, async (url) => {
        fetchedUrls.push(url);
        if (url === `${origin}/.well-known/oauth-authorization-server`) return new Response("", { status: 300 });
        if (url === `${origin}/.well-known/oauth-protected-resource`) {
          return Response.json({ authorization_servers: ["https://as.example.net///"] });
        }
        if (url === "https://as.example.net/.well-known/oauth-authorization-server") {
          return Response.json({
            authorization_endpoint: "https://as.example.net/a",
            token_endpoint: "https://as.example.net/t",
            registration_endpoint: "https://as.example.net/r",
          });
        }
        return new Response("", { status: 404 });
      });
      assert(
        d300.issuer === "https://as.example.net" &&
          d300.resource === origin &&
          fetchedUrls.includes(`${origin}/.well-known/oauth-protected-resource`),
        "discoverAuth 300 fallback & AS trailing slash stripped"
      );
      // 400 (boundary < 400) does NOT follow PR fallback!
      let prCalledOn400 = false;
      const d400 = await safe(() =>
        discoverAuth(origin, async (url) => {
          if (url.includes("protected-resource")) prCalledOn400 = true;
          return new Response("", { status: 400 });
        })
      );
      assert(!d400.ok && !prCalledOn400, "discoverAuth 400 does not fetch protected-resource");

      // 401 with custom resource_metadata URL where AS returns explicit issuer vs 500 vs empty authorization_servers vs incomplete
      const d401ExplicitAs = await discoverAuth(origin, async (url) => {
        if (url === `${origin}/.well-known/oauth-authorization-server`) {
          return new Response("", {
            status: 401,
            headers: { "www-authenticate": 'Bearer resource_metadata="https://custom.example/pr"' },
          });
        }
        if (url === "https://custom.example/pr") return Response.json({ authorization_servers: ["https://good-as.example"] });
        return Response.json({
          issuer: "https://as-iss.example",
          authorization_endpoint: "https://good-as.example/a",
          token_endpoint: "https://good-as.example/t",
          registration_endpoint: "https://good-as.example/r",
        });
      });
      assert(d401ExplicitAs.issuer === "https://as-iss.example", "discoverAuth AS keeps explicit issuer");

      const d401BadAs = await safe(() =>
        discoverAuth(origin, async (url) => {
          if (url === `${origin}/.well-known/oauth-authorization-server`) {
            return new Response("", {
              status: 401,
              headers: { "www-authenticate": 'Bearer resource_metadata="https://custom.example/pr"' },
            });
          }
          if (url === "https://custom.example/pr") return Response.json({ authorization_servers: ["https://bad-as.example"] });
          return Response.json({ authorization_endpoint: "x", token_endpoint: "y" }); // missing registration_endpoint!
        })
      );
      const d401As500 = await safe(() =>
        discoverAuth(origin, async (url) => {
          if (url.includes("protected-resource")) return Response.json({ authorization_servers: ["https://err-as.example"] });
          if (url.startsWith("https://err-as.example")) return new Response("err", { status: 500 });
          return new Response("", { status: 401 });
        })
      );
      const d401EmptyAs = await safe(() =>
        discoverAuth(origin, async (url) =>
          url.includes("protected-resource") ? Response.json({ authorization_servers: [] }) : new Response("", { status: 401 })
        )
      );
      assert(
        !d401BadAs.ok && d401BadAs.message.includes("has no sign-in for apps") && !d401As500.ok && !d401EmptyAs.ok,
        "discoverAuth incomplete/500/empty AS fails closed"
      );

      const d401Pr404 = await safe(() =>
        discoverAuth(origin, async (url) =>
          url.includes("authorization-server") ? new Response("", { status: 401 }) : new Response("", { status: 404 })
        )
      );
      assert(!d401Pr404.ok && d401Pr404.message.includes("has no sign-in for apps"), "discoverAuth 404 PR fails closed");

      // 4. oauthRefresh: auto-discover endpoint, POST form fields, non-200 status, default expiresIn 3600, null refresh_token
      let refReq: { url: string; method?: string; ct: string | null; body: string } | null = null;
      const refAuto = await oauthRefresh(origin, "cid-1", "rt-1", {
        fetch: async (url, init) => {
          if (url.endsWith("/.well-known/oauth-authorization-server")) return Response.json(meta);
          refReq = { url, method: init?.method, ct: new Headers(init?.headers).get("content-type"), body: String(init?.body ?? "") };
          return Response.json({ access_token: "at-new" });
        },
      });
      const refParams = new URLSearchParams(refReq!.body);
      assert(
        refAuto.status === 200 &&
          refAuto.tokens?.accessToken === "at-new" &&
          refAuto.tokens.refreshToken === null &&
          refAuto.tokens.expiresIn === 3600 &&
          refReq!.url === meta.token_endpoint &&
          refReq!.method === "POST" &&
          refReq!.ct === "application/x-www-form-urlencoded" &&
          refParams.get("grant_type") === "refresh_token" &&
          refParams.get("refresh_token") === "rt-1" &&
          refParams.get("client_id") === "cid-1",
        "oauthRefresh auto-discovers, sends exact form params & defaults expiresIn/refreshToken"
      );
      const ref401 = await oauthRefresh(origin, "cid-1", "rt-1", {
        tokenEndpoint: meta.token_endpoint,
        fetch: async () => new Response("no", { status: 401 }),
      });
      assert(ref401.status === 401 && ref401.tokens === null, "oauthRefresh non-200 returns status & null tokens");
      const refExp = await oauthRefresh(origin, "cid-1", "rt-1", {
        tokenEndpoint: meta.token_endpoint,
        fetch: async () => Response.json({ access_token: "at-exp", expires_in: 120 }),
      });
      assert(refExp.tokens?.expiresIn === 120, "oauthRefresh preserves explicit expires_in");

      // refresh() keeps prior refreshToken when response omits it, enforces 60s floor, and computes expiresIn - 30 when > 90s
      saveToken({
        origin,
        clientName: "keep-ref",
        clientId: "cid-k",
        accessToken: "old",
        refreshToken: "orig-rt",
        expiresAt: Date.now() + 25_000, // inside 30s window -> triggers refresh
        tokenEndpoint: meta.token_endpoint,
      });
      const tBeforeRef = Date.now();
      const gotRef = await getAccessToken(origin, "keep-ref", {
        fetch: async () => Response.json({ access_token: "new-at", expires_in: 10 }),
      });
      const savedKeep = cachedToken(origin, "keep-ref");
      assert(
        gotRef === "new-at" &&
          savedKeep?.refreshToken === "orig-rt" &&
          savedKeep.expiresAt >= tBeforeRef + 59_000 &&
          savedKeep.expiresAt <= tBeforeRef + 70_000,
        "refresh keeps prior refreshToken & enforces 60s expiry floor"
      );
      // Unfloored expires_in: 1000 -> expiresAt ~ now + 970s (kills - 30 vs + 30)
      saveToken({ ...savedKeep!, expiresAt: Date.now() + 10_000 });
      const tBeforeRef2 = Date.now();
      await getAccessToken(origin, "keep-ref", {
        fetch: async () => Response.json({ access_token: "new-at-2", expires_in: 1000 }),
      });
      const savedKeep2 = cachedToken(origin, "keep-ref")!;
      assert(
        savedKeep2.expiresAt >= tBeforeRef2 + 960_000 && savedKeep2.expiresAt <= tBeforeRef2 + 980_000,
        "refresh computes (expiresIn - 30) * 1000"
      );

      // 5. registerOAuthClient & exchangeOAuthCode: exact payloads, error paths, save:false, expires floor 60s vs default 3600s
      let regBody: Record<string, unknown> | null = null;
      const cid = await registerOAuthClient(meta, "MyApp · host", "http://127.0.0.1:9999/callback", async (_u, init) => {
        regBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        assert(init?.method === "POST" && new Headers(init.headers).get("content-type") === "application/json", "reg POST JSON");
        return Response.json({ client_id: "cid-reg" });
      });
      assert(
        cid === "cid-reg" &&
          regBody!.client_name === "MyApp · host" &&
          (regBody!.redirect_uris as string[])[0] === "http://127.0.0.1:9999/callback" &&
          JSON.stringify(regBody!.grant_types) === JSON.stringify(["authorization_code", "refresh_token"]) &&
          JSON.stringify(regBody!.response_types) === JSON.stringify(["code"]) &&
          regBody!.token_endpoint_auth_method === "none",
        "registerOAuthClient payload & return"
      );
      const regFail = await safe(() =>
        registerOAuthClient(meta, "App", "http://127.0.0.1:1/cb", async () => new Response("denied", { status: 400 }))
      );
      assert(!regFail.ok && regFail.message.includes("Client registration failed (400): denied"), "registerOAuthClient 400 error");
      const regEmpty = await safe(() => registerOAuthClient(meta, "App", "http://127.0.0.1:1/cb", async () => Response.json({})));
      assert(!regEmpty.ok && regEmpty.message.includes("returned no client_id"), "registerOAuthClient missing client_id");

      let exReqMeta: { method?: string; ct: string | null; body: string } | null = null;
      const beforeEx = Date.now();
      const exNoSave = await exchangeOAuthCode(
        origin,
        "nosave-cli",
        meta,
        { clientId: "cid-reg", redirectUri: "http://127.0.0.1:1/cb", code: "c1", verifier: "v1", grantName: "G1" },
        {
          save: false,
          fetch: async (_u, init) => {
            exReqMeta = { method: init?.method, ct: new Headers(init?.headers).get("content-type"), body: String(init?.body ?? "") };
            return Response.json({ access_token: "at-1", expires_in: 10 }); // < 90s -> floored to 60s!
          },
        }
      );
      const exP = new URLSearchParams(exReqMeta!.body);
      assert(
        exReqMeta!.method === "POST" &&
          exReqMeta!.ct === "application/x-www-form-urlencoded" &&
          exP.get("grant_type") === "authorization_code" &&
          exP.get("code") === "c1" &&
          exP.get("code_verifier") === "v1" &&
          exNoSave.grantName === "G1" &&
          exNoSave.expiresAt >= beforeEx + 59_000 &&
          exNoSave.expiresAt < beforeEx + 120_000 &&
          cachedToken(origin, "nosave-cli") === null,
        "exchangeOAuthCode params, POST form header, 60s floor, grantName & save:false"
      );
      // exchangeOAuthCode without grantName & default expires_in (3600 -> 3570s) and explicit unfloored expires_in (1000 -> 970s)
      const exDef = await exchangeOAuthCode(
        origin,
        "nosave-def",
        meta,
        { clientId: "cid-reg", redirectUri: "http://127.0.0.1:1/cb", code: "c2", verifier: "v2" },
        { save: false, fetch: async () => Response.json({ access_token: "at-def" }) }
      );
      const ex1000 = await exchangeOAuthCode(
        origin,
        "nosave-1000",
        meta,
        { clientId: "cid-reg", redirectUri: "http://127.0.0.1:1/cb", code: "c3", verifier: "v3" },
        { save: false, fetch: async () => Response.json({ access_token: "at-1000", expires_in: 1000 }) }
      );
      assert(
        !("grantName" in exDef) &&
          exDef.expiresAt > beforeEx + 3_500_000 &&
          ex1000.expiresAt >= beforeEx + 960_000 &&
          ex1000.expiresAt <= beforeEx + 980_000,
        "exchangeOAuthCode omits absent grantName & computes (expires_in - 30) * 1000"
      );
      const exFail = await safe(() =>
        exchangeOAuthCode(
          origin,
          "nosave-cli",
          meta,
          { clientId: "cid", redirectUri: "http://127.0.0.1:1/cb", code: "c", verifier: "v" },
          { fetch: async () => new Response("bad code", { status: 400 }) }
        )
      );
      assert(!exFail.ok && exFail.message.includes("Token exchange failed (400): bad code"), "exchangeOAuthCode 400 error");
      const exNoTok = await safe(() =>
        exchangeOAuthCode(
          origin,
          "nosave-cli",
          meta,
          { clientId: "cid", redirectUri: "http://127.0.0.1:1/cb", code: "c", verifier: "v" },
          { fetch: async () => Response.json({}) }
        )
      );
      assert(!exNoTok.ok && exNoTok.message.includes("no access_token"), "exchangeOAuthCode missing access_token");

      // 6. startOAuthLoopback: full PKCE verification, own-origin expires vs external AS omits expires, 404/400/denied/exchange-error/close/abort/timeout
      let seenVerifier = "";
      const loopbackFetch = async (url: string, init?: RequestInit) => {
        if (url === meta.registration_endpoint || url === externalMeta.registration_endpoint) return Response.json({ client_id: "cid-lb" });
        if (url === meta.token_endpoint || url === externalMeta.token_endpoint) {
          seenVerifier = new URLSearchParams(String(init?.body ?? "")).get("code_verifier") ?? "";
          return Response.json({ access_token: "lb-at", refresh_token: "lb-rt", expires_in: 600 });
        }
        return new Response("nope", { status: 404 });
      };

      const sigBefore = process.listenerCount("SIGINT");
      const lbStartBefore = Date.now();
      const lb = await startOAuthLoopback(origin, "lb-cli", meta, {
        fetch: loopbackFetch,
        host: "mybox",
        timeoutMs: 250,
        handleSignals: true,
      });
      const authU = new URL(lb.authUrl);
      assert(
        authU.origin === origin &&
          authU.searchParams.get("response_type") === "code" &&
          authU.searchParams.get("code_challenge_method") === "S256" &&
          authU.searchParams.get("resource") === origin &&
          authU.searchParams.get("expires") != null &&
          lb.expiresAt >= lbStartBefore + 200 &&
          lb.expiresAt <= lbStartBefore + 1000 &&
          lb.grantName === "lb-cli · mybox" &&
          process.listenerCount("SIGINT") === sigBefore + 1,
        "loopback authUrl params + own-origin expires + expiresAt + SIGINT registered"
      );
      const cbBase = new URL(lb.redirectUri);
      const stateVal = authU.searchParams.get("state")!;
      const challengeVal = authU.searchParams.get("code_challenge")!;

      // Security checks on callback endpoint: wrong path -> 404 + headers, wrong state -> 400, missing code -> 400
      const r404 = await fastFetch(`${cbBase.origin}/wrong`);
      assert(
        r404.status === 404 &&
          r404.headers.get("content-type") === "text/plain; charset=utf-8" &&
          r404.headers.get("cache-control") === "no-store" &&
          (await r404.text()) === "Not found",
        "loopback wrong path 404 + exact text headers"
      );
      const rBadState = await fastFetch(`${lb.redirectUri}?state=wrong&code=abc`);
      assert(rBadState.status === 400 && (await rBadState.text()) === "Invalid state", "loopback invalid state 400");
      const rNoCode = await fastFetch(`${lb.redirectUri}?state=${encodeURIComponent(stateVal)}`);
      assert(rNoCode.status === 400 && (await rNoCode.text()) === "Missing code", "loopback missing code 400");

      // Valid callback completes PKCE exchange & SHA256(verifier) === code_challenge + removes SIGINT listener!
      const rOk = await fastFetch(`${lb.redirectUri}?state=${encodeURIComponent(stateVal)}&code=good-code`);
      const okHtml = await rOk.text();
      assert(
        rOk.status === 200 &&
          rOk.headers.get("content-type") === "text/html; charset=utf-8" &&
          rOk.headers.get("cache-control") === "no-store" &&
          okHtml.includes("Connected") &&
          okHtml.includes("lb-cli · mybox"),
        "loopback Connected HTML & headers"
      );
      const lbTok = await lb.wait();
      // Calling close() after completion is a clean no-op
      lb.close();
      assert(
        lbTok.accessToken === "lb-at" &&
          b64url(createHash("sha256").update(seenVerifier).digest()) === challengeVal &&
          cachedToken(origin, "lb-cli")?.accessToken === "lb-at" &&
          process.listenerCount("SIGINT") === sigBefore,
        "loopback PKCE S256 verifier matches challenge, saves token & cleans up SIGINT"
      );

      // Concurrent 2nd callback while token exchange is in flight hits `handling` guard -> "Already handled" and only 1 exchange!
      const releases: (() => void)[] = [];
      let exCalls = 0;
      let notifyStarted!: () => void;
      const exStarted = new Promise<void>((r) => (notifyStarted = r));
      const lbConc = await startOAuthLoopback(origin, "lb-conc", meta, {
        save: false,
        timeoutMs: 250,
        fetch: async (url) => {
          if (url === meta.registration_endpoint) return Response.json({ client_id: "cid-c" });
          exCalls++;
          if (exCalls === 1) {
            notifyStarted();
            await new Promise<void>((res) => releases.push(res));
          }
          return Response.json({ access_token: "conc-at", expires_in: 600 });
        },
      });
      const stC = new URL(lbConc.authUrl).searchParams.get("state")!;
      const pFirst = fastFetch(`${lbConc.redirectUri}?state=${encodeURIComponent(stC)}&code=c1`);
      await exStarted;
      const rDup = await fastFetch(`${lbConc.redirectUri}?state=${encodeURIComponent(stC)}&code=c2`);
      const dupHtml = await rDup.text();
      for (const fn of releases) fn();
      await pFirst;
      const tC = await lbConc.wait();
      assert(
        dupHtml.includes("Already handled") && tC.accessToken === "conc-at" && exCalls === 1,
        "concurrent callback guarded by handling"
      );

      // External AS omits expires param; error=access_denied escapes all 5 HTML chars & rejects wait()
      const lbExt = await startOAuthLoopback(origin, "lb-ext", externalMeta, {
        fetch: loopbackFetch,
        grantName: `<b title="q" data-a='s'>&</b>`,
        timeoutMs: 250,
      });
      const extU = new URL(lbExt.authUrl);
      assert(extU.searchParams.get("expires") === null, "external AS omits expires param");
      const rDen = await fastFetch(`${lbExt.redirectUri}?state=${encodeURIComponent(extU.searchParams.get("state")!)}&error=access_denied`);
      const denHtml = await rDen.text();
      assert(
        denHtml.includes("Denied") && denHtml.includes("&lt;b title=&quot;q&quot; data-a=&#39;s&#39;&gt;&amp;&lt;/b&gt;"),
        "loopback Denied escapes all 5 HTML special chars"
      );
      const denWait = await settleFast(lbExt.wait(), "loopback denied wait");
      assert("error" in denWait && String(denWait.error).includes("Denied on the page"), "loopback denied rejects wait");

      // Token exchange failure (non-Error string throw) renders Sign-in failed HTML & rejects wait()
      const lbFail = await startOAuthLoopback(origin, "lb-fail", meta, {
        timeoutMs: 250,
        fetch: async (u) => {
          if (u === meta.registration_endpoint) return Response.json({ client_id: "c" });
          throw "non-err-boom";
        },
      });
      const failSt = new URL(lbFail.authUrl).searchParams.get("state")!;
      const rFail = await fastFetch(`${lbFail.redirectUri}?state=${encodeURIComponent(failSt)}&code=c1`);
      assert((await rFail.text()).includes("Sign-in failed"), "loopback exchange failure renders Sign-in failed HTML");
      const failW = await settleFast(lbFail.wait(), "loopback fail wait");
      assert("error" in failW && String(failW.error).includes("non-err-boom"), "loopback non-Error rejection converted to Error");

      // close() (verifies LoginCancelledError exact message & name, settleFast kills finishErr done-guard timeout!), AbortSignal (pre-aborted Error, mid-wait non-Error), reg fail, controlled timeout
      const lbClose = await startOAuthLoopback(origin, "lb-close", meta, { fetch: loopbackFetch, save: false, timeoutMs: 250 });
      lbClose.close();
      lbClose.close();
      const closeW = await settleFast(lbClose.wait(), "loopback close wait");
      assert(
        "error" in closeW &&
          closeW.error instanceof LoginCancelledError &&
          closeW.error.name === "LoginCancelledError" &&
          closeW.error.message === "Sign-in cancelled. Close the browser tab.",
        "loopback close rejects LoginCancelledError with exact name/message"
      );

      const ac = new AbortController();
      ac.abort(new Error("custom-abort"));
      const lbAb = await startOAuthLoopback(origin, "lb-ab", meta, {
        fetch: loopbackFetch,
        signal: ac.signal,
        save: false,
        timeoutMs: 250,
      });
      const abW = await settleFast(lbAb.wait(), "loopback pre-abort wait");
      assert("error" in abW && String(abW.error).includes("custom-abort"), "pre-aborted signal rejects with reason");

      const ac2 = new AbortController();
      const lbAb2 = await startOAuthLoopback(origin, "lb-ab2", meta, {
        fetch: loopbackFetch,
        signal: ac2.signal,
        save: false,
        timeoutMs: 250,
      });
      ac2.abort("plain-abort-reason");
      const abW2 = await settleFast(lbAb2.wait(), "loopback mid-abort wait");
      assert("error" in abW2 && abW2.error instanceof LoginCancelledError, "mid-wait non-Error abort rejects with LoginCancelledError");

      const lbRegFail = await safe(() =>
        startOAuthLoopback(origin, "lb-rf", meta, { fetch: async () => new Response("no", { status: 500 }), timeoutMs: 250 })
      );
      assert(!lbRegFail.ok && lbRegFail.message.includes("Client registration failed"), "loopback reg fail cleans up and throws");

      await withControlledTimers(async (timers) => {
        const lbTo = await startOAuthLoopback(origin, "lb-to", meta, { fetch: loopbackFetch, timeoutMs: 5000, save: false });
        assert(timers.delays().includes(5000), "loopback schedules timeoutMs");
        timers.fireAll();
        const toW = await settleFast(lbTo.wait(), "loopback timeout wait");
        assert("error" in toW && String(toW.error).includes("Sign-in timed out."), "loopback timeout rejects wait");
      });

      // 7. oauthRemote (params, pre-aborted & mid-aborted signal, handleSignals true vs false) & login (remote explicit, remote via env, local open:true, local open:false, handleSignals)
      let shownRemoteUrl = "";
      seenVerifier = "";
      let sigDuringRemote = -1;
      const remTok = await oauthRemote(origin, "rem-cli", meta, {
        fetch: loopbackFetch,
        save: false,
        handleSignals: true,
        show: (u) => {
          shownRemoteUrl = u;
        },
        readCode: async () => {
          sigDuringRemote = process.listenerCount("SIGINT");
          return "  remote-code-1  ";
        },
      });
      const remU = new URL(shownRemoteUrl);
      assert(
        remTok.accessToken === "lb-at" &&
          sigDuringRemote === sigBefore + 1 &&
          remU.searchParams.get("response_type") === "code" &&
          remU.searchParams.get("code_challenge_method") === "S256" &&
          remU.searchParams.get("redirect_uri") === `${origin}${DEVICE_DONE}` &&
          b64url(createHash("sha256").update(seenVerifier).digest()) === remU.searchParams.get("code_challenge") &&
          process.listenerCount("SIGINT") === sigBefore,
        "oauthRemote uses DEVICE_DONE, S256, code response_type, registers & cleans SIGINT"
      );
      // Mid-flight abort on oauthRemote propagates abort to readCode's signal
      const remMidAc = new AbortController();
      let sawMidAborted = false;
      const remMidRes = await safe(() =>
        oauthRemote(origin, "rem-cli", meta, {
          fetch: loopbackFetch,
          signal: remMidAc.signal,
          handleSignals: false,
          show: () => {},
          readCode: async (sig) => {
            assert(process.listenerCount("SIGINT") === sigBefore, "oauthRemote handleSignals:false skips SIGINT");
            remMidAc.abort(new Error("mid-rem"));
            sawMidAborted = sig.aborted;
            throw sig.reason;
          },
        })
      );
      assert(!remMidRes.ok && sawMidAborted, "oauthRemote propagates mid-flight abort signal");

      const remAb = new AbortController();
      remAb.abort(new Error("rem-aborted"));
      let sawRemSignalAborted = false;
      const remAbRes = await safe(() =>
        oauthRemote(origin, "rem-cli", meta, {
          fetch: loopbackFetch,
          signal: remAb.signal,
          show: () => {},
          readCode: async (sig) => {
            sawRemSignalAborted = sig.aborted;
            throw sig.reason;
          },
        })
      );
      assert(!remAbRes.ok && sawRemSignalAborted, "oauthRemote forwards pre-aborted signal to readCode");
      const remEmpty = await safe(() =>
        oauthRemote(origin, "rem-cli", meta, { fetch: loopbackFetch, show: () => {}, readCode: async () => "   " })
      );
      assert(!remEmpty.ok && remEmpty.message === "No authorization code entered.", "oauthRemote blank code rejects");

      // login() remote explicit (default handleSignals:true vs explicit false), remote via ERGA_REMOTE env, local open:true, and local open:false
      const fullFetch = async (url: string, init?: RequestInit) => {
        if (url === `${origin}/.well-known/oauth-authorization-server`) return Response.json(meta);
        return loopbackFetch(url, init);
      };
      const remLogs: string[] = [];
      let loginRemSig = -1;
      const loginRem = await login(origin, "login-rem", {
        remote: true,
        timeoutMs: 250,
        fetch: fullFetch,
        log: (l) => remLogs.push(l),
        openBrowser: async () => {
          throw new Error("remote login must not open browser");
        },
        readCode: async () => {
          loginRemSig = process.listenerCount("SIGINT");
          return "code-r";
        },
      });
      assert(
        loginRem.accessToken === "lb-at" &&
          loginRemSig === sigBefore + 1 &&
          process.listenerCount("SIGINT") === sigBefore &&
          remLogs[0]!.includes("paste the one-time code"),
        "login remote mode defaults handleSignals:true & cleans up"
      );

      let loginRemFalseSig = -1;
      const loginRemEnv = await login(origin, "login-rem-env", {
        env: { ERGA_REMOTE: "1" },
        platform: "darwin",
        handleSignals: false,
        timeoutMs: 250,
        fetch: fullFetch,
        log: () => {},
        openBrowser: async () => {
          throw new Error("env remote login must not open browser");
        },
        readCode: async () => {
          loginRemFalseSig = process.listenerCount("SIGINT");
          return "code-r2";
        },
      });
      assert(loginRemEnv.accessToken === "lb-at" && loginRemFalseSig === sigBefore, "login remote env & handleSignals:false");

      const locLogs: string[] = [];
      let openedUrl = "";
      let loginLocSig = -1;
      const loginLoc = await login(origin, "login-loc", {
        open: true,
        timeoutMs: 250,
        env: {},
        platform: "darwin",
        fetch: fullFetch,
        log: (l) => locLogs.push(l),
        readCode: async () => {
          throw new Error("local login must not readCode");
        },
        openBrowser: async (u) => {
          loginLocSig = process.listenerCount("SIGINT");
          openedUrl = u;
          const pu = new URL(u);
          await fastFetch(`${pu.searchParams.get("redirect_uri")}?state=${encodeURIComponent(pu.searchParams.get("state")!)}&code=loc-c`);
        },
      });
      assert(
        loginLoc.accessToken === "lb-at" &&
          loginLocSig === sigBefore + 1 &&
          process.listenerCount("SIGINT") === sigBefore &&
          openedUrl.startsWith(meta.authorization_endpoint) &&
          locLogs[0]!.startsWith("Opening browser"),
        "login local mode opens browser, defaults handleSignals:true & completes loopback"
      );

      // login local with open:false & handleSignals:false skips openBrowser & SIGINT
      const noOpenLogs: string[] = [];
      let noOpenBrowserCalled = false;
      let noOpenSig = -1;
      const loginNoOpen = await login(origin, "login-no-open", {
        open: false,
        handleSignals: false,
        timeoutMs: 250,
        env: {},
        platform: "darwin",
        fetch: fullFetch,
        readCode: async () => {
          throw new Error("local open:false must not readCode");
        },
        openBrowser: async () => {
          noOpenBrowserCalled = true;
        },
        log: (l) => {
          noOpenSig = process.listenerCount("SIGINT");
          noOpenLogs.push(l);
          const m = /\n\s+(https:\/\/\S+)/.exec(l);
          if (m) {
            const pu = new URL(m[1]!);
            void fastFetch(
              `${pu.searchParams.get("redirect_uri")}?state=${encodeURIComponent(pu.searchParams.get("state")!)}&code=no-open-c`
            );
          }
        },
      });
      assert(
        loginNoOpen.accessToken === "lb-at" &&
          !noOpenBrowserCalled &&
          noOpenSig === sigBefore &&
          noOpenLogs[0]!.startsWith("Open this URL to sign in"),
        "login local open:false skips browser & handleSignals:false skips SIGINT"
      );

      // 8. getAccessToken (exact 30s expiry boundary, interactive:true triggers login, expired without refreshToken skips fetch) & ergaFetch (interactive:true on persistent 401 triggers login)
      clearToken(origin, "no-ref");
      saveToken({ origin, clientName: "no-ref", clientId: "c", accessToken: "old", expiresAt: Date.now() - 1000 });
      let noRefFetchCalled = false;
      assert(
        (await getAccessToken(origin, "no-ref", {
          interactive: false,
          fetch: async () => {
            noRefFetchCalled = true;
            return new Response("", { status: 500 });
          },
        })) === null && !noRefFetchCalled,
        "expired without refreshToken returns null without fetch"
      );
      const interGet = await safe(() =>
        getAccessToken(origin, "no-ref", {
          interactive: true,
          fetch: async () => new Response("no-as", { status: 503 }),
        })
      );
      assert(!interGet.ok && interGet.message.includes("has no sign-in for apps"), "getAccessToken interactive:true invokes login");

      let freshFetched = false;
      saveToken({ origin, clientName: "fresh", clientId: "c", accessToken: "fresh-at", expiresAt: Date.now() + 31_000 });
      assert(
        (await getAccessToken(origin, "fresh", {
          interactive: false,
          fetch: async () => {
            freshFetched = true;
            return new Response("", { status: 500 });
          },
        })) === "fresh-at" && !freshFetched,
        "fresh cached token (>30s left) returned directly without fetch"
      );

      const unauthFetch = await safe(() => ergaFetch(origin, "nobody", "/api/x", {}, { interactive: false }));
      assert(!unauthFetch.ok && unauthFetch.message.includes("Not signed in to"), "ergaFetch throws when not signed in");

      // ergaFetch interactive:true invokes login on persistent 401
      saveToken({ origin, clientName: "inter-401", clientId: "c", accessToken: "stale-at", expiresAt: Date.now() + 600_000 });
      const inter401 = await safe(() =>
        ergaFetch(
          origin,
          "inter-401",
          "/api/x",
          {},
          {
            interactive: true,
            fetch: async (u) => (u.includes("well-known") ? new Response("no-as", { status: 503 }) : new Response("no", { status: 401 })),
          }
        )
      );
      assert(!inter401.ok && inter401.message.includes("has no sign-in for apps"), "ergaFetch interactive:true invokes login on 401");

      const seenUAs: (string | null)[] = [];
      await ergaFetch(
        origin,
        "fresh",
        "/api/x",
        {},
        {
          fetch: async (_u, init) => {
            seenUAs.push(new Headers(init?.headers).get("user-agent"));
            return new Response("ok", { status: 200 });
          },
        }
      );
      await ergaFetch(
        origin,
        "fresh",
        "/api/x",
        { headers: { "User-Agent": "custom-ua" } },
        {
          fetch: async (_u, init) => {
            seenUAs.push(new Headers(init?.headers).get("user-agent"));
            return new Response("ok", { status: 200 });
          },
        }
      );
      assert(seenUAs[0] === "erga-bridge" && seenUAs[1] === "custom-ua", "ergaFetch sets default User-Agent & preserves custom");

      // With ERGA_TOKEN set, 401 does NOT clear cached token or refresh
      await withEnv({ ERGA_TOKEN: "env-tok-1" }, async () => {
        assert((await getAccessToken(origin, "fresh")) === "env-tok-1", "ERGA_TOKEN overrides getAccessToken");
        const r401 = await ergaFetch(origin, "fresh", "/api/x", {}, { fetch: async () => new Response("no", { status: 401 }) });
        assert(
          r401.status === 401 && cachedToken(origin, "fresh")?.accessToken === "fresh-at",
          "ERGA_TOKEN 401 does not clear cachedToken"
        );
      });
    });
  });
}
