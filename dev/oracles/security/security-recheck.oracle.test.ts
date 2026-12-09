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
// person's last check with the provider is younger than N hours, and again after their next one, with no new token.
// A check is the person's sign-in, or, where Erga runs the sign-in with an issuer and keeps that sign-in's refresh
// token, the issuer's yes to it: asked when the check is half used up and something of the person's asks, with no
// page and no prompt, so a person who is away keeps their agents and open documents. The issuer's no drops the
// token, and no answer changes nothing: both stop at N hours. A sign-in with no token drops its person's, and with
// the setting off a sign-in drops everybody's. With the setting
// off, behind Cloudflare Access and the load balancer (the session is the front's: an agent and an open document go
// on after it ends, and wait for no page that their person loads), and for a person with no identity (local
// development's: no provider to check with), the age of a person's last sign-in stops none of them.

import { Arbitrary, Schema } from "effect";
import { type Caller, withCaller } from "../../../gate/caller.ts";
import { ASK } from "../../../gate/core.ts";
import { Directory } from "../../../server/directory/index.ts";
import type { Renewal } from "../../../server/directory/recheck.ts";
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
type Front = "oauth" | "gate" | "access" | "alb";
/** `hours`: a front's session, as setup writes it there (0: a setting from before, with none). */
const ssoOf = (front: Front, hours: number) => {
  const session = hours ? { hours } : {};
  if (front == "oauth") return "";
  if (front == "gate") return JSON.stringify({ oidc: OIDC });
  if (front == "access") return JSON.stringify({ access: { team: "example", aud: "a".repeat(64), ...session } });
  return JSON.stringify({
    alb: {
      signer: "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/erga/50dc6c495c0c9188",
      issuer: "https://id.example.com",
      client: "erga",
      ...session,
    },
  });
};

/**
 * A server on `front`, with Bob and his identity: its directory, as the Worker makes it (worker/d1.ts), and its
 * sign-in. `hours`: the re-check (0: off). An admin set it where the sign-in is Erga's own; a front's session has it.
 */
async function serverOn(front: Front, hours: number, renewal?: Renewal) {
  const root = { login: "root", admin: true };
  const sql = memory();
  const sso = ssoOf(front, hours);
  const session = frontSessionHours(sso);
  const directory = new Directory(sql, {
    admins: ["root"],
    defaults: { anyone_sign_in: false },
    ...(session != null ? { locked: { sign_in_recheck_hours: session }, frontSession: true } : {}),
    ...(renewal ? { renewal } : {}),
  });
  await directory.users.add(root, "bob", { role: "user" });
  const p = front == "oauth" ? "github" : "sso";
  await directory.identities.link("bob", {
    provider: p,
    subject: "sub-bob",
    handle: "bob@example.com",
    name: "Bob",
    emails: [{ email: "bob@example.com", verified: true }],
  });
  if (session == null && hours) await directory.config.set(root, "sign_in_recheck_hours", hours);
  const signIn = signInOf({
    sso,
    ssoSecret: "secret",
    oidc: "",
    oidcSecret: "",
    apps: { github: { clientId: "", secret: "" }, google: { clientId: "", secret: "" } },
    origins: { github: null, google: null },
  });
  const grants = new Grants(sql, directory);
  const platform = { dev: () => false, signIn, directory, grants, pagesDomain: () => PAGES } as unknown as Platform;
  return { sql, directory, grants, platform, p };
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
        const { platform, p } = await serverOn(plan.front, plan.hours);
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
        const request = withCaller(new Request(`https://${host}${path}`, { headers: { "sec-fetch-dest": dest } }), caller);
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
  /** Behind Access: the length of the session that this new sign-in is, in hours. Its end stops nothing. */
  session: Schema.Literals([1, 8, 24, 720]),
  /** The person has an identity. Local development's people have none: no provider to check with. */
  identity: Schema.Boolean,
  /** The refresh token of the person's sign-in, which the issuer gave: none, or what the issuer answers it. */
  token: Schema.Literals(["none", "good", "gone", "down"]),
});
type Follow = typeof FollowSchema.Type;

/** A front signs people in, and the session is its own. */
const fronted = (plan: Follow) => plan.front == "access" || plan.front == "alb";

/**
 * Erga keeps the token: it runs the sign-in with an issuer (the gate's), the re-check is on, the issuer gave one.
 * (Also of a person with no account yet: a first sign-in's account is made after its callback.)
 */
const keeps = (plan: Follow) => plan.front == "gate" && plan.hours > 0 && plan.token != "none";
/** The server has an issuer to ask: the gate's, or one beside the providers (the plan's token is offered to it there). */
const silent = (plan: Follow) => plan.front == "gate" || (plan.front == "oauth" && plan.token != "none");
/** The person's last check is half used up, on a server that has an issuer to ask (a new sign-in is a new check). */
const half = (plan: Follow) => silent(plan) && plan.hours > 0 && plan.identity && !plan.again && plan.quarters >= 2 * plan.hours;
/** The silent check is due: a token is kept, and the person's last check is half used up. */
const due = (plan: Follow) => keeps(plan) && half(plan);

function followReach(
  plan: Follow
): "off" | "front-session" | "no-provider" | "no-account" | "young" | "old" | "again" | "renewed" | "refused" | "unanswered" {
  // (Behind Access an agent's person is found by their identity: with none, the agent is nobody's.)
  if (plan.front == "access" && plan.ask == "token" && !plan.identity) return "no-account";
  if (fronted(plan)) return "front-session";
  if (!plan.hours) return "off";
  if (!plan.identity) return "no-provider";
  if (due(plan)) return plan.token == "good" ? "renewed" : plan.token == "gone" ? "refused" : "unanswered";
  if (plan.quarters / 4 < plan.hours) return "young";
  return plan.again ? "again" : "old";
}

interface Followed {
  /** Whether the token, or the connection, counts. */
  readonly counts: boolean;
  /** How many times a last check was written: once, for a sign-in newer than the one kept, and for an issuer's yes. */
  readonly writes: number;
  /** How many times the issuer was asked, by two isolates that each ask twice: once, when the silent check is due. */
  readonly asks: number;
  /** How many times the database was asked for the person's token, by the same two: once each while the check is half used up (an isolate tries one time in a minute), and by one alone after the issuer's yes. */
  readonly claims: number;
  /** Whether a refresh token is kept afterwards. */
  readonly kept: boolean;
  /** The token that a later check asks with: the one that the issuer gave with its yes, else the sign-in's; null: none is kept. */
  readonly next: string | null;
}

/** Whether the new sign-in is a newer check than the one kept. A front's session is written as no check. */
const newer = (plan: Follow) => !fronted(plan) && plan.quarters > 0;

/** The law. */
const follows = (plan: Follow): Followed => {
  const reach = followReach(plan);
  return {
    counts: reach == "refused" || reach == "unanswered" ? plan.quarters / 4 < plan.hours : reach != "old" && reach != "no-account",
    writes: (plan.again && plan.identity && newer(plan) ? 1 : 0) + (reach == "renewed" ? 1 : 0),
    asks: due(plan) ? 1 : 0,
    claims: !half(plan) ? 0 : reach == "renewed" ? 1 : 2,
    kept: keeps(plan) && reach != "refused",
    next: keeps(plan) && plan.identity && reach != "refused" ? (reach == "renewed" ? "rt-2" : "rt-1") : null,
  };
};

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

const fol = (name: string, enters: string, plan: Omit<Follow, "token"> & { token?: Follow["token"] }) => ({
  name,
  enters: [enters],
  build: (): Follow => ({ token: "none", ...plan }),
});
const spoil = (change: (o: Followed) => Followed) => (trace: readonly { checkpoint: string; value: unknown }[]) =>
  trace.map((o) => (o.checkpoint === "followed" ? { ...o, value: change(o.value as Followed) } : o));
const flip = spoil((o) => ({ ...o, counts: !o.counts }));

defineOracle<Follow, Follow, Followed>({
  id: "security.recheck.agents-and-connections",
  owns: ["server/directory/recheck.ts", "server/identity/grants.ts", "server/identity/admit.ts", "worker/objects/room-checks.ts"],
  law: {
    id: FOLLOWS,
    statement:
      "With sign_in_recheck_hours at N, a person's agents' tokens and open connections (an agent's and a browser's) count only while the person's last check with the provider is younger than N hours, and count again after their next sign-in, with the same token; where Erga runs the sign-in with an issuer it keeps the sign-in's refresh token, encrypted, only while the setting is on, and when the check is half used up and an agent or a connection of the person asks, it asks the issuer with that token, one time (also of two isolates): the issuer's yes is the person's last check, so a person who is away keeps their agents and open documents with no page that they load; the issuer's no drops the token, and no answer keeps it, and both stop at N hours; a sign-in that gives no token drops its person's, and with the setting off a sign-in drops everybody's; an isolate looks for a person's token one time in a minute, and never with the setting off; the no of another provider of the person's, and a token of a provider that the server asks no more, stop nobody while the issuer says yes; a browser's open tab is asked through its document room's own checks, and the room that refuses its message closes it; that sign-in is written as their last check one time, and a request of the sign-in already kept writes nothing. With the setting off, behind Cloudflare Access and AWS's load balancer (the session is the front's: an agent and an open connection go on after it ends, with no page that their person loads, and a front's sign-in is written as no check), and for a person with no identity (no provider to check with), the age of a person's last sign-in stops none of them.",
    authority:
      "Pete, 2026-12-08: when the re-check is on, a person's agents follow it; Pete, 2026-12-09: silently recheck that an agent's person still has access every N hours, and an agent must not need its person to load a page; server/directory/recheck.ts; worker/objects/room-checks.ts",
  },
  arbitrary: Arbitrary.schema(FollowSchema),
  histories: {
    fixedSeeds: [0, 1, 2],
    runs: 60,
    constructed: [
      fol("off-old-token-counts", "off", {
        front: "gate",
        hours: 0,
        quarters: 2800,
        ask: "token",
        again: false,
        identity: true,
        session: 24,
      }),
      fol("off-old-connection-counts", "off", {
        front: "oauth",
        hours: 0,
        quarters: 2800,
        ask: "connection",
        again: false,
        identity: true,
        session: 24,
      }),
      fol("young-token-counts", "young", {
        front: "gate",
        hours: 8,
        quarters: 31,
        ask: "token",
        again: false,
        identity: true,
        session: 24,
      }),
      fol("young-connection-counts", "young", {
        front: "oauth",
        hours: 8,
        quarters: 31,
        ask: "connection",
        again: false,
        identity: true,
        session: 24,
      }),
      fol("old-token-stops", "old", { front: "gate", hours: 8, quarters: 32, ask: "token", again: false, identity: true, session: 24 }),
      fol("old-agent-connection-stops", "old", {
        front: "oauth",
        hours: 1,
        quarters: 4,
        ask: "agent-connection",
        again: false,
        identity: true,
        session: 24,
      }),
      fol("old-connection-stops", "old", {
        front: "gate",
        hours: 24,
        quarters: 96,
        ask: "connection",
        again: false,
        identity: true,
        session: 24,
      }),
      fol("old-agent-connection-stops-at-its-hour", "old", {
        front: "gate",
        hours: 8,
        quarters: 32,
        ask: "agent-connection",
        again: false,
        identity: true,
        session: 24,
      }),
      fol("the-sign-in-kept-writes-nothing", "young", {
        front: "gate",
        hours: 8,
        quarters: 0,
        ask: "token",
        again: true,
        identity: true,
        session: 24,
      }),
      fol("alb-sign-in-writes-nothing", "front-session", {
        front: "alb",
        hours: 8,
        quarters: 400,
        ask: "connection",
        again: true,
        identity: true,
        session: 24,
      }),
      fol("access-young-token-counts", "front-session", {
        front: "access",
        hours: 8,
        quarters: 31,
        ask: "token",
        again: false,
        identity: true,
        session: 8,
      }),
      fol("access-old-token-counts", "front-session", {
        front: "access",
        hours: 8,
        quarters: 32,
        ask: "token",
        again: false,
        identity: true,
        session: 8,
      }),
      fol("access-old-token-counts-at-setups-day", "front-session", {
        front: "access",
        hours: 0,
        quarters: 96,
        ask: "token",
        again: false,
        identity: true,
        session: 24,
      }),
      fol("access-old-agent-connection-counts", "front-session", {
        front: "access",
        hours: 1,
        quarters: 4,
        ask: "agent-connection",
        again: false,
        identity: true,
        session: 1,
      }),
      fol("access-old-connection-counts", "front-session", {
        front: "access",
        hours: 24,
        quarters: 2800,
        ask: "connection",
        again: false,
        identity: true,
        session: 24,
      }),
      fol("access-next-session-writes-nothing", "front-session", {
        front: "access",
        hours: 8,
        quarters: 400,
        ask: "token",
        again: true,
        identity: true,
        session: 8,
      }),
      fol("access-token-counts-after-a-short-session-ends", "front-session", {
        front: "access",
        hours: 24,
        quarters: 2800,
        ask: "token",
        again: true,
        identity: true,
        session: 1,
      }),
      fol("access-the-session-kept-writes-nothing", "front-session", {
        front: "access",
        hours: 8,
        quarters: 0,
        ask: "connection",
        again: true,
        identity: true,
        session: 8,
      }),
      fol("access-a-longer-session-writes-nothing", "front-session", {
        front: "access",
        hours: 8,
        quarters: 0,
        ask: "token",
        again: true,
        identity: true,
        session: 24,
      }),
      fol("access-agent-of-nobody-stops", "no-account", {
        front: "access",
        hours: 8,
        quarters: 0,
        ask: "token",
        again: false,
        identity: false,
        session: 8,
      }),
      fol("token-counts-after-the-next-sign-in", "again", {
        front: "gate",
        hours: 8,
        quarters: 400,
        ask: "token",
        again: true,
        identity: true,
        session: 24,
      }),
      fol("connection-counts-after-the-next-sign-in", "again", {
        front: "oauth",
        hours: 1,
        quarters: 9,
        ask: "connection",
        again: true,
        identity: true,
        session: 24,
      }),
      fol("alb-old-token-counts", "front-session", {
        front: "alb",
        hours: 1,
        quarters: 2800,
        ask: "token",
        again: false,
        identity: true,
        session: 24,
      }),
      fol("alb-old-connection-counts", "front-session", {
        front: "alb",
        hours: 1,
        quarters: 2800,
        ask: "connection",
        again: false,
        identity: true,
        session: 24,
      }),
      fol("no-identity-token-counts", "no-provider", {
        front: "oauth",
        hours: 1,
        quarters: 2800,
        ask: "token",
        again: false,
        identity: false,
        session: 24,
      }),
      fol("no-identity-connection-counts", "no-provider", {
        front: "gate",
        hours: 8,
        quarters: 2800,
        ask: "connection",
        again: false,
        identity: false,
        session: 24,
      }),
      fol("away-persons-agent-is-renewed", "renewed", {
        front: "gate",
        hours: 8,
        quarters: 400,
        ask: "token",
        again: false,
        identity: true,
        session: 24,
        token: "good",
      }),
      fol("away-persons-agent-connection-is-renewed", "renewed", {
        front: "gate",
        hours: 1,
        quarters: 2800,
        ask: "agent-connection",
        again: false,
        identity: true,
        session: 24,
        token: "good",
      }),
      fol("away-persons-open-document-is-renewed", "renewed", {
        front: "gate",
        hours: 24,
        quarters: 96,
        ask: "connection",
        again: false,
        identity: true,
        session: 24,
        token: "good",
      }),
      fol("half-used-check-is-renewed", "renewed", {
        front: "gate",
        hours: 8,
        quarters: 16,
        ask: "token",
        again: false,
        identity: true,
        session: 24,
        token: "good",
      }),
      fol("young-check-asks-nobody", "young", {
        front: "gate",
        hours: 8,
        quarters: 15,
        ask: "token",
        again: false,
        identity: true,
        session: 24,
        token: "good",
      }),
      fol("refused-token-stops-at-n", "refused", {
        front: "gate",
        hours: 8,
        quarters: 32,
        ask: "token",
        again: false,
        identity: true,
        session: 24,
        token: "gone",
      }),
      fol("refused-token-counts-until-n", "refused", {
        front: "gate",
        hours: 8,
        quarters: 20,
        ask: "connection",
        again: false,
        identity: true,
        session: 24,
        token: "gone",
      }),
      fol("issuer-down-stops-at-n", "unanswered", {
        front: "gate",
        hours: 8,
        quarters: 400,
        ask: "agent-connection",
        again: false,
        identity: true,
        session: 24,
        token: "down",
      }),
      fol("issuer-down-counts-until-n", "unanswered", {
        front: "gate",
        hours: 8,
        quarters: 20,
        ask: "token",
        again: false,
        identity: true,
        session: 24,
        token: "down",
      }),
      fol("setting-off-keeps-no-token", "off", {
        front: "gate",
        hours: 0,
        quarters: 400,
        ask: "token",
        again: false,
        identity: true,
        session: 24,
        token: "good",
      }),
      fol("another-providers-token-is-not-kept", "old", {
        front: "oauth",
        hours: 8,
        quarters: 400,
        ask: "token",
        again: false,
        identity: true,
        session: 24,
        token: "good",
      }),
      fol("new-sign-in-asks-nobody", "again", {
        front: "gate",
        hours: 8,
        quarters: 400,
        ask: "token",
        again: true,
        identity: true,
        session: 24,
        token: "good",
      }),
      fol("alb-old-agent-connection-counts", "front-session", {
        front: "alb",
        hours: 8,
        quarters: 2800,
        ask: "agent-connection",
        again: false,
        identity: true,
        session: 24,
      }),
    ],
  },
  states: ["off", "front-session", "no-provider", "no-account", "young", "old", "again", "renewed", "refused", "unanswered"],
  determinism: true,
  model: follows,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        observe("reach", followReach(plan));
        // The gate's issuer, as the Worker gives it to the directory (worker/d1.ts): what it answers a refresh token.
        // (Where anyone may come in, the issuer is one beside the providers: Bob's identity there is GitHub's, not its.)
        const asked: string[] = [];
        const later: string[] = [];
        const renewal: Renewal | undefined = silent(plan)
          ? {
              secret: "secrets-key",
              ask: {
                [plan.front == "gate" ? "sso" : "oidc"]: async (x) => {
                  asked.push(x.refresh);
                  if (x.sub != "sub-bob") throw new Error("the issuer was asked of another person");
                  if (plan.token == "down") throw new Error("down");
                  // (Its yes says his groups there now, for one kind of question, and nothing of them for the others.)
                  const groups = plan.ask == "token" ? {} : { groups: ["team:now"] };
                  return plan.token == "good" ? { is: "good", refresh: "rt-2", ...groups } : { is: "gone" };
                },
                // (Another provider of Bob's, which refuses him: a no of one provider is not the person's.)
                other: async () => ({ is: "gone" }),
                // (And one that is asked after the issuer: it gives no answer, but a new token for the next time.)
                later: async (x) => {
                  later.push(x.refresh);
                  return { is: "unknown", refresh: "rt-later-2" };
                },
              },
            }
          : undefined;
        const { sql, directory, grants, platform, p } = await serverOn(plan.front, plan.hours, renewal);
        // (Bob also signed in with another provider once, whose token is asked with first, and which refuses him now.)
        if (plan.front == "gate" && plan.hours) {
          await directory.identities.link("bob", { provider: "other", subject: "sub-bob-2", handle: "bob-2", name: "Bob", emails: [] });
          await directory.recheck.keep("other", "sub-bob-2", "rt-x");
          // (And with one before that, which this server asks no more: its token is there, and is passed over.)
          await directory.identities.link("bob", { provider: "old", subject: "sub-bob-3", handle: "bob-3", name: "Bob", emails: [] });
          const before = new Directory(sql, {
            admins: ["root"],
            renewal: { secret: "secrets-key", ask: { old: async () => ({ is: "gone" }) } },
          });
          await before.recheck.keep("old", "sub-bob-3", "rt-old");
        }
        // (Tokens are there from sign-ins before, Bob's and Ann's, when the re-check was on.)
        if (plan.front == "gate") {
          const root = { login: "root", admin: true };
          if (!plan.hours) await directory.config.set(root, "sign_in_recheck_hours", 8);
          await directory.recheck.keep(p, "sub-bob", "rt-0");
          await directory.recheck.keep(p, "sub-ann", "rt-0");
          if (!plan.hours) await directory.config.set(root, "sign_in_recheck_hours", null);
          directory.config.forget();
        }
        // Bob's sign-in gave a refresh token, where the plan says so, and none else.
        if (plan.front == "gate" || plan.token != "none") await directory.recheck.keep(p, "sub-bob", plan.token == "none" ? null : "rt-1");
        if (plan.front == "gate" && plan.hours) {
          await directory.identities.link("bob", { provider: "later", subject: "sub-bob-4", handle: "bob-4", name: "Bob", emails: [] });
          await directory.recheck.keep("later", "sub-bob-4", "rt-later");
        }
        const grant = await grants.make({ login: "bob", provider: p, subject: "sub-bob" }, "Claude Code", { scope: "documents" });
        // (No token was renewed yet.)
        await sql.run("UPDATE sign_in_tokens SET at = 1");
        // Bob's last sign-in was that long ago, to the millisecond, and said his groups then.
        const now = Date.now();
        await sql.run(
          `UPDATE identities SET last_used = ?1, groups = '["team:before"]' WHERE login = 'bob'`,
          now - plan.quarters * QUARTER
        );
        let writes = 0;
        let claims = 0;
        const run = sql.run;
        sql.run = (q, ...params) => {
          if (q.startsWith("UPDATE identities SET last_used")) writes++;
          return run.call(sql, q, ...params);
        };
        const all = sql.all;
        sql.all = ((q: string, ...params: (string | number | null)[]) => {
          if (q.startsWith("UPDATE sign_in_tokens SET asked")) claims++;
          return all.call(sql, q, ...params);
        }) as typeof sql.all;
        const request = (caller: Caller) => withCaller(new Request("https://erga.example.com/api/tools/documents"), caller);
        // (With no identity, they have no sign-in here at all: local development's people.)
        if (!plan.identity) await sql.run("DELETE FROM identities WHERE login = 'bob'");
        // (Behind Access the sign-in is a session of Access's, which ends when Access says: `session` hours from now.)
        const e = plan.front == "access" ? Math.floor(now / 1000) + plan.session * 3600 : 1e12;
        if (plan.again)
          await sessionOf(
            platform,
            request({ kind: "person", p, sub: "sub-bob", email: "bob@example.com", name: "Bob", i: Date.now(), e })
          );
        // Behind Access an agent comes with Access's proof of its person and of its OAuth client: Erga makes its grant.
        const agent =
          plan.front == "access"
            ? ({ kind: "agent", p: "access", sub: "sub-bob", g: "", c: "client-1" } as const)
            : ({ kind: "agent", p, sub: "sub-bob", g: grant.id } as const);
        const counts =
          plan.ask == "token"
            ? (await sessionOf(platform, request(agent)))?.agent?.login == "bob"
            : plan.ask == "agent-connection"
              ? await grants.live("bob", grant.id, now)
              : await inRoom(grants, directory, now);
        // The same again, and of another isolate with the same database: the same answer, and nobody asks the issuer
        // a second time.
        const same = [await directory.recheck.lately("bob", now), await grants.live("bob", grant.id, now)];
        const other = new Directory(sql, { admins: ["root"], defaults: { anyone_sign_in: false }, ...(renewal ? { renewal } : {}) });
        if (renewal) same.push(await other.recheck.lately("bob", now), await new Grants(sql, other).live("bob", grant.id, now));
        // (But an agent that is nobody's behind Access: its person's connections are another question.)
        if (followReach(plan) != "no-account" && same.some((again) => again != counts))
          throw new Error("the same question, at the same time, got another answer");
        const rows = await sql.all<{ subject: string; refresh: string; at: number }>("SELECT subject, refresh, at FROM sign_in_tokens");
        const row = rows.find((r) => r.subject == "sub-bob");
        // (Only a yes renews a token: one that got none is as old as it was.)
        if (row && Number(row.at) != 1 && followReach(plan) != "renewed") throw new Error("a token that got no yes counts as renewed");
        // (The token is kept encrypted: never as the issuer gave it.)
        if (rows.some((r) => r.refresh.includes("rt-"))) throw new Error("a refresh token is kept in the clear");
        // (With the re-check off a sign-in drops everybody's token; with it on, only its own person's.)
        if (rows.length && !plan.hours) throw new Error("a refresh token is kept with the re-check off");
        if (plan.front == "gate" && plan.hours && rows.every((r) => r.subject != "sub-ann"))
          throw new Error("a sign-in dropped another person's refresh token");
        // (His groups are the ones of the issuer's yes, where it said them: no other answer, and no other provider's,
        // changes them.)
        const [his] = await sql.all<{ groups: string | null }>(
          "SELECT groups FROM identities WHERE provider = ?1 AND subject = 'sub-bob'",
          p
        );
        const groups = followReach(plan) == "renewed" && plan.ask != "token" ? '["team:now"]' : '["team:before"]';
        if (his && !plan.again && his.groups != groups) throw new Error(`the person's groups are ${his.groups}, not ${groups}`);
        // (His groups count exactly while his check does: an identity's old answer says nothing of them.)
        const has = (await directory.factsOf("bob", now)).groups.length > 0;
        if (plan.identity && !plan.again && has != (fronted(plan) || counts))
          throw new Error(`his check counts: ${counts}, his groups: ${has}`);
        const seen = { writes, asks: asked.length, claims };
        // Later, with the check half used up again, an open document asks the isolate that has the check in its
        // memory: the question goes with the token that is kept now.
        await directory.recheck.lately("bob", now + 2 * plan.hours * QUARTER + 2 * 60_000);
        // (Each of his providers is asked, also after one's yes; a new token that came with no answer is the one kept.)
        const asks = plan.front == "gate" && plan.hours && plan.identity ? (half(plan) ? ["rt-later", "rt-later-2"] : ["rt-later"]) : [];
        if (later.join() != asks.join()) throw new Error(`the provider after the issuer was asked with [${later}], not [${asks}]`);
        observe("followed", { counts, ...seen, kept: !!row?.refresh, next: asked[seen.asks] ?? null } satisfies Followed);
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
      `${plan.front}/${plan.hours}/${plan.quarters}/${plan.ask}/${plan.again}/${plan.identity}/${plan.session}/${plan.token}`,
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
      name: "catches-a-write-behind-the-load-balancer",
      law: FOLLOWS,
      history: "alb-sign-in-writes-nothing",
      corrupt: spoil((o) => ({ ...o, writes: 1 })),
    },
    { name: "catches-alb-agents-stopped-for-age", law: FOLLOWS, history: "alb-old-token-counts", corrupt: flip },
    { name: "catches-an-access-agent-stopped-for-age", law: FOLLOWS, history: "access-old-token-counts", corrupt: flip },
    {
      name: "catches-an-access-agent-stopped-at-setups-day",
      law: FOLLOWS,
      history: "access-old-token-counts-at-setups-day",
      corrupt: flip,
    },
    {
      name: "catches-an-access-agent-connection-stopped-for-age",
      law: FOLLOWS,
      history: "access-old-agent-connection-counts",
      corrupt: flip,
    },
    { name: "catches-an-access-connection-stopped-for-age", law: FOLLOWS, history: "access-old-connection-counts", corrupt: flip },
    { name: "catches-a-young-access-agent-stopped", law: FOLLOWS, history: "access-young-token-counts", corrupt: flip },
    {
      name: "catches-a-write-behind-access",
      law: FOLLOWS,
      history: "access-next-session-writes-nothing",
      corrupt: spoil((o) => ({ ...o, writes: 1 })),
    },
    {
      name: "catches-an-access-agent-stopped-after-a-short-session-ends",
      law: FOLLOWS,
      history: "access-token-counts-after-a-short-session-ends",
      corrupt: flip,
    },
    {
      name: "catches-a-longer-access-session-written",
      law: FOLLOWS,
      history: "access-a-longer-session-writes-nothing",
      corrupt: spoil((o) => ({ ...o, writes: 1 })),
    },
    {
      name: "catches-a-write-for-the-access-session-kept",
      law: FOLLOWS,
      history: "access-the-session-kept-writes-nothing",
      corrupt: spoil((o) => ({ ...o, writes: 1 })),
    },
    { name: "catches-an-agent-of-nobody-behind-access", law: FOLLOWS, history: "access-agent-of-nobody-stops", corrupt: flip },
    { name: "catches-alb-connections-stopped-for-age", law: FOLLOWS, history: "alb-old-connection-counts", corrupt: flip },
    { name: "catches-an-away-persons-agent-stopped", law: FOLLOWS, history: "away-persons-agent-is-renewed", corrupt: flip },
    {
      name: "catches-an-away-persons-agent-connection-stopped",
      law: FOLLOWS,
      history: "away-persons-agent-connection-is-renewed",
      corrupt: flip,
    },
    { name: "catches-an-away-persons-open-document-closed", law: FOLLOWS, history: "away-persons-open-document-is-renewed", corrupt: flip },
    {
      name: "catches-an-issuers-yes-not-written",
      law: FOLLOWS,
      history: "half-used-check-is-renewed",
      corrupt: spoil((o) => ({ ...o, writes: 0 })),
    },
    {
      name: "catches-a-question-for-a-young-check",
      law: FOLLOWS,
      history: "young-check-asks-nobody",
      corrupt: spoil((o) => ({ ...o, asks: 1 })),
    },
    {
      name: "catches-an-issuer-asked-twice",
      law: FOLLOWS,
      history: "issuer-down-counts-until-n",
      corrupt: spoil((o) => ({ ...o, asks: 2 })),
    },
    { name: "catches-a-refused-person-who-counts", law: FOLLOWS, history: "refused-token-stops-at-n", corrupt: flip },
    {
      name: "catches-a-refused-token-kept",
      law: FOLLOWS,
      history: "refused-token-counts-until-n",
      corrupt: spoil((o) => ({ ...o, kept: true })),
    },
    { name: "catches-an-unanswered-check-that-counts", law: FOLLOWS, history: "issuer-down-stops-at-n", corrupt: flip },
    {
      name: "catches-a-token-dropped-for-no-answer",
      law: FOLLOWS,
      history: "issuer-down-counts-until-n",
      corrupt: spoil((o) => ({ ...o, kept: false })),
    },
    {
      name: "catches-a-token-kept-with-the-setting-off",
      law: FOLLOWS,
      history: "setting-off-keeps-no-token",
      corrupt: spoil((o) => ({ ...o, kept: true })),
    },
    {
      name: "catches-another-providers-token-kept",
      law: FOLLOWS,
      history: "another-providers-token-is-not-kept",
      corrupt: spoil((o) => ({ ...o, kept: true })),
    },
    {
      name: "catches-the-issuers-new-token-not-kept",
      law: FOLLOWS,
      history: "away-persons-agent-is-renewed",
      corrupt: spoil((o) => ({ ...o, next: "rt-1" })),
    },
    {
      name: "catches-a-silent-check-tried-at-each-request",
      law: FOLLOWS,
      history: "issuer-down-counts-until-n",
      corrupt: spoil((o) => ({ ...o, claims: 3 })),
    },
    {
      name: "catches-a-token-looked-for-with-the-setting-off",
      law: FOLLOWS,
      history: "setting-off-keeps-no-token",
      corrupt: spoil((o) => ({ ...o, claims: 1 })),
    },
    {
      name: "catches-a-question-after-a-new-sign-in",
      law: FOLLOWS,
      history: "new-sign-in-asks-nobody",
      corrupt: spoil((o) => ({ ...o, asks: 1 })),
    },
  ],
});
