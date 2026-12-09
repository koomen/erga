// The Worker, built one time for every test server of a run. A test server is `vite preview` on this build
// (dev/start.ts, ERGA_PREVIEW_ROOT): it starts in 0.7 s and takes 1 s of CPU. A dev server (`vite dev`) starts in 3 s
// and takes 5 s of CPU, for each of the 8 workers, as the run starts. The build is the development build
// (cloudflare.config.ts, ERGA_TEST_BUILD): the same Worker, with each server's settings from its own .dev.vars.
//
// The build writes .cloudflare/output in the checkout, where `bun deploy/release.ts` writes too. So it holds a lock
// for the second it takes, and moves the result to a folder of its own: the folder that this returns.

import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot } from "../../../deploy/root";
import { cleanEnv, ROOT } from "./env";

const VITE_ARGS = ["--no-experimental-webstorage", "node_modules/vite/bin/vite.js", "build", "--mode", "development", "--minify", "false"];

function acquireLock(): string {
  const lock = join(ROOT, ".cloudflare/test-build.lock");
  mkdirSync(join(ROOT, ".cloudflare"), { recursive: true });
  for (const end = Date.now() + 120_000; ; ) {
    try {
      mkdirSync(lock);
      return lock;
    } catch {
      const age = (() => {
        try {
          return Date.now() - statSync(lock).mtimeMs;
        } catch {
          return 0;
        }
      })();
      if (age > 60_000 || Date.now() > end) rmSync(lock, { recursive: true, force: true });
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

function finalizeBuild(out: string): string {
  const scratch = scratchRoot();
  // A killed run's build stays behind: a build older than two hours goes.
  for (const name of readdirSync(scratch))
    if (name.startsWith("erga-test-build-"))
      try {
        if (Date.now() - statSync(join(scratch, name)).mtimeMs > 2 * 3600_000)
          rmSync(join(scratch, name), { recursive: true, force: true });
      } catch {}
  const root = mkdtempSync(join(scratch, "erga-test-build-"));
  mkdirSync(join(root, ".cloudflare"));
  try {
    renameSync(out, join(root, ".cloudflare/output"));
  } catch {
    cpSync(out, join(root, ".cloudflare/output"), { recursive: true });
    rmSync(out, { recursive: true, force: true });
  }
  return root;
}

export function buildWorker(): string {
  const lock = acquireLock();
  try {
    const out = join(ROOT, ".cloudflare/output");
    rmSync(out, { recursive: true, force: true });
    const r = spawnSync("node", VITE_ARGS, {
      cwd: ROOT,
      env: cleanEnv({ ERGA_TEST_BUILD: "1", ERGA_BUILT: "1" }),
      encoding: "utf8",
      timeout: 180_000,
    });
    if (r.status != 0)
      throw new Error(`the Worker's build for the tests failed (${r.error?.message ?? `exit ${r.status}`}):\n${r.stdout}\n${r.stderr}`);
    return finalizeBuild(out);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** Async version of `buildWorker` so `tests/e2e/run.ts` can overlap Worker build with unit tests. */
export async function buildWorkerAsync(): Promise<string> {
  const lock = acquireLock();
  try {
    const out = join(ROOT, ".cloudflare/output");
    rmSync(out, { recursive: true, force: true });
    const {
      ok,
      out: text,
      why,
    } = await new Promise<{ ok: boolean; out: string; why: string }>((done) => {
      const p = spawn("node", VITE_ARGS, {
        cwd: ROOT,
        env: cleanEnv({ ERGA_TEST_BUILD: "1", ERGA_BUILT: "1" }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let buf = "";
      p.stdout.on("data", (c) => (buf += c));
      p.stderr.on("data", (c) => (buf += c));
      const t = setTimeout(() => {
        p.kill("SIGKILL");
        done({ ok: false, out: buf, why: "timeout" });
      }, 180_000);
      p.on("exit", (code) => {
        clearTimeout(t);
        done({ ok: code == 0, out: buf, why: `exit ${code}` });
      });
      p.on("error", (e) => {
        clearTimeout(t);
        done({ ok: false, out: buf, why: e.message });
      });
    });
    if (!ok) throw new Error(`the Worker's build for the tests failed (${why}):\n${text}`);
    return finalizeBuild(out);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
