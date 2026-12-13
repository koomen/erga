// Sign-in access & fresh sign-in race oracles, imported by dev/oracles/security/admit-caller-laws.ts.
//   1. Only the one rule that is set decides who signs in. An admin always does; under `anyone` everybody with an
//      account; under `people` only the listed; under `group` only the one group's members (no group: admins only).
//      No other rule lets a person in: a listed person outside the group is out under `group`, and the group's member
//      who is not listed is out under `people`. An admin takes a user off the list with `set_user`'s `remove` of a
//      login (an admin stays; there is no endpoint and no remove by an email): the role stays and no session is ended,
//      and from the next check the person's browser session, their agents' grants and their open tabs count exactly
//      when the rule still admits them. Every change of the rule or of the group does the same. A person's own
//      sign-out ends their browser sessions at once and bans nobody: a fresh sign-in is admitted as the rule says.
//   2. Fresh sign-in race: after a person's sign-out, a fresh sign-in succeeds at once on both Worker and
//      CloudFront mounts, with no refusal held on by another isolate at `/_edge/callback`; behind single sign-on a
//      person who is not listed, with no group, still comes in, with read only; one whom an admin gives a role (by
//      role or Add user) has it at once; and a group in the table decides nothing there.

import * as Effect from "effect/Effect";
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
import { roomChecks } from "../../../worker/objects/room-checks.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { APP_HOST, asCaller, makeHttpsApp } from "../https-app.ts";
import { specFreshSignInOutcome, specSignInAdmits } from "../auth-model.ts";
import { checkOneRuleBoundaries } from "./sign-in-decides-checks.ts";
import { checkReAddAndMountBoundaries } from "./sign-in-mount-checks.ts";

// ============================================================================
// Oracle 1 [Phase 4]: Only The One Rule That Is Set Decides Who Signs In; Off The List, Or Under Another Rule Or
//                     Group, A Person's Access Ends On The Next Check; Their Own Sign-Out Bans Nobody
// ============================================================================

const ONE_RULE = "SECURITY.ACCESS.ONE_RULE_DECIDES";
const RULES = ["anyone", "group", "people"] as const;
const GROUPS = ["none", "theirs", "other"] as const;
/** Bob's group, as his provider vouched for it, and one he is not in. */
const THEIRS = "example.com";
const OTHER = "other.example.com";

const OneRuleScenarioSchema = Schema.Struct({
  /** The one rule that is set. */
  rule: Schema.Literals(RULES),
  /** The one group: none, Bob's own (workspace:example.com), or another. It decides only under `group`. */
  group: Schema.Literals(GROUPS),
  /** Bob is an admin, with an admin grant beside his documents grant; else a listed user. */
  hasAdminGrant: Schema.Boolean,
});
type OneRuleScenario = typeof OneRuleScenarioSchema.Type;

/** "in": his browser session, his agents' grants and the room's check of his open tab all count; "out": none does. */
type Seen = string;
const STEPS = ["anyone", "group:none", "group:theirs", "group:other", "group:cleared", "people"] as const;

interface OneRuleObs {
  /** POST /api/admin/remove, then set_user's remove by an email, then by the login. */
  readonly removeStatuses: string;
  /** After the two ways that are refused: his role, his place on the list, his sessions and his sockets as before. */
  readonly refusedWaysChangeNothing: boolean;
  /** After the remove by the login: his role as before, and no session of his ended. */
  readonly ownRoleKept: boolean;
  readonly listedAfterRemove: boolean;
  /** Listed, under the plan's rule and group. */
  readonly start: Seen;
  /** His agent's bridge after its hello, under the plan's rule and group: open ("in") or closed ("out"). */
  readonly bridgeAtHello: Seen;
  /** After the remove by the login, under the same rule and group, with no new sign-in. */
  readonly afterRemove: Seen;
  /** After it, with the rule and the group changed step by step, with no new sign-in. */
  readonly underEach: Readonly<Record<(typeof STEPS)[number], Seen>>;
  readonly ownSignOutEndsOldSession: boolean;
  /** A new sign-in after his own sign-out, under the plan's rule and group. */
  readonly freshSignIn: Seen;
  /** A new sign-in as a user on the list, and as one taken off it (Users.unlist), under the plan's rule and group. */
  readonly freshListed: Seen;
  readonly freshOffTheList: Seen;
}

const word = (may: boolean): Seen => (may ? "in" : "out");
/** The law's table, written out: who the one rule admits. */
const admits = (rule: OneRuleScenario["rule"], group: OneRuleScenario["group"], admin: boolean, listed: boolean) =>
  admin || rule == "anyone" || (rule == "people" ? listed : group == "theirs");
/** The same of the shared model (dev/oracles/auth-model.ts), for a person in workspace:example.com. */
const specAdmits = (rule: OneRuleScenario["rule"], group: OneRuleScenario["group"], admin: boolean, listed: boolean) =>
  specSignInAdmits(
    { signIn: rule, group: group == "none" ? null : `workspace:${group == "theirs" ? THEIRS : OTHER}`, sso: false },
    { isAdmin: admin, listed, groups: [`workspace:${THEIRS}`] }
  );

/** What the law expects of a plan, by a table of who is admitted. An admin stays on the list: the remove is refused. */
const expectedBy =
  (table: typeof admits) =>
  (plan: OneRuleScenario): OneRuleObs => {
    const admin = plan.hasAdminGrant;
    const at = (rule: OneRuleScenario["rule"], group: OneRuleScenario["group"]) => word(table(rule, group, admin, admin));
    return {
      removeStatuses: admin ? "404,400,403" : "404,400,200",
      refusedWaysChangeNothing: true,
      ownRoleKept: true,
      listedAfterRemove: admin,
      start: word(table(plan.rule, plan.group, admin, true)),
      bridgeAtHello: word(table(plan.rule, plan.group, admin, true)),
      afterRemove: at(plan.rule, plan.group),
      underEach: {
        anyone: at("anyone", plan.group),
        "group:none": at("group", "none"),
        "group:theirs": at("group", "theirs"),
        "group:other": at("group", "other"),
        "group:cleared": at("group", "none"),
        people: at("people", "none"),
      },
      ownSignOutEndsOldSession: true,
      freshSignIn: at(plan.rule, plan.group),
      freshListed: word(table(plan.rule, plan.group, false, true)),
      freshOffTheList: word(table(plan.rule, plan.group, false, false)),
    };
  };

const nameOf = (plan: OneRuleScenario) => `${plan.rule}-group-${plan.group}-${plan.hasAdminGrant ? "admin" : "user"}`;
const corruptObs = (change: (obs: OneRuleObs) => OneRuleObs) => (trace: readonly { checkpoint: string; value: unknown }[]) =>
  trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: change(o.value as OneRuleObs) } : o));

defineOracle<OneRuleScenario, OneRuleScenario, OneRuleObs>({
  id: "security.access.one-rule-decides",
  owns: [
    "server/directory/users.ts",
    "server/directory/directory.ts",
    "server/api.ts",
    "server/operations/admin.ts",
    "server/identity/admit.ts",
  ],
  law: {
    id: ONE_RULE,
    statement:
      "Only the one rule that is set decides who signs in: an admin always; under 'anyone' everybody with an account; under 'people' only the listed; under 'group' only the one group's members, and with no group only admins. No other rule lets a person in: a listed person outside the group is out under 'group', and the group's member who is not listed is out under 'people'. POST /api/admin/remove is no address and set_user removes nobody by an email; its remove of a login takes a user off the list and refuses an admin (403), keeps the role and ends no session. From the next check, with no new sign-in, the person's browser session, their agents' grants and their open tabs count exactly when the rule admits them (an agent's bridge that says hello stays open only then), after the remove and after every change of the rule or of the group (set_access's group with no value clears it). Their own sign-out ends their browser sessions at once and bans nobody: a fresh sign-in is admitted exactly as the rule says.",
    authority:
      "server/directory/users.ts; server/directory/directory.ts; server/api.ts; server/operations/admin.ts; server/identity/admit.ts",
  },
  arbitrary: Arbitrary.schema(OneRuleScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 12,
    constructed: RULES.flatMap((rule) =>
      GROUPS.flatMap((group) =>
        [false, true].map((hasAdminGrant) => {
          const plan: OneRuleScenario = { rule, group, hasAdminGrant };
          return { name: nameOf(plan), enters: [rule, `group-${group}`, hasAdminGrant ? "admin" : "user"], build: () => plan };
        })
      )
    ),
  },
  states: [...RULES, ...GROUPS.map((g) => `group-${g}`), "admin", "user"],
  reached: (plan) => [plan.rule, `group-${plan.group}`, plan.hasAdminGrant ? "admin" : "user"],
  determinism: true,
  model: expectedBy(admits),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        observe("failures", []);
        observe("obs", expectedBy(specAdmits)(plan));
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
        const ada = await h.seedUser("ada", { role: "admin" });
        const bob = await h.seedUser("bob", {
          role: plan.hasAdminGrant ? "admin" : "user",
          email: "bob@example.com",
          groups: [`workspace:${THEIRS}`],
        });
        const role = plan.hasAdminGrant ? "admin" : "user";

        /** The server's rule and group, set as the plan's (or as a step's). */
        const setGroup = async (group: OneRuleScenario["group"]) => {
          if (group == "none") await Effect.runPromise(h.dir.rules.clear(root));
          else await Effect.runPromise(h.dir.rules.set(root, { kind: "workspace", value: group == "theirs" ? THEIRS : OTHER }));
        };
        await setGroup(plan.group);
        await Effect.runPromise(h.dir.setSignIn(root, plan.rule));

        const maker: Maker = { login: "bob", provider: bob.provider, subject: bob.sub };
        const gDoc = await Effect.runPromise(h.grants.make(maker, "Bob Laptop", { scope: "documents" }));
        const gAdmin = plan.hasAdminGrant ? await Effect.runPromise(h.grants.make(maker, "Bob Admin CLI", { scope: "admin" })) : null;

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

        // Bob's browser session from before, his agents' grants, and the room's check of his open tab.
        const browserReq = (signedInMs: number) =>
          asCaller(
            `https://${APP_HOST}/documents`,
            {
              kind: "person",
              p: bob.provider,
              sub: bob.sub,
              email: "bob@example.com",
              name: "Bob",
              i: signedInMs,
              e: Math.floor(signedInMs / 1000) + 7200,
            },
            { headers: { "sec-fetch-dest": "document" } }
          );
        const browser = async (signedInMs: number) => (await h.platform.sessionOf(browserReq(signedInMs)))?.login === "bob";
        const room = roomChecks(
          () => h.grants,
          () => h.dir
        );
        const seen = async (): Promise<Seen> => {
          const parts: Record<string, boolean> = {
            browser: await browser(oldSignInMs),
            agent:
              (
                await h.platform.sessionOf(
                  asCaller(`https://${APP_HOST}/mcp`, { kind: "agent", p: bob.provider, sub: bob.sub, g: gDoc.id }, { method: "POST" })
                )
              )?.agent?.id === gDoc.id,
            openTab: await room.userAllowed("bob"),
          };
          if (gAdmin)
            parts.adminAgent =
              (
                await h.platform.sessionOf(
                  asCaller(
                    `https://${APP_HOST}/api/tools`,
                    { kind: "agent", p: bob.provider, sub: bob.sub, g: gAdmin.id },
                    { method: "GET" }
                  )
                )
              )?.agent?.id === gAdmin.id;
          const all = Object.values(parts);
          return all.every(Boolean) ? "in" : all.some(Boolean) ? `in part: ${JSON.stringify(parts)}` : "out";
        };
        const start = await seen();
        // His agent's bridge, joined under the plan's rule, stays open only if the rule admits him.
        const bridgeAtHello = word(!bridgeClosed);
        const sockets = () => JSON.stringify([bridgeClosed, agentRoomClosed, humanRoomClosed]);
        const socketsAtStart = sockets();

        // Admin Ada asks for each way that removed a user.
        const asAda = (path: string, payload: Record<string, unknown>) =>
          h.callApp(
            asCaller(
              `https://${APP_HOST}${path}`,
              {
                kind: "person",
                p: ada.provider,
                sub: ada.sub,
                email: "ada@example.com",
                name: "Ada",
                i: nowMs,
                e: nowS + 3600,
              },
              {
                method: "POST",
                headers: {
                  origin: `https://${APP_HOST}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify(payload),
              }
            )
          );
        const row = async () => {
          const user = await h.dir.users.get("bob", { fresh: true });
          return user ? { role: user.role, access: user.access, ended: user.ended } : null;
        };

        // 1. No endpoint removes a user, and no remove by an email: nothing of Bob's changes, and no socket closes.
        const statuses = [
          (await asAda("/api/admin/remove", { login: "bob" })).status,
          (await asAda("/api/tools/set_user", { action: "remove", email: "bob@example.com" })).status,
        ];
        const refusedWaysChangeNothing =
          JSON.stringify(await row()) === JSON.stringify({ role, access: true, ended: 0 }) &&
          (await seen()) === start &&
          sockets() === socketsAtStart;

        // 2. The remove by his login takes a user off the list, and refuses an admin. His role stays, no session is
        // ended, and what he holds counts from now on exactly when the rule admits him.
        statuses.push((await asAda("/api/tools/set_user", { action: "remove", login: "bob" })).status);
        const removed = await row();
        const afterRemove = await seen();

        // 3. Every change of the rule and of the group, with no new sign-in: the one rule decides, on the next check.
        const underEach: Record<string, Seen> = {};
        await Effect.runPromise(h.dir.setSignIn(root, "anyone"));
        underEach.anyone = await seen();
        await Effect.runPromise(h.dir.setSignIn(root, "group"));
        for (const group of GROUPS) {
          await setGroup(group);
          underEach[`group:${group}`] = await seen();
        }
        // The group taken away with the tool, where it is another's: set_access's group with no value.
        const cleared = await asAda("/api/tools/set_access", { action: "group" });
        const clearedTo = cleared.status == 200 ? ((await cleared.json()) as { result?: { group?: unknown } }).result : null;
        underEach["group:cleared"] =
          clearedTo && clearedTo.group === null && (await h.dir.rules.all({ fresh: true })).length === 0
            ? await seen()
            : `not cleared: ${cleared.status}`;
        await Effect.runPromise(h.dir.setSignIn(root, "people"));
        underEach.people = await seen();
        await setGroup(plan.group);
        await Effect.runPromise(h.dir.setSignIn(root, plan.rule));

        // 4. Bob's own sign-out ends his browser session from before at once, whatever the rule.
        await h.dir.users.endSessions("bob", nowMs);
        const endedReq = browserReq(oldSignInMs);
        const ownSignOutEndsOldSession =
          (await h.platform.sessionOf(endedReq)) === null && signedOut(h.platform, endedReq, text("ok", 200)).headers[ASK] === "out";

        // 5. A FRESH sign-in made AFTER the sign-out is admitted exactly as the rule says: nobody is banned.
        const freshSignInMs = Date.now() + 5_000;
        const freshSignIn = word(await browser(freshSignInMs));

        // 6. As a user on the list, and as one taken off it: only the rule that is set lets him in.
        if (plan.hasAdminGrant) await Effect.runPromise(h.dir.users.setRole(root, "bob", "user"));
        else await Effect.runPromise(h.dir.users.add(root, "bob"));
        const freshListed = word(await browser(freshSignInMs));
        await Effect.runPromise(h.dir.users.unlist(root, "bob"));
        const freshOffTheList = word(await browser(freshSignInMs));

        const failures: string[] = [];
        if (plan.rule === "people" && plan.group === "none" && !plan.hasAdminGrant) {
          await checkOneRuleBoundaries(failures);
        }
        observe("failures", failures);
        observe("obs", {
          removeStatuses: statuses.join(),
          refusedWaysChangeNothing,
          ownRoleKept: removed?.role === role && removed.ended === 0,
          listedAfterRemove: removed?.access === true,
          start,
          bridgeAtHello,
          afterRemove,
          underEach: underEach as OneRuleObs["underEach"],
          ownSignOutEndsOldSession,
          freshSignIn,
          freshListed,
          freshOffTheList,
        } satisfies OneRuleObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs(ONE_RULE, "failures", trace.find((o) => o.checkpoint === "failures")?.value, []) ??
    differs(ONE_RULE, "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ??
    pass,
  calibrations: [
    {
      name: "catches-an-endpoint-that-removes-a-user",
      law: ONE_RULE,
      history: "group-group-theirs-user",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, removeStatuses: "200,400,200" })),
    },
    {
      name: "catches-an-admin-taken-off-the-list",
      law: ONE_RULE,
      history: "people-group-none-admin",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, removeStatuses: "404,400,200", listedAfterRemove: false })),
    },
    {
      name: "catches-a-refused-remove-ending-the-session",
      law: ONE_RULE,
      history: "people-group-none-user",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, refusedWaysChangeNothing: false })),
    },
    {
      name: "catches-a-user-off-the-list-keeping-their-session-and-grants",
      law: ONE_RULE,
      history: "people-group-none-user",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, afterRemove: "in" })),
    },
    {
      name: "catches-a-grant-outliving-its-person's-place-on-the-list",
      law: ONE_RULE,
      history: "people-group-other-user",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, afterRemove: 'in part: {"browser":false,"agent":true,"openTab":false}' })),
    },
    {
      name: "catches-a-listed-person-outside-the-group-let-in-under-group",
      law: ONE_RULE,
      history: "group-group-other-user",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, start: "in" })),
    },
    {
      name: "catches-a-listed-person-let-in-under-group-with-no-group",
      law: ONE_RULE,
      history: "group-group-none-user",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, start: "in" })),
    },
    {
      name: "catches-a-bridge-open-for-a-person-the-rule-refuses",
      law: ONE_RULE,
      history: "group-group-other-user",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, bridgeAtHello: "in" })),
    },
    {
      name: "catches-the-group's-member-let-in-under-people",
      law: ONE_RULE,
      history: "people-group-theirs-user",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, afterRemove: "in" })),
    },
    {
      name: "catches-a-change-of-the-rule-that-ends-nothing",
      law: ONE_RULE,
      history: "anyone-group-theirs-user",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, underEach: { ...obs.underEach, people: "in" } })),
    },
    {
      name: "catches-a-change-of-the-group-that-ends-nothing",
      law: ONE_RULE,
      history: "group-group-theirs-user",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, underEach: { ...obs.underEach, "group:other": "in" } })),
    },
    {
      name: "catches-a-cleared-group-that-still-admits",
      law: ONE_RULE,
      history: "group-group-theirs-user",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, underEach: { ...obs.underEach, "group:cleared": "in" } })),
    },
    {
      name: "catches-an-admin-locked-out-by-the-rule",
      law: ONE_RULE,
      history: "group-group-none-admin",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, underEach: { ...obs.underEach, "group:cleared": "out" } })),
    },
    {
      name: "catches-own-sign-out-leaving-old-session-alive",
      law: ONE_RULE,
      history: "anyone-group-other-user",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, ownSignOutEndsOldSession: false })),
    },
    {
      name: "catches-sign-out-banning-a-person-the-rule-admits",
      law: ONE_RULE,
      history: "group-group-theirs-user",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, freshSignIn: "out" })),
    },
    {
      name: "catches-a-role-taken-away",
      law: ONE_RULE,
      history: "people-group-none-user",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, ownRoleKept: false })),
    },
    {
      name: "catches-off-the-list-and-no-rule-still-admitted",
      law: ONE_RULE,
      history: "people-group-theirs-admin",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, freshOffTheList: "in" })),
    },
    {
      name: "catches-a-listed-user-refused-under-people",
      law: ONE_RULE,
      history: "people-group-other-admin",
      target: "toy",
      corrupt: corruptObs((obs) => ({ ...obs, freshListed: "out" })),
    },
    {
      name: "catches-admin-api-or-directory-boundary-regression",
      law: ONE_RULE,
      history: "people-group-none-user",
      target: "real",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "failures" ? { ...o, value: ["server/api.ts auth/csrf/tools/mcp checks failed"] } : o)),
    },
  ],
});

// ============================================================================
// Oracle 2 [Phase 4]: Fresh Sign-In Race — After A Sign-Out, And After Access
//                     Is Given, It Succeeds at Once on Both Worker & CloudFront Mounts;
//                     Behind Single Sign-On Nobody The Sign-In Lets Through Is Refused
// ============================================================================

const ReAddScenarioSchema = Schema.Struct({
  reAddVia: Schema.Literals(["role-user", "role-admin", "add-user", "group"]),
});
type ReAddScenario = typeof ReAddScenarioSchema.Type;

interface ReAddObs {
  readonly oldCookieRefused: boolean;
  readonly workerSignedOutAdmittedAtOnce: boolean;
  readonly workerCallbackSucceedsAtOnce: boolean;
  readonly workerFollowUpAdmitted: boolean;
  /** Not on the list and with no group, behind single sign-on: the fresh sign-in still comes in. */
  readonly noRoleComesIn: boolean;
  /** Their role on the other isolate while not on the list: user. */
  readonly workerNoRole: string;
  /** Their role after the admin updates access/role, read on the other isolate. */
  readonly workerReAddedRole: string;
}

const expectedRole = (via: ReAddScenario["reAddVia"]) => (via == "role-admin" ? "admin" : "user");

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
    case "role-user":
      await Effect.runPromise(dir.users.setRole(root, login, "user"));
      break;
    case "role-admin":
      await Effect.runPromise(dir.users.setRole(root, login, "admin"));
      break;
    case "add-user":
      await Effect.runPromise(dir.people.addUser(root, { provider: "sso", handle: email }, "user"));
      break;
    case "group":
      // A group in the table. Single sign-on reads none, and set_access sets none there (Directory.ownsSignIn).
      await Effect.runPromise(dir.rules.set(root, { kind: "workspace", value: "example.com" }));
      break;
  }
}

defineOracle<ReAddScenario, ReAddScenario, ReAddObs>({
  id: "security.grants.readd-callback-succeeds-at-once",
  owns: [
    "gate/core.ts",
    "server/identity/mount.ts",
    "server/identity/admit.ts",
    "server/directory/users.ts",
    "server/directory/directory.ts",
  ],
  law: {
    id: "SECURITY.GRANTS.READD_CALLBACK_NO_STALE_REMOVED",
    statement:
      "After a person's sign-out, their cookie from before stays refused and their fresh sign-in succeeds at once across isolates: their role stays, and no isolate holds a refusal on. Behind single sign-on the sign-in decides who is in: a person who is not on the list, with no group, still comes in at once as a user; after an admin updates their role, or with a group in the table, their fresh sign-in succeeds at once with no cached 403 refusal at /_edge/callback, immediate admission on the redirected page, and their new role read on the other isolate.",
    authority: "gate/core.ts; server/identity/mount.ts; server/identity/admit.ts; server/directory/users.ts; server/directory/directory.ts",
  },
  arbitrary: Arbitrary.schema(ReAddScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 10,
    constructed: [
      { name: "readd-by-role-user", enters: ["role-user"], build: () => ({ reAddVia: "role-user" }) },
      { name: "readd-by-role-admin", enters: ["role-admin"], build: () => ({ reAddVia: "role-admin" }) },
      { name: "readd-by-add-user", enters: ["add-user"], build: () => ({ reAddVia: "add-user" }) },
      { name: "readd-by-group", enters: ["group"], build: () => ({ reAddVia: "group" }) },
    ],
  },
  states: ["role-user", "role-admin", "add-user", "group"],
  reached: (plan) => [plan.reAddVia],
  determinism: true,
  model: (plan) => ({
    oldCookieRefused: true,
    workerSignedOutAdmittedAtOnce: true,
    workerCallbackSucceedsAtOnce: true,
    workerFollowUpAdmitted: true,
    noRoleComesIn: true,
    workerNoRole: "user",
    workerReAddedRole: expectedRole(plan.reAddVia),
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const signedOut = specFreshSignInOutcome({ allowed: true });
        const back = specFreshSignInOutcome({ allowed: true });
        const noRole = specFreshSignInOutcome({ allowed: true });
        observe("failures", []);
        observe("obs", {
          oldCookieRefused: true,
          workerSignedOutAdmittedAtOnce: signedOut.callbackSucceedsAtOnce && signedOut.followUpAdmitted,
          workerCallbackSucceedsAtOnce: back.callbackSucceedsAtOnce,
          workerFollowUpAdmitted: back.followUpAdmitted,
          noRoleComesIn: noRole.callbackSucceedsAtOnce && noRole.followUpAdmitted,
          workerNoRole: "user",
          workerReAddedRole: expectedRole(plan.reAddVia),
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
        /** The person's server role now, as this isolate reads it from the database. */
        const roleOn = async (dir: ReturnType<typeof makeHttpsApp>["dir"], login: string) => {
          const user = await dir.users.get(login, { fresh: true });
          return user && (await dir.maySignIn(user, { fresh: true })) ? user.role : "refused";
        };

        // Worker mount (two isolates sharing one SQL DB: Isolate A = admin, Isolate B = primed cache + callback)
        const workerSql = memory();
        const bobIdentity = { p: "sso", sub: "sub-bob", email: "bob@example.com", name: "Bob" };
        const ssoExchange = async () => bobIdentity;
        const workerIsoA = makeHttpsApp({ sql: workerSql, signInMode: "gate", ssoExchange });
        await workerIsoA.seedUser("bob", {
          role: "user",
          sub: "sub-bob",
          email: "bob@example.com",
          groups: ["workspace:example.com"],
        });
        const workerOrigin = `https://${APP_HOST}`;
        const initialWorker = await runFreshSignIn((req) => gated(workerIsoA.platform, req, workerIsoA.callApp), workerOrigin);
        // Bob signs out on Isolate A (another browser of his), then Isolate B's 10s cache is primed with this cookie
        // from before: refused.
        await workerIsoA.dir.users.endSessions("bob");
        const workerIsoB = makeHttpsApp({ sql: workerSql, signInMode: "gate", ssoExchange });
        const workerB = (req: Request) => gated(workerIsoB.platform, req, workerIsoB.callApp);
        const oldWorker = await workerB(
          new Request(`${workerOrigin}/documents`, { headers: { cookie: initialWorker.shellCookie ?? "", "sec-fetch-dest": "document" } })
        );
        // His role stays: a fresh sign-in on Isolate B, on the next ms, is admitted at once.
        await pastTheEnd(workerIsoA.dir, "bob");
        const signedOutWorker = await runFreshSignIn(workerB, workerOrigin);
        // Taken off the list on Isolate A, with no group: the sign-in still decides. Bob comes in as user.
        await Effect.runPromise(workerIsoA.dir.users.unlist(root, "bob"));
        const noRoleWorker = await runFreshSignIn(workerB, workerOrigin);
        const workerNoRole = await roleOn(workerIsoB.dir, "bob");

        // Role or group updated on Isolate A: a fresh sign-in on Isolate B is admitted at once with the updated role.
        await applyReAdd(workerIsoA.dir, plan.reAddVia, "bob", "bob@example.com");
        const workerFresh = await runFreshSignIn(workerB, workerOrigin);
        const workerReAddedRole = await roleOn(workerIsoB.dir, "bob");

        const failures: string[] = [];
        if (plan.reAddVia === "role-user") {
          await checkReAddAndMountBoundaries(failures);
        }
        observe("failures", failures);
        observe("obs", {
          oldCookieRefused: initialWorker.shellCookie !== null && oldWorker.status !== 200,
          workerSignedOutAdmittedAtOnce: admitted(signedOutWorker),
          workerCallbackSucceedsAtOnce:
            workerFresh.callbackStatus === 302 && !workerFresh.callbackRefusedAsRemoved && workerFresh.shellCookie !== null,
          workerFollowUpAdmitted: workerFresh.followUpStatus === 200,
          noRoleComesIn: admitted(noRoleWorker),
          workerNoRole,
          workerReAddedRole,
        } satisfies ReAddObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("SECURITY.GRANTS.READD_CALLBACK_NO_STALE_REMOVED", "failures", trace.find((o) => o.checkpoint === "failures")?.value, []) ??
    differs("SECURITY.GRANTS.READD_CALLBACK_NO_STALE_REMOVED", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ??
    pass,
  calibrations: [
    {
      name: "catches-cached-removed-403-at-worker-callback",
      law: "SECURITY.GRANTS.READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-role-user",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as ReAddObs), workerCallbackSucceedsAtOnce: false } } : o)),
    },
    {
      name: "catches-stale-cache-refusing-followup",
      law: "SECURITY.GRANTS.READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-group",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as ReAddObs), workerFollowUpAdmitted: false } } : o)),
    },
    {
      name: "catches-a-person-with-no-role-refused-behind-single-sign-on",
      law: "SECURITY.GRANTS.READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-add-user",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as ReAddObs), noRoleComesIn: false } } : o)),
    },
    {
      name: "catches-a-person-with-no-role-given-admin",
      law: "SECURITY.GRANTS.READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-group",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as ReAddObs), workerNoRole: "admin" } } : o)),
    },
    {
      name: "catches-the-role-given-not-read-on-the-other-isolate",
      law: "SECURITY.GRANTS.READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-role-admin",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as ReAddObs), workerReAddedRole: "user" } } : o)),
    },
    {
      name: "catches-a-sign-out-banning-the-next-sign-in",
      law: "SECURITY.GRANTS.READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-role-user",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as ReAddObs), workerSignedOutAdmittedAtOnce: false } } : o
        ),
    },
    {
      name: "catches-old-cookie-surviving-a-sign-out",
      law: "SECURITY.GRANTS.READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-add-user",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as ReAddObs), oldCookieRefused: false } } : o)),
    },
    {
      name: "catches-mount-or-gate-boundary-regression",
      law: "SECURITY.GRANTS.READD_CALLBACK_NO_STALE_REMOVED",
      history: "readd-by-role-user",
      target: "real",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "failures" ? { ...o, value: ["server/identity/mount.ts front/private/sso-fail/alb/dev checks failed"] } : o
        ),
    },
  ],
});
