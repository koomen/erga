// Per-deployment AWS edge audit bundle (.erga/aws/<stack>-audit/) and live deployed-code drift check:
//   - writes verbatim deployed edge JS (`GatePages` + `GatePagesSw` + optional private nginx conf),
//     a `sha256sum -c`-compatible SHA256SUMS, and a deterministic manifest.json with one top-level `bundleHash`;
//   - `compareAuditBundle` checks both local bundle integrity and live AWS code byte-for-byte (failing on any drift);
//   - `readDeployedEdgeCode` fetches CloudFront LIVE functions (`cloudfront get-function`) and live EC2 private-agent
//     nginx config via SSM (`readPrivateAgentNginxScript`).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Schema from "effect/Schema";
import type { Aws } from "./cli";
import { onMachine, PRIVATE_AGENT_CONF, privateAgentNginxConf, readPrivateAgentNginxScript } from "./machine";
import { templatesDir } from "./stack";
import type { AwsShape } from "./template";

const isMinified = (code: string) => code.trim().split("\n").length <= 10;

const AuditUnitSchema = Schema.Struct({
  file: Schema.String,
  kind: Schema.Literals(["cloudfront-function", "ec2-file"]),
  logicalId: Schema.String,
  name: Schema.optionalKey(Schema.String),
  stack: Schema.String,
  region: Schema.String,
  sha256: Schema.String,
  bytes: Schema.Number,
  minified: Schema.Boolean,
});
export type AuditUnit = typeof AuditUnitSchema.Type;

const AuditManifestSchema = Schema.Struct({
  version: Schema.Literal(1),
  stack: Schema.String,
  host: Schema.String,
  region: Schema.String,
  front: Schema.Literals(["cloudfront", "alb"]),
  bundleHash: Schema.String,
  units: Schema.Array(AuditUnitSchema),
  files: Schema.Record(Schema.String, Schema.String),
});
export type AuditManifest = typeof AuditManifestSchema.Type;

export interface AuditDiff {
  logicalId: string;
  file: string;
  kind: "missing" | "drift";
  expected: string;
  actual: string | null;
  expectedBytes: number;
  actualBytes?: number;
}

export interface AuditCheckResult {
  ok: boolean;
  bundleDir: string;
  bundleHash: string;
  checked: number;
  localErrors: string[];
  diffs: AuditDiff[];
}

export const auditDir = (dir: string, stack: string) => join(templatesDir(dir), `${stack}-audit`);
export const manifestPath = (dir: string, stack: string) => join(auditDir(dir, stack), "manifest.json");
export const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/** Deterministic `sha256sum -c` lines sorted by filename. */
export const formatChecksums = (files: Record<string, string>) =>
  `${Object.keys(files)
    .sort()
    .map((name) => `${files[name]}  ${name}`)
    .join("\n")}\n`;

/**
 * Writes the per-deployment audit bundle for `shape` into `.erga/aws/<stack>-audit/`.
 * Every deployed CloudFront Function is written verbatim alongside `SHA256SUMS` and `manifest.json`.
 */
export function writeAuditBundle(dir: string, shape: AwsShape, region: string): AuditManifest {
  const outDir = auditDir(dir, shape.stack);
  const units: AuditUnit[] = [];
  const contents: Record<string, string> = {};

  const addUnit = (
    file: string,
    code: string,
    meta: { kind: "cloudfront-function" | "ec2-file"; logicalId: string; name: string; stack: string; region: string }
  ) => {
    contents[file] = code;
    units.push({
      file,
      kind: meta.kind,
      logicalId: meta.logicalId,
      name: meta.name,
      stack: meta.stack,
      region: meta.region,
      sha256: sha256Hex(code),
      bytes: Buffer.byteLength(code),
      minified: isMinified(code),
    });
  };

  addUnit("GatePages.js", shape.edge.pagesFunction, {
    kind: "cloudfront-function",
    logicalId: "GatePages",
    name: `${shape.stack}-pages`,
    stack: shape.stack,
    region,
  });

  addUnit("GatePagesSw.js", shape.edge.pagesSwFunction, {
    kind: "cloudfront-function",
    logicalId: "GatePagesSw",
    name: `${shape.stack}-pages-sw`,
    stack: shape.stack,
    region,
  });

  if (shape.privateAgent) {
    addUnit("erga-private-agent.conf", privateAgentNginxConf(shape.privateAgent.host), {
      kind: "ec2-file",
      logicalId: "PrivateAgentNginx",
      name: PRIVATE_AGENT_CONF,
      stack: shape.stack,
      region,
    });
  }

  const files: Record<string, string> = {};
  for (const name of Object.keys(contents).sort()) files[name] = sha256Hex(contents[name]);
  const sums = formatChecksums(files);
  const bundleHash = sha256Hex(sums);

  const manifest: AuditManifest = {
    version: 1,
    stack: shape.stack,
    host: shape.domains.app,
    region,
    front: shape.edge.kind == "alb" ? "alb" : "cloudfront",
    bundleHash,
    units,
    files,
  };

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const [name, text] of Object.entries(contents)) writeFileSync(join(outDir, name), text);
  writeFileSync(join(outDir, "SHA256SUMS"), sums);
  writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Reads and validates `.erga/aws/<stack>-audit/manifest.json`, or returns null when no bundle exists on disk. */
export function readAuditManifest(dir: string, stack: string): AuditManifest | null {
  const path = manifestPath(dir, stack);
  if (!existsSync(path)) return null;
  return Schema.decodeUnknownSync(AuditManifestSchema)(JSON.parse(readFileSync(path, "utf8")));
}

/**
 * Verifies local bundle integrity (manifest, SHA256SUMS, and every file on disk) and compares each deployed AWS edge
 * unit against its verbatim bundle file. Fails on any missing file, local tamper, missing live resource, or 1-byte drift.
 */
export function compareAuditBundle(bundleDir: string, liveCode: Record<string, string | null>): AuditCheckResult {
  const localErrors: string[] = [];
  const diffs: AuditDiff[] = [];
  const mPath = join(bundleDir, "manifest.json");
  if (!existsSync(mPath)) {
    return { ok: false, bundleDir, bundleHash: "", checked: 0, localErrors: [`missing ${mPath}`], diffs: [] };
  }
  let manifest: AuditManifest;
  try {
    manifest = Schema.decodeUnknownSync(AuditManifestSchema)(JSON.parse(readFileSync(mPath, "utf8")));
  } catch (e) {
    return {
      ok: false,
      bundleDir,
      bundleHash: "",
      checked: 0,
      localErrors: [`invalid manifest.json: ${(e as Error).message}`],
      diffs: [],
    };
  }

  const sumsPath = join(bundleDir, "SHA256SUMS");
  if (!existsSync(sumsPath)) {
    localErrors.push("missing SHA256SUMS");
  } else {
    const sums = readFileSync(sumsPath, "utf8");
    const expectedSums = formatChecksums(manifest.files);
    if (sums != expectedSums) localErrors.push("SHA256SUMS does not match manifest.files");
    const actualBundleHash = sha256Hex(sums);
    if (actualBundleHash != manifest.bundleHash)
      localErrors.push(`bundleHash mismatch (manifest ${manifest.bundleHash.slice(0, 12)}, SHA256SUMS ${actualBundleHash.slice(0, 12)})`);
  }

  for (const [file, wantHash] of Object.entries(manifest.files)) {
    const fPath = join(bundleDir, file);
    if (!existsSync(fPath)) {
      localErrors.push(`missing bundle file ${file}`);
      continue;
    }
    const gotHash = sha256Hex(readFileSync(fPath, "utf8"));
    if (gotHash != wantHash) localErrors.push(`local bundle file ${file} changed (${gotHash.slice(0, 12)} != ${wantHash.slice(0, 12)})`);
  }

  for (const unit of manifest.units) {
    if (manifest.files[unit.file] != unit.sha256)
      localErrors.push(`manifest unit ${unit.logicalId} hash disagrees with manifest.files[${unit.file}]`);
    if (unit.kind == "ec2-file" && unit.name != PRIVATE_AGENT_CONF)
      localErrors.push(`manifest unit ${unit.logicalId} names unexpected EC2 path ${unit.name ?? ""}`);
    const live = Object.hasOwn(liveCode, unit.logicalId) ? liveCode[unit.logicalId] : null;
    if (live == null) {
      diffs.push({
        logicalId: unit.logicalId,
        file: unit.file,
        kind: "missing",
        expected: unit.sha256,
        actual: null,
        expectedBytes: unit.bytes,
      });
      continue;
    }
    const liveHash = sha256Hex(live);
    if (liveHash != unit.sha256) {
      diffs.push({
        logicalId: unit.logicalId,
        file: unit.file,
        kind: "drift",
        expected: unit.sha256,
        actual: liveHash,
        expectedBytes: unit.bytes,
        actualBytes: Buffer.byteLength(live),
      });
    }
  }

  return {
    ok: localErrors.length == 0 && diffs.length == 0,
    bundleDir,
    bundleHash: manifest.bundleHash,
    checked: manifest.units.length,
    localErrors,
    diffs,
  };
}

/** Fetches live deployed code for every unit in `manifest` (CloudFront LIVE functions and EC2 nginx config via SSM). */
export async function readDeployedEdgeCode(
  mainAws: Aws,
  edgeAws: Aws,
  manifest: AuditManifest,
  machine?: string
): Promise<Record<string, string | null>> {
  const live: Record<string, string | null> = {};
  const tmp = mkdtempSync(join(tmpdir(), "erga-audit-live-"));
  try {
    for (const unit of manifest.units) {
      if (unit.kind == "cloudfront-function") {
        const outFile = join(tmp, `${unit.logicalId}.js`);
        const got = await edgeAws("cloudfront", "get-function", "--name", unit.name!, "--stage", "LIVE", outFile).then(
          () => readFileSync(outFile, "utf8"),
          (e: Error) => {
            if (/NoSuchFunctionExists|NotFound|not found/i.test(e.message)) return null;
            throw e;
          }
        );
        live[unit.logicalId] = got;
      } else {
        if (!machine || unit.name != PRIVATE_AGENT_CONF) {
          live[unit.logicalId] = null;
          continue;
        }
        const out = (await onMachine(mainAws, machine, readPrivateAgentNginxScript())).trim();
        live[unit.logicalId] = out == "MISSING" ? null : Buffer.from(out, "base64").toString("utf8");
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return live;
}

/** Formats an AuditCheckResult into concise human-readable problem lines (empty when `ok`). */
export function auditProblems(result: AuditCheckResult): string[] {
  const out = [...result.localErrors];
  for (const d of result.diffs) {
    if (d.kind == "missing") out.push(`${d.logicalId} (${d.file}): missing on AWS (expected sha256:${d.expected.slice(0, 12)})`);
    else
      out.push(
        `${d.logicalId} (${d.file}): deployed code differs from bundle (live sha256:${d.actual!.slice(0, 12)} ${d.actualBytes} B != bundle sha256:${d.expected.slice(0, 12)} ${d.expectedBytes} B)`
      );
  }
  return out;
}

/** End-to-end drift check against live AWS for an instance whose audit bundle lives under `dir`. */
export async function verifyDeployedAuditBundle(
  dir: string,
  stack: string,
  mainAws: Aws,
  edgeAws: Aws,
  machine?: string
): Promise<AuditCheckResult> {
  const bDir = auditDir(dir, stack);
  let manifest: AuditManifest | null;
  try {
    manifest = readAuditManifest(dir, stack);
  } catch {
    return compareAuditBundle(bDir, {});
  }
  if (!manifest) {
    return {
      ok: false,
      bundleDir: bDir,
      bundleHash: "",
      checked: 0,
      localErrors: [`no audit bundle at ${bDir} — run bun erga setup first`],
      diffs: [],
    };
  }
  const live = await readDeployedEdgeCode(mainAws, edgeAws, manifest, machine);
  return compareAuditBundle(bDir, live);
}
