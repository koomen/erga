// board/board.js: a board of UI mocks (the design-board template): it moves the camera, and in the editor it shows the
// tools that add, resize and delete frames.
//
// The template's page loads it, with Erga's look before it and the board's own edits beside the page:
//
//   <link rel="stylesheet" href="/erga/erga.css">
//   <meta name="erga-api" content="api.js">
//   <script type="module" src="/erga/board/board.js"></script>
//   <main class="board"> <section class="row" id="r1"> <h2>…</h2> <figure class="frame phone" id="f1">…
//
// The page's CSS lays the board out (rows under each other, frames side by side): this script places nothing. The
// camera is Erga's stage (../stage.js): a drag or the wheel moves it, a pinch zooms, the view rests in the address,
// and Erga's zoom keys zoom it. The words of the mocks are Erga's text editor's, as on any page (register({ text: true })).
// The tools are this script's: a + at the end of each row adds a frame, a frame's bar (over its top right corner, while
// the pointer or the caret is in it) changes its size or deletes it, a free frame's corner resizes it, and + Row adds a
// row. Each is one of the board's own edits (the page's api.js), which agents call too. The tools are in an element of
// their own beside the page's <body>, never in the page's source. On a plain server the board shows, with no tools.

import { createStage } from "../stage.js";

const html = document.documentElement;
/** The board's element: Erga may put a new one in its place (an edit that changes it whole). */
const board = () => document.querySelector(".board");
const erga = window.ergaEditor ?? null;
// The board has tools of its own, and Erga's text editor types in the mocks.
erga?.register({ text: true });
const editing = () => !!erga?.editing;
/** The blocks of text: in the editor a mouse's press on one places the caret. */
const TEXT = "h1, h2, h3, h4, h5, h6, p, li, figcaption";
const SIZES = ["phone", "tablet", "laptop"];
const sizeOf = (f) => SIZES.find((c) => f.classList.contains(c)) ?? "free";
const rows = () => [...(board()?.querySelectorAll(":scope > section.row") ?? [])];
const framesOf = (row) => [...row.querySelectorAll(":scope > figure.frame")];

// ---------------------------------------------------------------- the camera

/** An element's box on the board, in px of the board (the camera's world). */
function box(el) {
  let x = 0,
    y = 0;
  const root = board();
  for (let e = el; e && e != root; e = e.offsetParent) (x += e.offsetLeft), (y += e.offsetTop);
  return { x, y, w: el.offsetWidth, h: el.offsetHeight };
}
const join = (list) => {
  const bs = list.map(box);
  if (!bs.length) return null;
  const x = Math.min(...bs.map((b) => b.x)),
    y = Math.min(...bs.map((b) => b.y));
  return { x, y, w: Math.max(...bs.map((b) => b.x + b.w)) - x, h: Math.max(...bs.map((b) => b.y + b.h)) - y };
};

const tools = document.createElement("board-tools");
tools.setAttribute("aria-label", "The board's tools");
html.append(tools);
/** A press or a scroll that is not the board's: the tools, a control, and in the editor a mouse's press on text. */
function ignore(e) {
  const t = e.target instanceof Element ? e.target : null;
  if (!t || t == tools || tools.contains(t)) return true;
  if (e.type != "pointerdown") return false;
  if (t.closest("a[href], button, input, select, textarea, summary, label, audio, video")) return true;
  return editing() && e.pointerType != "touch" && !!t.closest(TEXT);
}
const st = createStage([board(), tools], { ignore, least: 0.04, most: 4, whole: () => all() });
st.onMove((c) => tools.style.setProperty("--inv", String(1 / c.s)));
tools.style.setProperty("--inv", String(1 / st.cam.s));

/** The camera that shows the whole board. */
const all = () => {
  const b = board();
  return b ? st.fit({ x: 0, y: 0, w: b.offsetWidth, h: b.offsetHeight }) : st.home();
};
/** The first view: the board's title and its first row, whole; or on a small window the first frame. */
function first() {
  const row = rows()[0],
    b = row && join([board().querySelector(":scope > h1"), row].filter(Boolean));
  if (!b) return null;
  if (st.fit(b).s >= 0.4) return b;
  const f = framesOf(row)[0];
  return f ? box(f) : b;
}
st.open(first());
let untouched = true;
for (const type of ["pointerdown", "keydown", "wheel"]) addEventListener(type, () => (untouched = false), { capture: true, passive: true });
/** Until a hand moves the camera, the first view stays that: after the fonts, a window of another size, Erga's bars. */
const again = () => untouched && !st.moved && st.open(first());
document.fonts?.ready.then(again);
addEventListener("resize", again);
const inset = window.ergaInset;
window.ergaInset = (to) => (inset(to), again());

// ---------------------------------------------------------------- the tools

const root = tools.attachShadow({ mode: "open" });
root.innerHTML = `<link rel="stylesheet" href="${new URL("../erga.css", import.meta.url).href}"><style>
  :host { position: absolute; left: 0; top: 0; width: 1px; height: 1px; overflow: visible; transform-origin: 0 0; pointer-events: none;
    font: 500 13px/1 var(--erga-ui); color: var(--erga-ink); z-index: 1; }
  :host(:not(.on)) { display: none; }
  @media print { :host { display: none !important; } }
  .t { position: absolute; pointer-events: auto; scale: var(--inv); }
  .bar { transform-origin: 100% 100%; display: flex; gap: 4px; padding: 4px; translate: -100% calc(-100% - 6px);
    border-radius: 10px; background: var(--erga-pop-bg); border: 1px solid var(--erga-pop-border); box-shadow: var(--erga-pop-shadow);
    opacity: 0; visibility: hidden; transition: opacity .12s, visibility .12s; }
  .bar.cur { opacity: 1; visibility: visible; }
  @media (pointer: coarse) { .bar { opacity: 1; visibility: visible; } }
  button, select { font: inherit; color: inherit; height: 28px; border: 0; border-radius: 7px; background: none; padding: 0 8px; cursor: pointer; }
  button:hover, select:hover { background: var(--erga-hover); }
  .del { color: var(--erga-danger); }
  .add { transform-origin: 0 0; width: 44px; height: 44px; padding: 0; border-radius: 22px; font-size: 24px; font-weight: 400;
    background: var(--erga-pop-bg); border: 1px solid var(--erga-pop-border); box-shadow: var(--erga-pop-shadow); }
  .row { transform-origin: 0 0; height: 36px; white-space: nowrap; padding: 0 14px; border-radius: 18px; background: var(--erga-pop-bg);
    border: 1px solid var(--erga-pop-border); box-shadow: var(--erga-pop-shadow); }
  .grip { transform-origin: 50% 50%; width: 18px; height: 18px; translate: -50% -50%; border-radius: 5px; background: var(--erga-caret);
    border: 2px solid #fff; box-sizing: border-box; cursor: nwse-resize; touch-action: none; z-index: 1; }
  .ghost { position: absolute; border: calc(2px * var(--inv)) dashed var(--erga-caret); border-radius: 12px; pointer-events: none; }
</style><div class="all"></div>`;
const layer = root.querySelector(".all");
/** The frame whose bar shows: the pointer's or the caret's. */
let cur = null,
  sizing = false,
  drawn = "";

/** One of the board's edits, as the person's. Then the camera shows a frame that it added, if it is out of view. */
let had = null;
async function edit(name, input) {
  had = new Set([...document.querySelectorAll("figure.frame[id]")].map((f) => f.id));
  const r = await erga?.call(name, input);
  if (r?.ok === false) had = null;
}
/** The frame that the person's last edit added, once the page has it: the camera goes to it. */
function added() {
  const f = had && [...document.querySelectorAll("figure.frame[id]")].find((f) => !had.has(f.id));
  if (f) (had = null), show(f);
}
/** Moves the camera to show a frame whole, if it is not. */
function show(f) {
  const b = box(f),
    v = st.view(),
    a = st.toScreen({ x: b.x, y: b.y }),
    z = st.toScreen({ x: b.x + b.w, y: b.y + b.h });
  if (a.x >= v.x && a.y >= v.y && z.x <= v.x + v.w && z.y <= v.y + v.h) return;
  const fit = st.fit(b, 48, st.cam.s);
  st.glide(fit);
}

const el = (tag, cls, attrs = {}) => Object.assign(document.createElement(tag), { className: cls }, attrs);
const at = (node, x, y) => ((node.style.left = `${x}px`), (node.style.top = `${y}px`), node);
/** Draws the tools again, where the frames are now. */
function paint() {
  // (Not while a corner is dragged: its element would go.)
  if (sizing) return;
  const on = editing() && !!board();
  tools.classList.toggle("on", on);
  // (Drawn again only when a frame or a row changed: a control under the pointer, or a menu that is open, stays.)
  const key = on
    ? rows()
        .map(
          (r) => `${r.id}:${framesOf(r).map((f) => `${f.id} ${sizeOf(f)} ${Object.values(box(f.querySelector(":scope > .screen") ?? f))}`)}`
        )
        .join("|") + board().offsetHeight
    : "";
  if (key == drawn) return;
  drawn = key;
  if (!on) return void layer.replaceChildren();
  const out = [];
  for (const row of rows()) {
    const fs = framesOf(row);
    for (const f of fs) {
      const screen = f.querySelector(":scope > .screen") ?? f,
        b = box(screen),
        size = sizeOf(f);
      const bar = at(el("div", `t bar${f == cur ? " cur" : ""}`), b.x + b.w, b.y);
      bar.dataset.frame = f.id;
      const pick = el("select", "", { title: "The frame's size" });
      for (const [v, name] of [
        ["phone", "Phone"],
        ["tablet", "Tablet"],
        ["laptop", "Laptop"],
        ["free", "Free size"],
      ])
        pick.append(el("option", "", { value: v, textContent: name, selected: v == size }));
      pick.onchange = () =>
        void edit("set_frame", pick.value == "free" ? { frame: f.id, width: b.w, height: b.h } : { frame: f.id, size: pick.value });
      const del = el("button", "del", { textContent: "Delete", title: "Delete this frame", disabled: fs.length < 2 });
      del.onclick = () => void edit("delete_frame", { frame: f.id });
      bar.append(pick, del);
      out.push(bar);
      if (size == "free") out.push(grip(f, b));
    }
    const last = fs.at(-1),
      lb = last && box(last.querySelector(":scope > .screen") ?? last);
    if (lb) {
      const add = at(el("button", "t add", { textContent: "+", title: "Add a frame to this row" }), lb.x + lb.w + 32, lb.y);
      add.dataset.row = row.id;
      add.onclick = () => void edit("add_frame", { row: row.id });
      out.push(add);
    }
  }
  const b = board();
  const add = at(el("button", "t row", { textContent: "+ Row", title: "Add a row" }), 0, b.offsetHeight + 96);
  add.dataset.act = "row";
  add.onclick = () => void edit("add_row", {});
  out.push(add);
  layer.replaceChildren(...out);
}
/** A free frame's corner: a drag sizes it (a dashed outline meanwhile), and its end is one edit, in steps of 10 px. */
function grip(f, b) {
  const g = at(el("div", "t grip", { title: "Drag to resize" }), b.x + b.w, b.y + b.h);
  g.dataset.frame = f.id;
  g.onpointerdown = (e) => {
    e.preventDefault();
    g.setPointerCapture(e.pointerId);
    sizing = true;
    const ghost = at(el("div", "ghost"), b.x, b.y),
      from = st.toWorld({ x: e.clientX, y: e.clientY }),
      size = (ev) => {
        const p = st.toWorld({ x: ev.clientX, y: ev.clientY });
        return {
          w: Math.min(4000, Math.max(80, Math.round((b.w + p.x - from.x) / 10) * 10)),
          h: Math.min(4000, Math.max(80, Math.round((b.h + p.y - from.y) / 10) * 10)),
        };
      };
    const draw = (s) => ((ghost.style.width = `${s.w}px`), (ghost.style.height = `${s.h}px`));
    draw(b);
    layer.append(ghost);
    g.onpointermove = (ev) => draw(size(ev));
    g.onpointerup = g.onpointercancel = (ev) => {
      g.onpointermove = g.onpointerup = g.onpointercancel = null;
      sizing = false;
      ghost.remove();
      soon();
      const s = size(ev);
      if (ev.type == "pointerup" && (s.w != b.w || s.h != b.h)) void edit("set_frame", { frame: f.id, width: s.w, height: s.h });
    };
  };
  return g;
}
/** The frame with the pointer or the caret: its bar shows. */
function setCur(f) {
  if (f == cur) return;
  cur = f;
  for (const bar of layer.querySelectorAll(".bar")) bar.classList.toggle("cur", bar.dataset.frame == f?.id);
}
st.hover = (e) => {
  const t = e.target instanceof Element ? e.target : null;
  const f = t?.closest(".board figure.frame");
  if (f) setCur(f);
};
document.addEventListener("selectionchange", () => {
  if (!editing()) return;
  const n = document.getSelection()?.focusNode,
    f = (n?.nodeType == 1 ? n : n?.parentElement)?.closest?.(".board figure.frame");
  if (f) setCur(f);
});

// The tools follow the layout: a change of the page (an edit, a word typed that widens a row), the window, the fonts.
let due = 0;
const soon = () => {
  if (!due) due = requestAnimationFrame(() => ((due = 0), paint(), added()));
};
let seen = board();
new MutationObserver(() => {
  // (A new board element: the camera moves it.)
  if (board() != seen) (seen = board()), st.setLayers([seen, tools]);
  soon();
}).observe(document.body, {
  subtree: true,
  childList: true,
  attributes: true,
  attributeFilter: ["class", "style", "id"],
  characterData: true,
});
new ResizeObserver(soon).observe(board());
document.fonts?.ready.then(soon);
addEventListener("erga-editing", soon);
paint();
