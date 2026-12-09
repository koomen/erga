// Dual-target Erga Oracle for Setup Flow & Plan State Machine:
//   - deploy/own/flow.ts
//   - deploy/own/plan.ts

import { Arbitrary, Schema } from "effect";
import type { CloudflareEntry } from "../../../deploy/cli/config.ts";
import {
  type Account,
  accountName,
  accountsText,
  autoText,
  changeOf,
  checksOf,
  deployerOf,
  deploysText,
  keepsOf,
  lacksText,
  missing,
  moveText,
  nothingSeen,
  planText,
  type Seen,
  type stateOf,
  step as flowStep,
} from "../../../deploy/own/flow.ts";
import { type Answers, movedEntry, noAnswers, pagesOf, pagesProblem, type TextAnswer, zoneOf } from "../../../deploy/own/plan.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import { specDocumentsDomain } from "../auth-model.ts";
import {
  projectState,
  toyChangeOf,
  toyDeployerOf,
  toyFlowStep,
  toyKeepsOf,
  toyMissingCodes,
  toyMovedEntry,
  toyPagesOf,
  toyPagesProblem,
  toyZoneOf,
} from "./toy.ts";
import "./own-cli.ts";

const AccountSchema = Schema.Struct({
  login: Schema.Literals(["ada", "bo", "cy"]),
  admin: Schema.Boolean,
  sso: Schema.Boolean,
  emails: Schema.Array(Schema.Literals(["ada@example.com", "bo@example.com"])).check(Schema.isMaxLength(2)),
  keeps: Schema.NullOr(Schema.Literals(["ada@example.com", "bo@example.com"])),
});

const FlowScenarioSchema = Schema.Struct({
  where: Schema.Literals(["", "cloudflare", "aws"]),
  account: Schema.Literals(["", "acc1", "acc2", "Main"]),
  profile: Schema.Literals(["", "default", "work"]),
  region: Schema.Literals(["", "us-east-1"]),
  egress: Schema.Literals(["nat-instance", "nat-gateway", "vpc-01/subnet-02"]),
  signIn: Schema.Literals(["", "sso"]),
  ssoKind: Schema.Literals(["none", "access", "oidc", "both"]),
  team: Schema.Literals(["", "acme"]),
  aud: Schema.Literals(["", "a".repeat(64)]),
  issuer: Schema.Literals(["", "https://idp.example.com"]),
  client: Schema.Literals(["", "client-1"]),
  recheckHours: Schema.Literals(["", "168", "336"]),
  agents: Schema.Literals(["", "off", "oauth"]),
  pages: Schema.Literals(["", "shared", "pages.example.com", "example-pages.com", "example.com"]),
  deploys: Schema.Literals(["", "cloud", "local"]),
  auto: Schema.Literals(["", "off", "releases", "commits"]),
  remote: Schema.Boolean,
  terminal: Schema.Boolean,
  givenSignIn: Schema.Boolean,
  givenTeam: Schema.Boolean,
  givenPages: Schema.Boolean,
  givenAccount: Schema.Boolean,
  givenBranch: Schema.Boolean,
  givenEgress: Schema.Boolean,
  branch: Schema.Literals(["main", "verify"]),
  keepAda: Schema.Boolean,
  loginState: Schema.Literals(["null", "fail", "ok"]),
  choicesCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  adopt: Schema.NullOr(Schema.Literals(["erga-adopted"])),
  taken: Schema.NullOr(Schema.Literals(["other-worker"])),
  app: Schema.Boolean,
  oidcState: Schema.Literals(["null", "ok", "err"]),
  liveState: Schema.Literals(["null", "unhealthy", "ok", "behind-pages", "behind-sso"]),
  admin: Schema.Boolean,
  entrySso: Schema.Literals(["none", "access-empty-aud", "access-same", "access-hours", "access-other-team", "oidc-same"]),
  entryPages: Schema.NullOr(Schema.Literals(["shared", "example-pages.com"])),
  entryAccount: Schema.Literals(["", "acc1", "acc2"]),
  accessAud: Schema.NullOr(Schema.Literals(["b".repeat(64)])),
  deployer: Schema.Boolean,
  bound: Schema.Boolean,
  keepable: Schema.Boolean,
  pagesWorker: Schema.Boolean,
  pagesAddr: Schema.Literals(["null", "complete", "missing-dns", "taken"]),
  accounts: Schema.Array(AccountSchema).check(Schema.isMaxLength(3)),
  serverDefaultsRaw: Schema.Literals(['{"delete_docs_after_hours":24}', "[1,2]", '"oops"', "{bad"]),
});
type FlowScenario = typeof FlowScenarioSchema.Type;

function buildAnswersAndSeen(sc: FlowScenario): { answers: Answers; seen: Seen } {
  const given: TextAnswer[] = [];
  if (sc.givenSignIn) given.push("signIn");
  if (sc.givenTeam) given.push("team");
  if (sc.givenPages) given.push("pages");
  if (sc.givenAccount) given.push("account");
  if (sc.givenBranch) given.push("branch");
  if (sc.givenEgress) given.push("egress");

  const useAccess = sc.ssoKind === "access" || sc.ssoKind === "both";
  const useOidc = sc.ssoKind === "oidc" || sc.ssoKind === "both";

  const answers: Answers = {
    ...noAnswers("erga.example.com"),
    where: sc.where,
    account: sc.account,
    profile: sc.profile,
    region: sc.region,
    egress: sc.egress,
    branch: sc.branch,
    signIn: sc.signIn,
    team: sc.signIn === "sso" && useAccess ? sc.team : "",
    aud: sc.signIn === "sso" && useAccess ? sc.aud : "",
    issuer: sc.signIn === "sso" && useOidc ? sc.issuer : "",
    client: sc.signIn === "sso" && useOidc ? sc.client : "",
    recheckHours: sc.recheckHours,
    agents: sc.agents,
    pages: sc.pages,
    deploys: sc.deploys,
    auto: sc.auto,
    remote: sc.remote,
    keep: sc.keepAda ? [{ login: "ada", email: "ada@example.com" }] : [],
    given,
  };

  const entrySsoStr =
    sc.entrySso === "none"
      ? undefined
      : sc.entrySso === "access-empty-aud"
        ? JSON.stringify({ access: { team: "acme" } })
        : sc.entrySso === "access-same"
          ? JSON.stringify({ access: { team: "acme", aud: "a".repeat(64) } })
          : sc.entrySso === "access-hours"
            ? JSON.stringify({ access: { team: "acme", aud: "a".repeat(64), hours: 8 } })
            : sc.entrySso === "access-other-team"
              ? JSON.stringify({ access: { team: "other", aud: "c".repeat(64) } })
              : JSON.stringify({
                  oidc: {
                    issuer: "https://idp.example.com",
                    authorize: "https://idp.example.com/auth",
                    token: "https://idp.example.com/tok",
                    client: "client-1",
                  },
                });

  const choices =
    sc.choicesCount === 0
      ? []
      : sc.choicesCount === 1
        ? [{ id: "acc1", name: "Main" }]
        : [
            { id: "acc1", name: "Main" },
            { id: "acc2", name: "acc1" },
          ];

  const live =
    sc.liveState === "null"
      ? null
      : sc.liveState === "unhealthy"
        ? { version: "aaaaaaaaaaaa", healthy: false, signIn: "ok" as const }
        : sc.liveState === "behind-pages"
          ? { version: "aaaaaaaaaaaa", healthy: true, signIn: "ok" as const, pages: "shared", sso: entrySsoStr ?? "" }
          : sc.liveState === "behind-sso"
            ? { version: "aaaaaaaaaaaa", healthy: true, signIn: "ok" as const, pages: sc.entryPages ?? "shared", sso: "" }
            : { version: "aaaaaaaaaaaa", healthy: true, signIn: "ok" as const, pages: sc.entryPages ?? "shared", sso: entrySsoStr ?? "" };

  const dedupAccounts: Account[] = [];
  const seenLogins = new Set<string>();
  for (const acc of sc.accounts) {
    if (seenLogins.has(acc.login)) continue;
    seenLogins.add(acc.login);
    dedupAccounts.push({ ...acc, emails: [...acc.emails] });
  }

  const seen: Seen = {
    ...nothingSeen,
    login: sc.loginState === "null" ? null : sc.loginState === "fail" ? { ok: false, why: "expired" } : { ok: true },
    choices,
    zones: ["example.com", "example-pages.com", "pages.example.com"],
    account: sc.choicesCount > 0 ? "acc1" : "",
    region: "us-east-1",
    taken: sc.taken,
    adopt: sc.adopt,
    app: sc.app,
    oidc:
      sc.oidcState === "null"
        ? null
        : sc.oidcState === "err"
          ? { why: "unreachable" }
          : { authorize: "https://idp.example.com/auth", token: "https://idp.example.com/tok" },
    live,
    admin: sc.admin,
    vars:
      sc.entryPages !== null
        ? {
            GITHUB_CLIENT_ID: "",
            ...(entrySsoStr ? { SSO: entrySsoStr } : {}),
            SERVER_DEFAULTS: sc.serverDefaultsRaw,
          }
        : null,
    deployer: sc.deployer,
    bound: sc.bound,
    terminal: sc.terminal,
    pages: sc.entryPages,
    tracks: sc.entryPages !== null ? { repo: answers.repo, branch: "main" } : null,
    entryAccount: sc.entryAccount,
    accounts: sc.admin ? dedupAccounts : null,
    keepable: sc.keepable,
    pagesAddress:
      sc.pagesAddr === "null"
        ? null
        : sc.pagesAddr === "complete"
          ? { record: true, route: true, taken: null }
          : sc.pagesAddr === "missing-dns"
            ? { record: false, route: true, taken: null }
            : { record: false, route: false, taken: "other-worker" },
    accessAud: sc.accessAud,
  };
  return { answers, seen };
}

function classifyMissingLines(lines: readonly string[]): string[] {
  return lines.map((l) => {
    if (l.startsWith("--host cloudflare or --host aws:")) return "where";
    if (l.startsWith("--team <name> (and optionally --aud")) return "sso-choice";
    if (l.startsWith("--team and --aud")) return "sso-both";
    if (l.startsWith("--team <name>:")) return "team";
    if (l.startsWith("For Cloudflare Access:")) return "access-steps";
    if (l.startsWith("--issuer <URL>:")) return "issuer";
    if (l.startsWith("--client <ID>:")) return "client";
    if (l.startsWith("--recheck-hours on AWS SSO is 1 to ")) return "alb-recheck-hours";
    if (l.startsWith("--recheck-hours")) return "recheck-hours";
    if (l.startsWith("--logout-param")) return "logout-param-access";
    if (l.startsWith("AWS SSO supports --agents off only")) return "alb-agents";
    if (l.startsWith("AWS SSO uses Erga's own two-zone network")) return "alb-egress";
    if (l.startsWith("--agent-service-url <origin>:")) return "agent-service-url";
    if (l.includes("with --embedded-agent service only")) return "idle-agent-service";
    if (l.includes("Route 53 domain")) return "aws-pages";
    if (l.includes("separate domain of the Cloudflare")) return "cf-pages";
    if (l.includes("with --sign-in sso only")) return "idle-sso";
    if (l.includes("with --host cloudflare only")) return l.startsWith("--keep") ? "idle-keep" : "idle-cf";
    if (l.includes("with --host aws only")) return "idle-aws";
    if (l.startsWith("--deploys cloud")) return "deploys";
    if (l.startsWith("--auto-deploy goes")) return "auto-local";
    return `other:${l}`;
  });
}

function makeBaseEntry(serverDefaultsRaw: string): CloudflareEntry {
  return {
    host: "erga.example.com",
    repo: "github.com/example/erga",
    branch: "main",
    account: "0123456789abcdef0123456789abcdef",
    worker: "erga-example-com",
    database: "erga-example-com",
    subdomain: "acme",
    app: { kind: "domain", zoneName: "example.com", hostname: "erga.example.com" },
    pages: { kind: "zone", zoneName: "example-pages.com" },
    vars: { GITHUB_CLIENT_ID: "gh1", SERVER_DEFAULTS: serverDefaultsRaw, CUSTOM_VAR: "keep-me" },
  };
}

function driveFlow(kind: "real" | "toy", sc: FlowScenario, observe: (cp: string, v: unknown) => void): void {
  const { answers: initial, seen } = buildAnswersAndSeen(sc);

  let cur = initial;
  let stabilized = false;
  let finalState: unknown = null;
  let stepsTaken = 0;
  for (let i = 0; i < 5; i++) {
    stepsTaken++;
    const next = kind === "real" ? flowStep(cur, seen) : toyFlowStep(cur, seen);
    cur = next.answers;
    finalState = kind === "real" ? projectState(next.state as ReturnType<typeof stateOf>) : next.state;
    if (!next.look) {
      stabilized = true;
      break;
    }
  }
  const at = (finalState as { at: string }).at;
  observe("reach", `state:${at}`);
  if (!stabilized) observe("reach", "oscillated");

  const missCodes = kind === "real" ? classifyMissingLines(missing(cur)) : toyMissingCodes(cur);
  const change = kind === "real" ? changeOf(cur, seen) : toyChangeOf(cur, seen);
  const keeps = kind === "real" ? keepsOf(cur, seen) : toyKeepsOf(cur, seen);
  const dep = kind === "real" ? deployerOf(cur, seen) : toyDeployerOf(cur, seen);
  const pOf = kind === "real" ? pagesOf(cur) : toyPagesOf(cur);
  const pProb = kind === "real" ? Boolean(pagesProblem(cur, seen.zones)) : Boolean(toyPagesProblem(cur, seen.zones));
  const zone = kind === "real" ? zoneOf(cur.host, seen.zones) : toyZoneOf(cur.host, seen.zones);
  const moved =
    kind === "real"
      ? movedEntry(makeBaseEntry(sc.serverDefaultsRaw), cur, { vars: ["SERVER_DEFAULTS", "GITHUB_CLIENT_ID"], pages: "example-pages.com" })
      : toyMovedEntry(makeBaseEntry(sc.serverDefaultsRaw), cur, {
          vars: ["SERVER_DEFAULTS", "GITHUB_CLIENT_ID"],
          pages: "example-pages.com",
        });

  observe("flow", {
    stabilized,
    stepsTaken: Math.min(stepsTaken, 5),
    finalState,
    finalAccount: cur.account,
    finalAud: cur.aud,
    finalRecheckHours: cur.recheckHours,
    finalPages: cur.pages,
    missCodes,
    change,
    keepsRows: keeps.rows,
    keepsBy: keeps.by,
    keepsHasProblem: "problem" in keeps ? keeps.problem !== null : keeps.hasProblem,
    deployer: dep,
    pagesOf: pOf,
    hasPagesProblem: pProb,
    zone,
    movedDefaults: moved.vars.SERVER_DEFAULTS,
    movedHasSubdomain: "subdomain" in moved,
    movedCustomPreserved: moved.vars.CUSTOM_VAR === "keep-me",
  });

  if (kind === "real") {
    const pt = planText(cur, seen);
    const mt = moveText(cur, seen, { worker: "erga-example-com", again: "bun erga setup erga.example.com" });
    const chk = checksOf(cur, seen);
    const accName = accountName(cur, seen);
    const dtNew = deploysText(cur, "erga-example-com", "its setup page", false);
    const dtRuns = deploysText(cur, "erga-example-com", "its Deploy page", true);
    const atOff = autoText("off", cur.branch);
    const atRel = autoText("releases", cur.branch);
    const atCom = autoText("commits", cur.branch);
    const ltBoth = lacksText("pages.example.com", "erga-example-com", { record: false, route: false });
    const ltRec = lacksText("pages.example.com", "erga-example-com", { record: false, route: true });
    const ltRoute = lacksText("pages.example.com", "erga-example-com", { record: true, route: false });
    const acTxt = accountsText(cur, seen, "bun erga setup erga.example.com");

    observe("text_checks", {
      planMatchesHost:
        cur.where === "aws"
          ? pt[0]!.includes("AWS account") && pt.some((l) => l.includes("AWS bills it"))
          : pt[0]!.includes("Cloudflare account") && pt.some((l) => l.includes("$5 a month")),
      checksMatch:
        cur.where === "aws" ? chk[0]!.includes("Signed in to AWS") && chk[1]!.includes("Route 53") : chk[0] === "Signed in to Cloudflare",
      freeLineMatch: seen.live?.version ? chk.length === 2 : chk.length === 3 && chk[2] === "erga.example.com is free",
      accNameOk:
        cur.where === "aws"
          ? accName === (seen.account || seen.choices.find((c) => c.id === cur.profile)?.name || "")
          : accName === (seen.choices.find((c) => c.id === cur.account)?.name ?? cur.account),
      deploysMatch:
        cur.deploys === "cloud" && cur.where === "aws"
          ? dtNew.includes("Lambda function") && dtRuns.includes("Lambda function")
          : cur.deploys === "cloud"
            ? dtNew.includes("erga-example-com-deployer") && dtRuns.includes("its Deploy page")
            : dtNew.includes("no deployer"),
      autoTextOk: atOff.includes("auto-deploy is off") && atRel.includes("vX.Y.Z") && atCom.includes(`commit of ${cur.branch}`),
      lacksTextOk:
        ltBoth === "no DNS record *.pages.example.com and no route *.pages.example.com/* to the Worker erga-example-com" &&
        ltRec === "no DNS record *.pages.example.com" &&
        ltRoute === "no route *.pages.example.com/* to the Worker erga-example-com",
      moveTextOk: mt[0]!.includes("erga.example.com runs, with an admin"),
      accountsTextOk: Array.isArray(acTxt),
    });
  }
}

const BASE_SC: FlowScenario = {
  where: "cloudflare",
  account: "acc1",
  profile: "default",
  region: "us-east-1",
  egress: "nat-instance",
  signIn: "",
  ssoKind: "access",
  team: "",
  aud: "",
  issuer: "",
  client: "",
  recheckHours: "",
  agents: "",
  pages: "example-pages.com",
  deploys: "local",
  auto: "",
  remote: false,
  terminal: true,
  givenSignIn: false,
  givenTeam: false,
  givenPages: false,
  givenAccount: false,
  givenBranch: false,
  givenEgress: false,
  branch: "main",
  keepAda: false,
  loginState: "ok",
  choicesCount: 1,
  adopt: null,
  taken: null,
  app: true,
  oidcState: "null",
  liveState: "ok",
  admin: false,
  entrySso: "none",
  entryPages: "example-pages.com",
  entryAccount: "acc1",
  accessAud: null,
  deployer: false,
  bound: false,
  keepable: true,
  pagesWorker: false,
  pagesAddr: "null",
  accounts: [{ login: "ada", admin: true, sso: false, emails: ["ada@example.com"], keeps: null }],
  serverDefaultsRaw: '{"delete_docs_after_hours":24}',
};

defineOracle<FlowScenario, FlowScenario>({
  id: "deploy-own-flow-machine",
  owns: ["deploy/own/flow.ts", "deploy/own/plan.ts"],
  law: {
    id: "setup-flow-state-machine",
    statement:
      "deploy/own/flow.ts and plan.ts match the toy model in lockstep (including missing options), always stabilize without oscillating, intercept interactive remote states to terminal, protect admin instances, and format plan/move text consistently.",
    authority: "deploy/own/flow.ts, deploy/own/plan.ts",
  },
  arbitrary: Arbitrary.schema(FlowScenarioSchema),
  histories: {
    fixedSeeds: [707, 808],
    runs: 35,
    fixed: [
      {
        name: "oscillation-access-empty-aud-with-accessAud",
        enters: ["state:keep"],
        history: {
          ...BASE_SC,
          admin: true,
          entrySso: "access-empty-aud",
          entryPages: "example-pages.com",
          pages: "",
          accessAud: "b".repeat(64),
          pagesAddr: "complete",
          liveState: "ok",
        },
      },
      {
        name: "oscillation-entry-account-matches-choice-name",
        enters: ["state:done"],
        history: {
          ...BASE_SC,
          admin: true,
          choicesCount: 2,
          account: "",
          entryAccount: "acc1",
          liveState: "ok",
        },
      },
      {
        name: "malformed-server-defaults-array",
        enters: ["state:update"],
        history: { ...BASE_SC, serverDefaultsRaw: "[1,2]" },
      },
      {
        name: "login-state-direct",
        enters: ["state:login"],
        history: { ...BASE_SC, loginState: "fail", remote: false, terminal: true },
      },
      {
        name: "page-step-healthy-no-admin",
        enters: ["state:page"],
        history: { ...BASE_SC, entryPages: null },
      },
      {
        name: "login-and-remote-terminal",
        enters: ["state:terminal"],
        history: { ...BASE_SC, loginState: "fail", remote: true, terminal: false },
      },
      {
        name: "adopt-existing-worker",
        enters: ["state:adopt"],
        history: { ...BASE_SC, adopt: "erga-adopted" },
      },
      {
        name: "oidc-app-secret-step",
        enters: ["state:app"],
        history: {
          ...BASE_SC,
          signIn: "sso",
          ssoKind: "oidc",
          issuer: "https://idp.example.com",
          client: "client-1",
          pages: "example-pages.com",
          app: false,
          oidcState: "ok",
        },
      },
      {
        name: "build-step-unhealthy",
        enters: ["state:build"],
        history: { ...BASE_SC, liveState: "unhealthy" },
      },
      {
        name: "update-step-new-branch",
        enters: ["state:update"],
        history: { ...BASE_SC, givenBranch: true, branch: "verify" },
      },
      {
        name: "admin-keep-then-move-to-sso",
        enters: ["state:keep"],
        history: {
          ...BASE_SC,
          admin: true,
          signIn: "sso",
          ssoKind: "access",
          team: "acme",
          aud: "a".repeat(64),
          pages: "example-pages.com",
          givenSignIn: true,
          givenPages: true,
          keepAda: true,
          keepable: true,
        },
      },
      {
        name: "admin-cannot-move-pages-domain",
        enters: ["state:stop"],
        history: { ...BASE_SC, admin: true, entryPages: "example-pages.com", pages: "pages.example.com", givenPages: true },
      },
      {
        name: "admin-behind-sso-resumes-move",
        enters: ["state:move"],
        history: {
          ...BASE_SC,
          admin: true,
          entrySso: "access-same",
          entryPages: "example-pages.com",
          signIn: "sso",
          ssoKind: "access",
          team: "acme",
          aud: "a".repeat(64),
          pages: "example-pages.com",
          givenSignIn: true,
          liveState: "behind-sso",
        },
      },
      {
        // The hours of Access's session that setup wrote stay, in a run that names no sign-in: its setting is the same.
        name: "admin-instance-keeps-its-access-hours",
        enters: ["state:keep"],
        history: { ...BASE_SC, admin: true, entrySso: "access-hours", entryPages: "example-pages.com", pages: "example-pages.com" },
      },
      {
        name: "admin-cannot-switch-sso-team",
        enters: ["state:stop"],
        history: {
          ...BASE_SC,
          admin: true,
          entrySso: "access-other-team",
          entryPages: "example-pages.com",
          signIn: "sso",
          ssoKind: "access",
          team: "acme",
          aud: "a".repeat(64),
          pages: "example-pages.com",
          givenSignIn: true,
        },
      },
      {
        name: "pages-address-missing-dns",
        enters: ["state:pages"],
        history: {
          ...BASE_SC,
          admin: true,
          entryPages: "example-pages.com",
          pages: "example-pages.com",
          pagesAddr: "missing-dns",
        },
      },
      {
        name: "deployer-install-cloud-aws",
        enters: ["state:deployer"],
        history: {
          ...BASE_SC,
          where: "aws",
          admin: true,
          deploys: "cloud",
          auto: "releases",
          deployer: false,
          pages: "example-pages.com",
        },
      },
      {
        name: "stop-when-taken-and-aws-multi-profile",
        enters: ["state:stop"],
        history: { ...BASE_SC, where: "aws", profile: "", choicesCount: 2, recheckHours: "336", keepAda: true, auto: "commits" },
      },
      {
        name: "autofill-accessAud-and-single-account",
        enters: ["state:page"],
        history: {
          ...BASE_SC,
          account: "",
          signIn: "sso",
          ssoKind: "access",
          team: "acme",
          aud: "",
          pages: "example-pages.com",
          accessAud: "b".repeat(64),
          entryPages: null,
          givenTeam: true,
        },
      },
      {
        name: "idle-team-without-sso-and-aws-default-profile",
        enters: ["state:done"],
        history: {
          ...BASE_SC,
          where: "aws",
          profile: "",
          region: "",
          choicesCount: 0,
          admin: true,
          givenTeam: true,
          givenAccount: true,
        },
      },
      {
        name: "admin-move-sso-keeps-legacy-shared-pages",
        enters: ["state:move"],
        history: {
          ...BASE_SC,
          where: "cloudflare",
          account: "Main",
          signIn: "sso",
          ssoKind: "both",
          team: "acme",
          aud: "",
          issuer: "https://idp.example.com",
          client: "",
          recheckHours: "336",
          pages: "pages.example.com",
          deploys: "cloud",
          auto: "commits",
          givenSignIn: true,
          givenPages: false,
          admin: true,
          entrySso: "access-same",
          entryPages: "shared",
          entryAccount: "",
          liveState: "unhealthy",
          pagesAddr: "complete",
          accounts: [],
        },
      },
      {
        name: "admin-move-access-aud-keeps-legacy-shared-pages",
        enters: ["state:move"],
        history: {
          ...BASE_SC,
          where: "cloudflare",
          signIn: "sso",
          ssoKind: "access",
          team: "acme",
          aud: "",
          pages: "pages.example.com",
          givenSignIn: true,
          givenPages: false,
          admin: true,
          entrySso: "access-same",
          entryPages: "shared",
          pagesAddr: "complete",
          accounts: [{ login: "ada", admin: true, sso: true, emails: [], keeps: null }],
        },
      },
    ],
  },
  states: [
    "state:login",
    "state:terminal",
    "state:adopt",
    "state:app",
    "state:build",
    "state:update",
    "state:keep",
    "state:move",
    "state:pages",
    "state:deployer",
    "state:page",
    "state:done",
    "state:stop",
  ],
  measured: ["oscillated"],
  model: (sc) => {
    let observed: unknown = null;
    driveFlow("toy", sc, (cp, v) => {
      if (cp === "flow") observed = v;
    });
    return observed as Record<string, unknown>;
  },
  targets: [
    { name: "real", kind: "real", drive: (sc, observe) => driveFlow("real", sc, observe) },
    { name: "toy", kind: "toy", drive: (sc, observe) => driveFlow("toy", sc, observe) },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.filter((o) => o.checkpoint === "flow"),
  },
  check: (_sc, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "flow")?.value as Record<string, unknown>;
    if (!actual.stabilized) {
      return violation("setup-flow-state-machine", "flow", "step(answers, seen) failed to stabilize (infinite oscillation)", {
        actual: { stabilized: false, stepsTaken: actual.stepsTaken },
        expected: { stabilized: true },
      });
    }
    const parsedDefs = JSON.parse(String(actual.movedDefaults)) as Record<string, unknown>;
    if ("0" in parsedDefs) {
      return violation("setup-flow-state-machine", "flow", "movedEntry spread non-object SERVER_DEFAULTS into numeric keys", {
        actual: parsedDefs,
        expected: "object without numeric spread keys",
      });
    }
    const base = differs("setup-flow-state-machine", "flow", actual, expected);
    if (base) return base;
    const tc = trace.find((o) => o.checkpoint === "text_checks")?.value as Record<string, boolean> | undefined;
    if (tc) {
      for (const [k, v] of Object.entries(tc)) {
        if (!v)
          return violation("setup-flow-state-machine", "text_checks", `text helper contract failed: ${k}`, { actual: tc, expected: true });
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "oscillation-caught",
      law: "setup-flow-state-machine",
      history: "oscillation-access-empty-aud-with-accessAud",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "flow" ? { ...o, value: { ...(o.value as Record<string, unknown>), stabilized: false } } : o)),
    },
  ],
});

// ============================================================================
// Oracle 2: Open-Mode Setup Rejects Same-Zone / Unknown-Zone Pages Domains
// ============================================================================

const OpenDomainSchema = Schema.Struct({
  where: Schema.Literals(["cloudflare", "aws"]),
  caseKind: Schema.Literals(["distinct-zone", "same-zone-parent", "unknown-zone"]),
  appSub: Schema.Literals(["app", "erga", "notes"]),
});
type OpenDomain = typeof OpenDomainSchema.Type;

function domainCaseOf(plan: OpenDomain): { appHost: string; pages: string; zones: string[] } {
  const appHost = `${plan.appSub}.example.com`;
  const zones = ["example.com", "pages-host.example.net"];
  switch (plan.caseKind) {
    case "distinct-zone":
      return { appHost, pages: "pages-host.example.net", zones };
    case "same-zone-parent":
      return { appHost, pages: "example.com", zones };
    case "unknown-zone":
      return { appHost, pages: "unowned.example.org", zones };
  }
}

defineOracle<OpenDomain, OpenDomain, { accepted: boolean }>({
  id: "deploy.domain.separate-zone-open-setup",
  owns: ["deploy/own/plan.ts"],
  law: {
    id: "DEPLOY.DOMAIN.SEPARATE_ZONE_OPEN",
    statement:
      "Open-mode setup (`pagesProblem`) accepts a distinct registrable domain in the account's zones and rejects same-zone or unowned domains on both Cloudflare and AWS.",
    authority: "deploy/own/plan.ts",
  },
  arbitrary: Arbitrary.schema(OpenDomainSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 18,
    constructed: [
      {
        name: "distinct-zone-cf",
        enters: ["distinct-zone", "cloudflare"],
        build: () => ({ where: "cloudflare", caseKind: "distinct-zone", appSub: "app" }),
      },
      {
        name: "same-zone-aws",
        enters: ["same-zone-parent", "aws"],
        build: () => ({ where: "aws", caseKind: "same-zone-parent", appSub: "erga" }),
      },
      {
        name: "unknown-zone-cf",
        enters: ["unknown-zone", "cloudflare"],
        build: () => ({ where: "cloudflare", caseKind: "unknown-zone", appSub: "notes" }),
      },
    ],
  },
  states: ["distinct-zone", "same-zone-parent", "unknown-zone", "cloudflare", "aws"],
  reached: (plan) => [plan.caseKind, plan.where],
  determinism: true,
  model: (plan) => {
    const c = domainCaseOf(plan);
    return { accepted: specDocumentsDomain({ appHost: c.appHost, pagesDomain: c.pages, zones: c.zones }).accepted };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const c = domainCaseOf(plan);
        const a = { ...noAnswers(c.appHost), where: plan.where, signIn: "" as const, pages: c.pages };
        const problem = pagesProblem(a, c.zones);
        observe("accepted", problem === null);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const c = domainCaseOf(plan);
        observe("accepted", specDocumentsDomain({ appHost: c.appHost, pagesDomain: c.pages, zones: c.zones }).accepted);
      },
    },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.find((o) => o.checkpoint === "accepted")?.value,
  },
  check: (_plan, trace, expected) =>
    differs("DEPLOY.DOMAIN.SEPARATE_ZONE_OPEN", "accepted", trace.find((o) => o.checkpoint === "accepted")?.value, expected.accepted) ??
    pass,
  calibrations: [
    {
      name: "catches-same-zone-accepted",
      law: "DEPLOY.DOMAIN.SEPARATE_ZONE_OPEN",
      history: "same-zone-aws",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "accepted" ? { ...o, value: true } : o)),
    },
    {
      name: "catches-distinct-zone-rejected",
      law: "DEPLOY.DOMAIN.SEPARATE_ZONE_OPEN",
      history: "distinct-zone-cf",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "accepted" ? { ...o, value: false } : o)),
    },
  ],
});

// ============================================================================
// Oracle 3: Setup Rejects Every Same-Registrable-Domain Configuration
// ============================================================================

const DomainRuleSchema = Schema.Struct({
  where: Schema.Literals(["cloudflare", "aws"]),
  signIn: Schema.Literals(["", "sso"]),
  suffixKind: Schema.Literals(["single-label", "multi-label-co-uk", "multi-label-com-au"]),
});
type DomainRule = typeof DomainRuleSchema.Type;

interface DomainRuleObs {
  readonly childSubdomainRejected: boolean;
  readonly siblingSubdomainRejected: boolean;
  readonly parentDomainRejected: boolean;
  readonly exactHostRejected: boolean;
  readonly defaultNotSameSite: boolean;
  readonly distinctDomainAccepted: boolean;
}

function suffixDomains(kind: DomainRule["suffixKind"]): { app: string; base: string; distinct: string } {
  switch (kind) {
    case "single-label":
      return { app: "erga.example.com", base: "example.com", distinct: "example-pages.net" };
    case "multi-label-co-uk":
      return { app: "erga.corp.co.uk", base: "corp.co.uk", distinct: "pages-corp.co.uk" };
    case "multi-label-com-au":
      return { app: "erga.org.com.au", base: "org.com.au", distinct: "pages-org.com.au" };
  }
}

defineOracle<DomainRule, DomainRule, DomainRuleObs>({
  id: "deploy.domain.rejects-same-registrable-domain-everywhere",
  owns: ["deploy/own/plan.ts"],
  law: {
    id: "DEPLOY.DOMAIN.SEPARATE_REGISTRABLE",
    statement:
      "Setup requires the documents' domain to be a separate registrable domain from the app and rejects every same-site configuration (child pages.<app>, sibling pages.<base>, parent <base>, exact host, multi-label eTLD+1 siblings, and same-site defaults) across both Cloudflare and AWS in both OAuth and SSO modes.",
    authority: "deploy/own/plan.ts",
  },
  arbitrary: Arbitrary.schema(DomainRuleSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 12,
    constructed: [
      {
        name: "aws-sso-single-label",
        enters: ["aws", "sso", "single-label"],
        build: () => ({ where: "aws", signIn: "sso", suffixKind: "single-label" }),
      },
      {
        name: "aws-sso-multi-label-co-uk",
        enters: ["aws", "sso", "multi-label-co-uk"],
        build: () => ({ where: "aws", signIn: "sso", suffixKind: "multi-label-co-uk" }),
      },
      {
        name: "cf-open-multi-label-com-au",
        enters: ["cloudflare", "open", "multi-label-com-au"],
        build: () => ({ where: "cloudflare", signIn: "", suffixKind: "multi-label-com-au" }),
      },
    ],
  },
  states: ["aws", "cloudflare", "sso", "open", "single-label", "multi-label-co-uk", "multi-label-com-au"],
  reached: (plan) => [plan.where, plan.signIn || "open", plan.suffixKind],
  determinism: true,
  model: () => ({
    childSubdomainRejected: true,
    siblingSubdomainRejected: true,
    parentDomainRejected: true,
    exactHostRejected: true,
    defaultNotSameSite: true,
    distinctDomainAccepted: true,
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const d = suffixDomains(plan.suffixKind);
        const zones = [d.base, d.distinct];
        observe("obs", {
          childSubdomainRejected: !specDocumentsDomain({ appHost: d.app, pagesDomain: `pages.${d.app}`, zones }).accepted,
          siblingSubdomainRejected: !specDocumentsDomain({ appHost: d.app, pagesDomain: `pages.${d.base}`, zones }).accepted,
          parentDomainRejected: !specDocumentsDomain({ appHost: d.app, pagesDomain: d.base, zones }).accepted,
          exactHostRejected: !specDocumentsDomain({ appHost: d.app, pagesDomain: d.app, zones }).accepted,
          defaultNotSameSite: !specDocumentsDomain({ appHost: d.app, pagesDomain: "shared", zones }).accepted,
          distinctDomainAccepted: specDocumentsDomain({ appHost: d.app, pagesDomain: d.distinct, zones }).accepted,
        } satisfies DomainRuleObs);
      },
    },
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const d = suffixDomains(plan.suffixKind);
        const zones = [d.base, d.distinct];
        const baseAns = { ...noAnswers(d.app), where: plan.where, signIn: plan.signIn };
        const checkRejected = (pages: string) => pagesProblem({ ...baseAns, pages }, zones) !== null;
        const awsSsoDefault = pagesOf({ ...noAnswers(d.app), where: "aws", signIn: "sso", pages: "" });
        const awsSsoChildRejected =
          pagesProblem({ ...noAnswers(d.app), where: "aws", signIn: "sso", pages: `pages.${d.app}` }, zones) !== null;
        const awsSsoSiblingRejected =
          pagesProblem({ ...noAnswers(d.app), where: "aws", signIn: "sso", pages: `pages.${d.base}` }, zones) !== null;

        observe("obs", {
          childSubdomainRejected: checkRejected(`pages.${d.app}`) && awsSsoChildRejected,
          siblingSubdomainRejected: checkRejected(`pages.${d.base}`) && awsSsoSiblingRejected,
          parentDomainRejected: checkRejected(d.base),
          exactHostRejected: checkRejected(d.app),
          defaultNotSameSite: awsSsoDefault === "" && pagesOf(baseAns) !== "shared",
          distinctDomainAccepted: pagesProblem({ ...baseAns, pages: d.distinct }, zones) === null,
        } satisfies DomainRuleObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("DEPLOY.DOMAIN.SEPARATE_REGISTRABLE", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-sibling-subdomain-accepted",
      law: "DEPLOY.DOMAIN.SEPARATE_REGISTRABLE",
      history: "aws-sso-single-label",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as DomainRuleObs), siblingSubdomainRejected: false } } : o
        ),
    },
    {
      name: "catches-multi-label-etld-sibling-accepted",
      law: "DEPLOY.DOMAIN.SEPARATE_REGISTRABLE",
      history: "aws-sso-multi-label-co-uk",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as DomainRuleObs), childSubdomainRejected: false } } : o)),
    },
  ],
});
