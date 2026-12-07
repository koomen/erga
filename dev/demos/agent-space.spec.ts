// Declarative specification for the Erga External & Embedded Agent Auth diagram (agent-space.js).
// Models Cloud x Perimeter/IdP x Agent Auth Mode x Client Channel x Host Environment x Embedded LLM
// across all 6 agent auth journeys: connecting the bridge, a local agent's tool call, a hosted MCP
// connector, token refresh, revocation & IdP offboarding, and the embedded agent calling out.
// Existing mechanisms are verified against real gate(), routes, and bridge protocols via
// `bun run verify-demo dev/demos/agent-space.spec.ts`; proposed mechanisms are explicitly marked `planned: true`.

import { defineDemo, type DemoScene, type DemoStep } from "./demo-spec.ts";

type Combo = Readonly<Record<string, string>>;

const isOpen = (c: Combo) => c.mode == "oauth";
const isOidc = (c: Combo) => c.mode == "sso";
const isAccess = (c: Combo) => c.mode == "access";
const isAws = (c: Combo) => c.cloud == "aws";
const agOff = (c: Combo) => c.agents == "off";
const agIdp = (c: Combo) => c.agents == "idp";
const agBridge = (c: Combo) => c.agents == "bridge";
const agOauth = (c: Combo) => c.agents == "oauth";
const agAccess = (c: Combo) => c.agents == "access";
const isSsh = (c: Combo) => c.host == "ssh";
const isPriv = (c: Combo) => c.embedded == "private";

const branch = (when: (c: Combo) => boolean, steps: readonly DemoStep[], otherwise?: readonly DemoStep[]): DemoStep => ({
  kind: "branch",
  when,
  steps,
  ...(otherwise ? { otherwise } : {}),
});

const SCENES: readonly DemoScene[] = [
  {
    id: "connect",
    label: "Connect bridge / sign-in",
    steps: [
      branch(
        agOff,
        [
          {
            kind: "hop",
            wire: "bridge_edge",
            from: "bridge",
            to: "edge",
            proto: "http",
            method: "POST",
            path: "/mcp",
            host: "shell",
            planned: true,
            label: "Proposed (--agents off): external agent sign-in, /mcp, /oauth/*, /tokens/new and Bearer blocked (401/404)",
          },
        ],
        [
          branch(
            agAccess,
            [
              {
                kind: "hop",
                wire: "browser_idp",
                from: "browser",
                to: "idp",
                proto: "http",
                label: "Browser completes Access Managed OAuth PKCE consent (local 127.0.0.1 callback or /oauth/device/done paste)",
              },
              {
                kind: "hop",
                wire: "bridge_idp",
                from: "bridge",
                to: "idp",
                proto: "http",
                label: "erga-bridge exchanges PKCE code at Access token endpoint for RS256 Access JWT + refresh token",
                effects: { gain: ["tok"] },
              },
            ],
            [
              branch(
                agIdp,
                [
                  {
                    kind: "hop",
                    wire: "browser_edge",
                    from: "browser",
                    to: "origin",
                    via: "edge",
                    proto: "http",
                    planned: true,
                    label:
                      "Proposed (--agents idp): /bridge/login behind normal SSO -> human approves named delegate & scope (document|documents|admin)",
                  },
                  {
                    kind: "hop",
                    wire: "browser_idp",
                    from: "browser",
                    to: "idp",
                    proto: "http",
                    planned: true,
                    label:
                      "Proposed: IdP public PKCE client redirects to https://<shell>/bridge/done -> 302 127.0.0.1:<port>/cb (or SSH one-time paste)",
                  },
                  {
                    kind: "hop",
                    wire: "bridge_idp",
                    from: "bridge",
                    to: "idp",
                    proto: "http",
                    planned: true,
                    label:
                      "Proposed: bridge exchanges PKCE code + verifier directly at IdP /oauth2/token for RS256 JWT + IdP refresh token",
                  },
                  {
                    kind: "hop",
                    wire: "bridge_edge",
                    from: "bridge",
                    to: "edge",
                    proto: "http",
                    planned: true,
                    label:
                      "Proposed: POST /_edge/exchange (Authorization: Bearer <idp-jwt>, X-Erga-Grant: <g>, empty body) -> Lambda@Edge/Worker verifies RS256 JWKS -> seals 15 m Bearer a.",
                    effects: { gain: ["tok"] },
                  },
                ],
                [
                  branch(
                    agBridge,
                    [
                      {
                        kind: "hop",
                        wire: "browser_edge",
                        from: "browser",
                        to: "origin",
                        via: "edge",
                        proto: "http",
                        planned: true,
                        label:
                          "Proposed (--agents bridge): /bridge/login behind human sign-in -> human approves named delegate & scope -> 60 s PKCE code to 127.0.0.1 or SSH paste",
                      },
                      {
                        kind: "hop",
                        wire: "bridge_edge",
                        from: "bridge",
                        to: "edge",
                        proto: "http",
                        planned: true,
                        label:
                          "Proposed: POST /_edge/token trades PKCE code + verifier -> 15 m Bearer a. + capped refresh (0 DCR, 0 /.well-known/*, 0 Device Flow)",
                        effects: { gain: ["tok"] },
                      },
                    ],
                    [
                      {
                        kind: "hop",
                        wire: "bridge_edge",
                        from: "bridge",
                        to: "edge",
                        proto: "http",
                        method: "GET",
                        path: "/.well-known/oauth-authorization-server",
                        host: "shell",
                        authHeader: "none",
                        gateExpect: { do: "respond", status: 200 },
                        label: "GET /.well-known/oauth-authorization-server -> RFC 8414 metadata at gate",
                      },
                      {
                        kind: "hop",
                        wire: "browser_edge",
                        from: "browser",
                        to: "origin",
                        via: "edge",
                        proto: "http",
                        method: "GET",
                        path: "/oauth/authorize",
                        host: "shell",
                        secFetchDest: "document",
                        label: "Human approves scope in browser at /oauth/authorize -> 60 s PKCE code (Rule 1 enforced)",
                      },
                      {
                        kind: "hop",
                        wire: "bridge_edge",
                        from: "bridge",
                        to: "edge",
                        proto: "http",
                        method: "POST",
                        path: "/oauth/token",
                        host: "shell",
                        authHeader: "none",
                        label: "POST /oauth/token exchanges PKCE code + verifier -> Bearer a. + refresh r. (exchange-tag replay kill)",
                        effects: { gain: ["tok"] },
                      },
                    ]
                  ),
                ]
              ),
            ]
          ),
        ]
      ),
    ],
  },
  {
    id: "call",
    label: "Local agent tool call",
    steps: [
      branch(
        agOff,
        [
          {
            kind: "hop",
            wire: "bridge_edge",
            from: "bridge",
            to: "edge",
            proto: "http",
            planned: true,
            label: "Proposed (--agents off): local agent tool call refused at edge (401/404)",
          },
        ],
        [
          {
            kind: "hop",
            wire: "local_ipc",
            from: "local",
            to: "bridge",
            proto: "mcp",
            label: "Local agent calls stdio erga-bridge mcp (or edits ~/.erga/docs) over 0600 Unix socket bridge.sock",
          },
          {
            kind: "hop",
            wire: "bridge_edge",
            from: "bridge",
            to: "origin",
            via: "edge",
            proto: "http",
            method: "POST",
            path: "/mcp",
            host: "shell",
            authHeader: "agent",
            requires: { holds: ["tok"] },
            gateExpect: { do: "forward", caller: "agent" },
            label: "POST /mcp (same Bearer credential & gate check as /api/tools/*, /d/<id>/api/room, /api/agent/bridge)",
          },
          {
            kind: "hop",
            wire: "bridge_edge",
            from: "bridge",
            to: "origin",
            via: "edge",
            proto: "ws",
            method: "WS",
            path: "/api/agent/bridge",
            host: "shell",
            authHeader: "agent",
            requires: { holds: ["tok"] },
            gateExpect: { do: "forward", caller: "agent" },
            bridgeFrame: {
              direction: "fromBridge",
              frame: { type: "hello", id: "b1", agent: "claude", label: "Claude Code" },
            },
            label: "WS /api/agent/bridge & /d/<id>/api/room share the same Bearer gate check and D1 agent_grants row",
          },
        ]
      ),
    ],
  },
  {
    id: "mcp",
    label: "Hosted MCP connector",
    steps: [
      branch(
        (c) => agOauth(c) || agAccess(c),
        [
          branch(
            agOauth,
            [
              {
                kind: "hop",
                wire: "hosted_edge",
                from: "hosted",
                to: "edge",
                proto: "http",
                method: "GET",
                path: "/.well-known/oauth-protected-resource",
                host: "shell",
                authHeader: "none",
                gateExpect: { do: "respond", status: 200 },
                label: "Hosted connector discovers RFC 9728 metadata, runs stateless DCR (/oauth/register) + PKCE",
              },
              {
                kind: "hop",
                wire: "hosted_edge",
                from: "hosted",
                to: "origin",
                via: "edge",
                proto: "http",
                method: "POST",
                path: "/mcp",
                host: "shell",
                authHeader: "agent",
                gateExpect: { do: "forward", caller: "agent" },
                label: "Hosted connector calls POST /mcp with Bearer a. -> same D1 agent_grants & operation layer",
              },
            ],
            [
              {
                kind: "hop",
                wire: "hosted_edge",
                from: "hosted",
                to: "origin",
                via: "edge",
                proto: "http",
                method: "POST",
                path: "/mcp",
                host: "shell",
                authHeader: "agent",
                gateExpect: { do: "forward", caller: "agent" },
                label: "Hosted connector behind CF Access uses Access Managed OAuth RS256 JWT -> D1 forAccessClient grant",
              },
            ]
          ),
        ],
        [
          {
            kind: "hop",
            wire: "hosted_edge",
            from: "hosted",
            to: "edge",
            proto: "http",
            planned: true,
            label:
              "Proposed (idp / bridge / off): zero open /.well-known/* or /oauth/register -> hosted SaaS connectors cleanly refused (401/404)",
          },
        ]
      ),
    ],
  },
  {
    id: "refresh",
    label: "Refresh",
    steps: [
      branch(
        agOff,
        [
          {
            kind: "hop",
            wire: "bridge_edge",
            from: "bridge",
            to: "edge",
            proto: "http",
            planned: true,
            label: "External agents off: no refresh tokens issued",
          },
        ],
        [
          branch(
            agIdp,
            [
              {
                kind: "hop",
                wire: "bridge_idp",
                from: "bridge",
                to: "idp",
                proto: "http",
                planned: true,
                label: "Proposed: every 15 m bridge refreshes directly at IdP /oauth2/token (IdP enforces offboarding & MFA)",
              },
              {
                kind: "hop",
                wire: "bridge_edge",
                from: "bridge",
                to: "edge",
                proto: "http",
                planned: true,
                label: "Proposed: POST /_edge/exchange swaps fresh IdP RS256 JWT for new 15 m Erga HMAC a. (0 origin hits)",
              },
            ],
            [
              branch(
                agAccess,
                [
                  {
                    kind: "hop",
                    wire: "bridge_idp",
                    from: "bridge",
                    to: "idp",
                    proto: "http",
                    label: "Bridge refreshes RS256 JWT at Cloudflare Access token endpoint (Access enforces IdP session & policy)",
                  },
                ],
                [
                  branch(
                    agBridge,
                    [
                      {
                        kind: "hop",
                        wire: "bridge_edge",
                        from: "bridge",
                        to: "edge",
                        proto: "http",
                        planned: true,
                        label: "Proposed (--agents bridge): POST /_edge/token trades refresh grant for new 15 m a. (capped by sign-in TTL)",
                      },
                    ],
                    [
                      {
                        kind: "hop",
                        wire: "bridge_edge",
                        from: "bridge",
                        to: "edge",
                        proto: "http",
                        method: "POST",
                        path: "/oauth/token",
                        host: "shell",
                        authHeader: "none",
                        label:
                          "POST /oauth/token (grant_type=refresh_token) mints fresh access token (Finding: stateless gate ignores grant revoke)",
                      },
                    ]
                  ),
                ]
              ),
            ]
          ),
        ]
      ),
    ],
  },
  {
    id: "revoke",
    label: "Revoke & offboard",
    steps: [
      branch(
        agOff,
        [
          {
            kind: "hop",
            wire: "browser_edge",
            from: "browser",
            to: "origin",
            via: "edge",
            proto: "http",
            method: "POST",
            path: "/api/tools/set_user",
            host: "shell",
            label: "Admin removes user in Erga -> D1 blocks shell/API immediately (0 s); no external agent tokens exist",
          },
        ],
        [
          {
            kind: "hop",
            wire: "browser_edge",
            from: "browser",
            to: "origin",
            via: "edge",
            proto: "http",
            method: "POST",
            path: "/api/tools/revoke",
            host: "shell",
            label: "User revokes named grant in Settings -> D1 agent_grants.revoked stops HTTP/MCP in 0 s",
            effects: { lose: ["tok"] },
          },
          {
            kind: "hop",
            wire: "bridge_edge",
            from: "origin",
            to: "bridge",
            via: "edge",
            proto: "ws",
            planned: true,
            label:
              "Proposed fix (Finding: open WS survives revoke today): grants.revoke & users.remove close live /api/agent/bridge and /d/<id>/api/room sockets immediately",
          },
          branch(
            agIdp,
            [
              {
                kind: "hop",
                wire: "bridge_idp",
                from: "bridge",
                to: "idp",
                proto: "http",
                planned: true,
                label: "IdP offboarding (no Erga edit): IdP kills refresh immediately -> 15 m a. expires and agent dies in <=15 m",
              },
            ],
            [
              branch(
                agAccess,
                [
                  {
                    kind: "hop",
                    wire: "bridge_idp",
                    from: "bridge",
                    to: "idp",
                    proto: "http",
                    label: "IdP offboarding behind Access: Access stops refreshing JWT -> agent dies within Access JWT TTL",
                  },
                ],
                [
                  {
                    kind: "hop",
                    wire: "bridge_edge",
                    from: "bridge",
                    to: "origin",
                    via: "edge",
                    proto: "http",
                    method: "POST",
                    path: "/mcp",
                    host: "shell",
                    authHeader: "agent",
                    gateExpect: { do: "forward", caller: "agent" },
                    label:
                      "Honest caveat (Erga-issued): IdP-only offboarding without removing user in Erga leaves grant valid until expiry (cap TTL or use --agents idp)",
                  },
                ]
              ),
            ]
          ),
        ]
      ),
    ],
  },
  {
    id: "outbound",
    label: "Embedded agent outbound",
    steps: [
      {
        kind: "hop",
        wire: "browser_edge",
        from: "browser",
        to: "origin",
        via: "edge",
        proto: "http",
        method: "POST",
        path: "/api/agent",
        host: "shell",
        label: "Browser sends prompt (POST /api/agent, Origin == shell; external agent tokens refused 403 at agents/person/routes.ts)",
      },
      branch(
        isPriv,
        [
          {
            kind: "hop",
            wire: "origin_llm",
            from: "origin",
            to: "llm",
            proto: "http",
            planned: true,
            label:
              "Proposed (~80 L): PersonAgent calls private LLM endpoint strictly outbound (PrivateLink + AGENT_API_KEY + verified X-Erga-User; 0 inbound /mcp); doc tools run locally with asks approval",
          },
        ],
        [
          {
            kind: "hop",
            wire: "origin_llm",
            from: "origin",
            to: "llm",
            proto: "http",
            label: "PersonAgent calls public LLM API outbound (server or BYO key); doc tools run locally with asks approval",
          },
        ]
      ),
    ],
  },
];

// Suppress unused helper warnings when all combos pass cleanly.
void isOpen;
void isOidc;
void isAccess;
void isAws;
void isSsh;

export default defineDemo({
  id: "erga-agent-auth",
  title: "Erga External & Embedded Agent Auth",
  status: "proposal",
  matrix: {
    axes: {
      cloud: ["cloudflare", "aws"],
      mode: ["oauth", "sso", "access"],
      agents: ["idp", "bridge", "oauth", "access", "off"],
      host: ["desktop", "ssh"],
      embedded: ["direct", "private"],
    },
    valid: (c) => {
      if (c.cloud == "aws" && c.mode == "access") return false;
      if (c.mode == "access" && c.agents != "access" && c.agents != "off") return false;
      if (c.mode != "access" && c.agents == "access") return false;
      if (c.mode == "oauth" && c.agents == "idp") return false;
      return true;
    },
  },
  nodes: {
    local: {
      title: "Local Agent (Claude Code / Codex / CLI)",
      zone: "client",
      bindsTo: { files: ["bridge/core/cli.ts", "bridge/core/mcp-server.ts"] },
    },
    bridge: {
      title: "erga-bridge (Local Daemon)",
      zone: "client",
      bindsTo: {
        files: [
          "bridge/core/auth.ts",
          "bridge/core/daemon.ts",
          "bridge/core/daemon-io.ts",
          "bridge/core/bridge-client.ts",
          "bridge/core/yjs-sync.ts",
        ],
        exports: [
          { file: "bridge/core/auth.ts", symbol: "startAccessLoopback" },
          { file: "bridge/core/auth.ts", symbol: "oauthAccessRemote" },
          { file: "bridge/core/auth.ts", symbol: "isRemoteSession" },
        ],
      },
    },
    browser: {
      title: "Human Browser (Shell Tab)",
      zone: "browser",
      bindsTo: { files: ["server/identity/authorize.ts", "server/identity/tokens-page.ts", "server/identity/device.ts"] },
    },
    hosted: {
      title: "Hosted Connector / Direct API",
      zone: "external",
      bindsTo: { files: ["server/api.ts", "gate/agents.ts"] },
    },
    idp: {
      title: "Identity Provider (OIDC / Access / OAuth)",
      zone: "idp",
      bindsTo: { files: ["gate/oidc.ts", "gate/access.ts", "server/identity/providers.ts"] },
    },
    edge: {
      title: "Edge Gate (CloudFront / Worker)",
      zone: "edge",
      bindsTo: {
        files: [
          "gate/core.ts",
          "gate/agents.ts",
          "gate/mounts/web.ts",
          "gate/mounts/aws/cloudfront-agents.ts",
          "gate/mounts/aws/cloudfront-request.ts",
          "gate/mounts/aws/lambda.ts",
        ],
        exports: [
          { file: "gate/core.ts", symbol: "gate" },
          { file: "gate/core.ts", symbol: "callerOf" },
          { file: "gate/core.ts", symbol: "after" },
          { file: "gate/agents.ts", symbol: "agents" },
        ],
      },
      constants: {
        grantDays: { $ref: "gate.GRANT_DAYS" },
        signInDays: { $ref: "gate.SIGN_IN_DAYS" },
      },
    },
    origin: {
      title: "Erga Origin + PersonAgent + D1",
      zone: "origin",
      bindsTo: {
        files: [
          "server/api.ts",
          "server/identity/admit.ts",
          "server/identity/grants.ts",
          "server/operations/operation.ts",
          "agents/person/routes.ts",
          "agents/person/bridge.ts",
          "agents/person/sessions.ts",
          "shared/attribution.ts",
        ],
        tables: ["agent_grants", "device_codes", "oauth_handoffs", "users", "server_config_versions"],
        machines: ["bridgeStep"],
      },
    },
    llm: {
      title: "Outbound Model Endpoint (Direct / Private)",
      zone: "llm",
      bindsTo: { files: ["agents/models.ts", "agents/page-llm.ts"] },
    },
  },
  wires: {
    local_ipc: { from: "local", to: "bridge", proto: "mcp", protos: ["mcp", "fs"], label: "stdio MCP / 0600 bridge.sock" },
    browser_idp: { from: "browser", to: "idp", proto: "http", label: "SSO / OIDC authorize" },
    browser_edge: { from: "browser", to: "edge", proto: "http", label: "HTTPS (human session)" },
    bridge_idp: { from: "bridge", to: "idp", proto: "http", label: "IdP PKCE / refresh" },
    bridge_edge: { from: "bridge", to: "edge", proto: "http", protos: ["http", "ws"], label: "HTTPS · WS (Bearer)" },
    hosted_edge: { from: "hosted", to: "edge", proto: "http", label: "HTTPS /mcp · /oauth/*" },
    edge_origin: { from: "edge", to: "origin", proto: "http", protos: ["http", "ws"], label: "x-erga-caller (+ GATE_KEY)" },
    origin_llm: { from: "origin", to: "llm", proto: "http", label: "Outbound API (+ X-Erga-User)" },
  },
  scenes: SCENES,
});
