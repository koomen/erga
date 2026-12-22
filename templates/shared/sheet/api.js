// A spreadsheet's edits. Each spreadsheet's own api.js imports them from here (<meta name="erga-api" content="api.js">,
// templates/spreadsheet/api.js), so every spreadsheet has the newest. The grid calls them for each change a person
// makes (window.ergaEditor.call), and agents call the same ones (call_edit). On a plain server the grid runs the
// page's module itself, on the page's tables. How a sheet is kept in the page, and how a changed one is written:
// sheet/book.js.
//
// Trap: apply is pure. It gets the page's HTML as text and answers operations on elements, each named by a CSS
// selector that matches one element of the source (Erga's page API). No DOM.

import { esc } from "../html.js";
import { MAX_COLS, MAX_ROWS, REF_SRC, areaText, colIndex, mapRefs as mapFormula, parseArea } from "./core.js";
import { FORMATS, emptyCell, isEmpty, opsFor, pad, readBook, shapeText, tableHtml, withFormat, withStyle } from "./book.js";

/** A column's letters ("C") as its number from 0, or null. */
const colOf = (v) => (typeof v == "string" && /^[A-Za-z]{1,2}$/.test(v.trim()) ? colIndex(v.trim()) : null);
/** A cell's address ("B2") as { r, c } from 0, or null. */
function cellOf(v) {
  const m = typeof v == "string" && /^\$?([A-Za-z]{1,2})\$?([1-9]\d{0,5})$/.exec(v.trim());
  return m && +m[2] <= MAX_ROWS ? { r: +m[2] - 1, c: colIndex(m[1]) } : null;
}

// ------------------------------------------------------------------ references in formulas

/** How many edits of rows or columns the spreadsheet had (while their marks are there): what a new text knows. */
let version = 0;
/** A cell's new text, after a new mark. */
function write(cell, text) {
  if (text == cell.text) return false;
  cell.text = text;
  cell.mark = ((cell.mark ?? 0) % 99) + 1;
  cell.ver = version;
  return true;
}

/**
 * Every formula of the book (or only those of the cells that `only` takes), with each reference rewritten:
 * `f(ref, sheet)` answers the new parts, null (#REF!), or nothing to keep it.
 */
function mapRefs(book, f, only) {
  for (const s of book)
    for (const row of s.rows)
      for (const cell of row.cells) {
        if (cell.text[0] != "=" || cell.text.length < 2 || (only && !only(cell))) continue;
        if (write(cell, mapText(cell.text, f, s))) row.touched = true;
      }
}
/** One formula's text with each reference rewritten, as mapRefs says. */
const mapText = (text, f, s) =>
  mapFormula(text, (p) => {
    const out = f(p, s);
    return out === undefined ? undefined : out === null ? "#REF!" : areaText(out);
  });

/**
 * A reference after rows or columns (k: "r" or "c") of its sheet came or went: n lines came before line `at` (n > 0),
 * or -n lines went from line `at` on (n < 0). Null: all that it named is gone. The grid's undo moves references by
 * this too (sheet/undo.js), so it knows what the page will write.
 */
export function moved(p, k, at, n) {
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
const same = (a, b) => a.toLowerCase() == b.toLowerCase();
/** Rewrites the references to one sheet's rows or columns (in every formula, or in those of the cells that `only` takes). */
function shiftRefs(book, sheet, k, at, n, only) {
  mapRefs(book, (p, own) => ((p.sheet == null ? own == sheet : same(p.sheet, sheet.nameWas)) ? moved(p, k, at, n) : undefined), only);
}
/** An edit of the rows or columns of a sheet: the formulas follow, and the sheet's table keeps it for a while (see the top). */
function reshape(book, sheet, k, at, n) {
  (sheet.shapes ??= []).push({ v: ++version, k, at, n });
  // (Lines that come or go among the frozen ones: as many more or fewer stay in place.)
  const i = k == "r" ? 0 : 1;
  if (at < sheet.freeze[i]) sheet.freeze[i] = n > 0 ? sheet.freeze[i] + n : Math.max(at, sheet.freeze[i] + n);
  shiftRefs(book, sheet, k, at, n);
}
/**
 * A formula whose mark is older than a sheet's last edit of rows or columns was typed at the moment of that edit, by
 * another person: its references move now, as that edit moved the others.
 */
function settle(book, torn = false) {
  const all = book.flatMap((s) => (s.shapes ?? []).map((x) => ({ s, ...x })));
  version = Math.max(0, ...all.map((x) => x.v));
  // (In their order; two of the same moment, in an order that every grid has. A torn cell waits for its cut: tidy,
  // which settles it, `torn`.)
  all.sort((a, b) => a.v - b.v || (shapeText(a) < shapeText(b) ? -1 : 1));
  for (const x of all) shiftRefs(book, x.s, x.k, x.at, x.n, (cell) => !cell.torn == !torn && cell.wasMark > 0 && cell.wasVer < x.v);
}

// ------------------------------------------------------------------ the edits

class Refused extends Error {}
const refuse = (why) => {
  throw new Refused(why);
};
const FORMAT_NOTE =
  'A format: "0.00", "#,##0", "$#,##0.00" ($ € £ ¥), "0.0%", "yyyy-mm-dd", "m/d/yyyy", "mmm d", "mmm d, yyyy", "h:mm", or "general" (none, also where the column has one). null takes it off.';
/** A format as an edit gives it: the pattern, or null (none). */
function formatOf(v) {
  if (v == null || v === "") return null;
  const p = typeof v == "string" ? v.trim().toLowerCase() : "";
  return FORMATS.test(p) ? p : refuse(`"${v}" is no format. ${FORMAT_NOTE}`);
}
const NAME = /^[\p{L}\p{N}_][\p{L}\p{N}_ .\-]{0,30}$/u;

const NO_NAME = "Two sheets have the same data-name, or one has none. Give each sheet table its own data-name.";
function pick(book, which) {
  if (!book.length) refuse('The page has no sheet. A sheet is a <table class="sheet" data-name="Sheet1"></table>.');
  const s =
    which == null || which === "" ? book[0] : typeof which == "number" ? book[which - 1] : book.find((x) => same(x.name, String(which)));
  if (!s) refuse(`There is no sheet "${which}". The sheets are: ${book.map((x) => x.name).join(", ")}.`);
  if (!s.sel) refuse(NO_NAME);
  return s;
}
const count = (v, max) =>
  v == null ? 1 : Number.isInteger(v) && v >= 1 && v <= max ? v : refuse(`count is a whole number from 1 to ${max}.`);

/** The cell at a place, made if it is not there (with the rows and cells before it). */
function cellAt(s, r, c) {
  while (s.rows.length <= r) s.rows.push({ attrs: "", cells: [], had: [] });
  const row = s.rows[r];
  while (row.cells.length <= c) row.cells.push(emptyCell());
  row.touched = true;
  return row.cells[c];
}

/** One cell's new content: a value as typed, or { value, style, format }. null leaves the cell as it is. */
function put(s, r, c, v) {
  if (v == null) return;
  if (r < 0 || c < 0 || r >= MAX_ROWS || c >= MAX_COLS) refuse(`A sheet has ${MAX_ROWS} rows and ${MAX_COLS} columns (A to ZZ).`);
  const whole = typeof v == "object";
  if (whole && Array.isArray(v)) refuse("A cell's value is a text, a number, true or false, or { value, style, format }.");
  const value = whole ? v.value : v,
    style = whole ? v.style : undefined,
    format = whole && v.format !== undefined ? formatOf(v.format) : undefined;
  if (value != null && typeof value == "object") refuse("A cell's value is a text, a number, true or false.");
  if (style != null && typeof style != "string") refuse("A cell's style is CSS as a text, or null.");
  const text =
    value == null
      ? undefined
      : value === true
        ? "TRUE"
        : value === false
          ? "FALSE"
          : String(value)
              .replace(/\s*[\r\n]+\s*/g, " ")
              .trim();
  if (!s.rows[r]?.cells[c] && !text && !style && !format) return;
  const cell = cellAt(s, r, c);
  if (text !== undefined) write(cell, text);
  if (format !== undefined) cell.attrs = withFormat(cell.attrs, format);
  if (style !== undefined) cell.attrs = withStyle(cell.attrs, (style ?? "").replace(/\s+/g, " ").trim().slice(0, 400));
}

const EDITS = {
  set_cells(book, input) {
    const s = pick(book, input.sheet);
    let n = 0;
    if (input.values != null) {
      const at = cellOf(input.at ?? "A1") ?? refuse('at is a cell\'s address, as "B2".');
      if (!Array.isArray(input.values) || !input.values.every(Array.isArray))
        refuse('values is a list of rows, each a list of cells: [["Item", "Price"], ["Tea", "$3.50"]].');
      input.values.forEach((row, i) =>
        row.forEach((v, j) => {
          put(s, at.r + i, at.c + j, v);
          n++;
        })
      );
    }
    if (input.cells != null) {
      if (typeof input.cells != "object" || Array.isArray(input.cells)) refuse('cells is an object of addresses: { "B2": "=A2*2" }.');
      for (const [where, v] of Object.entries(input.cells)) {
        // An address may name its sheet: "Prices!B2", "'My sheet'!B2".
        const m = /^(?:'((?:[^']|'')+)'|([^'!]+))!(.*)$/.exec(where);
        const at = cellOf(m ? m[3] : where) ?? refuse(`"${where}" is not a cell's address, as "B2" or "Prices!B2".`);
        put(m ? pick(book, (m[1] ?? m[2]).replace(/''/g, "'")) : s, at.r, at.c, v);
        n++;
      }
    }
    if (!n) refuse("Give values (with at), or cells.");
  },

  insert_rows(book, input) {
    const s = pick(book, input.sheet);
    const n = count(input.count, 1000);
    const at =
      Number.isInteger(input.before) && input.before >= 1 && input.before <= MAX_ROWS
        ? input.before - 1
        : refuse("before is a row's number, from 1.");
    if (at < s.rows.length) s.rows.splice(at, 0, ...Array.from({ length: n }, () => ({ attrs: "", cells: [], had: [] })));
    reshape(book, s, "r", at, n);
  },
  delete_rows(book, input) {
    const s = pick(book, input.sheet);
    const n = count(input.count, MAX_ROWS);
    const at =
      Number.isInteger(input.row) && input.row >= 1 && input.row <= MAX_ROWS ? input.row - 1 : refuse("row is a row's number, from 1.");
    s.rows.splice(at, n);
    reshape(book, s, "r", at, -n);
  },
  insert_columns(book, input) {
    const s = pick(book, input.sheet);
    const n = count(input.count, 100);
    const at = colOf(input.before) ?? refuse('before is a column\'s letters, as "C".');
    for (const row of s.rows) {
      if (row.cells.length <= at) continue;
      row.cells.splice(at, 0, ...Array.from({ length: n }, emptyCell));
      row.touched = true;
    }
    for (const k of ["widths", "formats"]) s[k] = new Map([...s[k]].map(([c, v]) => [c >= at ? c + n : c, v]));
    reshape(book, s, "c", at, n);
  },
  delete_columns(book, input) {
    const s = pick(book, input.sheet);
    const n = count(input.count, MAX_COLS);
    const at = colOf(input.column) ?? refuse('column is a column\'s letters, as "C".');
    for (const row of s.rows) {
      if (row.cells.length <= at) continue;
      row.cells.splice(at, n);
      row.touched = true;
    }
    for (const k of ["widths", "formats"])
      s[k] = new Map([...s[k]].flatMap(([c, v]) => (c < at ? [[c, v]] : c >= at + n ? [[c - n, v]] : [])));
    reshape(book, s, "c", at, -n);
  },
  set_column_width(book, input) {
    const s = pick(book, input.sheet);
    const ok = (px) =>
      px == null || (Number.isFinite(px) && px >= 20 && px <= 1000) || refuse("A width is 20 to 1000 px, or null for the default width.");
    if (input.widths != null) {
      if (typeof input.widths != "object" || Array.isArray(input.widths))
        refuse('widths is an object of columns: { "A": 160, "C": null }.');
      for (const [col, px] of Object.entries(input.widths)) {
        const c = colOf(col) ?? refuse(`"${col}" is not a column's letters, as "C".`);
        ok(px) && (px == null ? s.widths.delete(c) : s.widths.set(c, Math.round(px)));
      }
      return;
    }
    const n = count(input.count, MAX_COLS);
    const at = colOf(input.column) ?? refuse('column is a column\'s letters, as "C".');
    const px = input.width;
    ok(px);
    for (let c = at; c < Math.min(at + n, MAX_COLS); c++) px == null ? s.widths.delete(c) : s.widths.set(c, Math.round(px));
  },

  set_format(book, input) {
    const s = pick(book, input.sheet);
    if (input.formats != null && (typeof input.formats != "object" || Array.isArray(input.formats)))
      refuse('formats is an object: { "B:B": "$#,##0.00", "A1": null }.');
    const list = input.formats != null ? Object.entries(input.formats) : [[input.range, input.format]];
    let cells = 0;
    for (const [where, v] of list) {
      const format = formatOf(v);
      const m = typeof where == "string" && new RegExp(`^${REF_SRC}$`).exec(where.trim());
      if (!m || m[1]) refuse(`"${where}" is no range, as "B2:D9", "B2:B" (down to the last row), "B:C" (columns) or "2:4" (rows).`);
      const { a, b: end } = parseArea(null, m[2]),
        b = end ?? a;
      const c1 = Math.min(a.c ?? 0, b.c ?? 0),
        c2 = Math.max(a.c ?? -1, b.c ?? -1);
      if (a.r == null) {
        // Whole columns: the format is the column's, and each cell there loses its own.
        for (let c = c1; c <= c2; c++) format ? s.formats.set(c, format) : s.formats.delete(c);
        for (const row of s.rows)
          for (let c = c1; c <= Math.min(c2, row.cells.length - 1); c++) row.cells[c].attrs = withFormat(row.cells[c].attrs, null);
        continue;
      }
      // ("B2:B": down to the last row with a text.)
      const r1 = Math.min(a.r, b.r ?? a.r),
        r2 = Math.max(a.r, b.r ?? s.rows.findLastIndex((row) => row.cells.some((c) => c.text)));
      // (Whole rows: as far as the sheet's widest row.)
      const last = a.c == null ? Math.max(0, ...s.rows.map((row) => row.cells.length)) - 1 : c2;
      cells += (r2 - r1 + 1) * (last - c1 + 1);
      if (cells > 20000) refuse('More than 20000 cells: give whole columns their format, as "B:C".');
      for (let r = r1; r <= r2; r++)
        for (let c = c1; c <= last; c++) {
          if (!format && !s.rows[r]?.cells[c]) continue;
          const cell = cellAt(s, r, c);
          cell.attrs = withFormat(cell.attrs, format);
        }
    }
  },
  set_freeze(book, input) {
    const s = pick(book, input.sheet);
    [input.rows, input.columns].forEach((v, i) => {
      if (v == null) return;
      const max = i ? 26 : 100;
      s.freeze[i] = Number.isInteger(v) && v >= 0 && v <= max ? v : refuse(`${i ? "columns" : "rows"} is a whole number from 0 to ${max}.`);
    });
  },
  replace_text(book, input) {
    const find = typeof input.find == "string" ? input.find : "";
    if (!find) refuse('find is the text to look for, as "Q3".');
    if (typeof input.text != "string") refuse('text is the text that takes its place, as "Q4" ("" takes the text out).');
    const sheets = input.sheet == null || input.sheet === "" ? book : [pick(book, input.sheet)];
    if (sheets.some((s) => !s.sel)) refuse(NO_NAME);
    const re = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    let n = 0;
    for (const s of sheets)
      for (const row of s.rows)
        for (const cell of row.cells) {
          if (cell.text[0] == "=" && !input.formulas) continue;
          if (!write(cell, cell.text.replace(re, () => input.text).trim())) continue;
          row.touched = true;
          n++;
        }
    if (!n) refuse(`No cell holds "${find}"${input.formulas ? "" : " (formulas were not looked in: formulas: true looks in them too)"}.`);
  },
  sort_rows(book, input) {
    const s = pick(book, input.sheet),
      order = input.order;
    const at =
      Number.isInteger(input.row) && input.row >= 1 && input.row <= MAX_ROWS
        ? input.row - 1
        : refuse("row is the first row's number, from 1.");
    const n = Array.isArray(order) ? order.length : 0;
    if (!n || n > 20000 || at + n > MAX_ROWS || [...order].sort((a, b) => a - b).some((v, i) => v !== at + 1 + i))
      refuse(
        `order has the numbers of the rows from ${at + 1} on, each one time, in their new order, as [${at + 3}, ${at + 1}, ${at + 2}].`
      );
    // Each row's cells go to their new row whole: text, look and format. A formula's references move with it, as a
    // copy's do (not those held by $).
    const was = Array.from({ length: n }, (_, i) => (s.rows[at + i]?.cells ?? []).map((c) => ({ ...c })));
    const wide = Math.max(...was.map((cells) => cells.length));
    order.forEach((from, i) => {
      const d = at + i - (from - 1);
      if (!d) return;
      for (let c = 0; c < wide; c++) {
        const src = was[from - 1 - at][c] ?? emptyCell();
        if (!s.rows[at + i]?.cells[c] && isEmpty(src)) continue;
        const cell = cellAt(s, at + i, c);
        const move = (q) => (q && q.r != null && !q.ar ? { ...q, r: q.r + d } : q);
        const text =
          src.text[0] != "="
            ? src.text
            : mapText(
                src.text,
                (p) => {
                  const out = { sheet: p.sheet, a: move(p.a), b: move(p.b) };
                  return [out.a, out.b].some((q) => q && q.r != null && (q.r < 0 || q.r >= MAX_ROWS)) ? null : out;
                },
                s
              );
        write(cell, text);
        cell.tag = src.tag;
        cell.attrs = src.attrs;
      }
    });
  },
  add_sheet(book, input) {
    const last = pick(book, book.length);
    if (input.copy != null && input.values != null) refuse("A new sheet has values or is a copy, not both.");
    let name = input.name;
    if (name == null) for (let i = book.length + 1; !name || book.some((x) => same(x.name, name)); i++) name = `Sheet${i}`;
    if (typeof name != "string" || !NAME.test(name)) refuse("A sheet's name is 1 to 31 letters, digits, spaces, and _ . -");
    if (book.some((x) => same(x.name, name))) refuse(`There is a sheet "${name}" already.`);
    const open = `<table class="sheet" data-name="${esc(name)}"${/\sdata-erga-noedit\b/i.test(last.open) ? ' data-erga-noedit=""' : ""}>`;
    // (Before another sheet, if `before` names one: a deleted sheet comes back to its place.)
    const next = input.before == null ? null : pick(book, input.before);
    const s = {
      open,
      name,
      nameWas: name,
      rows: [],
      before: [],
      widths: new Map(),
      formats: new Map(),
      freeze: [0, 0],
      order: Infinity,
      sel: null,
      into: "",
      added: next ?? last,
      first: !!next,
    };
    // (Where a sheet was moved, each sheet has its place among the tabs: the new one too.)
    book.ordered = book.some((x) => Number.isFinite(x.order));
    book.splice(next ? book.indexOf(next) : book.length, 0, s);
    if (input.values != null) fill(s, input.values);
    if (input.copy == null) return;
    // (A copy has the other sheet's cells with their looks, its widths, its columns' formats and its frozen lines. A
    // formula reads the same in it: one that names no sheet reads the copy's own cells.)
    const from = pick(book, input.copy);
    s.rows = from.rows.map((row) => ({
      attrs: row.attrs,
      cells: row.cells.map((c) => ({ tag: c.tag, attrs: c.attrs, text: c.text })),
      had: [],
    }));
    s.widths = new Map(from.widths);
    s.formats = new Map(from.formats);
    s.freeze = [...from.freeze];
  },
  move_sheet(book, input) {
    const s = pick(book, input.sheet),
      next = input.before == null ? null : pick(book, input.before),
      at = book.indexOf(s);
    book.splice(at, 1);
    const to = next == s ? at : next ? book.indexOf(next) : book.length;
    book.splice(to, 0, s);
    if (to == at) refuse(`The sheet "${s.name}" is there already.`);
    book.ordered = true;
  },
  rename_sheet(book, input) {
    const s = pick(book, input.sheet);
    const name = input.name;
    if (typeof name != "string" || !NAME.test(name)) refuse("A sheet's name is 1 to 31 letters, digits, spaces, and _ . -");
    if (book.some((x) => x != s && same(x.name, name))) refuse(`There is a sheet "${name}" already.`);
    mapRefs(book, (p) => (p.sheet != null && same(p.sheet, s.nameWas) ? { ...p, sheet: name } : undefined));
    s.name = name;
  },
  delete_sheet(book, input) {
    const s = pick(book, input.sheet);
    if (book.length < 2) refuse("A spreadsheet keeps one sheet at least.");
    book.splice(book.indexOf(s), 1);
    s.gone = true;
    mapRefs(book, (p) => (p.sheet != null && same(p.sheet, s.nameWas) ? null : undefined));
    book.gone = [s];
  },
  tidy(book, input) {
    settle(book, true);
    for (const s of book) {
      // (A text between the cells or the rows goes with the table, which is then written again whole.)
      if (s.stray) s.loose = true;
      // (The comments of its edits of rows or columns go with the marks, and their count stays: no operation names a
      // comment, so the table is written again whole, with the open tag that it has.)
      if (input.marks && s.shapes.length) {
        s.shaped += s.shapes.length;
        s.shapes = [];
        s.loose = true;
      }
      for (const row of s.rows)
        for (const cell of row.cells) {
          // (A torn cell is written again with its last text alone; `marks`: every cell loses its mark.)
          if (cell.torn) cell.was = null;
          if (input.marks) cell.mark = 0;
        }
    }
  },
};

/** A new sheet's cells, from rows of values. */
function fill(s, values) {
  if (!Array.isArray(values) || !values.every(Array.isArray)) refuse("values is a list of rows, each a list of cells.");
  values.forEach((row, i) => row.forEach((v, j) => put(s, i, j, v)));
  while (s.rows.length < values.length) s.rows.push({ attrs: "", cells: [], had: [] });
}

const ROWS = { type: "array", items: { type: "array", items: {} } };
const SHEET_ARG = { type: "string", description: "The sheet's name (its table's data-name). Default: the first sheet." };
const CELL_NOTE =
  'Each cell is what a person types: a text, a number ("$4.50", "15%", "2026-11-28" keep that look), or a formula ("=SUM(B2:B9)"). "" empties the cell, null leaves it as it is. { "value": …, "style": "font-weight: bold" } also sets the cell\'s look (CSS; "" takes it off; a colour is a token, var(--sg-fill-yellow) or var(--sg-ink-red): red, orange, yellow, green, blue, purple), and "format" its number format (see set_format).';

export default {
  name: "spreadsheet",
  description:
    'The sheets of this page: each is a <table class="sheet" data-name="…">, and a cell holds what was typed (a value or a formula; results are not saved). To read results, run sheet.values("Sheet1!A1:D9") in the open page. Custom functions are in functions.js.',
  edits: [
    {
      name: "set_cells",
      description: "Writes cells: a block of rows at an address, or single cells by address.",
      input: {
        type: "object",
        properties: {
          sheet: SHEET_ARG,
          at: { type: "string", description: 'The top left cell of values, as "B2". Default "A1".' },
          values: { ...ROWS, description: "Rows of cells, written from `at` to the right and down. " + CELL_NOTE },
          cells: {
            type: "object",
            description:
              'Single cells by address: { "B2": "=A2*2", "D9": "" }. An address may name its sheet: "Prices!B2". Values as in `values`.',
          },
        },
      },
    },
    {
      name: "insert_rows",
      description: "Puts empty rows before a row. Formulas that point below it follow.",
      input: {
        type: "object",
        properties: {
          sheet: SHEET_ARG,
          before: { type: "integer", minimum: 1, description: "The row's number, from 1." },
          count: { type: "integer", minimum: 1, description: "How many rows (default 1)." },
        },
        required: ["before"],
      },
    },
    {
      name: "delete_rows",
      description: "Deletes rows. Formulas that point below them follow; one that pointed at a deleted cell shows #REF!.",
      input: {
        type: "object",
        properties: {
          sheet: SHEET_ARG,
          row: { type: "integer", minimum: 1, description: "The first row's number, from 1." },
          count: { type: "integer", minimum: 1, description: "How many rows (default 1)." },
        },
        required: ["row"],
      },
    },
    {
      name: "insert_columns",
      description: "Puts empty columns before a column. Formulas that point right of it follow.",
      input: {
        type: "object",
        properties: {
          sheet: SHEET_ARG,
          before: { type: "string", description: 'The column\'s letters, as "C".' },
          count: { type: "integer", minimum: 1, description: "How many columns (default 1)." },
        },
        required: ["before"],
      },
    },
    {
      name: "delete_columns",
      description: "Deletes columns. Formulas that point right of them follow; one that pointed at a deleted cell shows #REF!.",
      input: {
        type: "object",
        properties: {
          sheet: SHEET_ARG,
          column: { type: "string", description: 'The first column\'s letters, as "C".' },
          count: { type: "integer", minimum: 1, description: "How many columns (default 1)." },
        },
        required: ["column"],
      },
    },
    {
      name: "set_column_width",
      description: "Sets the width of columns: one width for a column and those after it, or a width for each column named.",
      input: {
        type: "object",
        properties: {
          sheet: SHEET_ARG,
          column: { type: "string", description: 'The first column\'s letters, as "C".' },
          width: { type: ["number", "null"], description: "The width in px, 20 to 1000; null: the default width." },
          count: { type: "integer", minimum: 1, description: "How many columns (default 1)." },
          widths: { type: "object", description: 'Or a width for each column: { "A": 160, "C": null }.' },
        },
      },
    },
    {
      name: "set_format",
      description: "Sets how numbers show in cells or whole columns. The values stay as they are.",
      input: {
        type: "object",
        properties: {
          sheet: SHEET_ARG,
          range: {
            type: "string",
            description:
              'The cells: "B2:D9", "B2", "B2:B" (down to the last row), rows "2:4", or whole columns "B:C" (then the format is the columns\' own, and each cell there loses its own).',
          },
          format: { type: ["string", "null"], description: FORMAT_NOTE },
          formats: { type: "object", description: 'Or a format for each range: { "B:B": "$#,##0.00", "D2:D9": "0%", "A1": null }.' },
        },
      },
    },
    {
      name: "set_freeze",
      description: "Keeps a sheet's first rows and columns in place while the rest scrolls.",
      input: {
        type: "object",
        properties: {
          sheet: SHEET_ARG,
          rows: { type: "integer", minimum: 0, description: "How many rows from the top, 0 for none. Default: as it is." },
          columns: { type: "integer", minimum: 0, description: "How many columns from the left, 0 for none. Default: as it is." },
        },
      },
    },
    {
      name: "replace_text",
      description: "Changes a text wherever cells hold it (a person's Find only looks).",
      input: {
        type: "object",
        properties: {
          sheet: { type: "string", description: "The sheet's name. Default: every sheet." },
          find: { type: "string", description: "The text to look for, in any case." },
          text: { type: "string", description: 'The text that takes its place ("" takes it out).' },
          formulas: { type: "boolean", description: "true: also in the text of formulas. Default: a cell with a formula stays as it is." },
        },
        required: ["find", "text"],
      },
    },
    {
      name: "sort_rows",
      description: "Puts rows in another order. Each row moves whole, with its looks; its formulas' references move as a copy's do.",
      input: {
        type: "object",
        properties: {
          sheet: SHEET_ARG,
          row: { type: "integer", minimum: 1, description: "The first of the rows, from 1." },
          order: {
            type: "array",
            items: { type: "integer" },
            description:
              'The rows\' numbers in their new order: [4, 2, 3] puts row 4 where row 2 was. Read the values first: sheet.values("A2:D9") in the open page.',
          },
        },
        required: ["row", "order"],
      },
    },
    {
      name: "add_sheet",
      description: "Adds a sheet.",
      input: {
        type: "object",
        properties: {
          name: { type: "string", description: "Its name: letters, digits, spaces, _ . - (default: Sheet2, Sheet3, …)." },
          before: { type: "string", description: "The sheet that it goes before (default: after the last one)." },
          values: { ...ROWS, description: "Its rows of cells, from A1. " + CELL_NOTE },
          copy: {
            type: "string",
            description: "The sheet that it is a copy of: cells, looks, formats, widths, frozen lines. Not with values.",
          },
        },
      },
    },
    {
      name: "move_sheet",
      description: "Moves a sheet to another place among the sheets (the tabs' order).",
      input: {
        type: "object",
        properties: {
          sheet: SHEET_ARG,
          before: { type: "string", description: "The sheet that it goes before (default: after the last one)." },
        },
        required: ["sheet"],
      },
    },
    {
      name: "rename_sheet",
      description: "Gives a sheet another name. Formulas that name it follow.",
      input: {
        type: "object",
        properties: { sheet: SHEET_ARG, name: { type: "string", description: "The new name." } },
        required: ["sheet", "name"],
      },
    },
    {
      name: "delete_sheet",
      description: "Deletes a sheet. Formulas that pointed into it show #REF!.",
      input: { type: "object", properties: { sheet: SHEET_ARG }, required: ["sheet"] },
    },
    {
      name: "tidy",
      description:
        "Takes away what two edits at the same moment left: a cell with two texts keeps the last one, and a text between the cells goes. The grid calls it by itself.",
      input: {
        type: "object",
        properties: {
          marks: {
            type: "boolean",
            description:
              "Also takes away each cell's mark of its last edit (<!--2-->) and each table's comments of its edits of rows or columns, some seconds after the last edit.",
          },
        },
      },
    },
  ],

  apply(html, edit, input) {
    try {
      if (!Object.hasOwn(EDITS, edit)) refuse(`The spreadsheet has no edit "${edit}".`);
      const book = readBook(html);
      settle(book);
      EDITS[edit](book, input ?? {});
      // (The tabs' order, where an edit moved a sheet: each table's place, and no table moves in the page.)
      if (book.ordered) book.forEach((s, i) => (s.order = i + 1));
      const ops = [];
      for (const s of book.gone ?? []) ops.push({ op: "remove", el: s.sel });
      for (const s of book) {
        if (s.added) ops.push({ op: "insert", html: (pad(s), tableHtml(s)), [s.first ? "before" : "after"]: s.added.sel });
        else ops.push(...opsFor(s));
      }
      // Nothing changed (rows inserted below the last row): one operation that writes what is there.
      return ops.length ? ops : [{ op: "attr", el: book[0].sel, name: "data-name", value: book[0].name }];
    } catch (e) {
      if (e instanceof Refused) return { refused: e.message };
      throw e;
    }
  },
};
