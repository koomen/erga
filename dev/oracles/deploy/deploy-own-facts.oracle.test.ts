// Erga Oracles for Setup Plan Parsers & Facts Observation:
//   - deploy/own/plan.ts
//   - deploy/own/facts.ts

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Effect, Schema } from "effect";
import type { AwsEntry, CloudflareEntry } from "../../../deploy/cli/config.ts";
import { decodeSpec } from "../../../deploy/deployer/spec.ts";
import { Cloudflare } from "../../../deploy/hosts/cloudflare/deployer/cloudflare-api.ts";
import { WORKER_TAG } from "../../../deploy/hosts/cloudflare/deployer/cloudflare.ts";
import { DEPLOYER_TAG, deployerName } from "../../../deploy/hosts/cloudflare/deployer.ts";
import { addressOf, entryFacts, liveOf, observe as observeFacts, signInOf } from "../../../deploy/own/facts.ts";
import {
  type Answers,
  albHours,
  callbackOf,
  defaultsOf,
  namesOf,
  noAnswers,
  parseAnswer,
  parseKeep,
  setupEntry,
  ssoAnswers,
  ssoSetting,
  stackOf,
  varsOf,
  zoneOf,
} from "../../../deploy/own/plan.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import "./own-store-root.ts";
import "./own-browser-remove-first.ts";

// ================================================================ 1. Plan Parsers & Pure Plan Helpers

const ParseHistorySchema = Schema.Struct({
  valid: Schema.Boolean,
  branchCase: Schema.Literals(["main", "release/v1.0", "a..b", "../evil", ".hidden", "_under", "a".repeat(201), "a".repeat(200)]),
  keepCase: Schema.Literals(["Ada=Ada@Example.com", "bad=a=b@example.com", "-bad=a@example.com", "ada=not-an-email"]),
  recheckHours: Schema.Literals(["1", "24", "720", "721", "0", "-1", "abc"]),
  team: Schema.Literals(["Acme.cloudflareaccess.com", "my-team", "-bad", ""]),
  issuer: Schema.Literals(["https://idp.example.com/", "http://insecure.example.com", "https://idp.example.com/a/b"]),
  egress: Schema.Literals(["nat-instance", "nat-gateway", "vpc-0123abcd/subnet-4567ef01", "invalid"]),
  where: Schema.Literals(["cloudflare", "aws"]),
  ssoMode: Schema.Literals(["none", "access", "oidc"]),
  withOidcEnd: Schema.Boolean,
  pagesVal: Schema.Literals(["example-pages.com", "pages.example.net"]),
  hasSubdomain: Schema.Boolean,
});
type ParseHistory = typeof ParseHistorySchema.Type;

type ParseModel = {
  branchValid: boolean;
  keepValid: boolean;
  hoursValid: boolean;
  teamValid: boolean;
  issuerValid: boolean;
  egressValid: boolean;
};

defineOracle<ParseHistory, ParseHistory, ParseModel>({
  id: "deploy-own-plan-parsers",
  owns: ["deploy/own/plan.ts"],
  law: {
    id: "plan-parser-contracts",
    statement:
      "parseAnswer (all 17 keys), parseKeep, zoneOf, ssoAnswers, ssoSetting, varsOf, namesOf, and setupEntry validate inputs strictly, pick longest matching zone, and align with decodeSpec.",
    authority: "deploy/own/plan.ts, deploy/deployer/spec.ts",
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
          recheckHours: "720",
          team: "Acme.cloudflareaccess.com",
          issuer: "https://idp.example.com/",
          egress: "vpc-0123abcd/subnet-4567ef01",
          where: "cloudflare",
          ssoMode: "access",
          withOidcEnd: false,
          pagesVal: "example-pages.com",
          hasSubdomain: true,
        },
      },
      {
        name: "adversarial-branch-201-chars",
        enters: ["branch:rejected"],
        history: {
          valid: true,
          branchCase: "a".repeat(201),
          keepCase: "bad=a=b@example.com",
          recheckHours: "721",
          team: "-bad",
          issuer: "http://insecure.example.com",
          egress: "invalid",
          where: "aws",
          ssoMode: "oidc",
          withOidcEnd: true,
          pagesVal: "pages.example.net",
          hasSubdomain: false,
        },
      },
      {
        name: "valid-all-parsers",
        enters: ["branch:accepted"],
        history: {
          valid: true,
          branchCase: "release/v1.0",
          keepCase: "Ada=Ada@Example.com",
          recheckHours: "24",
          team: "my-team",
          issuer: "https://idp.example.com/a/b",
          egress: "nat-gateway",
          where: "cloudflare",
          ssoMode: "oidc",
          withOidcEnd: true,
          pagesVal: "example-pages.com",
          hasSubdomain: false,
        },
      },
    ],
  },
  states: ["branch:accepted", "branch:rejected"],
  model: (h) => ({
    branchValid: h.branchCase === "main" || h.branchCase === "release/v1.0" || h.branchCase === "a".repeat(200),
    keepValid: h.keepCase === "Ada=Ada@Example.com",
    hoursValid: h.recheckHours === "1" || h.recheckHours === "24" || h.recheckHours === "720",
    teamValid: h.team === "Acme.cloudflareaccess.com" || h.team === "my-team",
    issuerValid: h.issuer.startsWith("https://"),
    egressValid: h.egress !== "invalid",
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
                  account: "0123456789abcdef0123456789abcdef",
                  worker: "erga-example",
                  database: "erga-example",
                  app: { kind: "domain", zoneName: "example.com", hostname: "erga.example.com" },
                  pages: { kind: "zone", zoneName: "pages.example.com" },
                },
                settings: {},
                secrets: [],
              })
            )
          );
          specAccepted = decoded._tag === "Success";
        }

        // Exercise ALL 17 keys of parseAnswer (valid & invalid)
        const all17Ok =
          "value" in parseAnswer("host", "Erga.Example.COM") &&
          !("value" in parseAnswer("host", "not a host")) &&
          "value" in parseAnswer("repo", "github.com/example/erga") &&
          !("value" in parseAnswer("repo", "-bad")) &&
          "value" in parseAnswer("where", "Cloudflare") &&
          "value" in parseAnswer("where", "AWS") &&
          !("value" in parseAnswer("where", "gcp")) &&
          "value" in parseAnswer("account", "A".repeat(32)) &&
          "value" in parseAnswer("account", "My Account") &&
          !("value" in parseAnswer("account", "")) &&
          "value" in parseAnswer("profile", "dev@work") &&
          !("value" in parseAnswer("profile", "bad space")) &&
          "value" in parseAnswer("region", "us-west-2") &&
          !("value" in parseAnswer("region", "mars-1")) &&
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
          !("value" in parseAnswer("pages", "bad"));

        // Longest-match zoneOf
        const zoneLongest =
          zoneOf("a.sub.example.com", ["example.com", "sub.example.com"]) === "sub.example.com" &&
          zoneOf("sub.example.com", ["example.com", "sub.example.com"]) === "sub.example.com" &&
          zoneOf("other.net", ["example.com", "sub.example.com"]) === null;

        // ssoSetting, ssoAnswers, varsOf, namesOf, setupEntry
        const ans: Answers = {
          ...noAnswers("erga.example.com"),
          where: h.where,
          account: "0123456789abcdef0123456789abcdef",
          signIn: h.ssoMode === "none" ? "" : "sso",
          team: h.ssoMode === "access" ? "acme" : "",
          aud: h.ssoMode === "access" ? "a".repeat(64) : "",
          issuer: h.ssoMode === "oidc" ? "https://idp.example.com" : "",
          client: h.ssoMode === "oidc" ? "cli-1" : "",
          pages: h.pagesVal,
        };
        const oidc = {
          authorize: "https://idp.example.com/auth",
          token: "https://idp.example.com/tok",
          ...(h.withOidcEnd ? { end: "https://idp.example.com/end" } : {}),
        };
        const setting = ssoSetting(ans, oidc);
        const backAns = ssoAnswers(setting ?? undefined);
        const badBack = ssoAnswers("{bad");
        const emptyBack = ssoAnswers(undefined);
        const vars = varsOf(ans, "gh-1", oidc);
        const nDefault = namesOf("erga.example.com");
        const nCustom = namesOf("erga.example.com", { worker: "w-custom", database: "db-custom" });
        const entry = setupEntry(
          { ...ans, where: "cloudflare" },
          {
            zones: ["example.com", "example-pages.com", "pages.example.net"],
            subdomain: h.hasSubdomain ? "acme" : null,
            github: "gh-1",
            oidc,
          }
        );

        const k = parseKeep(h.keepCase);
        const d = parseAnswer("recheckHours", h.recheckHours);
        const t = parseAnswer("team", h.team);
        const iss = parseAnswer("issuer", h.issuer);
        const eg = parseAnswer("egress", h.egress);
        observe("parsed", {
          branchAccepted: "value" in b,
          specAccepted,
          all17Ok,
          zoneLongest,
          keepAccepted: "value" in k,
          hoursAccepted: "value" in d,
          // The load balancer's session: the hours that the run names, else its longest (7 days).
          albHoursOk:
            albHours({ recheckHours: "" }) === 168 && (!("value" in d) || albHours({ recheckHours: d.value }) === Number(h.recheckHours)),
          teamAccepted: "value" in t,
          issuerAccepted: "value" in iss,
          issuerNoTrailingSlash: "value" in iss ? !iss.value.endsWith("/") : true,
          egressAccepted: "value" in eg,
          settingNullCorrect: (h.ssoMode === "none" || h.where === "aws") === (setting === null),
          ssoRoundtripOk:
            setting === null
              ? Object.keys(backAns).length === 0
              : h.ssoMode === "access"
                ? backAns.signIn === "sso" && backAns.team === "acme" && backAns.aud === "a".repeat(64)
                : backAns.signIn === "sso" && backAns.issuer === "https://idp.example.com" && backAns.client === "cli-1",
          badSsoEmpty: Object.keys(badBack).length === 0 && Object.keys(emptyBack).length === 0,
          varsOk:
            vars.GITHUB_CLIENT_ID === (h.ssoMode === "none" ? "gh-1" : "") && vars.SERVER_DEFAULTS === JSON.stringify(defaultsOf(ans)),
          namesOk:
            nDefault.worker === "erga-example-com" &&
            nDefault.bucket === "erga-example-com-files" &&
            nCustom.worker === "w-custom" &&
            nCustom.database === "db-custom" &&
            stackOf(ans) === "erga-example-com" &&
            callbackOf("erga.example.com").startsWith("https://erga.example.com/"),
          entryOk: entry.host === "erga.example.com" && entry.pages.kind === "zone",
        });
      },
    },
  ],
  check: (h, trace, expected) => {
    const p = trace.find((o) => o.checkpoint === "parsed")?.value as Record<string, boolean>;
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
      !p.settingNullCorrect ||
      !p.ssoRoundtripOk ||
      !p.badSsoEmpty ||
      !p.varsOk ||
      !p.namesOk ||
      !p.entryOk ||
      p.keepAccepted !== expected.keepValid ||
      p.hoursAccepted !== expected.hoursValid ||
      !p.albHoursOk ||
      p.teamAccepted !== expected.teamValid ||
      p.issuerAccepted !== expected.issuerValid ||
      !p.issuerNoTrailingSlash ||
      p.egressAccepted !== expected.egressValid
    ) {
      return violation("plan-parser-contracts", "parsed", "plan parser/helper contract mismatch", { actual: p, expected });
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
  ],
});

// ================================================================ 2. Facts Observation (`deploy/own/facts.ts`)

const FactsHistorySchema = Schema.Struct({
  loginOk: Schema.Boolean,
  workerKind: Schema.Literals(["none", "ours", "foreign", "adopt"]),
  hasDnsRecord: Schema.Boolean,
  hasAdmin: Schema.Boolean,
  hasDeployer: Schema.Boolean,
  hasBound: Schema.Boolean,
  hasPagesWorker: Schema.Boolean,
  hasAccessApp: Schema.Boolean,
  ssoMode: Schema.Literals(["none", "access", "oidc"]),
  accountsApiErr: Schema.Boolean,
  accountMatches: Schema.Boolean,
  liveKind: Schema.Literals(["healthy-match", "healthy-sso-drift", "healthy-gh-drift", "unhealthy", "no-deployment"]),
  pagesVarKind: Schema.Literals(["domain", "shared", "none"]),
});
type FactsHistory = typeof FactsHistorySchema.Type;

defineOracle<FactsHistory, FactsHistory>({
  id: "deploy-own-facts",
  owns: ["deploy/own/facts.ts"],
  law: {
    id: "facts-observation-contract",
    statement:
      "observe(), signInOf(), entryFacts(), liveOf(), and addressOf() report login failures, worker adoption, taken addresses, live health/signIn/pages drift, bindings, deployer, and Access AUD accurately.",
    authority: "deploy/own/facts.ts",
  },
  arbitrary: Arbitrary.schema(FactsHistorySchema),
  histories: {
    fixedSeeds: [1111, 1212],
    runs: 25,
    fixed: [
      {
        name: "facts-ours-with-admin-and-access-aud",
        enters: ["facts:ours", "facts:access-aud"],
        history: {
          loginOk: true,
          workerKind: "ours",
          hasDnsRecord: false,
          hasAdmin: true,
          hasDeployer: true,
          hasBound: true,
          hasPagesWorker: true,
          hasAccessApp: true,
          ssoMode: "access",
          accountsApiErr: false,
          accountMatches: true,
          liveKind: "healthy-match",
          pagesVarKind: "domain",
        },
      },
      {
        name: "facts-adopt-and-gh-drift",
        enters: ["facts:adopt"],
        history: {
          loginOk: true,
          workerKind: "adopt",
          hasDnsRecord: false,
          hasAdmin: false,
          hasDeployer: false,
          hasBound: false,
          hasPagesWorker: false,
          hasAccessApp: false,
          ssoMode: "none",
          accountsApiErr: false,
          accountMatches: true,
          liveKind: "healthy-gh-drift",
          pagesVarKind: "shared",
        },
      },
      {
        name: "facts-login-failed",
        enters: ["facts:login-failed"],
        history: {
          loginOk: false,
          workerKind: "none",
          hasDnsRecord: true,
          hasAdmin: false,
          hasDeployer: false,
          hasBound: false,
          hasPagesWorker: false,
          hasAccessApp: false,
          ssoMode: "none",
          accountsApiErr: false,
          accountMatches: true,
          liveKind: "no-deployment",
          pagesVarKind: "none",
        },
      },
      {
        name: "facts-foreign-worker-taken",
        enters: ["facts:taken"],
        history: {
          loginOk: true,
          workerKind: "foreign",
          hasDnsRecord: false,
          hasAdmin: false,
          hasDeployer: false,
          hasBound: false,
          hasPagesWorker: false,
          hasAccessApp: false,
          ssoMode: "none",
          accountsApiErr: false,
          accountMatches: true,
          liveKind: "unhealthy",
          pagesVarKind: "none",
        },
      },
      {
        name: "facts-oidc-and-account-miss",
        enters: ["facts:ours"],
        history: {
          loginOk: true,
          workerKind: "ours",
          hasDnsRecord: false,
          hasAdmin: false,
          hasDeployer: false,
          hasBound: false,
          hasPagesWorker: false,
          hasAccessApp: false,
          ssoMode: "oidc",
          accountsApiErr: false,
          accountMatches: true,
          liveKind: "healthy-match",
          pagesVarKind: "domain",
        },
      },
    ],
  },
  states: ["facts:ours", "facts:adopt", "facts:taken", "facts:login-failed", "facts:access-aud"],
  model: (h) => {
    const loggedIn = h.loginOk && !h.accountsApiErr;
    const matched = loggedIn && h.accountMatches;
    return {
      loginOk: loggedIn,
      adopted: matched && h.workerKind === "adopt",
      taken: matched && (h.workerKind === "foreign" || (h.workerKind !== "adopt" && h.hasDnsRecord)),
      hasAccessAud: matched && h.ssoMode === "access" && h.hasAccessApp,
      oursDetails:
        matched && (h.workerKind === "ours" || h.workerKind === "adopt")
          ? {
              bound: h.hasBound,
              deployer: h.hasDeployer,
              admin: h.hasAdmin,
              heldSecret: true,
              liveVersion: h.liveKind === "no-deployment" ? null : "aaaaaaaaaaaa",
              liveHealthy: h.liveKind !== "no-deployment" && h.liveKind !== "unhealthy",
              livePages: h.liveKind === "no-deployment" ? null : h.pagesVarKind === "domain" ? "pages.example.com" : null,
            }
          : null,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const dir = mkdtempSync(join(tmpdir(), "erga-facts-oracle-"));
        try {
          const accId = "0123456789abcdef0123456789abcdef";
          const defaultWorker = "erga-example-com";
          const adoptWorker = "adopted-erga";
          const activeWorker = h.workerKind === "adopt" ? adoptWorker : defaultWorker;
          const a: Answers = {
            ...noAnswers("erga.example.com"),
            where: "cloudflare",
            account: h.accountMatches ? accId : "ffffffffffffffffffffffffffffffff",
            signIn: h.ssoMode === "none" ? "" : "sso",
            team: h.ssoMode === "access" ? "acme" : "",
            issuer: h.ssoMode === "oidc" ? "https://idp.example.com" : "",
            client: h.ssoMode === "oidc" ? "cli-1" : "",
            pages: h.ssoMode === "none" ? "shared" : "pages.example.com",
          };
          const oidcEps = h.ssoMode === "oidc" ? { authorize: "https://idp.example.com/auth", token: "https://idp.example.com/tok" } : null;
          const wantVars = varsOf(a, "gh-want", oidcEps);
          const liveVars: Record<string, string> = {
            ERGA_VERSION: "aaaaaaaaaaaa",
            SSO: h.liveKind === "healthy-sso-drift" ? '{"access":{"team":"wrong","aud":"x"}}' : (wantVars.SSO ?? ""),
            GITHUB_CLIENT_ID: h.liveKind === "healthy-gh-drift" ? "gh-other" : (wantVars.GITHUB_CLIENT_ID ?? ""),
            ...(h.pagesVarKind === "domain"
              ? { PAGES_DOMAIN: "pages.example.com" }
              : h.pagesVarKind === "shared"
                ? { PAGES_HOST: "app-pages.acme.workers.dev" }
                : {}),
          };

          const mockFetch = async (input: Request | string | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            const p = url.pathname;
            if (p.endsWith("/.well-known/openid-configuration")) {
              return Response.json({
                issuer: "https://idp.example.com",
                authorization_endpoint: "https://idp.example.com/auth",
                token_endpoint: "https://idp.example.com/tok",
              });
            }
            if (p.endsWith("/accounts")) {
              return h.accountsApiErr
                ? Response.json({ success: false, errors: [{ message: "denied" }] }, { status: 403 })
                : Response.json({ success: true, result: [{ id: accId, name: "Main" }] });
            }
            if (p.endsWith("/zones")) {
              return Response.json({
                success: true,
                result: [
                  { id: "z1", name: "example.com" },
                  { id: "z2", name: "pages.example.com" },
                ],
              });
            }
            if (p.endsWith("/workers/subdomain")) return Response.json({ success: true, result: { subdomain: "acme" } });
            if (p.endsWith("/workers/scripts")) {
              const scripts: Array<{ id: string; tags?: string[] }> = [];
              if (h.workerKind === "ours") scripts.push({ id: defaultWorker, tags: [WORKER_TAG] });
              if (h.workerKind === "foreign") scripts.push({ id: defaultWorker, tags: [] });
              if (h.workerKind === "adopt") scripts.push({ id: adoptWorker, tags: [WORKER_TAG] });
              if (h.hasDeployer) scripts.push({ id: deployerName(activeWorker), tags: [DEPLOYER_TAG] });
              if (h.hasPagesWorker) scripts.push({ id: `${activeWorker}-pages`, tags: [WORKER_TAG] });
              return Response.json({ success: true, result: scripts });
            }
            if (p.endsWith("/workers/domains")) {
              const doms = h.workerKind === "adopt" ? [{ hostname: "erga.example.com", service: adoptWorker }] : [];
              return Response.json({ success: true, result: doms });
            }
            if (p.includes("/dns_records")) {
              return Response.json({
                success: true,
                result: h.hasDnsRecord ? [{ type: "A", content: "192.0.2.1" }] : [],
              });
            }
            if (p.endsWith(`/workers/scripts/${activeWorker}/settings`)) {
              return Response.json({
                success: true,
                result: {
                  bindings: [
                    { type: "secret_text", name: "SESSION_SECRET" },
                    ...(h.hasBound ? [{ type: "service", name: "DEPLOYER" }] : []),
                    { type: "d1", name: "DB", database_id: "db-1" },
                  ],
                },
              });
            }
            if (p.endsWith(`/workers/scripts/${activeWorker}/deployments`)) {
              const deployments =
                h.liveKind === "no-deployment"
                  ? []
                  : [{ id: "d1", created_on: "2026-12-01T00:00:00Z", versions: [{ version_id: "v1", percentage: 100 }] }];
              return Response.json({ success: true, result: { deployments } });
            }
            if (p.endsWith(`/workers/scripts/${activeWorker}/versions/v1`)) {
              return Response.json({
                success: true,
                result: {
                  resources: {
                    bindings: [
                      ...Object.entries(liveVars).map(([name, text]) => ({ type: "plain_text", name, text })),
                      { type: "d1", name: "DB", database_id: "db-1" },
                    ],
                  },
                },
              });
            }
            if (p.includes("/d1/database/db-1/query")) {
              const body = String(init?.body ?? "");
              if (body.includes("FROM health")) {
                return Response.json({
                  success: true,
                  result: [
                    {
                      results: [
                        {
                          at: Date.now(),
                          version: "aaaaaaaaaaaa",
                          ok: h.liveKind === "unhealthy" ? 0 : 1,
                          checks: "{}",
                        },
                      ],
                    },
                  ],
                });
              }
              if (body.includes("admin")) {
                return Response.json({ success: true, result: [{ results: h.hasAdmin ? [{ login: "ada" }] : [] }] });
              }
              return Response.json({ success: true, result: [{ results: [] }] });
            }
            if (p.includes("/d1/database")) {
              return Response.json({ success: true, result: [{ uuid: "db-1", name: activeWorker }] });
            }
            if (p.endsWith("/access/apps")) {
              return Response.json({
                success: true,
                result: h.hasAccessApp ? [{ type: "self_hosted", domain: "erga.example.com", aud: "d".repeat(64) }] : [],
              });
            }
            return Response.json({ success: true, result: [] });
          };

          const cf = new Cloudflare("tok", mockFetch);
          const seen = await observeFacts(a, dir, async () =>
            h.loginOk ? { cf, net: mockFetch, token: "tok" } : { why: "not logged in" }
          );
          const signCheck = signInOf(a, "gh-want", liveVars, oidcEps);
          const noWhereSeen = await observeFacts({ ...a, where: "" }, dir);

          const cfEntry: CloudflareEntry = {
            host: "erga.example.com",
            repo: "github.com/example/erga",
            branch: "main",
            account: accId,
            worker: defaultWorker,
            database: defaultWorker,
            app: { kind: "domain", zoneName: "example.com", hostname: "erga.example.com" },
            pages: { kind: "zone", zoneName: "pages.example.com", domain: "p.pages.example.com" },
            vars: { GITHUB_CLIENT_ID: "gh-1" },
          };
          const awsEntry: AwsEntry = {
            host: "erga.example.com",
            repo: "github.com/example/erga",
            branch: "main",
            aws: {
              account: "123456789012",
              region: "us-east-1",
              stack: "erga-example",
              bucket: "erga-bucket",
              machine: "i-0123456789abcdef0",
              app: "erga.example.com",
              pages: { kind: "domain", domain: "pages.example.com" },
            },
            vars: {},
          };
          const efNull = entryFacts(null);
          const efCf = entryFacts(cfEntry);
          const efAws = entryFacts(awsEntry);
          const addrNull = await addressOf(cf, null);
          const addrAws = await addressOf(cf, awsEntry);
          const addrZone = await addressOf(cf, cfEntry);
          const lv = await liveOf(cf, accId, activeWorker, a, "gh-want", oidcEps);

          if (!seen.login?.ok) observe("reach", "facts:login-failed");
          if (seen.adopt) observe("reach", "facts:adopt");
          if (seen.taken) observe("reach", "facts:taken");
          if (h.loginOk && !h.accountsApiErr && h.accountMatches && h.workerKind === "ours") observe("reach", "facts:ours");
          if (seen.accessAud) observe("reach", "facts:access-aud");

          const oursDetails =
            h.loginOk && !h.accountsApiErr && h.accountMatches && (h.workerKind === "ours" || h.workerKind === "adopt")
              ? {
                  bound: seen.bound,
                  deployer: seen.deployer,
                  admin: seen.admin,
                  heldSecret: seen.held.includes("SESSION_SECRET"),
                  liveVersion: seen.live?.version ?? null,
                  liveHealthy: Boolean(seen.live?.healthy),
                  livePages: seen.live?.pages ?? null,
                }
              : null;

          observe("facts", {
            loginOk: Boolean(seen.login?.ok),
            adopted: Boolean(seen.adopt),
            taken: Boolean(seen.taken),
            hasAccessAud: Boolean(seen.accessAud),
            oursDetails,
          });
          observe("helpers", {
            noWhereUnlogged: noWhereSeen.login === null,
            signMatches:
              h.liveKind === "healthy-sso-drift"
                ? typeof signCheck === "object" && signCheck !== null && signCheck.bad.includes("SSO")
                : h.liveKind === "healthy-gh-drift"
                  ? typeof signCheck === "object" && signCheck !== null && signCheck.bad.includes("gh-other")
                  : signCheck === "ok",
            entryFactsOk:
              efNull.vars === null &&
              efNull.github === "" &&
              efNull.tracks === null &&
              efCf.github === "gh-1" &&
              efCf.pages === "p.pages.example.com" &&
              efCf.entryAccount === accId &&
              efCf.tracks?.repo === "github.com/example/erga" &&
              !("pages" in efAws),
            addrOk: addrNull === null && addrAws === null && addrZone !== null && typeof addrZone.record === "boolean",
            liveOfOk: h.liveKind === "no-deployment" ? lv?.version === null && lv.healthy === false : lv?.version === "aaaaaaaaaaaa",
          });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const f = trace.find((o) => o.checkpoint === "facts")?.value;
    const base = differs("facts-observation-contract", "facts", f, expected);
    if (base) return base;
    const helpers = trace.find((o) => o.checkpoint === "helpers")?.value as Record<string, boolean>;
    for (const [k, v] of Object.entries(helpers)) {
      if (!v) return violation("facts-observation-contract", "helpers", `facts helper failed: ${k}`, { actual: helpers, expected: true });
    }
    return pass;
  },
  calibrations: [
    {
      name: "missed-taken-worker-caught",
      law: "facts-observation-contract",
      history: "facts-foreign-worker-taken",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "facts" ? { ...o, value: { ...(o.value as Record<string, unknown>), taken: false } } : o)),
    },
  ],
});
