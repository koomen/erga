// Agent-auth security fixes oracle (gate side): asserts Findings B (SSO perimeter), C (revoked
// grant refresh), external-agents switch enforcement, and AWS GatePages budget compliance.

import { Schema } from "effect";
import { buildPagesFunctions, FUNCTION_MAX, refused } from "../../../gate/build.ts";
import { callerOf } from "../../../gate/caller.ts";
import { after, ASK, type Config, FORM, gate, open, seal } from "../../../gate/core.ts";
import { handle } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { World } from "../../machines/gate/model/world.ts";
import { defineOracle, differs, pass } from "../index.ts";
import "./agents-switch-and-grants.ts";
import { BASE_NOW_MS, makeReq, TEST_KEY } from "./harness.ts";

const BASE_NOW_S = Math.floor(BASE_NOW_MS / 1000);
const ORIGIN = "https://erga.example.com";

const GateFixSchema = Schema.Literals([
  "sso-blocks-unauth-llms-and-bridge-routes",
  "revoked-grant-cannot-refresh-at-gate-or-mounts",
  "aws-pages-function-budget",
  "external-agents-switch-enforced",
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
  owns: ["gate/core.ts", "gate/agents.ts", "gate/mounts/web.ts", "gate/build.ts"],
  law: {
    id: "gate.agent-auth-fixes",
    statement:
      "Behind SSO (open:false), unauthenticated GET /llms.txt and /bridge/{install.sh,latest.json,bridge.js} never reach origin (401 for non-page, 302 to sign-in for browser page), while signed-in users/agents and open deployments still reach them; /oauth/token refresh verifies the grant at origin so revoked grants cannot mint new tokens; external-agents switch blocks off/bridge paths consistently; GatePages stays within CloudFront's 10,240 B limit.",
    authority: "gate/core.ts; gate/agents.ts; gate/mounts/web.ts; gate/build.ts",
  },
  histories: {
    enumerated: [
      { name: "sso-blocks-unauth-llms-and-bridge-routes", history: "sso-blocks-unauth-llms-and-bridge-routes" },
      { name: "revoked-grant-cannot-refresh-at-gate-or-mounts", history: "revoked-grant-cannot-refresh-at-gate-or-mounts" },
      { name: "aws-pages-function-budget", history: "aws-pages-function-budget" },
      { name: "external-agents-switch-enforced", history: "external-agents-switch-enforced" },
    ],
  },
  states: [
    "sso-blocks-unauth-llms-and-bridge-routes",
    "revoked-grant-cannot-refresh-at-gate-or-mounts",
    "aws-pages-function-budget",
    "external-agents-switch-enforced",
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
            const apiAns = await Promise.all(getPaths.map((path) => gate(makeReq({ method: "GET", host: cfg.shell, path }), cfg, webPort)));
            const pageAns = await Promise.all(
              getPaths.map((path) =>
                gate(makeReq({ method: "GET", host: cfg.shell, path, headers: { "sec-fetch-dest": "document" } }), cfg, webPort)
              )
            );
            const tok = await seal(webPort, TEST_KEY, "a", { p: "sso", sub: "u1", g: "g1" }, BASE_NOW_S + 3600);
            const agentAns = await Promise.all(
              getPaths.map((path) =>
                gate(makeReq({ method: "GET", host: cfg.shell, path, headers: { authorization: `Bearer ${tok}` } }), cfg, webPort)
              )
            );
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

            const directAns = await gate(
              makeReq({ method: "POST", host: cfg.shell, path: "/oauth/token", now: nowS * 1000, headers: { [FORM]: body } }),
              cfg,
              webPort
            );
            const gateDefersToOrigin = directAns.do !== "respond";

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
                const who = callerOf(req);
                if (who.kind === "agent" && who.g === "grant-1" && !grantRevoked) {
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
          case "aws-pages-function-budget": {
            const { pages, sw } = await buildPagesFunctions({ shell: "erga.example.com", https: true });
            const pagesBytes = new TextEncoder().encode(pages).length;
            const swBytes = new TextEncoder().encode(sw).length;
            observe(
              "ok",
              pagesBytes > 0 &&
                pagesBytes <= FUNCTION_MAX &&
                swBytes > 0 &&
                swBytes <= FUNCTION_MAX &&
                refused(pages).length === 0 &&
                refused(sw).length === 0
            );
            break;
          }
          case "external-agents-switch-enforced": {
            const nowS = Math.floor(Date.now() / 1000);
            const wOff = new World({ open: false, idp: "oidc", site: "cross" }, { agents: "off" });
            const wBridge = new World({ open: false, idp: "oidc", site: "cross" }, { agents: "bridge" });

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

            const offBearer = await wOff.fetch(
              new Request(`${wOff.origin()}/api/docs`, { headers: { authorization: `Bearer ${tokOff}` } })
            );
            const bridgeBearer = await wBridge.fetch(
              new Request(`${wBridge.origin()}/api/docs`, { headers: { authorization: `Bearer ${tokBridge}` } })
            );
            const personH = (s: string) => ({ cookie: `__Host-erga=${s}`, "sec-fetch-site": "same-origin", origin: wOff.origin() });
            const offMcp = await wOff.fetch(new Request(`${wOff.origin()}/mcp`, { method: "POST", headers: personH(shellOff) }));
            const offNewTok = await wOff.fetch(new Request(`${wOff.origin()}/tokens/new`, { method: "POST", headers: personH(shellOff) }));
            const offAuthz = await wOff.fetch(new Request(`${wOff.origin()}/oauth/authorize`, { headers: personH(shellOff) }));
            const bridgeAuthz = await wBridge.fetch(new Request(`${wBridge.origin()}/oauth/authorize`, { headers: personH(shellBridge) }));
            const bridgeMint = await wBridge.fetch(
              new Request(`${wBridge.origin()}/settings/tokens`, { method: "POST", headers: personH(shellBridge) })
            );
            const offMint = await wOff.fetch(
              new Request(`${wOff.origin()}/settings/tokens`, { method: "POST", headers: personH(shellOff) })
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
            const offDirect = await after(
              makeReq({ method: "POST", host: "erga.example.com", path: "/tokens/new", headers: { "sec-fetch-site": "same-origin" } }),
              ssoCfg({ agents: "off" }),
              webPort,
              `token g1 ${BASE_NOW_S + 3600}`,
              { kind: "person", p: "sso", sub: "u1", email: "a@example.com", name: "A", i: BASE_NOW_MS, e: BASE_NOW_S + 3600 }
            );
            observe(
              "ok",
              offBearer.status === 401 &&
                !(offBearer.headers.get("www-authenticate") ?? "").includes("resource_metadata") &&
                bridgeBearer.status === 200 &&
                offMcp.status === 404 &&
                offNewTok.status === 404 &&
                offAuthz.status === 404 &&
                offMint.headers.get("x-erga-token") === null &&
                bridgeAuthz.status === 400 &&
                bridgeRegLocal.status === 201 &&
                bridgeRegHosted.status === 400 &&
                bridgeMint.status === 200 &&
                !!bridgeMint.headers.get("x-erga-token")?.startsWith("a.") &&
                offDirect === null
            );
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
      name: "catches-external-agents-off-bypass-regression",
      law: "gate.agent-auth-fixes",
      history: "external-agents-switch-enforced",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
  ],
});
