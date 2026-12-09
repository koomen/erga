// Oracle for AWS setup OIDC discovery, shape planning, and observation:
//   - deploy/hosts/aws/setup.ts
// Imported by dev/oracles/deploy/aws-audit-bundle.oracle.test.ts.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import type { Fetch } from "../../../deploy/deployer/http.ts";
import { awsCli, type Ended, pretendAws } from "../../../deploy/hosts/aws/cli.ts";
import {
  ADMIN_SQL,
  adminIn,
  adminOnAws,
  configured,
  discoverOidc,
  observeAws,
  shapeOf,
  whereOf,
  writePlan,
} from "../../../deploy/hosts/aws/setup.ts";
import { templatePath } from "../../../deploy/hosts/aws/stack.ts";
import { albIdpSecretName, paramPath } from "../../../deploy/hosts/aws/template.ts";
import { nothingSeen, type Seen } from "../../../deploy/own/flow.ts";
import { type Answers, noAnswers, stackOf } from "../../../deploy/own/plan.ts";
import { defineOracle, differs, pass } from "../index.ts";

export const okJson = (v: unknown): Ended => ({ exitCode: 0, stdout: JSON.stringify(v), stderr: "" });
export const okText = (s = ""): Ended => ({ exitCode: 0, stdout: s, stderr: "" });
export const failErr = (stderr: string): Ended => ({ exitCode: 1, stdout: "", stderr });

export function hasSeq(args: readonly string[], seq: readonly string[]): boolean {
  for (let i = 0; i <= args.length - seq.length; i++) {
    if (seq.every((s, j) => args[i + j] == s)) return true;
  }
  return false;
}

let setupLock: Promise<void> = Promise.resolve();
export async function withSetupLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const prev = setupLock;
  setupLock = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export function makeAnswers(overrides: Partial<Answers> = {}): Answers {
  return {
    ...noAnswers("app.example.com"),
    where: "aws",
    profile: "ops",
    region: "us-west-2",
    egress: "nat-instance",
    pages: "pages.example.com",
    deploys: "local",
    ...overrides,
  };
}

export function makeAlbAnswers(overrides: Partial<Answers> = {}): Answers {
  return makeAnswers({
    signIn: "sso",
    issuer: "https://idp.example.com",
    client: "client-1",
    recheckHours: "24",
    ...overrides,
  });
}

export function makeOidcFetch(doc: Record<string, unknown> | "err" | "badjson" | number): Fetch {
  return (async () => {
    if (doc == "err") throw new Error("ECONNREFUSED");
    if (typeof doc == "number") return new Response("nope", { status: doc });
    if (doc == "badjson") return new Response("not-json", { status: 200 });
    return new Response(JSON.stringify(doc), { status: 200 });
  }) as unknown as Fetch;
}

export const VALID_OIDC_DOC = {
  issuer: "https://idp.example.com",
  authorization_endpoint: "https://idp.example.com/auth",
  token_endpoint: "https://idp.example.com/token",
  userinfo_endpoint: "https://idp.example.com/me",
  end_session_endpoint: "https://idp.example.com/logout",
};

const PlanCaseSchema = Schema.Literals(["oidc-where-shape-plan", "observe-aws-states"]);
const PlanHistorySchema = Schema.Struct({
  kind: PlanCaseSchema,
  alb: Schema.Boolean,
  withPrivate: Schema.Boolean,
});
type PlanHistory = typeof PlanHistorySchema.Type;

defineOracle({
  id: "deploy.aws.setup-plan-observe",
  owns: ["deploy/hosts/aws/setup.ts"],
  law: {
    id: "aws-setup-oidc-shape-observe",
    statement:
      "setup.ts normalizes profile/region via whereOf, enforces HTTPS issuer-matching OIDC discovery (requiring userinfo_endpoint for ALB), resolves public Route 53 hosted zones for app/pages/privateMcp and writes templates + audit bundle via writePlan, and observes AWS profiles, login, zones, stack state/resources, SSM held params, OIDC, Secrets Manager secret status, deployer presence, and live health/facts/admin.",
    authority: "deploy/hosts/aws/setup.ts",
  },
  arbitrary: Arbitrary.schema(PlanHistorySchema),
  histories: {
    fixedSeeds: [4101, 4102],
    runs: 8,
    fixed: [
      {
        name: "setup-oidc-where-shape-plan-alb-priv",
        enters: ["setup:oidc", "setup:shape-plan"],
        history: { kind: "oidc-where-shape-plan", alb: true, withPrivate: true },
      },
      {
        name: "setup-oidc-where-shape-plan-cf",
        enters: ["setup:oidc", "setup:shape-plan"],
        history: { kind: "oidc-where-shape-plan", alb: false, withPrivate: false },
      },
      {
        name: "setup-observe-aws-alb-full",
        enters: ["setup:observe-early", "setup:observe-live"],
        history: { kind: "observe-aws-states", alb: true, withPrivate: false },
      },
      {
        name: "setup-observe-aws-cf-full",
        enters: ["setup:observe-early", "setup:observe-live"],
        history: { kind: "observe-aws-states", alb: false, withPrivate: false },
      },
    ],
  },
  states: ["setup:oidc", "setup:shape-plan", "setup:observe-early", "setup:observe-live"],
  model: (h: PlanHistory) => ({ outcome: h.kind }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const outcome = await withSetupLock(async () => {
          const dir = mkdtempSync(join(tmpdir(), "erga-aws-setup-plan-"));
          try {
            if (h.kind == "oidc-where-shape-plan") {
              // 1. whereOf
              const wNamed = whereOf(makeAnswers({ profile: "ops", region: "eu-west-1" }));
              const wDef = whereOf(makeAnswers({ profile: "default", region: "" }));
              const wEmpty = whereOf(makeAnswers({ profile: "", region: "ap-south-1" }));
              const whereOk =
                wNamed.profile == "ops" &&
                wNamed.region == "eu-west-1" &&
                wDef.profile === undefined &&
                wDef.region == "us-east-1" &&
                wEmpty.profile === undefined &&
                wEmpty.region == "ap-south-1";

              // 2. discoverOidc validation
              const dFull = await discoverOidc("https://idp.example.com", makeOidcFetch(VALID_OIDC_DOC));
              const dStripHttp = await discoverOidc(
                "https://idp.example.com",
                makeOidcFetch({
                  ...VALID_OIDC_DOC,
                  userinfo_endpoint: "http://idp.example.com/me",
                  end_session_endpoint: "http://idp.example.com/out",
                })
              );
              const errOf = async (fn: () => Promise<unknown>) => {
                try {
                  await fn();
                  return "";
                } catch (e) {
                  return (e as Error).message;
                }
              };
              const e404 = await errOf(() => discoverOidc("https://idp.example.com", makeOidcFetch(404)));
              const eNet = await errOf(() => discoverOidc("https://idp.example.com", makeOidcFetch("err")));
              const eJson = await errOf(() => discoverOidc("https://idp.example.com", makeOidcFetch("badjson")));
              const eMismatch = await errOf(() =>
                discoverOidc("https://idp.example.com", makeOidcFetch({ ...VALID_OIDC_DOC, issuer: "https://evil.example.com" }))
              );
              const eHttpAuth = await errOf(() =>
                discoverOidc(
                  "https://idp.example.com",
                  makeOidcFetch({ ...VALID_OIDC_DOC, authorization_endpoint: "http://idp.example.com/a" })
                )
              );
              const eNoTok = await errOf(() =>
                discoverOidc("https://idp.example.com", makeOidcFetch({ ...VALID_OIDC_DOC, token_endpoint: 123 }))
              );
              const oidcOk =
                dFull.issuer == "https://idp.example.com" &&
                dFull.authorize == VALID_OIDC_DOC.authorization_endpoint &&
                dFull.token == VALID_OIDC_DOC.token_endpoint &&
                dFull.userinfo == VALID_OIDC_DOC.userinfo_endpoint &&
                dFull.end == VALID_OIDC_DOC.end_session_endpoint &&
                !("userinfo" in dStripHttp) &&
                !("end" in dStripHttp) &&
                e404.includes("(404)") &&
                eNet.includes("didn't answer") &&
                !eNet.includes("(") &&
                eJson.includes("didn't answer") &&
                eMismatch.includes("another issuer") &&
                eHttpAuth.includes("names no https authorization_endpoint") &&
                eNoTok.includes("names no https token_endpoint");
              if (whereOk && oidcOk) observe("reach", "setup:oidc");

              // 3. shapeOf + writePlan
              pretendAws((args) => {
                if (args[0] == "route53" && args[1] == "list-hosted-zones")
                  return okJson({
                    HostedZones: [
                      { Id: "/hostedzone/ZAPP", Name: "example.com.", Config: { PrivateZone: false } },
                      { Id: "/hostedzone/ZPAGES", Name: "pages.example.com.", Config: { PrivateZone: false } },
                      { Id: "/hostedzone/ZPRIV", Name: "priv.example.com.", Config: { PrivateZone: false } },
                    ],
                  });
                if (args[0] == "ec2" && args[1] == "describe-managed-prefix-lists")
                  return okJson({ PrefixLists: [{ PrefixListId: "pl-cf-1" }] });
                return okText();
              });
              const a = h.alb
                ? makeAlbAnswers({
                    egress: h.withPrivate ? "nat-gateway" : "nat-instance",
                    ...(h.withPrivate ? { privateMcp: "mcp.priv.example.com", privatePrincipals: ["111122223333"] } : {}),
                  })
                : makeAnswers({ egress: "nat-instance" });
              const sh = await shapeOf(a, makeOidcFetch(VALID_OIDC_DOC));
              const shVpc = await shapeOf(makeAnswers({ egress: "vpc-1/subnet-2" }), makeOidcFetch(VALID_OIDC_DOC));
              const shapeCoreOk =
                sh.stack == stackOf(a) &&
                sh.domains.app == "app.example.com" &&
                sh.domains.appZone == "ZAPP" &&
                sh.domains.pages == "pages.example.com" &&
                sh.domains.pagesZone == "ZPAGES" &&
                shVpc.egress.kind == "vpc" &&
                shVpc.egress.vpcId == "vpc-1" &&
                shVpc.egress.subnetId == "subnet-2" &&
                (h.alb
                  ? sh.edge.kind == "alb" &&
                    sh.edge.oidc.userinfo == VALID_OIDC_DOC.userinfo_endpoint &&
                    sh.edge.oidc.secretId == albIdpSecretName(sh.stack) &&
                    sh.edge.sessionHours == 24 &&
                    (h.withPrivate
                      ? sh.egress.kind == "nat-gateway" &&
                        sh.privateAgent?.zone == "ZPRIV" &&
                        sh.privateAgent.principals[0] == "111122223333"
                      : sh.egress.kind == "nat-instance" && !("privateAgent" in sh))
                  : sh.edge.kind == "cloudfront" && sh.edge.prefixList == "pl-cf-1" && sh.egress.kind == "nat-instance");

              // ALB requires https userinfo_endpoint; missing hosted zones refused
              const eAlbNoUserinfo = await errOf(() =>
                shapeOf(makeAlbAnswers(), makeOidcFetch({ ...VALID_OIDC_DOC, userinfo_endpoint: undefined }))
              );
              const eMissingPriv = await errOf(() =>
                shapeOf(makeAlbAnswers({ privateMcp: "mcp.nozone.test" }), makeOidcFetch(VALID_OIDC_DOC))
              );
              const eMissingApp = await errOf(() => shapeOf(makeAnswers({ host: "other.nozone.test" }), makeOidcFetch(VALID_OIDC_DOC)));
              const eMissingPages = await errOf(() => shapeOf(makeAnswers({ pages: "pages.nozone.test" }), makeOidcFetch(VALID_OIDC_DOC)));

              // writePlan writes templates + audit bundle + logs hash
              const origFetch = globalThis.fetch;
              let planPaths: string[] = [];
              const planLogs: string[] = [];
              try {
                globalThis.fetch = makeOidcFetch(VALID_OIDC_DOC) as unknown as typeof fetch;
                planPaths = await writePlan(dir, a, (l) => planLogs.push(l));
              } finally {
                globalThis.fetch = origFetch;
              }
              const planOk =
                shapeCoreOk &&
                eAlbNoUserinfo.includes("userinfo_endpoint (required by AWS ALB)") &&
                eMissingPriv.includes("mcp.nozone.test") &&
                eMissingApp.includes("other.nozone.test") &&
                eMissingPages.includes("pages.nozone.test") &&
                planPaths.length == 2 &&
                existsSync(planPaths[0]!) &&
                existsSync(planPaths[1]!) &&
                planLogs.some((l) => l.includes("Audit bundle:") && l.includes("sha256:"));
              if (planOk) observe("reach", "setup:shape-plan");
              return whereOk && oidcOk && planOk ? h.kind : "bad";
            }

            // 2. observe-aws-states
            const adminParseOk =
              adminIn("admin:alice") == "alice" &&
              adminIn('{"who":"admin:bob"}') == "bob" &&
              adminIn("| admin:carol |") == "carol" &&
              adminIn("no match") === null &&
              ADMIN_SQL.includes("role = 'admin'");
            let loginFail = false;
            let oidcOkMode = true;
            let secretDeleted = false;
            let hasLiveVersion = true;
            let healthyLive = true;
            let hasMachine = true;
            let failProfiles = false;
            let failParams = false;
            let healthCalled = 0;
            let totalCalls = 0;
            pretendAws((args) => {
              if (++totalCalls > 250) return failErr("TOO_MANY_POLLS");
              if (args[0] == "configure" && args[1] == "list-profiles")
                return failProfiles ? { exitCode: 1, stdout: "badprof\n", stderr: "err" } : okText("ops\nwork\n");
              if (args[0] == "configure" && args[1] == "get") {
                if (!hasSeq(args, ["configure", "get", args[2]!, "--profile", args[4]!]))
                  return { exitCode: 1, stdout: "bad", stderr: "bad" };
                const key = args[2];
                const prof = args[4];
                if (key == "sso_account_id")
                  return prof == "ops" ? okText("111122223333\n") : { exitCode: 1, stdout: "garbage", stderr: "unset" };
                if (key == "region") return okText("us-west-2\n");
                return { exitCode: 1, stdout: "garbage", stderr: "unset" };
              }
              if (args[0] == "sts" && args[1] == "get-caller-identity") {
                if (loginFail) return failErr("ExpiredToken");
                return okJson({ Account: "111122223333", Arn: "arn:aws:iam::111122223333:user/u" });
              }
              if (args[0] == "route53" && args[1] == "list-hosted-zones")
                return okJson({
                  HostedZones: [
                    { Id: "/hostedzone/Z1", Name: "example.com.", Config: { PrivateZone: false } },
                    { Id: "/hostedzone/Z2", Name: "priv.internal.", Config: { PrivateZone: true } },
                  ],
                });
              if (args[0] == "cloudformation" && args[1] == "describe-stacks")
                return okJson({
                  Stacks: [
                    {
                      StackStatus: "CREATE_COMPLETE",
                      Outputs: hasMachine
                        ? [
                            { OutputKey: "Machine", OutputValue: "i-obs1" },
                            { OutputKey: "Bucket", OutputValue: "bkt-obs" },
                            { OutputKey: "AlbArn", OutputValue: "arn:aws:elasticloadbalancing:us-west-2:1:loadbalancer/app/x/1" },
                          ]
                        : [],
                    },
                  ],
                });
              if (args[0] == "ssm" && args[1] == "get-parameters-by-path") {
                if (!hasSeq(args, ["ssm", "get-parameters-by-path", "--path", paramPath(stackOf(makeAnswers()))]))
                  return failErr("bad path");
                if (failParams) return failErr("AccessDenied");
                return okJson({ Parameters: [{ Name: `${paramPath(stackOf(makeAnswers()))}SESSION_SECRET` }] });
              }
              if (args[0] == "secretsmanager" && args[1] == "describe-secret") {
                if (!hasSeq(args, ["secretsmanager", "describe-secret", "--secret-id", albIdpSecretName(stackOf(makeAnswers()))]))
                  return failErr("bad secret-id");
                return okJson(secretDeleted ? { DeletedDate: 1700000000 } : {});
              }
              if (args[0] == "lambda" && args[1] == "get-function-configuration") return okJson({ CodeSize: 50000 });
              if (args[0] == "ssm" && args[1] == "get-parameter") {
                if (!hasLiveVersion) return failErr("ParameterNotFound");
                return okJson({ Parameter: { Value: "aabbccddeeff" } });
              }
              if (args[0] == "ssm" && args[1] == "send-command") {
                const p = args[args.indexOf("--parameters") + 1] ?? "";
                const id = p.includes("/api/health") ? "c-health" : p.includes("ERGA_DEPLOY") ? "c-facts" : "c-admin";
                if (id == "c-health") healthCalled++;
                return okJson({ Command: { CommandId: id } });
              }
              if (args[0] == "ssm" && args[1] == "get-command-invocation") {
                const cid = args[args.indexOf("--command-id") + 1];
                if (cid == "c-health")
                  return okJson({
                    Status: "Success",
                    StandardOutputContent: JSON.stringify({ ok: healthyLive, version: "aabbccddeeff", checks: {} }),
                    StandardErrorContent: "",
                  });
                if (cid == "c-facts")
                  return okJson({
                    Status: "Success",
                    StandardOutputContent: `hdr\n${JSON.stringify({
                      vars: {
                        PUBLIC_ORIGIN: "https://app.example.com",
                        GITHUB_CLIENT_ID: h.alb ? "" : "gh-1",
                        ...(h.alb
                          ? {
                              SSO: JSON.stringify({
                                alb: {
                                  signer: "arn:aws:elasticloadbalancing:us-west-2:1:loadbalancer/app/x/1",
                                  issuer: "https://idp.example.com",
                                  client: "client-1",
                                  end: "https://idp.example.com/logout",
                                  hours: 24,
                                },
                              }),
                            }
                          : {}),
                      },
                    })}\n`,
                    StandardErrorContent: "",
                  });
                return okJson({ Status: "Success", StandardOutputContent: "admin:ada\n", StandardErrorContent: "" });
              }
              return okText();
            });

            const cfgOk = configured("region", "ops") == "us-west-2" && configured("missing", "ops") == "";
            failProfiles = true;
            const sFailProf = await observeAws(dir, makeAnswers({ profile: "" }), { ...nothingSeen });
            failProfiles = false;
            const sNoProf = await observeAws(dir, makeAnswers({ profile: "" }), { ...nothingSeen });
            loginFail = true;
            const sBadLogin = await observeAws(dir, makeAnswers({ profile: "ops" }), { ...nothingSeen });
            loginFail = false;
            const sNoRegion = await observeAws(dir, makeAnswers({ profile: "ops", region: "" }), { ...nothingSeen });
            const earlyOk =
              adminParseOk &&
              cfgOk &&
              sFailProf.choices.length == 0 &&
              sNoProf.choices.length == 2 &&
              sNoProf.choices[0]?.name == "111122223333" &&
              sNoProf.choices[1]?.name == "" &&
              sNoProf.login === null &&
              sBadLogin.login?.ok === false &&
              sNoRegion.region == "us-west-2" &&
              sNoRegion.login?.ok === true &&
              sNoRegion.account == "111122223333" &&
              sNoRegion.zones.join(",") == "example.com" &&
              sNoRegion.stack === null;
            if (earlyOk) observe("reach", "setup:observe-early");

            const aFull = h.alb ? makeAlbAnswers() : makeAnswers();
            const stName = stackOf(aFull);
            mkdirSync(join(dir, "aws"), { recursive: true });
            writeFileSync(templatePath(dir, stName), JSON.stringify({ Resources: { Bucket: { Type: "AWS::S3::Bucket" } } }));
            // Also test missing certs template returns [] (no undefined entries), then add certs template
            const origFetch = globalThis.fetch;
            let sLive: Seen = { ...nothingSeen };
            let sWithCerts: Seen = { ...nothingSeen };
            let sNoVer: Seen = { ...nothingSeen };
            let sUnhealthy: Seen = { ...nothingSeen };
            let sNoMachine: Seen = { ...nothingSeen };
            let adminDirect: string | null = null;
            let healthCallsOnNoVer = 0;
            try {
              globalThis.fetch = (async () =>
                oidcOkMode
                  ? new Response(JSON.stringify(VALID_OIDC_DOC), { status: 200 })
                  : new Response("err", { status: 500 })) as unknown as typeof fetch;
              sLive = await observeAws(dir, aFull, { ...nothingSeen, github: "gh-1" });
              writeFileSync(
                templatePath(dir, stName, true),
                JSON.stringify({ Resources: { PagesCert: { Type: "AWS::CertificateManager::Certificate" } } })
              );
              sWithCerts = await observeAws(dir, aFull, { ...nothingSeen, github: "gh-1" });
              adminDirect = await adminOnAws(awsCli({ profile: "ops", region: "us-west-2" }), {
                machine: "i-obs1",
                bucket: "bkt-obs",
                region: "us-west-2",
              });
              hasLiveVersion = false;
              oidcOkMode = false;
              secretDeleted = true;
              failParams = true;
              const hBefore = healthCalled;
              sNoVer = await observeAws(dir, aFull, { ...nothingSeen });
              healthCallsOnNoVer = healthCalled - hBefore;
              failParams = false;
              hasLiveVersion = true;
              healthyLive = false;
              sUnhealthy = await observeAws(dir, aFull, { ...nothingSeen });
              hasMachine = false;
              sNoMachine = await observeAws(dir, aFull, { ...nothingSeen });
            } finally {
              globalThis.fetch = origFetch;
            }
            const liveOk =
              adminDirect == "ada" &&
              sLive.stack?.status == "CREATE_COMPLETE" &&
              sLive.stack.resources.length == 1 &&
              sLive.stack.resources[0] == "Bucket (AWS::S3::Bucket)" &&
              sWithCerts.stack?.resources.includes("PagesCert (AWS::CertificateManager::Certificate)") &&
              sLive.held.includes("SESSION_SECRET") &&
              sLive.deployer === true &&
              sLive.live?.version == "aabbccddeeff" &&
              sLive.live.healthy === true &&
              sLive.live.signIn === "ok" &&
              sLive.admin === true &&
              (h.alb
                ? sLive.app === true &&
                  sLive.oidc != null &&
                  "authorize" in sLive.oidc &&
                  sLive.oidc.end == VALID_OIDC_DOC.end_session_endpoint
                : sLive.app === false && sLive.oidc === null) &&
              sNoVer.held.length == 0 &&
              sNoVer.live?.version === null &&
              sNoVer.live?.healthy === false &&
              sNoVer.live?.signIn === null &&
              healthCallsOnNoVer == 0 &&
              sNoVer.app === false &&
              (h.alb ? sNoVer.oidc != null && "why" in sNoVer.oidc : true) &&
              sUnhealthy.live?.healthy === false &&
              sUnhealthy.admin === false &&
              sNoMachine.live === null;
            if (liveOk) observe("reach", "setup:observe-live");
            return earlyOk && liveOk ? h.kind : "bad";
          } finally {
            pretendAws(null as never);
            rmSync(dir, { recursive: true, force: true });
          }
        });
        observe("plan", { outcome });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "plan")?.value;
    return differs("aws-setup-oidc-shape-observe", "plan", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "oidc-issuer-mismatch-caught",
      law: "aws-setup-oidc-shape-observe",
      history: "setup-oidc-where-shape-plan-alb-priv",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "plan" ? { ...o, value: { outcome: "bad" } } : o)),
    },
  ],
});
