// A release as the pipeline reads it: the Worker the build made (cf build), the static assets, and the index that
// names them.

import * as Result from "effect/Result";
import { Base64 } from "effect/encoding";
import { DeployError } from "./http";
import type { LargeFile } from "./large";
import { DEPLOYER_MODULE } from "./source";

/** One binding or Durable Object as `cf build` writes them (worker.config.json). */
export interface BuiltBinding {
  type: string;
  value?: string;
  exportName?: string;
  worker?: string;
  name?: string;
  namespace?: string;
}
/** What `cf build` says about the Worker (its worker.config.json), as the release carries it. */
export interface BuiltWorker {
  name: string;
  compatibilityDate: string;
  compatibilityFlags?: string[];
  assets?: { htmlHandling?: string; notFoundHandling?: string; runWorkerFirst?: boolean | string[] };
  observability?: { enabled?: boolean; logs?: { enabled?: boolean; invocationLogs?: boolean } };
  env: Record<string, BuiltBinding>;
  exports?: Record<string, { type: string; storage?: string }>;
  manifest?: { mainModule?: string };
}

/** What's deployed: a build of one commit (deploy/release.ts makes it, into .build/release/). */
export interface Release {
  /** Which build: the commit, and when it was made. */
  version: string;
  built: string;
  worker: BuiltWorker;
  mainModule: string;
  /** The Worker's modules by name (index.js, assets/….js). */
  modules: Record<string, Uint8Array>;
  /** Its static assets, by path ("/page.js"). */
  assets: Record<string, Uint8Array>;
  /** server/migrations/, by file name, in order. */
  migrations: Record<string, string>;
  /** The metadata of each binding the pipeline does not make, as the release's own code writes it (bindings.ts). */
  bindings?: Record<string, Record<string, unknown>>;
  /** The Worker as one module (celld/index.js), which the machine on AWS runs (celld.ts). */
  celld?: Uint8Array;
  /** The deployer on Cloudflare as one module (deployer/worker.js: deploy/hosts/cloudflare/deployer/worker.ts). */
  deployer?: Uint8Array;
  /**
   * The SHA-256 of the AWS `GatePages` edge build inputs (deploy/gate-hash.ts, gateInputPaths): only setup installs
   * CloudFront Functions, so the cloud deployer deploys no release whose edge build differs from what setup installed.
   */
  gate?: string;
  /** The shared parts that are too large for the static files (large.ts): not among `assets`. */
  large?: LargeFile[];
}

/** The release's table of contents. */
export interface ReleaseIndex {
  version: string;
  built: string;
  worker: BuiltWorker;
  mainModule: string;
  modules: string[];
  assets: string[];
  migrations: string[];
  bindings?: Record<string, Record<string, unknown>>;
  gate?: string;
  large?: LargeFile[];
}

const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v == "object" && v !== null && !Array.isArray(v);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** A relative path inside a release directory: no leading slash, no empty/`.`/`..` segments, no prototype keys. */
function isSafeRelPath(p: unknown): p is string {
  if (typeof p != "string" || !p || p.startsWith("/") || p.includes("\\") || p.includes("\0")) return false;
  const parts = p.split("/");
  return parts.every((seg) => seg.length > 0 && seg != "." && seg != ".." && !FORBIDDEN_KEYS.has(seg));
}

function validateToc(raw: unknown): ReleaseIndex {
  if (!isPlainRecord(raw)) throw new DeployError({ message: "The release's release.json is not a valid object." });
  const { version, built, worker, mainModule, modules, assets, migrations } = raw;
  if (typeof version != "string" || typeof built != "string" || typeof mainModule != "string" || !isPlainRecord(worker))
    throw new DeployError({ message: "The release's release.json is missing required fields." });
  if (!Array.isArray(modules) || !Array.isArray(assets) || !Array.isArray(migrations))
    throw new DeployError({ message: "The release's release.json has invalid file lists." });
  for (const [kind, list] of [
    ["modules", modules],
    ["assets", assets],
    ["migrations", migrations],
  ] as const) {
    for (const name of list) {
      if (!isSafeRelPath(name)) throw new DeployError({ message: `The release has an invalid ${kind} path: ${String(name)}.` });
    }
  }
  return raw as unknown as ReleaseIndex;
}

/** A release, read file by file (`get` answers a path under release/, or null). */
export async function loadRelease(get: (path: string) => Promise<Uint8Array | null>): Promise<Release | null> {
  const index = await get("release.json");
  if (!index) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(index));
  } catch {
    throw new DeployError({ message: "The release's release.json isn't valid JSON." });
  }
  const toc = validateToc(parsed);
  const read = async (dir: string, names: string[]) => {
    const out: Record<string, Uint8Array> = Object.create(null);
    const unique = [...new Set(names)];
    await Promise.all(
      unique.map(async (n) => {
        const bytes = await get(`${dir}/${n}`);
        if (!bytes) throw new DeployError({ message: `The release is missing ${dir}/${n}: build it again (bun deploy/release.ts).` });
        out[n] = bytes;
      })
    );
    return { ...out };
  };
  const [modules, assets, migrations, celld, deployer] = await Promise.all([
    read("bundle", toc.modules),
    read("assets", toc.assets),
    read("migrations", toc.migrations),
    get("celld/index.js"),
    get(DEPLOYER_MODULE),
  ]);
  return {
    version: toc.version,
    built: toc.built,
    worker: toc.worker,
    mainModule: toc.mainModule,
    modules,
    assets: Object.fromEntries(Object.entries(assets).map(([p, b]) => [`/${p}`, b])),
    migrations: Object.fromEntries(Object.entries(migrations).map(([n, b]) => [n, new TextDecoder().decode(b)])),
    ...(toc.bindings ? { bindings: toc.bindings } : {}),
    ...(celld ? { celld } : {}),
    ...(deployer ? { deployer } : {}),
    ...(toc.gate ? { gate: toc.gate } : {}),
    ...(toc.large?.length ? { large: toc.large } : {}),
  };
}

interface Bundle {
  index: ReleaseIndex;
  files: Record<string, string>;
}

/**
 * A bundle's bytes as a release, stamped with `version` (the commit) if given. The bundle is a release as one file: JSON,
 * {index: release.json, files: {"bundle/index.js": base64, ...}} (deploy/pipeline/build.ts packs it).
 */
export async function unpackRelease(bytes: Uint8Array | string, version?: string): Promise<Release> {
  let bundle: Bundle;
  try {
    bundle = JSON.parse(typeof bytes == "string" ? bytes : new TextDecoder().decode(bytes)) as Bundle;
    bytes = "";
  } catch {
    throw new DeployError({ message: "The build's release isn't readable (not a release bundle)." });
  }
  if (!isPlainRecord(bundle) || !isPlainRecord(bundle.index) || !isPlainRecord(bundle.files))
    throw new DeployError({ message: "The build's release isn't readable (no release.json in it)." });
  const files = bundle.files as Record<string, unknown>;
  const release = await loadRelease(async (p) => {
    if (p == "release.json") return new TextEncoder().encode(JSON.stringify(bundle.index));
    if (!Object.hasOwn(files, p)) return null;
    const f = files[p];
    if (f == null) return null;
    if (typeof f != "string") throw new DeployError({ message: `The build's release has an unreadable file (${p}).` });
    // Each file's base64 let go as soon as it's decoded.
    delete files[p];
    const decoded = Base64.decode(f);
    if (Result.isFailure(decoded)) throw new DeployError({ message: `The build's release has invalid base64 for ${p}.` });
    return decoded.success;
  });
  if (!release) throw new DeployError({ message: "The build's release is empty." });
  return version ? { ...release, version } : release;
}
