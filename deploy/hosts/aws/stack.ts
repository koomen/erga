// An instance's stacks on AWS (deploy/hosts/aws/template.ts): setup writes the templates into .erga/aws/ from the person's
// answers, its page shows their resources, and after the person's yes a change set shows what AWS will make or
// change, and applies it (deploy/hosts/aws/setup.ts).
//
//   .erga/aws/<stack>.json          the main stack, in the instance's region
//   .erga/aws/<stack>-certs.json    CloudFront's ACM certificates, in us-east-1

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Aws, awsCli, pause, type Where } from "./cli";
import { type AwsShape, certificatesTemplate, stackTemplate, TEMPLATE_MAX } from "./template";

/** CloudFront takes certificates only from this region. */
export const CERT_REGION = "us-east-1";

export const templatesDir = (dir: string) => join(dir, "aws");
export const templatePath = (dir: string, stack: string, certs = false) => join(templatesDir(dir), `${stack}${certs ? "-certs" : ""}.json`);

/**
 * Writes the templates of `shape` into .erga/aws/. The result: the paths. A template with the gate's code (or one
 * whose pretty JSON exceeds TEMPLATE_MAX, such as ALB + PrivateLink) uses compact JSON; one still over TEMPLATE_MAX
 * fails here before AWS would refuse it.
 */
export function writeTemplates(dir: string, shape: AwsShape): string[] {
  mkdirSync(templatesDir(dir), { recursive: true });
  const alb = shape.edge.kind == "alb";
  const format = (doc: unknown) => {
    const pretty = `${JSON.stringify(doc, null, 2)}\n`;
    return Buffer.byteLength(pretty) <= TEMPLATE_MAX ? pretty : `${JSON.stringify(doc)}\n`;
  };
  const out: [string, string][] = [
    [templatePath(dir, shape.stack, true), format(certificatesTemplate(shape.stack, shape.domains, { appCert: !alb }))],
    [templatePath(dir, shape.stack), format(stackTemplate(shape))],
  ];
  for (const [path, text] of out) {
    const size = Buffer.byteLength(text);
    if (size > TEMPLATE_MAX) throw new Error(`The template ${path} is ${size} bytes: CloudFormation takes ${TEMPLATE_MAX} at most.`);
    writeFileSync(path, text);
  }
  return out.map(([p]) => p);
}

/** The region's CloudFront origin-facing prefix list: the only source the machine's firewall lets in. */
export async function cloudFrontPrefixList(aws: Aws): Promise<string> {
  const r = await aws<{ PrefixLists: { PrefixListId: string }[] }>(
    "ec2",
    "describe-managed-prefix-lists",
    "--filters",
    "Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing"
  );
  const id = r.PrefixLists[0]?.PrefixListId;
  if (!id) throw new Error("This region has no CloudFront origin-facing prefix list: pick a region where CloudFront's VPC origins work.");
  return id;
}

export interface HostedZone {
  id: string;
  name: string;
}

/** Public Route 53 hosted zones in the account (fetched once so shapeOf resolves app, pages, and privateMcp without extra calls). */
export async function hostedZones(aws: Aws): Promise<HostedZone[]> {
  const zones = (
    await aws<{ HostedZones: { Id: string; Name: string; Config: { PrivateZone: boolean } }[] }>("route53", "list-hosted-zones")
  ).HostedZones;
  return zones.filter((z) => !z.Config.PrivateZone).map((z) => ({ id: z.Id.replace("/hostedzone/", ""), name: z.Name.replace(/\.$/, "") }));
}

/** Longest matching hosted zone for `domain` from a pre-fetched zone list, or null. */
export function zoneIn(zones: readonly HostedZone[], domain: string): HostedZone | null {
  return zones.filter((z) => domain == z.name || domain.endsWith(`.${z.name}`)).sort((a, b) => b.name.length - a.name.length)[0] ?? null;
}

/** The Route 53 hosted zone of `domain` in the account (the longest that holds it), or null. */
export async function zoneOf(aws: Aws, domain: string): Promise<HostedZone | null> {
  return zoneIn(await hostedZones(aws), domain);
}

export interface StackParameter {
  value: string;
  resolved?: string;
}

export interface StackState {
  status: string | null;
  outputs: Record<string, string>;
  parameters?: Record<string, StackParameter>;
}

const AMI_ID = /^ami-[0-9a-f]{8,}$/;

/** The stack's currently running MachineImage AMI ID (ResolvedValue on legacy SSM-parameter stacks, else ParameterValue). */
export function pinnedImageOf(state?: StackState): string | null {
  const p = state?.parameters?.MachineImage;
  const id = p?.resolved || p?.value || "";
  return AMI_ID.test(id) ? id : null;
}

/** A stack as AWS has it: its status (null: no such stack), outputs, and parameters (with resolved values). */
export async function stackState(aws: Aws, stack: string): Promise<StackState> {
  const r = await aws<{
    Stacks: {
      StackStatus: string;
      Outputs?: { OutputKey: string; OutputValue: string }[];
      Parameters?: { ParameterKey: string; ParameterValue: string; ResolvedValue?: string }[];
    }[];
  }>("cloudformation", "describe-stacks", "--stack-name", stack).catch((e: Error) => {
    if (/does not exist/.test(e.message)) return null;
    throw e;
  });
  const s = r?.Stacks[0];
  return {
    status: s?.StackStatus ?? null,
    outputs: Object.fromEntries((s?.Outputs ?? []).map((o) => [o.OutputKey, o.OutputValue])),
    parameters: Object.fromEntries(
      (s?.Parameters ?? []).map((p) => [
        p.ParameterKey,
        { value: p.ParameterValue, ...(p.ResolvedValue ? { resolved: p.ResolvedValue } : {}) },
      ])
    ),
  };
}

export interface Change {
  action: string;
  resource: string;
  type: string;
  replacement?: string;
}

export interface Planned {
  stack: string;
  where: Where;
  changeSet: string | null;
  changes: Change[];
  /** Change-set type already decided from stack state during `planStack`, avoiding an extra `describe-stacks` call in `applyStack`. */
  kind?: "CREATE" | "UPDATE";
  /** Pre-change stack state read during `planStack`, returned directly by `applyStack` when `!changeSet`. */
  existing?: StackState;
}

export interface StackMigration {
  /** Which stack updates first: "certs-first" for creates/additive updates; "main-first" when retiring certs outputs still referenced by main. */
  order: "certs-first" | "main-first";
  /** Outputs currently on <stack>-certs that the new <stack>-certs template removes (e.g. GateAgents). */
  retired: string[];
  /** Outputs the new main stack needs that <stack>-certs does not yet export. */
  added: string[];
}

/**
 * Decides the safe CloudFormation update order between <stack>-certs (us-east-1) and <stack> (instance region).
 *
 * When <stack> already exists and <stack>-certs retires an output that <stack> may still reference (such as
 * AppCertificate or retired CloudFront SSO outputs), updating <stack> first detaches CloudFront's reference before
 * <stack>-certs deletes the resource. If <stack> fails and rolls back, <stack>-certs is untouched so rollback leaves
 * the instance working.
 */
export function stackMigrationOrder(o: {
  mainExists: boolean;
  existingCertOutputs: Record<string, string>;
  wantedCertOutputs: readonly string[];
  neededParams: readonly string[];
}): StackMigration {
  const existing = Object.keys(o.existingCertOutputs);
  const wanted = new Set(o.wantedCertOutputs);
  const retired = existing.filter((k) => !wanted.has(k));
  const added = o.neededParams.filter((k) => !o.existingCertOutputs[k]);
  if (o.mainExists && retired.length > 0 && added.length == 0) return { order: "main-first", retired, added };
  return { order: "certs-first", retired, added };
}

/** A stack that a failed first creation left: AWS can only delete it. */
const DEAD = new Set(["ROLLBACK_COMPLETE", "ROLLBACK_FAILED", "DELETE_FAILED"]);

/**
 * The kind of change set a stack with this status takes (null: no such stack). Trap: a change set for a new stack
 * leaves the stack in REVIEW_IN_PROGRESS, with nothing in it, until one runs: it is still new, not busy. Throws for a
 * stack that AWS can only delete, and for a busy one.
 */
export function changeSetKind(stack: string, region: string, status: string | null): "CREATE" | "UPDATE" {
  if (!status || status == "REVIEW_IN_PROGRESS") return "CREATE";
  if (DEAD.has(status))
    throw new Error(
      `The stack ${stack} (${region}) is ${status}: its first creation failed. Read why in the CloudFormation console, delete the stack, then run setup again.`
    );
  if (status.endsWith("_IN_PROGRESS")) throw new Error(`The stack ${stack} is busy (${status}). Wait, then run setup again.`);
  return "UPDATE";
}

/**
 * A change set from the template on disk to the stack: what AWS would make, change or replace. Nothing changes yet.
 * `params` are the template's parameters that come from another stack (the certificates' ARNs).
 */
export async function planStack(
  where: Where,
  stack: string,
  templateFile: string,
  params: Record<string, string> = {},
  existing?: StackState
): Promise<Planned> {
  const aws = awsCli(where);
  const state = existing ?? (await stackState(aws, stack));
  const kind = changeSetKind(stack, where.region, state.status);
  const name = `erga-${Date.now()}`;
  await aws(
    "cloudformation",
    "create-change-set",
    "--stack-name",
    stack,
    "--change-set-name",
    name,
    "--change-set-type",
    kind,
    "--template-body",
    `file://${templateFile}`,
    "--capabilities",
    "CAPABILITY_IAM",
    "--tags",
    `Key=erga,Value=${stack}`,
    ...(Object.keys(params).length
      ? ["--parameters", ...Object.entries(params).map(([k, v]) => `ParameterKey=${k},ParameterValue=${v}`)]
      : [])
  );
  for (;;) {
    const d = await aws<{
      Status: string;
      StatusReason?: string;
      Changes: { ResourceChange: { Action: string; LogicalResourceId: string; ResourceType: string; Replacement?: string } }[];
    }>("cloudformation", "describe-change-set", "--stack-name", stack, "--change-set-name", name);
    if (d.Status == "CREATE_COMPLETE")
      return {
        stack,
        where,
        changeSet: name,
        kind,
        existing: state,
        changes: d.Changes.map(({ ResourceChange: c }) => ({
          action: c.Action,
          resource: c.LogicalResourceId,
          type: c.ResourceType,
          ...(c.Replacement && c.Replacement != "False" ? { replacement: c.Replacement } : {}),
        })),
      };
    if (d.Status == "FAILED") {
      await aws("cloudformation", "delete-change-set", "--stack-name", stack, "--change-set-name", name).catch(() => {});
      if (/didn't contain changes|No updates/.test(d.StatusReason ?? ""))
        return { stack, where, changeSet: null, kind, existing: state, changes: [] };
      throw new Error(`AWS refused the template of ${stack}: ${d.StatusReason}`);
    }
    await pause(1500);
  }
}

/** The change set, as lines for the person. */
export const changeLines = (p: Planned): string[] =>
  p.changes.length
    ? p.changes.map((c) => `${c.action.padEnd(7)} ${c.resource} (${c.type})${c.replacement ? `, replaced: ${c.replacement}` : ""}`)
    : ["no change"];

/** Deletes an unexecuted CloudFormation change set (after dry-run inspection or a refused destructive update). */
export async function deleteChangeSet(where: Where, stack: string, changeSet: string): Promise<void> {
  await awsCli(where)("cloudformation", "delete-change-set", "--stack-name", stack, "--change-set-name", changeSet).catch(() => {});
}

/** Resource types where even `Replacement: Conditional` requires explicit approval before execution. */
const REPLACE_GUARD_CONDITIONAL = new Set([
  "AWS::EC2::Instance",
  "AWS::S3::Bucket",
  "AWS::KMS::Key",
  "AWS::EC2::VPC",
  "AWS::EC2::Subnet",
  "AWS::EC2::NatGateway",
  "AWS::ElasticLoadBalancingV2::LoadBalancer",
]);

/** Changes that delete or replace a resource (`Remove`, `Replacement: True`, or `Conditional` on stateful/instance types). */
export function destructiveChanges(p: Planned): Change[] {
  return p.changes.filter(
    (c) => c.action == "Remove" || c.replacement == "True" || (c.replacement == "Conditional" && REPLACE_GUARD_CONDITIONAL.has(c.type))
  );
}

/** Refuses a change set that replaces or deletes resources unless `allowReplace` is true. */
export function refuseDestructive(p: Planned, allowReplace = false): void {
  if (allowReplace) return;
  const bad = destructiveChanges(p);
  if (!bad.length) return;
  throw new Error(
    `Refusing destructive change set on ${p.stack} (${changeLines({ ...p, changes: bad }).join("; ")}): re-run with --allow-replace if you intend to replace or delete these resources.`
  );
}

/**
 * Applies a change set, and waits for the stack to finish: its state after. Throws with AWS's reason on a failure.
 * `takes`: how long the person waits, for the log.
 */
export async function applyStack(p: Planned, log: (line: string) => void, takes = "CloudFront takes 5 to 15 minutes"): Promise<StackState> {
  const aws = awsCli(p.where);
  if (!p.changeSet) return p.existing ?? stackState(aws, p.stack);
  // A CREATE change set leaves a stack in REVIEW_IN_PROGRESS until it runs.
  const creating = p.kind ? p.kind == "CREATE" : (await stackState(aws, p.stack)).status == "REVIEW_IN_PROGRESS";
  await aws("cloudformation", "execute-change-set", "--stack-name", p.stack, "--change-set-name", p.changeSet);
  log(`${p.stack}: AWS makes the changes (${takes})...`);
  let last = "";
  for (;;) {
    const s = await stackState(aws, p.stack);
    if (s.status != last) log(`${p.stack}: ${s.status}`);
    last = s.status ?? "";
    if (s.status?.endsWith("_COMPLETE") && !s.status.includes("ROLLBACK") && !s.status.endsWith("CLEANUP_COMPLETE")) return s;
    if (s.status?.includes("ROLLBACK_COMPLETE") || s.status?.endsWith("_FAILED")) {
      const events = await aws<{ StackEvents: { ResourceStatus: string; LogicalResourceId: string; ResourceStatusReason?: string }[] }>(
        "cloudformation",
        "describe-stack-events",
        "--stack-name",
        p.stack
      );
      const why = events.StackEvents.find((e) => e.ResourceStatus.endsWith("_FAILED") && e.ResourceStatusReason);
      throw new Error(
        `${p.stack} ${creating ? "was not made" : "did not change"} (${s.status}): ${why ? `${why.LogicalResourceId}: ${why.ResourceStatusReason}` : "see the CloudFormation console"}`
      );
    }
    await pause(3000);
  }
}
