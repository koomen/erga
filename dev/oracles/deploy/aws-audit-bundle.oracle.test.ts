// Oracle: per-deployment AWS edge audit bundle determinism, CloudFront JS-2.0 compliance,
// and fail-closed deployed-drift detection (`deploy/hosts/aws/audit.ts`, `gate/build.ts`).

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import {
  auditDir,
  auditProblems,
  compareAuditBundle,
  readAuditManifest,
  sha256Hex,
  verifyDeployedAuditBundle,
  writeAuditBundle,
} from "../../../deploy/hosts/aws/audit.ts";
import type { Aws } from "../../../deploy/hosts/aws/cli.ts";
import { PRIVATE_AGENT_CONF } from "../../../deploy/hosts/aws/machine.ts";
import type { AwsShape } from "../../../deploy/hosts/aws/template.ts";
import { buildPagesFunctions, FUNCTION_MAX, refused } from "../../../gate/build.ts";
import { defineOracle, differs, pass } from "../index.ts";
import "./aws-cloudfront-functions.ts";
import "./aws-template-edge.ts";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

const DOMAINS = { app: "erga.example.com", appZone: "Z1", pages: "pages.example.net", pagesZone: "Z2" };
const OIDC = {
  issuer: "https://idp.example.com",
  authorize: "https://idp.example.com/auth",
  token: "https://idp.example.com/token",
  userinfo: "https://idp.example.com/userinfo",
  clientId: "cid-1",
  secretId: "arn:aws:secretsmanager:us-west-2:1:secret:x",
};

const shapeCache = new Map<string, Promise<AwsShape>>();
function getShape(front: AuditPlan["front"]): Promise<AwsShape> {
  let pending = shapeCache.get(front);
  if (!pending) {
    pending = (async (): Promise<AwsShape> => {
      const stack = `erga-${front}`;
      const priv = front == "alb-priv" ? { host: "mcp.erga.example.com", zone: "Z1", principals: ["111122223333"] } : undefined;
      const { pages: pagesFunction, sw: pagesSwFunction } = await buildPagesFunctions({ shell: DOMAINS.app, https: true });
      if (front == "cloudfront") {
        return {
          stack,
          egress: { kind: "nat-instance" },
          domains: DOMAINS,
          edge: {
            kind: "cloudfront",
            prefixList: "pl-1234",
            pagesFunction,
            pagesSwFunction,
          },
        };
      }
      return {
        stack,
        egress: { kind: "nat-instance" },
        domains: DOMAINS,
        edge: {
          kind: "alb",
          oidc: OIDC,
          sessionHours: 168,
          pagesFunction,
          pagesSwFunction,
        },
        ...(priv ? { privateAgent: priv } : {}),
      };
    })();
    shapeCache.set(front, pending);
  }
  return pending;
}

const AuditPlan = Schema.Struct({
  front: Schema.Literals(["cloudfront", "alb", "alb-priv"]),
  tamper: Schema.Literals([
    "none",
    "live-cf-1byte",
    "live-cf-sw-1byte",
    "live-ec2-1byte",
    "live-missing-cf",
    "live-missing-cf-sw",
    "live-missing-ec2",
    "live-ec2-no-machine",
    "local-file",
    "local-sums",
    "local-manifest-hash",
    "local-missing-file",
    "local-missing-sums",
    "local-missing-manifest",
    "local-bad-json",
    "local-unit-hash-mismatch",
    "local-ec2-bad-path",
  ]),
});
type AuditPlan = typeof AuditPlan.Type;

interface AuditOutcome {
  deterministic: boolean;
  edgeValid: boolean;
  manifestFront: "cloudfront" | "alb";
  manifestHost: string;
  hasPrivateConf: boolean;
  unitIds: string[];
  ok: boolean;
  hasLocalError: boolean;
  diffKind: "none" | "drift" | "missing";
  problemsNonEmptyMatchesFail: boolean;
  checked: number;
}

function toyAudit(p: AuditPlan): AuditOutcome {
  const isAlb = p.front == "alb" || p.front == "alb-priv";
  const hasPrivateConf = p.front == "alb-priv";
  const unitIds = hasPrivateConf ? ["GatePages", "GatePagesSw", "PrivateAgentNginx"] : ["GatePages", "GatePagesSw"];
  const base: AuditOutcome = {
    deterministic: true,
    edgeValid: true,
    manifestFront: isAlb ? "alb" : "cloudfront",
    manifestHost: DOMAINS.app,
    hasPrivateConf,
    unitIds,
    ok: true,
    hasLocalError: false,
    diffKind: "none",
    problemsNonEmptyMatchesFail: true,
    checked: unitIds.length,
  };
  if (p.tamper == "none") return base;
  if (p.tamper == "live-cf-1byte" || p.tamper == "live-cf-sw-1byte") return { ...base, ok: false, diffKind: "drift" };
  if (p.tamper == "live-missing-cf" || p.tamper == "live-missing-cf-sw") return { ...base, ok: false, diffKind: "missing" };
  if (p.tamper == "live-ec2-1byte") return hasPrivateConf ? { ...base, ok: false, diffKind: "drift" } : base;
  if (p.tamper == "live-missing-ec2" || p.tamper == "live-ec2-no-machine")
    return hasPrivateConf ? { ...base, ok: false, diffKind: "missing" } : base;
  if (p.tamper == "local-ec2-bad-path") return hasPrivateConf ? { ...base, ok: false, hasLocalError: true, diffKind: "missing" } : base;
  if (p.tamper == "local-missing-manifest" || p.tamper == "local-bad-json") {
    return { ...base, ok: false, hasLocalError: true, checked: 0 };
  }
  if (p.tamper == "local-unit-hash-mismatch") return { ...base, ok: false, hasLocalError: true, diffKind: "drift" };
  return { ...base, ok: false, hasLocalError: true };
}

defineOracle<AuditPlan, AuditPlan, AuditOutcome>({
  id: "deploy.aws-audit-bundle-integrity",
  owns: ["deploy/hosts/aws/audit.ts", "gate/build.ts"],
  law: {
    id: "deploy.aws-audit-bundle-integrity",
    statement:
      "writeAuditBundle produces deterministic SHA-256 bundles with CloudFront JS-2.0 valid GatePages and GatePagesSw under 10 KB, and verifyDeployedAuditBundle/compareAuditBundle passes iff local files and live CloudFront Function code match byte-for-byte.",
    authority: "deploy/hosts/aws/audit.ts, gate/build.ts",
  },
  arbitrary: Arbitrary.schema(AuditPlan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 50,
    constructed: [
      con("clean-open-cloudfront", ["clean"], () => ({ front: "cloudfront", tamper: "none" })),
      con("clean-alb", ["clean"], () => ({ front: "alb", tamper: "none" })),
      con("clean-alb-priv", ["clean"], () => ({ front: "alb-priv", tamper: "none" })),
      con("drift-live-cf", ["drift"], () => ({ front: "alb-priv", tamper: "live-cf-1byte" })),
      con("drift-live-cf-sw", ["drift"], () => ({ front: "alb", tamper: "live-cf-sw-1byte" })),
      con("drift-live-ec2", ["drift"], () => ({ front: "alb-priv", tamper: "live-ec2-1byte" })),
      con("missing-live-cf", ["missing"], () => ({ front: "cloudfront", tamper: "live-missing-cf" })),
      con("missing-live-cf-sw", ["missing"], () => ({ front: "cloudfront", tamper: "live-missing-cf-sw" })),
      con("missing-live-ec2", ["missing"], () => ({ front: "alb-priv", tamper: "live-missing-ec2" })),
      con("missing-live-ec2-no-machine", ["missing"], () => ({ front: "alb-priv", tamper: "live-ec2-no-machine" })),
      con("tamper-local-ec2-path", ["local-error"], () => ({ front: "alb-priv", tamper: "local-ec2-bad-path" })),
      con("tamper-local-file", ["local-error"], () => ({ front: "alb-priv", tamper: "local-file" })),
      con("tamper-local-sums", ["local-error"], () => ({ front: "alb", tamper: "local-sums" })),
      con("tamper-local-manifest-hash", ["local-error"], () => ({ front: "alb", tamper: "local-manifest-hash" })),
      con("missing-local-file", ["local-error"], () => ({ front: "alb", tamper: "local-missing-file" })),
      con("missing-local-sums", ["local-error"], () => ({ front: "alb", tamper: "local-missing-sums" })),
      con("missing-local-manifest", ["local-error"], () => ({ front: "alb", tamper: "local-missing-manifest" })),
      con("corrupt-local-manifest", ["local-error"], () => ({ front: "alb", tamper: "local-bad-json" })),
      con("tamper-unit-hash", ["local-error"], () => ({ front: "alb", tamper: "local-unit-hash-mismatch" })),
    ],
  },
  states: ["clean", "drift", "missing", "local-error"],
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (p, observe) => {
        const shape = await getShape(p.front);
        const dir = mkdtempSync(join(tmpdir(), "erga-audit-oracle-"));
        try {
          const m1 = writeAuditBundle(dir, shape, "us-west-2");
          const m2 = writeAuditBundle(dir, shape, "us-west-2");
          const deterministic = m1.bundleHash == m2.bundleHash && JSON.stringify(m1) == JSON.stringify(m2);
          const bDir = auditDir(dir, shape.stack);

          let edgeValid = true;
          for (const u of m1.units) {
            const code = readFileSync(join(bDir, u.file), "utf8");
            if (u.kind == "cloudfront-function") {
              if (Buffer.byteLength(code) > FUNCTION_MAX || refused(code).length > 0) edgeValid = false;
            } else {
              if (u.minified || u.name != PRIVATE_AGENT_CONF) edgeValid = false;
            }
          }

          const liveByLogical: Record<string, string | null> = {};
          for (const u of m1.units) liveByLogical[u.logicalId] = readFileSync(join(bDir, u.file), "utf8");

          if (p.tamper == "live-cf-1byte") {
            liveByLogical.GatePages = `${liveByLogical.GatePages} `;
          } else if (p.tamper == "live-cf-sw-1byte") {
            liveByLogical.GatePagesSw = `${liveByLogical.GatePagesSw} `;
          } else if (p.tamper == "live-missing-cf") {
            liveByLogical.GatePages = null;
          } else if (p.tamper == "live-missing-cf-sw") {
            liveByLogical.GatePagesSw = null;
          } else if (p.tamper == "live-ec2-1byte") {
            const ec2 = m1.units.find((u) => u.kind == "ec2-file");
            if (ec2) liveByLogical[ec2.logicalId] = `${liveByLogical[ec2.logicalId]}# stale /oauth/refresh\n`;
          } else if (p.tamper == "live-missing-ec2") {
            const ec2 = m1.units.find((u) => u.kind == "ec2-file");
            if (ec2) liveByLogical[ec2.logicalId] = null;
          } else if (p.tamper == "local-ec2-bad-path") {
            const hasEc2 = m1.units.some((u) => u.kind == "ec2-file");
            if (hasEc2) {
              const edited = { ...m1, units: m1.units.map((u) => (u.kind == "ec2-file" ? { ...u, name: "/etc/shadow" } : u)) };
              writeFileSync(join(bDir, "manifest.json"), JSON.stringify(edited));
            }
          } else if (p.tamper == "local-file") {
            writeFileSync(join(bDir, m1.units[0]!.file), `${readFileSync(join(bDir, m1.units[0]!.file), "utf8")} `);
          } else if (p.tamper == "local-sums") {
            const badSums = `${readFileSync(join(bDir, "SHA256SUMS"), "utf8")}00  extra.js\n`;
            writeFileSync(join(bDir, "SHA256SUMS"), badSums);
            writeFileSync(join(bDir, "manifest.json"), JSON.stringify({ ...m1, bundleHash: sha256Hex(badSums) }));
          } else if (p.tamper == "local-manifest-hash") {
            writeFileSync(join(bDir, "manifest.json"), JSON.stringify({ ...m1, bundleHash: "0".repeat(64) }));
          } else if (p.tamper == "local-missing-file") {
            rmSync(join(bDir, m1.units[0]!.file));
          } else if (p.tamper == "local-missing-sums") {
            rmSync(join(bDir, "SHA256SUMS"));
          } else if (p.tamper == "local-missing-manifest") {
            rmSync(join(bDir, "manifest.json"));
          } else if (p.tamper == "local-bad-json") {
            writeFileSync(join(bDir, "manifest.json"), "{not-json");
          } else if (p.tamper == "local-unit-hash-mismatch") {
            const edited = { ...m1, units: m1.units.map((u, i) => (i == 0 ? { ...u, sha256: "f".repeat(64) } : u)) };
            writeFileSync(join(bDir, "manifest.json"), JSON.stringify(edited));
          }

          let result;
          if (p.tamper == "local-bad-json" || p.tamper == "local-missing-manifest") {
            result = await verifyDeployedAuditBundle(dir, shape.stack, (async () => ({})) as Aws, (async () => ({})) as Aws);
            const direct = compareAuditBundle(bDir, liveByLogical);
            if (direct.ok || direct.localErrors.length == 0 || direct.checked != 0) edgeValid = false;
          } else {
            const edgeAws = (async (...args: string[]) => {
              if (args[0] == "cloudfront" && args[1] == "get-function") {
                const name = args[args.indexOf("--name") + 1];
                const stageIdx = args.indexOf("--stage");
                if (stageIdx < 0 || args[stageIdx + 1] != "LIVE") throw new Error("expected --stage LIVE");
                const outFile = args[args.length - 1]!;
                const unit = m1.units.find((u) => u.name == name);
                if (!unit) throw new Error(`unexpected cloudfront function ${name}`);
                const code = liveByLogical[unit.logicalId];
                if (code == null) throw new Error("NoSuchFunctionExists");
                writeFileSync(outFile, code);
                return { ETag: "etag-1" };
              }
              throw new Error(`unexpected edgeAws ${args.join(" ")}`);
            }) as Aws;
            const mainAws = (async (...args: string[]) => {
              if (args[0] == "ssm" && args[1] == "send-command") {
                const inst = args[args.indexOf("--instance-ids") + 1];
                if (inst != "i-0123456789abcdef0") throw new Error(`unexpected instance ${inst}`);
                const params = JSON.parse(args[args.indexOf("--parameters") + 1]) as { commands: string[] };
                if (!params.commands[0]?.includes(PRIVATE_AGENT_CONF)) throw new Error("expected PRIVATE_AGENT_CONF read");
                return { Command: { CommandId: "cmd-audit-ec2" } };
              }
              if (args[0] == "ssm" && args[1] == "get-command-invocation") {
                const ec2Code = liveByLogical.PrivateAgentNginx;
                const out = ec2Code == null ? "MISSING\n" : `${Buffer.from(ec2Code, "utf8").toString("base64")}\n`;
                return { Status: "Success", StandardOutputContent: out, StandardErrorContent: "" };
              }
              throw new Error(`unexpected mainAws ${args.join(" ")}`);
            }) as Aws;

            const machine = p.tamper == "live-ec2-no-machine" ? undefined : "i-0123456789abcdef0";
            result = await verifyDeployedAuditBundle(dir, shape.stack, mainAws, edgeAws, machine);
            if (p.tamper == "none") {
              const reread = readAuditManifest(dir, shape.stack);
              if (!reread || reread.bundleHash != sha256Hex(readFileSync(join(bDir, "SHA256SUMS"), "utf8"))) edgeValid = false;
            }
          }

          const probs = auditProblems(result);
          const diffKind: AuditOutcome["diffKind"] =
            result.diffs.length == 0 ? "none" : result.diffs.some((d) => d.kind == "drift") ? "drift" : "missing";
          const state = result.ok ? "clean" : result.localErrors.length > 0 ? "local-error" : diffKind;
          observe("reach", state);
          observe("outcome", {
            deterministic,
            edgeValid,
            manifestFront: m1.front,
            manifestHost: m1.host,
            hasPrivateConf: "erga-private-agent.conf" in m1.files,
            unitIds: m1.units.map((u) => u.logicalId).sort(),
            ok: result.ok,
            hasLocalError: result.localErrors.length > 0,
            diffKind,
            problemsNonEmptyMatchesFail: result.ok ? probs.length == 0 : probs.length > 0,
            checked: result.checked,
          } satisfies AuditOutcome);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    },
  ],
  model: toyAudit,
  check: (_plan, trace, expected) =>
    differs("deploy.aws-audit-bundle-integrity", "outcome", trace.find((o) => o.checkpoint == "outcome")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches 1-byte deployed CloudFront drift",
      law: "deploy.aws-audit-bundle-integrity",
      history: "drift-live-cf",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { checkpoint: o.checkpoint, value: { ...(o.value as AuditOutcome), ok: true, diffKind: "none" } } : o
        ),
    },
    {
      name: "catches missing live CloudFront Function",
      law: "deploy.aws-audit-bundle-integrity",
      history: "missing-live-cf",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { checkpoint: o.checkpoint, value: { ...(o.value as AuditOutcome), ok: true, diffKind: "none" } } : o
        ),
    },
    {
      name: "catches live EC2 private-agent nginx drift",
      law: "deploy.aws-audit-bundle-integrity",
      history: "drift-live-ec2",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { checkpoint: o.checkpoint, value: { ...(o.value as AuditOutcome), ok: true, diffKind: "none" } } : o
        ),
    },
    {
      name: "catches local bundle tampering",
      law: "deploy.aws-audit-bundle-integrity",
      history: "tamper-local-file",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome"
            ? { checkpoint: o.checkpoint, value: { ...(o.value as AuditOutcome), ok: true, hasLocalError: false } }
            : o
        ),
    },
  ],
  determinism: true,
});
