// Oracle: `bun erga audit` is a complete answer for an AWS instance (`deploy/hosts/aws/audit.ts` auditInstance,
// `deploy/hosts/aws/posture.ts`). For every deploy shape the audit records the full set of security facts (the code
// that runs, the edge, the settings, the network, the front door) and passes on a deployment that is exactly what the
// code and the entry say; any one change to a deployed unit, a setting, a network rule or a front door answer, or a
// read that fails, makes it fail and name that fact.
//
// The world is real AWS answers from the stack's own template (aws-audit-world.ts), a machine that loaded GitHub's
// build of the commit with the entry's settings (deployer/aws.ts awsVars, celld.ts celldProject), and a front door
// that answers as the load balancer's rules (or the open server) do.
//
// Below the standard: 55% of the faults planted in deploy/hosts/aws/audit.ts are caught (327 of 588).

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Arbitrary, Effect, Schema } from "effect";
import type { AwsEntry } from "../../../deploy/cli/config.ts";
import type { Release } from "../../../deploy/deployer/release-format.ts";
import { type AuditOutside, auditDir, auditInstance, writeAuditBundle } from "../../../deploy/hosts/aws/audit.ts";
import type { Aws } from "../../../deploy/hosts/aws/cli.ts";
import { awsVars } from "../../../deploy/hosts/aws/deployer/aws.ts";
import { celldProject } from "../../../deploy/hosts/aws/deployer/celld.ts";
import { privateAgentNginxConf } from "../../../deploy/hosts/aws/machine.ts";
import { UNREAD } from "../../../deploy/audit.ts";
import type { FrontAnswer, FrontProbe } from "../../../deploy/live/front.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { EDITS, type Edit, H, type Shows, writtenOtherwise } from "./aws-audit-changes.ts";
import { type AuditFront, getShape, makeLiveInfraFromShape, OIDC } from "./aws-audit-world.ts";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

const VERSION = "0123456789ab";
const OTHER = "fedcba987654";
const ALB_ARN = "arn:aws:elasticloadbalancing:us-west-2:1:loadbalancer/app/erga/abc";
const EVIL_ARN = `${ALB_ARN.slice(0, -3)}evl`;
const MACHINE = "i-0123456789abcdef0";
const PARAMS = "SECRETS_KEY, SESSION_SECRET (+ other secrets), each SecureString";
const ALB_IDLE = "< 30s (below celld keep-alive)";
const HTTPS = "redirect https://erga.example.com";
const LARGE = "7".repeat(64);

const DOCUMENT_MISSING =
  "The audit's Systems Manager document erga-alb-priv-audit is not in the account: apply the Terraform module (audit.tf).";
const CONF_DENIED = "cat: /etc/nginx/erga-private-agent.conf: Permission denied";

/** One change to the deployment, and what the audit must then show (aws-audit-changes.ts, Shows). */
const CHANGES = {
  none: () => null,
  "code-no-live-record": () => ["code.live-record", "a 12-digit commit", UNREAD],
  "code-live-not-commit": () => ["code.live-record", "a 12-digit commit", "latest"],
  "code-asset-byte": () => ["code.files", H, H],
  "code-server-module": () => ["code.server-module", H, H],
  "code-config-flag": () => ["code.server-config", H, H],
  "code-large-byte": () => ["code.files", H, H],
  "settings-deploy-reordered": () => null,
  "code-health-stale": () => ["code.health-version", VERSION, OTHER],
  "code-loaded-other": () => ["code.machine-loaded", VERSION, OTHER],
  "code-no-github-build": () => ["code.github-build", `GitHub's build of ${VERSION}`, UNREAD],
  "code-machine-unread": () => ["code.machine-loaded", VERSION, UNREAD],
  "code-no-kept-release": () => ["code.server-config", UNREAD, UNREAD],
  "edge-gate-other": () => ["edge.installed-build", H, H],
  "edge-gate-unread": () => ["edge.installed-build", H, UNREAD],
  "edge-cf-byte": () => ["edge.GatePages", H, H],
  "edge-sw-byte": () => ["edge.GatePagesSw", H, H],
  "edge-nginx-changed": (f: AuditFront) => (f == "alb-priv" ? ["edge.PrivateAgentNginx", H, H] : null),
  "edge-nginx-gone": (f: AuditFront) => (f == "alb-priv" ? ["edge.PrivateAgentNginx", H, UNREAD] : null),
  // The audit's reads on the machine go through its own document: with none, the audit says what to apply.
  "edge-nginx-unread": (f: AuditFront) => (f == "alb-priv" ? { stops: `on the machine (Failed): ${CONF_DENIED}` } : null),
  "edge-no-audit-document": (f: AuditFront) => (f == "alb-priv" ? { stops: DOCUMENT_MISSING } : ["code.machine-loaded", VERSION, UNREAD]),
  "settings-agents-oauth": () => ["settings.agents-off", "off", "oauth"],
  "settings-agents-unset": () => ["settings.agents-off", "off", "(unset)"],
  "settings-dev-login": () => ["settings.no-dev-login", "(unset)", "1"],
  "settings-sso-signer": () => ["settings.sso-signer", ALB_ARN, EVIL_ARN],
  "settings-sso-unset": () => ["settings.sso-signer", ALB_ARN, "(unset)"],
  "settings-param-override": () => [
    "settings.parameter-store",
    PARAMS,
    "EXTERNAL_AGENTS:SecureString, SECRETS_KEY:SecureString, SESSION_SECRET:SecureString",
  ],
  "settings-param-plain": () => ["settings.parameter-store", PARAMS, "SECRETS_KEY:SecureString, SESSION_SECRET:String"],
  "settings-param-missing": () => ["settings.parameter-store", PARAMS, "SESSION_SECRET:SecureString, SSO_CLIENT_SECRET:SecureString"],
  "settings-params-unread": () => ["settings.parameter-store", PARAMS, UNREAD],
  "settings-secret-in-vars": () => ["settings.GITHUB_CLIENT_SECRET", "(unset)", "(set)"],
  "settings-entry-drift": () => ["settings.SERVER_DEFAULTS", '{"public_sharing":false}', '{"public_sharing":true}'],
  "settings-private-host": (f: AuditFront) =>
    f == "alb-priv" ? ["settings.private-host", "mcp.erga.example.com", "mcp.attacker.example.com"] : null,
  "settings-redirects-no-host": (f: AuditFront) =>
    f == "alb" ? ["settings.no-oauth-redirects", "(unset)", '["https://agent.example.com/callback"]'] : null,
  "network-fw-open": () => ["network.Firewall", H, H],
  "network-alb-allow": () => ["network.AlbListeners", H, H],
  "network-public-ip": () => ["network.machine-public-address", "(none)", "203.0.113.7"],
  "network-machine-unread": () => ["network.machine-public-address", "(none)", UNREAD],
  "network-dns-unread": (f: AuditFront) => (f == "alb-priv" ? ["network.private-host-public-dns", "no public address", UNREAD] : null),
  "network-alb-unread": () => ["settings.sso-signer", UNREAD, ALB_ARN],
  "network-alb-idle-unread": () => ["network.alb-idle-timeout", ALB_IDLE, UNREAD],
  "network-alb-idle-missing": () => ["network.alb-idle-timeout", ALB_IDLE, UNREAD],
  "network-alb-idle-bad": () => ["network.alb-idle-timeout", ALB_IDLE, UNREAD],
  "network-alb-idle-zero": () => ["network.alb-idle-timeout", ALB_IDLE, "0s"],
  "network-alb-idle-30": () => ["network.alb-idle-timeout", ALB_IDLE, "30s"],
  "network-alb-idle-high": () => ["network.alb-idle-timeout", ALB_IDLE, "3600s"],
  "network-alb-idle-1": () => null,
  "network-alb-idle-29": () => null,
  "network-private-dns": (f: AuditFront) =>
    f == "alb-priv" ? ["network.private-host-public-dns", "no public address", "198.51.100.9, 203.0.113.4"] : null,
  "front-mcp-open": () => ["front.mcp", "401", "200"],
  "front-no-https": () => ["front.http-to-https", HTTPS, "200"],
  "front-forged-host": () => ["front.forged-host", "400", `redirect ${OIDC.authorize}`],
  "front-unreachable": () => ["front.http-to-https", HTTPS, UNREAD],
  ...(Object.fromEntries(Object.entries(EDITS).map(([name, e]) => [name, e.shows])) as Record<keyof typeof EDITS, Edit["shows"]>),
} satisfies Record<string, (f: AuditFront) => Shows>;
type Change = keyof typeof CHANGES;
/** A manifest that cannot be read names no unit: the audit records that, and no fact of a unit. */
const NO_UNITS: Change[] = ["bundle-no-manifest", "bundle-manifest-broken"];

const Plan = Schema.Struct({
  front: Schema.Literals(["alb", "alb-priv"]),
  change: Schema.Literals(Object.keys(CHANGES) as [Change, ...Change[]]),
});
type Plan = typeof Plan.Type;

const onMachine = (id: string) =>
  (id.startsWith("code.") && !["code.live-record", "code.github-build"].includes(id)) ||
  (id.startsWith("settings.") && id != "settings.parameter-store");

/**
 * For a failed read: the facts that rest on it. Each must fail and say that something could not be read; "differs":
 * it must fail, and it shows another value.
 */
const RESTS_ON: Partial<Record<Change, (id: string) => boolean | "differs">> = {
  "code-machine-unread": onMachine,
  "edge-no-audit-document": onMachine,
  "code-no-kept-release": (id) => (id == "code.files" ? "differs" : onMachine(id) && !["code.machine-loaded", "code.health-version"].includes(id)),
  "code-no-github-build": (id) =>
    ["code.files", "code.server-module", "code.server-config", "edge.installed-build", "settings.ERGA_SITE_RECHECK_MS"].includes(id),
  "code-no-live-record": (id) => ["code.machine-loaded", "code.health-version", "code.github-build", "settings.ERGA_VERSION"].includes(id),
  // (The firewall's rule names the load balancer's group, which the audit then cannot tell from any other.)
  "network-alb-unread": (id) =>
    id == "network.Firewall" ? "differs" : id == "settings.sso-signer" || id == "network.alb-idle-timeout" || id == "network.AlbListeners",
  "network-machine-unread": (id) => id == "network.machine-public-address" || id == "network.Firewall",
  "front-unreachable": (id) => id.startsWith("front."),
  "bundle-no-manifest": (id) => id == "edge.units",
  "bundle-manifest-broken": (id) => id == "edge.units",
  "bundle-unit-hash": (id) => id == "edge.GatePages" && "differs",
  "bundle-conf-path": (id) => id == "edge.PrivateAgentNginx",
};

/** The facts of the audit bundle's units, one for each. */
const unitFacts = (front: AuditFront) => [
  "edge.GatePages",
  "edge.GatePagesSw",
  "network.Firewall",
  "network.AlbListeners",
  ...(front == "alb-priv" ? ["edge.PrivateAgentNginx"] : []),
];

/** The facts every audit of a shape records, whatever the deployment shows; its settings come each with one more. */
function required(front: AuditFront): string[] {
  const all = [
    "code.live-record",
    "code.machine-loaded",
    "code.health-version",
    "code.github-build",
    "code.files",
    "code.server-module",
    "code.server-config",
    "edge.setup-bundle",
    "edge.installed-build",
    "network.machine-public-address",
    "settings.EXTERNAL_AGENTS",
    "settings.parameter-store",
    "settings.no-dev-login",
    "front.http-to-https",
    "front.mcp",
    "front.oauth-metadata",
  ];
  const alb = [
    ...all,
    ...unitFacts(front),
    "network.alb-idle-timeout",
    "settings.SSO",
    "settings.agents-off",
    "settings.sso-signer",
    "settings.private-host",
    "front.mcp-get",
    "front.agent-bridge",
    "front.tokens-new",
    "front.oauth-token",
    "front.oauth-authorize",
    "front.page",
    "front.forged-host",
    "front.signed-out",
    "front.forged-cookie",
  ];
  return front == "alb"
    ? [...alb, "settings.no-oauth-redirects", "settings.no-oauth-trusted-redirects"]
    : [...alb, "network.private-host-public-dns", "settings.PRIVATE_AGENT_HOST"];
}

interface Outcome {
  ok: boolean;
  /** The error the audit stops with, when it gives no facts. */
  stops: string | null;
  /** Each fact's group is its id's first word, a fact the audit could not read never passes, and ok is all facts'. */
  consistent: boolean;
  /** Facts that passed, or failed without a word of it, though the read they rest on failed. */
  wronglyOk: string[];
  /** What the changed fact shows: [id, expected, observed], each sha-256 as #. */
  shows: readonly [id: string, expected: string, observed: string] | null;
  /** Required facts the audit did not record. */
  unrecorded: string[];
  /** Facts the audit recorded that the shape does not have. */
  unexpected: string[];
  /** The changed fact, when the audit did not fail on it. */
  missed: string | null;
  /** On no change: the facts that failed anyway. */
  falseAlarms: string[];
  /** AWS calls the audit made that the auditor policy (terraform/audit.tf) does not allow, AWS-RunShellScript among them. */
  outsidePolicy: string[];
}

const quiet = { consistent: true, wronglyOk: [], unrecorded: [], unexpected: [], missed: null, falseAlarms: [], outsidePolicy: [] };
const model = (p: Plan): Outcome => {
  const shows = CHANGES[p.change](p.front) as Shows;
  if (shows && "stops" in shows) return { ...quiet, ok: false, stops: shows.stops, shows: null };
  const noUnits = NO_UNITS.includes(p.change);
  return { ...quiet, ok: shows == null, stops: null, shows, unrecorded: noUnits ? unitFacts(p.front) : [], unexpected: noUnits ? ["edge.units"] : [] };
};

/** The state a change brings the audit to. */
const reaches = (shows: Shows) => (shows == null ? "pass" : "stops" in shows ? "stop" : "fail");
/** An argument of an AWS CLI call. */
const arg = (call: string[], flag: string) => (call.includes(flag) ? call[call.indexOf(flag) + 1] : undefined);
/** AWS takes its time to answer: no answer is there before the audit waits for it. */
const answered = () => new Promise<void>((done) => setImmediate(done));

const enc = new TextEncoder();

/** The actions the auditor policy allows (terraform/audit.tf), and an AWS CLI call's action, as IAM names it. */
const AUDITOR = new Set(
  [
    ...readFileSync(join(import.meta.dir, "../../../deploy/hosts/aws/terraform/audit.tf"), "utf8")
      .split('data "aws_iam_policy_document" "auditor"')[1]!
      .matchAll(/"([a-z0-9]+:[A-Za-z]+)"/g),
  ].map((m) => m[1]!)
);
const iamAction = ([svc, op, ...rest]: string[]) => {
  const doc = op == "send-command" ? rest[rest.indexOf("--document-name") + 1] : null;
  const action = `${svc == "elbv2" ? "elasticloadbalancing" : svc}:${op!.replace(/(^|-)([a-z])/g, (_m, _d, c: string) => c.toUpperCase())}`;
  return doc == "AWS-RunShellScript" ? `${action} AWS-RunShellScript` : action;
};

const githubBuild = (): Release => ({
  version: VERSION,
  built: "2026-12-09T00:00:00Z",
  worker: {
    name: "erga",
    compatibilityDate: "2026-11-01",
    compatibilityFlags: ["nodejs_compat"],
    env: { DB: { type: "d1" }, OWN: { type: "durable-object", exportName: "Own" }, ERGA_SITE_RECHECK_MS: { type: "text", value: "5000" } },
    exports: { Own: { type: "durable-object" } },
  },
  mainModule: "index.js",
  modules: {},
  assets: { "/editor.js": enc.encode("editor()"), "/style.css": enc.encode("body{}") },
  migrations: { "0001_init.sql": "create table t (x);" },
  celld: enc.encode("export default { fetch() {} }"),
  gate: "9".repeat(64),
  // A shared part too large for the static files: GitHub's build names it by its hash, and only a machine has its bytes.
  large: [{ path: `/_erga/shared/${LARGE}/big.wasm`, sha256: LARGE, size: 9, source: "templates/shared/big.wasm" }],
});

/** The instance's entry. `redirects`: OAuth redirects even with no private agent host (a wrong entry). */
function entryOf(front: AuditFront, stack: string, redirects: boolean): AwsEntry {
  const sso = JSON.stringify({ alb: { signer: ALB_ARN, issuer: OIDC.issuer, client: OIDC.clientId, hours: 168 } });
  const priv = front == "alb-priv";
  return {
    host: "erga.example.com",
    repo: "github.com/example/erga",
    branch: "main",
    profile: "erga",
    aws: {
      account: "111122223333",
      region: "us-west-2",
      stack,
      bucket: "erga-bucket",
      machine: MACHINE,
      app: "erga.example.com",
      pages: { kind: "domain", domain: "pages.example.net" },
      ...(priv
        ? {
            privateAgent: {
              host: "mcp.erga.example.com",
              key: "arn:aws:secretsmanager:us-west-2:111122223333:secret:PrivateAgentKey-abc",
            },
          }
        : {}),
    },
    vars: {
      EXTERNAL_AGENTS: "off",
      SERVER_DEFAULTS: '{"public_sharing":false}',
      SSO: sso,
      ...(priv || (redirects && front == "alb") ? { OAUTH_REDIRECTS: '["https://agent.example.com/callback"]' } : {}),
    },
  };
}

/** The front door: the load balancer's rules, as a stranger meets them. */
function frontDoor(_front: AuditFront, p: FrontProbe): FrontAnswer {
  const url = new URL(p.url);
  if (p.method != "GET" && p.method != "POST") return { status: 405, location: null };
  if (url.protocol == "http:") return { status: 301, location: `https://${url.host}:443${url.pathname}` };
  if (p.headers?.["x-forwarded-host"]) return { status: 400, location: null };
  if (url.pathname == "/auth/signed-out") return { status: 200, location: null };
  if (/^\/(api\/|mcp|llms\.txt)/.test(url.pathname) || p.method != "GET") return { status: 401, location: null };
  return { status: 302, location: `${OIDC.authorize}?client_id=${OIDC.clientId}` };
}

defineOracle<Plan, Plan, Outcome>({
  id: "deploy.aws-audit-posture",
  owns: ["deploy/hosts/aws/posture.ts", "deploy/hosts/aws/audit.ts"],
  law: {
    id: "deploy.aws-audit-posture",
    statement:
      "For every AWS deploy shape, auditInstance records every required security fact (running code against GitHub's build, edge, settings, network, front door), passes iff the deployment is exactly what the code and the entry say, fails naming the changed fact on any single change or failed read, and makes only the calls the auditor policy allows: its reads on the machine through the audit's Systems Manager document, never AWS-RunShellScript.",
    authority:
      "deploy/hosts/aws/audit.ts, deploy/hosts/aws/posture.ts, deploy/hosts/aws/deployer/aws.ts, deploy/hosts/aws/terraform/audit.tf",
  },
  arbitrary: Arbitrary.schema(Plan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      con("clean-alb", ["pass"], () => ({ front: "alb", change: "none" })),
      con("clean-alb-priv", ["pass"], () => ({ front: "alb-priv", change: "none" })),
      ...(Object.keys(CHANGES) as Change[])
        .filter((c) => c != "none")
        .map((c) => {
          const front: AuditFront = CHANGES[c]("alb-priv") || !CHANGES[c]("alb") ? "alb-priv" : "alb";
          return con(`change-${c}`, [CHANGES[c](front) ? "fail" : "pass"], () => ({ front, change: c }) as Plan);
        }),
    ],
  },
  states: ["pass", "fail"],
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (p, observe) => {
        const shape = await getShape(p.front);
        const dir = mkdtempSync(join(tmpdir(), "erga-audit-posture-"));
        try {
          const manifest = writeAuditBundle(dir, shape, "us-west-2");
          const entry = entryOf(p.front, shape.stack, p.change == "settings-redirects-no-host");
          const c = p.change;
          const gh = githubBuild();
          const infra = makeLiveInfraFromShape(shape);

          // The machine: GitHub's build, loaded with the entry's settings.
          const vars: Record<string, string> = {
            ERGA_SITE_RECHECK_MS: "5000",
            ...awsVars({ kind: "aws", ...entry.aws }, entry.vars, VERSION),
          };
          if (c == "settings-agents-oauth") vars.EXTERNAL_AGENTS = "oauth";
          if (c == "settings-agents-unset") delete vars.EXTERNAL_AGENTS;
          if (c == "settings-dev-login") vars.DEV_LOGIN = "1";
          if (c == "settings-secret-in-vars") vars.GITHUB_CLIENT_SECRET = "leaked-secret-value";
          if (c == "settings-sso-signer" && vars.SSO) vars.SSO = vars.SSO.replace(ALB_ARN, EVIL_ARN);
          if (c == "settings-entry-drift") vars.SERVER_DEFAULTS = '{"public_sharing":true}';
          if (c == "settings-private-host" && vars.PRIVATE_AGENT_HOST) vars.PRIVATE_AGENT_HOST = "mcp.attacker.example.com";
          if (c == "settings-deploy-reordered") {
            const turn = (v: unknown): unknown =>
              v && typeof v == "object" && !Array.isArray(v)
                ? Object.fromEntries(
                    Object.entries(v)
                      .reverse()
                      .map(([k, x]) => [k, turn(x)])
                  )
                : v;
            vars.ERGA_DEPLOY = JSON.stringify(turn(JSON.parse(vars.ERGA_DEPLOY!)));
          }
          const project = Effect.runSync(celldProject({ ...gh, large: [] }, vars));
          let wrangler = new TextDecoder().decode(project["wrangler.json"]);
          if (c == "code-config-flag") wrangler = wrangler.replace('"nodejs_compat"', '"nodejs_compat", "unsafe_eval"');
          const files: Record<string, string> = {};
          for (const [path, bytes] of Object.entries(project))
            if (path != "wrangler.json") files[path] = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
          files[`assets/_erga/shared/${LARGE}/big.wasm`] = c == "code-large-byte" ? "6".repeat(64) : LARGE;
          if (c == "code-asset-byte") files["assets/style.css"] = "0".repeat(64);
          if (c == "code-server-module") files["index.js"] = "1".repeat(64);
          const machineOut = gzipSync(
            JSON.stringify({
              deployed: c == "code-loaded-other" ? OTHER : VERSION,
              health: c == "code-health-stale" ? OTHER : VERSION,
              files,
              wrangler,
            })
          ).toString("base64");

          const params = [
            { Name: `/erga/${shape.stack}/SESSION_SECRET`, Type: c == "settings-param-plain" ? "String" : "SecureString" },
            { Name: `/erga/${shape.stack}/${c == "settings-param-missing" ? "SSO_CLIENT_SECRET" : "SECRETS_KEY"}`, Type: "SecureString" },
            ...(c == "settings-param-override" ? [{ Name: `/erga/${shape.stack}/EXTERNAL_AGENTS`, Type: "SecureString" }] : []),
          ];

          const liveEdge: Record<string, string> = {
            GatePages: shape.pagesFunction + (c == "edge-cf-byte" ? " " : ""),
            GatePagesSw: shape.pagesSwFunction,
          };
          let albAttrsCalled = false;
          const commands = new Map<string, string>();
          const edgeAws = (async (...args: string[]) => {
            calls.add(iamAction(args));
            if (args[0] == "cloudfront" && args[1] == "get-function") {
              const name = args[args.indexOf("--name") + 1];
              const unit = manifest.units.find((u) => u.name == name)!;
              writeFileSync(args.at(-1)!, liveEdge[unit.logicalId]!);
              return { ETag: "e" };
            }
            throw new Error(`unexpected edgeAws ${args.join(" ")}`);
          }) as Aws;
          const calls = new Set<string>();
          const mainAws = (async (...args: string[]) => {
            const [svc, op] = args;
            calls.add(iamAction(args));
            if (svc == "ssm" && op == "get-parameter") {
              const name = args[args.indexOf("--name") + 1]!;
              if (name == `/erga-live/${shape.stack}`) {
                if (c == "code-no-live-record") throw new Error("ParameterNotFound");
                return { Parameter: { Value: c == "code-live-not-commit" ? "latest" : VERSION } };
              }
              if (name == `/erga-gate/${shape.stack}/installed`)
                return { Parameter: { Value: c == "edge-gate-other" ? "8".repeat(64) : gh.gate } };
              throw new Error("ParameterNotFound");
            }
            if (svc == "ssm" && op == "describe-parameters") return { Parameters: params };
            if (svc == "ssm" && op == "send-command") {
              // The machine runs the audit's document, with one of its reads; nothing else answers.
              if (args[args.indexOf("--document-name") + 1] != `${shape.stack}-audit`) throw new Error("AccessDeniedException");
              const read = (JSON.parse(args[args.indexOf("--parameters") + 1]!) as { read: string[] }).read[0]!;
              const script = read == "release" ? "/var/lib/erga/deployed" : read == "private-agent-conf" ? "conf" : null;
              if (!script) throw new Error("InvalidParameters");
              const id = `cmd-${commands.size}`;
              commands.set(id, script);
              return { Command: { CommandId: id } };
            }
            if (svc == "ssm" && op == "get-command-invocation") {
              const script = commands.get(args[args.indexOf("--command-id") + 1]!)!;
              if (script.includes("/var/lib/erga/deployed")) {
                if (c == "code-machine-unread") return { Status: "Failed", StandardOutputContent: "", StandardErrorContent: "denied" };
                return { Status: "Success", StandardOutputContent: machineOut, StandardErrorContent: "" };
              }
              const conf = shape.privateAgentHost ? privateAgentNginxConf(shape.privateAgentHost) : "";
              return { Status: "Success", StandardOutputContent: `${Buffer.from(conf).toString("base64")}\n`, StandardErrorContent: "" };
            }
            if (svc == "ec2" && op == "describe-instances" && c == "network-machine-unread") throw new Error("UnauthorizedOperation");
            if (svc == "ec2" && op == "describe-instances")
              return {
                Reservations: [
                  {
                    Instances: [
                      {
                        SecurityGroups: [{ GroupId: "sg-fw-1111" }],
                        ...(c == "network-public-ip" ? { PublicIpAddress: "203.0.113.7" } : {}),
                      },
                    ],
                  },
                ],
              };
            if (svc == "ec2" && op == "describe-security-groups") {
              if (args.includes("--filters")) return { SecurityGroups: p.front == "alb-priv" ? [{ GroupId: "sg-nlb-3333" }] : [] };
              const open =
                c == "network-fw-open" ? [{ IpProtocol: "tcp", FromPort: 8080, ToPort: 8080, IpRanges: [{ CidrIp: "0.0.0.0/0" }] }] : [];
              return { SecurityGroups: [{ IpPermissions: [...infra.ipPermissions, ...open] }] };
            }
            if (svc == "elbv2" && op == "describe-load-balancers") {
              if (c == "network-alb-unread") throw new Error("AccessDenied");
              return { LoadBalancers: [{ LoadBalancerArn: ALB_ARN, SecurityGroups: ["sg-alb-2222"] }] };
            }
            if (svc == "elbv2" && op == "describe-target-groups") {
              return { TargetGroups: [{ TargetGroupArn: infra.physByLogical.get("TargetGroup") }] };
            }
            if (svc == "elbv2" && op == "describe-load-balancer-attributes") {
              albAttrsCalled = true;
              const arn = args[args.indexOf("--load-balancer-arn") + 1];
              if (arn != ALB_ARN) throw new Error(`unexpected alb arn ${arn}`);
              if (c == "network-alb-idle-unread") throw new Error("AccessDenied");
              if (c == "network-alb-idle-missing")
                return { Attributes: infra.albAttributes.filter((a) => a.Key != "idle_timeout.timeout_seconds") };
              const override: Partial<Record<Change, string>> = {
                "network-alb-idle-bad": "25s",
                "network-alb-idle-zero": "0",
                "network-alb-idle-1": "1",
                "network-alb-idle-29": "29",
                "network-alb-idle-30": "30",
                "network-alb-idle-high": "3600",
              };
              const v = override[c];
              return {
                Attributes: v != null ? [{ Key: "idle_timeout.timeout_seconds", Value: v }] : infra.albAttributes,
              };
            }
            if (svc == "elbv2" && op == "describe-listeners") return { Listeners: infra.listeners };
            if (svc == "elbv2" && op == "describe-rules") {
              const rules = (infra.rulesByArn.get(args[3]!) ?? []).map((r) =>
                c == "network-alb-allow" && r.Priority == "20"
                  ? { ...r, Actions: r.Actions.filter((a: Record<string, any>) => a.Type != "authenticate-oidc") }
                  : r
              );
              return { Rules: rules };
            }
            throw new Error(`unexpected mainAws ${args.join(" ")}`);
          }) as Aws;
          let githubCalled = false;
          const outside: AuditOutside = {
            github: async (v) => {
              githubCalled = true;
              return c == "code-no-github-build" || v != VERSION ? null : gh;
            },
            resolve: async () => {
              if (c == "network-dns-unread") throw new Error("ETIMEOUT");
              return c == "network-private-dns" ? ["198.51.100.9"] : [];
            },
            request: async (probe) => {
              if (c == "front-unreachable") throw new Error("ECONNREFUSED");
              const a = frontDoor(p.front, probe);
              if (c == "front-mcp-open" && probe.id == "front.mcp") return { status: 200, location: null };
              if (c == "front-no-https" && probe.id == "front.http-to-https") return { status: 200, location: null };
              if (c == "front-forged-host" && probe.id == "front.forged-host") return { status: 302, location: OIDC.authorize };
              return a;
            },
          };

          const run = await auditInstance(entry, dir, mainAws, edgeAws, outside);
          const ids = new Set(run.facts.map((f) => f.id));
          const target = (CHANGES[c](p.front) as Shows)?.[0] ?? null;
          const hash = (v: string) => v.replace(/^[0-9a-f]{64}$/, H);
          const changed = run.facts.find((f) => f.id == target);
          observe("reach", run.ok ? "pass" : "fail");
          observe("outcome", {
            ok: run.ok,
            wronglyOk: run.facts.filter((f) => f.ok && RESTS_ON[c]?.(f.id)).map((f) => f.id),
            consistent:
              githubCalled == (c != "code-no-live-record") &&
              albAttrsCalled == (c != "network-alb-unread") &&
              run.facts.every((f) => f.group == f.id.split(".")[0] && !(f.observed == UNREAD && f.ok)) &&
              run.ok == run.facts.every((f) => f.ok) &&
              run.facts.every((f) => typeof f.expected == "string" && typeof f.observed == "string"),
            shows: changed ? [changed.id, hash(changed.expected), hash(changed.observed)] : null,
            unrecorded: required(p.front).filter((id) => !ids.has(id)),
            missed: target && !run.facts.some((f) => f.id == target && !f.ok) ? target : null,
            falseAlarms: target ? [] : run.facts.filter((f) => !f.ok).map((f) => f.id),
            outsidePolicy: [...calls].filter((a) => !AUDITOR.has(a)),
          } satisfies Outcome);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    },
  ],
  model,
  check: (_plan, trace, expected) =>
    differs("deploy.aws-audit-posture", "outcome", trace.find((o) => o.checkpoint == "outcome")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches an audit that passes a server running other code",
      law: "deploy.aws-audit-posture",
      history: "change-code-server-module",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { ...o, value: { ...(o.value as Outcome), ok: true, missed: "code.server-module" } } : o
        ),
    },
    {
      name: "catches an audit that does not record whether agents are off",
      law: "deploy.aws-audit-posture",
      history: "clean-alb",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { ...o, value: { ...(o.value as Outcome), unrecorded: ["settings.agents-off"] } } : o
        ),
    },
    {
      name: "catches an audit that misses an open front door",
      law: "deploy.aws-audit-posture",
      history: "change-front-mcp-open",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "outcome" ? { ...o, value: { ...(o.value as Outcome), ok: true, missed: "front.mcp" } } : o)),
    },
  ],
  determinism: true,
});
