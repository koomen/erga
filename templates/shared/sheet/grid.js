// sheet/grid.js: the grid of a sheet (sheet.js). It draws only the cells in view. Rows have one height, columns their own widths.
// The column and row heads stay in place (position: sticky); the cells, the lines and the selection are placed by
// their own left and top, inside one pane as large as the sheet. An empty cell has no element.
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
    font = null,
    ctx = null;
  const cellEls = new Map(),
    colEls = new Map(),
    rowEls = new Map(),
    refEls = [],
    lines = { v: [], h: [] },
    measured = new Map();

  const colW = (c) => xs[c + 1] - xs[c];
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
    const w = m.hw + xs[NC] + "px",
      h = m.hh + NR * m.rh + "px";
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
    for (let c = view.c0; c <= view.c1; c++) cols.push(c);
    for (let r = view.r0; r <= view.r1; r++) rows.push(r);
    const allRows = b.r1 == 0 && b.r2 >= MAX_ROWS - 1,
      allCols = b.c1 == 0 && b.c2 >= MAX_COLS - 1;
    pool(
      colEls,
      cols,
      () => {
        const e = document.createElement("div");
        e.className = "sg-ch";
        el.colhead.append(e);
        return e;
      },
      (e, c) => {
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
        el.rowhead.append(e);
        return e;
      },
      (e, r) => {
        const on = r >= b.r1 && r <= b.r2;
        put(e, `${r}|${m.rh}|${on}|${allCols}`, () => {
          e.textContent = r + 1;
          e.style.top = r * m.rh + "px";
          e.className = "sg-rh" + (on ? (allCols ? " sg-all" : " sg-on") : "");
        });
      }
    );
  }

  function drawLines() {
    const fit = (list, n, cls) => {
      while (list.length < n) {
        const e = document.createElement("div");
        e.className = cls;
        el.lines.append(e);
        list.push(e);
      }
      while (list.length > n) list.pop().remove();
    };
    fit(lines.v, view.c1 - view.c0 + 1, "sg-v");
    fit(lines.h, view.r1 - view.r0 + 1, "sg-h");
    const top = view.r0 * m.rh,
      height = (view.r1 - view.r0 + 1) * m.rh,
      left = xs[view.c0],
      width = xs[view.c1 + 1] - left;
    lines.v.forEach((e, i) => (e.style.cssText = `left:${xs[view.c0 + i + 1] - 1}px;top:${top}px;height:${height}px`));
    lines.h.forEach((e, i) => (e.style.cssText = `top:${(view.r0 + i + 1) * m.rh - 1}px;left:${left}px;width:${width}px`));
  }

  function drawCells() {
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
      view.r0 == 0 &&
      isHeaderRow(
        ext.nr,
        ext.nc,
        s.cells,
        (c) => calc.show(si, 0, c),
        (c) => calc.kind(si, 0, c)
      ) &&
      hasNumbers(si, ext);
    for (let r = view.r0; r <= view.r1; r++)
      for (let c = Math.max(0, view.c0 - 12); c <= view.c1; c++) {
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
          while (w < need && c2 + 1 < NC && c2 - c < 40 && free(r, c2 + 1)) w += colW(++c2);
        }
        if (c2 < view.c0) continue;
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
          cls: "sg-c" + (kind ? " sg-" + kind : "") + (th ? " sg-th" : ""),
          why: kind == "err" ? calc.why(si, r, c) : text != shown ? shown : "",
        });
      }
    pool(
      cellEls,
      [...specs.keys()],
      () => {
        const e = document.createElement("div");
        el.cells.append(e);
        return e;
      },
      (e, k) => {
        const p = specs.get(k);
        put(e, `${xs[p.c]}|${p.r}|${p.w}|${m.rh}|${p.cls}|${p.over}|${p.style}|${p.shown}|${p.why}`, () => {
          e.className = p.cls + (p.over ? " sg-over-text" : "");
          e.style.cssText = `${p.style.replace(/!\s*important/gi, "")};left:${xs[p.c]}px;top:${p.r * m.rh}px;width:${p.w - 1}px;height:${m.rh - 1}px;line-height:${m.rh - 1}px`;
          e.textContent = p.shown;
          if (p.why) e.title = p.why;
          else e.removeAttribute("title");
        });
      }
    );
  }

  /** Whether a sheet has a number under its first row: a row of names over texts alone is no header. */
  function hasNumbers(si, ext) {
    for (let r = 1; r < Math.min(ext.nr, 40); r++)
      for (let c = 0; c < Math.min(ext.nc, 40); c++) if (app.calc.kind(si, r, c) == "num") return true;
    return false;
  }

  /** A block of cells as a box of the pane: { x, y, w, h }, cut to the sheet's size. */
  function rectOf(b) {
    const r1 = Math.min(b.r1, NR - 1),
      c1 = Math.min(b.c1, NC - 1),
      r2 = Math.min(b.r2, NR - 1),
      c2 = Math.min(b.c2, NC - 1);
    return { x: xs[c1], y: r1 * m.rh, w: xs[c2 + 1] - xs[c1], h: (r2 - r1 + 1) * m.rh };
  }
  const place = (e, r, grow = 0) => {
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
    // The handle at the selection's corner: it fills (a mouse) or makes the selection larger (a finger).
    const handle = !app.edit && (app.canEdit(true) || app.phone);
    el.handle.hidden = !handle;
    if (handle) {
      el.handle.style.left = all.x + all.w - 1 + "px";
      el.handle.style.top = all.y + all.h - 1 + "px";
    }
    const clip = app.clip?.shown && app.clip.si == app.si ? app.clip : null;
    el.ants.hidden = !clip;
    if (clip) place(el.ants, rectOf(clip), 1);
    const fill = app.drag?.fill;
    el.fillbox.hidden = !fill;
    if (fill) place(el.fillbox, rectOf(fill), 1);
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
      place(e, rectOf(x), 1);
    });
    drawEditor(act);
    drawTip(act);
  }

  /**
   * A note under the active cell: why it shows an error; for a reader, who has no formula bar, all of a text or a
   * number that its cell cuts short.
   */
  function drawTip(act) {
    const { r, c } = app.sel,
      si = app.si;
    let text = app.edit || app.drag ? "" : app.calc.why(si, r, c);
    if (!text && !app.edit && !app.canEdit(true)) {
      const shown = app.calc.show(si, r, c),
        e = cellEls.get(K(r, c));
      if (shown && e && (e.textContent != shown || e.scrollWidth > e.clientWidth + 1)) text = shown;
    }
    const tip = el.tip;
    tip.hidden = !text;
    if (!text) return;
    if (tip.textContent != text) tip.textContent = text;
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
    view = {
      r0: Math.max(0, Math.min(NR - 1, Math.floor(sc.scrollTop / m.rh))),
      r1: Math.max(0, Math.min(NR - 1, Math.floor((sc.scrollTop + vh) / m.rh))),
      c0: colAt(sc.scrollLeft),
      c1: colAt(sc.scrollLeft + vw),
    };
    drawHeads();
    drawLines();
    drawCells();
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
    if (xs[c] < sc.scrollLeft) sc.scrollLeft = xs[c];
    else if (xs[c + 1] > sc.scrollLeft + vw) sc.scrollLeft = Math.min(xs[c], xs[c + 1] - vw);
    if (r * m.rh < sc.scrollTop) sc.scrollTop = r * m.rh;
    else if ((r + 1) * m.rh > sc.scrollTop + vh) sc.scrollTop = Math.min(r * m.rh, (r + 1) * m.rh - vh);
  }

  /** The cell under a pointer, and the part of the grid it is on: "corner", "col", "row" or null (the cells). */
  function cellAt(clientX, clientY) {
    const sc = el.scroll,
      box = sc.getBoundingClientRect();
    const scale = box.width / sc.offsetWidth || 1;
    const px = (clientX - box.left) / scale - sc.clientLeft,
      py = (clientY - box.top) / scale - sc.clientTop;
    const x = px + sc.scrollLeft - m.hw,
      y = py + sc.scrollTop - m.hh;
    const head = py < m.hh ? (px < m.hw ? "corner" : "col") : px < m.hw ? "row" : null;
    const c = colAt(x),
      r = Math.max(0, Math.min(NR - 1, Math.floor(y / m.rh)));
    // The column whose right edge is under the pointer, for a drag that sets its width.
    const grip = app.phone ? 12 : 5;
    const edge = head != "col" ? -1 : xs[c + 1] - x <= grip ? c : x - xs[c] <= grip && c > 0 ? c - 1 : -1;
    return { r, c, head, edge, px, py, inside: px >= 0 && py >= 0 && px <= sc.clientWidth && py <= sc.clientHeight };
  }

  /** More rows or columns when the scroll comes near the sheet's end. */
  function grow() {
    const sc = el.scroll;
    let more = false;
    if (NR < MAX_ROWS && sc.scrollTop + sc.clientHeight > m.hh + (NR - 4) * m.rh) {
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
    pageRows: () => Math.max(1, Math.floor((el.scroll.clientHeight - m.hh) / m.rh) - 1),
    /** Where a block of cells is in the window: for a menu or a hint beside it. */
    screenRect(b) {
      const r = rectOf(b),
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
