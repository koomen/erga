// sheet/grid.js: the grid of a sheet (sheet.js). It draws only the cells in view. Rows have one height, columns their own widths.
// The column and row heads stay in place (position: sticky); the cells, the lines and the selection are placed by
// their own left and top, inside one pane as large as the sheet. An empty cell has no element.
//
// A sheet's frozen rows and columns (its freeze) are drawn a second time, in three layers that the browser keeps in
// place as the pane scrolls (position: sticky, as the heads): the rows ("r"), the columns ("c") and their corner
// ("x"). Each has its own ground, lines, cells and the part of the selection that is on it. The pane's own cells
// scroll under them. What else may be on a frozen cell (the editor, the note, the handle) is placed where the cell
// shows, at each scroll.
//
// The grid zooms itself (`zoomBy`: Erga's zoom keys and pinch, through window.ergaZoom): its rows, columns and type
// get larger or smaller, and the bars around it keep their size. A column's kept width is its width at 100%.
//
// Trap: places are in the pane's own px. A page may be drawn at a scale (a frame that its parent scales): `cellAt`
// divides a pointer's place by that scale, measured from the scroll box.

import { K, MAX_COLS, MAX_ROWS, colName, isBold, isHeaderRow } from "./core.js";

const DESK = { rh: 24, hh: 24, hw: 44, cw: 96, pad: 6, font: 13 };
const PHONE = { rh: 36, hh: 30, hw: 40, cw: 104, pad: 7, font: 15 };
/** The colours of the references of the formula that is typed, by their order (sheet.css: --sg-ref-n). */
export const REF_COLORS = 5;

export function installGrid(app) {
  const { el } = app;
  let m = DESK,
    zoom = 1,
    sized = "1|false",
    xs = [0],
    NR = 0,
    NC = 0,
    grown = { si: -1, r: 0, c: 0 },
    view = { r0: 0, r1: 0, c0: 0, c1: 0 },
    // How many rows and columns stay in place: the sheet's freeze, as far as it leaves room for the rest.
    fr = 0,
    fc = 0,
    // The rows that the view's filter hides (sheet/table.js): { list: their numbers in order, set }, or null.
    hid = null,
    font = null,
    ctx = null;
  /** The layers of the frozen cells: each its element, cells, lines, ground, and its parts of the selection. */
  const layers = Object.fromEntries(
    ["r", "c", "x"].map((k) => {
      const host = el.pane.querySelector(".sg-fz-" + k);
      const part = (cls) => host.appendChild(Object.assign(document.createElement("div"), { className: cls, hidden: true }));
      return [
        k,
        { host, cells: new Map(), lines: { v: [], h: [] }, bg: part("sg-fz-bg"), range: part("sg-range"), active: part("sg-active") },
      ];
    })
  );
  const rowHeads = el.rowhead.querySelector(".sg-fz-rh"),
    corner = el.colhead.querySelector(".sg-corner");
  const cellEls = new Map(),
    colEls = new Map(),
    rowEls = new Map(),
    refEls = [],
    lines = { v: [], h: [] },
    measured = new Map();

  const colW = (c) => xs[c + 1] - xs[c];
  /** How many hidden rows are before a row. */
  function off(r) {
    if (!hid) return 0;
    let lo = 0,
      hi = hid.list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (hid.list[mid] < r) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  /** A row's top in the pane: a hidden row has no height. */
  const top = (r) => (r - off(r)) * m.rh;
  /** The row that shows at a height of the pane. */
  function rowAt(y) {
    const v = Math.max(0, Math.floor(y / m.rh));
    if (!hid) return Math.min(NR - 1, v);
    let lo = 0,
      hi = NR - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (mid + 1 - off(mid + 1) > v) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }
  const shows = (r) => !hid?.set.has(r);
  function colAt(x) {
    if (x <= 0) return 0;
    if (x >= xs[NC]) return NC - 1;
    let lo = 0,
      hi = NC - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (xs[mid] <= x) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** The sheet's size: as far as its content, the selection and the scroll go, and some more. */
  function layout() {
    const base = app.phone ? PHONE : DESK;
    m = zoom == 1 ? base : Object.fromEntries(Object.entries(base).map(([k, v]) => [k, Math.round(v * zoom)]));
    // (The sizes that the styles know, for this view at this zoom.)
    if (sized != `${zoom}|${app.phone}`) {
      sized = `${zoom}|${app.phone}`;
      for (const k of ["rh", "hh", "hw", "pad"]) el.scroll.style.setProperty(`--sg-${k}`, zoom == 1 ? "" : m[k] + "px");
      el.scroll.style.fontSize = zoom == 1 ? "" : base.font * zoom + "px";
      font = null;
      measured.clear();
    }
    const s = app.sheet(),
      ext = app.calc.extent(app.si);
    if (grown.si != app.si) grown = { si: app.si, r: 0, c: 0 };
    NR = Math.min(MAX_ROWS, Math.max(100, ext.nr + 50, app.sel.r + 30) + grown.r);
    NC = Math.min(MAX_COLS, Math.max(26, ext.nc + 10, app.sel.c + 6) + grown.c);
    xs = new Array(NC + 1);
    xs[0] = 0;
    for (let c = 0; c < NC; c++) xs[c + 1] = xs[c] + Math.round((s.widths.get(c) ?? base.cw) * zoom);
    hid = app.hidden();
    const w = m.hw + xs[NC] + "px",
      h = m.hh + top(NR) + "px";
    if (el.pane.style.width != w) el.pane.style.width = w;
    if (el.pane.style.height != h) el.pane.style.height = h;
  }

  function textWidth(text, bold) {
    const key = (bold ? "b" : "n") + (app.phone ? "p" : "d") + text;
    let w = measured.get(key);
    if (w != null) return w;
    if (!font) {
      const cs = getComputedStyle(el.cells);
      font = { family: cs.fontFamily, size: cs.fontSize };
      ctx = document.createElement("canvas").getContext("2d");
    }
    ctx.font = `${bold ? 600 : 400} ${font.size} ${font.family}`;
    w = ctx.measureText(text).width;
    if (measured.size > 8000) measured.clear();
    measured.set(key, w);
    return w;
  }

  /** Elements of a pool for the keys in use: `make` a new one, `set` each, and the others go. */
  function pool(map, keys, make, set) {
    const live = new Set(keys);
    for (const [k, e] of map)
      if (!live.has(k)) {
        e.remove();
        map.delete(k);
      }
    for (const k of keys) {
      let e = map.get(k);
      if (!e) map.set(k, (e = make(k)));
      set(e, k);
    }
  }
  const put = (e, sig, f) => {
    if (e._sig == sig) return;
    e._sig = sig;
    f(e);
  };

  function drawHeads() {
    const b = app.box(),
      cols = [],
      rows = [];
    for (let c = 0; c < fc; c++) cols.push(c);
    for (let c = view.c0; c <= view.c1; c++) cols.push(c);
    for (let r = 0; r < fr; r++) rows.push(r);
    for (let r = view.r0; r <= view.r1; r++) if (shows(r)) rows.push(r);
    const allRows = b.r1 == 0 && b.r2 >= MAX_ROWS - 1,
      allCols = b.c1 == 0 && b.c2 >= MAX_COLS - 1;
    pool(
      colEls,
      cols,
      () => {
        const e = document.createElement("div");
        e.className = "sg-ch";
        return e;
      },
      (e, c) => {
        // (A frozen column's head is in the corner, which stays at the left.)
        const home = c < fc ? corner : el.colhead;
        if (e.parentNode != home) home.append(e);
        const on = c >= b.c1 && c <= b.c2;
        put(e, `${xs[c]}|${colW(c)}|${on}|${allRows}`, () => {
          e.textContent = colName(c);
          e.style.left = m.hw + xs[c] + "px";
          e.style.width = colW(c) + "px";
          e.className = "sg-ch" + (on ? (allRows ? " sg-all" : " sg-on") : "");
        });
      }
    );
    pool(
      rowEls,
      rows,
      () => {
        const e = document.createElement("div");
        e.className = "sg-rh";
        return e;
      },
      (e, r) => {
        const home = r < fr ? rowHeads : el.rowhead;
        if (e.parentNode != home) home.append(e);
        const on = r >= b.r1 && r <= b.r2;
        // (Beside a hidden row the head has a mark: rows are missing there.)
        const cut = !!hid && (hid.set.has(r + 1) || hid.set.has(r - 1));
        put(e, `${top(r)}|${m.rh}|${on}|${allCols}|${cut}`, () => {
          e.textContent = r + 1;
          e.style.top = top(r) + "px";
          e.className = "sg-rh" + (on ? (allCols ? " sg-all" : " sg-on") : "") + (cut ? " sg-cut" : "");
        });
      }
    );
  }

  /** The lines of the rows r0..r1 and the columns c0..c1, in `host`, `ox` px from its left. */
  function drawLines(list, host, r0, r1, c0, c1, ox = 0) {
    const fit = (list, n, cls) => {
      while (list.length < n) {
        const e = document.createElement("div");
        e.className = cls;
        host.append(e);
        list.push(e);
      }
      while (list.length > n) list.pop().remove();
    };
    fit(list.v, Math.max(0, c1 - c0 + 1), "sg-v");
    const y = top(r0),
      height = top(r1 + 1) - y;
    fit(list.h, r1 < r0 ? 0 : height / m.rh, "sg-h");
    if (r1 < r0 || c1 < c0) return;
    const left = ox + xs[c0],
      width = xs[c1 + 1] - xs[c0];
    list.v.forEach((e, i) => (e.style.cssText = `left:${ox + xs[c0 + i + 1] - 1}px;top:${y}px;height:${height}px`));
    list.h.forEach((e, i) => (e.style.cssText = `top:${y + (i + 1) * m.rh - 1}px;left:${left}px;width:${width}px`));
  }

  /**
   * The cells of the rows r0..r1 and the columns c0..c1, in `host`, `ox` px from its left. `end`: the column that a
   * long text stops before (a frozen column's text does not go on over the columns that scroll).
   */
  function drawCells(pooled, host, r0, r1, c0, c1, ox = 0, end = NC) {
    const s = app.sheet(),
      calc = app.calc,
      si = app.si;
    const edit = app.edit && app.edit.si == si ? K(app.edit.r, app.edit.c) : -1;
    // (A cell with a format alone is free for the text of the cell before it; one with a style of its own is not.)
    const free = (r, c) => ((cell) => !cell?.t && !cell?.s && !cell?.h)(s.cells.get(K(r, c))) && !calc.spilled(si, r, c);
    const specs = new Map();
    // A first row of texts over columns of numbers is the table's header.
    const ext = calc.extent(si);
    const head =
      r0 == 0 &&
      isHeaderRow(
        ext.nr,
        ext.nc,
        s.cells,
        (c) => calc.show(si, 0, c),
        (c, r) => calc.kind(si, r, c)
      );
    // The table's header (its last row) has an arrow in each cell with a text: the column's sort and filter.
    const hr = app.headRows() - 1,
      filtered = app.filterCols();
    for (let r = r0; r <= r1; r++)
      for (let c = Math.max(end == NC ? fc : 0, c0 - 12); shows(r) && c <= c1; c++) {
        const k = K(r, c),
          cell = s.cells.get(k);
        if (!cell && !calc.spilled(si, r, c)) continue;
        const shown = k == edit ? "" : calc.show(si, r, c);
        const style = cell?.s ?? "";
        if (!shown && !style) continue;
        const kind = calc.kind(si, r, c),
          th = cell?.h || (head && r == 0 && !!shown),
          bold = isBold(cell) || (th && !/font-weight/i.test(style));
        let c2 = c,
          w = colW(c),
          text = shown;
        // A text wider than its cell goes on over the empty cells to its right.
        if (shown && !kind && !/text-align/i.test(style)) {
          const need = textWidth(shown, bold) + 2 * m.pad + 2;
          while (w < need && c2 + 1 < end && c2 - c < 40 && free(r, c2 + 1)) w += colW(++c2);
        }
        if (c2 < c0) continue;
        // A number wider than its cell loses digits until it fits (decimals first). One with a format of its own, or
        // with no shorter text that fits, shows as ###: a part of it would read as another number.
        if (kind == "num" && textWidth(shown, bold) + 2 * m.pad > w) {
          text = "";
          for (const less of calc.shorter(si, r, c))
            if (textWidth(less, bold) + 2 * m.pad <= w) {
              text = less;
              break;
            }
          text ||= "#".repeat(Math.max(1, Math.floor((w - 2 * m.pad) / textWidth("#", bold))));
        }
        specs.set(k, {
          r,
          c,
          w,
          over: c2 > c,
          shown: text,
          style,
          cls: "sg-c" + (kind ? " sg-" + kind : "") + (th ? " sg-th" : "") + (calc.link(si, r, c) ? " sg-link" : ""),
          why: kind == "err" ? calc.why(si, r, c) : text != shown ? shown : "",
          arrow: r == hr && shown ? (filtered?.has(c) ? 2 : 1) : 0,
        });
      }
    pool(
      pooled,
      [...specs.keys()],
      () => {
        const e = document.createElement("div");
        host.append(e);
        return e;
      },
      (e, k) => {
        const p = specs.get(k);
        put(e, `${ox + xs[p.c]}|${top(p.r)}|${p.w}|${m.rh}|${p.cls}|${p.over}|${p.style}|${p.shown}|${p.why}|${p.arrow}`, () => {
          e.className = p.cls + (p.over ? " sg-over-text" : "") + (p.arrow ? " sg-head" : "");
          e.style.cssText = `${p.style.replace(/!\s*important/gi, "")};left:${ox + xs[p.c]}px;top:${top(p.r)}px;width:${p.w - 1}px;height:${m.rh - 1}px;line-height:${m.rh - 1}px`;
          e.textContent = p.shown;
          if (p.arrow) {
            const b = Object.assign(document.createElement("button"), {
              type: "button",
              className: "sg-arrow" + (p.arrow > 1 ? " sg-on" : ""),
              tabIndex: -1,
            });
            b.dataset.c = p.c;
            b.setAttribute("aria-label", `Sort or filter column ${colName(p.c)}`);
            b.title = "Sort or filter (Ctrl+Shift+L, ⌘⇧L)";
            e.append(b);
          }
          if (p.why) e.title = p.why;
          else e.removeAttribute("title");
        });
      }
    );
  }

  /** A block of cells as a box of the pane: { x, y, w, h }, cut to the sheet's size. */
  function rectOf(b) {
    const r1 = Math.min(b.r1, NR - 1),
      c1 = Math.min(b.c1, NC - 1),
      r2 = Math.min(b.r2, NR - 1),
      c2 = Math.min(b.c2, NC - 1);
    return { x: xs[c1], y: top(r1), w: xs[c2 + 1] - xs[c1], h: top(r2 + 1) - top(r1) };
  }
  /** How far a frozen cell shows from its own place in the pane: the scroll, on each side that it is frozen on. */
  const held = (r, c) => ({ x: c < fc ? el.scroll.scrollLeft : 0, y: r < fr ? el.scroll.scrollTop : 0 });
  /** A block's box where it shows: one that is all on frozen rows or columns is there, over their layer (sg-lift). */
  function shownRect(b) {
    const r = rectOf(b),
      d = held(Math.min(b.r2, NR - 1), Math.min(b.c2, NC - 1));
    return { ...r, x: r.x + d.x, y: r.y + d.y, lift: Math.min(b.r1, b.r2) < fr || Math.min(b.c1, b.c2) < fc };
  }
  const place = (e, r, grow = 0) => {
    e.classList.toggle("sg-lift", !!r.lift);
    e.hidden = false;
    e.style.left = r.x - grow + "px";
    e.style.top = r.y - grow + "px";
    e.style.width = r.w + 2 * grow - 1 + "px";
    e.style.height = r.h + 2 * grow - 1 + "px";
  };

  function drawSel() {
    const b = app.box(),
      here = { r1: app.sel.r, c1: app.sel.c, r2: app.sel.r, c2: app.sel.c };
    const many = b.r1 != b.r2 || b.c1 != b.c2;
    const all = rectOf(b),
      act = rectOf(here);
    const pointing = !!app.edit && app.edit.si != app.si;
    el.range.hidden = !many || pointing;
    if (many && !pointing) place(el.range, all);
    el.active.hidden = pointing;
    if (!pointing) place(el.active, act, 1);
    el.frame.hidden = !many || pointing;
    if (many && !pointing) place(el.frame, all, 1);
    // The parts of the selection on the frozen cells, each in its layer.
    for (const [k, L] of Object.entries(layers)) {
      const rows = k == "c" ? [fr, NR - 1] : [0, fr - 1],
        cols = k == "r" ? [fc, NC - 1] : [0, fc - 1],
        ox = k == "r" ? m.hw : 0;
      const cut = (x) =>
        x.r2 < rows[0] || x.r1 > rows[1] || x.c2 < cols[0] || x.c1 > cols[1]
          ? null
          : ((r) => ({ ...r, x: r.x + ox }))(
              rectOf({ r1: Math.max(x.r1, rows[0]), r2: Math.min(x.r2, rows[1]), c1: Math.max(x.c1, cols[0]), c2: Math.min(x.c2, cols[1]) })
            );
      const tint = many && !pointing && fr + fc ? cut(b) : null,
        cell = !pointing && fr + fc ? cut(here) : null;
      L.range.hidden = !tint;
      if (tint) place(L.range, tint);
      L.active.hidden = !cell;
      if (cell) place(L.active, cell, 1);
    }
    // The handle at the selection's corner: it fills (a mouse) or makes the selection larger (a finger).
    const handle = !app.edit && (app.canEdit(true) || app.phone);
    el.handle.hidden = !handle;
    if (handle) {
      const d = held(b.r2, b.c2);
      el.handle.style.left = all.x + all.w - 1 + d.x + "px";
      el.handle.style.top = all.y + all.h - 1 + d.y + "px";
    }
    const clip = app.clip?.shown && app.clip.si == app.si ? app.clip : null;
    el.ants.hidden = !clip;
    if (clip) place(el.ants, shownRect(clip), 1);
    const fill = app.drag?.fill;
    el.fillbox.hidden = !fill;
    if (fill) place(el.fillbox, shownRect(fill), 1);
    // The references of the formula that is typed, each in its colour.
    const refs = (app.edit?.refs ?? []).filter((x) => x.si == app.si);
    while (refEls.length < refs.length) {
      const e = document.createElement("div");
      el.over.prepend(e);
      refEls.push(e);
    }
    refEls.forEach((e, i) => {
      const x = refs[i];
      e.hidden = !x;
      if (!x) return;
      e.className = "sg-ref sg-ref-" + (x.n % REF_COLORS) + (x.point ? " sg-point" : "");
      place(e, shownRect(x), 1);
    });
    const d = held(app.sel.r, app.sel.c),
      shown = { ...act, x: act.x + d.x, y: act.y + d.y };
    drawEditor(shown);
    drawTip(shown);
  }

  /**
   * A note under the active cell: why it shows an error; else, for a person who may edit, the address that it opens
   * and how (a reader's click on the cell opens it); else for a reader, who has no formula bar, all of a text or a
   * number that its cell cuts short.
   */
  function drawTip(act) {
    const { r, c } = app.sel,
      si = app.si;
    let text = app.edit || app.drag ? "" : app.calc.why(si, r, c);
    const link = text || app.edit || app.drag || !app.canEdit(true) ? "" : app.calc.link(si, r, c);
    if (!text && !link && !app.edit && !app.canEdit(true)) {
      const shown = app.calc.show(si, r, c),
        e = cellEls.get(K(r, c));
      if (shown && e && (e.textContent != shown || e.scrollWidth > e.clientWidth + 1)) text = shown;
    }
    const tip = el.tip;
    tip.hidden = !text && !link;
    if (tip.hidden) return;
    // (A finger has no ⌘: its tap on the address here opens it.)
    if (link && !app.touch) text = `${link} (${app.modClick} opens it)`;
    tip.classList.toggle("sg-go", !!link && app.touch);
    if (text) tip.textContent != text && (tip.textContent = text);
    else if (tip.firstElementChild?.getAttribute("href") != link)
      tip.replaceChildren(
        Object.assign(document.createElement("a"), { href: link, target: "_blank", rel: "noopener noreferrer", textContent: link })
      );
    tip.classList.toggle("sg-bad", !!app.calc.why(si, r, c));
    // (At the cell's left edge, or as far left as keeps it in the window.)
    tip.style.left = Math.max(0, Math.min(act.x, el.scroll.scrollLeft + el.scroll.clientWidth - m.hw - tip.offsetWidth - 4)) + "px";
    tip.style.top = act.y + act.h + 3 + "px";
  }

  /** The cell's own editor: over its cell while a person types, as wide as the text; else out of sight, with the focus. */
  function drawEditor(act) {
    const ed = el.ed,
      on = !!app.edit && app.edit.si == app.si;
    ed.classList.toggle("sg-typing", on);
    const s = app.sheet().cells.get(K(app.sel.r, app.sel.c));
    const right = on && /^[-+$€£¥]?[\d.,]+%?$/.test(ed.value.trim()) && ed.value.trim() != "";
    ed.style.textAlign = right ? "right" : "";
    ed.style.fontWeight = on && isBold(s) ? "600" : "";
    let w = act.w;
    if (on) {
      const max = Math.max(act.w, el.scroll.scrollLeft + el.scroll.clientWidth - m.hw - act.x - 8);
      w = Math.min(max, Math.max(act.w, textWidth(ed.value, false) + 2 * m.pad + 14));
    }
    ed.style.left = act.x - 1 + "px";
    ed.style.top = act.y - 1 + "px";
    ed.style.width = w + 1 + "px";
    ed.style.height = act.h + 1 + "px";
  }

  function render() {
    const sc = el.scroll;
    if (!sc.clientWidth || !app.calc) return;
    layout();
    const vw = sc.clientWidth - m.hw,
      vh = sc.clientHeight - m.hh;
    // (Frozen rows and columns take at most six tenths of the window: the rest must have room to scroll.)
    const [rows, cols] = app.sheet().freeze;
    fr = Math.max(0, Math.min(rows, Math.floor((vh * 0.6) / m.rh)));
    fc = Math.min(cols, NC - 1);
    while (fc > 0 && xs[fc] > vw * 0.6) fc--;
    view = {
      r0: Math.max(fr, rowAt(sc.scrollTop + fr * m.rh)),
      r1: rowAt(sc.scrollTop + vh),
      c0: Math.max(fc, colAt(sc.scrollLeft + xs[fc])),
      c1: colAt(sc.scrollLeft + vw),
    };
    drawHeads();
    drawLines(lines, el.lines, view.r0, view.r1, view.c0, view.c1);
    drawCells(cellEls, el.cells, view.r0, view.r1, view.c0, view.c1);
    // The frozen rows, the frozen columns and their corner.
    const parts = { r: [0, fr - 1, view.c0, view.c1, m.hw, NC], c: [view.r0, view.r1, 0, fc - 1, 0, fc], x: [0, fr - 1, 0, fc - 1, 0, fc] };
    for (const [k, L] of Object.entries(layers)) {
      const [r0, r1, c0, c1, ox, end] = parts[k],
        on = r1 >= r0 && c1 >= c0;
      L.bg.hidden = !on;
      if (on)
        L.bg.style.cssText =
          k == "r"
            ? `left:${m.hw}px;top:0;width:${xs[NC]}px;height:${fr * m.rh}px`
            : `left:0;top:0;width:${xs[fc]}px;height:${k == "c" ? top(NR) : fr * m.rh}px`;
      drawLines(L.lines, L.host, r0, r1, c0, c1, ox);
      drawCells(L.cells, L.host, r0, on ? r1 : r0 - 1, c0, c1, ox, end);
    }
    drawSel();
  }

  /** Scrolls as little as needed to show a cell whole. */
  function reveal(r, c) {
    layout();
    const sc = el.scroll;
    r = Math.min(r, NR - 1);
    c = Math.min(c, NC - 1);
    const vw = sc.clientWidth - m.hw,
      vh = sc.clientHeight - m.hh;
    // (A frozen row or column is in sight wherever the scroll is; the others show right of and under the frozen ones.)
    const fx = xs[fc],
      fy = fr * m.rh;
    if (c >= fc) {
      if (xs[c] - fx < sc.scrollLeft) sc.scrollLeft = xs[c] - fx;
      else if (xs[c + 1] > sc.scrollLeft + vw) sc.scrollLeft = Math.min(xs[c] - fx, xs[c + 1] - vw);
    }
    if (r >= fr) {
      if (top(r) - fy < sc.scrollTop) sc.scrollTop = top(r) - fy;
      else if (top(r + 1) > sc.scrollTop + vh) sc.scrollTop = Math.min(top(r) - fy, top(r + 1) - vh);
    }
  }

  /** The cell under a pointer, and the part of the grid it is on: "corner", "col", "row" or null (the cells). */
  function cellAt(clientX, clientY) {
    const sc = el.scroll,
      box = sc.getBoundingClientRect();
    const scale = box.width / sc.offsetWidth || 1;
    const px = (clientX - box.left) / scale - sc.clientLeft,
      py = (clientY - box.top) / scale - sc.clientTop;
    // (Over the frozen rows or columns the pointer is on them, wherever the scroll is.)
    const x = px - m.hw < xs[fc] ? px - m.hw : px + sc.scrollLeft - m.hw,
      y = py - m.hh < fr * m.rh ? py - m.hh : py + sc.scrollTop - m.hh;
    const head = py < m.hh ? (px < m.hw ? "corner" : "col") : px < m.hw ? "row" : null;
    const c = colAt(x),
      r = rowAt(y);
    // The column whose right edge is under the pointer, for a drag that sets its width.
    const grip = app.phone ? 12 : 5;
    const edge = head != "col" ? -1 : xs[c + 1] - x <= grip ? c : x - xs[c] <= grip && c > 0 ? c - 1 : -1;
    return { r, c, head, edge, px, py, inside: px >= 0 && py >= 0 && px <= sc.clientWidth && py <= sc.clientHeight };
  }

  /** More rows or columns when the scroll comes near the sheet's end. */
  function grow() {
    const sc = el.scroll;
    let more = false;
    if (NR < MAX_ROWS && sc.scrollTop + sc.clientHeight > m.hh + top(NR - 4)) {
      grown.r += 60;
      more = true;
    }
    if (NC < MAX_COLS && sc.scrollLeft + sc.clientWidth > m.hw + xs[NC] - 2 * m.cw) {
      grown.c += 8;
      more = true;
    }
    return more;
  }

  Object.assign(app, {
    render,
    reveal,
    cellAt,
    grow,
    textWidth,
    metrics: () => m,
    /** A column's width at 100%: what the sheet keeps. */
    colWidth: (c) => app.sheet().widths.get(c) ?? (app.phone ? PHONE : DESK).cw,
    zoom: () => zoom,
    /** The grid `k` times larger (from half its size to three times it); 0: at 100% again. The cell at the top left stays there. */
    zoomBy(k) {
      const next = k > 0 ? Math.min(3, Math.max(0.5, zoom * k)) : 1;
      if (Math.abs(next - zoom) < 0.001) return;
      const sc = el.scroll,
        x = sc.scrollLeft / zoom,
        y = sc.scrollTop / zoom;
      zoom = next;
      layout();
      sc.scrollLeft = x * zoom;
      sc.scrollTop = y * zoom;
      app.draw();
    },
    /** How many rows fit in the grid's window. */
    pageRows: () => Math.max(1, Math.floor((el.scroll.clientHeight - m.hh) / m.rh) - 1 - fr),
    /** Where a block of cells is in the window: for a menu or a hint beside it. */
    screenRect(b) {
      const r = shownRect(b),
        box = el.over.getBoundingClientRect(),
        scale = el.scroll.getBoundingClientRect().width / el.scroll.offsetWidth || 1;
      return {
        left: box.left + r.x * scale,
        top: box.top + r.y * scale,
        right: box.left + (r.x + r.w) * scale,
        bottom: box.top + (r.y + r.h) * scale,
      };
    },
    resetFont() {
      font = null;
      measured.clear();
    },
  });
}
