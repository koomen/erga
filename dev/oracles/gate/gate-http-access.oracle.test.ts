// Hardening Erga Oracle for Gate edge contracts, crypto boundaries, Access JWKS/JWT,
// OAuth DCR/metadata/token wire format, and Core cookie/IdP/framing invariants.

import { Arbitrary, Schema } from "effect";
import { accessCaller, accessOf } from "../../../gate/access.ts";
import { type Config, open, type Port, type Req, SIGN_IN_DAYS } from "../../../gate/core.ts";
import {
  cookie,
  each,
  elsewhere,
  gone,
  hop,
  HOUR,
  isContent,
  isPage,
  local,
  MEMBER,
  onContent,
  parseForm,
  respond,
  seal,
  SHELL_MEMBER,
  STATE,
  withQuery,
} from "../../../gate/http.ts";
import { CLOCK_SKEW_MS } from "../../../gate/oidc.ts";
import { webPort } from "../../../gate/port.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { BASE_NOW_MS, makeReq as mkBaseReq } from "./harness.ts";

const BASE_NOW_S = Math.floor(BASE_NOW_MS / 1000);
const makePort = (denied?: ReadonlySet<string>): Port => ({
  ...webPort,
  denied: denied ? (sub, p) => denied.has(`${p}:${sub}`) : undefined,
});
const makeReq = (overrides: Partial<Req> = {}): Req => mkBaseReq({ host: "erga.example.com", path: "/", ...overrides });

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

const makeCfg = (overrides: Partial<Config> = {}): Config => ({
  key: "k".repeat(32),
  shell: "erga.example.com",
  content: "docs.example.org",
  https: true,
  open: false,
  idp: {
    sso: {
      authorize: "https://idp.example.com/auth",
      client: "client-1",
      scope: "openid email profile",
    },
  },
  agents: "oauth",
  ...overrides,
});

// ============================================================================
// Oracle 1: gate/http.ts exact wire, cookie, escaping, boundary & CSRF rules
// ============================================================================

const HttpCaseSchema = Schema.Struct({
  https: Schema.Boolean,
  site: Schema.Literals(["Lax", "None"]),
  withDomain: Schema.Boolean,
  withTag: Schema.Boolean,
  age: Schema.Literals([-5, 0, 60]),
});
type HttpCase = typeof HttpCaseSchema.Type;

defineOracle<HttpCase>({
  id: "gate.http-wire-and-cookie-boundaries",
  owns: ["gate/http.ts"],
  law: {
    id: "gate.http-wire",
    statement:
      "open/each/gone enforce exact 4096-byte length, 3-part format, MAC, and strict expiry; cookie sets exact Secure/SameSite/Partitioned/Domain/Max-Age flags; isContent excludes shell; local/onContent enforce 1400-byte limits; respond/hop set exact headers and HTML escaping; elsewhere/isPage enforce exact Fetch Metadata rules.",
    authority: "gate/http.ts",
  },
  arbitrary: Arbitrary.schema(HttpCaseSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 24,
    constructed: [
      con("https-none-partitioned", ["cookie-https-none", "wire-boundaries"], () => ({
        https: true,
        site: "None",
        withDomain: true,
        withTag: true,
        age: 60,
      })),
      con("http-none-downgraded-lax", ["cookie-http-lax", "wire-boundaries"], () => ({
        https: false,
        site: "None",
        withDomain: false,
        withTag: false,
        age: -5,
      })),
      con("https-lax-no-partitioned", ["cookie-https-lax", "wire-boundaries"], () => ({
        https: true,
        site: "Lax",
        withDomain: false,
        withTag: false,
        age: 0,
      })),
    ],
  },
  states: ["cookie-https-none", "cookie-http-lax", "cookie-https-lax", "wire-boundaries"],
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(h, observe) {
        const port = makePort();
        const key = "k".repeat(32);
        const now = BASE_NOW_S;
        const cfg = makeCfg({
          https: h.https,
          tag: h.withTag ? "_dev" : undefined,
        });

        // 1. cookie() exact flags
        const domain = h.withDomain ? "erga.example.com:4400" : undefined;
        const rawCookie = cookie(cfg, "c1", "val", h.age, h.site, domain);
        const frame = h.site === "None" && h.https;
        const expectedCookie =
          `c1=val; Path=/; Max-Age=${Math.max(0, Math.floor(h.age))}; HttpOnly` +
          (h.withDomain ? "; Domain=erga.example.com" : "") +
          (h.https ? "; Secure" : "") +
          `; SameSite=${frame ? "None" : "Lax"}` +
          (frame ? "; Partitioned" : "");
        observe("reach", frame ? "cookie-https-none" : h.https ? "cookie-https-lax" : "cookie-http-lax");

        // 2. open / each / gone exact boundaries
        const valid = await seal(port, key, "s", { sub: "a" }, now + 1);
        const atNow = await seal(port, key, "s", { sub: "a" }, now);
        const parts = valid.split(".");
        const badMac = `${parts[0]}.${parts[1]}.${parts[2]!.slice(0, -1)}${parts[2]!.endsWith("a") ? "b" : "a"}`;
        // Exact 4096 vs 4097 length boundary for open()
        const pad4096 = await seal(port, key, "s", { x: "a".repeat(3000) }, now + 10);
        const targetPad = 4096 - pad4096.length;
        const exact4096 = await seal(port, key, "s", { x: "a".repeat(3000 + Math.floor((targetPad * 3) / 4)) }, now + 10);
        // Build exact 4096-char and 4097-char valid sealed tokens by adjusting x length
        let exactLen = exact4096;
        let xLen = 3000 + Math.floor((targetPad * 3) / 4);
        while (exactLen.length < 4096) {
          xLen++;
          exactLen = await seal(port, key, "s", { x: "a".repeat(xLen) }, now + 10);
        }
        while (exactLen.length > 4096) {
          xLen--;
          exactLen = await seal(port, key, "s", { x: "a".repeat(xLen) }, now + 10);
        }
        const over4096 = await seal(port, key, "s", { x: "a".repeat(xLen + 2) }, now + 10);
        // Non-object JSON or non-numeric e with valid MAC
        const nullBody = `s.${port.enc("null")}`;
        const nullTok = `${nullBody}.${await port.hmac(key, nullBody)}`;
        const badEBody = `s.${port.enc(JSON.stringify({ e: "9999999999" }))}`;
        const badETok = `${badEBody}.${await port.hmac(key, badEBody)}`;

        const openChecks = {
          empty: (await open(port, key, "s", "", now)) === null,
          undef: (await open(port, key, "s", undefined, now)) === null,
          exact4096LenOk: exactLen.length === 4096 && (await open(port, key, "s", exactLen, now)) !== null,
          over4096Rejected: over4096.length > 4096 && (await open(port, key, "s", over4096, now)) === null,
          twoParts: (await open(port, key, "s", "s.abc", now)) === null,
          fourParts: (await open(port, key, "s", `${valid}.extra`, now)) === null,
          wrongKind: (await open(port, key, "m", valid, now)) === null,
          emptyPayload: (await open(port, key, "s", `s..${parts[2]}`, now)) === null,
          emptyMac: (await open(port, key, "s", `s.${parts[1]}.`, now)) === null,
          badMac: (await open(port, key, "s", badMac, now)) === null,
          nullJson: (await open(port, key, "s", nullTok, now)) === null,
          stringE: (await open(port, key, "s", badETok, now)) === null,
          exactNowRejected: (await open(port, key, "s", atNow, now)) === null,
          futureAccepted: (await open(port, key, "s", valid, now)) !== null,
        };
        const eachNone = (await each(port, key, "s", ["bad1", "bad2"], now)) === null;
        const eachSecond = (await each(port, key, "s", ["bad1", valid], now)) !== null;
        const noDenyPort: Port = { hmac: port.hmac, sha256: port.sha256, enc: port.enc, dec: port.dec };
        const goneWithoutHook = (await gone(noDenyPort, { p: "sso", sub: "u1" })) === false;
        const goneWithHook = (await gone(makePort(new Set(["sso:u1"])), { p: "sso", sub: "u1" })) === true;

        // 3. isContent, cookie names, withQuery, local, onContent
        const nestedCfg = makeCfg({ shell: "app.docs.example.org", content: "docs.example.org" });
        const sameCfg = makeCfg({ shell: "erga.example.com", content: "pages.erga.example.com", tag: h.withTag ? "_t" : undefined });
        const hostChecks = {
          shellNotContent: isContent(nestedCfg.shell, nestedCfg) === false,
          validContent: isContent("doc1.docs.example.org", nestedCfg) === true,
          badLabelRejected: isContent("BAD_LABEL.docs.example.org", nestedCfg) === false,
          wrongSuffixRejected: isContent("doc1.other.org", nestedCfg) === false,
          stateName: STATE(cfg) === `${h.https ? "__Host-" : ""}signin${h.withTag ? "_dev" : ""}`,
          shellMemberSameSite: SHELL_MEMBER(sameCfg) === MEMBER(sameCfg),
          shellMemberCrossSite: SHELL_MEMBER(cfg) === `${h.https ? "__Host-" : ""}vouch${h.withTag ? "_dev" : ""}`,
        };

        const qChecks = {
          emptyQuery: withQuery("/p", {}) === "/p",
          firstQuery: withQuery("/p", { a: "1" }) === "/p?a=1",
          appendQuery: withQuery("/p?x=0", { a: "1" }) === "/p?x=0&a=1",
          local1400Ok: local(`/${"a".repeat(1399)}`) === `/${"a".repeat(1399)}`,
          local1401Clamped: local(`/${"a".repeat(1400)}`) === "/",
          localEmpty: local("") === "/",
          localUndef: local(undefined) === "/",
          onContent1400Ok: (() => {
            const base = `${h.https ? "https" : "http"}://doc1.${cfg.content}/`;
            return onContent(base + "a".repeat(1400 - base.length), cfg) === true;
          })(),
          onContent1401Rejected: (() => {
            const base = `${h.https ? "https" : "http"}://doc1.${cfg.content}/`;
            return onContent(base + "a".repeat(1401 - base.length), cfg) === false;
          })(),
        };

        // 4. respond, hop escaping, elsewhere, isPage
        const rPlain = respond(200);
        const rBody = respond(200, "ok");
        const rHop = hop(cfg, 'https://a.example.com/?x=1&y="2"<3>');
        const respChecks = {
          plainCt: rPlain.do === "respond" && rPlain.headers["content-type"] === "text/plain; charset=utf-8",
          plainNosniff: rPlain.do === "respond" && rPlain.headers["x-content-type-options"] === "nosniff",
          plainEmptyBody: rPlain.do === "respond" && rPlain.body === "",
          nonEmptyBody: rBody.do === "respond" && rBody.body === "ok",
          hopCt: rHop.do === "respond" && rHop.headers["content-type"] === "text/html; charset=utf-8",
          hopEscaped:
            rHop.do === "respond" &&
            rHop.body.includes("https://a.example.com/?x=1&amp;y=&quot;2&quot;&lt;3>") &&
            !rHop.body.includes('="2"<3>'),
        };

        const csrfChecks = {
          sameOriginAllowed:
            elsewhere(makeReq({ method: "POST", host: cfg.shell, headers: { "sec-fetch-site": "same-origin" } }), cfg) === false,
          noneAllowed: elsewhere(makeReq({ method: "POST", host: cfg.shell, headers: { "sec-fetch-site": "none" } }), cfg) === false,
          crossSiteBlocked:
            elsewhere(makeReq({ method: "POST", host: cfg.shell, headers: { "sec-fetch-site": "cross-site" } }), cfg) === true,
          noHeadersAllowed: elsewhere(makeReq({ method: "POST", host: cfg.shell, headers: {} }), cfg) === false,
          sameOriginHeaderAllowed:
            elsewhere(
              makeReq({ method: "POST", host: cfg.shell, headers: { origin: `${h.https ? "https" : "http"}://${cfg.shell}` } }),
              cfg
            ) === false,
          crossOriginHeaderBlocked:
            elsewhere(makeReq({ method: "POST", host: cfg.shell, headers: { origin: "https://evil.example.net" } }), cfg) === true,
          isPagePostFalse: isPage(makeReq({ method: "POST", headers: { "sec-fetch-dest": "document" } })) === false,
          isPageEmptyNoAcceptFalse: isPage(makeReq({ method: "GET", headers: { "sec-fetch-dest": "empty" } })) === false,
          isPageEmptyJsonFalse:
            isPage(makeReq({ method: "GET", headers: { "sec-fetch-dest": "empty", accept: "application/json" } })) === false,
          isPageEmptyHtmlTrue: isPage(makeReq({ method: "GET", headers: { "sec-fetch-dest": "empty", accept: "text/html" } })) === true,
          isPageNavigateTrue: isPage(makeReq({ method: "GET", headers: { "sec-fetch-mode": "navigate" } })) === true,
          parseFormExact:
            JSON.stringify(parseForm("flag&a=1+2&a=dup&=ignored&k+1=v+1")) === JSON.stringify({ flag: "", a: "1 2", "k 1": "v 1" }),
        };

        observe("reach", "wire-boundaries");
        observe("result", {
          cookieMatch: rawCookie === expectedCookie,
          openChecks,
          eachNone,
          eachSecond,
          goneWithoutHook,
          goneWithHook,
          hostChecks,
          qChecks,
          respChecks,
          csrfChecks,
        });
      },
    },
  ],
  model: () => ({
    cookieMatch: true,
    openChecks: {
      empty: true,
      undef: true,
      exact4096LenOk: true,
      over4096Rejected: true,
      twoParts: true,
      fourParts: true,
      wrongKind: true,
      emptyPayload: true,
      emptyMac: true,
      badMac: true,
      nullJson: true,
      stringE: true,
      exactNowRejected: true,
      futureAccepted: true,
    },
    eachNone: true,
    eachSecond: true,
    goneWithoutHook: true,
    goneWithHook: true,
    hostChecks: {
      shellNotContent: true,
      validContent: true,
      badLabelRejected: true,
      wrongSuffixRejected: true,
      stateName: true,
      shellMemberSameSite: true,
      shellMemberCrossSite: true,
    },
    qChecks: {
      emptyQuery: true,
      firstQuery: true,
      appendQuery: true,
      local1400Ok: true,
      local1401Clamped: true,
      localEmpty: true,
      localUndef: true,
      onContent1400Ok: true,
      onContent1401Rejected: true,
    },
    respChecks: {
      plainCt: true,
      plainNosniff: true,
      plainEmptyBody: true,
      nonEmptyBody: true,
      hopCt: true,
      hopEscaped: true,
    },
    csrfChecks: {
      sameOriginAllowed: true,
      noneAllowed: true,
      crossSiteBlocked: true,
      noHeadersAllowed: true,
      sameOriginHeaderAllowed: true,
      crossOriginHeaderBlocked: true,
      isPagePostFalse: true,
      isPageEmptyNoAcceptFalse: true,
      isPageEmptyJsonFalse: true,
      isPageEmptyHtmlTrue: true,
      isPageNavigateTrue: true,
      parseFormExact: true,
    },
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("gate.http-wire", "result", obs, expected) ?? pass;
  },
  determinism: true,
  calibrations: [
    {
      name: "catches-missing-partitioned-cookie",
      law: "gate.http-wire",
      history: "https-none-partitioned",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), cookieMatch: false } } : o
        ),
    },
  ],
});

// ============================================================================
// Oracle 2: gate/access.ts exact JWT/JWKS cache, clock skew, claims & caller
// ============================================================================

interface TestKey {
  kid: string;
  priv: CryptoKey;
  pubJwk: JsonWebKey & { kid: string };
}

let rsaPairPromise: Promise<[TestKey, TestKey]> | null = null;
function getRsaPair(): Promise<[TestKey, TestKey]> {
  if (!rsaPairPromise) {
    rsaPairPromise = Promise.all(
      (["ak1", "ak2"] as const).map(async (kid) => {
        const kp = (await crypto.subtle.generateKey(
          { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
          true,
          ["sign", "verify"]
        )) as CryptoKeyPair;
        const pub = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey;
        return { kid, priv: kp.privateKey, pubJwk: { ...pub, kid, alg: "RS256", use: "sig" } };
      })
    ) as Promise<[TestKey, TestKey]>;
  }
  return rsaPairPromise;
}

const b64u = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
async function signJwt(kp: TestKey, head: Record<string, unknown>, body: Record<string, unknown>): Promise<string> {
  const h = b64u(head);
  const b = b64u(body);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.priv, new TextEncoder().encode(`${h}.${b}`));
  return `${h}.${b}.${Buffer.from(sig).toString("base64url")}`;
}

let accessRunSeq = 0;

defineOracle<string>({
  id: "gate.access-jwt-jwks-and-caller-boundaries",
  owns: ["gate/access.ts"],
  law: {
    id: "gate.access-boundaries",
    statement:
      "accessCaller preserves provider 'access', defaults hours/iat properly, and distinguishes agent vs person; accessOf strictly enforces 8192-byte cap, 3-part JWS, RS256 signature, aud string/array, exp/nbf skew boundaries, email/name/iat/oauth typing, and JWKS 60s/1h cache + clock rollback + stale fallback.",
    authority: "gate/access.ts",
  },
  states: ["access-caller-exact", "access-jwt-boundaries", "access-jwks-cache"],
  histories: {
    fixed: [
      { name: "access-all-boundaries", history: "all", enters: ["access-caller-exact", "access-jwt-boundaries", "access-jwks-cache"] },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(_h, observe) {
        const [k1, k2] = await getRsaPair();
        const nowMs = BASE_NOW_MS;
        const nowS = BASE_NOW_S;
        const aud = "aud-tag-1";
        const seq = ++accessRunSeq;

        // 1. accessCaller exact fields
        const cfgDefault = makeCfg({ idp: "access", hours: undefined });
        const cfgShort = makeCfg({ idp: "access", hours: 2 });
        const reqNoI = makeReq({
          host: cfgDefault.shell,
          now: nowMs,
          access: { p: "access", sub: "u1", email: "u1@example.com", name: "U1", e: nowS + 100 * 86400 },
        });
        const reqWithI = makeReq({
          host: cfgShort.shell,
          now: nowMs,
          access: { p: "access", sub: "u1", email: "u1@example.com", name: "U1", i: nowMs - 5000, e: nowS + 100 * 86400 },
        });
        const reqAgent = makeReq({
          host: cfgDefault.shell,
          now: nowMs,
          access: { p: "access", sub: "u1", email: "", name: "", e: nowS + 60, oauthClient: "cid-1" },
        });
        const reqExactExp = makeReq({
          host: cfgDefault.shell,
          now: nowMs,
          access: { p: "access", sub: "u1", email: "", name: "", e: nowS },
        });

        const cDefault = accessCaller(reqNoI, cfgDefault, nowS);
        const cShort = accessCaller(reqWithI, cfgShort, nowS);
        const cAgent = accessCaller(reqAgent, cfgDefault, nowS);
        const cExp = accessCaller(reqExactExp, cfgDefault, nowS);
        observe("reach", "access-caller-exact");

        const callerChecks = {
          defaultPerson:
            cDefault.kind === "person" && cDefault.p === "access" && cDefault.i === nowMs && cDefault.e === nowS + SIGN_IN_DAYS * 24 * HOUR,
          shortPerson: cShort.kind === "person" && cShort.p === "access" && cShort.i === nowMs - 5000 && cShort.e === nowS + 2 * HOUR,
          agent: cAgent.kind === "agent" && cAgent.p === "access" && cAgent.c === "cid-1" && cAgent.g === "",
          exactExpNobody: cExp.kind === "none",
        };

        // 2. accessOf JWT structure, signature, claims, nbf skew, length cap
        const teamJwt = `t-jwt-${seq}`;
        const askK1 = (async () => new Response(JSON.stringify({ keys: [k1.pubJwk] }), { status: 200 })) as unknown as typeof fetch;
        const call = (jwt: string | null, ask = askK1, t = nowMs, team = teamJwt) =>
          accessOf(
            new Request("https://erga.example.com/", { headers: jwt != null ? { "cf-access-jwt-assertion": jwt } : {} }),
            { team, aud },
            ask,
            t
          );
        const iss = `https://${teamJwt}.cloudflareaccess.com`;
        const baseClaims = { iss, aud, sub: "u1", email: "u1@example.com", name: "Ada", exp: nowS + 300 };

        const goodStrAud = await signJwt(k1, { alg: "RS256", kid: k1.kid }, baseClaims);
        const goodArrAud = await signJwt(k1, { alg: "RS256", kid: k1.kid }, { ...baseClaims, aud: ["other", aud] });
        const tamperedSig = `${goodStrAud.slice(0, -4)}AAAA`;
        const wrongKeySig = await signJwt(k2, { alg: "RS256", kid: k1.kid }, baseClaims);
        const nbfExactOk = await signJwt(k1, { alg: "RS256", kid: k1.kid }, { ...baseClaims, nbf: (nowMs + CLOCK_SKEW_MS) / 1000 });
        const nbfPastSkew = await signJwt(k1, { alg: "RS256", kid: k1.kid }, { ...baseClaims, nbf: (nowMs + CLOCK_SKEW_MS + 1000) / 1000 });
        const nbfNonNum = await signJwt(k1, { alg: "RS256", kid: k1.kid }, { ...baseClaims, nbf: "soon" });
        const expNonNum = await signJwt(k1, { alg: "RS256", kid: k1.kid }, { ...baseClaims, exp: "later" });
        const expExactNow = await signJwt(k1, { alg: "RS256", kid: k1.kid }, { ...baseClaims, exp: nowS });
        const wrongAlg = await signJwt(k1, { alg: "HS256", kid: k1.kid }, baseClaims);
        const nonStrKid = await signJwt(k1, { alg: "RS256", kid: 99 }, baseClaims);
        const wrongIss = await signJwt(k1, { alg: "RS256", kid: k1.kid }, { ...baseClaims, iss: "https://other.cloudflareaccess.com" });
        const wrongAud = await signJwt(k1, { alg: "RS256", kid: k1.kid }, { ...baseClaims, aud: ["nope"] });
        const nonStrEmailName = await signJwt(
          k1,
          { alg: "RS256", kid: k1.kid },
          { iss, aud, sub: "u1", email: 123, name: 456, iat: "bad", oauth: null, exp: nowS + 300 }
        );
        const oauthValid = await signJwt(
          k1,
          { alg: "RS256", kid: k1.kid },
          { ...baseClaims, iat: nowS - 10, oauth: { client_id: "  my-agent  " } }
        );
        // Exact 8192 vs 8193 length boundary
        let padLen = 5700;
        let tok8192 = await signJwt(k1, { alg: "RS256", kid: k1.kid }, { ...baseClaims, pad: "p".repeat(padLen) });
        while (tok8192.length < 8192) {
          padLen++;
          tok8192 = await signJwt(k1, { alg: "RS256", kid: k1.kid }, { ...baseClaims, pad: "p".repeat(padLen) });
        }
        while (tok8192.length > 8192) {
          padLen--;
          tok8192 = await signJwt(k1, { alg: "RS256", kid: k1.kid }, { ...baseClaims, pad: "p".repeat(padLen) });
        }
        const tokOver8192 = await signJwt(k1, { alg: "RS256", kid: k1.kid }, { ...baseClaims, pad: "p".repeat(padLen + 3) });

        const resStrAud = await call(goodStrAud);
        const resArrAud = await call(goodArrAud);
        const resNonStr = await call(nonStrEmailName);
        const resOauth = await call(oauthValid);
        observe("reach", "access-jwt-boundaries");

        const jwtChecks = {
          missingRejected: (await call(null)) === null,
          emptyRejected: (await call("")) === null,
          len8192Ok: tok8192.length === 8192 && (await call(tok8192)) !== null,
          over8192Rejected: tokOver8192.length > 8192 && (await call(tokOver8192)) === null,
          twoPartRejected: (await call("a.b")) === null,
          fourPartRejected: (await call(`${goodStrAud}.extra`)) === null,
          emptyHeadRejected: (await call(".b.c")) === null,
          emptyBodyRejected: (await call("a..c")) === null,
          emptyMacRejected: (await call("a.b.")) === null,
          tamperedSigRejected: (await call(tamperedSig)) === null,
          wrongKeySigRejected: (await call(wrongKeySig)) === null,
          strAudOk:
            resStrAud?.p === "access" &&
            resStrAud.email === "u1@example.com" &&
            resStrAud.name === "Ada" &&
            !("i" in resStrAud) &&
            !("oauthClient" in resStrAud),
          arrAudOk: resArrAud?.sub === "u1",
          nbfExactSkewOk: (await call(nbfExactOk)) !== null,
          nbfPastSkewRejected: (await call(nbfPastSkew)) === null,
          nbfNonNumRejected: (await call(nbfNonNum)) === null,
          expNonNumRejected: (await call(expNonNum)) === null,
          expExactNowRejected: (await call(expExactNow)) === null,
          wrongAlgRejected: (await call(wrongAlg)) === null,
          nonStrKidRejected: (await call(nonStrKid)) === null,
          wrongIssRejected: (await call(wrongIss)) === null,
          wrongAudRejected: (await call(wrongAud)) === null,
          nonStrNormalized:
            resNonStr !== null && resNonStr.email === "" && resNonStr.name === "" && !("i" in resNonStr) && !("oauthClient" in resNonStr),
          oauthParsed: resOauth !== null && resOauth.i === (nowS - 10) * 1000 && resOauth.oauthClient === "my-agent",
        };

        // 3. JWKS cache TTL (60s fresh vs 3600s normal), clock rollback, and stale fallback on network error
        const teamCache = `t-cache-${seq}`;
        const issCache = `https://${teamCache}.cloudflareaccess.com`;
        const jwtK1 = await signJwt(k1, { alg: "RS256", kid: k1.kid }, { iss: issCache, aud, sub: "u1", exp: nowS + 7200 });
        const jwtK2 = await signJwt(k2, { alg: "RS256", kid: k2.kid }, { iss: issCache, aud, sub: "u1", exp: nowS + 7200 });
        let fetches = 0;
        let mode: "k1" | "k2" | "fail" = "k1";
        const askCache = (async () => {
          fetches++;
          if (mode === "fail") return new Response("err", { status: 500 });
          return new Response(JSON.stringify({ keys: mode === "k1" ? [k1.pubJwk] : [k1.pubJwk, k2.pubJwk] }), { status: 200 });
        }) as unknown as typeof fetch;

        const r1 = await call(jwtK1, askCache, nowMs, teamCache); // fetch #1 (caches k1 at nowMs)
        const rSameMs = await call(jwtK1, askCache, nowMs, teamCache); // exact now === had.at cache hit -> still 1 fetch!
        const r2 = await call(jwtK1, askCache, nowMs + 3_599_999, teamCache); // < 1h cache hit -> still 1 fetch
        const fAfterHit = fetches;
        mode = "k2";
        // Unknown kid within 60s of cache fill: fresh=true sees now - had.at < 60_000 -> NO refetch!
        const rTooSoon = await call(jwtK2, askCache, nowMs + 59_999, teamCache);
        const fAfterTooSoon = fetches;
        // At exact 60_000ms: fresh=true refetches and finds k2!
        const rAt60s = await call(jwtK2, askCache, nowMs + 60_000, teamCache);
        const fAfter60s = fetches;
        // Clock rollback (now < had.at) forces refetch, and on 500 falls back to stale cached keys!
        mode = "fail";
        const rRollbackFallback = await call(jwtK1, askCache, nowMs + 59_000, teamCache);
        const fAfterRollback = fetches;
        // Empty team on network failure returns [] cleanly
        const rEmptyFail = await call(jwtK1, askCache, nowMs, `t-empty-fail-${seq}`);
        observe("reach", "access-jwks-cache");

        const cacheChecks = {
          initialOk: r1 !== null && rSameMs !== null,
          hitUnderHourNoFetch: r2 !== null && fAfterHit === 1,
          unknownKidUnder60sBlocked: rTooSoon === null && fAfterTooSoon === 1,
          unknownKidAt60sRefetched: rAt60s !== null && fAfter60s === 2,
          rollbackRefetchedAndFallback: rRollbackFallback !== null && fAfterRollback === 3,
          emptyFailReturnsNull: rEmptyFail === null,
        };

        observe("result", { callerChecks, jwtChecks, cacheChecks });
      },
    },
  ],
  model: () => ({
    callerChecks: { defaultPerson: true, shortPerson: true, agent: true, exactExpNobody: true },
    jwtChecks: {
      missingRejected: true,
      emptyRejected: true,
      len8192Ok: true,
      over8192Rejected: true,
      twoPartRejected: true,
      fourPartRejected: true,
      emptyHeadRejected: true,
      emptyBodyRejected: true,
      emptyMacRejected: true,
      tamperedSigRejected: true,
      wrongKeySigRejected: true,
      strAudOk: true,
      arrAudOk: true,
      nbfExactSkewOk: true,
      nbfPastSkewRejected: true,
      nbfNonNumRejected: true,
      expNonNumRejected: true,
      expExactNowRejected: true,
      wrongAlgRejected: true,
      nonStrKidRejected: true,
      wrongIssRejected: true,
      wrongAudRejected: true,
      nonStrNormalized: true,
      oauthParsed: true,
    },
    cacheChecks: {
      initialOk: true,
      hitUnderHourNoFetch: true,
      unknownKidUnder60sBlocked: true,
      unknownKidAt60sRefetched: true,
      rollbackRefetchedAndFallback: true,
      emptyFailReturnsNull: true,
    },
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("gate.access-boundaries", "result", obs, expected) ?? pass;
  },
  determinism: false,
  calibrations: [
    {
      name: "catches-nbf-skew-bypass",
      law: "gate.access-boundaries",
      history: "access-all-boundaries",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, any>),
                  jwtChecks: { ...(o.value as Record<string, any>).jwtChecks, nbfPastSkewRejected: false },
                },
              }
            : o
        ),
    },
  ],
});
