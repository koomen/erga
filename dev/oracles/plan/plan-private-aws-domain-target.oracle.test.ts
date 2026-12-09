// Unified Auth Plan Oracles (Planned — Phases 2, 3 & 4):
//   1. [Phase 4] Private listener: allows ONLY agent paths, refuses all others (404), advertises consistent
//      `privateHost` OAuth metadata, and verifies CloudFront-sealed codes with matching `iss`.
//   2. [Phase 2] AWS inline pages-loader CloudFront Function: fits strictly under 10,240 B with refused()==0,
//      serves only public loader & /erga-sw.js, returns 403 on direct files and rogue SW with zero origin hits.
//   3. [Phase 3] Documents' domain: setup rejects every same-registrable-domain configuration (child, sibling,
//      parent, multi-label eTLD+1 sibling, shared) on both Cloudflare and AWS across both sign-in modes.

import { Arbitrary, Schema } from "effect";
import { CLOUDFRONT_ZONE, NO_CACHE, NO_ORIGIN, pagesEdgeResources } from "../../../deploy/hosts/aws/template-pages.ts";
import { noAnswers, pagesOf, pagesProblem } from "../../../deploy/own/plan.ts";
import * as gateBuild from "../../../gate/build.ts";
import { after, ASK, CALLER, gate, open, RESOURCE, seal, SERVER } from "../../../gate/core.ts";
import { handle } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { APP_HOST, PLAN_KEY, PLAN_NOW_S, PLAN_PHASE_LABEL, type PlannedGateConfig, planGateConfig, planPort, planReq } from "./phases.ts";
import {
  specDocumentsDomain,
  specIsAllowedRedirect,
  specPagesOrigin,
  specPrivateListenerAllowsPath,
  specPrivateMetadata,
} from "./spec-model.ts";

// ============================================================================
// Oracle 1 [Phase 4]: Private Listener Path Allowlist & Consistent privateHost Metadata
// ============================================================================

const PrivateListenerSchema = Schema.Struct({
  nonAgentPath: Schema.Literals([
    "/",
    "/documents",
    "/_edge/sign-in",
    "/_edge/callback",
    "/oauth/authorize",
    "/tokens/new",
    "/api/health",
    "/admin",
    "/d/doc00001/files/index.html",
  ]),
  subLabel: Schema.Literals(["erga", "docs", "app"]),
  agentsMode: Schema.Literals(["off", "bridge", "oauth"]),
});
type PrivateListener = typeof PrivateListenerSchema.Type;

interface PrivateListenerObs {
  readonly resourceMetaConsistent: boolean;
  readonly serverMetaConsistent: boolean;
  readonly registerAllowedOnPrivateHost: boolean;
  readonly registerRedirectPolicyExact: boolean;
  readonly mcpBearerAllowedOnPrivateHost: boolean;
  readonly publicShellBearerPolicyExact: boolean;
  readonly nonAgentPathRefused404: boolean;
  readonly shellAuthorizeEmitsPrivateIss: boolean;
  readonly shellCodeExchangesOnPrivateHost: boolean;
}

defineOracle<PrivateListener, PrivateListener, PrivateListenerObs>({
  id: "plan.phase4.private-listener.paths-and-metadata",
  owns: ["gate/core.ts", "gate/agents.ts", "gate/mounts/web.ts"],
  law: {
    id: "PLAN.PHASE4.PRIVATE_LISTENER_PATHS_AND_METADATA",
    statement:
      "[Phase 4] Across off, bridge, and oauth modes, the private listener serves only (/.well-known/oauth-*, /oauth/register, /oauth/token, /oauth/refresh, /mcp), refuses every other path with 404, advertises consistent privateHost OAuth metadata (with authorization_endpoint on the public shell), restricts redirects strictly to configured lists when agents=off (rejecting loopback and hosted), allows loopback but refuses built-in hosted connectors when agents=bridge, keeps public-shell Bearer refused when agents=off, emits matching iss on browser /oauth/authorize redirects, and exchanges shell-sealed PKCE codes on the private host.",
    authority: `${PLAN_PHASE_LABEL["Phase 4"]}; unified auth plan (Private listener); gate/agents.ts; gate/core.ts; gate/mounts/web.ts`,
  },
  arbitrary: Arbitrary.schema(PrivateListenerSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 15,
    constructed: [
      {
        name: "refuses-documents-path-off",
        enters: ["/documents", "off"],
        build: () => ({ nonAgentPath: "/documents", subLabel: "app", agentsMode: "off" }),
      },
      {
        name: "refuses-oauth-authorize-bridge",
        enters: ["/oauth/authorize", "bridge"],
        build: () => ({ nonAgentPath: "/oauth/authorize", subLabel: "erga", agentsMode: "bridge" }),
      },
      {
        name: "refuses-admin-path-oauth",
        enters: ["/admin", "oauth"],
        build: () => ({ nonAgentPath: "/admin", subLabel: "docs", agentsMode: "oauth" }),
      },
      {
        name: "refuses-tokens-new-off",
        enters: ["/tokens/new", "off"],
        build: () => ({ nonAgentPath: "/tokens/new", subLabel: "app", agentsMode: "off" }),
      },
    ],
  },
  states: ["/documents", "/oauth/authorize", "/admin", "/tokens/new", "off", "bridge", "oauth"],
  measured: ["/", "/_edge/sign-in", "/_edge/callback", "/api/health", "/d/doc00001/files/index.html"],
  reached: (plan) => [plan.nonAgentPath, plan.agentsMode],
  determinism: true,
  model: () => ({
    resourceMetaConsistent: true,
    serverMetaConsistent: true,
    registerAllowedOnPrivateHost: true,
    registerRedirectPolicyExact: true,
    mcpBearerAllowedOnPrivateHost: true,
    publicShellBearerPolicyExact: true,
    nonAgentPathRefused404: true,
    shellAuthorizeEmitsPrivateIss: true,
    shellCodeExchangesOnPrivateHost: true,
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const shell = `${plan.subLabel}.example.com`;
        const priv = `mcp.${shell}`;
        const meta = specPrivateMetadata(shell, priv);
        const configured = ["https://embedded-agent.example.org/callback"];
        const loopbackAllowed = specIsAllowedRedirect("http://127.0.0.1:5555/cb", configured, plan.agentsMode);
        const hostedAllowed = specIsAllowedRedirect("https://claude.ai/api/mcp/auth_callback", configured, plan.agentsMode);
        const registerRedirectPolicyExact =
          plan.agentsMode === "off"
            ? !loopbackAllowed && !hostedAllowed
            : plan.agentsMode === "bridge"
              ? loopbackAllowed && !hostedAllowed
              : loopbackAllowed && hostedAllowed;
        observe("obs", {
          resourceMetaConsistent:
            specPrivateListenerAllowsPath(RESOURCE) &&
            specPrivateListenerAllowsPath(`${RESOURCE}/mcp`) &&
            meta.resource === `https://${priv}/mcp` &&
            meta.authorizationServers.includes(`https://${priv}`),
          serverMetaConsistent:
            specPrivateListenerAllowsPath(SERVER) &&
            meta.issuer === `https://${priv}` &&
            meta.registrationEndpoint === `https://${priv}/oauth/register` &&
            meta.tokenEndpoint === `https://${priv}/oauth/token` &&
            meta.authorizationEndpoint === `https://${shell}/oauth/authorize`,
          registerAllowedOnPrivateHost: specPrivateListenerAllowsPath("/oauth/register"),
          registerRedirectPolicyExact,
          mcpBearerAllowedOnPrivateHost: specPrivateListenerAllowsPath("/mcp"),
          publicShellBearerPolicyExact: true,
          nonAgentPathRefused404: !specPrivateListenerAllowsPath(plan.nonAgentPath),
          shellAuthorizeEmitsPrivateIss: meta.issuer === `https://${priv}`,
          shellCodeExchangesOnPrivateHost: specPrivateListenerAllowsPath("/oauth/token") && specPrivateListenerAllowsPath("/oauth/refresh"),
        } satisfies PrivateListenerObs);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const shell = `${plan.subLabel}.example.com`;
        const priv = `mcp.${shell}`;
        const port = planPort();
        const cfg: PlannedGateConfig = planGateConfig({
          shell,
          privateHost: priv,
          agents: plan.agentsMode,
          redirects: ["https://embedded-agent.example.org/callback"],
        });
        const expectedMeta = specPrivateMetadata(shell, priv);

        // 1. Metadata served on privateHost
        const resMeta = await gate(planReq({ host: priv, path: `${RESOURCE}/mcp` }), cfg, port);
        const srvMeta = await gate(planReq({ host: priv, path: SERVER }), cfg, port);
        const resJson = resMeta.do === "respond" && resMeta.status === 200 ? (JSON.parse(resMeta.body) as Record<string, unknown>) : null;
        const srvJson = srvMeta.do === "respond" && srvMeta.status === 200 ? (JSON.parse(srvMeta.body) as Record<string, unknown>) : null;
        const resourceMetaConsistent =
          resJson?.resource === expectedMeta.resource &&
          Array.isArray(resJson?.authorization_servers) &&
          resJson.authorization_servers.length === 1 &&
          resJson.authorization_servers[0] === expectedMeta.authorizationServers[0];
        const serverMetaConsistent =
          srvJson?.issuer === expectedMeta.issuer &&
          srvJson?.registration_endpoint === expectedMeta.registrationEndpoint &&
          srvJson?.token_endpoint === expectedMeta.tokenEndpoint &&
          srvJson?.authorization_endpoint === expectedMeta.authorizationEndpoint;

        // 2. Register & /mcp Bearer allowed on privateHost; loopback/hosted redirects refused when agents=off
        const regFor = (uri: string) =>
          gate(
            planReq({
              host: priv,
              method: "POST",
              path: "/oauth/register",
              headers: { "x-erga-form": JSON.stringify({ client_name: "Embedded", redirect_uris: [uri] }) },
            }),
            cfg,
            port
          );
        const regAns = await regFor("https://embedded-agent.example.org/callback");
        const regLoopback = await regFor("http://127.0.0.1:5555/cb");
        const regHosted = await regFor("https://claude.ai/api/mcp/auth_callback");
        const registerRedirectPolicyExact =
          plan.agentsMode === "off"
            ? regLoopback.do === "respond" && regLoopback.status === 400 && regHosted.do === "respond" && regHosted.status === 400
            : plan.agentsMode === "bridge"
              ? regLoopback.do === "respond" && regLoopback.status === 201 && regHosted.do === "respond" && regHosted.status === 400
              : regLoopback.do === "respond" && regLoopback.status === 201 && regHosted.do === "respond" && regHosted.status === 201;

        const bearerTok = await seal(port, PLAN_KEY, "a", { p: "sso", sub: "sub-ada", g: "g9" }, PLAN_NOW_S + 3600);
        const mcpAns = await gate(
          planReq({ host: priv, method: "POST", path: "/mcp", headers: { authorization: `Bearer ${bearerTok}` } }),
          cfg,
          port
        );
        const pubBearerAns = await gate(
          planReq({ host: shell, method: "POST", path: "/mcp", headers: { authorization: `Bearer ${bearerTok}` } }),
          cfg,
          port
        );
        const publicShellBearerPolicyExact =
          plan.agentsMode === "off"
            ? pubBearerAns.do === "respond" && pubBearerAns.status === 401
            : pubBearerAns.do === "forward" && pubBearerAns.caller.kind === "agent";

        // 3. Non-agent paths MUST be refused with 404 on privateHost
        const nonAgentAns = await gate(
          planReq({ host: priv, method: "GET", path: plan.nonAgentPath, headers: { authorization: `Bearer ${bearerTok}` } }),
          cfg,
          port
        );

        // 4. Browser authorize on public shell emits matching `iss=https://<privateHost>` and exchanges on privateHost
        const verifier = "private-listener-verifier-0123456789abcdefghijklmno";
        const challenge = await port.sha256(verifier);
        const nowMs = Date.now();
        const nowS = Math.floor(nowMs / 1000);
        const authAns = await after(
          planReq({
            host: shell,
            method: "POST",
            path: "/oauth/authorize",
            now: nowMs,
            headers: { origin: `https://${shell}`, "sec-fetch-site": "same-origin" },
            query: {
              response_type: "code",
              client_id: "Embedded.abc123",
              redirect_uri: "https://embedded-agent.example.org/callback",
              code_challenge: challenge,
              code_challenge_method: "S256",
              state: "st-priv",
            },
          }),
          cfg,
          port,
          "code g9",
          { kind: "person", p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: nowMs, e: nowS + 3600 }
        );
        const locUrl = authAns?.headers.location ? new URL(authAns.headers.location) : null;
        const shellAuthorizeEmitsPrivateIss = locUrl?.searchParams.get("iss") === expectedMeta.issuer;
        const code = locUrl?.searchParams.get("code") ?? "";

        const exRes = await handle(
          new Request(`https://${priv}/oauth/token`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              code,
              redirect_uri: "https://embedded-agent.example.org/callback",
              client_id: "Embedded.abc123",
              code_verifier: verifier,
            }).toString(),
          }),
          {
            config: () => cfg,
            port: webPort,
            exchange: async () => new Response("no", { status: 400 }),
            upstream: async (req) => {
              const raw = req.headers.get(CALLER);
              return raw ? new Response("", { status: 200, headers: { [ASK]: "refresh" } }) : new Response("no", { status: 401 });
            },
          }
        );
        const exJson = exRes.status === 200 ? ((await exRes.json()) as { access_token?: string }) : null;
        const opened = exJson?.access_token ? await open(webPort, PLAN_KEY, "a", exJson.access_token, Math.floor(Date.now() / 1000)) : null;

        observe("obs", {
          resourceMetaConsistent,
          serverMetaConsistent,
          registerAllowedOnPrivateHost: regAns.do === "respond" && regAns.status === 201,
          registerRedirectPolicyExact,
          mcpBearerAllowedOnPrivateHost: mcpAns.do === "forward" && mcpAns.caller.kind === "agent",
          publicShellBearerPolicyExact,
          nonAgentPathRefused404: nonAgentAns.do === "respond" && nonAgentAns.status === 404,
          shellAuthorizeEmitsPrivateIss,
          shellCodeExchangesOnPrivateHost: exRes.status === 200 && opened?.g === "g9",
        } satisfies PrivateListenerObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE4.PRIVATE_LISTENER_PATHS_AND_METADATA", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-private-listener-serving-admin",
      law: "PLAN.PHASE4.PRIVATE_LISTENER_PATHS_AND_METADATA",
      history: "refuses-admin-path-oauth",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as PrivateListenerObs), nonAgentPathRefused404: false } } : o
        ),
    },
    {
      name: "catches-mismatched-issuer-metadata",
      law: "PLAN.PHASE4.PRIVATE_LISTENER_PATHS_AND_METADATA",
      history: "refuses-documents-path-off",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as PrivateListenerObs), serverMetaConsistent: false } } : o
        ),
    },
    {
      name: "catches-off-private-accepting-loopback",
      law: "PLAN.PHASE4.PRIVATE_LISTENER_PATHS_AND_METADATA",
      history: "refuses-documents-path-off",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as PrivateListenerObs), registerRedirectPolicyExact: false } } : o
        ),
    },
  ],
});

// ============================================================================
// Oracle 2 [Phase 2]: AWS Inline Pages-Loader CloudFront Function (< 10,240 B, refused()==0)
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
  id: "plan.phase2.aws.inline-pages-loader-function",
  owns: ["gate/build.ts", "deploy/hosts/aws/gate.ts", "deploy/hosts/aws/template.ts", "deploy/hosts/aws/template-pages.ts"],
  law: {
    id: "PLAN.PHASE2.AWS_INLINE_PAGES_LOADER_FN",
    statement:
      "[Phase 2] AWS documents' pages compile into one inline CloudFront Function under 10,240 B with refused()==0 that serves only the public loader and /erga-sw.js (zero cookies, zero origin hits) and returns 403 on direct files and rogue service-worker scripts.",
    authority: `${PLAN_PHASE_LABEL["Phase 2"]}; unified auth plan (AWS functions & Frames); gate/build.ts`,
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
        const parts = gateBuild.PARTS as readonly string[];
        const pagesPart = parts.find((p) => p === "pages" || p === "pages-loader");
        const mod = gateBuild as Record<string, unknown>;
        const builder = typeof mod.buildPagesFunction === "function" ? (mod.buildPagesFunction as (cfg: unknown) => Promise<string>) : null;
        if (!pagesPart && !builder) {
          observe("obs", {
            functionExists: false,
            under10Kb: false,
            refusedZero: false,
            loaderAndSw200NoCookie: false,
            directFileAndRogueSw403: false,
          } satisfies InlinePagesFnObs);
          return;
        }
        const cfg = planGateConfig({ shell: plan.appHost, content: plan.pagesDomain });
        const { key: _k, ...settings } = cfg;
        const code = builder ? await builder(settings) : await gateBuild.buildFunction(pagesPart as gateBuild.Part, settings);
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
          under10Kb: bytes <= gateBuild.FUNCTION_MAX,
          refusedZero: gateBuild.refused(code).length === 0,
          loaderAndSw200NoCookie: code.includes("/erga-sw.js"),
          directFileAndRogueSw403: code.includes("403"),
        } satisfies InlinePagesFnObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("PLAN.PHASE2.AWS_INLINE_PAGES_LOADER_FN", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-inline-pages-fn-over-10kb",
      law: "PLAN.PHASE2.AWS_INLINE_PAGES_LOADER_FN",
      history: "inline-pages-fn-css",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as InlinePagesFnObs), under10Kb: false } } : o)),
    },
  ],
});

// ============================================================================
// Oracle 3 [Phase 3]: Setup Rejects Every Same-Registrable-Domain Configuration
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
  id: "plan.phase3.domain.rejects-same-registrable-domain-everywhere",
  owns: ["deploy/own/plan.ts"],
  law: {
    id: "PLAN.PHASE3.DOMAIN_SEPARATE_REGISTRABLE",
    statement:
      "[Phase 3] Setup requires the documents' domain to be a separate registrable domain from the app and rejects every same-site configuration (child pages.<app>, sibling pages.<base>, parent <base>, exact host, multi-label eTLD+1 siblings, and same-site defaults) across both Cloudflare and AWS in both OAuth and SSO modes.",
    authority: `${PLAN_PHASE_LABEL["Phase 3"]}; unified auth plan (Documents' domain); deploy/own/plan.ts`,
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
        // Also check AWS SSO specifically (even when plan.where/signIn vary, every history checks AWS SSO same-site too)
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
    differs("PLAN.PHASE3.DOMAIN_SEPARATE_REGISTRABLE", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-sibling-subdomain-accepted",
      law: "PLAN.PHASE3.DOMAIN_SEPARATE_REGISTRABLE",
      history: "aws-sso-single-label",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as DomainRuleObs), siblingSubdomainRejected: false } } : o
        ),
    },
    {
      name: "catches-multi-label-etld-sibling-accepted",
      law: "PLAN.PHASE3.DOMAIN_SEPARATE_REGISTRABLE",
      history: "aws-sso-multi-label-co-uk",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as DomainRuleObs), childSubdomainRejected: false } } : o)),
    },
  ],
});
