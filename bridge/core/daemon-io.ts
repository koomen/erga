// Local daemon IO helpers: single Unix socket RPC (~/.erga/state/bridge.sock),
// exclusive single-instance daemon lock (~/.erga/state/daemon.lock), the event log
// (~/.erga/state/bridge.log), safe owned-file cleanup, Erga document lookup, and
// copying local folders into a managed dir.

import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { copyFile, mkdir, readdir, readlink, realpath, rename, rmdir } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { ignored } from "../../document/model/pages.ts";
import { IMAGE_TYPES, type Attachment } from "../../shared/attach.ts";
import guide from "../../templates/AGENTS.md" with { type: "text" };
import type { LocalAttachment } from "../drivers/stdio.ts";
import { defaultOrigin, ergaFetch, ergaHome, normalizeOrigin, stateDir } from "./auth.ts";
import { Refused } from "./mount-retry.ts";

/**
 * What an agent learns of a mounted document's copy on disk. One text: the MCP instructions and the skill tool's
 * answer (mcp-server.ts), a connected agent's prompt and what `open` and `connect` print (daemon.ts) all give it.
 */
export const LOCAL_COPY_RULES = `Read and edit the files there with your own file tools: that is how you change the document. Each save syncs at once and merges with what others type.
After editing a page's code (.js, .mjs, .html, .css), read the save check in .erga-problems.json (not synced), and run view_page when the change is visible.
Use the erga MCP tools for what files can't do: the page as it renders (page: view_page, page_log), a page's own edits (edit op call_edit), comments, versions, sharing, publishing, and documents with no copy here.
A file you delete there is deleted for everyone: delete only what your user asks. \`erga-bridge unmount\` moves the folder to ~/.erga/trash/ after a last sync. What you change while the bridge is down merges at the next mount; a file that can't merge stays beside its own as <name>.offline-<date>, and never syncs. A file that isn't text (an image, a PDF) uploads whole at each save. Dotfiles and node_modules never sync.`;

/** One mounted document's copy: where it is, then the rules. */
export const localCopyNote = (m: { title: string; url: string; dir: string }) =>
  `Erga document "${m.title}" (${m.url}) has a live copy on this disk: ${m.dir}\n${LOCAL_COPY_RULES}\n\n${guide.trim()}`;

/**
 * Environment variables that identify a specific `hc` (herdr-core) terminal.
 * Stripped when spawning the bridge daemon or invoking `hc send` so the daemon
 * never claims to be the terminal that started it (which makes `hc` tag pane
 * messages as `<hc from="t1">`) and is not tied to that terminal's cleanup scope.
 */
export const HC_TERMINAL_IDENTITY_VARS = ["HC_TERMINAL_ID", "HC_SCOPE", "OSC7577_TOKEN"] as const;

/** Returns a copy of `baseEnv` without inherited `hc` terminal identity, plus any `overrides`. */
export function withoutHcTerminalIdentity(
  baseEnv: Readonly<Record<string, string | undefined>>,
  overrides?: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) out[k] = v;
  }
  for (const key of HC_TERMINAL_IDENTITY_VARS) delete out[key];
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
  }
  return out;
}

/** Single local Unix socket for the Erga bridge daemon (mode 0600). */
export function daemonSocketPath(home = ergaHome()): string {
  return join(stateDir(home), "bridge.sock");
}

/** Exclusive single-instance lockfile for the Erga bridge daemon (mode 0600). */
export function daemonLockPath(home = ergaHome()): string {
  return join(stateDir(home), "daemon.lock");
}

/** The daemon's event log (mode 0600): what happened and when, to find the cause of a message that went wrong. */
export function eventLogPath(home = ergaHome()): string {
  return join(stateDir(home), "bridge.log");
}

/** The log's size at which it becomes bridge.log.1 (the one before it goes) and a new log starts: two files at most. */
export const EVENT_LOG_MAX = 512 * 1024;

/** One event of the log: its name, and facts about it. Never a message's text, a path or a token. */
export type DaemonEvent = { readonly ev: string } & Readonly<Record<string, string | number | boolean | null>>;

/** Adds one event to the log, as a JSON line with its time. A log that can't be written never stops the daemon. */
export function appendEvent(home: string, event: DaemonEvent, max = EVENT_LOG_MAX): void {
  const path = eventLogPath(home);
  try {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path) && statSync(path).size >= max) renameSync(path, `${path}.1`);
    appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, { mode: 0o600 });
  } catch {
    /* best effort */
  }
}

export interface FileIdentity {
  readonly dev: number;
  readonly ino: number;
}

export interface DaemonLockInfo {
  readonly pid: number;
  readonly token: string;
  readonly startedAt: number;
}

export interface DaemonLockHandle extends DaemonLockInfo, FileIdentity {
  readonly path: string;
  isOwned(): boolean;
  release(): boolean;
}

const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function safeLstat(p: string): { dev: number; ino: number; mtimeMs: number } | null {
  try {
    const st = lstatSync(p);
    return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function sameFile(a: FileIdentity | null, b: FileIdentity | null): boolean {
  return a != null && b != null && a.dev == b.dev && a.ino == b.ino;
}

/** Returns true if a process with `pid` currently exists on this machine. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code == "EPERM";
  }
}

function parseLockFile(path: string): DaemonLockInfo | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<DaemonLockInfo>;
    if (
      typeof parsed.pid == "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token == "string" &&
      parsed.token
    ) {
      return { pid: parsed.pid, token: parsed.token, startedAt: typeof parsed.startedAt == "number" ? parsed.startedAt : 0 };
    }
    return null;
  } catch {
    return null;
  }
}

/** Reads the current daemon lock record from `ERGA_HOME`, or null if absent/invalid. */
export function readDaemonLock(home = ergaHome()): DaemonLockInfo | null {
  return parseLockFile(daemonLockPath(home));
}

function createExclusive(tmpPath: string, targetPath: string, payload: string): FileIdentity | null {
  try {
    linkSync(tmpPath, targetPath);
    const st = safeLstat(tmpPath);
    return st ? { dev: st.dev, ino: st.ino } : null;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code == "EEXIST") return null;
    if (code != "EPERM" && code != "EXDEV" && code != "ENOTSUP" && code != "ENOSYS") throw e;
  }
  try {
    const fd = openSync(targetPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      writeFileSync(fd, payload);
      const st = fstatSync(fd);
      return { dev: st.dev, ino: st.ino };
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code == "EEXIST") return null;
    throw e;
  }
}

/**
 * Atomically acquires the exclusive single-instance lock for `home`.
 * Returns a handle if acquired, or `null` if a live daemon already holds it.
 * Stale lockfiles belonging to dead PIDs are reclaimed race-free.
 */
export function acquireDaemonLock(home = ergaHome()): DaemonLockHandle | null {
  const lockPath = daemonLockPath(home);
  const reclaimPath = join(dirname(lockPath), ".daemon.lock.reclaim");
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });

  const token = crypto.randomUUID();
  const startedAt = Date.now();
  const pid = process.pid;
  const payload = JSON.stringify({ pid, token, startedAt }) + "\n";
  const tmpPath = join(dirname(lockPath), `.daemon.lock.${pid}.${token.slice(0, 8)}.tmp`);
  writeFileSync(tmpPath, payload, { mode: 0o600 });

  const makeHandle = (id: FileIdentity): DaemonLockHandle => {
    let released = false;
    const isOwned = (): boolean => {
      if (released) return false;
      if (!sameFile(safeLstat(lockPath), id)) return false;
      const cur = parseLockFile(lockPath);
      return cur != null && cur.pid == pid && cur.token == token;
    };
    return {
      path: lockPath,
      pid,
      token,
      startedAt,
      dev: id.dev,
      ino: id.ino,
      isOwned,
      release(): boolean {
        if (!isOwned()) {
          released = true;
          return false;
        }
        released = true;
        try {
          rmSync(lockPath, { force: true });
          return true;
        } catch {
          return false;
        }
      },
    };
  };

  try {
    for (let attempt = 0; attempt < 25; attempt++) {
      const won = createExclusive(tmpPath, lockPath, payload);
      if (won) return makeHandle(won);

      const curStat = safeLstat(lockPath);
      if (!curStat) continue;
      const curInfo = parseLockFile(lockPath);
      if (curInfo && isPidAlive(curInfo.pid)) return null;

      // Stale lock (dead PID or corrupt): serialize reclamation via atomic reclaim guard.
      const guard = createExclusive(tmpPath, reclaimPath, payload);
      if (guard) {
        try {
          const againStat = safeLstat(lockPath);
          const againInfo = againStat ? parseLockFile(lockPath) : null;
          if (againInfo && isPidAlive(againInfo.pid)) return null;
          if (againStat) rmSync(lockPath, { force: true });
          const reclaimed = createExclusive(tmpPath, lockPath, payload);
          if (reclaimed) return makeHandle(reclaimed);
        } finally {
          if (sameFile(safeLstat(reclaimPath), guard)) rmSync(reclaimPath, { force: true });
        }
        continue;
      }

      const guardStat = safeLstat(reclaimPath);
      const guardInfo = guardStat ? parseLockFile(reclaimPath) : null;
      if (guardStat && (!guardInfo ? Date.now() - guardStat.mtimeMs > 2_000 : !isPidAlive(guardInfo.pid))) {
        rmSync(reclaimPath, { force: true });
        continue;
      }
      Atomics.wait(WAIT_BUF, 0, 0, 10);
    }
    return null;
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

/** Unlinks `sockPath` only if it still refers to the exact `(dev, ino)` created by this daemon. */
export function unlinkSocketIfOwned(sockPath: string, owned: FileIdentity): boolean {
  if (!sameFile(safeLstat(sockPath), owned)) return false;
  try {
    rmSync(sockPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** Parses an Erga document URL, `/<owner>/<slug>`, `/d/<id>`, or bare id. */
export function parseDocumentRef(ref: string, fallbackOrigin = defaultOrigin()): { origin: string; ref: string } {
  const trimmed = ref.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    const u = new URL(trimmed);
    const cleanPath = u.pathname.replace(/\/+$/, "") || "/";
    return { origin: u.origin, ref: cleanPath };
  }
  return { origin: normalizeOrigin(fallbackOrigin), ref: trimmed };
}

/** Resolves an Erga document reference (`/d/<id>`, `/<owner>/<slug>`, or bare id) to its metadata. */
export async function resolveDocument(
  origin: string,
  clientName: string,
  ref: string,
  opts: { interactive?: boolean } = {}
): Promise<{ id: string; owner: string; slug: string; title: string }> {
  const interactive = opts.interactive ?? true;
  const clean = ref.replace(/^\/+|\/+$/g, "");
  const parts = clean.split("/");
  const docPath =
    parts[0] == "d" && parts[1]
      ? `/d/${parts[1]}/api/doc`
      : parts.length >= 2
        ? `/${parts[0]}/${parts[1]}/api/doc`
        : `/d/${parts[0]}/api/doc`;
  const res = await ergaFetch(origin, clientName, docPath, {}, { interactive });
  if (res.ok) {
    const info = (await res.json()) as {
      docName?: { id?: string; owner?: string; slug?: string; title?: string; address?: string };
      name?: string;
      dir?: string;
    };
    const id = info.docName?.id || (parts[0] == "d" ? parts[1] : parts.length == 1 ? parts[0] : "");
    if (id) {
      const owner = info.docName?.owner || info.dir || parts[0] || "doc";
      const slug = info.docName?.slug || parts[1] || id;
      const title = info.docName?.title || slug;
      return { id, owner, slug, title };
    }
  }
  const listRes = await ergaFetch(
    origin,
    clientName,
    "/api/tools/list_documents",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit: 100 }),
    },
    { interactive }
  );
  if (listRes.ok) {
    const payload = (await listRes.json()) as {
      ok?: boolean;
      result?: { documents?: { id: string; address: string; title: string }[] };
    };
    const docs = payload.result?.documents ?? [];
    const needle = `/${clean}`.toLowerCase();
    const docId = parts[0] == "d" && parts[1] ? parts[1] : clean;
    const hit = docs.find((d) => d.id == docId || d.address.toLowerCase() == needle || needle.startsWith(`${d.address.toLowerCase()}/`));
    if (hit) {
      const [, o = "doc", s = hit.id] = hit.address.split("/");
      return { id: hit.id, owner: o, slug: s, title: hit.title || s };
    }
  }
  throw new Refused(`Could not find Erga document "${ref}" on ${origin} (status ${res.status}).`, res.status);
}

/** Copies non-ignored files from a local project folder into a document's managed directory. */
export async function copyIntoManaged(srcDir: string, dstDir: string, sub = ""): Promise<void> {
  if (!sub && resolve(srcDir) == resolve(dstDir)) return;
  const entries = await readdir(join(srcDir, sub), { withFileTypes: true });
  for (const ent of entries) {
    const rel = sub ? `${sub}/${ent.name}` : ent.name;
    if (ent.name == ".git" || ent.name == "node_modules" || ent.name == ".DS_Store" || ent.name == ".erga" || ignored(rel)) continue;
    const from = join(srcDir, rel);
    const to = join(dstDir, rel);
    if (ent.isDirectory()) {
      await mkdir(to, { recursive: true });
      await copyIntoManaged(srcDir, dstDir, rel);
    } else if (ent.isFile()) {
      await mkdir(join(dstDir, sub), { recursive: true });
      await copyFile(from, to);
    }
  }
}

/** The processes whose working directory is `dir` or in it. Null: this machine can't say (no /proc, no lsof). */
export async function cwdUsers(dir: string): Promise<number[] | null> {
  const root = await realpath(dir);
  const inside = (cwd: string) => cwd == root || cwd.startsWith(root + sep);
  if (existsSync("/proc/self/cwd")) {
    const pids: number[] = [];
    for (const name of await readdir("/proc")) {
      if (/^\d+$/.test(name) && inside(await readlink(`/proc/${name}/cwd`).catch(() => ""))) pids.push(Number(name));
    }
    return pids;
  }
  const lsof = Bun.which("lsof") ?? (existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : null);
  if (!lsof) return null;
  // One "p<pid>" line for each process, then its "n<working directory>" line.
  const out = await new Response(Bun.spawn([lsof, "-a", "-d", "cwd", "-Fpn"], { stdin: "ignore", stderr: "ignore" }).stdout).text();
  const pids: number[] = [];
  let pid = 0;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && inside(line.slice(1))) pids.push(pid);
  }
  return pids;
}

/**
 * Moves a mount's folder to `trash`: all of it, or, with files that must stay (`stay`, paths in it), each other file,
 * and then each folder that is empty. A move, never a delete.
 */
export async function moveToTrash(dir: string, trash: string, stay: readonly string[]): Promise<string> {
  let dest = trash;
  for (let n = 1; existsSync(dest); n++) dest = `${trash}-${n}`;
  await mkdir(dirname(dest), { recursive: true });
  if (!stay.length) {
    await rename(dir, dest);
    return dest;
  }
  const keep = new Set(stay);
  /** True: nothing stays in this folder. */
  const move = async (sub: string): Promise<boolean> => {
    let empty = true;
    for (const ent of await readdir(join(dir, sub), { withFileTypes: true })) {
      const rel = sub ? `${sub}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (await move(rel)) await rmdir(join(dir, rel));
        else empty = false;
      } else if (keep.has(rel)) empty = false;
      else {
        await mkdir(dirname(join(dest, rel)), { recursive: true });
        await rename(join(dir, rel), join(dest, rel));
      }
    }
    return empty;
  };
  await move("");
  return dest;
}

/** This process's working directory ("" when it is gone). */
export function safeCwd(): string {
  try {
    return process.cwd();
  } catch {
    return "";
  }
}

/** System prompt for a standalone ACP agent connected through the bridge. */
export function buildSystemPrompt(origin: string, mount?: { title: string; url: string; dir: string }): string {
  if (!mount) {
    return `You are connected to Erga (${origin}). No document is mounted for you: the erga MCP tools read and edit documents, and their instructions say how to get a live copy of one on this disk.`;
  }
  return `You are in the chat pane of an Erga document.\n${localCopyNote(mount)}`;
}

/** Prompt body sent to a standalone ACP agent with its local mount note and pane context. */
export function buildPromptText(msg: { text: string; context: string | null }, mount?: { title: string; dir: string }): string {
  const notes: string[] = [];
  if (mount) {
    notes.push(
      `Erga document "${mount.title}" has a live copy on this disk: ${mount.dir}. Edit its files there. The erga MCP tool skill includes the page editing guide.`
    );
  }
  if (msg.context) notes.push(msg.context);
  return notes.length ? `${notes.join("\n")}\n\n${msg.text}` : msg.text;
}

const IMAGE_EXT: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** Picks a safe, bounded filename for a staged attachment, preserving a MIME-matching extension for images. */
export function attachmentFileName(name: string, kind: "image" | "text", mimeType: string, index: number): string {
  const raw =
    (name || `file-${index}`)
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/\.{2,}/g, ".")
      .replace(/^[._-]+/, "") || `file-${index}`;
  const dot = raw.lastIndexOf(".");
  if (kind == "image") {
    const wantExt = IMAGE_EXT[mimeType];
    if (!wantExt) return raw.slice(0, 80);
    const curExt = dot > 0 ? raw.slice(dot + 1).toLowerCase() : "";
    const hasMatchingExt = Boolean(curExt && IMAGE_TYPES[curExt] == mimeType);
    const hasOtherImageExt = Boolean(curExt && !hasMatchingExt && curExt in IMAGE_TYPES);
    const ext = hasMatchingExt ? curExt : wantExt;
    const stem = hasMatchingExt || hasOtherImageExt ? raw.slice(0, dot) : raw;
    const cleanStem = stem.slice(0, Math.max(1, 80 - ext.length - 1)).replace(/[._-]+$/, "") || `image-${index}`;
    return `${cleanStem}.${ext}`;
  }
  if (dot > 0 && raw.length > 80 && raw.length - dot <= 12) {
    const ext = raw.slice(dot);
    return `${raw.slice(0, Math.max(1, 80 - ext.length))}${ext}`;
  }
  return raw.slice(0, 80);
}

/** Stages text and image attachments into `<cwd>/.erga-attachments/` so both ACP and attached CLI agents can read them. */
export function saveAttachmentsToDisk(cwd: string, files: readonly Attachment[] | undefined): LocalAttachment[] {
  if (!files?.length) return [];
  const dir = join(resolve(cwd), ".erga-attachments");
  let created = false;
  const ensureDir = () => {
    if (created) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Self-ignore inside git repos so staged attachments never dirty `git status` or get committed.
    const ignoreFile = join(dir, ".gitignore");
    if (!existsSync(ignoreFile)) writeFileSync(ignoreFile, "*\n", { mode: 0o600 });
    created = true;
  };
  const uniquePath = (fileName: string, i: number) => {
    const ts = Date.now();
    let p = join(dir, `${ts}-${i}-${fileName}`);
    for (let n = 1; existsSync(p); n++) p = join(dir, `${ts}-${i}-${n}-${fileName}`);
    return p;
  };
  return files.map((f, i) => {
    const fileName = attachmentFileName(f.name, f.kind, f.mimeType, i);
    if (f.kind == "text") {
      ensureDir();
      const p = uniquePath(fileName, i);
      writeFileSync(p, f.data, { encoding: "utf8", mode: 0o600 });
      return { name: f.name, type: f.mimeType, kind: "text", data: f.data, path: p };
    }
    const bytes = f.data ? Buffer.from(f.data, "base64") : null;
    if (bytes?.length) {
      ensureDir();
      const p = uniquePath(fileName, i);
      writeFileSync(p, bytes, { mode: 0o600 });
      return { name: f.name, type: f.mimeType, kind: "image", data: f.data, path: p };
    }
    return { name: f.name, type: f.mimeType, kind: "image", data: f.data };
  });
}

/** Sends one RPC request to the running local bridge daemon over ~/.erga/state/bridge.sock; null if not running. */
export async function daemonRpc<T = Record<string, unknown>>(
  path: string,
  body?: unknown,
  timeoutMs = 180_000,
  home = ergaHome()
): Promise<T | null> {
  const sock = daemonSocketPath(home);
  if (!existsSync(sock)) return null;
  try {
    const res = await fetch(`http://localhost${path}`, {
      method: body !== undefined ? "POST" : "GET",
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      unix: sock,
      signal: AbortSignal.timeout(timeoutMs),
    } as RequestInit & { unix: string });
    return (await res.json()) as T;
  } catch {
    return null;
  }
}
