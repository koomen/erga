// Erga Oracle suite for Gate OAuth, Wire Helpers, Access, OIDC & SSO.
// Dual-target (`real` <-> `toy`) for OAuth & wire helpers, plus real-target protocol laws for
// `gate/access.ts`, `gate/oidc.ts`, and `gate/sso.ts`.

import { Arbitrary, Schema } from "effect";
import { accessCaller, accessOf } from "../../../gate/access.ts";
import { oidcExchange, oidcRefresh } from "../../../gate/oidc.ts";
import { ISSUER, oidcOf, ssoOf } from "../../../gate/sso.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import "./oauth-csrf-boundaries.ts";
import { BASE_NOW_S, buildConfig, ENGINES } from "./drivers-auth.ts";
import {
  driveOAuth,
  type HelperHistory,
  HelperHistorySchema,
  type OAuthHistory,
  OAuthHistorySchema,
  realHelperTarget,
  toyHelperTarget,
} from "./drivers-oauth.ts";
import { BASE_NOW_MS, makeReq } from "./harness.ts";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

// ============================================================================
// Oracle 5: OAuth Authorization Server, PKCE Grants, Refresh & Pasted Tokens
// ============================================================================

const mkOAuth = (overrides: Partial<OAuthHistory>): OAuthHistory => ({
  https: true,
  agents: "oauth",
  idpMode: "single",
  withCustomRedirect: false,
  scenario: "metaResource",
  redirectKind: "localhost",
  clientName: "",
  ...overrides,
});

defineOracle<OAuthHistory, OAuthHistory, { ergaOauth: boolean; redirAllowed: boolean }>({
  id: "gate.oauth-agents-and-grants",
  owns: ["gate/agents.ts", "gate/core.ts", "gate/http.ts"],
  law: {
    id: "gate.oauth-grants",
    statement:
      "The MCP OAuth server exposes metadata/DCR/token endpoints only when enabled outside Access, binds authorization codes to PKCE S256 + client_id + redirect_uri, refuses agents on approval endpoints, and mints a token from a refresh grant only with Erga's pass for that same grant (the gate keeps no list of people or grants).",
    authority: "gate/agents.ts (agents, asked, register, token, metadata) + gate/core.ts (pass, after)",
  },
  arbitrary: Arbitrary.schema(OAuthHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      con("metadata-endpoints", ["meta-resource"], () => mkOAuth({ clientName: "Claude Code (erga)" })),
      con("metadata-disabled-when-agents-off", [], () => mkOAuth({ agents: "off" })),
      con("metadata-enabled-when-agents-bridge", ["meta-resource"], () => mkOAuth({ agents: "bridge" })),
      con("metadata-disabled-under-access", [], () => mkOAuth({ idpMode: "access" })),
      con("metadata-server", ["meta-server"], () => mkOAuth({ scenario: "metaServer" })),
      con("metadata-405", ["meta-405"], () => mkOAuth({ scenario: "metaBadMethod" })),
      con("register-ok", ["register-ok"], () =>
        mkOAuth({ scenario: "registerOk", redirectKind: "claude", clientName: "Claude Code (erga)" })
      ),
      con("register-bridge-rejects-hosted-claude", ["register-bad-uri"], () =>
        mkOAuth({ agents: "bridge", scenario: "registerOk", redirectKind: "claude", clientName: "Claude Code (erga)" })
      ),
      con("register-bridge-allows-loopback", ["register-ok"], () =>
        mkOAuth({ agents: "bridge", scenario: "registerOk", redirectKind: "ipv4", clientName: "My App!!!" })
      ),
      con("register-options", ["register-options"], () => mkOAuth({ scenario: "registerOptions" })),
      con("register-get-405", [], () => mkOAuth({ scenario: "registerGet" })),
      con("register-bad-uri", ["register-bad-uri"], () => mkOAuth({ scenario: "registerBadUri" })),
      con("register-hash-uri", ["register-bad-uri"], () => mkOAuth({ scenario: "registerHashUri" })),
      con("register-bad-auth", ["register-bad-auth-method"], () => mkOAuth({ scenario: "registerBadAuth" })),
      con("register-bad-json", ["register-bad-auth-method"], () => mkOAuth({ scenario: "registerBadJson" })),
      con("register-needs-body", ["register-needs-body"], () => mkOAuth({ scenario: "registerNoBody" })),
      con(
        "authz-exchange-and-refresh",
        ["authorize-forward", "after-code-302", "token-code-ok", "agent-bearer-ok", "token-refresh-ok"],
        () => mkOAuth({ withCustomRedirect: true, scenario: "tokenRefreshOk", redirectKind: "custom" })
      ),
      con("authz-deny", ["authorize-forward", "after-deny-302"], () => mkOAuth({ scenario: "authzDeny" })),
      con("authz-bad-params", ["authorize-invalid-400"], () => mkOAuth({ scenario: "authzBadParams" })),
      con("authz-agent-blocked", ["authorize-agent-403"], () => mkOAuth({ scenario: "authzAgentBlocked" })),
      con("authz-method-405", ["authorize-method-405"], () => mkOAuth({ scenario: "authzBadMethod" })),
      con("authz-unauth-page-and-api", [], () => mkOAuth({ scenario: "authzUnauthPage" })),
      con("token-bad-pkce", ["token-code-bad-pkce"], () => mkOAuth({ scenario: "tokenWrongVerifier", redirectKind: "ipv4" })),
      con("token-unsupported-grant", ["token-unsupported-grant"], () => mkOAuth({ scenario: "tokenUnsupportedGrant" })),
      con("token-refresh-revoked-needs-origin", ["token-refresh-needs-origin"], () =>
        mkOAuth({ scenario: "tokenRefreshRevoked", redirectKind: "ipv6" })
      ),
      con("pasted-token-ok", ["after-token-ok"], () => mkOAuth({ scenario: "pastedTokenOk" })),
      con("pasted-token-bridge-ok", ["after-token-ok"], () => mkOAuth({ agents: "bridge", scenario: "pastedTokenOk" })),
      con("pasted-token-off-rejected", ["after-token-rejected"], () => mkOAuth({ agents: "off", scenario: "pastedTokenOk" })),
      con("pasted-token-agent-rejected", ["after-token-rejected"], () => mkOAuth({ scenario: "pastedTokenAgent" })),
      con("device-and-bridge-public", ["device-routes-closed", "bridge-sso-blocked"], () =>
        mkOAuth({ scenario: "deviceAndBridge", redirectKind: "deviceDone" })
      ),
      con("device-and-bridge-agents-off", [], () => mkOAuth({ agents: "off", scenario: "deviceAndBridge", redirectKind: "deviceDone" })),
      con("device-and-bridge-agents-bridge", ["device-routes-closed", "bridge-sso-blocked"], () =>
        mkOAuth({ agents: "bridge", scenario: "deviceAndBridge", redirectKind: "deviceDone" })
      ),
    ],
  },
  states: [
    "meta-resource",
    "meta-server",
    "meta-405",
    "register-ok",
    "register-options",
    "register-bad-uri",
    "register-bad-auth-method",
    "register-needs-body",
    "authorize-forward",
    "authorize-invalid-400",
    "authorize-agent-403",
    "authorize-method-405",
    "after-code-302",
    "after-deny-302",
    "after-token-ok",
    "after-token-rejected",
    "token-code-ok",
    "token-code-bad-pkce",
    "token-refresh-ok",
    "token-unsupported-grant",
    "token-refresh-needs-origin",
    "agent-bearer-ok",
    "device-routes-closed",
    "bridge-sso-blocked",
  ],
  targets: ENGINES.map(driveOAuth),
  model: (plan) => ({
    ergaOauth: plan.agents !== "off" && plan.idpMode !== "access",
    redirAllowed:
      (plan.redirectKind !== "custom" || plan.withCustomRedirect) && (plan.redirectKind !== "claude" || plan.agents !== "bridge"),
  }),
  check: (plan, trace, expected) => {
    const byName = (cp: string) => trace.find((o) => o.checkpoint === cp)?.value as Record<string, any> | undefined;
    if (
      plan.scenario === "metaResource" ||
      plan.scenario === "metaResourceMcp" ||
      plan.scenario === "metaServer" ||
      plan.scenario === "metaBadMethod"
    ) {
      const m = byName("meta");
      if (!expected.ergaOauth) return differs("gate.oauth-grants", "meta.disabled", m?.status, 401) ?? pass;
      if (plan.scenario === "metaBadMethod") return differs("gate.oauth-grants", "meta.405", m?.status, 405) ?? pass;
      return (
        differs("gate.oauth-grants", "meta.200", m?.status, 200) ??
        differs("gate.oauth-grants", "meta.cache", m?.cache, "public, max-age=3600") ??
        differs("gate.oauth-grants", "meta.json", m?.hasJson, true) ??
        pass
      );
    }
    if (plan.scenario.startsWith("register")) {
      const reg = byName("register");
      if (!expected.ergaOauth) return differs("gate.oauth-grants", "register.disabled", reg?.status, 401) ?? pass;
      if (plan.scenario === "registerOptions") return differs("gate.oauth-grants", "register.options", reg?.status, 204) ?? pass;
      if (plan.scenario === "registerGet") return differs("gate.oauth-grants", "register.405", reg?.status, 405) ?? pass;
      if (plan.scenario === "registerNoBody") return differs("gate.oauth-grants", "register.body", reg?.do, "body") ?? pass;
      if (plan.scenario === "registerBadJson")
        return (
          differs("gate.oauth-grants", "register.400meta", reg?.status, 400) ??
          differs("gate.oauth-grants", "register.errMeta", reg?.error, "invalid_client_metadata") ??
          pass
        );
      if (plan.scenario === "registerBadUri" || plan.scenario === "registerHashUri" || !expected.redirAllowed)
        return (
          differs("gate.oauth-grants", "register.400uri", reg?.status, 400) ??
          differs("gate.oauth-grants", "register.errUri", reg?.error, "invalid_redirect_uri") ??
          pass
        );
      if (plan.scenario === "registerBadAuth")
        return (
          differs("gate.oauth-grants", "register.400meta", reg?.status, 400) ??
          differs("gate.oauth-grants", "register.errMeta", reg?.error, "invalid_client_metadata") ??
          pass
        );
      return (
        differs("gate.oauth-grants", "register.201", reg?.status, 201) ??
        differs("gate.oauth-grants", "register.cid", reg?.hasClientId, true) ??
        pass
      );
    }
    if (plan.scenario === "deviceAndBridge") {
      const p = byName("publicOauth");
      return (
        differs("gate.oauth-grants", "dev.post", p?.dev, 401) ??
        differs("gate.oauth-grants", "dev.get", p?.devGet, 401) ??
        differs("gate.oauth-grants", "poll.post", p?.poll, 401) ??
        differs("gate.oauth-grants", "bridge.get", p?.bridge, 401) ??
        differs("gate.oauth-grants", "llms.get", p?.llms, 401) ??
        differs("gate.oauth-grants", "llms.post", p?.llmsPost, 401) ??
        pass
      );
    }
    if (plan.scenario === "authzBadParams" && expected.ergaOauth)
      return differs("gate.oauth-grants", "authz.badParams", byName("authzEdge")?.status, 400) ?? pass;
    if (plan.scenario === "authzBadMethod" && expected.ergaOauth)
      return differs("gate.oauth-grants", "authz.badMethod", byName("authzEdge")?.status, 405) ?? pass;
    if (plan.scenario === "authzUnauthPage" && expected.ergaOauth)
      return differs("gate.oauth-grants", "authz.unauthPage", byName("authzEdge")?.status, 302) ?? pass;
    if (plan.scenario === "authzUnauthApi" && expected.ergaOauth)
      return differs("gate.oauth-grants", "authz.unauthApi", byName("authzEdge")?.status, 401) ?? pass;
    if (plan.scenario === "tokenOptions" && expected.ergaOauth)
      return differs("gate.oauth-grants", "token.options", byName("tokenEdge")?.status, 204) ?? pass;
    if (plan.scenario === "tokenNoBody" && expected.ergaOauth)
      return differs("gate.oauth-grants", "token.body", byName("tokenEdge")?.do, "body") ?? pass;
    if (plan.scenario === "tokenUnsupportedGrant" && expected.ergaOauth)
      return differs("gate.oauth-grants", "token.unsup", byName("tokenEdge")?.error, "unsupported_grant_type") ?? pass;
    if ((plan.scenario === "authzAndExchange" || plan.scenario === "tokenRefreshOk") && expected.ergaOauth && expected.redirAllowed) {
      const tk = byName("token");
      const use = byName("useBearer");
      if (tk?.status !== 200 || !tk?.expiresInValid)
        return violation("gate.oauth-grants", "token", "valid PKCE exchange must mint valid token");
      if (use?.do !== "forward" || use?.caller?.kind !== "agent" || use?.caller?.g !== "g42" || !use?.caller?.hasX)
        return violation("gate.oauth-grants", "useBearer", "minted access_token must authenticate as agent grant with exchange id");
      if (
        plan.scenario === "tokenRefreshOk" &&
        (!byName("refresh")?.askedRefresh || byName("refresh")?.status !== 200 || !byName("refresh")?.hasAccess)
      )
        return violation("gate.oauth-grants", "refresh", "valid refresh_token must verify at origin then mint new access_token");
    }
    if (
      (plan.scenario === "tokenWrongVerifier" ||
        plan.scenario === "tokenWrongClient" ||
        plan.scenario === "tokenWrongRedirect" ||
        plan.scenario === "tokenExpiredCode") &&
      expected.ergaOauth &&
      expected.redirAllowed
    )
      return differs("gate.oauth-grants", "token.reject", byName("token")?.status, 400, "invalid code exchange must fail with 400") ?? pass;
    if (plan.scenario === "tokenRefreshRevoked" && expected.ergaOauth && expected.redirAllowed) {
      const ref = byName("refresh");
      return (
        differs("gate.oauth-grants", "refresh.asked", ref?.askedRefresh, true) ??
        differs("gate.oauth-grants", "refresh.stillAsks", ref?.stillAsks, true, "a pass for another grant must mint nothing") ??
        differs("gate.oauth-grants", "refresh.minted", ref?.hasAccess, false) ??
        pass
      );
    }
    if (plan.scenario === "authzAgentBlocked" && expected.ergaOauth)
      return (
        differs("gate.oauth-grants", "agentBlocked", byName("authzEdge")?.status, 403, "agent must never access /oauth/authorize") ?? pass
      );
    if (
      plan.scenario === "pastedTokenAgent" ||
      plan.scenario === "pastedTokenCsrf" ||
      plan.scenario === "pastedTokenExpiredEnd" ||
      plan.scenario === "pastedTokenBadGrant"
    )
      return (
        differs("gate.oauth-grants", "pastedToken.reject", byName("pastedToken")?.minted, false, "disallowed pasted token must not mint") ??
        pass
      );
    if (plan.scenario === "pastedTokenOk" && plan.idpMode !== "access") {
      const pt = byName("pastedToken");
      if (plan.agents === "off") {
        if (pt?.minted) return violation("gate.oauth-grants", "pastedToken.off", "agents:off must never mint pasted tokens");
      } else if (!pt?.minted || !pt?.hasNoStore || pt?.bearerCaller?.kind !== "agent") {
        return violation("gate.oauth-grants", "pastedToken.ok", "valid after('token') must mint working agent token with NO_STORE");
      }
    }
    return pass;
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "catches wrong PKCE verifier accepted",
      law: "gate.oauth-grants",
      history: "token-bad-pkce",
      corrupt: (trace) => {
        const t = trace.find((o) => o.checkpoint === "token");
        if (t) (t.value as any).status = 200;
        return trace;
      },
    },
    {
      name: "catches agent allowed on /oauth/authorize",
      law: "gate.oauth-grants",
      history: "authz-agent-blocked",
      corrupt: (trace) => {
        const a = trace.find((o) => o.checkpoint === "authzEdge");
        if (a) (a.value as any).status = 200;
        return trace;
      },
    },
    {
      name: "catches pasted token minted for agent caller",
      law: "gate.oauth-grants",
      history: "pasted-token-agent-rejected",
      corrupt: (trace) => {
        const p = trace.find((o) => o.checkpoint === "pastedToken");
        if (p) (p.value as any).minted = true;
        return trace;
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 6: Wire Helpers, Crypto Seal/Open, Access Caller & OIDC Claim Checks
// ============================================================================

defineOracle<HelperHistory, HelperHistory, Record<string, unknown>>({
  id: "gate.wire-helpers-and-crypto-invariants",
  owns: ["gate/http.ts", "gate/agents.ts", "gate/oidc.ts", "gate/access.ts"],
  law: {
    id: "gate.wire-invariants",
    statement:
      "HMAC seal/open, form/body limits, OIDC claim checks (iss, aud/azp, exp, nbf, email_verified), and Access caller capping enforce every boundary strictly.",
    authority: "gate/http.ts (same, seal, open, parseForm, typed, formOf, GATE_COOKIES) + gate/oidc.ts + gate/access.ts",
  },
  arbitrary: Arbitrary.schema(HelperHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      con("all-valid-boundaries", ["seal-open-ok", "oidc-ok", "access-capped"], () => ({
        sealDeltaSec: 1,
        sealCorrupt: "none",
        contentType: "application/json",
        bodyOversized: false,
        oidcCase: "okMultiAud",
        accessCase: "personLongCap",
      })),
      con("exact-expiry-and-oversized-seal", ["seal-open-reject", "oidc-reject", "access-agent"], () => ({
        sealDeltaSec: 0,
        sealCorrupt: "none",
        contentType: "text/plain",
        bodyOversized: true,
        oidcCase: "multiAudNoAzp",
        accessCase: "agent",
      })),
      con("oversized-valid-seal", ["seal-open-reject"], () => ({
        sealDeltaSec: 60,
        sealCorrupt: "tooLong",
        contentType: "application/x-www-form-urlencoded; charset=utf-8",
        bodyOversized: false,
        oidcCase: "ok",
        accessCase: "person",
      })),
    ],
  },
  states: ["seal-open-ok", "seal-open-reject", "oidc-ok", "oidc-reject", "access-capped", "access-agent"],
  targets: [realHelperTarget, toyHelperTarget],
  model: (plan) => {
    const oidcValid =
      plan.oidcCase === "ok" ||
      plan.oidcCase === "okMultiAud" ||
      plan.oidcCase === "nbfSkewOk" ||
      plan.oidcCase === "unverifiedEmail" ||
      plan.oidcCase === "verifiedStringTrue";
    return {
      openOk: plan.sealCorrupt === "none" && plan.sealDeltaSec > 0,
      formOf: /^application\/(x-www-form-urlencoded|json)\b/i.test(plan.contentType) && !plan.bodyOversized ? 8192 : 0,
      oidc: oidcValid ? { sub: "u1", email: plan.oidcCase === "unverifiedEmail" ? "" : "u1@example.com" } : null,
      accessKind: plan.accessCase === "none" || plan.accessCase === "expired" ? "none" : plan.accessCase === "agent" ? "agent" : "person",
      accessCapped: plan.accessCase === "personLongCap",
    };
  },
  check: (_plan, trace, expected) => {
    const get = (cp: string) => trace.find((o) => o.checkpoint === cp)?.value;
    return (
      differs("gate.wire-invariants", "openOk", get("openOk"), expected.openOk, "seal/open verification mismatch") ??
      differs("gate.wire-invariants", "form", get("form"), { a: "1 2", b: " ok", empty: "" }, "parseForm first-value-wins mismatch") ??
      differs("gate.wire-invariants", "formOf", get("formOf"), expected.formOf, "formOf/typed mismatch") ??
      differs("gate.wire-invariants", "clientLabel", get("clientLabel"), "Claude Code", "clientLabel mismatch") ??
      differs("gate.wire-invariants", "gateCookiesAccess", get("gateCookiesAccess"), true) ??
      differs("gate.wire-invariants", "gateCookiesOidc", get("gateCookiesOidc"), false) ??
      differs("gate.wire-invariants", "boundariesOk", get("boundariesOk"), true, "boundary/split-function check failed") ??
      differs("gate.wire-invariants", "oidc", get("oidc"), expected.oidc, "oidcExchange verification mismatch") ??
      differs(
        "gate.wire-invariants",
        "accessCaller",
        get("accessCaller"),
        { kind: expected.accessKind, capped: expected.accessCapped },
        "accessCaller mismatch"
      ) ??
      pass
    );
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "catches expired seal accepted",
      law: "gate.wire-invariants",
      history: "exact-expiry-and-oversized-seal",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "openOk" ? { checkpoint: o.checkpoint, value: true } : o)),
    },
    {
      name: "catches unverified OIDC email or multi-aud missing azp",
      law: "gate.wire-invariants",
      history: "exact-expiry-and-oversized-seal",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "oidc" ? { checkpoint: o.checkpoint, value: { sub: "u1", email: "u1@example.com" } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 7: Access RS256 JWKS, OIDC Strict JWT & SSO Fail-Closed Config
// ============================================================================

const b64u = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

interface TestKeyPair {
  kid: string;
  priv: CryptoKey;
  pubJwk: JsonWebKey & { kid: string };
}

let cachedKeys: Promise<[TestKeyPair, TestKeyPair]> | null = null;
function getTestRsaKeys(): Promise<[TestKeyPair, TestKeyPair]> {
  if (!cachedKeys) {
    cachedKeys = Promise.all(
      (["k1", "k2"] as const).map(async (kid) => {
        const kp = (await crypto.subtle.generateKey(
          { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
          true,
          ["sign", "verify"]
        )) as CryptoKeyPair;
        const pub = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey;
        return { kid, priv: kp.privateKey, pubJwk: { ...pub, kid, alg: "RS256", use: "sig" } };
      })
    ) as Promise<[TestKeyPair, TestKeyPair]>;
  }
  return cachedKeys;
}

async function signRs256(kp: TestKeyPair, header: Record<string, unknown>, payload: Record<string, unknown>): Promise<string> {
  const head = b64u(header);
  const body = b64u(payload);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.priv, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${Buffer.from(sig).toString("base64url")}`;
}

let rotSeq = 0;

const IdpScenarioSchema = Schema.Struct({
  scenario: Schema.Literals([
    "accessValidAndIat",
    "accessOAuthAgentTrim",
    "accessBadClaims",
    "accessJwksRotationAndCache",
    "oidcStrictJwtAndNbf",
    "oidcOutboundContract",
    "oidcRefreshAnswers",
    "ssoAccessAndOidcValid",
    "ssoFailClosed",
  ]),
  variant: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
});
type IdpScenarioPlan = Schema.Schema.Type<typeof IdpScenarioSchema>;

const BAD_URLS = [
  "https://idp.example.com/auth with spaces",
  "https://idp.example.com/auth\r\nX-Injected: 1",
  "https://idp.example.com/auth\tbad",
  "http://idp.example.com/auth",
  "https:///no-host",
  "not-a-url",
] as const;

defineOracle<IdpScenarioPlan, IdpScenarioPlan, { ok: true }>({
  id: "gate.idp-access-oidc-sso",
  owns: ["gate/access.ts", "gate/oidc.ts", "gate/sso.ts"],
  law: {
    id: "gate.idp-protocols",
    statement:
      "accessOf verifies RS256 signatures, JWKS caching/rotation/skew, iss/aud/exp/nbf, and preserves JWT iat for endSessions; oidcExchange enforces RFC 9207 mix-up, POST form contract, 3-part JWS, and numeric nbf, and gives the issuer's refresh token only where it gave one; oidcRefresh takes only the issuer's 200 with an access token as a yes (never one whose new ID token names another person or issuer), only its 400 invalid_grant as a no, and every other answer, or none, as no answer; ssoOf/oidcOf fail closed on invalid JSON, bad team/aud, missing secrets, or whitespace/CRLF URLs.",
    authority: "gate/access.ts, gate/oidc.ts, gate/sso.ts, RFC 7519, RFC 9207, RFC 6749 §5.2 and §6, OIDC Core §3.1.3.7 and §12.2",
  },
  arbitrary: Arbitrary.schema(IdpScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 24,
    constructed: [
      con("access-valid-and-iat", ["accessValidAndIat"], () => ({ scenario: "accessValidAndIat", variant: 0 })),
      con("access-oauth-agent-trim", ["accessOAuthAgentTrim"], () => ({ scenario: "accessOAuthAgentTrim", variant: 0 })),
      con("access-bad-claims", ["accessBadClaims"], () => ({ scenario: "accessBadClaims", variant: 2 })),
      con("access-jwks-rotation", ["accessJwksRotationAndCache"], () => ({ scenario: "accessJwksRotationAndCache", variant: 0 })),
      con("oidc-strict-jwt-nbf", ["oidcStrictJwtAndNbf"], () => ({ scenario: "oidcStrictJwtAndNbf", variant: 0 })),
      con("oidc-outbound-contract", ["oidcOutboundContract"], () => ({ scenario: "oidcOutboundContract", variant: 0 })),
      con("oidc-refresh-answers", ["oidcRefreshAnswers"], () => ({ scenario: "oidcRefreshAnswers", variant: 0 })),
      con("sso-valid-configs", ["ssoAccessAndOidcValid"], () => ({ scenario: "ssoAccessAndOidcValid", variant: 0 })),
      con("sso-fail-closed", ["ssoFailClosed"], () => ({ scenario: "ssoFailClosed", variant: 1 })),
    ],
  },
  states: [
    "accessValidAndIat",
    "accessOAuthAgentTrim",
    "accessBadClaims",
    "accessJwksRotationAndCache",
    "oidcStrictJwtAndNbf",
    "oidcOutboundContract",
    "oidcRefreshAnswers",
    "ssoAccessAndOidcValid",
    "ssoFailClosed",
  ],
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        observe("reach", plan.scenario);
        const [k1, k2] = await getTestRsaKeys();
        const aud = "a".repeat(64);
        const nowMs = BASE_NOW_MS;
        const nowS = BASE_NOW_S;

        switch (plan.scenario) {
          case "accessValidAndIat": {
            const team = `team-iat-${plan.variant}`;
            const iatSec = nowS - (120 + plan.variant * 30);
            const logoutMs = nowMs - 10_000;
            const jwt = await signRs256(
              k1,
              { alg: "RS256", kid: k1.kid },
              {
                iss: `https://${team}.cloudflareaccess.com`,
                aud: [aud],
                sub: "ada",
                email: "ada@example.com",
                name: "Ada",
                iat: iatSec,
                exp: nowS + 3600,
              }
            );
            const ask = (async () => new Response(JSON.stringify({ keys: [k1.pubJwk] }), { status: 200 })) as unknown as typeof fetch;
            const proof = await accessOf(
              new Request("https://erga.example.com/", { headers: { "cf-access-jwt-assertion": jwt } }),
              { team, aud },
              ask,
              nowMs
            );
            const cfg = buildConfig({ https: true, open: false, topology: "cross", idpMode: "access" });
            const who = accessCaller(makeReq({ host: cfg.shell, path: "/", access: proof, now: nowMs }), cfg, nowS);
            // Users.endSessions check: who.i <= logoutMs MUST hold for pre-logout Access JWT
            observe(
              "ok",
              proof !== null && proof.i === iatSec * 1000 && who.kind === "person" && who.i === iatSec * 1000 && who.i <= logoutMs
            );
            break;
          }
          case "accessOAuthAgentTrim": {
            const team = "team-agent-trim";
            const rawCid = `  ${"c".repeat(220)}  `;
            const jwt = await signRs256(
              k1,
              { alg: "RS256", kid: k1.kid },
              {
                iss: `https://${team}.cloudflareaccess.com`,
                aud,
                sub: "ada",
                email: "ada@example.com",
                exp: nowS + 3600,
                oauth: { client_id: rawCid },
              }
            );
            const ask = (async () => new Response(JSON.stringify({ keys: [k1.pubJwk] }), { status: 200 })) as unknown as typeof fetch;
            const proof = await accessOf(
              new Request("https://erga.example.com/", { headers: { "cf-access-jwt-assertion": jwt } }),
              { team, aud },
              ask,
              nowMs
            );
            const cfg = buildConfig({ https: true, open: false, topology: "cross", idpMode: "access" });
            const who = accessCaller(makeReq({ host: cfg.shell, path: "/", access: proof, now: nowMs }), cfg, nowS);
            observe("ok", proof?.oauthClient?.length === 200 && who.kind === "agent" && who.c === "c".repeat(200) && who.g === "");
            break;
          }
          case "accessBadClaims": {
            const team = "team-bad-claims";
            const ask = (async () => new Response(JSON.stringify({ keys: [k1.pubJwk] }), { status: 200 })) as unknown as typeof fetch;
            const base = { iss: `https://${team}.cloudflareaccess.com`, aud: [aud], sub: "ada", exp: nowS + 3600 };
            const badTokens = await Promise.all([
              signRs256(k1, { alg: "HS256", kid: k1.kid }, base),
              signRs256(k1, { alg: "RS256", kid: k1.kid }, { ...base, iss: "https://evil.cloudflareaccess.com" }),
              signRs256(k1, { alg: "RS256", kid: k1.kid }, { ...base, aud: ["wrong-aud"] }),
              signRs256(k1, { alg: "RS256", kid: k1.kid }, { ...base, exp: nowS }),
              signRs256(k1, { alg: "RS256", kid: k1.kid }, { ...base, nbf: nowS + 120 }),
              signRs256(k1, { alg: "RS256", kid: k1.kid }, { ...base, nbf: String(nowS + 999999) }),
              signRs256(k1, { alg: "RS256", kid: k1.kid }, { ...base, sub: "" }),
            ]);
            const oversized = `${"a".repeat(8193)}`;
            const twoPart = `${b64u({ alg: "RS256", kid: k1.kid })}.${b64u(base)}`;
            const all = [...badTokens, oversized, twoPart, ""];
            const results = await Promise.all(
              all.map((tok) =>
                accessOf(
                  new Request("https://erga.example.com/", { headers: tok ? { "cf-access-jwt-assertion": tok } : {} }),
                  { team, aud },
                  ask,
                  nowMs
                )
              )
            );
            observe(
              "ok",
              results.every((r) => r === null)
            );
            break;
          }
          case "accessJwksRotationAndCache": {
            const team = `team-rot-${plan.variant}-${++rotSeq}`;
            let fetches = 0;
            let activeKeys = [k1.pubJwk];
            let failFetch = false;
            const ask = (async () => {
              fetches++;
              if (failFetch) return new Response("err", { status: 500 });
              return new Response(JSON.stringify({ keys: activeKeys }), { status: 200 });
            }) as unknown as typeof fetch;
            const base = { iss: `https://${team}.cloudflareaccess.com`, aud: [aud], sub: "ada", exp: nowS + 7200 };
            const t1 = await signRs256(k1, { alg: "RS256", kid: k1.kid }, base);
            const t2 = await signRs256(k2, { alg: "RS256", kid: k2.kid }, base);
            const r1 = await accessOf(
              new Request("https://erga.example.com/", { headers: { "cf-access-jwt-assertion": t1 } }),
              { team, aud },
              ask,
              nowMs
            );
            // Within 60s throttle: unknown kid k2 does NOT refetch
            const r2Early = await accessOf(
              new Request("https://erga.example.com/", { headers: { "cf-access-jwt-assertion": t2 } }),
              { team, aud },
              ask,
              nowMs + 10_000
            );
            const fetchesAfterEarly = fetches;
            // After 61s: unknown kid k2 triggers fresh fetch and succeeds after rotation
            activeKeys = [k2.pubJwk];
            const r2Rotated = await accessOf(
              new Request("https://erga.example.com/", { headers: { "cf-access-jwt-assertion": t2 } }),
              { team, aud },
              ask,
              nowMs + 61_000
            );
            const fetchesAfterRotate = fetches;
            // Backward clock skew (now < had.at) triggers refresh instead of falsely treating negative delta as fresh
            const r2Skew = await accessOf(
              new Request("https://erga.example.com/", { headers: { "cf-access-jwt-assertion": t2 } }),
              { team, aud },
              ask,
              nowMs + 1000
            );
            const fetchesAfterSkew = fetches;
            // After 1h + failing fetch: falls back to stale cache k2
            failFetch = true;
            const r2Stale = await accessOf(
              new Request("https://erga.example.com/", { headers: { "cf-access-jwt-assertion": t2 } }),
              { team, aud },
              ask,
              nowMs + 4_000_000
            );
            observe(
              "ok",
              r1 !== null &&
                r2Early === null &&
                fetchesAfterEarly === 1 &&
                r2Rotated !== null &&
                fetchesAfterRotate === 2 &&
                r2Skew !== null &&
                fetchesAfterSkew === 3 &&
                r2Stale !== null &&
                fetches >= 4
            );
            break;
          }
          case "oidcStrictJwtAndNbf": {
            const o = { issuer: "https://idp.example.com", token: "https://idp.example.com/token", client: "cid", secret: "sec" };
            const base = { iss: o.issuer, aud: o.client, sub: "u1", email: "a@example.com", email_verified: true, exp: nowS + 600 };
            const badTokens = [
              `${b64u({ alg: "none" })}.${b64u(base)}`, // 2-part JWT
              `${b64u({ alg: "RS256" })}.${b64u(base)}.sig.extra`, // 4-part JWT
              `${b64u({ alg: "RS256" })}.${b64u([base])}.sig`, // JSON array payload
              `${b64u({ alg: "RS256" })}.${b64u({ ...base, nbf: String(nowS + 999999) })}.sig`, // string nbf
              `${b64u({ alg: "RS256" })}.${b64u({ ...base, nbf: null })}.sig`, // null nbf
            ];
            const res = await Promise.all(
              badTokens.map((id_token) =>
                oidcExchange(
                  "sso",
                  o,
                  { code: "c", verifier: "v", redirect: "https://erga.example.com/_edge/callback" },
                  (async () => new Response(JSON.stringify({ id_token }), { status: 200 })) as unknown as typeof fetch,
                  nowMs
                )
              )
            );
            observe(
              "ok",
              res.every((r) => r === null)
            );
            break;
          }
          case "oidcOutboundContract": {
            const o = { issuer: "https://idp.example.com", token: "https://idp.example.com/token", client: "cid", secret: "sec" };
            let called = 0;
            let method = "";
            let redirect = "";
            let ct = "";
            let accept = "";
            let formBody = "";
            const ask = (async (_url: string, init?: RequestInit) => {
              called++;
              method = init?.method ?? "";
              redirect = String(init?.redirect ?? "");
              ct = (init?.headers as Record<string, string>)?.["content-type"] ?? "";
              accept = (init?.headers as Record<string, string>)?.accept ?? "";
              formBody = String(init?.body ?? "");
              const jwt = `${b64u({ alg: "RS256" })}.${b64u({ iss: o.issuer, aud: o.client, sub: "u1", email: "a@example.com", email_verified: "true", name: "Ada", exp: nowS + 600 })}.sig`;
              return new Response(JSON.stringify({ id_token: jwt }), { status: 200 });
            }) as unknown as typeof fetch;
            // RFC 9207 mix-up rejects BEFORE fetch
            const mixup = await oidcExchange(
              "sso",
              o,
              { code: "c", verifier: "v", redirect: "https://erga.example.com/_edge/callback", iss: "https://other.example.com" },
              ask,
              nowMs
            );
            const calledOnMixup = called;
            const ok = await oidcExchange(
              "sso",
              o,
              { code: "c1", verifier: "v1", redirect: "https://erga.example.com/_edge/callback", iss: o.issuer },
              ask,
              nowMs
            );
            const parsed = new URLSearchParams(formBody);
            observe(
              "ok",
              mixup === null &&
                calledOnMixup === 0 &&
                called === 1 &&
                method === "POST" &&
                redirect === "manual" &&
                ct === "application/x-www-form-urlencoded" &&
                accept === "application/json" &&
                parsed.get("grant_type") === "authorization_code" &&
                parsed.get("code") === "c1" &&
                parsed.get("code_verifier") === "v1" &&
                parsed.get("client_secret") === "sec" &&
                ok?.who.email === "a@example.com" &&
                ok.who.name === "Ada"
            );
            break;
          }
          case "oidcRefreshAnswers": {
            const o = { issuer: "https://idp.example.com", token: "https://idp.example.com/token", client: "cid", secret: "sec" };
            const idToken = (claims: object) => `${b64u({ alg: "RS256" })}.${b64u(claims)}.sig`;
            const sent: { url: string; method: string; redirect: string; headers: Headers; form: URLSearchParams }[] = [];
            const answers = (status: number, body: unknown) =>
              (async (url: unknown, init?: RequestInit) => {
                sent.push({
                  url: String(url),
                  method: init?.method ?? "",
                  redirect: String(init?.redirect),
                  headers: new Headers(init?.headers),
                  form: new URLSearchParams(String(init?.body)),
                });
                return new Response(typeof body == "string" ? body : JSON.stringify(body), { status });
              }) as unknown as typeof fetch;
            const asked = (status: number, body: unknown) => oidcRefresh(o, { refresh: "rt-1", sub: "u1" }, answers(status, body));
            const good = { access_token: "at" };
            const cases: [Promise<unknown>, unknown][] = [
              // The issuer's yes: with the token to ask with next, where it gave a new one.
              [asked(200, good), { is: "good", refresh: null }],
              [asked(200, { ...good, refresh_token: "rt-2" }), { is: "good", refresh: "rt-2" }],
              [asked(200, { ...good, refresh_token: "" }), { is: "good", refresh: null }],
              [asked(200, { ...good, id_token: idToken({ iss: o.issuer, sub: "u1" }) }), { is: "good", refresh: null }],
              // The issuer's own no, and nothing else, is a no.
              [asked(400, { error: "invalid_grant" }), { is: "gone" }],
              [asked(401, { error: "invalid_grant" }), { is: "unknown" }],
              [asked(400, { error: "invalid_client" }), { is: "unknown" }],
              [asked(400, { error: "invalid_request" }), { is: "unknown" }],
              [asked(200, { error: "invalid_grant" }), { is: "unknown" }],
              // No answer: the issuer is down, or says nothing that is a token.
              [asked(500, good), { is: "unknown" }],
              [asked(503, "busy"), { is: "unknown" }],
              [asked(302, good), { is: "unknown" }],
              [asked(200, {}), { is: "unknown" }],
              [asked(200, { access_token: "" }), { is: "unknown" }],
              [asked(200, "not json"), { is: "unknown" }],
              [
                oidcRefresh(o, { refresh: "rt-1", sub: "u1" }, (async () => Promise.reject(new Error("down"))) as unknown as typeof fetch),
                { is: "unknown" },
              ],
              // A yes that names another person, or another issuer, is none.
              [asked(200, { ...good, id_token: idToken({ iss: o.issuer, sub: "u2" }) }), { is: "unknown" }],
              [asked(200, { ...good, id_token: idToken({ iss: "https://evil.example.org", sub: "u1" }) }), { is: "unknown" }],
              [asked(200, { ...good, id_token: "not-a-jwt" }), { is: "unknown" }],
              [asked(200, { ...good, id_token: 7 }), { is: "unknown" }],
            ];
            const got = await Promise.all(cases.map(([p]) => p));
            // The exchange of a sign-in's code gives the issuer's refresh token only where it gave one.
            const base = { iss: o.issuer, aud: o.client, sub: "u1", exp: nowS + 600 };
            const signIn = (more: object) =>
              oidcExchange(
                "sso",
                o,
                { code: "c", verifier: "v", redirect: "https://erga.example.com/_edge/callback" },
                (async () =>
                  new Response(JSON.stringify({ id_token: idToken(base), ...more }), { status: 200 })) as unknown as typeof fetch,
                nowMs
              );
            const kept = [await signIn({ refresh_token: "rt-1" }), await signIn({}), await signIn({ refresh_token: 7 })].map(
              (x) => x?.refresh
            );
            observe(
              "ok",
              got.every((g, i) => JSON.stringify(g) === JSON.stringify(cases[i]![1])) &&
                JSON.stringify(kept) === JSON.stringify(["rt-1", null, null]) &&
                sent.length > 0 &&
                sent.every(
                  (r) =>
                    r.url === o.token &&
                    r.method === "POST" &&
                    r.redirect === "manual" &&
                    r.headers.get("content-type") === "application/x-www-form-urlencoded" &&
                    r.headers.get("accept") === "application/json" &&
                    r.form.get("grant_type") === "refresh_token" &&
                    r.form.get("refresh_token") === "rt-1" &&
                    r.form.get("client_id") === "cid" &&
                    r.form.get("client_secret") === "sec"
                )
            );
            break;
          }
          case "ssoAccessAndOidcValid": {
            const s1 = ssoOf(JSON.stringify({ access: { team: "acme-1", aud } }), "");
            const exNull = await s1.exchange({
              do: "exchange",
              idp: ISSUER,
              code: "c",
              verifier: "v",
              redirect: "https://a/b",
              next: "/",
              x: "",
            });
            const oidcCfg = {
              issuer: "https://idp.example.com",
              authorize: "https://idp.example.com/auth",
              token: "https://idp.example.com/token",
              client: "cid",
              end: "https://idp.example.com/logout",
            };
            const s2 = ssoOf(
              JSON.stringify({ oidc: oidcCfg }),
              "sec",
              (async () => new Response("no", { status: 400 })) as unknown as typeof fetch
            );
            const wrongIdpEx = await s2.exchange({
              do: "exchange",
              idp: "other",
              code: "c",
              verifier: "v",
              redirect: "https://a/b",
              next: "/",
              x: "",
            });
            observe(
              "ok",
              s1.idp === "access" &&
                typeof s1.access === "function" &&
                exNull === null &&
                typeof s2.idp === "object" &&
                s2.idp[ISSUER]?.end === "https://idp.example.com/logout" &&
                wrongIdpEx === null
            );
            break;
          }
          case "ssoFailClosed": {
            const badUrl = BAD_URLS[plan.variant % BAD_URLS.length]!;
            const validOidc = {
              issuer: "https://idp.example.com",
              authorize: "https://idp.example.com/auth",
              token: "https://idp.example.com/token",
              client: "cid",
            };
            const cases: Array<() => unknown> = [
              () => ssoOf("not-json", "sec"),
              () => ssoOf("{}", "sec"),
              () => ssoOf(JSON.stringify({ access: { team: "acme", aud }, oidc: validOidc }), "sec"),
              () => ssoOf(JSON.stringify({ access: { team: "-bad", aud } }), ""),
              () => ssoOf(JSON.stringify({ access: { team: "acme", aud: "short" } }), ""),
              () => ssoOf(JSON.stringify({ oidc: validOidc }), ""),
              () => oidcOf("sso", { ...validOidc, authorize: badUrl }, "sec", { setting: "SSO", secret: "SSO_CLIENT_SECRET" }),
              () => oidcOf("sso", { ...validOidc, token: badUrl }, "sec", { setting: "SSO", secret: "SSO_CLIENT_SECRET" }),
              () => oidcOf("sso", { ...validOidc, issuer: badUrl }, "sec", { setting: "SSO", secret: "SSO_CLIENT_SECRET" }),
              () => oidcOf("sso", { ...validOidc, end: badUrl }, "sec", { setting: "SSO", secret: "SSO_CLIENT_SECRET" }),
              () => oidcOf("sso", { ...validOidc, client: "" }, "sec", { setting: "SSO", secret: "SSO_CLIENT_SECRET" }),
            ];
            const allThrew = cases.every((fn) => {
              try {
                fn();
                return false;
              } catch {
                return true;
              }
            });
            observe("ok", allThrew);
            break;
          }
        }
      },
    },
  ],
  model: () => ({ ok: true as const }),
  check: (plan, trace, expected) =>
    differs("gate.idp-protocols", plan.scenario, trace.find((o) => o.checkpoint === "ok")?.value, expected.ok) ?? pass,
  calibrations: [
    {
      name: "catches Access iat ignored (endSessions bypass)",
      law: "gate.idp-protocols",
      history: "access-valid-and-iat",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { checkpoint: o.checkpoint, value: false } : o)),
    },
    {
      name: "catches a refresh answer misread",
      law: "gate.idp-protocols",
      history: "oidc-refresh-answers",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { checkpoint: o.checkpoint, value: false } : o)),
    },
    {
      name: "catches SSO accepting whitespace/CRLF URL",
      law: "gate.idp-protocols",
      history: "sso-fail-closed",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { checkpoint: o.checkpoint, value: false } : o)),
    },
  ],
  determinism: true,
});
