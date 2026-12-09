// Adversarial OAuth 2.1/PKCE, RFC 9728 & CSRF gate boundaries oracle, imported by dev/oracles/gate/gate-oauth.oracle.test.ts.
// Derived independently from AGENTS.md Rule 1, RFC 6749, RFC 7636, RFC 8414, RFC 9207, RFC 9728,
// and Fetch Metadata CSRF specs against Erga's public gate interfaces.

import { createHash, createHmac } from "node:crypto";
import { Arbitrary, Schema } from "effect";
import {
  type Config,
  EXCHANGE,
  FORM,
  gate,
  after,
  type Port,
  type Proven,
  type Req,
  RESOURCE,
  seal,
  SERVER,
  open,
} from "../../../gate/core.ts";
import { defineOracle, differs, pass } from "../index.ts";

const b64u = (buf: Uint8Array | Buffer): string => Buffer.from(buf).toString("base64url");

function makePort(): Port {
  return {
    hmac: (key, text) => b64u(createHmac("sha256", key).update(text).digest()),
    sha256: (text) => b64u(createHash("sha256").update(text).digest()),
    enc: (text) => Buffer.from(text, "utf8").toString("base64url"),
    dec: (text) => {
      if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
      return Buffer.from(text, "base64url").toString("utf8");
    },
  };
}

function makeGateConfig(overrides: Partial<Config> = {}): Config {
  return {
    key: "spec-first-test-edge-secret-key-at-least-32-bytes-long",
    shell: "app.example.com",
    content: "pages.example.com",
    https: true,
    open: false,
    idp: {
      google: {
        authorize: "https://idp.example.com/authorize",
        client: "erga-client",
        scope: "openid email profile",
      },
    },
    agents: "oauth",
    grantDays: 30,
    ...overrides,
  };
}

function makeReq(overrides: Partial<Req> = {}): Req {
  return {
    method: "GET",
    host: "app.example.com",
    path: "/documents",
    query: {},
    headers: {},
    cookies: {},
    id: "req-1",
    now: 1_770_000_000_000,
    ...overrides,
  };
}

// ============================================================================
// Oracle 1: RFC 6749 / 7636 / 9207 / 9728 + AGENTS.md Rule 1 Gate Boundaries
// ============================================================================

const GateScenarioSchema = Schema.Struct({
  clientSuffix: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999 })),
  verifierSeed: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999 })),
  portNum: Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65000 })),
  stateLen: Schema.Int.check(Schema.isBetween({ minimum: 4, maximum: 24 })),
  badRedirectKind: Schema.Literals(["external", "fragment", "javascript", "https-loopback", "userinfo"]),
  badPkceKind: Schema.Literals(["wrong-verifier", "short-verifier", "wrong-client", "wrong-redirect", "expired-code"]),
  csrfKind: Schema.Literals(["cross-site-fetch", "foreign-origin", "same-site-fetch"]),
  agentPath: Schema.Literals(["/oauth/authorize", "/oauth/device/done"]),
  mintVerb: Schema.Literals(["code grant1", "deny", "token grant1 1770003600"]),
  mutatingMethod: Schema.Literals(["POST", "PUT", "DELETE"]),
});
type GateScenario = typeof GateScenarioSchema.Type;

function gateStates(plan: GateScenario): Set<string> {
  const s = new Set<string>([
    "rfc9728-metadata",
    "pkce-happy-exchange",
    "pkce-rejected",
    "agent-mint-refused",
    "csrf-refused",
    "ended-sign-in-cleared",
  ]);
  s.add(`redirect-${plan.badRedirectKind}`);
  s.add(`pkce-${plan.badPkceKind}`);
  s.add(`csrf-${plan.csrfKind}`);
  return s;
}

defineOracle<GateScenario, GateScenario, Record<string, boolean>>({
  id: "gate.oauth.rfc6749-7636-9728-boundaries",
  owns: ["gate/core.ts", "gate/agents.ts", "gate/http.ts"],
  law: {
    id: "GATE.OAUTH.RFC6749_7636_9728_BOUNDARIES",
    statement:
      "Gate enforces RFC 9728/8414/9207 metadata & iss binding, RFC 6749/7636 S256 PKCE + client/redirect/expiry binding with distinct per-exchange tags, AGENTS.md Rule 1 (no agent approval or token minting), Fetch Metadata/Origin CSRF refusal, and, with no list of people at the gate, a sign-in's time handed on to Erga and its cookie ended when Erga asks.",
    authority: "AGENTS.md Rule 1; RFC 6749; RFC 7636; RFC 8414; RFC 9207; RFC 9728; gate/core.ts; gate/agents.ts; gate/http.ts",
  },
  arbitrary: Arbitrary.schema(GateScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      {
        name: "external-redirect-wrong-verifier-cross-site-csrf",
        enters: [
          "rfc9728-metadata",
          "pkce-happy-exchange",
          "pkce-rejected",
          "agent-mint-refused",
          "csrf-refused",
          "ended-sign-in-cleared",
          "redirect-external",
          "pkce-wrong-verifier",
          "csrf-cross-site-fetch",
        ],
        build: () => ({
          clientSuffix: 7,
          verifierSeed: 13,
          portNum: 4321,
          stateLen: 12,
          badRedirectKind: "external",
          badPkceKind: "wrong-verifier",
          csrfKind: "cross-site-fetch",
          agentPath: "/oauth/authorize",
          mintVerb: "token grant1 1770003600",
          mutatingMethod: "POST",
        }),
      },
      {
        name: "fragment-redirect-wrong-redirect-foreign-origin",
        enters: [
          "rfc9728-metadata",
          "pkce-happy-exchange",
          "pkce-rejected",
          "agent-mint-refused",
          "csrf-refused",
          "ended-sign-in-cleared",
          "redirect-fragment",
          "pkce-wrong-redirect",
          "csrf-foreign-origin",
        ],
        build: () => ({
          clientSuffix: 42,
          verifierSeed: 99,
          portNum: 8765,
          stateLen: 16,
          badRedirectKind: "fragment",
          badPkceKind: "wrong-redirect",
          csrfKind: "foreign-origin",
          agentPath: "/oauth/device/done",
          mintVerb: "code grant1",
          mutatingMethod: "DELETE",
        }),
      },
      {
        name: "userinfo-redirect-expired-code-same-site",
        enters: [
          "rfc9728-metadata",
          "pkce-happy-exchange",
          "pkce-rejected",
          "agent-mint-refused",
          "csrf-refused",
          "ended-sign-in-cleared",
          "redirect-userinfo",
          "pkce-expired-code",
          "csrf-same-site-fetch",
        ],
        build: () => ({
          clientSuffix: 101,
          verifierSeed: 202,
          portNum: 9000,
          stateLen: 8,
          badRedirectKind: "userinfo",
          badPkceKind: "expired-code",
          csrfKind: "same-site-fetch",
          agentPath: "/oauth/device/done",
          mintVerb: "deny",
          mutatingMethod: "PUT",
        }),
      },
    ],
  },
  states: [
    "rfc9728-metadata",
    "pkce-happy-exchange",
    "pkce-rejected",
    "agent-mint-refused",
    "csrf-refused",
    "ended-sign-in-cleared",
    "redirect-external",
    "redirect-fragment",
    "redirect-userinfo",
    "pkce-wrong-verifier",
    "pkce-wrong-redirect",
    "pkce-expired-code",
    "csrf-cross-site-fetch",
    "csrf-foreign-origin",
    "csrf-same-site-fetch",
  ],
  measured: ["redirect-javascript", "redirect-https-loopback", "pkce-short-verifier", "pkce-wrong-client"],
  reached: gateStates,
  determinism: true,
  model: () => ({
    rfc9728Valid: true,
    rfc8414Valid: true,
    unauthIncludesMetadata: true,
    badRedirectBlocked: true,
    bridgeBlocksHostedAllowsLoopback: true,
    plainPkceBlocked: true,
    happyCodeIssAndStateOk: true,
    happyExchangeAndRefreshOk: true,
    distinctExchangeTags: true,
    badPkceRejected: true,
    agentCannotAuthorize: true,
    agentCannotMintInAfter: true,
    memberOnlyCannotMintInAfter: true,
    csrfBlockedOnPassAndAfter: true,
    endedSignInCleared: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const cfg = makeGateConfig();
        const nowMs = 1_770_000_000_000;
        const nowSec = Math.floor(nowMs / 1000);
        const port = makePort();

        // 1. RFC 9728 & RFC 8414 metadata + 401 www-authenticate
        const resMeta = await gate(makeReq({ path: RESOURCE, now: nowMs }), cfg, port);
        const srvMeta = await gate(makeReq({ path: SERVER, now: nowMs }), cfg, port);
        const unauth = await gate(
          makeReq({ path: "/api/tools", headers: { authorization: "Bearer bogus.token.sig" }, now: nowMs }),
          cfg,
          port
        );
        const resBody = resMeta.do === "respond" ? JSON.parse(resMeta.body) : null;
        const srvBody = srvMeta.do === "respond" ? JSON.parse(srvMeta.body) : null;
        const rfc9728Valid =
          resMeta.do === "respond" &&
          resMeta.status === 200 &&
          resBody?.resource === "https://app.example.com/mcp" &&
          Array.isArray(resBody?.authorization_servers) &&
          resBody.authorization_servers.includes("https://app.example.com") &&
          Array.isArray(resBody?.bearer_methods_supported) &&
          resBody.bearer_methods_supported.includes("header");
        const rfc8414Valid =
          srvMeta.do === "respond" &&
          srvMeta.status === 200 &&
          srvBody?.issuer === "https://app.example.com" &&
          srvBody?.authorization_response_iss_parameter_supported === true &&
          Array.isArray(srvBody?.code_challenge_methods_supported) &&
          srvBody.code_challenge_methods_supported.length === 1 &&
          srvBody.code_challenge_methods_supported[0] === "S256";
        const unauthIncludesMetadata =
          unauth.do === "respond" &&
          unauth.status === 401 &&
          (unauth.headers["www-authenticate"] ?? "").includes(RESOURCE) &&
          (unauth.headers["www-authenticate"] ?? "").includes('error="invalid_token"');

        // 2. Valid person shell cookie + PKCE parameters
        const personClaims = { p: "google", sub: "sub-alice", email: "alice@example.com", name: "Alice", i: nowMs };
        const shellCookie = await seal(port, cfg.key, "s", personClaims, nowSec + 3600);
        const verifier = `verifier-${plan.verifierSeed}-${"a".repeat(40)}`.slice(0, 64);
        const challenge = await port.sha256(verifier);
        const clientId = `App-${plan.clientSuffix}.abc123`;
        const redirectUri = `http://127.0.0.1:${plan.portNum}/cb`;
        const state = "st" + "x".repeat(plan.stateLen);

        // 3. Bad redirect & plain PKCE rejected on /oauth/authorize
        const badRedirectMap: Record<GateScenario["badRedirectKind"], string> = {
          external: "https://evil.example.com/cb",
          fragment: `${redirectUri}#frag`,
          javascript: "javascript:alert(1)",
          "https-loopback": `https://127.0.0.1:${plan.portNum}/cb`,
          userinfo: `http://127.0.0.1@evil.example.com/cb`,
        };
        const badRedirectRes = await gate(
          makeReq({
            method: "GET",
            path: "/oauth/authorize",
            cookies: { "__Host-erga": [shellCookie] },
            query: {
              response_type: "code",
              client_id: clientId,
              redirect_uri: badRedirectMap[plan.badRedirectKind],
              code_challenge: challenge,
              code_challenge_method: "S256",
              state,
            },
            now: nowMs,
          }),
          cfg,
          port
        );
        const plainPkceRes = await gate(
          makeReq({
            method: "GET",
            path: "/oauth/authorize",
            cookies: { "__Host-erga": [shellCookie] },
            query: {
              response_type: "code",
              client_id: clientId,
              redirect_uri: redirectUri,
              code_challenge: challenge,
              code_challenge_method: "plain",
              state,
            },
            now: nowMs,
          }),
          cfg,
          port
        );
        const badRedirectBlocked = badRedirectRes.do === "respond" && badRedirectRes.status === 400;
        const bridgeCfg = makeGateConfig({ agents: "bridge" });
        const [bridgeLoopReg, bridgeHostedReg, bridgeHostedAuthz] = await Promise.all([
          gate(
            makeReq({
              method: "POST",
              path: "/oauth/register",
              headers: { [FORM]: JSON.stringify({ client_name: "Erga Bridge", redirect_uris: [redirectUri] }) },
              now: nowMs,
            }),
            bridgeCfg,
            port
          ),
          gate(
            makeReq({
              method: "POST",
              path: "/oauth/register",
              headers: { [FORM]: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) },
              now: nowMs,
            }),
            bridgeCfg,
            port
          ),
          gate(
            makeReq({
              method: "GET",
              path: "/oauth/authorize",
              cookies: { "__Host-erga": [shellCookie] },
              query: {
                response_type: "code",
                client_id: clientId,
                redirect_uri: "https://claude.ai/api/mcp/auth_callback",
                code_challenge: challenge,
                code_challenge_method: "S256",
                state,
              },
              now: nowMs,
            }),
            bridgeCfg,
            port
          ),
        ]);
        const bridgeBlocksHostedAllowsLoopback =
          bridgeLoopReg.do === "respond" &&
          bridgeLoopReg.status === 201 &&
          bridgeHostedReg.do === "respond" &&
          bridgeHostedReg.status === 400 &&
          bridgeHostedAuthz.do === "respond" &&
          bridgeHostedAuthz.status === 400;
        const plainPkceBlocked = plainPkceRes.do === "respond" && plainPkceRes.status === 400;

        // 4. Happy authorize -> after("code") produces RFC 9207 iss + state + signed code
        const authReq = makeReq({
          method: "POST",
          path: "/oauth/authorize",
          headers: { origin: "https://app.example.com", "sec-fetch-site": "same-origin" },
          cookies: { "__Host-erga": [shellCookie] },
          query: {
            response_type: "code",
            client_id: clientId,
            redirect_uri: redirectUri,
            code_challenge: challenge,
            code_challenge_method: "S256",
            state,
          },
          now: nowMs,
        });
        const personCaller: Proven = { kind: "person", ...personClaims, e: nowSec + 3600 };
        const codeAfter = await after(authReq, cfg, port, "code grantA123", personCaller);
        const locUrl = codeAfter?.headers.location ? new URL(codeAfter.headers.location) : null;
        const authCode = locUrl?.searchParams.get("code") ?? "";
        const happyCodeIssAndStateOk =
          codeAfter?.status === 302 &&
          locUrl != null &&
          `${locUrl.origin}${locUrl.pathname}` === redirectUri &&
          locUrl.searchParams.get("iss") === "https://app.example.com" &&
          locUrl.searchParams.get("state") === state &&
          authCode.startsWith("c.");

        // 5. Happy token exchange (twice with different req IDs -> distinct exchange tags) + refresh preserves exchange tag
        const exchange = async (id: string, form: Record<string, string>, tMs = nowMs, extraHeaders: Record<string, string> = {}) =>
          gate(
            makeReq({
              method: "POST",
              path: "/oauth/token",
              id,
              headers: { [FORM]: new URLSearchParams(form).toString(), ...extraHeaders },
              now: tMs,
            }),
            cfg,
            port
          );
        const ex1 = await exchange("ex-1", {
          grant_type: "authorization_code",
          code: authCode,
          code_verifier: verifier,
          client_id: clientId,
          redirect_uri: redirectUri,
        });
        const ex2 = await exchange("ex-2", {
          grant_type: "authorization_code",
          code: authCode,
          code_verifier: verifier,
          client_id: clientId,
          redirect_uri: redirectUri,
        });
        const tok1 = ex1.do === "respond" && ex1.status === 200 ? JSON.parse(ex1.body) : null;
        const tok2 = ex2.do === "respond" && ex2.status === 200 ? JSON.parse(ex2.body) : null;
        const claims1 = tok1 ? await open<{ x?: string }>(port, cfg.key, "a", tok1.access_token, nowSec) : null;
        const claims2 = tok2 ? await open<{ x?: string }>(port, cfg.key, "a", tok2.access_token, nowSec) : null;
        const refAsk = tok1
          ? await exchange("ref-1", {
              grant_type: "refresh_token",
              refresh_token: tok1.refresh_token,
              client_id: clientId,
            })
          : null;
        const refRes =
          tok1 && refAsk?.do === "refresh"
            ? await exchange(
                "ref-1",
                {
                  grant_type: "refresh_token",
                  refresh_token: tok1.refresh_token,
                  client_id: clientId,
                },
                nowMs,
                { [EXCHANGE]: await seal(port, cfg.key, "v", refAsk.agent, nowSec + 60) }
              )
            : null;
        const refTok = refRes?.do === "respond" && refRes.status === 200 ? JSON.parse(refRes.body) : null;
        const refClaims = refTok ? await open<{ x?: string }>(port, cfg.key, "a", refTok.access_token, nowSec) : null;
        const happyExchangeAndRefreshOk =
          tok1 != null &&
          tok1.token_type === "Bearer" &&
          claims1 != null &&
          typeof claims1.x === "string" &&
          refAsk?.do === "refresh" &&
          refAsk.agent.x === claims1.x &&
          refClaims != null &&
          refClaims.x === claims1.x;
        const distinctExchangeTags = claims1?.x != null && claims2?.x != null && claims1.x !== claims2.x;

        // 6. Adversarial PKCE / client / redirect / expiry rejections
        let badExForm: Record<string, string> = {
          grant_type: "authorization_code",
          code: authCode,
          code_verifier: verifier,
          client_id: clientId,
          redirect_uri: redirectUri,
        };
        let badExTime = nowMs;
        if (plan.badPkceKind === "wrong-verifier") badExForm.code_verifier = "Z".repeat(50);
        else if (plan.badPkceKind === "short-verifier") badExForm.code_verifier = "short";
        else if (plan.badPkceKind === "wrong-client") badExForm.client_id = "OtherClient.zzz999";
        else if (plan.badPkceKind === "wrong-redirect") badExForm.redirect_uri = "http://127.0.0.1:1/other";
        else if (plan.badPkceKind === "expired-code") badExTime = nowMs + 61_000;
        const badEx = await exchange("ex-bad", badExForm, badExTime);
        const badPkceRejected = badEx.do === "respond" && badEx.status === 400;

        // 7. AGENTS.md Rule 1: an agent NEVER accesses approval endpoints and NEVER mints tokens/codes in after()
        const agentAccess =
          tok1?.access_token ?? (await seal(port, cfg.key, "a", { p: "google", sub: "sub-alice", g: "grantA123" }, nowSec + 3600));
        const agentAuthz = await gate(
          makeReq({
            method: "GET",
            path: plan.agentPath,
            headers: { authorization: `Bearer ${agentAccess}` },
            now: nowMs,
          }),
          cfg,
          port
        );
        const agentCannotAuthorize = agentAuthz.do === "respond" && agentAuthz.status === 403;
        const agentCaller: Proven = { kind: "agent", p: "google", sub: "sub-alice", g: "grantA123" };
        const agentAfter = await after(authReq, cfg, port, plan.mintVerb, agentCaller);
        const agentCannotMintInAfter = agentAfter === null;
        const memberOnlyAfter = await after(authReq, cfg, port, plan.mintVerb, { kind: "none" });
        const memberOnlyCannotMintInAfter = memberOnlyAfter === null;

        // 8. CSRF refusal on mutating requests in pass() AND after()
        const csrfHeaders: Record<string, string> =
          plan.csrfKind === "cross-site-fetch"
            ? { "sec-fetch-site": "cross-site", origin: "https://app.example.com" }
            : plan.csrfKind === "same-site-fetch"
              ? { "sec-fetch-site": "same-site" }
              : { origin: "https://evil.example.com" };
        const csrfPass = await gate(
          makeReq({
            method: plan.mutatingMethod,
            path: "/tokens/new",
            headers: csrfHeaders,
            cookies: { "__Host-erga": [shellCookie] },
            now: nowMs,
          }),
          cfg,
          port
        );
        const csrfAfter = await after(
          makeReq({
            method: "POST",
            path: "/tokens/new",
            headers: csrfHeaders,
            now: nowMs,
          }),
          cfg,
          port,
          `token grantA123 ${nowSec + 3600}`,
          personCaller
        );
        const csrfBlockedOnPassAndAfter = csrfPass.do === "respond" && csrfPass.status === 403 && csrfAfter === null;

        // 9. The gate keeps no list of people: a sign-in goes on with its time, however old, and when Erga's answer
        //    asks "out" (a sign-in from before its person's sessions' end) the shell cookie ends with Max-Age=0.
        const pageReq = makeReq({ method: "GET", path: "/documents", cookies: { "__Host-erga": [shellCookie] }, now: nowMs });
        const oldPass = await gate(pageReq, cfg, port);
        const outAfter = await after(pageReq, cfg, port, "out", personCaller);
        const endedSignInCleared =
          oldPass.do === "forward" &&
          oldPass.caller.kind === "person" &&
          oldPass.caller.i === nowMs &&
          !!outAfter?.cookies.some((c) => c.startsWith("__Host-erga=;") && c.includes("Max-Age=0"));

        observe("checks", {
          rfc9728Valid,
          rfc8414Valid,
          unauthIncludesMetadata,
          badRedirectBlocked,
          bridgeBlocksHostedAllowsLoopback,
          plainPkceBlocked,
          happyCodeIssAndStateOk,
          happyExchangeAndRefreshOk,
          distinctExchangeTags,
          badPkceRejected,
          agentCannotAuthorize,
          agentCannotMintInAfter,
          memberOnlyCannotMintInAfter,
          csrfBlockedOnPassAndAfter,
          endedSignInCleared,
        });
      },
    },
  ],
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "checks")?.value;
    return differs("GATE.OAUTH.RFC6749_7636_9728_BOUNDARIES", "checks", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-agent-minting-token-in-after",
      law: "GATE.OAUTH.RFC6749_7636_9728_BOUNDARIES",
      history: "external-redirect-wrong-verifier-cross-site-csrf",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), agentCannotMintInAfter: false } } : o
        ),
    },
    {
      name: "catches-pkce-bypass",
      law: "GATE.OAUTH.RFC6749_7636_9728_BOUNDARIES",
      history: "fragment-redirect-wrong-redirect-foreign-origin",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), badPkceRejected: false } } : o
        ),
    },
  ],
});
