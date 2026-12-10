// Oracle: `bun erga audit` is a complete answer for an AWS instance (`deploy/hosts/aws/audit.ts` auditInstance,
// `deploy/hosts/aws/posture.ts`). For every deploy shape the audit records exactly the shape's security facts (the code
// that runs, the edge, the settings, the network, the front door) and passes on a deployment that is exactly what the
// Terraform module, the code and the entry say, audited with an intact audit bundle; any one change to a deployed unit,
// a setting, a network rule, a front door answer or the bundle on disk, or a read that fails, makes it fail and name
// that fact. No failed read stops it: a unit whose read AWS refuses is that unit's fact that could not be read, a
// bundle with no readable manifest gives each unit of the shape such a fact, and every other fact is still recorded.
// When the audit's Systems Manager document is not in the account, and only then, the run also says to apply the
// Terraform module (`hints`). The evidence folder it leaves backs each fact (aws-audit-evidence.ts).
//
// The world is AWS's answers for the stack's own template (aws-audit-world.ts reads alb.tf and machine.tf), a machine
// that loaded GitHub's build of the commit with the entry's settings (deployer/aws.ts awsVars, celld.ts celldProject),
// and a front door that answers as the load balancer's rules do. aws-audit-changes.ts holds the changes that edit
// AWS's answers or the bundle; the others are in the drive below.
//
// Survivors: 485 of the 589 faults that gaps.ts plants in deploy/hosts/aws/audit.ts are caught (520 with the laws
// of aws-audit-bundle.oracle.test.ts and aws-audit-units.oracle.test.ts, which own parts of the file).
//   - `realOutside` (16): the real public DNS, fetch and GitHub; the oracle gives the audit its own outside and never
//     reaches a network.
//   - compareAuditBundle's `ok` and `diffs` (13): the audit takes only its local errors and hashes the live units
//     itself (bundleFacts); the diffs are the law of aws-audit-bundle.oracle.test.ts.
//   - canonicalAlbFor's refusal of a session or a signed-out page that AWS would not take (6): the shapes here are
//     valid, as the module's own validation makes them (variables.tf).
//   - `"utf8"` as "" (7): with no encoding the read gives the bytes, which parse, hash, compare and are written the
//     same.
//   - A live source, condition or action written another way where the spec has none (12): a rule's ports as undefined
//     for null, an unknown group named "undefined", a header's condition, an unknown condition or action or a split
//     forward (its weights, its order) kept whole or dropped: the unit differs from the spec either way.
//   - A guard for a field that AWS always gives, and this world with it (10): a permission's `IpRanges` and its
//     sources (so no "none"), a group's `IpPermissions`, a single forward's target outside `ForwardConfig`, an
//     action's `Order`, a listener's rules, "default" as the default rule's priority, a parameter's value, the
//     folder's `Parameters`.
//   - The same value either way (12): `?? null` and `?? {}` where the machine's script writes all four fields or
//     undefined is read as null (parseMachineRelease 4, the load balancer's ARN 1, writeEvidence's settings 3); no
//     instance read as a failed read (1); an unresolved id never looked up (1); a manifest that is not there read
//     anyway, which fails as no manifest (1); SSO's `"null"` (1).
//   - A guard in a unit's read (readDeployedEdgeCode) for what is not there (4): no resolved id (2), no group and no
//     listeners in AWS's answer (2). Without the guard AWS refuses the call or the read crashes, and the unit's own
//     catch makes of either the same fact that could not be read.
//   - `machine ?`, `albArnHint ?` twice, `signerHint ?`, and the signer as a non-empty text (6): every entry names its
//     machine and its load balancer (terraform.ts writes SSO's `alb.signer`).
//   - `needsResources` (5): every bundle has a firewall and a listeners unit, and one of the two tests is enough.
//   - AUDIT_READS and auditDocumentScript (4): the machine's document is generated/audit-document.json;
//     tests/unit/deploy/aws-terraform.test.ts holds that file to these.
//   - rmSync's `recursive` for a new bundle and `force` for the temp folder (2): the bundle has no folder to remove
//     yet, and the temp folder is always there.
//   - The listeners' order by port `&&` protocol (1): the template's two listeners sort the same by protocol.
//   - isMinified's `<= 10` and its line break (2): the audit never reads a unit's `minified`.
//   - `unit.name ?? ""` (1): the unit that names another path has a name.
//   - The temp folder's prefix (1): no answer names it.
//   - signInAtOf's `&&` as `||` (1): only a sign-in action has an `authorize`, and each has one.
//   - writeEvidence's `existsSync(bundleDir) ?` (1): the bundle's folder is there in every history.
//
// Survivors: 153 of the 164 faults that gaps.ts plants in deploy/hosts/aws/posture.ts are caught.
//   - `if (alb)` as true, twice (2): every AWS instance signs in through its load balancer (terraform.ts writes SSO's
//     `alb`); there is no other shape to tell them apart.
//   - The name given to `shown` for DEV_LOGIN, EXTERNAL_AGENTS and PRIVATE_AGENT_HOST (3): it only decides whether
//     the value is hidden as a secret's, and neither these names nor "" are a secret's.
//   - `if (release.celld)` as true, `b.value ?? ""`, a large part's `f.bytes ?` (3): GitHub's build here has its
//     celld module and a value for each text setting, and names a large part by its hash, without bytes.
//   - `kind: "aws"` as "" (1): awsVars drops the kind.
//   - `version ?? UNREAD` in the expected text of code.github-build (1): with no deploy record the fact fails and
//     says unread on its observed side; only the expected words differ.
//   - `?.vars ?? null` (1): undefined is read as null.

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
import { evidenceWrong } from "./aws-audit-evidence.ts";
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
const BIG = `/_erga/shared/${LARGE}/big.wasm`;

/** What the run says to do when the audit's Systems Manager document is not in the account. */
const documentMissing = (front: AuditFront) =>
  `The audit's Systems Manager document erga-${front}-audit is not in the account: apply the Terraform module (audit.tf).`;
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
  "edge-nginx-unread": (f: AuditFront) => (f == "alb-priv" ? ["edge.PrivateAgentNginx", H, UNREAD] : null),
  // The audit's reads on the machine go through its own document: with none, each is unread (and the run says what to apply).
  "edge-no-audit-document": () => ["code.machine-loaded", VERSION, UNREAD],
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

const Plan = Schema.Struct({
  front: Schema.Literals(["alb", "alb-priv"]),
  change: Schema.Literals(Object.keys(CHANGES) as [Change, ...Change[]]),
});
type Plan = typeof Plan.Type;

/** The facts of the audit bundle's units, one for each; the last only with a private agent host. */
const UNITS = ["edge.GatePages", "edge.GatePagesSw", "network.Firewall", "network.AlbListeners", "edge.PrivateAgentNginx"];

const onMachine = (id: string) =>
  (id.startsWith("code.") && !["code.live-record", "code.github-build"].includes(id)) ||
  (id.startsWith("settings.") && id != "settings.parameter-store");

/** The facts that need GitHub's build, and those that need the live record's commit. */
const ofBuild = (id: string) =>
  ["code.files", "code.server-module", "code.server-config", "edge.installed-build", "settings.ERGA_SITE_RECHECK_MS"].includes(id);
const ofLive = (id: string) => ["code.machine-loaded", "code.health-version", "code.github-build", "settings.ERGA_VERSION"].includes(id);
/** The setting that a fact of the settings judges: it differs when the fact does. */
const also = (setting: string) => (id: string) => id == `settings.${setting}` && "differs";

/**
 * The other facts that fail with a change, and no more than these. Those that rest on a failed read must fail and
 * say that something could not be read; "differs": it must fail, and it shows another value.
 */
const RESTS_ON: Partial<Record<Change, (id: string) => boolean | "differs">> = {
  "code-machine-unread": onMachine,
  "edge-no-audit-document": (id) => onMachine(id) || id == "edge.PrivateAgentNginx",
  "edge-cf-denied": (id) => id == "edge.GatePages" || id == "edge.GatePagesSw",
  "code-no-kept-release": (id) =>
    id == "code.files" ? "differs" : onMachine(id) && !["code.machine-loaded", "code.health-version"].includes(id),
  "code-no-github-build": ofBuild,
  "code-no-live-record": (id) => ofBuild(id) || ofLive(id),
  // (GitHub has no build of what is not a commit; the machine and the settings show their own.)
  "code-live-not-commit": (id) => ofBuild(id) || id == "code.github-build" || (ofLive(id) && "differs"),
  // (The server's module is a file of the release too.)
  "code-server-module": (id) => id == "code.files" && "differs",
  "settings-agents-oauth": also("EXTERNAL_AGENTS"),
  "settings-agents-unset": also("EXTERNAL_AGENTS"),
  "settings-dev-login": also("DEV_LOGIN"),
  "settings-sso-signer": also("SSO"),
  "settings-sso-unset": also("SSO"),
  "settings-private-host": also("PRIVATE_AGENT_HOST"),
  // (The firewall's rule names the load balancer's group, which the audit then cannot tell from any other.)
  "network-alb-unread": (id) =>
    id == "network.Firewall" ? "differs" : id == "settings.sso-signer" || id == "network.alb-idle-timeout" || id == "network.AlbListeners",
  "network-machine-unread": (id) => id == "network.machine-public-address" || id == "network.Firewall",
  "front-unreachable": (id) => id.startsWith("front."),
  // A manifest that cannot be read names no unit: each unit of the shape is a fact that could not be read.
  "bundle-no-manifest": (id) => UNITS.includes(id),
  "bundle-manifest-broken": (id) => UNITS.includes(id),
  "bundle-unit-hash": (id) => id == "edge.GatePages" && "differs",
  "bundle-conf-path": (id) => id == "edge.PrivateAgentNginx",
};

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
    ...UNITS.slice(0, front == "alb-priv" ? 5 : 4),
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
  /** What the run says to do so that a read it could not make can be made. */
  hints: string[];
  /**
   * Each fact's group is its id's first word and it says what was expected and what was observed, a fact the audit
   * could not read never passes, and ok is all facts'.
   */
  consistent: boolean;
  /** Facts that passed, or failed without a word of it, though the read they rest on failed (RESTS_ON). */
  wronglyOk: string[];
  /** What the changed fact shows: [id, expected, observed], each sha-256 as #. */
  shows: readonly [id: string, expected: string, observed: string] | null;
  /** Required facts the audit did not record. */
  unrecorded: string[];
  /** Facts the audit recorded that the shape does not have. */
  unexpected: string[];
  /** The changed fact, when the audit did not fail on it. */
  missed: string | null;
  /** The facts that failed though they are neither the changed one nor one that fails with it (RESTS_ON). */
  falseAlarms: string[];
  /** AWS calls the audit made that the auditor policy (terraform/audit.tf) does not allow, AWS-RunShellScript among them. */
  outsidePolicy: string[];
  /** What does not hold of the evidence folder the audit leaves (aws-audit-evidence.ts). */
  evidence: string[];
}

const model = (p: Plan): Outcome => {
  const shows = CHANGES[p.change](p.front) as Shows;
  return {
    ok: shows == null,
    hints: p.change == "edge-no-audit-document" ? [documentMissing(p.front)] : [],
    consistent: true,
    wronglyOk: [],
    shows,
    unrecorded: [],
    unexpected: [],
    missed: null,
    falseAlarms: [],
    outsidePolicy: [],
    evidence: [],
  };
};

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

const githubBuild = (front: AuditFront): Release => ({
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
  // A build has such parts or none.
  ...(front == "alb" ? { large: [{ path: BIG, sha256: LARGE, size: 9, source: "templates/shared/big.wasm" }] } : {}),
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
      "For every AWS deploy shape, auditInstance records exactly the shape's security facts (running code against GitHub's build, edge, settings, network, front door), passes iff the deployment is exactly what the Terraform module, the code and the entry say and the audit bundle on disk is intact, fails naming the changed fact on any single change or failed read and still records every other fact (a unit whose read AWS refuses, and each unit of a bundle with no readable manifest, is a fact that could not be read), says to apply the Terraform module exactly when its Systems Manager document is not in the account, and makes only the calls the auditor policy allows: its reads on the machine through the audit's Systems Manager document, never AWS-RunShellScript.",
    authority:
      "deploy/hosts/aws/audit.ts, deploy/hosts/aws/posture.ts, deploy/hosts/aws/deployer/aws.ts, deploy/hosts/aws/terraform/audit.tf, deploy/hosts/aws/terraform/alb.tf, deploy/hosts/aws/terraform/machine.tf",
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
      // The shape with no private agent host has no such unit to show, and is told of its missing document as well.
      con("alb-no-manifest", ["fail"], () => ({ front: "alb", change: "bundle-no-manifest" })),
      con("alb-no-audit-document", ["fail"], () => ({ front: "alb", change: "edge-no-audit-document" })),
    ],
  },
  states: ["pass", "fail"],
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (p, observe) => {
        const base = await getShape(p.front);
        // The organization's sign-in: its own scopes and a short sign-in with the private agent host, the defaults without.
        const shape = p.front == "alb-priv" ? { ...base, oidc: { ...OIDC, scope: "openid email" }, sessionHours: 12 } : base;
        const dir = mkdtempSync(join(tmpdir(), "erga-audit-posture-"));
        try {
          const manifest = writeAuditBundle(dir, shape, "us-west-2");
          const bundle = auditDir(dir, shape.stack);
          const entry = entryOf(p.front, shape.stack, p.change == "settings-redirects-no-host");
          const c = p.change;
          const edit: Edit = (EDITS as Record<string, Edit>)[c] ?? { shows: () => null };
          const gh = githubBuild(p.front);
          const infra = makeLiveInfraFromShape(shape);
          if (p.front == "alb-priv") writtenOtherwise(infra);
          edit.infra?.(infra);
          edit.bundle?.(bundle);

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
          if (c == "settings-sso-unset") delete vars.SSO;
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
          if (gh.large || c == "code-large-byte") files[`assets${BIG}`] = c == "code-large-byte" ? "6".repeat(64) : LARGE;
          if (c == "code-asset-byte") files["assets/style.css"] = "0".repeat(64);
          if (c == "code-server-module") files["index.js"] = "1".repeat(64);
          const machineOut = gzipSync(
            JSON.stringify({
              deployed: c == "code-loaded-other" ? OTHER : VERSION,
              health: c == "code-health-stale" ? OTHER : VERSION,
              // With no healthy load kept, the machine's script finds no file and no settings.
              files: c == "code-no-kept-release" ? {} : files,
              wrangler: c == "code-no-kept-release" ? null : wrangler,
            })
          ).toString("base64");

          const params = [
            { Name: `/erga/${shape.stack}/SESSION_SECRET`, Type: c == "settings-param-plain" ? "String" : "SecureString" },
            { Name: `/erga/${shape.stack}/${c == "settings-param-missing" ? "SSO_CLIENT_SECRET" : "SECRETS_KEY"}`, Type: "SecureString" },
            ...(c == "settings-param-override" ? [{ Name: `/erga/${shape.stack}/EXTERNAL_AGENTS`, Type: "SecureString" }] : []),
          ];

          const liveEdge: Record<string, string> = {
            GatePages: shape.pagesFunction + (c == "edge-cf-byte" ? " " : ""),
            GatePagesSw: shape.pagesSwFunction + (c == "edge-sw-byte" ? " " : ""),
          };
          let albAttrsCalled = false;
          const commands = new Map<string, string>();
          const calls = new Set<string>();
          /** AWS, as far as every call goes: it names its action, takes its time, and refuses what the change has it refuse. */
          const aws = (answer: (args: string[]) => unknown) =>
            (async (...args: string[]) => {
              calls.add(iamAction(args));
              await answered();
              const refused = edit.refuses?.(args);
              if (refused) throw new Error(refused);
              return answer(args);
            }) as Aws;
          const edgeAws = aws((args) => {
            if (args[0] == "cloudfront" && args[1] == "get-function" && arg(args, "--stage") == "LIVE") {
              const unit = manifest.units.find((u) => u.name == arg(args, "--name"))!;
              writeFileSync(args.at(-1)!, liveEdge[unit.logicalId]!);
              return { ETag: "e" };
            }
            throw new Error(`unexpected edgeAws ${args.join(" ")}`);
          });
          const mainAws = aws((args) => {
            const [svc, op] = args;
            if (svc == "ssm" && op == "get-parameter") {
              const name = arg(args, "--name");
              if (name == `/erga-live/${shape.stack}`) {
                if (c == "code-no-live-record") throw new Error("ParameterNotFound");
                return { Parameter: { Value: c == "code-live-not-commit" ? "latest" : VERSION } };
              }
              if (name == `/erga-gate/${shape.stack}/installed` && c != "edge-gate-unread")
                return { Parameter: { Value: c == "edge-gate-other" ? "8".repeat(64) : gh.gate } };
              throw new Error("ParameterNotFound");
            }
            if (svc == "ssm" && op == "describe-parameters") {
              const folder = `Key=Path,Option=OneLevel,Values=/erga/${shape.stack}`;
              if (c == "settings-params-unread" || arg(args, "--parameter-filters") != folder) throw new Error("AccessDeniedException");
              return { Parameters: params };
            }
            if (svc == "ssm" && op == "send-command") {
              if (arg(args, "--instance-ids") != MACHINE) throw new Error("InvalidInstanceId");
              if (c == "edge-no-audit-document")
                throw new Error("An error occurred (InvalidDocument) when calling the SendCommand operation: Document does not exist");
              // The machine runs the audit's document, with one of its reads; nothing else answers.
              if (arg(args, "--document-name") != `${shape.stack}-audit`) throw new Error("AccessDeniedException");
              const read = (JSON.parse(arg(args, "--parameters")!) as { read: string[] }).read[0]!;
              const script = read == "release" ? "/var/lib/erga/deployed" : read == "private-agent-conf" ? "conf" : null;
              if (!script) throw new Error("InvalidParameters");
              const id = `cmd-${commands.size}`;
              commands.set(id, script);
              return { Command: { CommandId: id } };
            }
            if (svc == "ssm" && op == "get-command-invocation" && arg(args, "--instance-id") == MACHINE) {
              const script = commands.get(arg(args, "--command-id")!)!;
              if (script.includes("/var/lib/erga/deployed")) {
                if (c == "code-machine-unread") return { Status: "Failed", StandardOutputContent: "", StandardErrorContent: "denied" };
                return { Status: "Success", StandardOutputContent: machineOut, StandardErrorContent: "" };
              }
              if (c == "edge-nginx-unread") return { Status: "Failed", StandardOutputContent: "", StandardErrorContent: CONF_DENIED };
              const conf = privateAgentNginxConf(shape.privateAgentHost ?? "") + (c == "edge-nginx-changed" ? "# location /oauth/\n" : "");
              const out = c == "edge-nginx-gone" ? "MISSING" : Buffer.from(conf).toString("base64");
              return { Status: "Success", StandardOutputContent: `${out}\n`, StandardErrorContent: "" };
            }
            if (svc == "ec2" && op == "describe-instances") {
              if (c == "network-machine-unread") throw new Error("UnauthorizedOperation");
              if (arg(args, "--instance-ids") != MACHINE) throw new Error("InvalidInstanceID.NotFound");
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
            }
            if (svc == "ec2" && op == "describe-security-groups") {
              if (args.includes("--filters")) return { SecurityGroups: p.front == "alb-priv" ? [{ GroupId: "sg-nlb-3333" }] : [] };
              const group = arg(args, "--group-ids");
              if (group != "sg-fw-1111") throw new Error(group?.startsWith("sg-") ? "InvalidGroup.NotFound" : "InvalidGroupId.Malformed");
              const open =
                c == "network-fw-open" ? [{ IpProtocol: "tcp", FromPort: 8080, ToPort: 8080, IpRanges: [{ CidrIp: "0.0.0.0/0" }] }] : [];
              return { SecurityGroups: [{ IpPermissions: [...infra.ipPermissions, ...open] }] };
            }
            if (svc == "elbv2" && op == "describe-load-balancers") {
              if (c == "network-alb-unread") throw new Error("AccessDenied");
              if (arg(args, "--load-balancer-arns") != ALB_ARN) throw new Error("LoadBalancerNotFound");
              return { LoadBalancers: [{ LoadBalancerArn: ALB_ARN, SecurityGroups: ["sg-alb-2222"] }] };
            }
            // Every other call of the load balancer names it.
            if (op == "describe-load-balancer-attributes") albAttrsCalled = true;
            if (svc == "elbv2" && op != "describe-rules" && arg(args, "--load-balancer-arn") != ALB_ARN) throw new Error("ValidationError");
            if (svc == "elbv2" && op == "describe-target-groups") {
              return { TargetGroups: [{ TargetGroupArn: infra.physByLogical.get("TargetGroup") }] };
            }
            if (svc == "elbv2" && op == "describe-load-balancer-attributes") {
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
                Attributes: infra.albAttributes.map((a) => (v != null && a.Key == "idle_timeout.timeout_seconds" ? { ...a, Value: v } : a)),
              };
            }
            if (svc == "elbv2" && op == "describe-listeners") return { Listeners: infra.listeners };
            if (svc == "elbv2" && op == "describe-rules") {
              const rules = (infra.rulesByArn.get(arg(args, "--listener-arn")!) ?? []).map((r) =>
                c == "network-alb-allow" && r.Priority == "20"
                  ? { ...r, Actions: r.Actions.filter((a: Record<string, any>) => a.Type != "authenticate-oidc") }
                  : r
              );
              return { Rules: rules };
            }
            throw new Error(`unexpected mainAws ${args.join(" ")}`);
          });
          let githubCalled = false;
          const outside: AuditOutside = {
            github: async (v) => {
              githubCalled = true;
              return c == "code-no-github-build" || v != VERSION ? null : gh;
            },
            resolve: async () => {
              if (c == "network-dns-unread") throw new Error("ETIMEOUT");
              return c == "network-private-dns" ? ["198.51.100.9", "203.0.113.4"] : [];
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
          const want = CHANGES[c](p.front) as Shows;
          const target = want ? want[0] : null;
          // A sha-256 as #; the bundle's fact names its folder and the first digits of hashes, and a parser's own words.
          const hash = (id: string, v: string) =>
            id != "edge.setup-bundle"
              ? v.replace(/^[0-9a-f]{64}$/, H)
              : v
                  .replaceAll(`${bundle}/`, "")
                  .replace(/\b[0-9a-f]{12}\b/g, H)
                  .replace(/^(invalid manifest\.json): .*$/s, "$1");
          const changed = run.facts.find((f) => f.id == target);
          const settings = /^settings\.[A-Z][A-Z0-9_]*$/;
          const ofShape = new Set(required(p.front));
          const ids = new Set(run.facts.map((f) => f.id));
          observe("reach", run.ok ? "pass" : "fail");
          observe("outcome", {
            ok: run.ok,
            hints: run.hints,
            wronglyOk: run.facts
              .filter((f) => {
                const rests = RESTS_ON[c]?.(f.id);
                return rests && (f.ok || (rests != "differs" && !`${f.expected}${f.observed}`.includes(UNREAD)));
              })
              .map((f) => f.id),
            consistent:
              githubCalled == (c != "code-no-live-record") &&
              albAttrsCalled == (c != "network-alb-unread") &&
              run.facts.every((f) => f.group == f.id.split(".")[0] && !(f.observed == UNREAD && f.ok)) &&
              run.ok == run.facts.every((f) => f.ok) &&
              run.facts.every((f) => typeof f.expected == "string" && typeof f.observed == "string" && !!f.expected && !!f.observed),
            shows: changed ? [changed.id, hash(changed.id, changed.expected), hash(changed.id, changed.observed)] : null,
            unrecorded: required(p.front).filter((id) => !ids.has(id)),
            unexpected: [...ids].filter((id) => !ofShape.has(id) && !settings.test(id)),
            missed: target && !run.facts.some((f) => f.id == target && !f.ok) ? target : null,
            falseAlarms: run.facts.filter((f) => !f.ok && f.id != target && !RESTS_ON[c]?.(f.id)).map((f) => f.id),
            outsidePolicy: [...calls].filter((a) => !AUDITOR.has(a)),
            evidence: evidenceWrong(entry, run, bundle, join(dir, "evidence"), ["leaked-secret-value"]),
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
