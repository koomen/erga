// sheet/table.js: a sheet as a table (sheet.js): its rows and columns that stay in place (freeze), its rows in
// another order (sort), and the rows that a filter leaves in view. Freeze and sort are edits of the page's api.js
// (set_freeze, sort_rows), each one step for undo.
//
// A filter is a view, not an edit: it hides rows for this person alone, and it is kept in the page's address after
// the selection (";B=Rent,Food": column B shows these texts; ";B!=Rent": all but these), so a link carries it. The
// rows under the table's header are its rows. The grid gives a hidden row no height (grid.js); the keys step over
// it; a change of a block that holds hidden rows is refused (blocked), so that no cell changes out of sight. (A
// column that goes is in sight, whole: its delete is not refused.)
//
// The panel is one box for the filter of a column and for find and replace (find.js): beside its place on a desktop,
// a sheet at the window's foot on a phone.
//
// A sort moves whole rows, never one column's cells: the rows of the block around the active cell (as far as an empty
// row), or the selected rows when more than one is selected. The frozen rows, or a first row of names over numbers,
// are the table's header and stay.

import { button } from "../controls.js";
import { esc } from "../local.js";
import { MAX_ROWS, colIndex, colName, isErr, isHeaderRow } from "./core.js";
import { sortStep } from "./undo.js";

/** A value's kind for the order of a sort: numbers, texts, true and false, errors, empty. */
const kindOf = (v) => (v == null || v === "" ? 4 : isErr(v) ? 3 : typeof v == "number" ? 0 : typeof v == "boolean" ? 2 : 1);
/** The order of two values of a column ({ v, k: its kind }): empty ones are last both ways. */
const byValue = (x, y, sign) =>
  x.k != y.k
    ? (x.k - y.k) * (x.k == 4 || y.k == 4 ? 1 : sign)
    : (x.k == 1 ? x.v.localeCompare(y.v, undefined, { numeric: true, sensitivity: "base" }) : x.k == 0 || x.k == 2 ? x.v - y.v : 0) * sign;
/** A filter's value in the address: an empty text has a sign of its own. */
const enc = (v) => (v === "" ? "%00" : encodeURIComponent(v));
const LISTED = 1000;

export function installTable(app) {
  const { el } = app;

  // ---------------------------------------------------------------- the panel

  const panel = app.root.querySelector(".sg-panel");
  /** Opens the panel with its content (HTML) at a place of the window; `on`: what a click, a change or a key in it does. */
  app.openPanel = (kind, html, on, x = 0, y = 0) => {
    app.closeMenu(false);
    panel.dataset.kind = kind;
    panel.innerHTML = html;
    panel._on = on;
    panel.hidden = false;
    const box = app.root.getBoundingClientRect(),
      scale = box.width / app.root.offsetWidth || 1;
    const fixed = app.phone || kind == "find";
    panel.style.left = fixed ? "" : Math.max(6, Math.min((x - box.left) / scale, app.root.clientWidth - panel.offsetWidth - 6)) + "px";
    panel.style.top = fixed
      ? app.phone
        ? ""
        : el.scroll.offsetTop + app.metrics().hh + 6 + "px"
      : Math.max(6, Math.min((y - box.top) / scale, app.root.clientHeight - panel.offsetHeight - 6)) + "px";
    return panel;
  };
  app.closePanel = (refocus = true) => {
    if (panel.hidden) return false;
    panel.hidden = true;
    panel.innerHTML = "";
    if (refocus) app.focusGrid();
    return true;
  };
  app.panelKind = () => (panel.hidden ? "" : panel.dataset.kind);
  for (const type of ["click", "change", "input"]) panel.addEventListener(type, (e) => panel._on?.(e));
  panel.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key == "Escape") {
      e.preventDefault();
      return app.closePanel();
    }
    panel._on?.(e);
  });
  // (A press outside closes a column's filter; find and replace stays while a person works in the cells.)
  addEventListener("pointerdown", (e) => panel.dataset.kind == "filter" && !panel.contains(e.target) && app.closePanel(false), true);

  // ---------------------------------------------------------------- the header, and the filter

  let heads = null;
  /** How many rows at the sheet's top are its table's header: the frozen rows, or a first row of names over numbers. */
  app.headRows = () => {
    const s = app.sheet(),
      si = app.si,
      calc = app.calc;
    if (heads?.calc == calc && heads.si == si && heads.fr == s.freeze[0]) return heads.n;
    const ext = calc.extent(si);
    const named = isHeaderRow(
      ext.nr,
      ext.nc,
      s.cells,
      (c) => calc.show(si, 0, c),
      (c, r) => calc.kind(si, r, c)
    );
    heads = { calc, si, fr: s.freeze[0], n: Math.max(s.freeze[0], named ? 1 : 0) };
    return heads.n;
  };

  /** The view's filter: { sheet: its sheet's name, cols: Map(column -> { keep, vals: Set of shown texts }) }, or null. */
  app.filter = null;
  /** The filter of the sheet in view, by column; null if it has none. */
  app.filterCols = () => (app.filter && app.filter.sheet == app.sheet().name ? app.filter.cols : null);
  /** The filter as the address has it, after the selection. */
  app.filterText = () =>
    [...(app.filterCols() ?? [])].map(([c, f]) => `;${colName(c)}${f.keep ? "" : "!"}=${[...f.vals].map(enc).join(",")}`).join("");
  /** Reads the filter from the address's parts after the selection. */
  app.readFilter = (parts) => {
    const cols = new Map();
    for (const part of parts) {
      const m = /^([A-Za-z]{1,2})(!?)=(.*)$/.exec(part);
      if (!m) continue;
      const c = colIndex(m[1]);
      const vals = m[3].split(",").map((v) => {
        try {
          return decodeURIComponent(v).replace("\0", "");
        } catch {
          return v;
        }
      });
      cols.set(c, { keep: !m[2], vals: new Set(vals) });
    }
    app.filter = cols.size ? { sheet: app.sheet().name, cols } : null;
  };
  let hid = null;
  /** The rows that the filter hides: { list: their numbers in order, set }, or null. */
  app.hidden = () => {
    const cols = app.filterCols();
    if (!cols || !app.calc) return null;
    if (hid?.calc == app.calc && hid.cols == cols) return hid.rows;
    const si = app.si,
      nr = app.calc.extent(si).nr,
      list = [];
    for (let r = app.headRows(); r < nr; r++)
      for (const [c, f] of cols)
        if (f.vals.has(app.calc.show(si, r, c)) != f.keep) {
          list.push(r);
          break;
        }
    hid = { calc: app.calc, cols, rows: list.length ? { list, set: new Set(list) } : null };
    return hid.rows;
  };
  /** A row that shows: the row itself, or the next one that the filter does not hide, on the way `d` (1 or -1). */
  app.shownRow = (r, d) => {
    const h = app.hidden();
    if (!h?.set.has(r)) return r;
    let x = r;
    while (h.set.has(x)) x += d;
    if (x < 0 || x >= MAX_ROWS) for (x = r; h.set.has(x); ) x -= d;
    return x;
  };
  /** Whether the filter hides rows of a block: a change of the block would change cells that do not show. Says so. */
  app.blocked = (b) => {
    if (!app.hidden()?.list.some((r) => r >= b.r1 && r <= b.r2)) return false;
    app.toast("The filter hides rows here: clear it to change them.");
    return true;
  };
  function setFilter(c, f) {
    const cols = new Map(app.filterCols() ?? []);
    if (f) cols.set(c, f);
    else cols.delete(c);
    app.filter = cols.size ? { sheet: app.sheet().name, cols } : null;
    app.select(app.sel.r, app.sel.c);
  }
  app.clearFilter = () => {
    app.filter = null;
    app.select(app.sel.r, app.sel.c);
  };

  /** The filter of a column, with its sort: a list of the column's texts, each with a tick while its rows show. */
  app.openFilter = (c) => {
    const si = app.si,
      calc = app.calc,
      head = app.headRows(),
      seen = new Map();
    for (let r = head; r < calc.extent(si).nr; r++) {
      const text = calc.show(si, r, c);
      if (!seen.has(text)) seen.set(text, calc.value(si, r, c));
    }
    const vals = [...seen].map(([t, v]) => ({ t, v, k: kindOf(v) })).sort((x, y) => byValue(x, y, 1));
    const f = app.filterCols()?.get(c),
      on = (t) => !f || f.vals.has(t) == f.keep,
      ro = !app.canEdit(true);
    const b = (label, cls) => button({ label, cls }).html;
    const html = `${ro ? "" : `<div class="sg-p-row">${b("Sort A to Z", "sg-p-az")}${b("Sort Z to A", "sg-p-za")}</div>`}
      ${vals.length > 10 ? '<input class="sg-p-text" placeholder="Search" aria-label="Search the values" spellcheck="false" autocomplete="off">' : ""}
      <div class="sg-p-row">${b("All", "sg-p-all")}${b("None", "sg-p-none")}</div>
      <div class="sg-p-list" role="group" aria-label="Column ${colName(c)}'s values">${vals
        .slice(0, LISTED)
        .map(
          (x, i) =>
            `<label><input type="checkbox" data-i="${i}"${on(x.t) ? " checked" : ""}><span>${x.t === "" ? "<i>Empty</i>" : esc(x.t)}</span></label>`
        )
        .join("")}</div>
      ${vals.length > LISTED ? `<div class="sg-p-note">The first ${LISTED} of ${vals.length} values.</div>` : ""}
      <div class="sg-p-row sg-p-end">${b("Clear filter", "sg-p-clear")}${b("Done", "sg-p-done")}</div>`;
    const at = app.screenRect({ r1: Math.max(0, head - 1), c1: c, r2: Math.max(0, head - 1), c2: c });
    const p = app.openPanel(
      "filter",
      html,
      (e) => {
        const boxes = [...p.querySelectorAll(".sg-p-list input")],
          is = (cls) => !!e.target.closest?.("." + cls);
        if (e.type == "input" && is("sg-p-text")) {
          const q = e.target.value.trim().toLowerCase();
          for (const x of boxes) x.parentElement.hidden = !!q && !vals[x.dataset.i].t.toLowerCase().includes(q);
          return;
        }
        if (e.type == "click") {
          if (is("sg-p-az") || is("sg-p-za")) return (app.closePanel(), app.sortBy(c, is("sg-p-za"), true));
          if (is("sg-p-done")) return app.closePanel();
          if (is("sg-p-clear")) return (app.closePanel(), setFilter(c, null));
          if (!is("sg-p-all") && !is("sg-p-none")) return;
          for (const x of boxes) if (!x.parentElement.hidden) x.checked = is("sg-p-all");
        } else if (e.type != "change") return;
        // (A value that the list does not hold stays as it was.)
        const shown = new Set(vals.filter((x, i) => (i < LISTED ? boxes[i].checked : on(x.t))).map((x) => x.t));
        const keep = shown.size <= vals.length / 2;
        setFilter(
          c,
          shown.size == vals.length ? null : { keep, vals: keep ? shown : new Set(vals.filter((x) => !shown.has(x.t)).map((x) => x.t)) }
        );
      },
      at.left,
      at.bottom + 2
    );
    if (!app.touch) p.querySelector("input, button")?.focus({ preventScroll: true });
  };
  el.scroll.addEventListener(
    "click",
    (e) => {
      // (The selection's handle may lie over the arrow of a selected header: a tap there is the arrow's.)
      const over = e.target == el.handle ? document.elementsFromPoint(e.clientX, e.clientY) : [e.target];
      const arrow = over.find((x) => x.classList?.contains("sg-arrow"));
      if (!arrow) return;
      e.stopPropagation();
      if (app.edit) app.commitEdit(0, 0, { stay: true });
      app.openFilter(+arrow.dataset.c);
    },
    true
  );

  /** The foot's note of the filter: how many of the table's rows show, with a button that clears it. */
  const note = app.root.querySelector(".sg-fnote");
  note.querySelector("button").addEventListener("click", () => (app.clearFilter(), app.focusGrid()));
  app.drawTable = () => {
    const on = !!app.filterCols();
    note.hidden = !on;
    if (!on) return;
    const all = Math.max(0, app.calc.extent(app.si).nr - app.headRows()),
      text = `${all - (app.hidden()?.list.length ?? 0)} of ${all} rows`;
    if (note.firstElementChild.textContent != text) note.firstElementChild.textContent = text;
  };

  // ---------------------------------------------------------------- freeze and sort

  /** How many of the sheet's rows and columns stay in place (null: as it is). */
  app.setFreeze = (rows, columns) => {
    const s = app.sheet(),
      [r, c] = s.freeze;
    rows ??= r;
    columns ??= c;
    if (rows == r && columns == c) return;
    app.act(["set_freeze", { sheet: s.name, rows, columns }], ["set_freeze", { sheet: s.name, rows: r, columns: c }]);
  };

  /** The rows that a sort moves, as [first, last]; null if there are not two. `table`: the rows under the header, whatever is selected. */
  function sortRows(table) {
    const si = app.si,
      calc = app.calc,
      ext = calc.extent(si),
      head = app.headRows(),
      b = table ? { r1: head, r2: head } : app.box();
    const filled = (r) => {
      for (let c = 0; c < ext.nc; c++) if (calc.show(si, r, c) !== "") return true;
      return false;
    };
    let r1 = Math.max(b.r1, head),
      r2 = Math.min(b.r2, ext.nr - 1);
    if (b.r1 == b.r2) {
      if (r1 != b.r1 || r1 > r2 || !filled(r1)) return null;
      while (r1 > head && filled(r1 - 1)) r1--;
      while (r2 + 1 < ext.nr && filled(r2 + 1)) r2++;
    }
    return r2 > r1 ? [r1, r2] : null;
  }

  /** Sorts the table's rows by a column's values: numbers, then texts, then true and false, then errors; empty cells last. */
  app.sortBy = (c, down, table = false) => {
    if (!app.canEdit()) return;
    const rows = sortRows(table);
    if (!rows) return app.toast("There are no rows to sort here.");
    const [r1, r2] = rows,
      s = app.sheet();
    if (app.blocked({ r1, r2 })) return;
    if (r2 - r1 >= 20000) return app.toast("That is too many rows to sort at one time.");
    const keys = [];
    for (let r = r1; r <= r2; r++) {
      const v = app.calc.value(app.si, r, c);
      keys.push({ r, v, k: kindOf(v) });
    }
    keys.sort((x, y) => byValue(x, y, down ? -1 : 1) || x.r - y.r);
    if (keys.every((x, i) => x.r == r1 + i)) return app.toast(`Column ${colName(c)} is in that order already.`);
    const step = sortStep(
      app.book,
      s.name,
      r1,
      keys.map((x) => x.r + 1)
    );
    if (step.stop) return app.toast(step.stop);
    app.act(step.forward, step.inverse, { holds: step.holds });
  };

  /** The table's part of the menu of a cell, a column's head or a row's head. */
  app.tableItems = (kind) => {
    const ro = !app.canEdit(true),
      b = app.box(),
      [fr, fc] = app.sheet().freeze,
      c = app.sel.c;
    return [
      "-",
      kind != "row" && { label: "Sort A to Z", off: ro, run: () => app.sortBy(c, false) },
      kind != "row" && { label: "Sort Z to A", off: ro, run: () => app.sortBy(c, true) },
      kind != "row" && { label: "Filter", run: () => app.openFilter(c) },
      kind != "row" && !!app.filterCols() && { label: "Clear the filter", run: app.clearFilter },
      kind == "row" &&
        b.r2 < 100 &&
        b.r2 + 1 != fr && { label: `Freeze up to row ${b.r2 + 1}`, off: ro, run: () => app.setFreeze(b.r2 + 1, null) },
      kind == "row" && fr > 0 && { label: "Unfreeze rows", off: ro, run: () => app.setFreeze(0, null) },
      kind == "col" &&
        b.c2 < 26 &&
        b.c2 + 1 != fc && { label: `Freeze up to column ${colName(b.c2)}`, off: ro, run: () => app.setFreeze(null, b.c2 + 1) },
      kind == "col" && fc > 0 && { label: "Unfreeze columns", off: ro, run: () => app.setFreeze(null, 0) },
    ].filter(Boolean);
  };
}
