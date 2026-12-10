// `bun erga live` on AWS (deploy/live/aws.ts): edge refusals, the private listener and ALB probes, celld restarts.

import { expect, test } from "bun:test";
import { flagsOf, refusalOf } from "../../../../deploy/cli/flags.ts";
import { checkPublicOffLockdown } from "../../../../deploy/live/agents.ts";
import {
  albDirectEc2ProbeScript,
  checkAwsEdgeRefusal,
  evaluateAlbCrossSiteProbe,
  evaluateAlbDirectProbe,
  evaluatePrivateProbe,
  privateListenerProbeScript,
} from "../../../../deploy/live/aws.ts";
import { frameCssResult, maskCallbackUrl } from "../../../../deploy/live/helpers.ts";
import { setupLine } from "../../../../deploy/live/setup.ts";
import { SIGNED_OUT_HTML } from "../../../../gate/alb.ts";

test("AWS live checks: edge refusal and private agent listener probe evaluation", async () => {
  const okNet = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname == "/documents") return new Response(null, { status: 302, headers: { location: "/_edge/sign-in" } });
    return new Response("Sign in", { status: 401 });
  }) as unknown as typeof fetch;
  expect((await checkAwsEdgeRefusal("https://staging-aws.example.com", okNet)).problems).toEqual([]);

  const leakyHealth = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname == "/documents") return new Response(null, { status: 302 });
    if (url.pathname == "/api/health") return new Response('{"ok":true}', { status: 200 });
    return new Response("Sign in", { status: 401 });
  }) as unknown as typeof fetch;
  expect((await checkAwsEdgeRefusal("https://staging-aws.example.com", leakyHealth)).problems.join("\n")).toContain("/api/health");

  const goodProbe = {
    via: "privatelink-tls",
    refused: {
      "/": 404,
      "/documents": 404,
      "/admin": 404,
      "/api/health": 404,
      "/_edge/sign-in": 404,
      "/oauth/authorize": 404,
      "/tokens/new": 404,
    },
    mcpUnauth: 401,
    mcpForged: 401,
    resourceStatus: 200,
    resourceBody: JSON.stringify({
      resource: "https://mcp.staging-aws.example.com/mcp",
      authorization_servers: ["https://mcp.staging-aws.example.com"],
    }),
    serverStatus: 200,
    serverBody: JSON.stringify({
      issuer: "https://mcp.staging-aws.example.com",
      authorization_endpoint: "https://staging-aws.example.com/oauth/authorize",
    }),
  };
  const evaluated = evaluatePrivateProbe(goodProbe, "staging-aws.example.com", "mcp.staging-aws.example.com");
  expect(evaluated.problems).toEqual([]);
  expect(evaluated.note).toContain("via privatelink-tls");

  // With EXTERNAL_AGENTS=off, private listener must reject loopback & hosted DCR (400) and accept configured redirect (201).
  const offProbe = { ...goodProbe, registerLoopback: 400, registerHosted: 400, registerConfigured: 201 };
  const offOk = evaluatePrivateProbe(offProbe, "staging-aws.example.com", "mcp.staging-aws.example.com", {
    agentsOff: true,
    configuredRedirect: "https://trusted.example.com/callback",
  });
  expect(offOk.problems).toEqual([]);
  expect(offOk.note).toContain("DCR (loopback 400, hosted 400, configured 201)");
  const offBad = evaluatePrivateProbe(
    { ...goodProbe, registerLoopback: 201, registerHosted: 201, registerConfigured: 400 },
    "staging-aws.example.com",
    "mcp.staging-aws.example.com",
    { agentsOff: true, configuredRedirect: "https://trusted.example.com/callback" }
  );
  expect(offBad.problems).toHaveLength(3);

  // Public shell lockdown check for EXTERNAL_AGENTS=off + privateHost.
  const okReq = {
    get: async (u: string) => ({ status: () => (u.includes("/oauth/authorize") ? 400 : 404) }),
    post: async () => ({ status: () => 404 }),
  };
  expect(await checkPublicOffLockdown("https://staging-aws.example.com", okReq)).toEqual([]);
  const leakyReq = {
    get: async (u: string) => ({ status: () => (u.includes("/oauth/authorize") ? 200 : 404) }),
    post: async (u: string) => ({ status: () => (u.endsWith("/tokens/new") ? 200 : 404) }),
  };
  expect(await checkPublicOffLockdown("https://staging-aws.example.com", leakyReq)).toHaveLength(3);

  const badResProbe = {
    ...goodProbe,
    resourceBody: JSON.stringify({ resource: "https://staging-aws.example.com/mcp", authorization_servers: [] }),
  };
  expect(evaluatePrivateProbe(badResProbe, "staging-aws.example.com", "mcp.staging-aws.example.com").problems.length).toBe(2);

  const leakyProbe = { ...goodProbe, refused: { ...goodProbe.refused, "/admin": 200 } };
  expect(evaluatePrivateProbe(leakyProbe, "staging-aws.example.com", "mcp.staging-aws.example.com").problems).toEqual([
    "private listener /admin answered 200, expected 404",
  ]);
  // Parent-fetch is the only frame mode: every browser (including WebKit) must apply style.css with no exception.
  expect(frameCssResult({ h1Color: "rgb(0, 128, 128)" })).toEqual({
    ok: true,
    note: "CSS ok",
  });
  expect(frameCssResult({ h1Color: "rgb(0, 0, 0)" }).ok).toBe(false);
  expect(privateListenerProbeScript("mcp.staging-aws.example.com")).toContain("127.0.0.1:8082");
  expect(
    refusalOf(
      "live",
      flagsOf("live", [
        "setup",
        "staging-aws.example.com",
        "--host",
        "aws",
        "--profile",
        "erga",
        "--region",
        "us-west-2",
        "--members",
        "--pages",
        "aws.pages.example.net",
        "--private-mcp",
        "mcp.staging-aws.example.com",
        "--private-principal",
        "111122223333",
        "--test-instance",
      ])
    )
  ).toBeNull();
});

test("ALB live setup flags, edge refusal sweep, and direct-to-EC2 anti-spoofing probe evaluation", async () => {
  expect(
    refusalOf(
      "live",
      flagsOf("live", [
        "setup",
        "staging-alb.example.com",
        "--host",
        "aws",
        "--profile",
        "erga",
        "--region",
        "us-west-2",
        "--members",
        "--pages",
        "aws.pages.example.net",
        "--test-instance",
      ])
    )
  ).toBeNull();
  const cmd = setupLine(
    {
      host: "staging-alb.example.com",
      issuer: { worker: "erga-live-staging-alb", url: "https://idp.example.workers.dev" },
      client: "erga-live",
      where: "aws",
      aws: { profile: "erga", region: "us-west-2", stack: "staging-alb-example-com" },
    },
    "aws.pages.example.net"
  );
  expect(cmd).toContain("deploy/hosts/aws/terraform/");
  expect(cmd).toContain("bun erga register staging-alb.example.com --host aws --profile erga --terraform erga-bootstrap.json --bootstrap");

  const okAlbNet = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const h = new Headers(init?.headers);
    if (h.has("x-forwarded-host")) return new Response("Bad request", { status: 400 });
    if (url.pathname == "/auth/signed-out") return new Response(SIGNED_OUT_HTML, { status: 200 });
    if (h.get("upgrade") == "websocket" || (init?.method ?? "GET") != "GET") return new Response("Unauthorized", { status: 401 });
    if (url.pathname == "/documents")
      return new Response(null, { status: 302, headers: { location: "https://idp.example.workers.dev/authorize" } });
    return new Response("Unauthorized", { status: 401 });
  }) as unknown as typeof fetch;
  expect((await checkAwsEdgeRefusal("https://staging-alb.example.com", okAlbNet, { alb: true })).problems).toEqual([]);

  expect(albDirectEc2ProbeScript("staging-alb.example.com")).toContain("x-amzn-oidc-data");
  expect(
    evaluateAlbDirectProbe({ unauth: 401, forgedJwt: 401, forgedCaller: 401, healthPublicHost: 401, healthLoopback: 200 }).problems
  ).toEqual([]);
  expect(
    evaluateAlbDirectProbe({ unauth: 401, forgedJwt: 200, forgedCaller: 401, healthPublicHost: 200, healthLoopback: 200 }).problems
  ).toHaveLength(2);
  expect(maskCallbackUrl("https://staging-alb.example.com/oauth2/idpresponse?state=secret-state&code=secret-code")).toBe(
    "https://staging-alb.example.com/oauth2/idpresponse?state=%3Cmasked%3E&code=%3Cmasked%3E"
  );
  expect(
    evaluateAlbCrossSiteProbe({
      sockets: [
        { path: "/api/agent/events", opened: false, status: 403 },
        { path: "/api/news", opened: false, status: 403 },
      ],
      noCorsFetchStatus: 403,
    }).problems
  ).toEqual([]);
  expect(
    evaluateAlbCrossSiteProbe({
      sockets: [
        { path: "/api/agent/events", opened: true, status: 101 },
        { path: "/api/news", opened: false, status: 401 },
      ],
      noCorsFetchStatus: 200,
    }).problems
  ).toHaveLength(4);
});

test("a failed AWS check says when celld started again on the machine, and why it stopped (2026-12-10 13:53Z)", async () => {
  const { celldRestartNote } = await import("../../../../deploy/live/aws.ts");
  const fenced = `ExecMainStartTimestamp=@1796910822
NRestarts=1
2026-12-10T13:53:39.297308Z  WARN celld::actor: SELF-FENCE: node lease not renewed within TTL — halting event="node_lease_watchdog_fence" code=3`;
  expect(celldRestartNote(fenced, 1796910822_000 + 41_000)).toBe(
    'celld on the machine started at 13:53:42Z, 41 s before (systemd restarts: 1): 2026-12-10T13:53:39.297308Z  WARN celld::actor: SELF-FENCE: node lease not renewed within TTL — halting event="node_lease_watchdog_fence" code=3'
  );
  // Up for long, or a read that failed: the note says nothing.
  expect(celldRestartNote(fenced, 1796910822_000 + 3_600_000)).toBe("");
  expect(celldRestartNote("", 1796910822_000)).toBe("");
});
