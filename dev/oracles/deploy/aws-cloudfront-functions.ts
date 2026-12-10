// AWS CloudFront Function size/syntax & inline pages-loader oracles, imported by dev/oracles/deploy/aws-audit-bundle.oracle.test.ts.
//   1. Every AWS CloudFront Function fits strictly under 10,240 B (`FUNCTION_MAX`) with `refused(code) == []`,
//      and `refused()` itself catches every forbidden cloudfront-js-2.0 construct.
//   2. AWS inline pages-loader CloudFront Function fits strictly under 10,240 B with refused()==0,
//      serves only public loader & /erga-sw.js, returns 403 on direct files and rogue SW with zero origin hits.

import { createHash } from "node:crypto";
import { Arbitrary, Schema } from "effect";
import { AL2023_ARM64_PARAM, stackTemplate } from "../../../deploy/hosts/aws/template.ts";
import { CLOUDFRONT_ZONE, NO_CACHE, NO_ORIGIN, PAGES_SW_PATH, pagesEdgeResources } from "../../../deploy/hosts/aws/template-pages.ts";
import {
  buildPagesFunctions,
  finalizeFunction,
  FUNCTION_MAX,
  FUNCTION_WARN_HEADROOM,
  functionHeadroomWarning,
  refused,
} from "../../../gate/build.ts";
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
          const shell = `${plan.appSub}.example.com`;
          const { pages, sw } = await buildPagesFunctions({ shell, https: plan.https });
          const pagesBytes = new TextEncoder().encode(pages).length;
          const swBytes = new TextEncoder().encode(sw).length;
          const originOk = pages.includes(`frame-ancestors ${plan.https ? "https" : "http"}://${shell}`);
          const exactFit = `function handler(){return "${"a".repeat(FUNCTION_MAX - 30)}";}`;
          const tooBig = `function handler(){return "${"a".repeat(FUNCTION_MAX - 29)}";}`;
          const nearCap = `function handler(){return "${"a".repeat(FUNCTION_MAX - 100)}";}`;
          const small = "function handler(){return 1;}";
          const warns: string[] = [];
          const warnOk =
            functionHeadroomWarning("pages", FUNCTION_MAX) !== null &&
            functionHeadroomWarning("pages", FUNCTION_MAX - FUNCTION_WARN_HEADROOM) === null &&
            functionHeadroomWarning("pages", FUNCTION_MAX - FUNCTION_WARN_HEADROOM + 1)?.includes("pages") === true &&
            functionHeadroomWarning("pages", FUNCTION_MAX + 1) === null;
          let throwsTooBig = false;
          try {
            finalizeFunction("pages", tooBig, false);
          } catch (e) {
            throwsTooBig = (e as Error).message.includes('"pages"');
          }
          let throwsSyntax = false;
          try {
            finalizeFunction("pages-sw", "const x = a ?? b?.c;", false);
          } catch (e) {
            const msg = (e as Error).message;
            throwsSyntax = msg.includes('"pages-sw"') && msg.includes(", ");
          }
          const exactOk = finalizeFunction("pages", exactFit, false, () => {}).length === FUNCTION_MAX;
          finalizeFunction("pages-sw", nearCap, false, (w) => warns.push(w));
          const warnCountAfterNear = warns.length;
          finalizeFunction("pages-sw", nearCap, true, (w) => warns.push(w));
          finalizeFunction("pages-sw", small, false, (w) => warns.push(w));
          const origWarn = console.warn;
          let defaultWarned = false;
          console.warn = (m?: unknown) => {
            if (typeof m === "string" && m.includes("pages-sw")) defaultWarned = true;
          };
          try {
            finalizeFunction("pages-sw", nearCap, false);
          } finally {
            console.warn = origWarn;
          }
          const finalizeOk =
            exactOk &&
            throwsTooBig &&
            throwsSyntax &&
            warnCountAfterNear === 1 &&
            warns.length === 1 &&
            warns[0]!.includes("pages-sw") &&
            defaultWarned &&
            finalizeFunction("pages", small, true).includes("export { handler };");
          built = {
            allUnderLimit: pagesBytes <= FUNCTION_MAX && swBytes <= FUNCTION_MAX && originOk && warnOk && finalizeOk,
            allRefusedZero: refused(pages).length === 0 && refused(sw).length === 0,
          };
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
      "AWS documents' pages compile into two origin-less CloudFront Functions (GatePages for `*` and GatePagesSw for `/erga-sw.js`) under 10,240 B with refused()==0 that serve only the public loader, /erga-clear, and /erga-sw.js (zero cookies, zero origin hits) and return 403 on direct files, cross-function paths, and rogue service-worker scripts.",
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
        const { pages, sw } = await buildPagesFunctions({ shell: plan.appHost, https: true });
        const pagesBytes = new TextEncoder().encode(pages).length;
        const swBytes = new TextEncoder().encode(sw).length;
        const stackName = `erga-${plan.appHost.replace(/\./g, "-")}`;
        const res = pagesEdgeResources({
          stack: stackName,
          pages: plan.pagesDomain,
          pagesZone: "Z2PAGES",
          pagesCode: pages,
          pagesSwCode: sw,
        }) as Record<string, { Type: string; Properties: Record<string, any> }>;
        const distCfg = res.PagesDistribution?.Properties?.DistributionConfig;
        const swBehavior = distCfg?.CacheBehaviors?.[0];
        const pinnedTmpl = stackTemplate({
          stack: stackName,
          egress: { kind: "nat-instance" },
          domains: { app: plan.appHost, appZone: "Z1APP", pages: plan.pagesDomain, pagesZone: "Z2PAGES" },
          machineImage: "ami-0123456789abcdef0",
          edge: { kind: "cloudfront", prefixList: "pl-12345", pagesFunction: pages, pagesSwFunction: sw },
        }) as { Parameters: Record<string, Record<string, unknown>> };
        const unpinnedTmpl = stackTemplate({
          stack: stackName,
          egress: { kind: "nat-instance" },
          domains: { app: plan.appHost, appZone: "Z1APP", pages: plan.pagesDomain, pagesZone: "Z2PAGES" },
          edge: { kind: "cloudfront", prefixList: "pl-12345", pagesFunction: pages, pagesSwFunction: sw },
        }) as { Parameters: Record<string, Record<string, unknown>> };
        const amiPinnedOk =
          AL2023_ARM64_PARAM === "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64" &&
          pinnedTmpl.Parameters.MachineImage?.Type === "AWS::EC2::Image::Id" &&
          pinnedTmpl.Parameters.MachineImage?.Default === "ami-0123456789abcdef0" &&
          String(pinnedTmpl.Parameters.MachineImage?.Description ?? "").includes("--refresh-image --allow-replace") &&
          unpinnedTmpl.Parameters.MachineImage?.Type === "AWS::EC2::Image::Id" &&
          !("Default" in (unpinnedTmpl.Parameters.MachineImage ?? {}));
        const templateOk =
          amiPinnedOk &&
          res.GatePages?.Type === "AWS::CloudFront::Function" &&
          res.GatePages.Properties.Name === `${stackName}-pages` &&
          res.GatePages.Properties.AutoPublish === true &&
          res.GatePages.Properties.FunctionConfig?.Runtime === "cloudfront-js-2.0" &&
          res.GatePages.Properties.FunctionConfig?.Comment === "Erga: inline parent-fetch pages loader" &&
          res.GatePages.Properties.FunctionCode === pages &&
          res.GatePagesSw?.Type === "AWS::CloudFront::Function" &&
          res.GatePagesSw.Properties.Name === `${stackName}-pages-sw` &&
          res.GatePagesSw.Properties.AutoPublish === true &&
          res.GatePagesSw.Properties.FunctionConfig?.Runtime === "cloudfront-js-2.0" &&
          res.GatePagesSw.Properties.FunctionConfig?.Comment === "Erga: inline parent-fetch service worker" &&
          res.GatePagesSw.Properties.FunctionCode === sw &&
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
          distCfg?.CacheBehaviors?.length === 1 &&
          swBehavior?.PathPattern === PAGES_SW_PATH &&
          swBehavior?.TargetOriginId === "none" &&
          swBehavior?.ViewerProtocolPolicy === "redirect-to-https" &&
          swBehavior?.AllowedMethods?.join(",") === "GET,HEAD,OPTIONS" &&
          swBehavior?.CachedMethods?.join(",") === "GET,HEAD" &&
          swBehavior?.Compress === true &&
          swBehavior?.CachePolicyId === NO_CACHE &&
          swBehavior?.FunctionAssociations?.[0]?.EventType === "viewer-request" &&
          swBehavior?.FunctionAssociations?.[0]?.FunctionARN?.["Fn::GetAtt"]?.join(".") === "GatePagesSw.FunctionMetadata.FunctionARN" &&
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
        const compileFn = (code: string) =>
          new Function(`${code}\nreturn handler;`)() as (e: {
            request: { method: string; uri: string; headers: Record<string, { value: string }> };
          }) => { statusCode: number; headers: Record<string, { value: string }>; cookies?: unknown; body?: { data: string } };
        const req = (uri: string, method = "GET", headers: Record<string, string> = {}) => ({
          request: {
            method,
            uri,
            headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, { value: v }])),
          },
        });
        const pagesFn = compileFn(pages);
        const swFn = compileFn(sw);
        const nav = pagesFn(req("/ada/notes/index.html", "GET", { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }));
        const scriptBody = /<script>([\s\S]+)<\/script>$/.exec(nav.body?.data ?? "")?.[1] ?? "";
        const expectedSha = createHash("sha256").update(scriptBody).digest("base64");
        const clear = pagesFn(req("/erga-clear", "GET", { "sec-fetch-dest": "iframe" }));
        const swGet = swFn(req("/erga-sw.js", "GET", { "service-worker": "script" }));
        const swHead = swFn(req("/erga-sw.js", "HEAD"));
        const direct = pagesFn(req(plan.directPath, "GET", { "sec-fetch-dest": "empty" }));
        const rogue = pagesFn(req("/ada/notes/sw.js", "GET", { "service-worker": "script", "sec-fetch-mode": "navigate" }));
        const pagesOnSw = pagesFn(req("/erga-sw.js", "GET", { "sec-fetch-mode": "navigate" }));
        const swOnDoc = swFn(req("/ada/notes/index.html", "GET", { "sec-fetch-mode": "navigate" }));
        const swOptions = swFn(req("/erga-sw.js", "OPTIONS"));
        observe("obs", {
          functionExists: templateOk,
          under10Kb: pagesBytes <= FUNCTION_MAX && swBytes <= FUNCTION_MAX,
          refusedZero: refused(pages).length === 0 && refused(sw).length === 0,
          loaderAndSw200NoCookie:
            nav.statusCode === 200 &&
            !nav.cookies &&
            nav.headers["content-security-policy"]?.value.includes(`script-src 'sha256-${expectedSha}'`) === true &&
            nav.headers["content-security-policy"]?.value.includes(`frame-ancestors https://${plan.appHost}`) === true &&
            clear.statusCode === 200 &&
            !clear.cookies &&
            clear.body?.data.includes(`"https://${plan.appHost}"`) === true &&
            swGet.statusCode === 200 &&
            !swGet.cookies &&
            swGet.headers["service-worker-allowed"]?.value === "/" &&
            swGet.body?.data.includes("erga-pf-loader-v1") === true &&
            swHead.statusCode === 200 &&
            swHead.body === undefined,
          directFileAndRogueSw403:
            direct.statusCode === 403 &&
            rogue.statusCode === 403 &&
            pagesOnSw.statusCode === 403 &&
            swOnDoc.statusCode === 403 &&
            swOptions.statusCode === 403,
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
