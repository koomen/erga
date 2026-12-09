// Erga Security Oracle: the re-check of a sign-in with its provider (the setting sign_in_recheck_hours).
// Owns: server/identity/admit.ts (`tooOld`, and its part of `signedOut`), server/directory/recheck.ts, and the room's
// checks of an open tab (worker/objects/room-checks.ts).
//
// The first law: with the setting at N hours, a sign-in older than N hours opens nothing, whatever it asks; a page of
// the app's own goes to the sign-in of the same provider and comes back (from N/2 hours on, so that few open documents
// meet the end). A new sign-in opens what its person may open. With the setting off, a sign-in's age alone refuses
// nobody. Behind Cloudflare Access and AWS's load balancer the session is theirs, and Erga refuses none for its age.
//
// The second law: with the setting at N hours, a person's agents' tokens and open connections count only while the
// person's last sign-in is younger than N hours, and again after their next one, with no new token. With the setting
// off, where the session is a front's, and for a person with no identity (local development's: no provider to check
// with), the age of a person's last sign-in stops none of them.

import { Arbitrary, Schema } from "effect";
import { ASK, CALLER } from "../../../gate/core.ts";
import { writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { Directory } from "../../../server/directory/index.ts";
import { text } from "../../../server/http.ts";
import { sessionOf, signedOut } from "../../../server/identity/admit.ts";
import { Grants } from "../../../server/identity/grants.ts";
import { frontSessionHours, signInOf } from "../../../server/identity/mode.ts";
import type { Platform } from "../../../server/platform.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { roomChecks } from "../../../worker/objects/room-checks.ts";
import { RoomSocketQueue } from "../../../worker/objects/room-socket-queue.ts";
import { defineOracle, differs, pass } from "../index.ts";

const LAW = "SECURITY.RECHECK.OLD_SIGN_IN_OPENS_NOTHING";
const QUARTER = 15 * 60_000;
const PAGES = "pages.example.com";

const PlanSchema = Schema.Struct({
  /** Where the sign-in is made: Erga's own cookie (anyone may come in; the gate with an issuer), or a front's session. */
  front: Schema.Literals(["oauth", "gate", "access", "alb"]),
  /** The setting: hours, or 0 (off: the setting is null). */
  hours: Schema.Literals([0, 1, 8, 24, 720]),
  /** The sign-in's age, in quarters of an hour (to 800 hours). */
  quarters: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3200 })),
  /** What asks: a page load, a page's own request, a frame, a step of the sign-in, a page on a document's own origin. */
  ask: Schema.Literals(["page", "request", "frame", "auth-page", "pages-origin"]),
});
type Plan = typeof PlanSchema.Type;

interface Obs {
  readonly admitted: boolean;
  readonly status: number;
  readonly location: string | null;
  /** The answer may not be kept: a page sent to the provider must ask the server again the next time. */
  readonly noStore: boolean;
  readonly asksGate: boolean;
}

/** What kind of case the plan is. */
function reach(plan: Plan): "off" | "front-session" | "young" | "early" | "old" {
  if (plan.front == "access" || plan.front == "alb") return "front-session";
  if (!plan.hours) return "off";
  const age = plan.quarters / 4;
  if (age >= plan.hours) return "old";
  return age >= plan.hours / 2 && plan.ask == "page" ? "early" : "young";
}

/** The law, as a function of the plan. */
function law(plan: Plan): Obs {
  const kind = reach(plan);
  if (kind != "old" && kind != "early") return { admitted: true, status: 200, location: null, noStore: false, asksGate: false };
  if (plan.ask != "page") return { admitted: false, status: 401, location: null, noStore: false, asksGate: false };
  const start = plan.front == "oauth" ? "/auth/github" : "/_edge/sign-in";
  return {
    admitted: false,
    status: 302,
    location: `${start}?next=${encodeURIComponent("/ada/notes?x=1")}`,
    noStore: true,
    asksGate: false,
  };
}

/** Each front's sign-in setting (SSO), as setup writes it: the server reads its mode, and whose the session is, from it. */
const OIDC = {
  issuer: "https://id.example.com",
  authorize: "https://id.example.com/authorize",
  token: "https://id.example.com/token",
  client: "erga",
};
const SSO = {
  oauth: "",
  gate: JSON.stringify({ oidc: OIDC }),
  access: JSON.stringify({ access: { team: "example", aud: "a".repeat(64) } }),
  alb: JSON.stringify({
    alb: {
      signer: "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/erga/50dc6c495c0c9188",
      issuer: "https://id.example.com",
      client: "erga",
    },
  }),
} as const;
type Front = keyof typeof SSO;

/** A server on `front`, with Bob and his identity: its directory, as the Worker makes it (worker/d1.ts), and its sign-in. */
async function serverOn(front: Front) {
  const root = { login: "root", admin: true };
  const sql = memory();
  const directory = new Directory(sql, {
    admins: ["root"],
    defaults: { anyone_access: "none" },
    frontSession: frontSessionHours(SSO[front]) != null,
  });
  await directory.users.add(root, "bob", { role: "user", access: "write" });
  const p = front == "oauth" ? "github" : "sso";
  await directory.identities.link("bob", {
    provider: p,
    subject: "sub-bob",
    handle: "bob@example.com",
    name: "Bob",
    emails: [{ email: "bob@example.com", verified: true }],
  });
  const signIn = signInOf({
    gate: "",
    sso: SSO[front],
    ssoSecret: "secret",
    oidc: "",
    oidcSecret: "",
    apps: { github: { clientId: "", secret: "" }, google: { clientId: "", secret: "" } },
    origins: { github: null, google: null },
  });
  const grants = new Grants(sql, directory);
  const platform = { dev: () => false, signIn, directory, grants, pagesDomain: () => PAGES } as unknown as Platform;
  return { root, sql, directory, grants, platform, p };
}

const con = (name: string, enters: string, plan: Plan) => ({ name, enters: [enters], build: () => plan });
const corrupt = (change: Partial<Obs>) => (trace: readonly { checkpoint: string; value: unknown }[]) =>
  trace.map((o) => (o.checkpoint === "result" ? { ...o, value: { ...(o.value as Obs), ...change } } : o));

defineOracle<Plan, Plan, Obs>({
  id: "security.recheck.old-sign-in",
  owns: ["server/identity/admit.ts", "server/directory/recheck.ts"],
  law: {
    id: LAW,
    statement:
      "With sign_in_recheck_hours at N, a sign-in older than N hours opens nothing, and a page of the app's own goes to the same provider's sign-in and back (from N/2 hours on); a younger one is its person's. With the setting off, and behind Cloudflare Access or AWS's load balancer, a sign-in's age refuses nobody. An old sign-in's answer never asks the gate to end cookies, and a step of the sign-in or a document's own origin is never sent on.",
    authority: "Pete, 2026-12-08: an optional setting, re-check sign-in with the provider, off or every N hours; server/identity/admit.ts",
  },
  arbitrary: Arbitrary.schema(PlanSchema),
  histories: {
    fixedSeeds: [0, 1, 2],
    runs: 60,
    constructed: [
      con("off-old-sign-in-is-in", "off", { front: "gate", hours: 0, quarters: 3200, ask: "page" }),
      con("young-page-is-in", "young", { front: "gate", hours: 8, quarters: 15, ask: "page" }),
      con("second-half-request-is-in", "young", { front: "oauth", hours: 8, quarters: 31, ask: "request" }),
      con("second-half-page-goes-early", "early", { front: "gate", hours: 8, quarters: 16, ask: "page" }),
      con("old-page-goes-to-the-gate", "old", { front: "gate", hours: 8, quarters: 32, ask: "page" }),
      con("old-page-goes-to-its-provider", "old", { front: "oauth", hours: 1, quarters: 4, ask: "page" }),
      con("old-request-opens-nothing", "old", { front: "oauth", hours: 24, quarters: 97, ask: "request" }),
      con("old-frame-opens-nothing", "old", { front: "gate", hours: 24, quarters: 400, ask: "frame" }),
      con("old-sign-in-step-is-not-sent-on", "old", { front: "gate", hours: 1, quarters: 9, ask: "auth-page" }),
      con("old-pages-origin-is-not-sent-on", "old", { front: "oauth", hours: 1, quarters: 9, ask: "pages-origin" }),
      con("access-old-sign-in-is-in", "front-session", { front: "access", hours: 1, quarters: 3200, ask: "page" }),
      con("alb-old-sign-in-is-in", "front-session", { front: "alb", hours: 1, quarters: 3200, ask: "request" }),
    ],
  },
  states: ["off", "front-session", "young", "early", "old"],
  determinism: true,
  model: law,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        observe("reach", reach(plan));
        const { root, directory, platform, p } = await serverOn(plan.front);
        if (plan.hours) await directory.config.set(root, "sign_in_recheck_hours", plan.hours);
        const host = plan.ask == "pages-origin" ? `abcd1234-ada.${PAGES}` : "erga.example.com";
        const path = plan.ask == "auth-page" ? "/auth/sign-in?canceled" : "/ada/notes?x=1";
        const dest = plan.ask == "request" ? "empty" : plan.ask == "frame" ? "iframe" : "document";
        const caller = {
          kind: "person" as const,
          p,
          sub: "sub-bob",
          email: "bob@example.com",
          name: "Bob",
          i: Date.now() - plan.quarters * QUARTER,
          e: 1e12,
        };
        const request = new Request(`https://${host}${path}`, {
          headers: { "sec-fetch-dest": dest, [CALLER]: writeCaller(caller, webPort) },
        });
        const session = await sessionOf(platform, request);
        const answer = signedOut(platform, request, session ? text("theirs", 200) : text("for nobody", 401));
        observe("result", {
          admitted: session?.login == "bob",
          status: answer.status,
          location: answer.headers.location ?? null,
          noStore: answer.headers["cache-control"] == "no-store",
          asksGate: answer.headers[ASK] != null,
        } satisfies Obs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        observe("reach", reach(plan));
        observe("result", law(plan));
      },
    },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.find((o) => o.checkpoint === "result")?.value,
  },
  check: (plan, trace, expected) =>
    differs(
      LAW,
      `${plan.front}/${plan.hours}/${plan.quarters}/${plan.ask}`,
      trace.find((o) => o.checkpoint === "result")?.value,
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "catches-an-old-sign-in-admitted",
      law: LAW,
      history: "old-request-opens-nothing",
      corrupt: corrupt({ admitted: true, status: 200 }),
    },
    {
      name: "catches-an-old-page-not-sent-to-the-provider",
      law: LAW,
      history: "old-page-goes-to-the-gate",
      corrupt: corrupt({ status: 401, location: null }),
    },
    {
      name: "catches-the-wrong-provider",
      law: LAW,
      history: "old-page-goes-to-its-provider",
      corrupt: corrupt({ location: "/auth/sign-in?next=%2Fada%2Fnotes%3Fx%3D1" }),
    },
    {
      name: "catches-age-refusing-with-the-setting-off",
      law: LAW,
      history: "off-old-sign-in-is-in",
      corrupt: corrupt({ admitted: false, status: 401 }),
    },
    {
      name: "catches-a-young-sign-in-refused",
      law: LAW,
      history: "second-half-request-is-in",
      corrupt: corrupt({ admitted: false, status: 401 }),
    },
    {
      name: "catches-access-refused-for-age",
      law: LAW,
      history: "access-old-sign-in-is-in",
      corrupt: corrupt({ admitted: false, status: 302 }),
    },
    {
      name: "catches-a-sign-in-step-sent-on",
      law: LAW,
      history: "old-sign-in-step-is-not-sent-on",
      corrupt: corrupt({ status: 302, location: "/_edge/sign-in?next=%2Fauth%2Fsign-in" }),
    },
    { name: "catches-a-kept-redirect", law: LAW, history: "old-page-goes-to-the-gate", corrupt: corrupt({ noStore: false }) },
    { name: "catches-an-ask-to-end-cookies", law: LAW, history: "old-page-goes-to-the-gate", corrupt: corrupt({ asksGate: true }) },
  ],
});

// ---------------------------------------------------------------- a person's agents and open connections

const FOLLOWS = "SECURITY.RECHECK.AGENTS_AND_CONNECTIONS_FOLLOW_THE_PERSON";

const FollowSchema = Schema.Struct({
  front: Schema.Literals(["oauth", "gate", "access", "alb"]),
  /** The setting: hours, or 0 (off). At most a week: a token lasts 30 days at most, whatever the setting. */
  hours: Schema.Literals([0, 1, 8, 24, 168]),
  /** The age of the person's last sign-in, in quarters of an hour (to 700 hours, within a token's life). */
  quarters: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2800 })),
  /** What asks: an agent's request with its token, an agent's open connection, a browser's open connection. */
  ask: Schema.Literals(["token", "agent-connection", "connection"]),
  /** The person signs in again first, in a browser. */
  again: Schema.Boolean,
  /** The person has an identity. Local development's people have none: no provider to check with. */
  identity: Schema.Boolean,
});
type Follow = typeof FollowSchema.Type;

function followReach(plan: Follow): "off" | "front-session" | "no-provider" | "young" | "old" | "again" {
  if (plan.front == "access" || plan.front == "alb") return "front-session";
  if (!plan.hours) return "off";
  if (!plan.identity) return "no-provider";
  if (plan.quarters / 4 < plan.hours) return "young";
  return plan.again ? "again" : "old";
}

interface Followed {
  /** Whether the token, or the connection, counts. */
  readonly counts: boolean;
  /** How many times a last check was written: once, for a sign-in newer than the one kept, where Erga keeps the re-check. */
  readonly writes: number;
}

/** The law. */
const follows = (plan: Follow): Followed => ({
  counts: followReach(plan) != "old",
  writes: plan.again && plan.identity && plan.quarters > 0 && plan.front != "access" && plan.front != "alb" ? 1 : 0,
});

/** A browser's open tab sends a message to its document's room, with the room's own checks: whether the room takes it.
 *  (The room closes the tab when it does not, and the page loads again, through the provider.) */
async function inRoom(grants: Grants, directory: Directory, now: number): Promise<boolean> {
  let taken = false;
  let closed = 0;
  const room = new RoomSocketQueue<object>({
    ...roomChecks(
      () => grants,
      () => directory
    ),
    onRevoked: () => void closed++,
    now: () => now,
  });
  await room.message(
    {},
    () => ({ who: { login: "bob" } }),
    async () => void (taken = true)
  );
  if (taken == closed > 0) throw new Error("the room took a message and closed its tab, or did neither");
  return taken;
}

const fol = (name: string, enters: string, plan: Follow) => ({ name, enters: [enters], build: () => plan });
const spoil = (change: (o: Followed) => Followed) => (trace: readonly { checkpoint: string; value: unknown }[]) =>
  trace.map((o) => (o.checkpoint === "followed" ? { ...o, value: change(o.value as Followed) } : o));
const flip = spoil((o) => ({ ...o, counts: !o.counts }));

defineOracle<Follow, Follow, Followed>({
  id: "security.recheck.agents-and-connections",
  owns: ["server/directory/recheck.ts", "server/identity/grants.ts", "worker/objects/room-checks.ts"],
  law: {
    id: FOLLOWS,
    statement:
      "With sign_in_recheck_hours at N, a person's agents' tokens and open connections (an agent's and a browser's) count only while the person's last sign-in is younger than N hours, and count again after their next sign-in, with the same token; a browser's open tab is asked through its document room's own checks, and the room that refuses its message closes it; that sign-in is written as their last check one time, and a request of the sign-in already kept writes nothing. With the setting off, behind Cloudflare Access or AWS's load balancer, and for a person with no identity (no provider to check with), the age of a person's last sign-in stops none of them.",
    authority:
      "Pete, 2026-12-08: when the re-check is on, a person's agents follow it; server/directory/recheck.ts; worker/objects/room-checks.ts",
  },
  arbitrary: Arbitrary.schema(FollowSchema),
  histories: {
    fixedSeeds: [0, 1, 2],
    runs: 60,
    constructed: [
      fol("off-old-token-counts", "off", { front: "gate", hours: 0, quarters: 2800, ask: "token", again: false, identity: true }),
      fol("off-old-connection-counts", "off", {
        front: "oauth",
        hours: 0,
        quarters: 2800,
        ask: "connection",
        again: false,
        identity: true,
      }),
      fol("young-token-counts", "young", { front: "gate", hours: 8, quarters: 31, ask: "token", again: false, identity: true }),
      fol("young-connection-counts", "young", { front: "oauth", hours: 8, quarters: 31, ask: "connection", again: false, identity: true }),
      fol("old-token-stops", "old", { front: "gate", hours: 8, quarters: 32, ask: "token", again: false, identity: true }),
      fol("old-agent-connection-stops", "old", {
        front: "oauth",
        hours: 1,
        quarters: 4,
        ask: "agent-connection",
        again: false,
        identity: true,
      }),
      fol("old-connection-stops", "old", { front: "gate", hours: 24, quarters: 96, ask: "connection", again: false, identity: true }),
      fol("old-agent-connection-stops-at-its-hour", "old", {
        front: "gate",
        hours: 8,
        quarters: 32,
        ask: "agent-connection",
        again: false,
        identity: true,
      }),
      fol("the-sign-in-kept-writes-nothing", "young", { front: "gate", hours: 8, quarters: 0, ask: "token", again: true, identity: true }),
      fol("access-sign-in-writes-nothing", "front-session", {
        front: "access",
        hours: 8,
        quarters: 400,
        ask: "connection",
        again: true,
        identity: true,
      }),
      fol("token-counts-after-the-next-sign-in", "again", {
        front: "gate",
        hours: 8,
        quarters: 400,
        ask: "token",
        again: true,
        identity: true,
      }),
      fol("connection-counts-after-the-next-sign-in", "again", {
        front: "oauth",
        hours: 1,
        quarters: 9,
        ask: "connection",
        again: true,
        identity: true,
      }),
      fol("access-old-token-counts", "front-session", {
        front: "access",
        hours: 1,
        quarters: 2800,
        ask: "token",
        again: false,
        identity: true,
      }),
      fol("alb-old-connection-counts", "front-session", {
        front: "alb",
        hours: 1,
        quarters: 2800,
        ask: "connection",
        again: false,
        identity: true,
      }),
      fol("no-identity-token-counts", "no-provider", {
        front: "oauth",
        hours: 1,
        quarters: 2800,
        ask: "token",
        again: false,
        identity: false,
      }),
      fol("no-identity-connection-counts", "no-provider", {
        front: "gate",
        hours: 8,
        quarters: 2800,
        ask: "connection",
        again: false,
        identity: false,
      }),
      fol("alb-old-agent-connection-counts", "front-session", {
        front: "alb",
        hours: 8,
        quarters: 2800,
        ask: "agent-connection",
        again: false,
        identity: true,
      }),
    ],
  },
  states: ["off", "front-session", "no-provider", "young", "old", "again"],
  determinism: true,
  model: follows,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        observe("reach", followReach(plan));
        const { root, sql, directory, grants, platform, p } = await serverOn(plan.front);
        const grant = await grants.make({ login: "bob", provider: p, subject: "sub-bob" }, "Claude Code", { scope: "documents" });
        if (plan.hours) await directory.config.set(root, "sign_in_recheck_hours", plan.hours);
        // Bob's last sign-in was that long ago, to the millisecond.
        const now = Date.now();
        await sql.run("UPDATE identities SET last_used = ?1 WHERE login = 'bob'", now - plan.quarters * QUARTER);
        let writes = 0;
        const run = sql.run;
        sql.run = (q, ...params) => {
          if (q.startsWith("UPDATE identities SET last_used")) writes++;
          return run.call(sql, q, ...params);
        };
        const request = (caller: Parameters<typeof writeCaller>[0]) =>
          new Request("https://erga.example.com/api/tools/documents", { headers: { [CALLER]: writeCaller(caller, webPort) } });
        // (With no identity, they have no sign-in here at all: local development's people.)
        if (!plan.identity) await sql.run("DELETE FROM identities WHERE login = 'bob'");
        if (plan.again)
          await sessionOf(
            platform,
            request({ kind: "person", p, sub: "sub-bob", email: "bob@example.com", name: "Bob", i: Date.now(), e: 1e12 })
          );
        const counts =
          plan.ask == "token"
            ? (await sessionOf(platform, request({ kind: "agent", p, sub: "sub-bob", g: grant.id })))?.agent?.id == grant.id
            : plan.ask == "agent-connection"
              ? await grants.live("bob", grant.id, now)
              : await inRoom(grants, directory, now);
        observe("followed", { counts, writes } satisfies Followed);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        observe("reach", followReach(plan));
        observe("followed", follows(plan));
      },
    },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.find((o) => o.checkpoint === "followed")?.value,
  },
  check: (plan, trace, expected) =>
    differs(
      FOLLOWS,
      `${plan.front}/${plan.hours}/${plan.quarters}/${plan.ask}/${plan.again}/${plan.identity}`,
      trace.find((o) => o.checkpoint === "followed")?.value,
      expected
    ) ?? pass,
  calibrations: [
    { name: "catches-an-old-token-that-counts", law: FOLLOWS, history: "old-token-stops", corrupt: flip },
    { name: "catches-an-old-agent-connection-that-counts", law: FOLLOWS, history: "old-agent-connection-stops", corrupt: flip },
    { name: "catches-an-old-connection-that-counts", law: FOLLOWS, history: "old-connection-stops", corrupt: flip },
    { name: "catches-a-young-token-stopped", law: FOLLOWS, history: "young-token-counts", corrupt: flip },
    { name: "catches-a-token-stopped-with-the-setting-off", law: FOLLOWS, history: "off-old-token-counts", corrupt: flip },
    { name: "catches-a-token-dead-after-the-next-sign-in", law: FOLLOWS, history: "token-counts-after-the-next-sign-in", corrupt: flip },
    {
      name: "catches-a-connection-dead-after-the-next-sign-in",
      law: FOLLOWS,
      history: "connection-counts-after-the-next-sign-in",
      corrupt: flip,
    },
    { name: "catches-a-person-with-no-identity-stopped", law: FOLLOWS, history: "no-identity-connection-counts", corrupt: flip },
    {
      name: "catches-a-sign-in-not-written-as-the-last-check",
      law: FOLLOWS,
      history: "token-counts-after-the-next-sign-in",
      corrupt: spoil((o) => ({ ...o, writes: 0 })),
    },
    {
      name: "catches-a-write-for-the-sign-in-kept",
      law: FOLLOWS,
      history: "the-sign-in-kept-writes-nothing",
      corrupt: spoil((o) => ({ ...o, writes: 1 })),
    },
    {
      name: "catches-a-write-behind-access",
      law: FOLLOWS,
      history: "access-sign-in-writes-nothing",
      corrupt: spoil((o) => ({ ...o, writes: 1 })),
    },
    { name: "catches-access-agents-stopped-for-age", law: FOLLOWS, history: "access-old-token-counts", corrupt: flip },
    { name: "catches-alb-connections-stopped-for-age", law: FOLLOWS, history: "alb-old-connection-counts", corrupt: flip },
  ],
});
