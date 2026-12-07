// Auth-simplify verification oracle: pins down concrete behaviors and constraints in gate/,
// server/identity/, server/sites/, deploy/, and worker/render.ts that bear on simplifying
// Erga's authentication design beyond the auth-design proposal.
// Runs directly against real source modules with zero module mocks.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http";
import {
  ACCESS_OPEN,
  after,
  CALLER,
  CALLBACK,
  type Config,
  DEVICE_DONE,
  EXCHANGE,
  gate,
  open,
  seal,
  signInCookies,
} from "../../../gate/core.ts";
import { buildFunction, buildLambda, FUNCTION_MAX, PARTS } from "../../../gate/build.ts";
import { handler as lambdaHandler } from "../../../gate/mounts/aws/lambda.ts";
import { webPort } from "../../../gate/port.ts";
import { publicHealth } from "../../../deploy/cli/running.ts";
import { gateSettings, INLINE_MAX } from "../../../deploy/hosts/aws/gate.ts";
import { accessBypassDomains, accessOAuthConfig } from "../../../deploy/hosts/cloudflare/access.ts";
import { defaultsOf, firstRows, noAnswers } from "../../../deploy/own/plan.ts";
import { CurrentPlatform, toWeb } from "../../../server/http.ts";
import { viewRequest } from "../../../server/identity/admit.ts";
import { deviceDone } from "../../../server/identity/device.ts";
import { afterSignOut, DOMAIN_SIGN_OUT } from "../../../server/identity/domain-pass.ts";
import { signInOf } from "../../../server/identity/mode.ts";
import { makerOf } from "../../../server/identity/tokens-page.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { pageToken, tokenOk } from "../../../server/sites/llm-token.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { BASE_NOW_MS, makeReq, TEST_KEY } from "./harness.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const BASE_NOW_S = Math.floor(BASE_NOW_MS / 1000);
const readSrc = (rel: string) => readFileSync(resolve(ROOT, rel), "utf8");

function runRoute<A>(
  route: Effect.Effect<A, never, HttpServerRequest.HttpServerRequest | CurrentPlatform>,
  req: Request,
  platform: Platform
): Promise<A> {
  return Effect.runPromise(
    route.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req)),
      Effect.provideService(CurrentPlatform, platform)
    )
  );
}

// ============================================================================
// Oracle 1: Real Credential Inventory, CloudFront Budgets & Lambda 400 State Clear
// ============================================================================

type InventoryCase = "aws-bundle-budgets" | "gate-f-and-out-credentials" | "server-signed-kinds-inventory" | "lambda-clears-signin-on-400";

const INVENTORY_CASES: readonly InventoryCase[] = [
  "aws-bundle-budgets",
  "gate-f-and-out-credentials",
  "server-signed-kinds-inventory",
  "lambda-clears-signin-on-400",
];

defineOracle<InventoryCase, InventoryCase, { ok: true }>({
  id: "gate.auth-simplify-credentials-and-aws-budget",
  owns: ["gate/build.ts", "gate/mounts/aws/cloudfront-agents.ts", "gate/mounts/aws/lambda.ts", "server/signed.ts"],
  law: {
    id: "gate.auth-simplify-inventory",
    statement:
      "Current AWS CloudFront functions sit near the 10,240-byte ceiling and Lambda@Edge sits near the 4,096-byte ZipFile ceiling; gate/ seals 11 kinds (including `f.` in cloudfront-agents.ts) plus `__Host-out`; server/signed.ts seals 10 auth/setup/LLM kinds; Lambda@Edge clears `__Host-signin` on 400 because CloudFront skips viewer-response on status >= 400.",
    authority:
      "gate/build.ts, gate/mounts/aws/cloudfront-agents.ts:15,24, gate/mounts/aws/lambda.ts:104-116, server/sites/llm-token.ts:16, server/identity/setup.ts:50-52",
  },
  histories: { enumerated: INVENTORY_CASES.map((c) => ({ name: c, history: c })) },
  states: [...INVENTORY_CASES],
  determinism: true,
  model: () => ({ ok: true as const }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c, observe) {
        observe("reach", c);
        if (c == "aws-bundle-budgets") {
          const cfg = gateSettings(
            { app: "erga.example.com", appZone: "Z1", pages: "pages.example.org", pagesZone: "Z2" },
            {
              issuer: "https://idp.example.com",
              authorize: "https://idp.example.com/authorize",
              token: "https://idp.example.com/token",
              clientId: "client-1",
            }
          );
          const sizes: Record<string, number> = {};
          for (const part of PARTS) {
            const code = await buildFunction(part, cfg);
            sizes[part] = Buffer.byteLength(code);
          }
          const lambda = await buildLambda({
            shell: "erga.example.com",
            region: "us-east-1",
            idp: {
              sso: {
                issuer: "https://idp.example.com",
                token: "https://idp.example.com/token",
                client: "client-1",
                secret: "/erga-gate/example/idp-secret",
              },
            },
          });
          const lambdaBytes = Buffer.byteLength(lambda);
          const ok =
            PARTS.every((p) => sizes[p] <= FUNCTION_MAX) &&
            sizes.edge >= 9500 &&
            sizes.request >= 9500 &&
            lambdaBytes <= INLINE_MAX &&
            lambdaBytes >= 3000;
          observe("ok", ok);
          return;
        }

        if (c == "gate-f-and-out-credentials") {
          const sealed = await seal(webPort, TEST_KEY, "f", {}, BASE_NOW_S + 60);
          const opened = await open(webPort, TEST_KEY, "f", sealed, BASE_NOW_S);
          const agentsSrc = readSrc("gate/mounts/aws/cloudfront-agents.ts");
          const cfg: Config = {
            shell: "erga.example.com",
            content: "pages.example.org",
            https: true,
            open: false,
            key: TEST_KEY,
            idp: { sso: { authorize: "https://idp.example.com/auth", client: "c1", scope: "openid email profile" } },
            oauth: false,
          };
          const outRes = await after(makeReq({ host: "erga.example.com", path: "/auth/logout" }), cfg, webPort, "out", {
            kind: "person",
            p: "sso",
            sub: "u1",
            email: "ada@example.com",
            name: "Ada",
            i: BASE_NOW_S,
            e: BASE_NOW_S + 3600,
          });
          const ok =
            sealed.startsWith("f.") &&
            opened != null &&
            agentsSrc.includes('open(port, c.key, "f"') &&
            agentsSrc.includes('seal(port, c.key, "f"') &&
            outRes != null &&
            outRes.cookies.some((k) => k.startsWith("__Host-out=1;"));
          observe("ok", ok);
          return;
        }

        if (c == "server-signed-kinds-inventory") {
          const expected: [string, string][] = [
            ["server/documents/pages-origin.ts", '"pages-boot"'],
            ["server/documents/pages-origin.ts", '"pages-cookie"'],
            ["server/documents/edit-key.ts", '"edit-key"'],
            ["server/identity/domain-pass.ts", '"domain-pass"'],
            ["server/identity/domain-pass.ts", '"domain-visitor"'],
            ["server/sites/llm-token.ts", '"page-llm"'],
            ["server/identity/accounts.ts", '"join"'],
            ["server/identity/setup-link.ts", '"setup-link"'],
            ["server/identity/setup.ts", '"setup"'],
            ["server/identity/setup.ts", '"setup-github"'],
          ];
          const allPresent = expected.every(([file, purpose]) => readSrc(file).includes(purpose));
          const tok = await pageToken("test-secret", "doc12345", BASE_NOW_MS);
          const ok =
            allPresent &&
            (await tokenOk("test-secret", tok, "doc12345", BASE_NOW_MS)) &&
            !(await tokenOk("test-secret", tok, "otherdoc", BASE_NOW_MS));
          observe("ok", ok);
          return;
        }

        const prev = (globalThis as Record<string, unknown>).GATE_LAMBDA;
        (globalThis as Record<string, unknown>).GATE_LAMBDA = {
          shell: "erga.example.com",
          region: "us-east-1",
          idp: { sso: { issuer: "https://idp.example.com", token: "https://idp.example.com/token", client: "c1", secret: "p" } },
        };
        try {
          const res = await lambdaHandler(
            {
              Records: [
                {
                  cf: {
                    request: {
                      method: "GET",
                      uri: CALLBACK,
                      headers: {
                        [EXCHANGE]: [
                          {
                            value: Buffer.from(JSON.stringify({ do: "exchange", idp: "unknown", code: "x", verifier: "v" })).toString(
                              "base64url"
                            ),
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
            undefined,
            { fetch: (async () => new Response("fail", { status: 400 })) as unknown as typeof fetch, secret: async () => "sec" }
          );
          const setCookie = res.headers["set-cookie"]?.[0]?.value ?? "";
          observe("ok", res.status == "400" && setCookie.startsWith("__Host-signin=;"));
        } finally {
          if (prev === undefined) delete (globalThis as Record<string, unknown>).GATE_LAMBDA;
          else (globalThis as Record<string, unknown>).GATE_LAMBDA = prev;
        }
      },
    },
  ],
  check: (c, trace, expected) =>
    differs("gate.auth-simplify-inventory", c, trace.find((o) => o.checkpoint === "ok")?.value, expected.ok) ?? pass,
  calibrations: [
    {
      name: "catches-missing-f-credential-check",
      law: "gate.auth-simplify-inventory",
      history: "gate-f-and-out-credentials",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
  ],
});

// ============================================================================
// Oracle 2: Cloudflare Access Bypass Redundancy & /oauth/device/done Dependency
// ============================================================================

type AccessCase = "public-health-gates-to-d1-fallback" | "access-oauth-registers-device-done" | "device-done-serves-access-remote-code";
const ACCESS_CASES: readonly AccessCase[] = [
  "public-health-gates-to-d1-fallback",
  "access-oauth-registers-device-done",
  "device-done-serves-access-remote-code",
];

defineOracle<AccessCase, AccessCase, { ok: true }>({
  id: "gate.auth-simplify-access-bypass-and-remote-device",
  owns: ["deploy/cli/running.ts", "deploy/hosts/cloudflare/access.ts", "server/identity/device.ts"],
  law: {
    id: "gate.auth-simplify-access-contracts",
    statement:
      "publicHealth() treats 302/401/403 from /api/health as `{ at: 'gate' }` (triggering D1 health-row fallback, so /api/health does not require a Cloudflare Access Bypass app once /_edge/vouch is removed); accessOAuthConfig() registers /oauth/device/done and deviceDone renders the one-time remote code copy page behind Access (so deleting device.ts wholesale breaks remote bridge login behind Access).",
    authority: "deploy/cli/running.ts:53-75,118-135, deploy/hosts/cloudflare/access.ts:68-88, server/identity/device.ts:186-211",
  },
  histories: { enumerated: ACCESS_CASES.map((c) => ({ name: c, history: c })) },
  states: [...ACCESS_CASES],
  determinism: true,
  model: () => ({ ok: true as const }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c, observe) {
        observe("reach", c);
        if (c == "public-health-gates-to-d1-fallback") {
          const gatedStatuses = await Promise.all(
            [302, 401, 403].map((status) => publicHealth("erga.example.com", async () => new Response("login", { status })))
          );
          const okRep = await publicHealth("erga.example.com", async () =>
            Response.json({ ok: true, version: "v1", upload: null, checks: {} })
          );
          const ok =
            gatedStatuses.every((g) => g.at == "gate") &&
            okRep.at == "report" &&
            okRep.ok &&
            okRep.version == "v1" &&
            ACCESS_OPEN.join(",") == "/_edge/vouch,/api/health" &&
            accessBypassDomains("erga.example.com").join(",") == "erga.example.com/_edge/vouch,erga.example.com/api/health";
          observe("ok", ok);
          return;
        }

        if (c == "access-oauth-registers-device-done") {
          const cfg = accessOAuthConfig("erga.example.com");
          observe("ok", cfg.dynamic_client_registration.allowed_uris.includes(`https://erga.example.com${DEVICE_DONE}`));
          return;
        }

        const callerB64 = webPort.enc(
          JSON.stringify({ kind: "person", p: "access", sub: "u1", email: "ada@example.com", name: "Ada", i: BASE_NOW_S })
        );
        const req = new Request(`https://erga.example.com${DEVICE_DONE}?code=ACCESS_CODE_123`, {
          headers: { [CALLER]: callerB64 },
        });
        const session: Session = { login: "ada", name: "Ada", admin: true };
        const fakePlatform = {
          signIn: { mode: "gate", at: "inside", sso: { idp: "access", team: "example", aud: "aud-1" } },
          sessionOf: async () => session,
          directory: {
            users: { isAdmin: async () => true },
            config: { get: async () => "" },
          },
          deploy: { app: "erga.example.com", pages: null, domains: [], deployer: null },
        } as unknown as Platform;
        const res = toWeb(await runRoute(deviceDone, req, fakePlatform));
        const body = await res.text();
        observe("ok", res.status == 200 && body.includes("ACCESS_CODE_123") && body.includes("Copy this code to your terminal"));
      },
    },
  ],
  check: (c, trace, expected) =>
    differs("gate.auth-simplify-access-contracts", c, trace.find((o) => o.checkpoint === "ok")?.value, expected.ok) ?? pass,
  calibrations: [
    {
      name: "catches-broken-access-remote-device-done",
      law: "gate.auth-simplify-access-contracts",
      history: "device-done-serves-access-remote-code",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
  ],
});

// ============================================================================
// Oracle 3: Perimeter vs Directory Anyone, OIDC_PROVIDER & Person vs Agent Boundary
// ============================================================================

type BoundaryCase = "sso-perimeter-vs-directory-anyone" | "oidc-provider-open-only" | "person-cookie-vs-agent-bearer-boundary";
const BOUNDARY_CASES: readonly BoundaryCase[] = [
  "sso-perimeter-vs-directory-anyone",
  "oidc-provider-open-only",
  "person-cookie-vs-agent-bearer-boundary",
];

defineOracle<BoundaryCase, BoundaryCase, { ok: true }>({
  id: "gate.auth-simplify-perimeter-and-idp-boundaries",
  owns: ["deploy/own/plan.ts", "server/identity/mode.ts", "server/identity/tokens-page.ts", "gate/core.ts"],
  law: {
    id: "gate.auth-simplify-boundaries",
    statement:
      "SSO sets D1 `anyone_access = 'write'` (via firstRows) while enforcing `open: false` at the gate (so perimeter cannot collapse into Directory Anyone); OIDC_PROVIDER is rejected whenever GATE_KEY or SSO is set; session cookies (`s.`) enforce CSRF and may mint tokens via makerOf while agent Bearer tokens (`a.`) bypass CSRF and are forbidden from makerOf.",
    authority:
      "deploy/own/plan.ts:236-240,328-339, server/identity/mode.ts:64-66, gate/core.ts:418-452, server/identity/tokens-page.ts:30-37",
  },
  histories: { enumerated: BOUNDARY_CASES.map((c) => ({ name: c, history: c })) },
  states: [...BOUNDARY_CASES],
  determinism: true,
  model: () => ({ ok: true as const }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c, observe) {
        observe("reach", c);
        if (c == "sso-perimeter-vs-directory-anyone") {
          const ssoAns = { ...noAnswers("erga.example.com"), signIn: "sso" as const, issuer: "https://idp.example.com", client: "c1" };
          const rows = firstRows(ssoAns, BASE_NOW_MS);
          const anyoneRow = rows.find((r) => r.table == "server_config" && r.row.key == "anyone_access");
          const closedCfg: Config = {
            shell: "erga.example.com",
            content: "pages.example.org",
            https: true,
            open: false,
            key: TEST_KEY,
            idp: { sso: { authorize: "https://idp.example.com/auth", client: "c1", scope: "openid email profile" } },
            oauth: false,
          };
          const blocked = await gate(
            makeReq({ host: "erga.example.com", path: "/documents", headers: { accept: "text/html", "sec-fetch-dest": "document" } }),
            closedCfg,
            webPort
          );
          const allowed = await gate(
            makeReq({ host: "erga.example.com", path: "/documents", headers: { accept: "text/html", "sec-fetch-dest": "document" } }),
            { ...closedCfg, open: true },
            webPort
          );
          observe(
            "ok",
            anyoneRow?.row.value == '"write"' &&
              defaultsOf(ssoAns).public_sharing === false &&
              blocked.do == "respond" &&
              blocked.status == 302 &&
              allowed.do == "forward" &&
              allowed.caller.kind == "none"
          );
          return;
        }

        if (c == "oidc-provider-open-only") {
          const emptyApps = { github: { clientId: "", secret: "" }, google: { clientId: "", secret: "" } };
          const emptyOrigins = { github: null, google: null };
          const oidcJson = JSON.stringify({
            label: "Test",
            oidc: {
              issuer: "https://idp.example.com",
              authorize: "https://idp.example.com/auth",
              token: "https://idp.example.com/tok",
              client: "c1",
            },
          });
          const openMode = signInOf({
            gate: "",
            sso: "",
            ssoSecret: "",
            oidc: oidcJson,
            oidcSecret: "secret-1234567890",
            apps: emptyApps,
            origins: emptyOrigins,
          });
          const rejects = [
            { gate: "gate-key-value", sso: "" },
            { gate: "", sso: JSON.stringify({ access: { team: "t", aud: "a" } }) },
          ].every((combo) => {
            try {
              signInOf({
                ...combo,
                ssoSecret: "",
                oidc: oidcJson,
                oidcSecret: "secret-1234567890",
                apps: emptyApps,
                origins: emptyOrigins,
              });
              return false;
            } catch {
              return true;
            }
          });
          observe("ok", openMode.mode == "oauth" && openMode.issuer != null && rejects);
          return;
        }

        const cfg: Config = {
          shell: "erga.example.com",
          content: "pages.example.org",
          https: true,
          open: false,
          key: TEST_KEY,
          idp: { sso: { authorize: "https://idp.example.com/auth", client: "c1", scope: "openid email profile" } },
          oauth: true,
        };
        const issued = await signInCookies(BASE_NOW_MS, cfg, webPort, {
          p: "sso",
          sub: "u1",
          email: "ada@example.com",
          name: "Ada",
        });
        const sTok =
          issued
            .find((k) => k.startsWith("__Host-erga="))
            ?.split(";")[0]
            ?.slice("__Host-erga=".length) ?? "";
        const aTok = await seal(webPort, TEST_KEY, "a", { p: "sso", sub: "u1", g: "grant-1" }, BASE_NOW_S + 3600);
        const crossOriginPostWithCookie = await gate(
          makeReq({
            method: "POST",
            host: "erga.example.com",
            path: "/api/tools/list",
            headers: { origin: "https://evil.example.org" },
            cookies: { "__Host-erga": [sTok] },
          }),
          cfg,
          webPort
        );
        const crossOriginPostWithBearer = await gate(
          makeReq({
            method: "POST",
            host: "erga.example.com",
            path: "/api/tools/list",
            headers: { origin: "https://evil.example.org", authorization: `Bearer ${aTok}` },
          }),
          cfg,
          webPort
        );
        const agentReq = new Request("https://erga.example.com/tokens/new", {
          headers: { [CALLER]: webPort.enc(JSON.stringify({ kind: "agent", p: "sso", sub: "u1", g: "grant-1" })) },
        });
        const personReq = new Request("https://erga.example.com/tokens/new", {
          headers: {
            [CALLER]: webPort.enc(
              JSON.stringify({ kind: "person", p: "sso", sub: "u1", email: "ada@example.com", name: "Ada", i: BASE_NOW_S })
            ),
          },
        });
        const mkPlat = (session: Session) => ({ sessionOf: async () => session }) as unknown as Platform;
        const asAgent = await runRoute(
          makerOf,
          agentReq,
          mkPlat({
            login: "ada",
            name: "Ada",
            admin: true,
            agent: {
              id: "grant-1",
              login: "ada",
              label: "Bridge",
              scope: "admin",
              docId: null,
              created: 0,
              expires: BASE_NOW_MS + 1000,
              lastUsed: null,
            },
          })
        );
        const asView = await runRoute(makerOf, personReq, mkPlat({ login: "ada", name: "Ada", onlyDoc: "doc1", view: true }));
        const asPerson = await runRoute(makerOf, personReq, mkPlat({ login: "ada", name: "Ada", admin: true }));
        observe(
          "ok",
          crossOriginPostWithCookie.do == "respond" &&
            crossOriginPostWithCookie.status == 403 &&
            crossOriginPostWithBearer.do == "forward" &&
            crossOriginPostWithBearer.caller.kind == "agent" &&
            asAgent == null &&
            asView == null &&
            asPerson?.login == "ada"
        );
      },
    },
  ],
  check: (c, trace, expected) =>
    differs("gate.auth-simplify-boundaries", c, trace.find((o) => o.checkpoint === "ok")?.value, expected.ok) ?? pass,
  calibrations: [
    {
      name: "catches-person-agent-boundary-collapse",
      law: "gate.auth-simplify-boundaries",
      history: "person-cookie-vs-agent-bearer-boundary",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
  ],
});

// ============================================================================
// Oracle 4: worker/render.ts Pages-Cookie Coupling & Custom-Domain Sign-Out Chain
// ============================================================================

type CouplingCase = "render-depends-on-pages-cookie-and-disables-sw" | "custom-domain-signout-chain";
const COUPLING_CASES: readonly CouplingCase[] = ["render-depends-on-pages-cookie-and-disables-sw", "custom-domain-signout-chain"];

defineOracle<CouplingCase, CouplingCase, { ok: true }>({
  id: "gate.auth-simplify-render-and-custom-domains",
  owns: ["worker/render.ts", "page-runtime/inline/page-in-process.ts", "server/identity/admit.ts", "server/identity/domain-pass.ts"],
  law: {
    id: "gate.auth-simplify-couplings",
    statement:
      "worker/render.ts relies on readPagesBoot/readPagesCookie/passCookieName and viewRequest's cookie argument while page-in-process.ts disables navigator.serviceWorker (so parent-fetch cutover must update worker/render.ts before deleting pages-boot/pages-cookie); afterSignOut chains through deploy.domains[0]/_erga/sign-out solely for domain-pass's erga_visitor cookie.",
    authority:
      "worker/render.ts:71,452-499, page-runtime/inline/page-in-process.ts:22, server/identity/admit.ts:183-195, server/identity/domain-pass.ts:48-49",
  },
  histories: { enumerated: COUPLING_CASES.map((c) => ({ name: c, history: c })) },
  states: [...COUPLING_CASES],
  determinism: true,
  model: () => ({ ok: true as const }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c, observe) {
        observe("reach", c);
        if (c == "render-depends-on-pages-cookie-and-disables-sw") {
          const renderSrc = readSrc("worker/render.ts");
          const inProcSrc = readSrc("page-runtime/inline/page-in-process.ts");
          const hasSyms = ["readPagesBoot", "readPagesCookie", "passCookieName"].every((s) => renderSrc.includes(s));
          const disablesSw = inProcSrc.includes('Object.defineProperty(Navigator.prototype, "serviceWorker", { get: () => undefined })');
          const vr = viewRequest(
            "https://doc.pages.example.org/ada/doc/index.html",
            {
              method: "GET",
              headers: new Headers({ cookie: "__Host-erga=forged", authorization: "Bearer forged", [CALLER]: '{"kind":"person"}' }),
            },
            null,
            "__Host-erga-pass=in-process-cookie"
          );
          observe(
            "ok",
            hasSyms &&
              disablesSw &&
              vr.headers.get("authorization") == null &&
              vr.headers.get(CALLER) == null &&
              vr.headers.get("cookie") == "__Host-erga-pass=in-process-cookie"
          );
          return;
        }

        const url = new URL("https://erga.example.com/auth/logout");
        const withDomains = {
          signIn: {
            mode: "oauth",
            apps: { github: { clientId: "", secret: "" }, google: { clientId: "", secret: "" } },
            origins: { github: null, google: null },
            issuer: null,
          },
          deploy: { app: "erga.example.com", pages: null, domains: ["blog.example.org", "docs.example.net"], deployer: null },
        } as unknown as Platform;
        const withoutDomains = { ...withDomains, deploy: { ...withDomains.deploy, domains: [] } } as unknown as Platform;
        observe(
          "ok",
          afterSignOut(withDomains, url) == `https://blog.example.org${DOMAIN_SIGN_OUT}` && afterSignOut(withoutDomains, url) == "/"
        );
      },
    },
  ],
  check: (c, trace, expected) =>
    differs("gate.auth-simplify-couplings", c, trace.find((o) => o.checkpoint === "ok")?.value, expected.ok) ?? pass,
  calibrations: [
    {
      name: "catches-missing-render-coupling",
      law: "gate.auth-simplify-couplings",
      history: "render-depends-on-pages-cookie-and-disables-sw",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
  ],
});
