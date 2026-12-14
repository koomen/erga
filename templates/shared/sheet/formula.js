// sheet/formula.js: a sheet's formulas. `parse` reads one ("=SUM(B2:B9)*1.2"), and `calcOf` works out a whole book: each cell's value,
// when it is asked for, and then kept. A book is { sheets: [{ name, cells: Map(K(r, c) -> { t: typed text }) , nr, nc }] }.
//
// A formula that answers a table (a range, or a custom function's list of rows) fills the cells to its right and below
// it: the spill. A cell in the way makes it #SPILL!. A custom function may answer a Promise: its cells show "…" until
// the answer comes, then `onAsync` asks for a new calculation (the answers are kept in `cache`, by name and arguments).
//
// Trap: a spill is known only after its formula ran. A formula that ran before and read one of the spill's cells as
// empty, or whole columns or rows that the spill makes longer, has an old answer: `runAll` then runs everything again,
// with the spills it knows (at most four times).

import {
  E,
  K,
  MAX_COLS,
  MAX_ROWS,
  PENDING,
  REF_SRC,
  a1,
  boxOf,
  colOf,
  format,
  isErr,
  isFormula,
  literal,
  lookFrom,
  shorter,
  num,
  oneSheet,
  parseArea,
  rowOf,
  text,
} from "./core.js";
import { COLUMNS_OF, FN, LOOK } from "./builtins.js";

const ERRORS = "#REF!|#N/A|#DIV/0!|#VALUE!|#NAME\\?|#NUM!|#ERROR!|#CYCLE!|#SPILL!";
const NUMBER = "\\d+\\.?\\d*(?:[eE][-+]?\\d+)?|\\.\\d+(?:[eE][-+]?\\d+)?";
const token = () =>
  new RegExp(`\\s*(?:"((?:[^"]|"")*)"|(${ERRORS})|${REF_SRC}|(${NUMBER})|([A-Za-z_][A-Za-z0-9_.]*)|(<=|>=|<>|[-+*/^&=<>(),%]))`, "y");

function tokenize(src) {
  const out = [],
    re = token();
  let at = 0;
  while (/\S/.test(src.slice(at))) {
    re.lastIndex = at;
    const m = re.exec(src);
    if (!m) throw new Error("syntax");
    at = re.lastIndex;
    if (m[1] != null) out.push({ t: "lit", v: m[1].replace(/""/g, '"') });
    else if (m[2] != null) out.push({ t: "lit", v: E(m[2]) });
    else if (m[4] != null) out.push({ t: "ref", p: parseArea(m[3], m[4]) });
    else if (m[5] != null) out.push({ t: "lit", v: +m[5] });
    else if (m[6] != null) out.push({ t: "id", v: m[6].toUpperCase() });
    else out.push({ t: "op", v: m[7] });
  }
  return out;
}

const PARSED = new Map();
/** A formula's text (without its "=") as a tree, or null if it does not read as a formula. */
export function parse(src) {
  if (PARSED.has(src)) return PARSED.get(src);
  let ast = null;
  try {
    const toks = tokenize(oneSheet(src));
    let i = 0;
    const isOp = (v) => toks[i]?.t == "op" && toks[i].v == v;
    const need = (v) => {
      if (!isOp(v)) throw new Error("syntax");
      i++;
    };
    const bin = (sub, ops) => () => {
      let a = sub();
      while (toks[i]?.t == "op" && ops.includes(toks[i].v)) {
        const op = toks[i++].v;
        a = { k: "bin", op, a, b: sub() };
      }
      return a;
    };
    const primary = () => {
      const t = toks[i++];
      if (!t) throw new Error("syntax");
      if (t.t == "lit") return { k: "lit", v: t.v };
      if (t.t == "ref") {
        const p = t.p;
        if ([p.a, p.b].some((q) => q && (q.r >= MAX_ROWS || q.c >= MAX_COLS)))
          return { k: "lit", v: E("#REF!", "The reference is outside the sheet.") };
        return p.b || p.a.r == null || p.a.c == null
          ? { k: "range", sheet: p.sheet, ...boxOf(p) }
          : { k: "ref", sheet: p.sheet, r: p.a.r, c: p.a.c };
      }
      if (t.t == "id") {
        if (!isOp("(")) return t.v == "TRUE" || t.v == "FALSE" ? { k: "lit", v: t.v == "TRUE" } : { k: "name", name: t.v };
        i++;
        const args = [];
        // (An argument left out, as in IF(A1, , 2), is an empty value.)
        const arg = () => (isOp(",") || isOp(")") ? { k: "lit", v: null } : expr());
        if (!isOp(")"))
          do args.push(arg());
          while (isOp(",") && ++i);
        need(")");
        return { k: "call", name: t.v, args };
      }
      if (t.t == "op" && t.v == "(") {
        const e = expr();
        need(")");
        return e;
      }
      throw new Error("syntax");
    };
    const postfix = () => {
      let a = primary();
      while (isOp("%")) {
        i++;
        a = { k: "pct", a };
      }
      return a;
    };
    const unary = () => (isOp("-") ? (i++, { k: "neg", a: unary() }) : isOp("+") ? (i++, unary()) : postfix());
    const expr = bin(bin(bin(bin(bin(unary, ["^"]), ["*", "/"]), ["+", "-"]), ["&"]), ["=", "<>", "<", ">", "<=", ">="]);
    ast = expr();
    if (i < toks.length) ast = null;
  } catch {
    ast = null;
  }
  if (PARSED.size > 20000) PARSED.clear();
  PARSED.set(src, ast);
  return ast;
}

const isRange = Array.isArray;
const one = (v) => (isRange(v) ? (v[0]?.[0] ?? null) : v);
const truthy = (v) => v != null && v !== "" && v !== false && v !== 0;

/** A value from a custom function, as a cell holds it. */
function cellValue(x) {
  if (x == null) return null;
  if (typeof x == "number") return Number.isFinite(x) ? x : E("#NUM!", "The result is not a number.");
  if (typeof x == "string" || typeof x == "boolean" || isErr(x)) return x;
  if (typeof x == "bigint") return Number(x);
  if (x instanceof Date) return Number.isNaN(x.getTime()) ? E("#VALUE!", "The date is not valid.") : x.toISOString().slice(0, 10);
  try {
    return JSON.stringify(x) ?? String(x);
  } catch {
    return String(x);
  }
}
/** What a custom function answered: a value, or a table (a list of rows; a plain list is one column; a list of objects has a header row). */
function fromJs(out) {
  if (!Array.isArray(out)) return cellValue(out);
  if (!out.length) return null;
  if (out.every(Array.isArray)) return out.map((row) => row.map(cellValue));
  if (out.every((o) => o && typeof o == "object" && !(o instanceof Date))) {
    const keys = [...new Set(out.flatMap((o) => Object.keys(o)))];
    return [keys, ...out.map((o) => keys.map((k) => cellValue(o[k])))];
  }
  return out.map((v) => [cellValue(v)]);
}

/**
 * One calculation of the book. `fns`: the document's own functions, by name in capitals. `cache` (a Map the caller
 * keeps between calculations: { names, answers }) holds the answers of the functions that answered a Promise.
 */
export function calcOf(book, fns = {}, cache = { names: new Set(), answers: new Map() }, onAsync = () => {}) {
  const sheets = book.sheets;
  const index = new Map(sheets.map((s, i) => [s.name.toLowerCase(), i]));
  const done = sheets.map(() => new Map());
  const spill = sheets.map(() => new Map()); // a spilled cell's key -> { v, from: its formula's key }
  const spilled = sheets.map(() => new Map()); // a formula's key -> the keys it fills
  const reads = sheets.map(() => new Map()); // the empty cells that a formula read, and what each read gave
  const extent = sheets.map((s) => ({ nr: s.nr, nc: s.nc }));
  const open = sheets.map(() => false); // whether a formula read whole columns or rows of the sheet: up to its extent then
  const busy = new Set();
  const used = new Set();
  let stale = false;

  const sheetOf = (name, si) => (name == null ? si : (index.get(name.toLowerCase()) ?? -1));
  const rawAt = (si, r, c) => sheets[si].cells.get(K(r, c))?.t ?? "";

  function value(si, r, c) {
    const k = K(r, c),
      memo = done[si];
    if (memo.has(k)) return memo.get(k);
    const s = rawAt(si, r, c);
    if (!s) {
      const v = spill[si].get(k)?.v ?? null;
      reads[si].set(k, v);
      return v;
    }
    let v;
    if (!isFormula(s)) v = literal(s).v;
    else {
      const id = si * 2 ** 32 + k;
      if (busy.has(id)) return E("#CYCLE!", "The formula reads its own cell.");
      busy.add(id);
      for (const old of spilled[si].get(k) ?? []) spill[si].delete(old);
      spilled[si].delete(k);
      const ast = parse(s.slice(1));
      try {
        v = ast ? ev(ast, si) : E("#ERROR!", "The formula does not read as one. Check its brackets and commas.");
      } catch (e) {
        v = E("#ERROR!", String(e?.message ?? e));
      }
      busy.delete(id);
      if (isRange(v)) v = spread(si, r, c, v);
      if (typeof v == "number" && !Number.isFinite(v)) v = E("#NUM!", "The result is not a number.");
      if (v === undefined) v = null;
    }
    memo.set(k, v);
    return v;
  }

  /** A formula's table, put in the cells to its right and below; answers its own cell's value. */
  function spread(si, r, c, m) {
    const rows = m.length,
      cols = Math.max(0, ...m.map((row) => row.length));
    if (!rows || !cols) return null;
    if (rows == 1 && cols == 1) return m[0][0] ?? null;
    if (r + rows > MAX_ROWS || c + cols > MAX_COLS) return E("#SPILL!", "The result is larger than the sheet.");
    const from = K(r, c),
      keys = [];
    for (let i = 0; i < rows; i++)
      for (let j = 0; j < cols; j++) {
        if (!i && !j) continue;
        const k = K(r + i, c + j);
        const other = spill[si].get(k);
        if (rawAt(si, r + i, c + j) || (other && other.from != from))
          return E("#SPILL!", `The result needs ${rows} rows and ${cols} columns, and ${a1(r + i, c + j)} is in the way.`);
        keys.push(k);
      }
    let n = 0;
    for (let i = 0; i < rows; i++)
      for (let j = 0; j < cols; j++) {
        if (!i && !j) continue;
        const k = keys[n++],
          v = m[i][j] ?? null;
        spill[si].set(k, { v, from, i, j, cols });
        // (A formula that read this cell before has an old answer only if it read another value.)
        if (reads[si].has(k) && reads[si].get(k) !== v && !(isErr(v) && isErr(reads[si].get(k)))) stale = true;
      }
    spilled[si].set(from, keys);
    // (A formula that read whole columns or rows before the sheet grew has an old answer.)
    if (open[si] && (r + rows > extent[si].nr || c + cols > extent[si].nc)) stale = true;
    extent[si].nr = Math.max(extent[si].nr, r + rows);
    extent[si].nc = Math.max(extent[si].nc, c + cols);
    return m[0][0] ?? null;
  }

  function rangeOf(n, si) {
    const sj = sheetOf(n.sheet, si);
    if (sj < 0) return E("#REF!", `There is no sheet "${n.sheet}".`);
    if (n.open) open[sj] = true;
    const r2 = n.open ? Math.min(n.r2, extent[sj].nr - 1) : n.r2,
      c2 = n.open ? Math.min(n.c2, extent[sj].nc - 1) : n.c2;
    if ((r2 - n.r1 + 1) * (c2 - n.c1 + 1) > 2e6) return E("#NUM!", "The range is too large.");
    const out = [];
    for (let r = n.r1; r <= r2; r++) {
      const row = [];
      for (let c = n.c1; c <= c2; c++) row.push(value(sj, r, c));
      out.push(row);
    }
    return out;
  }

  /** The order of two values, as Excel has it: an empty cell is 0, "" or FALSE as the other side is; else numbers, then texts, then TRUE and FALSE. */
  const compare = (a, b) => {
    const blank = (other) => (typeof other == "string" ? "" : typeof other == "boolean" ? false : 0);
    if (a == null) a = blank(b);
    if (b == null) b = blank(a);
    const rank = (v) => (typeof v == "number" ? 0 : typeof v == "string" ? 1 : 2);
    if (rank(a) != rank(b)) return rank(a) - rank(b);
    if (typeof a != "string") return a - b;
    const x = a.toLowerCase(),
      y = b.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  };

  /** One step of arithmetic, of a comparison or of "&" on two values. */
  function binary(op, a, b) {
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    if (op == "&") return text(a) + text(b);
    if (op == "=" || op == "<>" || op == "<" || op == ">" || op == "<=" || op == ">=") {
      const d = compare(a, b);
      return op == "=" ? d == 0 : op == "<>" ? d != 0 : op == "<" ? d < 0 : op == ">" ? d > 0 : op == "<=" ? d <= 0 : d >= 0;
    }
    const x = num(a),
      y = num(b);
    if (isErr(x)) return x;
    if (isErr(y)) return y;
    if (op == "/") return y == 0 ? E("#DIV/0!", "Division by zero.") : x / y;
    return op == "+" ? x + y : op == "-" ? x - y : op == "*" ? x * y : x ** y;
  }
  /**
   * An operator on ranges works cell by cell, as in Excel: B2:B9*C2:C9 is a range of products. One value, one row or
   * one column goes with every cell of the other side; a cell that one side lacks is #N/A.
   */
  function each(a, b, f) {
    if (!isRange(a) && !isRange(b)) return f(a, b);
    const rows = Math.max(isRange(a) ? a.length : 1, isRange(b) ? b.length : 1),
      width = (v) => (isRange(v) ? Math.max(0, ...v.map((row) => row.length)) : 1),
      cols = Math.max(width(a), width(b));
    const at = (v, i, j) => {
      if (!isRange(v)) return v;
      const row = v[v.length == 1 ? 0 : i];
      return !row || (row.length != 1 && j >= row.length)
        ? E("#N/A", "The ranges are not the same size.")
        : (row[row.length == 1 ? 0 : j] ?? null);
    };
    return Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, j) => f(at(a, i, j), at(b, i, j))));
  }

  function ev(n, si) {
    if (n.k == "lit") return n.v;
    if (n.k == "ref") {
      const sj = sheetOf(n.sheet, si);
      return sj < 0 ? E("#REF!", `There is no sheet "${n.sheet}".`) : value(sj, n.r, n.c);
    }
    if (n.k == "range") return rangeOf(n, si);
    if (n.k == "name") return E("#NAME?", `"${n.name}" is not a cell, and a function needs brackets: ${n.name}().`);
    if (n.k == "neg" || n.k == "pct")
      return each(ev(n.a, si), null, (v) => {
        const a = num(v);
        return isErr(a) ? a : n.k == "neg" ? -a : a / 100;
      });
    if (n.k == "bin") return each(ev(n.a, si), ev(n.b, si), (a, b) => binary(n.op, a, b));
    // A call. IF, IFS and IFERROR work out only the branch they take.
    const fn = fns[n.name];
    if (!fn && n.name == "IF") {
      const t = one(ev(n.args[0] ?? { k: "lit", v: false }, si));
      if (isErr(t)) return t;
      const pick = n.args[truthy(t) ? 1 : 2];
      return pick ? ev(pick, si) : truthy(t);
    }
    if (!fn && n.name == "IFS") {
      for (let i = 0; i + 1 < n.args.length; i += 2) {
        const t = one(ev(n.args[i], si));
        if (isErr(t)) return t;
        if (truthy(t)) return ev(n.args[i + 1], si);
      }
      return E("#N/A", "No test of IFS is true.");
    }
    if (!fn && n.name == "IFERROR") {
      const v = n.args[0] ? ev(n.args[0], si) : null;
      const bad = isRange(v) ? v.flat().find(isErr) : isErr(v) ? v : null;
      return !bad ? v : bad.pending ? bad : n.args[1] ? ev(n.args[1], si) : "";
    }
    const args = n.args.map((a) => ev(a, si));
    if (fn) return custom(n.name, fn, args);
    if (!FN[n.name]) return E("#NAME?", `There is no function ${n.name}. A function in functions.js can add it.`);
    const waiting = args.flatMap((a) => (isRange(a) ? a.flat() : [a])).find((v) => v?.pending);
    return waiting ?? FN[n.name](...args);
  }

  /** A function of the document's functions.js: ranges go in as lists (one row or one column: a plain list). */
  function custom(name, fn, args) {
    const bad = args.flatMap((a) => (isRange(a) ? a.flat() : [a])).find(isErr);
    if (bad) return bad;
    const js = args.map((a) =>
      !isRange(a) ? a : a.length == 1 ? [...a[0]] : a.every((row) => row.length == 1) ? a.map((row) => row[0]) : a.map((row) => [...row])
    );
    const key = cache.names.has(name) ? name + "\n" + JSON.stringify(js) : null;
    const hit = key && cache.answers.get(key);
    if (hit) {
      used.add(key);
      return hit.done ? hit.value : PENDING;
    }
    let out;
    try {
      out = fn(...js);
    } catch (e) {
      return E("#ERROR!", `${name}: ${e?.message ?? e}`);
    }
    if (!out || typeof out.then != "function") return fromJs(out);
    cache.names.add(name);
    const k = name + "\n" + JSON.stringify(js),
      entry = { done: false, value: null };
    cache.answers.set(k, entry);
    used.add(k);
    Promise.resolve(out)
      .then(fromJs, (e) => E("#ERROR!", `${name}: ${e?.message ?? e}`))
      .then((v) => {
        entry.done = true;
        entry.value = v;
        if (cache.answers.get(k) == entry) onAsync();
      });
    return PENDING;
  }

  // ---------------------------------------------------------------- how a result looks

  /** The look of a cell with a plain number: it tells a formula that the number is no money and no percentage. */
  const PLAIN = { k: "plain" };
  const merge = (a, b) =>
    !a || a.k == "plain" ? (b ?? a) : !b || b.k == "plain" ? a : a.k == b.k ? { ...a, dec: Math.max(a.dec ?? 0, b.dec ?? 0) } : a;
  /** The look that a cell names itself (its data-format), or else its column (the table's data-formats); null: none. */
  const own = (si, r, c) => lookFrom(sheets[si].cells.get(K(r, c))?.f || sheets[si].formats?.get(c));
  /**
   * The look of a cell: its own format, else what was typed, or for a formula the look of what it reads. Null: it has
   * no number to give a look (a text, or a formula of constants).
   */
  function lookOf(si, r, c, depth = 0) {
    const mine = own(si, r, c);
    if (mine) return mine;
    const s = rawAt(si, r, c);
    if (!s) return null;
    if (!isFormula(s)) {
      const lit = literal(s);
      return lit.f ?? (typeof lit.v == "number" ? PLAIN : null);
    }
    const ast = depth > 6 ? null : parse(s.slice(1));
    // (A formula that is only a percentage, =50%, shows as one.)
    return !ast ? null : ast.k == "pct" ? { k: "pct", dec: 0 } : lookNode(ast, si, depth + 1);
  }
  function lookNode(n, si, depth) {
    if (n.k == "ref") {
      const sj = sheetOf(n.sheet, si);
      return sj < 0 ? null : lookOf(sj, n.r, n.c, depth);
    }
    if (n.k == "range") {
      const sj = sheetOf(n.sheet, si);
      if (sj < 0) return null;
      const r2 = Math.min(n.r2, extent[sj].nr - 1, n.r1 + 200),
        c2 = Math.min(n.c2, extent[sj].nc - 1, n.c1 + 50);
      // The look of the range's first number: a text, an empty cell or a formula of a text has none to give.
      for (let r = n.r1; r <= r2; r++)
        for (let c = n.c1; c <= c2; c++) {
          const s = rawAt(sj, r, c);
          const look = s && (isFormula(s) || typeof literal(s).v == "number") ? lookOf(sj, r, c, depth) : null;
          if (look) return look;
        }
      return null;
    }
    if (n.k == "neg") return lookNode(n.a, si, depth);
    if (n.k == "bin") {
      const a = lookNode(n.a, si, depth),
        b = lookNode(n.b, si, depth);
      if (n.op == "+" || n.op == "-") return a?.k == "date" && b?.k == "date" ? null : merge(a, b);
      if (n.op == "*") {
        if (a?.k == "date" || b?.k == "date") return null;
        // A percentage of an amount is an amount, and of a cell's plain number a plain number; a percentage times a
        // constant stays a percentage (=B2*2).
        const [pct, other] = a?.k == "pct" ? [a, b] : b?.k == "pct" ? [b, a] : [null, null];
        return !pct ? merge(a, b) : !other ? pct : other.k == "pct" ? merge(pct, other) : other;
      }
      if (n.op == "/") return a && b?.k != a.k && a.k != "date" ? a : null;
      return null;
    }
    if (n.k != "call") return null;
    if (!fns[n.name] && n.name == "VLOOKUP" && n.args[1]?.k == "range" && typeof n.args[2]?.v == "number") {
      const t = n.args[1],
        c = t.c1 + n.args[2].v - 1;
      return lookNode({ ...t, c1: c, c2: c }, si, depth);
    }
    // (A table with an argument's columns: its own cell shows the first of them.)
    const table = fns[n.name] ? null : n.args[COLUMNS_OF[n.name]];
    if (table?.k == "range") return lookNode({ ...table, c2: table.c1 }, si, depth);
    const from = fns[n.name] ? "*" : LOOK[n.name];
    if (!from) return null;
    if (!Array.isArray(from) && from != "*") return from;
    // All the arguments together, as a sum of them has it (SUM(B2, C2): money if one is money).
    if (from == "*") return n.args.reduce((out, arg) => merge(out, lookNode(arg, si, depth)), null);
    // Or the first that has a look, in the order that the function names them: SUMIF's sums before its conditions.
    for (const i of from) {
      const out = n.args[i] && lookNode(n.args[i], si, depth);
      if (out) return out;
    }
    return null;
  }

  /** Works out every formula, so that each spill is known; again while a formula read a cell before a spill filled it. */
  function runAll() {
    for (let pass = 0; pass < 4; pass++) {
      stale = false;
      sheets.forEach((s, si) => {
        for (const [k, cell] of s.cells) if (isFormula(cell.t)) value(si, rowOf(k), colOf(k));
      });
      if (!stale) break;
      for (const m of done) m.clear();
      for (const m of reads) m.clear();
      open.fill(false);
    }
    for (const [k, entry] of cache.answers) if (entry.done && !used.has(k)) cache.answers.delete(k);
  }
  runAll();

  /** The look that a cell's number shows with. */
  function shownLook(si, r, c) {
    if (rawAt(si, r, c) || own(si, r, c)) return lookOf(si, r, c);
    // A spilled cell of a range (=Prices!A1:B9) has the look of the cell it shows.
    const from = spill[si].get(K(r, c));
    const ast = from && parse(rawAt(si, rowOf(from.from), colOf(from.from)).slice(1));
    const sj = ast?.k == "range" ? sheetOf(ast.sheet, si) : -1;
    if (sj >= 0) return lookOf(sj, ast.r1 + from.i, ast.c1 + from.j);
    // A spilled cell of a sorted or filtered table has the look of its column there (not where the table lost
    // columns: FILTER by columns).
    const table = ast?.k == "call" && !fns[ast.name] ? ast.args[COLUMNS_OF[ast.name]] : null;
    if (table?.k != "range" || (!table.open && table.c2 - table.c1 + 1 != from.cols)) return null;
    return lookNode({ ...table, c1: table.c1 + from.j, c2: table.c1 + from.j }, si, 1);
  }

  return {
    value,
    /** A cell as it shows: a typed value as it was typed, but a number in a cell with a format of its own in that format. */
    show(si, r, c) {
      const s = rawAt(si, r, c),
        v = value(si, r, c);
      if (v == null) return "";
      if (isErr(v)) return v.err;
      if (s && !isFormula(s) && !(typeof v == "number" && own(si, r, c)))
        return typeof v == "boolean" ? text(v) : s[0] == "'" ? s.slice(1) : s.trim();
      return format(v, shownLook(si, r, c));
    },
    /**
     * A cell's number in fewer characters, each text shorter than the one before, for a column too narrow for it. None
     * for a cell with a format of its own: it shows all of that or ###.
     */
    shorter(si, r, c) {
      const mine = own(si, r, c);
      return mine && mine.k != "plain" ? [] : shorter(value(si, r, c), shownLook(si, r, c));
    },
    /** A cell's look: { k: "cur" | "pct" | "num" | "date" | "time" | "plain", dec, sep, sym }, or null. */
    look: (si, r, c) => shownLook(si, r, c),
    /** What a cell's value is, for its place in the cell: "num", "bool", "err", "wait" or "" (a text, or empty). */
    kind(si, r, c) {
      const v = value(si, r, c);
      return isErr(v) ? (v.pending ? "wait" : "err") : typeof v == "number" ? "num" : typeof v == "boolean" ? "bool" : "";
    },
    /** Why a cell shows an error, in words; "" if it shows none. */
    why(si, r, c) {
      const v = value(si, r, c);
      return isErr(v) ? (v.why ?? "") : "";
    },
    /** The address that a cell opens: one typed there alone (https://…, mailto:…), or HYPERLINK's; "" if it has none. */
    link(si, r, c) {
      const s = rawAt(si, r, c),
        ast = isFormula(s) ? parse(s.slice(1)) : null;
      if (isFormula(s) && !(ast?.k == "call" && ast.name == "HYPERLINK" && !fns.HYPERLINK && ast.args[0])) return "";
      const url = ast ? text(one(ev(ast.args[0], si))) : s.trim();
      return /^(https?:\/\/|mailto:)\S+$/i.test(url) ? url : "";
    },
    /** Whether a cell with nothing typed in it shows a spilled value. */
    spilled: (si, r, c) => spill[si].has(K(r, c)),
    /** How far a sheet's values go: its typed cells and its spills. */
    extent: (si) => extent[si],
  };
}
