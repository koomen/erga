// A spreadsheet's edits (templates/shared/sheet/api.js and its book.js, which each spreadsheet's api.js imports) against a small model of a book (sheet-helpers.ts).
//
//   - sheet.api-edits: one person's edits, one after the other, leave the page with the cells, formulas, widths and
//     sheets that the model has: cells move with their rows and columns, and each formula's reference follows. The
//     rows and columns that stay in place (freeze) follow the lines among them; sorted rows move whole, and their
//     formulas' references as a copy's do.
//   - sheet.api-two-people: two people's edits of the same moment (one types cells; the other types other cells, or
//     puts in or takes out rows or columns, or gives cells or columns a format) merge to the same page whichever comes first: the one that the model has
//     after the one edit and then the other. What was typed into a line that the other took out goes with it.
//
// Limits: the two people's cells are inside the sheet's first rows and columns (its padding), which the page has from
// the start. A value that goes in with a new row far outside can land beside its place (api.js, the second Trap).

import { Arbitrary, Schema } from "effect";
import { defineOracle, differs, pass } from "../index.ts";
import {
  type Edit,
  type Model,
  PAGE,
  PICKS,
  type Shown,
  colName,
  a1,
  dropSheet,
  edited,
  inputOf,
  merged,
  modelOf,
  renameSheet,
  reshape,
  setCell,
  setFormat,
  sheetOf,
  shownModel,
  shownOf,
  sortRows,
  valueOf,
} from "./sheet-helpers.ts";

const int = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }));
const CellSchema = Schema.Struct({ r: int(0, 7), c: int(0, 5), pick: int(0, PICKS - 1), fr: int(0, 7), fc: int(0, 5), look: int(0, 5) });
const OpSchema = Schema.Struct({
  kind: Schema.Literals([
    "set",
    "set",
    "set",
    "rows",
    "cols",
    "width",
    "format",
    "freeze",
    "sort",
    "add",
    "del",
    "rename",
    "move",
    "copy",
    "tidy",
  ]),
  sheet: int(0, 3),
  cells: Schema.Array(CellSchema).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  at: int(0, 8),
  n: int(1, 2),
  out: Schema.Boolean,
  px: int(0, 300),
});
type Op = typeof OpSchema.Type;
const LOOKS = [undefined, undefined, undefined, undefined, "font-weight: bold", ""] as const;
/** The formats of a history: `px` picks one ("": the format goes). */
const FORMATS = ["0.00", "$#,##0.00", "0%", "mmm d", "general", ""] as const;

/** The orders of a sort of two rows, and of three: `px` picks one. */
const ORDERS = [
  [[1, 0]],
  [
    [2, 0, 1],
    [1, 2, 0],
    [0, 2, 1],
    [2, 1, 0],
    [1, 0, 2],
  ],
];

/** The edits of the sheets' list: the two people's law has one sheet. */
const SHEETS = ["add", "del", "rename", "move", "copy"];

/** One step of a history, on the model and as the page's edit. Null: the page refuses it (a spreadsheet keeps one sheet). */
function step(m: Model, op: Op, count: { n: number }): Edit | null {
  const s = m[op.sheet % m.length];
  if (op.kind == "set") {
    const cells: Record<string, unknown> = {};
    // (A cell that the list names two times takes the last one.)
    for (const x of op.cells.filter((x, i) => !op.cells.slice(i + 1).some((y) => y.r == x.r && y.c == x.c))) {
      const v = valueOf(m, x.pick, x.fr, x.fc, op.sheet + 1),
        look = LOOKS[x.look];
      setCell(s, x.r, x.c, v, look);
      cells[a1(x.r, x.c)] = look === undefined ? inputOf(v) : { value: inputOf(v), style: look };
    }
    return ["set_cells", { sheet: s.name, cells }];
  }
  if (op.kind == "rows" || op.kind == "cols") {
    const rows = op.kind == "rows",
      from = rows ? op.at : Math.min(op.at, 5);
    reshape(m, s, rows, from, op.out ? -op.n : op.n);
    return rows
      ? [op.out ? "delete_rows" : "insert_rows", { sheet: s.name, [op.out ? "row" : "before"]: from + 1, count: op.n }]
      : [op.out ? "delete_columns" : "insert_columns", { sheet: s.name, [op.out ? "column" : "before"]: colName(from), count: op.n }];
  }
  if (op.kind == "width") {
    const c = Math.min(op.at, 5),
      px = op.px < 20 ? null : op.px;
    px == null ? s.widths.delete(c) : s.widths.set(c, px);
    return [
      "set_column_width",
      op.out ? { sheet: s.name, column: colName(c), width: px } : { sheet: s.name, widths: { [colName(c)]: px } },
    ];
  }
  if (op.kind == "format") {
    // Whole columns (out), or a block of cells from the first cell of the list: by `range`, or as one of `formats`.
    const { r, c } = op.cells[0],
      format = FORMATS[op.px % FORMATS.length],
      c2 = Math.min(c + op.n - 1, 5);
    setFormat(s, op.out ? null : [r, r + (op.at % 3)], c, c2, format);
    const range = op.out ? `${colName(c)}:${colName(c2)}` : `${a1(r, c)}:${a1(r + (op.at % 3), c2)}`;
    return [
      "set_format",
      op.at % 2 ? { sheet: s.name, formats: { [range]: format || null } } : { sheet: s.name, range, format: format || null },
    ];
  }
  if (op.kind == "freeze") {
    // Rows and columns, or (out) the rows alone: the columns stay as they are.
    const rows = op.at % 4,
      columns = op.n - 1;
    s.freeze = [rows, op.out ? s.freeze[1] : columns];
    return ["set_freeze", op.out ? { sheet: s.name, rows } : { sheet: s.name, rows, columns }];
  }
  if (op.kind == "sort") {
    const orders = ORDERS[op.n - 1],
      order = orders[op.px % orders.length].map((i) => op.at + 1 + i);
    sortRows(s, op.at, order);
    return ["sort_rows", { sheet: s.name, row: op.at + 1, order }];
  }
  if (op.kind == "add") {
    const name = `S${++count.n}`,
      before = op.out ? s.name : null;
    m.splice(before ? m.indexOf(s) : m.length, 0, sheetOf(name));
    return ["add_sheet", before ? { name, before } : { name }];
  }
  if (op.kind == "copy") {
    // (A copy of a sheet: its cells with their looks, its widths, its formats and its frozen lines, under a new name.)
    const name = `S${++count.n}`,
      before = op.out ? m[op.at % m.length].name : null,
      copy = sheetOf(name);
    for (const [k, c] of s.cells) copy.cells.set(k, { ...c, f: c.f && { ...c.f, ref: c.f.ref && { ...c.f.ref } } });
    copy.widths = new Map(s.widths);
    copy.formats = new Map(s.formats);
    copy.freeze = [...s.freeze];
    m.splice(before ? m.findIndex((x) => x.name == before) : m.length, 0, copy);
    return ["add_sheet", before ? { name, copy: s.name, before } : { name, copy: s.name }];
  }
  if (op.kind == "move") {
    // (A sheet goes before another one, or after the last. Where it is there already, the page refuses.)
    const next = op.out ? m[op.at % m.length] : null,
      was = m.indexOf(s);
    if (next == s) return null;
    m.splice(was, 1);
    const to = next ? m.indexOf(next) : m.length;
    m.splice(to, 0, s);
    return to == was ? null : ["move_sheet", next ? { sheet: s.name, before: next.name } : { sheet: s.name }];
  }
  if (op.kind == "del") {
    if (m.length < 2) return null;
    dropSheet(m, s);
    return ["delete_sheet", { sheet: s.name }];
  }
  if (op.kind == "rename") {
    const old = s.name;
    renameSheet(m, s, `R${++count.n}`);
    return ["rename_sheet", { sheet: old, name: s.name }];
  }
  return ["tidy", { marks: op.out }];
}

const HistorySchema = Schema.Struct({ ops: Schema.Array(OpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(7)) });
type History = typeof HistorySchema.Type;
const cell = (r: number, c: number, pick: number, fr = 0, fc = 0, look = 0) => ({ r, c, pick, fr, fc, look });
const op = (kind: Op["kind"], o: Partial<Op> = {}): Op => ({
  kind,
  sheet: 0,
  cells: [cell(0, 0, 0)],
  at: 0,
  n: 1,
  out: false,
  px: 0,
  ...o,
});
/** A sheet with a text, a formula on a block and one on a cell; then a second sheet with a formula that reads the first. */
const START = [
  op("set", { cells: [cell(0, 0, 1), cell(1, 1, 8, 1, 0), cell(4, 2, 7, 3, 1, 4)] }),
  op("add"),
  op("set", { sheet: 1, cells: [cell(0, 0, 10, 1, 1), cell(2, 2, 11, 2, 0)] }),
];

defineOracle<History, History, Shown>({
  id: "sheet.api-edits",
  owns: ["templates/shared/sheet/api.js", "templates/shared/sheet/book.js"],
  law: {
    id: "edits-follow-the-model",
    statement:
      "After one person's edits of a spreadsheet, one after the other (cells, rows, columns, widths, formats, freeze, sort, sheets and their copies and their order, tidy), the page has the cells, the widths, the formats, the frozen lines and the sheets, in the tabs' order, that a small model has: cells move with their rows and columns, a formula's reference follows them, and one whose cells all went is #REF!; the frozen lines count the lines that come and go among them; sorted rows move whole, with their looks, and a formula's reference moves with it as a copy's does.",
    authority: "templates/shared/sheet/api.js",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  histories: {
    fixedSeeds: [0, 1, 2],
    runs: 40,
    fixed: [
      {
        name: "rows-in-and-out",
        history: { ops: [...START, op("rows", { at: 1, n: 2 }), op("rows", { at: 3, out: true }), op("tidy", { out: true })] },
      },
      {
        name: "columns-in-and-out-with-widths",
        history: { ops: [...START, op("width", { at: 2, px: 160 }), op("cols", { at: 1 }), op("cols", { at: 0, n: 2, out: true })] },
      },
      {
        name: "a-sheet-renamed-and-one-deleted",
        history: { ops: [...START, op("rename"), op("add", { out: true }), op("del", { sheet: 2 }), op("del", { sheet: 0 })] },
      },
      {
        // (A copy has the sheet's cells, looks, widths, formats and frozen lines; a sheet that moves keeps its cells;
        // a new sheet among moved ones has its place; a sheet that goes leaves the others' order.)
        name: "a-sheet-copied-and-sheets-moved",
        history: {
          ops: [
            ...START,
            op("width", { at: 1, px: 160 }),
            op("format", { cells: [cell(0, 1, 0)], out: true, px: 1 }),
            op("freeze", { at: 1 }),
            op("copy", { out: true, at: 1 }),
            op("move"),
            op("set", { sheet: 2, cells: [cell(3, 3, 3)] }),
            op("add", { sheet: 1, out: true }),
            op("move", { sheet: 3, out: true, at: 0 }),
            // (The new sheet goes: the copy, with its looks, stays to the end.)
            op("del", { sheet: 2 }),
            op("copy", { sheet: 2 }),
            op("move", { sheet: 0, out: true, at: 2 }),
          ],
        },
      },
      {
        name: "the-last-sheet-stays",
        history: { ops: [op("del"), op("set", { cells: [cell(2, 2, 2, 0, 0, 4)] }), op("set", { cells: [cell(2, 2, 6, 0, 0, 5)] })] },
      },
      {
        // (A column's format goes with its column; a block's cells keep theirs through rows; a column's format takes a cell's own away, and no format takes the column's off.)
        name: "formats-of-cells-and-columns",
        history: {
          ops: [
            ...START,
            op("format", { cells: [cell(1, 1, 0)], at: 1, n: 2, px: 1 }),
            op("format", { cells: [cell(0, 3, 0)], out: true, px: 2 }),
            op("cols", { at: 1 }),
            op("rows", { at: 0 }),
            op("format", { cells: [cell(0, 2, 0)], out: true, n: 1, px: 3 }),
            op("format", { cells: [cell(2, 3, 0)], at: 2, px: 5 }),
            op("cols", { at: 4, out: true }),
            op("format", { cells: [cell(0, 0, 0)], out: true, n: 1, px: 0 }),
            op("format", { cells: [cell(0, 2, 0)], out: true, n: 1, px: 5 }),
          ],
        },
      },
      {
        // (Frozen lines count the lines that come and go among them; the rows alone leave the columns.)
        name: "frozen-lines-with-rows-and-columns-in-and-out",
        history: {
          ops: [
            ...START,
            op("freeze", { at: 2, n: 2 }),
            op("rows", { at: 0 }),
            op("rows", { at: 1, n: 2, out: true }),
            op("cols", { at: 1 }),
            op("freeze", { at: 3, out: true }),
          ],
        },
      },
      {
        // (No frozen line is no attribute; a frozen column that goes is one fewer.)
        name: "frozen-lines-taken-off",
        history: {
          ops: [
            ...START,
            op("freeze", { at: 1, n: 2 }),
            op("cols", { at: 0, out: true }),
            op("freeze", { at: 0, out: true }),
            op("set", { cells: [cell(0, 0, 2)] }),
          ],
        },
      },
      {
        // (A formula goes with its row, and reads as far from itself as before; one held by $ reads the same cell;
        // one that would read over the sheet's top is #REF!. A look goes with its cell.)
        name: "rows-sorted-with-their-formulas-and-looks",
        history: {
          ops: [
            ...START,
            op("set", { cells: [cell(1, 3, 7, 0, 0), cell(2, 4, 9, 0, 0), cell(2, 0, 3, 0, 0, 4)] }),
            op("format", { cells: [cell(2, 0, 0)], at: 0, n: 1, px: 1 }),
            op("sort", { at: 0, n: 2, px: 0 }),
            op("sort", { at: 3, n: 1 }),
            op("sort", { at: 1, n: 2, px: 3 }),
            op("sort", { at: 7, n: 2, px: 1 }),
          ],
        },
      },
      {
        // (A range with no last row, =SUM(A3:B): rows that go over its first row leave it at the first row that
        // stays; rows that come above move it down; a column that goes takes its part; a sort moves it with its row.)
        name: "a-range-with-no-end-through-rows-columns-and-a-sort",
        history: {
          ops: [
            ...START,
            op("set", { cells: [cell(0, 3, 12, 2, 0), cell(6, 3, 12, 6, 1)] }),
            op("rows", { at: 1, n: 3, out: true }),
            op("rows", { at: 0, n: 2 }),
            op("cols", { at: 0, out: true }),
            op("sort", { at: 2, n: 2, px: 0 }),
            op("cols", { at: 0, out: true }),
          ],
        },
      },
      {
        name: "a-width-for-columns-and-back",
        history: { ops: [op("width", { at: 1, px: 90, out: true }), op("width", { at: 1, px: 0 }), op("width", { at: 3, px: 44 })] },
      },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const m = modelOf(),
          count = { n: 1 };
        let html = PAGE;
        for (const x of h.ops) {
          const e = step(m, x, count);
          if (e) html = edited(html, e);
        }
        observe("page", shownOf(html));
      },
    },
  ],
  model: (h) => {
    const m = modelOf(),
      count = { n: 1 };
    for (const x of h.ops) step(m, x, count);
    return shownModel(m);
  },
  check: (_h, trace, expected) =>
    differs("edits-follow-the-model", "page", trace.find((o) => o.checkpoint === "page")?.value, expected) ?? pass,
});

const PairSchema = Schema.Struct({
  start: Schema.Array(OpSchema).check(Schema.isMaxLength(3)),
  typed: Schema.Array(CellSchema).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  other: OpSchema,
});
type Pair = typeof PairSchema.Type;
/** The second person's edit: other cells than the first person's, or rows, columns, a width, a format or the freeze of the same sheet. */
function otherOf(h: Pair): Op {
  const kind = ["set", "rows", "cols", "width", "format", "freeze", "sort"].includes(h.other.kind) ? h.other.kind : "rows";
  const mine = new Set(h.typed.map((x) => `${x.r},${x.c}`));
  const cells = kind == "format" ? h.other.cells : h.other.cells.filter((x) => !mine.has(`${x.r},${x.c}`));
  return { ...h.other, kind: kind == "set" && !cells.length ? "rows" : kind, cells, sheet: 0 };
}

/**
 * The first person's cells. Beside a format they are texts with no look (the law's second limit); beside a sort they
 * are in other rows than the sorted ones (its third).
 */
function typedOf(h: Pair) {
  const o = otherOf(h);
  if (o.kind == "format") return h.typed.map((x) => ({ ...x, look: 0 }));
  if (o.kind != "sort") return h.typed;
  const out = (r: number) => (r < o.at || r > o.at + o.n ? r : o.at ? (r - o.at) % o.at : r + o.n + 1);
  return h.typed.map((x) => ({ ...x, r: out(x.r) }));
}

defineOracle<Pair, Pair, Shown>({
  id: "sheet.api-two-people",
  owns: ["templates/shared/sheet/api.js", "templates/shared/sheet/book.js"],
  law: {
    id: "two-people-merge-to-the-model",
    statement:
      "Two people's edits of a spreadsheet at the same moment, one who types cells and one who types other cells, puts in or takes out rows or columns, gives cells (also the typed ones) or columns a format, freezes rows or columns, or sorts other rows, merge to the same page whichever comes first, and after the grid's tidy it is the page of the one edit and then the other: each typed cell is in its row and column, a typed formula's reference follows the other's rows and columns, and what was typed into a line that the other took out goes with the line.",
    authority: "templates/shared/sheet/api.js",
    limits: [
      "Both people's cells are inside the sheet's padding (its first rows and columns).",
      "One person writes a cell's text and its look in one edit (a paste with a style) and the other gives that cell a look at the same moment: the first writes the cell's tag again, and the other's attribute lands in the cell's text. The law has a typed text beside a format, not a text with a look.",
      "One person sorts rows and the other types into one of those rows at the same moment: the page has no move, so the typed text stays in the cell's place and the row that the sort put there takes it. The law has the typed cells in other rows.",
    ],
  },
  arbitrary: Arbitrary.schema(PairSchema),
  histories: {
    fixedSeeds: [0, 1, 2],
    runs: 40,
    fixed: [
      {
        name: "a-formula-typed-while-a-row-comes-above",
        history: { start: START, typed: [cell(5, 3, 7, 4, 2)], other: op("rows", { at: 1, n: 2 }) },
      },
      {
        name: "typed-into-a-row-that-the-other-takes-out",
        history: { start: START, typed: [cell(1, 0, 0), cell(3, 4, 8, 4, 2)], other: op("rows", { at: 1, n: 1, out: true }) },
      },
      {
        name: "typed-right-of-a-column-that-goes",
        history: { start: START, typed: [cell(0, 4, 2), cell(2, 5, 9, 4, 2)], other: op("cols", { at: 1, n: 2, out: true }) },
      },
      {
        name: "a-format-for-the-cell-that-the-other-types",
        history: {
          start: START,
          typed: [cell(1, 1, 1), cell(2, 2, 2, 0, 0, 4)],
          other: op("format", { cells: [cell(1, 1, 0)], at: 1, n: 2, px: 1 }),
        },
      },
      {
        name: "rows-frozen-while-the-other-types-in-them",
        history: { start: START, typed: [cell(0, 1, 2), cell(1, 0, 7, 4, 2)], other: op("freeze", { at: 2, n: 2 }) },
      },
      {
        name: "rows-sorted-while-the-other-types-beside-them",
        history: { start: START, typed: [cell(1, 0, 1), cell(6, 1, 7, 1, 1)], other: op("sort", { at: 0, n: 2, px: 0 }) },
      },
      {
        name: "each-in-a-cell-of-their-own",
        history: { start: START, typed: [cell(6, 1, 3)], other: op("set", { cells: [cell(6, 2, 4, 0, 0, 4)] }) },
      },
      // (Three that random histories found, 2026-12-13: the typed cell was in the new column, its formula did not
      // follow the new row, and the cell stayed as a row of its own.)
      {
        name: "a-look-typed-while-a-column-comes-before",
        history: { start: [], typed: [cell(0, 3, 0, 0, 0, 4)], other: op("cols", { at: 3 }) },
      },
      {
        name: "typed-over-a-formula-while-a-row-comes-above",
        history: { start: [op("set", { cells: [cell(3, 0, 7, 1, 0)] })], typed: [cell(3, 0, 7, 1, 1)], other: op("rows") },
      },
      {
        name: "a-look-typed-into-a-row-that-goes",
        history: { start: [], typed: [cell(2, 1, 0, 0, 0, 4)], other: op("rows", { at: 2, out: true }) },
      },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const m = modelOf(),
          count = { n: 1 };
        let html = PAGE;
        for (const x of h.start) {
          const e = step(m, { ...x, sheet: 0, kind: SHEETS.includes(x.kind) ? "set" : x.kind }, count);
          if (e) html = edited(html, e);
        }
        const a = step(m, op("set", { cells: typedOf(h) }), count)!,
          b = step(m, otherOf(h), count)!;
        for (const first of ["a", "b"] as const) observe(first, shownOf(edited(merged(html, a, b, first), ["tidy", {}])));
      },
    },
  ],
  model: (h) => {
    const m = modelOf(),
      count = { n: 1 };
    for (const x of h.start) step(m, { ...x, sheet: 0, kind: SHEETS.includes(x.kind) ? "set" : x.kind }, count);
    step(m, op("set", { cells: typedOf(h) }), count);
    step(m, otherOf(h), count);
    return shownModel(m);
  },
  check: (_h, trace, expected) =>
    differs("two-people-merge-to-the-model", "a", trace.find((o) => o.checkpoint === "a")?.value, expected) ??
    differs("two-people-merge-to-the-model", "b", trace.find((o) => o.checkpoint === "b")?.value, expected) ??
    pass,
});
