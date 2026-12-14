// The grid's undo of rows, columns and sheets (templates/shared/sheet/undo.js), on the page's own API and against the
// model of sheet-helpers.ts. Two faults lost work (held since 2026-12-13):
//   - Undo of new rows deleted them by their place, with what another person had typed in them since.
//   - Undo of deleted rows wrote all the sheets back from a copy, and was refused, and its step dropped, when
//     anybody had changed any sheet since.
//
//   - sheet.undo: a step of rows, columns or sheets, then other people's cells, then undo: the book is as it was
//     before the step, with those people's cells in their places; or, if they typed into the step's new lines, the
//     undo stops and changes nothing. Redo then gives the book as it was before the undo, and a second undo the same
//     as the first.

import { Arbitrary, Schema } from "effect";
import { defineOracle, differs, pass } from "../index.ts";
import {
  type Edit,
  type Model,
  PAGE,
  PICKS,
  TEXTS,
  type Shown,
  a1,
  bookOf,
  colName,
  dropSheet,
  edited,
  inputOf,
  reshape,
  setCell,
  setFormat,
  sheetOf,
  shownModel,
  shownOf,
  valueOf,
} from "./sheet-helpers.ts";

type Rec = { sheet: string };
type Plan = { edits?: Edit[]; stop?: string; rec?: Rec };
const { record, back, again } = (await import("../../../templates/shared/sheet/undo.js" as string)) as {
  record(book: unknown, edit: string, input: unknown): Rec;
  back(book: unknown, rec: Rec): Plan;
  again(book: unknown, rec: Rec): Plan;
};

const int = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }));
const CellSchema = Schema.Struct({
  r: int(0, 7),
  c: int(0, 5),
  pick: int(0, PICKS - 1),
  fr: int(0, 7),
  fc: int(0, 5),
  bold: Schema.Boolean,
});
const HistorySchema = Schema.Struct({
  cells: Schema.Array(CellSchema).check(Schema.isMaxLength(8)),
  other: Schema.Array(CellSchema).check(Schema.isMaxLength(4)),
  width: Schema.Struct({ c: int(0, 5), px: int(20, 300) }),
  step: Schema.Struct({ kind: Schema.Literals(["rows", "rows", "cols", "add", "del"]), at: int(0, 8), n: int(1, 3), out: Schema.Boolean }),
  /** Another person's cells after the step: `sheet` 0 is Sheet1, 1 Other, 2 Last, 3 the step's new sheet. */
  later: Schema.Array(Schema.Struct({ sheet: int(0, 3), r: int(0, 8), c: int(0, 6), pick: int(0, 5) })).check(Schema.isMaxLength(3)),
});
type History = typeof HistorySchema.Type;
const NAMES = ["Sheet1", "Other", "Last", "New"];

/** The book before the step, in the model, and the edits that make it on the page. */
function start(h: History): { m: Model; edits: Edit[] } {
  const m: Model = ["Sheet1", "Other", "Last"].map(sheetOf);
  // (The column with a width has a format too; a bold cell has a format of its own. Each sheet has frozen lines.)
  setFormat(m[0], null, h.width.c, h.width.c, "0.0%");
  m[0].freeze = [2, 1];
  m[1].freeze = [1, 0];
  const cells = (si: number, list: History["cells"]) => {
    const out: Record<string, unknown> = {};
    for (const x of list.filter((x, i) => !list.slice(i + 1).some((y) => y.r == x.r && y.c == x.c))) {
      const v = valueOf(m, x.pick, x.fr, x.fc, si + 1);
      setCell(m[si], x.r, x.c, v, x.bold ? "font-weight: bold" : undefined, x.bold ? "$#,##0.00" : undefined);
      out[a1(x.r, x.c)] = x.bold ? { value: inputOf(v), style: "font-weight: bold", format: "$#,##0.00" } : inputOf(v);
    }
    return out;
  };
  m[0].widths.set(h.width.c, h.width.px);
  return {
    m,
    edits: [
      ["add_sheet", { name: "Other" }],
      ["add_sheet", { name: "Last" }],
      ["set_format", { sheet: "Sheet1", range: `${colName(h.width.c)}:${colName(h.width.c)}`, format: "0.0%" }],
      ["set_cells", { sheet: "Sheet1", cells: { A1: "", ...cells(0, h.cells) } }],
      ["set_cells", { sheet: "Other", cells: { A1: "", ...cells(1, h.other) } }],
      ["set_column_width", { sheet: "Sheet1", widths: { [colName(h.width.c)]: h.width.px } }],
      ["set_freeze", { sheet: "Sheet1", rows: 2, columns: 1 }],
      ["set_freeze", { sheet: "Other", rows: 1 }],
    ],
  };
}
/** The step as the page's edit: rows or columns of Sheet1, a new sheet (before Other, or the last), or Other deleted. */
function stepOf({ step: s }: History): Edit {
  if (s.kind == "add") return ["add_sheet", s.out ? { name: "New", before: "Other" } : { name: "New" }];
  if (s.kind == "del") return ["delete_sheet", { sheet: "Other" }];
  const at = s.kind == "rows" ? s.at : Math.min(s.at, 5);
  return s.kind == "rows"
    ? [s.out ? "delete_rows" : "insert_rows", { sheet: "Sheet1", [s.out ? "row" : "before"]: at + 1, count: s.n }]
    : [s.out ? "delete_columns" : "insert_columns", { sheet: "Sheet1", [s.out ? "column" : "before"]: colName(at), count: s.n }];
}
/** The other people's cells that can be typed after the step: not into a sheet that is not there. */
const laterOf = (h: History) => h.later.filter((x) => (x.sheet == 3 ? h.step.kind == "add" : !(x.sheet == 1 && h.step.kind == "del")));

type Seen = { undo: Shown | "stop"; redo: Shown | "none"; undo2: Shown | "none" };

defineOracle<History, History, Seen>({
  id: "sheet.undo",
  owns: ["templates/shared/sheet/undo.js", "templates/shared/sheet/api.js"],
  law: {
    id: "undo-keeps-other-peoples-cells",
    statement:
      "After a step of rows, columns or sheets and then other people's cells, the grid's undo leaves the book as it was before the step (cells, looks, formats, formulas, widths, frozen lines, the sheets' order) with those people's cells in their places; if they typed into the step's new rows, columns or sheet, the undo stops and changes nothing. Redo then leaves the book as it was before the undo, and a second undo is the same as the first.",
    authority: "templates/shared/sheet/undo.js",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  histories: {
    fixedSeeds: [0, 1, 2],
    runs: 30,
    fixed: [
      {
        // (Astra's: a row put in above row 3, and another person's cells in it.)
        name: "typed-into-the-new-row",
        history: {
          cells: [{ r: 2, c: 0, pick: 0, fr: 0, fc: 0, bold: false }],
          other: [],
          width: { c: 0, px: 96 },
          step: { kind: "rows", at: 2, n: 1, out: false },
          later: [{ sheet: 0, r: 2, c: 1, pick: 1 }],
        },
      },
      {
        // (A range with no last row, =SUM(A5:B), whose first row went with rows 3 to 5: it comes back as it was.)
        name: "deleted-rows-come-back-under-a-range-with-no-end",
        history: {
          cells: [{ r: 0, c: 0, pick: 12, fr: 4, fc: 0, bold: false }],
          other: [],
          width: { c: 0, px: 20 },
          step: { kind: "rows", at: 2, n: 3, out: true },
          later: [],
        },
      },
      {
        // (A gate's seed: =SUM(A1:B) under row 1, which went. The formula read the same after, from the first row that
        // stayed, so the step had not kept it; the row's coming back made it =SUM(A2:B).)
        name: "a-deleted-row-comes-back-over-a-range-with-no-end-that-began-in-it",
        history: {
          cells: [{ r: 2, c: 0, pick: 12, fr: 0, fc: 0, bold: false }],
          other: [],
          width: { c: 0, px: 20 },
          step: { kind: "rows", at: 0, n: 1, out: true },
          later: [],
        },
      },
      {
        // (Fable's: a row deleted, then a cell changed on another sheet.)
        name: "a-deleted-row-comes-back-after-a-change-elsewhere",
        history: {
          cells: [
            { r: 3, c: 0, pick: 2, fr: 0, fc: 0, bold: true },
            { r: 3, c: 2, pick: 8, fr: 0, fc: 0, bold: false },
            { r: 6, c: 1, pick: 7, fr: 3, fc: 0, bold: false },
            { r: 7, c: 1, pick: 8, fr: 2, fc: 0, bold: false },
          ],
          other: [{ r: 0, c: 0, pick: 10, fr: 3, fc: 0, bold: false }],
          width: { c: 2, px: 160 },
          step: { kind: "rows", at: 3, n: 1, out: true },
          later: [
            { sheet: 1, r: 4, c: 4, pick: 3 },
            { sheet: 0, r: 5, c: 1, pick: 0 },
          ],
        },
      },
      {
        name: "deleted-columns-come-back-with-their-width",
        history: {
          cells: [
            { r: 1, c: 2, pick: 2, fr: 0, fc: 0, bold: true },
            { r: 1, c: 3, pick: 7, fr: 1, fc: 2, bold: false },
            { r: 2, c: 5, pick: 8, fr: 0, fc: 1, bold: false },
          ],
          other: [{ r: 1, c: 1, pick: 11, fr: 0, fc: 2, bold: false }],
          width: { c: 2, px: 200 },
          step: { kind: "cols", at: 2, n: 2, out: true },
          later: [{ sheet: 0, r: 0, c: 4, pick: 4 }],
        },
      },
      {
        name: "a-deleted-sheet-comes-back-to-its-place",
        history: {
          cells: [{ r: 0, c: 0, pick: 10, fr: 1, fc: 1, bold: false }],
          other: [
            { r: 1, c: 1, pick: 1, fr: 0, fc: 0, bold: true },
            { r: 2, c: 0, pick: 7, fr: 1, fc: 1, bold: false },
          ],
          width: { c: 1, px: 50 },
          step: { kind: "del", at: 0, n: 1, out: false },
          later: [{ sheet: 2, r: 0, c: 0, pick: 0 }],
        },
      },
      {
        name: "typed-into-the-new-sheet",
        history: {
          cells: [],
          other: [],
          width: { c: 0, px: 96 },
          step: { kind: "add", at: 0, n: 1, out: true },
          later: [{ sheet: 3, r: 1, c: 1, pick: 5 }],
        },
      },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const step = stepOf(h);
        let html = edited(PAGE, ...start(h).edits);
        const rec = record(bookOf(html), step[0], step[1]);
        html = edited(
          html,
          step,
          ...laterOf(h).map((x): Edit => ["set_cells", { sheet: NAMES[x.sheet], cells: { [a1(x.r, x.c)]: TEXTS[x.pick] } }])
        );
        const undo = back(bookOf(html), rec);
        if (!undo.edits) return observe("seen", { undo: "stop", redo: "none", undo2: "none" });
        html = edited(html, ...undo.edits);
        const seen: Seen = { undo: shownOf(html), redo: "none", undo2: "none" };
        const redo = again(bookOf(html), rec);
        if (redo.edits) {
          html = edited(html, ...redo.edits);
          seen.redo = shownOf(html);
          const undo2 = back(bookOf(html), redo.rec!);
          if (undo2.edits) seen.undo2 = shownOf(edited(html, ...undo2.edits));
        }
        observe("seen", seen);
      },
    },
  ],
  model: (h) => {
    const { m } = start(h),
      s = h.step,
      at = s.kind == "rows" ? s.at : Math.min(s.at, 5);
    // The book after the step and the other people's cells: what a redo gives.
    const done: Model = start(h).m;
    if (s.kind == "add") done.splice(s.out ? 1 : 3, 0, sheetOf("New"));
    else if (s.kind == "del") dropSheet(done, done[1]);
    else reshape(done, done[0], s.kind == "rows", at, s.out ? -s.n : s.n);
    let stop = false;
    for (const x of laterOf(h)) {
      setCell(done.find((sheet) => sheet.name == NAMES[x.sheet])!, x.r, x.c, { text: TEXTS[x.pick] });
      // The same cell in the book before the step: a line that the step took out is before it again.
      const line = s.kind == "rows" ? x.r : x.c;
      const lines = x.sheet == 0 && (s.kind == "rows" || s.kind == "cols");
      if (x.sheet == 3 || (lines && !s.out && line >= at && line < at + s.n)) stop = true;
      const to = !lines || line < at ? line : s.out ? line + s.n : line - s.n;
      setCell(m[x.sheet % 3], s.kind == "rows" && lines ? to : x.r, s.kind == "cols" && lines ? to : x.c, { text: TEXTS[x.pick] });
    }
    return stop ? { undo: "stop", redo: "none", undo2: "none" } : { undo: shownModel(m), redo: shownModel(done), undo2: shownModel(m) };
  },
  check: (_h, trace, expected) =>
    differs("undo-keeps-other-peoples-cells", "seen", trace.find((o) => o.checkpoint === "seen")?.value, expected) ?? pass,
});
