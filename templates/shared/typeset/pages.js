// pages.js: the paper's own pages, for typeset.js: the sheets of its PDF, and how many they are.
//
// After each pause in the typing the engine typesets the file as it is, with its own page rules (engine.pages): the
// bar then counts the pages, with the paper's words. In the mode Pages each page is a sheet as wide as the window
// lets it be: white, also in a dark theme (it is the PDF). The engine gives the pages' picture only while that mode
// is on, and only the sheets in sight hold their part of it: a long paper's pages are many thousands of glyphs.

import { safeLinks } from "./layout.js";

/**
 * `el`: the sheets' element, and `beside`: the paper that it takes the place of. `count`: the bar's element for the
 * counts. `engine()`: the engine. `whole()`: whether the window itself scrolls the page. `glide(y)`: the window
 * goes to where `y` of it is at the top of the part in sight.
 */
export function pagesFor({ el, beside, count, engine, whole, glide }) {
  /** The glyphs and clips that every sheet's picture names: in the page always. */
  const shared = el.appendChild(document.createElementNS("http://www.w3.org/2000/svg", "svg"));
  shared.setAttribute("class", "shared");
  let on = false,
    /** The last request: { src, picture, answer }. */
    last = null,
    run = 0,
    /** Each page's size in points, and its part of the picture (not in the page while its sheet is out of sight). */
    sizes = [],
    groups = [],
    words = null;
  const sheets = () => [...el.querySelectorAll(".sheet")];
  const say = () => {
    const n = (k, word) => `${k.toLocaleString("en-US")} ${word}${k == 1 ? "" : "s"}`;
    const text = [sizes.length ? n(sizes.length, "page") : "", words == null ? "" : n(words, "word")].filter(Boolean).join(" · ");
    // Trap: only a count that changed. The same words written again are a new node, and the browser lays the bar out
    // again: at each answer of the engine, which comes when it comes (a zoom step then cost more, one run in ten).
    if (count.textContent != text) count.textContent = text;
  };
  /** The sheet `s` holds the page `i`'s part of the picture, or nothing. */
  const fill = (s, i, shown) => {
    if (!shown || !groups[i]) return s.replaceChildren();
    if (groups[i].parentNode?.parentNode == s) return;
    s.innerHTML = `<svg viewBox="0 0 ${sizes[i].join(" ")}"></svg>`;
    s.firstChild.append(groups[i]);
  };
  const seen = new IntersectionObserver(
    (list) => list.forEach((e) => fill(e.target, sheets().indexOf(e.target), (e.target.near = e.isIntersecting))),
    // (A screen more on each side. The root is named: in a frame of another origin, as Erga's, the window's own has no margin.)
    { root: document, rootMargin: "100% 0px" }
  );
  /** The engine's answer: the sheets have its sizes, and those in sight its picture. */
  function lay(res) {
    sizes = res.sheets;
    if (res.svg) {
      const parsed = document.createElement("template");
      parsed.innerHTML = res.svg;
      const doc = parsed.content.querySelector("svg");
      safeLinks(doc);
      groups = [...doc.querySelectorAll("g.typst-page")];
      for (const g of groups) {
        g.remove();
        g.removeAttribute("transform");
      }
      shared.replaceChildren(...doc.children);
    }
    const widest = Math.max(...sizes.map((s) => s[0]));
    const had = sheets();
    for (const s of had.slice(sizes.length)) {
      seen.unobserve(s);
      s.remove();
    }
    sizes.forEach(([w, h], i) => {
      const s = had[i] || el.appendChild(Object.assign(document.createElement("div"), { className: "sheet" }));
      s.style.cssText = `width: ${(w / widest) * 100}%; aspect-ratio: ${w} / ${h}`;
      s.setAttribute("role", "group");
      s.setAttribute("aria-label", `Page ${i + 1} of ${sizes.length}`);
      if (!had[i]) seen.observe(s);
      else if (res.svg) fill(s, i, s.near);
    });
    say();
  }
  // A link to a place in the paper: its page's sheet comes into sight, at that height.
  el.addEventListener("click", (e) => {
    const a = e.target.closest?.("[data-go-page]"),
      i = Number(a?.dataset.goPage) - 1,
      r = sheets()[i]?.getBoundingClientRect();
    if (!a) return;
    e.preventDefault();
    if (r) glide(r.top + (Number(a.dataset.goY) / sizes[i][1]) * r.height);
  });

  /** The paper's pages for the source `src`: asked one time. Answers what its PDF would say is wrong. */
  function proof(src) {
    if (last?.src == src && (last.picture || !on)) return last.answer;
    const n = ++run,
      picture = on;
    const answer = engine()
      .pages(src, picture)
      .then((res) => {
        if (n == run && res.sheets) lay(res);
        return res.problems;
      });
    last = { src, picture, answer };
    return answer;
  }
  return {
    proof,
    /** A file that the paper names changed: its pages are asked for again. */
    stale: () => (last = null),
    /** The paper has `n` words. */
    words(n) {
      words = n;
      say();
    },
    /**
     * Whether the sheets show in the paper's place (the mode Pages), and the source that they are of (null: the engine
     * is not there yet). The window stays as far down the paper as it was.
     */
    show(now, src) {
      if (now != on) {
        const room = () => document.documentElement.scrollHeight - window.innerHeight,
          part = room() > 0 ? window.scrollY / room() : 0;
        on = now;
        el.hidden = !on;
        beside.hidden = on;
        if (whole()) window.scrollTo(0, part * room());
      }
      if (on && src != null) void proof(src);
    },
  };
}
