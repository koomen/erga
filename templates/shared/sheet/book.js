// sheet/book.js: a spreadsheet's page as a book (its sheets, read from the page's HTML as text), and a changed book as
// operations on the page's elements (Erga's page API). The edits are in sheet/api.js. No page, no DOM.
//
// A sheet is one <table class="sheet" data-name="…"> of the page: one <tr> for each row, and each <td> holds what was
// typed, a value or a formula ("=SUM(B2:B9)"). Results are never saved. A cell's style attribute is its look
// (font-weight: bold), its data-format how its number shows ("$#,##0.00"). On the table, data-widths keeps the column
// widths that are not the default ("A:132 D:160"), data-formats the columns' formats ("B:$0.00; D:0%"), and data-freeze
// how many rows and columns stay in place ("1 0"). The tabs are in the tables' order; a sheet that an edit moved
// stays where it is in the page (a table that moved would lose what another person types into it at that moment), and
// each table has its place among the tabs then (data-order="2"). Two people who move sheets at the same moment can
// leave two tables with one place: those two are in the page's order, for everyone, and no cell is lost.
//
// A sheet keeps empty cells around its content (pad). An edit to a cell that is there changes that cell's text only,
// and new rows and cells are empty ones. So two people who type at one time, each in a cell of their own, do not move
// each other's cells: Erga merges their changes.
//
// A new text goes into its cell after a mark, a comment with a number: <td><!--2-->15</td>. Two people who write one
// cell at the same moment leave both their texts there, each after its mark: <td><!--2-->7<!--2-->15</td>. The cell's
// text is the one after the last mark (readSheet), and the edit `tidy` takes the others away (the grid calls it, and takes the
// marks away some seconds later: sheet/merge.js). Without the marks the cell would read 715.
//
// An edit of rows or columns is kept in its table until then, as a comment (<!--shape 3 r 0 1-->: the spreadsheet's
// third such edit, rows, from the first row on, one came), and a mark says how many such edits its text knows
// (<!--2.3-->). A formula that a person typed at the moment of another person's edit of rows names the cells as they
// were before: its mark says so, and each edit moves its references first (settle). When the marks go, one comment
// stays: how many such edits the table had (<!--shaped 3-->). A grid's undo of rows or columns asks it whether another
// person's edit of them came since (sheet/undo.js).
//
// Trap: nothing here writes a table's open tag again while another edit may change it. Two edits that each write a
// tag again leave the tag there two times; an attribute alone (Erga's attr operation) is only there two times.
//
// Trap: a value that goes in with its new row or cell (a cell far outside the content) can land beside its place,
// if another person makes cells there at the same moment. Keep the padding, and write a cell by its own operation.

import { MAX_COLS, MAX_ROWS, byPlace, colIndex, colName, tabPlace } from "./core.js";

/**
 * How much work a sheet's operations may be for Erga (their count times the sheet's rows: Erga finds each operation's
 * element among all of them). Above it, the sheet's whole table is one operation: Erga writes only what differs then
 * too, but where cells are the same it can not tell which of them an edit took or made.
 */
const MAX_WORK = 400000;
/**
 * A sheet's padding: the empty rows under its last row with content, the empty cells after the widest row's content,
 * and the cells that a row has at least (a first screen of cells is there from the start).
 */
const PAD_ROWS = 30;
const PAD_COLS = 4;
const MIN_COLS = 12;

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const escAttr = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
const ENTITY = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " " };
const unesc = (s) =>
  s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|lt|gt|amp|quot|apos|nbsp);/gi, (m, e) => {
    const name = e.toLowerCase();
    if (name[0] != "#") return ENTITY[name];
    const code = name[1] == "x" ? parseInt(name.slice(2), 16) : +name.slice(1);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });

// ------------------------------------------------------------------ the page's sheets, from its HTML

const attrOf = (open, name) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(open);
  return m ? unesc(m[1] ?? m[2] ?? m[3]) : null;
};
function setAttr(open, name, value) {
  const re = new RegExp(`\\s${name}(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]+))?(?=[\\s/>])`, "i");
  const written = value == null ? "" : ` ${name}="${escAttr(value)}"`;
  return re.test(open) ? open.replace(re, written) : open.replace(/\s*\/?>$/, written + ">");
}
const STYLE = /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
export const withStyle = (attrs, style) => attrs.replace(STYLE, "") + (style ? ` style="${escAttr(style)}"` : "");
const FORMAT = /\sdata-format\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
export const withFormat = (attrs, format) => attrs.replace(FORMAT, "") + (format ? ` data-format="${escAttr(format)}"` : "");
/** The formats that a cell or a column may name. */
export const FORMATS = /^(general|[$€£¥]?(#,##0|0)(\.0{1,10})?|(#,##0|0)(\.0{1,10})?%|yyyy-mm-dd|m\/d\/yyyy|mmm d(, yyyy)?|h:mm)$/;
function formatsOf(text) {
  const out = new Map();
  for (const part of (text ?? "").split(";")) {
    const m = /^\s*([A-Za-z]{1,2})\s*:\s*(.+?)\s*$/.exec(part);
    if (m && FORMATS.test(m[2].toLowerCase())) out.set(colIndex(m[1]), m[2].toLowerCase());
  }
  return out;
}
const formatsText = (f) =>
  [...f]
    .filter(([c]) => c >= 0 && c < MAX_COLS)
    .sort((a, b) => a[0] - b[0])
    .map(([c, p]) => `${colName(c)}:${p}`)
    .join("; ");

/** How many rows and columns of a sheet stay in place: [rows, columns], as data-freeze="1 0" says it. */
const freezeOf = (text) => ((m) => (m ? [Math.min(+m[1], 100), Math.min(+m[2], 26)] : [0, 0]))(/^\s*(\d+)\s+(\d+)\s*$/.exec(text ?? ""));
const freezeText = (f) => (f[0] || f[1] ? f.join(" ") : null);
function widthsOf(text) {
  const out = new Map();
  for (const m of (text ?? "").matchAll(/([A-Za-z]{1,2})\s*:\s*(\d+(?:\.\d+)?)/g)) out.set(colIndex(m[1]), Math.round(+m[2]));
  return out;
}
const widthsText = (w) =>
  [...w]
    .filter(([c, px]) => c >= 0 && c < MAX_COLS && px > 0)
    .sort((a, b) => a[0] - b[0])
    .map(([c, px]) => `${colName(c)}:${px}`)
    .join(" ");

const orderText = (n) => (Number.isFinite(n) ? String(n) : null);
const cellHtml = (c) => `<${c.tag}${c.attrs}>${c.mark ? `<!--${c.mark}${c.ver ? "." + c.ver : ""}-->` : ""}${esc(c.text)}</${c.tag}>`;
const MARK = /<!--(\d+)(?:\.(\d+))?-->/g;
/**
 * A table's edits of rows or columns, as its comments say them: [{ v: its number, k: "r" or "c", at, n }] (n < 0: lines
 * went). One, or more after two people's edits at the same moment.
 */
const SHAPE = /<!--shape (\d+) ([rc]) (\d+) (-?\d+)-->/g;
const shapesOf = (raw) => [...raw.matchAll(SHAPE)].map((m) => ({ v: +m[1], k: m[2], at: +m[3], n: +m[4] }));
export const shapeText = (x) => `<!--shape ${x.v} ${x.k} ${x.at} ${x.n}-->`;
/** How many edits of rows or columns a table had before those that its comments still say. */
const shapedOf = (raw) => Math.max(0, ...[...raw.matchAll(/<!--shaped (\d+)-->/g)].map((m) => +m[1]));
const rowHtml = (r) => `<tr${r.attrs}>${r.cells.map(cellHtml).join("")}</tr>`;
export const isEmpty = (c) => !c.text && !c.attrs.trim() && c.tag == "td";

/** The page's sheets: each table of class sheet, with its rows and cells as the source has them. */
export function readBook(html) {
  // Comments, scripts and styles hold no sheet: blanked, at the same length.
  const src = html.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[\s\S]*?<\/\1\s*>/gi, (m) => " ".repeat(m.length));
  const lower = src.toLowerCase();
  const sheets = [];
  const re = /<table\b[^>]*>/gi;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    if (!(attrOf(m[0], "class") ?? "").split(/\s+/).includes("sheet")) continue;
    const end = lower.indexOf("</table", re.lastIndex);
    if (end < 0) break;
    sheets.push(readSheet(m[0], src.slice(re.lastIndex, end), html.slice(re.lastIndex, end)));
    re.lastIndex = end;
  }
  const names = sheets.map((s) => s.name.toLowerCase());
  sheets.forEach((s, i) => {
    const own = s.name && names.indexOf(names[i]) == names.lastIndexOf(names[i]) && !/["\\\]]/.test(s.name);
    s.sel = own ? `table.sheet[data-name="${s.name}"]` : sheets.length == 1 ? "table.sheet" : null;
    if (!s.name) s.name = `Sheet${i + 1}`;
    s.nameWas = s.name;
    for (const r of s.rows) r.sel = `${s.sel}${r.where} > tr:nth-of-type(${r.n})`;
  });
  // (The tabs' order: the tables' order in the page, or their data-order where an edit moved a sheet.)
  return sheets.sort((a, b) => byPlace(a.order, b.order));
}

/** One sheet. `inner`: what its table holds, with the comments blanked; `raw`: the same with them (a cell's marks are comments). */
function readSheet(open, inner, raw) {
  const lower = inner.toLowerCase();
  const rows = [];
  const counts = { thead: 0, tbody: 0, tfoot: 0 };
  let where = "",
    direct = 0,
    inside = 0,
    row = null,
    loose = false,
    late = null,
    lastBody = "";
  const re = /<(\/?)(thead|tbody|tfoot|tr|td|th)\b([^>]*)>/gi;
  for (let m = re.exec(inner); ; m = re.exec(inner)) {
    if (late && (!m || m.index >= late.at)) {
      late.row.cells.push(late.cell);
      late = null;
    }
    if (!m) break;
    const tag = m[2].toLowerCase();
    if (tag == "thead" || tag == "tbody" || tag == "tfoot") {
      if (m[1]) where = "";
      else {
        where = ` > ${tag}:nth-of-type(${++counts[tag]})`;
        inside = 0;
        if (tag == "tbody") lastBody = where;
      }
      row = null;
    } else if (tag == "tr") {
      if (m[1]) row = null;
      else rows.push((row = { where, n: where ? ++inside : ++direct, attrs: m[3].replace(/\s*\/$/, ""), cells: [] }));
    } else if (!m[1]) {
      const at = re.lastIndex;
      const close = lower.indexOf("</" + tag, at);
      const next = /<(?:td|th|tr|\/tr|tbody|thead|tfoot)\b/i.exec(inner.slice(at));
      const stop = next ? at + next.index : inner.length;
      // A cell with no end tag of its own, or outside a row: the table is then written again whole.
      const open = close < 0 || close > stop,
        to = open ? stop : close;
      if (open || !row) loose = true;
      // With a mark and no end tag: what an edit wrote, look and text, into a cell at the moment of another edit of
      // columns or rows. If whole cells and then an end tag with no cell follow, the other edit put those cells in
      // before this one, and they landed inside it: the cell's place is after them. Else the other edit deleted the
      // cell with its row or column: it is no cell, and goes with them.
      const marked = open && /<!--\d+(\.\d+)?-->/.test(raw.slice(at, to));
      const within = marked && row && /^(?:<(td|th)\b[^>]*>(?:(?!<\/?(?:td|th|tr)\b)[^])*?<\/\1\s*>\s*)+<\/t[dh]\s*>/.exec(lower.slice(to));
      if (marked && !within) {
        re.lastIndex = to;
        continue;
      }
      if (!row) rows.push((row = { where, n: where ? ++inside : ++direct, attrs: "", cells: [] }));
      // The cell's text is what follows its mark. With more marks than one, or a text before the mark, the cell is
      // torn: two edits wrote it. Its text is then the last one; but a text that a person typed wins over one that an
      // edit of rows or columns wrote there at the same moment (a moved formula): the typed one's mark knows fewer
      // such edits.
      const all = raw.slice(at, to),
        marks = [...all.matchAll(MARK)],
        last = marks.reduce((best, x) => (!best || +(x[2] ?? 0) <= +(best[2] ?? 0) ? x : best), null),
        after = last && marks[marks.indexOf(last) + 1];
      const plain = (s) => unesc(s.replace(/<[^>]*>/g, "")).trim();
      const cell = {
        tag,
        attrs: m[3].replace(/\s*\/$/, ""),
        text: plain(last ? all.slice(last.index + last[0].length, after?.index) : all),
        mark: last ? +last[1] : 0,
        ver: last ? +(last[2] ?? 0) : 0,
        torn: !!last && (marks.length > 1 || plain(all.slice(0, marks[0].index)) != ""),
      };
      if (within) late = { cell, row, at: to + within[0].length };
      else row.cells.push(cell);
      re.lastIndex = to;
    }
  }
  // (What the source has: to tell, after an edit, which cells are new, which are gone, and which changed.)
  for (const r of rows) {
    r.had = [...r.cells];
    r.cells.forEach((c, j) =>
      Object.assign(c, { j, was: cellHtml(c), wasText: c.text, wasMark: c.mark, wasVer: c.ver, wasAttrs: c.attrs })
    );
  }
  return {
    open,
    name: attrOf(open, "data-name") ?? "",
    rows,
    before: [...rows],
    loose,
    // A text between the cells or the rows, or its mark alone: what an edit wrote into a cell or a row that another
    // edit deleted at the same moment.
    // (Not a comment of another kind: a person's own, or one of an edit of rows or columns.)
    stray: ((between) => /<!--[\d.]+-->/.test(between) || between.replace(/<[^>]*>/g, "").trim() != "")(
      raw.replace(/<(td|th)\b[\s\S]*?<\/\1\s*>/gi, "").replace(/<!--(?![\d.]+-->)[\s\S]*?-->/g, "")
    ),
    shapes: shapesOf(raw),
    shapesHad: shapesOf(raw).length,
    shaped: shapedOf(raw),
    into: lastBody,
    widths: widthsOf(attrOf(open, "data-widths")),
    formats: formatsOf(attrOf(open, "data-formats")),
    freeze: freezeOf(attrOf(open, "data-freeze")),
    order: tabPlace(attrOf(open, "data-order")),
  };
}

/** A sheet's table as HTML: one line for each row. */
export function tableHtml(s) {
  let open = setAttr(s.open, "data-name", s.name);
  open = setAttr(open, "data-widths", widthsText(s.widths) || null);
  open = setAttr(open, "data-formats", formatsText(s.formats) || null);
  open = setAttr(open, "data-freeze", freezeText(s.freeze));
  open = setAttr(open, "data-order", orderText(s.order));
  const lines = [...(s.shaped ? [`<!--shaped ${s.shaped}-->`] : []), ...(s.shapes ?? []).map(shapeText), ...s.rows.map(rowHtml)];
  return lines.length ? `${open}\n${lines.join("\n")}\n</table>` : `${open}</table>`;
}

export const emptyCell = () => ({ tag: "td", attrs: "", text: "" });

/**
 * The sheet's padding: empty rows under its last row with content, and empty cells at the end of each row that the
 * edit made or changed, after the widest row's content. Padding only grows.
 */
export function pad(s) {
  let nr = 0,
    nc = 0;
  s.rows.forEach((r, i) => {
    const n = r.cells.findLastIndex((c) => !isEmpty(c)) + 1;
    if (n) nr = i + 1;
    nc = Math.max(nc, n);
  });
  if (s.rows.length < nr + PAD_ROWS / 2)
    while (s.rows.length < Math.min(nr + PAD_ROWS, MAX_ROWS)) s.rows.push({ attrs: "", cells: [], had: [] });
  const wide = Math.min(Math.max(nc + PAD_COLS, MIN_COLS), MAX_COLS);
  for (const r of s.rows) if (r.touched || !r.sel) while (r.cells.length < wide) r.cells.push(emptyCell());
}

/** The operations that turn a row of the source into the row as it is now: each cell alone. */
function rowOps(r) {
  const ops = [],
    at = (c) => `${r.sel} > *:nth-child(${c.j + 1})`,
    here = new Set(r.cells);
  for (const c of r.had) if (!here.has(c)) ops.push({ op: "remove", el: at(c) });
  // New cells go in before the next cell that the source has, or after the last one.
  let run = [],
    last = null;
  for (const c of r.cells) {
    if (c.j == null) {
      run.push(c);
      continue;
    }
    if (run.length) ops.push({ op: "insert", html: run.map(cellHtml).join(""), before: at(c) });
    run = [];
    last = c;
    if (cellHtml(c) == c.was) continue;
    // (A look alone is the cell's style or its format, an attribute each: its text is not written again.)
    const same = c.was != null && c.text == c.wasText && c.mark == c.wasMark && c.ver == c.wasVer;
    const bare = (attrs) => attrs.replace(STYLE, "").replace(FORMAT, "");
    if (same && bare(c.attrs) == bare(c.wasAttrs))
      for (const [name, re] of [
        ["style", STYLE],
        ["data-format", FORMAT],
      ]) {
        const [now, was] = [c.attrs, c.wasAttrs].map((attrs) => ((m) => (m ? unesc(m[1] ?? m[2] ?? m[3]) : null))(re.exec(attrs)));
        if (now != was) ops.push({ op: "attr", el: at(c), name, value: now });
      }
    else ops.push({ op: "replace", el: at(c), html: cellHtml(c) });
  }
  if (run.length) ops.push({ op: "insert", html: run.map(cellHtml).join(""), ...(last ? { after: at(last) } : { into: r.sel }) });
  return ops;
}

/** The operations that turn a sheet's table, as the source has it, into the sheet as it is now. */
export function opsFor(s) {
  pad(s);
  const whole = () => [{ op: "replace", el: s.sel, html: tableHtml(s) }];
  if (s.loose) return whole();
  const ops = [];
  const alive = new Set(s.rows);
  for (const r of s.before) if (!alive.has(r)) ops.push({ op: "remove", el: r.sel });
  let run = [];
  const flush = (next) => {
    if (!run.length) return;
    const html = run.map(rowHtml).join("\n");
    if (next) ops.push({ op: "insert", html, before: next.sel });
    else if (s.before.length) ops.push({ op: "insert", html, after: s.before.at(-1).sel });
    else ops.push({ op: "insert", html, into: s.sel + s.into });
    run = [];
  };
  for (const r of s.rows) {
    if (!r.sel) {
      run.push(r);
      continue;
    }
    flush(r);
    ops.push(...rowOps(r));
  }
  flush(null);
  if (s.name != s.nameWas) ops.push({ op: "attr", el: s.sel, name: "data-name", value: s.name });
  const widths = widthsText(s.widths);
  if (widths != widthsText(widthsOf(attrOf(s.open, "data-widths"))))
    ops.push({ op: "attr", el: s.sel, name: "data-widths", value: widths || null });
  const formats = formatsText(s.formats);
  if (formats != formatsText(formatsOf(attrOf(s.open, "data-formats"))))
    ops.push({ op: "attr", el: s.sel, name: "data-formats", value: formats || null });
  if (freezeText(s.freeze) != freezeText(freezeOf(attrOf(s.open, "data-freeze"))))
    ops.push({ op: "attr", el: s.sel, name: "data-freeze", value: freezeText(s.freeze) });
  if (orderText(s.order) != orderText(tabPlace(attrOf(s.open, "data-order"))))
    ops.push({ op: "attr", el: s.sel, name: "data-order", value: orderText(s.order) });
  // (A new edit of rows or columns: its comment, before the first row that stays.)
  const shapes = (s.shapes ?? []).slice(s.shapesHad ?? 0),
    first = s.before.find((r) => alive.has(r));
  if (shapes.length)
    ops.push({ op: "insert", html: shapes.map(shapeText).join("\n"), ...(first ? { before: first.sel } : { into: s.sel + s.into }) });
  return ops.length * Math.max(1, s.before.length) > MAX_WORK ? whole() : ops;
}
