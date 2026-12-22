// The AWS edge build's inputs and their hash (deploy/hosts/aws/README.md, "Edge hash guard"): a release carries
// gateHash, Terraform records the one it installed, and the deployer refuses a release whose edge differs until it is
// applied. So an edit that changes the edge must move the hash, and one that doesn't must leave it.
// Trap: this file imports nothing from gate/ (gate/build.ts needs Vite): a release's build stays small.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { ROOT } from "./root.ts";

const TS_SCANNER = new Bun.Transpiler({ loader: "ts" });

/** Resolves a relative import specifier from `fromFile` inside `root` to an existing source file, or null. */
function resolveRelative(fromFile: string, specifier: string, root: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = base.endsWith(".js")
    ? [base, `${base.slice(0, -3)}.ts`]
    : [base, `${base}.ts`, `${base}.json`, `${base}.jsonc`, join(base, "index.ts")];
  for (const candidate of candidates) {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
    const rel = relative(root, candidate).split("\\").join("/");
    if (rel.startsWith("..") || rel.startsWith("/") || rel.includes("node_modules/")) continue;
    return candidate;
  }
  return null;
}

/**
 * Every source file that goes into the AWS edge build, relative to `root` (sorted): `<dir>/build.ts`, `<dir>/inputs.json`
 * and the external inline entrypoints it lists, plus every relative import reachable transitively from those roots.
 * Server-only files under `gate/` (such as `core.ts`, `agents.ts`, `mounts/web.ts`, `alb.ts`, `private.ts`, `access.ts`,
 * `sso.ts`) are never bundled into `GatePages` and are excluded automatically.
 */
export function gateInputPaths(dir = join(ROOT, "gate"), root?: string): string[] {
  const gateDir = resolve(dir);
  const manifestPath = join(gateDir, "inputs.json");
  const hasManifest = existsSync(manifestPath);
  const baseRoot = resolve(root ?? (gateDir == resolve(join(ROOT, "gate")) ? ROOT : gateDir));
  const buildFile = join(gateDir, "build.ts");
  if (!existsSync(buildFile) || !statSync(buildFile).isFile()) throw new Error(`AWS edge builder is missing: ${buildFile}`);
  const queue: string[] = [buildFile];
  if (hasManifest) {
    queue.push(manifestPath);
    const entries = Object.values(JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, string>);
    for (const entry of entries) {
      const abs = resolve(baseRoot, entry);
      if (!existsSync(abs) || !statSync(abs).isFile())
        throw new Error(`Edge build input "${entry}" (gate/inputs.json) is missing under ${baseRoot}.`);
      queue.push(abs);
    }
  }
  const seen = new Set<string>();
  while (queue.length) {
    const file = resolve(queue.pop()!);
    if (seen.has(file)) continue;
    seen.add(file);
    if (!file.endsWith(".ts")) continue;
    const src = readFileSync(file, "utf8").replace(/^#!.*/, "");
    for (const { path: spec } of TS_SCANNER.scanImports(src)) {
      if (!spec.startsWith(".")) continue;
      const target = resolveRelative(file, spec, baseRoot);
      if (target && !seen.has(target)) queue.push(target);
    }
  }
  return [...seen].map((abs) => relative(baseRoot, abs).split("\\").join("/")).sort();
}

/**
 * The SHA-256 of every source file that goes into the AWS edge build (`gateInputPaths`: `gate/build.ts`,
 * `gate/inputs.json`'s inline entrypoints, and their transitive relative imports). Server-only files under `gate/`
 * (e.g. `core.ts`, `mounts/web.ts`, `alb.ts`, `private.ts`, `access.ts`, `sso.ts`) do not affect this hash. The release
 * carries it, and Terraform on AWS records the one that it installed (deploy/hosts/aws/terraform/pages.tf). The source,
 * not the build: the same commit gives the same hash on every machine, whatever its Bun.
 */
export function gateHash(dir = join(ROOT, "gate"), root?: string): string {
  const gateDir = resolve(dir);
  const baseRoot = resolve(root ?? (gateDir == resolve(join(ROOT, "gate")) ? ROOT : gateDir));
  const hash = createHash("sha256");
  for (const rel of gateInputPaths(gateDir, baseRoot))
    hash
      .update(`${rel}\0`)
      .update(readFileSync(join(baseRoot, rel)))
      .update("\0");
  return hash.digest("hex");
}
