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
// The tools are this script's: a + at the end of each row adds a frame, a frame's bar (under it, or at the window's
// end if the frame's end is out of view, while the pointer or the caret is in the frame) changes its size or deletes
// it, a mock that is longer than its frame says how much is cut and fits the frame's height to it, a free frame's
// corner resizes it, and + Row adds a row. Each is one of the board's own edits (the page's api.js), which agents call
// too. The tools are in an element of their own beside the page's <body>, fixed
// over the window and cut at its edges (they give the page nothing to scroll), never in the page's source. On a plain
// server the board shows, with no tools.
// In the editor, a frame's name, a mock, a row's title and the board's title are each a part (Erga's text editor joins
// no text of two parts): a selection ends where its part does, and Enter in a name or a title goes on to the text
// after it.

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
/** A frame's mock: its div.screen. */
const screenOf = (f) => f.querySelector(":scope > .screen") ?? f;
/** How many px of a mock its frame cuts off at its end. */
const cut = (screen) => Math.max(0, Math.ceil(screen.scrollHeight - screen.clientHeight));
/**
 * The frame whose bar shows (the pointer's or the caret's); a corner is being dragged; what the tools show now; after
 * Delete, no bar follows the caret until a press or a key.
 */
let cur = null,
  sizing = false,
  drawn = "",
  quiet = false;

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
const root = tools.attachShadow({ mode: "open" });
root.innerHTML = `<link rel="stylesheet" href="${new URL("../erga.css", import.meta.url).href}"><style>
  :host { position: fixed; inset: 0; overflow: hidden; overflow: clip; pointer-events: none; font: 500 13px/1 var(--erga-ui);
    color: var(--erga-ink); z-index: 1; }
  :host(:not(.on)) { display: none; }
  @media print { :host { display: none !important; } }
  .all { position: absolute; left: 0; top: 0; width: 1px; height: 1px; transform-origin: 0 0; }
  .t { position: absolute; pointer-events: auto; scale: var(--inv); }
  .pop { background: var(--erga-pop-bg); border: 1px solid var(--erga-pop-border); box-shadow: var(--erga-pop-shadow); }
  .bar { position: absolute; left: 0; top: 0; display: flex; gap: 4px; padding: 4px; border-radius: 10px; pointer-events: auto; }
  .bar[hidden] { display: none; }
  button, select { font: inherit; color: inherit; height: 28px; border: 0; border-radius: 7px; background: none; padding: 0 8px; cursor: pointer; }
  button:hover, select:hover { background: var(--erga-hover); }
  .del { color: var(--erga-danger); }
  .add { transform-origin: 0 0; width: 44px; height: 44px; padding: 0; border-radius: 22px; font-size: 24px; font-weight: 400; }
  .row { transform-origin: 0 0; height: 36px; white-space: nowrap; padding: 0 14px; border-radius: 18px; }
  .cut { transform-origin: 50% 100%; translate: -50% calc(-100% - 10px); display: flex; align-items: center; gap: 2px; height: 28px;
    padding: 0 3px 0 11px; border-radius: 14px; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .cut button { height: 22px; border-radius: 11px; }
  .fit { color: var(--erga-link); }
  .bar span { align-self: center; padding: 0 2px 0 8px; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .grip { transform-origin: 50% 50%; width: 18px; height: 18px; translate: -50% -50%; border-radius: 5px; background: var(--erga-caret);
    border: 2px solid #fff; box-sizing: border-box; cursor: nwse-resize; touch-action: none; z-index: 1; }
  .ghost { position: absolute; border: calc(2px * var(--inv)) dashed var(--erga-caret); border-radius: 12px; pointer-events: none; }
</style><div class="all"></div><div class="bar pop" hidden></div>`;
/** The tools that move with the camera, and the frame's bar, which stays in the window. */
const layer = root.querySelector(".all"),
  bar = root.querySelector(".bar");
html.append(tools);
/** A press or a scroll that is not the board's: the tools, a control, and in the editor a mouse's press on text. */
function ignore(e) {
  const t = e.target instanceof Element ? e.target : null;
  if (!t || t == tools || tools.contains(t)) return true;
  if (e.type != "pointerdown") return false;
  if (t.closest("a[href], button, input, select, textarea, summary, label, audio, video")) return true;
  return editing() && e.pointerType != "touch" && !!t.closest(TEXT)?.matches(":not([data-erga-noedit])");
}
const st = createStage([board(), layer], { ignore, least: 0.04, most: 4, whole: () => all() });
st.onMove((c) => (tools.style.setProperty("--inv", String(1 / c.s)), placeBar()));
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
// Erga moves the board to keep the caret over its strip of keys; never for a caret in the cut part of a mock, which no
// move brings into sight (the frame would leave the window instead).
const pan = window.ergaPan;
window.ergaPan = (dx, dy) => {
  // (The caret's block, not its own box: WebKit gives a caret between two blocks no box.)
  const n = document.getSelection()?.focusNode,
    block = n instanceof Element ? n : n?.parentElement,
    f = frameOf(block);
  if (!f || block.getBoundingClientRect().bottom <= screenOf(f).getBoundingClientRect().bottom + 1) pan(dx, dy);
};

// ---------------------------------------------------------------- the tools

/**
 * One of the board's edits, as the person's (what it refuses, Erga says). The camera then shows a frame that it
 * added, if it is out of view: this edit's own, never one that another person or an agent adds.
 */
let mine = null;
async function edit(name, input) {
  const had = new Set([...document.querySelectorAll("figure.frame[id]")].map((f) => f.id));
  const r = await erga?.call(name, input);
  if (r?.ok !== false && (name == "add_frame" || name == "add_row")) (mine = { had, until: performance.now() + 1500 }), soon();
}
/** The frame that the person's last edit added, once the page has it: the camera goes to it. */
function added() {
  if (!mine) return;
  const f = [...document.querySelectorAll("figure.frame[id]")].find((f) => !mine.had.has(f.id));
  if (f || performance.now() > mine.until) mine = null;
  if (f) show(f);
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
  if (cur && !cur.isConnected) cur = null;
  // (Drawn again only when a frame or a row changed: a control under the pointer, or a menu that is open, stays.)
  const key = on
    ? rows()
        .map(
          (r) =>
            `${r.id} ${Object.values(box(r))}:${framesOf(r).map((f) => `${f.id} ${sizeOf(f)} ${Object.values(box(screenOf(f)))} ${cut(screenOf(f))}`)}`
        )
        .join("|") +
      board().offsetHeight +
      (cur?.id ?? "")
    : "";
  if (key == drawn) return void placeBar();
  drawn = key;
  if (!on) return void (layer.replaceChildren(), (bar.hidden = true));
  const out = [];
  for (const row of rows()) {
    const fs = framesOf(row);
    for (const f of fs) {
      const screen = screenOf(f),
        b = box(screen),
        over = cut(screen);
      if (over && f != cur) {
        // (A mock that is longer than its frame says so at its end; the bar says it for its own frame.)
        const badge = at(el("div", "t cut pop"), b.x + b.w / 2, b.y + b.h);
        badge.dataset.cut = f.id;
        badge.append(...cutOf(f));
        out.push(badge);
      }
      if (sizeOf(f) == "free") out.push(grip(f, b));
    }
    // (After the row's last frame; in a row with no frame, where its first one goes.)
    const lb = fs.length ? box(screenOf(fs.at(-1))) : null,
      rb = box(row);
    const add = at(
      el("button", "t add pop", { textContent: "+", title: "Add a frame to this row" }),
      lb ? lb.x + lb.w + 32 : rb.x,
      lb ? lb.y : rb.y + parseFloat(getComputedStyle(row).paddingTop)
    );
    add.dataset.row = row.id;
    add.onclick = () => void edit("add_frame", { row: row.id });
    out.push(add);
  }
  const b = board();
  const add = at(el("button", "t row pop", { textContent: "+ Row", title: "Add a row" }), 0, b.offsetHeight + 96);
  add.dataset.act = "row";
  add.onclick = () => void edit("add_row", {});
  out.push(add);
  layer.replaceChildren(...out);
  drawBar();
}
/** For a mock that is longer than its frame: how much is cut, and the button that makes the frame as high as the mock. */
function cutOf(f) {
  const screen = screenOf(f),
    over = cut(screen);
  if (!over) return [];
  const fit = el("button", "fit", { textContent: "Fit height", title: "Make this frame as high as its mock" });
  fit.onclick = () => void edit("set_frame", { frame: f.id, height: Math.min(4000, screen.offsetHeight + over) });
  return [el("span", "", { textContent: `${over} px hidden` }), fit];
}
/** The bar of the frame with the pointer or the caret: its size, what its frame cuts of its mock, and Delete. */
function drawBar() {
  const f = cur;
  bar.hidden = !f;
  bar.dataset.frame = f?.id ?? "";
  if (!f) return;
  const size = sizeOf(f),
    pick = el("select", "", { title: "The frame's size" });
  for (const [v, name] of [
    ["phone", "Phone"],
    ["tablet", "Tablet"],
    ["laptop", "Laptop"],
    ["free", "Free size"],
  ])
    pick.append(el("option", "", { value: v, textContent: name, selected: v == size }));
  pick.onchange = () => {
    const b = box(screenOf(f));
    void edit("set_frame", pick.value == "free" ? { frame: f.id, width: b.w, height: b.h } : { frame: f.id, size: pick.value });
  };
  const del = el("button", "del", { textContent: "Delete", title: "Delete this frame" });
  // (The caret goes to the next frame, which comes under the same finger: its bar waits for a press of its own.)
  del.onclick = () => ((quiet = true), setCur(null), void edit("delete_frame", { frame: f.id }));
  bar.replaceChildren(pick, ...cutOf(f), del);
  placeBar();
}
/**
 * The bar under its frame's mock, in the middle; at the window's end if the mock's end is out of view, and in the
 * window always. Out of sight with its frame.
 */
function placeBar() {
  if (!cur || !tools.classList.contains("on")) return;
  const b = box(screenOf(cur)),
    v = st.view(),
    a = st.toScreen({ x: b.x, y: b.y }),
    z = st.toScreen({ x: b.x + b.w, y: b.y + b.h });
  bar.hidden = z.x < v.x || a.x > v.x + v.w || z.y < v.y || a.y > v.y + v.h;
  if (bar.hidden) return;
  const within = (n, least, most) => Math.max(least, Math.min(most, n));
  // (On a phone Erga's strip of keys, with the keyboard under it, covers the window's end: the bar stays over it.)
  const strip = parseFloat(document.querySelector("erga-controls")?.style.getPropertyValue("--dock-h")) || 0;
  const x = within((a.x + z.x - bar.offsetWidth) / 2, v.x + 8, v.x + v.w - bar.offsetWidth - 8),
    y = within(z.y + 8, v.y + 8, v.y + v.h - strip - bar.offsetHeight - 8);
  bar.style.translate = `${Math.round(x)}px ${Math.round(y)}px`;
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

/** A node's frame on the board. */
const frameOf = (n) => (n instanceof Element ? n : n?.parentElement)?.closest?.(".board figure.frame") ?? null;
/** The frame with the caret, in the editor. */
const caretFrame = () => (editing() && !quiet ? frameOf(document.getSelection()?.focusNode) : null);
/** The frame with the pointer or the caret: its bar shows. */
let leaving = 0;
function setCur(f) {
  clearTimeout(leaving);
  leaving = 0;
  if (f == cur) return;
  cur = f;
  drawBar();
}
/** The pointer left the frames and the tools: soon, the bar is the caret's frame's, or gone. */
const leave = () => {
  if (!leaving && cur && cur != caretFrame()) leaving = setTimeout(() => ((leaving = 0), setCur(caretFrame())), 350);
};
st.hover = (e) => {
  if (e.pointerType == "touch") return;
  const f = frameOf(e.target);
  if (f || e.target == tools) setCur(f ?? cur);
  else leave();
};
html.addEventListener("pointerleave", leave);
// A click on a frame shows its bar (a finger has no pointer that rests on one); a click on the ground takes it away.
// (Never the press: the bar would come under the finger that is down and take its tap, on the next frame's Delete.)
addEventListener(
  "click",
  (e) => {
    if (e.target == tools) return;
    quiet = false;
    setCur(frameOf(e.target) ?? caretFrame());
  },
  true
);

// A press on a button of the tools leaves the caret where it is. (Before Erga's text editor, which puts the caret in
// the text nearest a press beside it: after Fit height the keys went into another block. The size menu needs its press.)
addEventListener("mousedown", (e) => e.target == tools && e.composedPath()[0].closest?.("button") && e.preventDefault(), true);

/** The part that holds a node's text, as Erga's text editor has it: a figure, its caption, a marked title. */
const partOf = (n) => (n instanceof Element ? n : n?.parentElement)?.closest?.("figure, figcaption, [data-erga-apart]") ?? null;
document.addEventListener("selectionchange", () => {
  if (!editing()) return;
  const s = document.getSelection(),
    f = frameOf(s?.focusNode);
  if (f && !quiet) setCur(f);
  // A selection ends where its part does: a drag from one frame's words into another's selects no text of two frames.
  const part = s && !s.isCollapsed && board()?.contains(s.anchorNode) ? partOf(s.anchorNode) : null;
  if (!part || partOf(s.focusNode) == part) return;
  const back = s.anchorNode.compareDocumentPosition(s.focusNode) & Node.DOCUMENT_POSITION_PRECEDING,
    walk = document.createTreeWalker(part, NodeFilter.SHOW_TEXT, (t) =>
      t.data.trim() && partOf(t) == part && t.parentElement.closest(TEXT) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
    );
  let end = null;
  while (walk.nextNode()) if (((end = walk.currentNode), back)) break;
  if (end) s.setBaseAndExtent(s.anchorNode, s.anchorOffset, end, back ? 0 : end.length);
});
// Enter in a frame's name, a row's title or the board's title ends it, and the caret goes on to the text after it: a
// name is one line, and a frame has one. (Before Erga's text editor, which hears the key on the document.)
addEventListener(
  "keydown",
  (e) => {
    quiet = false;
    if (e.key != "Enter" || e.isComposing || !editing()) return;
    const n = document.getSelection()?.focusNode,
      name = (n instanceof Element ? n : n?.parentElement)?.closest?.(
        ".board > h1, .board > .row > h2, .board > .row > .frame > figcaption"
      );
    if (!name) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const next = name.matches("figcaption")
      ? [...screenOf(name.parentElement).querySelectorAll(TEXT)].find((t) => !t.closest("[data-erga-noedit]"))
      : (name.matches("h2") ? name.parentElement : board()).querySelector(
          name.matches("h2") ? ":scope > .frame > figcaption" : ":scope > .row > h2"
        );
    if (!next) return;
    const r = document.createRange();
    r.selectNodeContents(next);
    r.collapse(false);
    document.getSelection().removeAllRanges();
    document.getSelection().addRange(r);
  },
  true
);

// The tools follow the layout: a change of the page (an edit, a word typed that makes a mock longer), Erga's strip of
// keys that comes and goes, the window, the fonts.
let due = 0;
const soon = () => {
  if (!due) due = requestAnimationFrame(() => ((due = 0), paint(), added()));
};
let seen = board();
new MutationObserver(() => {
  // (A new board element: the camera moves it.)
  if (board() != seen) (seen = board()), st.setLayers([seen, layer]);
  soon();
}).observe(html, {
  subtree: true,
  childList: true,
  attributes: true,
  attributeFilter: ["class", "style", "id"],
  characterData: true,
});
new ResizeObserver(soon).observe(board());
document.fonts?.ready.then(soon);
addEventListener("erga-editing", soon);
addEventListener("resize", soon);
paint();
