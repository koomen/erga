// Erga Oracle suite for AWS ALB OIDC identity verification, SSO parsing, VPC health host filtering,
// and direct EC2 `:8080` admission boundary (`gate/alb.ts`, `fromAlb`).

import { Arbitrary, Schema } from "effect";
import {
  ALB_COOKIE_PREFIX,
  ALB_HEADER,
  ALB_HEADERS,
  ALB_NONCE_COOKIE,
  albEndUrl,
  albOf,
  albRegionOf,
  fromAlb,
  HEALTH,
  isPrivateHealthHost,
  parseAlbSetting,
  SIGNED_OUT_AT,
  SIGNED_OUT_HTML,
} from "../../../gate/alb.ts";
import { ASK, CALLER } from "../../../gate/core.ts";
import { readCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { defineOracle, differs, pass } from "../index.ts";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

const SIGNER = "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga-alb/0123456789abcdef";
const OTHER_SIGNER = "arn:aws:elasticloadbalancing:us-west-2:999999999999:loadbalancer/app/attacker-alb/fedcba9876543210";
const ISSUER = "https://cognito-idp.us-west-2.amazonaws.com/us-west-2_TestPool";
const CLIENT = "alb-client-id-1";
const ENDPOINT = "https://auth.example.com/logout";
const KID = "11111111-2222-3333-4444-555555555555";
const NOW_MS = 1_800_000_000_000;
const NOW_S = Math.floor(NOW_MS / 1000);

interface KeyFixture {
  privateKey: CryptoKey;
  pem: string;
  otherPrivateKey: CryptoKey;
}

let cachedFixture: Promise<KeyFixture> | null = null;
function fixture(): Promise<KeyFixture> {
  return (cachedFixture ??= (async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    const b64 = Buffer.from(spki)
      .toString("base64")
      .replace(/(.{64})/g, "$1\n");
    const pem = `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----\n`;
    return { privateKey: pair.privateKey, pem, otherPrivateKey: other.privateKey };
  })());
}

async function signAlbJwt(
  key: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  padded: boolean
): Promise<string> {
  const enc = (obj: unknown) => {
    const buf = Buffer.from(JSON.stringify(obj), "utf8");
    return padded ? buf.toString("base64") : buf.toString("base64url");
  };
  const head = enc(header);
  const body = enc(payload);
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${head}.${body}`))
  );
  const mac = padded ? Buffer.from(sig).toString("base64") : Buffer.from(sig).toString("base64url");
  return `${head}.${body}.${mac}`;
}

// ============================================================================
// Oracle 1: ES256 `x-amzn-oidc-data` cryptographic verification & claim laws
// ============================================================================

const AlbJwtSchema = Schema.Struct({
  fault: Schema.Literals([
    "valid",
    "validStringVerified",
    "validWithIat",
    "unverifiedBool",
    "unverifiedMissing",
    "badSig",
    "wrongKey",
    "wrongAlg",
    "wrongSigner",
    "wrongIss",
    "wrongClient",
    "expiredHeader",
    "expiredPayload",
    "futureNbf",
    "emptySub",
    "traversalKid",
    "oversized",
    "missing",
  ]),
  padded: Schema.Boolean,
  sub: Schema.String.pipe(Schema.check(Schema.isMinLength(1)), Schema.check(Schema.isMaxLength(24))),
  name: Schema.String.pipe(Schema.check(Schema.isMaxLength(20))),
});
type AlbJwtPlan = Schema.Schema.Type<typeof AlbJwtSchema>;

defineOracle<
  AlbJwtPlan,
  AlbJwtPlan,
  {
    accepted: boolean;
    email: string;
    hasIat: boolean;
    fetchMustSkip: boolean;
  }
>({
  id: "gate.alb.jwt-verification",
  owns: ["gate/alb.ts"],
  law: {
    id: "gate.alb.jwt",
    statement:
      "albOf() accepts only ES256 tokens signed by the configured ALB ARN, issuer, client, and unexpired header/payload; derives key region strictly from config; rejects tampered/wrong-key/traversal/oversized tokens; and accepts email only when email_verified is true or 'true'.",
    authority: "gate/alb.ts",
  },
  arbitrary: Arbitrary.schema(AlbJwtSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 50,
    constructed: [
      con("valid-cognito-string-verified", ["accepted"], () => ({
        fault: "validStringVerified",
        padded: true,
        sub: "sub-ada",
        name: "Ada",
      })),
      con("wrong-signer-albeast", ["rejected"], () => ({
        fault: "wrongSigner",
        padded: true,
        sub: "sub-ada",
        name: "Ada",
      })),
      con("kid-path-traversal", ["rejected"], () => ({
        fault: "traversalKid",
        padded: false,
        sub: "sub-ada",
        name: "Ada",
      })),
      con("unverified-email-cleared", ["accepted"], () => ({
        fault: "unverifiedMissing",
        padded: false,
        sub: "sub-bob",
        name: "Bob",
      })),
    ],
  },
  states: ["accepted", "rejected"],
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const f = await fixture();
        let fetches = 0;
        let fetchedUrl = "";
        const ask = (async (input: RequestInfo | URL) => {
          fetches++;
          fetchedUrl = String(input);
          return new Response(f.pem, { status: 200 });
        }) as unknown as typeof fetch;

        const header: Record<string, unknown> = {
          alg: plan.fault == "wrongAlg" ? "RS256" : "ES256",
          kid: plan.fault == "traversalKid" ? "../evil-kid" : KID,
          signer: plan.fault == "wrongSigner" ? OTHER_SIGNER : SIGNER,
          iss: plan.fault == "wrongIss" ? "https://evil.example.com" : ISSUER,
          client: plan.fault == "wrongClient" ? "other-client" : CLIENT,
          exp: plan.fault == "expiredHeader" ? NOW_S - 1 : NOW_S + 300,
        };
        const payload: Record<string, unknown> = {
          sub: plan.fault == "emptySub" ? "" : plan.sub,
          email: "ada@example.com",
          ...(plan.fault == "validStringVerified"
            ? { email_verified: "true" }
            : plan.fault == "unverifiedBool"
              ? { email_verified: false }
              : plan.fault == "unverifiedMissing"
                ? {}
                : { email_verified: true }),
          name: plan.name,
          ...(plan.fault == "validWithIat" ? { iat: NOW_S - 120 } : {}),
          ...(plan.fault == "expiredPayload" ? { exp: NOW_S - 5 } : {}),
          ...(plan.fault == "futureNbf" ? { nbf: NOW_S + 120 } : {}),
        };

        const signingKey = plan.fault == "wrongKey" ? f.otherPrivateKey : f.privateKey;
        let token = await signAlbJwt(signingKey, header, payload, plan.padded);
        if (plan.fault == "badSig") {
          const parts = token.split(".");
          parts[2] = (parts[2][0] == "A" ? "B" : "A") + parts[2].slice(1);
          token = parts.join(".");
        }
        if (plan.fault == "oversized") token = `${token}${"A".repeat(17000)}`;

        const headers = new Headers();
        if (plan.fault != "missing") headers.set(ALB_HEADER, token);
        const req = new Request("https://erga.example.com/documents", { headers });
        const got = await albOf(req, { signer: SIGNER, issuer: ISSUER, client: CLIENT }, ask, NOW_MS);
        observe("reach", got ? "accepted" : "rejected");
        observe("jwt", {
          accepted: got !== null,
          p: got?.p ?? null,
          sub: got?.sub ?? null,
          email: got?.email ?? "",
          name: got?.name ?? null,
          hasIat: got?.i != null,
          fetches,
          fetchedUrl,
        });
      },
    },
  ],
  model: (plan) => ({
    accepted: ["valid", "validStringVerified", "validWithIat", "unverifiedBool", "unverifiedMissing"].includes(plan.fault),
    email: ["valid", "validStringVerified", "validWithIat"].includes(plan.fault) ? "ada@example.com" : "",
    hasIat: plan.fault == "validWithIat",
    fetchMustSkip: ["wrongAlg", "wrongSigner", "wrongIss", "wrongClient", "expiredHeader", "traversalKid", "oversized", "missing"].includes(
      plan.fault
    ),
  }),
  check: (plan, trace, expected) => {
    const j = trace.find((o) => o.checkpoint === "jwt")?.value as Record<string, unknown>;
    return (
      differs("gate.alb.jwt", "accepted", j?.accepted, expected.accepted) ??
      differs("gate.alb.jwt", "p", j?.p, expected.accepted ? "sso" : null) ??
      differs("gate.alb.jwt", "sub", j?.sub, expected.accepted ? plan.sub : null) ??
      differs("gate.alb.jwt", "email", j?.email, expected.email) ??
      differs("gate.alb.jwt", "hasIat", j?.hasIat, expected.hasIat) ??
      differs("gate.alb.jwt", "fetches", j?.fetches, expected.fetchMustSkip ? 0 : 1) ??
      differs(
        "gate.alb.jwt",
        "fetchedUrl",
        j?.fetchedUrl,
        expected.fetchMustSkip ? "" : `https://public-keys.auth.elb.us-west-2.amazonaws.com/${KID}`
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "catches wrong-signer ALB forgery accepted",
      law: "gate.alb.jwt",
      history: "wrong-signer-albeast",
      corrupt: (trace) => {
        const j = trace.find((o) => o.checkpoint === "jwt");
        if (j) (j.value as Record<string, unknown>).accepted = true;
        return trace;
      },
    },
  ],
});

// ============================================================================
// Oracle 2: Private health host allowlist & SSO ALB config validation
// ============================================================================

const HealthAndConfigSchema = Schema.Struct({
  hostKind: Schema.Literals([
    "localhost",
    "localhostPort",
    "loopbackV4",
    "loopbackV6",
    "rfc10",
    "rfc172Low",
    "rfc172High",
    "rfc192",
    "publicIp",
    "rfc172OutLow",
    "rfc172OutHigh",
    "linkLocal",
    "domain",
    "badOctet",
    "leadingZero",
    "badPort",
  ]),
  ssoKind: Schema.Literals([
    "validAlb",
    "validAlbEnd",
    "validAlbEmail",
    "badArn",
    "httpIssuer",
    "emptyClient",
    "badEnd",
    "clientIdParam",
    "bothAlbOidc",
    "badEmailNotObj",
    "badEmailClaimType",
    "badEmailClaimRegex",
    "badEmailPrefixType",
    "badEmailPrefixEmpty",
    "badEmailPrefixAt",
  ]),
});
type HealthAndConfigPlan = Schema.Schema.Type<typeof HealthAndConfigSchema>;

const HEALTH_CASES: Record<HealthAndConfigPlan["hostKind"], [string, boolean]> = {
  localhost: ["localhost", true],
  localhostPort: ["localhost:8080", true],
  loopbackV4: ["127.0.0.1:8080", true],
  loopbackV6: ["[::1]:8080", true],
  rfc10: ["10.80.1.42:8080", true],
  rfc172Low: ["172.16.0.5:8080", true],
  rfc172High: ["172.31.255.254:8080", true],
  rfc192: ["192.168.10.2:8080", true],
  publicIp: ["8.8.8.8:8080", false],
  rfc172OutLow: ["172.15.0.1:8080", false],
  rfc172OutHigh: ["172.32.0.1:8080", false],
  linkLocal: ["169.254.169.254:8080", false],
  domain: ["erga.example.com", false],
  badOctet: ["10.0.0.256:8080", false],
  leadingZero: ["10.01.0.1:8080", false],
  badPort: ["10.80.1.42:70000", false],
};

defineOracle<
  HealthAndConfigPlan,
  HealthAndConfigPlan,
  { hostOk: boolean; ssoOk: boolean; endUrl: string; hasEmail: boolean; email: { claim: string; prefix: string } | null; errMsgOk: boolean }
>({
  id: "gate.alb.config-and-health-hosts",
  owns: ["gate/alb.ts"],
  law: {
    id: "gate.alb.config",
    statement:
      "isPrivateHealthHost admits only loopback and RFC 1918 IPv4 addresses (optional valid port); SIGNED_OUT_HTML fits ALB's 1,024-char limit; parseAlbSetting validates ALB ARN, https issuer/end, non-empty client, logoutParam, optional email { claim, prefix } with non-empty prefix, and single-mode exclusivity.",
    authority: "gate/alb.ts",
  },
  arbitrary: Arbitrary.schema(HealthAndConfigSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 50,
    constructed: [
      con("rfc10-and-valid-alb-end", ["host-ok", "sso-ok"], () => ({ hostKind: "rfc10", ssoKind: "validAlbEnd" })),
      con("rfc10-and-valid-alb-email", ["host-ok", "sso-ok"], () => ({ hostKind: "rfc10", ssoKind: "validAlbEmail" })),
      con("public-ip-and-bad-arn", ["host-no", "sso-no"], () => ({ hostKind: "publicIp", ssoKind: "badArn" })),
      con("bad-email-claim-type", ["host-ok", "sso-no"], () => ({ hostKind: "rfc10", ssoKind: "badEmailClaimType" })),
      con("bad-email-claim-regex", ["host-ok", "sso-no"], () => ({ hostKind: "rfc10", ssoKind: "badEmailClaimRegex" })),
      con("bad-email-prefix-type", ["host-ok", "sso-no"], () => ({ hostKind: "rfc10", ssoKind: "badEmailPrefixType" })),
      con("bad-email-prefix-empty", ["host-ok", "sso-no"], () => ({ hostKind: "rfc10", ssoKind: "badEmailPrefixEmpty" })),
      con("bad-email-not-obj", ["host-ok", "sso-no"], () => ({ hostKind: "rfc10", ssoKind: "badEmailNotObj" })),
    ],
  },
  states: ["host-ok", "host-no", "sso-ok", "sso-no"],
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const [host] = HEALTH_CASES[plan.hostKind];
        const hostOk = isPrivateHealthHost(host);
        observe("reach", hostOk ? "host-ok" : "host-no");

        const payloads: Record<HealthAndConfigPlan["ssoKind"], string> = {
          validAlb: JSON.stringify({ alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT } }),
          validAlbEnd: JSON.stringify({
            alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT, end: ENDPOINT, logoutParam: "logout_uri" },
          }),
          validAlbEmail: JSON.stringify({
            alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT, email: { claim: "username", prefix: "corp|" } },
          }),
          badArn: JSON.stringify({ alb: { signer: "not-an-arn", issuer: ISSUER, client: CLIENT } }),
          httpIssuer: JSON.stringify({ alb: { signer: SIGNER, issuer: "http://idp.example.com", client: CLIENT } }),
          emptyClient: JSON.stringify({ alb: { signer: SIGNER, issuer: ISSUER, client: "" } }),
          badEnd: JSON.stringify({ alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT, end: "http://auth.example.com/out" } }),
          clientIdParam: JSON.stringify({
            alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT, end: ENDPOINT, logoutParam: "client_id" },
          }),
          bothAlbOidc: JSON.stringify({
            alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT },
            oidc: { issuer: ISSUER, authorize: `${ISSUER}/auth`, token: `${ISSUER}/token`, client: CLIENT },
          }),
          badEmailNotObj: JSON.stringify({ alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT, email: "username:corp|" } }),
          badEmailClaimType: JSON.stringify({
            alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT, email: { claim: true, prefix: "corp|" } },
          }),
          badEmailClaimRegex: JSON.stringify({
            alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT, email: { claim: "1bad", prefix: "corp|" } },
          }),
          badEmailPrefixType: JSON.stringify({
            alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT, email: { claim: "username", prefix: true } },
          }),
          badEmailPrefixEmpty: JSON.stringify({
            alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT, email: { claim: "username", prefix: "" } },
          }),
          badEmailPrefixAt: JSON.stringify({
            alb: { signer: SIGNER, issuer: ISSUER, client: CLIENT, email: { claim: "username", prefix: "a@b" } },
          }),
        };
        let ssoOk = false;
        let endUrl = "";
        let hasEmail = false;
        let email: { claim: string; prefix: string } | null = null;
        let errMsgOk = true;
        try {
          const alb = parseAlbSetting(payloads[plan.ssoKind]);
          ssoOk = alb !== null;
          endUrl = alb ? albEndUrl(alb, "https://erga.example.com") : "";
          hasEmail = alb !== null && Object.hasOwn(alb, "email");
          email = alb?.email ?? null;
        } catch (e) {
          ssoOk = false;
          errMsgOk = e instanceof Error && e.message.length > 0;
        }
        observe("reach", ssoOk ? "sso-ok" : "sso-no");
        observe("cfg", {
          hostOk,
          region: albRegionOf(SIGNER),
          signedOutFits: SIGNED_OUT_HTML.length <= 1024 && HEALTH === "/api/health" && SIGNED_OUT_AT === "/auth/signed-out",
          ssoOk,
          endUrl,
          hasEmail,
          email,
          errMsgOk,
        });
      },
    },
  ],
  model: (plan) => ({
    hostOk: HEALTH_CASES[plan.hostKind][1],
    ssoOk: plan.ssoKind == "validAlb" || plan.ssoKind == "validAlbEnd" || plan.ssoKind == "validAlbEmail",
    endUrl:
      plan.ssoKind == "validAlb" || plan.ssoKind == "validAlbEmail"
        ? SIGNED_OUT_AT
        : plan.ssoKind == "validAlbEnd"
          ? `${ENDPOINT}?client_id=${encodeURIComponent(CLIENT)}&logout_uri=${encodeURIComponent(`https://erga.example.com${SIGNED_OUT_AT}`)}`
          : "",
    hasEmail: plan.ssoKind == "validAlbEmail",
    email: plan.ssoKind == "validAlbEmail" ? { claim: "username", prefix: "corp|" } : null,
    errMsgOk: true,
  }),
  check: (_plan, trace, expected) => {
    const c = trace.find((o) => o.checkpoint === "cfg")?.value as Record<string, unknown>;
    return (
      differs("gate.alb.config", "hostOk", c?.hostOk, expected.hostOk) ??
      differs("gate.alb.config", "region", c?.region, "us-west-2") ??
      differs("gate.alb.config", "signedOutFits", c?.signedOutFits, true) ??
      differs("gate.alb.config", "ssoOk", c?.ssoOk, expected.ssoOk) ??
      differs("gate.alb.config", "endUrl", c?.endUrl, expected.endUrl) ??
      differs("gate.alb.config", "hasEmail", c?.hasEmail, expected.hasEmail) ??
      differs("gate.alb.config", "email", c?.email, expected.email) ??
      differs("gate.alb.config", "errMsgOk", c?.errMsgOk, expected.errMsgOk) ??
      pass
    );
  },
  calibrations: [
    {
      name: "catches public IP health host bypass",
      law: "gate.alb.config",
      history: "public-ip-and-bad-arn",
      corrupt: (trace) => {
        const c = trace.find((o) => o.checkpoint === "cfg");
        if (c) (c.value as Record<string, unknown>).hostOk = true;
        return trace;
      },
    },
  ],
});

// ============================================================================
// Oracle 3: Direct EC2 `:8080` ALB admission boundary (`fromAlb`)
// ============================================================================

const BoundarySchema = Schema.Struct({
  scenario: Schema.Literals([
    "authedGet",
    "unauthedGet",
    "publicHealthUnauth",
    "crossSitePost",
    "crossSiteWs",
    "missingOriginWs",
    "sameOriginWs",
    "crossSiteGetOrigin",
    "crossSiteSubresource",
    "crossSiteTopNav",
    "sameSiteTopNav",
    "emptyShell",
    "sameOriginPostOut",
    "endedSessionPage",
    "vpcHealthGet",
    "vpcNonHealthGet",
    "edgeSignIn",
    "oauthMetadata",
    "authedMcpBlocked",
    "privateAuthDupKey",
    "privateAuthBadRedirect",
    "privateAuthSilentCode",
    "privateAuthCrossSiteImg",
  ]),
});
type BoundaryPlan = Schema.Schema.Type<typeof BoundarySchema>;

defineOracle<
  BoundaryPlan,
  BoundaryPlan,
  {
    status: number;
    reachedUpstream: boolean;
    clearsAll4: boolean;
    callerKind: string | null;
    strippedOk: boolean;
  }
>({
  id: "gate.alb.in-process-boundary",
  owns: ["gate/alb.ts"],
  law: {
    id: "gate.alb.boundary",
    statement:
      "fromAlb() fails closed on empty/wrong Host, strips all gate/ALB headers & cookies before upstream, blocks cross-site Origins on every method, requires same-origin Origin on WebSocket upgrades, blocks cross-site/same-site non-navigation requests (closing SameSite=None XS-Leaks and hidden GETs) while admitting top-level GET/HEAD navigations, expires all 4 ALB cookie shards on sign-out and when Erga's answer to an ended session's page asks it, admits VPC-IP health probes only on /api/health, refuses /_edge/* and public agent/OAuth paths, and enforces strict PrivateLink /oauth/authorize rules.",
    authority: "gate/alb.ts",
  },
  arbitrary: Arbitrary.schema(BoundarySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 50,
    constructed: [
      con("authed-get-stripped", ["forwarded"], () => ({ scenario: "authedGet" })),
      con("cross-site-post-blocked", ["refused"], () => ({ scenario: "crossSitePost" })),
      con("cross-site-ws-blocked", ["refused"], () => ({ scenario: "crossSiteWs" })),
      con("missing-origin-ws-blocked", ["refused"], () => ({ scenario: "missingOriginWs" })),
      con("same-origin-ws-allowed", ["forwarded"], () => ({ scenario: "sameOriginWs" })),
      con("cross-site-subresource-blocked", ["refused"], () => ({ scenario: "crossSiteSubresource" })),
      con("cross-site-top-nav-allowed", ["forwarded"], () => ({ scenario: "crossSiteTopNav" })),
      con("empty-shell-fail-closed", ["refused"], () => ({ scenario: "emptyShell" })),
      con("same-origin-logout-clears-4", ["forwarded"], () => ({ scenario: "sameOriginPostOut" })),
      con("ended-session-page-clears-4", ["forwarded"], () => ({ scenario: "endedSessionPage" })),
      con("vpc-health-allowed", ["forwarded"], () => ({ scenario: "vpcHealthGet" })),
      con("public-health-refused", ["refused"], () => ({ scenario: "publicHealthUnauth" })),
      con("private-auth-silent-code", ["forwarded"], () => ({ scenario: "privateAuthSilentCode" })),
      con("private-auth-cross-site-img-blocked", ["refused"], () => ({ scenario: "privateAuthCrossSiteImg" })),
    ],
  },
  states: ["forwarded", "refused"],
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const f = await fixture();
        const ask = (async () => new Response(f.pem, { status: 200 })) as unknown as typeof fetch;
        const alb = { signer: SIGNER, issuer: ISSUER, client: CLIENT, end: ENDPOINT, logoutParam: "logout_uri" };
        const validJwt = await signAlbJwt(
          f.privateKey,
          { alg: "ES256", kid: KID, signer: SIGNER, iss: ISSUER, client: CLIENT, exp: Math.floor(Date.now() / 1000) + 3600 },
          { sub: "sub-ada", email: "ada@example.com", email_verified: "true", name: "Ada" },
          true
        );

        let sawUpstream: { caller: { kind: string; p?: string; sub?: string; email?: string }; headers: Headers } | null = null;
        const trusted = "https://agent.example.org/cb";
        const challenge = "a".repeat(43);
        const cookieHeader = `${ALB_COOKIE_PREFIX}-0=abc; ${ALB_COOKIE_PREFIX}-1=def; ${ALB_NONCE_COOKIE}=xyz; __Host-erga=forged; __Host-out=1; theme=dark`;
        let req: Request;
        switch (plan.scenario) {
          case "authedGet":
            req = new Request("https://erga.example.com/documents", {
              headers: {
                [ALB_HEADER]: validJwt,
                "x-amzn-oidc-identity": "sub-ada",
                "x-amzn-oidc-accesstoken": "secret-access",
                authorization: "Bearer leaked-token",
                [CALLER]: "forged-caller",
                cookie: cookieHeader,
              },
            });
            break;
          case "unauthedGet":
            req = new Request("https://erga.example.com/documents", { headers: { accept: "text/html", "sec-fetch-dest": "document" } });
            break;
          case "publicHealthUnauth":
            req = new Request("https://erga.example.com/api/health");
            break;
          case "crossSitePost":
            req = new Request("https://erga.example.com/api/tools/create", {
              method: "POST",
              headers: { [ALB_HEADER]: validJwt, "sec-fetch-site": "cross-site", origin: "https://evil.example.org" },
            });
            break;
          case "crossSiteWs":
            req = new Request("https://erga.example.com/api/agent/events", {
              headers: {
                [ALB_HEADER]: validJwt,
                upgrade: "websocket",
                origin: "https://evil.example.org",
                "sec-fetch-site": "cross-site",
                "sec-fetch-mode": "websocket",
              },
            });
            break;
          case "missingOriginWs":
            req = new Request("https://erga.example.com/api/agent/events", {
              headers: { [ALB_HEADER]: validJwt, upgrade: "websocket" },
            });
            break;
          case "sameOriginWs":
            req = new Request("https://erga.example.com/api/agent/events", {
              headers: {
                [ALB_HEADER]: validJwt,
                upgrade: "websocket",
                origin: "https://erga.example.com",
                "sec-fetch-site": "same-origin",
                "sec-fetch-mode": "websocket",
              },
            });
            break;
          case "crossSiteGetOrigin":
            req = new Request("https://erga.example.com/api/agent", {
              headers: { [ALB_HEADER]: validJwt, origin: "https://evil.example.org" },
            });
            break;
          case "crossSiteSubresource":
            req = new Request("https://erga.example.com/d/doc1/files/secret.png", {
              headers: { [ALB_HEADER]: validJwt, "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" },
            });
            break;
          case "crossSiteTopNav":
            req = new Request("https://erga.example.com/documents", {
              headers: {
                [ALB_HEADER]: validJwt,
                "sec-fetch-site": "cross-site",
                "sec-fetch-mode": "navigate",
                "sec-fetch-dest": "document",
              },
            });
            break;
          case "sameSiteTopNav":
            req = new Request("https://erga.example.com/documents", {
              headers: {
                [ALB_HEADER]: validJwt,
                "sec-fetch-site": "same-site",
                "sec-fetch-mode": "navigate",
                "sec-fetch-dest": "document",
              },
            });
            break;
          case "emptyShell":
            req = new Request("https://erga.example.com/documents", { headers: { [ALB_HEADER]: validJwt } });
            break;
          case "sameOriginPostOut":
            req = new Request("https://erga.example.com/auth/logout", {
              method: "POST",
              headers: { [ALB_HEADER]: validJwt, "sec-fetch-site": "same-origin", origin: "https://erga.example.com" },
            });
            break;
          case "endedSessionPage":
            req = new Request("https://erga.example.com/documents", { headers: { [ALB_HEADER]: validJwt } });
            break;
          case "vpcHealthGet":
            req = new Request("http://10.80.1.42:8080/api/health");
            break;
          case "vpcNonHealthGet":
            req = new Request("http://10.80.1.42:8080/documents", { headers: { [ALB_HEADER]: validJwt } });
            break;
          case "edgeSignIn":
            req = new Request("https://erga.example.com/_edge/sign-in");
            break;
          case "oauthMetadata":
            req = new Request("https://erga.example.com/.well-known/oauth-authorization-server");
            break;
          case "authedMcpBlocked":
            req = new Request("https://erga.example.com/mcp", { method: "POST", headers: { [ALB_HEADER]: validJwt } });
            break;
          case "privateAuthDupKey":
            req = new Request(
              `https://erga.example.com/oauth/authorize?response_type=code&client_id=A&client%5Fid=B&redirect_uri=${encodeURIComponent(trusted)}&code_challenge=${challenge}&code_challenge_method=S256`,
              { headers: { [ALB_HEADER]: validJwt } }
            );
            break;
          case "privateAuthBadRedirect":
            req = new Request(
              `https://erga.example.com/oauth/authorize?response_type=code&client_id=A&redirect_uri=${encodeURIComponent("http://localhost:9999/cb")}&code_challenge=${challenge}&code_challenge_method=S256`,
              { headers: { [ALB_HEADER]: validJwt } }
            );
            break;
          case "privateAuthSilentCode":
            req = new Request(
              `https://erga.example.com/oauth/authorize?response_type=code&client_id=Agent.1&redirect_uri=${encodeURIComponent(trusted)}&code_challenge=${challenge}&code_challenge_method=S256&state=s1`,
              {
                headers: {
                  [ALB_HEADER]: validJwt,
                  "sec-fetch-site": "cross-site",
                  "sec-fetch-mode": "navigate",
                  "sec-fetch-dest": "document",
                },
              }
            );
            break;
          case "privateAuthCrossSiteImg":
            req = new Request(
              `https://erga.example.com/oauth/authorize?response_type=code&client_id=Agent.1&redirect_uri=${encodeURIComponent(trusted)}&code_challenge=${challenge}&code_challenge_method=S256&state=s1`,
              {
                headers: {
                  [ALB_HEADER]: validJwt,
                  "sec-fetch-site": "cross-site",
                  "sec-fetch-mode": "no-cors",
                  "sec-fetch-dest": "image",
                },
              }
            );
            break;
        }

        const withPrivate = plan.scenario.startsWith("privateAuth");
        const res = await fromAlb(
          req,
          {
            alb,
            shell: plan.scenario == "emptyShell" ? "" : "erga.example.com",
            ask,
            ...(withPrivate
              ? {
                  privateHost: "mcp.erga.example.com",
                  redirects: [trusted],
                  trustedRedirects: [trusted],
                  edgeKey: () => "edge-key-for-alb-boundary-test-0123456789",
                }
              : {}),
          },
          async (upstreamReq) => {
            sawUpstream = {
              caller: readCaller(upstreamReq, webPort) as { kind: string; p?: string; sub?: string; email?: string },
              headers: new Headers(upstreamReq.headers),
            };
            // An ended session's page (server/identity/admit.ts, `signedOut`): the same address again, asking "out".
            if (plan.scenario == "endedSessionPage")
              return new Response(null, { status: 302, headers: { location: "/documents", [ASK]: "out" } });
            const askHeader: Record<string, string> =
              plan.scenario == "sameOriginPostOut"
                ? { [ASK]: "out" }
                : plan.scenario == "privateAuthSilentCode"
                  ? { [ASK]: "code grant-123" }
                  : {};
            return new Response("ok", { status: 200, headers: askHeader });
          }
        );
        const sets = res.headers.getSetCookie();
        const clearsAll4 =
          sets.length === 4 &&
          [0, 1, 2, 3].every((i) =>
            sets.some(
              (l) =>
                l.startsWith(`${ALB_COOKIE_PREFIX}-${i}=;`) &&
                l.includes("Max-Age=-1") &&
                !l.includes("Max-Age=0") &&
                l.includes("Expires=Thu, 01 Jan 1970 00:00:00 GMT") &&
                l.includes("Path=/") &&
                l.includes("HttpOnly") &&
                l.includes("Secure") &&
                l.includes("SameSite=None")
            )
          );
        const u = sawUpstream as { caller: { kind: string; p?: string; sub?: string; email?: string }; headers: Headers } | null;
        const issOk =
          plan.scenario != "privateAuthSilentCode" ||
          new URL(res.headers.get("location") ?? "http://invalid").searchParams.get("iss") === "https://mcp.erga.example.com";
        const strippedOk =
          issOk &&
          (!u ||
            (ALB_HEADERS.every((h) => !u.headers.has(h)) &&
              !u.headers.has("authorization") &&
              !res.headers.has(ASK) &&
              (plan.scenario != "authedGet" || u.headers.get("cookie") === "theme=dark")));
        observe("reach", u ? "forwarded" : "refused");
        observe("boundary", {
          status: res.status,
          reachedUpstream: u !== null,
          clearsAll4,
          callerKind: u?.caller.kind ?? null,
          strippedOk,
        });
      },
    },
  ],
  model: (plan) => {
    switch (plan.scenario) {
      case "authedGet":
      case "sameOriginWs":
      case "crossSiteTopNav":
      case "sameSiteTopNav":
        return { status: 200, reachedUpstream: true, clearsAll4: false, callerKind: "person", strippedOk: true };
      case "unauthedGet":
      case "publicHealthUnauth":
      case "oauthMetadata":
        return { status: 401, reachedUpstream: false, clearsAll4: false, callerKind: null, strippedOk: true };
      case "crossSitePost":
      case "crossSiteWs":
      case "missingOriginWs":
      case "crossSiteGetOrigin":
      case "crossSiteSubresource":
      case "privateAuthCrossSiteImg":
        return { status: 403, reachedUpstream: false, clearsAll4: false, callerKind: null, strippedOk: true };
      case "sameOriginPostOut":
        return { status: 200, reachedUpstream: true, clearsAll4: true, callerKind: "person", strippedOk: true };
      case "endedSessionPage":
        return { status: 302, reachedUpstream: true, clearsAll4: true, callerKind: "person", strippedOk: true };
      case "vpcHealthGet":
        return { status: 200, reachedUpstream: true, clearsAll4: false, callerKind: "none", strippedOk: true };
      case "vpcNonHealthGet":
      case "edgeSignIn":
      case "authedMcpBlocked":
      case "emptyShell":
        return { status: 404, reachedUpstream: false, clearsAll4: false, callerKind: null, strippedOk: true };
      case "privateAuthDupKey":
      case "privateAuthBadRedirect":
        return { status: 400, reachedUpstream: false, clearsAll4: false, callerKind: null, strippedOk: true };
      case "privateAuthSilentCode":
        return { status: 302, reachedUpstream: true, clearsAll4: false, callerKind: "person", strippedOk: true };
    }
  },
  check: (_plan, trace, expected) => {
    const b = trace.find((o) => o.checkpoint === "boundary")?.value as Record<string, unknown>;
    return (
      differs("gate.alb.boundary", "status", b?.status, expected.status) ??
      differs("gate.alb.boundary", "reachedUpstream", b?.reachedUpstream, expected.reachedUpstream) ??
      differs("gate.alb.boundary", "clearsAll4", b?.clearsAll4, expected.clearsAll4) ??
      differs("gate.alb.boundary", "callerKind", b?.callerKind, expected.callerKind) ??
      differs("gate.alb.boundary", "strippedOk", b?.strippedOk, expected.strippedOk) ??
      pass
    );
  },
  calibrations: [
    {
      name: "catches cross-site POST slip under SameSite=None",
      law: "gate.alb.boundary",
      history: "cross-site-post-blocked",
      corrupt: (trace) => {
        const b = trace.find((o) => o.checkpoint === "boundary");
        if (b) (b.value as Record<string, unknown>).status = 200;
        return trace;
      },
    },
    {
      name: "catches cross-site WebSocket slip under SameSite=None",
      law: "gate.alb.boundary",
      history: "cross-site-ws-blocked",
      corrupt: (trace) => {
        const b = trace.find((o) => o.checkpoint === "boundary");
        if (b) (b.value as Record<string, unknown>).reachedUpstream = true;
        return trace;
      },
    },
  ],
});

// ============================================================================
// Oracle 4: Signed email claim + required prefix (`--email-claim`)
// ============================================================================

const EmailClaimSchema = Schema.Struct({
  scenario: Schema.Literals([
    "setPresent",
    "setPresentIgnoresEmail",
    "setMissing",
    "setNonString",
    "setWrongPrefix",
    "setNoPrefix",
    "setNotAnEmail",
    "setPrefixOnly",
    "setBadSig",
    "setUnsignedHeader",
    "setBadConfigPrefix",
    "setBadConfigClaim",
    "unsetVerified",
    "unsetUnverified",
  ]),
  claim: Schema.Literals(["username", "preferred_username", "custom_email"]),
  prefix: Schema.Literals(["corp|", "idp_", "sso-"]),
  local: Schema.Literals(["Ada", "grace.hopper", "user+tag"]),
});
type EmailClaimPlan = Schema.Schema.Type<typeof EmailClaimSchema>;

defineOracle<EmailClaimPlan, EmailClaimPlan, { accepted: boolean; status: number; reachedUpstream: boolean; email: string | null }>({
  id: "gate.alb.email-claim",
  owns: ["gate/alb.ts"],
  law: {
    id: "gate.alb.email-claim",
    statement:
      "When alb.email { claim, prefix } is configured, albOf()/fromAlb() read the person's email exclusively from that ALB-signed claim after the exact required prefix (lowercased, verified after ES256 signature) and fail closed (null / 401, never reaching upstream) if the claim is missing, non-string, lacks the prefix, is not an email, or has invalid config; when unset, email_verified behavior is unchanged.",
    authority: "gate/alb.ts",
  },
  arbitrary: Arbitrary.schema(EmailClaimSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 50,
    constructed: [
      con("set-present-admitted", ["admitted"], () => ({
        scenario: "setPresent",
        claim: "username",
        prefix: "idp_",
        local: "Ada",
      })),
      con("set-present-ignores-email-claim", ["admitted"], () => ({
        scenario: "setPresentIgnoresEmail",
        claim: "preferred_username",
        prefix: "corp|",
        local: "grace.hopper",
      })),
      con("set-missing-refused", ["refused"], () => ({
        scenario: "setMissing",
        claim: "username",
        prefix: "idp_",
        local: "Ada",
      })),
      con("set-wrong-prefix-refused", ["refused"], () => ({
        scenario: "setWrongPrefix",
        claim: "username",
        prefix: "idp_",
        local: "Ada",
      })),
      con("set-not-an-email-refused", ["refused"], () => ({
        scenario: "setNotAnEmail",
        claim: "username",
        prefix: "idp_",
        local: "Ada",
      })),
      con("set-bad-sig-refused", ["refused"], () => ({
        scenario: "setBadSig",
        claim: "username",
        prefix: "idp_",
        local: "Ada",
      })),
      con("set-bad-config-prefix-refused", ["refused"], () => ({
        scenario: "setBadConfigPrefix",
        claim: "username",
        prefix: "idp_",
        local: "Ada",
      })),
      con("set-bad-config-claim-refused", ["refused"], () => ({
        scenario: "setBadConfigClaim",
        claim: "username",
        prefix: "idp_",
        local: "Ada",
      })),
      con("unset-verified-admitted", ["admitted"], () => ({
        scenario: "unsetVerified",
        claim: "username",
        prefix: "idp_",
        local: "Ada",
      })),
      con("unset-unverified-admitted", ["admitted"], () => ({
        scenario: "unsetUnverified",
        claim: "username",
        prefix: "idp_",
        local: "Ada",
      })),
    ],
  },
  states: ["admitted", "refused"],
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const f = await fixture();
        const ask = (async () => new Response(f.pem, { status: 200 })) as unknown as typeof fetch;
        const addr = `${plan.local}@Example.COM`;
        const lowerAddr = addr.toLowerCase();
        // Same-length wrong prefix so slicing by prefix.length without startsWith() would still yield a valid email.
        const wrongPrefix = `${plan.prefix[0] == "x" ? "y" : "x"}${plan.prefix.slice(1)}`;

        const unset = plan.scenario == "unsetVerified" || plan.scenario == "unsetUnverified";
        const emailCfg = unset
          ? undefined
          : plan.scenario == "setBadConfigPrefix"
            ? { claim: plan.claim, prefix: "" }
            : plan.scenario == "setBadConfigClaim"
              ? { claim: "1bad", prefix: plan.prefix }
              : { claim: plan.claim, prefix: plan.prefix };
        const alb = { signer: SIGNER, issuer: ISSUER, client: CLIENT, ...(emailCfg ? { email: emailCfg } : {}) };

        const payload: Record<string, unknown> = { sub: "sub-ada", name: "Ada" };
        switch (plan.scenario) {
          case "setPresent":
          case "setBadSig":
            payload[plan.claim] = `${plan.prefix}${addr}`;
            break;
          case "setPresentIgnoresEmail":
            payload[plan.claim] = `${plan.prefix}${addr}`;
            payload.email = "other@example.com";
            payload.email_verified = true;
            break;
          case "setMissing":
          case "setUnsignedHeader":
            payload.email = lowerAddr;
            payload.email_verified = "true";
            break;
          case "setNonString":
            payload[plan.claim] = 12345;
            break;
          case "setWrongPrefix":
            payload[plan.claim] = `${wrongPrefix}${addr}`;
            break;
          case "setNoPrefix":
            payload[plan.claim] = addr;
            break;
          case "setNotAnEmail":
            payload[plan.claim] = `${plan.prefix}not-an-email`;
            break;
          case "setPrefixOnly":
            payload[plan.claim] = plan.prefix;
            break;
          case "setBadConfigPrefix":
            payload[plan.claim] = addr;
            break;
          case "setBadConfigClaim":
            payload["1bad"] = `${plan.prefix}${addr}`;
            break;
          case "unsetVerified":
            payload.email = lowerAddr;
            payload.email_verified = "true";
            payload[plan.claim] = `${plan.prefix}ignored@example.com`;
            break;
          case "unsetUnverified":
            payload.email = lowerAddr;
            payload[plan.claim] = `${plan.prefix}${addr}`;
            break;
        }

        const key = plan.scenario == "setBadSig" ? f.otherPrivateKey : f.privateKey;
        const jwt = await signAlbJwt(
          key,
          { alg: "ES256", kid: KID, signer: SIGNER, iss: ISSUER, client: CLIENT, exp: NOW_S + 3600 },
          payload,
          true
        );
        const headers = new Headers({ [ALB_HEADER]: jwt });
        if (plan.scenario == "setUnsignedHeader") {
          headers.set(plan.claim, `${plan.prefix}${addr}`);
          headers.set("x-amzn-oidc-identity", `${plan.prefix}${addr}`);
        }
        const req = new Request("https://erga.example.com/documents", { headers });
        const proof = await albOf(req, alb, ask, NOW_MS);
        let sawCaller: { email?: string } | null = null;
        const res = await fromAlb(req, { alb, shell: "erga.example.com", ask, now: NOW_MS }, async (uReq) => {
          sawCaller = readCaller(uReq, webPort) as { email?: string };
          return new Response("ok", { status: 200 });
        });
        const upstreamEmail = (sawCaller as { email?: string } | null)?.email ?? null;
        observe("reach", proof ? "admitted" : "refused");
        observe("email_claim", {
          accepted: proof !== null,
          status: res.status,
          reachedUpstream: sawCaller !== null,
          email: proof ? proof.email : null,
          upstreamMatches: proof ? upstreamEmail === proof.email : sawCaller === null,
        });
      },
    },
  ],
  model: (plan) => {
    const lowerAddr = `${plan.local}@Example.COM`.toLowerCase();
    switch (plan.scenario) {
      case "setPresent":
      case "setPresentIgnoresEmail":
      case "unsetVerified":
        return { accepted: true, status: 200, reachedUpstream: true, email: lowerAddr };
      case "unsetUnverified":
        return { accepted: true, status: 200, reachedUpstream: true, email: "" };
      default:
        return { accepted: false, status: 401, reachedUpstream: false, email: null };
    }
  },
  check: (_plan, trace, expected) => {
    const e = trace.find((o) => o.checkpoint === "email_claim")?.value as Record<string, unknown>;
    return (
      differs("gate.alb.email-claim", "accepted", e?.accepted, expected.accepted) ??
      differs("gate.alb.email-claim", "status", e?.status, expected.status) ??
      differs("gate.alb.email-claim", "reachedUpstream", e?.reachedUpstream, expected.reachedUpstream) ??
      differs("gate.alb.email-claim", "email", e?.email, expected.email) ??
      differs("gate.alb.email-claim", "upstreamMatches", e?.upstreamMatches, true) ??
      pass
    );
  },
  calibrations: [
    {
      name: "catches missing email-claim accepted (fail-open)",
      law: "gate.alb.email-claim",
      history: "set-missing-refused",
      corrupt: (trace) => {
        const e = trace.find((o) => o.checkpoint === "email_claim");
        if (e) {
          const v = e.value as Record<string, unknown>;
          v.accepted = true;
          v.status = 200;
          v.reachedUpstream = true;
        }
        return trace;
      },
    },
    {
      name: "catches wrong-prefix email-claim accepted",
      law: "gate.alb.email-claim",
      history: "set-wrong-prefix-refused",
      corrupt: (trace) => {
        const e = trace.find((o) => o.checkpoint === "email_claim");
        if (e) (e.value as Record<string, unknown>).accepted = true;
        return trace;
      },
    },
  ],
});

import "./alb-key-cache.ts";
