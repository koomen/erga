// Oracle: `bun erga audit` on AWS reads each unit of the edge on its own (`deploy/hosts/aws/audit.ts` auditInstance,
// readDeployedEdgeCode, bundleFacts). A refused read of one unit (a CloudFront Function, the firewall group, the
// listeners or their rules, the private agent's nginx conf) is that unit's "could not be read" fact, and the audit
// goes on to the rest, as every other read does; a missing or broken audit bundle gives every unit of the instance its
// own unread fact; and when the audit's Systems Manager document is missing, the run says to apply audit.tf, whatever
// the instance's shape. Why a law: an audit that stops on one refusal shows no facts and no evidence at all, so a
// reviewer cannot see which part of the deployment holds.
//
// The world: the stack's own live answers (aws-audit-world.ts) through a fake aws; every read the edge does not need
// is refused (readObserved turns those into unread facts of its own, which this law does not judge).
//
// Strength: of the faults planted in the lines it guards in deploy/hosts/aws/audit.ts (readDeployedEdgeCode,
// readOnMachine, bundleFacts, auditInstance: --lines 630-686,746-747,863-886,916-946), 96 of 113 are caught (85%).
// The rest of audit.ts is the bundle's and the posture's (aws-audit-bundle, aws-audit-posture).
// Survivors: 17.
//   - 6 change only which reads run or where they work: needsResources and its four kinds (638 x4) and its use (641):
//     resolving the resources for a bundle with no network unit reads nothing it judges; the temp folder's name (639).
//   - 6 remove a guard whose crash the unit's own catch turns into the same unread value: no machine or another conf
//     (650 x2: every AWS entry names its machine), no resolved id (656 x2), no group (665), no listeners (668).
//   - 2 of the same kind: sg.IpPermissions ?? [] (665: AWS always sends the list) and the encoding "utf8" (647: the
//     hash of the bytes is the same).
//   - 2 in the text of a fact that holds: the local errors' separator (870) and the bundle fact's expected "intact"
//     (871; the posture law reads that text).
//   - 1 the temp folder's removal (684: recursive or not, nothing the audit shows).

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import type { AwsEntry } from "../../../deploy/cli/config.ts";
import { UNREAD } from "../../../deploy/audit.ts";
import { auditDir, auditInstance, writeAuditBundle } from "../../../deploy/hosts/aws/audit.ts";
import type { Aws } from "../../../deploy/hosts/aws/cli.ts";
import { privateAgentNginxConf } from "../../../deploy/hosts/aws/machine.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { getShape, makeLiveInfraFromShape, OIDC } from "./aws-audit-world.ts";

const READS = ["GatePages", "GatePagesSw", "nginx", "instance", "alb", "firewall", "listeners", "rules"] as const;
type Read = (typeof READS)[number];
/** What AWS gives one read: its answer, a refusal, or nothing there (not found, an empty list, the conf MISSING). */
const Answer = Schema.Literals(["answer", "refused", "gone"]);
type Answer = typeof Answer.Type;

const Plan = Schema.Struct({
  front: Schema.Literals(["alb", "alb-priv"]),
  bundle: Schema.Literals(["good", "no-manifest", "bad-manifest"]),
  document: Schema.Literals(["present", "missing"]),
  reads: Schema.Struct(Object.fromEntries(READS.map((r) => [r, Answer])) as Record<Read, typeof Answer>),
});
type Plan = typeof Plan.Type;

type Unit = readonly [id: string, group: string, state: "ok" | "unread" | "wrong", expected: "sha" | "named" | "other"];
interface Outcome {
  threw: string | null;
  units: Unit[];
  bundle: readonly [group: string, intact: boolean] | null;
  hint: boolean;
}

const ALB_ARN = "arn:aws:elasticloadbalancing:us-west-2:1:loadbalancer/app/erga/abc";
const MACHINE = "i-0123456789abcdef0";
const HINT = "apply the Terraform module (audit.tf)";

const model = (p: Plan): Outcome => {
  const r = p.reads;
  const ok = (...reads: Read[]) => reads.every((x) => r[x] == "answer");
  const firewall = !ok("instance", "firewall") ? "unread" : ok("alb") ? "ok" : "wrong";
  const listeners = !ok("alb", "listeners") || r.rules == "refused" ? "unread" : r.rules == "gone" ? "wrong" : "ok";
  const states: [string, Unit[2]][] = [
    ["edge.GatePages", ok("GatePages") ? "ok" : "unread"],
    ["edge.GatePagesSw", ok("GatePagesSw") ? "ok" : "unread"],
    ...(p.front == "alb-priv"
      ? [["edge.PrivateAgentNginx", ok("nginx") && p.document == "present" ? "ok" : "unread"] as [string, Unit[2]]]
      : []),
    ["network.Firewall", firewall],
    ["network.AlbListeners", listeners],
  ];
  const good = p.bundle == "good";
  return {
    threw: null,
    units: states.map(([id, state]) => [id, id.split(".")[0]!, good ? state : "unread", good ? "sha" : "named"] as const),
    bundle: ["edge", good],
    hint: p.document == "missing",
  };
};

const entryOf = (priv: boolean, stack: string): AwsEntry => ({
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
    ...(priv ? { privateAgent: { host: "mcp.erga.example.com", key: "arn:aws:secretsmanager:us-west-2:1:secret:K" } } : {}),
  },
  vars: { SSO: JSON.stringify({ alb: { signer: ALB_ARN, issuer: OIDC.issuer, client: OIDC.clientId, hours: 168 } }) },
});

const plan = (
  front: Plan["front"],
  over: Partial<Omit<Plan, "front" | "reads">> = {},
  reads: Partial<Record<Read, Answer>> = {}
): Plan => ({
  front,
  bundle: "good",
  document: "present",
  ...over,
  reads: { ...(Object.fromEntries(READS.map((x) => [x, "answer"])) as Record<Read, Answer>), ...reads },
});

const fixed = (name: string, enters: string[], history: Plan) => ({ name, enters, history });

defineOracle({
  id: "deploy.aws-audit-units",
  owns: ["deploy/hosts/aws/audit.ts"],
  law: {
    id: "deploy.aws-audit-units",
    statement:
      "auditInstance never stops on one unit: a refused read of a CloudFront Function, the firewall group, the listeners, their rules or the private agent's nginx conf is that unit's unread fact while every other unit is still judged; a missing or broken audit bundle gives each unit of the instance its unread fact; and a missing audit document always brings the hint to apply audit.tf.",
    authority: "deploy/hosts/aws/audit.ts, deploy/audit.ts",
  },
  arbitrary: Arbitrary.schema(Plan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      fixed("clean-alb", ["all-read"], plan("alb")),
      fixed("clean-alb-priv", ["all-read"], plan("alb-priv")),
      ...READS.flatMap((r) =>
        (["refused", "gone"] as const).map((a) => fixed(`${a}-${r}`, ["some-unread"], plan("alb-priv", {}, { [r]: a })))
      ),
      fixed("document-missing-alb", ["all-read"], plan("alb", { document: "missing" })),
      fixed("document-missing-priv", ["some-unread"], plan("alb-priv", { document: "missing" })),
      fixed("no-manifest", ["some-unread"], plan("alb-priv", { bundle: "no-manifest" })),
      fixed("bad-manifest", ["some-unread"], plan("alb", { bundle: "bad-manifest" })),
    ],
  },
  states: ["all-read", "some-unread"],
  model,
  reached: (_p, _t, e) => [e.units.every((u) => u[2] == "ok") ? "all-read" : "some-unread"],
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (p, observe) => {
        const shape = await getShape(p.front);
        const infra = makeLiveInfraFromShape(shape);
        const dir = mkdtempSync(join(tmpdir(), "erga-audit-units-"));
        try {
          const manifest = writeAuditBundle(dir, shape, "us-west-2");
          const mPath = join(auditDir(dir, shape.stack), "manifest.json");
          if (p.bundle == "no-manifest") rmSync(mPath);
          if (p.bundle == "bad-manifest") writeFileSync(mPath, "{");
          const r = p.reads;
          const denied = (what: string) => new Error(`An error occurred (AccessDenied) when calling ${what}`);
          const strange = (args: string[]) => new Error(`An error occurred (InvalidParameterValue): ${args.join(" ")}`);
          const edgeAws = (async (...args: string[]) => {
            const unit = manifest.units.find((u) => u.name == args[3]);
            if (args.length != 7 || args.slice(0, 3).join(" ") != "cloudfront get-function --name" || !unit) throw strange(args);
            if (args[4] != "--stage" || args[5] != "LIVE") throw strange(args);
            const a = r[unit.logicalId as Read];
            if (a == "refused") throw denied("GetFunction");
            if (a == "gone") throw new Error("An error occurred (NoSuchFunctionExists) when calling GetFunction");
            writeFileSync(args[6]!, unit.logicalId == "GatePages" ? shape.pagesFunction : shape.pagesSwFunction);
            return { ETag: "e" };
          }) as Aws;
          const commands: string[] = [];
          const mainAws = (async (...args: string[]) => {
            const [svc, op] = args;
            const at = (flag: string, value: string | undefined) => {
              if (args[2] != flag || args[3] != value) throw strange(args);
            };
            if (svc == "ssm" && op == "send-command") {
              if (p.document == "missing") throw new Error("An error occurred (InvalidDocument) when calling SendCommand");
              const read = (JSON.parse(args[args.indexOf("--parameters") + 1]!) as { read: string[] }).read[0]!;
              if (read != "private-agent-conf" || r.nginx == "refused") throw denied("SendCommand");
              commands.push(read);
              return { Command: { CommandId: `cmd-${commands.length}` } };
            }
            if (svc == "ssm" && op == "get-command-invocation") {
              const conf = Buffer.from(privateAgentNginxConf(shape.privateAgentHost ?? "")).toString("base64");
              return { Status: "Success", StandardOutputContent: `${r.nginx == "gone" ? "MISSING" : conf}\n`, StandardErrorContent: "" };
            }
            if (svc == "ec2" && op == "describe-instances") {
              if (r.instance == "refused") throw denied("DescribeInstances");
              return { Reservations: r.instance == "gone" ? [] : [{ Instances: [{ SecurityGroups: [{ GroupId: "sg-fw-1111" }] }] }] };
            }
            if (svc == "ec2" && op == "describe-security-groups") {
              if (args.includes("--filters")) return { SecurityGroups: p.front == "alb-priv" ? [{ GroupId: "sg-nlb-3333" }] : [] };
              at("--group-ids", "sg-fw-1111");
              if (r.firewall == "refused") throw denied("DescribeSecurityGroups");
              return { SecurityGroups: r.firewall == "gone" ? [] : [{ IpPermissions: infra.ipPermissions }] };
            }
            if (svc == "elbv2" && op == "describe-load-balancers") {
              if (r.alb == "refused") throw denied("DescribeLoadBalancers");
              return { LoadBalancers: r.alb == "gone" ? [] : [{ LoadBalancerArn: ALB_ARN, SecurityGroups: ["sg-alb-2222"] }] };
            }
            if (svc == "elbv2" && op == "describe-target-groups")
              return { TargetGroups: [{ TargetGroupArn: infra.physByLogical.get("TargetGroup") }] };
            if (svc == "elbv2" && op == "describe-listeners") {
              at("--load-balancer-arn", ALB_ARN);
              if (r.listeners == "refused") throw denied("DescribeListeners");
              return r.listeners == "gone" ? {} : { Listeners: infra.listeners };
            }
            if (svc == "elbv2" && op == "describe-rules") {
              at("--listener-arn", args[3]);
              if (!infra.rulesByArn.has(args[3]!)) throw strange(args);
              if (r.rules == "refused") throw denied("DescribeRules");
              return r.rules == "gone" ? {} : { Rules: infra.rulesByArn.get(args[3]!) };
            }
            throw denied(args.join(" "));
          }) as Aws;
          const outside = {
            github: async () => null,
            resolve: async () => [],
            request: async () => {
              throw new Error("ECONNREFUSED");
            },
          };
          const got = await auditInstance(entryOf(p.front == "alb-priv", shape.stack), dir, mainAws, edgeAws, outside).then(
            (run) => run,
            (e: Error) => e.message
          );
          const UNITS = /^(edge|network)\.(GatePages|GatePagesSw|PrivateAgentNginx|Firewall|AlbListeners|units)$/;
          const out: Outcome =
            typeof got == "string"
              ? { threw: got, units: [], bundle: null, hint: got.includes(HINT) }
              : {
                  threw: null,
                  units: got.facts
                    .filter((f) => UNITS.test(f.id))
                    .map(
                      (f) =>
                        [
                          f.id,
                          f.group,
                          f.ok ? "ok" : f.observed == UNREAD ? "unread" : "wrong",
                          /^[0-9a-f]{64}$/.test(f.expected) ? "sha" : f.expected && f.expected != UNREAD ? "named" : "other",
                        ] as const
                    ),
                  bundle: (([f]) => (f ? ([f.group, f.observed == "intact" && f.ok] as const) : null))(
                    got.facts.filter((f) => f.id == "edge.setup-bundle")
                  ),
                  hint: got.hints.some((h) => h.includes(HINT)),
                };
          observe("outcome", out);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    },
  ],
  check: (_p, trace, expected) =>
    differs("deploy.aws-audit-units", "outcome", trace.find((o) => o.checkpoint == "outcome")?.value, expected) ?? pass,
});
