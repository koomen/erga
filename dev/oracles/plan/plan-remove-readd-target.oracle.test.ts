// Unified Auth Plan Oracles (Phase 4):
//   1. Unified admin Remove (`POST /api/admin/remove` and `set_user` action `"remove"`): clears the person's
//      own role, ends existing browser sessions at once, revokes all agent grants and refresh tokens, clears
//      waiting invites, and closes live bridge and room sockets. With no overriding disabled flag, a domain or
//      Anyone rule may admit them again on a fresh sign-in (with no agents connected), while without such a
//      rule fresh sign-in stays refused.
//   2. Re-add callback race: after an admin re-adds a removed person (by role, Add user, domain rule, or
//      Anyone), their fresh sign-in succeeds at once on both Worker and CloudFront mounts with no cached
//      'removed' refusal at `/_edge/callback`, while a still-removed person stays refused.
//
// Both are active on real Erga today and pass and are calibrated against the independent spec model (`toy`).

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
import { specReAddSignInOutcome, specRemoveOutcome } from "./spec-model.ts";

// ============================================================================
// Oracle 1 [Phase 4]: Unified Remove Ends Sessions, Grants, Refresh & Sockets
//                     (Single Remove Action; No Overriding Disabled Flag)
// ============================================================================

const RemoveScenarioSchema = Schema.Struct({
  accessRule: Schema.Literals(["none", "domain-write", "anyone-write", "anyone-read", "domain-and-anyone"]),
  identifier: Schema.Literals(["login", "email"]),
  via: Schema.Literals(["endpoint", "tool"]),
  hasAdminGrant: Schema.Boolean,
});
type RemoveScenario = typeof RemoveScenarioSchema.Type;

interface RemoveObs {
  readonly removeActionOk: boolean;
  readonly nonAdminRemoveRefused: boolean;
  readonly ownAccessCleared: boolean;
  readonly oldBrowserSessionEnded: boolean;
  readonly oldAgentGrantsHttpStopped: boolean;
  readonly oldRefreshTokenStopped: boolean;
  readonly liveBridgeSocketClosed: boolean;
  readonly liveRoomSocketClosed: boolean;
  readonly freshSignInAdmitted: boolean;
}

defineOracle<RemoveScenario, RemoveScenario, RemoveObs>({
  id: "plan.phase4.grants.remove-ends-sessions-and-grants",
  owns: [
    "server/directory/users.ts",
    "server/directory/directory.ts",
    "server/api.ts",
    "server/operations/admin.ts",
    "server/identity/admit.ts",
  ],
  law: {
    id: "PLAN.PHASE4.GRANTS_REMOVE_ENDS_SESSIONS_AND_GRANTS",
    statement:
      "[Phase 4] The single unified admin Remove action (POST /api/admin/remove and set_user action 'remove') clears the person's own role, immediately ends existing browser sessions, revokes all agent grants and refresh tokens, clears waiting invites, and closes live bridge and room sockets at once. With no disabled flag overriding domain or Anyone rules, a matching domain or Anyone rule admits them again on a fresh sign-in (with no agents connected), while without such a rule fresh sign-in stays refused.",
    authority: `${PLAN_PHASE_LABEL["Phase 4"]}; unified auth plan (Unified Remove & Grants); server/directory/users.ts`,
  },
  arbitrary: Arbitrary.schema(RemoveScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 12,
    constructed: [
      {
        name: "remove-no-rules-by-login-endpoint",
        enters: ["none", "by-login", "via-endpoint"],
        build: () => ({ accessRule: "none", identifier: "login", via: "endpoint", hasAdminGrant: false }),
      },
      {
        name: "remove-domain-write-by-email-endpoint",
        enters: ["domain-write", "by-email", "via-endpoint"],
        build: () => ({ accessRule: "domain-write", identifier: "email", via: "endpoint", hasAdminGrant: true }),
      },
      {
        name: "remove-anyone-write-by-login-tool",
        enters: ["anyone-write", "by-login", "via-tool"],
        build: () => ({ accessRule: "anyone-write", identifier: "login", via: "tool", hasAdminGrant: false }),
      },
      {
        name: "remove-domain-and-anyone-by-email-tool",
        enters: ["domain-and-anyone", "by-email", "via-tool"],
        build: () => ({ accessRule: "domain-and-anyone", identifier: "email", via: "tool", hasAdminGrant: true }),
      },
    ],
  },
  states: ["none", "domain-write", "anyone-write", "domain-and-anyone", "by-login", "by-email", "via-endpoint", "via-tool"],
  measured: ["anyone-read"],
  reached: (plan) => [plan.accessRule, `by-${plan.identifier}`, `via-${plan.via}`],
  determinism: true,
  model: (plan) => ({
    removeActionOk: true,
    nonAdminRemoveRefused: true,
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
        const out = specRemoveOutcome({ hasDomainOrAnyoneRule: plan.accessRule !== "none" });
        observe("obs", {
          removeActionOk: true,
          nonAdminRemoveRefused: true,
          ownAccessCleared: true,
          ...out,
        } satisfies RemoveObs);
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
          role: plan.hasAdminGrant ? "admin" : "user",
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
        const target = plan.identifier === "email" ? { email: "bob@example.com" } : { login: "bob" };
        const removeUrl = plan.via === "tool" ? `https://${APP_HOST}/api/tools/set_user` : `https://${APP_HOST}/api/admin/remove`;
        const payload = plan.via === "tool" ? { action: "remove", ...target } : target;

        // Non-admin caller must be refused on both POST /api/admin/remove and set_user remove.
        const nonAdminRes = await h.callApp(
          new Request(removeUrl, {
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

        // Admin Ada removes Bob via POST /api/admin/remove or set_user action "remove".
        const removeRes = await h.callApp(
          new Request(removeUrl, {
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

        // 0. Bob's own role/access must be cleared (no disabled flag overriding domain/Anyone).
        const bobAfter = await h.dir.users.get("bob");
        const ownAccessCleared = bobAfter != null && bobAfter.role === "user" && bobAfter.access === null;

        // 1. Pre-removal browser session must be ended immediately (even if a domain/Anyone rule applies!).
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
        const oldBrowserSessionEnded = oldBrowserSess === null && oldBrowserAsk === "out";

        // 2. Pre-removal agent grants must stop HTTP/MCP and refresh immediately.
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

        // 3. A FRESH sign-in minted AFTER removal follows normal access rules (no overriding disabled flag!).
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
          removeActionOk: removeRes.status === 200,
          nonAdminRemoveRefused: nonAdminRes.status === 401 || nonAdminRes.status === 403,
          ownAccessCleared,
          oldBrowserSessionEnded,
          oldAgentGrantsHttpStopped: docGrantSess === null && adminGrantSess === null,
          oldRefreshTokenStopped: refreshRes.status === 401,
          liveBridgeSocketClosed: bridgeClosed,
          liveRoomSocketClosed: agentRoomClosed && humanRoomClosed,
          freshSignInAdmitted: freshSess !== null,
        } satisfies RemoveObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE4.GRANTS_REMOVE_ENDS_SESSIONS_AND_GRANTS", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ??
    pass,
  calibrations: [
    {
      name: "catches-remove-leaving-old-session-alive",
      law: "PLAN.PHASE4.GRANTS_REMOVE_ENDS_SESSIONS_AND_GRANTS",
      history: "remove-domain-write-by-email-endpoint",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as RemoveObs), oldBrowserSessionEnded: false } } : o)),
    },
    {
      name: "catches-remove-leaving-refresh-alive",
      law: "PLAN.PHASE4.GRANTS_REMOVE_ENDS_SESSIONS_AND_GRANTS",
      history: "remove-no-rules-by-login-endpoint",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as RemoveObs), oldRefreshTokenStopped: false } } : o)),
    },
    {
      name: "catches-disabled-flag-blocking-fresh-domain-signin",
      law: "PLAN.PHASE4.GRANTS_REMOVE_ENDS_SESSIONS_AND_GRANTS",
      history: "remove-anyone-write-by-login-tool",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as RemoveObs), freshSignInAdmitted: false } } : o)),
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

        // Immediately re-add Bob on Isolate A, then sign in fresh on Isolate B on the next ms (after removal's `sessions` cutoff).
        await applyReAdd(workerIsoA.dir, plan.reAddVia, "bob", "bob@example.com");
        const removedAtW = (await workerIsoA.dir.users.get("bob", { fresh: true }))?.ended ?? 0;
        while (Date.now() <= removedAtW);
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
        // Seed `ada` matching World.issuer's `ADA` (`sub: "sub-ada"`, `email: "ada@example.com"`).
        await cfIsoA.seedUser("ada", {
          role: "user",
          access: "write",
          sub: "sub-ada",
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

        // Immediately re-add Ada on Isolate A, then sign in fresh through CloudFront on the next ms (after removal's `sessions` cutoff).
        await applyReAdd(cfIsoA.dir, plan.reAddVia, "ada", "ada@example.com");
        const removedAtCf = (await cfIsoA.dir.users.get("ada", { fresh: true }))?.ended ?? 0;
        while (Date.now() <= removedAtCf);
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
