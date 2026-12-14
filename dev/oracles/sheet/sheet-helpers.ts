// What the Sheet oracle's laws share: the spreadsheet's page API on Erga's own operations (as the editor and an
// agent's call_edit apply them), the page read back as a grid reads it, and a small model of a book: sheets of cells,
// each a text or a formula with one reference, which follows the rows, columns and sheets by a few plain rules.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { applyChanges, changesOf } from "../../../contracts/page/ops.ts";

export type Edit = readonly [string, Record<string, unknown>];
type Api = { apply(html: string, edit: string, input: unknown): unknown };
const api = (await import("../../../templates/shared/sheet/api.js" as string)).default as Api;
const core = (await import("../../../templates/shared/sheet/core.js" as string)) as {
  K(r: number, c: number): number;
  a1(r: number, c: number): string;
  colIndex(name: string): number;
  colName(c: number): string;
  tabPlace(text: string | undefined): number;
  byPlace(a: number, b: number): number;
};
export const { a1, colName } = core;

/** The spreadsheet template's own page: one sheet of 31 empty rows of 12 cells. */
export const PAGE = readFileSync(join(import.meta.dir, "../../../templates/spreadsheet/index.html"), "utf8");

/** The changes of one edit to a page, as Erga plans them; null if the page's API refuses it. */
function changes(html: string, [edit, input]: Edit) {
  const r = changesOf(html, edit, api.apply(html, edit, input));
  return "refused" in r ? null : r.changes;
}
/** A page after edits, one after the other. An edit that the API refuses changes nothing. */
export function edited(html: string, ...edits: Edit[]) {
  for (const e of edits) {
    const c = changes(html, e);
    if (c) html = applyChanges(html, c);
  }
  return html;
}
/** A page after two people's edits of the same moment. Two insertions at one place stay both: `first` says whose comes first. */
export function merged(html: string, a: Edit, b: Edit, first: "a" | "b") {
  const [x, y] = first == "a" ? [changes(html, a), changes(html, b)] : [changes(html, b), changes(html, a)];
  return applyChanges(html, [...(x ?? []), ...(y ?? [])]);
}

export type Cell = { t: string; s: string; h: boolean; f: string };
export type Freeze = [rows: number, columns: number];
export type Sheet = { name: string; cells: Map<number, Cell>; widths: Map<number, number>; formats: Map<number, string>; freeze: Freeze };
export type Book = { sheets: Sheet[] };
const unesc = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

/** The page's sheets as a grid reads them (templates/shared/sheet.js, readSheet): the book that sheet/undo.js works on. */
export function bookOf(html: string): Book {
  const sheets: Sheet[] = [],
    places: number[] = [];
  for (const [, open, inner] of html.matchAll(/<table\b([^>]*\bclass="sheet"[^>]*)>([^]*?)<\/table>/g)) {
    const cells = new Map<number, Cell>();
    [...inner.matchAll(/<tr[^>]*>([^]*?)<\/tr>/g)].forEach((row, r) =>
      [...row[1].matchAll(/<(td|th)\b([^>]*)>([^]*?)<\/\1>/g)].forEach((cell, c) => {
        // (A cell's text is what follows its mark; of more marks, the last of those that know the fewest edits of rows.)
        const marks = [...cell[3].matchAll(/<!--\d+(?:\.(\d+))?-->/g)];
        const at = marks.reduce((best, m, k) => (+(m[1] ?? 0) <= +(marks[best][1] ?? 0) ? k : best), 0);
        const text = marks.length ? cell[3].slice(marks[at].index + marks[at][0].length, marks[at + 1]?.index) : cell[3];
        const t = unesc(text.replace(/<[^>]*>/g, "")).trim();
        const s = unesc(/\sstyle="([^"]*)"/.exec(cell[2])?.[1] ?? "");
        const f = unesc(/\sdata-format="([^"]*)"/.exec(cell[2])?.[1] ?? "");
        if (t || s || f || cell[1] == "th") cells.set(core.K(r, c), { t, s, h: cell[1] == "th", f });
      })
    );
    const widths = new Map<number, number>();
    for (const m of (/\sdata-widths="([^"]*)"/.exec(open)?.[1] ?? "").matchAll(/([A-Z]{1,2}):(\d+)/g))
      widths.set(core.colIndex(m[1]), +m[2]);
    const formats = new Map<number, string>();
    for (const m of unesc(/\sdata-formats="([^"]*)"/.exec(open)?.[1] ?? "").matchAll(/([A-Z]{1,2}):([^;]+)/g))
      formats.set(core.colIndex(m[1]), m[2].trim());
    const fz = /\sdata-freeze="(\d+) (\d+)"/.exec(open);
    sheets.push({
      name: unesc(/\sdata-name="([^"]*)"/.exec(open)?.[1] ?? ""),
      cells,
      widths,
      formats,
      freeze: fz ? [+fz[1], +fz[2]] : [0, 0],
    });
    places.push(core.tabPlace(/\sdata-order="([^"]*)"/.exec(open)?.[1]));
  }
  // (The tabs' order: the tables' order in the page, or their data-order where an edit moved a sheet.)
  return {
    sheets: sheets
      .map((s, i) => [s, places[i]] as const)
      .sort((a, b) => core.byPlace(a[1], b[1]))
      .map((x) => x[0]),
  };
}

/**
 * What a page shows of its sheets, for a comparison: each sheet's name, its cells with a text or a look ("7 {font-weight:
 * bold} [0.00]": the text, the style, the cell's own format), its columns' widths and formats ("B": 160, "B format": "0%"),
 * and the rows and columns that stay in place, if any ("freeze": "1 0").
 */
export type Shown = [name: string, cells: Record<string, string>, columns: Record<string, number | string>][];
const cellShown = (text: string, style: string, format: string) => text + (style ? ` {${style}}` : "") + (format ? ` [${format}]` : "");
const columnsShown = (widths: Map<number, number>, formats: Map<number, string>, freeze: Freeze) =>
  Object.fromEntries([
    ...(freeze[0] + freeze[1] ? [["freeze", freeze.join(" ")] as const] : []),
    ...[...widths].sort((x, y) => x[0] - y[0]).map(([c, px]) => [colName(c), px] as const),
    ...[...formats].sort((x, y) => x[0] - y[0]).map(([c, f]) => [`${colName(c)} format`, f] as const),
  ]);
export function shownOf(html: string): Shown {
  return bookOf(html).sheets.map((s) => [
    s.name,
    Object.fromEntries(
      [...s.cells].sort((x, y) => x[0] - y[0]).map(([k, cell]) => [a1(Math.floor(k / 1024), k % 1024), cellShown(cell.t, cell.s, cell.f)])
    ),
    columnsShown(s.widths, s.formats, s.freeze),
  ]);
}

// ------------------------------------------------------------------ the model

/**
 * A cell of the model: a text, or a formula with one reference: `pre` + the reference + `post` ("=SUM(" "B2:B4" ")").
 * The reference: a cell, or a block of cells (r2, c2), in the formula's own sheet or in the one named; null when its
 * cells went (#REF!). A block with no last row (r2 is Infinity) is written "B2:C": from its first row down.
 */
export type Ref = { sheet: string | null; r: number; c: number; r2: number; c2: number; block: boolean; abs: boolean };
export type MCell = { text: string; style: string; format: string; f?: { pre: string; ref: Ref | null; post: string } };
export type MSheet = { name: string; cells: Map<string, MCell>; widths: Map<number, number>; formats: Map<number, string>; freeze: Freeze };
export const sheetOf = (name: string): MSheet => ({ name, cells: new Map(), widths: new Map(), formats: new Map(), freeze: [0, 0] });
export type Model = MSheet[];

const at = (r: number, c: number) => `${r},${c}`;
const refText = (x: Ref) => {
  const one = (r: number, c: number) => (x.abs ? `$${colName(c)}$${r + 1}` : a1(r, c));
  return (
    (x.sheet == null ? "" : `${x.sheet}!`) + one(x.r, x.c) + (!x.block ? "" : ":" + (x.r2 == Infinity ? colName(x.c2) : one(x.r2, x.c2)))
  );
};
const textOf = (cell: MCell) => (cell.f ? cell.f.pre + (cell.f.ref ? refText(cell.f.ref) : "#REF!") + cell.f.post : cell.text);

export const modelOf = (): Model => [sheetOf("Sheet1")];
export function shownModel(m: Model): Shown {
  return m.map((s) => {
    const cells = [...s.cells]
      .map(([k, cell]) => ({ r: +k.split(",")[0], c: +k.split(",")[1], cell }))
      .filter((x) => textOf(x.cell) || x.cell.style || x.cell.format)
      .sort((x, y) => x.r - y.r || x.c - y.c);
    return [
      s.name,
      Object.fromEntries(cells.map((x) => [a1(x.r, x.c), cellShown(textOf(x.cell), x.cell.style, x.cell.format)])),
      columnsShown(s.widths, s.formats, s.freeze),
    ];
  });
}

/** Writes a cell: a text ("" empties it; the look stays) or a formula; with a style or a format ("": none), that too. */
export function setCell(s: MSheet, r: number, c: number, v: { text: string; f?: MCell["f"] }, style?: string, format?: string) {
  const old = s.cells.get(at(r, c));
  if (!old && !v.text && !v.f && !style && !format) return;
  s.cells.set(at(r, c), {
    text: v.text,
    f: v.f && { ...v.f, ref: v.f.ref && { ...v.f.ref } },
    style: style ?? old?.style ?? "",
    format: format ?? old?.format ?? "",
  });
}
/**
 * A format for a block of cells (format "": none), or for whole columns (rows null): the columns' own, and each cell
 * there loses its own.
 */
export function setFormat(s: MSheet, rows: [number, number] | null, c1: number, c2: number, format: string) {
  if (rows) {
    for (let r = rows[0]; r <= rows[1]; r++)
      for (let c = c1; c <= c2; c++) {
        const old = s.cells.get(at(r, c));
        if (old) old.format = format;
        else if (format) s.cells.set(at(r, c), { text: "", style: "", format });
      }
    return;
  }
  for (let c = c1; c <= c2; c++) format ? s.formats.set(c, format) : s.formats.delete(c);
  for (const [k, cell] of s.cells) if (+k.split(",")[1] >= c1 && +k.split(",")[1] <= c2) cell.format = "";
}

/**
 * Lines of a sheet come or go: `n` rows (rows true) or columns before line `from` (n > 0), or -n of them from line
 * `from` on (n < 0). The cells move, the widths and formats with columns, and every reference to the sheet follows: one whose cells
 * all went is lost, and a block keeps the cells that stay. Of the lines that stay in place (the freeze), a new one among
 * them is one more, and each that goes is one fewer.
 */
export function reshape(m: Model, sheet: MSheet, rows: boolean, from: number, n: number) {
  const end = from - n;
  const line = (x: number) => (n > 0 ? (x >= from ? x + n : x) : x < from ? x : x >= end ? x + n : null);
  const cells = new Map<string, MCell>();
  for (const [k, cell] of sheet.cells) {
    const [r, c] = k.split(",").map(Number);
    const to = line(rows ? r : c);
    if (to != null) cells.set(rows ? at(to, c) : at(r, to), cell);
  }
  sheet.cells = cells;
  const columns = <V>(map: Map<number, V>) =>
    new Map([...map].flatMap(([c, v]) => ((to) => (to == null ? [] : [[to, v] as const]))(line(c))));
  if (!rows) [sheet.widths, sheet.formats] = [columns(sheet.widths), columns(sheet.formats)];
  const held = sheet.freeze[rows ? 0 : 1];
  if (from < held) sheet.freeze[rows ? 0 : 1] = n > 0 ? held + n : held - (Math.min(held, end) - from);
  for (const s of m)
    for (const cell of s.cells.values()) {
      const x = cell.f?.ref;
      if (!x || (x.sheet ?? s.name).toLowerCase() != sheet.name.toLowerCase()) continue;
      const [lo, hi] = rows ? [x.r, x.block ? x.r2 : x.r] : [x.c, x.block ? x.c2 : x.c];
      // (The first line that stays, and the last one.)
      let lo2 = lo,
        hi2 = hi;
      if (n > 0) [lo2, hi2] = [line(lo)!, line(hi)!];
      else {
        while (lo2 <= hi && line(lo2) == null) lo2++;
        while (hi2 >= lo && line(hi2) == null) hi2--;
        if (lo2 > hi2) {
          cell.f!.ref = null;
          continue;
        }
        [lo2, hi2] = [line(lo2)!, line(hi2)!];
      }
      if (rows) [x.r, x.r2] = [lo2, x.block ? hi2 : x.r2];
      else [x.c, x.c2] = [lo2, x.block ? hi2 : x.c2];
    }
}
/**
 * The rows from `from` on in another order: `order` has their numbers (from 1) as they come then. Each row's cells
 * move whole, with their looks. A formula's reference moves with it as a copy's does: one not held by $ names the
 * cell as far from the formula as before, and is lost if that is off the sheet. No other formula follows the rows.
 */
export function sortRows(sheet: MSheet, from: number, order: number[]) {
  const rows = order.map((n) => [...sheet.cells].filter(([k]) => +k.split(",")[0] == n - 1));
  for (const row of rows) for (const [k] of row) sheet.cells.delete(k);
  rows.forEach((row, i) => {
    for (const [k, cell] of row) {
      const [r, c] = k.split(",").map(Number),
        d = from + i - r,
        x = cell.f?.ref;
      if (x && !x.abs) {
        if (x.r + d < 0) cell.f!.ref = null;
        else [x.r, x.r2] = [x.r + d, x.r2 + d];
      }
      sheet.cells.set(at(from + i, c), cell);
    }
  });
}
/** A sheet goes: every reference that names it is lost. */
export function dropSheet(m: Model, sheet: MSheet) {
  m.splice(m.indexOf(sheet), 1);
  for (const s of m)
    for (const cell of s.cells.values()) if (cell.f?.ref?.sheet?.toLowerCase() == sheet.name.toLowerCase()) cell.f.ref = null;
}
/** A sheet gets another name: every reference that names it follows. */
export function renameSheet(m: Model, sheet: MSheet, name: string) {
  for (const s of m)
    for (const cell of s.cells.values()) if (cell.f?.ref?.sheet?.toLowerCase() == sheet.name.toLowerCase()) cell.f.ref.sheet = name;
  sheet.name = name;
}

// ------------------------------------------------------------------ what histories write

export const TEXTS = ["a", "7", "$4.50", "two words", "<b> & co", "15%", ""] as const;
/** A cell's value from a history's numbers: a text (pick under 7), or a formula with a reference to (r, c), a block from there, or the same in another sheet. */
export function valueOf(m: Model, pick: number, r: number, c: number, other: number): { text: string; f?: MCell["f"] } {
  if (pick < TEXTS.length) return { text: TEXTS[pick] };
  // 0: cell, 1: block, 2: $cell, 3: cell of another sheet, 4: block of another sheet, 5: block with no last row
  const kind = pick - TEXTS.length;
  const block = kind == 1 || kind >= 4,
    sheet = kind == 3 || kind == 4 ? m[other % m.length].name : null;
  const ref: Ref = { sheet, r, c, r2: kind == 5 ? Infinity : r + (block ? 2 : 0), c2: c + (block ? 1 : 0), block, abs: kind == 2 };
  return { text: "", f: block ? { pre: "=SUM(", ref, post: ")" } : { pre: "=", ref, post: "*2" } };
}
export const PICKS = TEXTS.length + 6;
/** A value as the page's API takes it. */
export const inputOf = (v: { text: string; f?: MCell["f"] }) => (v.f ? textOf({ text: "", style: "", format: "", f: v.f }) : v.text);
