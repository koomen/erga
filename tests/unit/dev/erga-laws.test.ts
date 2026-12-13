// `bun erga laws <file>...` (dev/oracles/map.ts, lawsOf): the laws that a file must keep, each with its one sentence
// and the file that holds it, in place of the names of the suites. They are the laws of the oracles that own the file.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { lawsOf, lawsText, parseOracleSource, scanOracles } from "../../../dev/oracles/map.ts";

const ROOT = new URL("../../..", import.meta.url).pathname;
const MAIN = join(ROOT, "deploy/cli/main.ts");
const erga = (...args: string[]) => {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

const SAMPLE = `
const MERGE = "document/merge.ts";
defineOracle({ id: "s.word", owns: [MERGE, "document/pages.ts"], law: { id: "one-word", statement: "A changed word is " + "one change\\n  of that word.", authority: MERGE } });
defineOracle({ id: "s.order", owns: [MERGE], law: { id: "order", statement: \`Two edits keep their order.\`, authority: MERGE } });
defineOracle({ id: "s.other", owns: ["document/merge.tsx"], law: { id: "other", statement: "Another file's law.", authority: "document/merge.tsx" } });
`;
const sample = () => parseOracleSource("dev/oracles/s/s.oracle.test.ts", SAMPLE, "dev/oracles/s/laws.ts");

test("a file's laws are those of each oracle that owns it, with the law's sentence on one line and the file that holds it", () => {
  expect(lawsText(lawsOf(["document/merge.ts"], sample()))).toBe(
    [
      "document/merge.ts must keep 2 laws:",
      "- one-word (dev/oracles/s/laws.ts): A changed word is one change of that word.",
      "- order (dev/oracles/s/laws.ts): Two edits keep their order.",
    ].join("\n")
  );
});

test("a folder gives each owned file under it, and the repository's top every one; a file comes one time; a file that no oracle owns says so", () => {
  const rows = lawsOf(["document", "document/pages.ts", "server/app.ts"], sample());
  expect(rows.map((r) => [r.file, ...r.laws.map((l) => l.lawId)])).toEqual([
    ["document/merge.ts", "one-word", "order"],
    ["document/merge.tsx", "other"],
    ["document/pages.ts", "one-word"],
    ["server/app.ts"],
  ]);
  expect(lawsOf([""], sample()).map((r) => r.file)).toEqual(["document/merge.ts", "document/merge.tsx", "document/pages.ts"]);
  expect(lawsText(rows.slice(2))).toBe(
    [
      "document/pages.ts must keep 1 law:",
      "- one-word (dev/oracles/s/laws.ts): A changed word is one change of that word.",
      "",
      "server/app.ts: no oracle owns it, so it has no law to keep.",
    ].join("\n")
  );
});

test("the map reads the sentence of every law in the repository", () => {
  const { oracles } = scanOracles(ROOT);
  expect(oracles.length).toBeGreaterThan(100);
  expect(oracles.filter((o) => !o.statement).map((o) => `${o.sourceFile} ${o.lawId}`)).toEqual([]);
});

test.concurrent("bun erga laws prints the laws of this repository's files, however the path is written", () => {
  const r = erga("laws", "document/model/", "./deploy/cli/flags.ts");
  expect([r.code, r.err]).toEqual([0, ""]);
  expect(r.out).toStartWith("deploy/cli/flags.ts: no oracle owns it, so it has no law to keep.\n\ndocument/model/");
  expect(r.out).toMatch(/\ndocument\/model\/merge\.ts must keep \d+ laws:\n- [\w.-]+ \(dev\/oracles\/[\w./-]+\.ts\): \S/);
});

test.concurrent("bun erga laws refuses a path that the repository lacks or that is outside it, and a command line with no path, and prints no law", () => {
  expect(erga("laws", "document/model/merge.ts", "document/model/merg.ts", "..")).toEqual({
    code: 1,
    out: "FAIL  bun erga laws: document/model/merg.ts, ..: no file or folder of this repository. Nothing ran.\n",
    err: "",
  });
  expect(erga("laws").out).toStartWith("FAIL  bun erga laws: name a file or a folder. Nothing ran.\n");
});
