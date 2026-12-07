// Agent-auth oracle: verifies existing external & embedded agent auth mechanisms and code-vs-plan
// findings directly against real gate/, server/identity/, server/api.ts, server/operations/,
// agents/person/, deploy/hosts/aws/, and dev/demos/agent-space.spec.ts with zero module mocks.

import { Schema } from "effect";
import { accessCaller } from "../../../gate/access.ts";
import { buildFunction, buildLambda, FUNCTION_MAX, PARTS } from "../../../gate/build.ts";
import {
  after,
  ASK,
  CALLER,
  type Config,
  DEVICE_AUTH,
  DEVICE_POLL,
  FORM,
  gate,
  open,
  RESOURCE,
  seal,
  SERVER,
  SIGN_IN_DAYS,
  TOKEN,
} from "../../../gate/core.ts";
import { writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { agentApi } from "../../../agents/person/routes.ts";
import { PersonAgents } from "../../../agents/person/sessions.ts";
import { gateSettings, INLINE_MAX } from "../../../deploy/hosts/aws/gate.ts";
import { serverApi } from "../../../server/api.ts";
import { Directory } from "../../../server/directory/index.ts";
import { respond } from "../../../server/http.ts";
import { authorize } from "../../../server/identity/authorize.ts";
import { GRANT_DAYS, Grants, type Maker, NOT_FOR_AGENTS, ScopeError } from "../../../server/identity/grants.ts";
import { sessionOf } from "../../../server/identity/admit.ts";
import { tokensRoutes } from "../../../server/identity/tokens-page.ts";
import type { Platform } from "../../../server/platform.ts";
import { VIA } from "../../../shared/attribution.ts";
import { memory, objectSql } from "../../../tests/helpers/memory-sql.ts";
import AGENT_SPACE_SPEC from "../../demos/agent-space.spec.ts";
import { expandMatrix } from "../../demos/demo-spec.ts";
import { verifyDemoSpec } from "../../demos/verify-demo-core.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { BASE_NOW_MS, makeReq, TEST_KEY } from "./harness.ts";

const BASE_NOW_S = Math.floor(BASE_NOW_MS / 1000);
const ORIGIN = "https://erga.example.com";
const CHALLENGE = "A".repeat(43);

// ============================================================================
// Oracle 1: Gate Perimeter, Stateless Refresh, AWS Budgets & Bypass Findings
// ============================================================================

const GateFindingSchema = Schema.Literals([
  "oauth-false-still-takes-bearer-and-pasted",
  "device-and-bridge-routes-bypass-sso-to-origin",
  "revoked-grant-refresh-still-mints-at-gate",
  "grant-days-uncapped-by-sign-in-days",
  "aws-edge-function-and-lambda-budgets",
  "access-mode-rejects-erga-bearer-and-oauth",
]);
type GateFinding = typeof GateFindingSchema.Type;

defineOracle<GateFinding, GateFinding, { ok: true }>({
  id: "gate.agent-auth-perimeter-findings",
  owns: ["gate/core.ts", "gate/agents.ts", "gate/access.ts", "gate/build.ts", "deploy/hosts/aws/gate.ts"],
  law: {
    id: "gate.agent-auth-perimeter",
    statement:
      "Locks down the exact current behavior of agent auth at gate(): oauth:false still accepts Bearer a. and signs pasted tokens; open:false + oauth:true forwards 6 unauthenticated device/llms/bridge routes as nobody to origin; stateless /oauth/token refresh checks only user removal (not grant revocation); grantDays is independent of sign-in hours; CloudFront Functions & Lambda@Edge sit near their 10 KB / 4 KB limits; CF Access ignores Erga Bearer tokens and blocks Erga OAuth.",
    authority: "gate/core.ts:399-411,468-485,816-843; gate/agents.ts:196-234; deploy/hosts/aws/gate.ts:41-51",
  },
  histories: {
    enumerated: [
      { name: "oauth-false-still-takes-bearer-and-pasted", history: "oauth-false-still-takes-bearer-and-pasted" },
      { name: "device-and-bridge-routes-bypass-sso-to-origin", history: "device-and-bridge-routes-bypass-sso-to-origin" },
      { name: "revoked-grant-refresh-still-mints-at-gate", history: "revoked-grant-refresh-still-mints-at-gate" },
      { name: "grant-days-uncapped-by-sign-in-days", history: "grant-days-uncapped-by-sign-in-days" },
      { name: "aws-edge-function-and-lambda-budgets", history: "aws-edge-function-and-lambda-budgets" },
      { name: "access-mode-rejects-erga-bearer-and-oauth", history: "access-mode-rejects-erga-bearer-and-oauth" },
    ],
  },
  states: [
    "oauth-false-still-takes-bearer-and-pasted",
    "device-and-bridge-routes-bypass-sso-to-origin",
    "revoked-grant-refresh-still-mints-at-gate",
    "grant-days-uncapped-by-sign-in-days",
    "aws-edge-function-and-lambda-budgets",
    "access-mode-rejects-erga-bearer-and-oauth",
  ],
  determinism: true,
  model: () => ({ ok: true as const }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(kind, observe) {
        observe("reach", kind);
        const ssoCfg = (overrides: Partial<Config> = {}): Config => ({
          key: TEST_KEY,
          shell: "erga.example.com",
          content: "example-pages.com",
          https: true,
          open: false,
          idp: { sso: { authorize: "https://idp.example.com/auth", client: "cid", scope: "openid email profile" } },
          oauth: true,
          ...overrides,
        });

        switch (kind) {
          case "oauth-false-still-takes-bearer-and-pasted": {
            const cfg = ssoCfg({ oauth: false });
            const tok = await seal(webPort, TEST_KEY, "a", { p: "sso", sub: "u1", g: "g1" }, BASE_NOW_S + 3600);
            const mcpRes = await gate(
              makeReq({ method: "POST", host: cfg.shell, path: "/mcp", headers: { authorization: `Bearer ${tok}` } }),
              cfg,
              webPort
            );
            const apiRes = await gate(
              makeReq({ method: "POST", host: cfg.shell, path: "/api/tools/list_documents", headers: { authorization: `Bearer ${tok}` } }),
              cfg,
              webPort
            );
            const pasted = await after(
              makeReq({ method: "POST", host: cfg.shell, path: "/tokens/new", headers: { origin: ORIGIN } }),
              cfg,
              webPort,
              `token g1 ${BASE_NOW_S + 3600}`,
              { kind: "person", p: "sso", sub: "u1", email: "ada@example.com", name: "Ada", i: BASE_NOW_MS, e: BASE_NOW_S + 86400 }
            );
            const awsDefault = gateSettings(
              { app: "erga.example.com", appZone: "Z1", pages: "example-pages.com", pagesZone: "Z2" },
              {
                issuer: "https://idp.example.com",
                authorize: "https://idp.example.com/auth",
                token: "https://idp.example.com/token",
                clientId: "cid",
              }
            );
            const ok =
              mcpRes.do === "forward" &&
              mcpRes.caller.kind === "agent" &&
              apiRes.do === "forward" &&
              apiRes.caller.kind === "agent" &&
              !!pasted?.headers[TOKEN] &&
              awsDefault.oauth === true;
            observe("ok", ok);
            break;
          }
          case "device-and-bridge-routes-bypass-sso-to-origin": {
            // With open:false and oauth:true (AWS SSO default today), 6 unauthenticated paths forward as nobody to origin.
            const cfg = ssoCfg({ open: false, oauth: true });
            const postPaths = [DEVICE_AUTH, DEVICE_POLL];
            const getPaths = ["/llms.txt", "/bridge/install.sh", "/bridge/latest.json", "/bridge/bridge.js"];
            const postAns = await Promise.all(
              postPaths.map((path) => gate(makeReq({ method: "POST", host: cfg.shell, path }), cfg, webPort))
            );
            const getAns = await Promise.all(getPaths.map((path) => gate(makeReq({ method: "GET", host: cfg.shell, path }), cfg, webPort)));
            // With oauth:false, all 6 are blocked at the SSO gate (401).
            const offCfg = ssoCfg({ open: false, oauth: false });
            const offAns = await Promise.all(
              [...postPaths.map((p) => ["POST", p] as const), ...getPaths.map((p) => ["GET", p] as const)].map(([method, path]) =>
                gate(makeReq({ method, host: offCfg.shell, path }), offCfg, webPort)
              )
            );
            const ok =
              postAns.every((a) => a.do === "forward" && a.caller.kind === "none") &&
              getAns.every((a) => a.do === "forward" && a.caller.kind === "none") &&
              offAns.every((a) => a.do === "respond" && a.status === 401);
            observe("ok", ok);
            break;
          }
          case "revoked-grant-refresh-still-mints-at-gate": {
            // Stateless gate refresh checks only user removal (Port.denied), never per-grant revocation.
            const cfg = ssoCfg();
            const rTok = await seal(
              webPort,
              TEST_KEY,
              "r",
              { p: "sso", sub: "u1", g: "revoked-grant-1", k: "Erga-Bridge.abc123", u: BASE_NOW_S + 86400 * 30, x: "ex1" },
              BASE_NOW_S + 86400 * 30
            );
            const body = new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: rTok,
              client_id: "Erga-Bridge.abc123",
            }).toString();
            const ans = await gate(
              makeReq({ method: "POST", host: cfg.shell, path: "/oauth/token", headers: { [FORM]: body } }),
              cfg,
              webPort
            );
            const parsed = ans.do === "respond" && ans.status === 200 ? (JSON.parse(ans.body) as { access_token?: string }) : null;
            // Even when Port.denied blocks a removed user, a grant-only revoke (user still allowed) mints fresh a.
            const deniedAns = await gate(
              makeReq({ method: "POST", host: cfg.shell, path: "/oauth/token", headers: { [FORM]: body } }),
              cfg,
              { ...webPort, denied: async () => true }
            );
            const ok =
              ans.do === "respond" &&
              ans.status === 200 &&
              !!parsed?.access_token &&
              parsed.access_token.startsWith("a.") &&
              deniedAns.do === "respond" &&
              deniedAns.status === 400;
            observe("ok", ok);
            break;
          }
          case "grant-days-uncapped-by-sign-in-days": {
            // Even with a 1-day human sign-in cookie (hours: 24), grant expiry defaults to 30 days (not capped by hours).
            const cfg = ssoCfg({ hours: 24 });
            const end30 = BASE_NOW_S + 30 * 86400;
            const res = await after(
              makeReq({ method: "POST", host: cfg.shell, path: "/tokens/new", headers: { origin: ORIGIN } }),
              cfg,
              webPort,
              `token g1 ${end30}`,
              { kind: "person", p: "sso", sub: "u1", email: "ada@example.com", name: "Ada", i: BASE_NOW_MS, e: BASE_NOW_S + 86400 }
            );
            const tok = res?.headers[TOKEN] ?? "";
            const opened = await open<{ e: number }>(webPort, TEST_KEY, "a", tok, BASE_NOW_S);
            const ok =
              SIGN_IN_DAYS === 30 && GRANT_DAYS === 30 && opened != null && opened.e === end30 && opened.e > BASE_NOW_S + 24 * 3600;
            observe("ok", ok);
            break;
          }
          case "aws-edge-function-and-lambda-budgets": {
            const awsCfg = gateSettings(
              { app: "erga.example.com", appZone: "Z1", pages: "example-pages.com", pagesZone: "Z2" },
              {
                issuer: "https://idp.example.com",
                authorize: "https://idp.example.com/auth",
                token: "https://idp.example.com/token",
                end: "https://idp.example.com/logout",
                clientId: "cid",
              },
              14
            );
            const sizes = Object.fromEntries(
              await Promise.all(PARTS.map(async (p) => [p, (await buildFunction(p, awsCfg)).length] as const))
            );
            const lam = await buildLambda({
              shell: "erga.example.com",
              region: "us-east-1",
              idp: {
                sso: {
                  issuer: "https://idp.example.com",
                  token: "https://idp.example.com/token",
                  client: "cid",
                  secret: "/erga-gate/s/idp-secret",
                },
              },
            });
            const ok =
              PARTS.length === 4 &&
              sizes.edge <= FUNCTION_MAX &&
              sizes.request <= FUNCTION_MAX &&
              sizes.response <= FUNCTION_MAX &&
              sizes.agents <= FUNCTION_MAX &&
              sizes.edge > 9_000 &&
              sizes.request > 9_000 &&
              sizes.response > 9_000 &&
              lam.length <= INLINE_MAX &&
              INLINE_MAX - lam.length < 600;
            observe("ok", ok);
            break;
          }
          case "access-mode-rejects-erga-bearer-and-oauth": {
            const cfg = ssoCfg({ idp: "access", oauth: true });
            const port = { ...webPort, access: accessCaller };
            const ergaTok = await seal(webPort, TEST_KEY, "a", { p: "sso", sub: "u1", g: "g1" }, BASE_NOW_S + 3600);
            const withErgaBearer = await gate(
              makeReq({ method: "POST", host: cfg.shell, path: "/mcp", headers: { authorization: `Bearer ${ergaTok}` } }),
              cfg,
              port
            );
            const metaAns = await gate(makeReq({ method: "GET", host: cfg.shell, path: RESOURCE }), cfg, port);
            const serverMetaAns = await gate(makeReq({ method: "GET", host: cfg.shell, path: SERVER }), cfg, port);
            const withAccessJwt = await gate(
              makeReq({
                method: "POST",
                host: cfg.shell,
                path: "/mcp",
                access: { p: "access", sub: "u1", email: "ada@example.com", name: "Ada", e: BASE_NOW_S + 900, oauthClient: "cli-1" },
              }),
              cfg,
              port
            );
            const ok =
              withErgaBearer.do === "respond" &&
              withErgaBearer.status === 401 &&
              metaAns.do === "respond" &&
              metaAns.status === 401 &&
              serverMetaAns.do === "respond" &&
              serverMetaAns.status === 401 &&
              withAccessJwt.do === "forward" &&
              withAccessJwt.caller.kind === "agent" &&
              withAccessJwt.caller.p === "access" &&
              withAccessJwt.caller.c === "cli-1";
            observe("ok", ok);
            break;
          }
        }
      },
    },
  ],
  check: (kind, trace, expected) =>
    differs("gate.agent-auth-perimeter", kind, trace.find((o) => o.checkpoint === "ok")?.value, expected.ok) ?? pass,
  calibrations: [
    {
      name: "catches-unauth-device-bypass-regression",
      law: "gate.agent-auth-perimeter",
      history: "device-and-bridge-routes-bypass-sso-to-origin",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
  ],
});

// ============================================================================
// Oracle 2: Revocation Gaps, Delegation, Rule 1 & DemoSpec Verification
// ============================================================================

const DelegationCaseSchema = Schema.Literals([
  "live-bridge-ws-survives-grant-revoke",
  "sign-out-leaves-agent-grants-alive",
  "access-client-grant-locks-out-after-expiry",
  "document-scope-unavailable-in-oauth-authorize",
  "external-agent-bypasses-asks-and-rule1-holds",
  "embedded-panel-refuses-external-agents",
  "bridge-attribution-collapses-without-grant-id",
  "agent-space-spec-verifies",
]);
type DelegationCase = typeof DelegationCaseSchema.Type;

async function makeHarness() {
  const sql = memory();
  const dir = new Directory(sql, { admins: ["root"] });
  const root = { login: "root", admin: true };
  await dir.users.add(root, "ada");
  await dir.users.setRole(root, "ada", "admin");
  await dir.identities.link("ada", {
    provider: "github",
    subject: "1001",
    handle: "ada",
    name: "Ada",
    emails: [{ email: "ada@example.com", verified: true }],
    groups: [],
  });
  await dir.identities.link("ada", {
    provider: "access",
    subject: "acc-1001",
    handle: "ada@example.com",
    name: "Ada",
    emails: [{ email: "ada@example.com", verified: true }],
    groups: [],
  });
  await dir.add({ id: "doc11111", owner: "ada", title: "One", created: 1, expires: null });
  await dir.add({ id: "doc22222", owner: "ada", title: "Two", created: 1, expires: null });
  const grants = new Grants(sql, dir);
  const platform = {
    agentSettings: async () => ({ missing: "no key" }),
    directory: dir,
    grants,
    signIn: { mode: "oauth", apps: {}, origins: {}, issuer: null, devLogin: null, encryptionKey: null },
    sessionOf: (request: Request) => sessionOf(platform, request),
    dev: () => false,
    deploy: { version: null, domains: [], app: null, deployer: null },
    docs: {
      list: async (login: string) => (await dir.lists.list(login)).map((d) => ({ ...d, modified: d.created })),
      delete: async () => true,
    },
  } as unknown as Platform;
  const ada: Maker = { login: "ada", provider: "github", subject: "1001" };
  return { sql, dir, grants, platform, ada, root };
}

defineOracle<DelegationCase, DelegationCase, { ok: true }>({
  id: "security.agent-delegation-and-revocation-gaps",
  owns: [
    "server/identity/grants.ts",
    "server/identity/admit.ts",
    "server/identity/authorize.ts",
    "server/identity/tokens-page.ts",
    "agents/person/sessions.ts",
    "agents/person/routes.ts",
    "shared/attribution.ts",
    "dev/demos/agent-space.spec.ts",
  ],
  law: {
    id: "security.agent-delegation-revocation",
    statement:
      "Locks down verified behavior and gaps across agent grants: open PersonAgents bridge WebSockets survive grants.revoke() while HTTP rejects in 0s; browser sign-out (endSessions) leaves agent grants alive; forAccessClient() permanently locks out an expired Access client_id; /oauth/authorize cannot mint single-document scope; external agents bypass asks confirmation (can revoke other grants) while Rule 1 blocks all token minting; POST /api/agent refuses external agents (403); VIA.token omits grant_id; and agent-space.spec.ts verifies cleanly against real gate().",
    authority:
      "server/identity/grants.ts:235-348; server/identity/admit.ts:100-167; server/identity/authorize.ts:123; agents/person/sessions.ts:835-994; agents/person/routes.ts:135-137",
  },
  histories: {
    enumerated: [
      { name: "live-bridge-ws-survives-grant-revoke", history: "live-bridge-ws-survives-grant-revoke" },
      { name: "sign-out-leaves-agent-grants-alive", history: "sign-out-leaves-agent-grants-alive" },
      { name: "access-client-grant-locks-out-after-expiry", history: "access-client-grant-locks-out-after-expiry" },
      { name: "document-scope-unavailable-in-oauth-authorize", history: "document-scope-unavailable-in-oauth-authorize" },
      { name: "external-agent-bypasses-asks-and-rule1-holds", history: "external-agent-bypasses-asks-and-rule1-holds" },
      { name: "embedded-panel-refuses-external-agents", history: "embedded-panel-refuses-external-agents" },
      { name: "bridge-attribution-collapses-without-grant-id", history: "bridge-attribution-collapses-without-grant-id" },
      { name: "agent-space-spec-verifies", history: "agent-space-spec-verifies" },
    ],
  },
  states: [
    "live-bridge-ws-survives-grant-revoke",
    "sign-out-leaves-agent-grants-alive",
    "access-client-grant-locks-out-after-expiry",
    "document-scope-unavailable-in-oauth-authorize",
    "external-agent-bypasses-asks-and-rule1-holds",
    "embedded-panel-refuses-external-agents",
    "bridge-attribution-collapses-without-grant-id",
    "agent-space-spec-verifies",
  ],
  determinism: true,
  model: () => ({ ok: true as const }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(kind, observe) {
        observe("reach", kind);
        switch (kind) {
          case "live-bridge-ws-survives-grant-revoke": {
            const { grants, platform, ada } = await makeHarness();
            const g = await grants.make(ada, "Erga Bridge", { scope: "documents" });
            let closed = false;
            const sent: string[] = [];
            const agents = new PersonAgents({ sql: objectSql(), platform });
            const conn = agents.joinBridge(
              { login: "ada", grantId: g.id, label: g.label, onlyDoc: null, origin: ORIGIN },
              (t) => sent.push(t),
              () => {
                closed = true;
              }
            );
            conn.message(JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "Claude Code" }));
            // Revoke the grant in D1.
            const revoked = await grants.revoke("ada", g.id);
            // HTTP sessionOf immediately returns null (0s revocation on HTTP).
            const httpReq = new Request(`${ORIGIN}/mcp`, {
              method: "POST",
              headers: { [CALLER]: writeCaller({ kind: "agent", p: "github", sub: "1001", g: g.id }, webPort) },
            });
            const httpSess = await platform.sessionOf(httpReq);
            // Finding: already-open bridge WS is NOT closed and still accepts bind frames!
            conn.message(JSON.stringify({ type: "bind", doc: "doc11111" }));
            const stateAfter = await agents.agentState("ada", "doc11111", ORIGIN);
            const bridgeStillActive = Boolean(stateAfter.models?.some((m) => m.id === "local:b1"));
            const ok = revoked === true && httpSess === null && closed === false && bridgeStillActive === true;
            observe("ok", ok);
            break;
          }
          case "sign-out-leaves-agent-grants-alive": {
            const { dir, grants, platform, ada } = await makeHarness();
            const g = await grants.make(ada, "Erga Bridge", { scope: "documents" });
            const issuedAt = Date.now() - 10_000;
            await dir.users.endSessions("ada", Date.now());
            const browserReq = new Request(`${ORIGIN}/documents`, {
              headers: {
                [CALLER]: writeCaller(
                  { kind: "person", p: "github", sub: "1001", email: "ada@example.com", name: "Ada", i: issuedAt, e: BASE_NOW_S + 3600 },
                  webPort
                ),
              },
            });
            const agentReq = new Request(`${ORIGIN}/mcp`, {
              method: "POST",
              headers: { [CALLER]: writeCaller({ kind: "agent", p: "github", sub: "1001", g: g.id }, webPort) },
            });
            const browserSess = await platform.sessionOf(browserReq);
            const agentSess = await platform.sessionOf(agentReq);
            const ok = browserSess === null && agentSess != null && agentSess.agent?.id === g.id;
            observe("ok", ok);
            break;
          }
          case "access-client-grant-locks-out-after-expiry": {
            const { grants } = await makeHarness();
            const t0 = 1_800_000_000_000;
            const first = await grants.forAccessClient({ p: "access", sub: "acc-1001", c: "client-abc" }, "ada", "Erga Bridge", t0);
            const afterExpiry = await grants.forAccessClient(
              { p: "access", sub: "acc-1001", c: "client-abc" },
              "ada",
              "Erga Bridge",
              t0 + (GRANT_DAYS + 1) * 86_400_000
            );
            const ok = first != null && first.scope === "documents" && afterExpiry === null;
            observe("ok", ok);
            break;
          }
          case "document-scope-unavailable-in-oauth-authorize": {
            const { grants, platform } = await makeHarness();
            const authzUrl = `${ORIGIN}/oauth/authorize?${new URLSearchParams({
              response_type: "code",
              client_id: "Erga-Bridge.abc123",
              redirect_uri: "http://127.0.0.1:49111/cb",
              code_challenge: CHALLENGE,
              code_challenge_method: "S256",
              state: "st-1",
            }).toString()}`;
            // Submitting scope=document on /oauth/authorize still mints a "documents" grant!
            const req = new Request(authzUrl, {
              method: "POST",
              headers: {
                origin: ORIGIN,
                "content-type": "application/x-www-form-urlencoded",
                [CALLER]: writeCaller(
                  { kind: "person", p: "github", sub: "1001", email: "ada@example.com", name: "Ada", i: Date.now(), e: BASE_NOW_S + 3600 },
                  webPort
                ),
              },
              body: "answer=approve&scope=document",
            });
            const res = await respond(authorize, req, platform);
            const ask = res.headers.get(ASK) ?? "";
            const listed = await grants.list("ada", 10);
            const made = listed.grants[0];
            // Meanwhile, a document grant created via Grants.make cannot be widened by setScope.
            const oneDoc = await grants.make({ login: "ada", provider: "github", subject: "1001" }, "One", {
              scope: "document",
              docId: "doc11111",
            });
            let widenBlocked = false;
            try {
              await grants.setScope({ login: "ada", provider: "github", subject: "1001" }, oneDoc.id, "documents");
            } catch (e) {
              widenBlocked = e instanceof ScopeError;
            }
            const ok = ask.startsWith("code ") && made?.scope === "documents" && widenBlocked === true;
            observe("ok", ok);
            break;
          }
          case "external-agent-bypasses-asks-and-rule1-holds": {
            const { grants, platform, ada } = await makeHarness();
            const g1 = await grants.make(ada, "Agent One", { scope: "documents" });
            const g2 = await grants.make(ada, "Agent Two", { scope: "documents" });
            const gAdmin = await grants.make(ada, "Admin Agent", { scope: "admin" });
            const gDoc = await grants.make(ada, "Doc Agent", { scope: "document", docId: "doc11111" });
            // Finding: Agent One (documents scope) revokes Agent Two directly with no asks confirmation.
            const revokeRes = await respond(
              serverApi,
              new Request(`${ORIGIN}/api/tools/revoke`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  [CALLER]: writeCaller({ kind: "agent", p: "github", sub: "1001", g: g1.id }, webPort),
                },
                body: JSON.stringify({ token: g2.id }),
              }),
              platform
            );
            // Document-scoped agent cannot call wide op revoke (403).
            const docRevokeRes = await respond(
              serverApi,
              new Request(`${ORIGIN}/api/tools/revoke`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  [CALLER]: writeCaller({ kind: "agent", p: "github", sub: "1001", g: gDoc.id }, webPort),
                },
                body: JSON.stringify({ token: g1.id }),
              }),
              platform
            );
            // Rule 1: Even an admin-scoped agent cannot mint a token via /tokens/new, /tokens/scope, or Grants.make.
            const mintRes = await respond(
              tokensRoutes,
              new Request(`${ORIGIN}/tokens/new`, {
                method: "POST",
                headers: {
                  origin: ORIGIN,
                  "content-type": "application/json",
                  [CALLER]: writeCaller({ kind: "agent", p: "github", sub: "1001", g: gAdmin.id }, webPort),
                },
                body: JSON.stringify({ label: "Escalated", scope: "admin" }),
              }),
              platform
            );
            const scopeRes = await respond(
              tokensRoutes,
              new Request(`${ORIGIN}/tokens/scope`, {
                method: "POST",
                headers: {
                  origin: ORIGIN,
                  "content-type": "application/json",
                  [CALLER]: writeCaller({ kind: "agent", p: "github", sub: "1001", g: gAdmin.id }, webPort),
                },
                body: JSON.stringify({ id: g1.id, scope: "admin" }),
              }),
              platform
            );
            let directMakeBlocked = false;
            try {
              await grants.make({ ...ada, via: VIA.token(gAdmin.label) }, "Nope", { scope: "documents" });
            } catch (e) {
              directMakeBlocked = e instanceof ScopeError && e.message === NOT_FOR_AGENTS;
            }
            const ok =
              revokeRes.status === 200 &&
              (await grants.good({ p: "github", sub: "1001", g: g2.id })) === null &&
              docRevokeRes.status === 403 &&
              mintRes.status === 403 &&
              scopeRes.status === 403 &&
              directMakeBlocked === true;
            observe("ok", ok);
            break;
          }
          case "embedded-panel-refuses-external-agents": {
            const { grants, platform, ada } = await makeHarness();
            const gAdmin = await grants.make(ada, "Admin Agent", { scope: "admin" });
            const res = await respond(
              agentApi,
              new Request(`${ORIGIN}/api/agent`, {
                method: "POST",
                headers: {
                  origin: ORIGIN,
                  "content-type": "application/json",
                  [CALLER]: writeCaller({ kind: "agent", p: "github", sub: "1001", g: gAdmin.id }, webPort),
                },
                body: JSON.stringify({ text: "hello" }),
              }),
              platform
            );
            observe("ok", res.status === 403);
            break;
          }
          case "bridge-attribution-collapses-without-grant-id": {
            const { sql, grants, ada } = await makeHarness();
            const g1 = await grants.make(ada, "Erga Bridge", { scope: "documents" });
            const g2 = await grants.make(ada, "Erga Bridge", { scope: "documents" });
            await grants.revoke("ada", g2.id, VIA.token(g1.label));
            const rows = await sql.all<{ by: string; via: string | null }>(
              "SELECT by, via FROM server_config_versions ORDER BY rowid DESC LIMIT 1"
            );
            const ok =
              VIA.token(g1.label) === "a shared agent (Erga Bridge)" &&
              VIA.token(g1.label) === VIA.token(g2.label) &&
              rows[0]?.by === "ada" &&
              rows[0]?.via === "a shared agent (Erga Bridge)" &&
              !rows[0]?.via?.includes(g1.id);
            observe("ok", ok);
            break;
          }
          case "agent-space-spec-verifies": {
            const combos = expandMatrix(AGENT_SPACE_SPEC.matrix);
            const ledger = await verifyDemoSpec(AGENT_SPACE_SPEC, { trace: false });
            const ok = ledger.ok && combos.length === 64 && ledger.gateChecks > 100 && ledger.issues.length === 0;
            observe("ok", ok);
            break;
          }
        }
      },
    },
  ],
  check: (kind, trace, expected) =>
    differs("security.agent-delegation-revocation", kind, trace.find((o) => o.checkpoint === "ok")?.value, expected.ok) ?? pass,
  calibrations: [
    {
      name: "catches-live-ws-revocation-gap",
      law: "security.agent-delegation-revocation",
      history: "live-bridge-ws-survives-grant-revoke",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
  ],
});
