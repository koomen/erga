// Auth-space matrix oracle: verifies existing-architecture claims and subtle deployment-matrix
// boundaries across Cloud (Cloudflare / AWS) x Perimeter (Open / SSO) x Person IdP (Erga OAuth / OIDC / Access)
// x External Agents x Doc Pages Topology (same-site / cross-site / shared) x Published Sites x Health.
// Runs directly against real gate/, server/identity/, server/documents/, deploy/own/plan.ts,
// deploy/hosts/aws/, and dev/demos/auth-space.spec.ts with zero module mocks.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Schema } from "effect";
import {
  ACCESS_OPEN,
  after,
  agents,
  type Config,
  DEVICE_AUTH,
  DEVICE_POLL,
  FORM,
  FRONT,
  GATE_COOKIES,
  gate,
  HEALTH,
  RESOURCE,
  sameSite,
  seal,
  SERVER,
  SIGN_IN_DAYS,
  SIGNED_OUT_AT,
} from "../../../gate/core.ts";
import { buildFunction, FUNCTION_MAX, PARTS } from "../../../gate/build.ts";
import { fromFront } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { gateSettings } from "../../../deploy/hosts/aws/gate.ts";
import { stackTemplate, type GateCode } from "../../../deploy/hosts/aws/template.ts";
import { defaultsOf, noAnswers, pagesProblem, type Answers } from "../../../deploy/own/plan.ts";
import { anyoneAccess, sharingOn } from "../../../server/directory/access.ts";
import { editKey, readEditKey } from "../../../server/documents/edit-key.ts";
import { isSameSite, workerFor } from "../../../server/documents/pages-origin.ts";
import { isKeyedOp } from "../../../server/documents/routes.ts";
import { acceptOrigin, gateConfig } from "../../../server/identity/caller.ts";
import { Grants, NOT_FOR_AGENTS, SCOPES } from "../../../server/identity/grants.ts";
import type { Directory } from "../../../server/directory/index.ts";
import { byLine, VIA } from "../../../shared/attribution.ts";
import type { Platform } from "../../../server/platform.ts";
import AUTH_SPACE_SPEC from "../../demos/auth-space.spec.ts";
import { expandMatrix } from "../../demos/demo-spec.ts";
import { verifyDemoSpec } from "../../demos/verify-demo-core.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { BASE_NOW_MS, makeReq, TEST_KEY } from "./harness.ts";

const BASE_NOW_S = Math.floor(BASE_NOW_MS / 1000);

const DUMMY_GATE_CODE: GateCode = {
  functions: {
    edge: "function handler(e){return e.request}",
    agents: "function handler(e){return e.request}",
    request: "function handler(e){return e.request}",
    response: "function handler(e){return e.response}",
  },
  lambda: "exports.handler=async()=>({status:'200',headers:{}})",
};

const mkAnswers = (overrides: Partial<Answers>): Answers => ({ ...noAnswers("erga.example.com"), ...overrides });

// ============================================================================
// Oracle 1: Topology, Same-Site vs Sibling Subdomain, Setup Rules & Offline SW
// ============================================================================

const TopologyCaseSchema = Schema.Literals([
  "nested-same-site",
  "sibling-is-cross-site",
  "separate-domain-cross-site",
  "localhost-subdomain-cross-site",
  "setup-pages-problem-matrix",
  "worker-for-offline-sw-matrix",
]);
type TopologyCase = typeof TopologyCaseSchema.Type;

defineOracle<TopologyCase, TopologyCase, { ok: true }>({
  id: "gate.auth-space-topology-and-setup",
  owns: ["gate/http.ts", "server/documents/pages-origin.ts", "server/identity/caller.ts", "deploy/own/plan.ts"],
  law: {
    id: "gate.auth-space-topology",
    statement:
      "sameSite(), isSameSite(), and acceptOrigin() treat only nested subdomains (*.shell) as same-site (sibling subdomains like erga.example.org + pages.example.org are cross-site); pagesProblem() restricts shared pages to CF Open and same-zone pages to AWS SSO; defaultsOf() turns off public sharing in SSO; workerFor() disables the pages-origin SW on shared hosts and cross-site SSO.",
    authority: "gate/http.ts:74, server/documents/pages-origin.ts:56,93, server/identity/caller.ts:156, deploy/own/plan.ts:205-240",
  },
  histories: {
    enumerated: [
      { name: "nested-same-site", history: "nested-same-site" },
      { name: "sibling-is-cross-site", history: "sibling-is-cross-site" },
      { name: "separate-domain-cross-site", history: "separate-domain-cross-site" },
      { name: "localhost-subdomain-cross-site", history: "localhost-subdomain-cross-site" },
      { name: "setup-pages-problem-matrix", history: "setup-pages-problem-matrix" },
      { name: "worker-for-offline-sw-matrix", history: "worker-for-offline-sw-matrix" },
    ],
  },
  states: [
    "nested-same-site",
    "sibling-is-cross-site",
    "separate-domain-cross-site",
    "localhost-subdomain-cross-site",
    "setup-pages-problem-matrix",
    "worker-for-offline-sw-matrix",
  ],
  determinism: true,
  model: () => ({ ok: true as const }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(kind, observe) {
        observe("reach", kind);
        const cfgOf = (shell: string, content: string): Config => ({
          key: TEST_KEY,
          shell,
          content,
          https: true,
          open: false,
          idp: { sso: { authorize: "https://idp.example.com/auth", client: "cid", scope: "openid email profile" } },
          oauth: true,
        });
        const platFor = (pagesDom: string, sso: boolean, shared?: string): Platform =>
          ({
            pagesDomain: () => pagesDom,
            pagesShared: () => shared ?? null,
            signIn: sso ? { mode: "gate", at: "front", key: "k".repeat(32) } : { mode: "oauth", apps: {}, origins: {}, issuer: null },
          }) as unknown as Platform;

        switch (kind) {
          case "nested-same-site": {
            const p = platFor("pages.erga.example.org", true);
            const ok =
              sameSite(cfgOf("erga.example.org", "pages.erga.example.org")) === true &&
              sameSite(cfgOf("example.org", "pages.example.org")) === true &&
              isSameSite(new URL("https://doc1-ada.pages.erga.example.org/"), "https://erga.example.org") === true &&
              acceptOrigin(p, new URL("https://erga.example.org/documents")) === null;
            observe("ok", ok);
            break;
          }
          case "sibling-is-cross-site": {
            // Finding 1: sibling subdomains on the same registrable domain are treated as CROSS-SITE by Erga today.
            const p = platFor("pages.example.org", true);
            const ok =
              sameSite(cfgOf("erga.example.org", "pages.example.org")) === false &&
              isSameSite(new URL("https://doc1-ada.pages.example.org/"), "https://erga.example.org") === false &&
              acceptOrigin(p, new URL("https://erga.example.org/documents")) === "https://accept.pages.example.org";
            observe("ok", ok);
            break;
          }
          case "separate-domain-cross-site": {
            const p = platFor("example-pages.com", true);
            const ok =
              sameSite(cfgOf("erga.example.com", "example-pages.com")) === false &&
              isSameSite(new URL("https://doc1-ada.example-pages.com/"), "https://erga.example.com") === false &&
              acceptOrigin(p, new URL("https://erga.example.com/documents")) === "https://accept.example-pages.com";
            observe("ok", ok);
            break;
          }
          case "localhost-subdomain-cross-site": {
            const ok =
              isSameSite(new URL("http://doc1-ada.localhost:4400/"), "http://localhost:4400") === false &&
              isSameSite(new URL("http://doc1-ada.localhost:4400/"), "http://127.0.0.1:4400") === false;
            observe("ok", ok);
            break;
          }
          case "setup-pages-problem-matrix": {
            const zones = ["example.com", "example-pages.com"];
            const cfOpenShared = pagesProblem(mkAnswers({ where: "cloudflare", signIn: "", pages: "shared" }), zones);
            const cfSsoShared = pagesProblem(mkAnswers({ where: "cloudflare", signIn: "sso", pages: "shared" }), zones);
            const awsOpenShared = pagesProblem(mkAnswers({ where: "aws", signIn: "", pages: "shared" }), zones);
            const awsSsoShared = pagesProblem(mkAnswers({ where: "aws", signIn: "sso", pages: "shared" }), zones);
            const cfOpenSame = pagesProblem(mkAnswers({ where: "cloudflare", signIn: "", pages: "example.com" }), zones);
            const cfSsoSame = pagesProblem(mkAnswers({ where: "cloudflare", signIn: "sso", pages: "example.com" }), zones);
            const cfSsoCross = pagesProblem(mkAnswers({ where: "cloudflare", signIn: "sso", pages: "example-pages.com" }), zones);
            const awsOpenSame = pagesProblem(mkAnswers({ where: "aws", signIn: "", pages: "example.com" }), zones);
            const awsOpenCross = pagesProblem(mkAnswers({ where: "aws", signIn: "", pages: "example-pages.com" }), zones);
            const awsSsoSameNested = pagesProblem(mkAnswers({ where: "aws", signIn: "sso", pages: "pages.erga.example.com" }), zones);
            const awsSsoSibling = pagesProblem(mkAnswers({ where: "aws", signIn: "sso", pages: "pages.example.com" }), zones);
            const awsSsoCross = pagesProblem(mkAnswers({ where: "aws", signIn: "sso", pages: "example-pages.com" }), zones);
            const dOpen = defaultsOf({ signIn: "" });
            const dSso = defaultsOf({ signIn: "sso" });
            const ok =
              cfOpenShared === null &&
              cfSsoShared !== null &&
              awsOpenShared !== null &&
              awsSsoShared !== null &&
              cfOpenSame !== null &&
              cfSsoSame !== null &&
              cfSsoCross === null &&
              awsOpenSame !== null &&
              awsOpenCross === null &&
              awsSsoSameNested === null &&
              awsSsoSibling === null &&
              awsSsoCross === null &&
              dOpen.public_sharing === true &&
              dOpen.anyone_access === "public" &&
              dSso.public_sharing === false &&
              dSso.anyone_access === "none";
            observe("ok", ok);
            break;
          }
          case "worker-for-offline-sw-matrix": {
            const openCross = workerFor(
              new URL("https://doc1-ada.example-pages.com/"),
              "https://erga.example.com",
              platFor("example-pages.com", false)
            );
            const openShared = workerFor(
              new URL("https://app-pages.example.workers.dev/"),
              "https://erga.example.com",
              platFor("example-pages.com", false, "app-pages.example.workers.dev")
            );
            const ssoCross = workerFor(
              new URL("https://doc1-ada.example-pages.com/"),
              "https://erga.example.com",
              platFor("example-pages.com", true)
            );
            const ssoSame = workerFor(
              new URL("https://doc1-ada.pages.erga.example.com/"),
              "https://erga.example.com",
              platFor("pages.erga.example.com", true)
            );
            observe("ok", openCross === true && openShared === false && ssoCross === false && ssoSame === true);
            break;
          }
        }
      },
    },
  ],
  check: (kind, trace, expected) =>
    differs("gate.auth-space-topology", kind, trace.find((o) => o.checkpoint === "ok")?.value, expected.ok) ?? pass,
  calibrations: [
    {
      name: "catches-sibling-misclassified-as-same-site",
      law: "gate.auth-space-topology",
      history: "sibling-is-cross-site",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
  ],
});

// ============================================================================
// Oracle 2: Auth-Space Gate, AWS/CF Split, Agent Off Gap, Signed-Out, Health, Sites & Spec
// ============================================================================

const MatrixCaseSchema = Schema.Literals([
  "oauth-false-still-takes-bearer-and-pasted",
  "signed-out-oidc-vs-access-and-logout-param",
  "health-worker-vs-aws-cloudfront",
  "custom-domains-sso-and-aws-gap",
  "safari-pre-chips-blocked-at-accept",
  "aws-template-front-key-and-gate-origin",
  "cloudfront-four-functions-near-limit",
  "members-only-erga-oauth-via-anyone-none",
  "gate-cookies-and-access-open-inventory",
  "device-flow-bridge-and-edit-key-inventory",
  "embedded-agent-turn-grant-primitives",
  "auth-space-spec-verifies-all-combos",
]);
type MatrixCase = typeof MatrixCaseSchema.Type;

defineOracle<MatrixCase, MatrixCase, { ok: true }>({
  id: "gate.auth-space-matrix-invariants",
  owns: [
    "gate/core.ts",
    "gate/build.ts",
    "gate/mounts/web.ts",
    "deploy/hosts/aws/gate.ts",
    "deploy/hosts/aws/template.ts",
    "server/directory/access.ts",
    "server/documents/edit-key.ts",
    "dev/demos/auth-space.spec.ts",
  ],
  law: {
    id: "gate.auth-space-matrix",
    statement:
      "Real gate(), after(), fromFront(), buildFunction(), gateConfig(), gateSettings(), stackTemplate(), access.ts, edit-key.ts, and auth-space.spec.ts uphold every verified baseline fact and current gap in the auth-space diagram.",
    authority:
      "gate/core.ts, gate/build.ts, deploy/hosts/aws/gate.ts, deploy/hosts/aws/template.ts, server/directory/access.ts, server/documents/edit-key.ts, server/identity/caller.ts, dev/demos/auth-space.spec.ts",
  },
  histories: {
    enumerated: [
      { name: "oauth-false-still-takes-bearer-and-pasted", history: "oauth-false-still-takes-bearer-and-pasted" },
      { name: "signed-out-oidc-vs-access-and-logout-param", history: "signed-out-oidc-vs-access-and-logout-param" },
      { name: "health-worker-vs-aws-cloudfront", history: "health-worker-vs-aws-cloudfront" },
      { name: "custom-domains-sso-and-aws-gap", history: "custom-domains-sso-and-aws-gap" },
      { name: "safari-pre-chips-blocked-at-accept", history: "safari-pre-chips-blocked-at-accept" },
      { name: "aws-template-front-key-and-gate-origin", history: "aws-template-front-key-and-gate-origin" },
      { name: "cloudfront-four-functions-near-limit", history: "cloudfront-four-functions-near-limit" },
      { name: "members-only-erga-oauth-via-anyone-none", history: "members-only-erga-oauth-via-anyone-none" },
      { name: "gate-cookies-and-access-open-inventory", history: "gate-cookies-and-access-open-inventory" },
      { name: "device-flow-bridge-and-edit-key-inventory", history: "device-flow-bridge-and-edit-key-inventory" },
      { name: "embedded-agent-turn-grant-primitives", history: "embedded-agent-turn-grant-primitives" },
      { name: "auth-space-spec-verifies-all-combos", history: "auth-space-spec-verifies-all-combos" },
    ],
  },
  states: [
    "oauth-false-still-takes-bearer-and-pasted",
    "signed-out-oidc-vs-access-and-logout-param",
    "health-worker-vs-aws-cloudfront",
    "custom-domains-sso-and-aws-gap",
    "safari-pre-chips-blocked-at-accept",
    "aws-template-front-key-and-gate-origin",
    "cloudfront-four-functions-near-limit",
    "members-only-erga-oauth-via-anyone-none",
    "gate-cookies-and-access-open-inventory",
    "device-flow-bridge-and-edit-key-inventory",
    "embedded-agent-turn-grant-primitives",
    "auth-space-spec-verifies-all-combos",
  ],
  determinism: true,
  model: () => ({ ok: true as const }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(kind, observe) {
        observe("reach", kind);
        const oidcCfg = (overrides: Partial<Config> = {}): Config => ({
          key: TEST_KEY,
          shell: "erga.example.com",
          content: "example-pages.com",
          https: true,
          open: false,
          idp: {
            sso: {
              authorize: "https://idp.example.com/authorize",
              client: "cid",
              scope: "openid email profile",
              end: "https://idp.example.com/logout",
            },
          },
          oauth: true,
          ...overrides,
        });

        switch (kind) {
          case "oauth-false-still-takes-bearer-and-pasted": {
            // Finding 3: today oauth: false disables OAuth discovery/register/token/device,
            // yet callerOf() still accepts Bearer tokens and after() still signs pasted tokens.
            const cfg = oidcCfg({ oauth: false });
            const meta = await gate(makeReq({ host: cfg.shell, path: RESOURCE }), cfg, webPort);
            const srv = await gate(makeReq({ host: cfg.shell, path: SERVER }), cfg, webPort);
            const tok = await seal(webPort, TEST_KEY, "a", { p: "sso", sub: "ada", g: "g1" }, BASE_NOW_S + 3600);
            const bearerRes = await gate(
              makeReq({ host: cfg.shell, method: "POST", path: "/mcp", headers: { authorization: `Bearer ${tok}` } }),
              cfg,
              webPort
            );
            const pasted = await after(
              makeReq({
                host: cfg.shell,
                method: "POST",
                path: "/tokens/new",
                headers: { "sec-fetch-site": "same-origin" },
              }),
              cfg,
              webPort,
              `token g2 ${BASE_NOW_S + 3600}`,
              { kind: "person", p: "sso", sub: "ada", email: "ada@example.com", name: "Ada", i: BASE_NOW_MS, e: BASE_NOW_S + 3600 }
            );
            const awsDef = gateSettings(
              { app: "erga.example.com", appZone: "Z1", pages: "example-pages.com", pagesZone: "Z2" },
              {
                issuer: "https://idp.example.com",
                authorize: "https://idp.example.com/a",
                token: "https://idp.example.com/t",
                clientId: "c",
              }
            );
            observe(
              "ok",
              meta.do === "respond" &&
                meta.status === 401 &&
                srv.do === "respond" &&
                srv.status === 401 &&
                bearerRes.do === "forward" &&
                bearerRes.caller.kind === "agent" &&
                pasted !== null &&
                typeof pasted.headers["x-erga-token"] === "string" &&
                awsDef.oauth === true
            );
            break;
          }
          case "signed-out-oidc-vs-access-and-logout-param": {
            // Finding 4: OIDC SSO forwards /auth/signed-out as nobody to origin (not edge-only),
            // Access redirects to /cdn-cgi/access/logout at gate, and after('end') hardcodes post_logout_redirect_uri.
            const oCfg = oidcCfg();
            const aCfg = oidcCfg({ idp: "access" });
            const oidcOut = await gate(makeReq({ host: oCfg.shell, path: SIGNED_OUT_AT }), oCfg, webPort);
            const accessOut = await gate(makeReq({ host: aCfg.shell, path: SIGNED_OUT_AT }), aCfg, webPort);
            const endRes = await after(makeReq({ host: oCfg.shell, method: "GET", path: SIGNED_OUT_AT }), oCfg, webPort, "end", {
              kind: "none",
            });
            const loc = endRes?.headers.location ?? "";
            observe(
              "ok",
              oidcOut.do === "forward" &&
                oidcOut.caller.kind === "none" &&
                accessOut.do === "respond" &&
                accessOut.status === 302 &&
                accessOut.headers.location === "/cdn-cgi/access/logout" &&
                endRes?.status === 302 &&
                loc.includes("post_logout_redirect_uri=") &&
                !loc.includes("logout_uri=")
            );
            break;
          }
          case "health-worker-vs-aws-cloudfront": {
            const awsCfg: Config = {
              ...gateSettings(
                { app: "erga.example.com", appZone: "Z1", pages: "example-pages.com", pagesZone: "Z2" },
                {
                  issuer: "https://idp.example.com",
                  authorize: "https://idp.example.com/a",
                  token: "https://idp.example.com/t",
                  clientId: "c",
                }
              ),
              key: TEST_KEY,
            };
            const cfPlatform = {
              secret: "s".repeat(32),
              pagesDomain: () => "example-pages.com",
              pagesShared: () => null,
              deploy: { app: "erga.example.com", domains: [] },
              signIn: {
                mode: "gate",
                at: "inside",
                sso: { idp: { sso: { authorize: "https://idp.example.com/a", client: "c", scope: "openid" } }, exchange: async () => null },
              },
              directory: { config: { get: async () => SIGN_IN_DAYS } },
            } as unknown as Platform;
            const cfCfg = await gateConfig(cfPlatform, new URL("https://erga.example.com/api/health"));
            const awsHealth = await gate(makeReq({ host: awsCfg.shell, path: HEALTH }), awsCfg, webPort);
            const cfHealth = await gate(makeReq({ host: cfCfg.shell, path: HEALTH }), cfCfg, webPort);
            observe(
              "ok",
              awsCfg.health === undefined &&
                awsHealth.do === "respond" &&
                awsHealth.status === 401 &&
                cfCfg.health === HEALTH &&
                cfHealth.do === "forward" &&
                cfHealth.caller.kind === "none" &&
                ACCESS_OPEN.includes(HEALTH) &&
                ACCESS_OPEN.includes("/_edge/vouch")
            );
            break;
          }
          case "custom-domains-sso-and-aws-gap": {
            const cfSsoSites = oidcCfg({ sites: ["docs.example.org"] });
            const openNoSites = oidcCfg({ open: true, sites: [] });
            const siteAns = await gate(makeReq({ host: "docs.example.org", path: "/" }), cfSsoSites, webPort);
            const strangerSso = await gate(makeReq({ host: "evil.example.net", path: "/" }), cfSsoSites, webPort);
            const strangerOpen = await gate(makeReq({ host: "evil.example.net", path: "/" }), openNoSites, webPort);
            const awsDef = gateSettings(
              { app: "erga.example.com", appZone: "Z1", pages: "example-pages.com", pagesZone: "Z2" },
              {
                issuer: "https://idp.example.com",
                authorize: "https://idp.example.com/a",
                token: "https://idp.example.com/t",
                clientId: "c",
              }
            );
            observe(
              "ok",
              siteAns.do === "forward" &&
                siteAns.caller.kind === "none" &&
                strangerSso.do === "respond" &&
                strangerSso.status === 404 &&
                strangerOpen.do === "respond" &&
                strangerOpen.status === 404 &&
                awsDef.sites === undefined
            );
            break;
          }
          case "safari-pre-chips-blocked-at-accept": {
            // Finding 7: under SSO + cross-site, a browser that drops Partitioned cookies sends no nonce cookie
            // to accept.<pages>/_edge/accept and gets 400 unsupported at the gate before Erga is ever reached.
            const cfg = oidcCfg();
            const fakeNonceHash = await webPort.sha256("any-nonce");
            const ticket = await seal(
              webPort,
              TEST_KEY,
              "t",
              { n: fakeNonceHash, m: BASE_NOW_S + 3600, p: "sso", sub: "ada" },
              BASE_NOW_S + 60
            );
            const ans = await gate(
              makeReq({
                host: `accept.${cfg.content}`,
                path: "/_edge/accept",
                query: { ticket, back: `https://doc1.${cfg.content}/ada/notes/index.html` },
                headers: { "sec-fetch-dest": "iframe" },
                cookies: {},
              }),
              cfg,
              webPort
            );
            observe(
              "ok",
              ans.do === "respond" &&
                ans.status === 400 &&
                ans.body.includes("This browser can't open documents on this server") &&
                ans.body.includes("Safari 26.2")
            );
            break;
          }
          case "aws-template-front-key-and-gate-origin": {
            const tpl = stackTemplate({
              stack: "erga-example",
              egress: { kind: "nat-instance" },
              domains: { app: "erga.example.com", appZone: "Z1", pages: "example-pages.com", pagesZone: "Z2" },
              edge: { kind: "gate", prefixList: "pl-1234", code: DUMMY_GATE_CODE },
            }) as { Resources: Record<string, { Properties?: Record<string, unknown> }> };
            const appDist = tpl.Resources.AppDistribution?.Properties?.DistributionConfig as {
              Origins: { Id: string; OriginCustomHeaders?: { HeaderName: string }[] }[];
            };
            const machineOrigin = appDist.Origins.find((o) => o.Id === "machine");
            const gateOrigin = appDist.Origins.find((o) => o.Id === "gate");
            const key = "g".repeat(64);
            const passed = fromFront(
              new Request("https://erga.example.com/documents", { headers: { host: "erga.example.com", [FRONT]: key } }),
              key
            );
            const blocked = fromFront(
              new Request("https://erga.example.com/documents", { headers: { host: "erga.example.com", [FRONT]: "wrong" } }),
              key
            );
            observe(
              "ok",
              Boolean(tpl.Resources.AppDistribution) &&
                Boolean(tpl.Resources.PagesDistribution) &&
                machineOrigin?.OriginCustomHeaders?.some((h) => h.HeaderName === FRONT) === true &&
                gateOrigin?.OriginCustomHeaders === undefined &&
                passed !== null &&
                passed.headers.get(FRONT) === null &&
                blocked === null
            );
            break;
          }
          case "cloudfront-four-functions-near-limit": {
            // Proves why CloudFront currently splits into 4 functions: edge, request, and response all sit > 9,500 B
            // out of CloudFront's 10,240 B limit, largely because of cross-site handoff & member-cookie logic.
            const { key: _k, ...cfgNoKey } = oidcCfg({ hours: SIGN_IN_DAYS * 24 });
            const sizes: Record<string, number> = {};
            for (const part of PARTS) {
              const code = await buildFunction(part, cfgNoKey, false);
              sizes[part] = new TextEncoder().encode(code).length;
            }
            observe(
              "ok",
              PARTS.length === 4 &&
                Object.values(sizes).every((n) => n > 0 && n <= FUNCTION_MAX) &&
                sizes.edge > 9500 &&
                sizes.request > 9500 &&
                sizes.response > 9500 &&
                sizes.agents < 9000
            );
            break;
          }
          case "members-only-erga-oauth-via-anyone-none": {
            // Members-only with Erga's own sign-in is Open gate + Anyone=none in server/directory/access.ts,
            // not a separate gate mode: anyoneAccess("none") == "none" and public sharing stays off.
            const ok =
              anyoneAccess("none") === "none" &&
              anyoneAccess("public") === "none" &&
              anyoneAccess("read") === "read" &&
              anyoneAccess("write") === "write" &&
              sharingOn("none", true) === false &&
              sharingOn("public", true) === true;
            observe("ok", ok);
            break;
          }
          case "gate-cookies-and-access-open-inventory": {
            // Verifies exact cookie & ACCESS_OPEN footprint today before parent-fetch deletes __Host-vouch/member/nonce.
            const oidcCookies = GATE_COOKIES(oidcCfg());
            const accessCookies = GATE_COOKIES(oidcCfg({ idp: "access" }));
            observe(
              "ok",
              ACCESS_OPEN.length === 2 &&
                ACCESS_OPEN.includes("/_edge/vouch") &&
                ACCESS_OPEN.includes(HEALTH) &&
                oidcCookies.length === 6 &&
                oidcCookies.includes("__Host-erga") &&
                oidcCookies.includes("__Host-vouch") &&
                oidcCookies.includes("member") &&
                oidcCookies.includes("nonce") &&
                accessCookies.length === 9 &&
                accessCookies.includes("CF_Authorization")
            );
            break;
          }
          case "device-flow-bridge-and-edit-key-inventory": {
            // Verifies today's RFC 8628 device-flow & bridge routes in gate() plus 15-min edit-key & keyed ops.
            const cfg = oidcCfg({ oauth: true });
            const devStart = await gate(makeReq({ host: cfg.shell, method: "POST", path: DEVICE_AUTH }), cfg, webPort);
            const devPoll = await gate(makeReq({ host: cfg.shell, method: "POST", path: DEVICE_POLL }), cfg, webPort);
            const bridgeSh = await gate(makeReq({ host: cfg.shell, method: "GET", path: "/bridge/install.sh" }), cfg, webPort);
            const made = await editKey(TEST_KEY, "ada", "doc12345", { login: "ada", name: "Ada" }, BASE_NOW_MS);
            const opened = await readEditKey(TEST_KEY, made.key, "ada", "doc12345", BASE_NOW_MS + 1000);
            const wrongDoc = await readEditKey(TEST_KEY, made.key, "ada", "other999", BASE_NOW_MS + 1000);
            observe(
              "ok",
              devStart.do === "forward" &&
                devStart.caller.kind === "none" &&
                devPoll.do === "forward" &&
                devPoll.caller.kind === "none" &&
                bridgeSh.do === "forward" &&
                opened?.login === "ada" &&
                wrongDoc === null &&
                isKeyedOp(new URL("https://doc12345-ada.example-pages.com/api/tools/comments?doc=doc12345&key=x")) === true &&
                isKeyedOp(new URL("https://doc12345-ada.example-pages.com/api/tools/comments?doc=doc12345")) === false
            );
            break;
          }
          case "embedded-agent-turn-grant-primitives": {
            // Verifies existing primitives that support per-turn document-scoped agent delegation without a master key:
            // document-scoped Grants.check, non-admin refusal, attribution byLine/VIA, and absence of fork agent-service.ts.
            const stubDir = {
              users: { isAdmin: async (login: string) => login === "admin" },
              find: async (id: string) => (id === "doc-own" || id === "doc-other" ? { id } : null),
              access: async (who: { login: string }, doc: { id: string }) => who.login === "ada" && doc.id === "doc-own",
            } as unknown as Directory;
            const grants = new Grants({} as never, stubDir);
            const okDoc = await grants.check(
              { login: "ada" },
              { scope: "document", docId: "doc-own", expires: BASE_NOW_MS + 15 * 60_000 },
              BASE_NOW_MS
            );
            const otherBlocked = await grants
              .check({ login: "ada" }, { scope: "document", docId: "doc-other", expires: BASE_NOW_MS + 15 * 60_000 }, BASE_NOW_MS)
              .then(() => false)
              .catch(() => true);
            const adminBlocked = await grants
              .check({ login: "ada" }, { scope: "admin", expires: BASE_NOW_MS + 15 * 60_000 }, BASE_NOW_MS)
              .then(() => false)
              .catch(() => true);
            const noForkFile = !existsSync(resolve(import.meta.dir, "../../../server/identity/agent-service.ts"));
            // Option C OAuth DCR + Config.redirects check: external agent callback URI is refused until listed in Config.redirects.
            const extCb = "https://agent.example.com/v1/connectors/oauth/erga/callback";
            const dcrBody = JSON.stringify({
              client_name: "External Agent",
              redirect_uris: [extCb],
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
              token_endpoint_auth_method: "none",
            });
            const dcrReq = makeReq({ method: "POST", host: "erga.example.com", path: "/oauth/register", headers: { [FORM]: dcrBody } });
            const baseOauthCfg: Config = {
              shell: "erga.example.com",
              content: "example-pages.com",
              https: true,
              open: false,
              oauth: true,
              key: TEST_KEY,
              idp: { sso: { authorize: "https://idp.example.com/auth", client: "cid", scope: "openid email" } },
            };
            const dcrRejected = await agents(dcrReq, baseOauthCfg, webPort);
            const dcrAllowed = await agents(dcrReq, { ...baseOauthCfg, redirects: [extCb] }, webPort);
            observe(
              "ok",
              SCOPES.includes("document") &&
                NOT_FOR_AGENTS.length > 0 &&
                okDoc.scope === "document" &&
                okDoc.docId === "doc-own" &&
                okDoc.expires === BASE_NOW_MS + 15 * 60_000 &&
                otherBlocked &&
                adminBlocked &&
                byLine("ada", "External Agent") === "ada, via External Agent" &&
                byLine("ada", VIA.token("External Agent")) === "ada, via a shared agent (External Agent)" &&
                noForkFile &&
                dcrRejected?.do === "respond" &&
                dcrRejected.status === 400 &&
                dcrAllowed?.do === "respond" &&
                dcrAllowed.status === 201
            );
            break;
          }
          case "auth-space-spec-verifies-all-combos": {
            const combos = expandMatrix(AUTH_SPACE_SPEC.matrix);
            const ledger = await verifyDemoSpec(AUTH_SPACE_SPEC, { trace: false });
            observe("ok", combos.length === 54 && ledger.ok === true && ledger.issues.length === 0 && ledger.gateChecks > 300);
            break;
          }
        }
      },
    },
  ],
  check: (kind, trace, expected) =>
    differs("gate.auth-space-matrix", kind, trace.find((o) => o.checkpoint === "ok")?.value, expected.ok) ?? pass,
  calibrations: [
    {
      name: "catches-broken-auth-space-spec-or-gap",
      law: "gate.auth-space-matrix",
      history: "auth-space-spec-verifies-all-combos",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
  ],
});
