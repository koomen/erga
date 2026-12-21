// The situations of ./own-flow-says.ts for the options and for an instance with no admin yet: what the command line
// gives, what is still missing, the looks of a new instance up to its setup page, and each stop on the way.

import { DEFAULT_REPO } from "../../../deploy/cli/config.ts";
import type { Seen, State } from "../../../deploy/own/flow.ts";
import type { Answers } from "../../../deploy/own/plan.ts";

export const HOST = "erga.example.com";
/** The command again, as the lines that name it say it. */
export const AGAIN = `bun erga setup ${HOST}`;

/** What the command says in a situation. */
export interface Said {
  /** Why an option of the command line is no answer. */
  problems: string[];
  /** Each option that the answers still need, before the command looks at anything. */
  missing: string[];
  /** The answers after the looks, with what the code found. */
  answers: Answers;
  /** The first step that is open. */
  state: State;
  /** The lines of a dry run: what it checked, the plan of a new instance, and the plan of a change. */
  checks: string[];
  plan: string[];
  move: string[];
  /** Who keeps each account, as the plan and the run's last lines say it. */
  accounts: string[];
  /** The deployer's line for an instance that runs, and what a deployer does in each mode. */
  deploys: string;
  auto: string[];
}

export interface Situation {
  name: string;
  /** The options, as the user types them after `bun erga setup erga.example.com`. */
  args: string[];
  /** The user is at another computer (--remote, or a shell over SSH). */
  remote?: true;
  /** What the command saw; the rest is as before the first look. */
  seen?: Partial<Seen>;
  /** The words of this situation: each part that it names is exactly so (of the answers, each answer that it names). */
  says: Partial<Omit<Said, "answers">> & { answers?: Partial<Answers> };
}

export const ORG = "0123456789abcdef0123456789abcdef";
export const LAB = "fedcba9876543210fedcba9876543210";
export const PAGES = "example-pages.com";
export const AUD = "a".repeat(64);
export const AUD_NEW = "b".repeat(64);
export const ISSUER = "https://idp.example.com";
export const REPO = "github.com/example/erga";
/** The settings' defaults of a server with GitHub or Google sign-in, and of one with single sign-on. */
export const OPEN_DEFAULTS = '{"public_sharing":true,"delete_docs_after_hours":null}';
export const SSO_DEFAULTS = '{"public_sharing":false,"delete_docs_after_hours":null}';

/** The options of a new instance on Cloudflare that the user deploys. */
export const NEW = ["--host", "cloudflare", "--pages", PAGES, "--deploys", "local"];
/** The same, with a deployer in the user's account. */
export const CLOUD = ["--host", "cloudflare", "--pages", PAGES, "--deploys", "cloud"];
export const ACCESS = ["--sign-in", "sso", "--team", "acme", "--aud", AUD];
export const OIDC = ["--sign-in", "sso", "--issuer", ISSUER, "--client", "erga-client"];

/** A Cloudflare login with one account that holds example.com and the pages' domain. */
export const CF: Partial<Seen> = {
  login: { ok: true },
  choices: [{ id: ORG, name: "Example Org" }],
  zones: ["example.com", PAGES],
  account: ORG,
};
/** The server runs, healthy, with the answers' sign-in. */
export const RUNS: Partial<Seen> = { ...CF, live: { version: "abc123", healthy: true, signIn: "ok" } };
/** This clone's entry of the instance, with its plain settings. */
export const entry = (vars: Record<string, string> = {}): Partial<Seen> => ({
  vars: { GITHUB_CLIENT_ID: "", SERVER_DEFAULTS: OPEN_DEFAULTS, ...vars },
  pages: PAGES,
  tracks: { repo: REPO, branch: "main" },
  entryAccount: ORG,
});

/** The lines that each plan of a new instance has, and parts that many plans share. */
const MAKES = [
  "I will make Erga at erga.example.com, in the Cloudflare account Example Org:",
  "• a Worker (erga-example-com), a D1 database, an R2 bucket and a DNS record",
  "• the documents' pages on example-pages.com: each document on a subdomain of its own",
];
const COSTS = "It costs $5 a month: the Workers Paid plan.";
/** The plan's lines of NEW that the command line alone gives. `opens`: where the setup page opens. */
const lines = (opens: string) => [
  ...MAKES.slice(1),
  `• no sign-in yet: when the server runs, its setup page opens ${opens}. You set up GitHub or Google sign-in there, and you sign in: you become the admin`,
  `• it tracks main of ${DEFAULT_REPO}: a deploy gives it that branch's newest commit`,
  "• no deployer: no credential stays in the cloud, and you deploy each new release with bun erga deploy erga.example.com",
  COSTS,
];
/** The plan of NEW before the sign-in to Cloudflare: it names no account. `own`: the user runs the command themselves. */
const unsigned = (opens: string, own = "") => [
  `The command is not signed in to Cloudflare yet, so it has checked nothing. The sign-in is its first step, and yours${own}.`,
  "After the sign-in it checks the account and the address. If erga.example.com is free, it makes Erga there:",
  ...lines(opens),
];
const OWN = ": this shell has no terminal (--remote), so you run the command in your own terminal";
const TOKEN =
  "It needs a token for two Workers only (erga-example-com and erga-example-com-deployer), which you make on Cloudflare and paste on the server: on its";
const ACCESS_STEPS =
  "For Cloudflare Access: in Cloudflare Zero Trust: pass --team <name> (the part before .cloudflareaccess.com), and optionally --aud <tag> if you already created the Access application for erga.example.com. Setup enables Managed OAuth on the erga.example.com application and configures the Bypass application for /api/health automatically while preserving your identity providers and allow policies.";

/** No answer yet: an instance that tracks the default repository's main, with the user at this computer. */
const NOTHING: Answers = {
  host: "erga.example.com",
  repo: DEFAULT_REPO,
  branch: "main",
  where: "",
  account: "",
  signIn: "",
  team: "",
  aud: "",
  issuer: "",
  client: "",
  logoutParam: "",
  signInDays: "",
  agents: "",
  oauthRedirects: [],
  trustedRedirects: [],
  embeddedAgent: "",
  agentServiceKind: "",
  agentServiceUrl: "",
  agentServiceName: "",
  agentServiceLogo: "",
  pages: "",
  allowSameSitePages: false,
  deploys: "",
  auto: "",
  remote: false,
  keep: [],
  given: [],
};

export const NEW_SITUATIONS: Situation[] = [
  // ---------------------------------------------------------------- the options
  {
    name: "no option: nothing is answered yet, and the instance tracks the default repository's main",
    args: [],
    says: {
      problems: [],
      missing: ["--host cloudflare: where Erga runs (AWS uses Terraform: deploy/hosts/aws/terraform/)."],
      answers: NOTHING,
      state: { at: "login" },
    },
  },
  {
    name: "each option gives its answer, as the user typed it (Cloudflare Access)",
    args: [
      ...["--host", "Cloudflare", "--sign-in", "SSO", "--team", "Acme.cloudflareaccess.com", "--aud", AUD.toUpperCase()],
      ...["--sign-in-days", "7", "--account", ORG.toUpperCase(), "--repo", "https://example.com/team/erga.git", "--branch", "release/v1.0"],
      ...["--agents", "Bridge", "--embedded-agent", "Service", "--agent-service-kind", "Quartermaster"],
      ...["--agent-service-url", "https://agents.example.com/", "--agent-service-name", " Helper ", "--agent-service-logo"],
      ...["https://example.com/logo.png", "--pages", "Example-Pages.com", "--deploys", "Cloud", "--auto-deploy", "Commits"],
      ...["--keep", "Ada=Ada@Example.com", "--keep", "bo=bo@example.com", "--oauth-redirect", "https://app.example.net/cb"],
      ...["--oauth-redirect", "https://app.example.net/cb", "--trusted-redirect", "https://app.example.net/cb", "--dry-run"],
    ],
    says: {
      problems: [],
      missing: [],
      answers: {
        ...NOTHING,
        repo: "example.com/team/erga",
        branch: "release/v1.0",
        where: "cloudflare",
        account: ORG,
        signIn: "sso",
        team: "acme",
        aud: AUD,
        signInDays: "7",
        agents: "bridge",
        oauthRedirects: ["https://app.example.net/cb"],
        trustedRedirects: ["https://app.example.net/cb"],
        embeddedAgent: "service",
        agentServiceKind: "quartermaster",
        agentServiceUrl: "https://agents.example.com",
        agentServiceName: "Helper",
        agentServiceLogo: "https://example.com/logo.png",
        pages: "example-pages.com",
        deploys: "cloud",
        auto: "commits",
        keep: [
          { login: "ada", email: "ada@example.com" },
          { login: "bo", email: "bo@example.com" },
        ],
        given: [
          "where",
          "signIn",
          "team",
          "aud",
          "signInDays",
          "account",
          "repo",
          "branch",
          "agents",
          "embeddedAgent",
          "agentServiceKind",
          "agentServiceUrl",
          "agentServiceName",
          "agentServiceLogo",
          "pages",
          "deploys",
          "auto",
        ],
      },
    },
  },
  {
    name: "each option gives its answer, as the user typed it (an issuer)",
    args: [
      ...["--host", "cloudflare", "--sign-in", "sso", "--issuer", "https://idp.example.com/pool/", "--client", "erga.client_1~a"],
      ...["--logout-param", "logout_uri", "--account", "Example Org", "--agents", "off", "--embedded-agent", "builtin"],
      ...["--pages", PAGES, "--deploys", "local"],
    ],
    says: {
      problems: [],
      missing: [],
      answers: {
        ...NOTHING,
        where: "cloudflare",
        account: "Example Org",
        signIn: "sso",
        issuer: "https://idp.example.com/pool",
        client: "erga.client_1~a",
        logoutParam: "logout_uri",
        agents: "off",
        embeddedAgent: "builtin",
        pages: "example-pages.com",
        deploys: "local",
        given: ["where", "signIn", "issuer", "client", "logoutParam", "account", "agents", "embeddedAgent", "pages", "deploys"],
      },
    },
  },
  {
    name: "a value that is no answer says why, and the answer stays open",
    args: [
      ...["--host", "azure", "--sign-in", "github", "--repo", "-x", "--branch", "a..b", "--account", "", "--team", "-acme"],
      ...["--aud", "short", "--issuer", "http://idp.example.com", "--client", "erga client", "--logout-param", "client_id"],
      ...["--sign-in-days", "31", "--agents", "on", "--embedded-agent", "remote", "--agent-service-kind", "agui"],
      ...["--agent-service-url", "", "--agent-service-name", "", "--agent-service-logo", "", "--pages", "shared"],
      ...["--deploys", "manual", "--auto-deploy", "all", "--keep", "ada", "--oauth-redirect", "http://app.example.net/cb"],
      ...["--trusted-redirect", "https://app.example.net/cb#token"],
    ],
    says: {
      problems: [
        "--host: where is cloudflare (AWS uses Terraform: deploy/hosts/aws/terraform/).",
        "--sign-in: --sign-in takes sso only. Without it, you set up GitHub or Google sign-in on the server's setup page.",
        `--repo: "-x" isn't a repository like ${DEFAULT_REPO}.`,
        "--branch: \"a..b\" isn't a branch's name.",
        "--account: account is the Cloudflare account's name or id.",
        "--team: \"-acme\" isn't a Zero Trust team's name: the part before .cloudflareaccess.com.",
        "--aud: The Audience tag is 64 letters and digits.",
        "--issuer: \"http://idp.example.com\" isn't an issuer's URL (https://...).",
        '--client: "erga client" isn\'t a client ID.',
        '--logout-param: "client_id" isn\'t a sign-out query parameter name (e.g. logout_uri).',
        '--sign-in-days: "31" isn\'t a whole number of days from 1 to 30.',
        "--agents: agents is off, bridge, or oauth.",
        "--embedded-agent: embedded-agent is builtin or service.",
        "--agent-service-kind: agent-service-kind is quartermaster.",
        "--agent-service-url: agent-service-url must be an origin like https://agents.example.com.",
        "--agent-service-name: agent-service-name must be a non-empty display name.",
        "--agent-service-logo: agent-service-logo must be an https:// image URL or data:image/... URL.",
        "--pages: pages must be a separate domain (like example-pages.com).",
        "--deploys: deploys is cloud or local.",
        "--auto-deploy: auto-deploy is off, releases or commits.",
        "--keep: \"ada\" isn't <username>=<address>: an account's username on the server, and its person's email address at the organization's sign-in.",
        '--oauth-redirect: "http://app.example.net/cb" isn\'t a valid OAuth redirect URI (use https:// or http://localhost, with no # fragment).',
        '--trusted-redirect: "https://app.example.net/cb#token" isn\'t a valid OAuth redirect URI (use https:// or http://localhost, with no # fragment).',
      ],
      answers: {
        ...NOTHING,
        given: [
          "where",
          "signIn",
          "repo",
          "branch",
          "account",
          "team",
          "aud",
          "issuer",
          "client",
          "logoutParam",
          "signInDays",
          "agents",
          "embeddedAgent",
          "agentServiceKind",
          "agentServiceUrl",
          "agentServiceName",
          "agentServiceLogo",
          "pages",
          "deploys",
          "auto",
        ],
      },
    },
  },
  {
    name: "AWS is no answer of setup: it says where an AWS instance comes from",
    args: ["--host", "AWS", "--agent-service-url", "ftp://agents.example.com", "--agent-service-name", "x".repeat(61)],
    says: {
      problems: [
        "--host: AWS instances are provisioned with Terraform (deploy/hosts/aws/terraform/) and registered with bun erga register <host> --host aws --terraform <file> --bootstrap.",
        "--agent-service-url: must start with https:// (or http://localhost / http://127.0.0.1)",
        "--agent-service-name: must be at most 60 characters",
      ],
    },
  },
  {
    name: "Cloudflare alone still needs the pages' domain and who deploys",
    args: ["--host", "cloudflare"],
    says: {
      missing: [
        "--pages <domain>: a separate domain of the Cloudflare account, for the documents' pages.",
        "--deploys cloud or --deploys local: who deploys each new release: a deployer in your account, or you with bun erga deploy.",
      ],
    },
  },
  {
    name: "single sign-on alone needs Cloudflare Access or an issuer",
    args: [...NEW, "--sign-in", "sso"],
    says: {
      missing: [
        "--team <name> (and optionally --aud <tag>): Cloudflare Access in front of Erga; or --issuer <URL> and --client <ID>: the organization's own sign-in (OpenID Connect).",
        ACCESS_STEPS,
      ],
    },
  },
  {
    name: "an Audience tag alone needs the team",
    args: [...NEW, "--sign-in", "sso", "--aud", AUD],
    says: {
      missing: ["--team <name>: the Cloudflare Zero Trust team, the part before .cloudflareaccess.com.", ACCESS_STEPS],
    },
  },
  {
    name: "Cloudflare Access and an issuer: not both",
    args: [...NEW, ...ACCESS, "--issuer", ISSUER, "--client", "erga-client"],
    says: { missing: ["--team and --aud (Cloudflare Access), or --issuer and --client (the organization's own sign-in): not both."] },
  },
  {
    name: "an issuer needs Erga's client there",
    args: [...NEW, "--sign-in", "sso", "--issuer", ISSUER],
    says: { missing: ["--client <ID>: Erga's client ID at the organization's sign-in."] },
  },
  {
    name: "a client needs its issuer",
    args: [...NEW, "--sign-in", "sso", "--client", "erga-client"],
    says: { missing: ["--issuer <URL>: the issuer URL of the organization's sign-in (OpenID Connect)."] },
  },
  {
    name: "one option of single sign-on without --sign-in sso does nothing: the command says to leave it out",
    args: [...NEW, "--team", "acme"],
    says: { missing: ["--team goes with --sign-in sso only: leave it out."] },
  },
  {
    name: "each option of single sign-on without --sign-in sso does nothing",
    args: [...NEW, "--logout-param", "logout_uri", "--client", "erga-client", "--issuer", ISSUER, "--aud", AUD, "--team", "acme"],
    says: { missing: ["--team, --aud, --issuer, --client, --logout-param go with --sign-in sso only: leave them out."] },
  },
  {
    name: "--logout-param is the issuer's, not Cloudflare Access's",
    args: [...NEW, ...ACCESS, "--logout-param", "logout_uri"],
    says: { missing: ["--logout-param goes with an OIDC issuer (--issuer, --client), not Cloudflare Access: leave it out."] },
  },
  {
    name: "--sign-in-days is Cloudflare Access's, not an issuer's",
    args: [...NEW, ...OIDC, "--sign-in-days", "7"],
    says: {
      missing: [
        "--sign-in-days is only where Cloudflare Access holds the session (--sign-in sso --team): leave it out. Elsewhere an admin sets how long a sign-in lasts on the server's Sign-in page.",
      ],
    },
  },
  {
    name: "an agent service needs its address",
    args: [...NEW, "--embedded-agent", "service"],
    says: {
      missing: ["--agent-service-url <origin>: base address of the external agent service (required with --embedded-agent service)."],
    },
  },
  {
    name: "one option of the agent service without --embedded-agent service does nothing",
    args: [...NEW, "--agent-service-name", "Helper"],
    says: { missing: ["--agent-service-name goes with --embedded-agent service only: leave it out."] },
  },
  {
    name: "each option of the agent service with the built-in agent does nothing",
    args: [
      ...[...NEW, "--embedded-agent", "builtin", "--agent-service-logo", "https://example.com/logo.png", "--agent-service-name", "Helper"],
      ...["--agent-service-url", "https://agents.example.com", "--agent-service-kind", "quartermaster"],
    ],
    says: {
      missing: [
        "--agent-service-kind, --agent-service-url, --agent-service-name, --agent-service-logo go with --embedded-agent service only: leave them out.",
      ],
    },
  },
  {
    name: "--auto-deploy is the deployer's: with --deploys local it does nothing",
    args: [...NEW, "--auto-deploy", "releases"],
    says: {
      missing: [
        "--auto-deploy goes with --deploys cloud only: leave it out. (bun erga track <host> --auto-deploy sets the mode of an instance that deploys from a machine.)",
      ],
    },
  },
  {
    name: "a trusted redirect must be an allowed one too",
    args: [...NEW, "--trusted-redirect", "https://app.example.net/cb", "--trusted-redirect", "https://claude.ai/api/mcp/auth_callback"],
    says: {
      missing: [
        "--trusted-redirect https://app.example.net/cb must also be an allowed redirect URI: pass --oauth-redirect https://app.example.net/cb too.",
      ],
    },
  },
  {
    name: "a trusted redirect that an agent's app may have anyway, or the server's own, needs no --oauth-redirect",
    args: [
      ...[...NEW, "--trusted-redirect", "http://localhost:8080/cb", "--trusted-redirect", `https://${HOST}/oauth/device/done`],
      ...["--trusted-redirect", "https://app.example.net/cb", "--oauth-redirect", "https://app.example.net/cb"],
    ],
    says: { missing: [] },
  },
  {
    name: "with --agents off no agent's app has a redirect, and with bridge no hosted app has one",
    args: [...NEW, "--agents", "off", "--trusted-redirect", "http://localhost:8080/cb"],
    says: {
      missing: [
        "--trusted-redirect http://localhost:8080/cb must also be an allowed redirect URI: pass --oauth-redirect http://localhost:8080/cb too.",
      ],
    },
  },
  {
    name: "with --agents bridge a hosted app's redirect is not allowed by itself",
    args: [...NEW, "--agents", "bridge", "--trusted-redirect", "https://claude.ai/api/mcp/auth_callback"],
    says: {
      missing: [
        "--trusted-redirect https://claude.ai/api/mcp/auth_callback must also be an allowed redirect URI: pass --oauth-redirect https://claude.ai/api/mcp/auth_callback too.",
      ],
    },
  },
  // ---------------------------------------------------------------- a new instance, look by look
  {
    name: "before the first look the command signs in to Cloudflare",
    args: NEW,
    says: { missing: [], state: { at: "login" }, checks: [], plan: unsigned("in your browser") },
  },
  {
    name: "a login that failed says why",
    args: NEW,
    seen: { login: { ok: false, why: "The Cloudflare login expired." } },
    says: { state: { at: "login", why: "The Cloudflare login expired." } },
  },
  {
    name: "signed in: the one account that holds the domain is the answer, and the plan is a new instance's",
    args: [...NEW, "--repo", REPO],
    seen: CF,
    says: {
      answers: { account: ORG },
      state: { at: "build" },
      checks: ["Signed in to Cloudflare", "The account Example Org holds example.com", "erga.example.com is free"],
      plan: [
        ...MAKES,
        "• no sign-in yet: when the server runs, its setup page opens in your browser. You set up GitHub or Google sign-in there, and you sign in: you become the admin",
        "• it tracks main of github.com/example/erga: a deploy gives it that branch's newest commit",
        "• no deployer: no credential stays in the cloud, and you deploy each new release with bun erga deploy erga.example.com",
        COSTS,
      ],
    },
  },
  {
    name: "an account by its name is that account",
    args: [...NEW, "--account", "example org"],
    seen: { ...CF, choices: [...CF.choices!, { id: LAB, name: "Example Lab" }] },
    says: {
      answers: { account: ORG },
      state: { at: "build" },
      checks: ["Signed in to Cloudflare", "The account Example Org holds example.com", "erga.example.com is free"],
    },
  },
  {
    name: "the server runs with no admin: the setup page is next, and the address is not free any more",
    args: NEW,
    seen: RUNS,
    says: { state: { at: "page" }, checks: ["Signed in to Cloudflare", "The account Example Org holds example.com"] },
  },
  {
    name: "a server that is not healthy, or runs no release, is built again",
    args: NEW,
    seen: { ...RUNS, live: { version: "abc123", healthy: false, signIn: "ok" } },
    says: { state: { at: "build" } },
  },
  {
    name: "a server with other sign-in settings than the answers' is built again",
    args: NEW,
    seen: { ...RUNS, live: { version: "abc123", healthy: true, signIn: { bad: "SSO" } } },
    says: { state: { at: "build" } },
  },
  {
    name: "a server with no release yet is built, and its address is free",
    args: NEW,
    seen: { ...RUNS, live: { version: null, healthy: true, signIn: "ok" } },
    says: {
      state: { at: "build" },
      checks: ["Signed in to Cloudflare", "The account Example Org holds example.com", "erga.example.com is free"],
    },
  },
  {
    name: "an Erga runs at the address and this clone has no entry: the command takes it over",
    args: NEW,
    seen: { ...RUNS, adopt: "erga-example-com" },
    says: { state: { at: "adopt", worker: "erga-example-com" } },
  },
  // ---------------------------------------------------------------- --remote
  {
    name: "--remote, no terminal: the login is the user's step, in their terminal",
    args: NEW,
    remote: true,
    says: { state: { at: "terminal" } },
  },
  {
    name: "--remote, no terminal, not signed in: a dry run says no check and no account, and the sign-in first, in the user's own terminal",
    args: [...NEW, "--dry-run"],
    remote: true,
    says: { state: { at: "terminal" }, checks: [], plan: unsigned("from a link on your terminal", OWN) },
  },
  {
    name: "the same with --account: nothing is checked yet, and the plan names no account",
    args: [...NEW, "--account", "Example Org", "--dry-run"],
    remote: true,
    seen: { login: { ok: false, why: "Not logged in to Cloudflare: run `bunx cf auth login`." } },
    says: { state: { at: "terminal" }, checks: [], plan: unsigned("from a link on your terminal", OWN) },
  },
  {
    name: "--remote, signed in: the dry run says its checks, and the whole plan with the account",
    args: [...NEW, "--account", "Example Org", "--dry-run"],
    remote: true,
    seen: CF,
    says: {
      state: { at: "build" },
      checks: ["Signed in to Cloudflare", "The account Example Org holds example.com", "erga.example.com is free"],
      plan: [MAKES[0], ...lines("from a link on your terminal")],
    },
  },
  {
    name: "--remote with a terminal: the login runs there",
    args: NEW,
    remote: true,
    seen: { terminal: true },
    says: { state: { at: "login" }, plan: unsigned("from a link on your terminal") },
  },
  {
    name: "--remote, no terminal: the build is the command's own step",
    args: NEW,
    remote: true,
    seen: CF,
    says: { state: { at: "build" } },
  },
  {
    name: "--remote, no terminal: the setup page is the user's step",
    args: NEW,
    remote: true,
    seen: RUNS,
    says: { state: { at: "terminal" } },
  },
  {
    name: "--remote: the plan sends the user to their terminal",
    args: [...CLOUD, ...OIDC, "--repo", REPO, "--branch", "staging"],
    remote: true,
    seen: { ...CF, terminal: true, oidc: { authorize: `${ISSUER}/authorize`, token: `${ISSUER}/token` } },
    says: {
      state: { at: "app", kind: "oidc" },
      plan: [
        ...MAKES,
        "• your organization's sign-in, at https://idp.example.com (you type its client secret in your terminal): Erga's gate, inside its Worker, lets in only who signs in there. Nothing else is in front of the Worker. When the server runs, its setup page opens from a link on your terminal: you sign in with your organization's sign-in, and you become the admin",
        "• it tracks staging of github.com/example/erga: a deploy gives it that branch's newest commit",
        `• a deployer (the Worker erga-example-com-deployer) in your account: it deploys each new release by itself. ${TOKEN} setup page`,
        COSTS,
      ],
    },
  },
  // ---------------------------------------------------------------- single sign-on on a new instance
  {
    name: "an issuer: the client's secret is the user's step before the build, and the plan says where they type it",
    args: [...NEW, ...OIDC, "--repo", REPO],
    seen: { ...CF, oidc: { authorize: `${ISSUER}/authorize`, token: `${ISSUER}/token` } },
    says: {
      state: { at: "app", kind: "oidc" },
      plan: [
        ...MAKES,
        "• your organization's sign-in, at https://idp.example.com (you type its client secret on a page that opens): Erga's gate, inside its Worker, lets in only who signs in there. Nothing else is in front of the Worker. When the server runs, its setup page opens in your browser: you sign in with your organization's sign-in, and you become the admin",
        "• it tracks main of github.com/example/erga: a deploy gives it that branch's newest commit",
        "• no deployer: no credential stays in the cloud, and you deploy each new release with bun erga deploy erga.example.com",
        COSTS,
      ],
    },
  },
  {
    name: "an issuer, --remote and no terminal: the client's secret is the user's step, in their terminal",
    args: [...NEW, ...OIDC],
    remote: true,
    seen: { ...CF, oidc: { authorize: `${ISSUER}/authorize`, token: `${ISSUER}/token` } },
    says: { state: { at: "terminal" } },
  },
  {
    name: "an issuer, its secret kept: the build",
    args: [...NEW, ...OIDC],
    seen: { ...CF, app: true, oidc: { authorize: `${ISSUER}/authorize`, token: `${ISSUER}/token` } },
    says: { state: { at: "build" } },
  },
  {
    name: "an issuer that publishes no endpoints: the command stops and asks for another",
    args: [...NEW, ...OIDC],
    seen: { ...CF, app: true, oidc: { why: `${ISSUER} publishes no OpenID configuration.` } },
    says: { state: { at: "stop", why: "https://idp.example.com publishes no OpenID configuration. Give another --issuer." } },
  },
  {
    name: "Cloudflare Access with no Audience tag: the application that Access has for the address gives it",
    args: [...NEW, "--sign-in", "sso", "--team", "acme"],
    seen: { ...CF, accessAud: AUD_NEW },
    says: { answers: { aud: AUD_NEW }, state: { at: "build" } },
  },
  {
    name: "Cloudflare Access with its Audience tag: an application that Access has does not change it",
    args: [...NEW, ...ACCESS],
    seen: { ...CF, accessAud: AUD_NEW },
    says: { answers: { aud: AUD }, state: { at: "build" } },
  },
  {
    name: "the plan of Cloudflare Access for a day, with a deployer that waits for an admin, and no agents",
    args: [...CLOUD, ...ACCESS, "--sign-in-days", "1", "--auto-deploy", "off", "--agents", "off", "--repo", REPO],
    seen: CF,
    says: {
      plan: [
        ...MAKES,
        "• your organization's sign-in, with Cloudflare Access in front of erga.example.com (the team acme; a sign-in lasts 1 day): Erga takes only a request with Access's proof for your application. Setup enables Managed OAuth on erga.example.com and configures the Bypass application for /api/health automatically while keeping your identity providers and allow policies. When the server runs, its setup page opens in your browser: you sign in with your organization's sign-in, and you become the admin",
        "• external agents: off",
        "• it tracks main of github.com/example/erga: a deploy gives it that branch's newest commit",
        `• a deployer (the Worker erga-example-com-deployer) in your account: it deploys only when an admin asks, on the server's Deploy page (auto-deploy is off, as you chose). ${TOKEN} setup page`,
        COSTS,
      ],
      deploys: `• a deployer (the Worker erga-example-com-deployer) in your account: it deploys only when an admin asks, on the server's Deploy page (auto-deploy is off, as you chose). ${TOKEN} Deploy page (/admin/deploy)`,
    },
  },
  {
    name: "the plan of Cloudflare Access for a week, with a deployer of each commit",
    args: [...CLOUD, ...ACCESS, "--sign-in-days", "7", "--auto-deploy", "commits", "--agents", "bridge", "--repo", REPO],
    seen: CF,
    says: {
      plan: [
        ...MAKES,
        "• your organization's sign-in, with Cloudflare Access in front of erga.example.com (the team acme; a sign-in lasts 7 days): Erga takes only a request with Access's proof for your application. Setup enables Managed OAuth on erga.example.com and configures the Bypass application for /api/health automatically while keeping your identity providers and allow policies. When the server runs, its setup page opens in your browser: you sign in with your organization's sign-in, and you become the admin",
        "• external agents: bridge",
        "• it tracks main of github.com/example/erga: a deploy gives it that branch's newest commit",
        `• a deployer (the Worker erga-example-com-deployer) in your account: it deploys each new commit by itself. ${TOKEN} setup page`,
        COSTS,
      ],
      deploys: `• a deployer (the Worker erga-example-com-deployer) in your account: it deploys each new commit by itself. ${TOKEN} Deploy page (/admin/deploy)`,
    },
  },
  {
    name: "the plan of a deployer of each release, as the user chose, and of one with no choice",
    args: [...CLOUD, ...ACCESS, "--auto-deploy", "releases", "--repo", REPO],
    seen: CF,
    says: {
      plan: [
        ...MAKES,
        "• your organization's sign-in, with Cloudflare Access in front of erga.example.com (the team acme): Erga takes only a request with Access's proof for your application. Setup enables Managed OAuth on erga.example.com and configures the Bypass application for /api/health automatically while keeping your identity providers and allow policies. When the server runs, its setup page opens in your browser: you sign in with your organization's sign-in, and you become the admin",
        "• it tracks main of github.com/example/erga: a deploy gives it that branch's newest commit",
        `• a deployer (the Worker erga-example-com-deployer) in your account: it deploys each new release by itself. ${TOKEN} setup page`,
        COSTS,
      ],
      deploys: `• a deployer (the Worker erga-example-com-deployer) in your account: it deploys each new release by itself. ${TOKEN} Deploy page (/admin/deploy)`,
    },
  },
  // ---------------------------------------------------------------- the stops of a new instance
  {
    name: "two accounts hold the domain: the command stops and names them",
    args: NEW,
    seen: { ...CF, choices: [...CF.choices!, { id: LAB, name: "Example Lab" }] },
    says: {
      state: {
        at: "stop",
        why: "example.com is on 2 of your Cloudflare accounts: Example Org, Example Lab. Add --account with one of them.",
      },
    },
  },
  {
    name: "the account of --account does not hold the domain",
    args: [...NEW, "--account", LAB],
    seen: CF,
    says: { state: { at: "stop", why: `example.com is on the Cloudflare account Example Org, not on ${LAB}.` } },
  },
  {
    name: "no account holds the domain",
    args: NEW,
    seen: { ...CF, choices: [], zones: [], account: "" },
    says: {
      state: {
        at: "stop",
        why: "None of your Cloudflare accounts has example.com. Add example.com to Cloudflare, or choose another address.",
      },
    },
  },
  {
    name: "the account has other domains than the address's",
    args: NEW,
    seen: { ...CF, zones: [PAGES, "example.net"] },
    says: {
      state: {
        at: "stop",
        why: "erga.example.com isn't on a domain of this Cloudflare account (example-pages.com, example.net). Add example.com there, or choose another address.",
      },
    },
  },
  {
    name: "the account has no domain",
    args: NEW,
    seen: { ...CF, zones: [] },
    says: {
      state: {
        at: "stop",
        why: "erga.example.com isn't on a domain of this Cloudflare account (it has none). Add example.com there, or choose another address.",
      },
    },
  },
  {
    name: "the address is in use",
    args: NEW,
    seen: { ...CF, taken: "a DNS record (A) that Erga did not make" },
    says: {
      state: {
        at: "stop",
        why: "erga.example.com is in use: a DNS record (A) that Erga did not make. Free it, or choose another address.",
      },
    },
  },
  {
    name: "the pages' domain is not the account's",
    args: ["--host", "cloudflare", "--pages", "other-pages.com", "--deploys", "local"],
    seen: CF,
    says: {
      state: {
        at: "stop",
        why: "other-pages.com isn't a domain of this Cloudflare account: the pages need a whole domain of their own. Give another --pages.",
      },
    },
  },
  {
    name: "the pages' domain is the app's own site",
    args: ["--host", "cloudflare", "--pages", "example.com", "--deploys", "local"],
    seen: CF,
    says: {
      state: {
        at: "stop",
        why: "The documents' pages need a separate registrable domain from the app: a page's script must not share the app's site. Give another --pages.",
      },
    },
  },
  {
    name: "--keep on an instance with no admin: it has no account to keep",
    args: [...NEW, "--keep", "ada=ada@example.com"],
    seen: RUNS,
    says: {
      state: { at: "stop", why: "erga.example.com has no admin yet, so it has no account that keeps its person: leave --keep out." },
    },
  },
  // ---------------------------------------------------------------- a run again, before the admin
  {
    name: "a run again with the same answers changes nothing: the setup page",
    args: [...NEW, "--repo", REPO, "--branch", "main"],
    seen: { ...RUNS, ...entry({ GITHUB_CLIENT_ID: "gh-app-1" }), github: "gh-app-1" },
    says: { state: { at: "page" } },
  },
  {
    name: "a run again with other answers writes each setting that differs, and deploys again",
    args: [...NEW, "--agents", "off", "--oauth-redirect", "https://app.example.net/cb", "--trusted-redirect", "https://app.example.net/cb"],
    seen: { ...RUNS, ...entry(), github: "gh-app-1" },
    says: { state: { at: "update", vars: ["GITHUB_CLIENT_ID", "EXTERNAL_AGENTS", "OAUTH_REDIRECTS", "OAUTH_TRUSTED_REDIRECTS"] } },
  },
  {
    name: "a run again with single sign-on changes the sign-in and the settings' defaults",
    args: [...NEW, ...ACCESS],
    seen: { ...RUNS, ...entry() },
    says: { state: { at: "update", vars: ["SSO", "SERVER_DEFAULTS"] } },
  },
  {
    name: "a run again with an issuer whose endpoints the entry has changes nothing",
    args: [...NEW, ...OIDC],
    seen: {
      ...RUNS,
      ...entry({
        SSO: `{"oidc":{"issuer":"${ISSUER}","authorize":"${ISSUER}/authorize","token":"${ISSUER}/token","client":"erga-client"}}`,
        SERVER_DEFAULTS: SSO_DEFAULTS,
      }),
      app: true,
      oidc: { authorize: `${ISSUER}/authorize`, token: `${ISSUER}/token` },
    },
    says: { state: { at: "page" } },
  },
  {
    name: "a run again with another branch tracks it",
    args: [...NEW, "--branch", "staging"],
    seen: { ...RUNS, ...entry() },
    says: { state: { at: "update", vars: [], tracks: true } },
  },
  {
    name: "a run again with another repository tracks it",
    args: [...NEW, "--repo", "github.com/example/fork"],
    seen: { ...RUNS, ...entry() },
    says: { state: { at: "update", vars: [], tracks: true } },
  },
  {
    name: "a run again with another pages' domain stops: a running instance's pages stay",
    args: ["--host", "cloudflare", "--pages", "example.net", "--deploys", "local"],
    seen: { ...RUNS, ...entry(), zones: ["example.com", PAGES, "example.net"] },
    says: {
      state: {
        at: "stop",
        why: "The documents' pages of erga.example.com are on example-pages.com. Setup does not move a running instance to another pages domain: give --pages example-pages.com, as it is.",
      },
    },
  },
  {
    name: "the release runs with other pages than the entry's: the build again",
    args: NEW,
    seen: { ...RUNS, ...entry(), live: { version: "abc123", healthy: true, signIn: "ok", sso: "", pages: "example.net" } },
    says: { state: { at: "build" } },
  },
  {
    name: "the pages' domain lacks its DNS record: the command makes it",
    args: NEW,
    seen: { ...RUNS, ...entry(), pagesAddress: { record: false, route: true, taken: null } },
    says: { state: { at: "pages" } },
  },
  {
    name: "the plan for a pages' domain that lacks its route, on a server with no admin yet, names no admin",
    args: NEW,
    seen: { ...RUNS, ...entry(), pagesAddress: { record: true, route: false, taken: null } },
    says: {
      state: { at: "pages" },
      move: [
        "erga.example.com runs, with no admin yet:",
        "• the documents' pages are on example-pages.com, and that domain has no route *.example-pages.com/* to the Worker erga-example-com: no page answers there. I make what it lacks",
      ],
    },
  },
  {
    name: "the pages' route goes to another Worker: the user removes it",
    args: NEW,
    seen: { ...RUNS, ...entry(), pagesAddress: { record: true, route: false, taken: "other-worker" } },
    says: {
      state: {
        at: "stop",
        why: "*.example-pages.com/* sends requests to another Worker (other-worker), so the documents' pages do not answer on example-pages.com. Remove that route on Cloudflare, then run this again.",
      },
    },
  },
  {
    name: "--deploys cloud on a server with no deployer: the command installs it, before the setup page",
    args: CLOUD,
    seen: { ...RUNS, ...entry(), pagesAddress: { record: true, route: true, taken: null } },
    says: {
      state: { at: "deployer", do: "install" },
      deploys: `• a deployer (the Worker erga-example-com-deployer) in your account: it deploys by itself what the server's auto-deploy mode says. I do not change that mode (a server with no mode yet gets releases: each new release); --auto-deploy off|releases|commits sets another. ${TOKEN} Deploy page (/admin/deploy)`,
      auto: [
        "deploys only when an admin asks, on the server's Deploy page (auto-deploy is off)",
        "deploys each new tagged release (vX.Y.Z) of the repository by itself",
        "deploys each new commit of main by itself",
      ],
    },
  },
  {
    name: "--deploys cloud with a deployer that the Worker does not bind: the command installs it whole",
    args: CLOUD,
    seen: { ...RUNS, ...entry(), deployer: true },
    says: { state: { at: "deployer", do: "install" } },
  },
  {
    name: "--deploys cloud with the deployer whole: the setup page",
    args: CLOUD,
    seen: { ...RUNS, ...entry(), deployer: true, bound: true },
    says: { state: { at: "page" } },
  },
  {
    name: "--deploys local on a server whose Worker binds a deployer: the command removes it",
    args: NEW,
    seen: { ...RUNS, ...entry(), bound: true },
    says: { state: { at: "deployer", do: "remove" } },
  },
];
