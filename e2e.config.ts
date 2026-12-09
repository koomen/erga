// The browser tests, under e2e with its web engine. Pure unit tests stay under `bun test`. tests/e2e/run.ts runs both, and
// picks which browser tests with ERGA_E2E:
//
//   suite (the default)   the one suite (bun run test): every e2e file but tests/e2e/live. One worker for every 2 usable cores.
//   all                   any file named on the command line (bun run test:e2e tests/e2e/live/agent-live.e2e.ts)
//
// A journey (tests/e2e/helpers/fixtures.ts) is one user path on one page, its steps in order. Each file makes its own data,
// and all files run on one kind of server (servers.main), which a worker starts once and keeps. Every step has a time
// limit (ERGA_TEST_MS, below); every wait is a condition (locators, expect.poll, until), never a pause.
//
// This file is imported by the runner and again by every worker. The first import makes the environment hermetic
// and builds the editor's files and the release once for every dev server (ERGA_BUILT); the workers inherit it.

import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import type { E2EConfig } from "e2e";
import { busyCores, scaleMs, testJobs, timeFactor } from "./tests/e2e/helpers/cores";
import { cleanEnv, hermetic, ROOT } from "./tests/e2e/helpers/env";
import { engine } from "./tests/e2e/helpers/engine";
import { buildWorker } from "./tests/e2e/helpers/worker-build";

process.env.E2E_TELEMETRY_DISABLED = "1";
/**
 * The time limits scale with the machine's load as the run starts (timeFactor): once, in the runner; the workers
 * inherit it, and `until` and `expect.poll` use it too (tests/e2e/helpers/fixtures.ts).
 */
process.env.ERGA_TIME_FACTOR ||= String(timeFactor(loadavg()[0], availableParallelism(), busyCores()));
const FACTOR = Number(process.env.ERGA_TIME_FACTOR);
/** Each test's time limit (tests/e2e/helpers/fixtures.ts gives it to every test that doesn't name its own). Leaves headroom above DISK_MS (15 s * FACTOR). */
process.env.ERGA_TEST_MS ||= String(scaleMs(25_000, FACTOR));
if (hermetic()) {
  if (!process.env.ERGA_BUILT) {
    const r = spawnSync("bun", ["client/build.ts"], {
      cwd: ROOT,
      env: cleanEnv(),
      stdio: ["ignore", "ignore", "inherit"],
      timeout: 180_000,
    });
    if (r.status != 0) throw new Error(`client/build.ts failed (${r.error?.message ?? `exit ${r.status}`})`);
    process.env.ERGA_BUILT = "1";
  }
  // The Worker, built once for every test server (tests/e2e/helpers/worker-build.ts). ERGA_TEST_SERVER=dev: dev servers
  // (`vite dev`, as `bun start`), to see whether a failure is the build's.
  if (!process.env.ERGA_PREVIEW_ROOT && process.env.ERGA_TEST_SERVER != "dev") {
    const root = (process.env.ERGA_PREVIEW_ROOT = buildWorker());
    process.on("exit", () => rmSync(root, { recursive: true, force: true }));
  }
}

const all = process.env.ERGA_E2E == "all";
const TESTS = all ? ["tests/e2e/**/*.e2e.ts"] : ["tests/e2e/**/*.e2e.ts", "!tests/e2e/live/**"];
/** One worker for every 2 usable cores: a worker for each core was no faster (248 s and 247 s on 16 cores). TEST_JOBS=n picks it. */
const workers = testJobs().jobs;

export default {
  projectId: "erga",
  // The app's address is each worker's own dev server, so tests navigate by full URL; this is never opened.
  targets: [{ name: "web", engine, app: { url: "http://127.0.0.1:9" } }],
  tests: TESTS,
  // Not a test's limit (ERGA_TEST_MS is): e2e gives this to each test.beforeAll too, which starts the worker's dev
  // servers. Four cold starts at once in a 4-core VM take longer than a test may.
  timeout: 90_000,
  assertionTimeout: scaleMs(5_000, FACTOR),
  actionTimeout: scaleMs(5_000, FACTOR),
  // A worker killed for a test that blocked it is replaced after this; teardown gets as long.
  cleanupTimeout: 10_000,
  launchTimeout: 60_000,
  workers,
  retries: 0,
  // No trace: its record of every action took a tenth of the run. For a failed test: bun run test:e2e <file> --trace on
  trace: "off",
  video: "off",
  output: ".e2e",
  reporters: ["list"],
  cache: "off",
} satisfies E2EConfig;
