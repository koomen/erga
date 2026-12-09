#!/usr/bin/env bun
// The quick check: a loose check of a change while you work, in under 5 seconds, and `bun erga push`'s check of a
// commit (dev/workflow/push.ts). Not the gate: that is the suite, one time, on the branch's merge (`bun erga test <branch>`).
//
//   bun run check             the change since the merge base with origin/main, with the files no commit has
//   bun run check a.ts b.ts   as if only these files changed
//   bun run check --no-limit  the unit tests run to their end: `bun erga push` checks a commit this way
//
// All at once: the Biome formatter check, the linter on the changed files, the typecheck of
// the three projects, and the unit tests that the changed files reach through the import graph (dev/graph.ts), with
// the tests of the repository's rules (RULES), which read every file. It runs no browser test. It ends with what it
// did not run. The unit tests stop at the time limit (LIMIT_MS): a file that did not end is named as not run. On
// 2026-12-01 the limit stopped 74 of 112 files of one change, the rules' tests among them: so a push has no limit.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { join } from "node:path";
import { ergaDir } from "../deploy/cli/config";
import { fastGitEnv, git, markErgaNoIndex, scratchRoot } from "../deploy/root";
import { reached, ROOT, sourceFiles } from "./graph";
import { activeLock, activeSlots, checkUnitJobs, machineActive, takeSlot, waitUntilClear } from "./turn";
import { runUnit } from "./unit";
import { recordLoadSpike } from "./workflow/telemetry";

/** The commit a change is measured from, or undefined when there's none to measure from. */
function changeBase(): string | undefined {
  const mb = git("merge-base", "HEAD", "origin/main");
  return mb.ok ? mb.out : undefined;
}

const LIMIT_MS = 4500;
const VITE_CONFIG = ["node", "--no-experimental-webstorage", "-e", "import('vite').then((v) => v.resolveConfig({}, 'serve'))"];
/** The tests of the repository's rules: they read the files' text, not their imports, so every change reaches them. */
const RULES = [
  "agent-actions",
  "browser-imports",
  "e2e-servers",
  "file-size",
  "gate-one-place",
  "imports",
  "inline-code",
  "load-events",
  "migrations",
  "no-names",
  "oracle-authority",
  "paths",
  "password-managers",
  "room-door",
  "test-habits",
  "typecheck",
  "worker-start",
].map((n) => `tests/rules/${n}.test.ts`);

let t0 = performance.now();
/** The check's own temp folder, as the suite has (tests/e2e/run.ts): what the unit tests leave goes with it. */
const tmp = (process.env.TMPDIR = mkdtempSync(join(scratchRoot(), "erga-check-")));
const since = () => Math.round(performance.now() - t0);
/** A step's command: it does not block (the steps run at once), and its answer is all that it printed. */
const run = async (cmd: string[]) => {
  const p = Bun.spawn(cmd, { cwd: ROOT, env: fastGitEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [a, b, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { ok: code == 0, out: (a + b).trim() };
};
const lines = (...args: string[]) =>
  git(...args)
    .out.split("\n")
    .filter(Boolean);

const noLimit = process.argv.includes("--no-limit");
const named = process.argv.slice(2).filter((a) => a != "--no-limit");
const base = changeBase();
const changed = named.length
  ? named
  : [...new Set([...(base ? lines("diff", "--name-only", base, "--") : []), ...lines("ls-files", "--others", "--exclude-standard")])];
console.log(
  `quick check: ${changed.length} changed file${changed.length == 1 ? "" : "s"}${named.length ? " (named)" : base ? ` since ${base.slice(0, 8)}` : ""}`
);

let ok = true;
const step = async (name: string, f: () => Promise<{ ok: boolean; out: string; note?: string }>) => {
  const r = await f();
  if (!r.ok) ok = false;
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${name}${r.note ? `: ${r.note}` : ""} (${since()} ms)${r.ok || !r.out ? "" : `\n${r.out}`}`);
};

const all = sourceFiles();
const tests = all.filter((f) => /^tests\/(?:unit\/.+\/|rules\/)[^/]+\.test\.ts$/.test(f) || /^dev\/oracles\/.+\.oracle\.test\.ts$/.test(f));
const hit = reached(tests, changed);
for (const f of RULES) if (!hit.has(f) && tests.includes(f)) hit.set(f, "a rule of the repository");
const lintable = changed.filter((f) => /\.(ts|js|json|css)$/.test(f) && existsSync(join(ROOT, f)));
// Vite's and the Worker's configuration load only in a real server: checked when the change reaches them.
const config = reached(["vite.config.ts", "cloudflare.config.ts"], changed).size > 0;
const notRun: string[] = [];
let viteLoaded = false;

// Build inline code once before unit tests so bunfig.toml's preload doesn't rebuild it per process (0.17 s each).
const erga = ergaDir(ROOT);
markErgaNoIndex(ROOT, erga);
const coordinated = noLimit && !process.env.ERGA_TEST_RUN;
const checkSlot = coordinated
  ? await takeSlot({
      dir: erga,
      kind: "check",
      limit: 2,
      what: "bun dev/check.ts --no-limit",
      log: console.log,
      maxWaitMs: 120_000,
      yields: true,
    })
  : { waitedMs: 0, free() {}, setActive(_active: boolean) {} };
let yielding: Promise<void> | null = null;
/** Cooperatively yields between unit batches while a gate or live round runs, instead of getting SIGSTOPped mid-test. */
const yieldIfBusy = (): Promise<void> => {
  if (!coordinated) return Promise.resolve();
  if (!activeLock(erga, "tests") && !activeSlots(erga, "live").length) return Promise.resolve();
  if (!yielding) {
    checkSlot.setActive?.(false);
    yielding = waitUntilClear({
      dir: erga,
      locks: ["tests"],
      slots: ["live"],
      what: "bun dev/check.ts --no-limit",
      log: console.log,
      maxWaitMs: 120_000,
    })
      .then(() => {})
      .finally(() => {
        yielding = null;
        checkSlot.setActive?.(true);
      });
  }
  return yielding;
};
try {
  if (coordinated) {
    await yieldIfBusy();
    t0 = performance.now();
  }
  recordLoadSpike(erga, { trigger: "check:start", active: machineActive(erga) });
  const inlineReady = process.env.ERGA_BUILT == "1" ? { ok: true, out: "" } : await run(["bun", "client/build.ts", "--inline"]);
  if (!inlineReady.ok) {
    console.log(`FAIL  build inline (${since()} ms)\n${inlineReady.out}`);
    rmSync(tmp, { recursive: true, force: true });
    process.exit(1);
  }
  const busy = Boolean(activeLock(erga, "tests") || activeSlots(erga, "live").length);
  const unitJobs = checkUnitJobs(availableParallelism(), { busy, load1m: loadavg()[0] });

  await Promise.all([
    process.env.ERGA_FORMATTED == "1"
      ? Promise.resolve()
      : step("format", async () => {
          await yieldIfBusy();
          return run(["node_modules/.bin/biome", "format", "--colors=off", "."]);
        }),
    step("lint", async () => {
      if (!lintable.length) return { ok: true, out: "", note: "no file to lint" };
      await yieldIfBusy();
      return {
        ...(await run(["node_modules/.bin/biome", "lint", "--colors=off", "--no-errors-on-unmatched", ...lintable])),
        note: `${lintable.length} files`,
      };
    }),
    step("typecheck", async () => {
      await yieldIfBusy();
      // The load of Vite's configuration writes the Worker's types (.cloudflare/types): first in a new folder.
      viteLoaded = config || !existsSync(join(ROOT, ".cloudflare/types"));
      const loaded = viteLoaded ? await run(VITE_CONFIG) : { ok: true, out: "" };
      if (!loaded.ok) return loaded;
      const rs = await Promise.all(
        ["tsconfig.json", "tsconfig.workers.json", "tsconfig.browser.json"].map((p) => run(["node_modules/.bin/tsc", "-p", p]))
      );
      return {
        ok: rs.every((r) => r.ok),
        out: rs
          .map((r) => r.out)
          .filter(Boolean)
          .join("\n"),
      };
    }),
    step("unit tests", async () => {
      const r = await runUnit([...hit.keys()], {
        jobs: unitJobs,
        ...(noLimit ? {} : { limitMs: LIMIT_MS - since() }),
        env: { ERGA_BUILT: "1" },
        beforeBatch: coordinated ? yieldIfBusy : undefined,
      });
      if (r.unfinished.length)
        notRun.push(`${r.unfinished.length} unit test files that the time limit stopped (bun test ${r.unfinished.join(" ")})`);
      const done = hit.size - r.unfinished.length;
      return {
        ok: !r.failed.length,
        out: r.failed.map((f) => f.out).join("\n\n"),
        note: `${done} of ${tests.length} files, ${r.passed} tests`,
      };
    }),
  ]);
} finally {
  recordLoadSpike(erga, { trigger: "check:end", active: machineActive(erga) });
  checkSlot.free();
}

if (tests.length > hit.size) notRun.push(`${tests.length - hit.size} unit test files that the change does not reach`);
if (!viteLoaded) notRun.push("the load of Vite's configuration");
notRun.push("the browser tests");
console.log(`not run: ${notRun.join("; ")}. The gate runs the suite, one time: bun erga test <branch>`);
console.log(`quick check ${ok ? "passed" : "FAILED"} (${(since() / 1000).toFixed(1)} s)`);
rmSync(tmp, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
