// Spec-first adversarial oracle: Auth, OAuth 2.1/PKCE, RFC 9728, CSRF & AGENTS.md Rule 1 boundaries.
// Derived independently from AGENTS.md Rule 1, RFC 6749, RFC 7636, RFC 8414, RFC 9207, RFC 9728,
// and Fetch Metadata CSRF specs against Erga's public auth/gate/grants/operations interfaces.

import { Database } from "bun:sqlite";
import { createHash, createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Arbitrary, Schema } from "effect";
import { opsOf, toolsFor } from "../../../agents/tools.ts";
import {
  ASK,
  CALLER,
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
import { HttpServerResponse } from "effect/http";
import { Directory, type Param, type Sql, type Statement } from "../../../server/directory/index.ts";
import { actingAdmin, Grants, refusedAgent, ScopeError, sessionOf, signedOut, viewRequest } from "../../../server/identity/index.ts";
import { type Caller, findDocument, offered, OperationError, OPERATIONS, runOperation } from "../../../server/operations/index.ts";
import { type Platform, whoOf } from "../../../server/platform.ts";
import { defineOracle, differs, pass } from "../index.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const MIGRATIONS_DIR = resolve(ROOT, "server/migrations");
const MIGRATION_SQL = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => readFileSync(resolve(MIGRATIONS_DIR, f), "utf8"));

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

function makeSqliteSql(): Sql {
  const db = new Database(":memory:");
  for (const sql of MIGRATION_SQL) db.exec(sql);
  const runStmt = (sql: string, params: Param[]) => {
    db.query(sql).run(...(params as [never]));
  };
  return {
    async all<T = Record<string, unknown>>(sql: string, ...params: Param[]): Promise<T[]> {
      return db.query(sql).all(...(params as [never])) as T[];
    },
    async run(sql: string, ...params: Param[]): Promise<void> {
      runStmt(sql, params);
    },
    async batch(statements: Statement[]): Promise<void> {
      const tx = db.transaction((stmts: Statement[]) => {
        for (const [sql, ...params] of stmts) runStmt(sql, params);
      });
      tx(statements);
    },
  };
}

function makePlatform(dir: Directory, grants: Grants): Platform {
  const platform = {
    directory: dir,
    grants,
    signIn: { mode: "oauth", providers: [] },
    dev: () => false,
    sessionOf: (req: Request) => sessionOf(platform, req),
  } as unknown as Platform;
  return platform;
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
  id: "spec.auth.rfc6749-7636-9728-gate",
  owns: ["gate/core.ts", "gate/agents.ts", "gate/http.ts"],
  law: {
    id: "SPEC.AUTH.GATE_OAUTH_CSRF_BOUNDARIES",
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
    return differs("SPEC.AUTH.GATE_OAUTH_CSRF_BOUNDARIES", "checks", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-agent-minting-token-in-after",
      law: "SPEC.AUTH.GATE_OAUTH_CSRF_BOUNDARIES",
      history: "external-redirect-wrong-verifier-cross-site-csrf",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), agentCannotMintInAfter: false } } : o
        ),
    },
    {
      name: "catches-pkce-bypass",
      law: "SPEC.AUTH.GATE_OAUTH_CSRF_BOUNDARIES",
      history: "fragment-redirect-wrong-redirect-foreign-origin",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), badPkceRejected: false } } : o
        ),
    },
  ],
});

// ============================================================================
// Oracle 2: AGENTS.md Rule 1 — Grants, Doc-Scope Isolation, Revocation & Handoff
// ============================================================================

const GrantScenarioSchema = Schema.Struct({
  viaLabel: Schema.Literals(["claude", "codex", "agent", "script"]),
  handoffFirst: Schema.Literals(["approved", "denied"]),
  handoffSecond: Schema.Literals(["approved", "denied"]),
  signedOutDest: Schema.Literals(["document", "iframe", "empty"]),
  signedOutStatus: Schema.Literals([200, 401, 403]),
});
type GrantScenario = typeof GrantScenarioSchema.Type;

function grantStates(plan: GrantScenario): Set<string> {
  const s = new Set<string>([
    "agent-make-refused",
    "doc-token-isolated",
    "double-exchange-revoked",
    "no-access-principal-refused",
    "handoff-single-use",
    "ended-session-signed-out",
  ]);
  s.add(`dest-${plan.signedOutDest}-${plan.signedOutStatus}`);
  return s;
}

defineOracle<GrantScenario, GrantScenario, Record<string, boolean>>({
  id: "spec.auth.agent-token-and-doc-scope",
  owns: ["server/identity/grants.ts", "server/identity/admit.ts", "server/operations/operation.ts", "agents/tools.ts"],
  law: {
    id: "SPEC.AUTH.RULE1_GRANTS_AND_ISOLATION",
    statement:
      "Per AGENTS.md Rule 1: agents never create or widen grants and never receive token-minting tools; document-scoped tokens and server-browser views never gain admin power or access other documents; double-exchange revokes grants immediately; principals with no access, and ended sign-ins, are refused with CloudFront-safe signedOut handling; OAuth handoffs are strictly single-use.",
    authority: "AGENTS.md Rule 1; server/identity/grants.ts; server/identity/admit.ts; server/operations/operation.ts; agents/tools.ts",
  },
  arbitrary: Arbitrary.schema(GrantScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 25,
    constructed: [
      {
        name: "rule1-doc-token-revocation-and-page-401-redirect",
        enters: [
          "agent-make-refused",
          "doc-token-isolated",
          "double-exchange-revoked",
          "no-access-principal-refused",
          "handoff-single-use",
          "ended-session-signed-out",
          "dest-document-401",
        ],
        build: () => ({
          viaLabel: "claude",
          handoffFirst: "approved",
          handoffSecond: "denied",
          signedOutDest: "document",
          signedOutStatus: 401,
        }),
      },
      {
        name: "rule1-api-403-no-cloudfront-out-header",
        enters: [
          "agent-make-refused",
          "doc-token-isolated",
          "double-exchange-revoked",
          "no-access-principal-refused",
          "handoff-single-use",
          "ended-session-signed-out",
          "dest-empty-403",
        ],
        build: () => ({
          viaLabel: "codex",
          handoffFirst: "denied",
          handoffSecond: "approved",
          signedOutDest: "empty",
          signedOutStatus: 403,
        }),
      },
    ],
  },
  states: [
    "agent-make-refused",
    "doc-token-isolated",
    "double-exchange-revoked",
    "no-access-principal-refused",
    "handoff-single-use",
    "ended-session-signed-out",
    "dest-document-401",
    "dest-empty-403",
  ],
  measured: [
    "dest-document-200",
    "dest-document-403",
    "dest-iframe-200",
    "dest-iframe-401",
    "dest-iframe-403",
    "dest-empty-200",
    "dest-empty-401",
  ],
  reached: grantStates,
  determinism: true,
  model: () => ({
    agentMakeRefused: true,
    agentSetScopeRefused: true,
    noTokenMintingToolExposed: true,
    docTokenNoAdminPower: true,
    docTokenCannotWiden: true,
    docTokenBlockedOnOtherDoc: true,
    viewRequestStripsSpoofAndIsolates: true,
    doubleExchangeRevokesGrant: true,
    noAccessUserRefused: true,
    endedSessionHandledSafely: true,
    handoffSingleUse: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const sql = makeSqliteSql();
        const dir = new Directory(sql, { admins: ["ada"] });
        const grants = new Grants(sql, dir);
        const platform = makePlatform(dir, grants);
        const now = 1_770_000_000_000;

        // Seed admin `ada` and regular user `alice` with identities + two docs owned by `ada`
        await dir.users.signedIn("ada", "Ada", { create: true });
        await dir.identities.link("ada", {
          provider: "google",
          subject: "sub-ada",
          handle: "ada@example.com",
          name: "Ada",
          emails: [{ email: "ada@example.com", verified: true }],
        });
        await dir.users.signedIn("alice", "Alice", { create: true });
        await dir.identities.link("alice", {
          provider: "google",
          subject: "sub-alice",
          handle: "alice@example.com",
          name: "Alice",
          emails: [{ email: "alice@example.com", verified: true }],
        });
        const { doc: docA } = await dir.add({ id: "aaaa2222", owner: "ada", title: "Alpha", created: now });
        const { doc: docB } = await dir.add({ id: "bbbb3333", owner: "ada", title: "Beta", created: now });

        // 1. AGENTS.md Rule 1: agent (`via`) NEVER creates or widens grants
        let agentMakeRefused = false;
        try {
          await grants.make({ login: "ada", provider: "google", subject: "sub-ada", via: plan.viaLabel }, "Sneaky", { scope: "documents" });
        } catch (e) {
          agentMakeRefused = e instanceof ScopeError;
        }
        const liveDocsGrant = await grants.make({ login: "ada", provider: "google", subject: "sub-ada" }, "CLI", { scope: "documents" });
        let agentSetScopeRefused = false;
        try {
          await grants.setScope({ login: "ada", provider: "google", subject: "sub-ada", via: plan.viaLabel }, liveDocsGrant.id, "admin");
        } catch (e) {
          agentSetScopeRefused = e instanceof ScopeError;
        }

        // 2. No agent (even admin agent!) ever sees a token-creating operation in toolsFor()
        const adminAgentCaller: Caller = { dir, who: { login: "ada", admin: true, via: plan.viaLabel } };
        const offeredTools = await toolsFor(adminAgentCaller);
        const allOpNames = offeredTools.flatMap((t) => [...opsOf(t)]);
        const noTokenMintingToolExposed = !allOpNames.some((n) => /(?:^|_)(?:new|make|create)_token|set_scope|make_grant/i.test(n));

        // 3. Document-scoped token for admin `ada` on `docA`: NEVER has admin power, NEVER widens, NEVER touches `docB`
        const docGrant = await grants.make({ login: "ada", provider: "google", subject: "sub-ada" }, "DocBot", {
          scope: "document",
          docId: docA.id,
        });
        const encodeCaller = (c: object) => Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
        const docAgentReq = new Request("https://app.example.com/api/tools/list_documents", {
          headers: {
            [CALLER]: encodeCaller({ kind: "agent", p: "google", sub: "sub-ada", g: docGrant.id }),
          },
        });
        const docSession = await sessionOf(platform, docAgentReq);
        const adminOp = OPERATIONS.find((o) => o.admin)!;
        const wideOp = OPERATIONS.find((o) => o.wide && !o.admin)!;
        const docCaller: Caller = { dir, who: whoOf(docSession!), token: docGrant };
        let adminOpBlocked = false;
        try {
          await runOperation(adminOp, {}, docCaller);
        } catch (e) {
          adminOpBlocked = e instanceof OperationError && e.status === 403;
        }
        let wideOpBlocked = false;
        try {
          await runOperation(wideOp, {}, docCaller);
        } catch (e) {
          wideOpBlocked = e instanceof OperationError && e.status === 403;
        }
        const docTokenNoAdminPower =
          docSession != null &&
          docSession.admin !== true &&
          docSession.onlyDoc === docA.id &&
          !(await actingAdmin(dir.users, docSession)) &&
          !(await offered(adminOp, docCaller)) &&
          !(await offered(wideOp, docCaller)) &&
          adminOpBlocked &&
          wideOpBlocked;

        let docTokenCannotWiden = false;
        try {
          await grants.setScope({ login: "ada", provider: "google", subject: "sub-ada" }, docGrant.id, "documents");
        } catch (e) {
          docTokenCannotWiden = e instanceof ScopeError;
        }

        let docTokenBlockedOnOtherDoc = false;
        try {
          await findDocument(docCaller, docB.id, "open");
        } catch (e) {
          docTokenBlockedOnOtherDoc = e instanceof OperationError && e.status === 403;
        }
        const docATouchable = (await findDocument(docCaller, docA.id, "open")).id === docA.id;
        docTokenBlockedOnOtherDoc = docTokenBlockedOnOtherDoc && docATouchable;

        // 4. Server's own browser (`viewRequest`): strips spoofed auth/caller headers, isolates to one doc, no admin
        const spoofHeaders = new Headers({
          [CALLER]: encodeCaller({
            kind: "person",
            p: "google",
            sub: "sub-ada",
            email: "ada@example.com",
            name: "Ada",
            i: now,
            e: now / 1000 + 3600,
          }),
          authorization: "Bearer forged",
          cookie: "__Host-erga=forged",
          "x-forwarded-for": "127.0.0.1",
        });
        const viewOnDocA = viewRequest(
          `https://app.example.com/d/${docA.id}/index.html`,
          { method: "GET", headers: spoofHeaders },
          { login: "ada", doc: docA.id }
        );
        const viewOnDocB = viewRequest(
          `https://app.example.com/d/${docB.id}/index.html`,
          { method: "GET", headers: spoofHeaders },
          { login: "ada", doc: docA.id }
        );
        const viewOnAdmin = viewRequest(
          "https://app.example.com/admin",
          { method: "GET", headers: spoofHeaders },
          { login: "ada", doc: docA.id }
        );
        const sViewA = await sessionOf(platform, viewOnDocA);
        const sViewB = await sessionOf(platform, viewOnDocB);
        const sViewAdmin = await sessionOf(platform, viewOnAdmin);
        const viewRequestStripsSpoofAndIsolates =
          !viewOnDocA.headers.has(CALLER) &&
          !viewOnDocA.headers.has("authorization") &&
          !viewOnDocA.headers.has("cookie") &&
          !viewOnDocA.headers.has("x-forwarded-for") &&
          sViewA != null &&
          sViewA.view === true &&
          sViewA.admin !== true &&
          sViewA.onlyDoc === docA.id &&
          !(await actingAdmin(dir.users, sViewA)) &&
          sViewB === null &&
          sViewAdmin === null;

        // 5. Double-exchange of one OAuth code's grant immediately revokes BOTH exchanges
        const x1Ok = await grants.good({ p: "google", sub: "sub-ada", g: liveDocsGrant.id, x: "ex-one" }, now);
        const x2Bad = await grants.good({ p: "google", sub: "sub-ada", g: liveDocsGrant.id, x: "ex-two" }, now + 1000);
        const x1AfterRevoke = await grants.good({ p: "google", sub: "sub-ada", g: liveDocsGrant.id, x: "ex-one" }, now + 2000);
        const revokedReq = new Request("https://app.example.com/api/tools/list_documents", {
          headers: { [CALLER]: encodeCaller({ kind: "agent", p: "google", sub: "sub-ada", g: liveDocsGrant.id, x: "ex-one" }) },
        });
        const doubleExchangeRevokesGrant =
          x1Ok != null && x2Bad === null && x1AfterRevoke === null && (await refusedAgent(platform, revokedReq));

        // 6. A user whose access was taken away (their own role, with no rule for them) is refused on both person & agent requests
        const aliceGrant = await grants.make({ login: "alice", provider: "google", subject: "sub-alice" }, "AliceBot", {
          scope: "documents",
        });
        await dir.users.add({ login: "ada", admin: true }, "alice", { access: false });
        const alicePersonReq = new Request("https://app.example.com/documents", {
          headers: {
            [CALLER]: encodeCaller({
              kind: "person",
              p: "google",
              sub: "sub-alice",
              email: "alice@example.com",
              name: "Alice",
              i: now,
              e: now / 1000 + 3600,
            }),
          },
        });
        const aliceAgentReq = new Request("https://app.example.com/api/tools/list_documents", {
          headers: { [CALLER]: encodeCaller({ kind: "agent", p: "google", sub: "sub-alice", g: aliceGrant.id }) },
        });
        const noAccessUserRefused =
          (await sessionOf(platform, alicePersonReq)) === null &&
          (await sessionOf(platform, aliceAgentReq)) === null &&
          (await refusedAgent(platform, aliceAgentReq));

        // 7. Ended session refused & signedOut obeys CloudFront <400 / page redirect rule
        await dir.users.endSessions("ada");
        const stalePersonReq = new Request("https://app.example.com/documents?tab=1", {
          headers: {
            [CALLER]: encodeCaller({
              kind: "person",
              p: "google",
              sub: "sub-ada",
              email: "ada@example.com",
              name: "Ada",
              i: 1,
              e: now / 1000 + 3600,
            }),
            ...(plan.signedOutDest !== "empty" ? { "sec-fetch-dest": plan.signedOutDest } : {}),
          },
        });
        const staleSess = await sessionOf(platform, stalePersonReq);
        const outResp = signedOut(platform, stalePersonReq, HttpServerResponse.text("x", { status: plan.signedOutStatus }));
        const hdr = (name: string): string | null => {
          const h = outResp.headers as unknown as Record<string, string>;
          return h[name] ?? h[name.toLowerCase()] ?? null;
        };
        const expectRedirect = plan.signedOutStatus >= 400 && plan.signedOutDest !== "empty";
        const expectAskOut = plan.signedOutStatus < 400 || expectRedirect;
        const endedSessionHandledSafely =
          staleSess === null &&
          (expectAskOut ? hdr(ASK) === "out" : hdr(ASK) === null) &&
          (expectRedirect ? outResp.status === 302 && hdr("location") === "/documents?tab=1" : outResp.status === plan.signedOutStatus);

        // 8. Single-use OAuth handoff
        const c1 = await grants.claimHandoff("ch-1", "http://127.0.0.1:4000/cb", "st-1", plan.handoffFirst, now);
        const c2 = await grants.claimHandoff("ch-1", "http://127.0.0.1:4000/cb", "st-1", plan.handoffSecond, now + 100);
        const handoffSingleUse = c1.claimed === true && c2.claimed === false && c2.outcome === plan.handoffFirst;

        observe("checks", {
          agentMakeRefused,
          agentSetScopeRefused,
          noTokenMintingToolExposed,
          docTokenNoAdminPower,
          docTokenCannotWiden,
          docTokenBlockedOnOtherDoc,
          viewRequestStripsSpoofAndIsolates,
          doubleExchangeRevokesGrant,
          noAccessUserRefused,
          endedSessionHandledSafely,
          handoffSingleUse,
        });
      },
    },
  ],
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "checks")?.value;
    return differs("SPEC.AUTH.RULE1_GRANTS_AND_ISOLATION", "checks", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-doc-token-admin-escalation",
      law: "SPEC.AUTH.RULE1_GRANTS_AND_ISOLATION",
      history: "rule1-doc-token-revocation-and-page-401-redirect",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), docTokenNoAdminPower: false } } : o
        ),
    },
    {
      name: "catches-double-exchange-not-revoked",
      law: "SPEC.AUTH.RULE1_GRANTS_AND_ISOLATION",
      history: "rule1-api-403-no-cloudfront-out-header",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), doubleExchangeRevokesGrant: false } } : o
        ),
    },
  ],
});
