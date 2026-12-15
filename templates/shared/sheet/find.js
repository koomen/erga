// sheet/find.js: find (sheet.js), in the panel (table.js). It looks in every sheet for a text in what the cells show,
// and steps through the cells that have it. The rows that a filter hides are not looked in.
//
// It only looks. A replace is an agent's edit (sheet/api.js, replace_text): a person has no control for it.

import { button, icons } from "../controls.js";
import { esc } from "../local.js";

const INPUT = 'spellcheck="false" autocomplete="off" autocapitalize="off" autocorrect="off"';

export function installFind(app) {
  /** The search while the panel is open: { text, hits: [{ si, r, c }], calc, fresh }. */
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
          c = k % 1024;
        if (!hid?.set.has(r) && app.calc.show(si, r, c).toLowerCase().includes(q)) hits.push({ si, r, c });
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

  /** The panel's count. */
  app.drawFind = () => {
    if (app.panelKind() != "find") return;
    if (st.calc != app.calc) search();
    const n = st.hits.length,
      i = here();
    app.root.querySelector(".sg-q-count").textContent = !st.text
      ? ""
      : !n
        ? "No cell"
        : i < 0
          ? `${n} ${n == 1 ? "cell" : "cells"}`
          : `${i + 1} of ${n}`;
  };

  app.openFind = () => {
    if (app.edit) app.commitEdit(0, 0, { stay: true });
    const html = `<div class="sg-p-row">
        <input class="sg-q-text" placeholder="Find" aria-label="Find" value="${esc(st?.text ?? "")}" ${INPUT}>
        <span class="sg-q-count" aria-live="polite"></span>
        ${button({ icon: icons.back, name: "The one before  Shift+Enter", cls: "sg-q-prev" }).html}
        ${button({ icon: icons.next, name: "The next  Enter", cls: "sg-q-next" }).html}
        ${button({ icon: icons.close, name: "Close  Esc", cls: "sg-q-close" }).html}
      </div>`;
    const p = app.openPanel("find", html, (e) => {
      const is = (cls) => !!e.target.closest?.("." + cls);
      if (e.type == "keydown") {
        if (e.key == "Enter" && e.target.tagName == "INPUT") {
          e.preventDefault();
          go(e.shiftKey ? -1 : 1);
          app.drawFind();
        }
        return;
      }
      if (e.type == "input") {
        st.text = p.querySelector(".sg-q-text").value;
        st.fresh = true;
        search();
      } else if (is("sg-q-close")) return app.closePanel();
      else if (is("sg-q-next") || is("sg-q-prev")) go(is("sg-q-next") ? 1 : -1);
      app.drawFind();
    });
    st = { text: st?.text ?? "", fresh: true, hits: [], calc: null };
    app.drawFind();
    const box = p.querySelector(".sg-q-text");
    box.focus({ preventScroll: true });
    box.select();
  };
}
