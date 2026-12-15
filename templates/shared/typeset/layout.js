// layout.js: the page's layout, for typeset.js: the engine's picture in the page, and each block's part of it.
//
// All that knows the picture's kind (an SVG from Typst) is here. typeset.js knows a layout only as:
//   W, H        the picture's size, in the engine's points
//   cuts        where each block's part starts (cuts[i] to cuts[i + 1] is the block i)
//   n           its number: one more for each new picture
//   w, ink      the width and ink that it was typeset for
//   src, texts  the source that it is a layout of, and each block's text
//   draw(el, y0, y1)   fills the element `el` with the part of the picture from y0 to y1: copies of the picture's
//                      parts, and a moment later their words as text of the page (what Find sees)
// An engine with another kind of picture gives a `place` of its own, with the same arguments and the same answer.
//
// A part can be wider than the page: an equation or a table that a narrow screen has no room for keeps a width of its
// own (typst/worker.js, WIDE). Its piece is then as wide as the part, and scrolls sideways in the block (.wide).
// Someone who reads has the picture whole, not in pieces: over each such part's place lies a piece of it that scrolls
// (.lids), and the picture itself is cut away there, and at the page's edges.

/** Links in a picture from an engine go only to the web, to mail, or to a place in the page. */
export function safeLinks(root) {
  for (const a of root.querySelectorAll("a")) {
    for (const name of ["href", "xlink:href"]) {
      const to = a.getAttribute(name);
      if (to != null && !/^(?:https?:|mailto:|#)/i.test(to.trim())) a.setAttribute(name, "#");
    }
    if (a.getAttribute("target") == "_blank") a.setAttribute("rel", "noopener noreferrer");
  }
}

// A piece shows copies of the picture's parts (<use>), and a copy has no text that the browser can find. So a piece
// also gets its parts' words: the engine's text over the letters (foreignObject), each in the place that its part
// gives it. They are read from a part one time (until the part changes), and come when the browser has a moment.
const words = new WeakMap();
function wordsOf(part) {
  if (words.has(part)) return words.get(part);
  let out = "";
  for (const text of part.querySelectorAll("foreignObject")) {
    let html = text.outerHTML;
    for (let el = text.parentNode; ; el = el.parentNode) {
      const t = el.getAttribute("transform");
      if (t) html = `<g transform="${t}">${html}</g>`;
      if (el == part) break;
    }
    out += html;
  }
  words.set(part, out);
  return out;
}
/**
 * The words of a block's piece down to the point (x, y) of the window: { seen, at }, the text of its lines to the
 * line at the point, and the place in it of the character there. null where the point is on no line, or the piece
 * has no words yet.
 */
export function wordsAt(piece, x, y) {
  let seen = "";
  for (const line of piece.querySelectorAll(".words .tsel")) {
    const r = line.getBoundingClientRect(),
      text = line.firstChild;
    if (y < r.top || y > r.bottom || x < r.left || x > r.right || text?.nodeType != 3 || line.childNodes.length > 1) {
      seen += `${line.textContent}\n`;
      continue;
    }
    const range = document.createRange();
    let i = 0;
    for (; i < text.length; i++) {
      range.setStart(text, i);
      range.setEnd(text, i + 1);
      const c = range.getBoundingClientRect();
      // (The caret goes before the character whose middle is right of the point.)
      if ((c.left + c.right) / 2 > x) break;
    }
    return { seen: seen + line.textContent, at: seen.length + i };
  }
  return null;
}

const waiting = new Map();
let asked = false;
const soon = () => {
  if (asked) return;
  asked = true;
  if (window.requestIdleCallback) requestIdleCallback(write, { timeout: 600 });
  else setTimeout(write, 120);
};
function write() {
  asked = false;
  const stop = performance.now() + 8;
  // (Which pieces are in sight is read before any is written. One that is not, a reader's, waits for its next draw.)
  // (A reader's piece over a wide part is drawn only with the page: it has its words also while it is out of sight.)
  const todo = [...waiting].map(([el, make]) => [el, make, el.getClientRects().length > 0 || el.parentNode?.className == "lids"]);
  for (const [el, make, shown] of todo) {
    if (performance.now() > stop) return soon();
    waiting.delete(el);
    if (!shown) {
      delete el.dataset.range;
      continue;
    }
    const html = make();
    if (el.worded == html) continue;
    el.worded = html;
    el.querySelector(".words")?.remove();
    el.insertAdjacentHTML("beforeend", html);
  }
}

// A long paper can have tens of thousands of SVG glyph references. Keep the unchanged lines and
// definitions in place: replacing the whole SVG makes the browser lay out every glyph twice.
function update(old, next) {
  if (old.isEqualNode(next)) return;
  words.delete(old);
  if (!next.matches?.("svg, defs, .typst-page, .typst-group") || old.nodeName != next.nodeName) return old.replaceWith(next);
  for (const a of [...old.attributes]) if (!next.hasAttribute(a.name)) old.removeAttribute(a.name);
  for (const a of next.attributes) if (old.getAttribute(a.name) != a.value) old.setAttributeNS(a.namespaceURI, a.name, a.value);
  // Typst sorts the glyphs by id. A new letter in the middle must not invalidate every use of the ones after it.
  if (next.matches("defs.glyph")) {
    const keep = new Map([...old.children].map((el) => [el.id, el]));
    for (const glyph of [...next.children]) {
      const prior = keep.get(glyph.id);
      if (!prior) old.append(glyph);
      else if (!prior.isEqualNode(glyph)) prior.replaceWith(glyph);
      keep.delete(glyph.id);
    }
    for (const glyph of keep.values()) glyph.remove();
    return;
  }
  const was = [...old.childNodes],
    now = [...next.childNodes];
  for (let i = 0; i < now.length; i++) {
    if (was[i]) update(was[i], now[i]);
    else old.append(now[i]);
  }
  for (const child of was.slice(now.length)) child.remove();
}

/**
 * The engine's picture (`res`: { svg, map, marked }) goes into `master` (by way of `measure`), and each block of the source `j`
 * ({ src, blocks, o }) gets its part of it. Answers the layout: the picture's size (W, H), where each block's part
 * starts (cuts), how to draw a part of it (draw), and what it is a layout of (src, texts, w, ink). `name`
 * names the picture for a screen reader; `before` is the layout before this one. null when the picture has no page.
 */
export function place(measure, master, res, j, name, before) {
  // With only the source showing, the hidden pane has no layout. Measure the SVG beside it then.
  const box = master.checkVisibility() ? master : measure;
  const parsed = document.createElement("template");
  parsed.innerHTML = res.svg;
  let doc = parsed.content.querySelector("svg");
  if (!doc?.querySelector("g.typst-page")) return null;
  safeLinks(doc);
  doc.removeAttribute("width");
  doc.removeAttribute("height");
  doc.setAttribute("role", "document");
  doc.setAttribute("aria-label", name);
  const parts = (sheet) => [...(sheet.querySelector(":scope > g.typst-group") || sheet).children];
  doc.querySelectorAll("g.typst-page").forEach((sheet, s) => parts(sheet).forEach((el, k) => (el.id = `ts-k${s}-${k}`)));
  const moved = (el) => /translate\(\s*([-\d.]+)[ ,]+([-\d.]+)/.exec(el.getAttribute("transform") || "")?.slice(1);
  // (A screen has one page. A source that still makes more has them one under the other: each one's place.)
  const offsets = [...doc.querySelectorAll("g.typst-page")].map((g) => Number(moved(g)?.[1]) || 0);
  // A link to a place in the paper names its page and its height there: its height in the whole picture.
  for (const a of doc.querySelectorAll("[data-go-page]")) {
    a.dataset.goY = (offsets[Number(a.dataset.goPage) - 1] || 0) + Number(a.dataset.goY);
    a.removeAttribute("data-go-page");
  }
  if (box.firstElementChild) update(box.firstElementChild, doc);
  else box.append(doc);
  doc = box.firstElementChild;
  const sheets = [...doc.querySelectorAll("g.typst-page")];
  const W = Number(doc.getAttribute("data-width")) || doc.viewBox.baseVal.width || j.o.w,
    H = Number(doc.getAttribute("data-height")) || doc.viewBox.baseVal.height || 0,
    n = j.blocks.length;
  // The page's top parts (a line of text, an equation, a table, a list), each with a name and its place: a block
  // shows the parts that are in its own part of the page. (Not the whole page for each block: a long paper has
  // hundreds of blocks.)
  const kids = [];
  sheets.forEach((sheet, s) =>
    parts(sheet).forEach((el) => {
      let box = null;
      try {
        box = el.getBBox();
      } catch {}
      if (!box || !(box.height > 0 || box.width > 0)) return;
      const at = moved(el);
      // (A part that is not simply moved to its place counts for the whole page.)
      const plain = at || !el.hasAttribute("transform");
      // (A flat part, as a rule across the page, counts with a point above and below it.)
      const y = offsets[s] + (at ? Number(at[1]) : 0) + box.y - (box.height > 0 ? 0 : 1),
        h = box.height > 0 ? box.height : 2;
      kids.push({
        el,
        dy: offsets[s],
        top: plain ? y : -Infinity,
        bottom: plain ? y + h : Infinity,
        right: at ? Number(at[0]) + box.x + box.width : 0,
      });
    })
  );
  const ys = [];
  for (const [i, y, sheet = 1] of res.map || []) ys[i] = (offsets[sheet - 1] || 0) + y;
  // A cut is midway between a block and the ink above it (never more than 6 above the block; with no ink near, a
  // little above the block, less between two items of a list). A block with no place on the page (a rule) has no
  // height.
  const cuts = new Array(n + 1).fill(H);
  for (let i = n - 1; i >= 0 && res.marked; i--) {
    if (ys[i] == null) {
      cuts[i] = cuts[i + 1];
      continue;
    }
    let above = -Infinity;
    for (const k of kids) if (k.bottom <= ys[i] + 0.5 && k.bottom > above) above = k.bottom;
    const tight = j.blocks[i].item && j.blocks[i - 1]?.item;
    const cut = above > ys[i] - 12 ? Math.max(ys[i] - 6, (above + ys[i]) / 2) : ys[i] - (tight ? 3.4 : 4.5);
    cuts[i] = Math.min(cuts[i + 1], Math.max(0, cut));
  }
  // The first block with a place starts at the page's top (without marks: the whole page is the first block).
  const top = res.marked ? ys.findIndex((y) => y != null) : 0;
  for (let i = 0; i <= Math.max(0, top); i++) cuts[i] = 0;
  if (box == measure) master.replaceChildren(doc);
  const number = (before?.n || 0) + 1;
  /** The page's own fill (the first part of a page that has one is a shape of it), when it is a plain colour. */
  const shape = res.filled && sheets[0]?.querySelector("path.typst-shape")?.getAttribute("fill"),
    ground = /^#\w+$/.test(shape || "") ? shape : "";
  /** The part of the picture from y0 to y1, in `el`: only the top parts that are there, by their names. */
  const draw = (el, y0, y1) => {
    const range = `${number}|${y0}|${y1}`;
    if (el.dataset.range == range) return;
    el.dataset.range = range;
    const inside = kids.filter((c) => c.bottom > y0 + 0.01 && c.top < y1 - 0.01),
      // (A part wider than the page: the piece is as wide, with a little air after it. Not for an edge of a part
      // that belongs to the piece above or below.)
      right = Math.max(0, ...inside.map((c) => ((c.top + c.bottom) / 2 > y0 && (c.top + c.bottom) / 2 < y1 ? c.right : 0))),
      over = right > W + 0.5,
      X = over ? right + 3 : W,
      box = `viewBox="0 ${y0} ${X} ${y1 - y0}"${over ? ` style="width: ${(X / W) * 100}%"` : ""} aria-hidden="true"`,
      at = (c) => (c.dy ? ` transform="translate(0 ${c.dy})"` : "");
    el.classList.toggle("wide", over);
    // (What comes into sight past the page's own fill is on that fill too.)
    el.style.background = over ? ground : "";
    const html = `<svg ${box}>${inside.map((c) => `<use href="#${c.el.id}"${at(c)}/>`).join("")}</svg>`;
    if (el.picture != html) {
      el.innerHTML = el.picture = html;
      el.worded = "";
    }
    waiting.set(el, () => `<svg class="words" ${box}>${inside.map((c) => `<g${at(c)}>${wordsOf(c.el)}</g>`).join("")}</svg>`);
    soon();
  };
  // The reader's picture: a piece over each part that is wider than the page, and the picture cut away under it.
  // (Its words there are the piece's alone: Find has each one time.)
  const bands = [];
  for (const c of kids) c.el.classList.toggle("lidded", c.right > W + 0.5);
  for (const c of kids.filter((c) => c.right > W + 0.5).sort((a, b) => a.top - b.top)) {
    const last = bands[bands.length - 1];
    if (last && c.top <= last[1]) last[1] = Math.max(last[1], c.bottom);
    else bands.push([c.top, c.bottom]);
  }
  const lids = master.querySelector(".lids") || master.appendChild(Object.assign(document.createElement("div"), { className: "lids" }));
  while (lids.children.length > bands.length) lids.lastChild.remove();
  const pc = (y) => `${(y / H) * 100}%`;
  bands.forEach(([y0, y1], i) => {
    const el = lids.children[i] || lids.appendChild(Object.assign(document.createElement("div"), { className: "piece" }));
    // (Half a point over the cut at each side: no line of the page's ground shows between the two.)
    el.style.cssText = `top: ${pc(y0 - 0.5)}; height: ${pc(y1 - y0 + 1)}`;
    draw(el, y0 - 0.5, y1 + 0.5);
  });
  // (All of the picture but those parts: down its left edge, and across at each part's top and bottom.)
  doc.style.clipPath = bands.length
    ? `polygon(0 0, 100% 0, ${bands.map(([y0, y1]) => `100% ${pc(y0)}, 0 ${pc(y0)}, 0 ${pc(y1)}, 100% ${pc(y1)}`).join(", ")}, 100% 100%, 0 100%)`
    : "";
  return { W, H, cuts, draw, n: number, w: j.o.w, ink: j.o.ink, src: j.src, texts: j.blocks.map((b) => j.src.slice(b.from, b.to)) };
}

/**
 * Each block's part of the last page that the engine made: [top, bottom], for the blocks' texts now (`cur`) of the
 * source `src`. While the file is ahead of that page (a
 * key ago, or source that doesn't compile yet), the blocks before and after the change keep their parts, and the
 * changed block shows what was between them.
 */
export function partsOf(layout, cur, src) {
  if (!layout) return cur.map(() => [0, 0]);
  const c = layout.cuts,
    old = layout.texts,
    n = old.length,
    m = cur.length;
  let p = 0,
    s = 0;
  if (layout.src != src) {
    while (p < n && p < m && old[p] == cur[p]) p++;
    while (s < n - p && s < m - p && old[n - 1 - s] == cur[m - 1 - s]) s++;
  } else p = m;
  return cur.map((_, i) =>
    i < p ? [c[i], c[i + 1]] : i >= m - s ? [c[i - m + n], c[i - m + n + 1]] : i == p ? [c[p], c[n - s]] : [c[n - s], c[n - s]]
  );
}
