// Unified Auth Plan Oracles (Phase 4):
//   1. No admin removes a user or ends their sessions: there is no endpoint and no `set_user` action for it
//      (`remove` deletes a waiting invite only). What a person holds stays: their role, their browser session, their
//      agents' grants and their live sockets. Their own sign-out ends their browser sessions at once and bans nobody:
//      a fresh sign-in is admitted as before. Only the access rules refuse a sign-in: with the person's own role
//      cleared, a fresh sign-in is admitted exactly when a domain or Anyone rule admits them.
//   2. Fresh sign-in race: after a person's sign-out, a fresh sign-in succeeds at once on both Worker and
//      CloudFront mounts, with no refusal held on by another isolate at `/_edge/callback`; behind single sign-on a
//      person with no role and no rule still comes in, with read only; and one whom an admin gives access (by role,
//      Add user, domain rule, or Anyone) has it at once.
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
import { specFreshSignInOutcome, type SpecNoRemoveOutcome, specNoRemoveOutcome, specSsoAccess } from "./spec-model.ts";

// ============================================================================
// Oracle 1 [Phase 4]: No Admin Removes A User Or Ends Their Sessions; Their Own Sign-Out Does,
//                     And Bans Nobody; Only The Access Rules Refuse A Sign-In
// ============================================================================

const NoRemoveScenarioSchema = Schema.Struct({
  accessRule: Schema.Literals(["none", "domain-write", "anyone-write", "anyone-read", "domain-and-anyone"]),
  identifier: Schema.Literals(["login", "email"]),
  hasAdminGrant: Schema.Boolean,
});
type NoRemoveScenario = typeof NoRemoveScenarioSchema.Type;

interface NoRemoveObs extends SpecNoRemoveOutcome {
  /** The endpoint that removed a user is no address, and `set_user` removes no login and no email. */
  readonly removeRefused: boolean;
}

defineOracle<NoRemoveScenario, NoRemoveScenario, NoRemoveObs>({
  id: "plan.phase4.access.no-admin-remove",
  owns: [
    "server/directory/users.ts",
    "server/directory/directory.ts",
    "server/api.ts",
    "server/operations/admin.ts",
    "server/identity/admit.ts",
  ],
  law: {
    id: "PLAN.PHASE4.NO_ADMIN_REMOVE",
    statement:
      "[Phase 4] No admin removes a user or ends their sessions: POST /api/admin/remove is no address, and set_user refuses a 'remove' of a login or an email. The person's role, browser session, agent grants and live bridge and room sockets stay. Their own sign-out ends their browser sessions at once and bans nobody: a fresh sign-in is admitted as before. Only the access rules refuse a sign-in: with the person's own role cleared, a fresh sign-in is admitted exactly when a domain or Anyone rule admits them.",
    authority: `${PLAN_PHASE_LABEL["Phase 4"]}; Pete's decision of 8 December 2026 (the sign-in is the only gate); server/directory/users.ts`,
  },
  arbitrary: Arbitrary.schema(NoRemoveScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 12,
    constructed: [
      {
        name: "no-rules-by-login",
        enters: ["none", "by-login"],
        build: () => ({ accessRule: "none", identifier: "login", hasAdminGrant: false }),
      },
      {
        name: "domain-write-by-email",
        enters: ["domain-write", "by-email"],
        build: () => ({ accessRule: "domain-write", identifier: "email", hasAdminGrant: true }),
      },
      {
        name: "anyone-write-by-login",
        enters: ["anyone-write", "by-login"],
        build: () => ({ accessRule: "anyone-write", identifier: "login", hasAdminGrant: false }),
      },
      {
        name: "domain-and-anyone-by-email",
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
    removeRefused: true,
    ownRoleKept: true,
    browserSessionKept: true,
    agentGrantsKept: true,
    liveSocketsKept: true,
    ownSignOutEndsOldSession: true,
    freshSignInAdmitted: true,
    freshSignInAfterRoleCleared: plan.accessRule !== "none",
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        observe("obs", {
          removeRefused: true,
          ...specNoRemoveOutcome({ hasDomainOrAnyoneRule: plan.accessRule !== "none" }),
        } satisfies NoRemoveObs);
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

        // Admin Ada asks for each way that removed a user: none is there.
        const asAda = (path: string, payload: Record<string, unknown>) =>
          h.callApp(
            new Request(`https://${APP_HOST}${path}`, {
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
        const statuses = [
          (await asAda("/api/admin/remove", target)).status,
          (await asAda("/api/tools/set_user", { action: "remove", ...target })).status,
        ];

        // 0. Bob's own role and access stay as they were.
        const bobAfter = await h.dir.users.get("bob", { fresh: true });
        const ownRoleKept =
          bobAfter != null &&
          bobAfter.role === (plan.hasAdminGrant ? "admin" : "user") &&
          bobAfter.access === "write" &&
          bobAfter.ended === 0;

        // 1. His browser session from before still works.
        const oldBrowserReq = () =>
          new Request(`https://${APP_HOST}/documents`, {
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
        const browserSessionKept = (await h.platform.sessionOf(oldBrowserReq()))?.login === "bob";

        // 2. His agents' grants still work, and his live sockets stay open.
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
        const agentGrantsKept = docGrantSess?.agent?.id === gDoc.id && (!gAdmin || adminGrantSess?.agent?.id === gAdmin.id);
        const liveSocketsKept = !bridgeClosed && !agentRoomClosed && !humanRoomClosed;

        // 3. Bob's own sign-out ends his browser session from before at once (even if a domain/Anyone rule applies).
        await h.dir.users.endSessions("bob", nowMs);
        const endedReq = oldBrowserReq();
        const ownSignOutEndsOldSession =
          (await h.platform.sessionOf(endedReq)) === null && signedOut(h.platform, endedReq, text("ok", 200)).headers[ASK] === "out";

        // 4. A FRESH sign-in made AFTER the sign-out is admitted as before: nobody is banned.
        const freshSignInMs = Date.now() + 5_000;
        const freshSignIn = () =>
          h.platform.sessionOf(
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
        const freshSess = await freshSignIn();

        // 5. Only the access rules refuse a sign-in: with Bob's own role cleared, a domain or Anyone rule decides.
        await h.dir.users.setRole(root, "bob", "user");
        await h.dir.users.add(root, "bob", { access: null });
        const freshAfterRoleCleared = await freshSignIn();

        observe("obs", {
          removeRefused: statuses.join() === "404,400",
          ownRoleKept,
          browserSessionKept,
          agentGrantsKept,
          liveSocketsKept,
          ownSignOutEndsOldSession,
          freshSignInAdmitted: freshSess !== null,
          freshSignInAfterRoleCleared: freshAfterRoleCleared !== null,
        } satisfies NoRemoveObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE4.NO_ADMIN_REMOVE", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-an-admin-way-to-remove-a-user",
      law: "PLAN.PHASE4.NO_ADMIN_REMOVE",
      history: "domain-write-by-email",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as NoRemoveObs), removeRefused: false } } : o)),
    },
    {
      name: "catches-a-refused-remove-ending-the-session",
      law: "PLAN.PHASE4.NO_ADMIN_REMOVE",
      history: "no-rules-by-login",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as NoRemoveObs), browserSessionKept: false } } : o)),
    },
    {
      name: "catches-a-refused-remove-revoking-grants",
      law: "PLAN.PHASE4.NO_ADMIN_REMOVE",
      history: "domain-and-anyone-by-email",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as NoRemoveObs), agentGrantsKept: false } } : o)),
    },
    {
      name: "catches-own-sign-out-leaving-old-session-alive",
      law: "PLAN.PHASE4.NO_ADMIN_REMOVE",
      history: "domain-write-by-email",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as NoRemoveObs), ownSignOutEndsOldSession: false } } : o)),
    },
    {
      name: "catches-sign-out-banning-a-person-with-a-role",
      law: "PLAN.PHASE4.NO_ADMIN_REMOVE",
      history: "no-rules-by-login",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as NoRemoveObs), freshSignInAdmitted: false } } : o)),
    },
    {
      name: "catches-a-role-taken-away",
      law: "PLAN.PHASE4.NO_ADMIN_REMOVE",
      history: "no-rules-by-login",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as NoRemoveObs), ownRoleKept: false } } : o)),
    },
    {
      name: "catches-no-role-and-no-rule-still-admitted",
      law: "PLAN.PHASE4.NO_ADMIN_REMOVE",
      history: "no-rules-by-login",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as NoRemoveObs), freshSignInAfterRoleCleared: true } } : o
        ),
    },
  ],
});

// ============================================================================
// Oracle 2 [Phase 4]: Fresh Sign-In Race — After A Sign-Out, And After Access
//                     Is Given, It Succeeds at Once on Both Worker & CloudFront Mounts;
//                     Behind Single Sign-On Nobody The Sign-In Lets Through Is Refused
// ============================================================================

const ReAddScenarioSchema = Schema.Struct({
  reAddVia: Schema.Literals(["role-write", "role-read", "add-user-write", "domain-rule", "anyone-write"]),
});
type ReAddScenario = typeof ReAddScenarioSchema.Type;

interface ReAddObs {
  readonly oldCookieRefused: boolean;
  readonly workerSignedOutAdmittedAtOnce: boolean;
  readonly cfSignedOutAdmittedAtOnce: boolean;
  readonly workerCallbackSucceedsAtOnce: boolean;
  readonly workerFollowUpAdmitted: boolean;
  readonly cfCallbackSucceedsAtOnce: boolean;
  readonly cfFollowUpAdmitted: boolean;
  /** With no role of their own and no rule, behind single sign-on: the fresh sign-in still comes in, on both mounts. */
  readonly noRoleComesIn: boolean;
  /** What that person may do then, on the other isolate of each mount: read, never write. */
  readonly workerNoRoleAccess: string;
  readonly cfNoRoleAccess: string;
  /** What they may do after the admin gave access back, on the other isolate of each mount. */
  readonly workerReAddedAccess: string;
  readonly cfReAddedAccess: string;
}

/** What the scenario's way of giving access back gives, by the independent model. */
const reAdded = (via: ReAddScenario["reAddVia"]) =>
  specSsoAccess({
    own: via == "role-write" || via == "add-user-write" ? "write" : via == "role-read" ? "read" : null,
    rule: via == "domain-rule" ? "write" : null,
    anyone: via == "anyone-write" ? "write" : "none",
  });
const NO_ROLE = specSsoAccess({ own: null, rule: null, anyone: "none" });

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
      { mount: "cloudfront", agents: "oauth", config: { health: undefined } }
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
  cachedCfWorld.world.forget();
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
      "[Phase 4] After a person's sign-out, their cookie from before stays refused and their fresh sign-in succeeds at once on both Worker and CloudFront mounts: their role stays, and no isolate holds a refusal on. Behind single sign-on the sign-in decides who is in: a person whose own role an admin cleared, with no rule and Anyone's level none, still comes in at once, with read and never write; after the admin gives access back (via role, Add user, domain rule, or Anyone), their fresh sign-in succeeds at once with no cached 403 refusal at /_edge/callback, immediate admission on the redirected page, and the access given, read on the other isolate.",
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
  model: (plan) => ({
    oldCookieRefused: true,
    workerSignedOutAdmittedAtOnce: true,
    cfSignedOutAdmittedAtOnce: true,
    workerCallbackSucceedsAtOnce: true,
    workerFollowUpAdmitted: true,
    cfCallbackSucceedsAtOnce: true,
    cfFollowUpAdmitted: true,
    noRoleComesIn: true,
    workerNoRoleAccess: "read",
    cfNoRoleAccess: "read",
    workerReAddedAccess: plan.reAddVia == "role-read" ? "read" : "write",
    cfReAddedAccess: plan.reAddVia == "role-read" ? "read" : "write",
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const signedOut = specFreshSignInOutcome({ allowed: true });
        const back = specFreshSignInOutcome({ allowed: true });
        const noRole = specFreshSignInOutcome({ allowed: true });
        observe("obs", {
          oldCookieRefused: true,
          workerSignedOutAdmittedAtOnce: signedOut.callbackSucceedsAtOnce && signedOut.followUpAdmitted,
          cfSignedOutAdmittedAtOnce: signedOut.callbackSucceedsAtOnce && signedOut.followUpAdmitted,
          workerCallbackSucceedsAtOnce: back.callbackSucceedsAtOnce,
          workerFollowUpAdmitted: back.followUpAdmitted,
          cfCallbackSucceedsAtOnce: back.callbackSucceedsAtOnce,
          cfFollowUpAdmitted: back.followUpAdmitted,
          noRoleComesIn: noRole.callbackSucceedsAtOnce && noRole.followUpAdmitted,
          workerNoRoleAccess: NO_ROLE,
          cfNoRoleAccess: NO_ROLE,
          workerReAddedAccess: reAdded(plan.reAddVia),
          cfReAddedAccess: reAdded(plan.reAddVia),
        } satisfies ReAddObs);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const root = { login: "root", admin: true };

        const admitted = (r: Awaited<ReturnType<typeof runFreshSignIn>>) =>
          r.callbackStatus === 302 && r.shellCookie !== null && r.followUpStatus === 200;
        /** The next millisecond after the person's sessions' end: a sign-in made then is a new one. */
        const pastTheEnd = async (dir: ReturnType<typeof makeHttpsApp>["dir"], login: string) => {
          const ended = (await dir.users.get(login, { fresh: true }))?.ended ?? 0;
          while (Date.now() <= ended);
        };
        /** What the person may do now, as this isolate reads it from the database. */
        const accessOn = async (dir: ReturnType<typeof makeHttpsApp>["dir"], login: string) => {
          const user = await dir.users.get(login, { fresh: true });
          return user ? await dir.accessOf(user, { fresh: true }) : "no account";
        };

        // ---- 1. Worker mount (two isolates sharing one SQL DB: Isolate A = admin, Isolate B = primed cache + callback) ----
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
        // Bob signs out on Isolate A (another browser of his), then Isolate B's 10s cache is primed with this cookie
        // from before: refused.
        await workerIsoA.dir.users.endSessions("bob");
        const workerIsoB = makeHttpsApp({ sql: workerSql, signInMode: "gate", signInAt: "inside", ssoExchange });
        const workerB = (req: Request) => gated(workerIsoB.platform, req, workerIsoB.callApp);
        const oldWorker = await workerB(
          new Request(`${workerOrigin}/documents`, { headers: { cookie: initialWorker.shellCookie ?? "", "sec-fetch-dest": "document" } })
        );
        // His role stays: a fresh sign-in on Isolate B, on the next ms, is admitted at once.
        await pastTheEnd(workerIsoA.dir, "bob");
        const signedOutWorker = await runFreshSignIn(workerB, workerOrigin);
        // His own role cleared on Isolate A, with no rule: the sign-in still decides. Bob comes in, with read only.
        await workerIsoA.dir.users.add(root, "bob", { access: null });
        const noRoleWorker = await runFreshSignIn(workerB, workerOrigin);
        const workerNoRoleAccess = await accessOn(workerIsoB.dir, "bob");

        // Access given back on Isolate A: a fresh sign-in on Isolate B is admitted at once.
        await applyReAdd(workerIsoA.dir, plan.reAddVia, "bob", "bob@example.com");
        const workerFresh = await runFreshSignIn(workerB, workerOrigin);
        const workerReAddedAccess = await accessOn(workerIsoB.dir, "bob");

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

        // Ada signs out on Isolate A, then Isolate B's 10s cache is primed via CloudFront with her cookie from before.
        await cfIsoA.dir.users.endSessions("ada");
        const cfIsoB = makeHttpsApp({
          sql: cfSql,
          signInMode: "gate",
          signInAt: "front",
          gateKey: KEY,
          appHost: cfHost,
        });
        cf.setErga((req) => gated(cfIsoB.platform, req, cfIsoB.callApp));
        const oldCf = await cf.world.fetch(
          new Request(`${cfOrigin}/documents`, { headers: { cookie: initialCf.shellCookie ?? "", "sec-fetch-dest": "document" } })
        );
        // Her role stays: a fresh sign-in through CloudFront, on the next ms, is admitted at once.
        await pastTheEnd(cfIsoA.dir, "ada");
        const signedOutCf = await runFreshSignIn((req) => cf.world.fetch(req), cfOrigin);
        // Her own role cleared on Isolate A, with no rule: the sign-in still decides. Ada comes in, with read only.
        await cfIsoA.dir.users.add(root, "ada", { access: null });
        const noRoleCf = await runFreshSignIn((req) => cf.world.fetch(req), cfOrigin);
        const cfNoRoleAccess = await accessOn(cfIsoB.dir, "ada");

        // Access given back on Isolate A: a fresh sign-in through CloudFront is admitted at once.
        await applyReAdd(cfIsoA.dir, plan.reAddVia, "ada", "ada@example.com");
        const cfFresh = await runFreshSignIn((req) => cf.world.fetch(req), cfOrigin);
        const cfReAddedAccess = await accessOn(cfIsoB.dir, "ada");

        observe("obs", {
          oldCookieRefused:
            initialWorker.shellCookie !== null && initialCf.shellCookie !== null && oldWorker.status !== 200 && oldCf.status !== 200,
          workerSignedOutAdmittedAtOnce: admitted(signedOutWorker),
          cfSignedOutAdmittedAtOnce: admitted(signedOutCf),
          workerCallbackSucceedsAtOnce:
            workerFresh.callbackStatus === 302 && !workerFresh.callbackRefusedAsRemoved && workerFresh.shellCookie !== null,
          workerFollowUpAdmitted: workerFresh.followUpStatus === 200,
          cfCallbackSucceedsAtOnce: cfFresh.callbackStatus === 302 && !cfFresh.callbackRefusedAsRemoved && cfFresh.shellCookie !== null,
          cfFollowUpAdmitted: cfFresh.followUpStatus === 200,
          noRoleComesIn: admitted(noRoleWorker) && admitted(noRoleCf),
          workerNoRoleAccess,
          cfNoRoleAccess,
          workerReAddedAccess,
          cfReAddedAccess,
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
      name: "catches-a-person-with-no-role-refused-behind-single-sign-on",
      law: "PLAN.PHASE4.GRANTS_READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-add-user",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as ReAddObs), noRoleComesIn: false } } : o)),
    },
    {
      name: "catches-a-person-with-no-role-given-write",
      law: "PLAN.PHASE4.GRANTS_READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-domain-rule",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as ReAddObs), cfNoRoleAccess: "write" } } : o)),
    },
    {
      name: "catches-the-access-given-back-not-read-on-the-other-isolate",
      law: "PLAN.PHASE4.GRANTS_READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-role-write",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as ReAddObs), workerReAddedAccess: "read" } } : o)),
    },
    {
      name: "catches-a-sign-out-banning-the-next-sign-in",
      law: "PLAN.PHASE4.GRANTS_READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-role-read",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as ReAddObs), cfSignedOutAdmittedAtOnce: false } } : o)),
    },
    {
      name: "catches-old-cookie-surviving-a-sign-out",
      law: "PLAN.PHASE4.GRANTS_READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-anyone-write",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as ReAddObs), oldCookieRefused: false } } : o)),
    },
  ],
});
