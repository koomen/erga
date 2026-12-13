#!/usr/bin/env bun
// On-demand Bun-native mutation gap checker for Erga oracles.
//
// Usage:
//   bun dev/oracles/gaps.ts <target1.ts> [target2.ts ...] --oracle <oracle.test.ts> [--id <oracle-id>] [--target real] [--timeout 15000] [--jobs 8] [--json] [--uncovered]
//
// Strips TS via `vite`'s `transformWithOxc` (its source map gives each site's line), parses ESTree via `vite`'s `parseAst` (same Rust parser `gate/build.ts` uses),
// instruments each target file once in memory with mutant switching (zero edits on disk), runs Phase A
// (baseline + hit-site coverage), then Phase B (parallel batched workers flipping `globalThis.__ergaMutantId`)
// and classifies each site: killed | survived | random-only | uncovered | timeout.
// A site that runs only while the files load (a file's constants) is tested in a process of its own, with the fault
// in place before the first import.
// With ERGA_GAPS_ALL=1 a fault does not stop at the first law that catches it: each site of --json's `sites` names
// every law that does by a fixed case (`killers`), which shows the laws with no catch of their own, and apart the laws
// that caught it only by a random history (`byChance`: another run may not).

import { awakeTimeout, stoppedSince } from "./gaps-pause";
import { lineIndexOf, posToLineCol, sourceMapLookup } from "./gaps-sourcemap";
import { refusal } from "./deploy-sandbox";
import { progressLine, whyGone } from "./gaps-progress";
import { readFileSync, realpathSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { ergaDir } from "../../deploy/cli/config.ts";
import { ROOT, scratchRoot } from "../../deploy/root.ts";
import { ownTemp } from "../own-temp.ts";
import { activeLock, activeSlots, gapsDefaultJobs, machineActive, type Turn, takeSlot, waitUntilClear } from "../turn.ts";
import { recordLoadSpike, recordTelemetry } from "../workflow/telemetry.ts";
import { getRegisteredOracles, type ReproCase } from "./core.ts";

/** A run of at most this many faults goes before the long runs that wait for the slot. */
const SMALL_GAPS = 30;

export interface MutantSite {
  readonly id: number;
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly op: string;
  readonly original: string;
  readonly mutated: string;
}

interface EstreeNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

const BIN_SWAPS: Record<string, { swap: string; kind: string }> = {
  "==": { swap: "!=", kind: "comparison-swap" },
  "!=": { swap: "==", kind: "comparison-swap" },
  "===": { swap: "!==", kind: "comparison-swap" },
  "!==": { swap: "===", kind: "comparison-swap" },
  "<": { swap: "<=", kind: "comparison-swap" },
  "<=": { swap: "<", kind: "comparison-swap" },
  ">": { swap: ">=", kind: "comparison-swap" },
  ">=": { swap: ">", kind: "comparison-swap" },
  "-": { swap: "+", kind: "arithmetic-step" },
};

const PREAMBLE = `
const __gmHit = (id) => { const h = globalThis.__ergaMutantHits; if (h) h.add(id); };
const __gmId = () => globalThis.__ergaMutantId ?? -1;
const __gmBool = (id, v) => { __gmHit(id); return __gmId() === id ? !v : v; };
const __gmNot = (id, v) => { __gmHit(id); return __gmId() === id ? Boolean(v) : !v; };
const __gmIf = (tId, fId, v) => { __gmHit(tId); __gmHit(fId); const m = __gmId(); return m === tId ? true : m === fId ? false : Boolean(v); };
const __gmRet = (id, v) => { __gmHit(id); return __gmId() === id ? undefined : v; };
const __gmBin = (id, op, swap, a, b) => {
  __gmHit(id);
  const k = __gmId() === id ? swap : op;
  switch (k) {
    case "==": return a == b; case "!=": return a != b;
    case "===": return a === b; case "!==": return a !== b;
    case "<": return a < b; case "<=": return a <= b;
    case ">": return a > b; case ">=": return a >= b;
    case "+": return a + b; case "-": return a - b;
    default: return a == b;
  }
};
const __gmAdd = (id, a, b) => {
  if (typeof a === "number" && typeof b === "number") {
    __gmHit(id);
    return __gmId() === id ? a - b : a + b;
  }
  return a + b;
};
const __gmLogic = (id, lId, rId, op, a, b) => {
  __gmHit(id); __gmHit(lId); __gmHit(rId);
  const m = __gmId();
  if (m === lId) return a;
  if (m === rId) return b();
  const k = m === id ? (op === "&&" ? "||" : "&&") : op;
  return k === "&&" ? (a && b()) : (a || b());
};
const __gmNullish = (lId, rId, a, b) => {
  __gmHit(lId); __gmHit(rId);
  const m = __gmId();
  if (m === lId) return a;
  if (m === rId) return b();
  return a ?? b();
};
const __gmTern = (aId, bId, cond, a, b) => {
  __gmHit(aId); __gmHit(bId);
  const m = __gmId();
  if (m === aId) return a();
  if (m === bId) return b();
  return cond ? a() : b();
};
const __gmStr = (id, v) => { __gmHit(id); return __gmId() === id ? "" : v; };
const __gmArr = (id, v) => { __gmHit(id); return __gmId() === id ? [] : v; };
`;

const localRequire = createRequire(import.meta.url);
let viteModule: typeof import("vite") | null = null;
/** Lazy-load `vite` only in the coordinator / AST instrumenter so spawned worker processes skip Vite's import cost. */
const loadVite = () => (viteModule ??= localRequire("vite") as typeof import("vite"));

function isEstreeNode(v: unknown): v is EstreeNode {
  return !!v && typeof v === "object" && typeof (v as EstreeNode).type === "string" && typeof (v as EstreeNode).start === "number";
}

const joinsText = (n: unknown): boolean =>
  isEstreeNode(n) &&
  (n.type == "TemplateLiteral" ||
    (n.type == "Literal" && typeof n.value == "string") ||
    (n.type == "BinaryExpression" && n.operator == "+" && (joinsText(n.left) || joinsText(n.right))));

function directChildren(node: EstreeNode): EstreeNode[] {
  const out: EstreeNode[] = [];
  for (const [k, v] of Object.entries(node)) {
    if (k === "type" || k === "start" || k === "end") continue;
    if (Array.isArray(v)) {
      for (const item of v) if (isEstreeNode(item)) out.push(item);
    } else if (isEstreeNode(v)) {
      out.push(v);
    }
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}

function containsAwaitOrYield(node: EstreeNode): boolean {
  if (node.type === "AwaitExpression" || node.type === "YieldExpression") return true;
  if (node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression" || node.type === "FunctionDeclaration") return false;
  for (const child of directChildren(node)) {
    if (containsAwaitOrYield(child)) return true;
  }
  return false;
}

/** Transforms one TypeScript source file into a single mutant-switched JS string with zero AST duplication. */
export async function instrumentFile(
  filePath: string,
  source: string,
  startId = 0,
  displayFile = filePath
): Promise<{ code: string; sites: MutantSite[]; nextId: number }> {
  // Trap: a site's line comes from the transform's source map. Searching the TS text for a site's JS lost its place
  // for good at the first text the transform writes differently (a quote, a number), so --lines found nothing past it.
  const out = await loadVite().transformWithOxc(source, filePath.endsWith(".ts") ? filePath : `${filePath}.ts`, { sourcemap: true });
  const js = out.code;
  const ast = loadVite().parseAst(js) as unknown as EstreeNode;
  const toSource = sourceMapLookup(out.map?.mappings ?? "");
  const jsLineStarts = lineIndexOf(js);
  const sites: MutantSite[] = [];
  let nextId = startId;

  const addSite = (node: EstreeNode, op: string, original: string, mutated: string): number => {
    const id = nextId++;
    const cleanOrig = original.slice(0, 80).replace(/\s+/g, " ");
    const cleanMut = mutated.slice(0, 80).replace(/\s+/g, " ");
    const { line, col } = toSource(posToLineCol(jsLineStarts, node.start));
    sites.push({ id, file: displayFile, line, col, op, original: cleanOrig, mutated: cleanMut });
    return id;
  };

  const emit = (node: EstreeNode, parent: EstreeNode | null, keyInParent: string): string => {
    const rebuildChildren = (): string => {
      const children = directChildren(node);
      if (children.length === 0) return js.slice(node.start, node.end);
      const chunks: string[] = [];
      let cursor = node.start;
      for (const child of children) {
        if (child.start < cursor || child.end > node.end) continue;
        // Find property key for parent context
        let childKey = "";
        for (const [k, v] of Object.entries(node)) {
          if (v === child || (Array.isArray(v) && v.includes(child))) {
            childKey = k;
            break;
          }
        }
        chunks.push(js.slice(cursor, child.start));
        chunks.push(emit(child, node, childKey));
        cursor = child.end;
      }
      chunks.push(js.slice(cursor, node.end));
      return chunks.join("");
    };

    // 1. Boolean literal flip (skip switch case test & property keys)
    if (node.type === "Literal" && typeof node.value === "boolean") {
      const isKey = parent && parent.type === "Property" && keyInParent === "key";
      const isCase = parent && parent.type === "SwitchCase" && keyInParent === "test";
      if (!isKey && !isCase) {
        const val = node.value;
        const id = addSite(node, "bool-flip", String(val), String(!val));
        return `__gmBool(${id}, ${val})`;
      }
    }

    // 1b. Non-empty string literal -> "" (skip imports, exports, keys, switch cases, directives)
    if (node.type === "Literal" && typeof node.value === "string" && node.value.length > 0) {
      const skip =
        !parent ||
        parent.type === "ImportDeclaration" ||
        parent.type === "ExportNamedDeclaration" ||
        parent.type === "ExportAllDeclaration" ||
        parent.type === "ImportExpression" ||
        parent.type === "ExpressionStatement" ||
        (parent.type === "Property" && keyInParent === "key") ||
        (parent.type === "MethodDefinition" && keyInParent === "key") ||
        (parent.type === "PropertyDefinition" && keyInParent === "key") ||
        (parent.type === "SwitchCase" && keyInParent === "test");
      if (!skip) {
        const raw = js.slice(node.start, node.end);
        const id = addSite(node, "string-empty", raw, '""');
        return `__gmStr(${id}, ${raw})`;
      }
    }

    // 1c. Non-empty array literal -> []
    if (node.type === "ArrayExpression" && Array.isArray(node.elements) && node.elements.length > 0) {
      const inner = rebuildChildren();
      const raw = js.slice(node.start, node.end);
      const id = addSite(node, "array-empty", raw, "[]");
      return `__gmArr(${id}, (${inner}))`;
    }

    // 2. Prefix `!expr` drop-not
    if (node.type === "UnaryExpression" && node.operator === "!" && isEstreeNode(node.argument)) {
      const inner = emit(node.argument, node, "argument");
      const raw = js.slice(node.start, node.end);
      const argRaw = js.slice(node.argument.start, node.argument.end);
      const id = addSite(node, "drop-not", raw, `Boolean(${argRaw})`);
      return `__gmNot(${id}, (${inner}))`;
    }

    // 3. IfStatement branch-force (true & false) — register site in pre-order before recursing into test
    if (node.type === "IfStatement" && isEstreeNode(node.test) && isEstreeNode(node.consequent)) {
      const rawCond = js.slice(node.test.start, node.test.end);
      const tId = addSite(node, "branch-true", `if (${rawCond})`, "if (true)");
      const fId = addSite(node, "branch-false", `if (${rawCond})`, "if (false)");
      const condText = emit(node.test, node, "test");
      const thenText = emit(node.consequent, node, "consequent");
      const elseText = isEstreeNode(node.alternate) ? ` else ${emit(node.alternate, node, "alternate")}` : "";
      return `if (__gmIf(${tId}, ${fId}, (${condText}))) ${thenText}${elseText}`;
    }

    // 4. ReturnStatement return-nullish
    if (node.type === "ReturnStatement" && isEstreeNode(node.argument)) {
      const raw = js.slice(node.argument.start, node.argument.end).trim();
      if (raw !== "undefined" && raw !== "null" && raw !== "void 0") {
        const id = addSite(node, "return-nullish", `return ${raw}`, "return undefined");
        const exprText = emit(node.argument, node, "argument");
        return `return __gmRet(${id}, (${exprText}));`;
      }
    }

    // 5. BinaryExpression: comparison-swap & numeric arithmetic-step
    if (node.type === "BinaryExpression" && isEstreeNode(node.left) && isEstreeNode(node.right) && typeof node.operator === "string") {
      const swapInfo = BIN_SWAPS[node.operator];
      if (swapInfo) {
        const left = emit(node.left, node, "left");
        const right = emit(node.right, node, "right");
        const raw = js.slice(node.start, node.end);
        const lRaw = js.slice(node.left.start, node.left.end);
        const rRaw = js.slice(node.right.start, node.right.end);
        const id = addSite(node, swapInfo.kind, raw, `${lRaw} ${swapInfo.swap} ${rRaw}`);
        return `__gmBin(${id}, ${JSON.stringify(node.operator)}, ${JSON.stringify(swapInfo.swap)}, (${left}), (${right}))`;
      }
      // (A + with a text or template operand joins text: both sides are never numbers, so the fault is never reached.)
      if (node.operator === "+" && !joinsText(node)) {
        const left = emit(node.left, node, "left");
        const right = emit(node.right, node, "right");
        const raw = js.slice(node.start, node.end);
        const lRaw = js.slice(node.left.start, node.left.end);
        const rRaw = js.slice(node.right.start, node.right.end);
        const id = addSite(node, "arithmetic-step", raw, `${lRaw} - ${rRaw}`);
        return `__gmAdd(${id}, (${left}), (${right}))`;
      }
    }

    // 6. LogicalExpression: `&&` <-> `||`, and each of `&&`, `||` and `??` -> left / right (when RHS has no await/yield)
    if (
      node.type === "LogicalExpression" &&
      (node.operator === "&&" || node.operator === "||") &&
      isEstreeNode(node.left) &&
      isEstreeNode(node.right) &&
      !containsAwaitOrYield(node.right)
    ) {
      const op = node.operator;
      const swap = op === "&&" ? "||" : "&&";
      const left = emit(node.left, node, "left");
      const right = emit(node.right, node, "right");
      const raw = js.slice(node.start, node.end);
      const lRaw = js.slice(node.left.start, node.left.end);
      const rRaw = js.slice(node.right.start, node.right.end);
      const id = addSite(node, "logic-swap", raw, `${lRaw} ${swap} ${rRaw}`);
      // A condition taken out: the left one alone, the right one alone. (`a && b` as `a || b` is true far more often,
      // and a law catches it where it lets `a` alone pass: a check that can go showed as caught, 10 December 2026.)
      const lId = addSite(node, "logic-left", raw, lRaw);
      const rId = addSite(node, "logic-right", raw, rRaw);
      return `__gmLogic(${id}, ${lId}, ${rId}, ${JSON.stringify(op)}, (${left}), () => (${right}))`;
    }
    if (
      node.type === "LogicalExpression" &&
      node.operator === "??" &&
      isEstreeNode(node.left) &&
      isEstreeNode(node.right) &&
      !containsAwaitOrYield(node.right)
    ) {
      const left = emit(node.left, node, "left");
      const right = emit(node.right, node, "right");
      const raw = js.slice(node.start, node.end);
      const lRaw = js.slice(node.left.start, node.left.end);
      const rRaw = js.slice(node.right.start, node.right.end);
      const lId = addSite(node, "nullish-left", raw, lRaw);
      const rId = addSite(node, "nullish-right", raw, rRaw);
      return `__gmNullish(${lId}, ${rId}, (${left}), () => (${right}))`;
    }

    // 7. ConditionalExpression (`cond ? a : b`) -> force consequent / alternate
    if (
      node.type === "ConditionalExpression" &&
      isEstreeNode(node.test) &&
      isEstreeNode(node.consequent) &&
      isEstreeNode(node.alternate) &&
      !containsAwaitOrYield(node.consequent) &&
      !containsAwaitOrYield(node.alternate)
    ) {
      const testCode = emit(node.test, node, "test");
      const consCode = emit(node.consequent, node, "consequent");
      const altCode = emit(node.alternate, node, "alternate");
      const raw = js.slice(node.start, node.end);
      const aId = addSite(node, "ternary-then", raw, js.slice(node.consequent.start, node.consequent.end));
      const bId = addSite(node, "ternary-else", raw, js.slice(node.alternate.start, node.alternate.end));
      return `__gmTern(${aId}, ${bId}, (${testCode}), () => (${consCode}), () => (${altCode}))`;
    }

    return rebuildChildren();
  };

  const body = emit(ast, null, "");
  // (A file's "#!" line is a comment here: only a file's first line may be one. Its lines keep their numbers.)
  return { code: `${PREAMBLE}\n${body.replace(/^#!/, "//")}`, sites, nextId };
}

type SiteStatus = "killed" | "survived" | "random-only" | "uncovered" | "timeout";

interface SiteResult {
  readonly id: number;
  readonly status: SiteStatus;
  readonly killedBy?: string;
  /** With ERGA_GAPS_ALL: every law that catches the fault (the others stop at the first). */
  readonly killers?: string[];
  /** With ERGA_GAPS_ALL: the laws that caught the fault by a random history only (another run may not). */
  readonly byChance?: string[];
}

const MARKER = "__ERGA_GAPS_JSON__";

async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        yield buf.slice(0, nl);
        buf = buf.slice(nl + 1);
      }
    }
    buf += dec.decode();
    if (buf.length > 0) yield buf;
  } finally {
    reader.releaseLock();
  }
}

const sendMsg = (payload: unknown) => {
  process.stdout.write(`${MARKER}${JSON.stringify(payload)}\n`);
};

// ---------------------------------------------------------------- worker entry (invoked via Bun.spawn + --preload)

async function runWorker(): Promise<void> {
  const mode = process.env.ERGA_GAPS_MODE;
  const oraclePath = process.env.ERGA_GAPS_ORACLE!;
  const targetFilter = process.env.ERGA_GAPS_TARGET || "real";

  await import(oraclePath);
  const idFilter = (process.env.ERGA_GAPS_ID ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const allOracles = getRegisteredOracles();
  const oracles = idFilter.length > 0 ? allOracles.filter((o) => idFilter.includes(o.id)) : allOracles;
  if (oracles.length === 0) {
    const suffix = idFilter.length > 0 ? ` matching --id ${idFilter.join(",")}` : "";
    sendMsg({ error: `no oracles registered in ${oraclePath}${suffix}` });
    return;
  }

  if (mode === "discover") {
    const owned = [...new Set(oracles.flatMap((o) => o.owns))];
    sendMsg({ ok: true, owns: owned });
    process.exit(0);
  }

  if (mode === "worker") {
    // The sites that ran while the oracle and its targets loaded (the preload's set), and the fault a load-time worker
    // starts with (the preload put it in place before the first import).
    const loadHits = [...(globalThis.__ergaMutantHits ?? [])];
    const preset = Number(process.env.ERGA_GAPS_MUTANT ?? -1);
    globalThis.__ergaMutantId = Number.isInteger(preset) ? preset : -1;
    const genHits = new Set<number>();
    globalThis.__ergaMutantHits = genHits;
    const cases: ReproCase[] = [];
    for (const o of oracles) cases.push(...(await o.buildReproCases(targetFilter)));

    if (process.env.ERGA_GAPS_BASELINE === "1") {
      const allHits1 = new Set<number>(genHits);
      const allHits2 = new Set<number>(genHits);
      const caseHits1: number[][] = new Array(cases.length);
      const caseHits2: number[][] = new Array(cases.length);
      const costMs: number[] = new Array(cases.length);

      for (let i = 0; i < cases.length; i++) {
        const c = cases[i]!;
        const hits = new Set<number>();
        globalThis.__ergaMutantHits = hits;
        const tc0 = performance.now();
        const fail = await c.run();
        costMs[i] = performance.now() - tc0;
        if (fail) {
          sendMsg({ op: "baseline", error: `baseline failed in ${c.oracleId} (${c.unit}): ${fail.message}` });
          process.exit(0);
        }
        const list = [...hits];
        caseHits1[i] = list;
        for (const id of list) allHits1.add(id);
      }

      for (let i = 0; i < cases.length; i++) {
        const c = cases[i]!;
        const hits = new Set<number>();
        globalThis.__ergaMutantHits = hits;
        const fail = await c.run();
        if (fail) {
          sendMsg({ op: "baseline", error: `second baseline pass failed in ${c.oracleId} (${c.unit}): ${fail.message}` });
          process.exit(0);
        }
        const list = [...hits];
        caseHits2[i] = list;
        for (const id of list) allHits2.add(id);
      }

      const siteCasesMap = new Map<number, Set<number>>();
      for (let i = 0; i < cases.length; i++) {
        for (const id of caseHits1[i]!) {
          let s = siteCasesMap.get(id);
          if (!s) {
            s = new Set<number>();
            siteCasesMap.set(id, s);
          }
          s.add(i);
        }
        for (const id of caseHits2[i]!) {
          let s = siteCasesMap.get(id);
          if (!s) {
            s = new Set<number>();
            siteCasesMap.set(id, s);
          }
          s.add(i);
        }
      }
      const siteToCases: Record<number, number[]> = {};
      for (const [id, set] of siteCasesMap) {
        siteToCases[id] = [...set].sort((a, b) => costMs[a]! - costMs[b]! || caseHits1[a]!.length - caseHits1[b]!.length || a - b);
      }
      const fullSet = new Set<number>(genHits);
      for (const id of allHits1) if (!allHits2.has(id) || !siteToCases[id]?.length) fullSet.add(id);
      sendMsg({
        op: "baseline",
        ok: true,
        hitSites: [...allHits1].sort((a, b) => a - b),
        loadSites: loadHits,
        siteToCases,
        fullSites: [...fullSet].sort((a, b) => a - b),
        caseCount: cases.length,
        oracles: oracles.map((o) => o.id),
      });
    } else {
      sendMsg({ op: "ready", ok: true, caseCount: cases.length });
    }

    globalThis.__ergaMutantHits = undefined;
    for await (const rawLine of readLines(Bun.stdin.stream())) {
      const line = rawLine.trim();
      if (!line) continue;
      const req = JSON.parse(line) as { op: string; id?: number; caseIds?: number[]; full?: boolean };
      if (req.op === "quit") process.exit(0);
      if (req.op !== "test" || req.id === undefined) continue;

      const id = req.id;
      globalThis.__ergaMutantId = id;
      globalThis.__ergaMutantHits = undefined;
      let killedBy: string | undefined;
      let killedCase: ReproCase | undefined;
      // ERGA_GAPS_ALL: no stop at the first law that catches the fault; each law that does is named (`killers`).
      const all = !!process.env.ERGA_GAPS_ALL;
      const killers = new Set<string>();
      const byChance = new Set<string>();
      const sayAt = (ci: number) => writeSync(1, `${MARKER}${JSON.stringify({ op: "at", ci, killedBy, killers: [...killers] })}\n`);
      if (req.full) {
        for (const o of oracles) {
          const r = await o.runReproducible(targetFilter);
          if (!r.ok) {
            killedBy ??= `${o.id} [${r.route}:${r.unit}] ${r.failure?.classKey ?? "fail"}`;
            killers.add(o.id);
            if (!all) break;
          }
        }
      } else {
        for (const ci of req.caseIds ?? []) {
          const c = cases[ci];
          if (!c || killers.has(c.oracleId)) continue;
          // (Which case runs and what is caught so far, written at once: a fault can leave a case waiting for ever,
          // and the cases after it run then.)
          sayAt(ci);
          const fail = await c.run();
          if (fail) {
            killedBy ??= `${c.oracleId} [${c.route}:${c.unit}] ${fail.classKey ?? "fail"}`;
            killedCase ??= c;
            killers.add(c.oracleId);
            if (!all) break;
          }
        }
      }
      const hitOracles = () => {
        if (req.full || !req.caseIds?.length) return oracles;
        const hit = new Set<string>();
        for (const ci of req.caseIds) {
          const c = cases[ci];
          if (c) hit.add(c.oracleId);
        }
        return oracles.filter((o) => hit.has(o.id));
      };
      if (killedBy) {
        // (Whether the one law's catch is its own: the other laws' random histories say.)
        if (all && killers.size == 1) {
          sayAt(-1);
          for (const o of hitOracles()) if (!killers.has(o.id) && !(await o.runRandom(targetFilter)).ok) byChance.add(o.id);
        }
        globalThis.__ergaMutantId = -1;
        const dirty = killedCase ? (await killedCase.run()) !== null : false;
        sendMsg({
          op: "result",
          result: {
            id,
            status: "killed",
            killedBy,
            ...(all ? { killers: [...killers], ...(byChance.size ? { byChance: [...byChance] } : {}) } : {}),
          } satisfies SiteResult,
          dirty,
        });
        continue;
      }
      let randomKill = false;
      const randomOracles =
        req.full || !req.caseIds?.length
          ? oracles
          : (() => {
              const hitOracles = new Set<string>();
              for (const ci of req.caseIds) {
                const c = cases[ci];
                if (c) hitOracles.add(c.oracleId);
              }
              return oracles.filter((o) => hitOracles.has(o.id));
            })();
      for (const o of randomOracles) {
        const r = await o.runRandom(targetFilter);
        if (!r.ok) {
          randomKill = true;
          killedBy ??= `${o.id} [random] ${r.failure?.classKey ?? "fail"}`;
          byChance.add(o.id);
          if (!all) break;
        }
      }
      globalThis.__ergaMutantId = -1;
      sendMsg({
        op: "result",
        result: {
          id,
          status: randomKill ? "random-only" : "survived",
          ...(killedBy ? { killedBy } : {}),
          ...(all && byChance.size ? { byChance: [...byChance] } : {}),
        } satisfies SiteResult,
        dirty: false,
      });
    }
    process.exit(0);
  }
}

// ---------------------------------------------------------------- coordinator CLI

class PersistentWorker {
  private proc: ReturnType<typeof Bun.spawn>;
  private pending: ((msg: { timedOut: boolean; crashed?: boolean; json?: any }) => void) | null = null;
  private queued: any[] = [];
  private stderrBuf = "";
  private stderrRead: Promise<void>;
  dead = false;
  /** The case the worker runs now, of the request it has, and what the cases before it caught (null: none said). */
  at: { ci: number; killedBy?: string; killers: string[] } | null = null;

  constructor(planPath: string, oraclePath: string, targetFilter: string, envMore: Record<string, string>) {
    const preload = resolve(import.meta.dir, "gaps-preload.ts");
    const self = resolve(import.meta.dir, "gaps.ts");
    this.proc = Bun.spawn(["bun", "--preload", preload, self], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ERGA_GAPS_PLAN: planPath,
        ERGA_GAPS_ORACLE: oraclePath,
        ERGA_GAPS_TARGET: targetFilter,
        ERGA_GAPS_MODE: "worker",
        ...envMore,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    void this.pumpStdout();
    this.stderrRead = this.pumpStderr();
    void this.proc.exited.then(() => {
      this.dead = true;
      const p = this.pending;
      if (p) {
        this.pending = null;
        p({ timedOut: false, crashed: true });
      }
    });
  }

  private async pumpStdout() {
    for await (const line of readLines(this.proc.stdout as ReadableStream<Uint8Array>)) {
      const idx = line.indexOf(MARKER);
      if (idx < 0) continue;
      let parsed: any;
      try {
        parsed = JSON.parse(line.slice(idx + MARKER.length));
      } catch {
        continue;
      }
      if (parsed?.op == "at") {
        this.at = parsed;
        continue;
      }
      const p = this.pending;
      if (p) {
        this.pending = null;
        p({ timedOut: false, json: parsed });
      } else {
        this.queued.push(parsed);
      }
    }
  }

  private async pumpStderr() {
    try {
      this.stderrBuf = await new Response(this.proc.stderr as ReadableStream<Uint8Array>).text();
    } catch {}
  }

  /** Why no good answer came (gaps-progress.ts). A worker that has ended has all its stderr read first. */
  async why(timedOut: boolean, timeoutMs: number): Promise<string> {
    const { exitCode, signalCode } = this.proc;
    const ended = exitCode != null || signalCode != null ? { exitCode, signal: signalCode } : null;
    if (timedOut || ended) await this.stderrRead;
    return whyGone({ timedOut, timeoutMs, ended, stderr: this.stderrBuf });
  }

  nextMessage(timeoutMs: number): Promise<{ timedOut: boolean; crashed?: boolean; json?: any }> {
    if (this.queued.length > 0) return Promise.resolve({ timedOut: false, json: this.queued.shift() });
    if (this.dead) return Promise.resolve({ timedOut: false, crashed: true });
    return new Promise((done) => {
      const timer = awakeTimeout(timeoutMs, () => {
        if (this.pending) {
          this.pending = null;
          this.kill();
          done({ timedOut: true });
        }
      });
      this.pending = (res) => {
        timer.stop();
        done(res);
      };
    });
  }

  async request(payload: unknown, timeoutMs: number): Promise<{ timedOut: boolean; crashed?: boolean; json?: any }> {
    if (this.dead) return { timedOut: false, crashed: true };
    const sink = this.proc.stdin as { write(s: string): void; flush(): void };
    this.at = null;
    try {
      sink.write(`${JSON.stringify(payload)}\n`);
      sink.flush();
    } catch {
      this.kill();
      return { timedOut: false, crashed: true };
    }
    return this.nextMessage(timeoutMs);
  }

  kill() {
    this.dead = true;
    try {
      this.proc.kill("SIGKILL");
    } catch {}
  }

  close() {
    if (this.dead) return;
    try {
      const sink = this.proc.stdin as { write(s: string): void; flush(): void; end(): void };
      sink.write('{"op":"quit"}\n');
      sink.flush();
      sink.end();
    } catch {
      this.kill();
    }
    setTimeout(() => {
      if (!this.dead) this.kill();
    }, 300).unref?.();
  }
}

async function spawnWorker(
  planPath: string,
  oraclePath: string,
  targetFilter: string,
  envMore: Record<string, string>,
  timeoutMs: number
): Promise<{ timedOut: boolean; json?: any; raw: string }> {
  const preload = resolve(import.meta.dir, "gaps-preload.ts");
  const self = resolve(import.meta.dir, "gaps.ts");
  const proc = Bun.spawn(["bun", "--preload", preload, self], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ERGA_GAPS_PLAN: planPath,
      ERGA_GAPS_ORACLE: oraclePath,
      ERGA_GAPS_TARGET: targetFilter,
      ...envMore,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, timeoutMs);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  const marker = "__ERGA_GAPS_JSON__";
  const idx = out.lastIndexOf(marker);
  if (idx >= 0) {
    const line = out.slice(idx + marker.length).split("\n")[0]!;
    return { timedOut, json: JSON.parse(line), raw: out + err };
  }
  return { timedOut, raw: (out + "\n" + err).trim() };
}

async function runCoordinator(): Promise<void> {
  const args = process.argv.slice(2);
  const targetFiles: string[] = [];
  let oracleArg = "";
  const oracleIds: string[] = [];
  let targetFilter = "real";
  let timeoutMs = 15_000;
  let jobs = gapsDefaultJobs(availableParallelism());
  let asJson = false;
  let listUncovered = false;
  const lineRanges: [number, number][] = [];
  const addLines = (spec: string) => {
    for (const part of spec.split(",")) {
      const m = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
      if (!m) continue;
      const lo = Number(m[1]),
        hi = m[2] ? Number(m[2]) : lo;
      lineRanges.push([Math.min(lo, hi), Math.max(lo, hi)]);
    }
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--oracle") oracleArg = args[++i] ?? "";
    else if (a === "--id") {
      const v = args[++i] ?? "";
      if (v) oracleIds.push(v);
    } else if (a === "--target") targetFilter = args[++i] ?? "real";
    else if (a === "--timeout") timeoutMs = Number(args[++i] ?? 15_000);
    else if (a === "--batch-size") ++i;
    else if (a === "--lines") addLines(args[++i] ?? "");
    else if (a === "--jobs") jobs = Math.max(1, Number(args[++i] ?? jobs));
    else if (a === "--json") asJson = true;
    else if (a === "--uncovered") listUncovered = true;
    else targetFiles.push(a);
  }

  if (!oracleArg) {
    console.error(
      "Usage: bun dev/oracles/gaps.ts [target.ts ...] --oracle <oracle.test.ts> [--id <oracle-id>] [--lines 10-25,40] [--target real] [--timeout 15000] [--jobs N] [--json]"
    );
    process.exit(2);
  }

  // Deploy code takes a fault only inside the sandbox (deploy-sandbox.ts): asked here, and again for an oracle's own files.
  const sandboxOrStop = () => {
    const why = refusal(targetFiles, oracleArg, process.env.ERGA_DEPLOY_SANDBOX);
    if (why) {
      console.error(why);
      process.exit(2);
    }
  };
  sandboxOrStop();
  const started = new Date().toISOString();
  const oraclePath = realpathSync(resolve(oracleArg));
  const idEnv: Record<string, string> = oracleIds.length > 0 ? { ERGA_GAPS_ID: oracleIds.join(",") } : {};
  // Its workers' temp folder too: a worker it kills leaves its files there, and they go with it (dev/own-temp.ts).
  const tmp = ownTemp(scratchRoot(), "erga-gaps-");
  const tmpDir = tmp.dir;
  process.env.ERGA_GATE_TMPDIR ??= tmpdir();
  process.env.TMPDIR = tmpDir;
  const planPath = join(tmpDir, "plan.json");
  const repoReal = realpathSync(ROOT);
  const trackMachine = !process.env.ERGA_TEST_RUN && (oraclePath == repoReal || oraclePath.startsWith(`${repoReal}/`));
  const erga = trackMachine ? ergaDir(ROOT) : "";
  let waitedMs = 0;
  let yieldedMs = 0;
  if (trackMachine) {
    waitedMs += await waitUntilClear({
      dir: erga,
      locks: ["tests"],
      slots: ["live"],
      what: `gaps.ts ${relative(ROOT, oraclePath)}`,
      log: (l) => console.error(`NOTE  ${l}`),
    });
  }
  // (Taken once the faults are counted: SMALL_GAPS.)
  let slot: Turn = { waitedMs: 0, free() {}, setActive() {} };

  let yieldPromise: Promise<void> | null = null;
  const yieldIfBusy = async () => {
    if (!trackMachine) return;
    if (yieldPromise) return yieldPromise;
    if (!activeLock(erga, "tests") && activeSlots(erga, "live").length == 0) return;
    yieldPromise = (async () => {
      slot.setActive?.(false);
      try {
        const y = await waitUntilClear({
          dir: erga,
          locks: ["tests"],
          slots: ["live"],
          what: `gaps.ts ${relative(ROOT, oraclePath)}`,
          log: (l) => console.error(`NOTE  ${l}`),
        });
        yieldedMs += y;
        waitedMs += y;
      } finally {
        slot.setActive?.(true);
        yieldPromise = null;
      }
    })();
    return yieldPromise;
  };

  try {
    if (targetFiles.length === 0) {
      writeFileSync(planPath, JSON.stringify({ targets: {} }), "utf8");
      const disc = await spawnWorker(planPath, oraclePath, targetFilter, { ...idEnv, ERGA_GAPS_MODE: "discover" }, 15_000);
      const owned = (disc.json?.owns ?? []) as string[];
      if (!disc.json?.ok || owned.length === 0) {
        console.error(`No target files passed and no \`owns\` declared in ${oracleArg}.`);
        process.exit(2);
      }
      targetFiles.push(...owned);
      sandboxOrStop();
    }

    const targetsMap: Record<string, string> = {};
    let allSites: MutantSite[] = [];
    let nextId = 0;

    for (const tf of targetFiles) {
      const abs = realpathSync(resolve(tf));
      const src = readFileSync(abs, "utf8");
      const rel = relative(process.cwd(), abs);
      const inst = await instrumentFile(abs, src, nextId, rel);
      targetsMap[abs] = inst.code;
      allSites.push(...inst.sites);
      nextId = inst.nextId;
    }
    if (lineRanges.length > 0) {
      allSites = allSites.filter((s) => lineRanges.some(([lo, hi]) => s.line >= lo && s.line <= hi));
    }
    if (trackMachine) {
      slot = await takeSlot({
        dir: erga,
        kind: "gaps",
        limit: 1,
        yields: true,
        small: allSites.length <= SMALL_GAPS,
        what: `gaps.ts ${relative(ROOT, oraclePath)}`,
        log: (l) => console.error(`NOTE  ${l}`),
      });
      waitedMs += slot.waitedMs;
      await yieldIfBusy();
      recordLoadSpike(erga, { trigger: "gaps:start", active: machineActive(erga) });
    }
    const t0 = performance.now();
    const load1mStart = Math.round(loadavg()[0] * 100) / 100;

    writeFileSync(planPath, JSON.stringify({ targets: targetsMap }), "utf8");
    await yieldIfBusy();
    const tBase = performance.now();
    const results = new Map<number, SiteResult>();
    let loadTested = 0;
    const baseWorker = new PersistentWorker(planPath, oraclePath, targetFilter, { ...idEnv, ERGA_GAPS_BASELINE: "1" });
    const pool: PersistentWorker[] = [baseWorker];
    let progressTimer: ReturnType<typeof setInterval> | undefined;
    try {
      const baseMs = Math.max(timeoutMs, 30_000);
      const baseline = await baseWorker.nextMessage(baseMs);
      const baselineMs = Math.max(500, Math.round((performance.now() - tBase) / 2));
      if (baseline.timedOut || !baseline.json?.ok) {
        console.error(`Baseline failed: ${baseline.json?.error ?? (await baseWorker.why(baseline.timedOut, baseMs))}`);
        process.exit(1);
      }

      const hitSet = new Set<number>(baseline.json.hitSites as number[]);
      const siteToCases = (baseline.json.siteToCases ?? {}) as Record<number, number[]>;
      const fullSet = new Set<number>((baseline.json.fullSites ?? []) as number[]);
      for (const s of allSites) {
        if (!hitSet.has(s.id)) results.set(s.id, { id: s.id, status: "uncovered" });
      }

      // Schedule full-repro and highest-fanout sites first so slower/timeout mutants overlap with fast tail kills.
      const hitIds = allSites
        .filter((s) => hitSet.has(s.id))
        .map((s) => s.id)
        .sort(
          (a, b) =>
            Number(fullSet.has(b)) - Number(fullSet.has(a)) || (siteToCases[b]?.length ?? 0) - (siteToCases[a]?.length ?? 0) || a - b
        );
      const known = new Set(allSites.map((s) => s.id));
      const loadIds = ((baseline.json.loadSites ?? []) as number[]).filter((id) => known.has(id) && !hitSet.has(id));
      // A long run says how far it is, each minute (stderr, and the file `progress` in its folder).
      const tRun = performance.now();
      const said = () => {
        const done = [...results.values()].filter((r) => r.status != "uncovered").length;
        const line = progressLine(done, hitIds.length + loadIds.length, performance.now() - tRun);
        writeFileSync(join(tmpDir, "progress"), `${line}\n`);
        console.error(`NOTE  ${line} (${tmpDir}/progress)`);
      };
      progressTimer = setInterval(said, 60_000);
      const singleTimeoutMs = Math.min(timeoutMs, Math.max(5_000, baselineMs * 4));
      const workerCount = Math.min(jobs, Math.max(1, hitIds.length));
      // Close the baseline worker so every mutant worker starts with clean, identical module state.
      baseWorker.close();
      const spawnReady = async (): Promise<PersistentWorker> => {
        await yieldIfBusy();
        const w = new PersistentWorker(planPath, oraclePath, targetFilter, idEnv);
        pool.push(w);
        const ready = await w.nextMessage(Math.max(timeoutMs, 30_000));
        if (ready.timedOut || !ready.json?.ok) {
          const why = ready.json?.error ?? (await w.why(ready.timedOut, Math.max(timeoutMs, 30_000)));
          w.kill();
          throw new Error(`Worker startup failed: ${why}`);
        }
        return w;
      };
      const workers = hitIds.length > 0 ? await Promise.all(Array.from({ length: workerCount }, spawnReady)) : [];
      let cursor = 0;

      const drainSlot = async (initial: PersistentWorker) => {
        let w = initial;
        let fresh = true;
        const hasLazyCache = [...fullSet].some((id) => (siteToCases[id]?.length ?? 0) > 0);
        for (;;) {
          await yieldIfBusy();
          const idx = cursor++;
          if (idx >= hitIds.length) return;
          const id = hitIds[idx]!;
          let req = { op: "test", id, caseIds: siteToCases[id] ?? [], full: fullSet.has(id) };
          // A case that waits for ever under the fault: the cases after it run in a new worker, so a law that catches
          // the fault is still named. With none, the fault stays a timeout.
          let hung = false;
          let caught: { killedBy: string; killers: Set<string> } | null = null;
          const withCaught = (r: SiteResult): SiteResult =>
            caught
              ? {
                  id,
                  status: "killed",
                  killedBy: caught.killedBy,
                  killers: [...new Set([...caught.killers, ...(r.killers ?? [])])],
                  ...(r.byChance ? { byChance: r.byChance } : {}),
                }
              : hung && r.status == "survived"
                ? { id, status: "timeout" }
                : r;
          for (let attempt = 0; attempt < 2; attempt++) {
            if (w.dead) {
              w = await spawnReady();
              fresh = true;
            }
            const wasFresh = fresh;
            fresh = false;
            const t0 = Date.now();
            const res = await w.request(req, singleTimeoutMs);
            // A gate stopped the run meanwhile: the answer may be the pause's. The fault runs again, in a new worker.
            if (stoppedSince(t0)) {
              w.kill();
              attempt = -1;
              continue;
            }
            if (!res.timedOut && !res.crashed && res.json?.result) {
              const result = res.json.result as SiteResult;
              const retryFresh = !wasFresh && attempt == 0 && (res.json.dirty || (hasLazyCache && result.status === "survived"));
              if (res.json.dirty || req.full || retryFresh) w.kill();
              if (retryFresh) continue;
              results.set(id, withCaught(result));
              break;
            }
            w.kill();
            const at = res.timedOut && !req.full ? w.at : null;
            if (at?.killedBy) {
              caught ??= { killedBy: at.killedBy, killers: new Set() };
              for (const k of at.killers) caught.killers.add(k);
            }
            const stuck = at ? req.caseIds.indexOf(at.ci) : -1;
            if (stuck >= 0 && stuck + 1 < req.caseIds.length) {
              req = { ...req, caseIds: req.caseIds.slice(stuck + 1) };
              hung = true;
              attempt = -1;
              continue;
            }
            results.set(
              id,
              withCaught({ id, status: res.timedOut ? "timeout" : "killed", killedBy: res.timedOut ? undefined : "process-crash" })
            );
            break;
          }
        }
      };

      if (hitIds.length > 0) await Promise.all(workers.map(drainSlot));

      // Sites that run only while the files load: one process each, the fault in place from the start. A process that
      // cannot load the oracle with the fault in it has caught the fault.
      let loadCursor = 0;
      const drainLoad = async () => {
        for (;;) {
          await yieldIfBusy();
          const id = loadIds[loadCursor++];
          if (id === undefined) return;
          const w = new PersistentWorker(planPath, oraclePath, targetFilter, { ...idEnv, ERGA_GAPS_MUTANT: String(id) });
          pool.push(w);
          const ready = await w.nextMessage(Math.max(timeoutMs, 30_000));
          if (ready.timedOut || !ready.json?.ok) {
            w.kill();
            results.set(id, ready.timedOut ? { id, status: "timeout" } : { id, status: "killed", killedBy: "load-crash" });
            continue;
          }
          const t0 = Date.now();
          const res = await w.request({ op: "test", id, caseIds: [], full: true }, timeoutMs);
          w.kill();
          if (stoppedSince(t0)) {
            loadIds.push(id);
            continue;
          }
          results.set(
            id,
            res.json?.result
              ? (res.json.result as SiteResult)
              : { id, status: res.timedOut ? "timeout" : "killed", killedBy: res.timedOut ? undefined : "process-crash" }
          );
        }
      };
      await Promise.all(Array.from({ length: Math.min(jobs, loadIds.length) }, drainLoad));
      loadTested = loadIds.length;
    } finally {
      clearInterval(progressTimer);
      for (const w of pool) w.close();
    }

    const counts: Record<SiteStatus, number> = { killed: 0, survived: 0, "random-only": 0, uncovered: 0, timeout: 0 };
    const perFile = new Map<string, { total: number; covered: number; counts: Record<SiteStatus, number> }>();
    const gaps: (MutantSite & SiteResult)[] = [];
    // Of the load-time sites, how many were caught because the oracle could not load at all.
    const loadCrashed = [...results.values()].filter((r) => r.killedBy === "load-crash").length;
    for (const s of allSites) {
      const r = results.get(s.id) ?? { id: s.id, status: "uncovered" as const };
      counts[r.status]++;
      let pf = perFile.get(s.file);
      if (!pf) {
        pf = { total: 0, covered: 0, counts: { killed: 0, survived: 0, "random-only": 0, uncovered: 0, timeout: 0 } };
        perFile.set(s.file, pf);
      }
      pf.total++;
      if (r.status !== "uncovered") pf.covered++;
      pf.counts[r.status]++;
      if (r.status === "survived" || r.status === "random-only" || r.status === "timeout" || (listUncovered && r.status === "uncovered")) {
        gaps.push({ ...s, ...r });
      }
    }

    const ms = Math.round(performance.now() - t0);
    const covered = allSites.length - counts.uncovered;
    const killRate = covered > 0 ? Math.round((counts.killed / covered) * 1000) / 10 : 100;
    const filesReport = [...perFile.entries()].map(([file, pf]) => ({
      file,
      total: pf.total,
      covered: pf.covered,
      killRate: pf.covered > 0 ? Math.round((pf.counts.killed / pf.covered) * 1000) / 10 : 100,
      counts: pf.counts,
    }));

    if (trackMachine) {
      recordLoadSpike(erga, { trigger: "gaps:end", active: machineActive(erga) });
      recordTelemetry(erga, {
        id: `gaps:${relative(ROOT, oraclePath)}:${started}`,
        kind: "gaps",
        ts: started,
        endedAt: new Date().toISOString(),
        durationSec: Math.round(ms / 100) / 10,
        activeSec: Math.round(Math.max(0, ms - yieldedMs) / 100) / 10,
        waitedMs,
        yieldedMs,
        oracle: relative(ROOT, oraclePath),
        targets: targetFiles.length,
        sites: allSites.length,
        covered,
        killed: counts.killed,
        survived: counts.survived,
        timeout: counts.timeout,
        jobs,
        load1m: load1mStart,
        load1mEnd: Math.round(loadavg()[0] * 100) / 100,
      });
    }

    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ms,
            total: allSites.length,
            covered,
            killRate,
            counts,
            loadTime: { tested: loadTested, crashed: loadCrashed },
            files: filesReport,
            gaps,
            ...(process.env.ERGA_GAPS_ALL
              ? { sites: allSites.map((s) => ({ ...s, ...(results.get(s.id) ?? { status: "uncovered" }) })) }
              : {}),
          },
          null,
          2
        )
      );
      return;
    }

    console.log(
      `gaps: ${allSites.length} sites (${covered} covered, ${counts.uncovered} uncovered) in ${ms} ms — ` +
        `${counts.killed} killed (${killRate}% of covered), ${counts.survived} survived, ${counts["random-only"]} random-only, ${counts.timeout} timeout`
    );
    if (filesReport.length > 1) {
      for (const f of filesReport) {
        console.log(
          `  file ${f.file}: ${f.counts.killed}/${f.covered} killed (${f.killRate}%), ${f.counts.survived} survived, ${f.counts.uncovered} uncovered`
        );
      }
    }
    for (const g of gaps.slice(0, 40)) {
      console.log(`  [${g.status}] ${g.file}:${g.line}:${g.col} (${g.op})  ${g.original}  -->  ${g.mutated}`);
    }
    if (gaps.length > 40) console.log(`  ... and ${gaps.length - 40} more gaps`);
  } finally {
    slot.free();
    tmp.gone();
  }
}

if (import.meta.main) {
  if (process.env.ERGA_GAPS_MODE) await runWorker();
  else await runCoordinator();
}
