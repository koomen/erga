// Agent-auth security fixes oracle (gate side): asserts Findings B (SSO perimeter) and C (revoked
// grant refresh) are fixed on both the Worker mount and the built CloudFront Functions + Lambda,
// and that all AWS edge bundles stay within CloudFront's 10 KB / 4 KB limits.

import { Schema } from "effect";
import { buildFunction, buildLambda, FUNCTION_MAX, PARTS } from "../../../gate/build.ts";
import { after, ASK, CALLER, type Config, FORM, gate, open, seal } from "../../../gate/core.ts";
import { handle } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { gateSettings, INLINE_MAX } from "../../../deploy/hosts/aws/gate.ts";
import { distribution } from "../../machines/gate/model/cloudfront.ts";
import { World } from "../../machines/gate/model/world.ts";
import { defineOracle, differs, pass } from "../index.ts";
import "./agents-switch-and-grants.ts";
import { BASE_NOW_MS, makeReq, TEST_KEY } from "./harness.ts";

const BASE_NOW_S = Math.floor(BASE_NOW_MS / 1000);
const ORIGIN = "https://erga.example.com";

const GateFixSchema = Schema.Literals([
  "sso-blocks-unauth-llms-and-bridge-routes",
  "revoked-grant-cannot-refresh-at-gate-or-mounts",
  "revoked-grant-cannot-refresh-on-cloudfront",
  "aws-edge-function-and-lambda-budgets",
  "external-agents-switch-enforced-on-every-mount",
]);
type GateFix = typeof GateFixSchema.Type;

function ssoCfg(overrides: Partial<Config> = {}): Config {
  return {
    key: TEST_KEY,
    shell: "erga.example.com",
    content: "pages.example.com",
    https: true,
    open: false,
    idp: { sso: { authorize: "https://idp.example.com/auth", client: "cid", scope: "openid email profile" } },
    agents: "oauth",
    ...overrides,
  };
}

defineOracle<GateFix, GateFix, { ok: true }>({
  id: "gate.agent-auth-fixes",
  owns: [
    "gate/core.ts",
    "gate/agents.ts",
    "gate/mounts/web.ts",
    "gate/mounts/aws/cloudfront-agents.ts",
    "gate/mounts/aws/cloudfront-request.ts",
    "gate/mounts/aws/cloudfront-response.ts",
    "gate/mounts/aws/lambda.ts",
    "gate/build.ts",
    "deploy/hosts/aws/gate.ts",
  ],
  law: {
    id: "gate.agent-auth-fixes",
    statement:
      "Behind SSO (open:false), unauthenticated GET /llms.txt and /bridge/{install.sh,latest.json,bridge.js} never reach origin (401 for non-page, 302 to sign-in for browser page), while signed-in users/agents and open deployments still reach them; /oauth/token refresh verifies the grant at origin so revoked grants cannot mint new tokens on Worker or CloudFront; all AWS edge bundles stay within CloudFront's 10,240 B / 4,096 B limits.",
    authority: "gate/core.ts; gate/agents.ts; gate/mounts/web.ts; gate/mounts/aws/; deploy/hosts/aws/gate.ts",
  },
  histories: {
    enumerated: [
      { name: "sso-blocks-unauth-llms-and-bridge-routes", history: "sso-blocks-unauth-llms-and-bridge-routes" },
      { name: "revoked-grant-cannot-refresh-at-gate-or-mounts", history: "revoked-grant-cannot-refresh-at-gate-or-mounts" },
      {
        name: "revoked-grant-cannot-refresh-on-cloudfront",
        history: "revoked-grant-cannot-refresh-on-cloudfront",
      },
      { name: "aws-edge-function-and-lambda-budgets", history: "aws-edge-function-and-lambda-budgets" },
      { name: "external-agents-switch-enforced-on-every-mount", history: "external-agents-switch-enforced-on-every-mount" },
    ],
  },
  states: [
    "sso-blocks-unauth-llms-and-bridge-routes",
    "revoked-grant-cannot-refresh-at-gate-or-mounts",
    "revoked-grant-cannot-refresh-on-cloudfront",
    "aws-edge-function-and-lambda-budgets",
    "external-agents-switch-enforced-on-every-mount",
  ],
  determinism: true,
  model: () => ({ ok: true as const }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(kind, observe) {
        observe("reach", kind);
        switch (kind) {
          case "sso-blocks-unauth-llms-and-bridge-routes": {
            const cfg = ssoCfg({ open: false, agents: "oauth" });
            const getPaths = ["/llms.txt", "/bridge/install.sh", "/bridge/latest.json", "/bridge/bridge.js"];
            // Non-page unauthenticated GET behind SSO -> 401 (never forward to origin).
            const apiAns = await Promise.all(getPaths.map((path) => gate(makeReq({ method: "GET", host: cfg.shell, path }), cfg, webPort)));
            // Browser page unauthenticated GET behind SSO -> 302 to /_edge/sign-in (never forward to origin).
            const pageAns = await Promise.all(
              getPaths.map((path) =>
                gate(makeReq({ method: "GET", host: cfg.shell, path, headers: { "sec-fetch-dest": "document" } }), cfg, webPort)
              )
            );
            // Authenticated agent can still fetch them behind SSO.
            const tok = await seal(webPort, TEST_KEY, "a", { p: "sso", sub: "u1", g: "g1" }, BASE_NOW_S + 3600);
            const agentAns = await Promise.all(
              getPaths.map((path) =>
                gate(makeReq({ method: "GET", host: cfg.shell, path, headers: { authorization: `Bearer ${tok}` } }), cfg, webPort)
              )
            );
            // Open deployments (open: true) still forward them as nobody.
            const openCfg = ssoCfg({ open: true, agents: "oauth" });
            const openAns = await Promise.all(
              getPaths.map((path) => gate(makeReq({ method: "GET", host: openCfg.shell, path }), openCfg, webPort))
            );
            // Removed RFC 8628 device flow POST routes never bypass SSO in any agent mode.
            const removedDevicePaths = ["/oauth/device_authorization", "/oauth/device_authorization/poll"];
            const devOn = await Promise.all(
              removedDevicePaths.map((path) => gate(makeReq({ method: "POST", host: cfg.shell, path }), cfg, webPort))
            );
            const offCfg = ssoCfg({ open: false, agents: "off" });
            const bridgeCfg = ssoCfg({ open: false, agents: "bridge" });
            const devOff = await Promise.all(
              removedDevicePaths.map((path) => gate(makeReq({ method: "POST", host: offCfg.shell, path }), offCfg, webPort))
            );
            const devBridge = await Promise.all(
              removedDevicePaths.map((path) => gate(makeReq({ method: "POST", host: bridgeCfg.shell, path }), bridgeCfg, webPort))
            );
            const ok =
              apiAns.every((a) => a.do === "respond" && a.status === 401) &&
              pageAns.every((a) => a.do === "respond" && a.status === 302 && a.headers.location?.startsWith("/_edge/sign-in")) &&
              agentAns.every((a) => a.do === "forward" && a.caller.kind === "agent") &&
              openAns.every((a) => a.do === "forward" && a.caller.kind === "none") &&
              devOn.every((a) => a.do === "respond" && a.status === 401) &&
              devOff.every((a) => a.do === "respond" && a.status === 401) &&
              devBridge.every((a) => a.do === "respond" && a.status === 401);
            observe("ok", ok);
            break;
          }
          case "revoked-grant-cannot-refresh-at-gate-or-mounts": {
            const nowS = Math.floor(Date.now() / 1000);
            const cfg = ssoCfg();
            const rTok = await seal(
              webPort,
              TEST_KEY,
              "r",
              { p: "sso", sub: "u1", g: "grant-1", k: "Erga-Bridge.abc123", u: nowS + 86400 * 30, x: "ex1" },
              nowS + 86400 * 30
            );
            const body = new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: rTok,
              client_id: "Erga-Bridge.abc123",
            }).toString();

            // 1. Pure gate() must NOT directly mint a token on unverified refresh_token.
            const directAns = await gate(
              makeReq({ method: "POST", host: cfg.shell, path: "/oauth/token", now: nowS * 1000, headers: { [FORM]: body } }),
              cfg,
              webPort
            );
            const gateDefersToOrigin = directAns.do !== "respond";

            // 2. Worker mount (gate/mounts/web.ts) verifies the grant at origin: live -> 200, revoked -> 400 invalid_grant.
            let grantRevoked = false;
            const workerReq = () =>
              new Request(`${ORIGIN}/oauth/token`, {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body,
              });
            const workerMount = {
              config: () => cfg,
              port: webPort,
              exchange: async () => new Response("no", { status: 400 }),
              upstream: async (req: Request) => {
                const raw = req.headers.get(CALLER);
                const who = raw ? (JSON.parse(Buffer.from(raw, "base64url").toString()) as { kind?: string; g?: string }) : null;
                if (who?.kind === "agent" && who.g === "grant-1" && !grantRevoked) {
                  return new Response("", { status: 200, headers: { [ASK]: "refresh" } });
                }
                return new Response("Sign in first", { status: 401 });
              },
            };
            const liveRes = await handle(workerReq(), workerMount);
            const liveJson = liveRes.status === 200 ? ((await liveRes.json()) as { access_token?: string }) : null;
            const liveOpened = liveJson?.access_token ? await open(webPort, TEST_KEY, "a", liveJson.access_token, nowS) : null;

            grantRevoked = true;
            const revokedRes = await handle(workerReq(), workerMount);
            const revokedJson = (await revokedRes.json().catch(() => null)) as { error?: string } | null;

            const ok =
              gateDefersToOrigin &&
              liveRes.status === 200 &&
              liveOpened?.g === "grant-1" &&
              revokedRes.status === 400 &&
              revokedJson?.error === "invalid_grant";
            observe("ok", ok);
            break;
          }
          case "revoked-grant-cannot-refresh-on-cloudfront": {
            // No mount keeps a list of people or of grants: refreshing a revoked grant must be refused (400
            // invalid_grant) because the origin checks the grant.
            const w = new World({ open: false, idp: "oidc", site: "cross" }, { mount: "cloudfront" });
            w.front = await distribution(w);
            const nowS = Math.floor(Date.now() / 1000);
            const rTok = await seal(
              webPort,
              w.c.key,
              "r",
              { p: "sso", sub: "sub-ada", g: "g7", k: "Claude-Code.x1y2z3", u: nowS + 86400 * 30, x: "ex1" },
              nowS + 86400 * 30
            );
            const doRefresh = () =>
              w.fetch(
                new Request(`${w.origin()}/oauth/token`, {
                  method: "POST",
                  headers: { "content-type": "application/x-www-form-urlencoded" },
                  body: new URLSearchParams({
                    grant_type: "refresh_token",
                    refresh_token: rTok,
                    client_id: "Claude-Code.x1y2z3",
                  }).toString(),
                })
              );

            const before = await doRefresh();
            const beforeBody = before.status === 200 ? ((await before.json()) as { access_token?: string }) : null;

            // The grant is revoked at the origin.
            w.revokeGrants();
            const afterRemove = await doRefresh();
            const afterBody = (await afterRemove.json().catch(() => null)) as { error?: string } | null;

            const ok =
              before.status === 200 &&
              !!beforeBody?.access_token?.startsWith("a.") &&
              afterRemove.status === 400 &&
              afterBody?.error === "invalid_grant";
            observe("ok", ok);
            break;
          }
          case "aws-edge-function-and-lambda-budgets": {
            const awsCfg = gateSettings(
              { app: "erga.example.com", appZone: "Z1", pages: "example-pages.com", pagesZone: "Z2" },
              {
                issuer: "https://idp.example.com",
                authorize: "https://idp.example.com/auth",
                token: "https://idp.example.com/token",
                end: "https://idp.example.com/logout",
                clientId: "cid",
              },
              14
            );
            const sizes = Object.fromEntries(
              await Promise.all(PARTS.map(async (p) => [p, (await buildFunction(p, awsCfg)).length] as const))
            );
            const lam = await buildLambda({
              shell: "erga.example.com",
              region: "us-east-1",
              idp: {
                sso: {
                  issuer: "https://idp.example.com",
                  token: "https://idp.example.com/token",
                  client: "cid",
                  secret: "/erga-gate/s/idp-secret",
                },
              },
            });
            const ok =
              PARTS.length === 4 &&
              awsCfg.agents === "bridge" &&
              sizes.edge <= FUNCTION_MAX &&
              sizes.request <= FUNCTION_MAX &&
              sizes.response <= FUNCTION_MAX &&
              sizes.agents <= FUNCTION_MAX &&
              lam.length <= INLINE_MAX;
            observe("ok", ok);
            break;
          }
          case "external-agents-switch-enforced-on-every-mount": {
            // Finding 3: agents: "off" blocks valid Bearer tokens, pasted token minting, /mcp, /tokens/new, and OAuth
            // on BOTH Worker and CloudFront mounts; agents: "bridge" enables local OAuth (loopback) + Bearer + pasted tokens
            // while refusing hosted connectors' callbacks (400).
            const nowS = Math.floor(Date.now() / 1000);
            const results: boolean[] = [];
            for (const mount of ["worker", "cloudfront"] as const) {
              const wOff = new World({ open: false, idp: "oidc", site: "cross" }, { mount, agents: "off" });
              if (mount === "cloudfront") wOff.front = await distribution(wOff);
              const wBridge = new World({ open: false, idp: "oidc", site: "cross" }, { mount, agents: "bridge" });
              if (mount === "cloudfront") wBridge.front = await distribution(wBridge);

              const tokOff = await seal(webPort, wOff.c.key, "a", { p: "sso", sub: "sub-ada", g: "g7" }, nowS + 3600);
              const tokBridge = await seal(webPort, wBridge.c.key, "a", { p: "sso", sub: "sub-ada", g: "g7" }, nowS + 3600);
              const shellOff = await seal(
                webPort,
                wOff.c.key,
                "s",
                { p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: nowS * 1000 },
                nowS + 3600
              );
              const shellBridge = await seal(
                webPort,
                wBridge.c.key,
                "s",
                { p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: nowS * 1000 },
                nowS + 3600
              );

              // Valid Bearer token rejected on agents: "off" (401), accepted on agents: "bridge" (200).
              const offBearer = await wOff.fetch(
                new Request(`${wOff.origin()}/api/docs`, { headers: { authorization: `Bearer ${tokOff}` } })
              );
              const bridgeBearer = await wBridge.fetch(
                new Request(`${wBridge.origin()}/api/docs`, { headers: { authorization: `Bearer ${tokBridge}` } })
              );
              // Signed-in human hitting /mcp, /tokens/new, /oauth/authorize on agents: "off" -> 404 (never reaches origin).
              const personH = (s: string) => ({ cookie: `__Host-erga=${s}`, "sec-fetch-site": "same-origin", origin: wOff.origin() });
              const offMcp = await wOff.fetch(new Request(`${wOff.origin()}/mcp`, { method: "POST", headers: personH(shellOff) }));
              const offNewTok = await wOff.fetch(
                new Request(`${wOff.origin()}/tokens/new`, { method: "POST", headers: personH(shellOff) })
              );
              const offAuthz = await wOff.fetch(new Request(`${wOff.origin()}/oauth/authorize`, { headers: personH(shellOff) }));
              // On agents: "bridge", local OAuth works (loopback DCR -> 201, /oauth/authorize without params -> 400),
              // hosted connectors' callbacks are refused (400), and /settings/tokens mints x-erga-token.
              const bridgeAuthzBad = await wBridge.fetch(
                new Request(`${wBridge.origin()}/oauth/authorize`, { headers: personH(shellBridge) })
              );
              const bridgeRegLocal = await wBridge.fetch(
                new Request(`${wBridge.origin()}/oauth/register`, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ client_name: "Erga Bridge", redirect_uris: ["http://127.0.0.1:4321/callback"] }),
                })
              );
              const bridgeRegHosted = await wBridge.fetch(
                new Request(`${wBridge.origin()}/oauth/register`, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }),
                })
              );
              const bridgeMint = await wBridge.fetch(
                new Request(`${wBridge.origin()}/settings/tokens`, { method: "POST", headers: personH(shellBridge) })
              );
              // Even if origin asked `token`, agents: "off" refuses to mint in after().
              const offMint = await wOff.fetch(
                new Request(`${wOff.origin()}/settings/tokens`, { method: "POST", headers: personH(shellOff) })
              );
              results.push(
                offBearer.status === 401 &&
                  !(offBearer.headers.get("www-authenticate") ?? "").includes("resource_metadata") &&
                  bridgeBearer.status === 200 &&
                  offMcp.status === 404 &&
                  offNewTok.status === 404 &&
                  offAuthz.status === 404 &&
                  offMint.headers.get("x-erga-token") === null &&
                  bridgeAuthzBad.status === 400 &&
                  bridgeRegLocal.status === 201 &&
                  bridgeRegHosted.status === 400 &&
                  bridgeMint.status === 200 &&
                  !!bridgeMint.headers.get("x-erga-token")?.startsWith("a.")
              );
            }
            // Also check pure after() refuses token mint on agents: "off".
            const offDirect = await after(
              makeReq({ method: "POST", host: "erga.example.com", path: "/tokens/new", headers: { "sec-fetch-site": "same-origin" } }),
              ssoCfg({ agents: "off" }),
              webPort,
              `token g1 ${BASE_NOW_S + 3600}`,
              { kind: "person", p: "sso", sub: "u1", email: "a@example.com", name: "A", i: BASE_NOW_MS, e: BASE_NOW_S + 3600 }
            );
            observe("ok", results.every(Boolean) && offDirect === null);
            break;
          }
        }
      },
    },
  ],
  check: (kind, trace, expected) =>
    differs("gate.agent-auth-fixes", kind, trace.find((o) => o.checkpoint === "ok")?.value, expected.ok) ?? pass,
  calibrations: [
    {
      name: "catches-unauth-sso-bypass-regression",
      law: "gate.agent-auth-fixes",
      history: "sso-blocks-unauth-llms-and-bridge-routes",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
    {
      name: "catches-revoked-grant-refresh-regression",
      law: "gate.agent-auth-fixes",
      history: "revoked-grant-cannot-refresh-at-gate-or-mounts",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
    {
      name: "catches-cloudfront-revoked-grant-refresh-regression",
      law: "gate.agent-auth-fixes",
      history: "revoked-grant-cannot-refresh-on-cloudfront",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
    {
      name: "catches-external-agents-off-bypass-regression",
      law: "gate.agent-auth-fixes",
      history: "external-agents-switch-enforced-on-every-mount",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
  ],
});
