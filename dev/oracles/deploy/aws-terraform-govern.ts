// Oracle: an instance that Terraform governs (deploy/hosts/aws/terraform.ts). Its outputs, bare or inside `terraform
// output -json`, become the config's entry: the outputs always win, the entry's own repo, branch, profile, upstream,
// live mark and variables stay; the diff names each output that moved. Its bootstrap reads the held secrets first and
// stops on a refused read before any write; it writes only the missing ones (from the secrets file when it has them,
// and into it when it is given), the private agent's key only into an empty secret, each secret through a file of mode
// 0600 that it removes; it then provisions the machine and syncs the deployer. The OIDC client secret goes in through
// a file as well, restored first when it was deleted. Why a law: a bootstrap that writes over SECRETS_KEY or
// SESSION_SECRET loses every person's sessions and stored secrets, and an entry that drops its variables or live mark
// sends the next deploy to the wrong place. Imported by dev/oracles/deploy/deploy-aws-cli.oracle.test.ts.
//
// The world: a fake aws that answers from the plan and records each call (secrets by the file they come from).
//
// Strength and survivors: in deploy-aws-cli.oracle.test.ts's header.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import { SECRETS_REQUIRED } from "../../../deploy/audit.ts";
import { type AwsEntry, DEFAULT_BRANCH, DEFAULT_REPO } from "../../../deploy/cli/config.ts";
import type { Aws } from "../../../deploy/hosts/aws/cli.ts";
import {
  auditShapeFromTerraform,
  awsEntryFromTerraform,
  bootstrapTerraformMachine,
  parseTerraformBootstrap,
  putOidcSecret,
  type TerraformBootstrap,
  terraformDiff,
} from "../../../deploy/hosts/aws/terraform.ts";
import { defineOracle, differs, pass } from "../index.ts";

const Plan = Schema.Struct({
  wrap: Schema.Literals(["bare", "value", "no-value", "null", "broken"]),
  oidc: Schema.Struct({ scope: Schema.Boolean, end: Schema.Boolean, logout: Schema.Boolean, email: Schema.Boolean }),
  priv: Schema.Literals(["none", "no-service", "service"]),
  opts: Schema.Struct({ repo: Schema.Boolean, branch: Schema.Boolean, profile: Schema.Literals(["none", "default", "named"]) }),
  existing: Schema.Literals(["none", "plain", "full"]),
  moved: Schema.Struct({
    machine: Schema.Boolean,
    bucket: Schema.Boolean,
    stack: Schema.Boolean,
    pages: Schema.Boolean,
    priv: Schema.Boolean,
    sso: Schema.Boolean,
  }),
  ssm: Schema.Literals(["refused", "no-list", "none", "one", "session", "all"]),
  key: Schema.Literals(["empty", "no-field", "held", "refused"]),
  dir: Schema.Literals(["none", "fresh", "own"]),
  form: Schema.Literals(["object", "function"]),
  oidcSecret: Schema.Literals(["created", "exists", "deleted", "describe-fails", "refused"]),
});
type Plan = typeof Plan.Type;

const HOST = "app.example.com";
const STACK = "erga-prod";
const KEY_ARN = "arn:aws:secretsmanager:us-west-2:123456789012:secret:priv-1";
const ALB = "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/ergaprod/0123456789abcdef";

const bootstrap = (p: Plan): TerraformBootstrap => ({
  account: "123456789012",
  region: "us-west-2",
  stack: STACK,
  bucket: "erga-prod-bkt",
  machine: "i-0123456789abcdef0",
  app: HOST,
  pages: "pages.example.com",
  alb: {
    arn: ALB,
    oidc: {
      issuer: "https://idp.example.com",
      authorization_endpoint: "https://idp.example.com/authorize",
      token_endpoint: "https://idp.example.com/token",
      user_info_endpoint: "https://idp.example.com/userinfo",
      client_id: "cid-1",
      ...(p.oidc.scope ? { scope: "openid email" } : {}),
      session_hours: 168,
      end_session_endpoint: p.oidc.end ? "https://idp.example.com/logout" : null,
      logout_param: p.oidc.logout ? "logout_uri" : null,
      email_claim: p.oidc.email ? { claim: "username", prefix: "Idp_" } : null,
    },
  },
  private_agent:
    p.priv == "none"
      ? null
      : { host: "mcp.app.example.com", key: KEY_ARN, service: p.priv == "service" ? "com.amazonaws.vpce.svc-1" : null },
});

const textOf = (p: Plan): string => {
  const b = bootstrap(p);
  if (p.wrap == "bare") return JSON.stringify(b);
  if (p.wrap == "value") return JSON.stringify({ erga_bootstrap: { sensitive: false, value: b }, other: { value: 1 } });
  if (p.wrap == "no-value") return JSON.stringify({ erga_bootstrap: b });
  if (p.wrap == "null") return JSON.stringify({ erga_bootstrap: null, ...b });
  return JSON.stringify({ erga_bootstrap: { value: { ...b, machine: 5 } } });
};

const FULL_VARS = { CUSTOM: "1", SSO: "old", EXTERNAL_AGENTS: "on", GITHUB_CLIENT_ID: "gh", SERVER_DEFAULTS: "{}" };
const UPSTREAM = { repo: "github.com/example/erga", branch: "main" };

/** The entry the outputs give: written out field by field. */
const wantEntry = (p: Plan, existing: AwsEntry | null): AwsEntry => {
  const sso = JSON.stringify({
    alb: {
      signer: ALB,
      issuer: "https://idp.example.com",
      client: "cid-1",
      ...(p.oidc.end ? { end: "https://idp.example.com/logout" } : {}),
      ...(p.oidc.logout ? { logoutParam: "logout_uri" } : {}),
      ...(p.oidc.email ? { email: { claim: "username", prefix: "Idp_" } } : {}),
      hours: 168,
    },
  });
  const profile = p.opts.profile == "named" ? "ops" : existing?.profile;
  return {
    host: HOST,
    repo: p.opts.repo ? "github.com/example/opt" : (existing?.repo ?? DEFAULT_REPO),
    branch: p.opts.branch ? "opt-branch" : (existing?.branch ?? DEFAULT_BRANCH),
    ...(p.existing == "full" ? { upstream: UPSTREAM, live: true as const } : {}),
    ...(profile ? { profile } : {}),
    aws: {
      account: "123456789012",
      region: "us-west-2",
      stack: STACK,
      bucket: "erga-prod-bkt",
      machine: "i-0123456789abcdef0",
      app: HOST,
      ...(p.priv == "none"
        ? {}
        : {
            privateAgent: {
              host: "mcp.app.example.com",
              key: KEY_ARN,
              ...(p.priv == "service" ? { service: "com.amazonaws.vpce.svc-1" } : {}),
            },
          }),
      pages: { kind: "domain", domain: "pages.example.com" },
    },
    vars: {
      GITHUB_CLIENT_ID: p.existing == "full" ? "gh" : "",
      SERVER_DEFAULTS: p.existing == "full" ? "{}" : JSON.stringify({ public_sharing: false, delete_docs_after_hours: null }),
      ...(p.existing == "full" ? { CUSTOM: "1" } : {}),
      SSO: sso,
      EXTERNAL_AGENTS: "off",
    },
  } as AwsEntry;
};

/** The entry before: the one the outputs give, with each `moved` output as it was. */
const existingOf = (p: Plan): AwsEntry | null => {
  if (p.existing == "none") return null;
  const base =
    p.existing == "full"
      ? { host: HOST, repo: "github.com/example/fork", branch: "dev", profile: "work", upstream: UPSTREAM, live: true as const }
      : { host: HOST, repo: "github.com/example/plain", branch: "plain" };
  const now = wantEntry(p, base as AwsEntry);
  const m = p.moved;
  return {
    ...base,
    aws: {
      ...now.aws,
      machine: m.machine ? "i-0aaaabbbbccccdddd" : now.aws.machine,
      bucket: m.bucket ? "erga-old-bkt" : now.aws.bucket,
      stack: m.stack ? "erga-old" : now.aws.stack,
      pages: { kind: "domain", domain: m.pages ? "old-pages.example.com" : now.aws.pages.domain },
      ...(m.priv ? { privateAgent: { host: "old.example.com", key: "k" } } : {}),
    },
    vars: p.existing == "full" ? { ...FULL_VARS, SSO: m.sso ? "old" : now.vars.SSO } : { SSO: m.sso ? "old" : now.vars.SSO },
  } as AwsEntry;
};

const wantDiff = (p: Plan, existing: AwsEntry | null) => {
  if (!existing) return { machineChanged: false, oldMachine: null, changed: [] as string[] };
  const m = p.moved;
  const privMoved =
    m.priv && JSON.stringify(existing.aws.privateAgent ?? null) != JSON.stringify(wantEntry(p, existing).aws.privateAgent ?? null);
  return {
    machineChanged: m.machine,
    oldMachine: m.machine ? "i-0aaaabbbbccccdddd" : null,
    changed: [
      ...(m.machine ? ["machine (i-0aaaabbbbccccdddd -> i-0123456789abcdef0)"] : []),
      ...(m.bucket ? ["bucket (erga-old-bkt -> erga-prod-bkt)"] : []),
      ...(m.stack ? [`stack (erga-old -> ${STACK})`] : []),
      ...(m.pages ? ["pages (old-pages.example.com -> pages.example.com)"] : []),
      ...(privMoved ? ["privateAgent"] : []),
      ...(m.sso ? ["SSO"] : []),
    ],
  };
};

/** The bootstrap's own key case: with no folder to write the key's file in, the secret already holds one. */
const keyOf = (p: Plan) => ((p.key == "empty" || p.key == "no-field") && (p.form == "function" || p.dir == "none") ? "held" : p.key);
const dirOf = (p: Plan) => (p.form == "function" ? "none" : p.dir);

const HELD = { "no-list": [], none: [], one: ["SECRETS_KEY"], session: ["SESSION_SECRET"], all: SECRETS_REQUIRED, refused: [] } as const;
const OWN = { SECRETS_KEY: "own-key", SESSION_SECRET: "" };

interface Outcome {
  parsed: string;
  entry: AwsEntry;
  diff: ReturnType<typeof wantDiff>;
  audit: { scope: string | null; privateAgentHost: string | null; authorize: string; sessionHours: number; pages: string };
  boot: {
    threw: string | null;
    written: string[] | null;
    calls: string[];
    logs: string[];
    file: unknown;
    /** Whether the secrets file's text changed: it is written only when a secret is new to it. */
    fileTouched: boolean;
    deployer: unknown;
  };
  oidc: { threw: string | null; calls: string[] };
}

const HEX = "<hex>";
const DENIED = (what: string) => `An error occurred (AccessDenied) when calling the ${what} operation`;

const model = (p: Plan): Outcome => {
  const existing = existingOf(p);
  const key = p.priv == "none" ? null : keyOf(p);
  const dir = dirOf(p);
  const held: readonly string[] = HELD[p.ssm];
  const missing = SECRETS_REQUIRED.filter((n) => !held.includes(n));
  const own: Record<string, string> = dir == "own" ? OWN : {};
  const valueOf = (n: string) => own[n] || HEX;
  const first = `ssm get-parameters-by-path --path /erga/${STACK}/`;
  const keyRead = key ? [`secretsmanager describe-secret --secret-id ${KEY_ARN}`] : [];
  const keyMissing = key == "empty" || key == "no-field";
  const fileAfter =
    dir == "none"
      ? null
      : dir == "fresh"
        ? missing.length
          ? { [HOST]: Object.fromEntries(missing.map((n) => [n, valueOf(n)])) }
          : null
        : {
            [HOST]: { ...OWN, ...Object.fromEntries(missing.map((n) => [n, valueOf(n)])) },
            "other.example.com": { SECRETS_KEY: "theirs" },
          };
  const boot: Outcome["boot"] =
    p.ssm == "refused"
      ? {
          threw: DENIED("GetParametersByPath"),
          written: null,
          calls: [first],
          logs: [],
          file: dir == "own" ? fileOf("own") : null,
          fileTouched: false,
          deployer: null,
        }
      : key == "refused"
        ? {
            threw: DENIED("DescribeSecret"),
            written: null,
            calls: [first, ...keyRead],
            logs: [],
            file: dir == "own" ? fileOf("own") : null,
            fileTouched: false,
            deployer: null,
          }
        : {
            threw: null,
            written: [...missing, ...(keyMissing ? ["PRIVATE_AGENT_KEY"] : [])].sort(),
            calls: [
              first,
              ...[
                ...keyRead,
                ...(keyMissing ? [`secretsmanager put-secret-value --secret-id ${KEY_ARN} --secret-string <file:${HEX}>`] : []),
                ...missing.map(
                  (n) =>
                    `ssm put-parameter --name /erga/${STACK}/${n} --type SecureString --key-id alias/erga-${STACK} --overwrite --value ${valueOf(n)}`
                ),
                "s3api head-object --bucket erga-prod-bkt --key <program>",
                "s3api head-object --bucket erga-prod-bkt --key <program>",
                "ssm describe-instance-information --filters Key=InstanceIds,Values=i-0123456789abcdef0",
                `ssm send-command --instance-ids i-0123456789abcdef0 --document-name AWS-RunShellScript <script${key ? " with mcp.app.example.com" : ""}>`,
                "ssm get-command-invocation --command-id c-1 --instance-id i-0123456789abcdef0",
                "lambda get-function-configuration --function-name erga-prod-deployer",
              ].sort(),
            ],
            logs: [
              ...(keyMissing ? [`PRIVATE_AGENT_KEY is in Secrets Manager (${KEY_ARN}).`] : []),
              "The machine's secrets and programs...",
              ...missing.map((n) => `${n} is in Parameter Store (/erga/${STACK}/${n}), encrypted with alias/erga-${STACK}.`),
              "the machine: provisioned",
              "The machine's secrets and programs: done",
              ...(p.form == "function" ? [] : ["The deployer erga-prod-deployer is up to date."]),
            ],
            file: fileAfter,
            fileTouched: dir != "none" && missing.some((n) => !own[n]),
            deployer: { present: p.form == "object", codeUpdated: false, envUpdated: false, roleUpdated: false },
          };
  const secret = "erga-gate/erga-prod/idp-secret";
  const create = `secretsmanager create-secret --name ${secret} --description Erga ${STACK}: OIDC client secret for AWS ALB --secret-string <file:s3cret> --tags Key=erga,Value=${STACK}`;
  const describe = `secretsmanager describe-secret --secret-id ${secret}`;
  const put = `secretsmanager put-secret-value --secret-id ${secret} --secret-string <file:s3cret>`;
  const oidc =
    p.oidcSecret == "created"
      ? { threw: null, calls: [create] }
      : p.oidcSecret == "refused"
        ? { threw: DENIED("CreateSecret"), calls: [create] }
        : p.oidcSecret == "deleted"
          ? { threw: null, calls: [create, describe, `secretsmanager restore-secret --secret-id ${secret}`, put] }
          : { threw: null, calls: [create, describe, put] };
  return {
    parsed: p.wrap == "broken" ? "threw" : JSON.stringify(bootstrap(p)),
    entry: wantEntry(p, existing),
    diff: wantDiff(p, existing),
    audit: {
      scope: p.oidc.scope ? "openid email" : null,
      privateAgentHost: p.priv == "none" ? null : "mcp.app.example.com",
      authorize: "https://idp.example.com/authorize",
      sessionHours: 168,
      pages: "P/S",
    },
    boot,
    oidc,
  };
};

function fileOf(dir: "own" | "fresh") {
  return dir == "own" ? { [HOST]: OWN, "other.example.com": { SECRETS_KEY: "theirs" } } : null;
}

const base: Plan = {
  wrap: "bare",
  oidc: { scope: true, end: true, logout: true, email: true },
  priv: "service",
  opts: { repo: false, branch: false, profile: "none" },
  existing: "full",
  moved: { machine: false, bucket: false, stack: false, pages: false, priv: false, sso: false },
  ssm: "none",
  key: "empty",
  dir: "fresh",
  form: "object",
  oidcSecret: "created",
};
const fixed = (name: string, over: Partial<Plan>, enters = ["bootstrapped"]) => ({ name, enters, history: { ...base, ...over } as Plan });
const moved = (k: keyof Plan["moved"]) => ({ ...base.moved, [k]: true });

defineOracle({
  id: "deploy.aws.terraform-govern",
  owns: ["deploy/hosts/aws/terraform.ts"],
  law: {
    id: "deploy.aws.terraform-govern",
    statement:
      "Terraform's outputs, bare or as erga_bootstrap's value, become the entry with the outputs always winning and the entry's repo, branch, profile, upstream, live mark and own variables kept; the diff names each moved output; the audit shape carries the OIDC endpoints, scope and private agent host; the bootstrap reads the held secrets first and stops on a refused read before any write, writes only the missing ones (from and into the secrets file when one is given, an empty value counting as none), writes the private agent's key only into an empty secret and never after a refused read, each through a 0600 file it removes, then provisions the machine and syncs the deployer; the OIDC client secret goes in through such a file, restoring a deleted one first, and any other refusal stops.",
    authority: "deploy/hosts/aws/terraform.ts; deploy/hosts/aws/terraform/outputs.tf",
  },
  arbitrary: Arbitrary.schema(Plan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    fixed: [
      fixed("full", {}),
      fixed("bare-oidc", { oidc: { scope: false, end: false, logout: false, email: false }, priv: "none" }),
      fixed("no-service", { priv: "no-service" }),
      ...(["value", "no-value", "null", "broken"] as const).map((wrap) => fixed(`wrap-${wrap}`, { wrap })),
      fixed("opts", { opts: { repo: true, branch: true, profile: "named" } }),
      fixed("default-profile", { opts: { repo: false, branch: false, profile: "default" } }),
      fixed("plain", { existing: "plain" }),
      fixed("none", { existing: "none", opts: { repo: false, branch: false, profile: "named" } }),
      ...(["machine", "bucket", "stack", "pages", "priv", "sso"] as const).map((k) => fixed(`moved-${k}`, { moved: moved(k) })),
      fixed("moved-priv-none", { moved: moved("priv"), priv: "none" }),
      fixed("ssm-refused", { ssm: "refused", dir: "own" }, ["refused"]),
      fixed("ssm-no-list", { ssm: "no-list" }),
      fixed("ssm-one", { ssm: "one", dir: "own" }),
      fixed("ssm-all", { ssm: "all" }),
      fixed("ssm-session-own", { ssm: "session", dir: "own" }),
      fixed("ssm-all-own", { ssm: "all", dir: "own" }),
      fixed("own", { dir: "own" }),
      fixed("no-dir", { dir: "none", key: "held" }),
      fixed("key-no-field", { key: "no-field" }),
      fixed("key-held", { key: "held" }),
      fixed("key-refused", { key: "refused", dir: "own" }, ["refused"]),
      fixed("function", { form: "function", key: "held" }),
      ...(["exists", "deleted", "describe-fails", "refused"] as const).map((oidcSecret) => fixed(`oidc-${oidcSecret}`, { oidcSecret })),
    ],
  },
  states: ["bootstrapped", "refused"],
  model,
  reached: (_p, _t, e) => [e.boot.threw ? "refused" : "bootstrapped"],
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (p, observe) => {
        const tmp = mkdtempSync(join(tmpdir(), "erga-terraform-govern-"));
        try {
          const parsed = (() => {
            try {
              return JSON.stringify(parseTerraformBootstrap(textOf(p)));
            } catch {
              return "threw";
            }
          })();
          const b = bootstrap(p);
          const existing = existingOf(p);
          const entry = awsEntryFromTerraform(b, {
            ...(p.opts.repo ? { repo: "github.com/example/opt" } : {}),
            ...(p.opts.branch ? { branch: "opt-branch" } : {}),
            ...(p.opts.profile == "none" ? {} : { profile: p.opts.profile == "named" ? "ops" : "default" }),
            ...(p.existing == "none" ? {} : { existing }),
          });
          const diff = terraformDiff(existing, entry);
          const shape = auditShapeFromTerraform(b, { pages: "P", sw: "S" });
          const audit = {
            scope: "scope" in shape.oidc ? (shape.oidc.scope ?? "undefined") : null,
            privateAgentHost: shape.privateAgentHost ?? null,
            authorize: shape.oidc.authorize,
            sessionHours: shape.sessionHours,
            pages: `${shape.pagesFunction}/${shape.pagesSwFunction}`,
          };

          // A secret comes from a file: it is in `tmp`, mode 0600, and named as its value's kind.
          const fromFile = (uri: string, dir: string) => {
            const path = uri.replace(/^file:\/\//, "");
            if (!path.startsWith(`${dir}/`) || (statSync(path).mode & 0o777) != 0o600) return "<not a secret file>";
            files.push(path);
            const v = readFileSync(path, "utf8");
            return `<file:${/^[0-9a-f]{64}$/.test(v) ? HEX : v}>`;
          };
          const files: string[] = [];
          const dir = dirOf(p);
          // The folder is there (.erga holds the config); "fresh" has no secrets file yet.
          const secretsDir = join(tmp, "erga");
          mkdirSync(secretsDir);
          if (dir == "own") {
            writeFileSync(join(secretsDir, "secrets.json"), JSON.stringify(fileOf("own")));
          }
          const key = p.priv == "none" ? null : keyOf(p);
          const calls: string[] = [];
          // A write answers after the machine's own steps would have run: provisioning must wait for it.
          let pending = 0;
          const later = () => {
            pending++;
            return new Promise((done) =>
              setImmediate(() => {
                pending--;
                done({});
              })
            );
          };
          const aws = (async (...args: string[]) => {
            const at = (flag: string) => args[args.indexOf(flag) + 1]!;
            const [svc, op] = args;
            if (svc == "ssm" && op == "send-command") {
              if (pending > 0) throw new Error("the machine was provisioned before its secrets and programs were in");
              const script = (JSON.parse(at("--parameters")) as { commands: string[] }).commands[0]!;
              calls.push(
                `${args.slice(0, 6).join(" ")} <script${script.includes("mcp.app.example.com") ? " with mcp.app.example.com" : ""}>`
              );
              return { Command: { CommandId: "c-1" } };
            }
            if (svc == "secretsmanager" && op == "put-secret-value") {
              calls.push(`${args.slice(0, 5).join(" ")} ${fromFile(at("--secret-string"), secretsDir)}`);
              return {};
            }
            if (svc == "s3api") {
              calls.push(`${args.slice(0, 4).join(" ")} --key <program>`);
              return later();
            }
            const call = args.join(" ").replace(/--value [0-9a-f]{64}$/, `--value ${HEX}`);
            calls.push(call);
            if (svc == "ssm" && op == "get-parameters-by-path") {
              if (p.ssm == "refused") throw new Error(DENIED("GetParametersByPath"));
              if (p.ssm == "no-list") return {};
              return { Parameters: [...HELD[p.ssm], "OTHER"].map((n) => ({ Name: `/erga/${STACK}/${n}` })) };
            }
            if (svc == "secretsmanager" && op == "describe-secret") {
              if (key == "refused") throw new Error(DENIED("DescribeSecret"));
              if (key == "no-field") return { ARN: KEY_ARN };
              return { VersionIdsToStages: key == "held" ? { v1: ["AWSCURRENT"] } : {} };
            }
            if (svc == "ssm" && op == "put-parameter") return later();
            if (svc == "ssm" && op == "describe-instance-information") return { InstanceInformationList: [{ PingStatus: "Online" }] };
            if (svc == "ssm" && op == "get-command-invocation")
              return { Status: "Success", StandardOutputContent: "one\nprovisioned\n", StandardErrorContent: "" };
            if (svc == "lambda" && op == "get-function-configuration") {
              // Called with aws alone, the bootstrap would build the real code: this deployer is not there.
              if (p.form == "function") throw new Error("An error occurred (ResourceNotFoundException): Function not found");
              return {
                CodeSha256: "JPDpPKWD5rUhDPmSQeTnOUqnjVoSBVHA3V96/Y1RZvs=",
                State: "Active",
                Environment: { Variables: { ERGA_STACK: STACK, ERGA_BUCKET: "erga-prod-bkt", ERGA_MACHINE: "i-0123456789abcdef0" } },
              };
            }
            throw new Error(`unexpected: ${args.join(" ")}`);
          }) as Aws;
          const bootEntry = {
            ...entry,
            vars: {},
            aws: { ...entry.aws, ...(key ? { privateAgent: { host: "mcp.app.example.com", key: KEY_ARN } } : { privateAgent: undefined }) },
          } as AwsEntry;
          const logs: string[] = [];
          const code = new TextEncoder().encode("exports.handler = async () => 'v1';");
          const got = await bootstrapTerraformMachine(
            bootEntry,
            (l) => logs.push(l),
            p.form == "function" ? aws : { aws, deployerCodeBytes: code, ...(dir == "none" ? {} : { dir: secretsDir }) }
          ).then(
            (r) => r,
            (e: Error) => e.message
          );
          const secretsFile = join(secretsDir, "secrets.json");
          const fileText = existsSync(secretsFile) ? readFileSync(secretsFile, "utf8") : null;
          const file = existsSync(secretsFile)
            ? JSON.parse(readFileSync(secretsFile, "utf8").replace(/"[0-9a-f]{64}"/g, `"${HEX}"`))
            : null;
          const boot: Outcome["boot"] = {
            threw: typeof got == "string" ? got : null,
            written: typeof got == "string" ? null : got.secretsWritten,
            calls: [calls[0]!, ...calls.slice(1).sort()],
            logs,
            file,
            fileTouched: fileText != (dir == "own" ? JSON.stringify(fileOf("own")) : null),
            deployer: typeof got == "string" ? null : got.deployer,
          };
          if (files.some((f) => existsSync(f))) boot.threw = "a secret's file stayed";

          const oidcCalls: string[] = [];
          const oidcDir = join(tmp, "oidc");
          mkdirSync(oidcDir);
          const cli = (async (...args: string[]) => {
            const i = args.indexOf("--secret-string");
            oidcCalls.push(
              i < 0 ? args.join(" ") : [...args.slice(0, i + 1), fromFile(args[i + 1]!, oidcDir), ...args.slice(i + 2)].join(" ")
            );
            const op = args[1];
            if (op == "create-secret") {
              if (p.oidcSecret == "refused") throw new Error(DENIED("CreateSecret"));
              if (p.oidcSecret == "exists") throw new Error("An error occurred (ResourceExistsException): the secret already exists");
              if (p.oidcSecret == "deleted")
                throw new Error("An error occurred (InvalidRequestException): the secret is scheduled for deletion");
              if (p.oidcSecret == "describe-fails") throw new Error("A secret with this name already exists");
              return {};
            }
            if (op == "describe-secret") {
              if (p.oidcSecret == "describe-fails") throw new Error(DENIED("DescribeSecret"));
              return p.oidcSecret == "deleted" ? { DeletedDate: 1765324800 } : { Name: "x" };
            }
            return {};
          }) as Aws;
          const oidcGot = await putOidcSecret(cli, STACK, "s3cret", oidcDir).then(
            () => null,
            (e: Error) => e.message
          );
          const oidc = { threw: files.some((f) => existsSync(f)) ? "a secret's file stayed" : oidcGot, calls: oidcCalls };
          observe("outcome", { parsed, entry, diff, audit, boot, oidc } satisfies Outcome);
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      },
    },
  ],
  check: (_p, trace, expected) =>
    differs("deploy.aws.terraform-govern", "outcome", trace.find((o) => o.checkpoint == "outcome")?.value, expected) ?? pass,
});
