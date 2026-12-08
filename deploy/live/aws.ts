// AWS-specific live checks for `bun erga live <host>` (checks.ts):
//   - edge refusal of unauthenticated requests (including forged gate headers and /api/health outside);
//   - /api/health verified internally via AWS Systems Manager (healthOnAws + liveOnAws);
//   - private agent listener verification: private host unreachable from the public internet, VPC Endpoint Service
//     configured with AcceptanceRequired + PrivateDnsName, and the EC2 private listener (PRIVATE_AGENT_PORT) refusing
//     every non-agent path with 404, stripping forged headers, and serving agent OAuth/MCP paths only.

import { parseRedirectList } from "../../shared/oauth-redirects.ts";
import type { AwsEntry } from "../cli/config.ts";
import { awsCli } from "../hosts/aws/cli.ts";
import { healthOnAws, liveOnAws } from "../hosts/aws/deploy.ts";
import { onMachine } from "../hosts/aws/machine.ts";
import { PRIVATE_AGENT_PORT } from "../hosts/aws/template.ts";

export type LiveResult = { ok: boolean | null; note: string };

const FORGED_HEADERS = {
  "x-erga-caller": Buffer.from(JSON.stringify({ kind: "person", p: "sso", sub: "forged" })).toString("base64url"),
  "x-erga-front": "forged-front-key",
  "x-erga-private": "forged-private-key",
  "x-erga-identity": Buffer.from(JSON.stringify({ p: "sso", sub: "forged" })).toString("base64url"),
};

/**
 * Verifies CloudFront edge refusal of unauthenticated requests on an AWS SSO instance:
 *   - document navigation redirects (302) to sign-in;
 *   - GET and HEAD /api/health are refused outside (401/403, never 200);
 *   - API, /mcp, /llms.txt, and forged gate headers are refused (401/403).
 */
export async function checkAwsEdgeRefusal(origin: string, net: typeof fetch = fetch): Promise<{ problems: string[]; summary: string }> {
  const problems: string[] = [];
  const ask = (path: string, init: RequestInit = {}) => net(`${origin}${path}`, { redirect: "manual", ...init });

  const doc = await ask("/documents", { headers: { Accept: "text/html", "Sec-Fetch-Dest": "document" } });
  if (doc.status != 302) problems.push(`GET /documents without cookie answered ${doc.status}, expected 302`);

  const healthGet = await ask("/api/health", { headers: { "Sec-Fetch-Dest": "empty" } });
  const healthHead = await ask("/api/health", { method: "HEAD", headers: { "Sec-Fetch-Dest": "empty" } });
  if (healthGet.status != 401 && healthGet.status != 403)
    problems.push(`GET /api/health outside answered ${healthGet.status}, expected 401/403`);
  if (healthHead.status != 401 && healthHead.status != 403)
    problems.push(`HEAD /api/health outside answered ${healthHead.status}, expected 401/403`);

  const whoami = await ask("/api/tools/whoami", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Sec-Fetch-Dest": "empty" },
    body: "{}",
  });
  if (whoami.status != 401) problems.push(`POST /api/tools/whoami unauthenticated answered ${whoami.status}, expected 401`);

  const mcp = await ask("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Sec-Fetch-Dest": "empty" },
    body: "{}",
  });
  if (mcp.status != 401) problems.push(`POST /mcp unauthenticated answered ${mcp.status}, expected 401`);

  const llms = await ask("/llms.txt", { headers: { "Sec-Fetch-Dest": "empty" } });
  if (llms.status != 401) problems.push(`GET /llms.txt unauthenticated answered ${llms.status}, expected 401`);

  const forged = await ask("/api/health", { headers: { ...FORGED_HEADERS, "Sec-Fetch-Dest": "empty" } });
  if (forged.status != 401 && forged.status != 403)
    problems.push(`GET /api/health with forged gate headers answered ${forged.status}, expected 401/403`);

  return {
    problems,
    summary: `doc ${doc.status}, /api/health GET ${healthGet.status} / HEAD ${healthHead.status}, /mcp ${mcp.status}, /llms.txt ${llms.status}, forged ${forged.status}`,
  };
}

/** Checks /api/health internally via AWS Systems Manager and compares its version against the recorded live release. */
export async function checkAwsSsmHealth(entry: AwsEntry): Promise<{ problems: string[]; summary: string }> {
  const aws = awsCli({ profile: entry.profile, region: entry.aws.region });
  const [health, live] = await Promise.all([
    healthOnAws(aws, entry.aws.machine, entry.aws.gate ? { key: entry.aws.gate, region: entry.aws.region } : undefined),
    liveOnAws(aws, entry.aws.stack).catch(() => null),
  ]);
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
    "x-erga-front": "forged",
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

  // 1. Public internet must not reach the private agent host.
  const pub = await net(`https://${priv.host}/mcp`, { method: "POST", signal: AbortSignal.timeout(4000) }).catch(() => null);
  if (pub) problems.push(`private host https://${priv.host}/mcp answered ${pub.status} from the public internet`);

  // 2. VPC Endpoint Service configuration (AcceptanceRequired + PrivateDnsName).
  const aws = awsCli({ profile: entry.profile, region: entry.aws.region });
  let dnsState = "unknown";
  if (priv.service) {
    const svcId = priv.service.split(".").at(-1)!;
    const cfg = (
      await aws<{
        ServiceConfigurations?: {
          AcceptanceRequired?: boolean;
          PrivateDnsName?: string;
          PrivateDnsNameConfiguration?: { State?: string };
        }[];
      }>("ec2", "describe-vpc-endpoint-service-configurations", "--service-ids", svcId).catch(() => null)
    )?.ServiceConfigurations?.[0];
    if (!cfg) problems.push(`VPC Endpoint Service ${svcId} not found`);
    else {
      if (!cfg.AcceptanceRequired) problems.push(`VPC Endpoint Service ${svcId} has AcceptanceRequired=false`);
      if (cfg.PrivateDnsName != priv.host)
        problems.push(`VPC Endpoint Service PrivateDnsName is ${cfg.PrivateDnsName}, expected ${priv.host}`);
      dnsState = cfg.PrivateDnsNameConfiguration?.State ?? "unknown";
    }
  }

  // 3. Probe the EC2 private listener over SSM.
  const agentsOff = entry.vars?.EXTERNAL_AGENTS == "off";
  const configuredRedirect = entry.vars?.OAUTH_REDIRECTS ? parseRedirectList(entry.vars.OAUTH_REDIRECTS, "OAUTH_REDIRECTS")[0] : undefined;
  const out = (await onMachine(aws, entry.aws.machine, privateListenerProbeScript(priv.host, { configuredRedirect }), 60)).trim();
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

  return problems.length
    ? { ok: false, note: problems.join("; ") }
    : { ok: true, note: `public unreachable; PrivateLink DNS ${dnsState}; ${probeNote}` };
}
