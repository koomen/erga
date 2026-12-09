// A new Erga instance (`bun erga setup <host> --host ... --deploys ...`): the user's answers, which the agent asked
// first and gives as the command's options, and what follows from them alone: the instance's names, its entry in
// .erga/config.json, its plain settings, its database's first rows. Pure: no network, no files. The flow (what the
// command does next) is deploy/own/flow.ts. How people sign in is no answer: the user sets it up on the new server's
// setup page (server/identity/setup.ts). Single sign-on alone is the deploy's (--sign-in sso): the gate (gate/).

import { type CloudflareEntry, DEFAULT_BRANCH, DEFAULT_REPO, repoName } from "../cli/config";
import { type Target, targetFacts } from "../hosts/cloudflare/pipeline";
import { ALB_EMAIL_CLAIM, ALB_EMAIL_PREFIX, ALB_SIGN_IN_DAYS_MAX, type AlbEmailClaim } from "../../gate/alb.ts";
import { type AgentMode, CALLBACK, SIGN_IN_DAYS_MAX } from "../../gate/core.ts";
import { LOGOUT_PARAM } from "../../gate/sso.ts";
import {
  AGENT_SERVICE_KINDS,
  EMBEDDED_AGENT_MODES,
  validAgentServiceLogo,
  validAgentServiceName,
  validAgentServiceUrl,
  type AgentServiceKind,
  type EmbeddedAgentMode,
} from "../../shared/agent-service.ts";
import { validRedirectUri } from "../../shared/oauth-redirects.ts";

export type Where = "cloudflare" | "aws";
/** What stands in front of AWS SSO: Erga's CloudFront gate (default) or an AWS Application Load Balancer. */
export type Front = "cloudfront" | "alb";
/** Who deploys each new release: a deployer in the user's own account, or the user from a machine. */
export type Deploys = "cloud" | "local";

/** The user's answers. "" is "not answered yet". No secret is ever in here. */
export interface Answers {
  /** The instance's address: a hostname on a domain of the user's account ("erga.example.com"). The command's. */
  host: string;
  /** --repo, --branch: the repository and the branch that the instance tracks: each deploy gives it that branch's head. */
  repo: string;
  branch: string;
  where: Where | "";
  /** Cloudflare: the account that holds the host's domain: its id, or its name (found; asked only when two accounts hold it). */
  account: string;
  /** AWS: the AWS CLI's profile (asked only with more than one), its region, custom stack name, front door, and egress. */
  profile: string;
  region: string;
  stack: string;
  front: Front | "";
  egress: string;
  /** AWS SSO: optional private AWS PrivateLink agent listener host (--private-mcp) and allowed consumer AWS account IDs (--private-principal). */
  privateMcp: string;
  privatePrincipals: string[];
  /** --sign-in sso: the organization's single sign-on, at the gate. "": the OAuth providers that the user sets up on the setup page. */
  signIn: "sso" | "";
  /** sso on Cloudflare, with Cloudflare Access in front: the Zero Trust team's name, and the Access application's audience tag. */
  team: string;
  aud: string;
  /** sso with an OIDC issuer (AWS; on Cloudflare, in place of Access): the organization's issuer's URL, and Erga's client ID there. */
  issuer: string;
  client: string;
  /** --logout-param <name>: query parameter for the return address on the issuer's end_session_endpoint ("": post_logout_redirect_uri). */
  logoutParam: string;
  /** --email-claim <claim>:<prefix> (with --front alb): signed claim and required prefix holding the email address. */
  emailClaim: string;
  /**
   * --recheck-hours <hours> (with Cloudflare Access): how long Access's session for the application lasts, which is
   * the re-check of a sign-in there ("": the application's own, a day for a new one). The server shows it, locked.
   */
  recheckHours: string;
  /** sso on AWS: how many days a sign-in at the gate lasts ("": the gate's 30). Elsewhere, an admin sets it on /admin/settings. */
  signInDays: string;
  /** --agents: external agents switch ("off", "bridge", or "oauth"; "": default for the cloud/sign-in). */
  agents: AgentMode | "";
  /** --oauth-redirect <uri> (repeatable): extra allowed OAuth redirect URIs for external agent services. */
  oauthRedirects: string[];
  /** --trusted-redirect <uri> (repeatable): deploy-trusted OAuth redirect URIs that authorize silently for documents scope only. */
  trustedRedirects: string[];
  /** --embedded-agent builtin|service: whether the sidebar pane runs Erga's built-in agent or an external agent service. */
  embeddedAgent: EmbeddedAgentMode | "";
  /** --agent-service-kind <kind>: protocol adapter when --embedded-agent service (default: quartermaster). */
  agentServiceKind: AgentServiceKind | "";
  /** --agent-service-url <origin>: base origin of the external agent service. */
  agentServiceUrl: string;
  /** --agent-service-name <name>: display name shown in the sidebar pane. */
  agentServiceName: string;
  /** --agent-service-logo <url>: custom logo URL (https:// or data:image/...) for the round agent button. */
  agentServiceLogo: string;
  /** Documents' pages: a separate registrable domain from the app. "": not answered yet. */
  pages: string;
  /**
   * --deploys: who deploys each new release. cloud: a deployer in the user's own account, by itself (it holds a token
   * for the instance's Worker and its own). local: the user, with `bun erga deploy`: no credential stays in the cloud.
   */
  deploys: Deploys | "";
  /**
   * --auto-deploy, with deploys cloud: what the deployer deploys by itself: off, releases (each tagged release) or
   * commits (each commit). "": an instance that runs keeps the mode that it has, and a new one gets releases.
   */
  auto: "off" | "releases" | "commits" | "";
  /** --remote (or $SSH_CONNECTION): the user is at another computer. Their steps go through their terminal, never a browser here. */
  remote: boolean;
  /**
   * --keep <username>=<address> (it can repeat), with single sign-on on an instance that has accounts already: the
   * person with that address at the organization's sign-in keeps that account, and its documents (flow.ts, keepsOf).
   */
  keep: Keep[];
  /**
   * The answers that the command line gave, by key. A new instance takes a left-out option as its default. An instance
   * with an admin is what it is: there a left-out option changes nothing, and only a given one does (flow.ts, filled).
   */
  given: TextAnswer[];
}

/** An account that keeps its person across the move to single sign-on: its username, and the person's address there. */
export interface Keep {
  login: string;
  email: string;
}

/** The answers that an option gives as text. */
export type TextAnswer = Exclude<keyof Answers, "remote" | "keep" | "privatePrincipals" | "oauthRedirects" | "trustedRedirects" | "given">;

export const noAnswers = (host: string): Answers => ({
  host,
  repo: DEFAULT_REPO,
  branch: DEFAULT_BRANCH,
  where: "",
  account: "",
  profile: "",
  region: "",
  stack: "",
  front: "",
  egress: "nat-instance",
  privateMcp: "",
  privatePrincipals: [],
  signIn: "",
  team: "",
  aud: "",
  issuer: "",
  client: "",
  logoutParam: "",
  emailClaim: "",
  recheckHours: "",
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
  deploys: "",
  auto: "",
  remote: false,
  keep: [],
  given: [],
});

export const sso = (a: Pick<Answers, "signIn">) => a.signIn == "sso";

/** AWS SSO behind an Application Load Balancer (`--front alb`). */
export const isAlb = (a: Pick<Answers, "where" | "signIn" | "front">) => a.where == "aws" && sso(a) && a.front == "alb";

/** Effective external-agents mode for these answers: explicit --agents, else "off" on AWS ALB, "bridge" on AWS CloudFront SSO, and "oauth" elsewhere. */
export const agentsOf = (a: Pick<Answers, "where" | "signIn" | "front" | "agents">): AgentMode =>
  a.agents || (isAlb(a) ? "off" : a.where == "aws" && sso(a) ? "bridge" : "oauth");

/** Single sign-on on Cloudflare with Cloudflare Access in front (--team, --aud); else an OIDC issuer signs people in (--issuer, --client). */
export const viaAccess = (a: Pick<Answers, "signIn" | "where" | "team" | "aud">) => sso(a) && a.where != "aws" && !!(a.team || a.aud);

/**
 * Where documents' pages run: always a separate registrable domain from the app ("" when not answered yet).
 * Neither a shared pages host nor a subdomain under the app's registrable domain is allowed.
 */
export const pagesOf = (a: Answers): string => a.pages;

const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Reads one answer as the user gave it: its value, or why it isn't one. */
export function parseAnswer(key: TextAnswer, raw: string): { value: string } | { problem: string } {
  const v = raw.trim();
  const low = v.toLowerCase();
  const is = (ok: boolean, value: string, problem: string) => (ok ? { value } : { problem });
  switch (key) {
    case "host":
      return is(HOST.test(low), low, `"${v}" isn't an address like erga.example.com.`);
    case "repo":
      return is(/^[^\s-]\S{2,300}$/.test(v), repoName(v), `"${v}" isn't a repository like ${DEFAULT_REPO}.`);
    case "branch":
      return is(/^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(v), v, `"${v}" isn't a branch's name.`);
    case "where":
      return is(low == "cloudflare" || low == "aws", low, "where is cloudflare or aws.");
    case "account":
      return is(v.length > 0 && v.length <= 200, /^[0-9a-f]{32}$/.test(low) ? low : v, "account is the Cloudflare account's name or id.");
    case "profile":
      return is(/^[\w.+@-]{1,64}$/.test(v), v, `"${v}" isn't an AWS CLI profile's name.`);
    case "region":
      return is(/^[a-z]{2}(-[a-z]+)+-\d$/.test(low), low, `"${v}" isn't an AWS region like us-east-1.`);
    case "stack":
      return is(
        /^[A-Za-z][A-Za-z0-9-]{0,53}$/.test(v),
        v,
        `"${v}" isn't a CloudFormation stack name (letters, digits, dashes, up to 54 chars).`
      );
    case "front":
      return is(low == "cloudfront" || low == "alb", low, "front is cloudfront or alb.");
    case "privateMcp":
      return is(HOST.test(low), low, `"${v}" isn't a hostname like mcp.erga.example.com.`);
    case "egress":
      return is(
        low == "nat-instance" || low == "nat-gateway" || /^vpc-[0-9a-f]+\/subnet-[0-9a-f]+$/.test(low),
        low,
        "egress is nat-instance, nat-gateway, or <vpc id>/<private subnet id>."
      );
    case "signIn":
      return is(low == "sso", low, "--sign-in takes sso only. Without it, you set up GitHub or Google sign-in on the server's setup page.");
    case "deploys":
      return is(low == "cloud" || low == "local", low, "deploys is cloud or local.");
    case "auto":
      return is(low == "off" || low == "releases" || low == "commits", low, "auto-deploy is off, releases or commits.");
    case "team": {
      const team = low.replace(/\.cloudflareaccess\.com$/, "");
      return is(
        /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(team),
        team,
        `"${v}" isn't a Zero Trust team's name: the part before .cloudflareaccess.com.`
      );
    }
    case "aud":
      return is(/^[0-9a-f]{32,128}$/.test(low), low, "The Audience tag is 64 letters and digits.");
    case "issuer":
      return is(
        /^https:\/\/[a-z0-9.-]+(:\d+)?(\/[\w.~/-]*)?$/i.test(v),
        v.replace(/\/+$/, ""),
        `"${v}" isn't an issuer's URL (https://...).`
      );
    case "client":
      return is(/^[\w.~-]{1,128}$/.test(v), v, `"${v}" isn't a client ID.`);
    case "logoutParam":
      return is(LOGOUT_PARAM.test(v) && v != "client_id", v, `"${v}" isn't a sign-out query parameter name (e.g. logout_uri).`);
    case "emailClaim":
      return is(
        emailClaimOf({ emailClaim: v }) != null,
        v,
        `"${v}" isn't <claim>:<prefix>, like preferred_username:corp| for "corp|ada@example.com".`
      );
    case "recheckHours":
      return is(
        /^[1-9]\d{0,2}$/.test(v) && Number(v) <= ACCESS_SESSION_HOURS_MAX,
        v,
        `"${v}" isn't a whole number of hours from 1 to ${ACCESS_SESSION_HOURS_MAX}.`
      );
    case "signInDays":
      return is(
        /^[1-9]\d?$/.test(v) && Number(v) <= SIGN_IN_DAYS_MAX,
        v,
        `"${v}" isn't a whole number of days from 1 to ${SIGN_IN_DAYS_MAX}.`
      );
    case "agents":
      return is(low == "off" || low == "bridge" || low == "oauth", low, "agents is off, bridge, or oauth.");
    case "embeddedAgent":
      return is((EMBEDDED_AGENT_MODES as readonly string[]).includes(low), low, `embedded-agent is ${EMBEDDED_AGENT_MODES.join(" or ")}.`);
    case "agentServiceKind":
      return is((AGENT_SERVICE_KINDS as readonly string[]).includes(low), low, `agent-service-kind is ${AGENT_SERVICE_KINDS.join(", ")}.`);
    case "agentServiceUrl": {
      if (!v) return { problem: "agent-service-url must be an origin like https://agents.example.com." };
      return validAgentServiceUrl(v);
    }
    case "agentServiceName": {
      if (!v) return { problem: "agent-service-name must be a non-empty display name." };
      return validAgentServiceName(v);
    }
    case "agentServiceLogo": {
      if (!v) return { problem: "agent-service-logo must be an https:// image URL or data:image/... URL." };
      return validAgentServiceLogo(v);
    }
    case "pages":
      return is(HOST.test(low), low, "pages must be a separate domain (like example-pages.com).");
  }
}

/** Reads one --oauth-redirect or --trusted-redirect URI (https:// or http:// loopback, no fragment). */
export function parseRedirectUri(raw: string): { value: string } | { problem: string } {
  const valid = validRedirectUri(raw);
  return valid
    ? { value: valid }
    : { problem: `"${raw}" isn't a valid OAuth redirect URI (use https:// or http://localhost, with no # fragment).` };
}

/** Reads one --private-principal as a 12-digit AWS account ID. */
export function parsePrincipal(raw: string): { value: string } | { problem: string } {
  const v = raw.trim();
  return /^[0-9]{12}$/.test(v) ? { value: v } : { problem: `"${raw}" isn't a 12-digit AWS account ID.` };
}

/** Reads one --keep as the user gave it: <username>=<address>. */
export function parseKeep(raw: string): { value: Keep } | { problem: string } {
  const [login, email, ...more] = raw.trim().toLowerCase().split("=");
  return !more.length && /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/.test(login ?? "") && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email ?? "")
    ? { value: { login, email } }
    : {
        problem: `"${raw}" isn't <username>=<address>: an account's username on the server, and its person's email address at the organization's sign-in.`,
      };
}

/**
 * The answers that a server's single sign-on setting gives (SSO, as ssoSetting writes it): of an instance that runs,
 * for the options that a run leaves out. A server with no setting has none.
 */
export function ssoAnswers(
  setting: string | undefined
): Partial<Pick<Answers, "signIn" | "front" | "team" | "aud" | "issuer" | "client" | "logoutParam" | "emailClaim" | "recheckHours">> {
  try {
    const o = JSON.parse(setting || "null") as {
      access?: { team?: string; aud?: string; hours?: number };
      oidc?: { issuer?: string; client?: string; logoutParam?: string };
      alb?: { issuer?: string; client?: string; logoutParam?: string; email?: { claim?: string; prefix?: string } };
    } | null;
    if (o?.access)
      return {
        signIn: "sso",
        team: o.access.team ?? "",
        aud: o.access.aud ?? "",
        ...(o.access.hours ? { recheckHours: String(o.access.hours) } : {}),
      };
    if (o?.oidc)
      return {
        signIn: "sso",
        issuer: o.oidc.issuer ?? "",
        client: o.oidc.client ?? "",
        ...(o.oidc.logoutParam ? { logoutParam: o.oidc.logoutParam } : {}),
      };
    if (o?.alb) {
      const emailClaim = o.alb.email?.claim && o.alb.email?.prefix ? `${o.alb.email.claim}:${o.alb.email.prefix}` : "";
      return {
        signIn: "sso",
        front: "alb",
        issuer: o.alb.issuer ?? "",
        client: o.alb.client ?? "",
        ...(o.alb.logoutParam ? { logoutParam: o.alb.logoutParam } : {}),
        ...(emailClaim ? { emailClaim } : {}),
      };
    }
  } catch {}
  return {};
}

/** The zone (of `zones`) that holds `host`: the longest one, or null. */
export const zoneOf = (host: string, zones: string[]): string | null =>
  zones.filter((z) => host == z || host.endsWith(`.${z}`)).sort((x, y) => y.length - x.length)[0] ?? null;

/** Common multi-label public suffixes for registrable-domain (eTLD+1) separation checks. */
const MULTI_LABEL_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.nz",
  "co.jp",
  "com.br",
  "com.mx",
  "com.sg",
  "workers.dev",
  "pages.dev",
  "cloudfront.net",
  "amazonaws.com",
]);

/** The registrable domain (eTLD+1) of a hostname, or null if invalid. */
export function registrableDomain(rawHost: string): string | null {
  const host = rawHost.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  const parts = host.split(".");
  if (parts.length < 2 || parts.some((p) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(p))) return null;
  if (parts.length >= 3) {
    const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
    if (MULTI_LABEL_SUFFIXES.has(lastTwo)) return `${parts[parts.length - 3]}.${lastTwo}`;
  }
  return `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
}

/**
 * Why the pages' domain can't be `pages`, or null. `zones`: the account's domains (AWS: its Route 53 zones).
 * Across both Cloudflare and AWS, and both OAuth and SSO, the documents' domain must be a separate registrable
 * domain from the app so untrusted document scripts can never share the app's site.
 */
export function pagesProblem(a: Answers, zones: string[]): string | null {
  const pages = pagesOf(a);
  if (!pages) return null;
  if (pages == "shared") return "The documents' pages need a separate domain of their own (shared hosts are not allowed).";
  const appSite = registrableDomain(a.host);
  const pagesSite = registrableDomain(pages);
  if (!appSite || !pagesSite) return `"${pages}" isn't a valid domain for the documents' pages.`;
  const appZone = zoneOf(a.host, zones);
  const pagesZone = zoneOf(pages, zones);
  if (a.where != "aws") {
    if (!zones.includes(pages)) return `${pages} isn't a domain of this Cloudflare account: the pages need a whole domain of their own.`;
  } else {
    if (!pagesZone) return `${pages} isn't on a Route 53 zone of this account.`;
    if (!sso(a) && !zones.includes(pages))
      return `${pages} isn't a Route 53 zone of this account: the pages need a whole zone of their own.`;
  }
  if (appSite == pagesSite || (appZone != null && appZone == pagesZone))
    return "The documents' pages need a separate registrable domain from the app: a page's script must not share the app's site.";
  return null;
}

/**
 * The settings' defaults of a new server (SERVER_DEFAULTS): an admin can change each on its admin page (/admin).
 * Only users that the admin invites sign in (/admin/access); they share with anyone with the link: Anyone may view
 * public documents, and the switch is on. With single sign-on, everyone who signs in creates and edits (an admin can
 * make it view only: server/directory/access.ts), and nobody outside the organization sees a document, but the one
 * that an admin publishes to a custom domain (gate/core.ts, Config.sites).
 */
export const defaultsOf = (a: Pick<Answers, "signIn">) => ({
  anyone_access: sso(a) ? "write" : "public",
  public_sharing: !sso(a),
  delete_docs_after_hours: null,
});

/** The endpoints of an OIDC issuer, as it publishes them (deploy/hosts/aws/setup.ts, discoverOidc). */
export interface Endpoints {
  authorize: string;
  token: string;
  /** UserInfo endpoint, required by AWS ALB's native OIDC authentication. */
  userinfo?: string;
  /** The issuer's own sign-out, where it publishes one. */
  end?: string;
}

/** --email-claim's parts: the signed claim and its required prefix; null when unset or invalid. */
export function emailClaimOf(a: Pick<Answers, "emailClaim">): AlbEmailClaim | null {
  const parts = a.emailClaim.split(":");
  if (parts.length != 2) return null;
  const [claim, prefix] = parts;
  return ALB_EMAIL_CLAIM.test(claim) && ALB_EMAIL_PREFIX.test(prefix) ? { claim, prefix } : null;
}

/**
 * Single sign-on setting for the gate inside Erga (`SSO`, gate/sso.ts): used on Cloudflare and on AWS ALB (`--front alb`,
 * once the stack provides `albSigner`). Null on AWS CloudFront (there the gate runs in front in its own code).
 */
export function ssoSetting(a: Answers, oidc?: Endpoints | null, albSigner?: string): string | null {
  if (!sso(a)) return null;
  if (a.where == "aws") {
    if (!isAlb(a) || !albSigner) return null;
    const email = emailClaimOf(a);
    return JSON.stringify({
      alb: {
        signer: albSigner,
        issuer: a.issuer,
        client: a.client,
        ...(oidc?.end ? { end: oidc.end } : {}),
        ...(a.logoutParam ? { logoutParam: a.logoutParam } : {}),
        ...(email ? { email } : {}),
        // The load balancer's session, in hours: the re-check of a sign-in there (deploy/hosts/aws/setup.ts gives the
        // stack the same days). The server shows it, locked (server/identity/mode.ts, frontSessionHours).
        hours: (Number(a.signInDays) || ALB_SIGN_IN_DAYS_MAX) * 24,
      },
    });
  }
  // (With --recheck-hours, Access's session for the application: deploy/hosts/cloudflare/access.ts sets it.)
  if (viaAccess(a))
    return JSON.stringify({ access: { team: a.team, aud: a.aud, ...(a.recheckHours ? { hours: Number(a.recheckHours) } : {}) } });
  const end = oidc?.end ? { end: oidc.end } : {};
  const logoutParam = a.logoutParam ? { logoutParam: a.logoutParam } : {};
  return JSON.stringify({
    oidc: { issuer: a.issuer, authorize: oidc?.authorize ?? "", token: oidc?.token ?? "", client: a.client, ...end, ...logoutParam },
  });
}

/** The longest session of a Cloudflare Access application that setup sets, in hours (--recheck-hours): 30 days. */
export const ACCESS_SESSION_HOURS_MAX = 720;

/** The names of the plain settings that varsOf gives: what the answers decide in an entry. */
export const ANSWER_VARS = ["GITHUB_CLIENT_ID", "SSO", "EXTERNAL_AGENTS", "OAUTH_REDIRECTS", "OAUTH_TRUSTED_REDIRECTS", "SERVER_DEFAULTS"];

/** Server config keys locked by deploy flags for the sidebar embedded agent (empty object when unset). */
export function embeddedAgentConfig(
  a: Pick<Answers, "embeddedAgent" | "agentServiceKind" | "agentServiceUrl" | "agentServiceName" | "agentServiceLogo">
): Record<string, unknown> {
  if (!a.embeddedAgent) return {};
  if (a.embeddedAgent == "builtin") return { embedded_agent: "builtin" };
  return {
    embedded_agent: "service",
    agent_service_kind: a.agentServiceKind || "quartermaster",
    agent_service_url: a.agentServiceUrl,
    ...(a.agentServiceName ? { agent_service_name: a.agentServiceName } : {}),
    ...(a.agentServiceLogo ? { agent_service_logo: a.agentServiceLogo } : {}),
  };
}

/**
 * The instance's plain settings: the gate's single sign-on on Cloudflare (SSO), external agents (EXTERNAL_AGENTS when set),
 * extra/trusted OAuth redirect URIs, deploy-locked embedded agent settings (SERVER_CONFIG when set), and the settings' defaults. `github`: the client id of a GitHub app that the deploy itself gives the server.
 */
export function varsOf(a: Answers, github: string | undefined, oidc?: Endpoints | null, albSigner?: string): Record<string, string> {
  const setting = ssoSetting(a, oidc, albSigner);
  const embedded = embeddedAgentConfig(a);
  const agents = a.agents || (isAlb(a) ? "off" : "");
  return {
    GITHUB_CLIENT_ID: sso(a) ? "" : (github ?? ""),
    ...(setting == null ? {} : { SSO: setting }),
    ...(agents ? { EXTERNAL_AGENTS: agents } : {}),
    ...(a.oauthRedirects.length ? { OAUTH_REDIRECTS: JSON.stringify(a.oauthRedirects) } : {}),
    ...(a.trustedRedirects.length ? { OAUTH_TRUSTED_REDIRECTS: JSON.stringify(a.trustedRedirects) } : {}),
    ...(Object.keys(embedded).length ? { SERVER_CONFIG: JSON.stringify(embedded) } : {}),
    SERVER_DEFAULTS: JSON.stringify(defaultsOf(a)),
  };
}

/**
 * The entry of an instance that runs, with what the answers change in it and nothing more (flow.ts, changeOf):
 * `change.pages`, the documents' pages on their domain; `change.vars`, the answers' plain settings by name. Everything
 * else of the entry stays: its names, what it tracks, its upstream, its custom domains, each other setting, and each
 * default of SERVER_DEFAULTS that is not the sign-in's (the sign-in decides Anyone's level and the public sharing).
 */
export function movedEntry(
  had: CloudflareEntry,
  a: Answers,
  change: { vars: readonly string[]; pages: string | null },
  o: { github?: string; oidc?: Endpoints | null } = {}
): CloudflareEntry {
  const want: Record<string, string> = varsOf(a, o.github, o.oidc);
  const vars: Record<string, string> = { ...had.vars };
  for (const k of change.vars) {
    if (k != "SERVER_DEFAULTS") vars[k] = want[k] ?? "";
    else {
      let was: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(had.vars.SERVER_DEFAULTS || "{}");
        if (parsed && typeof parsed == "object" && !Array.isArray(parsed)) was = parsed as Record<string, unknown>;
      } catch {}
      const { anyone_access, public_sharing } = defaultsOf(a);
      vars[k] = JSON.stringify({ ...JSON.parse(want[k]), ...was, anyone_access, public_sharing });
    }
  }
  if (!change.pages) return { ...had, vars };
  // The workers.dev subdomain is for a shared pages address, or a workers.dev app: an entry with neither names none.
  const { subdomain, ...rest } = had;
  return { ...(had.app.kind == "domain" ? rest : had), pages: { kind: "zone", zoneName: change.pages }, vars };
}

/** A row of a new server's database: who it lets write, its table, its values by column, what happens if it is there already. */
export interface FirstRow {
  who: string;
  table: string;
  row: Record<string, string | number>;
  /** After ON CONFLICT. */
  onConflict: string;
}

/**
 * The rows a new server's database gets with its first deploy, only while it has no admin (each host writes them in its
 * own way: first.ts, deploy/hosts/aws/setup.ts). With single sign-on, anyone who passes the gate may sign in and write:
 * Anyone's level (the setting anyone_access, server/directory/access.ts). Else none: only users that the admin invites
 * sign in. No admin: the user who finishes the server's setup page becomes it (server/identity/setup.ts).
 */
export function firstRows(a: Answers, now = Date.now()): FirstRow[] {
  if (sso(a))
    return [
      {
        who: "anyone",
        table: "server_config",
        row: { key: "anyone_access", value: '"write"', updated: now },
        onConflict: "(key) DO UPDATE SET value = excluded.value",
      },
    ];
  return [];
}

/**
 * An instance's names. With an entry (.erga/config.json), the entry's. Without one, a new instance's, from its
 * address: erga.example.com gives the Worker and the database erga-example-com (on AWS, the stack). The bucket
 * has the Worker's name (deploy/hosts/cloudflare/deployer/cloudflare.ts, bucketName).
 */
export function namesOf(
  host: string,
  entry?: { worker: string; database: string } | null
): { worker: string; database: string; bucket: string } {
  const worker =
    entry?.worker ??
    host
      .replace(/\./g, "-")
      .replace(/[^a-z0-9-]/g, "")
      .slice(0, 54)
      .replace(/-+$/, "");
  return { worker, database: entry?.database ?? worker, bucket: `${worker}-files` };
}

/** The stack's name of the instance on AWS (custom --stack if given, else derived from host). */
export const stackOf = (a: Answers) => a.stack || namesOf(a.host).worker;

export const callbackOf = (host: string, front?: Front | "") => `https://${host}${front == "alb" ? "/oauth2/idpresponse" : CALLBACK}`;

export { ALB_SIGN_IN_DAYS_MAX };

/**
 * The entry of `.erga/config.json` for a new instance on Cloudflare, from the answers alone: its names, its plain
 * settings, and the repository and the branch that it tracks (its first deploy takes that branch's head).
 */
export function setupEntry(
  a: Answers,
  o: { zones: string[]; subdomain?: string | null; github?: string; oidc?: Endpoints | null }
): CloudflareEntry {
  const n = namesOf(a.host);
  const pages = pagesOf(a);
  const target: Target = {
    label: a.host,
    accountId: a.account,
    workerName: n.worker,
    databaseName: n.database,
    app: { kind: "domain", zoneName: zoneOf(a.host, o.zones)!, hostname: a.host },
    pages: { kind: "zone", zoneName: pages },
    vars: varsOf(a, o.github, o.oidc),
    secrets: {},
  };
  return {
    host: a.host,
    repo: a.repo,
    branch: a.branch,
    ...targetFacts(target),
  };
}
