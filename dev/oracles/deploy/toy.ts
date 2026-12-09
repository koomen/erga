// Pure executable toy models for Deployer, Rollback, Setup Flow & AWS Machine (zero production runtime imports).
// 1. Deploy job state machine (deploy/deployer/job.ts).
// 2. Deploy & rollback orchestrator (deploy/deployer/deploy.ts, deploy/deployer/rollback.ts).
// 3. Setup flow & plan state machine (deploy/own/flow.ts, deploy/own/plan.ts).
// 4. AWS machine SSM polling & upload workflows (deploy/hosts/aws/machine.ts).

import type { Effect as JobEffect, Event as JobEvent, Job, Next as JobNext, Step as JobStep } from "../../../deploy/deployer/job.ts";
import type { CloudflareEntry } from "../../../deploy/cli/config.ts";
import type { Account, Seen, State } from "../../../deploy/own/flow.ts";
import type { Answers, Endpoints, Keep, TextAnswer } from "../../../deploy/own/plan.ts";

// ================================================================ 1. Deploy job state machine

export function toyJobStep(job: Job, event: JobEvent): JobNext {
  const launch = (steps: readonly JobStep[], prefix: JobEffect[]): JobNext => {
    if (steps.length === 0) return { job: { at: "done" }, effects: prefix };
    const [head, ...rest] = steps;
    return {
      job: { at: "step", step: head!, todo: rest },
      effects: [...prefix, { do: "log", line: `${head!.title}...` }, { do: "run", step: head!.id }],
    };
  };

  switch (job.at) {
    case "new":
      return event.type === "start" ? launch(event.steps, []) : { job, effects: [] };
    case "step":
      if (event.type === "done") {
        const suffix = event.detail ? `, ${event.detail}` : "";
        return launch(job.todo, [{ do: "log", line: `${job.step.title}: done${suffix}` }]);
      }
      if (event.type === "failed") {
        if (!event.restore) return { job: { at: "failed", why: event.why, rolledBack: null }, effects: [] };
        return {
          job: { at: "rollback", to: event.restore, why: event.why },
          effects: [
            { do: "log", line: `${event.why} It goes back to ${event.restore}, which ran before.` },
            { do: "rollback", to: event.restore },
          ],
        };
      }
      return { job, effects: [] };
    case "rollback":
      if (event.type === "rolled back") {
        return {
          job: { at: "failed", why: `${job.why} It is rolled back to ${job.to}, which ran before.`, rolledBack: job.to },
          effects: [],
        };
      }
      if (event.type === "rollback failed") {
        return {
          job: { at: "failed", why: `${job.why} The rollback to ${job.to} failed too: ${event.why}`, rolledBack: null },
          effects: [],
        };
      }
      return { job, effects: [] };
    case "done":
    case "failed":
      return { job, effects: [] };
  }
}

// ================================================================ 2. Deploy & rollback orchestrator

export interface ToyAwsDeployScenario {
  readonly hasApi: boolean;
  readonly onBranch: "yes" | "no" | "err";
  readonly deployedBefore: readonly string[];
  readonly version: string;
  readonly bucketOutcome: "ok" | "fail";
  readonly deployedOutcome: "ok" | "fail";
  readonly loadOutcome: "ok" | "fail";
  readonly setLiveOutcome: "ok" | "fail";
  readonly rollbackOutcome: "ok" | "fail";
}

export interface ToyDeployTrace {
  readonly ok: boolean;
  readonly errorKind: "none" | "no-api" | "on-branch-err" | "not-on-branch" | "step-failed" | "rolled-back" | "rollback-failed";
  readonly calls: readonly string[];
  readonly logCount: number;
}

export function toyAwsDeploy(s: ToyAwsDeployScenario): ToyDeployTrace {
  const calls: string[] = [];
  let logs = 0;
  if (!s.hasApi) return { ok: false, errorKind: "no-api", calls, logCount: 0 };
  calls.push(`onBranch:${s.version}`);
  if (s.onBranch === "err") return { ok: false, errorKind: "on-branch-err", calls, logCount: 0 };
  if (s.onBranch === "no") return { ok: false, errorKind: "not-on-branch", calls, logCount: 0 };

  // Step 1: bucket
  logs++;
  calls.push(`putRelease:${s.version}`);
  if (s.bucketOutcome === "fail") return { ok: false, errorKind: "step-failed", calls, logCount: logs };
  logs++;

  // Step 2: machine
  logs++;
  calls.push("deployed");
  if (s.deployedOutcome === "fail") return { ok: false, errorKind: "step-failed", calls, logCount: logs };
  const before = s.deployedBefore.at(-1) ?? null;
  calls.push(`load:${s.version}`);
  if (s.loadOutcome === "fail") {
    if (!before) return { ok: false, errorKind: "step-failed", calls, logCount: logs };
    logs++;
    calls.push("back");
    return {
      ok: false,
      errorKind: s.rollbackOutcome === "ok" ? "rolled-back" : "rollback-failed",
      calls,
      logCount: logs,
    };
  }
  logs++;

  // Step 3: health (setLive)
  logs++;
  calls.push(`setLive:${s.version}`);
  if (s.setLiveOutcome === "fail") {
    const restore = before && before !== s.version ? before : null;
    if (!restore) return { ok: false, errorKind: "step-failed", calls, logCount: logs };
    logs++;
    calls.push(`load:${restore}`);
    return {
      ok: false,
      errorKind: s.rollbackOutcome === "ok" ? "rolled-back" : "rollback-failed",
      calls,
      logCount: logs,
    };
  }
  logs++;
  return { ok: true, errorKind: "none", calls, logCount: logs };
}

export function toyPreviousVersion(
  deployments: readonly { readonly versions: readonly { readonly version_id: string; readonly percentage: number }[] }[]
): { now: string; before: string } | null {
  const winners: string[] = [];
  for (const d of deployments) {
    if (d.versions.length === 0) continue;
    let best = d.versions[0]!;
    for (let i = 1; i < d.versions.length; i++) {
      const cur = d.versions[i]!;
      const curP = Number.isFinite(cur.percentage) ? cur.percentage : -Infinity;
      const bestP = Number.isFinite(best.percentage) ? best.percentage : -Infinity;
      if (curP > bestP) best = cur;
    }
    if (best.version_id) winners.push(best.version_id);
  }
  const now = winners[0];
  if (!now) return null;
  const before = winners.find((v) => v !== now);
  return before ? { now, before } : null;
}

export interface ToyAwsRollbackScenario {
  readonly hasApi: boolean;
  readonly deployed: readonly string[] | "err";
  readonly confirm: boolean;
  readonly loadOutcome: "ok" | "fail";
  readonly setLiveOutcome: "ok" | "fail";
}

export interface ToyRollbackTrace {
  readonly ok: boolean;
  readonly targetVersion: string | null;
  readonly calls: readonly string[];
}

export function toyAwsRollback(s: ToyAwsRollbackScenario): ToyRollbackTrace {
  const calls: string[] = [];
  if (!s.hasApi) return { ok: false, targetVersion: null, calls };
  calls.push("deployed");
  if (s.deployed === "err") return { ok: false, targetVersion: null, calls };
  const now = s.deployed.at(-1);
  if (!now) return { ok: false, targetVersion: null, calls };
  let before: string | undefined;
  for (let i = s.deployed.length - 2; i >= 0; i--) {
    if (s.deployed[i] && s.deployed[i] !== now) {
      before = s.deployed[i];
      break;
    }
  }
  if (!before) return { ok: false, targetVersion: null, calls };
  calls.push("confirm");
  if (!s.confirm) return { ok: false, targetVersion: null, calls };
  calls.push(`load:${before}`);
  if (s.loadOutcome === "fail") return { ok: false, targetVersion: null, calls };
  calls.push(`setLive:${before}`);
  if (s.setLiveOutcome === "fail") return { ok: false, targetVersion: null, calls };
  return { ok: true, targetVersion: before, calls };
}

// ================================================================ 3. Setup flow & plan state machine

export const TOY_ANSWER_VARS = ["GITHUB_CLIENT_ID", "SSO", "EXTERNAL_AGENTS", "SERVER_DEFAULTS"] as const;
const TOY_SIGN_IN_KEYS: readonly TextAnswer[] = ["signIn", "team", "aud", "issuer", "client"];

export const toySso = (a: Pick<Answers, "signIn">): boolean => a.signIn === "sso";
export const toyViaAccess = (a: Pick<Answers, "signIn" | "where" | "team" | "aud">): boolean =>
  toySso(a) && a.where !== "aws" && Boolean(a.team || a.aud);

export const toyPagesOf = (a: Answers): string => a.pages;

const TOY_MULTI_SUFFIX = new Set([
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

function toyRegistrableDomain(rawHost: string): string | null {
  const host = rawHost.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  const parts = host.split(".");
  if (parts.length < 2 || parts.some((p) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(p))) return null;
  if (parts.length >= 3) {
    const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
    if (TOY_MULTI_SUFFIX.has(lastTwo)) return `${parts[parts.length - 3]}.${lastTwo}`;
  }
  return `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
}

export function toyZoneOf(host: string, zones: readonly string[]): string | null {
  let best: string | null = null;
  for (const z of zones) {
    if (host === z || host.endsWith(`.${z}`)) {
      if (best === null || z.length > best.length) best = z;
    }
  }
  return best;
}

export function toyPagesProblem(a: Answers, zones: readonly string[]): string | null {
  const pages = toyPagesOf(a);
  if (!pages) return null;
  if (pages === "shared") return "shared-disallowed";
  const appSite = toyRegistrableDomain(a.host);
  const pagesSite = toyRegistrableDomain(pages);
  if (!appSite || !pagesSite) return "invalid-domain";
  const appZone = toyZoneOf(a.host, zones);
  const pagesZone = toyZoneOf(pages, zones);
  if (a.where !== "aws") {
    if (!zones.includes(pages)) return "not-a-cf-zone";
  } else {
    if (!pagesZone) return "not-on-r53-zone";
    if (!toySso(a) && !zones.includes(pages)) return "not-an-r53-zone";
  }
  if (appSite === pagesSite || (appZone !== null && appZone === pagesZone)) return "same-registrable-domain";
  return null;
}

export function toySsoAnswers(
  setting: string | undefined
): Partial<Pick<Answers, "signIn" | "team" | "aud" | "issuer" | "client" | "recheckHours">> {
  try {
    const parsed = JSON.parse(setting || "null") as {
      access?: { team?: string; aud?: string; hours?: number };
      oidc?: { issuer?: string; client?: string };
    } | null;
    // (The hours of Access's session, which setup wrote: a run that names no sign-in keeps them.)
    const hours = parsed?.access?.hours ? { recheckHours: String(parsed.access.hours) } : {};
    if (parsed?.access) return { signIn: "sso", team: parsed.access.team ?? "", aud: parsed.access.aud ?? "", ...hours };
    if (parsed?.oidc) return { signIn: "sso", issuer: parsed.oidc.issuer ?? "", client: parsed.oidc.client ?? "" };
  } catch {
    // ignore malformed SSO JSON
  }
  return {};
}

export function toySsoSetting(a: Answers, oidc?: Endpoints | null): string | null {
  if (!toySso(a) || a.where === "aws") return null;
  if (toyViaAccess(a))
    return JSON.stringify({ access: { team: a.team, aud: a.aud, ...(a.recheckHours ? { hours: Number(a.recheckHours) } : {}) } });
  const end = oidc?.end ? { end: oidc.end } : {};
  return JSON.stringify({
    oidc: { issuer: a.issuer, authorize: oidc?.authorize ?? "", token: oidc?.token ?? "", client: a.client, ...end },
  });
}

export function toyVarsOf(a: Answers, github: string | undefined, oidc?: Endpoints | null): Record<string, string> {
  const setting = toySsoSetting(a, oidc);
  const agents = a.agents || (a.where === "aws" && toySso(a) ? "off" : "");
  return {
    GITHUB_CLIENT_ID: toySso(a) ? "" : (github ?? ""),
    ...(setting == null ? {} : { SSO: setting }),
    ...(agents ? { EXTERNAL_AGENTS: agents } : {}),
    SERVER_DEFAULTS: JSON.stringify({
      public_sharing: !toySso(a),
      delete_docs_after_hours: null,
    }),
  };
}

export function toyMovedEntry(
  had: CloudflareEntry,
  a: Answers,
  change: { vars: readonly string[]; pages: string | null },
  o: { github?: string; oidc?: Endpoints | null } = {}
): CloudflareEntry {
  const want = toyVarsOf(a, o.github, o.oidc);
  const vars: Record<string, string> = { ...had.vars };
  for (const k of change.vars) {
    if (k !== "SERVER_DEFAULTS") {
      vars[k] = want[k] ?? "";
    } else {
      let was: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(had.vars.SERVER_DEFAULTS || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) was = parsed as Record<string, unknown>;
      } catch {
        // ignore invalid JSON
      }
      const defs = { public_sharing: !toySso(a) };
      vars[k] = JSON.stringify({ ...JSON.parse(want[k]!), ...was, ...defs });
    }
  }
  if (!change.pages) return { ...had, vars };
  if (had.app.kind === "domain") {
    const { subdomain: _, ...rest } = had;
    return { ...rest, pages: { kind: "zone", zoneName: change.pages }, vars };
  }
  return { ...had, pages: { kind: "zone", zoneName: change.pages }, vars };
}

const toySignInGiven = (a: Answers): boolean => TOY_SIGN_IN_KEYS.some((k) => a.given.includes(k));

export function toyChangedVars(a: Answers, s: Seen): string[] {
  if (!s.vars) return [];
  const oidc = s.oidc && "authorize" in s.oidc ? s.oidc : null;
  const want = toyVarsOf(a, s.github || undefined, oidc);
  return TOY_ANSWER_VARS.filter((k) => (want[k] ?? "") !== (s.vars![k] ?? ""));
}

export function toyChangeOf(a: Answers, s: Seen): { vars: string[]; pages: { from: string; to: string } | null; tracks: boolean } {
  const to = toyPagesOf(a);
  const rawVars = toyChangedVars(a, s);
  const vars = !s.admin ? rawVars : !(toySignInGiven(a) && rawVars.includes("SSO")) ? [] : s.vars?.SSO ? ["SSO"] : rawVars;
  const pages = s.pages && to && s.pages !== to ? { from: s.pages, to } : null;
  const tracks =
    Boolean(s.tracks) &&
    ((a.given.includes("repo") && a.repo !== s.tracks!.repo) || (a.given.includes("branch") && a.branch !== s.tracks!.branch));
  return { vars, pages, tracks };
}

export function toyKeepsOf(
  a: Answers,
  s: Pick<Seen, "accounts">
): { rows: Keep[]; by: Record<string, "sso" | "given" | "kept" | "verified" | "none">; hasProblem: boolean } {
  if (!toySso(a) || a.where !== "cloudflare" || !s.accounts) return { rows: [], by: {}, hasProblem: false };
  const accounts: readonly Account[] = s.accounts;
  const seenLogins = new Set<string>();
  const seenEmails = new Set<string>();
  for (const k of a.keep) {
    const acc = accounts.find((x) => x.login === k.login);
    if (!acc || acc.sso || seenLogins.has(k.login) || seenEmails.has(k.email)) {
      return { rows: [], by: {}, hasProblem: true };
    }
    seenLogins.add(k.login);
    seenEmails.add(k.email);
  }
  const by: Record<string, "sso" | "given" | "kept" | "verified" | "none"> = {};
  const rows: Keep[] = [];
  for (const acc of accounts) {
    const k = a.keep.find((x) => x.login === acc.login);
    if (acc.sso) {
      by[acc.login] = "sso";
    } else if (k) {
      by[acc.login] = "given";
      if (acc.keeps !== k.email) rows.push(k);
    } else if (acc.keeps && !seenEmails.has(acc.keeps)) {
      by[acc.login] = "kept";
    } else if (
      acc.emails.length === 1 &&
      !seenEmails.has(acc.emails[0]!) &&
      !accounts.some((other) => other !== acc && (other.keeps === acc.emails[0] || (!other.sso && other.emails.includes(acc.emails[0]!))))
    ) {
      by[acc.login] = "verified";
      rows.push({ login: acc.login, email: acc.emails[0]! });
    } else {
      by[acc.login] = "none";
    }
  }
  return { rows, by, hasProblem: false };
}

export function toyDeployerOf(a: Answers, s: Seen): Extract<State, { at: "deployer" }> | null {
  const aws = a.where === "aws";
  const whole = s.deployer && (aws || s.bound);
  const some = s.deployer || (!aws && s.bound);
  if (a.deploys === "cloud" && !whole) return { at: "deployer", do: "install" };
  if (a.deploys === "local" && some) return { at: "deployer", do: "remove" };
  return null;
}

function toyBlocked(a: Answers, s: Seen): boolean {
  const aws = a.where === "aws";
  if (!aws && !s.choices.some((c) => c.id === a.account)) return true;
  if (!toyZoneOf(a.host, s.zones)) return true;
  if (s.taken) return true;
  if (a.pages !== s.pages && toyPagesProblem(a, s.zones)) return true;
  if (s.oidc && "why" in s.oidc && !(s.admin && !toySignInGiven(a))) return true;
  return false;
}

function toyBehind(s: Seen): { sso: boolean; pages: boolean } {
  const live = s.live?.version ? s.live : null;
  return {
    sso: live?.sso !== undefined && Boolean(s.vars) && live.sso !== (s.vars!.SSO ?? ""),
    pages: live?.pages !== undefined && live.pages !== null && Boolean(s.pages) && live.pages !== s.pages,
  };
}

function toyPagesAddress(s: Seen): "stop" | "pages" | null {
  if (!s.pagesAddress || (s.pagesAddress.record && s.pagesAddress.route)) return null;
  return s.pagesAddress.taken ? "stop" : "pages";
}

export function toyFilled(a: Answers, s: Seen): Partial<Answers> {
  const fill: Partial<Answers> = {};
  const adminEntry = a.where === "cloudflare" && s.admin && s.vars;
  const hasEntryAccount = Boolean(adminEntry && !a.given.includes("account") && s.entryAccount);
  if (a.where === "cloudflare" && s.login?.ok) {
    if (!hasEntryAccount) {
      const named = a.account && s.choices.find((c) => c.id !== a.account && c.name.toLowerCase() === a.account.toLowerCase());
      if (named) fill.account = named.id;
      else if (!a.account && s.choices.length === 1) fill.account = s.choices[0]!.id;
    }
    if (toyViaAccess(a) && !a.aud && s.accessAud && !(adminEntry && !toySignInGiven(a))) fill.aud = s.accessAud;
  }
  if (adminEntry) {
    const was: Partial<Answers> = {
      ...(toySignInGiven(a) ? {} : toySsoAnswers(s.vars!.SSO)),
      ...(!a.given.includes("pages") && s.pages ? { pages: s.pages } : {}),
      ...(!a.given.includes("account") && s.entryAccount ? { account: s.entryAccount } : {}),
    };
    for (const [k, v] of Object.entries(was) as [TextAnswer, string][]) {
      if (a[k] !== v) (fill as Record<string, string>)[k] = v;
    }
  }
  if (a.where === "aws" && !a.profile && s.choices.length <= 1) fill.profile = s.choices[0]?.id ?? "default";
  if (a.where === "aws" && a.profile && !a.region) fill.region = s.region || "us-east-1";
  return fill;
}

export type ToyStateTag =
  | { at: "login" }
  | { at: "stop" }
  | { at: "adopt"; worker: string }
  | { at: "app"; kind: "oidc" }
  | { at: "build" }
  | { at: "update"; vars: string[]; pages?: string; tracks?: true }
  | { at: "move"; vars: string[]; pages: string | null }
  | { at: "keep"; rows: Keep[] }
  | { at: "pages" }
  | { at: "deployer"; do: "install" | "remove" }
  | { at: "page" }
  | { at: "terminal" }
  | { at: "done" };

export function projectState(st: State): ToyStateTag {
  if (st.at === "login") return { at: "login" };
  if (st.at === "stop") return { at: "stop" };
  return st;
}

export function toyStateOf(a: Answers, s: Seen): ToyStateTag {
  const aws = a.where === "aws";
  if (aws && !a.profile) return { at: "stop" };
  if (!s.login?.ok) return { at: "login" };
  if (s.adopt) return { at: "adopt", worker: s.adopt };
  const deployer = toyDeployerOf(a, s);
  if (s.admin && aws) return deployer ?? { at: "done" };
  if (s.admin) {
    const change = toyChangeOf(a, s);
    if (change.tracks) return { at: "stop" };
    if (s.entryAccount && a.account !== s.entryAccount) return { at: "stop" };
    if (a.keep.length > 0 && !toySso(a)) return { at: "stop" };
    const keeps = toyKeepsOf(a, s);
    if (keeps.hasProblem) return { at: "stop" };
    const keep: ToyStateTag | null = keeps.rows.length > 0 ? { at: "keep", rows: keeps.rows } : null;
    if (change.vars.length === 0 && !change.pages) {
      const lacks = toyBehind(s);
      if (lacks.sso || lacks.pages) {
        if ((lacks.sso && !toySignInGiven(a)) || (lacks.pages && !a.given.includes("pages"))) return { at: "stop" };
        if (toyBlocked(a, s)) return { at: "stop" };
        return { at: "move", vars: lacks.sso ? ["SSO"] : [], pages: lacks.pages ? s.pages : null };
      }
      if (keep && !s.keepable) return { at: "stop" };
      if (keep) return keep;
      const pa = toyPagesAddress(s);
      if (pa === "stop") return { at: "stop" };
      if (pa === "pages") return { at: "pages" };
      return deployer ?? { at: "done" };
    }
    if (toyBlocked(a, s)) return { at: "stop" };
    if (change.pages) return { at: "stop" };
    if (change.vars.includes("SSO") && s.vars?.SSO) {
      const was = toySsoAnswers(s.vars.SSO);
      if ((was.team ?? "") !== (toyViaAccess(a) ? a.team : "") || (was.issuer ?? "") !== (toyViaAccess(a) ? "" : a.issuer)) {
        return { at: "stop" };
      }
    }
    if (change.vars.includes("SSO") && !s.vars?.SSO) {
      const admins = (s.accounts ?? []).filter((x) => x.admin);
      if (!admins.some((x) => keeps.by[x.login] !== "none")) return { at: "stop" };
    }
    if (toySso(a) && !toyViaAccess(a) && !s.app) return { at: "app", kind: "oidc" };
    if (keep && s.keepable) return keep;
    return { at: "move", vars: change.vars, pages: null };
  }
  if (toyBlocked(a, s)) return { at: "stop" };
  if (a.keep.length > 0) return { at: "stop" };
  if (toySso(a) && !toyViaAccess(a) && !s.app) return { at: "app", kind: "oidc" };
  if (!(s.live?.healthy && s.live.version && s.live.signIn === "ok") || toyBehind(s).pages) return { at: "build" };
  const change = toyChangeOf(a, s);
  if (change.pages) return { at: "stop" };
  if (change.vars.length > 0 || change.tracks) {
    return {
      at: "update",
      vars: change.vars,
      ...(change.tracks ? { tracks: true as const } : {}),
    };
  }
  const pa = toyPagesAddress(s);
  if (pa === "stop") return { at: "stop" };
  if (pa === "pages") return { at: "pages" };
  return deployer ?? { at: "page" };
}

export function toyMissingCodes(a: Answers): string[] {
  const aws = a.where === "aws";
  const codes: string[] = [];
  if (!a.where) codes.push("where");
  const access = toyViaAccess(a);
  const issuer = toySso(a) && (aws || Boolean(a.issuer || a.client));
  if (toySso(a) && !aws && !access && !issuer) codes.push("sso-choice");
  if (access && issuer) codes.push("sso-both");
  if (access && !issuer && !a.team) codes.push("team");
  if (toySso(a) && !aws && !issuer && !a.team) codes.push("access-steps");
  if (issuer && !access && !a.issuer) codes.push("issuer");
  if (issuer && !access && !a.client) codes.push("client");
  if (aws && !toyPagesOf(a)) codes.push("aws-pages");
  if (a.where === "cloudflare" && !toyPagesOf(a)) codes.push("cf-pages");
  const given = (k: TextAnswer) => a.given.includes(k);
  if (!toySso(a) && (["team", "aud", "issuer", "client", "logoutParam"] as const).some(given)) codes.push("idle-sso");
  if (toyViaAccess(a) && given("logoutParam")) codes.push("logout-param-access");
  if (a.recheckHours && !toyViaAccess(a) && !(aws && toySso(a))) codes.push("recheck-hours");
  if (aws && toySso(a)) {
    if (a.agents && a.agents !== "off") codes.push("alb-agents");
    if (a.egress.includes("/")) codes.push("alb-egress");
    if (Number(a.recheckHours) > 168) codes.push("alb-recheck-hours");
  }
  if (a.embeddedAgent === "service" && !a.agentServiceUrl) codes.push("agent-service-url");
  if (
    a.embeddedAgent !== "service" &&
    (["agentServiceKind", "agentServiceUrl", "agentServiceName", "agentServiceLogo"] as const).some(given)
  )
    codes.push("idle-agent-service");
  if (aws && (["account", "team", "aud"] as const).some(given)) codes.push("idle-cf");
  if (a.where === "cloudflare" && (["profile", "egress"] as const).some(given)) codes.push("idle-aws");
  if (a.keep.length > 0 && aws) codes.push("idle-keep");
  if (a.where && !a.deploys) codes.push("deploys");
  if (a.auto && a.deploys === "local") codes.push("auto-local");
  return codes;
}

export function toyFlowStep(a: Answers, s: Seen): { answers: Answers; state: ToyStateTag; look: boolean } {
  const fill = toyFilled(a, s);
  const answers = { ...a, ...fill };
  const raw = toyStateOf(answers, s);
  const interactive = raw.at === "login" || raw.at === "app" || raw.at === "page";
  return {
    answers,
    state: interactive && answers.remote && !s.terminal ? { at: "terminal" } : raw,
    look: Object.keys(fill).length > 0,
  };
}

// ================================================================ 4. AWS machine SSM polling models

export type ToyPollReply =
  | { readonly kind: "not-yet" }
  | { readonly kind: "api-err"; readonly msg: string }
  | { readonly kind: "status"; readonly status: string; readonly out: string; readonly err: string };

export function toyOnMachine(
  sendFails: boolean,
  polls: readonly ToyPollReply[]
): { readonly ok: boolean; readonly out: string; readonly pollsUsed: number } {
  if (sendFails) return { ok: false, out: "send-failed", pollsUsed: 0 };
  let used = 0;
  for (const p of polls) {
    used++;
    if (p.kind === "not-yet") continue;
    if (p.kind === "api-err") return { ok: false, out: p.msg, pollsUsed: used };
    if (p.status === "Pending" || p.status === "InProgress" || p.status === "Delayed") continue;
    if (p.status === "Success") return { ok: true, out: p.out, pollsUsed: used };
    const tail = `${p.out}\n${p.err}`.trim().split("\n").slice(-6).join("\n");
    return { ok: false, out: `on the machine (${p.status}): ${tail}`, pollsUsed: used };
  }
  return { ok: false, out: "exhausted", pollsUsed: used };
}

export function toyUntilReachable(pings: readonly (string | null)[]): {
  readonly ok: boolean;
  readonly pollsUsed: number;
  readonly loggedWait: boolean;
} {
  let loggedWait = false;
  for (let i = 0; ; i++) {
    const status = pings[Math.min(i, pings.length - 1)] ?? null;
    if (status === "Online") return { ok: true, pollsUsed: i + 1, loggedWait };
    if (i === 0) loggedWait = true;
    if (i > 90) return { ok: false, pollsUsed: i + 1, loggedWait };
  }
}
