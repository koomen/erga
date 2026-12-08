// Unified Auth Plan Oracle (Active — Phase 0): Grant revocation, removal, sign-out & history attribution.
// Covers the grant laws that already hold on `main` (and must stay true across all phases):
//   1. Revoking a grant immediately stops HTTP/MCP, /oauth/token refresh (Worker & CloudFront), and that grant's
//      live bridge & document room WebSockets while leaving other grants and human tabs open.
//   2. Removing a user (with no overriding domain/Anyone rule) stops browser sessions, HTTP/MCP, refresh, and all sockets.
//   3. Browser sign-out invalidates browser sessions while leaving agent grants and sockets alive.
//   4. Every grant is named (clean non-empty label) and recorded in history (`whoOf`, `byLine`, `server_config_versions`).

import { Arbitrary, Schema } from "effect";
import { PersonAgents } from "../../../agents/person/sessions.ts";
import { Participants, type Tab, type TabSocket } from "../../../document/room/participants.ts";
import { ASK, seal } from "../../../gate/core.ts";
import { handle } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { signedOut } from "../../../server/identity/admit.ts";
import { type Maker } from "../../../server/identity/grants.ts";
import { text } from "../../../server/http.ts";
import { whoOf } from "../../../server/platform.ts";
import { byLine, VIA } from "../../../shared/attribution.ts";
import { distribution } from "../../machines/gate/model/cloudfront.ts";
import { World } from "../../machines/gate/model/world.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { APP_HOST, callerHeader, makeHttpsApp, PLAN_KEY, PLAN_NOW_MS, PLAN_NOW_S, PLAN_PHASE_LABEL, planGateConfig } from "./phases.ts";
import { type SpecGrantActorOutcome, specGrantHistoryLine, specGrantLabel, specGrantLifecycle } from "./spec-model.ts";

interface FakeSocket extends TabSocket {
  closed: boolean;
  closedCode: number | null;
  sent: (string | Uint8Array)[];
}

function makeRoomPool() {
  const tabs = new Map<FakeSocket, Tab>();
  const make = (tab: Tab): FakeSocket => {
    const ws: FakeSocket = {
      closed: false,
      closedCode: null,
      sent: [],
      send: (m) => ws.sent.push(m),
      close: (code = 1000) => {
        ws.closed = true;
        ws.closedCode = code;
        tabs.delete(ws);
      },
    };
    tabs.set(ws, tab);
    return ws;
  };
  const participants = new Participants<FakeSocket>(
    {
      all: () => [...tabs.keys()],
      tabOf: (s) => tabs.get(s) ?? null,
      keep: (s, t) => void tabs.set(s, t),
    },
    {
      isOpen: () => false,
      reopen: () => {
        throw new Error("unexpected reopen");
      },
      activity: () => {},
      viewed: () => {
        throw new Error("unexpected viewed");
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
  return { make, participants };
}

// ============================================================================
// Oracle 1: Revocation & Removal Stop HTTP, Refresh (Worker + CF) & Live Sockets
// ============================================================================

const RevokeScenarioSchema = Schema.Struct({
  action: Schema.Literals(["active", "revoke-grant", "remove-user"]),
  scope: Schema.Literals(["document", "documents", "admin"]),
});
type RevokeScenario = typeof RevokeScenarioSchema.Type;

let cachedCfWorld: World | null = null;
async function getCfRefreshWorld(): Promise<World> {
  if (!cachedCfWorld) {
    const w = new World({ open: false, idp: "oidc", site: "cross" }, { mount: "cloudfront", denyList: false });
    w.front = await distribution(w);
    cachedCfWorld = w;
  }
  cachedCfWorld.removed.clear();
  cachedCfWorld.revokedGrants.clear();
  return cachedCfWorld;
}

defineOracle<RevokeScenario, RevokeScenario, SpecGrantActorOutcome>({
  id: "plan.grants.revocation-and-removal",
  owns: [
    "server/identity/grants.ts",
    "server/identity/admit.ts",
    "server/directory/users.ts",
    "agents/person/sessions.ts",
    "document/room/participants.ts",
  ],
  law: {
    id: "PLAN.PHASE0.GRANTS_REVOKE_AND_REMOVE",
    statement:
      "[Phase 0] Revoking a grant immediately stops HTTP/MCP, /oauth/token refresh on Worker and CloudFront, and that grant's live bridge and document room sockets while keeping other grants and human tabs open; removing a user (with no domain/Anyone rule) stops all of their sessions, grants, refresh, and sockets.",
    authority: `${PLAN_PHASE_LABEL["Phase 0"]}; unified auth plan (Grants); server/identity/grants.ts; server/identity/admit.ts`,
  },
  arbitrary: Arbitrary.schema(RevokeScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 12,
    constructed: [
      {
        name: "active-grant-all-open",
        enters: ["active"],
        build: () => ({ action: "active", scope: "documents" }),
      },
      {
        name: "revoke-grant-targeted-cutoff",
        enters: ["revoke-grant"],
        build: () => ({ action: "revoke-grant", scope: "documents" }),
      },
      {
        name: "remove-user-total-cutoff",
        enters: ["remove-user"],
        build: () => ({ action: "remove-user", scope: "admin" }),
      },
    ],
  },
  states: ["active", "revoke-grant", "remove-user"],
  measured: ["document", "documents", "admin"],
  reached: (plan) => [plan.action, plan.scope],
  determinism: true,
  model: (plan) => specGrantLifecycle(plan.action, { hasDomainOrAnyoneRule: false }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const room = makeRoomPool();
        let personAgents!: PersonAgents;
        const h = makeHttpsApp({
          signInMode: "oauth",
          onRevoked: async (login, id) => {
            await personAgents.evict(login, id);
            room.participants.evict(login, id);
          },
          onUserRemoved: async (login) => {
            await personAgents.evict(login);
            room.participants.evict(login);
          },
        });
        personAgents = new PersonAgents({ sql: objectSql(), platform: h.platform });
        const root = { login: "root", admin: true };
        const bob = await h.seedUser("bob", { role: plan.scope === "admin" ? "admin" : "user", access: "write" });
        await h.seedDoc("bob", "docgr001", "notes");
        const maker: Maker = { login: "bob", provider: bob.provider, subject: bob.sub };
        const g1 = await h.grants.make(maker, "Laptop A", {
          scope: plan.scope,
          ...(plan.scope === "document" ? { docId: "docgr001" } : {}),
        });
        const g2 = await h.grants.make(maker, "Laptop B", { scope: "documents" });

        // Open bridge sockets for g1 & g2, plus room sockets for g1, g2, and human bob.
        let b1Closed = false;
        let b2Closed = false;
        const c1 = personAgents.joinBridge(
          {
            login: "bob",
            grantId: g1.id,
            label: g1.label,
            onlyDoc: plan.scope === "document" ? "docgr001" : null,
            origin: `https://${APP_HOST}`,
          },
          () => {},
          () => {
            b1Closed = true;
          }
        );
        const c2 = personAgents.joinBridge(
          { login: "bob", grantId: g2.id, label: g2.label, onlyDoc: null, origin: `https://${APP_HOST}` },
          () => {},
          () => {
            b2Closed = true;
          }
        );
        await c1.message(JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "Laptop A" }));
        await c2.message(JSON.stringify({ type: "hello", id: "b2", agent: "codex", label: "Laptop B" }));
        const r1 = room.make({
          id: "t1",
          readOnly: false,
          epoch: null,
          person: { id: "bob", name: "Bob" },
          via: VIA.token(g1.label),
          grant: g1.id,
          events: false,
        });
        const r2 = room.make({
          id: "t2",
          readOnly: false,
          epoch: null,
          person: { id: "bob", name: "Bob" },
          via: VIA.token(g2.label),
          grant: g2.id,
          events: false,
        });
        const rHuman = room.make({
          id: "t3",
          readOnly: false,
          epoch: null,
          person: { id: "bob", name: "Bob" },
          events: true,
        });

        // Apply lifecycle action.
        const cfWorld = await getCfRefreshWorld();
        if (plan.action === "revoke-grant") {
          await h.grants.revoke("bob", g1.id);
          cfWorld.revokedGrants.add(g1.id);
        } else if (plan.action === "remove-user") {
          await h.dir.users.remove(root, "bob");
          cfWorld.removed.add(bob.sub);
        }

        // 1. Browser session check
        const browserReq = new Request(`https://${APP_HOST}/documents`, {
          headers: callerHeader({
            kind: "person",
            p: bob.provider,
            sub: bob.sub,
            email: "bob@example.com",
            name: "Bob",
            i: PLAN_NOW_MS,
            e: PLAN_NOW_S + 3600,
          }),
        });
        const browserSessionWorks = (await h.platform.sessionOf(browserReq)) != null;

        // 2. HTTP/MCP agent check for g1 and g2
        const httpFor = async (gId: string) =>
          (await h.platform.sessionOf(
            new Request(`https://${APP_HOST}/mcp`, {
              method: "POST",
              headers: callerHeader({ kind: "agent", p: bob.provider, sub: bob.sub, g: gId }),
            })
          )) != null;
        const grantHttpWorks = await httpFor(g1.id);
        const otherGrantHttpWorks = await httpFor(g2.id);

        // 3. Refresh check on BOTH Worker mount (`gate/mounts/web.ts`) AND CloudFront mount (`cloudfront.ts`)
        const nowS = Math.floor(Date.now() / 1000);
        const workerCfg = planGateConfig({ key: PLAN_KEY, agents: "oauth" });
        const workerRTok = await seal(
          webPort,
          PLAN_KEY,
          "r",
          { p: bob.provider, sub: bob.sub, g: g1.id, k: "Laptop-A.abc123", u: nowS + 86400 },
          nowS + 86400
        );
        const workerRefreshRes = await handle(
          new Request(`https://${APP_HOST}/oauth/token`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: workerRTok,
              client_id: "Laptop-A.abc123",
            }).toString(),
          }),
          {
            config: () => workerCfg,
            port: webPort,
            exchange: async () => new Response("no", { status: 400 }),
            upstream: async (req) => {
              const s = await h.platform.sessionOf(req);
              return s?.agent ? new Response("", { status: 200, headers: { [ASK]: "refresh" } }) : new Response("no", { status: 401 });
            },
          }
        );

        const cfRTok = await seal(
          webPort,
          cfWorld.c.key,
          "r",
          { p: "sso", sub: bob.sub, g: g1.id, k: "Laptop-A.abc123", u: nowS + 86400 },
          nowS + 86400
        );
        const cfRefreshRes = await cfWorld.fetch(
          new Request(`${cfWorld.origin()}/oauth/token`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: cfRTok,
              client_id: "Laptop-A.abc123",
            }).toString(),
          })
        );
        const workerOk = workerRefreshRes.status === 200;
        const cfOk = cfRefreshRes.status === 200;
        const grantRefreshWorks = workerOk && cfOk;
        // Also verify Worker and CloudFront agreed!
        observe("refreshParity", workerOk === cfOk);

        observe("outcome", {
          browserSessionWorks,
          grantHttpWorks,
          grantRefreshWorks,
          grantSocketsOpen: !b1Closed && !r1.closed,
          otherGrantHttpWorks,
          otherGrantSocketsOpen: !b2Closed && !r2.closed,
          humanTabOpen: !rHuman.closed,
        } satisfies SpecGrantActorOutcome);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        observe("refreshParity", true);
        observe("outcome", specGrantLifecycle(plan.action, { hasDomainOrAnyoneRule: false }));
      },
    },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.find((o) => o.checkpoint === "outcome")?.value,
  },
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE0.GRANTS_REVOKE_AND_REMOVE", "refreshParity", trace.find((o) => o.checkpoint === "refreshParity")?.value, true) ??
    differs("PLAN.PHASE0.GRANTS_REVOKE_AND_REMOVE", "outcome", trace.find((o) => o.checkpoint === "outcome")?.value, expected) ??
    pass,
  calibrations: [
    {
      name: "catches-revoked-grant-still-refreshing",
      law: "PLAN.PHASE0.GRANTS_REVOKE_AND_REMOVE",
      history: "revoke-grant-targeted-cutoff",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "outcome" ? { ...o, value: { ...(o.value as SpecGrantActorOutcome), grantRefreshWorks: true } } : o
        ),
    },
    {
      name: "catches-revoked-grant-socket-surviving",
      law: "PLAN.PHASE0.GRANTS_REVOKE_AND_REMOVE",
      history: "revoke-grant-targeted-cutoff",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "outcome" ? { ...o, value: { ...(o.value as SpecGrantActorOutcome), grantSocketsOpen: true } } : o
        ),
    },
    {
      name: "catches-removed-user-other-grant-surviving",
      law: "PLAN.PHASE0.GRANTS_REVOKE_AND_REMOVE",
      history: "remove-user-total-cutoff",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "outcome" ? { ...o, value: { ...(o.value as SpecGrantActorOutcome), otherGrantHttpWorks: true } } : o
        ),
    },
  ],
});

// ============================================================================
// Oracle 2: Browser Sign-Out Leaves Grants Alive; Grants Are Named & Recorded in History
// ============================================================================

const SignOutHistorySchema = Schema.Struct({
  rawLabel: Schema.Literals(["", "   ", "My Laptop", "  Claude   Code  ", "Workstation-42", "A".repeat(95)]),
  changeScopeToAdmin: Schema.Boolean,
});
type SignOutHistory = typeof SignOutHistorySchema.Type;

interface SignOutHistoryObs {
  readonly browserEndedAfterSignOut: boolean;
  readonly signedOutHeaderSet: boolean;
  readonly grantAliveAfterSignOut: boolean;
  readonly grantSocketAliveAfterSignOut: boolean;
  readonly storedLabel: string;
  readonly historyLine: string;
  readonly scopeChangeRecorded: boolean;
  readonly revokeRecordedWithLabel: boolean;
}

defineOracle<SignOutHistory, SignOutHistory, SignOutHistoryObs>({
  id: "plan.grants.sign-out-and-history",
  owns: ["server/identity/grants.ts", "server/identity/admit.ts", "shared/attribution.ts", "server/platform.ts"],
  law: {
    id: "PLAN.PHASE0.GRANTS_SIGNOUT_AND_HISTORY",
    statement:
      "[Phase 0] Browser sign-out invalidates browser sessions while leaving agent grants and sockets alive; each grant carries a clean trimmed name attributed in whoOf/byLine and recorded with id and label in server changelog history.",
    authority: `${PLAN_PHASE_LABEL["Phase 0"]}; unified auth plan (Grants); server/identity/grants.ts; shared/attribution.ts`,
  },
  arbitrary: Arbitrary.schema(SignOutHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 20,
    constructed: [
      {
        name: "blank-label-and-scope-change",
        enters: ["blank-label", "scope-changed"],
        build: () => ({ rawLabel: "   ", changeScopeToAdmin: true }),
      },
      {
        name: "named-label-no-scope-change",
        enters: ["named-label", "scope-unchanged"],
        build: () => ({ rawLabel: "Workstation-42", changeScopeToAdmin: false }),
      },
      {
        name: "long-label-clipped",
        enters: ["long-label", "scope-changed"],
        build: () => ({ rawLabel: "A".repeat(95), changeScopeToAdmin: true }),
      },
    ],
  },
  states: ["blank-label", "named-label", "long-label", "scope-changed", "scope-unchanged"],
  reached: (plan) => [
    plan.rawLabel.trim() === "" ? "blank-label" : plan.rawLabel.length > 80 ? "long-label" : "named-label",
    plan.changeScopeToAdmin ? "scope-changed" : "scope-unchanged",
  ],
  determinism: true,
  model: (plan) => {
    const label = specGrantLabel(plan.rawLabel);
    const lc = specGrantLifecycle("browser-sign-out", { hasDomainOrAnyoneRule: false });
    return {
      browserEndedAfterSignOut: !lc.browserSessionWorks,
      signedOutHeaderSet: true,
      grantAliveAfterSignOut: lc.grantHttpWorks,
      grantSocketAliveAfterSignOut: lc.grantSocketsOpen,
      storedLabel: label,
      historyLine: specGrantHistoryLine("ada", plan.rawLabel),
      scopeChangeRecorded: plan.changeScopeToAdmin,
      revokeRecordedWithLabel: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        let personAgents!: PersonAgents;
        const h = makeHttpsApp({
          signInMode: "oauth",
          onRevoked: async (login, id) => {
            await personAgents.evict(login, id);
          },
        });
        personAgents = new PersonAgents({ sql: objectSql(), platform: h.platform });
        const ada = await h.seedUser("ada", { role: "admin", access: "write" });
        const maker: Maker = { login: "ada", provider: ada.provider, subject: ada.sub };
        const grant = await h.grants.make(maker, plan.rawLabel, { scope: "documents" });
        let sockClosed = false;
        const conn = personAgents.joinBridge(
          { login: "ada", grantId: grant.id, label: grant.label, onlyDoc: null, origin: `https://${APP_HOST}` },
          () => {},
          () => {
            sockClosed = true;
          }
        );
        await conn.message(JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: grant.label }));

        // Browser sign-out ends sessions issued at or before signOutAt, leaving grants alive.
        const signInAt = PLAN_NOW_MS - 5_000;
        await h.dir.users.endSessions("ada", PLAN_NOW_MS);

        const browserReq = new Request(`https://${APP_HOST}/documents`, {
          headers: callerHeader({
            kind: "person",
            p: ada.provider,
            sub: ada.sub,
            email: "ada@example.com",
            name: "Ada",
            i: signInAt,
            e: PLAN_NOW_S + 3600,
          }),
        });
        const browserEndedAfterSignOut = (await h.platform.sessionOf(browserReq)) === null;
        const outResp = signedOut(browserReq, text("ok", 200));
        const signedOutHeaderSet = outResp.headers[ASK] === "out";

        const agentReq = new Request(`https://${APP_HOST}/mcp`, {
          method: "POST",
          headers: callerHeader({ kind: "agent", p: ada.provider, sub: ada.sub, g: grant.id }),
        });
        const agentSession = await h.platform.sessionOf(agentReq);
        const grantAliveAfterSignOut = agentSession?.agent?.id === grant.id;
        const grantSocketAliveAfterSignOut = !sockClosed;

        // Attribution in whoOf / byLine
        const who = agentSession ? whoOf(agentSession) : null;
        const historyLine = who ? byLine(who.login, who.via) : "";

        // Scope change and revoke recorded in server_config_versions
        if (plan.changeScopeToAdmin) {
          await h.grants.setScope(maker, grant.id, "admin");
        }
        await h.grants.revoke("ada", grant.id);

        const logRows = await h.sql.all<{ by: string; changes: string }>(
          "SELECT by, changes FROM server_config_versions ORDER BY rowid ASC"
        );
        const parsed = logRows.flatMap((r) =>
          (JSON.parse(r.changes) as { key?: string; token?: { id?: string; label?: string; event?: string; of?: string } }[]).map((c) => ({
            by: r.by,
            ...c,
          }))
        );
        const scopeChangeRecorded = parsed.some(
          (c) => c.key === "token" && c.token?.id === grant.id && c.token?.label === grant.label && c.token?.event === "scope"
        );
        const revokeRecordedWithLabel = parsed.some(
          (c) =>
            c.key === "token" &&
            c.token?.id === grant.id &&
            c.token?.label === grant.label &&
            c.token?.event === "revoked" &&
            c.token?.of === "ada"
        );

        observe("obs", {
          browserEndedAfterSignOut,
          signedOutHeaderSet,
          grantAliveAfterSignOut,
          grantSocketAliveAfterSignOut,
          storedLabel: grant.label,
          historyLine,
          scopeChangeRecorded,
          revokeRecordedWithLabel,
        } satisfies SignOutHistoryObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const label = specGrantLabel(plan.rawLabel);
        const lc = specGrantLifecycle("browser-sign-out", { hasDomainOrAnyoneRule: false });
        observe("obs", {
          browserEndedAfterSignOut: !lc.browserSessionWorks,
          signedOutHeaderSet: true,
          grantAliveAfterSignOut: lc.grantHttpWorks,
          grantSocketAliveAfterSignOut: lc.grantSocketsOpen,
          storedLabel: label,
          historyLine: specGrantHistoryLine("ada", plan.rawLabel),
          scopeChangeRecorded: plan.changeScopeToAdmin,
          revokeRecordedWithLabel: true,
        } satisfies SignOutHistoryObs);
      },
    },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.find((o) => o.checkpoint === "obs")?.value,
  },
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE0.GRANTS_SIGNOUT_AND_HISTORY", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-signout-killing-agent-grant",
      law: "PLAN.PHASE0.GRANTS_SIGNOUT_AND_HISTORY",
      history: "named-label-no-scope-change",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as SignOutHistoryObs), grantAliveAfterSignOut: false } } : o
        ),
    },
    {
      name: "catches-missing-history-attribution",
      law: "PLAN.PHASE0.GRANTS_SIGNOUT_AND_HISTORY",
      history: "named-label-no-scope-change",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as SignOutHistoryObs), historyLine: "ada" } } : o)),
    },
    {
      name: "catches-missing-revoke-changelog",
      law: "PLAN.PHASE0.GRANTS_SIGNOUT_AND_HISTORY",
      history: "blank-label-and-scope-change",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as SignOutHistoryObs), revokeRecordedWithLabel: false } } : o
        ),
    },
  ],
});
