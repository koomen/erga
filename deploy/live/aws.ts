// AWS-specific live checks for `bun erga live <host>` (checks.ts):
//   - edge refusal of unauthenticated requests (including forged gate headers and /api/health outside);
//   - /api/health verified internally via AWS Systems Manager (healthOnAws + liveOnAws);
//   - private agent listener verification: private host unreachable from the public internet, VPC Endpoint Service
//     configured with AcceptanceRequired + PrivateDnsName, and the EC2 private listener (PRIVATE_AGENT_PORT) refusing
//     every non-agent path with 404, stripping forged headers, and serving agent OAuth/MCP paths only.

import type { BrowserContext } from "playwright-core";
import { ALB_HEADER } from "../../gate/alb.ts";
import { SIGNED_OUT_AT } from "../../gate/core.ts";
import { parseRedirectList } from "../../shared/oauth-redirects.ts";
import { type AwsEntry, ergaDir } from "../cli/config.ts";
import { auditInstance } from "../hosts/aws/audit.ts";
import { awsCli } from "../hosts/aws/cli.ts";
import { healthOnAws, liveOnAws } from "../hosts/aws/deploy.ts";
import { CELLD_PORT, CERT_REGION, onMachine, PRIVATE_AGENT_PORT } from "../hosts/aws/machine.ts";
import { ssoAnswers } from "../own/plan.ts";

export type LiveResult = { ok: boolean | null; note: string };

/** Whether an AWS instance uses ALB SSO (`SSO` var set). */
export const isAlbAwsEntry = (entry: AwsEntry | null | undefined): boolean => !!entry && ssoAnswers(entry.vars.SSO).signIn == "sso";

const FORGED_HEADERS = {
  "x-erga-caller": Buffer.from(JSON.stringify({ kind: "person", p: "sso", sub: "forged" })).toString("base64url"),
  "x-erga-private": "forged-private-key",
};

/**
 * Verifies edge refusal of unauthenticated requests on an AWS SSO instance:
 *   - document navigation redirects (302) to sign-in;
 *   - GET and HEAD /api/health are refused outside (401/403, never 200);
 *   - API, /mcp, /llms.txt, and forged gate headers are refused (401/403).
 */
export async function checkAwsEdgeRefusal(
  origin: string,
  net: typeof fetch = fetch,
  opts: { alb?: boolean } = {}
): Promise<{ problems: string[]; summary: string }> {
  const problems: string[] = [];
  const ask = (path: string, init: RequestInit = {}) => net(`${origin}${path}`, { redirect: "manual", ...init });

  const [doc, healthGet, healthHead, whoami, mcp, llms, forged] = await Promise.all([
    ask("/documents", { headers: { Accept: "text/html", "Sec-Fetch-Dest": "document" } }),
    ask("/api/health", { headers: { "Sec-Fetch-Dest": "empty" } }),
    ask("/api/health", { method: "HEAD", headers: { "Sec-Fetch-Dest": "empty" } }),
    ask("/api/tools/whoami", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Sec-Fetch-Dest": "empty" },
      body: "{}",
    }),
    ask("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Sec-Fetch-Dest": "empty" },
      body: "{}",
    }),
    ask("/llms.txt", { headers: { "Sec-Fetch-Dest": "empty" } }),
    ask("/api/health", { headers: { ...FORGED_HEADERS, "Sec-Fetch-Dest": "empty" } }),
  ]);
  if (doc.status != 302) problems.push(`GET /documents without cookie answered ${doc.status}, expected 302`);
  if (healthGet.status != 401 && healthGet.status != 403)
    problems.push(`GET /api/health outside answered ${healthGet.status}, expected 401/403`);
  if (healthHead.status != 401 && healthHead.status != 403)
    problems.push(`HEAD /api/health outside answered ${healthHead.status}, expected 401/403`);
  if (whoami.status != 401) problems.push(`POST /api/tools/whoami unauthenticated answered ${whoami.status}, expected 401`);
  if (mcp.status != 401) problems.push(`POST /mcp unauthenticated answered ${mcp.status}, expected 401`);
  if (llms.status != 401) problems.push(`GET /llms.txt unauthenticated answered ${llms.status}, expected 401`);
  if (forged.status != 401 && forged.status != 403)
    problems.push(`GET /api/health with forged gate headers answered ${forged.status}, expected 401/403`);

  let albNote = "";
  if (opts.alb) {
    const [fwdHost, signedOut, ws, postDoc, forgedOidc] = await Promise.all([
      ask("/", { headers: { "X-Forwarded-Host": "evil.example.org" } }),
      ask(SIGNED_OUT_AT),
      ask("/d/doc1/ws", { headers: { Upgrade: "websocket", Connection: "Upgrade" } }),
      ask("/documents", { method: "POST" }),
      ask("/documents", { headers: { [ALB_HEADER]: "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJmb3JnZWQifQ.Zm9yZ2Vk" } }),
    ]);
    if (fwdHost.status != 400) problems.push(`X-Forwarded-Host header answered ${fwdHost.status}, expected 400`);
    const signedOutText = await signedOut.text().catch(() => "");
    if (signedOut.status != 200 || !/You signed out/.test(signedOutText))
      problems.push(
        `GET ${SIGNED_OUT_AT} answered ${signedOut.status} (${signedOutText.slice(0, 60)}), expected static 200 signed-out page`
      );
    if (ws.status != 401) problems.push(`unauthenticated WebSocket upgrade answered ${ws.status}, expected 401`);
    if (postDoc.status != 401) problems.push(`unauthenticated POST /documents answered ${postDoc.status}, expected 401`);
    if (forgedOidc.status != 302) problems.push(`forged ${ALB_HEADER} on /documents answered ${forgedOidc.status}, expected 302`);
    albNote = `; ALB: x-fwd-host ${fwdHost.status}, signed-out ${signedOut.status}, ws ${ws.status}, post ${postDoc.status}, forged-oidc ${forgedOidc.status}`;
  }

  return {
    problems,
    summary: `doc ${doc.status}, /api/health GET ${healthGet.status} / HEAD ${healthHead.status}, /mcp ${mcp.status}, /llms.txt ${llms.status}, forged ${forged.status}${albNote}`,
  };
}

/**
 * Shell probe run on EC2 via SSM for AWS ALB SSO instances: hits `127.0.0.1:CELLD_PORT` directly (bypassing ALB)
 * to prove Erga's in-process gate rejects unauthenticated requests, forged `x-amzn-oidc-data`, forged `x-erga-caller`,
 * and public-Host `/api/health`, while allowing loopback `/api/health`.
 */
export function albDirectEc2ProbeScript(appHost: string): string {
  return `python3 - <<'PY'
import json, urllib.request, urllib.error

BASE = "http://127.0.0.1:${CELLD_PORT}"
APP = ${JSON.stringify(appHost)}

def req(path, headers=None):
    r = urllib.request.Request(BASE + path, headers=headers or {}, method="GET")
    try:
        with urllib.request.urlopen(r, timeout=5) as resp:
            return resp.status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:
        return 0

print(json.dumps({
    "unauth": req("/documents", {"Host": APP}),
    "forgedJwt": req("/documents", {"Host": APP, ${JSON.stringify(ALB_HEADER)}: "eyJhbGciOiJFUzI1NiIsImtpZCI6ImJhZCJ9.eyJzdWIiOiJmb3JnZWQiLCJlbWFpbCI6ImFkYUBleGFtcGxlLmNvbSIsImVtYWlsX3ZlcmlmaWVkIjp0cnVlfQ.Zm9yZ2Vk"}),
    "forgedCaller": req("/documents", {"Host": APP, "x-erga-caller": "eyJraW5kIjoicGVyc29uIiwicCI6InNzbyIsInN1YiI6ImZvcmdlZCJ9"}),
    "healthPublicHost": req("/api/health", {"Host": APP}),
    "healthLoopback": req("/api/health"),
}))
PY`;
}

export interface AlbDirectProbeResult {
  unauth: number;
  forgedJwt: number;
  forgedCaller: number;
  healthPublicHost: number;
  healthLoopback: number;
}

/** Pure evaluation of direct-to-EC2 ALB spoofing probe results. */
export function evaluateAlbDirectProbe(probe: AlbDirectProbeResult): { problems: string[]; summary: string } {
  const problems: string[] = [];
  if (probe.unauth != 401) problems.push(`direct EC2 unauth /documents answered ${probe.unauth}, expected 401`);
  if (probe.forgedJwt != 401) problems.push(`direct EC2 forged ${ALB_HEADER} answered ${probe.forgedJwt}, expected 401`);
  if (probe.forgedCaller != 401) problems.push(`direct EC2 forged x-erga-caller answered ${probe.forgedCaller}, expected 401`);
  if (probe.healthPublicHost != 401) problems.push(`direct EC2 public-Host /api/health answered ${probe.healthPublicHost}, expected 401`);
  if (probe.healthLoopback != 200) problems.push(`direct EC2 loopback /api/health answered ${probe.healthLoopback}, expected 200`);
  return {
    problems,
    summary: `direct EC2: unauth ${probe.unauth}, forged-jwt ${probe.forgedJwt}, forged-caller ${probe.forgedCaller}, public-health ${probe.healthPublicHost}, loopback-health ${probe.healthLoopback}`,
  };
}

/** Runs the direct-to-EC2 ALB cryptographic anti-spoofing check over SSM. */
export async function checkAwsAlbDirectRefusal(entry: AwsEntry): Promise<{ problems: string[]; summary: string }> {
  const aws = awsCli({ profile: entry.profile, region: entry.aws.region });
  const out = (await onMachine(aws, entry.aws.machine, albDirectEc2ProbeScript(entry.aws.app), 60)).trim();
  try {
    return evaluateAlbDirectProbe(JSON.parse(out.split("\n").at(-1) ?? "") as AlbDirectProbeResult);
  } catch {
    return { problems: [`direct EC2 ALB probe returned invalid JSON: ${out.slice(0, 160)}`], summary: "direct EC2 probe invalid JSON" };
  }
}

export interface AlbCrossSiteProbeResult {
  sockets: { path: string; opened: boolean; status: number | null }[];
  noCorsFetchStatus: number | null;
}

/** Pure evaluation of real-browser cross-site WebSocket and no-cors fetch refusal behind ALB (`SameSite=None`). */
export function evaluateAlbCrossSiteProbe(probe: AlbCrossSiteProbeResult): { problems: string[]; summary: string } {
  const problems: string[] = [];
  for (const s of probe.sockets) {
    if (s.opened) problems.push(`cross-site WebSocket ${s.path} opened from another origin`);
    if (s.status != 403)
      problems.push(
        `cross-site WebSocket ${s.path} handshake answered ${String(s.status)}, expected 403 (ALB cookie sent + fromAlb refused)`
      );
  }
  if (probe.noCorsFetchStatus != 403) problems.push(`cross-site no-cors fetch answered ${String(probe.noCorsFetchStatus)}, expected 403`);
  const wsSummary = probe.sockets.map((s) => `${s.path} ${s.status ?? (s.opened ? "open" : "err")}`).join(", ");
  return {
    problems,
    summary: `WebSockets refused (${wsSummary}); no-cors fetch ${probe.noCorsFetchStatus ?? "err"}`,
  };
}

/**
 * Real-browser cross-origin check for AWS ALB SSO (AWS ALB omits `SameSite` on `AWSELBAuthSessionCookie-*`, which
 * Firefox treats as `SameSite=None` and Chromium defaults to `Lax`—still sending the cookie from any sibling subdomain):
 * opens a different origin (`https://cross-origin-probe.<parent>/`) in the signed-in person's Chromium context so
 * Chromium genuinely sends the ALB session cookie through ALB Rules 20/21, attempts real WebSockets to every browser
 * socket route plus a `no-cors` fetch (no Origin header), and verifies every handshake/fetch is refused with HTTP 403.
 */
export async function checkAwsAlbCrossSiteBrowser(context: BrowserContext, origin: string, docId: string): Promise<LiveResult> {
  const socketPaths = ["/api/agent/events", "/api/news", `/d/${docId}/api/room`, `/d/${docId}/api/events`];
  const subresourcePath = `/d/${docId}/api/doc`;
  const appHost = new URL(origin).host;
  const parent = appHost.includes(".") ? appHost.slice(appHost.indexOf(".") + 1) : appHost;
  const probeOrigin = `https://cross-origin-probe.${parent}/`;
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const wsUrls = new Map<string, string>();
  const wsStatuses = new Map<string, number>();
  let noCorsStatus: number | null = null;
  try {
    await cdp.send("Network.enable");
    cdp.on("Network.webSocketCreated", (e: { requestId: string; url: string }) => {
      wsUrls.set(e.requestId, e.url);
    });
    cdp.on("Network.webSocketHandshakeResponseReceived", (e: { requestId: string; response: { status: number } }) => {
      const u = wsUrls.get(e.requestId);
      if (u) wsStatuses.set(new URL(u).pathname, e.response.status);
    });
    cdp.on("Network.webSocketFrameError", (e: { requestId: string; errorMessage?: string }) => {
      const u = wsUrls.get(e.requestId);
      if (!u) return;
      const m = /Unexpected response code:\s*(\d{3})/.exec(e.errorMessage ?? "");
      if (m) wsStatuses.set(new URL(u).pathname, Number(m[1]));
      else if (/HTTP Authentication failed/i.test(e.errorMessage ?? "")) wsStatuses.set(new URL(u).pathname, 401);
    });
    page.on("response", (r) => {
      try {
        const u = new URL(r.url());
        if (u.origin == origin && u.pathname == subresourcePath) noCorsStatus = r.status();
      } catch {
        /* ignore non-URL responses */
      }
    });
    await page.route(probeOrigin, (r) =>
      r.fulfill({ contentType: "text/html", body: "<!doctype html><title>Elsewhere</title><p>Cross-origin probe</p>" })
    );
    await page.goto(probeOrigin);
    const wsOrigin = origin.replace(/^http/, "ws");
    const opened = await page.evaluate(
      async ({ wsOrigin, origin, socketPaths, subresourcePath }) => {
        const [out] = await Promise.all([
          Promise.all(
            socketPaths.map(
              (path) =>
                new Promise<{ path: string; opened: boolean }>((resolve) => {
                  let done = false;
                  const finish = (v: boolean) => {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    resolve({ path, opened: v });
                  };
                  const timer = setTimeout(() => finish(false), 5000);
                  const ws = new WebSocket(`${wsOrigin}${path}`);
                  ws.onopen = () => {
                    try {
                      ws.close();
                    } catch {}
                    finish(true);
                  };
                  ws.onerror = () => finish(false);
                  ws.onclose = () => finish(false);
                })
            )
          ),
          fetch(`${origin}${subresourcePath}`, { mode: "no-cors", credentials: "include" }).catch(() => {}),
        ]);
        return out;
      },
      { wsOrigin, origin, socketPaths, subresourcePath }
    );
    await cdp.detach().catch(() => {});
    const evaluated = evaluateAlbCrossSiteProbe({
      sockets: opened.map((s) => ({ ...s, status: wsStatuses.get(s.path) ?? null })),
      noCorsFetchStatus: noCorsStatus,
    });
    return evaluated.problems.length ? { ok: false, note: evaluated.problems.join("; ") } : { ok: true, note: evaluated.summary };
  } finally {
    await page.close().catch(() => {});
  }
}

/** How long ago a start of celld still explains a failed check: a round runs in about two minutes. */
const RECENT_START_MS = 10 * 60_000;

/** What the machine says of celld: when it started, how often systemd restarted it, and why it last stopped. */
export const celldStartScript = () => `systemctl show celld -p ExecMainStartTimestamp -p NRestarts --timestamp=unix
journalctl -u celld --since -15min --no-pager -o cat 2>/dev/null | grep -E 'SELF-FENCE|panicked' | tail -1 | cut -c1-160 || true`;

/**
 * A failed AWS check's note when celld started again within RECENT_START_MS (a crash, or celld fencing itself when its
 * lease was not renewed: 2026-12-10 13:53Z): the 502s and timeouts then say why. "" when it did not.
 */
export function celldRestartNote(out: string, now: number): string {
  const started = Number(/ExecMainStartTimestamp=@(\d+)/.exec(out)?.[1]) * 1000;
  const restarts = /NRestarts=(\d+)/.exec(out)?.[1] ?? "?";
  if (!(now - started < RECENT_START_MS)) return "";
  const why = out.split("\n").find((l) => /SELF-FENCE|panicked/.test(l));
  const at = new Date(started).toISOString().slice(11, 19);
  return `celld on the machine started at ${at}Z, ${Math.round((now - started) / 1000)} s before (systemd restarts: ${restarts})${why ? `: ${why.trim()}` : ""}`;
}

/** celldRestartNote, read on the machine over Systems Manager; "" when the read fails. */
async function celldRestarted(entry: AwsEntry): Promise<string> {
  const aws = awsCli({ profile: entry.profile, region: entry.aws.region });
  const out = await onMachine(aws, entry.aws.machine, celldStartScript(), 30).catch(() => "");
  return celldRestartNote(out, Date.now());
}

/** Checks /api/health internally via AWS Systems Manager and compares its version against the recorded live release. */
export async function checkAwsSsmHealth(entry: AwsEntry): Promise<{ problems: string[]; summary: string }> {
  const aws = awsCli({ profile: entry.profile, region: entry.aws.region });
  const [health, live] = await Promise.all([healthOnAws(aws, entry.aws.machine), liveOnAws(aws, entry.aws.stack).catch(() => null)]);
  const problems: string[] = [];
  if (!health) problems.push("SSM /api/health gave no JSON report");
  else {
    if (!health.ok) problems.push(`SSM /api/health unhealthy (${health.why || "ok: false"})`);
    if (live && health.version != live) problems.push(`SSM /api/health runs ${health.version ?? "none"}, expected ${live}`);
  }
  return {
    problems,
    summary: health?.ok ? `SSM health ok (${health.version ?? "unknown"})` : "SSM health failed",
  };
}

/**
 * Shell probe run on the EC2 instance via SSM to test the private agent listener: when a consumer VPC Interface
 * Endpoint with Private DNS is attached in this VPC (`privateHost` resolves locally), probes end-to-end over real
 * PrivateLink TLS :443 (verifying the regional ACM cert -> internal NLB -> EC2 PRIVATE_AGENT_PORT); otherwise probes
 * the local nginx listener on 127.0.0.1:PRIVATE_AGENT_PORT directly.
 */
export function privateListenerProbeScript(privateHost: string, opts: { configuredRedirect?: string } = {}): string {
  return `python3 - <<'PY'
import json, socket, time, urllib.request, urllib.error

HOST = ${JSON.stringify(privateHost)}
CONFIGURED = ${JSON.stringify(opts.configuredRedirect ?? "")}
LOCAL = "http://127.0.0.1:${PRIVATE_AGENT_PORT}"
try:
    socket.getaddrinfo(HOST, 443)
    BASE = "https://" + HOST
    VIA = "privatelink-tls"
except Exception:
    BASE = LOCAL
    VIA = "loopback"

def req(path, method="GET", headers=None, body=None):
    h = {"Host": HOST} if VIA == "loopback" else {}
    if headers:
        h.update(headers)
    for attempt in range(2):
        r = urllib.request.Request(BASE + path, data=body, headers=h, method=method)
        try:
            with urllib.request.urlopen(r, timeout=5) as resp:
                return resp.status, resp.read(2048).decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            return e.code, e.read(2048).decode("utf-8", "replace")
        except Exception as e:
            if attempt == 0:
                time.sleep(0.5)
                continue
            return 0, str(e)

refused = {}
for p in ["/", "/documents", "/admin", "/api/health", "/_edge/sign-in", "/oauth/authorize", "/tokens/new"]:
    refused[p] = req(p)[0]

mcp_unauth, _ = req("/mcp", method="POST", headers={"Content-Type": "application/json"}, body=b"{}")
mcp_forged, _ = req("/mcp", method="POST", headers={
    "Content-Type": "application/json",
    "x-erga-private": "forged",
    "x-erga-caller": "eyJraW5kIjoicGVyc29uIiwic3ViIjoiZm9yZ2VkIn0",
}, body=b"{}")
res_status, res_body = req("/.well-known/oauth-protected-resource")
srv_status, srv_body = req("/.well-known/oauth-authorization-server")
def reg(uri):
    payload = json.dumps({"client_name": "Erga live probe", "redirect_uris": [uri], "token_endpoint_auth_method": "none"}).encode("utf-8")
    return req("/oauth/register", method="POST", headers={"Content-Type": "application/json"}, body=payload)[0]
out = {
    "via": VIA,
    "refused": refused,
    "mcpUnauth": mcp_unauth,
    "mcpForged": mcp_forged,
    "resourceStatus": res_status,
    "resourceBody": res_body,
    "serverStatus": srv_status,
    "serverBody": srv_body,
    "registerLoopback": reg("http://127.0.0.1:49999/callback"),
    "registerHosted": reg("https://claude.ai/api/mcp/auth_callback"),
}
if CONFIGURED:
    out["registerConfigured"] = reg(CONFIGURED)
print(json.dumps(out))
PY`;
}

export interface PrivateProbeResult {
  via?: string;
  refused: Record<string, number>;
  mcpUnauth: number;
  mcpForged: number;
  resourceStatus: number;
  resourceBody: string;
  serverStatus: number;
  serverBody: string;
  registerLoopback?: number;
  registerHosted?: number;
  registerConfigured?: number;
}

/** Evaluates a PrivateProbeResult against the private agent listener invariants. Pure for unit testing. */
export function evaluatePrivateProbe(
  probe: PrivateProbeResult,
  appHost: string,
  privateHost: string,
  opts: { agentsOff?: boolean; configuredRedirect?: string } = {}
): { problems: string[]; note: string } {
  const problems: string[] = [];
  for (const [path, status] of Object.entries(probe.refused))
    if (status != 404) problems.push(`private listener ${path} answered ${status}, expected 404`);
  if (probe.mcpUnauth != 401 && probe.mcpUnauth != 403)
    problems.push(`private listener unauthenticated POST /mcp answered ${probe.mcpUnauth}, expected 401/403`);
  if (probe.mcpForged != 401 && probe.mcpForged != 403)
    problems.push(`private listener forged-header POST /mcp answered ${probe.mcpForged}, expected 401/403`);

  let metaNote = `metadata ${probe.resourceStatus}/${probe.serverStatus}`;
  if (probe.resourceStatus == 200) {
    try {
      const res = JSON.parse(probe.resourceBody) as { resource?: unknown; authorization_servers?: unknown };
      const wantResource = `https://${privateHost}/mcp`;
      const wantIssuer = `https://${privateHost}`;
      if (res.resource != wantResource) problems.push(`private resource metadata is ${String(res.resource)}, expected ${wantResource}`);
      if (!Array.isArray(res.authorization_servers) || !res.authorization_servers.includes(wantIssuer))
        problems.push(`private resource authorization_servers missing ${wantIssuer}`);
    } catch {
      problems.push("private listener oauth-protected-resource returned invalid JSON");
    }
  }
  if (probe.serverStatus == 200) {
    try {
      const srv = JSON.parse(probe.serverBody) as Record<string, unknown>;
      const wantIssuer = `https://${privateHost}`;
      const wantAuth = `https://${appHost}/oauth/authorize`;
      if (srv.issuer != wantIssuer) problems.push(`private metadata issuer is ${String(srv.issuer)}, expected ${wantIssuer}`);
      if (srv.authorization_endpoint != wantAuth)
        problems.push(`private metadata authorization_endpoint is ${String(srv.authorization_endpoint)}, expected ${wantAuth}`);
      metaNote = `metadata 200 (issuer ${wantIssuer}, authorize ${wantAuth})`;
    } catch {
      problems.push("private listener oauth-authorization-server returned invalid JSON");
    }
  }
  const dcrBits: string[] = [];
  if (opts.agentsOff) {
    if (probe.registerLoopback != 400)
      problems.push(`private listener /oauth/register loopback with agents=off answered ${String(probe.registerLoopback)}, expected 400`);
    if (probe.registerHosted != 400)
      problems.push(`private listener /oauth/register hosted with agents=off answered ${String(probe.registerHosted)}, expected 400`);
    dcrBits.push(`loopback ${String(probe.registerLoopback)}`, `hosted ${String(probe.registerHosted)}`);
  }
  if (opts.configuredRedirect && probe.registerConfigured != null) {
    if (probe.registerConfigured != 201)
      problems.push(`private listener /oauth/register configured redirect answered ${String(probe.registerConfigured)}, expected 201`);
    dcrBits.push(`configured ${probe.registerConfigured}`);
  }
  const dcrNote = dcrBits.length ? `; DCR (${dcrBits.join(", ")})` : "";
  const via = probe.via ? `via ${probe.via}; ` : "";
  return {
    problems,
    note: `${via}${Object.keys(probe.refused).length} non-agent paths 404; /mcp unauth ${probe.mcpUnauth}, forged ${probe.mcpForged}; ${metaNote}${dcrNote}`,
  };
}

/** End-to-end live check of an AWS instance's private agent listener (public unreachability, VPC Endpoint Service, and SSM probe). */
export async function checkAwsPrivateAgent(entry: AwsEntry, net: typeof fetch = fetch): Promise<LiveResult> {
  const priv = entry.aws.privateAgent;
  if (!priv) return { ok: null, note: "no privateAgent configured on this instance" };
  const problems: string[] = [];

  const aws = awsCli({ profile: entry.profile, region: entry.aws.region });
  const agentsOff = entry.vars?.EXTERNAL_AGENTS == "off";
  const configuredRedirect = entry.vars?.OAUTH_REDIRECTS ? parseRedirectList(entry.vars.OAUTH_REDIRECTS, "OAUTH_REDIRECTS")[0] : undefined;
  const svcId = priv.service ? priv.service.split(".").at(-1)! : null;

  // 1-3 in parallel: public unreachability (4 s timeout), VPC Endpoint Service config, and SSM private listener probe.
  const [pub, cfg, out] = await Promise.all([
    net(`https://${priv.host}/mcp`, { method: "POST", signal: AbortSignal.timeout(4000) }).catch(() => null),
    svcId
      ? aws<{
          ServiceConfigurations?: {
            AcceptanceRequired?: boolean;
            PrivateDnsName?: string;
            PrivateDnsNameConfiguration?: { State?: string };
          }[];
        }>("ec2", "describe-vpc-endpoint-service-configurations", "--service-ids", svcId)
          .then((r) => r?.ServiceConfigurations?.[0] ?? null)
          .catch(() => null)
      : Promise.resolve(undefined),
    onMachine(aws, entry.aws.machine, privateListenerProbeScript(priv.host, { configuredRedirect }), 60).then((s) => s.trim()),
  ]);

  if (pub) problems.push(`private host https://${priv.host}/mcp answered ${pub.status} from the public internet`);
  let dnsState = "unknown";
  if (svcId) {
    if (!cfg) problems.push(`VPC Endpoint Service ${svcId} not found`);
    else {
      if (!cfg.AcceptanceRequired) problems.push(`VPC Endpoint Service ${svcId} has AcceptanceRequired=false`);
      if (cfg.PrivateDnsName != priv.host)
        problems.push(`VPC Endpoint Service PrivateDnsName is ${cfg.PrivateDnsName}, expected ${priv.host}`);
      dnsState = cfg.PrivateDnsNameConfiguration?.State ?? "unknown";
    }
  }
  let probe: PrivateProbeResult | null = null;
  try {
    probe = JSON.parse(out.split("\n").at(-1) ?? "") as PrivateProbeResult;
  } catch {
    problems.push(`private listener probe returned invalid JSON: ${out.slice(0, 160)}`);
  }
  let probeNote = "";
  if (probe) {
    const evaluated = evaluatePrivateProbe(probe, entry.aws.app, priv.host, { agentsOff, configuredRedirect });
    problems.push(...evaluated.problems);
    probeNote = evaluated.note;
  }

  if (problems.length) {
    const restarted = await celldRestarted(entry);
    return { ok: false, note: [...problems, ...(restarted ? [restarted] : [])].join("; ") };
  }
  return { ok: true, note: `public unreachable; PrivateLink DNS ${dnsState}; ${probeNote}` };
}

/** The whole audit (`bun erga audit`, deploy/hosts/aws/audit.ts): each fact that differs is a problem. */
export async function checkAwsAudit(entry: AwsEntry, dir: string = ergaDir()): Promise<{ problems: string[]; summary: string }> {
  const mainAws = awsCli({ profile: entry.profile, region: entry.aws.region });
  const edgeAws = awsCli({ profile: entry.profile, region: CERT_REGION });
  const run = await auditInstance(entry, dir, mainAws, edgeAws);
  const failed = run.facts.filter((f) => !f.ok);
  return {
    problems: [...failed.map((f) => `audit ${f.id}: expected ${f.expected}, observed ${f.observed}`), ...run.hints],
    summary: failed.length
      ? `audit FAILED (${failed.length} of ${run.facts.length} facts)`
      : `audit ok (${run.facts.length} facts, ${run.observed.live})`,
  };
}

/** Runs the read-only AWS edge, SSM health, direct-EC2 probes and the whole audit concurrently (zero browser load). */
export async function runAwsGateProbes(origin: string, aws: AwsEntry): Promise<{ problems: string[]; summary: string }> {
  const alb = isAlbAwsEntry(aws);
  const [edge, ssm, direct, audit] = await Promise.all([
    checkAwsEdgeRefusal(origin, fetch, { alb }),
    checkAwsSsmHealth(aws),
    alb ? checkAwsAlbDirectRefusal(aws) : Promise.resolve(null),
    checkAwsAudit(aws),
  ]);
  const problems = [...edge.problems, ...ssm.problems, ...(direct?.problems ?? []), ...audit.problems];
  const restarted = problems.length ? await celldRestarted(aws) : "";
  return {
    problems: [...problems, ...(restarted ? [restarted] : [])],
    summary: `${edge.summary}; ${ssm.summary}${direct ? `; ${direct.summary}` : ""}; ${audit.summary}`,
  };
}
