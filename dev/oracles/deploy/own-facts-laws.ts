// Erga Oracles for Setup Plan Parsers (deploy/own/plan.ts), the setup's store and the repo's root (./own-store-root.ts)
// and an instance's removal (./own-browser-remove-first.ts).
//
// Survivors of deploy/own/plan.ts: with the laws of ./own-flow-laws.ts, and listed at its top.

import { Arbitrary, Effect, Schema } from "effect";
import { type CloudflareEntry, DEFAULT_REPO } from "../../../deploy/cli/config.ts";
import { decodeSpec } from "../../../deploy/deployer/spec.ts";
import {
  type Answers,
  callbackOf,
  embeddedAgentConfig,
  movedEntry,
  namesOf,
  noAnswers,
  parseAnswer,
  parseKeep,
  pagesProblem,
  setupEntry,
  ssoAnswers,
  ssoSetting,
  type TextAnswer,
  varsOf,
  zoneOf,
} from "../../../deploy/own/plan.ts";
import { ssoOf } from "../../../gate/sso.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import "./own-store-root.ts";
import "./own-browser-remove-first.ts";

// ================================================================ 1. Plan Parsers & Pure Plan Helpers

const HOST = "erga.example.com";
const ORG = "0123456789abcdef0123456789abcdef";
const AUD = "a".repeat(64);
const ISSUER = "https://idp.example.com";
const ENDPOINTS = { authorize: `${ISSUER}/auth`, token: `${ISSUER}/tok` };
const OPEN_DEFAULTS = '{"public_sharing":true,"delete_docs_after_hours":null}';
const SSO_DEFAULTS = '{"public_sharing":false,"delete_docs_after_hours":null}';
const NO_KEEP = (raw: string) =>
  `"${raw}" isn't <username>=<address>: an account's username on the server, and its person's email address at the organization's sign-in.`;
const NO_DAYS = (raw: string) => `"${raw}" isn't a whole number of days from 1 to 30.`;

/** An answer as the user gave it, and what it is read as: its value, or why it is none. */
const PARSES: [TextAnswer, string, { value: string } | { problem: string }][] = [
  ["host", " Erga.Example.COM ", { value: HOST }],
  ["host", "erga", { problem: '"erga" isn\'t an address like erga.example.com.' }],
  ["repo", "git@example.com:team/erga.git", { value: "example.com/team/erga" }],
  ["repo", "ab", { problem: `"ab" isn't a repository like ${DEFAULT_REPO}.` }],
  ["where", "gcp", { problem: "where is cloudflare (AWS uses Terraform: deploy/hosts/aws/terraform/)." }],
  ["account", "My Account", { value: "My Account" }],
  ["account", ORG.toUpperCase(), { value: ORG }],
  ["account", "x".repeat(200), { value: "x".repeat(200) }],
  ["account", "x".repeat(201), { problem: "account is the Cloudflare account's name or id." }],
  ["deploys", "Local", { value: "local" }],
  ["auto", "OFF", { value: "off" }],
  ["auto", "Releases", { value: "releases" }],
  ["team", "a", { value: "a" }],
  ["aud", "F".repeat(32), { value: "f".repeat(32) }],
  ["aud", "f".repeat(31), { problem: "The Audience tag is 64 letters and digits." }],
  ["aud", "f".repeat(128), { value: "f".repeat(128) }],
  ["aud", "f".repeat(129), { problem: "The Audience tag is 64 letters and digits." }],
  ["issuer", `${ISSUER}:8443/realms/a//`, { value: `${ISSUER}:8443/realms/a` }],
  ["client", "c".repeat(128), { value: "c".repeat(128) }],
  ["client", "c".repeat(129), { problem: `"${"c".repeat(129)}" isn't a client ID.` }],
  ["logoutParam", "post_logout_redirect_uri", { value: "post_logout_redirect_uri" }],
  ["logoutParam", "1x", { problem: '"1x" isn\'t a sign-out query parameter name (e.g. logout_uri).' }],
  ["signInDays", "1", { value: "1" }],
  ["signInDays", "30", { value: "30" }],
  ["signInDays", "0", { problem: NO_DAYS("0") }],
  ["signInDays", "100", { problem: NO_DAYS("100") }],
  ["signInDays", "7d", { problem: NO_DAYS("7d") }],
  ["agents", "OAuth", { value: "oauth" }],
  ["embeddedAgent", "Builtin", { value: "builtin" }],
  [
    "agentServiceUrl",
    "https://agents.example.com/v1",
    { problem: "must be the site's origin only, with no path: https://agents.example.com" },
  ],
  ["agentServiceLogo", "data:image/png;base64,AAAA", { value: "data:image/png;base64,AAAA" }],
  [
    "agentServiceLogo",
    "data:text/html,x",
    { problem: "must be an https:// address of an image, or a data:image/... URL (PNG, JPEG, WebP or SVG)" },
  ],
];

/** A --keep as the user gave it, and the account and the address that it names; or why it names none. */
const KEEPS: [string, ReturnType<typeof parseKeep>][] = [
  ["Ada=Ada@Example.com", { value: { login: "ada", email: "ada@example.com" } }],
  [" bo-2=bo@example.com ", { value: { login: "bo-2", email: "bo@example.com" } }],
  ...["ada", "=ada@example.com", "ada=", "ada=a=b@example.com", "-ada=ada@example.com", "ada=ada@example"].map(
    (raw): [string, ReturnType<typeof parseKeep>] => [raw, { problem: NO_KEEP(raw) }]
  ),
];

/** A server's single sign-on setting, and the answers that it gives for the options that a run leaves out. */
const SETTINGS: [string | undefined, ReturnType<typeof ssoAnswers>][] = [
  [undefined, {}],
  ["", {}],
  ["null", {}],
  ["{bad", {}],
  ['{"other":1}', {}],
  ['{"access":{}}', { signIn: "sso", team: "", aud: "" }],
  ['{"oidc":{}}', { signIn: "sso", issuer: "", client: "" }],
  [`{"oidc":{"issuer":"${ISSUER}","client":"cli-1"}}`, { signIn: "sso", issuer: ISSUER, client: "cli-1" }],
  // (An instance on AWS has its issuer under "alb": deploy/live/aws.ts reads its sign-in with ssoAnswers.)
  ['{"alb":{}}', { signIn: "sso", issuer: "", client: "" }],
  [
    `{"alb":{"issuer":"${ISSUER}","client":"cli-1","logoutParam":"logout_uri"}}`,
    { signIn: "sso", issuer: ISSUER, client: "cli-1", logoutParam: "logout_uri" },
  ],
];

/**
 * A pages' domain for erga.example.com (or for the app's address that the row names) in an account with these zones,
 * and why it can't be that; null: it can.
 */
const ZONES = ["example.com", "example-pages.com", "bad_domain.example"];
const PAGES: [pages: string, why: string | null, host?: string][] = [
  ["", null],
  ["example-pages.com", null],
  ["shared", "The documents' pages need a separate domain of their own (shared hosts are not allowed)."],
  ["bad_domain.example", "\"bad_domain.example\" isn't a valid domain for the documents' pages."],
  ["other-pages.com", "other-pages.com isn't a domain of this Cloudflare account: the pages need a whole domain of their own."],
  ["example.com", "The documents' pages need a separate registrable domain from the app: a page's script must not share the app's site."],
  // The app's address is no hostname: the problem names it, not the pages' domain.
  ["example-pages.com", '"erga_1.example.com" isn\'t a valid address for the app.', "erga_1.example.com"],
  ["bad_domain.example", '"erga_1.example.com" isn\'t a valid address for the app.', "erga_1.example.com"],
];

/** The entry of an instance that runs, from before the settings' defaults lost `anyone_access`. */
const HAD: CloudflareEntry = {
  host: HOST,
  repo: "github.com/example/erga",
  branch: "main",
  upstream: { repo: "github.com/example/upstream", branch: "main" },
  account: ORG,
  worker: "erga-prod",
  database: "erga-db",
  subdomain: "acme",
  app: { kind: "domain", zoneName: "example.com", hostname: HOST },
  pages: { kind: "zone", zoneName: "old-pages.com" },
  domains: ["docs.example.org"],
  vars: {
    GITHUB_CLIENT_ID: "gh-1",
    SERVER_DEFAULTS: '{"public_sharing":true,"delete_docs_after_hours":24,"anyone_access":true}',
    CUSTOM: "kept",
  },
};
const ACCESS_ANSWERS: Answers = { ...noAnswers(HOST), where: "cloudflare", signIn: "sso", team: "acme", aud: AUD };
const ACCESS_SETTING = `{"access":{"team":"acme","aud":"${AUD}"}}`;
const { subdomain: _none, ...HAD_NO_SUBDOMAIN } = HAD;

/** An entry, the answers and what they change in it (flow.ts, changeOf), and the entry after: all else stays. */
const MOVES: [string, CloudflareEntry, Answers, Parameters<typeof movedEntry>[2], string | undefined, CloudflareEntry][] = [
  [
    "the move to single sign-on: its setting, no GitHub app, sharing off, and each other default as the admin has it",
    HAD,
    ACCESS_ANSWERS,
    { vars: ["GITHUB_CLIENT_ID", "SSO", "SERVER_DEFAULTS"], pages: null },
    "gh-1",
    {
      ...HAD,
      vars: {
        GITHUB_CLIENT_ID: "",
        SERVER_DEFAULTS: '{"public_sharing":false,"delete_docs_after_hours":24}',
        CUSTOM: "kept",
        SSO: ACCESS_SETTING,
      },
    },
  ],
  ["no change: the entry as it is", HAD, ACCESS_ANSWERS, { vars: [], pages: null }, undefined, HAD],
  [
    "an entry with no defaults gets the answers', and pages on a domain end the workers.dev subdomain of an app on a domain",
    { ...HAD, vars: { CUSTOM: "kept" } },
    ACCESS_ANSWERS,
    { vars: ["SERVER_DEFAULTS"], pages: "example-pages.com" },
    undefined,
    {
      ...HAD_NO_SUBDOMAIN,
      pages: { kind: "zone", zoneName: "example-pages.com" },
      vars: { CUSTOM: "kept", SERVER_DEFAULTS: SSO_DEFAULTS },
    },
  ],
  [
    "an app on workers.dev keeps its subdomain, and the GitHub app that the deploy gives is its setting",
    { ...HAD, app: { kind: "workers.dev" } },
    { ...ACCESS_ANSWERS, signIn: "" },
    { vars: ["GITHUB_CLIENT_ID"], pages: "example-pages.com" },
    "gh-2",
    {
      ...HAD,
      app: { kind: "workers.dev" },
      pages: { kind: "zone", zoneName: "example-pages.com" },
      vars: { ...HAD.vars, GITHUB_CLIENT_ID: "gh-2" },
    },
  ],
];

/** What follows from no history: each table above as the code gives it, and the tables' own right side. */
const tablesGot = () => ({
  parses: PARSES.map(([key, raw]) => parseAnswer(key, raw)),
  keeps: KEEPS.map(([raw]) => parseKeep(raw)),
  settings: SETTINGS.map(([setting]) => ssoAnswers(setting)),
  pages: PAGES.map(([pages, , host = HOST]) => pagesProblem({ ...noAnswers(host), where: "cloudflare", pages }, ZONES)),
  moves: MOVES.map(([, had, a, change, github]) => movedEntry(had, a, change, { github })),
  // The names of a new instance are its address's, at most 54 letters with no hyphen at the end; an entry's are its own.
  names: [namesOf(HOST), namesOf(`${"a".repeat(53)}.example.com`), namesOf(HOST, { worker: "w-custom", database: "db-custom" })],
  callbacks: [callbackOf(HOST), callbackOf(HOST, true)],
});
const TABLES: ReturnType<typeof tablesGot> = {
  parses: PARSES.map(([, , read]) => read),
  keeps: KEEPS.map(([, read]) => read),
  settings: SETTINGS.map(([, answers]) => answers),
  pages: PAGES.map(([, why]) => why),
  moves: MOVES.map((move) => move[5]),
  names: [
    { worker: "erga-example-com", database: "erga-example-com", bucket: "erga-example-com-files" },
    { worker: "a".repeat(53), database: "a".repeat(53), bucket: `${"a".repeat(53)}-files` },
    { worker: "w-custom", database: "db-custom", bucket: "w-custom-files" },
  ],
  callbacks: [`https://${HOST}/_edge/callback`, `https://${HOST}/oauth2/idpresponse`],
};

const ParseHistorySchema = Schema.Struct({
  valid: Schema.Boolean,
  branchCase: Schema.Literals(["main", "release/v1.0", "a..b", "../evil", ".hidden", "_under", "a".repeat(201), "a".repeat(200)]),
  keepCase: Schema.Literals(["Ada=Ada@Example.com", "bad=a=b@example.com", "-bad=a@example.com", "ada=not-an-email"]),
  signInDays: Schema.Literals(["1", "9", "10", "30", "31", "100", "0", "-1", "abc"]),
  team: Schema.Literals(["Acme.cloudflareaccess.com", "my-team", "-bad", ""]),
  issuer: Schema.Literals(["https://idp.example.com/", "http://insecure.example.com", "https://idp.example.com/a/b"]),
  where: Schema.Literals(["cloudflare"]),
  ssoMode: Schema.Literals(["none", "access", "oidc"]),
  withOidcEnd: Schema.Boolean,
  pagesVal: Schema.Literals(["example-pages.com", "pages.example.net"]),
  logoutParam: Schema.Literals(["", "logout_uri"]),
  agents: Schema.Literals(["", "off", "bridge"]),
  redirects: Schema.Boolean,
  embedded: Schema.Literals(["", "builtin", "quartermaster", "quartermaster-named"]),
  github: Schema.Boolean,
});
type ParseHistory = typeof ParseHistorySchema.Type;

/** What the answers of a history decide, as the entry, the gate and a run again read it. */
interface Follows {
  /** The single sign-on setting (null: none), and who signs people in when the gate reads it. */
  setting: unknown;
  gate: unknown;
  /** The setting with no endpoints of the issuer known, and the gate's answer to it. */
  bare: unknown;
  bareGate: unknown;
  /** The answers that the setting gives back for a run that leaves the sign-in out. */
  back: unknown;
  vars: Record<string, string>;
  embedded: Record<string, unknown>;
  entry: unknown;
}

type ParseModel = {
  branchValid: boolean;
  keepValid: boolean;
  daysValid: boolean;
  teamValid: boolean;
  issuerValid: boolean;
  follows: Follows;
};

/** The model of what follows from a history's answers: the formats written out (gate/sso.ts, server/config). */
function followsOf(h: ParseHistory): Follows {
  const days = ["1", "9", "10", "30"].includes(h.signInDays) ? h.signInDays : "";
  const end = h.withOidcEnd ? { end: `${ISSUER}/end` } : {};
  const logout = h.logoutParam ? { logoutParam: h.logoutParam } : {};
  const oidc = { issuer: ISSUER, ...ENDPOINTS, client: "cli-1" };
  const setting =
    h.ssoMode == "none"
      ? null
      : h.ssoMode == "access"
        ? { access: { team: "acme", aud: AUD, ...(days ? { hours: Number(days) * 24 } : {}) } }
        : { oidc: { ...oidc, ...end, ...logout } };
  const embedded =
    h.embedded == ""
      ? {}
      : h.embedded == "builtin"
        ? { embedded_agent: "builtin" }
        : {
            embedded_agent: "quartermaster",
            agent_service_url: "https://agents.example.com",
            ...(h.embedded == "quartermaster-named"
              ? { agent_service_connector: "team-erga", agent_service_name: "Helper", agent_service_logo: "https://example.com/logo.png" }
              : {}),
          };
  const vars = {
    GITHUB_CLIENT_ID: h.ssoMode == "none" && h.github ? "gh-1" : "",
    ...(setting ? { SSO: JSON.stringify(setting) } : {}),
    ...(h.agents ? { EXTERNAL_AGENTS: h.agents } : {}),
    ...(h.redirects ? { OAUTH_REDIRECTS: '["https://app.example.net/cb"]' } : {}),
    ...(h.embedded ? { SERVER_CONFIG: JSON.stringify(embedded) } : {}),
    SERVER_DEFAULTS: h.ssoMode == "none" ? OPEN_DEFAULTS : SSO_DEFAULTS,
  };
  return {
    setting,
    gate:
      h.ssoMode == "none"
        ? "none"
        : h.ssoMode == "access"
          ? "access"
          : { sso: { authorize: ENDPOINTS.authorize, client: "cli-1", scope: "openid email profile", ...end, ...logout } },
    bare: h.ssoMode == "oidc" ? { oidc: { ...oidc, authorize: "", token: "", ...logout } } : setting,
    bareGate: h.ssoMode == "oidc" ? "refused" : h.ssoMode,
    back:
      h.ssoMode == "none"
        ? {}
        : h.ssoMode == "access"
          ? { signIn: "sso", team: "acme", aud: AUD, ...(days ? { signInDays: days } : {}) }
          : { signIn: "sso", issuer: ISSUER, client: "cli-1", ...logout },
    vars,
    embedded,
    entry: {
      host: HOST,
      repo: DEFAULT_REPO,
      branch: "main",
      account: ORG,
      worker: "erga-example-com",
      database: "erga-example-com",
      app: { kind: "domain", zoneName: "example.com", hostname: HOST },
      pages: { kind: "zone", zoneName: h.pagesVal },
      vars,
    },
  };
}

/** Who signs people in when the gate reads the setting: nobody leaves the process (the gate asks its issuer only at a sign-in). */
function gateOf(setting: string | null): unknown {
  if (setting == null) return "none";
  const never = (() => Promise.reject(new Error("an oracle asks no issuer"))) as unknown as typeof fetch;
  try {
    return ssoOf(setting, "secret", never).idp;
  } catch {
    return "refused";
  }
}

defineOracle<ParseHistory, ParseHistory, ParseModel>({
  id: "deploy-own-plan-parsers",
  owns: ["deploy/own/plan.ts"],
  law: {
    id: "plan-parser-contracts",
    statement:
      "parseAnswer and parseKeep read each answer as its value or say why it is none; ssoSetting writes a setting that the gate reads as the answers' sign-in and that ssoAnswers reads back; varsOf, embeddedAgentConfig, setupEntry and movedEntry give the entry exactly what the answers decide, and keep the rest; pagesProblem says why a pages' domain can't be; a branch that parseAnswer takes, decodeSpec takes.",
    authority: "deploy/own/plan.ts, deploy/deployer/spec.ts, gate/sso.ts",
  },
  arbitrary: Arbitrary.schema(ParseHistorySchema),
  histories: {
    fixedSeeds: [909, 1010],
    runs: 30,
    fixed: [
      {
        name: "adversarial-branch-dotdot-and-too-long",
        enters: ["branch:rejected"],
        history: {
          valid: false,
          branchCase: "../evil",
          keepCase: "Ada=Ada@Example.com",
          signInDays: "30",
          team: "Acme.cloudflareaccess.com",
          issuer: "https://idp.example.com/",
          where: "cloudflare",
          ssoMode: "access",
          withOidcEnd: false,
          pagesVal: "example-pages.com",
          logoutParam: "",
          agents: "off",
          redirects: true,
          embedded: "quartermaster",
          github: true,
        },
      },
      {
        name: "adversarial-branch-201-chars",
        enters: ["branch:rejected"],
        history: {
          valid: true,
          branchCase: "a".repeat(201),
          keepCase: "bad=a=b@example.com",
          signInDays: "31",
          team: "-bad",
          issuer: "http://insecure.example.com",
          where: "cloudflare",
          ssoMode: "oidc",
          withOidcEnd: true,
          pagesVal: "pages.example.net",
          logoutParam: "logout_uri",
          agents: "",
          redirects: false,
          embedded: "quartermaster-named",
          github: true,
        },
      },
      {
        name: "valid-all-parsers",
        enters: ["branch:accepted"],
        history: {
          valid: true,
          branchCase: "release/v1.0",
          keepCase: "Ada=Ada@Example.com",
          signInDays: "9",
          team: "my-team",
          issuer: "https://idp.example.com/a/b",
          where: "cloudflare",
          ssoMode: "oidc",
          withOidcEnd: false,
          pagesVal: "example-pages.com",
          logoutParam: "",
          agents: "bridge",
          redirects: false,
          embedded: "builtin",
          github: false,
        },
      },
      {
        name: "github-sign-in-with-the-deploy's-app-and-nothing-else",
        enters: ["branch:accepted"],
        history: {
          valid: true,
          branchCase: "main",
          keepCase: "Ada=Ada@Example.com",
          signInDays: "abc",
          team: "my-team",
          issuer: "https://idp.example.com/",
          where: "cloudflare",
          ssoMode: "none",
          withOidcEnd: false,
          pagesVal: "example-pages.com",
          logoutParam: "",
          agents: "",
          redirects: false,
          embedded: "",
          github: true,
        },
      },
      {
        name: "github-sign-in-with-no-app-of-the-deploy's",
        enters: ["branch:accepted"],
        history: {
          valid: true,
          branchCase: "main",
          keepCase: "Ada=Ada@Example.com",
          signInDays: "10",
          team: "my-team",
          issuer: "https://idp.example.com/",
          where: "cloudflare",
          ssoMode: "none",
          withOidcEnd: true,
          pagesVal: "pages.example.net",
          logoutParam: "logout_uri",
          agents: "off",
          redirects: true,
          embedded: "quartermaster",
          github: false,
        },
      },
      {
        name: "access-with-no-days",
        enters: ["branch:accepted"],
        history: {
          valid: true,
          branchCase: "main",
          keepCase: "Ada=Ada@Example.com",
          signInDays: "0",
          team: "my-team",
          issuer: "https://idp.example.com/",
          where: "cloudflare",
          ssoMode: "access",
          withOidcEnd: false,
          pagesVal: "example-pages.com",
          logoutParam: "",
          agents: "",
          redirects: false,
          embedded: "",
          github: false,
        },
      },
    ],
  },
  states: ["branch:accepted", "branch:rejected"],
  model: (h) => ({
    branchValid: h.branchCase === "main" || h.branchCase === "release/v1.0" || h.branchCase === "a".repeat(200),
    keepValid: h.keepCase === "Ada=Ada@Example.com",
    daysValid: ["1", "9", "10", "30"].includes(h.signInDays),
    teamValid: h.team === "Acme.cloudflareaccess.com" || h.team === "my-team",
    issuerValid: h.issuer.startsWith("https://"),
    follows: followsOf(h),
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const b = parseAnswer("branch", h.branchCase);
        observe("reach", "value" in b ? "branch:accepted" : "branch:rejected");
        let specAccepted = false;
        if ("value" in b) {
          const decoded = await Effect.runPromise(
            Effect.result(
              decodeSpec({
                repo: "github.com/example/erga",
                branch: b.value,
                target: {
                  kind: "cloudflare",
                  account: ORG,
                  worker: "erga-example",
                  database: "erga-example",
                  app: { kind: "domain", zoneName: "example.com", hostname: HOST },
                  pages: { kind: "zone", zoneName: "pages.example.com" },
                },
                settings: {},
                secrets: [],
              })
            )
          );
          specAccepted = decoded._tag === "Success";
        }

        // Exercise all keys of parseAnswer (valid & invalid)
        const all17Ok =
          "value" in parseAnswer("host", "Erga.Example.COM") &&
          !("value" in parseAnswer("host", "not a host")) &&
          "value" in parseAnswer("repo", "github.com/example/erga") &&
          !("value" in parseAnswer("repo", "-bad")) &&
          "value" in parseAnswer("where", "Cloudflare") &&
          !("value" in parseAnswer("where", "AWS")) &&
          !("value" in parseAnswer("where", "gcp")) &&
          "value" in parseAnswer("account", "A".repeat(32)) &&
          "value" in parseAnswer("account", "My Account") &&
          !("value" in parseAnswer("account", "")) &&
          "value" in parseAnswer("signIn", "SSO") &&
          !("value" in parseAnswer("signIn", "github")) &&
          "value" in parseAnswer("deploys", "cloud") &&
          "value" in parseAnswer("deploys", "local") &&
          !("value" in parseAnswer("deploys", "manual")) &&
          "value" in parseAnswer("auto", "off") &&
          "value" in parseAnswer("auto", "releases") &&
          "value" in parseAnswer("auto", "commits") &&
          !("value" in parseAnswer("auto", "all")) &&
          "value" in parseAnswer("aud", "a".repeat(64)) &&
          !("value" in parseAnswer("aud", "short")) &&
          "value" in parseAnswer("client", "client_1.id") &&
          !("value" in parseAnswer("client", "bad space")) &&
          !("value" in parseAnswer("pages", "shared")) &&
          "value" in parseAnswer("pages", "example-pages.com") &&
          "value" in parseAnswer("signInDays", "30") &&
          !("value" in parseAnswer("signInDays", "31")) &&
          !("value" in parseAnswer("signInDays", "99")) &&
          !("value" in parseAnswer("pages", "bad"));

        // Longest-match zoneOf
        const zoneLongest =
          zoneOf("a.sub.example.com", ["example.com", "sub.example.com"]) === "sub.example.com" &&
          zoneOf("sub.example.com", ["example.com", "sub.example.com"]) === "sub.example.com" &&
          zoneOf("other.net", ["example.com", "sub.example.com"]) === null;

        // The answers of the history, and what follows from them alone.
        const d = parseAnswer("signInDays", h.signInDays);
        const service = h.embedded == "quartermaster" || h.embedded == "quartermaster-named";
        const ans: Answers = {
          ...noAnswers(HOST),
          where: h.where,
          account: ORG,
          signIn: h.ssoMode === "none" ? "" : "sso",
          team: h.ssoMode === "access" ? "acme" : "",
          aud: h.ssoMode === "access" ? AUD : "",
          issuer: h.ssoMode === "oidc" ? ISSUER : "",
          client: h.ssoMode === "oidc" ? "cli-1" : "",
          logoutParam: h.ssoMode === "oidc" ? h.logoutParam : "",
          signInDays: "value" in d ? d.value : "",
          agents: h.agents,
          oauthRedirects: h.redirects ? ["https://app.example.net/cb"] : [],
          embeddedAgent: service ? "quartermaster" : h.embedded == "builtin" ? "builtin" : "",
          agentServiceUrl: service ? "https://agents.example.com" : "",
          agentServiceConnector: h.embedded == "quartermaster-named" ? "team-erga" : "",
          agentServiceName: h.embedded == "quartermaster-named" ? "Helper" : "",
          agentServiceLogo: h.embedded == "quartermaster-named" ? "https://example.com/logo.png" : "",
          pages: h.pagesVal,
        };
        // The days of a sign-in at Access are in its setting as hours, and come back as the days that hold them.
        const daysOf = (hours: unknown) => ssoAnswers(JSON.stringify({ access: { team: "acme", aud: AUD, hours } })).signInDays;
        const oidc = { ...ENDPOINTS, ...(h.withOidcEnd ? { end: `${ISSUER}/end` } : {}) };
        const github = h.github ? "gh-1" : undefined;
        const setting = ssoSetting(ans, oidc);
        const bare = ssoSetting(ans);
        observe("follows", {
          setting: JSON.parse(setting ?? "null"),
          gate: gateOf(setting),
          bare: JSON.parse(bare ?? "null"),
          bareGate: gateOf(bare),
          back: ssoAnswers(setting ?? undefined),
          vars: varsOf(ans, github, oidc),
          embedded: embeddedAgentConfig(ans),
          entry: setupEntry(ans, { zones: ["example.com", "example-pages.com", "pages.example.net"], github, oidc }),
        } satisfies Follows);
        observe("tables", tablesGot());

        const k = parseKeep(h.keepCase);
        const t = parseAnswer("team", h.team);
        const iss = parseAnswer("issuer", h.issuer);
        observe("parsed", {
          branchAccepted: "value" in b,
          specAccepted,
          all17Ok,
          zoneLongest,
          keepAccepted: "value" in k,
          daysAccepted: "value" in d,
          teamAccepted: "value" in t,
          issuerAccepted: "value" in iss,
          issuerNoTrailingSlash: "value" in iss ? !iss.value.endsWith("/") : true,
          daysOk:
            daysOf(24) === "1" && daysOf(25) === "2" && daysOf(720) === "30" && daysOf(0) === undefined && daysOf(undefined) === undefined,
        });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const p = trace.find((o) => o.checkpoint == "parsed")?.value as Record<string, boolean>;
    if (p.branchAccepted !== expected.branchValid) {
      return violation("plan-parser-contracts", "parsed", `parseAnswer("branch") mismatch`, {
        actual: p.branchAccepted,
        expected: expected.branchValid,
      });
    }
    if (p.branchAccepted && !p.specAccepted) {
      return violation("plan-parser-contracts", "parsed", "branch accepted by parseAnswer was rejected by decodeSpec!");
    }
    if (
      !p.all17Ok ||
      !p.zoneLongest ||
      !p.daysOk ||
      p.keepAccepted !== expected.keepValid ||
      p.daysAccepted !== expected.daysValid ||
      p.teamAccepted !== expected.teamValid ||
      p.issuerAccepted !== expected.issuerValid ||
      !p.issuerNoTrailingSlash
    ) {
      return violation("plan-parser-contracts", "parsed", "plan parser/helper contract mismatch", { actual: p, expected });
    }
    const got = (checkpoint: string) => trace.find((o) => o.checkpoint == checkpoint)?.value as Record<string, unknown>;
    for (const [part, want] of Object.entries(expected.follows)) {
      const bad = differs("plan-parser-contracts", "follows", got("follows")[part], want, `${part} is not what the answers decide`);
      if (bad) return bad;
    }
    for (const [table, want] of Object.entries(TABLES)) {
      const bad = differs("plan-parser-contracts", "tables", got("tables")[table], want, `${table}: a row is not as its table says`);
      if (bad) return bad;
    }
    return pass;
  },
  calibrations: [
    {
      name: "dotdot-branch-accepted-caught",
      law: "plan-parser-contracts",
      history: "adversarial-branch-dotdot-and-too-long",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "parsed" ? { ...o, value: { ...(o.value as Record<string, boolean>), branchAccepted: true } } : o
        ),
    },
    {
      name: "a-setting-that-the-gate-refuses-is-caught",
      law: "plan-parser-contracts",
      history: "valid-all-parsers",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "follows" ? { ...o, value: { ...(o.value as Follows), gate: "refused" } } : o)),
    },
  ],
});
