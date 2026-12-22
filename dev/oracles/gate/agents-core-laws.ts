// Hardening Erga Oracle for Gate edge contracts, crypto boundaries, Access JWKS/JWT,
// OAuth DCR/metadata/token wire format, and Core cookie/IdP/framing invariants.

import { agents, DEVICE_DONE, REGISTER, RESOURCE, SERVER, TOKEN_PATH } from "../../../gate/agents.ts";
import {
  after,
  callerOf,
  type Config,
  gate,
  type Identity,
  open,
  type Req,
  SIGN_IN,
  SIGN_IN_DAYS,
  signedIn,
  signInCookies,
} from "../../../gate/core.ts";
import { HOUR, seal, sha256, SHELL } from "../../../gate/http.ts";
import { defineOracle, differs, pass } from "../index.ts";
import "./agents-oauth-parity.ts";
import { BASE_NOW_MS, makeReq as mkBaseReq, parseSetCookie } from "./harness.ts";

const BASE_NOW_S = Math.floor(BASE_NOW_MS / 1000);
const makeReq = (overrides: Partial<Req> = {}): Req => mkBaseReq({ host: "erga.example.com", path: "/", ...overrides });

const _con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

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
// Oracle 3: gate/agents.ts + gate/core.ts exact metadata, DCR, token, & sign-in
// ============================================================================

defineOracle<string>({
  id: "gate.agents-and-core-wire-exactness",
  owns: ["gate/agents.ts", "gate/core.ts"],
  law: {
    id: "gate.agents-core-exact",
    statement:
      "OAuth register/metadata/token return exact RFC 7591/8414/9728 fields, CORS headers, 405 bodies, and exact grant expiry boundaries; gate/core blocks prototype IdP keys, enforces exact cookie Max-Age/SameSite/Domain, respects chooser/default hours/after host checks, and takes a request with no proof of Access for nobody.",
    authority: "gate/agents.ts; gate/core.ts",
  },
  states: ["agents-wire-exact", "core-wire-exact"],
  histories: {
    fixed: [{ name: "agents-and-core-exact", history: "all", enters: ["agents-wire-exact", "core-wire-exact"] }],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(_h, observe) {
        const cfg = makeCfg();
        const origin = `https://${cfg.shell}`;
        const now = BASE_NOW_S;

        // 1. gate/agents.ts OPTIONS CORS + 405 + register + metadata + token exact fields
        const offOauthNull = await agents(makeReq({ method: "GET", host: cfg.shell, path: RESOURCE }), makeCfg({ agents: "off" }));
        const bridgeOauthOn = await agents(makeReq({ method: "GET", host: cfg.shell, path: RESOURCE }), makeCfg({ agents: "bridge" }));
        const bridgeHostedRefused = await agents(
          makeReq({
            method: "POST",
            host: cfg.shell,
            path: REGISTER,
            body: async () => JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }),
          }),
          makeCfg({ agents: "bridge" })
        );
        const accessOauthNull = await agents(makeReq({ method: "GET", host: cfg.shell, path: RESOURCE }), makeCfg({ idp: "access" }));
        const wrongHostNull = await agents(makeReq({ method: "GET", host: "other.example.com", path: RESOURCE }), cfg);
        const regNoBody = await agents(makeReq({ method: "POST", host: cfg.shell, path: REGISTER }), cfg);
        const tokNoBody = await agents(makeReq({ method: "POST", host: cfg.shell, path: TOKEN_PATH }), cfg);
        const optReg = await agents(makeReq({ method: "OPTIONS", host: cfg.shell, path: REGISTER }), cfg);
        const getReg = await agents(makeReq({ method: "GET", host: cfg.shell, path: REGISTER }), cfg);
        const tenUris = Array.from({ length: 10 }, (_, i) => `http://localhost:${8000 + i}/cb`);
        const regTenOk = await agents(
          makeReq({ method: "POST", host: cfg.shell, path: REGISTER, body: async () => JSON.stringify({ redirect_uris: tenUris }) }),
          cfg
        );
        const regElevenBad = await agents(
          makeReq({
            method: "POST",
            host: cfg.shell,
            path: REGISTER,
            body: async () => JSON.stringify({ redirect_uris: [...tenUris, "http://localhost:9000/cb"] }),
          }),
          cfg
        );
        const uri500 = `http://localhost:8080/${"a".repeat(500 - "http://localhost:8080/".length)}`;
        const reg500Ok = await agents(
          makeReq({ method: "POST", host: cfg.shell, path: REGISTER, body: async () => JSON.stringify({ redirect_uris: [uri500] }) }),
          cfg
        );
        const reg501Bad = await agents(
          makeReq({
            method: "POST",
            host: cfg.shell,
            path: REGISTER,
            body: async () => JSON.stringify({ redirect_uris: [`${uri500}x`] }),
          }),
          cfg
        );
        const regFragBad = await agents(
          makeReq({
            method: "POST",
            host: cfg.shell,
            path: REGISTER,
            body: async () => JSON.stringify({ redirect_uris: ["http://localhost:8080/cb#frag"] }),
          }),
          cfg
        );
        const regNonStrUri = await agents(
          makeReq({ method: "POST", host: cfg.shell, path: REGISTER, body: async () => JSON.stringify({ redirect_uris: [123] }) }),
          cfg
        );
        const regNullBody = await agents(makeReq({ method: "POST", host: cfg.shell, path: REGISTER, body: async () => "null" }), cfg);
        const badUris = await agents(
          makeReq({ method: "POST", host: cfg.shell, path: REGISTER, body: async () => JSON.stringify({ redirect_uris: [] }) }),
          cfg
        );
        const badRedirect = await agents(
          makeReq({
            method: "POST",
            host: cfg.shell,
            path: REGISTER,
            body: async () => JSON.stringify({ redirect_uris: ["https://evil.example.net/cb"] }),
          }),
          cfg
        );
        const badAuthMethod = await agents(
          makeReq({
            method: "POST",
            host: cfg.shell,
            path: REGISTER,
            body: async () =>
              JSON.stringify({ redirect_uris: ["http://localhost:8080/cb"], token_endpoint_auth_method: "client_secret_post" }),
          }),
          cfg
        );
        const regNamed = await agents(
          makeReq({
            method: "POST",
            host: cfg.shell,
            path: REGISTER,
            body: async () =>
              JSON.stringify({
                redirect_uris: ["http://localhost:8080/cb"],
                client_name: "My App (prod)",
                token_endpoint_auth_method: "none",
              }),
          }),
          cfg
        );
        const regBlank = await agents(
          makeReq({
            method: "POST",
            host: cfg.shell,
            path: REGISTER,
            body: async () => JSON.stringify({ redirect_uris: ["http://localhost:8080/cb"], client_name: "!!! (ignored)" }),
          }),
          cfg
        );
        const regNonStrName = await agents(
          makeReq({
            method: "POST",
            host: cfg.shell,
            path: REGISTER,
            body: async () => JSON.stringify({ redirect_uris: ["http://localhost:8080/cb"], client_name: 42 }),
          }),
          cfg
        );

        const postMeta = await agents(makeReq({ method: "POST", host: cfg.shell, path: RESOURCE }), cfg);
        const getRes = await agents(makeReq({ method: "GET", host: cfg.shell, path: RESOURCE }), cfg);
        const getSrv = await agents(makeReq({ method: "GET", host: cfg.shell, path: SERVER }), cfg);

        const optTok = await agents(makeReq({ method: "OPTIONS", host: cfg.shell, path: TOKEN_PATH }), cfg);
        const getTok = await agents(makeReq({ method: "GET", host: cfg.shell, path: TOKEN_PATH }), cfg);

        // Token exact expiry boundary & missing code_verifier & Bearer token_type
        const verifier = "v".repeat(43);
        const challenge = await sha256(verifier);
        const goodCode = await seal(
          cfg.key,
          "c",
          { p: "sso", sub: "u1", g: "g1", k: "cid", r: "http://localhost:8080/cb", ch: challenge, u: now + 7200 },
          now + 60
        );
        const shortGrantCode = await seal(
          cfg.key,
          "c",
          { p: "sso", sub: "u1", g: "g1", k: "cid", r: "http://localhost:8080/cb", ch: challenge, u: now + 600 },
          now + 60
        );
        const expGrantCode = await seal(
          cfg.key,
          "c",
          { p: "sso", sub: "u1", g: "g1", k: "cid", r: "http://localhost:8080/cb", ch: challenge, u: now },
          now + 60
        );
        const tokNoVer = await agents(
          makeReq({
            method: "POST",
            host: cfg.shell,
            path: TOKEN_PATH,
            body: async () =>
              `grant_type=authorization_code&code=${encodeURIComponent(goodCode)}&redirect_uri=${encodeURIComponent("http://localhost:8080/cb")}&client_id=cid`,
          }),
          cfg
        );
        const tokExactExpGrant = await agents(
          makeReq({
            method: "POST",
            host: cfg.shell,
            path: TOKEN_PATH,
            body: async () =>
              `grant_type=authorization_code&code=${encodeURIComponent(expGrantCode)}&redirect_uri=${encodeURIComponent("http://localhost:8080/cb")}&client_id=cid&code_verifier=${verifier}`,
          }),
          cfg
        );
        const tokGood = await agents(
          makeReq({
            method: "POST",
            host: cfg.shell,
            path: TOKEN_PATH,
            body: async () =>
              `grant_type=authorization_code&code=${encodeURIComponent(goodCode)}&redirect_uri=${encodeURIComponent("http://localhost:8080/cb")}&client_id=cid&code_verifier=${verifier}`,
          }),
          cfg
        );
        const tokShort = await agents(
          makeReq({
            method: "POST",
            host: cfg.shell,
            path: TOKEN_PATH,
            body: async () =>
              `grant_type=authorization_code&code=${encodeURIComponent(shortGrantCode)}&redirect_uri=${encodeURIComponent("http://localhost:8080/cb")}&client_id=cid&code_verifier=${verifier}`,
          }),
          cfg
        );
        const tokUnsupported = await agents(
          makeReq({ method: "POST", host: cfg.shell, path: TOKEN_PATH, body: async () => "grant_type=password" }),
          cfg
        );
        const tokGoodBodyParsed = tokGood?.do === "respond" ? JSON.parse(tokGood.body) : null;
        const tokRefresh = await agents(
          makeReq({
            method: "POST",
            host: cfg.shell,
            path: TOKEN_PATH,
            body: async () =>
              `grant_type=refresh_token&refresh_token=${encodeURIComponent(tokGoodBodyParsed?.refresh_token ?? "")}&client_id=cid`,
            live: async (agent) => agent.g === "g1",
          }),
          cfg
        );
        const openedAccess = await open(cfg.key, "a", tokGoodBodyParsed?.access_token, now);
        const openedRefresh = await open(cfg.key, "r", tokGoodBodyParsed?.refresh_token, now);
        observe("reach", "agents-wire-exact");

        const regNamedBody = regNamed?.do === "respond" ? JSON.parse(regNamed.body) : null;
        const regBlankBody = regBlank?.do === "respond" ? JSON.parse(regBlank.body) : null;
        const regNonStrBody = regNonStrName?.do === "respond" ? JSON.parse(regNonStrName.body) : null;
        const resBody = getRes?.do === "respond" ? JSON.parse(getRes.body) : null;
        const srvBody = getSrv?.do === "respond" ? JSON.parse(getSrv.body) : null;
        const tokGoodBody = tokGood?.do === "respond" ? JSON.parse(tokGood.body) : null;

        const agentsExact = {
          gateOffGuards:
            offOauthNull === null &&
            bridgeOauthOn?.do === "respond" &&
            bridgeOauthOn.status === 200 &&
            bridgeHostedRefused?.do === "respond" &&
            bridgeHostedRefused.status === 400 &&
            JSON.parse(bridgeHostedRefused.body).error_description ===
              "Only this computer's addresses (http://localhost) or configured redirect URIs." &&
            accessOauthNull === null &&
            wrongHostNull === null,
          noBodyRefused:
            regNoBody?.do === "respond" &&
            regNoBody.status === 400 &&
            tokNoBody?.do === "respond" &&
            JSON.parse(tokNoBody.body).error === "unsupported_grant_type",
          regBounds:
            regTenOk?.do === "respond" &&
            regTenOk.status === 201 &&
            regElevenBad?.do === "respond" &&
            JSON.parse(regElevenBad.body).error === "invalid_client_metadata" &&
            reg500Ok?.do === "respond" &&
            reg500Ok.status === 201 &&
            reg501Bad?.do === "respond" &&
            JSON.parse(reg501Bad.body).error === "invalid_redirect_uri" &&
            regFragBad?.do === "respond" &&
            regFragBad.status === 400 &&
            regNonStrUri?.do === "respond" &&
            regNonStrUri.status === 400 &&
            regNullBody?.do === "respond" &&
            regNullBody.status === 400,
          optRegCors:
            optReg?.do === "respond" &&
            optReg.status === 204 &&
            optReg.headers["access-control-allow-origin"] === "*" &&
            optReg.headers["access-control-allow-headers"] === "content-type" &&
            optReg.headers["access-control-allow-methods"] === "POST",
          getReg405: getReg?.do === "respond" && getReg.status === 405 && getReg.body === "POST only",
          badUrisDesc: badUris?.do === "respond" && JSON.parse(badUris.body).error_description === "redirect_uris: one to ten addresses",
          badRedirectDesc:
            badRedirect?.do === "respond" &&
            JSON.parse(badRedirect.body).error_description ===
              "Only this computer's addresses (http://localhost) or allowed app callbacks.",
          badAuthDesc:
            badAuthMethod?.do === "respond" &&
            JSON.parse(badAuthMethod.body).error_description === "token_endpoint_auth_method: none only (a public client)",
          regNamedExact:
            regNamed?.do === "respond" &&
            regNamed.status === 201 &&
            typeof regNamedBody.client_id === "string" &&
            regNamedBody.client_id.startsWith("My-App.") &&
            regNamedBody.client_name === "My App (prod)" &&
            JSON.stringify(regNamedBody.grant_types) === JSON.stringify(["authorization_code", "refresh_token"]) &&
            JSON.stringify(regNamedBody.response_types) === JSON.stringify(["code"]) &&
            regNamedBody.token_endpoint_auth_method === "none",
          regBlankFallbackApp:
            regBlank?.do === "respond" && regBlankBody.client_id.startsWith("app.") && regBlankBody.client_name === "!!! (ignored)",
          regNonStrOmitsName:
            regNonStrName?.do === "respond" && regNonStrBody.client_id.startsWith("app.") && !("client_name" in regNonStrBody),
          postMeta405: postMeta?.do === "respond" && postMeta.status === 405 && postMeta.body === "GET only",
          resourceMetaExact:
            getRes?.do === "respond" &&
            getRes.headers["cache-control"] === "public, max-age=3600" &&
            getRes.headers["content-type"] === "application/json" &&
            getRes.headers["access-control-allow-origin"] === "*" &&
            resBody?.resource === `${origin}/mcp` &&
            JSON.stringify(resBody?.authorization_servers) === JSON.stringify([origin]) &&
            JSON.stringify(resBody?.bearer_methods_supported) === JSON.stringify(["header"]) &&
            resBody?.resource_name === "Erga",
          serverMetaExact:
            srvBody?.issuer === origin &&
            JSON.stringify(srvBody?.response_types_supported) === JSON.stringify(["code"]) &&
            JSON.stringify(srvBody?.grant_types_supported) === JSON.stringify(["authorization_code", "refresh_token"]) &&
            JSON.stringify(srvBody?.token_endpoint_auth_methods_supported) === JSON.stringify(["none"]) &&
            JSON.stringify(srvBody?.code_challenge_methods_supported) === JSON.stringify(["S256"]) &&
            srvBody?.authorization_response_iss_parameter_supported === true,
          optTokCors:
            optTok?.do === "respond" &&
            optTok.status === 204 &&
            optTok.headers["access-control-allow-origin"] === "*" &&
            optTok.headers["access-control-allow-headers"] === "content-type" &&
            optTok.headers["access-control-allow-methods"] === "POST",
          getTok405: getTok?.do === "respond" && getTok.status === 405 && getTok.body === "POST only",
          tokNoVerInvalidGrant:
            tokNoVer?.do === "respond" && tokNoVer.status === 400 && JSON.parse(tokNoVer.body).error === "invalid_grant",
          tokExactExpGrantRejected:
            tokExactExpGrant?.do === "respond" &&
            tokExactExpGrant.status === 400 &&
            JSON.parse(tokExactExpGrant.body).error === "invalid_grant",
          tokGoodBearer:
            tokGood?.do === "respond" &&
            tokGood.status === 200 &&
            tokGoodBody.token_type === "Bearer" &&
            tokGoodBody.expires_in === HOUR &&
            tokShort?.do === "respond" &&
            JSON.parse(tokShort.body).expires_in === 600 &&
            openedAccess !== null &&
            openedRefresh !== null &&
            tokRefresh?.do === "respond" &&
            tokRefresh.status === 200 &&
            tokUnsupported?.do === "respond" &&
            JSON.parse(tokUnsupported.body).error === "unsupported_grant_type",
        };

        // 2. gate/core.ts exact checks (prototype IdP, cookie Max-Age/SameSite, chooser, default hours, after host, Access without its proof)
        const protoIdp = await gate(makeReq({ host: cfg.shell, path: SIGN_IN, query: { idp: "toString" } }), cfg);
        const unauthFetch = await gate(makeReq({ host: cfg.shell, path: "/api/docs", headers: {} }), cfg);
        const chooserCfg = makeCfg({ chooser: "/choose" });
        const toChooser = await gate(
          makeReq({ host: chooserCfg.shell, path: "/doc", query: { tab: "1" }, headers: { "sec-fetch-dest": "document" } }),
          chooserCfg
        );
        const toDefaultSignIn = await gate(
          makeReq({ host: cfg.shell, path: "/doc", query: { tab: "1" }, headers: { "sec-fetch-dest": "document" } }),
          cfg
        );

        // signInCookies exact Max-Age, SameSite, email/name normalization, sameSite vs crossSite
        const sameCfg = makeCfg({ content: "pages.erga.example.com", hours: undefined });
        const idNormal: Identity = { p: "sso", sub: "u1", email: "ada@example.com", name: "Ada" };
        const idNullish = { p: "sso", sub: "u1", email: null as unknown as string, name: undefined as unknown as string };
        const crossCookies = await signInCookies(BASE_NOW_MS, cfg, idNormal);
        const sameCookies = await signInCookies(BASE_NOW_MS, sameCfg, idNullish);
        const crossShellParsed = parseSetCookie(crossCookies[0]!);
        const sameShellParsed = parseSetCookie(sameCookies[0]!);
        const crossShellClaims = await open<Identity>(cfg.key, "s", crossShellParsed.value, now);
        const sameShellClaims = await open<Identity>(sameCfg.key, "s", sameShellParsed.value, now);

        // callerOf without Access's proof under idp="access" -> NOBODY
        const accessCfg = makeCfg({ idp: "access" });
        const accessNoProof = await callerOf(makeReq({ host: accessCfg.shell, access: null }), accessCfg);

        // after() on wrong host or empty ask -> null
        const personCaller = { kind: "person" as const, p: "sso", sub: "u1", email: "a@b", name: "A", i: BASE_NOW_MS, e: now + 3600 };
        const afterEmpty = await after(makeReq({ method: "POST", host: cfg.shell }), cfg, "", personCaller);
        const afterWrongHost = await after(makeReq({ method: "POST", host: "other.example.com" }), cfg, "out", personCaller);

        // signedIn ignores non-callback path -> 400
        const badSignedIn = await signedIn(makeReq({ host: cfg.shell, path: "/other" }), cfg, idNormal);

        // forward without m must NOT set cookies
        const fwdOpen = await gate(
          makeReq({ host: cfg.shell, path: "/doc", headers: { "sec-fetch-dest": "document" } }),
          makeCfg({ open: true })
        );

        // Agent mode boundaries across off / bridge / oauth / access: deviceDone 403, agentBlocked, after(), www-authenticate
        const bridgeCfg = makeCfg({ agents: "bridge" });
        const offCfg = makeCfg({ agents: "off" });
        const aTok = await seal(cfg.key, "a", { p: "sso", sub: "u1", g: "g1" }, now + 3600);
        const sTok = crossShellParsed.value;
        const [
          devDoneAgentBridge,
          devDoneAgentOff,
          authzAgentBridge,
          apiAgentBridge,
          offAllowDocs,
          offBlockAuthz,
          offBlockMcp,
          offBlockTokNew,
          offBlockBridgeWs,
          bridgeAllowMcp,
          bridgeAllowDevDone,
          unauthBridge,
          unauthOff,
        ] = await Promise.all([
          gate(makeReq({ method: "GET", host: cfg.shell, path: DEVICE_DONE, headers: { authorization: `Bearer ${aTok}` } }), bridgeCfg),
          gate(makeReq({ method: "GET", host: cfg.shell, path: DEVICE_DONE, headers: { authorization: `Bearer ${aTok}` } }), offCfg),
          gate(
            makeReq({ method: "GET", host: cfg.shell, path: "/oauth/authorize", headers: { authorization: `Bearer ${aTok}` } }),
            bridgeCfg
          ),
          gate(makeReq({ method: "GET", host: cfg.shell, path: "/api/docs", headers: { authorization: `Bearer ${aTok}` } }), bridgeCfg),
          gate(makeReq({ method: "GET", host: cfg.shell, path: "/documents", cookies: { "__Host-erga": [sTok] } }), offCfg),
          gate(makeReq({ method: "GET", host: cfg.shell, path: "/oauth/authorize", cookies: { "__Host-erga": [sTok] } }), offCfg),
          gate(
            makeReq({
              method: "POST",
              host: cfg.shell,
              path: "/mcp",
              headers: { "sec-fetch-site": "same-origin" },
              cookies: { "__Host-erga": [sTok] },
            }),
            offCfg
          ),
          gate(
            makeReq({
              method: "POST",
              host: cfg.shell,
              path: "/tokens/new",
              headers: { "sec-fetch-site": "same-origin" },
              cookies: { "__Host-erga": [sTok] },
            }),
            offCfg
          ),
          gate(makeReq({ method: "GET", host: cfg.shell, path: "/api/agent/bridge", cookies: { "__Host-erga": [sTok] } }), offCfg),
          gate(
            makeReq({
              method: "POST",
              host: cfg.shell,
              path: "/mcp",
              headers: { "sec-fetch-site": "same-origin" },
              cookies: { "__Host-erga": [sTok] },
            }),
            bridgeCfg
          ),
          gate(makeReq({ method: "GET", host: cfg.shell, path: DEVICE_DONE, cookies: { "__Host-erga": [sTok] } }), bridgeCfg),
          gate(makeReq({ method: "GET", host: cfg.shell, path: "/api/docs" }), bridgeCfg),
          gate(makeReq({ method: "GET", host: cfg.shell, path: "/api/docs" }), offCfg),
        ]);
        const agentCaller = { kind: "agent" as const, p: "sso", sub: "u1", g: "g1", x: "x1" };
        const [afterCodeBridge, afterTokOff] = await Promise.all([
          after(
            makeReq({
              method: "POST",
              host: cfg.shell,
              path: "/oauth/authorize",
              headers: { "sec-fetch-site": "same-origin" },
              query: {
                response_type: "code",
                client_id: "Erga-Bridge.abc123",
                redirect_uri: "http://127.0.0.1:4321/cb",
                code_challenge: challenge,
                code_challenge_method: "S256",
              },
            }),
            bridgeCfg,
            "code g1",
            personCaller
          ),
          after(
            makeReq({ method: "POST", host: cfg.shell, path: "/tokens/new", headers: { "sec-fetch-site": "same-origin" } }),
            offCfg,
            `token g1 ${now + 3600}`,
            personCaller
          ),
        ]);
        const SERVICE = "https://trusted.example.com/cb";
        const OTHER = "https://other.example.com/cb";
        const silentOauthCfg = makeCfg({ agents: "oauth", redirects: [OTHER], service: SERVICE });
        const silentBridgeCfg = makeCfg({ agents: "bridge", redirects: [OTHER], service: SERVICE });
        const silentOffCfg = makeCfg({ agents: "off", service: SERVICE });
        const silentNoServiceCfg = makeCfg({ agents: "bridge", redirects: [SERVICE] });
        const silentAccessCfg = makeCfg({ idp: "access", agents: "oauth", service: SERVICE });
        const silentReq = (uri: string, extra: Partial<Req> = {}) =>
          makeReq({
            method: "GET",
            host: cfg.shell,
            path: "/oauth/authorize",
            query: {
              response_type: "code",
              client_id: "Emb.abc123",
              redirect_uri: uri,
              code_challenge: challenge,
              code_challenge_method: "S256",
              state: "s1",
            },
            ...extra,
          });
        const [
          silentOauth,
          silentBridge,
          silentOffNoPriv,
          silentOther,
          silentNoService,
          silentFramed,
          silentDeny,
          silentTokVerb,
          silentAgent,
          silentNoIat,
          silentAccess,
          silentPostOffNoPriv,
        ] = await Promise.all([
          after(silentReq(SERVICE), silentOauthCfg, "code g1", personCaller),
          after(silentReq(SERVICE), silentBridgeCfg, "code g1", personCaller),
          after(silentReq(SERVICE), silentOffCfg, "code g1", personCaller),
          after(silentReq(OTHER), silentBridgeCfg, "code g1", personCaller),
          after(silentReq(SERVICE), silentNoServiceCfg, "code g1", personCaller),
          after(silentReq(SERVICE, { headers: { "sec-fetch-dest": "iframe" } }), silentBridgeCfg, "code g1", personCaller),
          after(silentReq(SERVICE), silentBridgeCfg, "deny", personCaller),
          after(silentReq(SERVICE), silentBridgeCfg, `token g1 ${now + 3600}`, personCaller),
          after(silentReq(SERVICE), silentBridgeCfg, "code g1", agentCaller),
          after(silentReq(SERVICE), silentBridgeCfg, "code g1", { ...personCaller, i: null as unknown as number }),
          after(silentReq(SERVICE), silentAccessCfg, "code g1", personCaller),
          after(
            silentReq(SERVICE, { method: "POST", headers: { "sec-fetch-site": "same-origin" } }),
            silentOffCfg,
            "code g1",
            personCaller
          ),
        ]);
        const isSilentCode = (r: Awaited<ReturnType<typeof after>>, iss: string) => {
          if (r?.status !== 302) return false;
          const u = new URL(r.headers.location);
          return (
            `${u.origin}${u.pathname}` === SERVICE &&
            Boolean(u.searchParams.get("code")) &&
            u.searchParams.get("state") === "s1" &&
            u.searchParams.get("iss") === iss
          );
        };
        observe("reach", "core-wire-exact");

        const coreExact = {
          protoIdp404: protoIdp.do === "respond" && protoIdp.status === 404 && protoIdp.body === "Not found",
          unauthBody: unauthFetch.do === "respond" && unauthFetch.status === 401 && unauthFetch.body === "Sign in first.",
          chooserLocation:
            toChooser.do === "respond" && toChooser.status === 302 && toChooser.headers.location === "/choose?next=%2Fdoc%3Ftab%3D1",
          defaultSignInLocation:
            toDefaultSignIn.do === "respond" &&
            toDefaultSignIn.status === 302 &&
            toDefaultSignIn.headers.location === `${SIGN_IN}?next=%2Fdoc%3Ftab%3D1`,
          crossShellCookieExact:
            crossCookies.length === 1 &&
            crossShellParsed.name === SHELL(cfg) &&
            crossShellParsed.maxAge === SIGN_IN_DAYS * 24 * HOUR &&
            crossShellParsed.sameSite === "Lax" &&
            !crossShellParsed.partitioned &&
            !crossShellParsed.domain &&
            crossShellClaims?.email === "ada@example.com" &&
            crossShellClaims?.name === "Ada",
          sameShellNullNormalized:
            sameCookies.length === 1 &&
            sameShellClaims?.email === "" &&
            sameShellClaims?.name === "" &&
            sameShellParsed.maxAge === SIGN_IN_DAYS * 24 * HOUR,
          accessNoProofNobody: accessNoProof !== "bad" && accessNoProof.kind === "none",
          afterEmptyNull: afterEmpty === null,
          afterWrongHostNull: afterWrongHost === null,
          badSignedIn400: badSignedIn.do === "respond" && badSignedIn.status === 400,
          openFwdNoCookies: fwdOpen.do === "forward" && !("cookies" in fwdOpen),
          agentModesExact:
            devDoneAgentBridge.do === "respond" &&
            devDoneAgentBridge.status === 403 &&
            devDoneAgentBridge.body === "Not for an agent." &&
            devDoneAgentOff.do === "respond" &&
            devDoneAgentOff.status === 401 &&
            authzAgentBridge.do === "respond" &&
            authzAgentBridge.status === 403 &&
            authzAgentBridge.body === "Not for an agent." &&
            apiAgentBridge.do === "forward" &&
            apiAgentBridge.caller.kind === "agent" &&
            offAllowDocs.do === "forward" &&
            offAllowDocs.caller.kind === "person" &&
            offBlockAuthz.do === "respond" &&
            offBlockAuthz.status === 404 &&
            offBlockMcp.do === "respond" &&
            offBlockMcp.status === 404 &&
            offBlockTokNew.do === "respond" &&
            offBlockTokNew.status === 404 &&
            offBlockBridgeWs.do === "respond" &&
            offBlockBridgeWs.status === 404 &&
            bridgeAllowMcp.do === "forward" &&
            bridgeAllowDevDone.do === "forward" &&
            unauthBridge.do === "respond" &&
            (unauthBridge.headers["www-authenticate"] ?? "").includes("resource_metadata=") &&
            unauthOff.do === "respond" &&
            !(unauthOff.headers["www-authenticate"] ?? "").includes("resource_metadata=") &&
            afterCodeBridge?.status === 302 &&
            afterTokOff === null,
          silentServiceExact:
            isSilentCode(silentOauth, `https://${cfg.shell}`) &&
            isSilentCode(silentBridge, `https://${cfg.shell}`) &&
            silentOffNoPriv === null &&
            silentOther === null &&
            silentNoService === null &&
            silentFramed === null &&
            silentDeny === null &&
            silentTokVerb === null &&
            silentAgent === null &&
            silentNoIat === null &&
            silentAccess === null &&
            silentPostOffNoPriv === null,
        };

        observe("result", { agentsExact, coreExact });
      },
    },
  ],
  model: () => ({
    agentsExact: {
      gateOffGuards: true,
      noBodyRefused: true,
      regBounds: true,
      optRegCors: true,
      getReg405: true,
      badUrisDesc: true,
      badRedirectDesc: true,
      badAuthDesc: true,
      regNamedExact: true,
      regBlankFallbackApp: true,
      regNonStrOmitsName: true,
      postMeta405: true,
      resourceMetaExact: true,
      serverMetaExact: true,
      optTokCors: true,
      getTok405: true,
      tokNoVerInvalidGrant: true,
      tokExactExpGrantRejected: true,
      tokGoodBearer: true,
    },
    coreExact: {
      protoIdp404: true,
      unauthBody: true,
      chooserLocation: true,
      defaultSignInLocation: true,
      crossShellCookieExact: true,
      sameShellNullNormalized: true,
      accessNoProofNobody: true,
      afterEmptyNull: true,
      afterWrongHostNull: true,
      badSignedIn400: true,
      openFwdNoCookies: true,
      agentModesExact: true,
      silentServiceExact: true,
    },
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("gate.agents-core-exact", "result", obs, expected) ?? pass;
  },
  determinism: true,
  calibrations: [
    {
      name: "catches-prototype-idp-bypass",
      law: "gate.agents-core-exact",
      history: "agents-and-core-exact",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, any>),
                  coreExact: { ...(o.value as Record<string, any>).coreExact, protoIdp404: false },
                },
              }
            : o
        ),
    },
  ],
});
