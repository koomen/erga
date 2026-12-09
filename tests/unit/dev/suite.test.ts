// The one suite keeps its design (tests/e2e/COVERAGE.md): each browser test file of the suite has a row with a budget, the
// budgets sum to no more than the suite's whole budget, and every file runs on the one kind of server, so that a
// worker starts one server and keeps it. tests/e2e/budget.ts reads the map; tests/e2e/run.ts holds each run to it.

import { expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fastGitEnv, GIT_BIN, sh } from "../../../deploy/root";
import { MODEL, oracles, planUnitJobs, runUnit } from "../../../dev/unit";
import { budgets, overBudget, TOTAL_S } from "../../e2e/budget";

const ROOT = resolve(import.meta.dir, "../../..");
/** The suite's files: every e2e file but the live checks, which run by name only. */
const suite = [...new Glob("tests/e2e/**/*.e2e.ts").scanSync(ROOT)].filter((f) => !f.startsWith("tests/e2e/live/")).sort();
const map = budgets(readFileSync(join(ROOT, "tests/e2e/COVERAGE.md"), "utf8"));

test("the map names each file of the suite, with a budget, and no file that is gone", () => {
  expect([...map.keys()].sort()).toEqual(suite);
});

// The unit tests are the files under tests/, the gate model's check (MODEL), and dev/oracles/ (oracles), in every run.
test("the suite runs every test file of the gate's model and oracles, and dev/ has no other", () => {
  expect([...MODEL, ...oracles(ROOT)].sort()).toEqual([...new Glob("dev/**/*.test.ts").scanSync(ROOT)].sort());
  expect(MODEL.length).toBe(3);
  expect(readFileSync(join(ROOT, "tests/e2e/run.ts"), "utf8")).toContain("const files = [...MODEL, ...oracles(ROOT), ");
});

test(`the budgets sum to at most ${TOTAL_S} s of test time`, () => {
  expect([...map.values()].reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(TOTAL_S);
});

test("the map's rows are read, and a file over its budget is named, the worst first", () => {
  const rows = budgets(
    "| Id | File | Risk | Budget (s) |\n|---|---|---|---|\n| E1 | `tests/e2e/editor/typing.e2e.ts` | Typed text is lost. | 12 |\n| V1 | `tests/e2e/viewer/open.e2e.ts` | A blank page. | 2.5 |\n"
  );
  expect([...rows]).toEqual([
    ["tests/e2e/editor/typing.e2e.ts", 12],
    ["tests/e2e/viewer/open.e2e.ts", 2.5],
  ]);
  const result = (file: string, ...ms: number[]) => ({ file, attempts: ms.map((durationMs) => ({ durationMs })) });
  const report = {
    run: {
      // A plain test's time is its own. A journey's is its group's: its steps have no time of their own here.
      results: [
        result("tests/e2e/editor/typing.e2e.ts", 3000),
        result("tests/e2e/editor/typing.e2e.ts"),
        result("tests/e2e/viewer/open.e2e.ts", 2000, 4000),
        result("tests/e2e/other.e2e.ts", 99_000),
      ],
      serialGroups: [result("tests/e2e/editor/typing.e2e.ts", 6000), result("tests/e2e/editor/typing.e2e.ts", 4500)],
    },
  };
  expect(overBudget(report, rows)).toEqual([
    { file: "tests/e2e/viewer/open.e2e.ts", seconds: 6, budget: 2.5 },
    { file: "tests/e2e/editor/typing.e2e.ts", seconds: 13.5, budget: 12 },
  ]);
});

test("unit runner batches clean files by folder, combines model+bugs, keeps isolated/heavy solo, and separates release waiters", () => {
  const texts: Record<string, string> = {
    "dev/machines/gate/model/agreement.test.ts": "test('a', () => {})",
    "dev/machines/gate/model/model.test.ts": "suite()",
    "dev/machines/gate/model/bugs.test.ts": "suite()",
    "dev/oracles/alpha/a.oracle.test.ts": "defineOracle()",
    "dev/oracles/alpha/b.oracle.test.ts": "defineOracle()",
    "dev/oracles/beta/c.oracle.test.ts": "defineOracle()",
    "tests/rules/agent-actions.test.ts": "mock.module('x', () => ({}))",
    "tests/rules/imports.test.ts": "spawnSync('git', ['ls-files'])",
    "tests/rules/paths.test.ts": "spawnSync('git', ['ls-files'])",
    "tests/rules/worker-start.test.ts": "resolveConfig({}, 'build')",
    "tests/unit/bridge/slow.test.ts": "import { ergaWith } from '../../helpers/erga-doc.ts'",
    "tests/unit/bridge/typed-serve.test.ts": "Bun.serve<{ k: number }>({ port: 0, fetch() { return new Response(); } })",
    "tests/unit/dev/git-small.test.ts": "import { gitWorld } from '../../helpers/git-world.ts'",
    "tests/unit/server/env.test.ts": "process.env.FOO = '1'",
    "tests/unit/server/a.test.ts": "expect(1).toBe(1)",
    "tests/unit/server/b.test.ts": "expect(2).toBe(2)",
    "tests/unit/templates/keys1.test.ts": "import { keys } from '../../helpers/page-keys.ts'",
    "tests/unit/templates/keys2.test.ts": "import { keys } from '../../helpers/page-keys.ts'",
    "tests/unit/deploy/worker.test.ts": "import { Miniflare } from 'miniflare'; import '../../helpers/deploys.ts'",
    "tests/unit/deploy/fast1.test.ts": "import '../../helpers/deploys.ts'",
    "tests/unit/deploy/fast2.test.ts": "import '../../helpers/deploys.ts'",
  };
  const p = planUnitJobs(Object.keys(texts), (f) => texts[f]!);
  // Model+bugs share one process; agreement stays solo; very-slow git/gaps heavy files come before other heavy/oracles/isolated/clean batches (pure page-keys batch together).
  expect(p.ready).toEqual([
    ["dev/machines/gate/model/agreement.test.ts"],
    ["dev/machines/gate/model/model.test.ts", "dev/machines/gate/model/bugs.test.ts"],
    ["tests/unit/dev/git-small.test.ts"],
    ["tests/unit/bridge/typed-serve.test.ts"],
    ["tests/unit/bridge/slow.test.ts"],
    ["dev/oracles/alpha/a.oracle.test.ts", "dev/oracles/alpha/b.oracle.test.ts"],
    ["dev/oracles/beta/c.oracle.test.ts"],
    ["tests/rules/agent-actions.test.ts"],
    ["tests/unit/server/env.test.ts"],
    ["tests/rules/imports.test.ts", "tests/rules/paths.test.ts"],
    ["tests/unit/server/a.test.ts", "tests/unit/server/b.test.ts"],
    ["tests/unit/templates/keys1.test.ts", "tests/unit/templates/keys2.test.ts"],
  ]);
  // Release-waiting heavy/wipes files stay solo first (largest first, LPT), clean release readers batch together.
  expect(p.waiting).toEqual([
    ["tests/unit/deploy/worker.test.ts"],
    ["tests/rules/worker-start.test.ts"],
    ["tests/unit/deploy/fast1.test.ts", "tests/unit/deploy/fast2.test.ts"],
  ]);
});

test("GIT_BIN runs git and fastGitEnv preserves existing PATH entries", () => {
  expect(sh([GIT_BIN, "--version"]).ok).toBe(true);
  const env = fastGitEnv({ PATH: "/custom/bin:/usr/bin" });
  expect(env.PATH).toContain("/custom/bin:/usr/bin");
  // Idempotent when called twice.
  expect(fastGitEnv(env).PATH).toBe(env.PATH);
});

test("runUnit calls beforeBatch before spawning each batch so checks can yield to active gates", async () => {
  let hooks = 0;
  const r = await runUnit(["tests/unit/dev/cores.test.ts"], {
    jobs: 1,
    beforeBatch: async () => {
      hooks++;
    },
  });
  expect(hooks).toBe(1);
  expect(r.failed).toEqual([]);
  expect(r.passed).toBeGreaterThan(0);
});
