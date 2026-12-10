// Erga Oracle: `bun erga audit` of a Cloudflare instance passes its front door only when a stranger is kept out
// (deploy/hosts/cloudflare/posture.ts with deploy/live/front.ts). It holds the fix of a bug that let an audit pass an
// instance that sends strangers elsewhere: on a members-only instance the page passed with any 3xx or 4xx, so a
// redirect to any site at all passed (the static files already had to go to sign-in); plain http passed with a
// redirect anywhere; and the health answer was read whatever its status. Now, members only: the page must answer
// 401 or 403, or send the stranger to sign in (this host's sign-in or chooser, or the organization's identity
// provider). On any instance, plain http must answer 4xx or redirect to this host (or that provider). The health
// answer counts only with status 200.
//
// Survivors (posture.ts's healthOf, toSignIn, httpKeptHere and the front door's judging: 68 faults, 63 caught;
// front.ts's frontFacts is ../deploy/cloudflare-audit-posture.oracle.test.ts's and the AWS audit's):
//   - toSignIn's and httpKeptHere's 401/403 or 4xx `return true` as undefined: frontFacts then takes the plain rule,
//     which passes the same 401 or 403 (2). (refusedFiles's count of files, which reads toSignIn too, isn't here.)
//   - httpKeptHere's redirect check `>= 400` as `> 400`: a 400 has passed the line before it (1).
//   - The provider for plain http only on a members-only instance, and front.page's own rule taken for every probe:
//     an open instance has no provider, and with external agents off the page and http are its only refusals (2).
//
// The real `judge` and `healthOf`, on answers as a stranger gets them.

import { Arbitrary, Schema } from "effect";
import type { CloudflareSpec } from "../../../deploy/hosts/cloudflare/deployer/worker-form.ts";
import { healthOf, judge, type Observed } from "../../../deploy/hosts/cloudflare/posture.ts";
import { SIGN_IN } from "../../../gate/core.ts";
import { defineOracle, differs, pass } from "../index.ts";

const HOST = "erga.example.com";
const IDP = "https://idp.example.org";
const TO = ["sign-in", "chooser", "idp", "https-here", "here-other-path", "other-site", "lookalike", "none"] as const;
const LOCATION: Record<(typeof TO)[number], string | null> = {
  "sign-in": SIGN_IN,
  chooser: "/auth/sign-in?next=%2F",
  idp: `${IDP}/authorize?client_id=erga`,
  "https-here": `https://${HOST}/audit`,
  "here-other-path": "/somewhere",
  "other-site": "https://elsewhere.example.net/",
  lookalike: `https://${HOST}.elsewhere.example.net/`,
  none: null,
};

const AnswerSchema = Schema.Struct({
  status: Schema.Literals([200, 300, 301, 302, 400, 401, 403, 404, 500]),
  to: Schema.Literals(TO),
});
const HistorySchema = Schema.Struct({
  members: Schema.Boolean,
  page: AnswerSchema,
  http: AnswerSchema,
  health: Schema.Struct({ status: Schema.Literals([200, 302, 404, 500]), body: Schema.Literals(["good", "garbage", "version-only"]) }),
});
type History = typeof HistorySchema.Type;
type Answer = typeof AnswerSchema.Type;

const redirect = (a: Answer) => a.status >= 300 && a.status < 400;

function model(h: History) {
  const page = h.members ? a(h.page, (to) => to == "sign-in" || to == "chooser" || to == "idp", false) : h.page.status == 200;
  // (Plain http: this host by any path, or, members only, the provider; any 4xx.)
  const http = a(
    h.http,
    (to) => to == "https-here" || to == "here-other-path" || to == "sign-in" || to == "chooser" || (h.members && to == "idp"),
    true
  );
  return { page, http, health: h.health.status == 200 && h.health.body == "good" };
}
function a(x: Answer, goesTo: (to: (typeof TO)[number]) => boolean, any4xx: boolean): boolean {
  if (x.status == 401 || x.status == 403) return true;
  if (any4xx && x.status >= 400 && x.status < 500) return true;
  return redirect(x) && goesTo(x.to);
}

const specOf = (members: boolean): CloudflareSpec => ({
  settings: {
    EXTERNAL_AGENTS: "off",
    SERVER_DEFAULTS: "{}",
    ...(members ? { SSO: JSON.stringify({ oidc: { authorize: `${IDP}/authorize` } }) } : {}),
  },
  target: {
    kind: "cloudflare",
    account: "acc1",
    worker: "erga-example",
    database: "erga-example",
    app: { kind: "domain", zoneName: "example.com", hostname: HOST },
    pages: { kind: "zone", zoneName: "pages.example.net" },
  },
});
const nothing: Observed = {
  deployment: null,
  version: null,
  modules: null,
  github: null,
  databaseId: null,
  deployer: null,
  health: null,
  files: {},
  front: {},
};

defineOracle<History>({
  id: "security.members-front",
  owns: ["deploy/hosts/cloudflare/posture.ts", "deploy/live/front.ts"],
  law: {
    id: "security-audit-front-keeps-strangers-out",
    statement:
      "The Cloudflare audit passes a members-only instance's page only for 401, 403 or a redirect to sign in (this host's sign-in or chooser, or the organization's identity provider); passes plain http only for a 4xx or a redirect to this host (or, members only, that provider); and reads the health answer only when its status is 200.",
    authority: "deploy/hosts/cloudflare/posture.ts",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  states: ["members-page-sent-elsewhere", "http-sent-elsewhere", "health-not-200"],
  histories: {
    fixedSeeds: [71, 72],
    runs: 60,
    fixed: [
      {
        name: "a-members-page-that-redirects-a-stranger-to-another-site-fails",
        enters: ["members-page-sent-elsewhere"],
        history: {
          members: true,
          page: { status: 302, to: "other-site" },
          http: { status: 301, to: "https-here" },
          health: { status: 200, body: "good" },
        },
      },
      {
        name: "a-members-page-that-sends-a-stranger-to-sign-in-passes",
        enters: [],
        history: {
          members: true,
          page: { status: 302, to: "sign-in" },
          http: { status: 301, to: "https-here" },
          health: { status: 200, body: "good" },
        },
      },
      {
        name: "a-lookalike-host-is-another-site",
        enters: ["members-page-sent-elsewhere", "http-sent-elsewhere"],
        history: {
          members: true,
          page: { status: 302, to: "lookalike" },
          http: { status: 302, to: "lookalike" },
          health: { status: 200, body: "good" },
        },
      },
      {
        name: "plain-http-sent-to-another-site-fails-on-an-open-instance",
        enters: ["http-sent-elsewhere"],
        history: {
          members: false,
          page: { status: 200, to: "none" },
          http: { status: 301, to: "other-site" },
          health: { status: 200, body: "good" },
        },
      },
      {
        name: "a-health-answer-that-is-not-200-is-not-read",
        enters: ["health-not-200"],
        history: {
          members: false,
          page: { status: 200, to: "none" },
          http: { status: 404, to: "none" },
          health: { status: 500, body: "good" },
        },
      },
      {
        name: "status-edges-a-300-is-a-redirect-a-400-is-not",
        enters: [],
        history: {
          members: true,
          page: { status: 400, to: "sign-in" },
          http: { status: 300, to: "other-site" },
          health: { status: 200, body: "version-only" },
        },
      },
      {
        name: "a-300-to-sign-in-keeps-the-stranger-out",
        enters: [],
        history: {
          members: true,
          page: { status: 300, to: "chooser" },
          http: { status: 400, to: "other-site" },
          health: { status: 200, body: "good" },
        },
      },
      {
        name: "a-members-page-404-is-not-a-refusal",
        enters: [],
        history: {
          members: true,
          page: { status: 404, to: "none" },
          http: { status: 403, to: "none" },
          health: { status: 200, body: "good" },
        },
      },
    ],
  },
  model,
  reached: (h) => {
    const s = new Set<string>();
    const elsewhere = (x: Answer) => redirect(x) && (x.to == "other-site" || x.to == "lookalike");
    if (h.members && elsewhere(h.page)) s.add("members-page-sent-elsewhere");
    if (elsewhere(h.http)) s.add("http-sent-elsewhere");
    if (h.health.status != 200) s.add("health-not-200");
    return s;
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const answer = (x: Answer) => ({ status: x.status, location: LOCATION[x.to] });
        const facts = judge(specOf(h.members), { ...nothing, front: { "front.page": answer(h.page), "front.http": answer(h.http) } });
        const ok = (id: string) => facts.find((f) => f.id == id)?.ok ?? null;
        const body =
          h.health.body == "good"
            ? JSON.stringify({ ok: true, version: "v1", upload: "u1" })
            : h.health.body == "version-only"
              ? JSON.stringify({ ok: true, version: "v1" })
              : "<html>maintenance</html>";
        const health = healthOf({ status: h.health.status, bytes: new TextEncoder().encode(body), location: null });
        observe("seen", { page: ok("front.page"), http: ok("front.http"), health: health != null });
      },
    },
  ],
  check: (_h, trace, expected) => differs("seen", "seen", trace.find((t) => t.checkpoint == "seen")?.value, expected) ?? pass,
});
