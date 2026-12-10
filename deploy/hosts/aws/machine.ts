// The instance's machine on AWS: what runs on it, and the commands `bun erga` runs there through Systems Manager (no
// SSH, no open port). The machine has no public address; it reads the programs, the releases and the secrets from its
// own bucket and Parameter Store, and reaches the internet only through the stack's way out (the model APIs, sign-in).
//
//   programs   celld and Chrome, fetched once by this machine, checked by their SHA-256, then kept in the bucket
//   provision  installs them from the bucket and starts their services (each step only when it isn't done)
//   release    one release's celld project, in the bucket as releases/<version>.tgz: the machine loads it (deployRelease)
//   rollback   loads the release before the one that runs (the machine keeps the list of the releases it ran)

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALB_HEADERS } from "../../../gate/alb.ts";
import { GATE_HEADERS, PATTERNS, PRIVATE } from "../../../gate/core.ts";
import { CHROME_DEVTOOLS } from "./deployer/aws";
import { DEPLOYER } from "./deployer/aws-cloud";
import { type Aws, pause } from "./cli";

/** CloudFront takes ACM certificates and functions only in us-east-1. */
export const CERT_REGION = "us-east-1";
/** The port celld answers on, on the machine. Only the ALB reaches it. */
export const CELLD_PORT = 8080;
/** The port the private agent listener answers on, on the machine (8081 is celld's loopback internal API). */
export const PRIVATE_AGENT_PORT = 8082;
/**
 * The share of the machine's memory where celld starts to give cells back (CELLD_MAX_RSS_MB). Trap: on the machine celld
 * reads no cgroup limit, so its own ceiling is 80% of all the memory, as if Chrome, nginx and the agents used none. An
 * adoption holds the old generation's isolates and the new one's together (twice the heaps for about 16 s); at 13:53Z
 * on 2026-12-10 that filled tf.aws's 1.8 GB, the kernel read 1.65 GB of evicted code back from disk in one minute, every
 * thread of celld stood still for 9 s, its lease ran out and it fenced itself.
 */
export const CELLD_MEMORY_PERCENT = 40;
/**
 * How long a cell nobody used stays in celld's memory (CELLD_IDLE_EVICT_S). Trap: celld's default is none, and then "a
 * quiet node holds every cell it ever served until it reaches a watermark" (celld's evict_idle). Every live round makes
 * new documents and people, so tf.aws held 4 cells at its first deploy of 2026-12-10 and 387 at 13:53Z; an adoption
 * starts all of them again in the new generation while the old one still holds them, and at 15:54:49Z 79 such cells
 * crossed the memory ceiling: celld refused every request for 64 s. A cell that comes back loads again (~150 ms).
 */
export const CELLD_IDLE_EVICT_SECONDS = 600;
/** Hard-coded HTTP header_read_timeout in celld v0.6.3 (closes idle keep-alive sockets at 30 s). */
export const CELLD_KEEP_ALIVE_SECONDS = 30;
/** AWS ALB idle timeout in seconds: kept below CELLD_KEEP_ALIVE_SECONDS with a 5 s margin to avoid keep-alive reuse 502s. */
export const ALB_IDLE_TIMEOUT_SECONDS = 25;
/** Maximum characters AWS ALB allows in FixedResponseActionConfig.MessageBody. */
export const ALB_FIXED_BODY_MAX = 1024;
/** Where the instance's secrets live in Parameter Store: /erga/<stack>/<NAME>. */
export const paramPath = (stack: string) => `/erga/${stack}/`;
/**
 * The parameters' folder, as the machine asks for it and as its role allows it. Trap: IAM compares the path as it is
 * given: with a "/" at its end it is another resource, and AWS refuses the machine.
 */
export const paramFolder = (stack: string) => paramPath(stack).slice(0, -1);
/** AWS Secrets Manager secret name holding the OIDC client secret for an ALB front door (in the instance's region). */
export const albIdpSecretName = (stack: string) => `erga-gate/${stack}/idp-secret`;
/** Per-instance AWS metadata directory under `.erga/` (audit bundles and evidence). */
export const awsDir = (dir: string) => join(dir, "aws");

/** celld (Deno, Apache-2.0) for Linux ARM64, at a fixed version. */
export const CELLD = {
  version: "v0.6.3",
  sha256: "6d617cdf9f049e43ca6a4e37c4cce5d8e35395c8e86b371c984d32ba7d803bf5",
  url: (v: string) => `https://github.com/denoland/celld/releases/download/${v}/celld-aarch64-unknown-linux-gnu.gz`,
};
/** Playwright's build of Chrome's headless shell for Linux ARM64 (Chrome for Testing has none), for view_page. */
export const CHROME = {
  revision: "1243",
  sha256: "3a2bc2c354fb66615ee329c2ab13cd1312b40294798bea04c5dc0053caa6b881",
  url: (r: string) => `https://cdn.playwright.dev/dbazure/download/playwright/builds/chromium/${r}/chromium-headless-shell-linux-arm64.zip`,
};

/**
 * celld's listener for its own commands (deploy, d1): on the loopback only, since it asks nobody who they are. Trap:
 * celld does not start with a public CELLD_ADDR unless this is set.
 */
const CELLD_INTERNAL = "127.0.0.1:8081";

const celldKey = `programs/celld-${CELLD.version}.gz`;
const chromeKey = `programs/chrome-${CHROME.revision}.zip`;
const fleet = (bucket: string) => `s3://${bucket}/fleet`;

/** A download, kept in this machine's cache (~/.cache/erga), checked by its SHA-256. The result: its path. */
async function fetched(url: string, sha256: string, log: (l: string) => void): Promise<string> {
  const dir = join(process.env.HOME ?? "/tmp", ".cache", "erga");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, sha256);
  const ok = () => existsSync(path) && createHash("sha256").update(readFileSync(path)).digest("hex") == sha256;
  if (!ok()) {
    log(`download ${url}`);
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    writeFileSync(path, new Uint8Array(await r.arrayBuffer()));
    if (!ok()) throw new Error(`${url} isn't the file we checked (its SHA-256 differs).`);
  }
  return path;
}

/**
 * Puts one file in the bucket, in one request. Trap: `aws s3 cp` sends a large file in parts, and S3 then asks the
 * sender for kms:Decrypt. The KMS key lets the admins encrypt only (deploy/hosts/aws/terraform/storage.tf), so S3 refuses a file in parts.
 */
export const putObject = (aws: Aws, bucket: string, key: string, file: string) =>
  aws("s3api", "put-object", "--bucket", bucket, "--key", key, "--body", file);

/** Puts celld and Chrome in the bucket, unless they are there. */
export async function putPrograms(aws: Aws, bucket: string, log: (l: string) => void) {
  await Promise.all(
    (
      [
        [celldKey, CELLD.url(CELLD.version), CELLD.sha256],
        [chromeKey, CHROME.url(CHROME.revision), CHROME.sha256],
      ] as const
    ).map(async ([key, url, sha]) => {
      const there = await aws("s3api", "head-object", "--bucket", bucket, "--key", key).catch(() => null);
      if (there) return;
      await putObject(aws, bucket, key, await fetched(url, sha, log));
      log(`put ${key} in the bucket`);
    })
  );
}

/**
 * Runs a shell script on the machine (Systems Manager's Run Command), and waits: its output. Throws with its error
 * output. It asks for the end after a quarter of a second, then less often (3 seconds at most): a short command, as a
 * health check, ends in about a second.
 */
export const onMachine = (aws: Aws, machine: string, script: string, timeoutS = 900): Promise<string> =>
  runOnMachine(aws, machine, "AWS-RunShellScript", { commands: [script], executionTimeout: [String(timeoutS)] }, timeoutS);

/** Runs a Systems Manager document on the machine with its parameters, and waits: its output (onMachine). */
export async function runOnMachine(
  aws: Aws,
  machine: string,
  document: string,
  parameters: Record<string, string[]>,
  timeoutS: number
): Promise<string> {
  const { Command } = await aws<{ Command: { CommandId: string } }>(
    "ssm",
    "send-command",
    "--instance-ids",
    machine,
    "--document-name",
    document,
    "--timeout-seconds",
    String(timeoutS),
    "--parameters",
    JSON.stringify(parameters)
  );
  for (let wait = 250; ; wait = Math.min(1500, wait * 2)) {
    const r = await aws<{ Status: string; StandardOutputContent: string; StandardErrorContent: string }>(
      "ssm",
      "get-command-invocation",
      "--command-id",
      Command.CommandId,
      "--instance-id",
      machine
    ).catch((e: Error) => {
      if (/InvocationDoesNotExist/.test(e.message)) return null;
      throw e;
    });
    if (!r || ["Pending", "InProgress", "Delayed"].includes(r.Status)) {
      await pause(wait);
      continue;
    }
    if (r.Status == "Success") return r.StandardOutputContent;
    throw new Error(
      `on the machine (${r.Status}): ${`${r.StandardOutputContent}\n${r.StandardErrorContent}`.trim().split("\n").slice(-6).join("\n")}`
    );
  }
}

/** Waits until Systems Manager reaches the machine (a new machine takes a minute or two). */
export async function untilReachable(aws: Aws, machine: string, log: (l: string) => void) {
  for (let i = 0; ; i++) {
    const r = await aws<{ InstanceInformationList: { PingStatus: string }[] }>(
      "ssm",
      "describe-instance-information",
      "--filters",
      `Key=InstanceIds,Values=${machine}`
    );
    if (r.InstanceInformationList[0]?.PingStatus == "Online") return;
    if (i == 0) log(`wait for the machine ${machine} to answer Systems Manager...`);
    if (i > 90) throw new Error(`The machine ${machine} doesn't answer Systems Manager: does its subnet have a way out?`);
    await pause(5000);
  }
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const patternRe = (p: string) => (p.endsWith("*") ? escRe(p.slice(0, -1)) : `${escRe(p)}$`);
/** Nginx location regex allowing only the gate's agent paths plus /mcp on the private listener. */
export const PRIVATE_AGENT_LOCATIONS = `^(${[...PATTERNS.fixed, ...PATTERNS.forms].map(patternRe).join("|")}|/mcp($|/))`;
/** Path of the dedicated nginx config for the optional EC2 private agent listener. */
export const PRIVATE_AGENT_CONF = "/etc/nginx/erga-private-agent.conf";

/**
 * Nginx config for the optional EC2 private agent listener (PRIVATE_AGENT_PORT -> 127.0.0.1:CELLD_PORT):
 *   - dedicated config file so Amazon Linux's default port-80 nginx config never runs;
 *   - allows only agent paths (every other path gets 404 before reaching celld);
 *   - strips every gate header, sets X-Forwarded-Host and Host to `host`, and injects PRIVATE from tmpfs secret.conf;
 *   - disables response buffering so Streamable HTTP / SSE over /mcp streams cleanly.
 */
export function privateAgentNginxConf(host: string): string {
  const strip = [...GATE_HEADERS.filter((h) => h != PRIVATE), ...ALB_HEADERS].map((h) => `      proxy_set_header ${h} "";`).join("\n");
  return `user nginx;
worker_processes auto;
pid /run/erga-private-agent/nginx.pid;
error_log stderr notice;
events { worker_connections 1024; }
http {
  access_log off;
  server_tokens off;
  merge_slashes on;
  underscores_in_headers off;
  client_max_body_size 10m;
  server {
    listen 0.0.0.0:${PRIVATE_AGENT_PORT};
    location ~ ${PRIVATE_AGENT_LOCATIONS} {
      proxy_pass http://127.0.0.1:${CELLD_PORT};
      proxy_http_version 1.1;
      proxy_buffering off;
      proxy_read_timeout 300s;
      proxy_set_header Connection "";
      proxy_set_header Host ${host};
      proxy_set_header X-Forwarded-Host ${host};
${strip}
      include /run/erga-private-agent/secret.conf;
    }
    location / {
      default_type text/plain;
      return 404 "Not found";
    }
  }
}
`;
}

/** Reads `PRIVATE_AGENT_CONF` as single-line base64 (exact bytes) or prints `MISSING` when absent. */
export const readPrivateAgentNginxScript = () =>
  `set -euo pipefail
if [ ! -f ${PRIVATE_AGENT_CONF} ]; then echo "MISSING"; exit 0; fi
base64 < ${PRIVATE_AGENT_CONF} | tr -d '\\n'
echo ""
`;

/** The machine's setup: celld, Chrome, and (when enabled) the private agent listener from the bucket/repos. Each part only when it isn't done. */
export function provisionScript(o: { bucket: string; region: string; privateAgent?: { host: string; key: string } }): string {
  const chromeDir = `/opt/chrome-${CHROME.revision}`;
  const [host, port] = CHROME_DEVTOOLS.split(":");
  const privateBlock = o.privateAgent
    ? `if ! command -v nginx >/dev/null 2>&1; then
  dnf install -y -q nginx >/dev/null
fi
cat > ${PRIVATE_AGENT_CONF} <<'NGINXEOF'
${privateAgentNginxConf(o.privateAgent.host).trimEnd()}
NGINXEOF
cat > /usr/local/bin/erga-private-agent-secret <<'SECRETEOF'
#!/bin/bash
set -euo pipefail
export AWS_REGION=${o.region}
key=$(aws secretsmanager get-secret-value --secret-id '${o.privateAgent.key}' --query SecretString --output text)
[[ "$key" =~ ^[A-Za-z0-9_-]{32,128}$ ]] || { echo "invalid private agent key" >&2; exit 1; }
install -d -m 700 /run/erga-private-agent
umask 077
printf 'proxy_set_header ${PRIVATE} "%s";\\n' "$key" > /run/erga-private-agent/secret.conf
SECRETEOF
chmod 700 /usr/local/bin/erga-private-agent-secret
cat > /etc/systemd/system/erga-private-agent.service <<EOF
[Unit]
Description=Erga private agent listener (AWS PrivateLink)
After=network-online.target celld.service
[Service]
RuntimeDirectory=erga-private-agent
RuntimeDirectoryMode=0700
ExecStartPre=/usr/local/bin/erga-private-agent-secret
ExecStart=/usr/sbin/nginx -c ${PRIVATE_AGENT_CONF} -g 'daemon off;'
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable erga-private-agent >/dev/null 2>&1
systemctl restart erga-private-agent
priv_listens() { ss -ltn | grep -q ':${PRIVATE_AGENT_PORT} '; }
for i in $(seq 1 30); do priv_listens && break; sleep 1; done
priv_listens || { echo "erga-private-agent doesn't start: $(journalctl -u erga-private-agent -n 20 --no-pager -o cat)" >&2; exit 1; }`
    : `if systemctl list-unit-files erga-private-agent.service >/dev/null 2>&1; then
  systemctl disable --now erga-private-agent >/dev/null 2>&1 || true
fi`;
  return `set -euo pipefail
export AWS_REGION=${o.region}
cloud-init status --wait >/dev/null || true
if ! /usr/local/bin/celld --version 2>/dev/null | grep -q '${CELLD.version.slice(1)}'; then
  aws s3 cp s3://${o.bucket}/${celldKey} /tmp/celld.gz --quiet
  echo "${CELLD.sha256}  /tmp/celld.gz" | sha256sum -c --quiet
  gunzip -c /tmp/celld.gz > /usr/local/bin/celld.new && chmod 755 /usr/local/bin/celld.new && mv /usr/local/bin/celld.new /usr/local/bin/celld
  rm /tmp/celld.gz
fi
useradd --system --home /var/lib/celld --create-home celld 2>/dev/null || true
celld_mb=$(awk '/^MemTotal:/ { print int($2 / 1024 * ${CELLD_MEMORY_PERCENT} / 100) }' /proc/meminfo)
cat > /etc/systemd/system/celld.service <<EOF
[Unit]
Description=celld (Erga)
After=network-online.target
[Service]
User=celld
Environment=AWS_REGION=${o.region} CELLD_BUCKET=${fleet(o.bucket)} CELLD_ADDR=0.0.0.0:${CELLD_PORT} CELLD_TRUST_FORWARDED_HEADERS=1
Environment=CELLD_INTERNAL_ADDR=${CELLD_INTERNAL}
Environment=CELLD_WATCH=/var/lib/celld/state CELLD_ASSET_CACHE_DIR=/var/lib/celld/assets
Environment=CELLD_MAX_RSS_MB=$celld_mb
Environment=CELLD_IDLE_EVICT_S=${CELLD_IDLE_EVICT_SECONDS}
ExecStart=/usr/local/bin/celld
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
EOF
if [ ! -x ${chromeDir}/chrome-linux/headless_shell ]; then
  dnf install -y -q unzip atk at-spi2-atk libX11 libXcomposite libXdamage libXext libXfixes libXrandr mesa-libgbm libxcb \\
    libxkbcommon alsa-lib pango cairo nss nspr cups-libs libdrm dbus-libs google-noto-sans-fonts google-noto-serif-fonts \\
    google-noto-sans-mono-fonts google-noto-emoji-color-fonts >/dev/null
  aws s3 cp s3://${o.bucket}/${chromeKey} /tmp/chrome.zip --quiet
  echo "${CHROME.sha256}  /tmp/chrome.zip" | sha256sum -c --quiet
  rm -rf ${chromeDir}.new && mkdir -p ${chromeDir}.new && unzip -q /tmp/chrome.zip -d ${chromeDir}.new && rm /tmp/chrome.zip && mv ${chromeDir}.new ${chromeDir}
fi
useradd --system --home /var/lib/chrome --create-home chrome 2>/dev/null || true
cat > /etc/systemd/system/chrome.service <<EOF
[Unit]
Description=Headless Chrome for view_page (Erga)
After=network-online.target
[Service]
User=chrome
ExecStart=${chromeDir}/chrome-linux/headless_shell --remote-debugging-address=${host} --remote-debugging-port=${port} --user-data-dir=/var/lib/chrome/profile --site-per-process --no-first-run --disable-gpu about:blank
MemoryMax=900M
OOMScoreAdjust=500
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable celld chrome >/dev/null 2>&1
systemctl restart celld chrome
listens() { ss -ltn | grep -q ':${CELLD_PORT} '; }
for i in $(seq 1 30); do listens && break; sleep 1; done
listens || { echo "celld doesn't start: $(journalctl -u celld -n 20 --no-pager -o cat | grep -m1 Error)" >&2; exit 1; }
for i in $(seq 1 30); do curl -fsS http://${CHROME_DEVTOOLS}/json/version >/dev/null 2>&1 && break; sleep 1; done
${privateBlock}
echo "celld $(/usr/local/bin/celld --version | head -1); $(curl -fsS http://${CHROME_DEVTOOLS}/json/version | grep -o '"Browser": "[^"]*"')"
`;
}

/** The machine's own request to its server's health check, on the loopback. */
const healthCurl = () => `curl -sS -m 10 localhost:${CELLD_PORT}/api/health 2>/dev/null`;

/**
 * Loads a release that is in the bucket: the database's migrations first (they only add: the release that runs now
 * still works on the new schema), then the Worker (`celld deploy` plus a best-effort `POST /reload` nudge on celld's
 * loopback internal listener so adoption happens immediately instead of waiting up to 30 s for celld's pointer poll),
 * then it waits until the new version answers. Trap: celld's node
 * takes its lease (nodes/ in the fleet's folder) only when it has a deployment, and celld d1 needs that node: the
 * first release goes the other way, the Worker and then the migrations. The secrets go into
 * the settings on the machine only, never into the bucket's release. The machine adds the version to its list of
 * releases (rollback reads it). Trap: the machine reads the release from the bucket on every deploy:
 * a deploy again of the same version carries other settings (the entry's vars, in its wrangler.json). (The copy that
 * it keeps of a healthy load is only for the way back: backScript.) The script waits, for
 * three minutes at most, until the release answers its own health check, healthy, on the loopback (GET /api/health: its
 * version, the database, a document): a release that does not is an error, and the caller goes back (backScript).
 * Trap: the answer must be this load's own. The Worker that ran before answers too until celld has the new one, and
 * after a load that celld refused; with the same release it says the same version. So the machine gives each load a
 * name of its own (ERGA_UPLOAD, in the settings on the machine: the server says it in its health report, as
 * `upload`), and takes only a healthy answer that has it.
 * The release makes the default homepage itself, in its scheduled run (its Cron Trigger, in the project's
 * wrangler.json: server/health.ts). `first`: SQL to run after it answers (setup's first admin). `version`: the
 * release's name, or the shell's own word for it ("$SSM_version", in the deployer's document): the script reads it
 * only as its variable `version`.
 */
export function deployScript(o: {
  bucket: string;
  region: string;
  stack: string;
  version: string;
  first?: string;
  privateAgentKey?: string;
}): string {
  return loadScript(o, `export version="${o.version}"`, `aws s3 cp "s3://${o.bucket}/releases/$version.tgz" "$packed" --quiet`);
}

/** The packed release of the machine's last healthy load, as the bucket had it then: what backScript loads again. */
export const KEPT_RELEASE = "/var/lib/erga/healthy.tgz";
/** The plain wrangler.json of the machine's last healthy load (no secrets): avoids re-gunzipping healthy.tgz on every SQL command. */
export const KEPT_WRANGLER = "/var/lib/erga/wrangler.json";

/**
 * The way back after a load that did not get healthy: the machine loads again the release of its last healthy load,
 * with that load's settings, as deployScript loads one. Each healthy load keeps its packed release on the machine
 * (KEPT_RELEASE: it has the plain settings and no secret). Trap: the bucket can't give it. A deploy of the same release with
 * other settings puts its object in the place of the one before (releases/<version>.tgz). The release's name is the
 * last of the machine's own list, never a caller's word. A machine whose last healthy load was before it kept one
 * takes the bucket's object of that name.
 */
export function backScript(o: { bucket: string; region: string; stack: string; privateAgentKey?: string }): string {
  return loadScript(
    o,
    `version=$(tail -1 /var/lib/erga/deployed 2>/dev/null || true)
[ -n "$version" ] || { echo "the machine ran no release yet: it has none to go back to" >&2; exit 1; }
export version`,
    `if [ -f ${KEPT_RELEASE} ]; then cp ${KEPT_RELEASE} "$packed"; else aws s3 cp "s3://${o.bucket}/releases/$version.tgz" "$packed" --quiet; fi`
  );
}

/** Escapes a string for safe interpolation inside bash double quotes (`"..."`). */
const bashDoubleQuote = (s: string) => s.replace(/[\\"$`]/g, "\\$&");

/**
 * One load on the machine. `pickVersion`: exports the release's name as `version` (and exits early if none).
 * `fetchRelease`: puts the packed project at "$packed" (runs in parallel with SSM/S3 reads).
 */
function loadScript(
  o: { bucket: string; region: string; stack: string; first?: string; privateAgentKey?: string },
  pickVersion: string,
  fetchRelease: string
): string {
  return `set -euo pipefail
export AWS_REGION=${o.region}
upload=$(od -An -tx1 -N16 /dev/urandom | tr -d ' \\t\\n')
export upload
live=$(mktemp -d)
trap 'rm -rf "$live"' EXIT
packed="$live/release.tgz"
mkdir "$live/project"
cd "$live/project"
${pickVersion}
(${fetchRelease}) & p_rel=$!
aws ssm get-parameters-by-path --path ${paramFolder(o.stack)} --with-decryption --output json > "$live/params.json" & p_ssm=$!
(aws s3 ls ${fleet(o.bucket)}/nodes/ 2>/dev/null > "$live/nodes.txt" || true) & p_nodes=$!
${
  o.privateAgentKey
    ? `aws secretsmanager get-secret-value --secret-id '${o.privateAgentKey}' --query SecretString --output text > "$live/private-key" & p_priv=$!`
    : ""
}
wait "$p_rel"
wait "$p_ssm"
wait "$p_nodes"
${
  // (Each on a line of its own: `set -e` does not stop at a command that fails before an `&&`.)
  o.privateAgentKey
    ? `wait "$p_priv"
PRIVATE_AGENT_KEY=$(cat "$live/private-key")
test -n "$PRIVATE_AGENT_KEY"
export PRIVATE_AGENT_KEY`
    : "unset PRIVATE_AGENT_KEY"
}
tar -xzf "$packed"
cp wrangler.json "$live/plain-wrangler.json"
python3 -c 'import json, os, sys
c = json.load(open("wrangler.json"))
c["vars"].update({p["Name"].rsplit("/", 1)[1]: p["Value"] for p in json.load(sys.stdin)["Parameters"]})
if "PRIVATE_AGENT_KEY" in os.environ: c["vars"]["PRIVATE_AGENT_KEY"] = os.environ["PRIVATE_AGENT_KEY"]
c["vars"]["ERGA_UPLOAD"] = os.environ["upload"]
json.dump(c, open("wrangler.json", "w"))' < "$live/params.json"
quiet() { grep -v 'jemalloc\\|allocator' || true; }
migrate() { celld d1 migrations apply erga . --bucket ${fleet(o.bucket)} 2>&1 | quiet | tail -3; }
load() { celld deploy . --bucket ${fleet(o.bucket)} 2>&1 | quiet | tail -2; curl -fsS -m 15 -X POST http://${CELLD_INTERNAL}/reload >/dev/null 2>&1 || true; }
if [ -s "$live/nodes.txt" ]; then
  migrate
  load
else
  load
  for i in $(seq 1 60); do aws s3 ls ${fleet(o.bucket)}/nodes/ 2>/dev/null | grep -q . && break; sleep 2; done
  migrate
fi
health() { ${healthCurl()}; }
healthy() { health | python3 -c 'import json, os, sys
h = json.load(sys.stdin)
sys.exit(0 if h.get("ok") is True and h.get("version") == os.environ["version"] and h.get("upload") == os.environ["upload"] else 1)' 2>/dev/null; }
ok=0
for i in $(seq 1 360); do if healthy; then ok=1; break; fi; sleep 0.5; done
[ "$ok" = 1 ] || { echo "release $version is not healthy: its load $upload gives no healthy answer. The last answer: $(health | head -c 400)" >&2; exit 1; }
${o.first ? `celld d1 execute erga . --bucket ${fleet(o.bucket)} --command "${bashDoubleQuote(o.first)}" 2>&1 | quiet | tail -1` : ""}
mkdir -p /var/lib/erga
(umask 077; cp "$packed" ${KEPT_RELEASE}.new && cp "$live/plain-wrangler.json" ${KEPT_WRANGLER}.new)
mv ${KEPT_RELEASE}.new ${KEPT_RELEASE}
mv ${KEPT_WRANGLER}.new ${KEPT_WRANGLER}
touch /var/lib/erga/deployed && sed -i "/^$version\\$/d" /var/lib/erga/deployed
echo "$version" >> /var/lib/erga/deployed
echo "runs $version"
`;
}

/**
 * The server's own health report, as it answers the machine on the loopback (GET /api/health), in 10 seconds: one line
 * of JSON, or nothing.
 */
export const healthScript = () => `${healthCurl()} || true`;

/** One release's deploy facts (ERGA_DEPLOY in its settings, as the bucket has them), as one line of JSON. */
export const factsScript = (o: { bucket: string; region: string; version: string }) =>
  `set -euo pipefail
export AWS_REGION=${o.region}
if [ "$(tail -1 /var/lib/erga/deployed 2>/dev/null || true)" = "${o.version}" ] && [ -f ${KEPT_WRANGLER} ]; then
  cat ${KEPT_WRANGLER}
elif [ -f ${KEPT_RELEASE} ] && [ "$(tail -1 /var/lib/erga/deployed 2>/dev/null || true)" = "${o.version}" ]; then
  tar -xzO -f ${KEPT_RELEASE} ./wrangler.json
else
  aws s3 cp s3://${o.bucket}/releases/${o.version}.tgz - --quiet | tar -xzO ./wrangler.json
fi | python3 -c 'import json, sys
print(json.load(sys.stdin)["vars"]["ERGA_DEPLOY"])'
`;

/**
 * One SQL statement on the instance's database (celld d1 execute, in the release that runs, as deployScript's `first`
 * does): its output, as celld prints it.
 */
export const sqlScript = (o: { bucket: string; region: string; sql: string }) =>
  `set -euo pipefail
export AWS_REGION=${o.region}
version=$(tail -1 /var/lib/erga/deployed)
dir=$(mktemp -d) && trap 'rm -rf "$dir"' EXIT && cd "$dir"
if [ -f ${KEPT_WRANGLER} ]; then cp ${KEPT_WRANGLER} ./wrangler.json; elif [ -f ${KEPT_RELEASE} ]; then tar -xzf ${KEPT_RELEASE} ./wrangler.json; else aws s3 cp s3://${o.bucket}/releases/$version.tgz - --quiet | tar -xz ./wrangler.json; fi
celld d1 execute erga . --bucket ${fleet(o.bucket)} --command "${bashDoubleQuote(o.sql)}" 2>&1
`;

/**
 * One statement of the instance's record of its deploys (deploy/deployer/instance.ts) on its database: celld's rows,
 * one JSON object for each (its table has lines around each row, as wide as the row: Systems Manager gives back
 * 24,000 characters of the output at most). A machine that runs no release yet has no database: it says so in SQLite's words for a table
 * that is not there. Trap: `sql` goes into the script as it is: its caller (deploy.ts, awsSql) gives only a statement
 * of plain characters, with each value as hex.
 */
export const recordScript = (o: { bucket: string; region: string; sql: string }) =>
  `set -euo pipefail
export AWS_REGION=${o.region}
version=$(tail -1 /var/lib/erga/deployed 2>/dev/null || true)
if [ -z "$version" ]; then echo "no such table: the machine runs no release yet"; exit 1; fi
dir=$(mktemp -d) && trap 'rm -rf "$dir"' EXIT && cd "$dir"
if [ -f ${KEPT_WRANGLER} ]; then cp ${KEPT_WRANGLER} ./wrangler.json; elif [ -f ${KEPT_RELEASE} ]; then tar -xzf ${KEPT_RELEASE} ./wrangler.json; else aws s3 cp s3://${o.bucket}/releases/$version.tgz - --quiet | tar -xz ./wrangler.json; fi
celld d1 execute erga . --bucket ${fleet(o.bucket)} --json --command "${o.sql}"
`;

/** The releases the machine ran, oldest first (the last one runs now). */
export const deployedScript = () => "cat /var/lib/erga/deployed 2>/dev/null || true";

/**
 * The script of the instance's own document (Systems Manager), which the deployer in the cloud sends to the machine
 * (deploy/hosts/aws/deployer/aws-cloud.ts): the only thing that its role may run there. It is fixed when setup installs it: the
 * bucket, the stack and the gate's secret are in it. A command gives three parameters, which the document checks and
 * which the agent gives the script as environment variables (SSM_action, SSM_version, SSM_sql: never as text of the
 * script), and the script checks the release's name again:
 *
 *   load      loads the release `version` from the bucket (deployScript, with no first SQL)
 *   back      loads again the release of the machine's last healthy load, with that load's settings (backScript):
 *             the way back after a load that did not get healthy. It takes no parameter
 *   deployed  the releases that the machine ran (deployedScript)
 *   sql       one statement of the instance's record of its deploys (recordScript), checked here again: it reads no
 *             table but the three of the deploys, and writes only the jobs and the looks (deploy/hosts/aws/deployer/aws-cloud.ts,
 *             DEPLOYER). The document's own pattern checks only the statement's shape
 *
 * Trap: an agent older than 3.3.2746.0 gives no such variable: the script stops at its second line, and runs nothing.
 */
export function documentScript(o: { bucket: string; region: string; stack: string; privateAgentKey?: string }): string {
  const body = (script: string) => script.trim().replace(/^set -euo pipefail\n/, "");
  return `set -euo pipefail
: "\${SSM_action:?The Systems Manager agent of the machine gave the script no parameter. It must be 3.3.2746.0 or newer.}"
if [ "$SSM_action" = load ]; then
[[ "\${SSM_version:-}" =~ ^[0-9a-f]{12}$ ]] || { echo "not a release's name" >&2; exit 2; }
${body(deployScript({ ...o, version: "$SSM_version" }))}
elif [ "$SSM_action" = back ]; then
${body(backScript(o))}
elif [ "$SSM_action" = deployed ]; then
${deployedScript()}
elif [ "$SSM_action" = sql ]; then
SQL="\${SSM_sql:-}" python3 -c 'import os, re, sys
s = os.environ["SQL"]
ok = re.fullmatch(r"${DEPLOYER.shape}", s) and not re.search(r"${DEPLOYER.other}", re.sub(r"${DEPLOYER.read}", " ", s), re.I)
sys.exit(0 if ok else 2)' || { echo "not a statement of the record of the deploys" >&2; exit 2; }
${body(recordScript({ bucket: o.bucket, region: o.region, sql: "$SSM_sql" }))}
else
echo "not an action of this document" >&2; exit 2
fi
`;
}

/** Puts a release's packed celld project (deploy/hosts/aws/deployer/celld.ts) in the bucket: its size, in bytes. */
export async function putRelease(aws: Aws, bucket: string, tgz: Uint8Array, version: string): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), `erga-celld-${version}-`));
  try {
    const file = join(dir, "release.tgz");
    writeFileSync(file, tgz);
    await putObject(aws, bucket, `releases/${version}.tgz`, file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return tgz.length;
}
