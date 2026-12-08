// Unified Auth Plan Oracle (Active — Phase 0):
//   1. Every AWS CloudFront Function fits strictly under 10,240 B (`FUNCTION_MAX`) with `refused(code) == []`,
//      and `refused()` itself catches every forbidden cloudfront-js-2.0 construct.
//   2. Open-mode setup (`deploy/own/plan.ts` `pagesProblem`) rejects same-zone and unknown-zone pages domains
//      while accepting distinct registrable domains.

import { Arbitrary, Schema } from "effect";
import { gateSettings } from "../../../deploy/hosts/aws/gate.ts";
import { noAnswers, pagesProblem } from "../../../deploy/own/plan.ts";
import { buildFunction, buildLambda, FUNCTION_MAX, PARTS, partsFor, refused } from "../../../gate/build.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { PLAN_PHASE_LABEL } from "./phases.ts";
import { specDocumentsDomain } from "./spec-model.ts";

// ============================================================================
// Oracle 1: AWS CloudFront Function Size (< 10,240 B) & Syntax (`refused() == 0`)
// ============================================================================

const AwsFnConfigSchema = Schema.Struct({
  appSub: Schema.Literals(["app", "erga", "docs-portal"]),
  pagesDom: Schema.Literals(["pages-net.example.org", "content.example.net"]),
  signInDays: Schema.Literals([1, 7, 14, 30, 90]),
  hasEndUrl: Schema.Boolean,
  forbiddenProbe: Schema.Literals([
    "spread",
    "destructuring",
    "optional-chaining",
    "nullish",
    "for-of",
    "bare-catch",
    "unsettled-await",
    "normalize",
  ]),
});
type AwsFnConfig = typeof AwsFnConfigSchema.Type;

interface AwsFnObs {
  readonly allUnderLimit: boolean;
  readonly allRefusedZero: boolean;
  readonly offPrivateFoldedClean: boolean;
  readonly builtCount: number;
  readonly oauthPartsExact: boolean;
  readonly regionalLambdaBuilds: boolean;
  readonly refusedLabelMatches: boolean;
  readonly validSettledAwaitClean: boolean;
}

const FORBIDDEN_SNIPPETS: Record<AwsFnConfig["forbiddenProbe"], { code: string; expected: string }> = {
  spread: { code: "const x = [...a];", expected: "spread" },
  destructuring: { code: "const { a } = obj;", expected: "destructuring" },
  "optional-chaining": { code: "const x = obj?.a;", expected: "?." },
  nullish: { code: "const x = a ?? b;", expected: "??" },
  "for-of": { code: "for (const x of arr) {}", expected: "for...of" },
  "bare-catch": { code: "try { f(); } catch {}", expected: "catch {}" },
  "unsettled-await": { code: "async function f(){ return g(await h()); }", expected: "an await inside an expression" },
  normalize: { code: "const s = x.normalize();", expected: ".normalize()" },
};

const VALID_CF_JS =
  "async function ok(f){ const a = await f(); let b; b = await f(); await f(); for (let i = 0; i < 1; i++) { const c = await f(); } return await f(); }";

const BUILT_CACHE = new Map<
  string,
  { allUnderLimit: boolean; allRefusedZero: boolean; offPrivateFoldedClean: boolean; builtCount: number; regionalLambdaBuilds: boolean }
>();

defineOracle<AwsFnConfig, AwsFnConfig, AwsFnObs>({
  id: "plan.aws.cloudfront-function-budgets",
  owns: ["gate/build.ts", "deploy/hosts/aws/gate.ts"],
  law: {
    id: "PLAN.PHASE0.AWS_FUNCTIONS_SIZE_AND_SYNTAX",
    statement:
      "[Phase 0] Every built AWS CloudFront Function fits strictly under 10,240 bytes with refused(code).length === 0 across generated deployment settings, and refused() detects every forbidden cloudfront-js-2.0 construct.",
    authority: `${PLAN_PHASE_LABEL["Phase 0"]}; unified auth plan (AWS functions); gate/build.ts; deploy/hosts/aws/gate.ts`,
  },
  arbitrary: Arbitrary.schema(AwsFnConfigSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 8,
    constructed: [
      {
        name: "with-end-url-7d-spread",
        enters: ["with-end", "spread"],
        build: () => ({ appSub: "app", pagesDom: "pages-net.example.org", signInDays: 7, hasEndUrl: true, forbiddenProbe: "spread" }),
      },
      {
        name: "no-end-url-30d-unsettled-await",
        enters: ["no-end", "unsettled-await"],
        build: () => ({
          appSub: "erga",
          pagesDom: "content.example.net",
          signInDays: 30,
          hasEndUrl: false,
          forbiddenProbe: "unsettled-await",
        }),
      },
      {
        name: "with-end-url-90d-normalize",
        enters: ["with-end", "normalize"],
        build: () => ({
          appSub: "docs-portal",
          pagesDom: "pages-net.example.org",
          signInDays: 90,
          hasEndUrl: true,
          forbiddenProbe: "normalize",
        }),
      },
    ],
  },
  states: ["with-end", "no-end", "spread", "unsettled-await", "normalize"],
  measured: ["destructuring", "optional-chaining", "nullish", "for-of", "bare-catch"],
  reached: (plan) => [plan.hasEndUrl ? "with-end" : "no-end", plan.forbiddenProbe],
  determinism: true,
  model: () => ({
    allUnderLimit: true,
    allRefusedZero: true,
    offPrivateFoldedClean: true,
    builtCount: PARTS.length,
    oauthPartsExact: true,
    regionalLambdaBuilds: true,
    refusedLabelMatches: true,
    validSettledAwaitClean: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const mutant = (globalThis as { __ergaMutantId?: number }).__ergaMutantId ?? -1;
        const key = `${mutant}|${plan.appSub}|${plan.pagesDom}|${plan.signInDays}|${plan.hasEndUrl}`;
        let built = BUILT_CACHE.get(key);
        if (!built) {
          const cfg = gateSettings(
            { app: `${plan.appSub}.example.com`, appZone: "Z1", pages: plan.pagesDom, pagesZone: "Z2" },
            {
              issuer: "https://idp.example.com",
              authorize: "https://idp.example.com/authorize",
              token: "https://idp.example.com/token",
              ...(plan.hasEndUrl ? { end: "https://idp.example.com/logout" } : {}),
              clientId: "erga-oidc-client",
            },
            plan.signInDays
          );
          let allUnderLimit = true;
          let allRefusedZero = true;
          let offPrivateFoldedClean = true;
          for (const part of PARTS) {
            const code = await buildFunction(part, cfg);
            const bytes = new TextEncoder().encode(code).length;
            if (bytes > FUNCTION_MAX) allUnderLimit = false;
            if (refused(code).length !== 0) allRefusedZero = false;
          }
          const offPrivCfg = gateSettings(
            { app: `${plan.appSub}.example.com`, appZone: "Z1", pages: plan.pagesDom, pagesZone: "Z2" },
            {
              issuer: "https://idp.example.com",
              authorize: "https://idp.example.com/authorize",
              token: "https://idp.example.com/token",
              ...(plan.hasEndUrl ? { end: "https://idp.example.com/logout" } : {}),
              clientId: "erga-oidc-client",
            },
            plan.signInDays,
            "off",
            {
              privateHost: `mcp.${plan.appSub}.example.com`,
              redirects: ["https://service.example.org/callback"],
              trustedRedirects: ["https://service.example.org/callback"],
            }
          );
          const deadAgentRe = /localhost|claude\.|chatgpt\.|antigravity\.|oauth\/device|Not for an agent|resource_metadata|Bearer\\s\+/i;
          for (const part of partsFor("off")) {
            const code = await buildFunction(part, offPrivCfg);
            const bytes = new TextEncoder().encode(code).length;
            if (bytes > FUNCTION_MAX) allUnderLimit = false;
            if (refused(code).length !== 0) allRefusedZero = false;
            if (deadAgentRe.test(code)) offPrivateFoldedClean = false;
          }
          const lambdaCode = await buildLambda({
            shell: `${plan.appSub}.example.com`,
            region: "us-east-1",
            idp: {
              sso: {
                issuer: "https://idp.example.com",
                token: "https://idp.example.com/token",
                client: "erga-oidc-client",
                secret: "/erga/oidc/secret",
              },
            },
            oauth: plan.hasEndUrl,
          });
          const regionalLambdaBuilds = lambdaCode.length > 0 && lambdaCode.includes("handler");
          built = { allUnderLimit, allRefusedZero, offPrivateFoldedClean, builtCount: PARTS.length, regionalLambdaBuilds };
          if (mutant === -1) BUILT_CACHE.set(key, built);
        }
        const probe = FORBIDDEN_SNIPPETS[plan.forbiddenProbe];
        const refusedLabelMatches = refused(probe.code).includes(probe.expected);
        const validSettledAwaitClean = refused(VALID_CF_JS).length === 0;
        const oauthOn = partsFor("oauth");
        const bridgeOnly = partsFor("bridge");
        const agentsOff = partsFor("off");
        const oauthPartsExact =
          oauthOn.includes("agents") &&
          oauthOn.length === PARTS.length &&
          !bridgeOnly.includes("agents") &&
          bridgeOnly.length === PARTS.length - 1 &&
          !agentsOff.includes("agents") &&
          agentsOff.length === PARTS.length - 1;
        observe("obs", { ...built, oauthPartsExact, refusedLabelMatches, validSettledAwaitClean } satisfies AwsFnObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE0.AWS_FUNCTIONS_SIZE_AND_SYNTAX", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-over-10kb-function",
      law: "PLAN.PHASE0.AWS_FUNCTIONS_SIZE_AND_SYNTAX",
      history: "with-end-url-7d-spread",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as AwsFnObs), allUnderLimit: false } } : o)),
    },
    {
      name: "catches-nonzero-refused",
      law: "PLAN.PHASE0.AWS_FUNCTIONS_SIZE_AND_SYNTAX",
      history: "no-end-url-30d-unsettled-await",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as AwsFnObs), allRefusedZero: false } } : o)),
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
  id: "plan.domain.separate-zone-open-setup",
  owns: ["deploy/own/plan.ts"],
  law: {
    id: "PLAN.PHASE0.DOMAIN_SEPARATE_ZONE_OPEN",
    statement:
      "[Phase 0] Open-mode setup (`pagesProblem`) accepts a distinct registrable domain in the account's zones and rejects same-zone or unowned domains on both Cloudflare and AWS.",
    authority: `${PLAN_PHASE_LABEL["Phase 0"]}; unified auth plan (Documents' domain); deploy/own/plan.ts`,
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
    differs(
      "PLAN.PHASE0.DOMAIN_SEPARATE_ZONE_OPEN",
      "accepted",
      trace.find((o) => o.checkpoint === "accepted")?.value,
      expected.accepted
    ) ?? pass,
  calibrations: [
    {
      name: "catches-same-zone-accepted",
      law: "PLAN.PHASE0.DOMAIN_SEPARATE_ZONE_OPEN",
      history: "same-zone-aws",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "accepted" ? { ...o, value: true } : o)),
    },
    {
      name: "catches-distinct-zone-rejected",
      law: "PLAN.PHASE0.DOMAIN_SEPARATE_ZONE_OPEN",
      history: "distinct-zone-cf",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "accepted" ? { ...o, value: false } : o)),
    },
  ],
});
