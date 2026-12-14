// sheet/undo.js: how the grid takes back an edit of rows, columns or sheets, and makes it again (sheet.js). No page, no
// DOM: a book is the grid's own ({ sheets: [{ name, cells: Map(K(r, c) -> { t, s, h, f }), widths: Map, formats: Map, freeze: [rows, columns] }] }), and the
// answer is a list of the page's edits (its api.js).
//
// A step that put lines in (rows, columns or a sheet) is taken back by taking them away; a step that took lines away,
// by putting them back with their cells, their widths and the formulas that the step changed. The other people's work
// stays: lines go only if they hold what this person's step left there (nothing, for new lines), and a formula goes
// back only where it still reads as the step left it. Else the step says which cells are in the way, and stays.
//
// Trap: `follow` moves a formula's references as the page's api.js does (moved, shiftRefs). The two must agree: the
// grid knows what the page will write only from here.

import { K, MAX_COLS, MAX_ROWS, a1, areaText, colIndex, colName, colOf, isFormula, mapRefs, rowOf, sheetRef, shifted } from "./core.js";

const same = (a, b) => a.toLowerCase() == b.toLowerCase();
const find = (book, name) => book.sheets.find((s) => same(s.name, name));

/** A cell as an edit takes it: its text, or { value, style, format }. (A <th> is bold: what is written back is a <td>, so its style says it.) */
export function cellInput(cell) {
  const look = cell.h && !/font-weight/i.test(cell.s) ? (cell.s ? cell.s.replace(/;\s*$/, "") + "; " : "") + "font-weight: bold" : cell.s;
  return look || cell.f ? { value: cell.t, ...(look ? { style: look } : {}), ...(cell.f ? { format: cell.f } : {}) } : cell.t;
}

/** A reference after lines came or went: its new parts, undefined (as it is) or null (all that it named is gone). */
function moved(p, k, at, n) {
  const max = k == "r" ? MAX_ROWS : MAX_COLS;
  const a = p.a[k],
    b = p.b ? p.b[k] : null;
  if (a == null) return undefined;
  const put = (x, y) =>
    x >= max || (y != null && y >= max) ? null : { sheet: p.sheet, a: { ...p.a, [k]: x }, b: p.b ? { ...p.b, [k]: y } : null };
  if (n > 0) return put(a >= at ? a + n : a, b == null ? null : b >= at ? b + n : b);
  const end = at - n;
  // (A range with no end, B2:B, whose first rows went starts at the first row that stays.)
  if (b == null) return a < at ? undefined : a >= end ? put(a + n, null) : p.b ? put(at, null) : null;
  const lo = Math.min(a, b),
    hi = Math.max(a, b);
  const lo2 = lo < at ? lo : lo >= end ? lo + n : at,
    hi2 = hi < at ? hi : hi >= end ? hi + n : at - 1;
  return hi2 < lo2 ? null : put(lo2, hi2);
}

/**
 * A formula after a step: n lines (k: "r" rows, "c" columns) of the sheet `name` came before line `at` (n > 0), or -n
 * went from line `at` on (n < 0); or that sheet went (k: "s"). `home`: the formula's own sheet.
 */
export function follow(text, home, { sheet: name, k, at, n }) {
  if (!isFormula(text)) return text;
  return mapRefs(text, (p) => {
    if (k == "s") return n < 0 && p.sheet != null && same(p.sheet, name) ? "#REF!" : undefined;
    if (!same(p.sheet ?? home, name)) return undefined;
    const out = moved(p, k, at, n);
    return out === undefined ? undefined : out === null ? "#REF!" : areaText(out);
  });
}

/** An edit of rows, columns or sheets as a step: { sheet, k, at, n } (n < 0: lines go). Null: another edit. */
function stepOf(book, edit, input) {
  const m = /^(insert|delete)_(rows|columns)$/.exec(edit);
  if (edit == "add_sheet") return { sheet: input.name, k: "s", at: 0, n: 1 };
  if (edit == "delete_sheet") return { sheet: input.sheet, k: "s", at: 0, n: -1 };
  if (!m) return null;
  const gone = m[1] == "delete",
    n = input.count ?? 1;
  const at = m[2] == "rows" ? (gone ? input.row : input.before) - 1 : colIndex(gone ? input.column : input.before);
  return { sheet: input.sheet ?? book.sheets[0]?.name, k: m[2] == "rows" ? "r" : "c", at, n: gone ? -n : n };
}
/** Whether a cell is in the lines of a step (st.n lines from st.at on; a sheet's step: every cell). */
const inLines = (st, r, c) => st.k == "s" || ((st.k == "r" ? r : c) >= st.at && (st.k == "r" ? r : c) < st.at + Math.abs(st.n));
/** Where a cell of the step's sheet is after the step. */
const placed = (st, r, c) => (st.k == "r" ? [r >= st.at ? r + st.n : r, c] : st.k == "c" ? [r, c >= st.at ? c + st.n : c] : [r, c]);
const where = (st, s, r, c) => (same(s.name, st.sheet) ? "" : sheetRef(s.name)) + a1(r, c);

/** What the lines of a step hold now: each cell with a text or a look, by its address, as an edit takes it. */
function held(book, st) {
  const out = {};
  for (const [k, cell] of find(book, st.sheet)?.cells ?? [])
    if (inLines(st, rowOf(k), colOf(k))) out[a1(rowOf(k), colOf(k))] = cellInput(cell);
  return out;
}
/** The formulas outside a step's lines that the step changes, or that its undo would: [{ sheet, r, c, was, now, r2, c2 }] ((r2, c2): the cell's place after it). */
function changedBy(book, st) {
  const out = [];
  for (const s of book.sheets) {
    const own = same(s.name, st.sheet);
    if (own && st.k == "s") continue;
    for (const [k, cell] of s.cells) {
      const r = rowOf(k),
        c = colOf(k);
      if (!isFormula(cell.t) || (own && st.n < 0 && inLines(st, r, c))) continue;
      const now = follow(cell.t, s.name, st);
      // (A range with no end that began in the lines that go, =SUM(A1:B) under row 1, reads the same after, from the
      // first line that stays: it is kept too, as the lines' coming back moves it.)
      if (now == cell.t && (st.n > 0 || follow(now, s.name, { ...st, n: -st.n }) == now)) continue;
      const [r2, c2] = own ? placed(st, r, c) : [r, c];
      out.push({ sheet: s.name, r, c, was: cell.t, now, r2, c2 });
    }
  }
  return out;
}

/**
 * An edit of rows, columns or sheets as a step for undo, read from the book before the edit: what it is, and for one
 * that takes lines away, all that goes with them; for one that puts lines in, the formulas that do not come back by
 * the lines' going alone (=A100000 is pushed off the sheet). Null: the edit is of another kind.
 */
export function record(book, edit, input) {
  const st = stepOf(book, edit, input);
  if (!st) return null;
  const s = find(book, st.sheet),
    rec = { ...st, edit, input };
  if (!s) return rec;
  if (st.n > 0) return { ...rec, changed: changedBy(book, st).filter((ch) => follow(ch.now, ch.sheet, { ...st, n: -st.n }) != ch.was) };
  const widths = {};
  const formats = {};
  for (const [c, px] of s.widths) if (st.k == "s" || (st.k == "c" && inLines(st, 0, c))) widths[colName(c)] = px;
  for (const [c, f] of s.formats) if (st.k == "s" || (st.k == "c" && inLines(st, 0, c))) formats[`${colName(c)}:${colName(c)}`] = f;
  const next = st.k == "s" ? (book.sheets[book.sheets.indexOf(s) + 1]?.name ?? null) : null;
  // (The lines that stay in place, where the step takes some of them away.)
  const [fr, fc] = s.freeze,
    freeze = (st.k == "s" ? fr + fc > 0 : st.at < (st.k == "r" ? fr : fc)) ? { rows: fr, columns: fc } : null;
  return { ...rec, cells: held(book, st), widths, formats, freeze, changed: changedBy(book, st), next };
}

const count = (n, one) => (n == 1 ? `1 ${one}` : `${n} ${one}s`);
/** A step's lines in words: "Row 3", "Rows 3 to 5", "Column C", 'The sheet "Prices"'. */
function lines({ sheet, k, at, n }) {
  const m = Math.abs(n),
    name = (i) => (k == "r" ? i + 1 : colName(i));
  if (k == "s") return `The sheet "${sheet}"`;
  return `${k == "r" ? "Row" : "Column"}${m > 1 ? "s" : ""} ${name(at)}${m > 1 ? " to " + name(at + m - 1) : ""}`;
}
const some = (list) => list.slice(0, 3).join(", ") + (list.length > 3 ? ", …" : "");

/**
 * Why a step's lines can not go now: the cells in them that are not as `want` has them, or the formulas that name them
 * (but those of `broke`: the step broke them before, and they read as they did then). "" if they can.
 */
function inTheWay(book, rec, want, way, broke = []) {
  const has = held(book, rec),
    text = (v) => JSON.stringify(v ?? "");
  const cells = [...new Set([...Object.keys(has), ...Object.keys(want)])].filter((at) => text(has[at]) != text(want[at]));
  if (cells.length)
    return `${lines(rec)} ${Math.abs(rec.n) > 1 && rec.k != "s" ? "have" : "has"} newer content (${some(cells)}): this step is not ${way} while it is there.`;
  const lost = (t) => t.split("#REF!").length;
  const st = { ...rec, n: -Math.abs(rec.n) };
  const point = [];
  for (const s of book.sheets)
    for (const [k, cell] of s.cells) {
      const r = rowOf(k),
        c = colOf(k);
      if (!isFormula(cell.t) || (same(s.name, rec.sheet) && inLines(rec, r, c)) || lost(follow(cell.t, s.name, st)) <= lost(cell.t))
        continue;
      if (!broke.some((ch) => same(ch.sheet, s.name) && ch.r == r && ch.c == c && ch.was == cell.t)) point.push(where(rec, s, r, c));
    }
  return point.length
    ? `${count(point.length, "formula")} (${some(point)}) read${point.length == 1 ? "s" : ""} from ${lines(rec)
        .replace(/^T/, "t")
        .replace(/^[RC]/, (x) => x.toLowerCase())}: this step is not ${way} while ${point.length == 1 ? "it does" : "they do"}.`
    : "";
}
const gone = (rec) => `The sheet "${rec.sheet}" is gone: this step can not be taken back.`;
const taken = (rec) => `There is a sheet "${rec.sheet}" again: this step waits until it has another name.`;

/** The edit that takes a step's lines away. */
const away = (rec) =>
  rec.k == "r"
    ? ["delete_rows", { sheet: rec.sheet, row: rec.at + 1, count: Math.abs(rec.n) }]
    : rec.k == "c"
      ? ["delete_columns", { sheet: rec.sheet, column: colName(rec.at), count: Math.abs(rec.n) }]
      : ["delete_sheet", { sheet: rec.sheet }];

/**
 * Takes a step back: { edits: the page's edits, in order; stay: how many formulas have a newer text and stay as they
 * are }, or { stop: why not now } (the step stays the next one to undo).
 */
export function back(book, rec) {
  const s = find(book, rec.sheet);
  // New lines go, if they are as empty as the step left them and no formula reads from them.
  if (rec.n > 0) {
    if (!s) return { stop: gone(rec), dead: true };
    const why = inTheWay(book, rec, {}, "undone");
    if (why) return { stop: why };
    const cells = {};
    let stay = 0;
    for (const ch of rec.changed ?? []) {
      const home = find(book, ch.sheet);
      if (home?.cells.get(K(ch.r2, ch.c2))?.t == ch.now) cells[where(rec, home, ch.r, ch.c)] = ch.was;
      else stay++;
    }
    return { edits: [away(rec), ...(Object.keys(cells).length ? [["set_cells", { sheet: rec.sheet, cells }]] : [])], stay };
  }
  // Lines that went come back: empty first, then their columns' formats, their cells and the formulas as they were, then their widths.
  if (rec.k == "s" ? s : !s) return s ? { stop: taken(rec) } : { stop: gone(rec), dead: true };
  const n = -rec.n,
    cells = { ...rec.cells };
  let stay = 0;
  for (const ch of rec.changed) {
    const home = find(book, ch.sheet);
    if (home?.cells.get(K(ch.r2, ch.c2))?.t != ch.now) stay++;
    // (Most formulas are right again by the lines' coming alone: =SUM(B2:B7) is =SUM(B2:B9) again.)
    else if (follow(ch.now, home.name, { ...rec, n }) != ch.was) cells[where(rec, home, ch.r, ch.c)] = ch.was;
  }
  const edits = [
    rec.k == "r"
      ? ["insert_rows", { sheet: rec.sheet, before: rec.at + 1, count: n }]
      : rec.k == "c"
        ? ["insert_columns", { sheet: rec.sheet, before: colName(rec.at), count: n }]
        : ["add_sheet", { name: rec.sheet, ...(rec.next && find(book, rec.next) ? { before: rec.next } : {}) }],
  ];
  // (The columns' formats before the cells: a column's format takes each cell's own away.)
  if (Object.keys(rec.formats).length) edits.push(["set_format", { sheet: rec.sheet, formats: rec.formats }]);
  if (Object.keys(cells).length) edits.push(["set_cells", { sheet: rec.sheet, cells }]);
  if (Object.keys(rec.widths).length) edits.push(["set_column_width", { sheet: rec.sheet, widths: rec.widths }]);
  if (rec.freeze) edits.push(["set_freeze", { sheet: rec.sheet, ...rec.freeze }]);
  return { edits, stay };
}

/**
 * Makes a step again after it was taken back: { edits, rec: the step as it is now } or { stop }. Lines go again only
 * if they hold what the undo put back.
 */
export function again(book, rec) {
  const s = find(book, rec.sheet);
  if (rec.n > 0)
    return rec.k == "s" && s
      ? { stop: taken(rec) }
      : rec.k != "s" && !s
        ? { stop: gone(rec), dead: true }
        : { edits: [[rec.edit, rec.input]], rec };
  if (!s) return { stop: gone(rec), dead: true };
  const why = inTheWay(book, rec, rec.cells, "made again", rec.changed);
  return why ? { stop: why } : { edits: [[rec.edit, rec.input]], rec: record(book, rec.edit, rec.input) };
}

/**
 * A sort of a sheet's rows as a step for undo. `order` has the numbers (from 1) of the rows from row `at` on, as they
 * come then. Answers { forward, inverse: the page's edits that make it and take it back (the rows in their old order);
 * holds(book, way): whether the rows are still as the step left them ("inverse") or found them ("forward") }: a step
 * that does not hold would move other rows than its own. Rows are told by their cells' texts; a formula counts as one,
 * whatever it reads. Or { stop }: a formula would read over the sheet's top in its new row, and be lost.
 */
export function sortStep(book, sheet, at, order) {
  const n = order.length;
  /** The rows from `at` on, each as one text. */
  const rows = (b) => {
    const s = find(b, sheet),
      out = Array.from({ length: n }, () => []);
    if (!s) return null;
    for (const [k, cell] of s.cells) {
      const r = rowOf(k) - at;
      if (r >= 0 && r < n && cell.t) out[r].push([colOf(k), isFormula(cell.t) ? "=" : cell.t]);
    }
    return out.map((row) => JSON.stringify(row.sort((x, y) => x[0] - y[0])));
  };
  const lost = (t) => t.split("#REF!").length;
  for (const [k, cell] of find(book, sheet).cells) {
    const to = order.indexOf(rowOf(k) + 1);
    if (to >= 0 && lost(shifted(cell.t, at + to - rowOf(k), 0)) > lost(cell.t))
      return { stop: `${a1(rowOf(k), colOf(k))} would read over the sheet's top in row ${at + to + 1}: the rows stay as they are.` };
  }
  const was = rows(book),
    now = order.map((from) => was[from - 1 - at]),
    back = [];
  order.forEach((from, i) => (back[from - 1 - at] = at + i + 1));
  return {
    forward: ["sort_rows", { sheet, row: at + 1, order }],
    inverse: ["sort_rows", { sheet, row: at + 1, order: back }],
    holds: (b, way) => JSON.stringify(rows(b)) == JSON.stringify(way == "inverse" ? now : was),
  };
}
