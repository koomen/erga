#!/usr/bin/env bun
// Makes the release the deploy pipeline deploys (deploy/pipeline/): this
// checkout's Worker exactly as `cf build` builds it, into .build/release/.
//
//   bun deploy/release.ts
//
// .build/ must be built already (bun run build). A deploy's build runs both
// (deploy/pipeline/build.ts).
//
// release/ holds release.json (what's in it: the build's worker.config.json,
// the module and file names), bundle/ (the Worker's modules), celld/ (the
// Worker as one module, for AWS), deployer/ (the deployer on Cloudflare, as
// one module), assets/ (the editor's files, as .build has them; not a shared
// part over 25 MiB, which release.json lists as `large`: deployer/large.ts) and
// migrations/ (server/migrations/).
// (The landing project is built into the Worker itself.)

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { ReleaseIndex } from "./deployer/release-format.ts";
import { releaseBindings } from "./hosts/cloudflare/deployer/bindings.ts";
import { type LargeFile, largeHash, megabytes, STATIC_MAX } from "./deployer/large.ts";
import { DEPLOYER_MODULE } from "./deployer/source.ts";
import { deployerModule } from "./hosts/cloudflare/deployer.ts";
import { ROOT } from "./root.ts";

const SITE = join(ROOT, ".build"),
  OUT = join(SITE, "release");

/** Every file under `dir`, relative to it, dotfiles left out. */
function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const full = join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out.push(relative(dir, full).split("\\").join("/"));
    }
  };
  walk(dir);
  return out.sort();
}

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
 * Every source file that goes into the AWS edge build, relative to `root` (sorted): every entrypoint under
 * `<dir>/mounts/aws/`, `<dir>/build.ts`, `<dir>/inputs.json` and the external inline entrypoints it lists, plus every
 * relative import reachable transitively from those roots. Server-only files under `gate/` (such as `mounts/web.ts`,
 * `alb.ts`, `port.ts`, `access.ts`, `sso.ts`) are never bundled into CloudFront/Lambda and are excluded automatically.
 */
export function gateInputPaths(dir = join(ROOT, "gate"), root?: string): string[] {
  const gateDir = resolve(dir);
  const manifestPath = join(gateDir, "inputs.json");
  const hasManifest = existsSync(manifestPath);
  const baseRoot = resolve(root ?? (gateDir == resolve(join(ROOT, "gate")) ? ROOT : gateDir));
  const awsDir = join(gateDir, "mounts", "aws");
  if (!existsSync(awsDir) || !statSync(awsDir).isDirectory()) throw new Error(`AWS edge mounts directory is missing: ${awsDir}`);
  const buildFile = join(gateDir, "build.ts");
  if (!existsSync(buildFile) || !statSync(buildFile).isFile()) throw new Error(`AWS edge builder is missing: ${buildFile}`);
  const queue: string[] = [buildFile];
  for (const entry of files(awsDir)) {
    if (/\.(ts|jsonc?)$/.test(entry)) queue.push(join(awsDir, entry));
  }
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
 * The SHA-256 of every source file that goes into the AWS edge build (`gateInputPaths`: `gate/mounts/aws/`,
 * `gate/build.ts`, `gate/inputs.json`'s inline entrypoints, and their transitive relative imports). Server-only files
 * under `gate/` (e.g. `mounts/web.ts`, `alb.ts`, `port.ts`, `access.ts`, `sso.ts`) do not affect this hash. The release
 * carries it, and setup on AWS records the one that it installed (deploy/hosts/aws/gate.ts, putGateHash). The source,
 * not the build: the same commit gives the same hash on every machine, whatever its Bun.
 * Trap: this file imports nothing from gate/ (gate/build.ts needs Vite): a release's build stays small.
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

export async function makeRelease(): Promise<ReleaseIndex> {
  if (!existsSync(join(SITE, "manifest.json"))) throw new Error(".build isn't built: run bun run build first");
  // The build copies .build into its assets: last run's release mustn't go in.
  rmSync(OUT, { recursive: true, force: true });
  const build = Bun.spawn(["bunx", "cf", "build"], {
    cwd: ROOT,
    env: { ...process.env, CF_QUIET: "1", NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(build.stdout).text(), new Response(build.stderr).text(), build.exited]);
  if (code != 0) throw new Error(`cf build failed:\n${out}\n${err}`);
  const built = join(ROOT, ".cloudflare/output/v0/workers/default");
  const worker = JSON.parse(readFileSync(join(built, "worker.config.json"), "utf8"));

  const staging = `${OUT}.${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const modules = files(join(built, "bundle"));
  cpSync(join(built, "bundle"), join(staging, "bundle"), { recursive: true, filter: (p) => !p.includes("/.vite") });
  // The Worker as one module, which celld runs on AWS (deploy/hosts/aws/deployer/celld.ts): celld takes one, and a deploy has no
  // bundler (the deployer in the cloud is a Lambda).
  const one = await Bun.build({
    entrypoints: [join(built, "bundle", worker.manifest?.mainModule ?? "index.js")],
    outdir: join(staging, "celld"),
    target: "browser",
    format: "esm",
    naming: "index.js",
    external: ["cloudflare:*", "node:*"],
    // celld 0.6.3 has no node:os (it stops the Worker's load). Only the model SDKs' Node code imports it, never run there.
    plugins: [
      {
        name: "no-node-os",
        setup: (b) => {
          b.onResolve({ filter: /^node:os$/ }, () => ({ path: "node:os", namespace: "no-node-os" }));
          b.onLoad({ filter: /.*/, namespace: "no-node-os" }, () => ({ contents: "export default {};", loader: "js" }));
        },
      },
    ],
  });
  if (!one.success) throw new AggregateError(one.logs, "bundling the Worker as one module (for celld) failed");
  // Not the inline code (client/build.ts): the Worker's bundle has it.
  const all = files(SITE).filter((p) => !p.startsWith("release/") && !p.startsWith("release.") && p != "inline-code.ts");
  // A shared part that is too large for the static files (deployer/large.ts): listed, and left out. Its bytes are
  // the repository's own file, which the manifest names by the address of its build.
  const shared =
    (JSON.parse(readFileSync(join(SITE, "manifest.json"), "utf8")) as { shared?: Record<string, { at?: string }> }).shared ?? {};
  const large: LargeFile[] = [];
  const assets = all.filter((p) => {
    const size = statSync(join(SITE, p)).size;
    if (size <= STATIC_MAX) return true;
    const sha256 = largeHash(p);
    const source = Object.keys(shared).find((path) => shared[path].at == `/${p}`);
    if (!sha256 || !source)
      throw new Error(
        `${p} is ${megabytes(size)}: a static file can be ${megabytes(STATIC_MAX)} at most. Only a shared part (templates/shared/) can be larger.`
      );
    large.push({ path: `/${p}`, sha256, size, source: `templates/shared/${source}` });
    return false;
  });
  for (const p of assets) {
    mkdirSync(join(staging, "assets", p, ".."), { recursive: true });
    cpSync(join(SITE, p), join(staging, "assets", p));
  }
  const migrations = files(join(ROOT, "server/migrations")).filter((n) => n.endsWith(".sql"));
  cpSync(join(ROOT, "server/migrations"), join(staging, "migrations"), { recursive: true });

  const sha =
    process.env.WORKERS_CI_COMMIT_SHA ||
    Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: ROOT }).stdout.toString().trim() ||
    "dev";
  // The deployer on Cloudflare, as one module: each deploy gives it to the instance's deployer (deploy/hosts/cloudflare/deployer.ts).
  mkdirSync(join(staging, DEPLOYER_MODULE, ".."), { recursive: true });
  writeFileSync(join(staging, DEPLOYER_MODULE), await deployerModule(sha.slice(0, 12)));
  const index: ReleaseIndex = {
    version: sha.slice(0, 12),
    built: new Date().toISOString(),
    worker,
    mainModule: worker.manifest?.mainModule ?? "index.js",
    modules,
    assets,
    migrations,
    bindings: releaseBindings(worker.env),
    gate: gateHash(),
    ...(large.length ? { large } : {}),
  };
  writeFileSync(join(staging, "release.json"), JSON.stringify(index, null, 2));
  rmSync(OUT, { recursive: true, force: true });
  cpSync(staging, OUT, { recursive: true });
  rmSync(staging, { recursive: true, force: true });
  return index;
}

if (import.meta.main) {
  const r = await makeRelease();
  console.log(
    `release ${r.version}: ${r.modules.length} modules, ${r.assets.length} files, ${r.migrations.length} migrations, in .build/release/`
  );
}
