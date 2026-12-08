// Declarative specification for the Erga Authentication Solution Space diagram (auth-space.js).
// Models every valid combination of Cloud × Perimeter/Person IdP × External Agent Auth × Doc Domain × Frame Mechanism
// across all 8 request paths (sign-in/sign-out, shell, API, document frame & files, sockets, agents/bridge/MCP, health,
// published sites). Existing mechanisms are verified by `bun run verify-demo dev/demos/auth-space.spec.ts` against real
// gate(), real route tables, and lifecycle typestate; proposed mechanisms are explicitly marked `planned: true`.

import { defineDemo, type DemoScene, type DemoStep } from "./demo-spec.ts";

type Combo = Readonly<Record<string, string>>;

const isOpen = (c: Combo) => c.mode == "oauth";
const isAccess = (c: Combo) => c.mode == "access";
const isOidcSso = (c: Combo) => c.mode == "sso";
const isAws = (c: Combo) => c.cloud == "aws";
const isSame = (c: Combo) => c.site == "same";
const isOther = (c: Combo) => c.site == "other";
const isParentFetch = (c: Combo) => c.frame == "parent-fetch";
const isSwRelay = (c: Combo) => c.frame == "sw-relay";
const agentsErga = (c: Combo) => c.agents == "erga-oauth";
const agentsBridge = (c: Combo) => c.agents == "bridge-only";
const agentsOff = (c: Combo) => c.agents == "off";

const branch = (when: (c: Combo) => boolean, steps: readonly DemoStep[], otherwise?: readonly DemoStep[]): DemoStep => ({
  kind: "branch",
  when,
  steps,
  ...(otherwise ? { otherwise } : {}),
});

const SCENES: readonly DemoScene[] = [
  {
    id: "signin",
    label: "Sign-in & Sign-out",
    steps: [
      branch(
        isAccess,
        [
          {
            kind: "hop",
            wire: "shell",
            from: "sshell",
            to: "edge",
            proto: "http",
            method: "GET",
            path: "/documents",
            host: "shell",
            secFetchDest: "document",
            label: "GET /documents (CF Access edge login -> Cf-Access-Jwt-Assertion)",
            effects: { gain: ["sshell0", "sshell2"] },
          },
          {
            kind: "hop",
            wire: "shell",
            from: "sshell",
            to: "edge",
            proto: "http",
            method: "GET",
            path: "/auth/signed-out",
            host: "shell",
            secFetchDest: "document",
            requires: { holds: ["sshell0"] },
            gateExpect: { do: "respond", status: 302 },
            label: "GET /auth/signed-out -> 302 /cdn-cgi/access/logout at gate",
          },
        ],
        [
          {
            kind: "hop",
            wire: "shell",
            from: "sshell",
            to: "edge",
            proto: "http",
            method: "GET",
            path: "/_edge/sign-in",
            host: "shell",
            secFetchDest: "document",
            label: "GET /_edge/sign-in -> sets __Host-signin (PKCE S256) + 302 IdP",
          },
          {
            kind: "hop",
            wire: "idp",
            from: "sshell",
            to: "provider",
            proto: "http",
            label: "IdP authorize (OIDC / GitHub / Google) -> 302 /_edge/callback?code=&state=",
          },
          {
            kind: "hop",
            wire: "ex",
            from: "edge",
            to: "provider",
            proto: "http",
            label: "Code exchange (Worker or Lambda@Edge) -> sets __Host-erga + member/vouch",
            effects: { gain: ["sshell0", "sshell2"] },
          },
          branch(
            (c) => isAws(c) && isOidcSso(c),
            [
              {
                kind: "hop",
                wire: "shell",
                from: "sshell",
                to: "edge",
                proto: "http",
                method: "GET",
                path: "/auth/signed-out",
                host: "shell",
                secFetchDest: "document",
                planned: true,
                label: "Proposed: GET /auth/signed-out answered at CloudFront + custom logout param",
              },
            ],
            [
              {
                kind: "hop",
                wire: "shell",
                from: "sshell",
                to: "worker",
                via: "edge",
                proto: "http",
                method: "GET",
                path: "/auth/signed-out",
                host: "shell",
                secFetchDest: "document",
                label: "GET /auth/signed-out -> static signed-out page (+ ?end IdP logout)",
              },
            ]
          ),
        ]
      ),
    ],
  },
  {
    id: "shell",
    label: "Shell & API",
    steps: [
      {
        kind: "hop",
        wire: "shell",
        from: "sshell",
        to: "worker",
        via: "edge",
        proto: "http",
        method: "GET",
        path: "/documents",
        host: "shell",
        secFetchDest: "document",
        requires: { holds: ["sshell0"] },
        gateExpect: { do: "forward", caller: "person" },
        label: "GET /documents -> gate verifies person proof, forwards x-erga-caller",
      },
      {
        kind: "hop",
        wire: "shell",
        from: "sshell",
        to: "worker",
        via: "edge",
        proto: "http",
        method: "POST",
        path: "/api/tools/list_documents",
        host: "shell",
        secFetchDest: "empty",
        requires: { holds: ["sshell0"] },
        gateExpect: { do: "forward", caller: "person" },
        label: "POST /api/tools/<op> -> shell cookie + same-origin CSRF check",
      },
      {
        kind: "hop",
        wire: "llm",
        from: "worker",
        to: "model",
        proto: "http",
        label: "Built-in PersonAgent calls public AI model APIs outbound over HTTPS",
      },
      {
        kind: "hop",
        wire: "llm",
        from: "worker",
        to: "model",
        proto: "http",
        planned: true,
        label: "Proposed: external agent service receives 15-min doc-scoped turn token and calls Erga /mcp tools as the person",
      },
    ],
  },
  {
    id: "frame",
    label: "Document frame & files",
    steps: [
      branch(
        isParentFetch,
        [
          {
            kind: "hop",
            wire: "frame",
            from: "sframe",
            to: "edge",
            proto: "http",
            planned: true,
            label: "Proposed: pages origin serves inline loader + /erga-sw.js (7 KB CloudFront Fn on AWS, 0 S3, 0 cookies)",
          },
          {
            kind: "hop",
            wire: "shell",
            from: "sshell",
            to: "worker",
            via: "edge",
            proto: "http",
            planned: true,
            requires: { holds: ["sshell0"] },
            label: "Proposed: parent shell fetches GET /d/<id>/files/<path> with first-party session",
            effects: { gain: ["sframe0"] },
          },
        ],
        [
          branch(
            isSwRelay,
            [
              {
                kind: "hop",
                wire: "frame",
                from: "sframe",
                to: "worker",
                via: "edge",
                proto: "http",
                planned: true,
                label: "Proposed (open): /erga-boot?erga-pass= -> /erga-sw.js?pass=1 attaches X-Erga-Pass",
                effects: { gain: ["sframe0"] },
              },
            ],
            [
              branch(
                (c) => !isOpen(c) && isOther(c),
                [
                  {
                    kind: "hop",
                    wire: "frame",
                    from: "sframe",
                    to: "edge",
                    proto: "http",
                    method: "GET",
                    path: "/ada/notes",
                    host: "content",
                    secFetchDest: "iframe",
                    gateExpect: { do: "respond", status: 200 },
                    label: "No member cookie -> 200 hop to /_edge/vouch + 120 s signed nonce cookie",
                  },
                  {
                    kind: "hop",
                    wire: "vouch",
                    from: "sframe",
                    to: "edge",
                    proto: "http",
                    method: "GET",
                    path: "/_edge/vouch",
                    host: "shell",
                    secFetchDest: "iframe",
                    requires: { holds: ["sshell2"] },
                    label: "GET /_edge/vouch with Partitioned __Host-vouch -> 60 s ticket to accept.<pages>",
                  },
                  {
                    kind: "hop",
                    wire: "frame",
                    from: "sframe",
                    to: "edge",
                    proto: "http",
                    method: "GET",
                    path: "/_edge/accept",
                    host: "accept",
                    secFetchDest: "iframe",
                    label: "GET accept.<pages>/_edge/accept -> sets Partitioned member cookie",
                    effects: { gain: ["sframe0"] },
                  },
                  {
                    kind: "hop",
                    wire: "frame",
                    from: "sframe",
                    to: "worker",
                    via: "edge",
                    proto: "http",
                    method: "GET",
                    path: "/ada/notes",
                    host: "content",
                    secFetchDest: "iframe",
                    requires: { holds: ["sframe0"] },
                    gateExpect: { do: "forward", caller: "person" },
                    label: "Frame loads with Partitioned member + ?erga-pass= -> __Host-erga-pass (1 h)",
                  },
                ],
                [
                  branch(
                    isSame,
                    [
                      {
                        kind: "hop",
                        wire: "frame",
                        from: "sframe",
                        to: "worker",
                        via: "edge",
                        proto: "http",
                        method: "GET",
                        path: "/ada/notes",
                        host: "content",
                        secFetchDest: "iframe",
                        requires: { holds: ["sshell2"] },
                        gateExpect: { do: "forward", caller: "person" },
                        label: "Same-site frame sends Lax member cookie + ?erga-pass= -> Lax __Host-erga-pass",
                        effects: { gain: ["sframe0"] },
                      },
                    ],
                    [
                      {
                        kind: "hop",
                        wire: "frame",
                        from: "sframe",
                        to: "worker",
                        via: "edge",
                        proto: "http",
                        method: "GET",
                        path: "/ada/notes",
                        host: "content",
                        secFetchDest: "iframe",
                        gateExpect: { do: "forward", caller: "none" },
                        label: "Open mode: gate passes as nobody; origin verifies ?erga-pass= -> __Host-erga-pass",
                        effects: { gain: ["sframe0"] },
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
    id: "sockets",
    label: "Sockets",
    steps: [
      {
        kind: "hop",
        wire: "shell",
        from: "sshell",
        to: "worker",
        via: "edge",
        proto: "ws",
        method: "WS",
        path: "/api/news",
        host: "shell",
        requires: { holds: ["sshell0"] },
        gateExpect: { do: "forward", caller: "person" },
        label: "WS /api/news & /api/agent/events -> shell cookie + Origin == shell",
      },
      branch(
        isParentFetch,
        [
          {
            kind: "hop",
            wire: "shell",
            from: "sshell",
            to: "worker",
            via: "edge",
            proto: "ws",
            method: "WS",
            path: "/d/<id>/api/room",
            host: "shell",
            requires: { holds: ["sshell0"] },
            planned: true,
            label: "Proposed: parent shell opens WS /d/<id>/api/room with shell cookie, relays over MessagePort",
          },
        ],
        [
          {
            kind: "hop",
            wire: "shell",
            from: "sshell",
            to: "worker",
            via: "edge",
            proto: "http",
            method: "POST",
            path: "/d/<id>/api/key",
            host: "shell",
            requires: { holds: ["sshell0"] },
            gateExpect: { do: "forward", caller: "person" },
            label: "POST /d/<id>/api/key -> 15 min edit-key passed to frame via postMessage",
            effects: { gain: ["ekey"] },
          },
          branch(
            isOpen,
            [
              {
                kind: "hop",
                wire: "frame",
                from: "sframe",
                to: "worker",
                via: "edge",
                proto: "ws",
                method: "WS",
                path: "/d/<id>/api/room",
                host: "content",
                requires: { holds: ["ekey"] },
                gateExpect: { do: "forward", caller: "none" },
                label: "WS <pages>/d/<id>/api/room?key= -> origin verifies edit-key + Origin == pages",
              },
            ],
            [
              {
                kind: "hop",
                wire: "frame",
                from: "sframe",
                to: "worker",
                via: "edge",
                proto: "ws",
                method: "WS",
                path: "/d/<id>/api/room",
                host: "content",
                requires: { holds: ["sframe0", "ekey"] },
                gateExpect: { do: "forward", caller: "person" },
                label: "WS <pages>/d/<id>/api/room?key= -> gate verifies member cookie, origin verifies edit-key",
              },
            ]
          ),
        ]
      ),
    ],
  },
  {
    id: "agents",
    label: "Agents, Bridge & MCP",
    steps: [
      branch(
        agentsOff,
        [
          {
            kind: "hop",
            wire: "agent",
            from: "sagent",
            to: "edge",
            proto: "http",
            method: "POST",
            path: "/mcp",
            host: "shell",
            planned: true,
            label: "Proposed (agent sign-in off): /mcp, /oauth/*, /tokens/new & Bearer blocked (401/404)",
          },
        ],
        [
          branch(
            agentsErga,
            [
              {
                kind: "hop",
                wire: "agent",
                from: "sagent",
                to: "edge",
                proto: "http",
                method: "GET",
                path: "/.well-known/oauth-protected-resource",
                host: "shell",
                authHeader: "none",
                gateExpect: { do: "respond", status: 200 },
                label: "GET /.well-known/oauth-protected-resource -> gate serves RFC 9728 metadata",
              },
              {
                kind: "hop",
                wire: "agent",
                from: "sagent",
                to: "edge",
                proto: "http",
                method: "POST",
                path: "/oauth/token",
                host: "shell",
                authHeader: "none",
                label: "PKCE code / device flow -> POST /oauth/token mints 1 h Bearer (a.) + refresh (r.)",
                effects: { gain: ["c-tok"] },
              },
              {
                kind: "hop",
                wire: "agent",
                from: "sagent",
                to: "worker",
                via: "edge",
                proto: "http",
                method: "POST",
                path: "/mcp",
                host: "shell",
                authHeader: "agent",
                requires: { holds: ["c-tok"] },
                gateExpect: { do: "forward", caller: "agent" },
                label: "POST /mcp & WS /api/agent/bridge -> Bearer (a.) verified at gate + D1 agent_grants",
              },
            ],
            [
              branch(
                agentsBridge,
                [
                  {
                    kind: "hop",
                    wire: "shell",
                    from: "sshell",
                    to: "worker",
                    via: "edge",
                    proto: "http",
                    planned: true,
                    label: "Proposed (bridge): reuses existing POST /tokens/new grant approval (works locally & over SSH; 0 open /oauth/*)",
                    effects: { gain: ["c-tok"] },
                  },
                  {
                    kind: "hop",
                    wire: "agent",
                    from: "sagent",
                    to: "worker",
                    via: "edge",
                    proto: "http",
                    method: "POST",
                    path: "/mcp",
                    host: "shell",
                    authHeader: "agent",
                    requires: { holds: ["c-tok"] },
                    gateExpect: { do: "forward", caller: "agent" },
                    label: "Bridge requests carry Bearer (a.) verified at edge gate + D1 agent_grants (0 unauth origin hits)",
                  },
                ],
                [
                  branch(
                    isAccess,
                    [
                      {
                        kind: "hop",
                        wire: "agent",
                        from: "sagent",
                        to: "worker",
                        via: "edge",
                        proto: "http",
                        method: "POST",
                        path: "/mcp",
                        host: "shell",
                        authHeader: "agent",
                        gateExpect: { do: "forward", caller: "agent" },
                        label: "Access Managed OAuth JWT (oauth.client_id) -> Worker verifies RS256 + D1 grant",
                      },
                    ],
                    [
                      {
                        kind: "hop",
                        wire: "agent",
                        from: "sagent",
                        to: "edge",
                        proto: "http",
                        planned: true,
                        label:
                          "Proposed (idp): OIDC PKCE (/bridge/done) -> header-only POST /_edge/exchange on regional Lambda -> 15-min token",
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
    id: "health-sites",
    label: "Health & Published Sites",
    steps: [
      branch(
        (c) => isAws(c) && !isOpen(c),
        [
          {
            kind: "hop",
            wire: "ops_local",
            from: "ops",
            to: "worker",
            proto: "http",
            method: "GET",
            path: "/api/health",
            label: "AWS SSO: external /api/health -> 401 at CloudFront; SSM curls loopback + GATE_KEY",
          },
        ],
        [
          branch(
            (c) => isAccess(c) && isParentFetch(c),
            [
              {
                kind: "hop",
                wire: "ops_local",
                from: "ops",
                to: "worker",
                proto: "http",
                planned: true,
                label: "Proposed (Access + parent-fetch): Bypass app deleted; health uses D1 1-min row & Service Binding",
              },
            ],
            [
              {
                kind: "hop",
                wire: "ops",
                from: "ops",
                to: "worker",
                via: "edge",
                proto: "http",
                method: "GET",
                path: "/api/health",
                host: "shell",
                label: "GET /api/health -> passes as nobody (Worker Config.health / ACCESS_OPEN)",
              },
            ]
          ),
        ]
      ),
      branch(
        isAws,
        [
          {
            kind: "hop",
            wire: "site",
            from: "visitor",
            to: "edge",
            proto: "http",
            planned: true,
            label: "Custom published domains (--domain) are Cloudflare-only today; planned for AWS",
          },
        ],
        [
          {
            kind: "hop",
            wire: "site",
            from: "visitor",
            to: "worker",
            via: "edge",
            proto: "http",
            method: "GET",
            path: "/",
            label: "Published custom domains (Config.sites) pass as nobody (even in SSO) + erga_visitor for LLM",
          },
        ]
      ),
    ],
  },
];

export default defineDemo({
  id: "erga-auth-space",
  title: "Erga Authentication Solution Space",
  status: "proposal",
  matrix: {
    axes: {
      cloud: ["cloudflare", "aws"],
      mode: ["oauth", "sso", "access"],
      agents: ["erga-oauth", "bridge-only", "idp-oauth", "off"],
      site: ["same", "other", "shared"],
      frame: ["pass-chips", "sw-relay", "parent-fetch"],
    },
    valid: (c) => {
      // Cloudflare Access is Cloudflare-only.
      if (c.cloud == "aws" && c.mode == "access") return false;
      // Shared workers.dev pages host exists only on Cloudflare Open mode.
      if (c.site == "shared" && (c.cloud != "cloudflare" || c.mode != "oauth")) return false;
      // Open mode rejects same-site pages (multi-author untrusted JS must not share shell site).
      if (c.mode == "oauth" && c.site == "same") return false;
      // Access disables Erga-signed Bearer tokens & Erga's OAuth server; Open GitHub/Google mode has no IdP MCP token issuer.
      if (c.mode == "access" && (c.agents == "erga-oauth" || c.agents == "bridge-only")) return false;
      if (c.mode == "oauth" && c.agents == "idp-oauth") return false;
      // AWS SSO CloudFront Functions exceed the 10 KB cap (10,622 B) if full OAuth 2.1 is compiled in.
      if (c.cloud == "aws" && c.mode == "sso" && c.agents == "erga-oauth") return false;
      // SW pass-relay (ios-frame-expired) only applies to Open cross-site/shared; SSO cross-site blocks at Edge Gate first.
      if (c.frame == "sw-relay" && (c.mode != "oauth" || c.site == "same")) return false;
      return true;
    },
  },
  nodes: {
    sshell: {
      title: "Erga app tab",
      zone: "browser",
      bindsTo: { files: ["client/shell/main.ts", "client/inline/viewer-frames.ts", "client/inline/sign-out.ts"] },
    },
    sframe: {
      title: "Document iframe",
      zone: "browser",
      bindsTo: { files: ["page-runtime/reader/reader.ts", "page-runtime/room/frame.ts", "page-runtime/room/collab.ts"] },
    },
    sagent: {
      title: "External agents and local bridge",
      zone: "browser",
      bindsTo: { files: ["bridge/core/auth.ts", "bridge/core/bridge-client.ts", "bridge/core/mcp-server.ts"] },
    },
    visitor: {
      title: "Published site visitor",
      zone: "browser",
      bindsTo: { files: ["server/sites/serve.ts", "server/identity/domain-pass.ts"] },
    },
    ops: {
      title: "Health check",
      zone: "ops",
      bindsTo: { files: ["worker/deploy-routes.ts", "deploy/hosts/aws/machine.ts"] },
    },
    provider: {
      title: "Sign-in provider",
      zone: "idp",
      bindsTo: { files: ["gate/oidc.ts", "gate/access.ts", "server/identity/providers.ts"] },
    },
    edge: {
      title: "Front edge and gate",
      zone: "gate",
      bindsTo: {
        files: [
          "gate/core.ts",
          "gate/agents.ts",
          "gate/http.ts",
          "gate/sso.ts",
          "gate/mounts/web.ts",
          "gate/mounts/aws/cloudfront.ts",
          "gate/mounts/aws/lambda.ts",
        ],
        exports: [
          { file: "gate/core.ts", symbol: "gate" },
          { file: "gate/core.ts", symbol: "after" },
          { file: "gate/core.ts", symbol: "signedIn" },
        ],
      },
      constants: {
        shellCookieDays: { $ref: "gate.SIGN_IN_DAYS" },
        grantDays: { $ref: "gate.GRANT_DAYS" },
      },
    },
    worker: {
      title: "Erga server (Worker or EC2)",
      zone: "origin",
      bindsTo: {
        files: [
          "server/app.ts",
          "server/api.ts",
          "server/identity/mount.ts",
          "server/identity/admit.ts",
          "server/identity/caller.ts",
          "server/identity/grants.ts",
          "server/documents/pages-origin.ts",
          "server/documents/edit-key.ts",
        ],
        tables: ["users", "identities", "agent_grants", "device_codes", "oauth_handoffs"],
      },
    },
    model: {
      title: "AI model provider",
      zone: "out",
      bindsTo: { files: ["agents/models.ts", "agents/person/routes.ts"] },
    },
  },
  wires: {
    shell: { from: "sshell", to: "edge", proto: "http", protos: ["http", "ws"], label: "App and live edits" },
    frame: { from: "sframe", to: "edge", proto: "http", protos: ["http", "ws"], label: "Document pages and live edits" },
    vouch: { from: "sframe", to: "edge", proto: "http", label: "Cross-site hand-off check" },
    agent: { from: "sagent", to: "edge", proto: "http", protos: ["http", "ws"], label: "External agent calls" },
    site: { from: "visitor", to: "edge", proto: "http", label: "Published custom domain" },
    ops: { from: "ops", to: "edge", proto: "http", label: "Public health check" },
    ops_local: { from: "ops", to: "worker", proto: "http", label: "Local health check (AWS remote command)" },
    idp: { from: "sshell", to: "provider", proto: "http", label: "Sign-in redirect" },
    ex: { from: "edge", to: "provider", proto: "http", label: "Sign-in code exchange" },
    origin: { from: "edge", to: "worker", proto: "http", protos: ["http", "ws"], label: "Verified caller to Erga server" },
    llm: { from: "worker", to: "model", proto: "http", label: "Outbound AI model API" },
  },
  scenes: SCENES,
});
