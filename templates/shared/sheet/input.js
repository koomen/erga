// sheet/input.js: a person's keys, pointer and clipboard on a sheet (sheet.js), and the changes they make: clear, fill, paste, bold,
// rows and columns. Each change is one edit of the page (app.setCells, app.reshape): one step for undo.
//
// A mouse selects at the press and edits at a double click. A finger scrolls; its tap selects, a tap on the selected
// cell starts the text, the round handle makes the selection larger, and a long press opens the menu.
//
// Trap: in Erga's editor the page's keys reach Erga's own listeners on the document after these. A key that the sheet
// takes stops here; Erga's shortcuts (isAppKey) go on.

import { K, MAX_COLS, MAX_ROWS, colName, isBold, isFormula, movedRefs, shifted } from "./core.js";
import { fillBlock, fillLine } from "./fill.js";

const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const MOD = isMac ? "⌘" : "Ctrl+";
/** Erga's own shortcuts (shared/browser/app-keys.ts): the sheet lets them pass. */
function isAppKey(e) {
  const mod = isMac ? e.metaKey : e.ctrlKey,
    key = e.key.toLowerCase();
  if (e.key == "Escape") return true;
  if (!mod) return false;
  if (!e.altKey && ["=", "+", "-", "_", "0"].includes(e.key)) return true;
  if (e.shiftKey) return key == "p";
  return key == "j" || key == "k" || key == "/" || key == "?" || key == "s";
}

/** A clipboard's text as rows of cells: tabs between cells, a cell in quotes may hold tabs and line ends. */
function parseTsv(text) {
  const rows = [];
  let row = [],
    cell = "",
    i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch == '"' && !cell) {
      let j = i + 1,
        out = "";
      while (j < text.length && !(text[j] == '"' && text[j + 1] != '"')) {
        out += text[j] == '"' ? (j++, '"') : text[j];
        j++;
      }
      if (j < text.length && (text[j + 1] == "\t" || text[j + 1] == "\n" || j + 1 == text.length)) {
        cell = out;
        i = j + 1;
        continue;
      }
    }
    if (ch == "\t") {
      row.push(cell);
      cell = "";
    } else if (ch == "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
    i++;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}
const tsvCell = (s) => (/[\t\n"]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
const htmlText = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function installInput(app) {
  const { el } = app;
  const sheet = () => app.sheet();
  const filled = (r, c) => {
    const v = app.calc.value(app.si, r, c);
    return v != null && v !== "";
  };
  /** The selection, cut to where the sheet has content (a whole column selected ends at the last row with content). */
  function dataBox() {
    const b = app.box(),
      ext = app.calc.extent(app.si);
    return { r1: b.r1, c1: b.c1, r2: Math.min(b.r2, Math.max(ext.nr - 1, b.r1)), c2: Math.min(b.c2, Math.max(ext.nc - 1, b.c1)) };
  }
  const each = (b, f) => {
    for (let r = b.r1; r <= b.r2; r++) for (let c = b.c1; c <= b.c2; c++) f(r, c);
  };
  const size = (b) => (b.r2 - b.r1 + 1) * (b.c2 - b.c1 + 1);
  /** The selection as it is drawn: only whole rows or columns end where the sheet's content ends. */
  function drawn() {
    const b = app.box(),
      ext = app.calc.extent(app.si);
    return {
      r1: b.r1,
      c1: b.c1,
      r2: b.r2 >= MAX_ROWS - 1 ? Math.max(ext.nr - 1, b.r1) : b.r2,
      c2: b.c2 >= MAX_COLS - 1 ? Math.max(ext.nc - 1, b.c1) : b.c2,
    };
  }
  const cellOf = (r, c) => sheet().cells.get(K(r, c));

  // ---------------------------------------------------------------- moving

  let tabCol = null;
  /** Ctrl+arrow: to the edge of the block of content, or to the next content. */
  function jump(r, c, dr, dc) {
    const ext = app.calc.extent(app.si),
      d = dr || dc;
    const end = dr ? (dr > 0 ? Math.max(ext.nr - 1, r) : 0) : dc > 0 ? Math.max(ext.nc - 1, c) : 0;
    const at = (k) => (dr ? filled(k, c) : filled(r, k));
    let k = dr ? r : c;
    if (k == end) return [r, c];
    if (at(k) && at(k + d)) while (k != end && at(k + d)) k += d;
    else {
      k += d;
      while (k != end && !at(k)) k += d;
    }
    return dr ? [k, c] : [r, k];
  }
  function move(dr, dc, extend, far) {
    const s = app.sel;
    tabCol = null;
    if (extend) {
      const [r2, c2] = far ? jump(s.r2, s.c2, Math.sign(dr), Math.sign(dc)) : [s.r2 + dr, s.c2 + dc];
      app.select(s.r, s.c, r2, c2, { reveal: "corner" });
    } else {
      const [r, c] = far ? jump(s.r, s.c, Math.sign(dr), Math.sign(dc)) : [s.r + dr, s.c + dc];
      app.select(r, c);
    }
  }
  /** After Enter or Tab. Enter after a run of Tabs goes back to the column where the run began. */
  app.advance = (dr, dc, how) => {
    const s = app.sel,
      b = app.box(),
      one = b.r1 == b.r2 && b.c1 == b.c2;
    if (how == "tab" && one && tabCol == null) tabCol = s.c;
    if (how == "enter" && one && tabCol != null && dr > 0) {
      const c = tabCol;
      tabCol = null;
      return app.select(s.r + dr, c);
    }
    if (how != "tab") tabCol = null;
    app.step(dr, dc);
  };

  // ---------------------------------------------------------------- changes

  function clear() {
    // (Not the cells of the rows that a filter hides.)
    const cells = [],
      hid = app.hidden();
    each(dataBox(), (r, c) => app.raw(r, c) && !hid?.set.has(r) && cells.push([r, c, { value: "" }]));
    app.setCells(cells);
  }
  /** The cells that a look is for (sheet/looks.js): the selection as it is drawn, or of a large one the part with content. */
  app.lookBox = () => (size(drawn()) <= 2000 ? drawn() : dataBox());

  function fill(src, dst) {
    if (app.blocked(dst)) return;
    const cells = fillBlock(cellOf, src, dst);
    if (cells.length > 50000) return app.toast("That is too many cells to fill at one time.");
    app.setCells(cells);
    app.select(dst.r1, dst.c1, dst.r2, dst.c2, { reveal: false });
  }
  /** Ctrl+D, or to the right: over the selection as it is drawn, its empty cells too. */
  function fillTo(down) {
    const b = drawn();
    if (app.blocked(b)) return;
    if (size(b) > 50000) return app.toast("That is too many cells to fill at one time.");
    app.setCells(fillLine(cellOf, b, down));
  }
  const fillDown = () => fillTo(true),
    fillRight = () => fillTo(false);

  // ---------------------------------------------------------------- the clipboard

  function copyData(cut) {
    const b = dataBox();
    if (cut && app.blocked(b)) return null;
    if (size(b) > 200000) return (app.toast("That is too many cells to copy at one time."), null);
    const rows = [];
    for (let r = b.r1; r <= b.r2; r++) {
      const row = [];
      for (let c = b.c1; c <= b.c2; c++) row.push(app.calc.show(app.si, r, c));
      rows.push(row);
    }
    const tsv = rows.map((row) => row.map(tsvCell).join("\t")).join("\n");
    // (The table says which copy it is: a paste knows the sheet's own copy by it, not by its text.)
    const id = Math.random().toString(36).slice(2, 10);
    const html = `<table data-sheet-copy="${id}">${rows.map((row) => `<tr>${row.map((v) => `<td>${htmlText(v)}</td>`).join("")}</tr>`).join("")}</table>`;
    // What was typed in the cells, and their looks, as they are now: a paste writes these, whatever changes meanwhile.
    const cells = [];
    for (let r = b.r1; r <= b.r2; r++) {
      const row = [];
      for (let c = b.c1; c <= b.c2; c++) {
        const cell = cellOf(r, c);
        // (A cell that shows a formula's spilled result has no text of its own: the copy takes what it shows.)
        row.push({ t: cell?.t || (app.calc.spilled(app.si, r, c) ? rows[r - b.r1][c - b.c1] : ""), s: cell?.s ?? "", f: cell?.f ?? "" });
      }
      cells.push(row);
    }
    // (shown: the dashed frame is on the cells; it goes when rows, columns or sheets change under it.)
    app.clip = { si: app.si, name: sheet().name, ...b, cut: cut && app.canEdit(), tsv, id, cells, shown: true };
    app.draw();
    return { tsv, html };
  }
  /**
   * `html`: the clipboard's table, if the browser gave it. The sheet's own copy has its mark there; a text from
   * another app has not, though it may read the same ("$9.00"). null (a paste from the menu): the text alone tells.
   */
  function pasteText(text, html = null) {
    if (!app.canEdit()) return;
    text = text.replace(/\r\n?/g, "\n");
    const clip = app.clip,
      b = app.box(),
      cells = [];
    const own = !!clip && (html == null ? text.replace(/\n$/, "") == clip.tsv : html.includes(`data-sheet-copy="${clip.id}"`));
    // A cut whose cells are still where they were: the paste moves them, and every reference to them goes with them.
    const move = own && clip.cut && clip.shown && app.book.sheets[clip.si]?.name == clip.name;
    const to = sheet().name,
      far = [b.r1 - (clip?.r1 ?? 0), b.c1 - (clip?.c1 ?? 0)];
    let h, w, at;
    if (own) {
      h = clip.r2 - clip.r1 + 1;
      w = clip.c2 - clip.c1 + 1;
      at = (i, j) => {
        const cell = clip.cells[i % h][j % w];
        // (A copied formula's references move with it. A moved one keeps them, but for those to the moved cells.)
        return {
          value: move
            ? movedRefs(cell.t, clip.name, to, clip, to, ...far)
            : clip.cut
              ? cell.t
              : shifted(cell.t, b.r1 + i - (clip.r1 + (i % h)), b.c1 + j - (clip.c1 + (j % w))),
          style: cell.s,
          format: cell.f,
        };
      };
    } else {
      const rows = parseTsv(text.replace(/\n$/, ""));
      if (!rows.length) return;
      h = rows.length;
      w = Math.max(...rows.map((row) => row.length));
      at = (i, j) => ({ value: (rows[i % h][j % w] ?? "").replace(/\s*\n\s*/g, " ") });
      app.clip = null;
    }
    // A selection that is a whole number of copies takes them all.
    const fits = (n, unit) => (!move && n > unit && n % unit == 0 && n <= 5000 ? n : unit);
    const H = fits(b.r2 - b.r1 + 1, h),
      W = fits(b.c2 - b.c1 + 1, w);
    if (H * W > 100000) return app.toast("That is too many cells to paste at one time.");
    if (app.blocked({ r1: b.r1, r2: b.r1 + H - 1 })) return;
    for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) cells.push([b.r1 + i, b.c1 + j, at(i, j)]);
    // A move: the cells it came from are emptied, on their own sheet, and the formulas of every sheet that name the
    // moved cells name their new place. All in the same step.
    if (move) {
      const inNew = (si, r, c) => si == app.si && r >= b.r1 && r < b.r1 + H && c >= b.c1 && c < b.c1 + W;
      const inOld = (si, r, c) => si == clip.si && r >= clip.r1 && r <= clip.r2 && c >= clip.c1 && c <= clip.c2;
      each(clip, (r, c) => inNew(clip.si, r, c) || cells.push([r, c, { value: "", style: "", format: "" }, clip.si]));
      app.book.sheets.forEach((s, si) => {
        for (const [k, cell] of s.cells) {
          const r = Math.floor(k / 1024),
            c = k % 1024;
          if (!isFormula(cell.t) || inNew(si, r, c) || inOld(si, r, c)) continue;
          const next = movedRefs(cell.t, s.name, s.name, clip, to, ...far);
          if (next != cell.t) cells.push([r, c, { value: next }, si]);
        }
      });
    }
    if (own && clip.cut) app.clip = null;
    app.setCells(cells);
    app.select(b.r1, b.c1, b.r1 + H - 1, b.c1 + W - 1, { reveal: false });
  }
  const gridHas = (t) => !app.edit && (t == el.ed || t == el.scroll || t == app.root || t == document.body || el.menu.contains(t));
  /** The field that holds the text of a copy from the menu (copyNow), out of sight. */
  const area = Object.assign(document.createElement("textarea"), { className: "sg-live", readOnly: true, tabIndex: -1 });
  area.setAttribute("aria-hidden", "true");
  app.root.append(area);
  let menuCopy = null,
    plain = false;
  function onCopy(e, cut) {
    const data = e.target == area ? menuCopy : gridHas(e.target) ? copyData(cut) : null;
    if (!data) return;
    e.clipboardData.setData("text/plain", data.tsv);
    e.clipboardData.setData("text/html", data.html);
    e.preventDefault();
  }
  // (Also on the document, for when the focus is on the page's body: after a press on a button in Safari.)
  const onClipboard = (type, f) => {
    app.root.addEventListener(type, f);
    document.addEventListener(type, (e) => (e.target == document.body || e.target == document.documentElement) && f(e));
  };
  onClipboard("copy", (e) => onCopy(e, false));
  onClipboard("cut", (e) => onCopy(e, true));
  onClipboard("paste", (e) => {
    if (!gridHas(e.target)) return;
    e.preventDefault();
    pasteText(e.clipboardData.getData("text/plain"), plain ? "" : e.clipboardData.getData("text/html"));
    plain = false;
  });
  /**
   * Copy from the menu. A script may not write the clipboard in every page (a page in a frame), but the browser's own
   * copy of selected text works everywhere: the cells' text goes into a field out of sight, selected, and the copy
   * takes it from there (onCopy gives it the cells as a table too).
   */
  function copyNow(cut) {
    menuCopy = copyData(cut);
    if (!menuCopy) return;
    area.value = menuCopy.tsv || " ";
    area.focus({ preventScroll: true });
    area.setSelectionRange(0, area.value.length);
    try {
      document.execCommand("copy");
    } catch {}
    menuCopy = null;
    area.value = "";
    app.focusGrid();
  }
  /** Paste from the menu: the clipboard, where a script may read it (asked first: a browser that refuses says so in the console); else the sheet's own copy. */
  function pasteNow() {
    const own = () =>
      app.clip
        ? pasteText(app.clip.tsv)
        : app.toast(app.touch ? "To paste text from another app, paste it in the formula bar." : `To paste, press ${MOD}V.`);
    const policy = document.permissionsPolicy ?? document.featurePolicy;
    if (!navigator.clipboard?.readText || policy?.allowsFeature("clipboard-read") === false) return own();
    Promise.resolve()
      .then(() => navigator.clipboard.readText())
      .then((t) => (t ? pasteText(t) : own()), own);
  }

  // ---------------------------------------------------------------- rows and columns

  const rowsOf = (b) => Math.min(b.r2 - b.r1 + 1, 1000),
    colsOf = (b) => Math.min(b.c2 - b.c1 + 1, 100);
  const many = (n, one) => (n > 1 ? `${n} ${one}s` : one);
  function fitWidth() {
    const b = dataBox(),
      s = sheet(),
      ext = app.calc.extent(app.si),
      m = app.metrics();
    const c2 = Math.min(b.c2, b.c1 + 99);
    const widths = {},
      was = {};
    for (let c = b.c1; c <= c2; c++) {
      let w = 0;
      for (let r = 0; r < Math.min(ext.nr, 3000); r++) {
        const shown = app.calc.show(app.si, r, c);
        if (shown) w = Math.max(w, app.textWidth(shown, isBold(s.cells.get(K(r, c)))));
      }
      widths[colName(c)] = w ? Math.max(40, Math.min(600, Math.ceil((w + 2 * m.pad + 4) / app.zoom()))) : null;
      was[colName(c)] = s.widths.get(c) ?? null;
    }
    if (Object.keys(widths).every((k) => widths[k] == was[k])) return;
    // (One step for undo, however many columns.)
    app.act(["set_column_width", { sheet: s.name, widths }], ["set_column_width", { sheet: s.name, widths: was }]);
  }
  // A phone's strip for a selection of more cells than one (parts.js shows it): copy, paste, fill, and the menu.
  const strip = app.root.querySelector(".sg-strip");
  strip.addEventListener("mousedown", (e) => e.preventDefault());
  strip.addEventListener("click", (e) => {
    const act = /sg-s-(\w+)/.exec(e.target.closest(".erga-btn")?.className ?? "")?.[1],
      b = app.box();
    if (act == "copy") copyNow(false);
    else if (act == "paste") pasteNow();
    else if (act == "fill") app.canEdit() && (b.r1 != b.r2 ? fillDown() : fillRight());
    else if (act == "more") {
      const r = strip.getBoundingClientRect();
      openMenu(r.right, r.top, "cell", r.top - 4);
    }
  });

  /** The menu of the cells (kind "cell"), of the rows' heads ("row") or of the columns' heads ("col"). */
  function openMenu(x, y, kind = "cell", above = y - 4) {
    const ro = !app.canEdit(true),
      b = app.box(),
      name = sheet().name;
    const nr = rowsOf(b),
      nc = colsOf(b);
    const items = [
      { label: "Cut", hint: MOD + "X", off: ro, run: () => copyNow(true) },
      { label: "Copy", hint: MOD + "C", run: () => copyNow(false) },
      { label: "Paste", hint: MOD + "V", off: ro, run: pasteNow },
      "-",
      b.r1 != b.r2 && kind != "row" && { label: "Fill down", hint: MOD + "D", off: ro, run: fillDown },
      b.c1 != b.c2 && kind != "col" && { label: "Fill right", off: ro, run: fillRight },
      { label: "Clear", hint: "Del", off: ro, run: clear },
      { label: "Bold", hint: MOD + "B", off: ro, run: () => app.bold() },
      "-",
      kind != "col" && {
        label: `Insert ${many(kind == "row" ? nr : 1, "row")} above`,
        off: ro,
        run: () => app.reshape("insert_rows", { sheet: name, before: b.r1 + 1, count: kind == "row" ? nr : 1 }),
      },
      kind == "row" && {
        label: `Insert ${many(nr, "row")} below`,
        off: ro,
        run: () => app.reshape("insert_rows", { sheet: name, before: b.r2 + 2, count: nr }),
      },
      kind != "row" && {
        label: `Insert ${many(kind == "col" ? nc : 1, "column")} left`,
        off: ro,
        run: () => app.reshape("insert_columns", { sheet: name, before: colName(b.c1), count: kind == "col" ? nc : 1 }),
      },
      kind == "col" && {
        label: `Insert ${many(nc, "column")} right`,
        off: ro || b.c2 + 1 >= MAX_COLS,
        run: () => app.reshape("insert_columns", { sheet: name, before: colName(b.c2 + 1), count: nc }),
      },
      kind != "col" && {
        label: `Delete ${many(kind == "row" ? nr : Math.min(nr, b.r2 - b.r1 + 1), "row")}`,
        off: ro,
        run: () => app.blocked(b) || app.reshape("delete_rows", { sheet: name, row: b.r1 + 1, count: nr }),
      },
      kind != "row" && {
        label: `Delete ${many(nc, "column")}`,
        off: ro,
        run: () => app.reshape("delete_columns", { sheet: name, column: colName(b.c1), count: nc }),
      },
      // (A finger has no double click on a column's edge, which fits its width.)
      kind == "col" && app.touch && { label: "Fit width", off: ro, run: fitWidth },
    ].filter(Boolean);
    app.menu(items, x, y, above);
  }

  // ---------------------------------------------------------------- keys

  function navKey(e) {
    const mod = e.metaKey || e.ctrlKey,
      k = e.key,
      s = app.sel;
    if (k.startsWith("Arrow") && !e.altKey) {
      move(k == "ArrowDown" ? 1 : k == "ArrowUp" ? -1 : 0, k == "ArrowRight" ? 1 : k == "ArrowLeft" ? -1 : 0, e.shiftKey, mod);
      return true;
    }
    if (k == "Tab" && !mod && !e.altKey) return (app.advance(0, e.shiftKey ? -1 : 1, "tab"), true);
    if (k == "Enter" && !mod && !e.altKey) return (app.advance(e.shiftKey ? -1 : 1, 0, "enter"), true);
    if ((k == "PageDown" || k == "PageUp") && !mod) return (move((k == "PageDown" ? 1 : -1) * app.pageRows(), 0, e.shiftKey, false), true);
    if (k == "Home") {
      tabCol = null;
      const [r, c] = mod ? [0, 0] : [e.shiftKey ? s.r2 : s.r, 0];
      return (e.shiftKey ? app.select(s.r, s.c, r, c, { reveal: "corner" }) : app.select(r, c), true);
    }
    if (k == "End") {
      tabCol = null;
      const ext = app.calc.extent(app.si);
      const [r, c] = mod ? [Math.max(0, ext.nr - 1), Math.max(0, ext.nc - 1)] : [e.shiftKey ? s.r2 : s.r, Math.max(0, ext.nc - 1)];
      return (e.shiftKey ? app.select(s.r, s.c, r, c, { reveal: "corner" }) : app.select(r, c), true);
    }
    if (k == "F2") return (app.startEdit("edit"), true);
    // F6: from the grid to the name box, then the sheets' tabs, then the grid again.
    if (k == "F6") return (el.name.focus(), true);
    // The next sheet and the one before: Alt+Down and Alt+Up, or Ctrl+PageDown and Ctrl+PageUp where the browser leaves them.
    if ((e.altKey && (k == "ArrowDown" || k == "ArrowUp")) || (mod && (k == "PageDown" || k == "PageUp"))) {
      const n = app.book.sheets.length;
      app.show((app.si + (k == "ArrowDown" || k == "PageDown" ? 1 : n - 1)) % n);
      return true;
    }
    if (k == "Backspace" || k == "Delete") return (app.canEdit() && clear(), true);
    if (k == "Escape") {
      if (!app.clip) return false;
      app.clip = null;
      app.draw();
      return true;
    }
    if (k == "ContextMenu" || (k == "F10" && e.shiftKey)) {
      const at = app.screenRect({ r1: s.r, c1: s.c, r2: s.r, c2: s.c });
      return (openMenu(at.left + 12, at.bottom), true);
    }
    if (k == " " && (e.shiftKey || e.ctrlKey) && !e.metaKey && !e.altKey) {
      // (All the rows, or the columns, of the selection, whichever way it was made: the active cell's end stays.)
      const b = app.box();
      if (e.shiftKey) app.select(s.r, 0, s.r == b.r1 ? b.r2 : b.r1, MAX_COLS - 1, { reveal: false });
      else app.select(0, s.c, MAX_ROWS - 1, s.c == b.c1 ? b.c2 : b.c1, { reveal: false });
      return true;
    }
    if (mod && !e.altKey) {
      const key = k.toLowerCase();
      if (key == "a") return (app.select(0, 0, MAX_ROWS - 1, MAX_COLS - 1, { reveal: false }), true);
      if (key == "z") return (e.shiftKey ? app.redo() : app.undo(), true);
      if (key == "y" && !e.shiftKey) return (app.redo(), true);
      if (key == "b" && !e.shiftKey) return (app.bold(), true);
      if (key == "i" && !e.shiftKey) return (app.italic(), true);
      if (key == "d" && !e.shiftKey) return (app.canEdit() && fillDown(), true);
      // (⌘H is the Mac's own: there ⌘⇧H opens the replace.)
      if (key == "f" || key == "h") return (app.openFind(key == "h"), true);
      // (The sort and the filter of the active cell's column, without a pointer: the panel of the header's arrow.)
      if (key == "l" && e.shiftKey) return (app.openFilter(s.c), true);
      // (With Shift, the paste that comes with this key takes the values alone: no formula, no look.)
      if (key == "v") plain = e.shiftKey;
      return false;
    }
    // A key that types, while the focus is on the grid and not in the hidden editor: the text starts, and the key goes in it.
    if (k.length == 1 && !e.altKey && e.target != el.ed) return !app.startEdit("enter", { text: "" });
    return false;
  }

  // (A text that waits for the pencil ends at Escape, from any part of the sheet.)
  app.root.addEventListener(
    "keydown",
    (e) => {
      if (e.key != "Escape" || !app.edit || app.canEdit(true)) return;
      e.preventDefault();
      e.stopPropagation();
      app.cancelEdit();
    },
    true
  );
  app.root.addEventListener("keydown", (e) => {
    const t = e.target;
    // (A browser that makes no paste for ⌘⇧V: the next key ends the wait for it.)
    plain = false;
    if (e.defaultPrevented || t == el.name || el.menu.contains(t) || t.closest(".sg-foot")) return;
    if (e.isComposing || e.keyCode == 229) return e.stopPropagation();
    const inGrid = t == el.ed || t == el.scroll || t == el.input;
    const taken = app.edit ? app.editKey(e) : inGrid && t != el.input ? navKey(e) : false;
    if (taken) e.preventDefault();
    if (taken || (inGrid && !isAppKey(e)) || (e.key == "Escape" && app.closeMenu())) e.stopPropagation();
  });
  // A key while the focus is on the page's body (Safari leaves it there after a press on a button): the grid's.
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || (e.target != document.body && e.target != document.documentElement)) return;
    if (app.edit || !el.menu.hidden || e.isComposing || e.keyCode == 229) return;
    if (navKey(e)) {
      e.preventDefault();
      e.stopPropagation();
    }
  });
  // What a person types in the sheet stays the sheet's: Erga's editor, which listens on the document, does not see it.
  for (const type of [
    "keyup",
    "keypress",
    "beforeinput",
    "input",
    "compositionstart",
    "compositionupdate",
    "compositionend",
    "paste",
    "copy",
    "cut",
  ])
    app.root.addEventListener(type, (e) => e.stopPropagation());

  // ---------------------------------------------------------------- the pointer

  let drag = null,
    press = null, // a finger's press: { x, y, timer (for the long press), long, drag }
    scrollTimer = 0;
  const anchorBox = () => {
    const b = app.box();
    return { r: b.r1, c: b.c1 };
  };
  const endEdit = () => app.edit && app.commitEdit(0, 0, { stay: true, blur: app.touch });

  function selectHead(at, extend) {
    const s = app.sel;
    if (at.head == "corner") app.select(0, 0, MAX_ROWS - 1, MAX_COLS - 1, { reveal: false });
    else if (at.head == "col") app.select(0, extend ? s.c : at.c, MAX_ROWS - 1, at.c, { reveal: false });
    else app.select(extend ? s.r : at.r, 0, at.r, MAX_COLS - 1, { reveal: false });
  }
  /** The block that a drag of the fill handle to a cell gives: the selection, made longer along the way that the pointer went further. */
  function fillBox(src, at) {
    const dv = at.r > src.r2 ? at.r - src.r2 : at.r < src.r1 ? src.r1 - at.r : 0,
      dh = at.c > src.c2 ? at.c - src.c2 : at.c < src.c1 ? src.c1 - at.c : 0;
    if (!dv && !dh) return null;
    return dv >= dh
      ? { ...src, r1: Math.min(src.r1, at.r), r2: Math.max(src.r2, at.r) }
      : { ...src, c1: Math.min(src.c1, at.c), c2: Math.max(src.c2, at.c) };
  }
  function dragTo(x, y) {
    const at = app.cellAt(x, y);
    if (drag.kind == "sel") app.select(drag.r, drag.c, at.r, at.c, { reveal: false });
    else if (drag.kind == "col") app.select(0, drag.c, MAX_ROWS - 1, at.c, { reveal: false });
    else if (drag.kind == "row") app.select(drag.r, 0, at.r, MAX_COLS - 1, { reveal: false });
    else if (drag.kind == "point") app.pointAt(drag.r, drag.c, at.r, at.c);
    else if (drag.kind == "fill") {
      app.drag = { fill: fillBox(drag.src, at) };
      app.render();
    } else if (drag.kind == "width") {
      const box = el.scroll.getBoundingClientRect(),
        scale = box.width / el.scroll.offsetWidth || 1;
      sheet().widths.set(drag.c, Math.round(Math.max(24, Math.min(1000, drag.w + (x - drag.x) / scale / app.zoom()))));
      app.render();
    }
  }
  /** While a drag is past the grid's edge, the grid scrolls that way. */
  function autoScroll(x, y) {
    clearInterval(scrollTimer);
    if (!drag || drag.kind == "width") return;
    const box = el.scroll.getBoundingClientRect(),
      m = app.metrics();
    const dx = x < box.left + m.hw + 8 ? -1 : x > box.right - 12 ? 1 : 0,
      dy = y < box.top + m.hh + 6 ? -1 : y > box.bottom - 12 ? 1 : 0;
    if (!dx && !dy) return;
    scrollTimer = setInterval(() => {
      if (!drag) return clearInterval(scrollTimer);
      el.scroll.scrollBy(dx * m.cw * 0.5, dy * m.rh);
      dragTo(x, y);
    }, 60);
  }
  function startDrag(e, d) {
    drag = d;
    try {
      el.scroll.setPointerCapture(e.pointerId);
    } catch {}
  }

  el.scroll.addEventListener("mousedown", (e) => {
    // The focus is the grid's to give: a press on a cell must not take it from the text that is typed.
    if (!(e.target == el.ed && app.edit)) e.preventDefault();
  });
  // Whether the person uses a finger: known from each press on the sheet, on any of its parts.
  app.root.addEventListener("pointerdown", (e) => (app.touch = e.pointerType == "touch"), true);
  // A text that can not be written (the pencil went off while it was typed) keeps its cell: no press selects another.
  for (const type of ["pointerdown", "click", "dblclick", "contextmenu"])
    el.scroll.addEventListener(
      type,
      (e) => {
        if (!app.edit || app.canEdit(true) || e.target == el.ed) return;
        e.stopPropagation();
        e.preventDefault();
        if (type == "pointerdown") app.commitEdit();
      },
      true
    );
  el.scroll.addEventListener("pointerdown", (e) => {
    // (A header's arrow is a button: its click opens the column's filter, sheet/table.js.)
    // (So is the link under a cell that opens an address: the click follows it.)
    if ((e.target == el.ed && app.edit) || e.target.classList.contains("sg-arrow") || el.tip.contains(e.target)) return;
    const at = app.cellAt(e.clientX, e.clientY);
    if (!at.inside) return; // (a scroll bar)
    tabCol = null;
    const onHandle = e.target == el.handle;
    if (app.touch) {
      // A finger: a drag scrolls, a tap comes as a click (below). Only the handle and a column's edge start a drag here.
      clearTimeout(press?.timer);
      press = { x: e.clientX, y: e.clientY, timer: setTimeout(() => longPress(e.clientX, e.clientY), 520) };
      if (onHandle && !app.edit) {
        clearTimeout(press.timer);
        press.drag = true;
        const a = anchorBox();
        startDrag(e, { kind: "sel", r: a.r, c: a.c, menu: true });
      } else if (at.head == "col" && at.edge >= 0 && !app.edit && app.canEdit(true)) {
        clearTimeout(press.timer);
        press.drag = true;
        startDrag(e, { kind: "width", c: at.edge, x: e.clientX, w: app.colWidth(at.edge), was: sheet().widths.get(at.edge) ?? null });
      }
      return;
    }
    if (e.button != 0) return;
    if (onHandle) {
      if (app.canEdit()) startDrag(e, { kind: "fill", src: dataBox() });
      return;
    }
    if (at.head) {
      if (at.head == "col" && at.edge >= 0 && app.canEdit(true)) {
        endEdit();
        return startDrag(e, {
          kind: "width",
          c: at.edge,
          x: e.clientX,
          w: app.colWidth(at.edge),
          was: sheet().widths.get(at.edge) ?? null,
        });
      }
      endEdit();
      selectHead(at, e.shiftKey);
      if (at.head != "corner") startDrag(e, at.head == "col" ? { kind: "col", c: app.sel.c } : { kind: "row", r: app.sel.r });
      return app.focusGrid();
    }
    if (app.edit) {
      if (app.canPoint()) {
        app.pointAt(at.r, at.c);
        return startDrag(e, { kind: "point", r: at.r, c: at.c });
      }
      endEdit();
    }
    const s = app.sel;
    if (e.shiftKey) app.select(s.r, s.c, at.r, at.c, { reveal: false });
    else app.select(at.r, at.c);
    startDrag(e, { kind: "sel", r: app.sel.r, c: app.sel.c });
    app.focusGrid();
  });
  el.scroll.addEventListener("pointermove", (e) => {
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 8) clearTimeout(press.timer);
    if (!drag) {
      if (e.pointerType == "mouse") {
        const at = app.cellAt(e.clientX, e.clientY);
        el.scroll.classList.toggle("sg-resize", at.head == "col" && at.edge >= 0 && app.canEdit(true));
      }
      return;
    }
    dragTo(e.clientX, e.clientY);
    autoScroll(e.clientX, e.clientY);
  });
  const endDrag = (e) => {
    clearTimeout(press?.timer);
    clearInterval(scrollTimer);
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.kind == "fill") {
      const dst = app.drag?.fill;
      app.drag = null;
      if (dst && e.type == "pointerup") fill(d.src, dst);
      else app.render();
    } else if (d.kind == "width") {
      const s = sheet(),
        w = s.widths.get(d.c),
        col = colName(d.c);
      if (e.type == "pointerup" && w != null && w != d.w)
        app.act(
          ["set_column_width", { sheet: s.name, widths: { [col]: w } }],
          ["set_column_width", { sheet: s.name, widths: { [col]: d.was } }]
        );
      else {
        d.was == null ? s.widths.delete(d.c) : s.widths.set(d.c, d.was);
        app.render();
      }
    } else if (d.menu && e.type == "pointerup") {
      const b = app.box(),
        at = app.screenRect(b);
      // (On a phone the selection has its strip under the grid: no menu over the cells.)
      if (!app.phone && (b.r1 != b.r2 || b.c1 != b.c2)) openMenu(at.left + 8, at.bottom + 8);
    }
    if (!app.edit && !d.menu) app.focusGrid();
  };
  el.scroll.addEventListener("pointerup", endDrag);
  el.scroll.addEventListener("pointercancel", endDrag);

  // A cell that opens an address: a reader's click or tap on it opens it; with the pencil, a click with ⌘ (Ctrl).
  app.modClick = isMac ? "⌘-click" : "Ctrl-click";
  el.scroll.addEventListener("click", (e) => {
    if (app.edit || press?.long || press?.drag || e.target.closest(".sg-arrow, .sg-tip")) return;
    if (app.canEdit(true) && (app.touch || !(isMac ? e.metaKey : e.ctrlKey))) return;
    const at = app.cellAt(e.clientX, e.clientY);
    const link = at.inside && !at.head ? app.calc.link(app.si, at.r, at.c) : "";
    if (link) open(link, "_blank", "noopener,noreferrer");
  });
  // A tap of a finger.
  el.scroll.addEventListener("click", (e) => {
    if (!app.touch || (e.target == el.ed && app.edit) || e.target == el.handle || el.tip.contains(e.target)) return;
    // (Not the click that ends a long press or a drag of the handle.)
    if (press?.long || press?.drag) return;
    const at = app.cellAt(e.clientX, e.clientY);
    if (!at.inside) return;
    if (at.head) {
      endEdit();
      selectHead(at, false);
      return app.focusGrid();
    }
    if (app.edit) {
      if (app.canPoint()) return app.pointAt(at.r, at.c);
      endEdit();
    }
    const b = app.box();
    // (A sheet that is read only says so.)
    if (b.r1 == b.r2 && b.c1 == b.c2 && at.r == b.r1 && at.c == b.c1) return void app.startEdit("edit", { box: "bar" });
    app.select(at.r, at.c);
    app.focusGrid();
  });
  /** A long press (and a right click): the cell under it is selected if the selection does not hold it, and the menu opens. */
  function menuAt(x, y, finger = false) {
    const at = app.cellAt(x, y);
    if (!at.inside) return;
    endEdit();
    const b = app.box();
    const whole =
      at.head == "col"
        ? b.r1 == 0 && b.r2 >= MAX_ROWS - 1 && at.c >= b.c1 && at.c <= b.c2
        : at.head == "row"
          ? b.c1 == 0 && b.c2 >= MAX_COLS - 1 && at.r >= b.r1 && at.r <= b.r2
          : false;
    if (at.head) whole || selectHead(at, false);
    else if (!(at.r >= b.r1 && at.r <= b.r2 && at.c >= b.c1 && at.c <= b.c2)) app.select(at.r, at.c);
    // (Under a finger the menu would cover the cell: it opens under the cell, or over it.)
    const cell = finger && !at.head ? app.screenRect({ r1: at.r, c1: at.c, r2: at.r, c2: at.c }) : null;
    openMenu(x, cell ? cell.bottom + 6 : y, at.head == "col" ? "col" : at.head == "row" ? "row" : "cell", cell ? cell.top - 6 : y - 4);
  }
  function longPress(x, y) {
    if (drag || !el.menu.hidden) return;
    press.long = true;
    menuAt(x, y, true);
  }
  // Two fingers on the grid zoom it, as Erga's zoom keys do (grid.js, zoomBy): the bars keep their size. The press
  // that began with the first finger is no tap and no long press.
  let pinch = null;
  const span = (e) => Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
  el.scroll.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length != 2) return;
      clearTimeout(press?.timer);
      if (press) press.drag = true;
      pinch = { span: span(e), zoom: app.zoom() };
    },
    { passive: true }
  );
  el.scroll.addEventListener(
    "touchmove",
    (e) => {
      if (!pinch || e.touches.length != 2) return;
      if (e.cancelable) e.preventDefault();
      const k = (pinch.zoom * span(e)) / pinch.span / app.zoom();
      if (Math.abs(k - 1) > 0.03) app.zoomBy(k);
    },
    { passive: false }
  );
  for (const type of ["touchend", "touchcancel"]) el.scroll.addEventListener(type, () => (pinch = null));

  el.scroll.addEventListener("contextmenu", (e) => {
    if (e.target == el.ed && app.edit) return;
    e.preventDefault();
    // (A long press of a finger opens the menu itself; some browsers then also ask for the context menu.)
    if (press?.long && !el.menu.hidden) return;
    menuAt(e.clientX, e.clientY);
  });
  el.scroll.addEventListener("dblclick", (e) => {
    if (app.touch || (e.target == el.ed && app.edit)) return;
    const at = app.cellAt(e.clientX, e.clientY);
    if (!at.inside) return;
    // (The press on the handle captured the pointer: the double click comes to the scroll box, so its place tells.)
    const hb = el.handle.getBoundingClientRect();
    const onHandle =
      !el.handle.hidden && e.clientX >= hb.left - 4 && e.clientX <= hb.right + 4 && e.clientY >= hb.top - 4 && e.clientY <= hb.bottom + 4;
    if (onHandle) {
      // The fill goes down as far as the column beside it has content.
      const b = dataBox();
      const side = b.c1 > 0 && filled(b.r2 + 1, b.c1 - 1) ? b.c1 - 1 : filled(b.r2 + 1, b.c2 + 1) ? b.c2 + 1 : -1;
      let r = b.r2;
      while (side >= 0 && r + 1 < MAX_ROWS && filled(r + 1, side)) r++;
      if (r > b.r2 && app.canEdit()) fill(b, { ...b, r2: r });
    } else if (at.head == "col" && at.edge >= 0) {
      if (!app.canEdit()) return;
      const b = app.box();
      if (!(b.r1 == 0 && b.r2 >= MAX_ROWS - 1 && at.edge >= b.c1 && at.edge <= b.c2))
        app.select(0, at.edge, MAX_ROWS - 1, at.edge, { reveal: false });
      fitWidth();
    } else if (!at.head) app.startEdit("edit");
  });
  // A press on the sheet's other parts (the foot, a gap): the keys go to the grid again.
  app.root.addEventListener("pointerup", (e) => {
    if (e.target.closest("input, button, .sg-scroll, .sg-menu") || app.edit) return;
    app.focusGrid();
  });
}
