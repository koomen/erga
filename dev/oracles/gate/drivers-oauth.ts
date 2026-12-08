// Schemas and dual-target drivers for Oracles 4-5 (OAuth Grants & Wire/Crypto Helpers).

import { Schema } from "effect";
import { accessCaller } from "../../../gate/access.ts";
import {
  type Config,
  clientLabel,
  edge,
  formOf,
  front,
  GATE_COOKIES,
  gate,
  open,
  parseForm,
  pass as gatePass,
  seal,
  typed,
} from "../../../gate/core.ts";
import { oidcExchange } from "../../../gate/oidc.ts";
import { webPort } from "../../../gate/port.ts";
import type { OracleTarget } from "../index.ts";
import { ALICE, ALICE_ACCESS, BASE_NOW_S, buildConfig, cookieNameOf, schemeOf } from "./drivers-auth.ts";
import { BASE_NOW_MS, canonicalCaller, denyKeyOf, type GateEngine, makeReq, parseSetCookie, parseUrlParts, TEST_KEY } from "./harness.ts";
import { toyOpen, toySeal } from "./toy.ts";

const VERIFIER = "a".repeat(50);

// ---- Oracle 4: OAuth Authorization Server & Grants ----

export const OAuthHistorySchema = Schema.Struct({
  https: Schema.Boolean,
  agents: Schema.Literals(["off", "bridge", "oauth"]),
  idpMode: Schema.Literals(["single", "access"]),
  withCustomRedirect: Schema.Boolean,
  scenario: Schema.Literals([
    "metaResource",
    "metaResourceMcp",
    "metaServer",
    "metaBadMethod",
    "registerOk",
    "registerOptions",
    "registerGet",
    "registerNoBody",
    "registerBadJson",
    "registerBadUri",
    "registerHashUri",
    "registerBadAuth",
    "authzAndExchange",
    "authzDeny",
    "authzBadParams",
    "authzAgentBlocked",
    "authzBadMethod",
    "authzUnauthPage",
    "authzUnauthApi",
    "tokenWrongVerifier",
    "tokenWrongClient",
    "tokenWrongRedirect",
    "tokenExpiredCode",
    "tokenRefreshOk",
    "tokenRefreshDenied",
    "tokenUnsupportedGrant",
    "tokenOptions",
    "tokenNoBody",
    "pastedTokenOk",
    "pastedTokenExpiredEnd",
    "pastedTokenCsrf",
    "pastedTokenAgent",
    "pastedTokenBadGrant",
    "deviceAndBridge",
  ]),
  redirectKind: Schema.Literals(["localhost", "ipv4", "ipv6", "claude", "deviceDone", "custom"]),
  clientName: Schema.Literals(["Claude Code (erga)", "My App!!!", ""]),
});

export type OAuthHistory = Schema.Schema.Type<typeof OAuthHistorySchema>;

function redirectUriFor(kind: OAuthHistory["redirectKind"], cfg: Config): string {
  const map: Record<OAuthHistory["redirectKind"], string> = {
    localhost: "http://localhost:8765/cb",
    ipv4: "http://127.0.0.1:9000/callback",
    ipv6: "http://[::1]:4321/cb",
    claude: "https://claude.ai/api/mcp/auth_callback",
    deviceDone: `${schemeOf(cfg)}${cfg.shell}/oauth/device/done`,
    custom: "https://partner.example.com/cb",
  };
  return map[kind];
}

export function driveOAuth(engine: GateEngine): OracleTarget<OAuthHistory> {
  return {
    name: engine.name,
    kind: engine.kind,
    async drive(plan, observe) {
      const cfg = buildConfig({ ...plan, open: false, topology: "cross" });
      const denied = new Set<string>();
      const ergaOauth = cfg.agents === "oauth" && cfg.idp !== "access";
      const shellC = await engine.signInCookies(BASE_NOW_MS, cfg, ALICE);
      const shellCookies = { [cookieNameOf(cfg, "erga")]: [parseSetCookie(shellC[0]!).value] };
      const personCaller = { kind: "person" as const, ...ALICE, i: BASE_NOW_MS, e: BASE_NOW_S + 3600 };
      const redir = redirectUriFor(plan.redirectKind, cfg);
      const redirAllowed = plan.redirectKind !== "custom" || plan.withCustomRedirect;
      const challenge = await engine.sha256(VERIFIER);

      if (
        plan.scenario === "metaResource" ||
        plan.scenario === "metaResourceMcp" ||
        plan.scenario === "metaServer" ||
        plan.scenario === "metaBadMethod"
      ) {
        const path =
          plan.scenario === "metaResource"
            ? "/.well-known/oauth-protected-resource"
            : plan.scenario === "metaResourceMcp"
              ? "/.well-known/oauth-protected-resource/mcp"
              : "/.well-known/oauth-authorization-server";
        const r = await engine.gate(
          makeReq({ host: cfg.shell, path, method: plan.scenario === "metaBadMethod" ? "POST" : "GET", id: "meta-1" }),
          cfg,
          denied
        );
        observe("meta", {
          do: r.do,
          status: r.do === "respond" ? r.status : null,
          cache: r.do === "respond" ? (r.headers["cache-control"] ?? null) : null,
          hasJson:
            r.do === "respond" && r.status === 200
              ? (() => {
                  try {
                    return typeof JSON.parse(r.body) === "object";
                  } catch {
                    return false;
                  }
                })()
              : false,
        });
        if (ergaOauth && r.do === "respond") {
          if (r.status === 405) observe("reach", "meta-405");
          else observe("reach", plan.scenario === "metaServer" ? "meta-server" : "meta-resource");
        }
        return;
      }

      if (plan.scenario.startsWith("register")) {
        const method = plan.scenario === "registerOptions" ? "OPTIONS" : plan.scenario === "registerGet" ? "GET" : "POST";
        const bodyObj =
          plan.scenario === "registerBadUri"
            ? { redirect_uris: ["https://evil.example.net/cb"] }
            : plan.scenario === "registerHashUri"
              ? { redirect_uris: ["http://localhost:8080/cb#frag"] }
              : plan.scenario === "registerBadAuth"
                ? { redirect_uris: [redir], token_endpoint_auth_method: "client_secret_basic" }
                : { redirect_uris: [redir], ...(plan.clientName ? { client_name: plan.clientName } : {}) };
        const headers: Record<string, string | undefined> =
          plan.scenario === "registerNoBody"
            ? {}
            : { "x-erga-form": plan.scenario === "registerBadJson" ? "{not-json" : JSON.stringify(bodyObj) };
        const r = await engine.gate(makeReq({ host: cfg.shell, path: "/oauth/register", method, headers, id: "reg-1" }), cfg, denied);
        const parsed = r.do === "respond" && r.body.startsWith("{") ? JSON.parse(r.body) : null;
        observe("register", {
          do: r.do,
          status: r.do === "respond" ? r.status : null,
          error: parsed?.error ?? null,
          hasClientId: typeof parsed?.client_id === "string" && parsed.client_id.includes("."),
        });
        if (ergaOauth) {
          if (r.do === "body") observe("reach", "register-needs-body");
          else if (r.do === "respond" && r.status === 201) observe("reach", "register-ok");
          else if (r.do === "respond" && r.status === 204) observe("reach", "register-options");
          else if (r.do === "respond" && parsed?.error === "invalid_redirect_uri") observe("reach", "register-bad-uri");
          else if (r.do === "respond" && parsed?.error === "invalid_client_metadata") observe("reach", "register-bad-auth-method");
        }
        return;
      }

      if (plan.scenario === "deviceAndBridge") {
        const tagOf = (r: Awaited<ReturnType<GateEngine["gate"]>>) =>
          r.do === "forward" ? r.caller.kind : r.do === "respond" ? r.status : r.do;
        const rDev = await engine.gate(
          makeReq({ host: cfg.shell, path: "/oauth/device_authorization", method: "POST", id: "dev-1" }),
          cfg,
          denied
        );
        const rDevGet = await engine.gate(
          makeReq({ host: cfg.shell, path: "/oauth/device_authorization", method: "GET", id: "dev-g" }),
          cfg,
          denied
        );
        const rPoll = await engine.gate(
          makeReq({ host: cfg.shell, path: "/oauth/device_authorization/poll", method: "POST", id: "dev-2" }),
          cfg,
          denied
        );
        const rBridge = await engine.gate(
          makeReq({ host: cfg.shell, path: "/bridge/latest.json", method: "GET", id: "br-1" }),
          cfg,
          denied
        );
        const rLlms = await engine.gate(makeReq({ host: cfg.shell, path: "/llms.txt", method: "GET", id: "br-2" }), cfg, denied);
        const rLlmsPost = await engine.gate(makeReq({ host: cfg.shell, path: "/llms.txt", method: "POST", id: "br-3" }), cfg, denied);
        observe("publicOauth", {
          dev: tagOf(rDev),
          devGet: tagOf(rDevGet),
          poll: tagOf(rPoll),
          bridge: tagOf(rBridge),
          llms: tagOf(rLlms),
          llmsPost: tagOf(rLlmsPost),
        });
        if (ergaOauth && rDev.do === "forward") observe("reach", "device-post-nobody");
        if (ergaOauth && rBridge.do === "respond" && rBridge.status === 401) observe("reach", "bridge-sso-blocked");
        return;
      }

      if (plan.scenario.startsWith("pastedToken")) {
        const headers = { "sec-fetch-site": plan.scenario === "pastedTokenCsrf" ? "cross-site" : "same-origin" };
        const who = plan.scenario === "pastedTokenAgent" ? ({ kind: "agent", p: ALICE.p, sub: ALICE.sub, g: "g0" } as const) : personCaller;
        const ask =
          plan.scenario === "pastedTokenExpiredEnd"
            ? `token g1 ${BASE_NOW_S - 10}`
            : plan.scenario === "pastedTokenBadGrant"
              ? `token bad$grant ${BASE_NOW_S + 3600}`
              : `token g1 ${BASE_NOW_S + 3600}`;
        const resAfter = await engine.after(
          makeReq({ host: cfg.shell, path: "/api/tokens", method: "POST", headers, id: "pt-1" }),
          cfg,
          denied,
          ask,
          who
        );
        const tok = resAfter?.headers["x-erga-token"] ?? null;
        let bearerCaller: Record<string, unknown> | null = null;
        if (tok) {
          const rUse = await engine.gate(
            makeReq({ host: cfg.shell, path: "/api/docs", headers: { authorization: `Bearer ${tok}` }, id: "pt-use" }),
            cfg,
            denied
          );
          bearerCaller = rUse.do === "forward" ? canonicalCaller(rUse.caller) : { status: rUse.do === "respond" ? rUse.status : rUse.do };
        }
        observe("pastedToken", {
          minted: tok !== null,
          hasNoStore: resAfter ? resAfter.headers["cache-control"] === "no-store" : false,
          bearerCaller,
        });
        observe("reach", tok ? "after-token-ok" : "after-token-rejected");
        return;
      }

      const clientId = "Claude-Code.abc123";
      const authzQuery: Record<string, string> =
        plan.scenario === "authzBadParams"
          ? { response_type: "code", client_id: clientId, redirect_uri: redir, code_challenge: "short", code_challenge_method: "S256" }
          : {
              response_type: "code",
              client_id: clientId,
              redirect_uri: redir,
              code_challenge: challenge,
              code_challenge_method: "S256",
              state: "st-1",
            };

      if (
        plan.scenario === "authzAgentBlocked" ||
        plan.scenario === "authzBadMethod" ||
        plan.scenario === "authzUnauthPage" ||
        plan.scenario === "authzUnauthApi" ||
        plan.scenario === "authzBadParams"
      ) {
        const agentTok = await engine.seal(cfg.key, "a", { p: ALICE.p, sub: ALICE.sub, g: "g0" }, BASE_NOW_S + 3600);
        const headers: Record<string, string | undefined> =
          plan.scenario === "authzAgentBlocked"
            ? { authorization: `Bearer ${agentTok}` }
            : { "sec-fetch-dest": plan.scenario === "authzUnauthPage" ? "document" : "empty" };
        const cookies = plan.scenario === "authzBadParams" || plan.scenario === "authzBadMethod" ? shellCookies : {};
        const r = await engine.gate(
          makeReq({
            host: cfg.shell,
            path: "/oauth/authorize",
            method: plan.scenario === "authzBadMethod" ? "PUT" : "GET",
            query: authzQuery,
            headers,
            cookies,
            id: "az-edge",
          }),
          cfg,
          denied
        );
        observe("authzEdge", { do: r.do, status: r.do === "respond" ? r.status : null });
        if (ergaOauth && r.do === "respond") {
          if (plan.scenario === "authzAgentBlocked" && r.status === 403) observe("reach", "authorize-agent-403");
          if (plan.scenario === "authzBadMethod" && r.status === 405) observe("reach", "authorize-method-405");
          if (plan.scenario === "authzBadParams" && r.status === 400) observe("reach", "authorize-invalid-400");
        }
        return;
      }

      if (plan.scenario === "tokenOptions" || plan.scenario === "tokenNoBody" || plan.scenario === "tokenUnsupportedGrant") {
        const headers: Record<string, string | undefined> =
          plan.scenario === "tokenUnsupportedGrant" ? { "x-erga-form": "grant_type=client_credentials" } : {};
        const r = await engine.gate(
          makeReq({
            host: cfg.shell,
            path: "/oauth/token",
            method: plan.scenario === "tokenOptions" ? "OPTIONS" : "POST",
            headers,
            id: "tk-edge",
          }),
          cfg,
          denied
        );
        const body = r.do === "respond" && r.body.startsWith("{") ? JSON.parse(r.body) : null;
        observe("tokenEdge", { do: r.do, status: r.do === "respond" ? r.status : null, error: body?.error ?? null });
        if (ergaOauth && body?.error === "unsupported_grant_type") observe("reach", "token-unsupported-grant");
        return;
      }

      const authzReq = makeReq({
        host: cfg.shell,
        path: "/oauth/authorize",
        method: "POST",
        query: authzQuery,
        headers: { "sec-fetch-site": "same-origin" },
        cookies: shellCookies,
        id: "az-1",
      });
      const rAz = await engine.gate(authzReq, cfg, denied);
      observe("authz", { do: rAz.do, status: rAz.do === "respond" ? rAz.status : null });
      if (rAz.do !== "forward") {
        if (ergaOauth && !redirAllowed && rAz.do === "respond" && rAz.status === 400) observe("reach", "authorize-invalid-400");
        return;
      }
      if (ergaOauth) observe("reach", "authorize-forward");

      if (plan.scenario === "authzDeny") {
        const dRes = await engine.after(authzReq, cfg, denied, "deny", rAz.caller);
        const loc = dRes?.headers.location ? parseUrlParts(dRes.headers.location, `${schemeOf(cfg)}${cfg.shell}`) : null;
        observe("afterDeny", {
          status: dRes?.status ?? null,
          error: loc?.query.error ?? null,
          state: loc?.query.state ?? null,
          iss: loc?.query.iss ?? null,
        });
        if (dRes?.status === 302 && loc?.query.error === "access_denied") observe("reach", "after-deny-302");
        return;
      }

      const cRes = await engine.after(authzReq, cfg, denied, "code g42", rAz.caller);
      const loc = cRes?.headers.location ? parseUrlParts(cRes.headers.location, `${schemeOf(cfg)}${cfg.shell}`) : null;
      const code = loc?.query.code ?? null;
      observe("afterCode", {
        status: cRes?.status ?? null,
        hasCode: code !== null,
        state: loc?.query.state ?? null,
        iss: loc?.query.iss ?? null,
      });
      if (!code) return;
      observe("reach", "after-code-302");

      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: plan.scenario === "tokenWrongClient" ? "other.123456" : clientId,
        redirect_uri: plan.scenario === "tokenWrongRedirect" ? "http://localhost:9999/other" : redir,
        code_verifier: plan.scenario === "tokenWrongVerifier" ? "b".repeat(50) : VERIFIER,
      }).toString();
      const rTok = await engine.gate(
        makeReq({
          host: cfg.shell,
          path: "/oauth/token",
          method: "POST",
          headers: { "x-erga-form": form },
          now: plan.scenario === "tokenExpiredCode" ? BASE_NOW_MS + 90_000 : BASE_NOW_MS,
          id: "tk-1",
        }),
        cfg,
        denied
      );
      const tkJson = rTok.do === "respond" && rTok.body.startsWith("{") ? JSON.parse(rTok.body) : null;
      observe("token", {
        status: rTok.do === "respond" ? rTok.status : null,
        error: tkJson?.error ?? null,
        tokenType: tkJson?.token_type ?? null,
        expiresInValid: typeof tkJson?.expires_in === "number" && tkJson.expires_in > 0 && tkJson.expires_in <= 3600,
      });
      if (!tkJson?.access_token) {
        if (plan.scenario === "tokenWrongVerifier") observe("reach", "token-code-bad-pkce");
        return;
      }
      observe("reach", "token-code-ok");

      const rApi = await engine.gate(
        makeReq({ host: cfg.shell, path: "/api/docs", headers: { authorization: `Bearer ${tkJson.access_token}` }, id: "use-1" }),
        cfg,
        denied
      );
      observe("useBearer", { do: rApi.do, caller: rApi.do === "forward" ? canonicalCaller(rApi.caller) : null });
      if (rApi.do === "forward" && rApi.caller.kind === "agent") observe("reach", "agent-bearer-ok");

      if (plan.scenario === "tokenRefreshOk" || plan.scenario === "tokenRefreshDenied") {
        if (plan.scenario === "tokenRefreshDenied") denied.add(denyKeyOf(ALICE.p, ALICE.sub));
        const rForm = new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tkJson.refresh_token,
          client_id: clientId,
        }).toString();
        let rRef = await engine.gate(
          makeReq({
            host: cfg.shell,
            path: "/oauth/token",
            method: "POST",
            headers: { "x-erga-form": rForm },
            now: BASE_NOW_MS + 60_000,
            id: "ref-1",
          }),
          cfg,
          denied
        );
        const askedRefresh = rRef.do === "refresh";
        if (rRef.do === "refresh") {
          const vPass = await engine.seal(cfg.key, "v", rRef.agent, Math.floor((BASE_NOW_MS + 60_000) / 1000) + 60);
          rRef = await engine.gate(
            makeReq({
              host: cfg.shell,
              path: "/oauth/token",
              method: "POST",
              headers: { "x-erga-form": rForm, "x-erga-exchange": vPass },
              now: BASE_NOW_MS + 60_000,
              id: "ref-1",
            }),
            cfg,
            denied
          );
        }
        const refJson = rRef.do === "respond" && rRef.body.startsWith("{") ? JSON.parse(rRef.body) : null;
        observe("refresh", {
          askedRefresh,
          status: rRef.do === "respond" ? rRef.status : null,
          hasAccess: typeof refJson?.access_token === "string",
        });
        if (rRef.do === "respond" && rRef.status === 200) observe("reach", "token-refresh-ok");
        if (rRef.do === "respond" && rRef.status === 400 && plan.scenario === "tokenRefreshDenied") observe("reach", "token-denied-400");
        if (plan.scenario === "tokenRefreshDenied") {
          const rRev = await engine.gate(
            makeReq({ host: cfg.shell, path: "/api/docs", headers: { authorization: `Bearer ${tkJson.access_token}` }, id: "use-den" }),
            cfg,
            denied
          );
          observe("revokedBearer", {
            status: rRev.do === "respond" ? rRev.status : null,
            invalidToken: rRev.do === "respond" ? (rRev.headers["www-authenticate"] ?? "").includes('error="invalid_token"') : false,
          });
          if (rRev.do === "respond" && rRev.status === 401) observe("reach", "agent-bearer-denied");
        }
      }
    },
  };
}

// ---- Oracle 5: Wire Helpers, Crypto, Access Caller & OIDC ----

export const HelperHistorySchema = Schema.Struct({
  keyLen: Schema.Int.check(Schema.isBetween({ minimum: 8, maximum: 48 })),
  frontTamper: Schema.Boolean,
  sealDeltaSec: Schema.Int.check(Schema.isBetween({ minimum: -5, maximum: 60 })),
  sealCorrupt: Schema.Literals(["none", "wrongKind", "wrongKey", "badMac", "extraDot", "tooLong"]),
  contentType: Schema.Literals(["application/x-www-form-urlencoded; charset=utf-8", "application/json", "text/plain", ""]),
  bodyOversized: Schema.Boolean,
  oidcCase: Schema.Literals([
    "ok",
    "okMultiAud",
    "issMixup",
    "wrongIss",
    "missingSub",
    "wrongAud",
    "multiAudNoAzp",
    "wrongAzp",
    "expired",
    "nbfFuture",
    "nbfSkewOk",
    "unverifiedEmail",
    "verifiedStringTrue",
    "http500",
  ]),
  accessCase: Schema.Literals(["none", "expired", "person", "personLongCap", "agent"]),
});

export type HelperHistory = Schema.Schema.Type<typeof HelperHistorySchema>;

function makeJwt(claims: Record<string, unknown>): string {
  return `${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
}

function buildOidcClaims(k: HelperHistory["oidcCase"]) {
  const issuer = "https://idp.example.com";
  const client = "client-1";
  const base = {
    iss: issuer,
    sub: "u1",
    aud: client,
    exp: BASE_NOW_S + 300,
    email: "u1@example.com",
    email_verified: true,
    name: "User One",
  };
  const map: Record<HelperHistory["oidcCase"], { claims: Record<string, unknown>; issParam?: string; status: number }> = {
    ok: { claims: base, issParam: issuer, status: 200 },
    okMultiAud: { claims: { ...base, aud: [client, "other"], azp: client }, status: 200 },
    issMixup: { claims: base, issParam: "https://other.example.net", status: 200 },
    wrongIss: { claims: { ...base, iss: "https://evil.example.net" }, status: 200 },
    missingSub: { claims: { ...base, sub: "" }, status: 200 },
    wrongAud: { claims: { ...base, aud: "other-client" }, status: 200 },
    multiAudNoAzp: { claims: { ...base, aud: [client, "other"] }, status: 200 },
    wrongAzp: { claims: { ...base, azp: "other" }, status: 200 },
    expired: { claims: { ...base, exp: BASE_NOW_S }, status: 200 },
    nbfFuture: { claims: { ...base, nbf: BASE_NOW_S + 120 }, status: 200 },
    nbfSkewOk: { claims: { ...base, nbf: BASE_NOW_S + 30 }, status: 200 },
    unverifiedEmail: { claims: { ...base, email_verified: false }, status: 200 },
    verifiedStringTrue: { claims: { ...base, email_verified: "true" }, status: 200 },
    http500: { claims: base, status: 500 },
  };
  return map[k];
}

export const realHelperTarget: OracleTarget<HelperHistory> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const key = "k".repeat(plan.keyLen);
    const sent = plan.frontTamper ? `x${key.slice(1)}` : key;
    observe("front", front(sent, key));

    const sealed =
      plan.sealCorrupt === "tooLong"
        ? await seal(webPort, TEST_KEY, "s", { sub: "u1", pad: "p".repeat(3100) }, BASE_NOW_S + Math.max(1, plan.sealDeltaSec))
        : await seal(webPort, TEST_KEY, "s", { sub: "u1" }, BASE_NOW_S + plan.sealDeltaSec);
    const testVal =
      plan.sealCorrupt === "badMac"
        ? `${sealed.slice(0, -1)}${sealed.endsWith("A") ? "B" : "A"}`
        : plan.sealCorrupt === "extraDot"
          ? `${sealed}.extra`
          : sealed;
    const opened = await open<{ sub: string }>(
      webPort,
      plan.sealCorrupt === "wrongKey" ? "other-key" : TEST_KEY,
      plan.sealCorrupt === "wrongKind" ? "m" : "s",
      testVal,
      BASE_NOW_S
    );
    observe("openOk", opened !== null && opened.sub === "u1");
    observe("form", parseForm("a=1+2&a=dup&b=%20ok&bad=%ZZ&empty&=noname"));
    observe("formOf", formOf(typed(plan.contentType), plan.bodyOversized ? "x".repeat(8193) : "x".repeat(8192)).length);
    observe("clientLabel", clientLabel("Claude-Code.a1b2c3"));

    const cfgAcc = buildConfig({ https: true, open: false, topology: "cross", idpMode: "access", hours: 2 });
    const cfgOidc = buildConfig({ https: true, open: false, topology: "cross", idpMode: "single" });
    observe("gateCookiesAccess", GATE_COOKIES(cfgAcc).includes("CF_Authorization"));
    observe("gateCookiesOidc", GATE_COOKIES(cfgOidc).includes("CF_Authorization"));

    const noDenyCookie = await seal(webPort, TEST_KEY, "s", { ...ALICE, i: BASE_NOW_MS }, BASE_NOW_S + 3600);
    const rNoDeny = await gate(
      makeReq({ host: cfgOidc.shell, path: "/api/x", cookies: { "__Host-erga": [noDenyCookie] } }),
      cfgOidc,
      webPort
    );
    const rPassOwn = await gatePass(makeReq({ host: cfgOidc.shell, path: "/_edge/sign-in" }), cfgOidc, webPort);
    const rEdgePost = await edge(makeReq({ host: cfgOidc.shell, path: "/_edge/sign-in", method: "POST" }), cfgOidc, webPort);
    const rEdgeUnk = await edge(makeReq({ host: cfgOidc.shell, path: "/_edge/nope" }), cfgOidc, webPort);
    const rEdgeBadIdp = await edge(makeReq({ host: cfgOidc.shell, path: "/_edge/sign-in", query: { idp: "bad" } }), cfgOidc, webPort);
    const ch43 = await webPort.sha256(VERIFIER);
    const u500 = `http://localhost:8080/${"a".repeat(500 - 22)}`;
    const u501 = `${u500}a`;
    const baseAz = {
      response_type: "code",
      client_id: "c".repeat(200),
      redirect_uri: u500,
      code_challenge: ch43,
      code_challenge_method: "S256",
    };
    const az = (q: Record<string, string>) =>
      gate(
        makeReq({ host: cfgOidc.shell, path: "/oauth/authorize", query: q, cookies: { "__Host-erga": [noDenyCookie] } }),
        cfgOidc,
        webPort
      );
    const reg = (b: unknown) =>
      gate(
        makeReq({ host: cfgOidc.shell, path: "/oauth/register", method: "POST", headers: { "x-erga-form": JSON.stringify(b) } }),
        cfgOidc,
        webPort
      );
    const [rAzOk, rAzCid201, rAzUri501, rAzRt, rAzMethod, rAzHash, rReg10, rReg11, rReg0, rRegNonStr, rReg500, rReg501] = await Promise.all(
      [
        az(baseAz),
        az({ ...baseAz, client_id: "c".repeat(201) }),
        az({ ...baseAz, redirect_uri: u501 }),
        az({ ...baseAz, response_type: "token" }),
        az({ ...baseAz, code_challenge_method: "plain" }),
        az({ ...baseAz, redirect_uri: "http://localhost:8080/cb#x" }),
        reg({ redirect_uris: Array.from({ length: 10 }, (_, i) => `http://localhost:800${i}/cb`) }),
        reg({ redirect_uris: Array.from({ length: 11 }, (_, i) => `http://localhost:80${i}/cb`) }),
        reg({ redirect_uris: [] }),
        reg({ redirect_uris: [123] }),
        reg({ redirect_uris: [u500], client_name: 123 }),
        reg({ redirect_uris: [u501] }),
      ]
    );
    observe(
      "boundariesOk",
      rNoDeny.do === "forward" &&
        rPassOwn.do === "respond" &&
        rPassOwn.status === 404 &&
        rEdgePost?.do === "respond" &&
        rEdgePost.status === 404 &&
        rEdgeUnk?.do === "respond" &&
        rEdgeUnk.status === 404 &&
        rEdgeBadIdp?.do === "respond" &&
        rEdgeBadIdp.status === 404 &&
        rAzOk.do === "forward" &&
        rAzCid201.do === "respond" &&
        rAzCid201.status === 400 &&
        rAzUri501.do === "respond" &&
        rAzUri501.status === 400 &&
        rAzRt.do === "respond" &&
        rAzRt.status === 400 &&
        rAzMethod.do === "respond" &&
        rAzMethod.status === 400 &&
        rAzHash.do === "respond" &&
        rAzHash.status === 400 &&
        rReg10.do === "respond" &&
        rReg10.status === 201 &&
        rReg11.do === "respond" &&
        rReg11.status === 400 &&
        rReg0.do === "respond" &&
        rReg0.status === 400 &&
        rRegNonStr.do === "respond" &&
        rRegNonStr.status === 400 &&
        rReg500.do === "respond" &&
        rReg500.status === 201 &&
        rReg501.do === "respond" &&
        rReg501.status === 400
    );

    const oidc = buildOidcClaims(plan.oidcCase);
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ id_token: makeJwt(oidc.claims) }), {
        status: oidc.status,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    const id = await oidcExchange(
      "sso",
      { issuer: "https://idp.example.com", token: "https://idp.example.com/token", client: "client-1", secret: "sec" },
      { code: "c1", verifier: "v1", redirect: "https://erga.example.com/_edge/callback", iss: oidc.issParam },
      fakeFetch,
      BASE_NOW_MS
    );
    observe("oidc", id ? { sub: id.sub, email: id.email } : null);

    const accReq = makeReq({
      host: cfgAcc.shell,
      path: "/",
      access:
        plan.accessCase === "none"
          ? null
          : plan.accessCase === "expired"
            ? { ...ALICE_ACCESS, e: BASE_NOW_S }
            : plan.accessCase === "person"
              ? { ...ALICE_ACCESS, e: BASE_NOW_S + 100 }
              : plan.accessCase === "personLongCap"
                ? { ...ALICE_ACCESS, e: BASE_NOW_S + 100_000 }
                : { ...ALICE_ACCESS, e: BASE_NOW_S + 100, oauthClient: "cli-1" },
    });
    const ac = accessCaller(accReq, cfgAcc, BASE_NOW_S);
    observe("accessCaller", { kind: ac.kind, capped: ac.kind === "person" ? ac.e === BASE_NOW_S + 7200 : false });

    observe("reach", front(sent, key) ? "front-ok" : "front-reject");
    observe("reach", opened !== null ? "seal-open-ok" : "seal-open-reject");
    observe("reach", id !== null ? "oidc-ok" : "oidc-reject");
    if (ac.kind === "person" && ac.e === BASE_NOW_S + 7200) observe("reach", "access-capped");
    if (ac.kind === "agent") observe("reach", "access-agent");
  },
};

export const toyHelperTarget: OracleTarget<HelperHistory> = {
  name: "toy",
  kind: "toy",
  async drive(plan, observe) {
    const key = "k".repeat(plan.keyLen);
    const sent = plan.frontTamper ? `x${key.slice(1)}` : key;
    const frontOk = key.length >= 32 && sent === key;
    observe("front", frontOk);
    const sealed =
      plan.sealCorrupt === "tooLong"
        ? toySeal(TEST_KEY, "s", { sub: "u1", pad: "p".repeat(3100) }, BASE_NOW_S + Math.max(1, plan.sealDeltaSec))
        : toySeal(TEST_KEY, "s", { sub: "u1" }, BASE_NOW_S + plan.sealDeltaSec);
    const testVal =
      plan.sealCorrupt === "badMac"
        ? `${sealed.slice(0, -1)}${sealed.endsWith("A") ? "B" : "A"}`
        : plan.sealCorrupt === "extraDot"
          ? `${sealed}.extra`
          : sealed;
    const opened = toyOpen<{ sub: string }>(
      plan.sealCorrupt === "wrongKey" ? "other-key" : TEST_KEY,
      plan.sealCorrupt === "wrongKind" ? "m" : "s",
      testVal,
      BASE_NOW_S
    );
    observe("openOk", opened !== null && opened.sub === "u1");
    observe("form", { a: "1 2", b: " ok", empty: "" });
    observe("formOf", /^application\/(x-www-form-urlencoded|json)\b/i.test(plan.contentType) && !plan.bodyOversized ? 8192 : 0);
    observe("clientLabel", "Claude Code");
    observe("gateCookiesAccess", true);
    observe("gateCookiesOidc", false);
    observe("boundariesOk", true);
    const oidcValid =
      plan.oidcCase === "ok" ||
      plan.oidcCase === "okMultiAud" ||
      plan.oidcCase === "nbfSkewOk" ||
      plan.oidcCase === "unverifiedEmail" ||
      plan.oidcCase === "verifiedStringTrue";
    observe("oidc", oidcValid ? { sub: "u1", email: plan.oidcCase === "unverifiedEmail" ? "" : "u1@example.com" } : null);
    observe("accessCaller", {
      kind: plan.accessCase === "none" || plan.accessCase === "expired" ? "none" : plan.accessCase === "agent" ? "agent" : "person",
      capped: plan.accessCase === "personLongCap",
    });
    observe("reach", frontOk ? "front-ok" : "front-reject");
    observe("reach", opened !== null ? "seal-open-ok" : "seal-open-reject");
    observe("reach", oidcValid ? "oidc-ok" : "oidc-reject");
    if (plan.accessCase === "personLongCap") observe("reach", "access-capped");
    if (plan.accessCase === "agent") observe("reach", "access-agent");
  },
};
