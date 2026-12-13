// sheet/looks.js: how a sheet's cells look (sheet.js), set by a person: the format row under the formula bar (a
// number's format and decimals, bold, italic, fill, ink, alignment), and the starters of an empty sheet. In a narrow
// window and on a phone the row is behind one button of the formula bar (Format).
//
// A number's format is the cell's data-format, or its column's when whole columns are selected (the page's api.js,
// set_format). The other looks are the cell's style. A fill or an ink is one of six tokens of sheet.css, each with a
// dark pair: "background: var(--sg-fill-yellow)", "color: var(--sg-ink-red)".

import { button, icons, sep } from "../controls.js";
import { K, MAX_ROWS, a1, colName, isBold, lookFrom, patternOf, styleOf, styleWith, withBold } from "./core.js";

const COLORS = ["red", "orange", "yellow", "green", "blue", "purple"];
/** The number formats of the row's menu: what each is called, its pattern (null: none), and how 1234.5 reads in it. */
const FORMATS = [
  { label: "Automatic", pattern: null },
  { label: "Number", pattern: "#,##0.00", hint: "1,234.50" },
  { label: "Money", pattern: "$#,##0.00", hint: "$1,234.50" },
  { label: "Percent", pattern: "0%", hint: "12%" },
  { label: "Date", pattern: "yyyy-mm-dd", hint: "2026-12-03" },
  { label: "Short date", pattern: "mmm d", hint: "Dec 3" },
  { label: "Time", pattern: "h:mm", hint: "9:30" },
];
const KINDS = { num: "Number", cur: "Money", pct: "Percent", date: "Date", time: "Time" };

/** What a new sheet may start from: each a name and its rows of cells, written at A1. */
const STARTERS = [
  {
    name: "Budget",
    values: [
      ["Item", "Planned", "Actual", "Left"],
      ["Rent", "$1,200.00", "$1,200.00", "=B2-C2"],
      ["Food", "$400.00", "$362.50", "=B3-C3"],
      ["Travel", "$150.00", "$89.00", "=B4-C4"],
      ["Total", "=SUM(B2:B4)", "=SUM(C2:C4)", "=B5-C5"],
    ],
  },
  {
    name: "Task list",
    values: [
      ["Task", "Owner", "Due", "Done"],
      ["Book the room", "Ana", "2026-12-18", "TRUE"],
      ["Send the invitations", "Ben", "2026-12-20", "FALSE"],
      ["Open tasks", "=COUNTIF(D2:D3, FALSE)", "", ""],
    ],
  },
  {
    name: "Time log",
    values: [
      ["Day", "From", "To", "Hours"],
      ["Mon", "9:00", "17:30", "=C2-B2"],
      ["Tue", "9:30", "16:45", "=C3-B3"],
      ["Total", "", "", "=SUM(D2:D3)"],
    ],
  },
];

/** The colour's name in a fill or an ink of a style: "yellow" of "var(--sg-fill-yellow)". */
const tokenOf = (value) => /^var\(--sg-(?:fill|ink)-([a-z]+)\)$/.exec(value)?.[1] ?? "";

export const LOOKS_HTML = `<div class="sg-fmt" role="toolbar" aria-label="Format">
    ${button({ label: "Automatic", name: "Number format", cls: "sg-f-num", menu: true }).html}
    ${button({ label: ".0", name: "Fewer decimals", cls: "sg-f-less" }).html}
    ${button({ label: ".00", name: "More decimals", cls: "sg-f-more" }).html}
    ${sep}
    ${button({ label: "B", name: "Bold", cls: "sg-f-bold", pressed: false }).html}
    ${button({ label: "I", name: "Italic", cls: "sg-f-italic", pressed: false }).html}
    ${sep}
    ${button({ label: "Fill", name: "Fill colour", cls: "sg-f-fill", menu: true }).html}
    ${button({ label: "Ink", name: "Text colour", cls: "sg-f-ink", menu: true }).html}
    ${sep}
    ${button({ icon: icons.left, name: "Align left", cls: "sg-f-left", pressed: false }).html}
    ${button({ icon: icons.center, name: "Align center", cls: "sg-f-center", pressed: false }).html}
    ${button({ icon: icons.right, name: "Align right", cls: "sg-f-right", pressed: false }).html}
  </div>`;
export const FORMAT_BUTTON = button({ icon: icons.text, name: "Format", cls: "sg-f-open", pressed: false }).html;

export function installLooks(app) {
  const { el } = app;
  const row = app.root.querySelector(".sg-fmt"),
    q = (name) => row.querySelector(".sg-f-" + name),
    opener = app.root.querySelector(".sg-f-open");
  const active = () => app.sheet().cells.get(K(app.sel.r, app.sel.c));

  /** The selected cells get a style: `change(style, cell)` answers each cell's new one. One step for undo. */
  function restyle(change) {
    if (!app.canEdit()) return;
    const s = app.sheet(),
      b = app.lookBox(),
      cells = [];
    for (let r = b.r1; r <= b.r2; r++)
      for (let c = b.c1; c <= b.c2; c++) {
        const cell = s.cells.get(K(r, c));
        cells.push([r, c, { style: change(cell?.s ?? "", cell) }]);
      }
    app.setCells(cells);
  }
  /** A property of the selected cells' style: the value, or off if the active cell has that value already. */
  const toggle = (name, value) => {
    const on = styleOf(active()?.s, name) != value;
    restyle((style) => styleWith(style, name, on ? value : ""));
  };
  app.bold = () => {
    const on = !isBold(active());
    restyle((style, cell) => withBold(style, on, cell?.h));
  };
  app.italic = () => toggle("font-style", "italic");

  /**
   * The selected cells get a number format (null: none). Whole columns: the format is the columns' own. One step for
   * undo, which gives each cell and column the format that it had.
   */
  app.setFormat = (pattern) => {
    if (!app.canEdit()) return;
    const s = app.sheet(),
      box = app.box(),
      forward = {},
      back = {};
    if (box.r1 == 0 && box.r2 >= MAX_ROWS - 1) {
      forward[`${colName(box.c1)}:${colName(box.c2)}`] = pattern;
      for (let c = box.c1; c <= box.c2; c++)
        if (s.formats.has(c) || pattern) back[`${colName(c)}:${colName(c)}`] = s.formats.get(c) ?? null;
      for (const [k, cell] of s.cells)
        if (cell.f && k % 1024 >= box.c1 && k % 1024 <= box.c2) back[a1(Math.floor(k / 1024), k % 1024)] = cell.f;
    } else {
      const b = app.lookBox(),
        range = `${a1(b.r1, b.c1)}:${a1(b.r2, b.c2)}`;
      if ((b.r2 - b.r1 + 1) * (b.c2 - b.c1 + 1) > 20000) return app.toast("That is too many cells for one format: select whole columns.");
      forward[range] = pattern;
      back[range] = null;
      for (let r = b.r1; r <= b.r2; r++)
        for (let c = b.c1; c <= b.c2; c++) {
          const f = s.cells.get(K(r, c))?.f;
          if (f) back[a1(r, c)] = f;
        }
    }
    if (JSON.stringify(forward) == JSON.stringify(back) || (!pattern && !Object.keys(back).length)) return;
    app.act(["set_format", { sheet: s.name, formats: forward }], ["set_format", { sheet: s.name, formats: back }]);
  };
  /** The format that the active cell's number shows in: its own, or its column's; "" if neither. */
  const formatHere = () => active()?.f || app.sheet().formats.get(app.sel.c) || "";
  /** One decimal more or fewer for the selected cells, from what the active cell shows. */
  function decimals(by) {
    const { r, c } = app.sel,
      look = app.calc.look(app.si, r, c);
    if (app.calc.kind(app.si, r, c) != "num" || look?.k == "date" || look?.k == "time") return app.toast("Decimals are for a number.");
    const now = /\.(\d+)/.exec(app.calc.show(app.si, r, c))?.[1].length ?? 0,
      dec = Math.max(0, Math.min(10, now + by));
    app.setFormat(look && look.k != "plain" ? patternOf(look, dec) : "0" + (dec ? "." + "0".repeat(dec) : ""));
  }

  const under = (b) => ((r) => [r.left, r.bottom + 4, r.top - 4])(b.getBoundingClientRect());
  const ACTS = {
    num: (b) =>
      app.menu(
        FORMATS.map((f) => ({ label: f.label, hint: f.hint, run: () => app.setFormat(f.pattern) })),
        ...under(b)
      ),
    less: () => decimals(-1),
    more: () => decimals(1),
    bold: () => app.bold(),
    italic: () => app.italic(),
    fill: (b) =>
      app.menu(
        [
          ...COLORS.map((name) => ({
            label: name[0].toUpperCase() + name.slice(1),
            swatch: `var(--sg-fill-${name})`,
            run: () => restyle((style) => styleWith(style, "background", `var(--sg-fill-${name})`)),
          })),
          "-",
          { label: "No fill", run: () => restyle((style) => styleWith(style, "background", "")) },
        ],
        ...under(b)
      ),
    ink: (b) =>
      app.menu(
        [
          ...COLORS.map((name) => ({
            label: name[0].toUpperCase() + name.slice(1),
            swatch: `var(--sg-ink-${name})`,
            run: () => restyle((style) => styleWith(style, "color", `var(--sg-ink-${name})`)),
          })),
          "-",
          { label: "Automatic", run: () => restyle((style) => styleWith(style, "color", "")) },
        ],
        ...under(b)
      ),
    left: () => toggle("text-align", "left"),
    center: () => toggle("text-align", "center"),
    right: () => toggle("text-align", "right"),
  };
  // (A press on the row leaves the focus in the grid; a text that is typed is done first, and gets the look.)
  row.addEventListener("mousedown", (e) => e.preventDefault());
  row.addEventListener("click", (e) => {
    const b = e.target.closest(".erga-btn"),
      act = b && /sg-f-(\w+)/.exec(b.className)?.[1];
    if (!act) return;
    if (app.edit) app.commitEdit(0, 0, { stay: true });
    ACTS[act](b);
    if (el.menu.hidden) app.focusGrid();
  });
  opener.addEventListener("mousedown", (e) => e.preventDefault());
  opener.addEventListener("click", () => {
    app.root.classList.toggle("sg-fmt-on");
    app.draw();
  });

  // ---------------------------------------------------------------- an empty sheet

  const empty = Object.assign(document.createElement("div"), { className: "sg-empty", hidden: true });
  el.over.append(empty);
  // (Only its buttons take a press, and the press is theirs: the grid under them selects no cell.)
  empty.addEventListener("mousedown", (e) => e.preventDefault());
  empty.addEventListener("pointerdown", (e) => e.stopPropagation());
  empty.addEventListener("click", (e) => {
    e.stopPropagation();
    const start = STARTERS[e.target.closest("button")?.dataset.i];
    if (!start || !app.canEdit()) return;
    const cells = start.values.flatMap((line, r) => line.map((value, c) => [r, c, { value }]));
    app.setCells(cells);
    app.focusGrid();
  });
  /** A sheet with nothing in it says so in one quiet line, with starters for a person who may edit. Not while a text is typed. */
  function drawEmpty() {
    const ext = app.calc.extent(app.si),
      show = !ext.nr && !app.sheet().cells.size && !app.edit,
      ro = !app.canEdit(true);
    const sig = `${show}|${ro}`;
    if (empty._sig == sig) return;
    empty._sig = sig;
    empty.hidden = !show;
    if (!show) return;
    empty.innerHTML = ro
      ? "<span>This sheet is empty.</span>"
      : `<span>Type in a cell, or start from</span>${STARTERS.map((s, i) => `<button type="button" data-i="${i}">${s.name}</button>`).join("")}`;
  }

  app.drawLooks = () => {
    drawEmpty();
    const ro = !app.canEdit(true);
    row.hidden = ro;
    opener.hidden = ro;
    opener.setAttribute("aria-pressed", String(app.root.classList.contains("sg-fmt-on")));
    if (ro) return;
    const cell = active(),
      style = cell?.s ?? "",
      kind = lookFrom(formatHere())?.k;
    const label = KINDS[kind] ?? "Automatic";
    const span = q("num").querySelector("span");
    if (span.textContent != label) span.textContent = label;
    const press = (name, on) => q(name).setAttribute("aria-pressed", String(!!on));
    press("bold", isBold(cell));
    press("italic", styleOf(style, "font-style") == "italic");
    for (const side of ["left", "center", "right"]) press(side, styleOf(style, "text-align") == side);
    q("fill").style.setProperty("--sg-swatch", tokenOf(styleOf(style, "background")) ? styleOf(style, "background") : "transparent");
    q("ink").style.setProperty("--sg-swatch", tokenOf(styleOf(style, "color")) ? styleOf(style, "color") : "currentColor");
  };
}
