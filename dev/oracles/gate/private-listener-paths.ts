// Private listener path allowlist & metadata oracle, imported by dev/oracles/gate/gate-private-split.oracle.test.ts.
// Allows ONLY agent paths, refuses all others (404), advertises consistent `privateHost` OAuth metadata,
// and verifies shell-sealed codes with matching `iss`.

import { Arbitrary, Schema } from "effect";
import { after, ASK, CALLER, gate, open, RESOURCE, seal, SERVER } from "../../../gate/core.ts";
import { handle } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { PLAN_KEY, PLAN_NOW_S, type PlannedGateConfig, planGateConfig, planPort, planReq } from "../plan/phases.ts";
import { specIsAllowedRedirect, specPrivateListenerAllowsPath, specPrivateMetadata } from "../plan/spec-model.ts";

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
  id: "gate.private-listener.paths-and-metadata",
  owns: ["gate/core.ts", "gate/agents.ts", "gate/mounts/web.ts"],
  law: {
    id: "GATE.PRIVATE_LISTENER.PATHS_AND_METADATA",
    statement:
      "Across off, bridge, and oauth modes, the private listener serves only (/.well-known/oauth-*, /oauth/register, /oauth/token, /oauth/refresh, /mcp), refuses every other path with 404, advertises consistent privateHost OAuth metadata (with authorization_endpoint on the public shell), restricts redirects strictly to configured lists when agents=off (rejecting loopback and hosted), allows loopback but refuses built-in hosted connectors when agents=bridge, keeps public-shell Bearer refused when agents=off, emits matching iss on browser /oauth/authorize redirects, and exchanges shell-sealed PKCE codes on the private host.",
    authority: "gate/core.ts; gate/agents.ts; gate/mounts/web.ts",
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
    differs("GATE.PRIVATE_LISTENER.PATHS_AND_METADATA", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-private-listener-serving-admin",
      law: "GATE.PRIVATE_LISTENER.PATHS_AND_METADATA",
      history: "refuses-admin-path-oauth",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as PrivateListenerObs), nonAgentPathRefused404: false } } : o
        ),
    },
    {
      name: "catches-mismatched-issuer-metadata",
      law: "GATE.PRIVATE_LISTENER.PATHS_AND_METADATA",
      history: "refuses-documents-path-off",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as PrivateListenerObs), serverMetaConsistent: false } } : o
        ),
    },
    {
      name: "catches-off-private-accepting-loopback",
      law: "GATE.PRIVATE_LISTENER.PATHS_AND_METADATA",
      history: "refuses-documents-path-off",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as PrivateListenerObs), registerRedirectPolicyExact: false } } : o
        ),
    },
  ],
});
