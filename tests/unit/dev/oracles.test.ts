import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Arbitrary, Effect, Schema } from "effect";
import {
  assertObservationData,
  DEADLINE_CAP_MS,
  deadline,
  defineOracle,
  differs,
  encodeData,
  evaluateOnce,
  OracleDataError,
  type OracleSpec,
  pass,
  sameData,
  scheduleFrom,
  violation,
} from "../../../dev/oracles/index.ts";
import { runCampaign } from "../../../dev/oracles/core.ts";
import { instrumentFile } from "../../../dev/oracles/gaps.ts";
import { scanOracles } from "../../../dev/oracles/map.ts";

describe("dev/oracles data encoding and validation", () => {
  test("accepts valid data and distinguishes -0, NaN, bigint, undefined vs absent, Map, Set, Error", () => {
    const sample = {
      negZero: -0,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      big: 42n,
      undef: undefined,
      map: new Map<string, number>([
        ["b", 2],
        ["a", 1],
      ]),
      set: new Set(["x", "y"]),
      err: new TypeError("boom"),
      bytes: new Uint8Array([0, 15, 255]),
    };
    expect(() => assertObservationData(sample)).not.toThrow();
    expect(sameData(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(sameData(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    expect(sameData(-0, 0)).toBe(false);
    expect(sameData(Number.NaN, Number.NaN)).toBe(true);
    expect(sameData({ a: undefined }, {})).toBe(false);
    expect(sameData({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
    expect(encodeData({ a: 1, b: 2 }) === encodeData({ b: 2, a: 1 })).toBe(false);
  });

  test("rejects Date, class instances, getters, functions, and cycles with path", () => {
    expect(() => assertObservationData({ when: new Date() }, "obs")).toThrow(OracleDataError);
    expect(() => assertObservationData({ fn: () => 1 }, "obs")).toThrow(/obs\.fn/);
    const withGetter = Object.defineProperty({}, "x", { enumerable: true, get: () => 1 });
    expect(() => assertObservationData(withGetter, "obs")).toThrow(/obs\.x/);
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() => assertObservationData(cyc, "obs")).toThrow(/circular/);
  });
});

describe("dev/oracles evaluation, law-latch shrinking, replay, and dual-target", () => {
  test("partial trace violation beats subsequent driver throw", async () => {
    const spec: OracleSpec<number, number, number> = {
      id: "test:partial-trace",
      law: { id: "double", statement: "output equals 2*n", authority: "self-test" },
      histories: {},
      model: (n) => n * 2,
      targets: [
        {
          name: "broken",
          kind: "real",
          drive(n, observe) {
            observe("result", n * 2 + 1);
            throw new Error("late crash");
          },
        },
      ],
      check: (_n, trace, expected) => {
        const got = trace.find((o) => o.checkpoint === "result")?.value;
        return differs("double", "result", got, expected) ?? pass;
      },
    };
    const res = await evaluateOnce(spec, spec.targets[0]!.drive, 5);
    expect(res.ok).toBe(false);
    expect(res.failure?.kind).toBe("violation");
    expect(res.failure?.law).toBe("double");
    expect(res.failure?.cause).toBeInstanceOf(Error);
  });

  test("a check that throws is a failure with its own kind, never a throw of the run", async () => {
    const spec: OracleSpec<number, number, number> = {
      id: "test:check-throws",
      law: { id: "reads-a-field", statement: "the check reads a field of the result", authority: "self-test" },
      histories: {},
      model: (n) => n,
      targets: [{ name: "nothing", kind: "real", drive: (_n, observe) => observe("result", null) }],
      check: (_n, trace) => ((trace[0]!.value as { size: number }).size == 0 ? pass : pass),
    };
    const res = await evaluateOnce(spec, spec.targets[0]!.drive, 1);
    expect(res.ok).toBe(false);
    expect(res.failure?.kind).toBe("check-error");
    expect(res.failure?.classKey).toBe("check-error");
    expect(res.failure?.law).toBe("reads-a-field");
    expect(res.failure?.message).toStartWith("check threw: ");
    expect(res.failure?.cause).toBeInstanceOf(TypeError);
  });

  test("law-latch shrinking stays on the initial failing law and Effect replay token reproduces it", async () => {
    // n >= 20 breaks law-big; 1 <= n <= 5 breaks law-small.
    // A naive shrinker starting at n=25 would shrink down to n=1 and switch to law-small!
    const arb = Arbitrary.schema(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 50 }))));
    const spec: OracleSpec<number, number, null> = {
      id: "test:law-latch",
      law: { id: "laws", statement: "no big or small failures", authority: "self-test" },
      arbitrary: arb,
      histories: { runs: 60, maxShrinks: 200 },
      model: () => null,
      targets: [
        {
          name: "target",
          kind: "real",
          drive(n, observe) {
            observe("n", n);
          },
        },
      ],
      check: (n) => {
        if (n >= 20) return violation("law-big", "n", `n=${n} >= 20`);
        if (n >= 1 && n <= 5) return violation("law-small", "n", `n=${n} in [1,5]`);
        return pass;
      },
    };

    // Find a seed whose FIRST failure is law-big (n >= 20), then verify shrinking lands at n = 20 (NOT n = 1).
    let tested = false;
    for (let seed = 0; seed < 50; seed++) {
      const res = await runCampaign(spec, spec.targets[0]!, { seed, runs: 80, unit: `seed-${seed}` });
      if (!res.ok && res.failure.law === "law-big") {
        expect(res.shrunkInput).toBe(20);
        // Replay token must reproduce the exact same shrunk failure!
        const replayed = await runCampaign(spec, spec.targets[0]!, { replay: res.replay, unit: "replay" });
        expect(replayed.ok).toBe(false);
        if (!replayed.ok) {
          expect(replayed.failure.law).toBe("law-big");
          expect(replayed.shrunkInput).toBe(20);
        }
        // Once the bug is fixed, replaying the same token passes (Effect 4 ReplayMismatch("PropertyPassed")).
        const fixed = await runCampaign({ ...spec, check: () => pass }, spec.targets[0]!, { replay: res.replay, unit: "replay-fixed" });
        expect(fixed.ok).toBe(true);
        tested = true;
        break;
      }
    }
    expect(tested).toBe(true);
  });

  test("reach tracking catches missed required states and undeclared states", async () => {
    const spec: OracleSpec<number, number, null> = {
      id: "test:reach",
      law: { id: "ok", statement: "always ok", authority: "self-test" },
      histories: {},
      states: ["entered-zero"],
      model: () => null,
      targets: [
        {
          name: "t",
          kind: "real",
          drive(n, observe) {
            if (n === 0) observe("reach", "entered-zero");
            if (n === 99) observe("reach", "typo-state");
          },
        },
      ],
      check: () => pass,
    };
    expect((await evaluateOnce(spec, spec.targets[0]!.drive, 0, ["entered-zero"])).ok).toBe(true);
    const missed = await evaluateOnce(spec, spec.targets[0]!.drive, 1, ["entered-zero"]);
    expect(missed.failure?.kind).toBe("missed-reach");
    const undeclared = await evaluateOnce(spec, spec.targets[0]!.drive, 99);
    expect(undeclared.failure?.kind).toBe("undeclared-reach");
  });
});

// Register a live dual-target + calibration + determinism oracle so bun:test exercises defineOracle end-to-end.
const ClampInput = Schema.Struct({
  value: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: -50, maximum: 50 }))),
  min: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: -20, maximum: 0 }))),
  max: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 20 }))),
});

defineOracle({
  id: "self-test:clamp-dual-target",
  law: {
    id: "clamp.bounds",
    statement: "For every value and min <= max, clamp stays within [min, max] and preserves in-range values.",
    authority: "self-test",
  },
  arbitrary: Arbitrary.schema(ClampInput),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      {
        name: "below-min",
        enters: ["clamped-low"],
        bases: 2,
        build: (h) => ({ ...h, value: h.min - 5 }),
      },
    ],
    fixed: [{ name: "exact-boundary", history: { value: 0, min: 0, max: 0 } }],
  },
  states: ["clamped-low"],
  measured: ["clamped-high", "in-range"],
  model: (h) => Math.min(h.max, Math.max(h.min, h.value)),
  targets: [
    {
      name: "real-clamp",
      kind: "real",
      drive(h, observe) {
        const out = h.value < h.min ? h.min : h.value > h.max ? h.max : h.value;
        observe("reach", h.value < h.min ? "clamped-low" : h.value > h.max ? "clamped-high" : "in-range");
        observe("out", out);
      },
    },
    {
      name: "toy-clamp",
      kind: "toy",
      drive(h, observe) {
        return Effect.sync(() => {
          const out = Math.min(h.max, Math.max(h.min, h.value));
          observe("reach", h.value < h.min ? "clamped-low" : h.value > h.max ? "clamped-high" : "in-range");
          observe("out", out);
        });
      },
    },
  ],
  differential: {
    against: ["real-clamp", "toy-clamp"],
    project: (trace) => trace.find((o) => o.checkpoint === "out")?.value,
  },
  check: (_h, trace, expected) => {
    const out = trace.find((o) => o.checkpoint === "out")?.value;
    return differs("clamp.bounds", "out", out, expected) ?? pass;
  },
  calibrations: [
    {
      name: "off-by-one-corrupt",
      law: "clamp.bounds",
      history: "below-min",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "out" ? { ...o, value: (o.value as number) + 1 } : o)),
    },
  ],
});

describe("dev/oracles/gaps AST instrumentation and CLI", () => {
  test.concurrent("instrumentFile emits valid TS with mutant sites and gaps.ts classifies killed, survived, and uncovered", async () => {
    const src = [
      "export function absAdd(a: number, b: number, dead = false): number {",
      "  if (dead) return -999;",
      "  const x = a < 0 ? -a : a;",
      "  return x + b;",
      "}",
    ].join("\n");
    const inst = await instrumentFile("sample.ts", src);
    expect(inst.sites.length).toBeGreaterThan(3);
    expect(inst.code).toContain("__gmBin(");
    expect(inst.code).toContain("__gmIf(");

    // End-to-end CLI check on a temporary target + oracle outside the repo
    const dir = mkdtempSync(join(tmpdir(), "erga-gaps-selftest-"));
    try {
      const targetFile = join(dir, "math.ts");
      const oracleFile = join(dir, "math.oracle.test.ts");
      const indexImport = resolve(import.meta.dir, "../../../dev/oracles/index.ts");
      writeFileSync(targetFile, src, "utf8");
      writeFileSync(
        oracleFile,
        [
          `import { defineOracle, differs, pass } from ${JSON.stringify(indexImport)};`,
          `import { absAdd } from ${JSON.stringify(targetFile)};`,
          "defineOracle({",
          '  id: "selftest:absAdd",',
          '  law: { id: "math.abs", statement: "returns |a| + b", authority: "self-test" },',
          "  histories: {",
          "    fixed: [",
          '      { name: "neg", history: { a: -3, b: 4 } },',
          '      { name: "pos", history: { a: 5, b: 2 } },',
          '      { name: "zero", history: { a: 0, b: 1 } },',
          "    ],",
          "  },",
          "  model: (h) => Math.abs(h.a) + h.b,",
          '  targets: [{ name: "real", kind: "real", drive(h, observe) { observe("out", absAdd(h.a, h.b)); } }],',
          '  check: (_h, t, exp) => differs("math.abs", "out", t[0]?.value, exp) ?? pass,',
          "});",
        ].join("\n"),
        "utf8"
      );

      const gapsScript = resolve(import.meta.dir, "../../../dev/oracles/gaps.ts");
      const proc = Bun.spawn(["bun", gapsScript, targetFile, "--oracle", oracleFile, "--jobs", "1", "--json"], {
        cwd: resolve(import.meta.dir, "../../.."),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, `gaps.ts stderr: ${err}`).toBe(0);
      const report = JSON.parse(out) as { total: number; covered: number; counts: Record<string, number>; files: { file: string }[] };
      expect(report.total).toBeGreaterThan(3);
      expect(report.counts.killed).toBeGreaterThanOrEqual(4);
      // `if (dead) return -999`: the return statement inside the dead branch is uncovered!
      expect(report.counts.uncovered).toBeGreaterThanOrEqual(1);
      expect(report.files.length).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.concurrent("each site's line is its line in the TS, past text the transform writes differently", async () => {
    // The transform writes 'no such doc' and 10_000 its own way; the text search lost its place there (line 2 went to
    // line 7, and every site after it was wrong).
    const src = [
      "export function f(x: number, y: string): string | number {",
      "  if (x > 1) return 'no such doc';",
      "  if (x > 10_000) return 2;",
      "  type T = { a: string };",
      "  const t: T = { a: y };",
      "  if (t.a == 'b') return 3;",
      '  return y ?? "no such doc";',
      "}",
    ].join("\n");
    const lines = src.split("\n");
    const { sites } = await instrumentFile("doc.ts", src);
    const at = (op: string) => sites.filter((s) => s.op === op).map((s) => s.line);
    expect(at("branch-true")).toEqual([2, 3, 6]);
    expect(at("string-empty")).toEqual([2, 6, 7]);
    expect(at("nullish-left")).toEqual([7]);
    for (const s of sites) expect(lines[s.line - 1]!.slice(s.col - 1)).not.toBe("");
  });

  test.concurrent("a + that joins text is no fault site: the fault is reached only with two numbers", async () => {
    const src = [
      "export function label(n: number, m: number, name: string): string {",
      "  const sum = n + m;",
      "  const text = `a${name}` + `b` + name;",
      '  const more = name + ("x" + name) + sum;',
      "  return text + more;",
      "}",
      "export const next = (n: number): number => n + 1;",
      "export const twice = (n: number): number => 2 + n + n;",
    ].join("\n");
    const { sites } = await instrumentFile("join.ts", src);
    // (Line 5 joins two names: whether they are text is not known before the run, so it stays a site. A number
    // written out joins no text: lines 7 and 8, the last with its two +.)
    expect(sites.filter((s) => s.op === "arithmetic-step").map((s) => s.line)).toEqual([2, 5, 7, 8, 8]);
  });

  test.concurrent("new mutation operators (nullish, ternary, string, array), monotonic mapLine, and owns auto-discovery", async () => {
    const src = [
      "export function pickLabel(x: string | null, items: string[]): string {",
      '  const a = x ?? "fallback";',
      '  const b = items.length > 0 ? a : "empty";',
      '  const list = [b, "tag"];',
      '  if (x != null) return list.join(":");',
      '  if (x != null) return "dead";',
      '  return list.join(":");',
      "}",
    ].join("\n");
    const inst = await instrumentFile("label.ts", src);
    const ops = new Set(inst.sites.map((s) => s.op));
    expect(ops.has("nullish-left")).toBe(true);
    expect(ops.has("nullish-right")).toBe(true);
    expect(ops.has("ternary-then")).toBe(true);
    expect(ops.has("ternary-else")).toBe(true);
    expect(ops.has("string-empty")).toBe(true);
    expect(ops.has("array-empty")).toBe(true);

    // Consecutive identical `if (x != null)` lines (5 and 6) must map to distinct line numbers!
    const ifLines = inst.sites.filter((s) => s.op === "branch-true").map((s) => s.line);
    expect(ifLines).toEqual([5, 6]);

    // Auto-discovery via `owns` without passing target file on the CLI:
    const dir = mkdtempSync(join(tmpdir(), "erga-gaps-owns-"));
    try {
      const targetFile = join(dir, "label.ts");
      const oracleFile = join(dir, "label.oracle.test.ts");
      const indexImport = resolve(import.meta.dir, "../../../dev/oracles/index.ts");
      writeFileSync(targetFile, src, "utf8");
      writeFileSync(
        oracleFile,
        [
          `import { defineOracle, differs, pass } from ${JSON.stringify(indexImport)};`,
          `import { pickLabel } from ${JSON.stringify(targetFile)};`,
          "defineOracle({",
          '  id: "selftest:owns",',
          `  owns: [${JSON.stringify(targetFile)}],`,
          '  law: { id: "label.ok", statement: "returns label:tag", authority: "self-test" },',
          "  histories: {",
          "    fixed: [",
          '      { name: "with-x", history: { x: "hi", items: ["a"] } },',
          '      { name: "null-x", history: { x: null, items: ["a"] } },',
          '      { name: "empty-items", history: { x: "hi", items: [] } },',
          "    ],",
          "  },",
          '  model: (h: { x: string | null; items: string[] }) => `${h.items.length > 0 ? (h.x ?? "fallback") : "empty"}:tag`,',
          '  targets: [{ name: "real", kind: "real", drive(h, observe) { observe("out", pickLabel(h.x, h.items)); } }],',
          '  check: (_h, t, exp) => differs("label.ok", "out", t[0]?.value, exp) ?? pass,',
          "});",
        ].join("\n"),
        "utf8"
      );

      const gapsScript = resolve(import.meta.dir, "../../../dev/oracles/gaps.ts");
      // --id selects one law in a multi-law oracle file:
      const multiFile = join(dir, "multi.oracle.test.ts");
      writeFileSync(
        multiFile,
        [
          `import { defineOracle, differs, pass } from ${JSON.stringify(indexImport)};`,
          `import { pickLabel } from ${JSON.stringify(targetFile)};`,
          "defineOracle({",
          '  id: "selftest:first",',
          `  owns: [${JSON.stringify(targetFile)}],`,
          '  law: { id: "label.first", statement: "returns label:tag", authority: "self-test" },',
          '  histories: { fixed: [{ name: "with-x", history: { x: "hi", items: ["a"] } }] },',
          '  model: () => "hi:tag",',
          '  targets: [{ name: "real", kind: "real", drive(h, observe) { observe("out", pickLabel(h.x, h.items)); } }],',
          '  check: (_h, t, exp) => differs("label.first", "out", t[0]?.value, exp) ?? pass,',
          "});",
          "defineOracle({",
          '  id: "selftest:second",',
          `  owns: [${JSON.stringify(targetFile)}],`,
          '  law: { id: "label.second", statement: "returns empty:tag", authority: "self-test" },',
          '  histories: { fixed: [{ name: "empty", history: { x: null, items: [] } }] },',
          '  model: () => "empty:tag",',
          '  targets: [{ name: "real", kind: "real", drive(h, observe) { observe("out", pickLabel(h.x, h.items)); } }],',
          '  check: (_h, t, exp) => differs("label.second", "out", t[0]?.value, exp) ?? pass,',
          "});",
        ].join("\n"),
        "utf8"
      );
      const runGaps = async (args: string[]) => {
        const p = Bun.spawn(["bun", gapsScript, ...args, "--jobs", "1", "--json"], {
          cwd: resolve(import.meta.dir, "../../.."),
          stdout: "pipe",
          stderr: "pipe",
        });
        const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
        return { out, err, code };
      };
      const [fullRun, idRun, linesRun] = await Promise.all([
        runGaps(["--oracle", oracleFile]),
        runGaps(["--oracle", multiFile, "--id", "selftest:first"]),
        runGaps([targetFile, "--oracle", oracleFile, "--lines", "1-3"]),
      ]);
      expect(fullRun.code, `gaps.ts stderr: ${fullRun.err}`).toBe(0);
      const report = JSON.parse(fullRun.out) as { total: number; counts: Record<string, number>; files: { file: string }[] };
      expect(report.files.length).toBe(1);
      expect(report.counts.killed).toBeGreaterThanOrEqual(8);
      expect(idRun.code, `gaps.ts --id stderr: ${idRun.err}`).toBe(0);
      const idReport = JSON.parse(idRun.out) as { covered: number; counts: Record<string, number> };
      expect(idReport.covered).toBeGreaterThan(0);
      expect(idReport.counts.killed).toBeGreaterThanOrEqual(2);
      expect(idReport.counts.killed).toBeLessThan(report.counts.killed);
      expect(linesRun.code, `gaps.ts --lines stderr: ${linesRun.err}`).toBe(0);
      const linesReport = JSON.parse(linesRun.out) as { total: number };
      expect(linesReport.total).toBeGreaterThan(0);
      expect(linesReport.total).toBeLessThan(report.total);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.concurrent("dev/oracles/map.ts emits per-area coverage and file -> oracle JSON including sibling helper oracles", async () => {
    const mapScript = resolve(import.meta.dir, "../../../dev/oracles/map.ts");
    const root = resolve(import.meta.dir, "../../..");
    const proc = Bun.spawn(["bun", mapScript, "shared/bytes.ts", "client/shell/shell-room.ts", "--json"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, `map.ts stderr: ${err}`).toBe(0);
    const parsed = JSON.parse(out) as {
      areas: { area: string; owned: number; total: number }[];
      totalOracleFiles: number;
      totalLaws: number;
      files: { file: string; oracles: { oracleFile: string; ids: string[] }[] }[];
    };
    expect(parsed.areas.length).toBeGreaterThan(10);
    expect(parsed.totalOracleFiles).toBeGreaterThan(10);
    expect(parsed.totalLaws).toBeGreaterThan(100);
    expect(parsed.files.length).toBe(2);
    const bytesRow = parsed.files.find((f) => f.file === "shared/bytes.ts");
    expect(bytesRow?.oracles[0]?.oracleFile).toBe("dev/oracles/edits/edits.oracle.test.ts");
    expect(bytesRow?.oracles[0]?.ids.length).toBeGreaterThan(0);
    const shellRow = parsed.files.find((f) => f.file === "client/shell/shell-room.ts");
    const editorRef = shellRow?.oracles.find((o) => o.oracleFile === "dev/oracles/editor/editor.oracle.test.ts");
    expect(editorRef?.ids).toContain("client.editor-start-and-socket");
    expect(editorRef?.ids).toContain("client.shell-room-and-port-protocol");

    // scanOracles follows relative sibling helpers and flags unimported helper oracles as orphans:
    const dir = mkdtempSync(join(tmpdir(), "erga-map-helpers-"));
    try {
      mkdirSync(join(dir, "dev/oracles/sample"), { recursive: true });
      writeFileSync(
        join(dir, "dev/oracles/sample/main.oracle.test.ts"),
        `import "./extra.ts";\ndefineOracle({ id: "sample.main", owns: ["server/app.ts"], law: { id: "M", authority: "server/app.ts" } });\n`,
        "utf8"
      );
      writeFileSync(
        join(dir, "dev/oracles/sample/extra.ts"),
        `defineOracle({ id: "sample.extra", owns: ["server/app.ts"], law: { id: "E", authority: "server/app.ts" } });\n`,
        "utf8"
      );
      writeFileSync(
        join(dir, "dev/oracles/sample/orphan.ts"),
        `defineOracle({ id: "sample.orphan", owns: ["server/app.ts"], law: { id: "O", authority: "server/app.ts" } });\n`,
        "utf8"
      );
      const scanned = scanOracles(dir);
      expect(scanned.oracles.map((o) => [o.oracleFile, o.sourceFile, o.id])).toEqual([
        ["dev/oracles/sample/main.oracle.test.ts", "dev/oracles/sample/main.oracle.test.ts", "sample.main"],
        ["dev/oracles/sample/main.oracle.test.ts", "dev/oracles/sample/extra.ts", "sample.extra"],
      ]);
      expect(scanned.orphanOracles.map((o) => [o.sourceFile, o.id])).toEqual([["dev/oracles/sample/orphan.ts", "sample.orphan"]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.concurrent("gaps.ts persistent worker pool recovers from crashing and timing-out mutants on a single slot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "erga-gaps-recover-"));
    try {
      const targetFile = join(dir, "hazard.ts");
      const oracleFile = join(dir, "hazard.oracle.test.ts");
      writeFileSync(
        targetFile,
        [
          "let poisoned = false;",
          "export function compute(x: number): number {",
          "  if (poisoned) return -1;",
          "  if (x < 0) process.exit(1);",
          "  if (x > 9) { for (;;) {} }",
          "  if (x > 8) { poisoned = true; return -1; }",
          "  return x + 1;",
          "}",
        ].join("\n"),
        "utf8"
      );
      const indexUrl = resolve(import.meta.dir, "../../../dev/oracles/index.ts");
      writeFileSync(
        oracleFile,
        [
          `import { defineOracle, differs, pass } from ${JSON.stringify(indexUrl)};`,
          `import { compute } from ${JSON.stringify(targetFile)};`,
          "defineOracle({",
          '  id: "selftest:hazard",',
          '  law: { id: "inc", statement: "returns x + 1", authority: "self-test" },',
          '  histories: { fixed: [{ name: "one", history: 1 }] },',
          "  model: (n: number) => n + 1,",
          '  targets: [{ name: "real", kind: "real", drive(n, observe) { observe("out", compute(n)); } }],',
          '  check: (_n, t, exp) => differs("inc", "out", t[0]?.value, exp) ?? pass,',
          "});",
        ].join("\n"),
        "utf8"
      );
      const gapsScript = resolve(import.meta.dir, "../../../dev/oracles/gaps.ts");
      const proc = Bun.spawn(["bun", gapsScript, targetFile, "--oracle", oracleFile, "--jobs", "1", "--timeout", "250", "--json"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, `gaps.ts stderr: ${err}`).toBe(0);
      const parsed = JSON.parse(out) as {
        counts: { killed: number; survived: number; uncovered: number; timeout: number };
      };
      // `if (x < 0) -> if (true)` crashes worker (killed); `if (x > 9) -> if (true)` hangs (timeout);
      // `if (x > 8) -> if (true)` poisons module state -> worker respawns so innocent `if (false)` guards still survive.
      expect(parsed.counts.timeout).toBe(1);
      expect(parsed.counts.killed).toBeGreaterThanOrEqual(4);
      expect(parsed.counts.survived).toBeGreaterThanOrEqual(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test.concurrent("gaps.ts names every law that catches a fault (a chance catch apart), goes past a case that waits for ever, and reads a file with a #! line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "erga-gaps-all-"));
    try {
      const targetFile = join(dir, "wait.ts");
      const oracleFile = join(dir, "wait.oracle.test.ts");
      writeFileSync(
        targetFile,
        [
          "#!/usr/bin/env bun",
          "export function next(x: number): number {",
          "  if (x > 100) {",
          "    if (x == 1) for (;;) {}",
          "    return 0;",
          "  }",
          "  return x + 1;",
          "}",
        ].join("\n"),
        "utf8"
      );
      const indexUrl = resolve(import.meta.dir, "../../../dev/oracles/index.ts");
      const law = (id: string, n: number) => [
        "defineOracle({",
        `  id: "selftest:${id}",`,
        `  law: { id: "${id}", statement: "returns x + 1", authority: "self-test" },`,
        `  histories: { fixed: [{ name: "one", history: ${n} }] },`,
        "  model: (n: number) => n + 1,",
        '  targets: [{ name: "real", kind: "real", drive(n, observe) { observe("out", next(n)); } }],',
        `  check: (_n, t, exp) => differs("${id}", "out", t[0]?.value, exp) ?? pass,`,
        "});",
      ];
      writeFileSync(
        oracleFile,
        [
          `import { Arbitrary, Schema } from ${JSON.stringify(Bun.resolveSync("effect", import.meta.dir))};`,
          `import { defineOracle, differs, pass } from ${JSON.stringify(indexUrl)};`,
          `import { next } from ${JSON.stringify(targetFile)};`,
          // (The first law's input waits for ever under `if (true)`; the second law's catches that fault.)
          ...law("waits", 1),
          ...law("catches", 2),
          // (`x > 100` as `x >= 100` shows at 100 alone: this law's fixed case is 100; the next law's is 3, and only
          // its random histories, 99 to 101, meet 100.)
          ...law("edge", 100),
          ...law("chance", 3).map((l) =>
            l.includes("histories:")
              ? "  arbitrary: Arbitrary.schema(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 99, maximum: 101 })))),\n" +
                '  histories: { fixed: [{ name: "one", history: 3 }], fixedSeeds: [], runs: 40 },'
              : l
          ),
        ].join("\n"),
        "utf8"
      );
      const gapsScript = resolve(import.meta.dir, "../../../dev/oracles/gaps.ts");
      const proc = Bun.spawn(["bun", gapsScript, targetFile, "--oracle", oracleFile, "--jobs", "1", "--timeout", "250", "--json"], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, ERGA_GAPS_ALL: "1" },
      });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, `gaps.ts stderr: ${err}`).toBe(0);
      const parsed = JSON.parse(out) as {
        counts: { killed: number; timeout: number };
        sites: { line: number; op: string; status: string; killers?: string[]; byChance?: string[] }[];
      };
      // `if (x > 100)` as `if (true)`: the first law waits for ever, and the second is still asked: it catches the fault.
      const hung = parsed.sites.find((s) => s.line == 3 && s.op == "branch-true" && s.status == "killed");
      expect(hung?.killers, JSON.stringify(parsed.sites.filter((s) => s.line == 3))).toContain("selftest:catches");
      expect(parsed.counts.timeout).toBe(0);
      // `x + 1` as `x - 1`: every law catches it by its fixed case, and each is named.
      const each = parsed.sites.find((s) => s.line == 7 && (s.killers?.length ?? 0) > 1);
      expect(each?.killers?.sort(), JSON.stringify(parsed.sites.filter((s) => s.line == 7))).toEqual([
        "selftest:catches",
        "selftest:chance",
        "selftest:edge",
        "selftest:waits",
      ]);
      // `x > 100` as `x >= 100`: one law catches it by a fixed case; the law that met it by a random history is apart.
      const edge = parsed.sites.find((s) => s.line == 3 && s.op == "comparison-swap");
      expect(edge?.killers, JSON.stringify(edge)).toEqual(["selftest:edge"]);
      expect(edge?.byChance).toEqual(["selftest:chance"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test.concurrent("gaps.ts tries a fault that every case waits on twice, not once a case; kills what its worker started; writes each answer as it ends", async () => {
    // 2026-12-13: a merge.ts fault that each case of the edits oracle waits on ran for 9 hours at 249 of 250 faults,
    // a timeout for each case; and what the run had found was only in its end.
    const dir = mkdtempSync(join(tmpdir(), "erga-gaps-hang-"));
    try {
      const targetFile = join(dir, "hang.ts");
      const oracleFile = join(dir, "hang.oracle.test.ts");
      const pids = join(dir, "pids");
      writeFileSync(
        targetFile,
        [
          'import { appendFileSync } from "node:fs";',
          "export function next(x: number): number {",
          "  if (x > 100) {",
          `    appendFileSync(${JSON.stringify(pids)}, Bun.spawn(["sleep", "600"]).pid + "\\n");`,
          "    for (;;) {}",
          "  }",
          "  return x + 1;",
          "}",
        ].join("\n"),
        "utf8"
      );
      const indexUrl = resolve(import.meta.dir, "../../../dev/oracles/index.ts");
      const law = (n: number) => [
        "defineOracle({",
        `  id: "selftest:w${n}",`,
        `  law: { id: "w${n}", statement: "returns x + 1", authority: "self-test" },`,
        `  histories: { fixed: [{ name: "one", history: ${n} }] },`,
        "  model: (n: number) => n + 1,",
        '  targets: [{ name: "real", kind: "real", drive(n, observe) { observe("out", next(n)); } }],',
        `  check: (_n, t, exp) => differs("w${n}", "out", t[0]?.value, exp) ?? pass,`,
        "});",
      ];
      writeFileSync(
        oracleFile,
        [
          `import { defineOracle, differs, pass } from ${JSON.stringify(indexUrl)};`,
          `import { next } from ${JSON.stringify(targetFile)};`,
          ...[1, 2, 3, 4, 5, 6, 7, 8].flatMap(law),
        ].join("\n"),
        "utf8"
      );
      const gapsScript = resolve(import.meta.dir, "../../../dev/oracles/gaps.ts");
      const proc = Bun.spawn(["bun", gapsScript, targetFile, "--oracle", oracleFile, "--jobs", "1", "--timeout", "250", "--json"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const outText = new Response(proc.stdout).text();
      let err = "";
      let seen = 0;
      const errRead = (async () => {
        for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) err += new TextDecoder().decode(chunk);
      })();
      // (While it runs: the answers so far are in the file its note names.)
      let answers = "";
      const look = () => {
        answers ||= /each fault's answer as it ends: (\S+)/.exec(err)?.[1] ?? "";
        // (Read, not looked for first: the run removes the file at its end, between a look and a read.)
        if (answers)
          try {
            seen = Math.max(seen, readFileSync(answers, "utf8").split("\n").filter(Boolean).length);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code != "ENOENT") throw e;
          }
        return proc.exitCode != null;
      };
      while (!look()) await Bun.sleep(20);
      const [out, code] = await Promise.all([outText, proc.exited, errRead]);
      expect(code, `gaps.ts stderr: ${err}`).toBe(0);
      const parsed = JSON.parse(out) as { counts: { timeout: number; killed: number } };
      expect(seen).toBeGreaterThan(0);
      expect(existsSync(answers)).toBe(false);
      // Each fault that the cases wait on: two tries at most, and nothing they started lives on.
      const started = readFileSync(pids, "utf8").split("\n").filter(Boolean).map(Number);
      const hanging = parsed.counts.timeout + parsed.counts.killed;
      expect(started.length).toBeGreaterThan(0);
      expect(started.length, out).toBeLessThanOrEqual(2 * hanging);
      expect(started.length).toBeLessThan(8);
      const living = started.filter((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
      for (const pid of living) process.kill(pid, "SIGKILL");
      expect(living).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test.concurrent("gaps.ts stopped part way goes on from its answers when it runs again on the same code, and tries only the rest", async () => {
    // 2026-12-14: a gate's pause killed whole gaps runs, which started again from the first fault.
    const dir = mkdtempSync(join(tmpdir(), "erga-gaps-resume-"));
    try {
      const targetFile = join(dir, "slow.ts");
      const oracleFile = join(dir, "slow.oracle.test.ts");
      const tried = join(dir, "tried");
      writeFileSync(
        targetFile,
        [
          "export function next(x: number): number {",
          "  Bun.sleepSync(150);",
          "  const a = x + 1, b = a * 2, c = b - 2;",
          "  return c > 0 ? c / 2 : a;",
          "}",
        ].join("\n"),
        "utf8"
      );
      const indexUrl = resolve(import.meta.dir, "../../../dev/oracles/index.ts");
      writeFileSync(
        oracleFile,
        [
          `import { defineOracle, differs, pass } from ${JSON.stringify(indexUrl)};`,
          `import { next } from ${JSON.stringify(targetFile)};`,
          'import { appendFileSync } from "node:fs";',
          "defineOracle({",
          '  id: "selftest:resume",',
          '  law: { id: "resume", statement: "returns x", authority: "self-test" },',
          '  histories: { fixed: [{ name: "one", history: 3 }] },',
          "  model: (n: number) => n,",
          '  targets: [{ name: "real", kind: "real", drive(n, observe) {',
          `    appendFileSync(${JSON.stringify(tried)}, String(globalThis.__ergaMutantId ?? "base") + "\\n");`,
          '    observe("out", next(n));',
          "  } }],",
          '  check: (_n, t, exp) => differs("resume", "out", t[0]?.value, exp) ?? pass,',
          "});",
        ].join("\n"),
        "utf8"
      );
      const gapsScript = resolve(import.meta.dir, "../../../dev/oracles/gaps.ts");
      const run = () =>
        Bun.spawn(["bun", gapsScript, targetFile, "--oracle", oracleFile, "--jobs", "1", "--json"], { stdout: "pipe", stderr: "pipe" });
      // The first run: stopped (as a kill) once it has two answers.
      const first = run();
      let err = "";
      void (async () => {
        for await (const chunk of first.stderr as ReadableStream<Uint8Array>) err += new TextDecoder().decode(chunk);
      })();
      let answers = "";
      const look = () => {
        answers ||= /each fault's answer as it ends: (\S+)/.exec(err)?.[1] ?? "";
        let n = 0;
        try {
          n = answers ? readFileSync(answers, "utf8").split("\n").filter(Boolean).length : 0;
        } catch {}
        return n >= 2 || first.exitCode != null;
      };
      while (!look()) await Bun.sleep(20);
      first.kill("SIGKILL");
      await first.exited;
      const kept = readFileSync(answers, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l).id as number);
      expect(kept.length).toBeGreaterThanOrEqual(2);
      // The second run goes on: it tries none of the faults the first answered, and ends with every fault's answer.
      writeFileSync(tried, "");
      const second = run();
      const [out, err2, code] = await Promise.all([new Response(second.stdout).text(), new Response(second.stderr).text(), second.exited]);
      expect(code, err2).toBe(0);
      expect(err2).toContain(`goes on from ${kept.length} answers of a run before`);
      const triedIds = readFileSync(tried, "utf8")
        .split("\n")
        .filter((l) => l && l != "base")
        .map(Number)
        .filter((id) => id >= 0); // (-1: a worker with no fault in place)
      expect(triedIds.filter((id) => kept.includes(id))).toEqual([]);
      const parsed = JSON.parse(out) as { total: number; counts: Record<string, number> };
      expect(new Set([...kept, ...triedIds]).size).toBe(parsed.total - parsed.counts.uncovered!);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // Was a wrong count (10 December 2026): `a && b` had one fault, `a || b`, which a law catches wherever it lets `a`
  // alone pass. So a line showed as caught while one of its conditions could go and no law failed.
  test.concurrent("gaps.ts takes each condition of an && out by itself: one that no law needs shows as a survivor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "erga-gaps-conditions-"));
    try {
      const targetFile = join(dir, "both.ts");
      const oracleFile = join(dir, "both.oracle.test.ts");
      writeFileSync(
        targetFile,
        ["export function both(a: boolean, b: boolean): number {", "  return a && b ? 1 : 0;", "}"].join("\n"),
        "utf8"
      );
      const indexUrl = resolve(import.meta.dir, "../../../dev/oracles/index.ts");
      writeFileSync(
        oracleFile,
        [
          `import { defineOracle, differs, pass } from ${JSON.stringify(indexUrl)};`,
          `import { both } from ${JSON.stringify(targetFile)};`,
          "defineOracle({",
          '  id: "selftest:both",',
          '  law: { id: "both", statement: "1 when both hold", authority: "self-test" },',
          // (No case has `a` false: the law never needs the check of `a`.)
          '  histories: { fixed: [{ name: "both", history: [true, true] }, { name: "a-alone", history: [true, false] }] },',
          "  model: ([a, b]: [boolean, boolean]) => (a && b ? 1 : 0),",
          '  targets: [{ name: "real", kind: "real", drive([a, b], observe) { observe("out", both(a, b)); } }],',
          '  check: (_h, t, exp) => differs("both", "out", t[0]?.value, exp) ?? pass,',
          "});",
        ].join("\n"),
        "utf8"
      );
      const gapsScript = resolve(import.meta.dir, "../../../dev/oracles/gaps.ts");
      const proc = Bun.spawn(["bun", gapsScript, targetFile, "--oracle", oracleFile, "--jobs", "1", "--json"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, `gaps.ts stderr: ${err}`).toBe(0);
      const parsed = JSON.parse(out) as {
        gaps: { line: number; op: string; mutated: string; status: string }[];
        counts: Record<string, number>;
      };
      // `a || b` and `a` alone (the check of `b` out) give 1 for (true, false): caught. `b` alone (the check of `a`
      // out) gives what `a && b` gives in both cases: it survives, and is named.
      expect(parsed.gaps.filter((g) => g.line == 2 && g.op.startsWith("logic-")).map((g) => [g.op, g.mutated, g.status])).toEqual([
        ["logic-right", "b", "survived"],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("gaps.ts respawns a fresh worker for one-time lazy module-cache sites (fullSet)", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "erga-gaps-lazy-")));
    try {
      const targetFile = join(dir, "lazy.ts");
      const oracleFile = join(dir, "lazy.oracle.test.ts");
      writeFileSync(
        targetFile,
        [
          "let cached: number | null = null;",
          "const n = 1;",
          "export function val(): number {",
          "  if (!cached) cached = n > 2 ? 9 : 7;",
          "  return cached;",
          "}",
        ].join("\n"),
        "utf8"
      );
      const indexUrl = resolve(import.meta.dir, "../../../dev/oracles/index.ts");
      writeFileSync(
        oracleFile,
        [
          `import { defineOracle, differs, pass } from ${JSON.stringify(indexUrl)};`,
          `import { val } from ${JSON.stringify(targetFile)};`,
          "defineOracle({",
          '  id: "selftest:lazy",',
          '  law: { id: "lazy", statement: "returns 7", authority: "self-test" },',
          '  histories: { fixed: [{ name: "one", history: 1 }] },',
          "  model: () => 7,",
          '  targets: [{ name: "real", kind: "real", drive(_n, observe) { observe("out", val()); } }],',
          '  check: (_n, t, exp) => differs("lazy", "out", t[0]?.value, exp) ?? pass,',
          "});",
        ].join("\n"),
        "utf8"
      );
      const gapsScript = resolve(import.meta.dir, "../../../dev/oracles/gaps.ts");
      const proc = Bun.spawn(["bun", gapsScript, targetFile, "--oracle", oracleFile, "--jobs", "1", "--timeout", "5000", "--json"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, `gaps.ts stderr: ${err}`).toBe(0);
      const parsed = JSON.parse(out) as {
        counts: { killed: number; survived: number };
        gaps: { original: string; mutated: string }[];
      };
      // Without fresh-worker respawn on fullSet & lazy-cache guards, `if (!cached) -> if (false)` falsely survives once
      // the cache is warm, and killing `n > 2 ? 9 : 7 -> 9` without respawning poisons the equivalent `-> 7` sibling.
      const survivedOps = parsed.gaps.map((g) => `${g.original} -> ${g.mutated}`);
      expect(survivedOps).not.toContain("if (!cached) -> if (false)");
      expect(survivedOps).not.toContain("!cached -> Boolean(cached)");
      expect(survivedOps).not.toContain("n > 2 ? 9 : 7 -> 9");
      expect(survivedOps).toContain("n > 2 ? 9 : 7 -> 7");
      expect(parsed.counts.killed).toBeGreaterThanOrEqual(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test.concurrent("cached passing traces still catch differential divergence on fixed and seed campaigns with replay", async () => {
    const dir = mkdtempSync(join(tmpdir(), "erga-oracle-diff-"));
    try {
      const oracleFile = join(dir, "diverge.oracle.test.ts");
      const indexUrl = resolve(import.meta.dir, "../../../dev/oracles/index.ts");
      const effectUrl = Bun.resolveSync("effect", import.meta.dir);
      writeFileSync(
        oracleFile,
        [
          `import { Arbitrary, Schema } from ${JSON.stringify(effectUrl)};`,
          `import { defineOracle, pass } from ${JSON.stringify(indexUrl)};`,
          "defineOracle({",
          '  id: "selftest:diverge",',
          '  law: { id: "nonneg", statement: "returns >= 0", authority: "self-test" },',
          "  arbitrary: Arbitrary.schema(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 10 })))),",
          '  histories: { fixed: [{ name: "two", history: 2 }], fixedSeeds: [0], runs: 8, random: false },',
          "  model: () => true,",
          "  targets: [",
          '    { name: "real", kind: "real", drive(n, observe) { observe("v", n); } },',
          '    { name: "toy", kind: "toy", drive(n, observe) { observe("v", n >= 2 ? n + 1 : n); } },',
          "  ],",
          "  check: (_n, t) => ((t[0]?.value as number) >= 0 ? pass : { ok: false, law: 'nonneg', checkpoint: 'v', message: 'neg' }),",
          '  differential: { against: ["real", "toy"] },',
          "});",
        ].join("\n"),
        "utf8"
      );
      const proc = Bun.spawn(["bun", "test", oracleFile], { stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      const combined = out + err;
      expect(code).not.toBe(0);
      expect(combined).toContain("projected traces diverged between real and toy on fixed:two");
      expect(combined).toContain("projected traces diverged between real and toy on seed:0");
      expect(combined).toContain("ORACLE_REPLAY=");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Verify expectFailureOn keeps an executable finding green in bun:test when toy passes and real still reproduces the bug.
defineOracle({
  id: "self-test:expect-failure-finding",
  law: { id: "finding.positive", statement: "output must be > 0", authority: "self-test" },
  expectFailureOn: ["real"],
  histories: { fixed: [{ name: "zero-bug", history: 0 }] },
  model: () => true,
  targets: [
    {
      name: "real",
      kind: "real",
      drive(_h, observe) {
        observe("ok", false);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(_h, observe) {
        observe("ok", true);
      },
    },
  ],
  check: (_h, t, exp) => differs("finding.positive", "ok", t[0]?.value, exp) ?? pass,
});

describe("dev/oracles/schedule deterministic promise interleaving", () => {
  test("scheduleFrom replays exact queue orderings from plain number[] choices", async () => {
    const run = async (choices: number[]) => {
      const s = scheduleFrom(choices);
      const order: string[] = [];
      const p1 = s.schedule("A1", "net fetch1").then((v) => order.push(v));
      const p2 = s.schedule("A2", "net fetch2").then((v) => order.push(v));
      const p3 = s.schedule("B1", "disk read1").then((v) => order.push(v));
      await s.waitIdle();
      await Promise.all([p1, p2, p3]);
      return { order, released: s.released() };
    };
    const r0 = await run([0, 0, 0]);
    const r1 = await run([1, 0, 0]);
    expect(r0.order).toEqual(["A1", "A2", "B1"]);
    expect(r1.order).toEqual(["B1", "A1", "A2"]);
    // Same choices produce identical deterministic release order
    expect(await run([1, 0, 0])).toEqual(r1);
  });
});

test("an oracle's wait ends before bun's own timeout for the test, so the test's finally runs (dev/unit.ts: 15 s at the least)", () => {
  const was = process.env.ERGA_GAPS_MODE;
  try {
    delete process.env.ERGA_GAPS_MODE;
    expect(deadline(400)).toBe(4000);
    // The wait that ran into bun's timeout in the gate (2026-12-10): 3000 ms became 30 s.
    expect(deadline(3000)).toBe(DEADLINE_CAP_MS);
    expect(DEADLINE_CAP_MS).toBeLessThan(15_000);
    process.env.ERGA_GAPS_MODE = "1";
    expect(deadline(400)).toBe(400);
  } finally {
    if (was == null) delete process.env.ERGA_GAPS_MODE;
    else process.env.ERGA_GAPS_MODE = was;
  }
});
