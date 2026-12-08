// Unified Auth Plan Oracles (Planned — Phase 4):
//   1. Admin offboarding (`POST /api/admin/offboard`): ends the person's existing browser sessions, revokes
//      all agent grants and refresh tokens, and closes live bridge and room sockets at once. Afterwards,
//      removal keeps today's meaning with NO overriding disabled flag: a domain or Anyone rule may admit
//      them again on a fresh sign-in (and without such a rule, fresh sign-in stays refused).
//   2. Re-add callback race: after an admin re-adds a removed person (by role, Add user, domain rule, or
//      Anyone), their fresh sign-in succeeds at once on both Worker and CloudFront mounts with no cached
//      'removed' refusal at `/_edge/callback`, while a still-removed person stays refused.
//
// Both pass and are calibrated against the independent spec model (`toy`) today, and run against real Erga
// entry points (`real`) marked `expectFailureOn: ["real"]` until Phase 4 lands.

import { Arbitrary, Schema } from "effect";
import { PersonAgents } from "../../../agents/person/sessions.ts";
import { Participants, type Tab, type TabSocket } from "../../../document/room/participants.ts";
import { ASK } from "../../../gate/core.ts";
import { text } from "../../../server/http.ts";
import { signedOut } from "../../../server/identity/admit.ts";
import { type Maker } from "../../../server/identity/grants.ts";
import { gated } from "../../../server/identity/mount.ts";
import { VIA } from "../../../shared/attribution.ts";
import { memory, objectSql } from "../../../tests/helpers/memory-sql.ts";
import { distribution } from "../../machines/gate/model/cloudfront.ts";
import { KEY } from "../../machines/gate/model/situations.ts";
import { World } from "../../machines/gate/model/world.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { APP_HOST, callerHeader, makeHttpsApp, PLAN_PHASE_LABEL } from "./phases.ts";
import { specOffboardOutcome, specReAddSignInOutcome } from "./spec-model.ts";

// ============================================================================
// Oracle 1 [Phase 4]: Admin Offboard Ends Sessions, Grants, Refresh & Sockets
//                     (No Disabled Flag Overriding Domain / Anyone Rules)
// ============================================================================

const OffboardScenarioSchema = Schema.Struct({
  accessRule: Schema.Literals(["none", "domain-write", "anyone-write", "anyone-read", "domain-and-anyone"]),
  identifier: Schema.Literals(["login", "email"]),
  hasAdminGrant: Schema.Boolean,
});
type OffboardScenario = typeof OffboardScenarioSchema.Type;

interface OffboardObs {
  readonly offboardEndpointOk: boolean;
  readonly nonAdminOffboardRefused: boolean;
  readonly ownAccessCleared: boolean;
  readonly oldBrowserSessionEnded: boolean;
  readonly oldAgentGrantsHttpStopped: boolean;
  readonly oldRefreshTokenStopped: boolean;
  readonly liveBridgeSocketClosed: boolean;
  readonly liveRoomSocketClosed: boolean;
  readonly freshSignInAdmitted: boolean;
}

defineOracle<OffboardScenario, OffboardScenario, OffboardObs>({
  id: "plan.phase4.grants.offboard-ends-sessions-and-grants",
  owns: ["server/directory/users.ts", "server/directory/directory.ts", "server/admin/routes.ts", "server/identity/admit.ts"],
  expectFailureOn: ["real"],
  law: {
    id: "PLAN.PHASE4.GRANTS_OFFBOARD_ENDS_SESSIONS_AND_GRANTS",
    statement:
      "[Phase 4] The admin offboard endpoint (POST /api/admin/offboard) immediately ends the person's existing browser sessions, revokes all agent grants and refresh tokens, and closes live bridge and room sockets at once. Afterwards, removal keeps today's meaning with no disabled flag overriding domain or Anyone rules: a matching domain or Anyone rule admits them again on a fresh sign-in, while without such a rule fresh sign-in stays refused.",
    authority: `${PLAN_PHASE_LABEL["Phase 4"]}; unified auth plan (Offboarding & Grants); server/directory/users.ts`,
  },
  arbitrary: Arbitrary.schema(OffboardScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 12,
    constructed: [
      {
        name: "offboard-no-rules-by-login",
        enters: ["none", "by-login"],
        build: () => ({ accessRule: "none", identifier: "login", hasAdminGrant: false }),
      },
      {
        name: "offboard-domain-write-by-email",
        enters: ["domain-write", "by-email"],
        build: () => ({ accessRule: "domain-write", identifier: "email", hasAdminGrant: true }),
      },
      {
        name: "offboard-anyone-write-by-login",
        enters: ["anyone-write", "by-login"],
        build: () => ({ accessRule: "anyone-write", identifier: "login", hasAdminGrant: false }),
      },
      {
        name: "offboard-domain-and-anyone-by-email",
        enters: ["domain-and-anyone", "by-email"],
        build: () => ({ accessRule: "domain-and-anyone", identifier: "email", hasAdminGrant: true }),
      },
    ],
  },
  states: ["none", "domain-write", "anyone-write", "domain-and-anyone", "by-login", "by-email"],
  measured: ["anyone-read"],
  reached: (plan) => [plan.accessRule, `by-${plan.identifier}`],
  determinism: true,
  model: (plan) => ({
    offboardEndpointOk: true,
    nonAdminOffboardRefused: true,
    ownAccessCleared: true,
    oldBrowserSessionEnded: true,
    oldAgentGrantsHttpStopped: true,
    oldRefreshTokenStopped: true,
    liveBridgeSocketClosed: true,
    liveRoomSocketClosed: true,
    freshSignInAdmitted: plan.accessRule !== "none",
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const out = specOffboardOutcome({ hasDomainOrAnyoneRule: plan.accessRule !== "none" });
        observe("obs", {
          offboardEndpointOk: true,
          nonAdminOffboardRefused: true,
          ownAccessCleared: true,
          ...out,
        } satisfies OffboardObs);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const tabs = new Map<TabSocket, Tab>();
        let agentRoomClosed = false;
        let humanRoomClosed = false;
        const agentRoomSock: TabSocket = {
          send: () => {},
          close: () => {
            agentRoomClosed = true;
            tabs.delete(agentRoomSock);
          },
        };
        const humanRoomSock: TabSocket = {
          send: () => {},
          close: () => {
            humanRoomClosed = true;
            tabs.delete(humanRoomSock);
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
        const cy = await h.seedUser("cy", { role: "user", access: "write", email: "cy@example.com" });

        if (plan.accessRule === "domain-write" || plan.accessRule === "domain-and-anyone") {
          await h.dir.rules.add(root, { kind: "workspace", value: "example.com", access: "write" });
        }
        if (plan.accessRule === "anyone-write" || plan.accessRule === "domain-and-anyone") {
          await h.dir.config.set(root, "anyone_access", "write");
        }
        if (plan.accessRule === "anyone-read") {
          await h.dir.config.set(root, "anyone_access", "read");
        }

        const maker: Maker = { login: "bob", provider: bob.provider, subject: bob.sub };
        const gDoc = await h.grants.make(maker, "Bob Laptop", { scope: "documents" });
        const gAdmin = plan.hasAdminGrant ? await h.grants.make(maker, "Bob Admin CLI", { scope: "admin" }) : null;

        let bridgeClosed = false;
        const conn = personAgents.joinBridge(
          { login: "bob", grantId: gDoc.id, label: gDoc.label, onlyDoc: null, origin: `https://${APP_HOST}` },
          () => {},
          () => {
            bridgeClosed = true;
          }
        );
        await conn.message(JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: gDoc.label }));

        tabs.set(agentRoomSock, {
          id: "t-agent",
          readOnly: false,
          epoch: null,
          person: { id: "bob", name: "Bob" },
          via: VIA.token(gDoc.label),
          grant: gDoc.id,
          events: false,
        });
        tabs.set(humanRoomSock, {
          id: "t-human",
          readOnly: false,
          epoch: null,
          person: { id: "bob", name: "Bob" },
          events: false,
        });

        const nowMs = Date.now();
        const nowS = Math.floor(nowMs / 1000);
        const oldSignInMs = nowMs - 10_000;
        const payload = plan.identifier === "email" ? { email: "bob@example.com" } : { login: "bob" };

        // Non-admin caller must be refused on POST /api/admin/offboard.
        const nonAdminRes = await h.callApp(
          new Request(`https://${APP_HOST}/api/admin/offboard`, {
            method: "POST",
            headers: {
              ...callerHeader({
                kind: "person",
                p: cy.provider,
                sub: cy.sub,
                email: "cy@example.com",
                name: "Cy",
                i: nowMs,
                e: nowS + 3600,
              }),
              origin: `https://${APP_HOST}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(payload),
          })
        );

        // Admin Ada calls POST /api/admin/offboard for Bob.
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
                i: nowMs,
                e: nowS + 3600,
              }),
              origin: `https://${APP_HOST}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(payload),
          })
        );

        // 0. Bob's own role/access must be cleared (removal keeps today's meaning, no disabled flag).
        const bobAfter = await h.dir.users.get("bob");
        const ownAccessCleared = bobAfter != null && bobAfter.role === "user" && bobAfter.access === null;

        // 1. Pre-offboard browser session must be ended immediately (even if a domain/Anyone rule applies!).
        const oldBrowserReq = new Request(`https://${APP_HOST}/documents`, {
          headers: {
            ...callerHeader({
              kind: "person",
              p: bob.provider,
              sub: bob.sub,
              email: "bob@example.com",
              name: "Bob",
              i: oldSignInMs,
              e: nowS + 3600,
            }),
            "sec-fetch-dest": "document",
          },
        });
        const oldBrowserSess = await h.platform.sessionOf(oldBrowserReq);
        const oldBrowserAsk = signedOut(oldBrowserReq, text("ok", 200)).headers[ASK];
        const oldBrowserSessionEnded = oldBrowserSess === null && (plan.accessRule === "none" || oldBrowserAsk === "out");

        // 2. Pre-offboard agent grants must stop HTTP/MCP and refresh immediately.
        const docGrantSess = await h.platform.sessionOf(
          new Request(`https://${APP_HOST}/mcp`, {
            method: "POST",
            headers: callerHeader({ kind: "agent", p: bob.provider, sub: bob.sub, g: gDoc.id }),
          })
        );
        const adminGrantSess = gAdmin
          ? await h.platform.sessionOf(
              new Request(`https://${APP_HOST}/api/tools`, {
                method: "GET",
                headers: callerHeader({ kind: "agent", p: bob.provider, sub: bob.sub, g: gAdmin.id }),
              })
            )
          : null;
        const refreshRes = await h.callApp(
          new Request(`https://${APP_HOST}/oauth/refresh`, {
            method: "POST",
            headers: callerHeader({ kind: "agent", p: bob.provider, sub: bob.sub, g: gDoc.id }),
          })
        );

        // 3. A FRESH sign-in minted AFTER offboard follows normal access rules (no overriding disabled flag!).
        const freshSignInMs = Date.now() + 5_000;
        const freshSess = await h.platform.sessionOf(
          new Request(`https://${APP_HOST}/documents`, {
            headers: callerHeader({
              kind: "person",
              p: bob.provider,
              sub: bob.sub,
              email: "bob@example.com",
              name: "Bob",
              i: freshSignInMs,
              e: Math.floor(freshSignInMs / 1000) + 3600,
            }),
          })
        );

        observe("obs", {
          offboardEndpointOk: offboardRes.status === 200,
          nonAdminOffboardRefused: nonAdminRes.status === 401 || nonAdminRes.status === 403,
          ownAccessCleared,
          oldBrowserSessionEnded,
          oldAgentGrantsHttpStopped: docGrantSess === null && adminGrantSess === null,
          oldRefreshTokenStopped: refreshRes.status === 401,
          liveBridgeSocketClosed: bridgeClosed,
          liveRoomSocketClosed: agentRoomClosed && humanRoomClosed,
          freshSignInAdmitted: freshSess !== null,
        } satisfies OffboardObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE4.GRANTS_OFFBOARD_ENDS_SESSIONS_AND_GRANTS", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ??
    pass,
  calibrations: [
    {
      name: "catches-offboard-leaving-old-session-alive",
      law: "PLAN.PHASE4.GRANTS_OFFBOARD_ENDS_SESSIONS_AND_GRANTS",
      history: "offboard-domain-write-by-email",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as OffboardObs), oldBrowserSessionEnded: false } } : o)),
    },
    {
      name: "catches-offboard-leaving-refresh-alive",
      law: "PLAN.PHASE4.GRANTS_OFFBOARD_ENDS_SESSIONS_AND_GRANTS",
      history: "offboard-no-rules-by-login",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as OffboardObs), oldRefreshTokenStopped: false } } : o)),
    },
    {
      name: "catches-disabled-flag-blocking-fresh-domain-signin",
      law: "PLAN.PHASE4.GRANTS_OFFBOARD_ENDS_SESSIONS_AND_GRANTS",
      history: "offboard-domain-write-by-email",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as OffboardObs), freshSignInAdmitted: false } } : o)),
    },
  ],
});

// ============================================================================
// Oracle 2 [Phase 4]: Re-Add Callback Race — Fresh Sign-In Succeeds at Once
//                     on Both Worker & CloudFront Mounts
// ============================================================================

const ReAddScenarioSchema = Schema.Struct({
  reAddVia: Schema.Literals(["role-write", "role-read", "add-user-write", "domain-rule", "anyone-write"]),
});
type ReAddScenario = typeof ReAddScenarioSchema.Type;

interface ReAddObs {
  readonly workerCallbackSucceedsAtOnce: boolean;
  readonly workerFollowUpAdmitted: boolean;
  readonly cfCallbackSucceedsAtOnce: boolean;
  readonly cfFollowUpAdmitted: boolean;
  readonly stillRemovedStaysRefused: boolean;
}

function cookiePair(res: Response, name: string): string | null {
  for (const line of res.headers.getSetCookie()) {
    const semi = line.indexOf(";");
    const pair = semi < 0 ? line : line.slice(0, semi);
    const eq = pair.indexOf("=");
    if (eq > 0 && pair.slice(0, eq).trim() === name && pair.slice(eq + 1).trim().length > 0) {
      return pair.trim();
    }
  }
  return null;
}

async function runFreshSignIn(
  fetchMount: (req: Request) => Promise<Response>,
  origin: string
): Promise<{
  callbackStatus: number;
  callbackRefusedAsRemoved: boolean;
  shellCookie: string | null;
  followUpStatus: number;
}> {
  const start = await fetchMount(new Request(`${origin}/_edge/sign-in?next=%2Fdocuments`, { method: "GET" }));
  const stateCookie = cookiePair(start, "__Host-signin");
  const loc = start.headers.get("location");
  const state = loc ? new URL(loc).searchParams.get("state") : null;
  if (start.status !== 302 || !stateCookie || !state) {
    return { callbackStatus: start.status, callbackRefusedAsRemoved: false, shellCookie: null, followUpStatus: 0 };
  }
  const cb = await fetchMount(
    new Request(`${origin}/_edge/callback?code=good&state=${encodeURIComponent(state)}`, {
      method: "GET",
      headers: { cookie: stateCookie },
    })
  );
  const cbBody = cb.status >= 400 ? await cb.text() : "";
  const shellCookie = cookiePair(cb, "__Host-erga");
  const callbackRefusedAsRemoved = cb.status === 403 && /removed/i.test(cbBody);
  if (cb.status !== 302 || !shellCookie) {
    return { callbackStatus: cb.status, callbackRefusedAsRemoved, shellCookie, followUpStatus: 0 };
  }
  const follow = await fetchMount(
    new Request(`${origin}/documents`, {
      method: "GET",
      headers: { cookie: shellCookie, "sec-fetch-dest": "document" },
    })
  );
  return { callbackStatus: cb.status, callbackRefusedAsRemoved, shellCookie, followUpStatus: follow.status };
}

async function applyReAdd(
  dir: ReturnType<typeof makeHttpsApp>["dir"],
  reAddVia: ReAddScenario["reAddVia"],
  login: string,
  email: string
): Promise<void> {
  const root = { login: "root", admin: true };
  switch (reAddVia) {
    case "role-write":
      await dir.users.setUserRole(root, login, "write");
      break;
    case "role-read":
      await dir.users.setUserRole(root, login, "read");
      break;
    case "add-user-write":
      await dir.addUser(root, { provider: "sso", handle: email }, "write");
      break;
    case "domain-rule":
      await dir.rules.add(root, { kind: "workspace", value: "example.com", access: "write" });
      break;
    case "anyone-write":
      await dir.config.set(root, "anyone_access", "write");
      break;
  }
}

let cachedCfWorld: { world: World; setErga: (fn: (req: Request) => Promise<Response>) => void } | null = null;
async function getCfReAddWorld() {
  if (!cachedCfWorld) {
    let activeErga: (req: Request) => Promise<Response> = async () => new Response("unset", { status: 500 });
    const w = new World(
      { open: false, idp: "oidc", site: "cross" },
      { mount: "cloudfront", agents: "oauth", denyList: false, config: { health: undefined } }
    );
    (w as unknown as { erga: (req: Request) => Promise<Response> }).erga = (req) => activeErga(req);
    w.front = await distribution(w);
    cachedCfWorld = {
      world: w,
      setErga: (fn) => {
        activeErga = fn;
      },
    };
  }
  cachedCfWorld.world.removed.clear();
  return cachedCfWorld;
}

defineOracle<ReAddScenario, ReAddScenario, ReAddObs>({
  id: "plan.phase4.grants.readd-callback-succeeds-at-once",
  owns: [
    "gate/core.ts",
    "server/identity/mount.ts",
    "server/identity/admit.ts",
    "server/directory/users.ts",
    "server/directory/directory.ts",
  ],
  expectFailureOn: ["real"],
  law: {
    id: "PLAN.PHASE4.GRANTS_READD_CALLBACK_NO_STALE_REMOVED",
    statement:
      "[Phase 4] After an admin removes and immediately re-adds a person (via role, Add user, domain rule, or Anyone), their fresh sign-in succeeds at once on both Worker and CloudFront mounts with no cached 'removed' 403 refusal at /_edge/callback and immediate admission on the redirected page; a still-removed person stays refused.",
    authority: `${PLAN_PHASE_LABEL["Phase 4"]}; unified auth plan (Re-add callback race); server/identity/mount.ts; server/identity/admit.ts`,
  },
  arbitrary: Arbitrary.schema(ReAddScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 10,
    constructed: [
      { name: "readd-by-role-write", enters: ["role-write"], build: () => ({ reAddVia: "role-write" }) },
      { name: "readd-by-role-read", enters: ["role-read"], build: () => ({ reAddVia: "role-read" }) },
      { name: "readd-by-add-user", enters: ["add-user-write"], build: () => ({ reAddVia: "add-user-write" }) },
      { name: "readd-by-domain-rule", enters: ["domain-rule"], build: () => ({ reAddVia: "domain-rule" }) },
      { name: "readd-by-anyone-write", enters: ["anyone-write"], build: () => ({ reAddVia: "anyone-write" }) },
    ],
  },
  states: ["role-write", "role-read", "add-user-write", "domain-rule", "anyone-write"],
  reached: (plan) => [plan.reAddVia],
  determinism: true,
  model: () => ({
    workerCallbackSucceedsAtOnce: true,
    workerFollowUpAdmitted: true,
    cfCallbackSucceedsAtOnce: true,
    cfFollowUpAdmitted: true,
    stillRemovedStaysRefused: true,
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(_plan, observe) {
        const reAdded = specReAddSignInOutcome({ reAdded: true });
        const stillRemoved = specReAddSignInOutcome({ reAdded: false });
        observe("obs", {
          workerCallbackSucceedsAtOnce: reAdded.callbackSucceedsAtOnce,
          workerFollowUpAdmitted: reAdded.followUpAdmitted,
          cfCallbackSucceedsAtOnce: reAdded.callbackSucceedsAtOnce,
          cfFollowUpAdmitted: reAdded.followUpAdmitted,
          stillRemovedStaysRefused: !stillRemoved.followUpAdmitted,
        } satisfies ReAddObs);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const root = { login: "root", admin: true };

        // ---- 1. Worker mount (two isolates sharing one SQL DB: Isolate A = admin, Isolate B = cached-removed + callback) ----
        const workerSql = memory();
        const bobIdentity = { p: "sso", sub: "sub-bob", email: "bob@example.com", name: "Bob" };
        const ssoExchange = async () => bobIdentity;
        const workerIsoA = makeHttpsApp({ sql: workerSql, signInMode: "gate", signInAt: "inside", ssoExchange });
        await workerIsoA.seedUser("bob", {
          role: "user",
          access: "write",
          sub: "sub-bob",
          email: "bob@example.com",
          groups: ["workspace:example.com"],
        });
        const workerOrigin = `https://${APP_HOST}`;
        const initialWorker = await runFreshSignIn((req) => gated(workerIsoA.platform, req, workerIsoA.callApp), workerOrigin);
        // Remove Bob on Isolate A, then prime Isolate B's 10s cache with Bob's removed status.
        await workerIsoA.dir.users.remove(root, "bob");
        const workerIsoB = makeHttpsApp({ sql: workerSql, signInMode: "gate", signInAt: "inside", ssoExchange });
        const workerB = (req: Request) => gated(workerIsoB.platform, req, workerIsoB.callApp);
        if (initialWorker.shellCookie) {
          await workerB(new Request(`${workerOrigin}/documents`, { headers: { cookie: initialWorker.shellCookie } }));
        }
        // Negative check while still removed: fresh sign-in MUST NOT admit Bob to /documents.
        const stillRemovedWorker = await runFreshSignIn(workerB, workerOrigin);

        // Immediately re-add Bob on Isolate A, then sign in fresh on Isolate B with 0 ms wait.
        await applyReAdd(workerIsoA.dir, plan.reAddVia, "bob", "bob@example.com");
        const workerFresh = await runFreshSignIn(workerB, workerOrigin);

        // ---- 2. CloudFront mount (real distribution(world) + two isolates behind `at: "front"`) ----
        const cf = await getCfReAddWorld();
        const cfHost = cf.world.c.shell;
        const cfOrigin = cf.world.origin();
        const cfSql = memory();
        const cfIsoA = makeHttpsApp({
          sql: cfSql,
          signInMode: "gate",
          signInAt: "front",
          gateKey: KEY,
          appHost: cfHost,
        });
        // Seed `ada` matching World.issuer's `ADA` (`sub: "sub-1"`, `email: "ada@example.com"`).
        await cfIsoA.seedUser("ada", {
          role: "user",
          access: "write",
          sub: "sub-1",
          email: "ada@example.com",
          groups: ["workspace:example.com"],
        });
        cf.setErga((req) => gated(cfIsoA.platform, req, cfIsoA.callApp));
        const initialCf = await runFreshSignIn((req) => cf.world.fetch(req), cfOrigin);

        // Remove Ada on Isolate A, then prime Isolate B's 10s cache via CloudFront.
        await cfIsoA.dir.users.remove(root, "ada");
        const cfIsoB = makeHttpsApp({
          sql: cfSql,
          signInMode: "gate",
          signInAt: "front",
          gateKey: KEY,
          appHost: cfHost,
        });
        cf.setErga((req) => gated(cfIsoB.platform, req, cfIsoB.callApp));
        if (initialCf.shellCookie) {
          await cf.world.fetch(new Request(`${cfOrigin}/documents`, { headers: { cookie: initialCf.shellCookie } }));
        }
        // Negative check while still removed on CloudFront: fresh sign-in MUST NOT admit Ada to /documents.
        const stillRemovedCf = await runFreshSignIn((req) => cf.world.fetch(req), cfOrigin);

        // Immediately re-add Ada on Isolate A, then sign in fresh through CloudFront with 0 ms wait.
        await applyReAdd(cfIsoA.dir, plan.reAddVia, "ada", "ada@example.com");
        const cfFresh = await runFreshSignIn((req) => cf.world.fetch(req), cfOrigin);

        observe("obs", {
          workerCallbackSucceedsAtOnce:
            workerFresh.callbackStatus === 302 && !workerFresh.callbackRefusedAsRemoved && workerFresh.shellCookie !== null,
          workerFollowUpAdmitted: workerFresh.followUpStatus === 200,
          cfCallbackSucceedsAtOnce: cfFresh.callbackStatus === 302 && !cfFresh.callbackRefusedAsRemoved && cfFresh.shellCookie !== null,
          cfFollowUpAdmitted: cfFresh.followUpStatus === 200,
          stillRemovedStaysRefused: stillRemovedWorker.followUpStatus !== 200 && stillRemovedCf.followUpStatus !== 200,
        } satisfies ReAddObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE4.GRANTS_READD_CALLBACK_NO_STALE_REMOVED", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ??
    pass,
  calibrations: [
    {
      name: "catches-cached-removed-403-at-worker-callback",
      law: "PLAN.PHASE4.GRANTS_READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-role-write",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as ReAddObs), workerCallbackSucceedsAtOnce: false } } : o)),
    },
    {
      name: "catches-stale-cache-refusing-cf-followup",
      law: "PLAN.PHASE4.GRANTS_READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-domain-rule",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as ReAddObs), cfFollowUpAdmitted: false } } : o)),
    },
    {
      name: "catches-still-removed-user-admitted",
      law: "PLAN.PHASE4.GRANTS_READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-add-user",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as ReAddObs), stillRemovedStaysRefused: false } } : o)),
    },
  ],
});
