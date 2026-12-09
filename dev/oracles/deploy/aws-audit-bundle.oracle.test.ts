// Oracle: per-deployment AWS edge audit bundle determinism, unminified guarantees, ZIP extraction,
// and fail-closed deployed-drift detection (`deploy/hosts/aws/audit.ts`, `gate/build.ts`).

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { Arbitrary, Schema } from "effect";
import {
  auditDir,
  auditProblems,
  compareAuditBundle,
  extractZipFile,
  readAuditManifest,
  sha256Hex,
  verifyDeployedAuditBundle,
  writeAuditBundle,
} from "../../../deploy/hosts/aws/audit.ts";
import type { Aws } from "../../../deploy/hosts/aws/cli.ts";
import { gateCode } from "../../../deploy/hosts/aws/gate.ts";
import { PRIVATE_AGENT_CONF } from "../../../deploy/hosts/aws/machine.ts";
import type { AwsShape } from "../../../deploy/hosts/aws/template.ts";
import { buildPagesFunction, FUNCTION_MAX, isMinified, LAMBDA_INLINE_MAX, refused } from "../../../gate/build.ts";
import { defineOracle, differs, pass } from "../index.ts";
import "./aws-cloudfront-functions.ts";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

const DOMAINS = { app: "erga.example.com", appZone: "Z1", pages: "pages.example.net", pagesZone: "Z2" };
const OIDC = {
  issuer: "https://idp.example.com",
  authorize: "https://idp.example.com/auth",
  token: "https://idp.example.com/token",
  clientId: "cid-1",
  end: "https://idp.example.com/logout",
};

/** Builds a real PKZIP archive (method 0 stored or method 8 deflated; optional data-descriptor zero local sizes, extra/comment fields). */
function makeZip(
  entries: { name: string; content: string; method: number; dataDescriptor?: boolean; extra?: Uint8Array; comment?: Uint8Array }[],
  archiveComment: Uint8Array = new Uint8Array(0)
): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const extra = e.extra ?? new Uint8Array(0);
    const comment = e.comment ?? new Uint8Array(0);
    const raw = enc.encode(e.content);
    const data = e.method == 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
    const local = new Uint8Array(30 + nameBytes.length + extra.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, e.dataDescriptor ? 0x08 : 0, true);
    lv.setUint16(8, e.method, true);
    lv.setUint32(18, e.dataDescriptor ? 0 : data.length, true);
    lv.setUint32(22, e.dataDescriptor ? 0 : raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, extra.length, true);
    local.set(nameBytes, 30);
    local.set(extra, 30 + nameBytes.length);
    local.set(data, 30 + nameBytes.length + extra.length);

    const cd = new Uint8Array(46 + nameBytes.length + extra.length + comment.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, e.dataDescriptor ? 0x08 : 0, true);
    cv.setUint16(10, e.method, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, extra.length, true);
    cv.setUint16(32, comment.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cd.set(extra, 46 + nameBytes.length);
    cd.set(comment, 46 + nameBytes.length + extra.length);

    localParts.push(local);
    cdParts.push(cd);
    offset += local.length;
  }

  const cdSize = cdParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22 + archiveComment.length);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, archiveComment.length, true);
  eocd.set(archiveComment, 22);

  const total = new Uint8Array(offset + cdSize + eocd.length);
  let p = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    total.set(part, p);
    p += part.length;
  }
  return total;
}

const shapeCache = new Map<string, Promise<AwsShape>>();
function getShape(front: AuditPlan["front"]): Promise<AwsShape> {
  let pending = shapeCache.get(front);
  if (!pending) {
    pending = (async (): Promise<AwsShape> => {
      const stack = `erga-${front}`;
      const priv =
        front == "gate-off-priv" || front == "alb-priv"
          ? { host: "mcp.erga.example.com", zone: "Z1", principals: ["111122223333"] }
          : undefined;
      if (front == "cloudfront") {
        return {
          stack,
          egress: { kind: "nat-instance" },
          domains: DOMAINS,
          edge: {
            kind: "cloudfront",
            prefixList: "pl-1234",
            pagesFunction: await buildPagesFunction({ shell: DOMAINS.app, https: true }),
          },
        };
      }
      if (front == "alb" || front == "alb-priv") {
        return {
          stack,
          egress: { kind: "nat-instance" },
          domains: DOMAINS,
          edge: {
            kind: "alb",
            oidc: {
              issuer: OIDC.issuer,
              authorize: OIDC.authorize,
              token: OIDC.token,
              userinfo: "https://idp.example.com/userinfo",
              clientId: OIDC.clientId,
              secretId: "arn:aws:secretsmanager:us-west-2:1:secret:x",
            },
            signInDays: 7,
            pagesFunction: await buildPagesFunction({ shell: DOMAINS.app, https: true }),
          },
          ...(priv ? { privateAgent: priv } : {}),
        };
      }
      const agents = front == "gate-oauth" ? "oauth" : front == "gate-bridge" ? "bridge" : "off";
      const extra = priv
        ? { privateHost: priv.host, redirects: ["https://service.example.org/cb"], trustedRedirects: ["https://service.example.org/cb"] }
        : {};
      return {
        stack,
        egress: { kind: "nat-instance" },
        domains: DOMAINS,
        edge: {
          kind: "gate",
          prefixList: "pl-1234",
          code: await gateCode(stack, DOMAINS, OIDC, "us-west-2", 14, agents, extra),
        },
        ...(priv ? { privateAgent: priv } : {}),
      };
    })();
    shapeCache.set(front, pending);
  }
  return pending;
}

const AuditPlan = Schema.Struct({
  front: Schema.Literals(["cloudfront", "gate-off", "gate-off-priv", "gate-bridge", "gate-oauth", "alb", "alb-priv"]),
  tamper: Schema.Literals([
    "none",
    "live-cf-1byte",
    "live-lambda-1byte",
    "live-ec2-1byte",
    "live-missing-cf",
    "live-missing-lambda",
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
  zipMethod: Schema.Literals(["stored", "deflated"]),
});
type AuditPlan = typeof AuditPlan.Type;

interface AuditOutcome {
  deterministic: boolean;
  unminifiedOk: boolean;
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
  const hasLambda = p.front.startsWith("gate-");
  const isAlb = p.front == "alb" || p.front == "alb-priv";
  const isPagesOnly = isAlb || p.front == "cloudfront";
  const hasPrivateConf = p.front == "gate-off-priv" || p.front == "alb-priv";
  const unitIds = [
    ...(isPagesOnly
      ? ["GatePages"]
      : p.front == "gate-oauth" || p.front == "gate-bridge"
        ? ["GateAgents", "GateEdge", "GateLambda", "GateOauthLambda", "GatePages", "GateRequest", "GateResponse"]
        : ["GateEdge", "GateLambda", "GatePages", "GateRequest", "GateResponse"]),
    ...(hasPrivateConf ? ["PrivateAgentNginx"] : []),
  ].sort();
  const base: AuditOutcome = {
    deterministic: true,
    unminifiedOk: true,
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
  if (p.tamper == "live-cf-1byte") return { ...base, ok: false, diffKind: "drift" };
  if (p.tamper == "live-missing-cf") return { ...base, ok: false, diffKind: "missing" };
  if (p.tamper == "live-lambda-1byte") return hasLambda ? { ...base, ok: false, diffKind: "drift" } : base;
  if (p.tamper == "live-missing-lambda") return hasLambda ? { ...base, ok: false, diffKind: "missing" } : base;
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
      "writeAuditBundle produces deterministic SHA-256 bundles with unminified off-mode edge code under AWS limits, and verifyDeployedAuditBundle/compareAuditBundle passes iff local files and live CloudFront/Lambda code match byte-for-byte.",
    authority: "deploy/hosts/aws/audit.ts, gate/build.ts",
  },
  arbitrary: Arbitrary.schema(AuditPlan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 50,
    constructed: [
      con("clean-gate-off-priv-deflated", ["clean"], () => ({ front: "gate-off-priv", tamper: "none", zipMethod: "deflated" })),
      con("clean-gate-oauth-stored", ["clean"], () => ({ front: "gate-oauth", tamper: "none", zipMethod: "stored" })),
      con("clean-open-cloudfront", ["clean"], () => ({ front: "cloudfront", tamper: "none", zipMethod: "deflated" })),
      con("clean-alb-priv", ["clean"], () => ({ front: "alb-priv", tamper: "none", zipMethod: "deflated" })),
      con("drift-live-cf", ["drift"], () => ({ front: "gate-off-priv", tamper: "live-cf-1byte", zipMethod: "deflated" })),
      con("drift-live-lambda", ["drift"], () => ({ front: "gate-off-priv", tamper: "live-lambda-1byte", zipMethod: "deflated" })),
      con("drift-live-ec2", ["drift"], () => ({ front: "alb-priv", tamper: "live-ec2-1byte", zipMethod: "deflated" })),
      con("missing-live-cf", ["missing"], () => ({ front: "gate-bridge", tamper: "live-missing-cf", zipMethod: "stored" })),
      con("missing-live-lambda", ["missing"], () => ({ front: "gate-off", tamper: "live-missing-lambda", zipMethod: "deflated" })),
      con("missing-live-ec2", ["missing"], () => ({ front: "gate-off-priv", tamper: "live-missing-ec2", zipMethod: "deflated" })),
      con("missing-live-ec2-no-machine", ["missing"], () => ({
        front: "alb-priv",
        tamper: "live-ec2-no-machine",
        zipMethod: "deflated",
      })),
      con("tamper-local-ec2-path", ["local-error"], () => ({ front: "alb-priv", tamper: "local-ec2-bad-path", zipMethod: "deflated" })),
      con("tamper-local-file", ["local-error"], () => ({ front: "gate-off-priv", tamper: "local-file", zipMethod: "deflated" })),
      con("tamper-local-sums", ["local-error"], () => ({ front: "gate-off", tamper: "local-sums", zipMethod: "stored" })),
      con("tamper-local-manifest-hash", ["local-error"], () => ({
        front: "gate-off",
        tamper: "local-manifest-hash",
        zipMethod: "stored",
      })),
      con("missing-local-file", ["local-error"], () => ({ front: "gate-off", tamper: "local-missing-file", zipMethod: "stored" })),
      con("missing-local-sums", ["local-error"], () => ({ front: "gate-off", tamper: "local-missing-sums", zipMethod: "stored" })),
      con("missing-local-manifest", ["local-error"], () => ({ front: "gate-off", tamper: "local-missing-manifest", zipMethod: "stored" })),
      con("corrupt-local-manifest", ["local-error"], () => ({ front: "gate-off", tamper: "local-bad-json", zipMethod: "stored" })),
      con("tamper-unit-hash", ["local-error"], () => ({
        front: "gate-off",
        tamper: "local-unit-hash-mismatch",
        zipMethod: "stored",
      })),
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
          // Determinism: two consecutive writes produce identical bundleHash and manifest.
          const m1 = writeAuditBundle(dir, shape, "us-west-2");
          const m2 = writeAuditBundle(dir, shape, "us-west-2");
          const deterministic = m1.bundleHash == m2.bundleHash && JSON.stringify(m1) == JSON.stringify(m2);
          const bDir = auditDir(dir, shape.stack);

          // Unminified & syntax guarantee for off-mode edge functions and callback Lambda.
          let unminifiedOk = true;
          for (const u of m1.units) {
            const code = readFileSync(join(bDir, u.file), "utf8");
            if (u.kind == "cloudfront-function") {
              if (Buffer.byteLength(code) > FUNCTION_MAX || refused(code).length > 0) unminifiedOk = false;
              if (u.logicalId != "GatePages" && (p.front == "gate-off" || p.front == "gate-off-priv")) {
                if (u.minified || isMinified(code)) unminifiedOk = false;
              }
            } else if (u.kind == "lambda") {
              if (code.length > LAMBDA_INLINE_MAX) unminifiedOk = false;
              if (u.logicalId == "GateLambda" && (u.minified || isMinified(code))) unminifiedOk = false;
            } else {
              if (u.minified || u.name != PRIVATE_AGENT_CONF) unminifiedOk = false;
            }
          }

          // Prepare live AWS code map (verbatim from bundle, then apply live tamper if requested).
          const liveByLogical: Record<string, string | null> = {};
          for (const u of m1.units) liveByLogical[u.logicalId] = readFileSync(join(bDir, u.file), "utf8");

          if (p.tamper == "live-cf-1byte") {
            const firstCf = m1.units.find((u) => u.kind == "cloudfront-function")!;
            liveByLogical[firstCf.logicalId] = `${liveByLogical[firstCf.logicalId]} `;
          } else if (p.tamper == "live-missing-cf") {
            const firstCf = m1.units.find((u) => u.kind == "cloudfront-function")!;
            liveByLogical[firstCf.logicalId] = null;
          } else if (p.tamper == "live-lambda-1byte") {
            const lam = m1.units.find((u) => u.kind == "lambda");
            if (lam) liveByLogical[lam.logicalId] = `${liveByLogical[lam.logicalId]}\n// drift`;
          } else if (p.tamper == "live-missing-lambda") {
            const lam = m1.units.find((u) => u.kind == "lambda");
            if (lam) liveByLogical[lam.logicalId] = null;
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
            writeFileSync(join(bDir, m1.units[0].file), `${readFileSync(join(bDir, m1.units[0].file), "utf8")} `);
          } else if (p.tamper == "local-sums") {
            const badSums = `${readFileSync(join(bDir, "SHA256SUMS"), "utf8")}00  extra.js\n`;
            writeFileSync(join(bDir, "SHA256SUMS"), badSums);
            // Update manifest.bundleHash to match badSums so only the SHA256SUMS vs manifest.files check catches it.
            writeFileSync(join(bDir, "manifest.json"), JSON.stringify({ ...m1, bundleHash: sha256Hex(badSums) }));
          } else if (p.tamper == "local-manifest-hash") {
            const edited = { ...m1, bundleHash: "0".repeat(64) };
            writeFileSync(join(bDir, "manifest.json"), JSON.stringify(edited));
          } else if (p.tamper == "local-missing-file") {
            rmSync(join(bDir, m1.units[0].file));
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

          // For live/clean scenarios, run the full AWS reader + ZIP extractor (`verifyDeployedAuditBundle`);
          // for local manifest corruption, test `compareAuditBundle` directly too.
          let result;
          if (p.tamper == "local-bad-json" || p.tamper == "local-missing-manifest") {
            result = await verifyDeployedAuditBundle(dir, shape.stack, (async () => ({})) as Aws, (async () => ({})) as Aws);
            // Also verify compareAuditBundle directly on missing/corrupt manifest.
            const direct = compareAuditBundle(bDir, liveByLogical);
            if (direct.ok || direct.localErrors.length == 0 || direct.checked != 0) unminifiedOk = false;
          } else {
            const method: 0 | 8 = p.zipMethod == "deflated" ? 8 : 0;
            const zipUrls = new Map<string, Uint8Array>();
            const edgeAws = (async (...args: string[]) => {
              if (args[0] == "cloudfront" && args[1] == "get-function") {
                const name = args[args.indexOf("--name") + 1];
                const stageIdx = args.indexOf("--stage");
                if (stageIdx < 0 || args[stageIdx + 1] != "LIVE") throw new Error("expected --stage LIVE");
                const outFile = args[args.length - 1];
                const unit = m1.units.find((u) => u.kind == "cloudfront-function" && u.name == name);
                if (!unit) throw new Error(`unexpected cloudfront function ${name}`);
                const code = liveByLogical[unit.logicalId];
                if (code == null) throw new Error("NoSuchFunctionExists");
                writeFileSync(outFile, code);
                return { ETag: "etag-1" };
              }
              throw new Error(`unexpected edgeAws ${args.join(" ")}`);
            }) as Aws;
            const mainAws = (async (...args: string[]) => {
              if (args[0] == "cloudformation" && args[1] == "describe-stack-resource") {
                const stackIdx = args.indexOf("--stack-name");
                const logicalId = args[args.indexOf("--logical-resource-id") + 1];
                const unit = m1.units.find((u) => u.kind == "lambda" && u.logicalId == logicalId);
                if (!unit || stackIdx < 0 || args[stackIdx + 1] != unit.stack)
                  throw new Error(`unexpected lambda stack/resource ${args.join(" ")}`);
                if (liveByLogical[logicalId] == null) throw new Error("Resource does not exist");
                return { StackResourceDetail: { PhysicalResourceId: `phys-${logicalId}` } };
              }
              if (args[0] == "lambda" && args[1] == "get-function") {
                const fnName = args[args.indexOf("--function-name") + 1];
                const logicalId = fnName.replace(/^phys-/, "");
                const code = liveByLogical[logicalId]!;
                const url = `https://lambda-zip.example.net/${logicalId}.zip`;
                zipUrls.set(
                  url,
                  makeZip(
                    [
                      {
                        name: "README.txt",
                        content: "decoy",
                        method: 0,
                        extra: new Uint8Array([1, 2, 3, 4]),
                        comment: new Uint8Array([9, 8]),
                      },
                      {
                        name: "index.js",
                        content: code,
                        method,
                        dataDescriptor: method == 8,
                        extra: new Uint8Array([5, 6]),
                      },
                    ],
                    new Uint8Array([0x65, 0x72, 0x67, 0x61])
                  )
                );
                return { Code: { Location: url } };
              }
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
            const fakeFetch = (async (input: RequestInfo | URL) => {
              const bytes = zipUrls.get(String(input));
              if (!bytes) return new Response("not found", { status: 404 });
              // Also verify extractZipFile rejects bad/unsupported/missing entries while reading valid index.js.
              if (extractZipFile(bytes, "index.js") == null) throw new Error("extractZipFile failed");
              if (extractZipFile(bytes, "absent.js") != null) throw new Error("extractZipFile matched absent entry");
              if (extractZipFile(bytes.subarray(0, 10), "index.js") != null) throw new Error("extractZipFile accepted truncated zip");
              const badMethod = makeZip([{ name: "index.js", content: "x", method: 99 }]);
              if (extractZipFile(badMethod, "index.js") != null) throw new Error("extractZipFile accepted unsupported method");
              return new Response(bytes as BodyInit, { status: 200 });
            }) as typeof fetch;

            const machine = p.tamper == "live-ec2-no-machine" ? undefined : "i-0123456789abcdef0";
            result = await verifyDeployedAuditBundle(dir, shape.stack, mainAws, edgeAws, fakeFetch, machine);
            // Sanity: readAuditManifest matches sha256Hex on clean runs.
            if (p.tamper == "none") {
              const reread = readAuditManifest(dir, shape.stack);
              if (!reread || reread.bundleHash != sha256Hex(readFileSync(join(bDir, "SHA256SUMS"), "utf8"))) unminifiedOk = false;
            }
          }

          const probs = auditProblems(result);
          const diffKind: AuditOutcome["diffKind"] =
            result.diffs.length == 0 ? "none" : result.diffs.some((d) => d.kind == "drift") ? "drift" : "missing";
          const state = result.ok ? "clean" : result.localErrors.length > 0 ? "local-error" : diffKind;
          observe("reach", state);
          observe("outcome", {
            deterministic,
            unminifiedOk,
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
      name: "catches 1-byte deployed Lambda drift",
      law: "deploy.aws-audit-bundle-integrity",
      history: "drift-live-lambda",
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
