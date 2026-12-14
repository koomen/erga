// A spreadsheet's edits. Each spreadsheet's own api.js imports them from here (<meta name="erga-api" content="api.js">,
// templates/spreadsheet/api.js), so every spreadsheet has the newest. The grid calls them for each change a person
// makes (window.ergaEditor.call), and agents call the same ones (call_edit). On a plain server the grid runs the
// page's module itself, on the page's tables. This file imports nothing: where an agent's call runs it
// (worker/sandbox.ts), a page's module has the shared modules that it names, and not what those import.
//
// A sheet is one <table class="sheet" data-name="…"> of the page: one <tr> for each row, and each <td> holds what was
// typed, a value or a formula ("=SUM(B2:B9)"). Results are never saved. A cell's style attribute is its look
// (font-weight: bold), its data-format how its number shows ("$#,##0.00"). On the table, data-widths keeps the column
// widths that are not the default ("A:132 D:160"), data-formats the columns' formats ("B:$0.00; D:0%"), and data-freeze
// how many rows and columns stay in place ("1 0").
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
//
// Trap: apply is pure. It gets the page's HTML as text and answers operations on elements, each named by a CSS
// selector that matches one element of the source (Erga's page API). No DOM.

const MAX_ROWS = 100000;
const MAX_COLS = 702;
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
const escAttr = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
const ENTITY = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " " };
const unesc = (s) =>
  s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|lt|gt|amp|quot|apos|nbsp);/gi, (m, e) => {
    const name = e.toLowerCase();
    if (name[0] != "#") return ENTITY[name];
    const code = name[1] == "x" ? parseInt(name.slice(2), 16) : +name.slice(1);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });

function colName(c) {
  let s = "";
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
function colIndex(name) {
  let n = 0;
  for (const ch of name.toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
}
/** A column's letters ("C") as its number from 0, or null. */
const colOf = (v) => (typeof v == "string" && /^[A-Za-z]{1,2}$/.test(v.trim()) ? colIndex(v.trim()) : null);
/** A cell's address ("B2") as { r, c } from 0, or null. */
function cellOf(v) {
  const m = typeof v == "string" && /^\$?([A-Za-z]{1,2})\$?([1-9]\d{0,5})$/.exec(v.trim());
  return m && +m[2] <= MAX_ROWS ? { r: +m[2] - 1, c: colIndex(m[1]) } : null;
}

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
const withStyle = (attrs, style) => attrs.replace(STYLE, "") + (style ? ` style="${escAttr(style)}"` : "");
const FORMAT = /\sdata-format\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const withFormat = (attrs, format) => attrs.replace(FORMAT, "") + (format ? ` data-format="${escAttr(format)}"` : "");
/** The formats that a cell or a column may name. */
const FORMATS = /^(general|[$€£¥]?(#,##0|0)(\.0{1,10})?|(#,##0|0)(\.0{1,10})?%|yyyy-mm-dd|m\/d\/yyyy|mmm d(, yyyy)?|h:mm)$/;
const FORMAT_NOTE =
  'A format: "0.00", "#,##0", "$#,##0.00" ($ € £ ¥), "0.0%", "yyyy-mm-dd", "m/d/yyyy", "mmm d", "mmm d, yyyy", "h:mm", or "general" (none, also where the column has one). null takes it off.';
/** A format as an edit gives it: the pattern, or null (none). */
function formatOf(v) {
  if (v == null || v === "") return null;
  const p = typeof v == "string" ? v.trim().toLowerCase() : "";
  return FORMATS.test(p) ? p : refuse(`"${v}" is no format. ${FORMAT_NOTE}`);
}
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

const cellHtml = (c) => `<${c.tag}${c.attrs}>${c.mark ? `<!--${c.mark}${c.ver ? "." + c.ver : ""}-->` : ""}${esc(c.text)}</${c.tag}>`;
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
const MARK = /<!--(\d+)(?:\.(\d+))?-->/g;
/**
 * A table's edits of rows or columns, as its comments say them: [{ v: its number, k: "r" or "c", at, n }] (n < 0: lines
 * went). One, or more after two people's edits at the same moment.
 */
const SHAPE = /<!--shape (\d+) ([rc]) (\d+) (-?\d+)-->/g;
const shapesOf = (raw) => [...raw.matchAll(SHAPE)].map((m) => ({ v: +m[1], k: m[2], at: +m[3], n: +m[4] }));
const shapeText = (x) => `<!--shape ${x.v} ${x.k} ${x.at} ${x.n}-->`;
/** How many edits of rows or columns a table had before those that its comments still say. */
const shapedOf = (raw) => Math.max(0, ...[...raw.matchAll(/<!--shaped (\d+)-->/g)].map((m) => +m[1]));
const rowHtml = (r) => `<tr${r.attrs}>${r.cells.map(cellHtml).join("")}</tr>`;
const isEmpty = (c) => !c.text && !c.attrs.trim() && c.tag == "td";

/** The page's sheets: each table of class sheet, with its rows and cells as the source has them. */
function readBook(html) {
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
  return sheets;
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
  };
}

/** A sheet's table as HTML: one line for each row. */
function tableHtml(s) {
  let open = setAttr(s.open, "data-name", s.name);
  open = setAttr(open, "data-widths", widthsText(s.widths) || null);
  open = setAttr(open, "data-formats", formatsText(s.formats) || null);
  open = setAttr(open, "data-freeze", freezeText(s.freeze));
  const lines = [...(s.shaped ? [`<!--shaped ${s.shaped}-->`] : []), ...(s.shapes ?? []).map(shapeText), ...s.rows.map(rowHtml)];
  return lines.length ? `${open}\n${lines.join("\n")}\n</table>` : `${open}</table>`;
}

const emptyCell = () => ({ tag: "td", attrs: "", text: "" });

/**
 * The sheet's padding: empty rows under its last row with content, and empty cells at the end of each row that the
 * edit made or changed, after the widest row's content. Padding only grows.
 */
function pad(s) {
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
function opsFor(s) {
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
  // (A new edit of rows or columns: its comment, before the first row that stays.)
  const shapes = (s.shapes ?? []).slice(s.shapesHad ?? 0),
    first = s.before.find((r) => alive.has(r));
  if (shapes.length)
    ops.push({ op: "insert", html: shapes.map(shapeText).join("\n"), ...(first ? { before: first.sel } : { into: s.sel + s.into }) });
  return ops.length * Math.max(1, s.before.length) > MAX_WORK ? whole() : ops;
}

// ------------------------------------------------------------------ references in formulas

const CELL = "\\$?[A-Za-z]{1,2}\\$?[1-9]\\d{0,5}";
const AREA = `${CELL}:\\$?[A-Za-z]{1,2}|${CELL}(?::${CELL})?|\\$?[A-Za-z]{1,2}:\\$?[A-Za-z]{1,2}|\\$?[1-9]\\d{0,5}:\\$?[1-9]\\d{0,5}`;
const SHEET = "'(?:[^']|'')+'!|[A-Za-z_][A-Za-z0-9_.]*!";
/** Splits a formula: a text in quotes, a reference (groups 1 and 2), a name, a number, or one other character. */
const scan = () =>
  new RegExp(
    `"(?:[^"]|"")*"?|(${SHEET})?(${AREA})(?![A-Za-z0-9_.(!$])|[A-Za-z_][A-Za-z0-9_.]*|\\d+(?:\\.\\d*)?(?:[eE][-+]?\\d+)?|[^]`,
    "g"
  );
const sheetRef = (name) => (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`) + "!";

function partOf(s) {
  const m = /^(\$?)([A-Za-z]*)(\$?)(\d*)$/.exec(s);
  const c = m[2] ? colIndex(m[2]) : null,
    r = m[4] ? +m[4] - 1 : null;
  return { c, r, ac: c != null && !!m[1], ar: r != null && !!(c != null ? m[3] : m[1] || m[3]) };
}
const partText = (p) => (p.ac ? "$" : "") + (p.c == null ? "" : colName(p.c)) + (p.ar ? "$" : "") + (p.r == null ? "" : p.r + 1);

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
  text.replace(scan(), (m, sheetText, area) => {
    if (area == null) return m;
    const quoted = sheetText?.[0] == "'";
    const sheet = sheetText ? (quoted ? sheetText.slice(1, -2).replace(/''/g, "'") : sheetText.slice(0, -1)) : null;
    const [a, b] = area.split(":");
    const out = f({ sheet, a: partOf(a), b: b == null ? null : partOf(b) }, s);
    if (out === undefined) return m;
    if (out === null) return "#REF!";
    return (out.sheet == null ? "" : sheetRef(out.sheet)) + partText(out.a) + (out.b ? ":" + partText(out.b) : "");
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
const NAME = /^[\p{L}\p{N}_][\p{L}\p{N}_ .\-]{0,30}$/u;

function pick(book, which) {
  if (!book.length) refuse('The page has no sheet. A sheet is a <table class="sheet" data-name="Sheet1"></table>.');
  const s =
    which == null || which === "" ? book[0] : typeof which == "number" ? book[which - 1] : book.find((x) => same(x.name, String(which)));
  if (!s) refuse(`There is no sheet "${which}". The sheets are: ${book.map((x) => x.name).join(", ")}.`);
  if (!s.sel) refuse("Two sheets have the same data-name, or one has none. Give each sheet table its own data-name.");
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
      const m = typeof where == "string" && new RegExp(`^(?:${AREA})$`).exec(where.trim());
      if (!m) refuse(`"${where}" is no range, as "B2:D9", "B2:B" (down to the last row), "B:C" (columns) or "2:4" (rows).`);
      const [a, b = a] = where.trim().split(":").map(partOf);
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
    let name = input.name;
    if (name == null) for (let i = book.length + 1; !name || book.some((x) => same(x.name, name)); i++) name = `Sheet${i}`;
    if (typeof name != "string" || !NAME.test(name)) refuse("A sheet's name is 1 to 31 letters, digits, spaces, and _ . -");
    if (book.some((x) => same(x.name, name))) refuse(`There is a sheet "${name}" already.`);
    const open = `<table class="sheet" data-name="${escAttr(name)}"${/\sdata-erga-noedit\b/i.test(last.open) ? ' data-erga-noedit=""' : ""}>`;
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
      sel: null,
      into: "",
      added: next ?? last,
      first: !!next,
    };
    book.splice(next ? book.indexOf(next) : book.length, 0, s);
    if (input.values != null) fill(s, input.values);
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
        },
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
