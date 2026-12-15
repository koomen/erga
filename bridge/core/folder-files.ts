// The folder's files as the bridge's sync reads and writes them (yjs-sync.ts): which ones never sync, the walk, an
// atomic write, a text's bytes, and the hash a file that isn't text has in the document.

import { createHash } from "node:crypto";
import { closeSync, constants, openSync, readSync } from "node:fs";
import { access, mkdir, readdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { extAt, ignored } from "../../document/model/pages.ts";
import { BRIDGE_GENERATED_MARKER, isBridgeGeneratedText } from "../../shared/instructions.ts";

/** A file that a mount could not merge, kept beside its file (`keepAside`). */
export const KEPT = /\.offline-\d{8}-\d{6}$/;

/** Now, for a name on disk: 20261201-203105 (UTC). */
export const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

/** Local-only tool artifacts that must never be synced into an Erga document. */
export function localIgnored(rel: string): boolean {
  if (!rel || ignored(rel)) return true;
  const parts = rel.split("/");
  for (const p of parts) {
    if (KEPT.test(p)) return true;
    // (`ignored` refuses each of these already, as a dotfile or node_modules: a second lock, if a dotfile is ever let in.)
    if (p == ".git" || p == "node_modules" || p == ".erga" || p == ".erga-attachments" || p == ".DS_Store") return true;
    if (p.endsWith(".swp") || p.endsWith(".swo") || p.endsWith(".tmp") || p.endsWith("~") || /^\.#/.test(p)) return true;
  }
  return false;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
/** The bridge's digest of a file that isn't text: the room's short sha-1 (document/room/room.ts, `digest`). */
export const assetDigest = (bytes: Uint8Array) => createHash("sha1").update(bytes).digest("hex").slice(0, 16);

/**
 * Whether `bytes` are the document's file of `hash`. Erga names a file that isn't text two ways: a blob by its
 * sha-256 (room.ts, putBlob: a document with a blob store, as on erga.dev), else by the room's digest.
 */
export const isHashOf = (hash: string | undefined, bytes: Uint8Array) =>
  hash != null && hash == (hash.length == 64 ? createHash("sha256").update(bytes).digest("hex") : assetDigest(bytes));

/** The root files the bridge may write its guide to (guides.ts), beside a document's own. */
export const isGuideName = (rel: string) => rel == "AGENTS.md" || rel == "AGENTS.override.md";

/** True when `rel` is a bridge-generated root guide (marked on line 1) that must never sync into the document. */
export function isBridgeGeneratedFile(root: string, rel: string): boolean {
  if (!isGuideName(rel)) return false;
  try {
    const fd = openSync(join(root, rel), "r");
    try {
      const buf = Buffer.alloc(BRIDGE_GENERATED_MARKER.length);
      const n = readSync(fd, buf, 0, buf.length, 0);
      return isBridgeGeneratedText(buf.subarray(0, n).toString("utf8"));
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** The files under `root`, as paths from it: with `all`, the ones that never sync too. */
export async function walk(root: string, all = false, sub = ""): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(join(root, sub), { withFileTypes: true }).catch(() => []);
  for (const ent of entries) {
    const rel = sub ? `${sub}/${ent.name}` : ent.name;
    if (!all && (localIgnored(rel) || isBridgeGeneratedFile(root, rel))) continue;
    if (ent.isDirectory()) out.push(...(await walk(root, all, rel)));
    else if (ent.isFile()) out.push(rel);
  }
  return out;
}

export async function writeAtomic(file: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await writeFile(tmp, content);
  await rename(tmp, file);
}

export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

/** The first name beside `rel` that isn't `taken`: "notes (agent copy).md", "notes (agent copy 2).md". */
export function copyName(rel: string, taken: (path: string) => boolean): string {
  const cut = extAt(rel);
  let copy = `${rel.slice(0, cut)} (agent copy)${rel.slice(cut)}`;
  for (let n = 2; taken(copy); n++) copy = `${rel.slice(0, cut)} (agent copy ${n})${rel.slice(cut)}`;
  return copy;
}

/**
 * Why a mount's folder is no longer the one that was mounted, or null: from its stat (null: none) and the code of
 * access's refusal (null: it can be read). A folder that a recursive rm took between the two looks is gone (ENOENT).
 */
export function lossOf(
  s: { isDirectory(): boolean; dev: number; ino: number } | null,
  root: { dev: number; ino: number },
  denied: string | null
): string | null {
  if (!s?.isDirectory()) return "is gone";
  if (s.dev != root.dev || s.ino != root.ino) return "was replaced";
  return denied == "ENOENT" ? "is gone" : denied ? "cannot be read" : null;
}

/** Why the folder at `dir` is no more the one that was mounted (`root`: its identity then); null while it is. */
export async function lostWhy(dir: string, root: { dev: number; ino: number }): Promise<string | null> {
  const s = await stat(dir).catch(() => null);
  const denied =
    s?.isDirectory() && s.dev == root.dev && s.ino == root.ino
      ? await access(dir, constants.R_OK | constants.X_OK).then(
          () => null,
          (e: NodeJS.ErrnoException) => e.code ?? "EACCES"
        )
      : null;
  return lossOf(s, root, denied);
}
