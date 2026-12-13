#!/usr/bin/env bun
// Generates the oracle ownership & mutation map:
//   code file -> oracles naming it as authority (`owns`) -> mutation score (via `dev/oracles/gaps.ts`).
//
// Usage:
//   bun dev/oracles/map.ts [file ...] [--area <area>] [--scores] [--unowned] [--all] [--jobs N] [--timeout MS] [--json]

import { Glob } from "bun";
import { existsSync, readFileSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseAst } from "vite";

const ROOT = resolve(import.meta.dir, "../..");
const transpiler = new Bun.Transpiler({ loader: "ts" });

/** Source areas (all top-level code folders other than `tests/`). */
export const SOURCE_AREAS = [
  "agents",
  "bridge",
  "client",
  "contracts",
  "deploy",
  "dev",
  "document",
  "gate",
  "page-runtime",
  "server",
  "shared",
  "templates",
  "worker",
] as const;

const ALL_ROOT_FOLDERS = [...SOURCE_AREAS, "tests"] as const;
const AUTH_PATH_RE = new RegExp(`(?<![\\w./@:-])(?:${ALL_ROOT_FOLDERS.join("|")})/[A-Za-z0-9_./-]*`, "g");
const BRACE_PATH_RE = new RegExp(`((?:${ALL_ROOT_FOLDERS.join("|")})/[A-Za-z0-9_./-]*)\\{([^}]+)\\}([A-Za-z0-9_./-]*)`, "g");

export interface ParsedOracle {
  readonly oracleFile: string;
  readonly sourceFile: string;
  readonly id: string;
  readonly lawId: string;
  /** The law's one sentence, on one line. */
  readonly statement: string;
  readonly authority: string;
  readonly owns: readonly string[];
  readonly dynamicOwns: boolean;
}

export interface FileMutationScore {
  readonly total: number;
  readonly covered: number;
  readonly killed: number;
  readonly survived: number;
  readonly randomOnly: number;
  readonly uncovered: number;
  readonly timeout: number;
  readonly killRate: number;
}

export interface FileOracleRef {
  readonly oracleFile: string;
  readonly ids: readonly string[];
  score?: FileMutationScore | { readonly error: string };
}

export interface FileMapRow {
  readonly file: string;
  readonly area: string;
  readonly oracles: FileOracleRef[];
}

export interface AreaCoverageRow {
  readonly area: string;
  readonly owned: number;
  readonly total: number;
  readonly pct: number;
  readonly oracleFiles: number;
  readonly laws: number;
}

export interface OracleMap {
  readonly areas: AreaCoverageRow[];
  readonly files: FileMapRow[];
  readonly oracles: ParsedOracle[];
  readonly oracleFiles: string[];
}

interface AstNode {
  type: string;
  [key: string]: unknown;
}

function isAstNode(v: unknown): v is AstNode {
  return !!v && typeof v === "object" && typeof (v as AstNode).type === "string";
}

function stringValueOf(node: unknown, constStrings: Map<string, string>): string | null {
  if (!isAstNode(node)) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "Identifier" && typeof node.name === "string") return constStrings.get(node.name) ?? null;
  if (node.type === "TemplateLiteral" && Array.isArray(node.quasis)) {
    return node.quasis
      .map((q) => {
        if (!isAstNode(q) || !q.value || typeof q.value !== "object") return "";
        const val = q.value as { cooked?: string; raw?: string };
        return val.cooked ?? val.raw ?? "";
      })
      .join("${...}");
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const l = stringValueOf(node.left, constStrings);
    const r = stringValueOf(node.right, constStrings);
    if (l != null && r != null) return l + r;
  }
  return null;
}

function propertyOf(obj: AstNode | null, name: string): AstNode | null {
  if (!obj || obj.type !== "ObjectExpression" || !Array.isArray(obj.properties)) return null;
  for (const p of obj.properties) {
    if (!isAstNode(p) || p.type !== "Property" || !isAstNode(p.key)) continue;
    const key = p.key.type === "Identifier" ? p.key.name : p.key.type === "Literal" ? String(p.key.value) : null;
    if (key === name && isAstNode(p.value)) return p.value;
  }
  return null;
}

interface ParsedModule {
  readonly oracles: Omit<ParsedOracle, "oracleFile">[];
  readonly imports: string[];
}

function parseOracleModule(sourceFile: string, source: string): ParsedModule {
  const js = transpiler.transformSync(source);
  const ast = parseAst(js) as unknown as AstNode;
  const constArrays = new Map<string, string[]>();
  const constStrings = new Map<string, string>();
  const oracles: Omit<ParsedOracle, "oracleFile">[] = [];
  const imports: string[] = [];

  const stringListOf = (node: unknown): { values: string[]; dynamic: boolean } | null => {
    if (!isAstNode(node)) return null;
    if (node.type === "Identifier" && typeof node.name === "string") {
      const found = constArrays.get(node.name);
      return found ? { values: [...found], dynamic: false } : { values: [], dynamic: true };
    }
    if (node.type === "ArrayExpression" && Array.isArray(node.elements)) {
      const values: string[] = [];
      let dynamic = false;
      for (const el of node.elements) {
        if (isAstNode(el) && el.type === "SpreadElement") {
          const sub = stringListOf(el.argument);
          if (!sub || sub.dynamic) dynamic = true;
          if (sub) values.push(...sub.values);
        } else {
          const s = stringValueOf(el, constStrings);
          if (s != null) values.push(s);
          else dynamic = true;
        }
      }
      return { values, dynamic };
    }
    return { values: [], dynamic: true };
  };

  const walk = (n: unknown) => {
    if (!isAstNode(n)) return;
    if (
      (n.type === "ImportDeclaration" || n.type === "ExportNamedDeclaration" || n.type === "ExportAllDeclaration") &&
      isAstNode(n.source) &&
      n.source.type === "Literal" &&
      typeof n.source.value === "string"
    ) {
      imports.push(n.source.value);
    }
    if (n.type === "VariableDeclarator" && isAstNode(n.id) && n.id.type === "Identifier" && typeof n.id.name === "string" && n.init) {
      const s = stringValueOf(n.init, constStrings);
      if (s != null) constStrings.set(n.id.name, s);
      const arr = stringListOf(n.init);
      if (arr && !arr.dynamic) constArrays.set(n.id.name, arr.values);
    }
    if (n.type === "CallExpression" && isAstNode(n.callee) && Array.isArray(n.arguments) && n.arguments.length > 0) {
      const c = n.callee;
      const isDefine =
        (c.type === "Identifier" && (c.name === "defineOracle" || c.name === "registerOracle")) ||
        (c.type === "MemberExpression" && isAstNode(c.property) && c.property.name === "defineOracle");
      const first = n.arguments[0];
      if (isDefine && isAstNode(first) && first.type === "ObjectExpression") {
        const id = stringValueOf(propertyOf(first, "id"), constStrings) ?? "";
        const law = propertyOf(first, "law");
        const lawId = stringValueOf(propertyOf(law, "id"), constStrings) ?? "";
        const statement = (stringValueOf(propertyOf(law, "statement"), constStrings) ?? "").replace(/\s+/g, " ").trim();
        const authority = stringValueOf(propertyOf(law, "authority"), constStrings) ?? "";
        const ownsProp = propertyOf(first, "owns");
        const ownsParsed = ownsProp ? stringListOf(ownsProp) : { values: [], dynamic: false };
        oracles.push({
          sourceFile,
          id,
          lawId,
          statement,
          authority,
          owns: ownsParsed?.values ?? [],
          dynamicOwns: ownsParsed?.dynamic ?? false,
        });
      }
    }
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) {
        for (const item of v) walk(item);
      } else if (isAstNode(v)) {
        walk(v);
      }
    }
  };
  walk(ast);
  return { oracles, imports };
}

/** Statically parses all `defineOracle` / `registerOracle` calls from one TypeScript oracle file. */
export function parseOracleSource(oracleFile: string, source: string, sourceFile = oracleFile): ParsedOracle[] {
  return parseOracleModule(sourceFile, source).oracles.map((o) => ({ oracleFile, ...o }));
}

function resolveOracleImport(root: string, fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(root, dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.ts`, join(base, "index.ts")]) {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
    const rel = relative(root, candidate).replaceAll("\\", "/");
    if (rel.startsWith("dev/oracles/") && rel.endsWith(".ts") && !rel.endsWith(".oracle.test.ts")) return rel;
  }
  return null;
}

/** Extracts every repo path (file or folder) mentioned in a `law.authority` string, expanding `{a,b}` braces. */
export function authorityPathsIn(authority: string): string[] {
  const expanded = authority.replace(BRACE_PATH_RE, (_m, prefix: string, items: string, suffix: string) =>
    items
      .split(",")
      .map((s) => `${prefix}${s.trim()}${suffix}`)
      .join(" ")
  );
  const paths: string[] = [];
  for (const m of expanded.matchAll(AUTH_PATH_RE)) {
    const p = m[0].replace(/[.,;:]+$/, "");
    if (!/\.[a-z]+$/.test(p) && !p.endsWith("/")) continue;
    paths.push(p);
  }
  return [...new Set(paths)];
}

/** Scans all oracle test files under `dev/oracles/`, following relative helper imports within `dev/oracles/`. */
export function scanOracles(root = ROOT): {
  oracleFiles: string[];
  oracles: ParsedOracle[];
  orphanOracles: ParsedOracle[];
} {
  const oracleFiles = [...new Glob("dev/oracles/**/*.oracle.test.ts").scanSync(root)].sort();
  const moduleCache = new Map<string, ParsedModule>();
  const readParsed = (file: string): ParsedModule => {
    const cached = moduleCache.get(file);
    if (cached) return cached;
    const parsed = parseOracleModule(file, readFileSync(join(root, file), "utf8"));
    moduleCache.set(file, parsed);
    return parsed;
  };

  const oracles: ParsedOracle[] = [];
  const reachableHelpers = new Set<string>();

  for (const oracleFile of oracleFiles) {
    const visited = new Set<string>([oracleFile]);
    const queue = [oracleFile];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const mod = readParsed(current);
      for (const spec of mod.oracles) {
        oracles.push({ oracleFile, ...spec });
      }
      for (const imp of mod.imports) {
        const next = resolveOracleImport(root, current, imp);
        if (!next || visited.has(next)) continue;
        visited.add(next);
        reachableHelpers.add(next);
        queue.push(next);
      }
    }
  }

  const allTsFiles = [...new Glob("dev/oracles/**/*.ts").scanSync(root)].sort();
  const oracleFileSet = new Set(oracleFiles);
  const orphanOracles: ParsedOracle[] = [];
  for (const file of allTsFiles) {
    if (oracleFileSet.has(file) || reachableHelpers.has(file)) continue;
    for (const spec of readParsed(file).oracles) {
      orphanOracles.push({ oracleFile: file, ...spec });
    }
  }

  return { oracleFiles, oracles, orphanOracles };
}

/** Lists tracked non-test, non-declaration TypeScript source files under `SOURCE_AREAS`. */
export function trackedSourceFiles(root = ROOT): string[] {
  const out = Bun.spawnSync(["git", "ls-files"], { cwd: root }).stdout.toString().trim();
  if (!out) return [];
  const areaSet = new Set<string>(SOURCE_AREAS);
  return out
    .split("\n")
    .filter(
      (f) =>
        areaSet.has(f.split("/")[0] ?? "") &&
        /\.tsx?$/.test(f) &&
        !f.endsWith(".d.ts") &&
        !f.endsWith(".test.ts") &&
        !f.startsWith("dev/oracles/")
    )
    .sort();
}

/** Builds the complete code-file -> owning-oracles map and per-area coverage table. */
export function buildOracleMap(root = ROOT): OracleMap {
  const { oracleFiles, oracles } = scanOracles(root);
  const sources = trackedSourceFiles(root);

  const byFile = new Map<string, Map<string, string[]>>();
  for (const o of oracles) {
    for (const target of o.owns) {
      let fileMap = byFile.get(target);
      if (!fileMap) {
        fileMap = new Map();
        byFile.set(target, fileMap);
      }
      let ids = fileMap.get(o.oracleFile);
      if (!ids) {
        ids = [];
        fileMap.set(o.oracleFile, ids);
      }
      if (o.id && !ids.includes(o.id)) ids.push(o.id);
    }
  }

  const allFiles = new Set<string>([...sources, ...byFile.keys()]);
  const files: FileMapRow[] = [...allFiles].sort().map((file) => {
    const area = file.split("/")[0] ?? "";
    const refs = [...(byFile.get(file)?.entries() ?? [])]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([oracleFile, ids]): FileOracleRef => ({ oracleFile, ids }));
    return { file, area, oracles: refs };
  });

  const areas: AreaCoverageRow[] = SOURCE_AREAS.map((area) => {
    const areaSources = sources.filter((f) => f.startsWith(`${area}/`));
    const owned = areaSources.filter((f) => (byFile.get(f)?.size ?? 0) > 0).length;
    const total = areaSources.length;
    const pct = total > 0 ? Math.round((owned / total) * 1000) / 10 : 100;
    const areaOracleFiles = new Set<string>();
    let laws = 0;
    for (const o of oracles) {
      if (o.owns.some((p) => p.startsWith(`${area}/`))) {
        areaOracleFiles.add(o.oracleFile);
        laws++;
      }
    }
    return { area, owned, total, pct, oracleFiles: areaOracleFiles.size, laws };
  });

  return { areas, files, oracles, oracleFiles };
}

/** A file and the laws it must keep: those of the oracles that own it. */
export interface FileLaws {
  readonly file: string;
  readonly laws: readonly ParsedOracle[];
}

/**
 * The laws of each path, written as the oracles name a file (from the repository's top, no slash at its end): a file,
 * or a folder (each owned file under it; "": every one). A file that no oracle owns has none.
 */
export function lawsOf(paths: readonly string[], oracles: readonly ParsedOracle[]): FileLaws[] {
  const owned = new Map<string, ParsedOracle[]>();
  for (const o of oracles) for (const f of o.owns) owned.set(f, [...(owned.get(f) ?? []), o]);
  const files = new Set<string>();
  for (const p of paths) {
    const under = [...owned.keys()].filter((f) => !p || f.startsWith(`${p}/`));
    for (const f of under.length ? under : [p]) files.add(f);
  }
  return [...files].sort().map((file) => ({ file, laws: owned.get(file) ?? [] }));
}

/** What `bun erga laws` prints: each file, then each of its laws with the file that holds it and its sentence. */
export function lawsText(rows: readonly FileLaws[]): string {
  return rows
    .map(({ file, laws }) =>
      laws.length
        ? [
            `${file} must keep ${laws.length} ${laws.length == 1 ? "law" : "laws"}:`,
            ...laws.map((l) => `- ${l.lawId} (${l.sourceFile}): ${l.statement}`),
          ].join("\n")
        : `${file}: no oracle owns it, so it has no law to keep.`
    )
    .join("\n\n");
}

interface GapsJsonFile {
  file: string;
  total: number;
  covered: number;
  killRate: number;
  counts: { killed: number; survived: number; "random-only": number; uncovered: number; timeout: number };
}

async function computeScores(rows: FileMapRow[], opts: { root: string; jobs: number; timeoutMs: number }): Promise<void> {
  const oracleToTargets = new Map<string, Set<string>>();
  for (const row of rows) {
    for (const ref of row.oracles) {
      let set = oracleToTargets.get(ref.oracleFile);
      if (!set) {
        set = new Set();
        oracleToTargets.set(ref.oracleFile, set);
      }
      set.add(row.file);
    }
  }

  const gapsScript = resolve(import.meta.dir, "gaps.ts");
  const scoreMap = new Map<string, FileMutationScore | { readonly error: string }>();
  const queue = [...oracleToTargets.entries()].sort(([a], [b]) => a.localeCompare(b));
  const perOracleJobs = Math.max(1, Math.min(opts.jobs, 4));
  const concurrency = Math.max(1, Math.floor(opts.jobs / perOracleJobs));

  const runOne = async (oracleFile: string, targets: string[]) => {
    const cmd = [
      "bun",
      gapsScript,
      ...targets,
      "--oracle",
      oracleFile,
      "--jobs",
      String(perOracleJobs),
      "--timeout",
      String(opts.timeoutMs),
      "--json",
    ];
    const proc = Bun.spawn(cmd, { cwd: opts.root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) {
      const msg = (err || out).trim().split("\n")[0] || `gaps exited ${code}`;
      for (const tf of targets) scoreMap.set(`${tf}\0${oracleFile}`, { error: msg });
      return;
    }
    try {
      const parsed = JSON.parse(out) as { files?: GapsJsonFile[] };
      for (const f of parsed.files ?? []) {
        scoreMap.set(`${f.file}\0${oracleFile}`, {
          total: f.total,
          covered: f.covered,
          killed: f.counts.killed,
          survived: f.counts.survived,
          randomOnly: f.counts["random-only"],
          uncovered: f.counts.uncovered,
          timeout: f.counts.timeout,
          killRate: f.killRate,
        });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      for (const tf of targets) scoreMap.set(`${tf}\0${oracleFile}`, { error: msg });
    }
  };

  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      await runOne(item[0], [...item[1]].sort());
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, worker));

  for (const row of rows) {
    for (const ref of row.oracles) {
      const s = scoreMap.get(`${row.file}\0${ref.oracleFile}`);
      if (s) ref.score = s;
    }
  }
}

function formatScore(score: FileOracleRef["score"]): string {
  if (!score) return "-";
  if ("error" in score) return `error: ${score.error}`;
  return `${score.killRate.toFixed(1)}% (${score.killed}/${score.covered} covered, ${score.uncovered} uncovered)`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const filters: string[] = [];
  let areaFilter = "";
  let withScores = false;
  let showUnowned = false;
  let showAll = false;
  let asJson = false;
  let jobs = Math.max(1, Math.ceil(availableParallelism() / 2));
  let timeoutMs = 15_000;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--area") areaFilter = args[++i] ?? "";
    else if (a === "--scores") withScores = true;
    else if (a === "--unowned") showUnowned = true;
    else if (a === "--all") showAll = true;
    else if (a === "--json") asJson = true;
    else if (a === "--jobs") jobs = Math.max(1, Number(args[++i] ?? jobs));
    else if (a === "--timeout") timeoutMs = Number(args[++i] ?? 15_000);
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: bun dev/oracles/map.ts [file ...] [--area <area>] [--scores] [--unowned] [--all] [--jobs N] [--timeout MS] [--json]"
      );
      return;
    } else filters.push(a);
  }

  const map = buildOracleMap(ROOT);
  let rows = map.files;
  if (areaFilter) rows = rows.filter((r) => r.area === areaFilter);
  if (filters.length > 0) {
    rows = rows.filter((r) => filters.some((f) => r.file === f || r.file.startsWith(f.endsWith("/") ? f : `${f}/`)));
  }
  if (showUnowned) rows = rows.filter((r) => r.oracles.length === 0);
  else if (!showAll && filters.length === 0) rows = rows.filter((r) => r.oracles.length > 0);

  if (withScores) {
    await computeScores(rows, { root: ROOT, jobs, timeoutMs });
  }

  const areas = areaFilter ? map.areas.filter((a) => a.area === areaFilter) : map.areas;

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          areas,
          totalOracleFiles: map.oracleFiles.length,
          totalLaws: map.oracles.length,
          files: rows,
        },
        null,
        2
      )
    );
    return;
  }

  console.log("Coverage by area (code files owned by at least one oracle):");
  console.log("  Area            Owned / Total     Pct   Oracle files (laws)");
  let sumOwned = 0;
  let sumTotal = 0;
  for (const a of areas) {
    sumOwned += a.owned;
    sumTotal += a.total;
    const ratio = `${String(a.owned).padStart(3)} / ${String(a.total).padEnd(3)}`;
    const pct = `${a.pct.toFixed(1).padStart(5)}%`;
    console.log(`  ${a.area.padEnd(14)}  ${ratio}      ${pct}   ${String(a.oracleFiles).padStart(2)} (${a.laws})`);
  }
  if (areas.length > 1) {
    const totalPct = sumTotal > 0 ? ((sumOwned / sumTotal) * 100).toFixed(1) : "100.0";
    console.log(
      `  ${"TOTAL".padEnd(14)}  ${String(sumOwned).padStart(3)} / ${String(sumTotal).padEnd(3)}      ${totalPct.padStart(5)}%   ${map.oracleFiles.length} files (${map.oracles.length} laws)`
    );
  }

  console.log("");
  if (showUnowned) {
    console.log(`Unowned files (${rows.length}):`);
    for (const r of rows) console.log(`  ${r.file}`);
    return;
  }

  console.log(`Code file -> Oracles (owns) -> Mutation score (${rows.length} ${rows.length === 1 ? "file" : "files"}):`);
  const fileW = Math.max(24, ...rows.map((r) => r.file.length));
  const oracleW = Math.max(20, ...rows.flatMap((r) => r.oracles.map((o) => o.oracleFile.length)));
  for (const r of rows) {
    if (r.oracles.length === 0) {
      console.log(`  ${r.file.padEnd(fileW)}  ${"(unowned)".padEnd(oracleW)}  -`);
      continue;
    }
    r.oracles.forEach((o, idx) => {
      const left = idx === 0 ? r.file.padEnd(fileW) : " ".repeat(fileW);
      console.log(`  ${left}  ${o.oracleFile.padEnd(oracleW)}  ${formatScore(o.score)}`);
    });
  }
  if (!withScores) {
    console.log("");
    console.log("Run with --scores [--area <area> | <file ...>] to compute live mutation scores via dev/oracles/gaps.ts.");
  }
}

if (import.meta.main) {
  await main();
}
