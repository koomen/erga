// The repository's folder, for every tool of deploy/ and dev/; a command run in it (git, most often); and what a
// command prints.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..");

/**
 * Refuses writes to the main clone's real .erga/ during unit tests and oracle mutation runs
 * (tests/helpers/no-real-erga.ts sets ERGA_NO_REAL_ERGA). Even if a test or gaps.ts mutant
 * bypasses --dry-run or omits a temp dir, real instance config/secrets/releases stay untouched.
 */
export function forbidRealErga(dir: string, what: string): void {
  const blocked = process.env.ERGA_NO_REAL_ERGA;
  if (!blocked) return;
  const target = resolve(dir);
  const real = resolve(blocked);
  if (target == real || target.startsWith(`${real}/`))
    throw new Error(`Refused to write ${what} inside real .erga (${real}) during tests: pass a temp dir.`);
}

/** Direct macOS CLT bin dir when `/usr/bin/git` is Apple's `xcrun` stub (~8 ms/spawn overhead); null elsewhere. */
const CLT_BIN = (() => {
  if (process.platform != "darwin" || !existsSync("/Library/Developer/CommandLineTools/usr/bin/git")) return null;
  const first = (process.env.PATH ?? "").split(":").find((d) => d && existsSync(join(d, "git")));
  return first == "/usr/bin" ? "/Library/Developer/CommandLineTools/usr/bin" : null;
})();

/** Resolved `git` executable (bypasses macOS `/usr/bin/git` xcrun stub when CLT is installed). */
export const GIT_BIN = CLT_BIN ? join(CLT_BIN, "git") : "git";

/** Returns `env` with macOS CLT bin prepended to `PATH` when active so child processes skip the `/usr/bin/git` stub. */
export function fastGitEnv(env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  if (!CLT_BIN) return env;
  const path = env.PATH ?? "";
  if (path == CLT_BIN || path.startsWith(`${CLT_BIN}:`)) return env;
  return { ...env, PATH: path ? `${CLT_BIN}:${path}` : CLT_BIN };
}

/** Marks an existing folder so macOS Spotlight skips indexing it; never creates the folder or throws on read-only paths. */
export function markNoIndex(dir: string): void {
  if (process.platform != "darwin" || !existsSync(dir)) return;
  const marker = join(dir, ".metadata_never_index");
  if (existsSync(marker)) return;
  try {
    writeFileSync(marker, "");
  } catch {}
}

/** Stamps `.metadata_never_index` in existing build, cache, worktree and `.erga` folders so Spotlight skips test/build churn. */
export function markErgaNoIndex(repoRoot: string, ergaDirPath?: string): void {
  if (process.platform != "darwin") return;
  const dirs = [".build", ".cloudflare", ".e2e", ".e2e-alone", "node_modules", "worktrees", ".erga"];
  for (const d of dirs) markNoIndex(join(repoRoot, d));
  if (ergaDirPath) {
    markNoIndex(ergaDirPath);
    const main = dirname(ergaDirPath);
    if (main != repoRoot) for (const d of dirs) markNoIndex(join(main, d));
  }
}

/**
 * The folder for a test run's files: `/private/tmp/erga.noindex` on a Mac, the system's temp folder elsewhere. Never a Mac's
 * own temp folder (os.tmpdir(), /var/folders/.../T): programs leave their files there, and nothing took them away (352,000
 * entries on the Mac Studio on 2026-11-21, the oldest a month old). Each bun process that runs in a folder under it
 * reads that whole list first, 0.2 s: the 233 unit test files took 33 s in a folder there, and 15 s in one elsewhere.
 * The `.noindex` suffix and `.metadata_never_index` marker keep macOS Spotlight (`mds_stores`) out of temp test runs.
 */
export function scratchRoot(): string {
  if (process.platform != "darwin") return tmpdir();
  const dir = "/private/tmp/erga.noindex";
  try {
    mkdirSync(dir, { recursive: true });
    markNoIndex(dir);
    return dir;
  } catch {
    return "/private/tmp";
  }
}

/** A command's result: its exit, and what it printed. It runs in the repository's folder, unless `cwd` names another. */
export function sh(cmd: string[], o: { cwd?: string; input?: string; env?: Record<string, string | undefined> } = {}) {
  const argv = cmd[0] == "git" ? [GIT_BIN, ...cmd.slice(1)] : cmd;
  const r = Bun.spawnSync(argv, {
    cwd: o.cwd ?? ROOT,
    stdin: o.input != null ? new TextEncoder().encode(o.input) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: o.env ?? process.env,
  });
  return { ok: r.exitCode == 0, code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
}
/** git in the repository's folder. In another folder: sh(["git", ...], { cwd }). */
export const git = (...args: string[]) => sh(["git", ...args]);

export const say = (s = "") => console.log(s);
export const pass = (s: string) => say(`PASS  ${s}`);
/** Says what failed and what to do next, and ends the command. */
export const fail = (s: string, next?: string): never => {
  say(`FAIL  ${s}`);
  if (next) say(`NEXT  ${next}`);
  process.exit(1);
};
