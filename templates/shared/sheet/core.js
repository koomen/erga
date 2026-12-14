// sheet/core.js: the values and references of a sheet's formulas (formula.js works them out, sheet.js shows them). A cell's value is a
// number, a text, true or false, null (empty) or an error ({ err: "#DIV/0!" }). A date is a number: the days since
// 1899-12-30, as in Excel, and a time is a part of a day. A typed number keeps its look ("$4.50", "15%", "2026-11-28"):
// `literal` gives its value and that look, and `format` writes a formula's result with the look of the cells it reads.
// A cell or a column may name its look itself (data-format, sheet/api.js): `lookFrom` reads that pattern.

export const MAX_ROWS = 100000;
export const MAX_COLS = 702; // A to ZZ
/** A cell's key in a sheet's map. */
export const K = (r, c) => r * 1024 + c;
export const rowOf = (k) => Math.floor(k / 1024);
export const colOf = (k) => k % 1024;

export const E = (err, why) => ({ err, why });
export const isErr = (v) => v != null && typeof v == "object" && !Array.isArray(v) && "err" in v;
/** The value of a cell that waits for an answer (a custom function's Promise). */
export const PENDING = Object.freeze({ err: "…", pending: true, why: "Waiting for an answer." });
export const isFormula = (raw) => typeof raw == "string" && raw.length > 1 && raw[0] == "=";

export function colName(c) {
  let s = "";
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
export function colIndex(name) {
  let n = 0;
  for (const ch of name.toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
}
/**
 * A sheet's place among the tabs, from its table's data-order ("2"). The tabs are in the tables' order in the page;
 * where an edit moved a sheet (move_sheet), each table has its place, and one with none comes after those.
 */
export const tabPlace = (text) => (/^[1-9]\d{0,5}$/.test(text ?? "") ? +text : Infinity);
/** The order of two such places (two with none, or with the same one, stay in the page's order). */
export const byPlace = (a, b) => (a == b ? 0 : a - b);
export const a1 = (r, c) => colName(c) + (r + 1);

// ------------------------------------------------------------------ dates

const DAY = 864e5;
export const serial = (y, m, d) => Math.round(Date.UTC(y, m - 1, d) / DAY) + 25569;
export const dateOf = (n) => new Date(Math.round((n - 25569) * DAY));
const two = (n) => String(n).padStart(2, "0");
export function dateText(n, style) {
  // ("isot": a moment, NOW's: its day, then its time.)
  if (style == "isot") return `${dateText(Math.floor(n), "iso")} ${timeText(Math.floor((n - Math.floor(n)) * 1440) / 1440)}`;
  const d = dateOf(Math.round(n));
  if (Number.isNaN(d.getTime())) return String(n);
  const y = d.getUTCFullYear(),
    m = d.getUTCMonth() + 1,
    day = d.getUTCDate();
  if (style == "md" || style == "mdyl") return `${MONTHS[m - 1]} ${day}` + (style == "md" ? "" : `, ${y}`);
  return style == "mdy" ? `${m}/${day}/${y}` : `${y}-${two(m)}-${two(day)}`;
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A time, or a sum of times, as hours and minutes: 9:30, 25:05. */
function timeText(v) {
  const min = Math.round(Math.abs(v) * 1440);
  return (v < 0 && min ? "-" : "") + Math.floor(min / 60) + ":" + two(min % 60);
}
function dateFrom(y, m, d) {
  const n = serial(y, m, d),
    back = dateOf(n);
  return back.getUTCFullYear() == y && back.getUTCMonth() == m - 1 && back.getUTCDate() == d ? n : null;
}

// ------------------------------------------------------------------ what was typed

const NUMBER = /^([-+]?)\s*([$€£¥]?)\s*([-+]?)(\d{1,3}(?:,\d{3})+|\d*)(\.\d*)?(?:[eE]([-+]?\d{1,3}))?\s*(%?)$/;
const ISO = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
const MDY = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/;
const MD = /^([A-Za-z]{3,9})\.? (\d{1,2})(?:,? (\d{4}))?$/;
const TIME = /^(\d{1,2}):([0-5]\d)(?::([0-5]\d))?(?: ?([AaPp])\.?[Mm]\.?)?$/;
const FULL = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const LITERALS = new Map();

/** A typed text's value and look: { v, f }. f is null for plain numbers and for all that is not a number. */
export function literal(raw) {
  let out = LITERALS.get(raw);
  if (out) return out;
  out = readLiteral(raw);
  if (LITERALS.size > 20000) LITERALS.clear();
  LITERALS.set(raw, out);
  return out;
}
function readLiteral(raw) {
  if (raw[0] == "'") return { v: raw.slice(1), f: null };
  const s = raw.trim();
  if (!s) return { v: null, f: null };
  // (An amount in brackets is less than nothing, as a bookkeeper writes it: ($5.00).)
  const owed = /^\(([^()-]+)\)$/.exec(s);
  const m = NUMBER.exec(owed ? owed[1] : s);
  if (m && /\d/.test(m[4] + (m[5] ?? "")) && !(m[1] && m[3])) {
    const n = Number(m[4].replace(/,/g, "") + (m[5] && m[5].length > 1 ? m[5] : "") + (m[6] ? "e" + m[6] : ""));
    if (Number.isFinite(n)) {
      const v = (owed || m[1] == "-" || m[3] == "-" ? -n : n) / (m[7] ? 100 : 1);
      const dec = m[5] ? m[5].length - 1 : 0,
        sep = m[4].includes(",");
      const f = m[7] ? { k: "pct", dec } : m[2] ? { k: "cur", sym: m[2], dec, sep: true } : sep ? { k: "num", dec, sep } : null;
      return { v, f };
    }
  }
  let d = ISO.exec(s);
  if (d) {
    const n = dateFrom(+d[1], +d[2], +d[3]);
    if (n != null) return { v: n, f: { k: "date", style: "iso" } };
  }
  d = MDY.exec(s);
  if (d) {
    const y = d[3].length == 2 ? +d[3] + (+d[3] < 50 ? 2000 : 1900) : +d[3];
    const n = dateFrom(y, +d[1], +d[2]);
    if (n != null) return { v: n, f: { k: "date", style: "mdy" } };
  }
  // A month and a day ("Dec 3", "March 14, 2027"): with no year, this year's.
  d = MD.exec(s);
  const month = d ? FULL.findIndex((name) => name.startsWith(d[1].toLowerCase())) : -1;
  if (month >= 0) {
    const n = dateFrom(d[3] ? +d[3] : new Date().getFullYear(), month + 1, +d[2]);
    if (n != null) return { v: n, f: { k: "date", style: d[3] ? "mdyl" : "md" } };
  }
  // A time of day ("9:30", "2:15 PM"): a part of a day.
  d = TIME.exec(s);
  if (d && +d[1] < (d[4] ? 13 : 24) && !(d[4] && +d[1] == 0)) {
    const h = d[4] ? (+d[1] % 12) + (/p/i.test(d[4]) ? 12 : 0) : +d[1];
    return { v: (h * 3600 + +d[2] * 60 + +(d[3] ?? 0)) / 86400, f: { k: "time" } };
  }
  if (/^true$/i.test(s)) return { v: true, f: null };
  if (/^false$/i.test(s)) return { v: false, f: null };
  return { v: raw, f: null };
}

// ------------------------------------------------------------------ how a value reads

/** A number with no look of its own: whole as it is, else ten digits that count. */
const plain = (v) => (Number.isInteger(v) ? String(v) : String(+v.toPrecision(10)));

/** A value as a text, for a formula (A1 & "x") and for a cell with no look. */
export function text(v) {
  if (v == null) return "";
  if (v === true) return "TRUE";
  if (v === false) return "FALSE";
  if (isErr(v)) return v.err;
  return typeof v == "number" ? plain(v) : String(v);
}

/** A value as a number, or the error it is; a text counts if it reads as a number ("5", "$4.50"). */
export function num(v) {
  if (v == null || v === "") return 0;
  if (typeof v == "number") return v;
  if (typeof v == "boolean") return +v;
  if (isErr(v)) return v;
  const n = literal(String(v)).v;
  return typeof n == "number" ? n : E("#VALUE!", `"${v}" is not a number.`);
}

/**
 * A value as a cell shows it, with a look (literal's f, or lookFrom's): money, percent, thousands, a date, a time.
 * f.fix: the look names its decimals (a cell's own format), and the value shows exactly that many.
 */
export function format(v, f) {
  if (typeof v != "number" || !f || f.k == "plain") return text(v);
  if (!Number.isFinite(v)) return "#NUM!";
  if (f.k == "date")
    return (f.style == "isot" || Math.abs(v - Math.round(v)) < 1e-9) && v > -657435 && v < 2958466 ? dateText(v, f.style) : plain(v);
  if (f.k == "time") return timeText(v);
  const n = f.k == "pct" ? v * 100 : v;
  const whole = Math.abs(n - Math.round(n)) < 1e-9;
  const max = f.fix ? f.dec : f.dec || (whole ? 0 : 2);
  // (Rounded as a person does: 0.675 is 0.68, though the computer holds 0.67499…. Money with cents shows both: $1,650.50.)
  const digits = (Math.round(+(Math.abs(n) * 10 ** max).toPrecision(12)) / 10 ** max).toLocaleString("en-US", {
    minimumFractionDigits: f.fix ? f.dec : f.dec || (f.k == "cur" && !whole ? 2 : 0),
    maximumFractionDigits: max,
    useGrouping: !!f.sep,
  });
  const neg = n < 0 && /[1-9]/.test(digits) ? "-" : "";
  return f.k == "pct" ? neg + digits + "%" : neg + (f.sym ?? "") + digits;
}

const PATTERN = /^([$€£¥]?)(#,##0|0)(\.0{1,10})?(%?)$/;
const DATES = { "yyyy-mm-dd": "iso", "m/d/yyyy": "mdy", "mmm d": "md", "mmm d, yyyy": "mdyl" };
/**
 * The look that a format's pattern names (a cell's data-format, a column's in data-formats): "0.00", "#,##0", "$#,##0.00",
 * "0.0%", "yyyy-mm-dd", "m/d/yyyy", "mmm d", "mmm d, yyyy", "h:mm", or "general" (no look, also where the column has
 * one). Null: no such pattern.
 */
export function lookFrom(pattern) {
  const p = (pattern ?? "").trim().toLowerCase();
  if (p == "general") return { k: "plain", fix: true };
  if (p == "h:mm") return { k: "time", fix: true };
  if (DATES[p]) return { k: "date", style: DATES[p], fix: true };
  const m = PATTERN.exec(p);
  if (!m || (m[1] && m[4])) return null;
  const dec = m[3] ? m[3].length - 1 : 0,
    sep = m[2] != "0";
  return m[4] ? { k: "pct", dec, sep, fix: true } : m[1] ? { k: "cur", sym: m[1], dec, sep, fix: true } : { k: "num", dec, sep, fix: true };
}
/** The pattern of a look, to write it as a format: lookFrom's other way. `dec`: with this many decimals. */
export function patternOf(f, dec = f?.dec ?? 0) {
  if (!f || f.k == "plain") return dec ? "0." + "0".repeat(dec) : "general";
  if (f.k == "time") return "h:mm";
  if (f.k == "date") return Object.keys(DATES).find((p) => DATES[p] == f.style) ?? "yyyy-mm-dd";
  const digits = (f.sep ? "#,##0" : "0") + (dec ? "." + "0".repeat(dec) : "");
  return f.k == "pct" ? digits + "%" : f.k == "cur" ? (f.sym ?? "$") + digits : digits;
}
/**
 * A number in fewer characters, for a cell too narrow for it: each text is shorter than the one before. Decimals go
 * first, then the digits that count (1.23e+8).
 */
export function* shorter(v, f) {
  // (A moment, NOW's, too wide for its cell shows its day.)
  if (typeof v == "number" && f?.k == "date" && f.style == "isot") yield dateText(Math.floor(v), "iso");
  if (typeof v != "number" || !Number.isFinite(v) || f?.k == "date" || f?.k == "time") return;
  if (f && f.k != "plain") {
    const n = f.k == "pct" ? v * 100 : v;
    const now = f.fix ? f.dec : f.dec || (Math.abs(n - Math.round(n)) < 1e-9 ? 0 : 2);
    let last = format(v, { ...f, dec: Math.max(0, now), fix: true });
    for (let dec = now - 1; dec >= 0; dec--) yield (last = format(v, { ...f, dec, fix: true }));
    // Then the digits that count, with the unit kept: $1.48e+11.
    for (const digits of [2, 0]) {
      const next =
        (n < 0 ? "-" : "") + (f.k == "cur" ? (f.sym ?? "$") : "") + Math.abs(n).toExponential(digits) + (f.k == "pct" ? "%" : "");
      if (next.length < last.length) yield (last = next);
    }
    return;
  }
  let last = plain(v);
  for (let digits = 9; digits >= 1; digits--) {
    const next = String(+v.toPrecision(digits));
    if (next.length < last.length) yield (last = next);
  }
  for (const digits of [2, 0]) {
    const next = v.toExponential(digits);
    if (next.length < last.length) yield (last = next);
  }
}

// ------------------------------------------------------------------ references

// (Columns go to ZZ: a longer name, as AMK1, is no cell.)
const CELL = "\\$?[A-Za-z]{1,2}\\$?[1-9]\\d{0,5}";
// (B2:B is a range with no end: from B2 down, as far as the sheet's content goes. It is first: B2 alone reads before it.)
const AREA = `${CELL}:\\$?[A-Za-z]{1,2}|${CELL}(?::${CELL})?|\\$?[A-Za-z]{1,2}:\\$?[A-Za-z]{1,2}|\\$?[1-9]\\d{0,5}:\\$?[1-9]\\d{0,5}`;
const SHEET = "'(?:[^']|'')+'!|[A-Za-z_][A-Za-z0-9_.]*!";
/** A reference in a formula's text: an optional sheet ("Prices!", "'My sheet'!"), then a cell, a range, columns or rows. */
export const REF_SRC = `(${SHEET})?(${AREA})(?![A-Za-z0-9_.(!$])`;
/** Splits a formula's text: a text in quotes, a reference (groups 1 and 2), a name, a number, or one other character. */
const scan = () => new RegExp(`"(?:[^"]|"")*"?|${REF_SRC}|[A-Za-z_][A-Za-z0-9_.]*|\\d+(?:\\.\\d*)?(?:[eE][-+]?\\d+)?|[^]`, "g");

const SIMPLE_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;
/** A sheet's name as a formula writes it before "!". */
export const sheetRef = (name) => (SIMPLE_NAME.test(name) ? name : `'${name.replace(/'/g, "''")}'`) + "!";

function parsePart(s) {
  const m = /^(\$?)([A-Za-z]*)(\$?)(\d*)$/.exec(s);
  const c = m[2] ? colIndex(m[2]) : null,
    r = m[4] ? +m[4] - 1 : null;
  return { c, r, ac: c != null && !!m[1], ar: r != null && !!(c != null ? m[3] : m[1] || m[3]) };
}
/** A reference's parts: its sheet (null: the formula's own), and one corner or two, each a column, a row or both. */
export function parseArea(sheetText, area) {
  const quoted = sheetText?.[0] == "'";
  const sheet = sheetText ? (quoted ? sheetText.slice(1, -2).replace(/''/g, "'") : sheetText.slice(0, -1)) : null;
  const [a, b] = area.split(":");
  return { sheet, a: parsePart(a), b: b == null ? null : parsePart(b) };
}
const partText = (p) => (p.ac ? "$" : "") + (p.c == null ? "" : colName(p.c)) + (p.ar ? "$" : "") + (p.r == null ? "" : p.r + 1);
export const areaText = (p) => (p.sheet == null ? "" : sheetRef(p.sheet)) + partText(p.a) + (p.b ? ":" + partText(p.b) : "");

/** The cells a reference names: { r1, c1, r2, c2 }, open (whole columns or rows, or B2:B: it ends where the sheet's content ends). */
export function boxOf(p) {
  const b = p.b ?? p.a;
  const open = p.a.r == null || p.a.c == null || b.r == null;
  const r1 = p.a.r ?? 0,
    r2 = b.r ?? MAX_ROWS - 1,
    c1 = p.a.c ?? 0,
    c2 = b.c ?? MAX_COLS - 1;
  return { r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2), open };
}

/** A formula's text with each reference rewritten: `f(parts, text)` answers the new text, or nothing to keep it. */
export function mapRefs(src, f) {
  return src.replace(scan(), (m, sheet, area) => (area == null ? m : (f(parseArea(sheet, area), m) ?? m)));
}

/** Each reference in a formula's text: where it is (from, to) and its parts. */
export function refsIn(src) {
  const out = [],
    re = scan();
  for (let m = re.exec(src); m; m = re.exec(src))
    if (m[2] != null) out.push({ from: m.index, to: m.index + m[0].length, p: parseArea(m[1], m[2]) });
  return out;
}

/** A formula moved by rows and columns: each reference moves with it, except the parts held by $. */
export function shifted(raw, dr, dc) {
  if (!isFormula(raw) || (!dr && !dc)) return raw;
  return mapRefs(raw, (p) => {
    const move = (q) => {
      const r = q.r == null || q.ar ? q.r : q.r + dr,
        c = q.c == null || q.ac ? q.c : q.c + dc;
      return (r != null && (r < 0 || r >= MAX_ROWS)) || (c != null && (c < 0 || c >= MAX_COLS)) ? null : { ...q, r, c };
    };
    const a = move(p.a),
      b = p.b ? move(p.b) : null;
    return a && (!p.b || b) ? areaText({ sheet: p.sheet, a, b }) : "#REF!";
  });
}

/**
 * A formula after a block of cells moved (a cut, then its paste): each reference to cells that are all in the block
 * names their new place. `home`: the sheet of the formula's cell before the move, `now`: after it (names). `from`: the
 * block ({ name, r1, c1, r2, c2 }), `to`: its new sheet's name, (dr, dc): how far it went. A reference that stays
 * names its sheet, if the formula left that sheet.
 */
export function movedRefs(raw, home, now, from, to, dr, dc) {
  if (!isFormula(raw)) return raw;
  const same = (a, b) => a.toLowerCase() == b.toLowerCase();
  return mapRefs(raw, (p) => {
    const b = boxOf(p);
    const inside = same(p.sheet ?? home, from.name) && !b.open && b.r1 >= from.r1 && b.r2 <= from.r2 && b.c1 >= from.c1 && b.c2 <= from.c2;
    if (!inside) return p.sheet == null && !same(home, now) ? areaText({ ...p, sheet: home }) : undefined;
    const move = (q) => ({ ...q, r: q.r + dr, c: q.c + dc });
    return areaText({ sheet: same(to, now) ? null : to, a: move(p.a), b: p.b ? move(p.b) : null });
  });
}

const TWICE = new RegExp(`(${SHEET})(${CELL}):\\1(${CELL})(?![A-Za-z0-9_.(!$])`, "g");
/** A range that names its sheet at both ends (Prices!A1:Prices!B2) names it one time (Prices!A1:B2). */
export const oneSheet = (src) => (src.includes("!") ? src.replace(TWICE, "$1$2:$3") : src);

/** Whether a cell shows bold: its style says so, or it is a <th> that no style makes normal. */
export const isBold = (cell) =>
  !!cell && (/font-weight\s*:\s*(bold|[6-9]00)/i.test(cell.s) || (!!cell.h && !/font-weight\s*:\s*(normal|[1-5]00)/i.test(cell.s)));

/** A style's value of one property ("" if it has none). */
export const styleOf = (style, name) => new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`, "i").exec(style ?? "")?.[1].trim() ?? "";
/** A style with one property set, or taken off (no value). */
export function styleWith(style, name, value) {
  const rest = (style ?? "")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s && !new RegExp(`^${name}\\s*:`, "i").test(s));
  if (value) rest.push(`${name}: ${value}`);
  return rest.join("; ");
}
/** A cell's style with bold on or off. (A <th> is bold with no style: off is then "normal".) */
export const withBold = (style, on, head) => styleWith(style, "font-weight", on ? (head ? "" : "bold") : head ? "normal" : "");

/** A formula as the sheet keeps it: names and references in capitals, an open text and each open bracket closed. */
export function tidy(raw) {
  if (!isFormula(raw)) return raw.trim();
  raw = oneSheet(raw);
  let open = 0,
    quote = false;
  const s = raw.replace(scan(), (m, sheet, area) => {
    if (m[0] == '"') {
      quote = m.length < 2 || m.at(-1) != '"' || (m.match(/"/g).length & 1) == 1;
      return m;
    }
    if (area != null) return (sheet ?? "") + area.toUpperCase();
    if (m == "(") open++;
    else if (m == ")") open--;
    return /^[A-Za-z_]/.test(m) ? m.toUpperCase() : m;
  });
  return s.trimEnd() + (quote ? '"' : "") + ")".repeat(Math.max(0, open));
}

/**
 * The reference at a place in a formula's text with its $ turned one step: A1, $A$1, A$1, $A1. In a range, only the
 * end that the caret (or the selection, from `at` to `end`) is in; both ends if it holds both, or if `whole`. Answers the
 * new text and where the turned part is in it; null if no reference is there.
 */
export function cycleAbs(src, at, end = at, whole = false) {
  const hit = refsIn(src).findLast((x) => x.from <= at && at <= x.to);
  if (!hit) return null;
  const step = (q) => {
    if (q.c == null) return { ...q, ar: !q.ar };
    if (q.r == null) return { ...q, ac: !q.ac };
    const n = q.ac && q.ar ? 1 : !q.ac && q.ar ? 2 : q.ac && !q.ar ? 3 : 0;
    return { ...q, ac: n == 0 || n == 2, ar: n == 0 || n == 1 };
  };
  const p = hit.p,
    colon = hit.from + src.slice(hit.from, hit.to).lastIndexOf(":");
  // (Which end: the first, if the caret is before the colon.)
  const first = !p.b || whole || at <= colon,
    second = !!p.b && (whole || end > colon);
  const next = { sheet: p.sheet, a: first ? step(p.a) : p.a, b: second ? step(p.b) : p.b };
  const text = areaText(next),
    cut = text.lastIndexOf(":");
  const from = hit.from + (first ? 0 : cut + 1),
    to = hit.from + (second || !p.b ? text.length : cut);
  return { text: src.slice(0, hit.from) + text + src.slice(hit.to), from, to };
}

/**
 * Whether row 0 of a sheet is its header, on the screen and as the `<thead>` of each printed page: a cell of it is a
 * <th>, or it is a row of texts over numbers (in the first 40 rows and columns). A row of names over texts alone is
 * none. show(c): what a cell of row 0 shows; kind(c, r): a cell's kind ("num" for a number).
 */
export function isHeaderRow(rows, nc, cells, show, kind) {
  if (rows <= 1) return false;
  let text = false,
    typed = false;
  for (let c = 0; c < nc; c++) {
    if (cells.get(c)?.h) return true;
    if (kind(c, 0)) typed = true;
    else if (show(c)) text = true;
  }
  if (!text || typed) return false;
  for (let r = 1; r < Math.min(rows, 40); r++) for (let c = 0; c < Math.min(nc, 40); c++) if (kind(c, r) == "num") return true;
  return false;
}
