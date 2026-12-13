// sheet/find.js: find and replace (sheet.js), in the panel (table.js). It looks in every sheet for a text, in what
// the cells show or (with "Formulas") in what they hold, and counts the cells before it changes them.
//
// A replace changes what a cell holds. While it looks in what the cells show, a cell whose text comes from a formula
// or from a format is found, and is not changed. The rows that a filter hides are not looked in: no cell changes out
// of sight. "Replace all" is one edit, one step for undo.

import { button, icons } from "../controls.js";
import { esc } from "../local.js";

const INPUT = 'spellcheck="false" autocomplete="off" autocapitalize="off" autocorrect="off"';

export function installFind(app) {
  /** The search while the panel is open: { text, formulas, hits: [{ si, r, c, can }], calc, fresh }. */
  let st = null;

  function search() {
    const q = st.text.toLowerCase(),
      hits = [];
    st.calc = app.calc;
    st.hits = hits;
    if (!q) return;
    app.book.sheets.forEach((s, si) => {
      const hid = si == app.si ? app.hidden() : null;
      for (const k of [...s.cells.keys()].sort((a, b) => a - b)) {
        const r = Math.floor(k / 1024),
          c = k % 1024,
          raw = s.cells.get(k).t ?? "";
        if (hid?.set.has(r)) continue;
        const inRaw = raw.toLowerCase().includes(q);
        if (!(st.formulas ? inRaw : app.calc.show(si, r, c).toLowerCase().includes(q))) continue;
        hits.push({ si, r, c, can: inRaw && (st.formulas || raw[0] != "=") });
      }
    });
  }
  const here = () => st.hits.findIndex((h) => h.si == app.si && h.r == app.sel.r && h.c == app.sel.c);
  const after = (h) => h.si > app.si || (h.si == app.si && (h.r > app.sel.r || (h.r == app.sel.r && h.c > app.sel.c)));

  /** To the next cell with the text (d: 1) or the one before (-1); the first time, the active cell counts. */
  function go(d) {
    const n = st.hits.length;
    if (!n) return;
    let i = here();
    if (i < 0 || !st.fresh) {
      const next = st.hits.findIndex(after);
      i = d > 0 ? (next < 0 ? 0 : next) : ((next < 0 ? n : next) - (i < 0 ? 1 : 2) + n) % n;
    }
    st.fresh = false;
    const h = st.hits[i];
    app.show(h.si);
    app.select(h.r, h.c);
  }
  const changed = (h) => app.raw(h.r, h.c, h.si).replace(new RegExp(st.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), () => st.with);

  function replace(all) {
    if (!app.canEdit()) return;
    if (!all) {
      const h = st.hits[here()];
      if (!h) return go(1);
      if (!h.can) return app.toast("This cell's text comes from a formula or a format: it stays as it is.");
      app.setCells([[h.r, h.c, { value: changed(h) }, h.si]]);
      return go(1);
    }
    const cells = st.hits.filter((h) => h.can);
    if (!cells.length) return app.toast("No cell here holds that text.");
    if (cells.length > 20000) return app.toast("That is too many cells to change at one time.");
    if (app.setCells(cells.map((h) => [h.r, h.c, { value: changed(h) }, h.si])))
      app.toast(cells.length == 1 ? "Changed 1 cell." : `Changed ${cells.length} cells.`);
  }

  /** The panel's count, and how many cells "Replace all" would change. */
  app.drawFind = () => {
    if (app.panelKind() != "find") return;
    if (st.calc != app.calc) search();
    const p = app.root.querySelector(".sg-panel"),
      n = st.hits.length,
      i = here(),
      can = st.hits.filter((h) => h.can).length;
    p.querySelector(".sg-q-count").textContent = !st.text
      ? ""
      : !n
        ? "No cell"
        : i < 0
          ? `${n} ${n == 1 ? "cell" : "cells"}`
          : `${i + 1} of ${n}`;
    const all = p.querySelector(".sg-q-all span");
    if (all) all.textContent = can ? `Replace all ${can}` : "Replace all";
  };

  /** Opens find and replace; `replace`: with the focus in "Replace with". */
  app.openFind = (replace_) => {
    if (app.edit) app.commitEdit(0, 0, { stay: true });
    const ro = !app.canEdit(true);
    const was = st ?? { text: "", with: "", formulas: false };
    const html = `<div class="sg-p-row">
        <input class="sg-q-text" placeholder="Find" aria-label="Find" value="${esc(was.text)}" ${INPUT}>
        <span class="sg-q-count" aria-live="polite"></span>
        ${button({ icon: icons.back, name: "The one before  Shift+Enter", cls: "sg-q-prev" }).html}
        ${button({ icon: icons.next, name: "The next  Enter", cls: "sg-q-next" }).html}
        ${button({ icon: icons.close, name: "Close  Esc", cls: "sg-q-close" }).html}
      </div>
      ${
        ro
          ? ""
          : `<div class="sg-p-row">
        <input class="sg-q-with" placeholder="Replace with" aria-label="Replace with" value="${esc(was.with)}" ${INPUT}>
        ${button({ label: "Replace", cls: "sg-q-one" }).html}
        ${button({ label: "Replace all", cls: "sg-q-all" }).html}
      </div>`
      }
      <label class="sg-p-check"><input type="checkbox" class="sg-q-formulas"${was.formulas ? " checked" : ""}><span>Formulas</span></label>`;
    const p = app.openPanel("find", html, (e) => {
      const is = (cls) => !!e.target.closest?.("." + cls);
      if (e.type == "keydown") {
        if (e.key == "Enter" && e.target.tagName == "INPUT" && e.target.type != "checkbox") {
          e.preventDefault();
          is("sg-q-with") ? replace(false) : go(e.shiftKey ? -1 : 1);
          app.drawFind();
        }
        return;
      }
      if (e.type == "input" || e.type == "change") {
        st.text = p.querySelector(".sg-q-text").value;
        st.with = p.querySelector(".sg-q-with")?.value ?? "";
        st.formulas = p.querySelector(".sg-q-formulas").checked;
        if (!is("sg-q-with")) {
          st.fresh = true;
          search();
        }
      } else if (is("sg-q-close")) return app.closePanel();
      else if (is("sg-q-next") || is("sg-q-prev")) go(is("sg-q-next") ? 1 : -1);
      else if (is("sg-q-one") || is("sg-q-all")) replace(is("sg-q-all"));
      app.drawFind();
    });
    st = { ...was, fresh: true, hits: [], calc: null };
    app.drawFind();
    const box = p.querySelector(replace_ && !ro ? ".sg-q-with" : ".sg-q-text");
    box.focus({ preventScroll: true });
    box.select();
  };
}
