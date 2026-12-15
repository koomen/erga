// The spreadsheet template (templates/spreadsheet, templates/shared/sheet): its formulas, and its page API on Erga's
// own operations (contracts/page/ops.ts), as the editor and an agent's call_edit apply them. The grid itself (keys,
// pointer, touch) is a journey's matter.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { applyChanges, changesOf } from "../../../contracts/page/ops";
import { describePageApi } from "../../../document/api/page-api";
import { bookOf } from "../../../dev/oracles/sheet/sheet-helpers";
import { testSandbox } from "../../helpers/sandbox";

type Cell = { t: string; f?: string };
type Calc = {
  show(si: number, r: number, c: number): string;
  why(si: number, r: number, c: number): string;
  shorter(si: number, r: number, c: number): Iterable<string>;
  link(si: number, r: number, c: number): string;
};
const core = await import("../../../templates/shared/sheet/core.js" as string);
const { calcOf } = (await import("../../../templates/shared/sheet/formula.js" as string)) as {
  calcOf(book: unknown, fns?: Record<string, (...a: never[]) => unknown>, cache?: unknown, onAsync?: () => void): Calc;
};
const { fillLine } = (await import("../../../templates/shared/sheet/fill.js" as string)) as {
  fillLine(cell: (r: number, c: number) => { t: string; s: string; f?: string } | undefined, b: unknown, down: boolean): unknown[];
};
type Plan = { edits?: [string, unknown][]; stop?: string; stay?: number };
const undo = (await import("../../../templates/shared/sheet/undo.js" as string)) as {
  record(book: unknown, edit: string, input: unknown): unknown;
  back(book: unknown, rec: unknown): Plan;
  sortStep(
    book: unknown,
    sheet: string,
    at: number,
    order: number[]
  ): { forward?: [string, unknown]; inverse?: [string, unknown]; holds?(book: unknown, way: string): boolean; stop?: string };
};
const api = (await import("../../../templates/shared/sheet/api.js" as string)).default as {
  edits: { name: string }[];
  apply(html: string, edit: string, input: unknown): unknown;
};

/** A sheet from cells by address: { A1: "2", B1: "=A1*2" }. */
function sheet(name: string, cells: Record<string, string>) {
  const map = new Map<number, Cell>();
  let nr = 0,
    nc = 0;
  for (const [at, t] of Object.entries(cells)) {
    const m = /^([A-Z]+)(\d+)$/.exec(at)!;
    const r = +m[2] - 1,
      c = core.colIndex(m[1]);
    map.set(core.K(r, c), { t });
    nr = Math.max(nr, r + 1);
    nc = Math.max(nc, c + 1);
  }
  return { name, cells: map, nr, nc };
}
/** What formulas show, each in a cell of its own, beside the cells of `data`. */
function shown(data: Record<string, string>, formulas: string[], fns = {}) {
  const cells = { ...data };
  formulas.forEach((f, i) => (cells[`Z${100 + i}`] = f));
  const calc = calcOf({ sheets: [sheet("S", cells), sheet("Prices", { A1: "15%", A2: "$2.00" })] }, fns);
  return formulas.map((_, i) => calc.show(0, 99 + i, 25));
}

const DATA = {
  A1: "Item",
  B1: "Qty",
  C1: "Price",
  A2: "Coffee",
  B2: "2",
  C2: "$4.50",
  A3: "Bagels",
  B3: "6",
  C3: "$1.25",
  A4: "Juice",
  B4: "3",
  C4: "$3.00",
};

test("a spreadsheet's own api.js gives Erga's sheet edits, with the shared modules that they import", async () => {
  // (The sandbox gives a page's module the modules it names, /erga/sheet/api.js, and those that they import: ./book.js.)
  const own = await describePageApi(testSandbox, readFileSync(new URL("../../../templates/spreadsheet/api.js", import.meta.url), "utf8"));
  expect(own.edits.map((e) => e.name)).toEqual(api.edits.map((e) => e.name));
});

test("a formula's result takes the look of the cells it reads", () => {
  expect(
    shown(DATA, [
      "=B2*C2",
      "=SUM(C2:C4)",
      "=C2/C3",
      "=B2/B3",
      "=C2*10%",
      "=AVERAGE(B2:B4)",
      "=Prices!A1*2",
      "=B2*Prices!A1",
      "=200*15%",
      "=Prices!A1/2",
      "=50%",
    ])
  ).toEqual(["$9.00", "$8.75", "3.6", "0.3333333333", "$0.45", "3.666666667", "30%", "0.3", "30", "7.5%", "50%"]);
  // Money with cents shows both digits, whatever the first cell's look: $1,200 and $450.50 are $1,650.50.
  expect(shown({ A1: "$1,200", A2: "$450.50" }, ["=SUM(A1:A2)", "=A1+A2", "=A1*2"])).toEqual(["$1,650.50", "$1,650.50", "$2,400"]);
  // (A sum has the look of money if one of its arguments is money; a range gives the look of its first number.)
  expect(
    shown({ A1: "2026-11-28", A2: "$4.50", A3: "15%", A4: '="Paid"', A5: "2" }, [
      "=A1+30",
      "=A1-A1",
      "=A2*A3",
      "=SUM(A2,1)",
      "=SUM(A5,A2)",
      "=SUM(A4:A5,A2)",
    ])
  ).toEqual(["2026-12-28", "0", "$0.68", "$5.50", "$6.50", "$6.50"]);
});

test("a cell's or a column's own format shows its number in exactly that look; a number too wide for its column loses digits", () => {
  const s = sheet("S", {
    A1: "1234.5",
    A2: "0.256",
    A3: "=A1*2",
    B1: "7",
    B2: "=B1/3",
    B3: "0.5",
    C1: "46000",
    C2: "9:30",
    C3: "=C2*2",
    C4: "2:15 PM",
    D1: "Dec 3, 2026",
    D2: "=D1+30",
    E1: "($5.00)",
    E2: "=E1*2",
    F1: "=1/3",
    F2: "=123456789*1000",
  });
  const at = (a: string) => ({ r: +a.slice(1) - 1, c: core.colIndex(a[0]) });
  for (const [a, f] of Object.entries({ A1: "$#,##0.00", A2: "0.0%", C1: "mmm d, yyyy", B3: "general" }))
    s.cells.get(core.K(at(a).r, at(a).c))!.f = f;
  const calc = calcOf({ sheets: [{ ...s, formats: new Map([[1, "0.00"]]) }] });
  const show = (...cells: string[]) => cells.map((a) => calc.show(0, at(a).r, at(a).c));
  // A cell's own format, and a formula that reads the cell has it too.
  expect(show("A1", "A2", "A3")).toEqual(["$1,234.50", "25.6%", "$2,469.00"]);
  // A column's format is for each number in it; "general" in a cell takes it off there.
  expect(show("B1", "B2", "B3")).toEqual(["7.00", "2.33", "0.5"]);
  // A date by its format; a time, a month with a day and an amount in brackets are values as they are typed.
  expect(show("C1", "C2", "C3", "D1", "D2", "E1", "E2")).toEqual([
    "Dec 9, 2025",
    "9:30",
    "19:00",
    "Dec 3, 2026",
    "Jan 2, 2027",
    "($5.00)",
    "-$10.00",
  ]);
  expect(core.literal("2:15 PM").v).toBeCloseTo(14.25 / 24, 9);
  expect(core.literal("16:9").v).toBe("16:9");
  expect(core.literal("(text)").v).toBe("(text)");
  // Too wide: decimals go first, then the digits that count. A cell with a format of its own has no shorter text (it shows ###).
  const shorter = (a: string) => [...calc.shorter(0, at(a).r, at(a).c)];
  expect(shorter("A3")).toEqual(["$2,469.0", "$2,469", "$2e+3"]);
  expect(shorter("E2")).toEqual(["-$10.0", "-$10"]);
  expect(shorter("F1")).toEqual(["0.333333333", "0.33333333", "0.3333333", "0.333333", "0.33333", "0.3333", "0.333", "0.33", "0.3"]);
  expect(shorter("F2")).toEqual(["1.23e+11", "1e+11"]);
  expect(shorter("A1")).toEqual([]);
  expect(shorter("B2")).toEqual([]);
  // A pattern and its look, both ways; what is no pattern is no look.
  expect(core.patternOf(core.lookFrom("$#,##0.00"), 1)).toBe("$#,##0.0");
  expect(["0%", "#,##0", "yyyy-mm-dd", "h:mm", "general"].map((p) => core.patternOf(core.lookFrom(p)))).toEqual([
    "0%",
    "#,##0",
    "yyyy-mm-dd",
    "h:mm",
    "general",
  ]);
  expect([core.lookFrom("$0%"), core.lookFrom("0.0.0"), core.lookFrom("")]).toEqual([null, null, null]);
});

test("a look set in a cell's style keeps the style's other parts; a header cell's bold goes off as normal", () => {
  const style = "color: var(--sg-ink-red); font-weight: bold";
  expect(core.styleOf(style, "color")).toBe("var(--sg-ink-red)");
  expect(core.styleWith(style, "background", "var(--sg-fill-yellow)")).toBe(`${style}; background: var(--sg-fill-yellow)`);
  expect(core.styleWith(style, "color", "")).toBe("font-weight: bold");
  expect([
    core.withBold("", true, false),
    core.withBold(style, false, false),
    core.withBold("", false, true),
    core.withBold("", true, true),
  ]).toEqual(["font-weight: bold", "color: var(--sg-ink-red)", "font-weight: normal", ""]);
});

test("the built-in functions, references and errors", () => {
  expect(
    shown(DATA, [
      '=IF(B2>1,"many","one")',
      '=VLOOKUP("bagels",A2:C4,3,FALSE)',
      '=SUMIF(A2:A4,"*e*",B2:B4)',
      '=COUNTIF(B2:B4,">2")',
      '=XLOOKUP("Juice",A2:A4,C2:C4)',
      "=INDEX(A2:C4,2,1)&MATCH(3,B2:B4,0)",
      '=TEXTJOIN(", ",TRUE,A2:A4)',
      "=SUM(B:B)",
      "=-2^2",
      "=ROUND(2.345,2)",
      '=IFERROR(1/0,"none")',
      "=AND(B2:B5)",
      '=COUNT(1,"text",2)',
      "=IF(FALSE,1,)",
    ])
  ).toEqual(["many", "$1.25", "11", "2", "$3.00", "Bagels3", "Coffee, Bagels, Juice", "11", "4", "2.35", "none", "TRUE", "2", ""]);
  expect(shown(DATA, ["=1/0", "=NOPE(1)", "=Z102", "=SUM(", "=Gone!A1", "=AMK1", "=A999999", '="a"+1'])).toEqual([
    "#DIV/0!",
    "#NAME?",
    "#CYCLE!",
    "#ERROR!",
    "#REF!",
    "#NAME?",
    "#REF!",
    "#VALUE!",
  ]);
});

test("tables from a formula: sorted, filtered and unique rows keep their columns' looks; a lookup answers a whole row", () => {
  const data = { ...DATA, A5: "Coffee", B5: "2", C5: "$4.50" };
  /** What a formula in E1 fills, as rows of shown texts. */
  const filled = (formula: string, rows: number, cols: number) => {
    const calc = calcOf({ sheets: [sheet("S", { ...data, E1: formula })] });
    return Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, j) => calc.show(0, i, 4 + j)).join(" | "));
  };
  expect(filled("=SORT(A2:C4,3,FALSE)", 4, 3)).toEqual(["Coffee | 2 | $4.50", "Juice | 3 | $3.00", "Bagels | 6 | $1.25", " |  | "]);
  expect(filled("=SORT(A2:A4)", 3, 1)).toEqual(["Bagels", "Coffee", "Juice"]);
  // (Empty cells come last both ways: a range with no end takes the rows without a price too.)
  expect(filled("=SORT(A2:C,3,FALSE)", 4, 1)).toEqual(["Coffee", "Coffee", "Juice", "Bagels"]);
  expect(calcOf({ sheets: [sheet("S", { A1: "b", A3: "TRUE", A4: "2", A5: "a", C1: "=SORT(A1:A5,1,-1)" })] }).show(0, 4, 2)).toBe("");
  // FILTER with a test for each column keeps columns: a kept column has no look from another.
  expect(filled('=FILTER(A2:C4,A1:C1<>"Qty")', 3, 2)).toEqual(["Coffee | 4.5", "Bagels | 1.25", "Juice | 3"]);
  expect(filled("=FILTER(A2:C4,B2:B4>2)", 3, 3)).toEqual(["Bagels | 6 | $1.25", "Juice | 3 | $3.00", " |  | "]);
  expect(filled("=UNIQUE(A2:C5)", 4, 3)).toEqual(["Coffee | 2 | $4.50", "Bagels | 6 | $1.25", "Juice | 3 | $3.00", " |  | "]);
  expect(filled('=XLOOKUP("juice",A2:A4,B2:C4)', 1, 2)).toEqual(["3 | $3.00"]);
  expect(
    shown(data, [
      "=SUMPRODUCT(B2:B4,C2:C4)",
      '=SUMPRODUCT((A2:A5="Coffee")*B2:B5)',
      "=SUMPRODUCT(B2:B4,C2:C3)",
      '=IFNA(VLOOKUP("Tea",A2:C4,3,FALSE),"none")',
      '=IFNA(1/0,"none")',
      "=IFNA(C2,0)",
      '=FILTER(A2:A4,B2:B4>9,"nobody")',
      "=FILTER(A2:A4,B2:B4>9)",
      "=SORT(A2:C4,4)",
      '=TEXT(1234.5,"$#,##0.00")&TEXT(0.25,"0%")&TEXT(DATE(2027,3,14),"mmm d, yyyy")',
      '=TEXT(5,"nope")',
      "=EOMONTH(DATE(2028,1,31),1)",
      '=HYPERLINK("https://example.com","Example")&HYPERLINK("https://example.com")',
      "=AND(RAND()>=0,RAND()<1)",
      "=INT(NOW())=TODAY()",
      '=LEN(TEXT(NOW(),"general"))>5',
    ])
  ).toEqual([
    "$25.50",
    "4",
    "#VALUE!",
    "none",
    "#DIV/0!",
    "$4.50",
    "nobody",
    "#N/A",
    "#VALUE!",
    "$1,234.5025%Mar 14, 2027",
    "#VALUE!",
    "2028-02-29",
    "Examplehttps://example.com",
    "TRUE",
    "TRUE",
    "TRUE",
  ]);
  // NOW shows its day and its time; in a cell too narrow for both, its day.
  const now = calcOf({ sheets: [sheet("S", { A1: "=NOW()" })] });
  expect(now.show(0, 0, 0)).toMatch(/^\d{4}-\d\d-\d\d \d{1,2}:\d\d$/);
  expect([...now.shorter(0, 0, 0)]).toEqual([now.show(0, 0, 0).slice(0, 10)]);
});

test("a range with no last row (B2:B) reads down to the sheet's last cell, and moves with its formula", () => {
  expect(shown(DATA, ["=SUM(B2:B)", "=COUNTA(A3:C)", "=SUM($B$3:B)", "=SUM(B2:B4)+SUM(B2:C)"])).toEqual(["11", "6", "9", "30.75"]);
  // (It ends at the sheet's last row with a cell, not at the sheet's last row.)
  const calc = calcOf({ sheets: [sheet("S", { B2: "1", B4: "3", D1: "=ROWS(B2:B)", D2: "=ROWS(B2:C)+COLUMNS(B2:C)" })] });
  expect([calc.show(0, 0, 3), calc.show(0, 1, 3)]).toEqual(["3", "5"]);
  // (Its first row moves as a cell's does; its column too.)
  expect(core.shifted("=SUM(B2:B)+SUM($B$2:$B)", 2, 1)).toBe("=SUM(C4:C)+SUM($B$2:$B)");
  expect(core.shifted("=SUM(B2:B)", -2, 0)).toBe("=SUM(#REF!)");
});

test("a cell opens an address that is typed alone in it, or HYPERLINK's: a web or a mail address, and no other kind", () => {
  const cells = {
    A1: "https://example.com/a b",
    A2: " https://example.com/a ",
    A3: '=HYPERLINK("mailto:ann@example.com","Ann")',
    A4: '=HYPERLINK(B1&"/shop")',
    A5: "javascript:alert(1)",
    A6: '=HYPERLINK("javascript:alert(1)","x")',
    A7: "see https://example.com",
    A8: '="https://example.com"',
    A9: '=HYPERLINK(1/0,"x")',
    B1: "https://example.com",
  };
  const calc = calcOf({ sheets: [sheet("S", cells)] });
  expect(Array.from({ length: 9 }, (_, r) => calc.link(0, r, 0))).toEqual([
    "",
    "https://example.com/a",
    "mailto:ann@example.com",
    "https://example.com/shop",
    "",
    "",
    "",
    "",
    "",
  ]);
  // (A document's own HYPERLINK is its own: the cell is no link of the grid's.)
  expect(calcOf({ sheets: [sheet("S", cells)] }, { HYPERLINK: () => "x" }).link(0, 2, 0)).toBe("");
});

test("a whole column's sum is the same on both sides of a block that spills into it", () => {
  // (It was 0 to the left of the block and 9 to its right: the left one was worked out before the block had spilled.)
  const book = {
    sheets: [sheet("Sheet1", { B2: "2", B3: "3", B4: "4" }), sheet("Sheet2", { A1: "=SUM(B:B)", B1: "=Sheet1!B2:B4", C1: "=SUM(B:B)" })],
  };
  const calc = calcOf(book);
  expect([calc.show(1, 0, 0), calc.show(1, 0, 2)]).toEqual(["9", "9"]);
});

test("a range in a sum is worked out cell by cell, and a sum with a condition does not hide an error", () => {
  expect(shown(DATA, ["=SUM(B2:B4*C2:C4)", "=SUM(B2:B4*2)", "=SUM(-B2:B4)", "=SUM(B2:B4*C2:C3)"])).toEqual(["$25.50", "22", "-11", "#N/A"]);
  const data = { ...DATA, D2: "1", D3: "=1/0", D4: "5" };
  // An error in a row that the condition takes is the answer; in another row it is not. Ranges are of one size.
  expect(
    shown(data, [
      '=SUMIF(A2:A4,"*e*",D2:D4)',
      '=SUMIF(A2:A4,"Coffee",D2:D4)',
      '=AVERAGEIF(A2:A4,"*e*",D2:D4)',
      '=SUMIFS(D2:D4,A2:A4,"*e*")',
      "=SUMIF(A2:A4,1/0,B2:B4)",
      '=SUMIF(A2:A4,"*e*",B2:B3)',
      '=SUMIFS(B2:B4,A2:A4,"*e*",C2:C3,">1")',
    ])
  ).toEqual(["#DIV/0!", "1", "#DIV/0!", "#DIV/0!", "#DIV/0!", "#VALUE!", "#VALUE!"]);
});

test("F4 turns the $ of the end of a range that the caret is in", () => {
  const turn = (at: number, end = at, whole = false) => core.cycleAbs("=SUM(A1:B2)", at, end, whole).text;
  expect([turn(6), turn(9), turn(5, 10), turn(10, 10, true)]).toEqual([
    "=SUM($A$1:B2)",
    "=SUM(A1:$B$2)",
    "=SUM($A$1:$B$2)",
    "=SUM($A$1:$B$2)",
  ]);
});

test("Ctrl+D fills the first row of the selected cells down with its looks, and never writes that row", () => {
  const cells: Record<string, { t: string; s: string; f?: string }> = {
    "0,0": { t: "10", s: "" },
    "1,0": { t: "20", s: "" },
    "3,0": { t: "old", s: "" },
    "11,5": { t: "=E12*2", s: "font-weight: bold", f: "0%" },
  };
  const cell = (r: number, c: number) => cells[`${r},${c}`];
  const block = (r1: number, c1: number, r2: number, c2: number) => ({ r1, c1, r2, c2 });
  // (It took the row above the selection: F12:F15 got F11, which was empty, and the formula in F12 was gone.)
  expect(fillLine(cell, block(11, 5, 13, 5), true)).toEqual([
    [12, 5, { value: "=E13*2", style: "font-weight: bold", format: "0%" }],
    [13, 5, { value: "=E14*2", style: "font-weight: bold", format: "0%" }],
  ]);
  expect(fillLine(cell, block(1, 0, 3, 0), true)).toEqual([
    [2, 0, { value: "20", style: "", format: "" }],
    [3, 0, { value: "20", style: "", format: "" }],
  ]);
  // One cell takes the one above it (to the right: the one to its left); the first row has none.
  expect(fillLine(cell, block(1, 0, 1, 0), true)).toEqual([[1, 0, { value: "10", style: "", format: "" }]]);
  expect(fillLine(cell, block(0, 0, 0, 0), true)).toEqual([]);
  expect(fillLine(cell, block(0, 0, 0, 1), false)).toEqual([[0, 1, { value: "10", style: "", format: "" }]]);
});

test("a comparison keeps numbers, texts and empty cells apart, as Excel does", () => {
  expect(shown({ A1: "0" }, ['=A1=""', '=0="0"', "=1=TRUE", '=B9=""', "=B9=0", '="a"="A"', '=2<"a"'])).toEqual([
    "FALSE",
    "FALSE",
    "FALSE",
    "TRUE",
    "TRUE",
    "TRUE",
    "TRUE",
  ]);
});

test("a custom function gets lists, may answer a table, and may throw", () => {
  const fns = {
    TOTAL: (list: number[]) => list.reduce((a, b) => a + b, 0),
    SHAPE: (block: unknown) => JSON.stringify(block),
    TABLE: () => [
      ["a", "b"],
      [1, 2],
    ],
    BOOM: () => {
      throw new Error("it broke");
    },
  };
  expect(shown(DATA, ["=TOTAL(B2:B4)", "=SHAPE(B2:C3)", "=BOOM()", "=WITH_TAX(1)"], fns)).toEqual([
    "11",
    "[[2,4.5],[6,1.25]]",
    "#ERROR!",
    "#NAME?",
  ]);
  const calc = calcOf({ sheets: [sheet("S", { A1: "=TABLE()", C1: "=B2*2", A4: "=TABLE()", B5: "x", D1: "=Prices!A1:A2" })] }, fns);
  // The table fills the cells beside its formula; a formula that reads one of them sees it; a cell in the way stops it.
  expect([calc.show(0, 0, 0), calc.show(0, 1, 1), calc.show(0, 0, 2), calc.show(0, 3, 0)]).toEqual(["a", "2", "4", "#SPILL!"]);
  expect(calc.why(0, 3, 0)).toBe("The result needs 2 rows and 2 columns, and B5 is in the way.");
});

test("references move with a formula, and a typed formula is tidied", () => {
  expect(core.shifted('=SUM($A1:B$2)+Prices!C3&"A1"', 1, 1)).toBe('=SUM($A2:C$2)+Prices!D4&"A1"');
  expect(core.shifted("=A1", -1, 0)).toBe("=#REF!");
  expect(core.tidy('=sum(a1:b2,"x')).toBe('=SUM(A1:B2,"x")');
  expect(core.tidy("=sum(Prices!a1:Prices!a2")).toBe("=SUM(Prices!A1:A2)");
  expect(core.tidy("=sum(h1:h")).toBe("=SUM(H1:H)");
  expect(core.cycleAbs("=A1+B2", 3).text).toBe("=$A$1+B2");
});

test("a cut and its paste move cells: the references to them go with them", () => {
  const block = { name: "S", r1: 1, c1: 6, r2: 3, c2: 6 }; // G2:G4, which goes to I5:I7
  const moved = (raw: string, home = "S", now = home, to = "S") => core.movedRefs(raw, home, now, block, to, 3, 2);
  // A formula of the block: its references into the block go with it; one to another cell stays.
  expect(moved("=G2*G3+A1")).toBe("=I5*I6+A1");
  // A formula elsewhere: a reference to cells that are all in the block follows them; a range with other cells stays.
  expect([moved("=G4+1"), moved("=SUM($G$2:G4)"), moved("=SUM(G1:G4)"), moved("=G:G")]).toEqual([
    "=I7+1",
    "=SUM($I$5:I7)",
    "=SUM(G1:G4)",
    "=G:G",
  ]);
  // To another sheet: a formula that stays names the block's new sheet; one that goes names the sheet it left.
  expect(moved("=G4+1", "S", "S", "Other")).toBe("=Other!I7+1");
  expect(moved("=G2+A1", "S", "Other", "Other")).toBe("=I5+S!A1");
  expect(moved("=S!G2", "Third", "Third", "Other")).toBe("=Other!I5");
});

test("two edits of rows at one time: a formula that both changed gets the place that both make, one time", async () => {
  type Shaped = {
    cells: Map<string, { sheet: string; r: number; c: number; was: string }[]>;
    gone: number;
    was: number;
    sized: number;
    done: Set<string>;
  };
  type Torn = { sheet: string; r: number; c: number; texts: string[] };
  const { both, joined } = (await import("../../../templates/shared/sheet/merge.js" as string)) as {
    both(was: string, mine: string, theirs: string): string | null;
    joined(shaped: Shaped, torn: Torn[], size: number): { r: number; text: string }[];
  };
  // A row above row 1 (this person) and a row above row 3 (the other): B2:B3 is B3:B5.
  expect(both("=SUM(B2:B3)", "=SUM(B3:B4)", "=SUM(B2:B4)")).toBe("=SUM(B3:B5)");
  expect(both("=SUM(B2:B3)", "=SUM(B2:B4)", "=SUM(B3:B4)")).toBe("=SUM(B3:B5)");
  expect(both("=B2+$C$3*Other!A1", "=B3+$C$4*Other!A1", "=C2+$D$3*Other!A1")).toBe("=C3+$D$4*Other!A1");
  // Not the same formula at other places (the other person typed a new one): no answer.
  expect(both("=SUM(B2:B3)", "=SUM(B3:B4)", "=B2*2")).toBeNull();
  expect(both("=SUM(B2:B3)", "=SUM(B3:B4)", "=AVERAGE(B2:B4)")).toBeNull();

  // A reference that one edit took away (#REF!) stays so, and the others move.
  expect(both("=SUM(B2:B3)", "=SUM(B3:B4)", "=SUM(#REF!)")).toBe("=SUM(#REF!)");
  expect(both("=B2*C2", "=C2*D2", "=#REF!*B2")).toBe("=#REF!*C2");
  expect(both("=B2*C2", "=#REF!*B2", "=C2*D2")).toBe("=#REF!*C2");

  // A sheet with a formula in each row, in column D: Book in row 3 (=B3*C3), Ink in row 4 (=B4*C4). This person puts
  // a row above row 3: each formula under it moves one row. `torn`: the cells as they are after the other person's
  // edit came.
  const D = 3;
  const cells = (...list: [text: string, row: number, was: string][]) => {
    const map = new Map<string, { sheet: string; r: number; c: number; was: string }[]>();
    for (const [text, row, was] of list) map.set(text, [...(map.get(text) ?? []), { sheet: "S", r: row - 1, c: D, was }]);
    return map;
  };
  const insert = (): Shaped => ({
    cells: cells(["=B4*C4", 4, "=B3*C3"], ["=B5*C5", 5, "=B4*C4"]),
    gone: 0,
    was: 32,
    sized: 33,
    done: new Set(),
  });
  const cell = (row: number, ...texts: string[]): Torn => ({ sheet: "S", r: row - 1, c: D, texts });
  const rows = (list: { r: number; text: string }[]) => list.map((x) => [x.r + 1, x.text]);
  // The other person put a row above row 3 too: two new rows, and Book is in row 5, Ink in row 6.
  let mine = insert();
  expect(rows(joined(mine, [cell(5, "=B4*C4", "=B4*C4"), cell(6, "=B5*C5", "=B5*C5")], 34))).toEqual([
    [5, "=B5*C5"],
    [6, "=B6*C6"],
  ]);
  // Both grids wrote those: the cells are torn again, between two equal texts. Book's is Ink's formula of this
  // person's edit, and it is not moved a second time.
  expect(joined(mine, [cell(5, "=B5*C5", "=B5*C5"), cell(6, "=B6*C6", "=B6*C6")], 34)).toEqual([]);
  // A formula that a third person typed in E5 at that moment, with the text of Book's (=B3*C3): two grids moved it to
  // =B4*C4 (sheet/api.js, by its mark), which is this edit's text for Book too. It is no cell of this edit: it
  // stays as it is.
  expect(joined(insert(), [{ sheet: "S", r: 5, c: 4, texts: ["=B4*C4", "=B4*C4"] }], 33)).toEqual([]);
  expect(joined(insert(), [{ sheet: "S", r: 7, c: 3, texts: ["=B4*C4", "=B4*C4"] }], 33)).toEqual([]);
  // The other person deleted row 3 (Book): Ink is in row 4 again, and its formula points at its own row. The order
  // of the two texts in the cell does not matter.
  for (const texts of [
    ["=B5*C5", "=B3*C3"],
    ["=B3*C3", "=B5*C5"],
  ]) {
    mine = insert();
    expect(rows(joined(mine, [cell(4, ...texts)], 32))).toEqual([[4, "=B4*C4"]]);
    expect(joined(mine, [cell(4, "=B4*C4", "=B4*C4")], 32)).toEqual([]);
  }
  // The other person's text can be the same as another formula of this person's edit. A row of totals, and this
  // person puts a column left of B while the other deletes column B: the total of D is in D again, and it is the
  // other's =SUM(C2:C4) that is this edit's formula for the total of B.
  const totals = (): Shaped => ({
    cells: new Map([
      ["=SUM(C2:C4)", [{ sheet: "S", r: 4, c: 2, was: "=SUM(B2:B4)" }]],
      ["=SUM(D2:D4)", [{ sheet: "S", r: 4, c: 3, was: "=SUM(C2:C4)" }]],
      ["=SUM(E2:E4)", [{ sheet: "S", r: 4, c: 4, was: "=SUM(D2:D4)" }]],
    ]),
    gone: 0,
    was: 12,
    sized: 13,
    done: new Set(),
  });
  for (const texts of [
    ["=SUM(C2:C4)", "=SUM(E2:E4)"],
    ["=SUM(E2:E4)", "=SUM(C2:C4)"],
  ])
    expect(joined(totals(), [{ sheet: "S", r: 4, c: 3, texts }], 13).map((x) => x.text)).toEqual(["=SUM(D2:D4)"]);
  // Two formulas of this person's edit are #REF! now (it deleted rows 3 and 4, which =B3 in C2 and =B4 in C5 named),
  // and the other person put a row above row 1. Each cell's formula is the one that the other's edit moved.
  const lost: Shaped = {
    cells: new Map([
      [
        "=#REF!",
        [
          { sheet: "S", r: 1, c: 2, was: "=B3" },
          { sheet: "S", r: 2, c: 2, was: "=B4" },
        ],
      ],
    ]),
    gone: 2,
    was: 32,
    sized: 30,
    done: new Set(),
  };
  expect(
    joined(
      lost,
      [
        { sheet: "S", r: 2, c: 2, texts: ["=#REF!", "=B4"] },
        { sheet: "S", r: 3, c: 2, texts: ["=B5", "=#REF!"] },
      ],
      31
    ).map((x) => [x.r + 1, x.text])
  ).toEqual([
    [3, "=#REF!"],
    [4, "=#REF!"],
  ]);
  // This person deleted row 3, and so did the other: the row went one time, and one formula is right (no new one).
  const gone = (): Shaped => ({ cells: cells(["=B3*C3", 3, "=B4*C4"]), gone: 1, was: 32, sized: 31, done: new Set() });
  expect(joined(gone(), [cell(3, "=B3*C3", "=B3*C3")], 31)).toEqual([]);
  // The other deleted another row above it: the table is smaller by that row too, and the formula moves again.
  expect(rows(joined(gone(), [cell(2, "=B3*C3", "=B3*C3")], 30))).toEqual([[2, "=B2*C2"]]);
});

const PAGE = `<!doctype html>
<html><head><title>Sheet</title></head>
<body>
<div id="sheets" data-erga-noedit=""></div>
<table class="sheet" data-name="Sheet1" data-erga-noedit=""></table>
</body></html>`;
/** A page after edits, each made as Erga makes it: the API's operations, checked and applied to the source. */
function edited(html: string, ...edits: [string, unknown][]) {
  for (const [edit, input] of edits) {
    const r = changesOf(html, edit, api.apply(html, edit, input));
    if ("refused" in r) throw new Error(r.refused);
    html = applyChanges(html, r.changes);
  }
  return html;
}
/**
 * The page's sheets as the source has them, without their padding (the empty cells at a row's end and the empty rows
 * at a sheet's end): each table's open tag, then one line for each row, its cells' HTML with " | " between.
 */
function tables(html: string) {
  // (Not the marks of the cells' last edits either: <!--2-->.)
  html = html.replace(/<!--[\d.]+-->/g, "");
  return [...html.matchAll(/(<table[^>]*>)([^]*?)<\/table>/g)]
    .map(([, open, inner]) => {
      const rows = [...inner.matchAll(/<tr>([^]*?)<\/tr>/g)].map((r) =>
        [...r[1].matchAll(/<td[^>]*>[^<]*<\/td>/g)]
          .map((c) => c[0])
          .join(" | ")
          .replace(/( \| <td><\/td>)+$/, "")
          .replace(/^<td><\/td>$/, "")
      );
      while (rows.length && !rows.at(-1)) rows.pop();
      return [open, ...rows].join("\n");
    })
    .join("\n");
}
/** How many rows a sheet's table has, and the cells of each. */
const shape = (html: string, name: string) => {
  const inner = new RegExp(`data-name="${name}"[^>]*>([^]*?)</table>`).exec(html)![1];
  return [...inner.matchAll(/<tr>([^]*?)<\/tr>/g)].map((r) => r[1].split("<td").length - 1);
};

test("the page API writes cells as one row for each line of the source", () => {
  const html = edited(
    PAGE,
    [
      "set_cells",
      {
        at: "A1",
        values: [
          ["Item", "Total"],
          ["Tea & <cake>", "=SUM(B3:B9)"],
        ],
      },
    ],
    ["set_cells", { cells: { B4: 2, A1: { style: "font-weight: bold" } } }]
  );
  expect(tables(html)).toBe(`<table class="sheet" data-name="Sheet1" data-erga-noedit="">
<td style="font-weight: bold">Item</td> | <td>Total</td>
<td>Tea &amp; &lt;cake&gt;</td> | <td>=SUM(B3:B9)</td>

<td></td> | <td>2</td>`);
  // The sheet keeps empty cells around its content: 30 rows under it when they are made, and 12 cells in a row at least.
  expect(shape(html, "Sheet1")).toEqual(Array(32).fill(12));
  // One row for each line.
  expect(html.split("\n").filter((l) => l.includes("<tr>")).length).toBe(32);
});

/** Two people's edits of one source, made at one time, as Erga merges them: each change keeps its place in the text. */
function merged(html: string, a: [string, unknown], b: [string, unknown], first: "a" | "b") {
  const changes = (e: [string, unknown]) => {
    const r = changesOf(html, e[0], api.apply(html, e[0], e[1]));
    if ("refused" in r) throw new Error(r.refused);
    return r.changes;
  };
  // (Two insertions at one place stay both, in the order of the people's ids: `first` says whose comes first.)
  const [x, y] = first == "a" ? [changes(a), changes(b)] : [changes(b), changes(a)];
  return applyChanges(html, [...x, ...y]);
}

test("two people who type at one time, each in a cell of their own, do not move each other's cells", () => {
  const start = edited(PAGE, ["set_cells", { at: "A1", values: [["r1"], ["r2"], ["r3"]] }]);
  for (const first of ["a", "b"] as const) {
    // In one row, and in two new rows of the padding: each value is in its own cell, and no row is there two times.
    const row = merged(start, ["set_cells", { cells: { C1: "c" } }], ["set_cells", { cells: { D1: "d" } }], first);
    expect(tables(row)).toBe(`<table class="sheet" data-name="Sheet1" data-erga-noedit="">
<td>r1</td> | <td></td> | <td>c</td> | <td>d</td>
<td>r2</td>
<td>r3</td>`);
    const rows = merged(start, ["set_cells", { cells: { A4: "a" } }], ["set_cells", { cells: { B5: "b" } }], first);
    expect(tables(rows).split("\n").slice(4)).toEqual(["<td>a</td>", "<td></td> | <td>b</td>"]);
    // In one cell: the two texts are both there, each after its mark, and the row keeps its cells. The cell's text is
    // the last one; `tidy` takes the other away, and then the marks.
    const cell = merged(start, ["set_cells", { cells: { A2: "x" } }], ["set_cells", { cells: { A2: "y" } }], first);
    const [one, two] = first == "a" ? ["x", "y"] : ["y", "x"];
    expect(cell).toContain(`<tr><td><!--2-->${one}<!--2-->${two}</td><td></td>`);
    expect(shape(cell, "Sheet1")[1]).toBe(12);
    const tidy = edited(cell, ["tidy", {}]);
    expect(tidy).toContain(`<tr><td><!--2-->${two}</td><td></td>`);
    expect(edited(tidy, ["tidy", { marks: true }])).toContain(`<tr><td>r1</td><td></td><td></td>`);
    expect(edited(tidy, ["tidy", { marks: true }])).toContain(`<tr><td>${two}</td><td></td>`);
    // A text between the rows or the cells (written into a row or a cell that the other person deleted at that
    // moment) goes too.
    expect(edited(tidy.replace("</tr>\n", "</tr>\n<!--2-->=B4*C4\n"), ["tidy", {}])).toBe(tidy);
    expect(edited(tidy.replace("</td><td>", "</td><!--2-->999<td>"), ["tidy", {}])).toBe(tidy);
    expect(edited(tidy.replace("</td><td>", "</td><!--2--><td>"), ["tidy", {}])).toBe(tidy);
    // (A person's own comment in the table is no such text.)
    expect(api.apply(tidy.replace("</tr>\n", "</tr>\n<!-- prices of 2026 -->\n"), "tidy", {})).toEqual([
      { op: "attr", el: 'table.sheet[data-name="Sheet1"]', name: "data-name", value: "Sheet1" },
    ]);
    // Two people take the other text away at one time: it goes one time. And a next text takes the cell whole.
    expect(merged(cell, ["tidy", {}], ["tidy", {}], first)).toBe(tidy);
    expect(edited(cell, ["set_cells", { cells: { A2: "z" } }])).toContain(`<tr><td><!--3-->z</td><td></td>`);
  }
  // A text typed while the other person deletes a column goes with its cell, one column to the left.
  const cols = edited(start, ["set_cells", { at: "B1", values: [["b", "c"]] }]);
  for (const first of ["a", "b"] as const)
    expect(tables(merged(cols, ["set_cells", { cells: { D1: "typed" } }], ["delete_columns", { column: "B" }], first)).split("\n")[1]).toBe(
      "<td>r1</td> | <td>c</td> | <td>typed</td>"
    );
  // A formula typed while the other person puts a column (or a row) before the cells that it names: it goes with its
  // cell, and its mark says that it does not know that edit. The next edit of anybody moves its references.
  const sums = edited(start, ["set_cells", { at: "B3", values: [[2, 10]] }]);
  for (const first of ["a", "b"] as const) {
    const col = merged(sums, ["set_cells", { cells: { E3: "=B3+C3" } }], ["insert_columns", { before: "B" }], first);
    expect(tables(col).split("\n")[3]).toBe("<td>r3</td> | <td></td> | <td>2</td> | <td>10</td> | <td></td> | <td>=B3+C3</td>");
    expect(tables(edited(col, ["tidy", {}])).split("\n")[3]).toBe(
      "<td>r3</td> | <td></td> | <td>2</td> | <td>10</td> | <td></td> | <td>=C3+D3</td>"
    );
    const row = merged(sums, ["set_cells", { cells: { E3: "=B3*2" } }], ["insert_rows", { before: 1 }], first);
    expect(tables(edited(row, ["set_cells", { cells: { A1: "new" } }])).split("\n")[4]).toBe(
      "<td>r3</td> | <td>2</td> | <td>10</td> | <td></td> | <td>=B4*2</td>"
    );
    const gone = merged(sums, ["set_cells", { cells: { E3: "=B3*2" } }], ["delete_rows", { row: 2 }], first);
    expect(tables(edited(gone, ["tidy", {}])).split("\n")[2]).toBe("<td>r3</td> | <td>2</td> | <td>10</td> | <td></td> | <td>=B2*2</td>");
  }
  // Two such edits at that moment, a row above 1 and a column left of B: the table keeps both, and the formula moves
  // by both.
  for (const first of ["a", "b"] as const) {
    // (Two grids ask for it at one time: the formula is there two times, and the next tidy leaves one.)
    const one = merged(sums, ["set_cells", { cells: { E3: "=B3+C3" } }], ["insert_columns", { before: "B" }], first);
    expect(edited(merged(one, ["tidy", {}], ["tidy", {}], "a"), ["tidy", {}])).toBe(edited(one, ["tidy", {}]));
    const base = applyChanges(sums, [
      ...["set_cells", "insert_columns", "insert_rows"].flatMap((edit, i) => {
        const input = [{ cells: { E3: "=B3+C3" } }, { before: "B" }, { before: 1 }][i];
        const r = changesOf(sums, edit, api.apply(sums, edit, input));
        return "changes" in r ? (first == "a" ? r.changes : r.changes) : [];
      }),
    ]);
    expect(base.match(/<!--shape [^>]*-->/g)?.sort()).toEqual(["<!--shape 1 c 1 1-->", "<!--shape 1 r 0 1-->"]);
    expect(tables(edited(base, ["tidy", {}])).split("\n")[4]).toBe(
      "<td>r3</td> | <td></td> | <td>2</td> | <td>10</td> | <td></td> | <td>=C4+D4</td>"
    );
  }
  // A formula typed after that edit knows it, and stays as typed; so does one from before the marks went.
  const after = edited(sums, ["insert_rows", { before: 1 }], ["set_cells", { cells: { E4: "=B4*2" } }], ["tidy", {}]);
  expect(tables(after).split("\n")[4]).toBe("<td>r3</td> | <td>2</td> | <td>10</td> | <td></td> | <td>=B4*2</td>");
  const plain = edited(
    sums,
    ["set_cells", { cells: { E3: "=B3*2" } }],
    ["tidy", { marks: true }],
    ["insert_rows", { before: 9 }],
    ["tidy", {}]
  );
  expect(tables(plain).split("\n")[3]).toBe("<td>r3</td> | <td>2</td> | <td>10</td> | <td></td> | <td>=B3*2</td>");
  // Each cell has an operation of its own: a look is the style attribute, and a column that goes is its cells.
  expect(api.apply(cols, "set_cells", { cells: { A1: { style: "font-weight: bold" } } })).toEqual([
    { op: "attr", el: 'table.sheet[data-name="Sheet1"] > tr:nth-of-type(1) > *:nth-child(1)', name: "style", value: "font-weight: bold" },
  ]);
  // (Each row loses its cell B, and gets an empty cell at its end: its padding.)
  const gone = (api.apply(cols, "delete_columns", { column: "B" }) as { op: string; el?: string }[]).filter((o) => o.op == "remove");
  expect(gone.map((o) => o.el).slice(0, 2)).toEqual([
    'table.sheet[data-name="Sheet1"] > tr:nth-of-type(1) > *:nth-child(2)',
    'table.sheet[data-name="Sheet1"] > tr:nth-of-type(2) > *:nth-child(2)',
  ]);
  expect(gone.length).toBe(33);
  // A cell that gets a new text changes alone, its mark and its whole text: the page's other cells are not written again.
  const r = changesOf(start, "set_cells", api.apply(start, "set_cells", { cells: { A2: "r2!" } }));
  const at = start.indexOf("<!--1-->r2");
  expect("changes" in r && r.changes).toEqual([{ from: at, to: at + 10, insert: "<!--2-->r2!" }]);
});

test("rows, columns and sheets: formulas follow", () => {
  let html = edited(
    PAGE,
    [
      "set_cells",
      {
        at: "A1",
        values: [
          [1, "=A1*2"],
          [2, "=A2*2"],
          [3, "=SUM(A1:A3)"],
        ],
      },
    ],
    ["add_sheet", { name: "Other", values: [["=Sheet1!B3+Sheet1!A1"]] }],
    ["insert_rows", { before: 2 }]
  );
  expect(tables(html)).toContain("\n<td>3</td> | <td>=SUM(A1:A4)</td>\n");
  expect(tables(html)).toContain("<td>=Sheet1!B4+Sheet1!A1</td>");
  html = edited(
    html,
    ["delete_rows", { row: 1, count: 2 }],
    ["insert_columns", { before: "A" }],
    ["rename_sheet", { sheet: "Sheet1", name: "My data" }]
  );
  expect(tables(html)).toContain("\n<td></td> | <td>3</td> | <td>=SUM(B1:B2)</td>\n");
  expect(tables(html)).toContain("<td>='My data'!C2+#REF!</td>");
  html = edited(html, ["set_column_width", { sheet: "My data", widths: { B: 160, D: 80 } }], ["delete_sheet", { sheet: "Other" }]);
  expect(html).toContain('data-name="My data" data-erga-noedit="" data-widths="B:160 D:80">');
  // (The table keeps its edits of rows or columns as comments, until the marks go.)
  expect(html.match(/<!--shape [^>]*-->/g)).toEqual(["<!--shape 1 r 1 1-->", "<!--shape 2 r 0 -2-->", "<!--shape 3 c 0 1-->"]);
  // (Then their count stays: a grid knows by it that another person changed rows or columns.)
  expect(edited(html, ["tidy", { marks: true }]).match(/<!--[^>]*-->/g)).toEqual(["<!--shaped 3-->"]);
  expect(html).not.toContain("Other");
  // A cut from one sheet to another is one edit: an address may name its sheet.
  html = edited(html, ["add_sheet", { name: "B" }], ["set_cells", { sheet: "B", cells: { A1: "moved", "'My data'!B1": "" } }]);
  expect(tables(html)).toContain("\n<td>moved</td>");
  expect(tables(html)).toContain("\n<td></td> | <td></td> | <td>=B1*2</td>\n");
});

test("a format for a range with no last row goes down to the last row with a text", () => {
  const start: [string, unknown] = ["set_cells", { values: [["Item", "Price", "=SUM(B2:B)"], ["Tea", 3], ["Milk", 2], ["Jam"]] }];
  const html = edited(PAGE, start, ["set_format", { range: "B2:B", format: "$0.00" }]);
  expect(tables(html)).toContain(
    [
      "<td>Item</td> | <td>Price</td> | <td>=SUM(B2:B)</td>",
      '<td>Tea</td> | <td data-format="$0.00">3</td>',
      '<td>Milk</td> | <td data-format="$0.00">2</td>',
      '<td>Jam</td> | <td data-format="$0.00"></td>',
    ].join("\n")
  );
  // (No cell under the last row with a text has the format.)
  expect(html.split('data-format="$0.00"').length - 1).toBe(3);
});

test("a sheet that moves stays where it is in the page and has its place among the tabs; typing into it at the same moment stays", () => {
  // (What a copy holds, and the tabs' order after copies, moves, new and deleted sheets: the oracle's law.)
  const start = edited(
    PAGE,
    ["set_cells", { cells: { A1: "Item", B1: "=SUM(B2:B)" } }],
    ["add_sheet", { name: "Two" }],
    ["add_sheet", { name: "Plan", copy: "Sheet1", before: "Two" }]
  );
  const open = (html: string) => [...html.matchAll(/<table[^>]*>/g)].map((m) => m[0].replace(/ class="sheet"| data-erga-noedit=""/g, ""));
  const names = (html: string) => bookOf(html).sheets.map((x) => x.name);
  const html = edited(start, ["move_sheet", { sheet: "Sheet1" }]);
  expect(open(html)).toEqual([
    '<table data-name="Sheet1" data-order="3">',
    '<table data-name="Plan" data-order="1">',
    '<table data-name="Two" data-order="2">',
  ]);
  for (const first of ["a", "b"] as const) {
    const both = merged(
      html,
      ["move_sheet", { sheet: "Sheet1", before: "Two" }],
      ["set_cells", { sheet: "Sheet1", cells: { A2: "typed" } }],
      first
    );
    expect(names(both)).toEqual(["Plan", "Sheet1", "Two"]);
    expect(tables(both)).toContain("<td>Item</td> | <td>=SUM(B2:B)</td>\n<td>typed</td>");
  }
  for (const [input, why] of [
    [{ sheet: "Sheet1" }, 'The sheet "Sheet1" is there already.'],
    [{ sheet: "Two", before: "Two" }, 'The sheet "Two" is there already.'],
    [{ sheet: "Plan", before: "Two" }, 'The sheet "Plan" is there already.'],
    [{ sheet: "Two", before: "None" }, 'There is no sheet "None". The sheets are: Plan, Two, Sheet1.'],
  ] as const)
    expect(() => edited(html, ["move_sheet", input])).toThrow(why);
  expect(() => edited(html, ["add_sheet", { copy: "Two", values: [[1]] }])).toThrow("A new sheet has values or is a copy, not both.");
});

test("undo of new rows gives back a formula that they pushed off the sheet", () => {
  const before = edited(PAGE, ["set_cells", { cells: { A1: "=A100000+B1", B2: "=SUM(A99999:A100000)" } }]);
  const step: [string, unknown] = ["insert_rows", { sheet: "Sheet1", before: 1, count: 2 }];
  const rec = undo.record(bookOf(before), ...step);
  let html = edited(before, step);
  expect(tables(html)).toContain("<td>=#REF!+B3</td>");
  html = edited(html, ...undo.back(bookOf(html), rec).edits!);
  expect(tables(html)).toBe(tables(before));
  // A formula that another person changed since stays as it is.
  html = edited(before, step, ["set_cells", { cells: { A3: "=B3" } }]);
  expect(tables(edited(html, ...undo.back(bookOf(html), rec).edits!))).toContain(
    "\n<td>=B1</td>\n<td></td> | <td>=SUM(A99999:A100000)</td>"
  );
});

test("undo of a deleted row gives its formula back with it, and counts no formula as changed by another person", () => {
  // (The row's own formula comes back with the row's cells: it is not one of the formulas outside that the step changed.)
  const before = edited(PAGE, ["set_cells", { cells: { D2: "=A5&B2" } }]);
  const step: [string, unknown] = ["delete_rows", { sheet: "Sheet1", row: 2 }];
  const rec = undo.record(bookOf(before), ...step);
  const html = edited(before, step);
  const plan = undo.back(bookOf(html), rec);
  expect(plan.stay).toBe(0);
  expect(tables(edited(html, ...plan.edits!))).toBe(tables(before));
});

test("a sort is a step that goes back while its rows are as it left them, and is refused where a formula would be lost", () => {
  const before = edited(PAGE, [
    "set_cells",
    {
      at: "A1",
      values: [
        ["Item", "Cost"],
        ["Pear", 3],
        ["Fig", "=B2+1"],
        ["Kiwi", 2],
      ],
    },
  ]);
  const step = undo.sortStep(bookOf(before), "Sheet1", 1, [4, 2, 3]);
  const sorted = edited(before, step.forward!);
  expect([step.holds!(bookOf(sorted), "inverse"), step.holds!(bookOf(before), "forward")]).toEqual([true, true]);
  expect(tables(edited(sorted, step.inverse!))).toBe(tables(before));
  // Another person's row above, or their text in a sorted row: the step would move other rows than its own.
  for (const theirs of [
    ["insert_rows", { before: 1 }],
    ["set_cells", { cells: { A3: "Plum" } }],
  ] as [string, unknown][])
    expect(step.holds!(bookOf(edited(sorted, theirs)), "inverse")).toBe(false);
  // Fig's formula reads the row above it: in row 1 it would read over the sheet's top.
  expect(undo.sortStep(bookOf(before), "Sheet1", 0, [3, 1, 2]).stop).toBe(
    "B3 would read over the sheet's top in row 1: the rows stay as they are."
  );
});

test("replace_text changes a text wherever cells hold it, in any case: on every sheet or on one, in formulas only when asked; it says when no cell holds the text", () => {
  const html = edited(
    PAGE,
    ["set_cells", { values: [["Q3 plan", "q3", '=LEN("Q3")']] }],
    ["add_sheet", { name: "Next" }],
    ["set_cells", { sheet: "Next", values: [["Q3"]] }]
  );
  const texts = (...edit: [string, unknown]) =>
    [...edited(html, edit).matchAll(/<td[^>]*>(?:<!--[\d.]+-->)?([^<]+)<\/td>/g)].map((m) => m[1]);
  expect(texts("replace_text", { find: "q3", text: "Q4" })).toEqual(["Q4 plan", "Q4", '=LEN("Q3")', "Q4"]);
  expect(texts("replace_text", { sheet: "Next", find: "Q3", text: "" })).toEqual(["Q3 plan", "q3", '=LEN("Q3")']);
  expect(texts("replace_text", { find: "Q3", text: "Q4", formulas: true })[2]).toBe('=LEN("Q4")');
  expect((api.apply(html, "replace_text", { find: "Q9", text: "x" }) as { refused?: string }).refused).toBe(
    'No cell holds "Q9" (formulas were not looked in: formulas: true looks in them too).'
  );
});

test("the page API refuses what it cannot do, and says why", () => {
  const refused = (edit: string, input: unknown) => (api.apply(PAGE, edit, input) as { refused?: string }).refused;
  expect(refused("set_cells", { at: "nope", values: [[1]] })).toBe('at is a cell\'s address, as "B2".');
  expect(refused("delete_sheet", { sheet: "Sheet1" })).toBe("A spreadsheet keeps one sheet at least.");
  expect(refused("add_sheet", { name: "Sheet1" })).toBe('There is a sheet "Sheet1" already.');
  expect(refused("rename_sheet", { sheet: "Sheet1", name: "a!b" })).toBe("A sheet's name is 1 to 31 letters, digits, spaces, and _ . -");
  expect(refused("fly", {})).toBe('The spreadsheet has no edit "fly".');
  expect(refused("set_format", { range: "B2", format: "0.0.0" })).toStartWith('"0.0.0" is no format. A format: "0.00", "#,##0"');
  expect(refused("set_format", { range: "B", format: "0%" })).toBe(
    '"B" is no range, as "B2:D9", "B2:B" (down to the last row), "B:C" (columns) or "2:4" (rows).'
  );
  // (The sheet is the edit's `sheet`: a range names none.)
  expect(refused("set_format", { range: "Sheet1!B:C", format: "0%" })).toStartWith('"Sheet1!B:C" is no range');
  expect(refused("set_format", { range: "A1:Z9999", format: "0%" })).toBe(
    'More than 20000 cells: give whole columns their format, as "B:C".'
  );
  expect(refused("set_freeze", { rows: 101 })).toBe("rows is a whole number from 0 to 100.");
  expect(refused("set_freeze", { rows: 1, columns: -1 })).toBe("columns is a whole number from 0 to 26.");
  expect(refused("sort_rows", { row: 2, order: [2, 2, 3] })).toBe(
    "order has the numbers of the rows from 2 on, each one time, in their new order, as [4, 2, 3]."
  );
  expect(refused("sort_rows", { row: 0, order: [1, 2] })).toBe("row is the first row's number, from 1.");
});
