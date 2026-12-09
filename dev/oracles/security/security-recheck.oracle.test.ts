// Erga Security Oracle: the re-check of a sign-in with its provider (the setting sign_in_recheck_hours).
// Owns: server/identity/admit.ts (`tooOld`, and its part of `signedOut`).
//
// The law: with the setting at N hours, a sign-in older than N hours opens nothing, whatever it asks; a page of the
// app's own goes to the sign-in of the same provider and comes back (from N/2 hours on, so that few open documents
// meet the end). A new sign-in opens what its person may open. With the setting off, a sign-in's age alone refuses
// nobody. Behind Cloudflare Access and AWS's load balancer the session is theirs, and Erga refuses none for its age.

import { Arbitrary, Schema } from "effect";
import { ASK, CALLER } from "../../../gate/core.ts";
import { writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { Directory } from "../../../server/directory/index.ts";
import { text } from "../../../server/http.ts";
import { sessionOf, signedOut } from "../../../server/identity/admit.ts";
import type { Platform } from "../../../server/platform.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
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

const SIGN_IN = {
  oauth: { mode: "oauth", issuer: null },
  gate: { mode: "gate", at: "inside", sso: { idp: "oidc" } },
  access: { mode: "gate", at: "inside", sso: { idp: "access" } },
  alb: { mode: "gate", at: "alb", alb: {} },
} as const;

const con = (name: string, enters: string, plan: Plan) => ({ name, enters: [enters], build: () => plan });
const corrupt = (change: Partial<Obs>) => (trace: readonly { checkpoint: string; value: unknown }[]) =>
  trace.map((o) => (o.checkpoint === "result" ? { ...o, value: { ...(o.value as Obs), ...change } } : o));

defineOracle<Plan, Plan, Obs>({
  id: "security.recheck.old-sign-in",
  owns: ["server/identity/admit.ts"],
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
        const root = { login: "root", admin: true };
        const directory = new Directory(memory(), { admins: ["root"], defaults: { anyone_access: "none" } });
        await directory.users.add(root, "bob", { role: "user", access: "write" });
        const p = plan.front == "oauth" ? "github" : "sso";
        await directory.identities.link("bob", {
          provider: p,
          subject: "sub-bob",
          handle: "bob@example.com",
          name: "Bob",
          emails: [{ email: "bob@example.com", verified: true }],
        });
        if (plan.hours) await directory.config.set(root, "sign_in_recheck_hours", plan.hours);
        const platform = { dev: () => false, signIn: SIGN_IN[plan.front], directory, pagesDomain: () => PAGES } as unknown as Platform;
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
