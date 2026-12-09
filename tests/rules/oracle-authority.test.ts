// Every authority named by an oracle (`owns` and repo paths in `law.authority`) must be an existing file.
// When a source file moves or is deleted, update its owning oracle so `dev/oracles/gaps.ts` and
// `dev/oracles/map.ts` never silently point at missing files.

import { expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { authorityPathsIn, type ParsedOracle, parseOracleSource, scanOracles } from "../../dev/oracles/map.ts";

const ROOT = resolve(import.meta.dir, "../..");

/** Returns violations for one parsed oracle against `root`. */
export function authorityProblems(oracle: ParsedOracle, root = ROOT): string[] {
  const wrong: string[] = [];
  const loc = oracle.sourceFile === oracle.oracleFile ? oracle.oracleFile : `${oracle.oracleFile} -> ${oracle.sourceFile}`;
  const label = `${loc} (${oracle.id || "unnamed"})`;
  if (oracle.dynamicOwns) {
    wrong.push(`${label}: owns must be a static array of repo-relative file paths`);
  }
  if (oracle.owns.length === 0) {
    wrong.push(`${label}: declares no owns authorities`);
  }
  const seen = new Set<string>();
  for (const raw of oracle.owns) {
    if (raw.startsWith("/") || raw.includes("..") || raw.endsWith("/")) {
      wrong.push(`${label}: owns ${JSON.stringify(raw)} must be a repo-relative file path`);
      continue;
    }
    if (seen.has(raw)) {
      wrong.push(`${label}: duplicate owns entry ${raw}`);
      continue;
    }
    seen.add(raw);
    const full = join(root, raw);
    if (!existsSync(full)) {
      wrong.push(`${label}: owns missing file ${raw}`);
    } else if (!statSync(full).isFile()) {
      wrong.push(`${label}: owns ${raw} is not a file`);
    }
  }
  for (const p of authorityPathsIn(oracle.authority)) {
    const full = join(root, p);
    if (!existsSync(full)) {
      wrong.push(`${label}: law.authority names missing path ${p}`);
    }
  }
  return wrong;
}

test("every oracle declares existing files as authorities (owns and law.authority)", () => {
  const { oracleFiles, oracles, orphanOracles } = scanOracles(ROOT);
  const wrong: string[] = [];
  const filesWithOracles = new Set(oracles.map((o) => o.oracleFile));
  for (const f of oracleFiles) {
    if (!filesWithOracles.has(f)) wrong.push(`${f}: defines no oracle`);
  }
  const helperOwners = new Map<string, Set<string>>();
  for (const o of oracles) {
    if (o.sourceFile !== o.oracleFile) {
      let set = helperOwners.get(o.sourceFile);
      if (!set) {
        set = new Set();
        helperOwners.set(o.sourceFile, set);
      }
      set.add(o.oracleFile);
    }
    wrong.push(...authorityProblems(o, ROOT));
  }
  for (const [helper, owners] of helperOwners) {
    if (owners.size > 1) {
      wrong.push(`${helper}: defines an oracle and is imported by multiple oracle test files (${[...owners].sort().join(", ")})`);
    }
  }
  for (const o of orphanOracles) {
    wrong.push(`${o.sourceFile} (${o.id || "unnamed"}): defines an oracle but is not imported by any *.oracle.test.ts`);
  }
  expect(wrong).toEqual([]);
});

test("no legacy plan or spec-first oracle folders exist (one oracle per code area)", () => {
  const legacy = ["plan", "spec-first"].filter((dir) => existsSync(join(ROOT, "dev/oracles", dir)));
  expect(legacy).toEqual([]);
});

test("the authority check catches missing, directory, empty, duplicate, and dynamic owns", () => {
  const bad = parseOracleSource(
    "dev/oracles/test/fake.oracle.test.ts",
    `
    defineOracle({
      id: "bad.missing",
      owns: ["server/does-not-exist.ts", "server/directory", "server/app.ts", "server/app.ts"],
      law: { id: "BAD", statement: "x", authority: "server/also-missing.ts; document/api/{host,nope}.ts" },
    });
    defineOracle({
      id: "bad.empty",
      owns: [],
      law: { id: "EMPTY", statement: "x", authority: "server/app.ts" },
    });
    defineOracle({
      id: "bad.dynamic",
      owns: computedOwns(),
      law: { id: "DYN", statement: "x", authority: "server/app.ts" },
    });
    `
  );
  const problems = bad.flatMap((o) => authorityProblems(o, ROOT));
  expect(problems).toEqual([
    "dev/oracles/test/fake.oracle.test.ts (bad.missing): owns missing file server/does-not-exist.ts",
    "dev/oracles/test/fake.oracle.test.ts (bad.missing): owns server/directory is not a file",
    "dev/oracles/test/fake.oracle.test.ts (bad.missing): duplicate owns entry server/app.ts",
    "dev/oracles/test/fake.oracle.test.ts (bad.missing): law.authority names missing path server/also-missing.ts",
    "dev/oracles/test/fake.oracle.test.ts (bad.missing): law.authority names missing path document/api/nope.ts",
    "dev/oracles/test/fake.oracle.test.ts (bad.empty): declares no owns authorities",
    "dev/oracles/test/fake.oracle.test.ts (bad.dynamic): owns must be a static array of repo-relative file paths",
    "dev/oracles/test/fake.oracle.test.ts (bad.dynamic): declares no owns authorities",
  ]);
});
