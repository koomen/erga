// Erga Oracles for Deploy Live Agents, AWS Edge/Private Probes & Fake Quartermaster Service:
//   - deploy/live/agents.ts
//   - deploy/live/aws.ts
//   - deploy/live/service-agent.ts
// Imported by dev/oracles/deploy/deploy-live.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import type { AwsEntry } from "../../../deploy/cli/config.ts";
import {
  bearerWhoami,
  extractTokenExpSec,
  openBridgeSocket,
  trustedRedirectLocation,
  trustedRedirectsOf,
  verifyGrantCapExpiry,
} from "../../../deploy/live/agents.ts";
import {
  albDirectEc2ProbeScript,
  checkAwsEdgeRefusal,
  evaluateAlbCrossSiteProbe,
  evaluateAlbDirectProbe,
  evaluatePrivateProbe,
  isAlbAwsEntry,
  privateListenerProbeScript,
} from "../../../deploy/live/aws.ts";
import { restoreSettingArgs, serviceSettingsFrom, startFakeQuartermaster } from "../../../deploy/live/service-agent.ts";
import { ALB_HEADER } from "../../../gate/alb.ts";
import { SIGNED_OUT_AT } from "../../../gate/core.ts";
import { defineOracle, differs, pass } from "../index.ts";

function makeStubGlobals(keys: readonly string[]) {
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  return {
    set: (k: string, value: unknown) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true }),
    restore: () => {
      for (const k of keys) {
        const desc = saved[k];
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}

const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

// ============================================================================
// LAW 1: deploy/live/agents.ts & deploy/live/service-agent.ts
// ============================================================================

const LiveAgentsCaseSchema = Schema.Struct({
  capDays: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(30)),
  expiryDelta: Schema.Literals(["ok", "over-cap", "too-soon", "neither"]),
  redirMode: Schema.Literals(["ok", "status-200", "wrong-auth", "evil-loc"]),
  runFakeQm: Schema.Boolean,
});
type LiveAgentsHistory = typeof LiveAgentsCaseSchema.Type;

defineOracle({
  id: "deploy.live.agents-and-service",
  owns: ["deploy/live/agents.ts", "deploy/live/service-agent.ts"],
  law: {
    id: "deploy-live-agents-and-service-safety",
    statement:
      "extractTokenExpSec decodes finite numeric e/u claims from 3-part base64url tokens and returns null on malformed tokens; verifyGrantCapExpiry enforces [capDays-1, capDays] +/- CLOCK_SKEW_MS on both grant and signed token expiries and rejects missing expiries; trustedRedirectsOf parses OAUTH_TRUSTED_REDIRECTS; trustedRedirectLocation accepts only 3xx responses off authEndpoint whose Location matches redirectUri; bearerWhoami sends Authorization: Bearer and extracts token id and adminPower; openBridgeSocket connects /api/agent/bridge with Bearer auth, sends hello+ping, resolves on pong, and reports close codes; serviceSettingsFrom extracts the 5 service setting keys and restoreSettingArgs resets defaults vs restores overrides; startFakeQuartermaster enforces exact-origin CORS, streams SSE runs across tab close via releaseFirstRun, serves session history, and records abort signals.",
    authority: "deploy/live/agents.ts, deploy/live/service-agent.ts",
  },
  arbitrary: Arbitrary.schema(LiveAgentsCaseSchema),
  histories: {
    fixedSeeds: [5801],
    runs: 4,
    fixed: [
      {
        name: "live-agents-ok-with-qm",
        enters: ["la:tokens-and-cap", "la:socket-and-whoami", "la:service-qm"],
        history: { capDays: 7, expiryDelta: "ok", redirMode: "ok", runFakeQm: true },
      },
      {
        name: "live-agents-over-cap-evil-loc",
        enters: ["la:tokens-and-cap", "la:socket-and-whoami"],
        history: { capDays: 14, expiryDelta: "over-cap", redirMode: "evil-loc", runFakeQm: false },
      },
      {
        name: "live-agents-too-soon-status200",
        enters: ["la:tokens-and-cap", "la:socket-and-whoami"],
        history: { capDays: 10, expiryDelta: "too-soon", redirMode: "status-200", runFakeQm: false },
      },
      {
        name: "live-agents-neither-wrong-auth",
        enters: ["la:tokens-and-cap", "la:socket-and-whoami"],
        history: { capDays: 3, expiryDelta: "neither", redirMode: "wrong-auth", runFakeQm: false },
      },
    ],
  },
  states: ["la:tokens-and-cap", "la:socket-and-whoami", "la:service-qm"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: LiveAgentsHistory, observe) => {
        const bad: string[] = [];
        const check = (name: string, cond: boolean) => {
          if (!cond) bad.push(name);
          return cond;
        };

        // 1. Token expiry decoding, grant cap checks, trusted redirects
        const expSec = 1_800_000_000;
        const tokGood = `tok.${b64url({ e: expSec, u: expSec + 60 })}.mac`;
        const extractOk =
          extractTokenExpSec(tokGood, "e") == expSec &&
          extractTokenExpSec(tokGood, "u") == expSec + 60 &&
          extractTokenExpSec(null) === null &&
          extractTokenExpSec("two.parts") === null &&
          extractTokenExpSec("a.not-json.c") === null &&
          extractTokenExpSec(`a.${b64url({ e: "bad" })}.c`) === null;

        const dayMs = 86_400_000;
        const now = 1_780_000_000_000;
        const grantMs =
          h.expiryDelta == "ok"
            ? now + h.capDays * dayMs
            : h.expiryDelta == "over-cap"
              ? now + (h.capDays + 2) * dayMs
              : h.expiryDelta == "too-soon"
                ? // Three days under the cap: before `now` for a cap of 1 or 2 days, whose window starts near `now`.
                  now + (h.capDays - 3) * dayMs
                : null;
        const tokSec = grantMs == null ? null : Math.floor(grantMs / 1000);
        const capErr = verifyGrantCapExpiry({
          beforeMs: now,
          afterMs: now + 500,
          capDays: h.capDays,
          grantExpiresMs: grantMs,
          tokenExpSec: tokSec,
          label: "pasted",
        });
        // Also test tokenExpSec alone exceeding cap & too soon
        const tokOverErr = verifyGrantCapExpiry({
          beforeMs: now,
          afterMs: now,
          capDays: 5,
          grantExpiresMs: null,
          tokenExpSec: Math.floor((now + 7 * dayMs) / 1000),
          label: "oauth",
        });
        const tokSoonErr = verifyGrantCapExpiry({
          beforeMs: now,
          afterMs: now,
          capDays: 5,
          grantExpiresMs: null,
          tokenExpSec: Math.floor((now + 2 * dayMs) / 1000),
          label: "oauth",
        });
        // The window's two ends, to the millisecond: [before + (cap - 1) d - 2 min, after + cap d + 2 min].
        const skewMs = 120_000;
        const edge = (grantExpiresMs: number) =>
          verifyGrantCapExpiry({ beforeMs: now, afterMs: now + 500, capDays: h.capDays, grantExpiresMs, tokenExpSec: null, label: "edge" });
        const maxMs = now + 500 + h.capDays * dayMs + skewMs;
        const minMs = now + (h.capDays - 1) * dayMs - skewMs;
        const edgesOk =
          edge(maxMs) === null &&
          Boolean(edge(maxMs + 1)?.includes("exceeding")) &&
          edge(minMs) === null &&
          Boolean(edge(minMs - 1)?.includes("too soon"));
        const capOk =
          edgesOk &&
          (h.expiryDelta == "ok" ? capErr === null : capErr != null) &&
          (h.expiryDelta == "over-cap" ? capErr!.includes("exceeding") : true) &&
          (h.expiryDelta == "too-soon" ? capErr!.includes("too soon") : true) &&
          (h.expiryDelta == "neither" ? capErr!.includes("neither") : true) &&
          tokOverErr != null &&
          tokOverErr.includes("exceeding") &&
          tokSoonErr != null &&
          tokSoonErr.includes("too soon");

        const trustedOk =
          trustedRedirectsOf(undefined).length == 0 &&
          trustedRedirectsOf({ OAUTH_TRUSTED_REDIRECTS: "   " }).length == 0 &&
          trustedRedirectsOf({ OAUTH_TRUSTED_REDIRECTS: "https://a.example.com/cb,https://b.example.com/cb" }).join(",") ==
            "https://a.example.com/cb,https://b.example.com/cb";

        const redir = trustedRedirectLocation({
          status: h.redirMode == "status-200" ? 200 : 302,
          url: h.redirMode == "wrong-auth" ? "https://app.example.com/other" : "https://app.example.com/oauth/authorize?client_id=1",
          authEndpoint: "https://app.example.com/oauth/authorize",
          location: h.redirMode == "evil-loc" ? "https://evil.example.com/cb?code=1" : "https://a.example.com/cb?code=abc",
          redirectUri: "https://a.example.com/cb",
        });
        const redirOk = h.redirMode == "ok" ? redir?.searchParams.get("code") == "abc" : redir === null;

        if (check("extractOk", extractOk) && check("capOk", capOk) && check("trustedOk", trustedOk) && check("redirOk", redirOk)) {
          observe("reach", "la:tokens-and-cap");
        }

        // 2. bearerWhoami & openBridgeSocket (stubbed fetch & WebSocket — zero real network!)
        const stubs = makeStubGlobals(["fetch", "WebSocket"]);
        try {
          let sawAuth = "";
          stubs.set("fetch", async (_u: string, init?: RequestInit) => {
            sawAuth = (init?.headers as Record<string, string>)?.Authorization ?? "";
            return new Response(JSON.stringify({ ok: true, result: { adminPower: false, token: { id: "tok-99" } } }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          });
          const who = await bearerWhoami("https://app.example.com", "secret-tok");

          const wsSent: string[] = [];
          let wsUrlGot = "";
          let wsAuthGot = "";
          class FakeBridgeWS {
            private ls = new Map<string, Array<(e: unknown) => void>>();
            constructor(url: string, opts: { headers: Record<string, string> }) {
              wsUrlGot = url;
              wsAuthGot = opts.headers.Authorization ?? "";
              queueMicrotask(() => {
                for (const fn of this.ls.get("open") ?? []) fn({});
              });
            }
            addEventListener(t: string, fn: (e: unknown) => void) {
              const list = this.ls.get(t) ?? [];
              list.push(fn);
              this.ls.set(t, list);
            }
            send(data: string) {
              wsSent.push(data);
              if (data == "ping") {
                queueMicrotask(() => {
                  for (const fn of this.ls.get("message") ?? []) fn({ data: "pong" });
                });
              }
            }
            close(code = 1000, reason = "") {
              for (const fn of this.ls.get("close") ?? []) fn({ code, reason });
            }
          }
          stubs.set("WebSocket", FakeBridgeWS);
          const sock = await openBridgeSocket("https://app.example.com", "bridge-tok", "b-1", 500);
          sock.close();
          const closed = await sock.waitClosed(200);

          const sockWhoamiOk =
            sawAuth == "Bearer secret-tok" &&
            who.status == 200 &&
            who.id == "tok-99" &&
            who.adminPower === false &&
            wsUrlGot == "wss://app.example.com/api/agent/bridge" &&
            wsAuthGot == "Bearer bridge-tok" &&
            wsSent.some((s) => s.includes('"type":"hello"') && s.includes('"id":"b-1"')) &&
            wsSent.includes("ping") &&
            closed.closed === true &&
            closed.code == 1000;
          if (check("sockWhoamiOk", sockWhoamiOk)) observe("reach", "la:socket-and-whoami");
        } finally {
          stubs.restore();
        }

        // 3. service-agent.ts: settings extraction/restore + startFakeQuartermaster loopback server!
        const saved = serviceSettingsFrom({
          settings: [
            { key: "embedded_agent", value: "service", default: "on", source: "db" },
            { key: "agent_service_name", value: "QM", default: "QM", source: "default" },
            { key: "unrelated_key", value: "x", default: "y", source: "db" },
          ],
        });
        const settingsOk =
          saved.size == 2 &&
          !saved.has("unrelated_key") &&
          restoreSettingArgs("embedded_agent", saved.get("embedded_agent")).value == "service" &&
          restoreSettingArgs("agent_service_name", saved.get("agent_service_name")).reset === true &&
          restoreSettingArgs("agent_service_url", undefined).reset === true;
        check("settingsOk", settingsOk);

        if (h.runFakeQm) {
          const allowed = "https://app.example.com";
          const qm = await startFakeQuartermaster(allowed);
          try {
            // Preflight CORS: allowed origin gets ACAO + ACAC + Private-Network; foreign origin gets NO ACAO!
            const optAllowed = await fetch(`${qm.url}/me`, {
              method: "OPTIONS",
              headers: { origin: allowed, "access-control-request-private-network": "true" },
            });
            const optForeign = await fetch(`${qm.url}/me`, { headers: { origin: "https://evil.example.com" } });
            const meBody = (await optForeign.json()) as { user: string };

            // Turn 1: queued -> active -> SSE -> releaseFirstRun completes with tool & reply -> history persisted!
            const turn1 = (await (
              await fetch(`${qm.url}/api/turn`, {
                method: "POST",
                headers: { "Content-Type": "application/json", origin: allowed },
                body: JSON.stringify({ threadRef: "th-1", text: "First task" }),
              })
            ).json()) as { status: string; runId: string };
            await qm.firstRunStarted;
            const act1 = (await (await fetch(`${qm.url}/api/runs/active?threadRef=th-1`)).json()) as { runId: string | null };
            qm.releaseFirstRun();
            let runSnap = { status: "running" };
            for (let i = 0; i < 40; i++) {
              runSnap = (await (await fetch(`${qm.url}/api/runs/${turn1.runId}`)).json()) as { status: string };
              if (runSnap.status != "running") break;
            }
            const sseText = await (await fetch(`${qm.url}/api/runs/${turn1.runId}/events`)).text();
            const sessRow = (await (await fetch(`${qm.url}/api/sessions/row?threadRef=th-1`)).json()) as { session: { id: string } };
            const sessDetail = (await (await fetch(`${qm.url}/api/sessions/${sessRow.session.id}`)).json()) as {
              items: Array<{ kind: string }>;
            };
            const sessList = (await (await fetch(`${qm.url}/api/sessions`)).json()) as { sessions: Array<{ id: string }> };
            const approvals = (await (await fetch(`${qm.url}/api/sessions/${sessRow.session.id}/approvals`)).json()) as {
              approvals: unknown[];
            };

            // Turn 2: stays running until abort signal!
            const turn2 = (await (
              await fetch(`${qm.url}/api/turn`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ threadRef: "th-2", text: "Abort me" }),
              })
            ).json()) as { runId: string };
            await fetch(`${qm.url}/api/runs/${turn2.runId}/signal`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ kind: "abort" }),
            });
            const act2After = (await (await fetch(`${qm.url}/api/runs/active?threadRef=th-2`)).json()) as { runId: string | null };
            const miss404 = (await fetch(`${qm.url}/api/runs/no-such-run`)).status;

            const fakeQmOk =
              optAllowed.status == 204 &&
              optAllowed.headers.get("access-control-allow-origin") == allowed &&
              optAllowed.headers.get("access-control-allow-credentials") == "true" &&
              optAllowed.headers.get("access-control-allow-private-network") == "true" &&
              optForeign.headers.get("access-control-allow-origin") === null &&
              meBody.user == "ada" &&
              turn1.status == "queued" &&
              act1.runId == turn1.runId &&
              sseText.includes("RUN_FINISHED") &&
              runSnap.status == "done" &&
              sessDetail.items.some((i) => i.kind == "ToolCall") &&
              sessDetail.items.some((i) => i.kind == "AgentMessage") &&
              sessList.sessions.length >= 1 &&
              approvals.approvals.length == 0 &&
              qm.abortedRunIds.includes(turn2.runId) &&
              act2After.runId === null &&
              miss404 == 404;

            if (check("fakeQmOk", fakeQmOk)) observe("reach", "la:service-qm");
          } finally {
            await qm.close();
          }
        }

        observe("la", { failed: bad });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "la")?.value;
    return differs("deploy-live-agents-and-service-safety", "la", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "foreign-origin-granted-cors-caught",
      law: "deploy-live-agents-and-service-safety",
      history: "live-agents-ok-with-qm",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "la" ? { ...o, value: { failed: ["fakeQmOk"] } } : o)),
    },
  ],
});

// ============================================================================
// LAW 2: deploy/live/aws.ts
// ============================================================================

const LiveAwsCaseSchema = Schema.Struct({
  alb: Schema.Boolean,
  edgeLeak: Schema.Literals(["none", "health-200", "fwd-host-200", "signed-out-bad"]),
  directLeak: Schema.Literals(["none", "forged-jwt-200", "loopback-500"]),
  crossSiteLeak: Schema.Literals(["none", "ws-opened", "nocors-200"]),
  privateMode: Schema.Literals(["ok-agents-off", "bad-non-agent", "bad-metadata", "bad-dcr"]),
});
type LiveAwsHistory = typeof LiveAwsCaseSchema.Type;

defineOracle({
  id: "deploy.live.aws-probes",
  owns: ["deploy/live/aws.ts"],
  law: {
    id: "deploy-live-aws-probes-safety",
    statement:
      "isAlbAwsEntry identifies SSO AWS entries; checkAwsEdgeRefusal verifies all 7 base refusal checks (and all 5 ALB refusal checks including X-Forwarded-Host 400, SIGNED_OUT_AT 200 with 'You signed out', WS 401, POST /documents 401, forged ALB_HEADER 302) and flags any leak; albDirectEc2ProbeScript and evaluateAlbDirectProbe verify direct EC2 anti-spoofing (401 for unauth/forgedJwt/forgedCaller/publicHost health, 200 for loopback health); evaluateAlbCrossSiteProbe rejects any cross-site WebSocket opening or non-403 handshake/no-cors fetch; privateListenerProbeScript and evaluatePrivateProbe enforce 404 on non-agent paths, 401/403 on unauth/forged /mcp, private-host resource/issuer metadata with app-host authorize endpoint, and DCR 400/201 policy.",
    authority: "deploy/live/aws.ts",
  },
  arbitrary: Arbitrary.schema(LiveAwsCaseSchema),
  histories: {
    fixedSeeds: [5802, 5803],
    runs: 8,
    fixed: [
      {
        name: "aws-live-all-clean-alb",
        enters: ["laws:edge", "laws:direct-cross", "laws:private"],
        history: {
          alb: true,
          edgeLeak: "none",
          directLeak: "none",
          crossSiteLeak: "none",
          privateMode: "ok-agents-off",
        },
      },
      {
        name: "aws-live-leaks-detected",
        enters: ["laws:edge", "laws:direct-cross", "laws:private"],
        history: {
          alb: true,
          edgeLeak: "fwd-host-200",
          directLeak: "forged-jwt-200",
          crossSiteLeak: "ws-opened",
          privateMode: "bad-non-agent",
        },
      },
      {
        name: "aws-live-health-and-metadata-leaks",
        enters: ["laws:edge", "laws:direct-cross", "laws:private"],
        history: {
          alb: false,
          edgeLeak: "health-200",
          directLeak: "loopback-500",
          crossSiteLeak: "nocors-200",
          privateMode: "bad-metadata",
        },
      },
      {
        name: "aws-live-signed-out-and-dcr-leaks",
        enters: ["laws:edge", "laws:direct-cross", "laws:private"],
        history: {
          alb: true,
          edgeLeak: "signed-out-bad",
          directLeak: "none",
          crossSiteLeak: "none",
          privateMode: "bad-dcr",
        },
      },
    ],
  },
  states: ["laws:edge", "laws:direct-cross", "laws:private"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: LiveAwsHistory, observe) => {
        const bad: string[] = [];
        const check = (name: string, cond: boolean) => {
          if (!cond) bad.push(name);
          return cond;
        };

        // 1. isAlbAwsEntry + checkAwsEdgeRefusal with pure mock net fetch
        const ssoEntry = {
          vars: {
            SSO: JSON.stringify({
              alb: {
                signer: "arn:aws:elasticloadbalancing:us-west-2:1:loadbalancer/app/a/1",
                issuer: "https://idp.example.com",
                client: "c",
                hours: 168,
              },
            }),
          },
        } as unknown as AwsEntry;
        const plainEntry = { vars: {} } as unknown as AwsEntry;
        const entryPredOk = isAlbAwsEntry(ssoEntry) === true && isAlbAwsEntry(plainEntry) === false && isAlbAwsEntry(null) === false;

        const mockNet = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          const hdrs = (init?.headers ?? {}) as Record<string, string>;
          if (hdrs["X-Forwarded-Host"]) return new Response("bad", { status: h.edgeLeak == "fwd-host-200" ? 200 : 400 });
          if (url.pathname == SIGNED_OUT_AT) {
            return new Response(h.edgeLeak == "signed-out-bad" ? "oops" : "<h1>You signed out</h1>", { status: 200 });
          }
          if (url.pathname == "/documents" && method == "GET") return new Response("", { status: 302 });
          if (url.pathname == "/api/health") return new Response("", { status: h.edgeLeak == "health-200" ? 200 : 401 });
          return new Response("", { status: 401 });
        }) as unknown as typeof fetch;

        const edgeRes = await checkAwsEdgeRefusal("https://app.example.com", mockNet, { alb: h.alb });
        const expectEdgeFail = h.edgeLeak == "health-200" || (h.alb && (h.edgeLeak == "fwd-host-200" || h.edgeLeak == "signed-out-bad"));
        const edgeOk =
          entryPredOk &&
          (expectEdgeFail ? edgeRes.problems.length >= 1 : edgeRes.problems.length == 0) &&
          (h.alb ? edgeRes.summary.includes("ALB:") : !edgeRes.summary.includes("ALB:"));
        if (check("edgeOk", edgeOk)) observe("reach", "laws:edge");

        // 2. Direct EC2 anti-spoofing probe & Cross-site WebSocket/no-cors probe
        const directScript = albDirectEc2ProbeScript("app.example.com");
        const directRes = evaluateAlbDirectProbe({
          unauth: 401,
          forgedJwt: h.directLeak == "forged-jwt-200" ? 200 : 401,
          forgedCaller: 401,
          healthPublicHost: 401,
          healthLoopback: h.directLeak == "loopback-500" ? 500 : 200,
        });
        const crossRes = evaluateAlbCrossSiteProbe({
          sockets: [
            { path: "/api/agent/events", opened: h.crossSiteLeak == "ws-opened", status: h.crossSiteLeak == "ws-opened" ? 101 : 403 },
            { path: "/api/news", opened: false, status: 403 },
          ],
          noCorsFetchStatus: h.crossSiteLeak == "nocors-200" ? 200 : 403,
        });
        const directCrossOk =
          directScript.includes("app.example.com") &&
          directScript.includes(ALB_HEADER) &&
          (h.directLeak == "none" ? directRes.problems.length == 0 : directRes.problems.length >= 1) &&
          (h.crossSiteLeak == "none" ? crossRes.problems.length == 0 : crossRes.problems.length >= 1);
        if (check("directCrossOk", directCrossOk)) observe("reach", "laws:direct-cross");

        // 3. Private agent listener script & evaluator
        const privScript = privateListenerProbeScript("mcp.internal", { configuredRedirect: "https://agent.example.com/cb" });
        const privRes = evaluatePrivateProbe(
          {
            via: "privatelink-tls",
            refused: { "/": h.privateMode == "bad-non-agent" ? 200 : 404, "/admin": 404 },
            mcpUnauth: 401,
            mcpForged: 401,
            resourceStatus: 200,
            resourceBody:
              h.privateMode == "bad-metadata"
                ? JSON.stringify({ resource: "https://wrong/mcp", authorization_servers: [] })
                : JSON.stringify({ resource: "https://mcp.internal/mcp", authorization_servers: ["https://mcp.internal"] }),
            serverStatus: 200,
            serverBody:
              h.privateMode == "bad-metadata"
                ? "{not-json"
                : JSON.stringify({
                    issuer: "https://mcp.internal",
                    authorization_endpoint: "https://app.example.com/oauth/authorize",
                  }),
            registerLoopback: h.privateMode == "bad-dcr" ? 201 : 400,
            registerHosted: 400,
            registerConfigured: h.privateMode == "bad-dcr" ? 400 : 201,
          },
          "app.example.com",
          "mcp.internal",
          { agentsOff: true, configuredRedirect: "https://agent.example.com/cb" }
        );
        const privateOk =
          privScript.includes("mcp.internal") &&
          privScript.includes("https://agent.example.com/cb") &&
          (h.privateMode == "ok-agents-off"
            ? privRes.problems.length == 0 && privRes.note.includes("via privatelink-tls")
            : privRes.problems.length >= 1);
        if (check("privateOk", privateOk)) observe("reach", "laws:private");

        observe("laws", { failed: bad });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "laws")?.value;
    return differs("deploy-live-aws-probes-safety", "laws", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "forged-alb-jwt-direct-ec2-accepted-caught",
      law: "deploy-live-aws-probes-safety",
      history: "aws-live-leaks-detected",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "laws" ? { ...o, value: { failed: ["directCrossOk"] } } : o)),
    },
  ],
});
