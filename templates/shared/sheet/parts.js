// sheet/parts.js: the parts of a sheet around its grid (sheet.js): the formula bar with the name box, the sheets' tabs,
// the line that tells a selection's sum or an error's reason, the menu, and the short notice. Every control is a
// <button>: in Erga's editor a click on one is the page's own. The buttons, the menu's items and the keys over a
// phone's keyboard are Erga's shared controls (controls.js, with their look in erga.css).

import { button, icons, keyRow, menuKey } from "../controls.js";
import { MAX_COLS, MAX_ROWS, a1, format, isErr, isHeaderRow } from "./core.js";
import { FORMAT_BUTTON, LOOKS_HTML } from "./looks.js";

/** The keys that a formula needs, in a row over a phone's keyboard: what each shows, and what it types where that differs. */
const KEYS = ["=", "(", ")", ":", ",", "+", "−", "×", "÷", "$", '"', "<", ">", "&", "%", "!"];
const TYPES = { "−": "-", "×": "*", "÷": "/" };
const TEXT_INPUT = 'spellcheck="false" autocomplete="off" autocapitalize="off" autocorrect="off"';

export const SKELETON = `<div class="sg">
  <div class="sg-bar">
    <input class="sg-name" aria-label="Selected cells" ${TEXT_INPUT}>
    <span class="sg-fx" aria-hidden="true">fx</span>
    <input class="sg-in" aria-label="Formula bar" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="sg-hint" enterkeyhint="enter" ${TEXT_INPUT}>
    ${FORMAT_BUTTON}
    ${button({ icon: icons.undo, name: "Undo", cls: "sg-undo" }).html}
    ${button({ icon: icons.redo, name: "Redo", cls: "sg-redo" }).html}
    ${button({ icon: icons.close, name: "Cancel  Esc", cls: "sg-cancel" }).html}
    ${button({ icon: icons.check, name: "Done  Enter", cls: "sg-ok" }).html}
  </div>
  ${LOOKS_HTML}
  <div class="sg-strip" role="toolbar" aria-label="Selected cells" hidden>
    ${button({ label: "Copy", cls: "sg-s-copy" }).html}
    ${button({ label: "Paste", cls: "sg-s-paste" }).html}
    ${button({ label: "Fill", name: "Fill down, or to the right", cls: "sg-s-fill" }).html}
    ${button({ icon: icons.more, name: "More", cls: "sg-s-more" }).html}
  </div>
  <div class="sg-scroll" tabindex="-1" role="application" aria-roledescription="spreadsheet" aria-label="Sheet">
    <div class="sg-pane">
      <div class="sg-colhead"><div class="sg-corner"></div></div>
      <div class="sg-fz sg-fz-r"></div>
      <div class="sg-fz sg-fz-c"></div>
      <div class="sg-fz sg-fz-x"></div>
      <div class="sg-rowhead"><div class="sg-fz-rh"></div></div>
      <div class="sg-lines"></div>
      <div class="sg-cells"></div>
      <div class="sg-over">
        <div class="sg-range" hidden></div>
        <div class="sg-ants" hidden></div>
        <div class="sg-fillbox" hidden></div>
        <div class="sg-frame" hidden></div>
        <div class="sg-active"></div>
        <div class="sg-handle" hidden></div>
        <div class="sg-tip" hidden></div>
        <input class="sg-ed" aria-label="Cell" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="sg-hint" enterkeyhint="enter" ${TEXT_INPUT}>
      </div>
    </div>
  </div>
  <div class="sg-hint erga-pop" id="sg-hint" hidden></div>
  <div class="sg-keys"></div>
  <div class="sg-foot">
    <div class="sg-tabs" role="tablist" aria-label="Sheets"></div>
    ${button({ icon: icons.plus, name: "Add a sheet", cls: "sg-add" }).html}
    <div class="sg-fnote" hidden><span></span>${button({ label: "Clear", name: "Clear the filter" }).html}</div>
    <div class="sg-status"></div>
  </div>
  <div class="sg-menu erga-menu erga-pop" role="menu" hidden></div>
  <div class="sg-panel erga-pop" role="dialog" aria-label="Filter, or find and replace" hidden></div>
  <div class="sg-toast" role="status" aria-live="polite" hidden></div>
  <div class="sg-live" aria-live="polite"></div>
</div>
<div class="sg-print"></div>`;

export const UNSAVED = "Not saved: this page is on a plain server.";
const NAME = /^[\p{L}\p{N}_][\p{L}\p{N}_ .\-]{0,30}$/u;
const NAME_RULE = "A sheet's name is 1 to 31 letters, digits, spaces, and _ . -";
const fmt = (n) => (Number.isInteger(n) ? n.toLocaleString("en-US") : n.toLocaleString("en-US", { maximumFractionDigits: 2 }));

export function installParts(app) {
  const { el } = app;

  // ---------------------------------------------------------------- the notice

  let toastDue = 0;
  app.toast = (text) => {
    el.toast.textContent = text;
    el.toast.hidden = false;
    clearTimeout(toastDue);
    toastDue = setTimeout(() => (el.toast.hidden = true), Math.min(7000, 2200 + text.length * 35));
  };

  // ---------------------------------------------------------------- the menu

  /**
   * Opens a menu at a place of the window, or with its foot at `above` where there is no room under that place.
   * items: { label, hint, swatch, run, off } or "-" (a line between two groups). An item that is off has no row; with
   * no row, there is no menu. swatch: a colour, shown before the label.
   */
  app.menu = (items, x, y, above = y - 4) => {
    const m = el.menu;
    m.innerHTML = "";
    for (const it of items) {
      if (it == "-") {
        if (m.lastChild?.tagName == "BUTTON") m.append(Object.assign(document.createElement("div"), { className: "sg-sep" }));
        continue;
      }
      if (it.off) continue;
      const b = Object.assign(document.createElement("button"), { type: "button", className: "erga-mi", textContent: it.label });
      b.setAttribute("role", "menuitem");
      if (it.swatch) b.prepend(Object.assign(document.createElement("i"), { className: "sg-swatch", style: `background:${it.swatch}` }));
      if (it.hint && !app.phone) b.append(Object.assign(document.createElement("kbd"), { textContent: it.hint }));
      b._run = it.run;
      m.append(b);
    }
    if (m.lastChild?.className == "sg-sep") m.lastChild.remove();
    if (!m.firstChild) return;
    m.hidden = false;
    const box = app.root.getBoundingClientRect(),
      scale = box.width / app.root.offsetWidth || 1;
    const w = m.offsetWidth,
      h = m.offsetHeight;
    const left = Math.max(6, Math.min((x - box.left) / scale, app.root.clientWidth - w - 6)),
      top = (y - box.top) / scale;
    m.style.left = left + "px";
    m.style.top = Math.max(6, top + h > app.root.clientHeight - 6 ? (above - box.top) / scale - h : top) + "px";
    if (!app.touch) m.querySelector(".erga-mi")?.focus({ preventScroll: true });
  };
  /** Closes the menu. `refocus`: the keys go to the grid again (not when a press elsewhere closed it). */
  app.closeMenu = (refocus = true) => {
    if (el.menu.hidden) return false;
    el.menu.hidden = true;
    if (refocus) app.focusGrid();
    return true;
  };
  el.menu.addEventListener("click", (e) => {
    const b = e.target.closest(".erga-mi");
    if (!b) return;
    app.closeMenu();
    b._run?.();
  });
  el.menu.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key == "Enter" || e.key == " ") return; // (the button's own click)
    if (e.key == "Escape" || e.key == "Tab") app.closeMenu();
    else if (!menuKey(el.menu, e)) return;
    e.preventDefault();
  });
  addEventListener("pointerdown", (e) => !el.menu.contains(e.target) && app.closeMenu(false), true);
  addEventListener("blur", () => app.closeMenu(false));
  addEventListener("resize", () => app.closeMenu(false));

  // ---------------------------------------------------------------- the keys over a phone's keyboard

  const keys = keyRow({
    keys: KEYS,
    on: (key) => app.typeKey(TYPES[key] ?? key),
    done: () => app.edit && app.commitEdit(0, 0, { stay: true, blur: true }),
  }).el;
  keys.classList.add("sg-keys");
  el.keys.replaceWith(keys);
  el.keys = keys;

  // ---------------------------------------------------------------- the tabs

  let tabsSig = "";
  function drawTabs() {
    const names = app.book.sheets.map((s) => s.name);
    const sig = JSON.stringify([names, app.si]);
    if (sig == tabsSig || el.tabs.querySelector(".sg-rename")) return;
    tabsSig = sig;
    el.tabs.innerHTML = "";
    names.forEach((name, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "sg-tab" + (i == app.si ? " sg-on" : "");
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", i == app.si);
      b.tabIndex = i == app.si ? 0 : -1;
      b.textContent = name;
      b.dataset.i = i;
      el.tabs.append(b);
    });
    el.tabs.querySelector(".sg-on")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }
  function rename(i) {
    if (!app.canEdit()) return;
    const tab = el.tabs.children[i],
      old = app.book.sheets[i].name;
    if (!tab) return;
    const box = Object.assign(document.createElement("input"), { className: "sg-rename", value: old });
    box.setAttribute("aria-label", "Sheet name");
    box.maxLength = 31;
    box.style.width = Math.max(48, tab.offsetWidth) + "px";
    tab.replaceWith(box);
    box.focus();
    box.select();
    let done = false;
    /** Ends the box. save "key" (Enter): a name that cannot be stays in the box, to change it; true (the focus left): the old name stays. */
    const end = (save) => {
      if (done) return;
      const name = box.value.trim();
      const why =
        !save || !name || name == old
          ? ""
          : !NAME.test(name)
            ? NAME_RULE
            : app.book.sheets.some((s, j) => j != i && s.name.toLowerCase() == name.toLowerCase())
              ? `There is a sheet "${name}" already.`
              : "";
      if (why) app.toast(why);
      if (why && save == "key") return box.select();
      done = true;
      box.remove();
      tabsSig = "";
      drawTabs();
      app.focusGrid();
      if (save && name && name != old && !why)
        app.act(["rename_sheet", { sheet: old, name }], ["rename_sheet", { sheet: name, name: old }], { goto: name });
    };
    box.addEventListener("keydown", (e) => {
      if (e.key == "Enter") end("key");
      else if (e.key == "Escape") end(false);
      else if (e.key != "Tab") return e.stopPropagation();
      e.preventDefault();
      e.stopPropagation();
    });
    box.addEventListener("blur", () => end(true));
  }
  function addSheet() {
    if (app.edit) app.commitEdit(0, 0);
    let name = "",
      n = app.book.sheets.length + 1;
    const taken = (x) => app.book.sheets.some((s) => s.name.toLowerCase() == x.toLowerCase());
    do name = `Sheet${n++}`;
    while (taken(name));
    app.reshape("add_sheet", { name }, { goto: name });
    app.focusGrid();
  }
  function tabMenu(i, x, y) {
    const name = app.book.sheets[i].name,
      ro = !app.canEdit(true);
    app.menu(
      [
        { label: "Rename", off: ro, run: () => rename(i) },
        { label: "Delete", off: ro || app.book.sheets.length < 2, run: () => app.reshape("delete_sheet", { sheet: name }) },
      ],
      x,
      y
    );
  }
  // (While a text is typed, a press on a tab leaves the focus in the text.)
  el.tabs.addEventListener("mousedown", (e) => app.edit && e.preventDefault());
  // A finger has no right click: a long press on a tab opens its menu, and so does a tap on the tab that is in view.
  let held = null;
  el.tabs.addEventListener("pointerdown", (e) => {
    const b = e.target.closest(".sg-tab");
    clearTimeout(held?.timer);
    held = null;
    if (!b || e.pointerType != "touch" || app.edit) return;
    held = { x: e.clientX, y: e.clientY, was: +b.dataset.i == app.si, long: false };
    held.timer = setTimeout(() => {
      held.long = true;
      app.tabTo(+b.dataset.i);
      const r = el.tabs.children[app.si]?.getBoundingClientRect() ?? b.getBoundingClientRect();
      tabMenu(app.si, r.left, r.top - 4);
    }, 520);
  });
  for (const type of ["pointerup", "pointercancel", "pointerleave"]) el.tabs.addEventListener(type, () => clearTimeout(held?.timer));
  el.tabs.addEventListener(
    "pointermove",
    (e) => held && Math.hypot(e.clientX - held.x, e.clientY - held.y) > 8 && clearTimeout(held.timer)
  );
  el.tabs.addEventListener("click", (e) => {
    const b = e.target.closest(".sg-tab");
    if (!b || held?.long) return;
    if (held?.was && !app.edit) {
      const r = b.getBoundingClientRect();
      return tabMenu(+b.dataset.i, r.left, r.top - 4);
    }
    app.tabTo(+b.dataset.i);
  });
  el.tabs.addEventListener("dblclick", (e) => {
    // (Two taps of a finger are no double click: a tap on the tab in view opens its menu.)
    const b = e.target.closest(".sg-tab");
    if (b && !app.edit && !app.touch) rename(+b.dataset.i);
  });
  el.tabs.addEventListener("contextmenu", (e) => {
    const b = e.target.closest(".sg-tab");
    if (!b) return;
    e.preventDefault();
    if (app.edit) return;
    app.tabTo(+b.dataset.i);
    tabMenu(+b.dataset.i, e.clientX, e.clientY);
  });
  el.tabs.addEventListener("keydown", (e) => {
    const b = e.target.closest(".sg-tab");
    if (!b) return;
    const i = +b.dataset.i,
      n = app.book.sheets.length;
    if (e.key == "ArrowRight" || e.key == "ArrowLeft") {
      app.tabTo((i + (e.key == "ArrowRight" ? 1 : n - 1)) % n);
      el.tabs.querySelector(".sg-on")?.focus();
    } else if (e.key == "F2") rename(i);
    else if (e.key == "F6" || e.key == "Escape") app.focusGrid();
    else if (e.key == "ContextMenu" || (e.key == "F10" && e.shiftKey)) {
      const r = b.getBoundingClientRect();
      tabMenu(i, r.left, r.top - 4);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  });
  app.root.querySelector(".sg-add").addEventListener("click", addSheet);
  app.renameSheet = rename;

  // ---------------------------------------------------------------- the name box

  const boxText = () => {
    const b = app.box();
    if (b.r1 == b.r2 && b.c1 == b.c2) return a1(b.r1, b.c1);
    const rows = b.c1 == 0 && b.c2 >= MAX_COLS - 1,
      cols = b.r1 == 0 && b.r2 >= MAX_ROWS - 1;
    if (rows && cols) return "All";
    if (cols) return a1(0, b.c1).replace(/\d+$/, "") + ":" + a1(0, b.c2).replace(/\d+$/, "");
    if (rows) return `${b.r1 + 1}:${b.r2 + 1}`;
    return a1(b.r1, b.c1) + ":" + a1(b.r2, b.c2);
  };
  // A press in the name box selects its text, to type over it. (Safari takes the selection off at the mouse's release.)
  let fresh = false;
  el.name.addEventListener("focus", () => {
    el.name.select();
    fresh = true;
    setTimeout(() => (fresh = false), 400);
  });
  el.name.addEventListener("mouseup", (e) => fresh && e.preventDefault());
  el.name.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key == "Escape") {
      el.name.value = boxText();
      app.focusGrid();
    } else if (e.key == "F6") {
      el.tabs.querySelector(".sg-on")?.focus();
    } else if (e.key == "Enter") {
      const p = app.placeOf(el.name.value);
      if (!p) return app.toast(`"${el.name.value.trim()}" is not a cell or a range, as "B2" or "A1:C9".`);
      app.show(p.si);
      app.select(p.r1, p.c1, Math.min(p.r2, MAX_ROWS - 1), Math.min(p.c2, MAX_COLS - 1), { reveal: !p.open });
      app.focusGrid();
    } else return;
    e.preventDefault();
  });
  el.name.addEventListener("blur", () => (el.name.value = boxText()));

  // ---------------------------------------------------------------- the line at the foot

  /**
   * What the foot says: a file that did not load, the selection's sum; on a plain server, that changes are not kept.
   * (Why a cell shows an error is in the note at the cell: grid.js.)
   */
  function statusText() {
    if (app.fnError) return { text: app.fnError, bad: true };
    // (On a phone this line is a label over the grid: the note comes one time, as a notice. See sheet.js, act.)
    const unsaved = app.mode() == "local" && app.changed && !app.phone ? UNSAVED : "";
    const b = app.box(),
      ext = app.calc.extent(app.si);
    const r2 = Math.min(b.r2, ext.nr - 1),
      c2 = Math.min(b.c2, ext.nc - 1);
    if ((b.r1 == b.r2 && b.c1 == b.c2) || (r2 - b.r1 + 1) * (c2 - b.c1 + 1) > 200000) return { text: unsaved };
    let sum = 0,
      n = 0,
      filled = 0;
    // The numbers' unit: money of one kind, percentages or times keep it in the sum; dates, or two kinds, have no sum.
    const looks = new Map();
    // (Not the rows that a filter hides.)
    const hid = app.hidden();
    for (let i = b.r1; i <= r2; i++)
      for (let j = b.c1; !hid?.set.has(i) && j <= c2; j++) {
        const v = app.calc.value(app.si, i, j);
        if (v == null || v === "") continue;
        filled++;
        if (typeof v == "number" && !isErr(v)) {
          sum += v;
          n++;
          if (looks.size < 3 && n <= 2000) {
            const f = app.calc.look(app.si, i, j),
              unit = !f || f.k == "plain" || f.k == "num" ? "" : f.k + (f.sym ?? "");
            if (!looks.has(unit)) looks.set(unit, f);
          }
        }
      }
    const [unit, look] = looks.size == 1 ? [...looks][0] : ["mixed", null];
    const say = (v) => (unit ? format(v, { ...look, dec: Math.max(look.dec ?? 0, look.k == "cur" ? 2 : 0), fix: true }) : fmt(v));
    const sums = n > 1 && looks.size == 1 && look?.k != "date";
    return { text: sums ? `Sum ${say(sum)}   Average ${say(sum / n)}   Count ${filled}` : filled > 1 ? `Count ${filled}` : unsaved };
  }

  // ---------------------------------------------------------------- print

  // Paper gets the sheets as plain tables of what the cells show, as far as their content goes: not the grid.
  const paper = app.root.parentElement.querySelector(".sg-print");
  const printIn = () => {
    paper.textContent = "";
    app.book.sheets.forEach((s, si) => {
      const ext = app.calc.extent(si),
        rows = Math.min(ext.nr, 5000);
      if (!rows) return;
      const table = document.createElement("table");
      if (app.book.sheets.length > 1) table.createCaption().textContent = s.name;
      const headRow = isHeaderRow(
        rows,
        ext.nc,
        s.cells,
        (c) => app.calc.show(si, 0, c),
        (c, r) => app.calc.kind(si, r, c)
      );
      // The frozen rows (or a first row of names) are the table's head: paper has them on each page. The rows that
      // the view's filter hides are not on paper.
      const head = Math.max(s.freeze[0], headRow ? 1 : 0),
        hid = si == app.si ? app.hidden() : null;
      const thead = head ? table.createTHead() : null;
      const tbody = table.createTBody();
      for (let r = 0; r < rows; r++) {
        if (hid?.set.has(r)) continue;
        const inHead = r < head;
        const tr = (inHead ? thead : tbody).insertRow();
        for (let c = 0; c < ext.nc; c++) {
          const td = document.createElement(inHead ? "th" : "td"),
            cell = s.cells.get(r * 1024 + c);
          td.textContent = app.calc.show(si, r, c);
          if (cell?.s) td.style.cssText = cell.s;
          const kind = app.calc.kind(si, r, c);
          if (kind) td.className = "sg-" + kind;
          if (cell?.h) td.classList.add("sg-th");
          tr.append(td);
        }
      }
      paper.append(table);
    });
  };
  addEventListener("beforeprint", printIn);
  addEventListener("afterprint", () => (paper.textContent = ""));

  app.drawParts = () => {
    const ro = !app.canEdit(true);
    app.root.classList.toggle("sg-editing", !!app.edit);
    app.root.classList.toggle("sg-ro", ro);
    if (document.activeElement != el.name) el.name.value = boxText();
    if (!app.edit) {
      const raw = app.raw(app.sel.r, app.sel.c);
      if (el.input.value != raw) el.input.value = raw;
      if (el.ed.value) el.ed.value = "";
    }
    el.input.readOnly = ro;
    el.scroll.setAttribute("aria-label", `Sheet ${app.sheet().name}`);
    drawTabs();
    app.drawLooks();
    // (A phone's strip for a selection of more cells than one; a reader's has Copy and the menu.)
    const b = app.box(),
      strip = app.root.querySelector(".sg-strip");
    strip.hidden = !app.phone || !!app.edit || (b.r1 == b.r2 && b.c1 == b.c2);
    for (const e of strip.querySelectorAll(".sg-s-paste, .sg-s-fill")) e.hidden = ro;
    const st = statusText();
    if (el.status.textContent != st.text) el.status.textContent = st.text;
    el.status.classList.toggle("sg-bad", !!st.bad);
    // (On a phone the line is a label over the grid's lower edge, clear of the first rows.)
    el.status.style.bottom = app.phone && st.text ? app.root.clientHeight - el.scroll.offsetTop - el.scroll.offsetHeight + 8 + "px" : "";
    el.status.title = st.text;
  };
}
