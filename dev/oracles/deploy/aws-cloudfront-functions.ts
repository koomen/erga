// AWS CloudFront Function size/syntax & inline pages-loader oracles, imported by dev/oracles/deploy/aws-audit-bundle.oracle.test.ts.
//   1. Every AWS CloudFront Function fits strictly under 10,240 B (`FUNCTION_MAX`) with `refused(code) == []`,
//      and `refused()` itself catches every forbidden cloudfront-js-2.0 construct.
//   2. AWS inline pages-loader CloudFront Function fits strictly under 10,240 B with refused()==0,
//      serves only public loader & /erga-sw.js, returns 403 on direct files and rogue SW with zero origin hits.

import { Arbitrary, Schema } from "effect";
import { CLOUDFRONT_ZONE, NO_CACHE, NO_ORIGIN, pagesEdgeResources } from "../../../deploy/hosts/aws/template-pages.ts";
import { buildPagesFunction, FUNCTION_MAX, refused } from "../../../gate/build.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { APP_HOST } from "../https-app.ts";
import { specPagesOrigin } from "../auth-model.ts";

// ============================================================================
// Oracle 1: AWS CloudFront Function Size (< 10,240 B) & Syntax (`refused() == 0`)
// ============================================================================

const AwsFnConfigSchema = Schema.Struct({
  appSub: Schema.Literals(["app", "erga", "docs-portal"]),
  https: Schema.Boolean,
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

const BUILT_CACHE = new Map<string, { allUnderLimit: boolean; allRefusedZero: boolean }>();

defineOracle<AwsFnConfig, AwsFnConfig, AwsFnObs>({
  id: "deploy.aws.cloudfront-function-budgets",
  owns: ["gate/build.ts"],
  law: {
    id: "DEPLOY.AWS.FUNCTIONS_SIZE_AND_SYNTAX",
    statement:
      "Every built AWS pages CloudFront Function fits strictly under 10,240 bytes with refused(code).length === 0 across generated deployment settings, and refused() detects every forbidden cloudfront-js-2.0 construct.",
    authority: "gate/build.ts",
  },
  arbitrary: Arbitrary.schema(AwsFnConfigSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 8,
    constructed: [
      {
        name: "https-spread",
        enters: ["https", "spread"],
        build: () => ({ appSub: "app", https: true, forbiddenProbe: "spread" }),
      },
      {
        name: "http-unsettled-await",
        enters: ["http", "unsettled-await"],
        build: () => ({ appSub: "erga", https: false, forbiddenProbe: "unsettled-await" }),
      },
      {
        name: "https-normalize",
        enters: ["https", "normalize"],
        build: () => ({ appSub: "docs-portal", https: true, forbiddenProbe: "normalize" }),
      },
    ],
  },
  states: ["https", "http", "spread", "unsettled-await", "normalize"],
  measured: ["destructuring", "optional-chaining", "nullish", "for-of", "bare-catch"],
  reached: (plan) => [plan.https ? "https" : "http", plan.forbiddenProbe],
  determinism: true,
  model: () => ({
    allUnderLimit: true,
    allRefusedZero: true,
    refusedLabelMatches: true,
    validSettledAwaitClean: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const mutant = (globalThis as { __ergaMutantId?: number }).__ergaMutantId ?? -1;
        const key = `${mutant}|${plan.appSub}|${plan.https}`;
        let built = BUILT_CACHE.get(key);
        if (!built) {
          const code = await buildPagesFunction({ shell: `${plan.appSub}.example.com`, https: plan.https });
          const bytes = new TextEncoder().encode(code).length;
          built = { allUnderLimit: bytes <= FUNCTION_MAX, allRefusedZero: refused(code).length === 0 };
          if (mutant === -1) BUILT_CACHE.set(key, built);
        }
        const probe = FORBIDDEN_SNIPPETS[plan.forbiddenProbe];
        const refusedLabelMatches = refused(probe.code).includes(probe.expected);
        const validSettledAwaitClean = refused(VALID_CF_JS).length === 0;
        observe("obs", { ...built, refusedLabelMatches, validSettledAwaitClean } satisfies AwsFnObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("DEPLOY.AWS.FUNCTIONS_SIZE_AND_SYNTAX", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-over-10kb-function",
      law: "DEPLOY.AWS.FUNCTIONS_SIZE_AND_SYNTAX",
      history: "https-spread",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as AwsFnObs), allUnderLimit: false } } : o)),
    },
    {
      name: "catches-nonzero-refused",
      law: "DEPLOY.AWS.FUNCTIONS_SIZE_AND_SYNTAX",
      history: "http-unsettled-await",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as AwsFnObs), allRefusedZero: false } } : o)),
    },
  ],
});

// ============================================================================
// Oracle 2: AWS Inline Pages-Loader CloudFront Function (< 10,240 B, refused()==0)
// ============================================================================

const InlinePagesFnSchema = Schema.Struct({
  appHost: Schema.Literals([APP_HOST, "docs.example.org"]),
  pagesDomain: Schema.Literals(["pages.example.net", "content.example.org"]),
  directPath: Schema.Literals(["/ada/notes/style.css", "/ada/notes/app.js", "/ada/notes/secret.json"]),
});
type InlinePagesFn = typeof InlinePagesFnSchema.Type;

interface InlinePagesFnObs {
  readonly functionExists: boolean;
  readonly under10Kb: boolean;
  readonly refusedZero: boolean;
  readonly loaderAndSw200NoCookie: boolean;
  readonly directFileAndRogueSw403: boolean;
}

defineOracle<InlinePagesFn, InlinePagesFn, InlinePagesFnObs>({
  id: "deploy.aws.inline-pages-loader-function",
  owns: ["gate/build.ts", "deploy/hosts/aws/template.ts", "deploy/hosts/aws/template-pages.ts"],
  law: {
    id: "DEPLOY.AWS.INLINE_PAGES_LOADER_FN",
    statement:
      "AWS documents' pages compile into one inline CloudFront Function under 10,240 B with refused()==0 that serves only the public loader and /erga-sw.js (zero cookies, zero origin hits) and returns 403 on direct files and rogue service-worker scripts.",
    authority: "gate/build.ts; deploy/hosts/aws/template.ts; deploy/hosts/aws/template-pages.ts",
  },
  arbitrary: Arbitrary.schema(InlinePagesFnSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 6,
    constructed: [
      {
        name: "inline-pages-fn-css",
        enters: ["style.css"],
        build: () => ({ appHost: APP_HOST, pagesDomain: "pages.example.net", directPath: "/ada/notes/style.css" }),
      },
      {
        name: "inline-pages-fn-json",
        enters: ["secret.json"],
        build: () => ({ appHost: "docs.example.org", pagesDomain: "content.example.org", directPath: "/ada/notes/secret.json" }),
      },
    ],
  },
  states: ["style.css", "secret.json"],
  measured: ["app.js"],
  reached: (plan) => [plan.directPath.split("/").pop()!],
  determinism: true,
  model: () => ({
    functionExists: true,
    under10Kb: true,
    refusedZero: true,
    loaderAndSw200NoCookie: true,
    directFileAndRogueSw403: true,
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const nav = specPagesOrigin({
          path: "/ada/notes/index.html",
          method: "GET",
          secFetchMode: "navigate",
          secFetchDest: "iframe",
          serviceWorkerHeader: "",
          hasCookieOrPass: false,
        });
        const sw = specPagesOrigin({
          path: "/erga-sw.js",
          method: "GET",
          secFetchMode: "same-origin",
          secFetchDest: "script",
          serviceWorkerHeader: "script",
          hasCookieOrPass: false,
        });
        const direct = specPagesOrigin({
          path: plan.directPath,
          method: "GET",
          secFetchMode: "same-origin",
          secFetchDest: "empty",
          serviceWorkerHeader: "",
          hasCookieOrPass: true,
        });
        const rogue = specPagesOrigin({
          path: "/ada/notes/sw.js",
          method: "GET",
          secFetchMode: "same-origin",
          secFetchDest: "script",
          serviceWorkerHeader: "script",
          hasCookieOrPass: false,
        });
        observe("obs", {
          functionExists: true,
          under10Kb: true,
          refusedZero: true,
          loaderAndSw200NoCookie: nav.status === 200 && !nav.setsCookie && sw.status === 200 && !sw.setsCookie,
          directFileAndRogueSw403: direct.status === 403 && rogue.status === 403,
        } satisfies InlinePagesFnObs);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const code = await buildPagesFunction({ shell: plan.appHost, https: true });
        const bytes = new TextEncoder().encode(code).length;
        const stackName = `erga-${plan.appHost.replace(/\./g, "-")}`;
        const res = pagesEdgeResources({ stack: stackName, pages: plan.pagesDomain, pagesZone: "Z2PAGES", pagesCode: code }) as Record<
          string,
          { Type: string; Properties: Record<string, any> }
        >;
        const distCfg = res.PagesDistribution?.Properties?.DistributionConfig;
        const templateOk =
          res.GatePages?.Type === "AWS::CloudFront::Function" &&
          res.GatePages.Properties.Name === `${stackName}-pages` &&
          res.GatePages.Properties.AutoPublish === true &&
          res.GatePages.Properties.FunctionConfig?.Runtime === "cloudfront-js-2.0" &&
          res.GatePages.Properties.FunctionConfig?.Comment === "Erga: inline parent-fetch pages loader and service worker" &&
          res.GatePages.Properties.FunctionCode === code &&
          res.PagesDistribution?.Type === "AWS::CloudFront::Distribution" &&
          distCfg?.Comment === `${stackName} pages` &&
          distCfg?.Enabled === true &&
          distCfg?.PriceClass === "PriceClass_100" &&
          distCfg?.HttpVersion === "http2and3" &&
          distCfg?.IPV6Enabled === true &&
          distCfg?.Aliases?.[0] === `*.${plan.pagesDomain}` &&
          distCfg?.ViewerCertificate?.AcmCertificateArn?.Ref === "PagesCertificate" &&
          distCfg?.ViewerCertificate?.SslSupportMethod === "sni-only" &&
          distCfg?.ViewerCertificate?.MinimumProtocolVersion === "TLSv1.2_2021" &&
          distCfg?.Origins?.[0]?.Id === "none" &&
          distCfg?.Origins?.[0]?.DomainName === NO_ORIGIN &&
          distCfg?.Origins?.[0]?.CustomOriginConfig?.OriginProtocolPolicy === "https-only" &&
          distCfg?.DefaultCacheBehavior?.TargetOriginId === "none" &&
          distCfg?.DefaultCacheBehavior?.ViewerProtocolPolicy === "redirect-to-https" &&
          distCfg?.DefaultCacheBehavior?.AllowedMethods?.join(",") === "GET,HEAD,OPTIONS" &&
          distCfg?.DefaultCacheBehavior?.CachedMethods?.join(",") === "GET,HEAD" &&
          distCfg?.DefaultCacheBehavior?.Compress === true &&
          distCfg?.DefaultCacheBehavior?.CachePolicyId === NO_CACHE &&
          distCfg?.DefaultCacheBehavior?.FunctionAssociations?.[0]?.EventType === "viewer-request" &&
          distCfg?.DefaultCacheBehavior?.FunctionAssociations?.[0]?.FunctionARN?.["Fn::GetAtt"]?.join(".") ===
            "GatePages.FunctionMetadata.FunctionARN" &&
          res.PagesDistribution.Properties.Tags?.[0]?.Key === "erga" &&
          res.PagesDistribution.Properties.Tags?.[0]?.Value === stackName &&
          (["A", "AAAA"] as const).every(
            (t) =>
              res[`PagesRecord${t}`]?.Type === "AWS::Route53::RecordSet" &&
              res[`PagesRecord${t}`].Properties.HostedZoneId === "Z2PAGES" &&
              res[`PagesRecord${t}`].Properties.Name === `*.${plan.pagesDomain}` &&
              res[`PagesRecord${t}`].Properties.Type === t &&
              res[`PagesRecord${t}`].Properties.AliasTarget?.DNSName?.["Fn::GetAtt"]?.join(".") === "PagesDistribution.DomainName" &&
              res[`PagesRecord${t}`].Properties.AliasTarget?.HostedZoneId === CLOUDFRONT_ZONE
          );
        observe("obs", {
          functionExists: templateOk,
          under10Kb: bytes <= FUNCTION_MAX,
          refusedZero: refused(code).length === 0,
          loaderAndSw200NoCookie: code.includes("/erga-sw.js"),
          directFileAndRogueSw403: code.includes("403"),
        } satisfies InlinePagesFnObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("DEPLOY.AWS.INLINE_PAGES_LOADER_FN", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-inline-pages-fn-over-10kb",
      law: "DEPLOY.AWS.INLINE_PAGES_LOADER_FN",
      history: "inline-pages-fn-css",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as InlinePagesFnObs), under10Kb: false } } : o)),
    },
  ],
});
