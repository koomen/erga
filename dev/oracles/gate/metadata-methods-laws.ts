// Laws of the discovery metadata's methods (gate/metadata.ts), as each gate that serves the metadata answers them:
// the gate's core through the web mount, where anyone may come in and where only members do, and the PrivateLink
// listener (gate/private.ts). It holds the fix of a bug: the 405 named no Allow, and a preflight got the metadata
// (200, with its JSON). It also holds what the fix must not do: answer a preflight at any other address.

import { Arbitrary, Schema } from "effect";
import type { Config } from "../../../gate/core.ts";
import { handle } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { fromPrivate, PRIVATE } from "../../../gate/private.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const LAW = "GATE.METADATA.METHODS";
const SHELL = "erga.example.com";
const PRIV = "mcp.erga.example.com";
const PRIV_KEY = "private-agent-listener-secret-key-32-chars-abcdef";
const IDP = { authorize: "https://idp.example.com/authorize", client: "client-1", scope: "openid email profile" };

/** The metadata's three addresses, and their neighbours, which are not the metadata's. */
const PATHS = {
  server: "/.well-known/oauth-authorization-server",
  resource: "/.well-known/oauth-protected-resource",
  "resource-mcp": "/.well-known/oauth-protected-resource/mcp",
  "server-under": "/.well-known/oauth-authorization-server/mcp",
  "resource-under": "/.well-known/oauth-protected-resource/other",
  openid: "/.well-known/openid-configuration",
  mcp: "/mcp",
  documents: "/documents",
} as const;
const METADATA = ["server", "resource", "resource-mcp"];

const Plan = Schema.Struct({
  mount: Schema.Literals(["open", "members", "private"]),
  /** The external agents' switch (the web mount's; the listener has none). */
  agents: Schema.Literals(["oauth", "bridge", "off"]),
  path: Schema.Literals(["server", "resource", "resource-mcp", "server-under", "resource-under", "openid", "mcp", "documents"]),
  method: Schema.Literals(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE", "PROPFIND"]),
  /** As a browser's preflight comes: with the page's Origin and what it asks to send. */
  preflight: Schema.Boolean,
});
type Plan = typeof Plan.Type;

interface Outcome {
  status: number | null;
  allow: string | null;
  origin: string | null;
  methods: string | null;
  headers: string | null;
  maxAge: string | null;
  body: "json" | "empty" | "GET only" | "other" | null;
  /** Whether the request went on to Erga. */
  upstream: boolean | null;
}

const served = (p: Plan) => METADATA.includes(p.path) && (p.mount == "private" || p.agents != "off");
const stateOf = (p: Plan) =>
  !served(p) ? "elsewhere" : p.method == "OPTIONS" ? "preflight" : p.method == "GET" || p.method == "HEAD" ? "read" : "refused";

/** What a gate answers: the metadata to a read, a preflight's yes, or a refusal that names the methods. Elsewhere: no CORS of the metadata's. */
function model(p: Plan): Outcome {
  const none = { allow: null, origin: null, methods: null, headers: null, maxAge: null };
  switch (stateOf(p)) {
    case "read":
      return { ...none, status: 200, origin: "*", body: "json", upstream: false };
    case "preflight":
      return {
        status: 204,
        allow: null,
        origin: "*",
        methods: "GET, HEAD, OPTIONS",
        headers: "authorization, content-type, mcp-protocol-version",
        maxAge: "86400",
        body: "empty",
        upstream: false,
      };
    case "refused":
      return { ...none, status: 405, allow: "GET, HEAD, OPTIONS", body: "GET only", upstream: false };
    default:
      // Another address is another law's: here, only that it gets none of the metadata's headers.
      return { ...none, status: null, body: null, upstream: null };
  }
}

async function drive(p: Plan, observe: (checkpoint: string, value: unknown) => void) {
  observe("reach", stateOf(p));
  let upstream = false;
  const erga = async () => {
    upstream = true;
    return new Response("app");
  };
  const asks: Record<string, string> = p.preflight
    ? {
        origin: "https://app.example.org",
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization,mcp-protocol-version",
      }
    : {};
  let res: Response;
  if (p.mount == "private")
    res = await fromPrivate(
      new Request(`https://${PRIV}${PATHS[p.path]}`, { method: p.method, headers: { ...asks, [PRIVATE]: PRIV_KEY } }),
      { shell: SHELL, host: PRIV, key: PRIV_KEY, edgeKey: () => "edge-key-1" },
      erga
    );
  else {
    const open = p.mount == "open";
    const config: Config = {
      key: "edge-key-1",
      shell: SHELL,
      content: "pages.example.net",
      https: true,
      open,
      idp: open ? { github: IDP, google: IDP } : { sso: IDP },
      agents: p.agents,
      ...(open ? { chooser: "/auth/sign-in" } : {}),
    };
    res = await handle(new Request(`https://${SHELL}${PATHS[p.path]}`, { method: p.method, headers: asks }), {
      config: () => config,
      port: webPort,
      exchange: async () => new Response("no", { status: 500 }),
      upstream: erga,
    });
  }
  const text = await res.text();
  let body: Outcome["body"] = text == "" ? "empty" : text == "GET only" ? "GET only" : "other";
  try {
    const o = JSON.parse(text);
    if (o && (o.issuer || o.resource)) body = "json";
  } catch {}
  observe("outcome", {
    status: res.status,
    allow: res.headers.get("allow"),
    origin: res.headers.get("access-control-allow-origin"),
    methods: res.headers.get("access-control-allow-methods"),
    headers: res.headers.get("access-control-allow-headers"),
    maxAge: res.headers.get("access-control-max-age"),
    body,
    upstream,
  } satisfies Outcome);
}

const con = (name: string, plan: Plan) => ({ name, bases: 1, enters: [stateOf(plan)], build: () => plan });
const at = (mount: Plan["mount"], path: Plan["path"], method: Plan["method"], more: Partial<Plan> = {}): Plan => ({
  mount,
  agents: "oauth",
  path,
  method,
  preflight: false,
  ...more,
});
const corrupt = (change: (o: Outcome) => Outcome) => (trace: Observation[]) =>
  trace.map((o) => (o.checkpoint == "outcome" ? { checkpoint: o.checkpoint, value: change(o.value as Outcome) } : o));

defineOracle<Plan, Plan, Outcome>({
  id: "gate.metadata-methods",
  owns: ["gate/metadata.ts", "gate/agents.ts", "gate/private.ts"],
  law: {
    id: LAW,
    statement:
      "Each OAuth discovery address (/.well-known/oauth-authorization-server, /.well-known/oauth-protected-resource and its /mcp), on the web mount (open or members only) and on the PrivateLink listener, answers GET and HEAD with its JSON for any site (Access-Control-Allow-Origin: *), OPTIONS with 204, no body and the preflight's headers (methods GET, HEAD, OPTIONS; headers Authorization, Content-Type, MCP-Protocol-Version; Max-Age), and any other method with 405 and Allow: GET, HEAD, OPTIONS, never reaching Erga; no other address gets those headers from the gate.",
    authority: "gate/metadata.ts, gate/agents.ts, gate/private.ts",
  },
  arbitrary: Arbitrary.schema(Plan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 120,
    constructed: [
      con("open-get-server", at("open", "server", "GET")),
      con("members-head-resource", at("members", "resource", "HEAD")),
      con("private-get-resource-mcp", at("private", "resource-mcp", "GET")),
      con("open-preflight-server", at("open", "server", "OPTIONS", { preflight: true })),
      con("members-preflight-resource-mcp", at("members", "resource-mcp", "OPTIONS", { agents: "bridge", preflight: true })),
      con("private-preflight-resource", at("private", "resource", "OPTIONS")),
      con("open-post-server", at("open", "server", "POST")),
      con("members-delete-resource", at("members", "resource", "DELETE")),
      con("private-put-server", at("private", "server", "PUT")),
      con("open-preflight-mcp", at("open", "mcp", "OPTIONS", { preflight: true })),
      con("open-preflight-server-under", at("open", "server-under", "OPTIONS", { preflight: true })),
      con("members-preflight-agents-off", at("members", "server", "OPTIONS", { agents: "off", preflight: true })),
      con("private-preflight-openid", at("private", "openid", "OPTIONS", { preflight: true })),
      con("private-get-resource-under", at("private", "resource-under", "GET")),
    ],
  },
  states: ["read", "preflight", "refused", "elsewhere"],
  targets: [{ name: "real", kind: "real", drive }],
  model,
  check: (plan, trace, expected) => {
    const seen = trace.find((o) => o.checkpoint == "outcome")?.value as Outcome | undefined;
    const actual = seen && expected.status == null ? { ...seen, status: null, body: null, upstream: null } : seen;
    return differs(LAW, `${plan.mount}:${plan.agents}:${plan.method} ${PATHS[plan.path]}`, actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches a 405 that names no Allow",
      law: LAW,
      history: "open-post-server",
      corrupt: corrupt((o) => ({ ...o, allow: null })),
    },
    {
      name: "catches a preflight answered with the metadata",
      law: LAW,
      history: "members-preflight-resource-mcp",
      corrupt: corrupt((o) => ({ ...o, status: 200, body: "json", methods: null, headers: null, maxAge: null })),
    },
    {
      name: "catches a read with no Access-Control-Allow-Origin",
      law: LAW,
      history: "private-get-resource-mcp",
      corrupt: corrupt((o) => ({ ...o, origin: null })),
    },
    {
      name: "catches the metadata's preflight answer at another address",
      law: LAW,
      history: "open-preflight-mcp",
      corrupt: corrupt((o) => ({ ...o, origin: "*", methods: "GET, HEAD, OPTIONS" })),
    },
  ],
  determinism: true,
});
