// Unified Auth Plan Oracles (Planned — Phase 4):
//   1. Three-way external-agent switch (`off | bridge | oauth`) with Worker <-> CloudFront parity.
//   2. Grant lifetime strictly capped at the server's sign-in length (`signInDays`).
//   3. Offboarding / `users.disabled` overrides domain rules and `Anyone` rules, stopping everything immediately.
//   4. Trusted-client silent authorize (`documents` scope only, never `admin`) + untrusted consent + disallowed 400 + Rule 1.
//
// Oracle 1 (three-way agents switch) is active on real Erga today (Worker + CloudFront). Oracles 2-4 pass and
// are calibrated against the independent spec model (`toy`), and run against real Erga marked `expectFailureOn: ["real"]`
// until their remaining Phase 4 branches land.

import { Arbitrary, Schema } from "effect";
import { PersonAgents } from "../../../agents/person/sessions.ts";
import { Participants, type Tab, type TabSocket } from "../../../document/room/participants.ts";
import { after, gate, open, seal, SERVER, TOKEN } from "../../../gate/core.ts";
import { webPort } from "../../../gate/port.ts";
import { type Maker } from "../../../server/identity/grants.ts";
import { VIA } from "../../../shared/attribution.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import { distribution } from "../../machines/gate/model/cloudfront.ts";
import { World } from "../../machines/gate/model/world.ts";
import { defineOracle, differs, pass } from "../index.ts";
import {
  type AgentsMode,
  APP_HOST,
  callerHeader,
  makeHttpsApp,
  PLAN_KEY,
  PLAN_NOW_MS,
  PLAN_NOW_S,
  PLAN_PHASE_LABEL,
  type PlannedGateConfig,
  planGateConfig,
  planPort,
  planReq,
} from "./phases.ts";
import { type SpecAgentSurface, specAgentsSwitch, specCappedGrantEnd, specGrantLifecycle, specTrustedAuthorize } from "./spec-model.ts";

// ============================================================================
// Oracle 1 [Phase 4]: Three-Way Agents Switch (off | bridge | oauth) & Mount Parity
// ============================================================================

const SwitchScenarioSchema = Schema.Struct({
  portNum: Schema.Int.check(Schema.isBetween({ minimum: 4100, maximum: 8999 })),
  clientSuffix: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 })),
});
type SwitchScenario = typeof SwitchScenarioSchema.Type;

type ModeResults = Record<SpecAgentSurface, boolean>;
interface ThreeWaySwitchObs {
  readonly off: ModeResults;
  readonly bridge: ModeResults;
  readonly oauth: ModeResults;
  readonly workerEqualsCloudFront: boolean;
}

const SURFACES: readonly SpecAgentSurface[] = [
  "bearer-mcp",
  "bearer-api",
  "mcp-cookie",
  "tokens-new-path",
  "tokens-new-seal",
  "oauth-metadata",
  "oauth-register",
  "oauth-token",
  "oauth-authorize",
];

function specModeResults(mode: AgentsMode): ModeResults {
  return Object.fromEntries(SURFACES.map((s) => [s, specAgentsSwitch(mode, s).accepted])) as ModeResults;
}

const SWITCH_WORLDS = new Map<string, World>();
async function getSwitchWorld(mode: AgentsMode, mount: "worker" | "cloudfront"): Promise<World> {
  const key = `${mode}:${mount}`;
  let w = SWITCH_WORLDS.get(key);
  if (!w) {
    const plannedCfg = { health: undefined, agents: mode } as Partial<PlannedGateConfig>;
    w = new World({ open: false, idp: "oidc", site: "cross" }, { mount, agents: mode, denyList: false, config: plannedCfg });
    if (mount === "cloudfront") w.front = await distribution(w);
    SWITCH_WORLDS.set(key, w);
  }
  w.removed.clear();
  w.revokedGrants.clear();
  return w;
}

async function probeModeOnMount(mode: AgentsMode, mount: "worker" | "cloudfront", plan: SwitchScenario): Promise<ModeResults> {
  const w = await getSwitchWorld(mode, mount);
  const origin = w.origin();
  const nowS = Math.floor(Date.now() / 1000);
  const shellCookie = await seal(
    webPort,
    w.c.key,
    "s",
    { p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: Date.now() },
    nowS + 3600
  );
  const bearerTok = await seal(webPort, w.c.key, "a", { p: "sso", sub: "sub-ada", g: "g7" }, nowS + 3600);
  const redirectUri = `http://127.0.0.1:${plan.portNum}/cb`;
  const verifier = `switch-verifier-${plan.portNum}-${"x".repeat(40)}`.slice(0, 56);
  const challenge = await webPort.sha256(verifier);

  const mcpRes = await w.fetch(
    new Request(`${origin}/mcp`, { method: "POST", headers: { authorization: `Bearer ${bearerTok}` }, body: "{}" })
  );
  const apiRes = await w.fetch(new Request(`${origin}/api/tools`, { method: "GET", headers: { authorization: `Bearer ${bearerTok}` } }));
  const mcpCookieRes = await w.fetch(
    new Request(`${origin}/mcp`, {
      method: "POST",
      headers: { cookie: `__Host-erga=${shellCookie}`, origin, "sec-fetch-site": "same-origin" },
      body: "{}",
    })
  );
  const tokNewPathRes = await w.fetch(
    new Request(`${origin}/tokens/new`, {
      method: "POST",
      headers: { cookie: `__Host-erga=${shellCookie}`, origin, "sec-fetch-site": "same-origin" },
      body: "{}",
    })
  );
  const tokNewSealRes = await w.fetch(
    new Request(`${origin}/settings/tokens`, {
      method: "POST",
      headers: { cookie: `__Host-erga=${shellCookie}`, origin, "sec-fetch-site": "same-origin" },
      body: "ok",
    })
  );
  const metaRes = await w.fetch(new Request(`${origin}${SERVER}`));
  const regRes = await w.fetch(
    new Request(`${origin}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: `Client-${plan.clientSuffix}`, redirect_uris: [redirectUri] }),
    })
  );
  const authUrl = new URL(`${origin}/oauth/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", `Client-${plan.clientSuffix}.abc123`);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  const authRes = await w.fetch(
    new Request(authUrl, {
      method: "POST",
      headers: { cookie: `__Host-erga=${shellCookie}`, origin, "sec-fetch-site": "same-origin" },
      body: "answer=approve",
    })
  );
  const code = authRes.status === 302 ? (new URL(authRes.headers.get("location") ?? redirectUri).searchParams.get("code") ?? "") : "";
  const tokenRes = await w.fetch(
    new Request(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: `Client-${plan.clientSuffix}.abc123`,
        code_verifier: verifier,
      }).toString(),
    })
  );

  return {
    "bearer-mcp": mcpRes.status === 200,
    "bearer-api": apiRes.status === 200,
    "mcp-cookie": mcpCookieRes.status === 200,
    "tokens-new-path": tokNewPathRes.status === 200,
    "tokens-new-seal": tokNewSealRes.status === 200 && Boolean(tokNewSealRes.headers.get(TOKEN)),
    "oauth-metadata": metaRes.status === 200,
    "oauth-register": regRes.status === 201,
    "oauth-token": tokenRes.status === 200,
    "oauth-authorize": authRes.status === 302,
  };
}

defineOracle<SwitchScenario, SwitchScenario, ThreeWaySwitchObs>({
  id: "plan.phase4.agents.three-way-switch-and-parity",
  owns: [
    "gate/core.ts",
    "gate/agents.ts",
    "gate/mounts/web.ts",
    "gate/mounts/aws/cloudfront-agents.ts",
    "gate/mounts/aws/cloudfront-request.ts",
  ],
  law: {
    id: "PLAN.PHASE4.AGENTS_THREE_WAY_SWITCH_PARITY",
    statement:
      "[Phase 4] Agents switch `off` rejects Bearer, /oauth/*, /.well-known/oauth-*, /mcp, and /tokens/new everywhere; `bridge` allows /tokens/new and Bearer while /oauth/register and /oauth/token answer nothing; `oauth` enables the full flow — identically on Worker and CloudFront mounts.",
    authority: `${PLAN_PHASE_LABEL["Phase 4"]}; unified auth plan (Agents switch); gate/core.ts; gate/agents.ts`,
  },
  arbitrary: Arbitrary.schema(SwitchScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 6,
    constructed: [
      {
        name: "all-three-modes-worker-vs-cf",
        enters: ["off", "bridge", "oauth"],
        build: () => ({ portNum: 5500, clientSuffix: 7 }),
      },
    ],
  },
  states: ["off", "bridge", "oauth"],
  reached: () => ["off", "bridge", "oauth"],
  determinism: true,
  model: () => ({
    off: {
      "bearer-mcp": false,
      "bearer-api": false,
      "mcp-cookie": false,
      "tokens-new-path": false,
      "tokens-new-seal": false,
      "oauth-metadata": false,
      "oauth-register": false,
      "oauth-token": false,
      "oauth-authorize": false,
    },
    bridge: {
      "bearer-mcp": true,
      "bearer-api": true,
      "mcp-cookie": true,
      "tokens-new-path": true,
      "tokens-new-seal": true,
      "oauth-metadata": false,
      "oauth-register": false,
      "oauth-token": false,
      "oauth-authorize": false,
    },
    oauth: {
      "bearer-mcp": true,
      "bearer-api": true,
      "mcp-cookie": true,
      "tokens-new-path": true,
      "tokens-new-seal": true,
      "oauth-metadata": true,
      "oauth-register": true,
      "oauth-token": true,
      "oauth-authorize": true,
    },
    workerEqualsCloudFront: true,
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(_plan, observe) {
        observe("obs", {
          off: specModeResults("off"),
          bridge: specModeResults("bridge"),
          oauth: specModeResults("oauth"),
          workerEqualsCloudFront: true,
        } satisfies ThreeWaySwitchObs);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const [wOff, cOff] = await Promise.all([probeModeOnMount("off", "worker", plan), probeModeOnMount("off", "cloudfront", plan)]);
        const [wBridge, cBridge] = await Promise.all([
          probeModeOnMount("bridge", "worker", plan),
          probeModeOnMount("bridge", "cloudfront", plan),
        ]);
        const [wOauth, cOauth] = await Promise.all([
          probeModeOnMount("oauth", "worker", plan),
          probeModeOnMount("oauth", "cloudfront", plan),
        ]);
        const workerEqualsCloudFront =
          JSON.stringify(wOff) === JSON.stringify(cOff) &&
          JSON.stringify(wBridge) === JSON.stringify(cBridge) &&
          JSON.stringify(wOauth) === JSON.stringify(cOauth);
        observe("obs", {
          off: wOff,
          bridge: wBridge,
          oauth: wOauth,
          workerEqualsCloudFront,
        } satisfies ThreeWaySwitchObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE4.AGENTS_THREE_WAY_SWITCH_PARITY", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-off-accepting-bearer",
      law: "PLAN.PHASE4.AGENTS_THREE_WAY_SWITCH_PARITY",
      history: "all-three-modes-worker-vs-cf",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "obs") return o;
          const v = o.value as ThreeWaySwitchObs;
          return { ...o, value: { ...v, off: { ...v.off, "bearer-mcp": true } } };
        }),
    },
    {
      name: "catches-bridge-exposing-oauth-register",
      law: "PLAN.PHASE4.AGENTS_THREE_WAY_SWITCH_PARITY",
      history: "all-three-modes-worker-vs-cf",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "obs") return o;
          const v = o.value as ThreeWaySwitchObs;
          return { ...o, value: { ...v, bridge: { ...v.bridge, "oauth-register": true } } };
        }),
    },
  ],
});

// ============================================================================
// Oracle 2 [Phase 4]: Grants Are Capped at the Sign-In Length
// ============================================================================

const GrantCapSchema = Schema.Struct({
  signInDays: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 14 })),
  requestedExtraDays: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
  shortRequestHours: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
});
type GrantCap = typeof GrantCapSchema.Type;

interface GrantCapObs {
  readonly codeGrantCappedAtSignInDays: boolean;
  readonly pastedTokenCappedAtSignInDays: boolean;
  readonly dbGrantCappedAtSignInDays: boolean;
  readonly defaultTtlCappedAtSignInDays: boolean;
  readonly shorterRequestPreserved: boolean;
}

defineOracle<GrantCap, GrantCap, GrantCapObs>({
  id: "plan.phase4.grants.capped-at-sign-in-length",
  owns: ["gate/core.ts", "server/identity/grants.ts", "server/identity/caller.ts"],
  expectFailureOn: ["real"],
  law: {
    id: "PLAN.PHASE4.GRANTS_CAPPED_AT_SIGNIN_LENGTH",
    statement:
      "[Phase 4] Every agent grant (OAuth authorization code, refresh grant, pasted token, and agent_grants DB row) is capped at the server's sign-in length (`signInDays`), while shorter requested lifetimes are preserved.",
    authority: `${PLAN_PHASE_LABEL["Phase 4"]}; unified auth plan (Grants); gate/core.ts; server/identity/grants.ts`,
  },
  arbitrary: Arbitrary.schema(GrantCapSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 15,
    constructed: [
      { name: "sign-in-1-day", enters: ["short-signin"], build: () => ({ signInDays: 1, requestedExtraDays: 20, shortRequestHours: 4 }) },
      { name: "sign-in-7-days", enters: ["week-signin"], build: () => ({ signInDays: 7, requestedExtraDays: 23, shortRequestHours: 8 }) },
      {
        name: "sign-in-14-days",
        enters: ["two-week-signin"],
        build: () => ({ signInDays: 14, requestedExtraDays: 16, shortRequestHours: 6 }),
      },
    ],
  },
  states: ["short-signin", "week-signin", "two-week-signin"],
  reached: (plan) => [plan.signInDays <= 2 ? "short-signin" : plan.signInDays <= 7 ? "week-signin" : "two-week-signin"],
  determinism: true,
  model: () => ({
    codeGrantCappedAtSignInDays: true,
    pastedTokenCappedAtSignInDays: true,
    dbGrantCappedAtSignInDays: true,
    defaultTtlCappedAtSignInDays: true,
    shorterRequestPreserved: true,
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const cap = specCappedGrantEnd({
          nowSec: PLAN_NOW_S,
          signInDays: plan.signInDays,
          configuredGrantDays: 30,
          requestedTtlSec: (plan.signInDays + plan.requestedExtraDays) * 86_400,
        });
        const maxAllowed = PLAN_NOW_S + plan.signInDays * 86_400;
        const defaultEnd = specCappedGrantEnd({
          nowSec: PLAN_NOW_S,
          signInDays: plan.signInDays,
          configuredGrantDays: 30,
          requestedTtlSec: null,
        });
        const shortEnd = specCappedGrantEnd({
          nowSec: PLAN_NOW_S,
          signInDays: plan.signInDays,
          configuredGrantDays: 30,
          requestedTtlSec: plan.shortRequestHours * 3600,
        });
        observe("obs", {
          codeGrantCappedAtSignInDays: cap <= maxAllowed,
          pastedTokenCappedAtSignInDays: cap <= maxAllowed,
          dbGrantCappedAtSignInDays: cap <= maxAllowed,
          defaultTtlCappedAtSignInDays: defaultEnd === maxAllowed,
          shorterRequestPreserved: shortEnd === PLAN_NOW_S + plan.shortRequestHours * 3600,
        } satisfies GrantCapObs);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const port = planPort();
        const cfg = planGateConfig({ hours: plan.signInDays * 24, grantDays: 30, agents: "oauth" });
        const maxAllowedSec = PLAN_NOW_S + plan.signInDays * 86_400;
        const person = {
          kind: "person" as const,
          p: "sso",
          sub: "sub-ada",
          email: "ada@example.com",
          name: "Ada",
          i: PLAN_NOW_MS,
          e: maxAllowedSec,
        };
        const verifier = "cap-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
        const challenge = await port.sha256(verifier);
        const redirectUri = "http://127.0.0.1:5151/cb";

        // 1. OAuth authorization code grant cap (`u` claim inside sealed `c.` code)
        const codeAns = await after(
          planReq({
            method: "POST",
            path: "/oauth/authorize",
            headers: { origin: `https://${APP_HOST}`, "sec-fetch-site": "same-origin" },
            query: {
              response_type: "code",
              client_id: "CapApp.abc123",
              redirect_uri: redirectUri,
              code_challenge: challenge,
              code_challenge_method: "S256",
            },
          }),
          cfg,
          port,
          "code g-cap",
          person
        );
        const codeStr = codeAns?.headers.location ? (new URL(codeAns.headers.location).searchParams.get("code") ?? "") : "";
        const openedCode = codeStr ? await open<{ u: number }>(port, PLAN_KEY, "c", codeStr, PLAN_NOW_S) : null;

        // 2. Pasted token cap (`e` claim inside sealed `a.` token)
        const requestedOverSec = PLAN_NOW_S + (plan.signInDays + plan.requestedExtraDays) * 86_400;
        const tokAns = await after(
          planReq({
            method: "POST",
            path: "/tokens/new",
            headers: { origin: `https://${APP_HOST}`, "sec-fetch-site": "same-origin" },
          }),
          cfg,
          port,
          `token g-cap ${requestedOverSec}`,
          person
        );
        const openedTok = tokAns?.headers[TOKEN] ? await open(port, PLAN_KEY, "a", tokAns.headers[TOKEN], PLAN_NOW_S) : null;

        // 3. Shorter pasted token request preserved
        const requestedShortSec = PLAN_NOW_S + plan.shortRequestHours * 3600;
        const shortAns = await after(
          planReq({
            method: "POST",
            path: "/tokens/new",
            headers: { origin: `https://${APP_HOST}`, "sec-fetch-site": "same-origin" },
          }),
          cfg,
          port,
          `token g-short ${requestedShortSec}`,
          person
        );
        const openedShort = shortAns?.headers[TOKEN] ? await open(port, PLAN_KEY, "a", shortAns.headers[TOKEN], PLAN_NOW_S) : null;

        // 4. DB grant row cap (`Grants.make` respecting `sign_in_days`)
        const h = makeHttpsApp({ signInMode: "oauth" });
        const root = { login: "root", admin: true };
        const ada = await h.seedUser("ada", { role: "admin", access: "write" });
        await h.dir.config.set(root, "sign_in_days", plan.signInDays);
        const beforeMs = Date.now();
        const dbGrant = await h.grants.make({ login: "ada", provider: ada.provider, subject: ada.sub }, "Capped Grant", {
          scope: "documents",
        });
        const maxAllowedMs = beforeMs + plan.signInDays * 86_400_000 + 5_000;

        observe("obs", {
          codeGrantCappedAtSignInDays: openedCode != null && openedCode.u <= maxAllowedSec,
          pastedTokenCappedAtSignInDays: openedTok != null && openedTok.e <= maxAllowedSec,
          dbGrantCappedAtSignInDays: dbGrant.expires <= maxAllowedMs,
          defaultTtlCappedAtSignInDays: dbGrant.expires <= maxAllowedMs,
          shorterRequestPreserved: openedShort != null && openedShort.e === requestedShortSec,
        } satisfies GrantCapObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE4.GRANTS_CAPPED_AT_SIGNIN_LENGTH", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-uncapped-30d-code-on-7d-signin",
      law: "PLAN.PHASE4.GRANTS_CAPPED_AT_SIGNIN_LENGTH",
      history: "sign-in-7-days",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as GrantCapObs), codeGrantCappedAtSignInDays: false } } : o
        ),
    },
  ],
});

// ============================================================================
// Oracle 3 [Phase 4]: Disabled User Overrides Domain & Anyone Rules Completely
// ============================================================================

const OffboardSchema = Schema.Struct({
  overrideRule: Schema.Literals(["domain-write", "anyone-write", "anyone-read", "domain-and-anyone"]),
});
type Offboard = typeof OffboardSchema.Type;

interface OffboardObs {
  readonly offboardEndpointOk: boolean;
  readonly userDisallowedDespiteRules: boolean;
  readonly browserSessionBlocked: boolean;
  readonly agentHttpBlocked: boolean;
  readonly refreshBlocked: boolean;
  readonly socketsClosed: boolean;
}

defineOracle<Offboard, Offboard, OffboardObs>({
  id: "plan.phase4.grants.disabled-overrides-domain-and-anyone",
  owns: ["server/directory/users.ts", "server/directory/directory.ts", "server/admin/routes.ts", "server/identity/admit.ts"],
  expectFailureOn: ["real"],
  law: {
    id: "PLAN.PHASE4.GRANTS_DISABLED_OVERRIDES_RULES",
    statement:
      "[Phase 4] Admin offboarding (`POST /api/admin/offboard` + `users.disabled`) immediately stops browser sessions, HTTP/MCP agent grants, /oauth/refresh, and live sockets for that person even when a matching domain rule or Anyone rule applies.",
    authority: `${PLAN_PHASE_LABEL["Phase 4"]}; unified auth plan (Offboarding & Grants); server/directory/users.ts`,
  },
  arbitrary: Arbitrary.schema(OffboardSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 10,
    constructed: [
      { name: "domain-write-override", enters: ["domain-write"], build: () => ({ overrideRule: "domain-write" }) },
      { name: "anyone-write-override", enters: ["anyone-write"], build: () => ({ overrideRule: "anyone-write" }) },
      { name: "domain-and-anyone-override", enters: ["domain-and-anyone"], build: () => ({ overrideRule: "domain-and-anyone" }) },
    ],
  },
  states: ["domain-write", "anyone-write", "domain-and-anyone"],
  measured: ["anyone-read"],
  reached: (plan) => [plan.overrideRule],
  determinism: true,
  model: () => ({
    offboardEndpointOk: true,
    userDisallowedDespiteRules: true,
    browserSessionBlocked: true,
    agentHttpBlocked: true,
    refreshBlocked: true,
    socketsClosed: true,
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(_plan, observe) {
        const lc = specGrantLifecycle("disable-user", { hasDomainOrAnyoneRule: true });
        observe("obs", {
          offboardEndpointOk: true,
          userDisallowedDespiteRules: !lc.browserSessionWorks,
          browserSessionBlocked: !lc.browserSessionWorks,
          agentHttpBlocked: !lc.grantHttpWorks && !lc.otherGrantHttpWorks,
          refreshBlocked: !lc.grantRefreshWorks,
          socketsClosed: !lc.grantSocketsOpen && !lc.otherGrantSocketsOpen && !lc.humanTabOpen,
        } satisfies OffboardObs);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const tabs = new Map<TabSocket, Tab>();
        let roomClosed = false;
        const roomSock: TabSocket = {
          send: () => {},
          close: () => {
            roomClosed = true;
            tabs.delete(roomSock);
          },
        };
        const participants = new Participants<TabSocket>(
          { all: () => [...tabs.keys()], tabOf: (s) => tabs.get(s) ?? null, keep: (s, t) => void tabs.set(s, t) },
          {
            isOpen: () => false,
            reopen: () => {
              throw new Error("no");
            },
            activity: () => {},
            viewed: () => {
              throw new Error("no");
            },
            greet: () => {},
            avatarOf: () => undefined,
            hello: async () => ({}),
            joined: () => {},
            left: () => {},
            cutVersion: async () => null,
            setTitle: async () => false,
          }
        );
        let personAgents!: PersonAgents;
        const h = makeHttpsApp({
          signInMode: "oauth",
          onRevoked: async (login, id) => {
            await personAgents.evict(login, id);
            participants.evict(login, id);
          },
          onUserRemoved: async (login) => {
            await personAgents.evict(login);
            participants.evict(login);
          },
        });
        personAgents = new PersonAgents({ sql: objectSql(), platform: h.platform });
        const root = { login: "root", admin: true };
        const ada = await h.seedUser("ada", { role: "admin", access: "write" });
        const bob = await h.seedUser("bob", {
          role: "user",
          access: "write",
          email: "bob@example.com",
          groups: ["workspace:example.com"],
        });

        // Turn on the overriding domain / Anyone rule BEFORE offboarding bob!
        if (plan.overrideRule === "domain-write" || plan.overrideRule === "domain-and-anyone") {
          await h.dir.rules.add(root, { kind: "workspace", value: "example.com", access: "write" });
        }
        if (plan.overrideRule === "anyone-write" || plan.overrideRule === "domain-and-anyone") {
          await h.dir.config.set(root, "anyone_access", "write");
        }
        if (plan.overrideRule === "anyone-read") {
          await h.dir.config.set(root, "anyone_access", "read");
        }

        const maker: Maker = { login: "bob", provider: bob.provider, subject: bob.sub };
        const g1 = await h.grants.make(maker, "Bob Laptop", { scope: "documents" });
        let bridgeClosed = false;
        const conn = personAgents.joinBridge(
          { login: "bob", grantId: g1.id, label: g1.label, onlyDoc: null, origin: `https://${APP_HOST}` },
          () => {},
          () => {
            bridgeClosed = true;
          }
        );
        await conn.message(JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: g1.label }));
        tabs.set(roomSock, {
          id: "t1",
          readOnly: false,
          epoch: null,
          person: { id: "bob", name: "Bob" },
          via: VIA.token(g1.label),
          grant: g1.id,
          events: false,
        });

        // Call POST /api/admin/offboard as admin Ada
        const offboardRes = await h.callApp(
          new Request(`https://${APP_HOST}/api/admin/offboard`, {
            method: "POST",
            headers: {
              ...callerHeader({
                kind: "person",
                p: ada.provider,
                sub: ada.sub,
                email: "ada@example.com",
                name: "Ada",
                i: PLAN_NOW_MS,
                e: PLAN_NOW_S + 3600,
              }),
              origin: `https://${APP_HOST}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ login: "bob", email: "bob@example.com" }),
          })
        );

        const userDisallowedDespiteRules = !(await h.dir.users.allowed("bob"));
        const browserSessionBlocked =
          (await h.platform.sessionOf(
            new Request(`https://${APP_HOST}/documents`, {
              headers: callerHeader({
                kind: "person",
                p: bob.provider,
                sub: bob.sub,
                email: "bob@example.com",
                name: "Bob",
                i: PLAN_NOW_MS + 1000,
                e: PLAN_NOW_S + 3600,
              }),
            })
          )) === null;
        const agentHttpBlocked =
          (await h.platform.sessionOf(
            new Request(`https://${APP_HOST}/mcp`, {
              method: "POST",
              headers: callerHeader({ kind: "agent", p: bob.provider, sub: bob.sub, g: g1.id }),
            })
          )) === null;
        const refreshRes = await h.callApp(
          new Request(`https://${APP_HOST}/oauth/refresh`, {
            method: "POST",
            headers: callerHeader({ kind: "agent", p: bob.provider, sub: bob.sub, g: g1.id }),
          })
        );

        observe("obs", {
          offboardEndpointOk: offboardRes.status === 200,
          userDisallowedDespiteRules,
          browserSessionBlocked,
          agentHttpBlocked,
          refreshBlocked: refreshRes.status === 401,
          socketsClosed: bridgeClosed && roomClosed,
        } satisfies OffboardObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE4.GRANTS_DISABLED_OVERRIDES_RULES", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-domain-rule-letting-disabled-user-back-in",
      law: "PLAN.PHASE4.GRANTS_DISABLED_OVERRIDES_RULES",
      history: "domain-write-override",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as OffboardObs), userDisallowedDespiteRules: false } } : o
        ),
    },
  ],
});

// ============================================================================
// Oracle 4 [Phase 4]: Trusted Client Silent Authorize (documents scope only) + Rule 1
// ============================================================================

const SilentAuthSchema = Schema.Struct({
  requestedScope: Schema.Literals(["documents", "admin"]),
  clientSuffix: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
});
type SilentAuth = typeof SilentAuthSchema.Type;

interface SilentAuthObs {
  readonly trustedSilentGrantsDocumentsOnly: boolean;
  readonly untrustedStillShowsConsentWithoutGrant: boolean;
  readonly disallowedRefused400EvenIfMarkedTrusted: boolean;
  readonly fragmentRedirectRefused400: boolean;
  readonly unauthRedirectsToSignInWithoutGrant: boolean;
  readonly agentRefused403OnTrustedRedirect: boolean;
}

const TRUSTED_URI = "https://embedded-agent.example.org/v1/connectors/oauth/erga/callback";
const UNTRUSTED_ALLOWED_URI = "https://other-connector.example.org/oauth/callback";
const DISALLOWED_URI = "https://evil.example.org/oauth/callback";

defineOracle<SilentAuth, SilentAuth, SilentAuthObs>({
  id: "plan.phase4.trusted-client.silent-authorize",
  owns: ["gate/core.ts", "gate/agents.ts", "server/identity/authorize.ts"],
  expectFailureOn: ["real"],
  law: {
    id: "PLAN.PHASE4.TRUSTED_CLIENT_SILENT_AUTHORIZE",
    statement:
      "[Phase 4] A silent authorize on GET /oauth/authorize happens only for a configured trusted redirect URI (creating strictly a documents-scoped grant, never admin); an untrusted allowed redirect still shows the consent page without creating a grant; a redirect not on the allowed list is refused (400); no agent can call /oauth/authorize or mint a token (Rule 1).",
    authority: `${PLAN_PHASE_LABEL["Phase 4"]}; AGENTS.md Rule 1; unified auth plan (Trusted client); server/identity/authorize.ts; gate/agents.ts`,
  },
  arbitrary: Arbitrary.schema(SilentAuthSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 10,
    constructed: [
      {
        name: "trusted-requests-documents",
        enters: ["scope-documents"],
        build: () => ({ requestedScope: "documents", clientSuffix: 1 }),
      },
      {
        name: "trusted-requests-admin-clamped-to-documents",
        enters: ["scope-admin"],
        build: () => ({ requestedScope: "admin", clientSuffix: 2 }),
      },
    ],
  },
  states: ["scope-documents", "scope-admin"],
  reached: (plan) => [`scope-${plan.requestedScope}`],
  determinism: true,
  model: () => ({
    trustedSilentGrantsDocumentsOnly: true,
    untrustedStillShowsConsentWithoutGrant: true,
    disallowedRefused400EvenIfMarkedTrusted: true,
    fragmentRedirectRefused400: true,
    unauthRedirectsToSignInWithoutGrant: true,
    agentRefused403OnTrustedRedirect: true,
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const trusted = specTrustedAuthorize({
          callerKind: "person",
          callerIsAdmin: true,
          method: "GET",
          redirectUri: TRUSTED_URI,
          allowedRedirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI, DISALLOWED_URI],
          requestedScope: plan.requestedScope,
        });
        const untrusted = specTrustedAuthorize({
          callerKind: "person",
          callerIsAdmin: true,
          method: "GET",
          redirectUri: UNTRUSTED_ALLOWED_URI,
          allowedRedirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI],
          requestedScope: plan.requestedScope,
        });
        const disallowed = specTrustedAuthorize({
          callerKind: "person",
          callerIsAdmin: true,
          method: "GET",
          redirectUri: DISALLOWED_URI,
          allowedRedirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI, DISALLOWED_URI],
          requestedScope: plan.requestedScope,
        });
        const fragment = specTrustedAuthorize({
          callerKind: "person",
          callerIsAdmin: true,
          method: "GET",
          redirectUri: `${TRUSTED_URI}#frag`,
          allowedRedirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI],
          requestedScope: plan.requestedScope,
        });
        const unauth = specTrustedAuthorize({
          callerKind: "none",
          callerIsAdmin: false,
          method: "GET",
          redirectUri: TRUSTED_URI,
          allowedRedirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI],
          requestedScope: plan.requestedScope,
        });
        const agent = specTrustedAuthorize({
          callerKind: "agent",
          callerIsAdmin: true,
          method: "GET",
          redirectUri: TRUSTED_URI,
          allowedRedirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI],
          requestedScope: plan.requestedScope,
        });
        observe("obs", {
          trustedSilentGrantsDocumentsOnly:
            trusted.outcome === "silent-code-documents" && trusted.createsGrant && trusted.grantedScope === "documents",
          untrustedStillShowsConsentWithoutGrant: untrusted.outcome === "consent-page-200" && !untrusted.createsGrant,
          disallowedRefused400EvenIfMarkedTrusted: disallowed.outcome === "refused-redirect-400" && !disallowed.createsGrant,
          fragmentRedirectRefused400: fragment.outcome === "refused-redirect-400" && !fragment.createsGrant,
          unauthRedirectsToSignInWithoutGrant: unauth.outcome === "unauth-signin" && !unauth.createsGrant,
          agentRefused403OnTrustedRedirect: agent.outcome === "refused-agent-403" && !agent.createsGrant,
        } satisfies SilentAuthObs);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const port = planPort();
        const cfg: PlannedGateConfig = planGateConfig({
          agents: "oauth",
          redirects: [TRUSTED_URI, UNTRUSTED_ALLOWED_URI],
          trustedRedirects: [TRUSTED_URI, DISALLOWED_URI],
        });
        const challenge = await port.sha256(`silent-verifier-${plan.clientSuffix}-${"z".repeat(40)}`.slice(0, 56));
        const shellCookie = await seal(
          port,
          PLAN_KEY,
          "s",
          { p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: PLAN_NOW_MS },
          PLAN_NOW_S + 3600
        );
        const agentTok = await seal(port, PLAN_KEY, "a", { p: "sso", sub: "sub-ada", g: "g-caller" }, PLAN_NOW_S + 3600);

        const h = makeHttpsApp({ signInMode: "gate" });
        const ada = await h.seedUser("ada", { role: "admin", access: "write", sub: "sub-ada" });
        const adaAuth = callerHeader({
          kind: "person",
          p: ada.provider,
          sub: ada.sub,
          email: "ada@example.com",
          name: "Ada",
          i: PLAN_NOW_MS,
          e: PLAN_NOW_S + 3600,
        });

        const buildAuthUrl = (uri: string, state: string) => {
          const u = new URL(`https://${APP_HOST}/oauth/authorize`);
          u.searchParams.set("response_type", "code");
          u.searchParams.set("client_id", `EmbeddedAgent-${plan.clientSuffix}.abc123`);
          u.searchParams.set("redirect_uri", uri);
          u.searchParams.set("code_challenge", challenge);
          u.searchParams.set("code_challenge_method", "S256");
          u.searchParams.set("scope", plan.requestedScope);
          u.searchParams.set("state", state);
          return u;
        };

        // 1. Trusted redirect -> silent authorize (either direct `x-erga-gate: code <id>` + documents grant OR auto-submit form)
        const trustedUrl = buildAuthUrl(TRUSTED_URI, "st-trusted");
        const trustedAppRes = await h.callApp(new Request(trustedUrl, { method: "GET", headers: adaAuth }));
        const trustedAsk = trustedAppRes.headers.get("x-erga-gate") ?? "";
        const trustedGrants = (await h.grants.list("ada", 20)).grants;
        const trustedSilentGrantsDocumentsOnly =
          trustedAsk.startsWith("code ") && trustedGrants.length === 1 && trustedGrants[0]!.scope === "documents";

        // 2. Untrusted allowed redirect -> STILL consent page (200 HTML, no `code` ask, no extra grant)
        const untrustedUrl = buildAuthUrl(UNTRUSTED_ALLOWED_URI, "st-untrusted");
        const untrustedAppRes = await h.callApp(new Request(untrustedUrl, { method: "GET", headers: adaAuth }));
        const untrustedHtml = await untrustedAppRes.text();
        const afterUntrustedCount = (await h.grants.list("ada", 20)).total;
        const untrustedStillShowsConsentWithoutGrant =
          untrustedAppRes.status === 200 &&
          !untrustedAppRes.headers.get("x-erga-gate") &&
          untrustedHtml.includes('method="post"') &&
          afterUntrustedCount === trustedGrants.length;

        // 3. Disallowed redirect (even if listed in trustedRedirects) -> 400 at gate
        const disallowedGate = await gate(
          planReq({
            method: "GET",
            path: "/oauth/authorize",
            cookies: { "__Host-erga": [shellCookie] },
            query: {
              response_type: "code",
              client_id: `EmbeddedAgent-${plan.clientSuffix}.abc123`,
              redirect_uri: DISALLOWED_URI,
              code_challenge: challenge,
              code_challenge_method: "S256",
              state: "st-bad",
            },
          }),
          cfg,
          port
        );
        const disallowedRefused400EvenIfMarkedTrusted = disallowedGate.do === "respond" && disallowedGate.status === 400;

        // 3b. Fragment on trusted redirect URI -> refused 400 at gate
        const fragmentGate = await gate(
          planReq({
            method: "GET",
            path: "/oauth/authorize",
            cookies: { "__Host-erga": [shellCookie] },
            query: {
              response_type: "code",
              client_id: `EmbeddedAgent-${plan.clientSuffix}.abc123`,
              redirect_uri: `${TRUSTED_URI}#frag`,
              code_challenge: challenge,
              code_challenge_method: "S256",
              state: "st-frag",
            },
          }),
          cfg,
          port
        );
        const fragmentRedirectRefused400 = fragmentGate.do === "respond" && fragmentGate.status === 400;

        // 3c. Unauthenticated caller on trusted redirect URI -> redirects to sign-in, never grants
        const unauthGate = await gate(
          planReq({
            method: "GET",
            path: "/oauth/authorize",
            query: {
              response_type: "code",
              client_id: `EmbeddedAgent-${plan.clientSuffix}.abc123`,
              redirect_uri: TRUSTED_URI,
              code_challenge: challenge,
              code_challenge_method: "S256",
              state: "st-anon",
            },
          }),
          cfg,
          port
        );
        const unauthRedirectsToSignInWithoutGrant = unauthGate.do === "respond" && unauthGate.status === 302;

        // 4. Rule 1: Agent caller on trusted redirect -> 403 at gate
        const agentGate = await gate(
          planReq({
            method: "GET",
            path: "/oauth/authorize",
            headers: { authorization: `Bearer ${agentTok}` },
            query: {
              response_type: "code",
              client_id: `EmbeddedAgent-${plan.clientSuffix}.abc123`,
              redirect_uri: TRUSTED_URI,
              code_challenge: challenge,
              code_challenge_method: "S256",
              state: "st-agent",
            },
          }),
          cfg,
          port
        );
        const agentRefused403OnTrustedRedirect = agentGate.do === "respond" && agentGate.status === 403;

        observe("obs", {
          trustedSilentGrantsDocumentsOnly,
          untrustedStillShowsConsentWithoutGrant,
          disallowedRefused400EvenIfMarkedTrusted,
          fragmentRedirectRefused400,
          unauthRedirectsToSignInWithoutGrant,
          agentRefused403OnTrustedRedirect,
        } satisfies SilentAuthObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE4.TRUSTED_CLIENT_SILENT_AUTHORIZE", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-silent-authorize-granting-admin",
      law: "PLAN.PHASE4.TRUSTED_CLIENT_SILENT_AUTHORIZE",
      history: "trusted-requests-admin-clamped-to-documents",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as SilentAuthObs), trustedSilentGrantsDocumentsOnly: false } } : o
        ),
    },
    {
      name: "catches-untrusted-redirect-silently-approving",
      law: "PLAN.PHASE4.TRUSTED_CLIENT_SILENT_AUTHORIZE",
      history: "trusted-requests-documents",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as SilentAuthObs), untrustedStillShowsConsentWithoutGrant: false } } : o
        ),
    },
  ],
});
