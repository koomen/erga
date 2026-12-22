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
// camera is Erga's stage (../stage.js): a drag or the wheel moves it (with the middle button also over text), a pinch
// zooms, the view rests in the address (a frame's id there, #f3, opens the board on that frame), and Erga's zoom keys
// zoom it. ./show.js presents the frames one at a time. ./find.js helps to find the way: "Back to board" when the board is out of sight, a double click that fits a frame, names that stay readable from far; Shift+1 shows the whole board, Shift+2 the selected frame. The words of the mocks are Erga's text editor's, as on any page (register({ text: true })).
// The tools are this script's. A frame is an object: a click in it selects it (an outline, three handles and its bar),
// and a click on its ground, not its words, takes the caret out of the text, so that the keys are the board's: the
// arrows move the frame, ⌘D copies it, ⌘C and ⌘V copy it after the one selected, Backspace deletes it, Escape lets
// it go. The bar (under the frame, or at the window's end if the frame's end is out of view; on a phone a dock at the
// thumb) has Duplicate, for a finger a move left and right (a mouse drags, and the arrows move), and under More its
// Delete, which a note with Undo follows. It has no control for a frame's size by name or number, nor for its dark
// ground: those are an agent's edits (set_frame), which a person asks for in a comment. A handle sizes the frame
// (Shift keeps its shape, Escape leaves it), a drag of the selected frame's ground with a mouse moves it to the mark between two
// frames, a mock that is longer than its frame says how much is cut and fits the frame's height to it, a + at the end
// of each row adds a frame, a row's ⋯ moves, copies or deletes it, and + Row adds a row. An image file dropped on a
// frame becomes its mock. Each is one of the board's
// own edits (the page's api.js), which agents call too. The tools are in an element of their own beside the page's
// <body>, fixed over the window and cut at its edges (they give the page nothing to scroll), never in the page's
// source. On a plain server the board shows, with no tools.
// An arrow is drawn for each element of a mock that names a frame (data-to="f3"): from that element to the frame, from
// the layout as it is now, for readers too. A frame's note (aside.note at its end) is text like a mock's. For agents,
// board.frames() answers each frame as the page lays it out, with how much of its mock its frame cuts (eval_in_page).
// In the editor, a frame's name, a mock, a row's title and the board's title are each a part (Erga's text editor joins
// no text of two parts): a selection ends where its part does, and Enter in a name or a title goes on to the text
// after it.

import { button, icons, menuKey, openMenu, sep } from "../controls.js";
import { editorHistory, followsLink } from "../local.js";
import { handlePoints, resize } from "../place.js";
import { createStage } from "../stage.js";
import { FAR, find } from "./find.js";
import { presenting } from "./show.js";

const html = document.documentElement;
/** The board's element: Erga may put a new one in its place (an edit that changes it whole). */
const board = () => document.querySelector(".board");
const erga = window.ergaEditor ?? null;
// The board has tools of its own, and Erga's text editor types in the mocks.
erga?.register({ text: true });
const editing = () => !!erga?.editing;
/** The blocks of text: in the editor a mouse's press on one places the caret. */
const TEXT = "h1, h2, h3, h4, h5, h6, p, li, figcaption";
const SIZES = ["phone", "tablet", "laptop"],
  LEAST = 80,
  MOST = 4000;
/** The room of Erga's agent button on a phone: 44 px wide, 16 px from a corner of the window's end. The dock stays over it. */
const FAB = 60;
const sizeOf = (f) => SIZES.find((c) => f.classList.contains(c)) ?? "free";
const rows = () => [...(board()?.querySelectorAll(":scope > section.row") ?? [])];
const framesOf = (row) => [...row.querySelectorAll(":scope > figure.frame")];
/** A frame's mock: its div.screen. */
const screenOf = (f) => f.querySelector(":scope > .screen") ?? f;
/** How many px of a mock its frame cuts off at its end. */
const cut = (screen) => Math.max(0, Math.ceil(screen.scrollHeight - screen.clientHeight));
/** The selected frame's id; a handle or a frame is being dragged; what the tools show now; the frame that ⌘C took. */
let chosen = null,
  dragging = false,
  drawn = "",
  clip = null;
/** The selected frame, if the board has it still. */
const sel = () => {
  const f = chosen ? document.getElementById(chosen) : null;
  return f?.matches(".board > .row > figure.frame") ? f : null;
};
/** A phone, or a window as narrow as one: the bar is a dock at the thumb. */
const phone = () => innerWidth < 560 || matchMedia("(pointer: coarse)").matches;
/** The person types: the caret is in the page's text. Else the keys are the board's. */
const typing = () => document.body.isContentEditable && !!document.getSelection()?.rangeCount;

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
    color: var(--erga-ink); z-index: 1; outline: 0; }
  :host(:not(.on)) > :not(.links, .corner, link, style), :host(.show) > :not(link, style) { display: none; }
  .links { overflow: visible; fill: none; stroke: var(--erga-caret); stroke-width: max(3px, calc(2px * var(--inv)));
    stroke-linecap: round; stroke-linejoin: round; }
  .links .dot { stroke-width: max(12px, calc(7px * var(--inv))); }
  @media print { :host { display: none !important; } }
  .all { position: absolute; left: 0; top: 0; width: 1px; height: 1px; transform-origin: 0 0; }
  .t { position: absolute; pointer-events: auto; scale: var(--inv); }
  .pop { background: var(--erga-pop-bg); border: 1px solid var(--erga-pop-border); }
  .pop, .erga-menu { box-shadow: 0 2px 5px #0000000a, 0 1px 2px #0000000a; border-radius: 10px; }
  :host button:focus-visible { outline: 2px solid var(--erga-caret); outline-offset: -2px; }
  .bar { position: absolute; left: 0; top: 0; padding: 2px; pointer-events: auto; }
  .bar .erga-btn { color: var(--erga-ink); padding: 0 7px; }
  .bar .wide span { padding: 0 2px 0 5px; }
  .erga-btn .chev { display: none; }
  .bar [data-act=more] { min-width: 36px; }
  .bar .erga-sep { margin: 0 1px; height: 16px; }
  @media (pointer: fine) {
    .bar .erga-btn::after { content: ""; position: absolute; inset: -2px; }
    .bar [data-act=more]::after { inset: -2px -4px; }
  }
  .bar[hidden], .toast[hidden] { display: none; }
  .bar > div { display: flex; align-items: center; gap: 2px; }
  .bar .cutline { justify-content: center; gap: 6px; padding: 0 0 3px 8px; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .bar .fit, .cut .fit { color: var(--erga-link); }
  :host(.phone) :is(.bar, .toast) .erga-btn { min-width: 44px; height: 44px; justify-content: center; }
  :host(.phone) .bar .wide span { display: none; }
  button.t { transform-origin: 0 0; height: 36px; padding: 0; border-radius: 10px; }
  button.t svg { width: 20px; height: 20px; stroke-width: 2; }
  button.add { width: 44px; height: 44px; background: var(--erga-hover); border: 1px solid var(--erga-line); border-radius: 12px; }
  button.row { padding: 0 14px; }
  button.rowmore { transform-origin: 0 50%; translate: 0 -50%; width: 36px; }
  button.rowmore svg { width: 22px; height: 22px; }
  button.t.erga-btn:is(:hover, :focus-visible, [aria-expanded=true]) {
    background: color-mix(in srgb, var(--erga-chrome) 23%, transparent); color: var(--erga-ink-strong); }
  :host(.phone) :is(button.t, .cut button, .erga-mi) { min-width: 44px; min-height: 44px; }
  :host(.phone) .cut { height: auto; }
  @media (pointer: coarse) { .erga-handle::after { inset: -16px; } }
  .cut { transform-origin: 50% 100%; translate: -50% calc(-100% - 10px); display: flex; align-items: center; gap: 2px; height: 28px;
    padding: 0 3px 0 11px; border-radius: 14px; white-space: nowrap; font-variant-numeric: tabular-nums; cursor: default; }
  .cut button { font: inherit; height: 22px; border: 0; border-radius: 11px; background: none; padding: 0 8px; cursor: pointer; }
  .cut button:hover { background: var(--erga-hover); }
  .out, .ghost { position: absolute; box-sizing: border-box; pointer-events: none; }
  .out { border: calc(2px * var(--inv)) solid var(--erga-caret); }
  .ghost { border: calc(2px * var(--inv)) dashed var(--erga-caret); border-radius: 12px; }
  .mark { position: absolute; width: calc(4px * var(--inv)); margin-left: calc(-2px * var(--inv)); border-radius: 2px;
    background: var(--erga-caret); pointer-events: none; }
  .tip { transform-origin: 0 0; translate: calc(12px * var(--inv)) calc(12px * var(--inv)); padding: 5px 8px; border-radius: 7px;
    white-space: nowrap; font-variant-numeric: tabular-nums; pointer-events: none; }
  .erga-menu { pointer-events: auto; max-height: calc(100vh - 16px); box-sizing: border-box; overflow: auto; overscroll-behavior: contain; }
  :host(.far) .grips { display: none; }
  .corner { position: absolute; right: calc(var(--right, 0px) + 12px); bottom: calc(var(--end, 0px) + 10px); display: flex; gap: 8px; }
  .corner button { min-width: 32px; height: 32px; padding: 0 12px; border-radius: 16px; font: inherit; color: inherit; white-space: nowrap;
    cursor: pointer; pointer-events: auto; }
  .corner button[hidden] { display: none; }
  .corner button:hover { background: color-mix(in srgb, var(--erga-chrome) 12%, var(--erga-pop-bg)); }
  .corner .present { display: grid; place-items: center; padding: 0; }
  .present svg { width: 18px; height: 18px; }
  :host(.phone) .corner button { min-width: 44px; height: 44px; border-radius: 22px; }
  .toast { position: absolute; left: 50%; bottom: calc(var(--end, 0px) + 10px); translate: -50% 0; display: flex; align-items: center;
    gap: 4px; padding: 3px 3px 3px 12px; border-radius: 12px; white-space: nowrap; pointer-events: auto; }
  :host(.phone) .bar { z-index: 1; }
  .toast .erga-btn { color: var(--erga-link); }
</style><div class="all"></div><svg class="all links" aria-hidden="true"></svg><div class="bar pop" hidden></div><div class="all grips"></div
><div class="erga-menu erga-pop" role="menu" hidden></div><div class="toast pop" role="status" hidden><span></span></div>`;
/**
 * The tools that move with the camera; the frame's bar, which stays in the window; the selected frame's handles, which
 * move with the camera too, over the bar (at the window's end the bar would cover them); the one menu; the note after a
 * Delete; the arrows, which move with the camera.
 */
const layer = root.querySelector(".all"),
  links = root.querySelector(".links"),
  bar = root.querySelector(".bar"),
  grips = root.querySelector(".grips"),
  menu = root.querySelector(".erga-menu"),
  toast = root.querySelector(".toast");
// (The tools take the focus while a frame is an object: the text has none, and the keys are the board's.)
tools.tabIndex = -1;
html.append(tools);
/** Tools take presses, but the board keeps the wheel across the tools. Leave Erga's overlays alone. */
function ignore(e) {
  const t = e.target instanceof Element ? e.target : null;
  if (!t) return true;
  if (e.type == "wheel") {
    if (t == tools) return !e.ctrlKey && !e.metaKey && e.composedPath().includes(menu) && menu.scrollHeight > menu.clientHeight;
    if (t.matches("erga-steps")) return !e.composedPath()[0].closest(".bar");
    return t != html && !document.body.contains(t);
  }
  if (t == tools || tools.contains(t)) return true;
  if (t.closest("a[href], button, input, select, textarea, summary, label, audio, video")) return true;
  // (A drag with the middle button moves the board also over text.)
  return e.button == 0 && e.pointerType != "touch" && words(t);
}
/** In the editor: the element is text that a press types in. */
const words = (t) => editing() && !!t?.closest(TEXT)?.matches(":not([data-erga-noedit])");
const st = createStage([board(), layer, links, grips], { ignore, least: 0.04, most: 4, whole: () => all() });
st.onMove((c) => (tools.style.setProperty("--inv", String(1 / c.s)), shut(), placeBar()));
tools.style.setProperty("--inv", String(1 / st.cam.s));

/** The camera that shows the whole board. */
const all = () => {
  const b = board();
  return b ? st.fit({ x: 0, y: 0, w: b.offsetWidth, h: b.offsetHeight }) : st.home();
};
/** The frame that the address names (#f3), if the board has it: a link to a frame opens the board on it. */
function named() {
  const f = document.getElementById(location.hash.slice(1));
  return f?.matches(".board > .row > figure.frame") ? f : null;
}
/** The first view: the frame that the address names; else the board's title and its first row, whole; or on a small window the first frame. */
function first() {
  if (named()) return box(named());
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
// (A link to a frame, followed in the open page: the camera goes to it. The address then has the view, as after any move.)
addEventListener("hashchange", () => named() && !showing() && st.glide(st.fit(box(named()))));
addEventListener("resize", again);
const inset = window.ergaInset;
window.ergaInset = (to) => (inset(to), again());
// Erga moves the board to keep the caret over its strip of keys; never for a caret in the cut part of a mock, which no
// move brings into sight (the frame would leave the window instead).
/** Whether a block is in the part of its frame's mock that the frame cuts. */
const inCut = (block) => {
  const screen = frameOf(block) && screenOf(frameOf(block));
  return !!screen?.contains(block) && block.getBoundingClientRect().bottom > screen.getBoundingClientRect().bottom + 1;
};
const pan = window.ergaPan;
window.ergaPan = (dx, dy) => {
  // (The caret's block, not its own box: WebKit gives a caret between two blocks no box.)
  const n = document.getSelection()?.focusNode;
  if (!inCut(n instanceof Element ? n : n?.parentElement)) pan(dx, dy);
};

// ---------------------------------------------------------------- the tools

/**
 * One of the board's edits, as the person's (what it refuses, Erga says); answers whether it was made. The camera
 * then shows a frame that it added (selected) or moved, if it is out of view: this edit's own, never one that another
 * person or an agent adds.
 */
let mine = null;
async function edit(name, input) {
  const had = new Set([...document.querySelectorAll("figure.frame[id]")].map((f) => f.id));
  say("");
  const r = await erga?.call(name, input);
  const ok = r?.ok !== false;
  if (ok && /^(add|duplicate)_/.test(name)) (mine = { had, until: performance.now() + 1500 }), soon();
  // (A frame that moved out of view: the camera goes with it.)
  else if (ok && name == "move_frame") requestAnimationFrame(() => sel() && show(sel()));
  return ok;
}
/**
 * The frame that the person's last edit added, once the page has it: it is the selected one, and the camera goes to
 * it, and closer if the camera is so far that the frames' names don't show (under 20%, find.js).
 */
function added() {
  if (!mine) return;
  const f = [...document.querySelectorAll("figure.frame[id]")].find((f) => !mine.had.has(f.id));
  if (f || performance.now() > mine.until) mine = null;
  if (f) select(f), show(f, FAR);
}
/** Moves the camera to show a frame whole, if it is not, or if the zoom is under `least`: then at that zoom, if the frame fits. */
function show(f, least = 0) {
  const b = box(f),
    v = st.view(),
    a = st.toScreen({ x: b.x, y: b.y }),
    z = st.toScreen({ x: b.x + b.w, y: b.y + b.h });
  if (st.cam.s >= least && a.x >= v.x && a.y >= v.y && z.x <= v.x + v.w && z.y <= v.y + v.h) return;
  st.glide(st.fit(b, 48, Math.max(st.cam.s, least)));
}

const el = (tag, cls, attrs = {}) => Object.assign(document.createElement(tag), { className: cls }, attrs);
const at = (node, x, y) => ((node.style.left = `${x}px`), (node.style.top = `${y}px`), node);
const within = (n, least, most) => Math.max(least, Math.min(most, n));
/** A frame's or a row's name, as its figcaption or its h2 has it. */
const nameOf = (part) => part.querySelector(":scope > figcaption, :scope > h2")?.textContent.trim() || "Untitled";
/** Selects a frame (its outline, its handles and its bar show), or none. */
function select(f) {
  if ((f?.id || null) == chosen) return;
  chosen = f?.id || null;
  shut();
  soon();
}
/** The frame is an object now: the tools take the focus, so no caret shows and the keys are the board's. */
function hold() {
  tools.focus({ preventScroll: true });
  document.getSelection()?.removeAllRanges();
}
/**
 * The note after a Delete, with Undo; "": none. It goes with the next edit, or by itself. (Undo is the editor's, which
 * puts a caret where the change was: the frame that is back stays an object, with no caret and on a phone no keyboard.)
 */
let noted = 0;
function say(text) {
  clearTimeout(noted);
  toast.hidden = !text;
  if (!text) return;
  const undo = button({ label: "Undo", act: "undo", on: () => (say(""), editorHistory("historyUndo"), hold()) });
  toast.replaceChildren(el("span", "", { textContent: text }), undo.el);
  noted = setTimeout(() => say(""), 7000);
}

/** Draws the tools again, where the frames are now. */
function paint() {
  // (Not while a handle or a frame is dragged: its element would go.)
  if (dragging) return;
  const on = editing() && !!board();
  tools.classList.toggle("on", on);
  tools.classList.toggle("phone", phone());
  const cur = on ? sel() : null;
  // (Drawn again only when a frame or a row changed: a control under the pointer, or a menu that is open, stays.)
  const key = on
    ? rows()
        .map(
          (r) =>
            `${r.id} ${Object.values(box(r))} ${r.querySelector(":scope > h2")?.offsetWidth}:${framesOf(r).map((f) => `${f.id} ${Object.values(box(screenOf(f)))} ${cut(screenOf(f))}`)}`
        )
        .join("|") +
      board().offsetHeight +
      (cur?.id ?? "") +
      phone()
    : "";
  if (key == drawn) return void placeBar();
  drawn = key;
  shut();
  const out = [],
    top = [];
  if (!on) (bar.hidden = true), say("");
  for (const row of on ? rows() : []) {
    const fs = framesOf(row),
      title = row.querySelector(":scope > h2");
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
      if (f != cur) continue;
      // The selected frame: its outline, and the handles at its right, its end and their corner.
      const o = at(el("div", "out"), b.x, b.y),
        r = parseFloat(getComputedStyle(screen).borderRadius) || 0;
      Object.assign(o.style, { width: `${b.w}px`, height: `${b.h}px`, borderRadius: `${r}px` });
      out.push(o);
      for (const h of handlePoints(b, ["e", "s", "se"])) top.push(grip(f, b, h));
    }
    if (title) {
      const tb = box(title);
      const more = button({ cls: "t rowmore", icon: icons.more, name: "Move, copy or delete this row", menu: true }).el;
      // (The title keeps a size on the screen while the camera is far, from its start and its end: find.js.)
      more.style.left = `calc(${tb.x + 16}px + ${tb.w}px * var(--titles, 1))`;
      more.style.top = `calc(${tb.y + tb.h}px - ${tb.h / 2}px * var(--titles, 1))`;
      more.dataset.rowmenu = row.id;
      more.onclick = () => rowMenu(row, more);
      out.push(more);
    }
    // (After the row's last frame; in a row with no frame, where its first one goes.)
    const lb = fs.length ? box(screenOf(fs.at(-1))) : null,
      rb = box(row);
    const add = at(
      button({ cls: "t add", icon: icons.plus, name: "Add a frame to this row" }).el,
      lb ? lb.x + lb.w + 32 : rb.x,
      lb ? lb.y : rb.y + parseFloat(getComputedStyle(row).paddingTop)
    );
    add.dataset.row = row.id;
    add.onclick = () => void edit("add_frame", { row: row.id });
    out.push(add);
  }
  if (on) {
    const add = at(
      button({ cls: "t row", icon: icons.plus, label: "Row", name: "Add a row", act: "row" }).el,
      0,
      board().offsetHeight + 96
    );
    add.onclick = () => void edit("add_row", {});
    out.push(add);
  }
  layer.replaceChildren(...out);
  grips.replaceChildren(...top);
  if (on) drawBar();
}
/**
 * The arrows: for each element of a mock that names a frame (data-to="f3"), a line from it to that frame's mock, at
 * the side that faces it. From the layout as it is: nothing stores an arrow's place. A name of no frame draws nothing.
 */
let linked = "";
function drawLinks() {
  let d = "";
  for (const from of board()?.querySelectorAll(".row > .frame > .screen [data-to]") ?? []) {
    const f = frameOf(from),
      to = document.getElementById(from.dataset.to);
    if (!(from instanceof HTMLElement) || !to?.matches(".board > .row > figure.frame") || to == f) continue;
    const a = box(from),
      own = box(screenOf(f)),
      b = box(screenOf(to)),
      fwd = b.x >= own.x,
      x1 = fwd ? a.x + a.w : a.x,
      // (An element in the cut part of its mock: the arrow leaves the mock at its end.)
      y1 = within(a.y + a.h / 2, own.y, own.y + own.h),
      x2 = fwd ? b.x - 8 : b.x + b.w + 8,
      y2 = b.y + Math.min(b.h * 0.3, 240),
      k = Math.max(60, Math.abs(x2 - x1) / 2) * (fwd ? 1 : -1),
      n = (v) => Math.round(v * 10) / 10;
    d += `<path class="dot" d="M${n(x1)} ${n(y1)}h0"/><path data-from="${f.id}" data-to="${to.id}" d="M${n(x1)} ${n(y1)}C${n(x1 + k)} ${n(y1)} ${n(x2 - k)} ${n(y2)} ${n(x2)} ${n(y2)}" marker-end="url(#head)"/>`;
  }
  if (d == linked) return;
  linked = d;
  links.innerHTML = d
    ? `<defs><marker id="head" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path d="M2.5 1.5 8.5 5 2.5 8.5" stroke-width="2"/></marker></defs>${d}`
    : "";
}
/**
 * For agents (eval_in_page: board.frames()): each frame as the page lays it out, with the px of its mock that it cuts
 * (the page's HTML has no such number), its note, and the frames that its arrows lead to.
 */
window.board = {
  frames: () => (
    drawLinks(),
    rows().flatMap((row) =>
      framesOf(row).map((f) => {
        const screen = screenOf(f),
          note = [...f.querySelectorAll(":scope > .note > *")]
            .map((p) => p.textContent.trim())
            .filter(Boolean)
            .join("\n");
        return {
          id: f.id,
          row: row.id,
          name: nameOf(f),
          width: screen.offsetWidth,
          height: screen.offsetHeight,
          hidden: cut(screen),
          ...(note ? { note } : {}),
          arrows: [...screen.querySelectorAll("[data-to]")].map((n) => ({
            to: n.dataset.to,
            from: n.textContent.trim().slice(0, 80),
            drawn: !!links.querySelector(`[data-from="${CSS.escape(f.id)}"][data-to="${CSS.escape(n.dataset.to)}"]`),
          })),
        };
      })
    )
  ),
};
/** For a mock that is longer than its frame: how much is cut, and the button that makes the frame as high as the mock. */
function cutOf(f) {
  const screen = screenOf(f),
    over = cut(screen);
  if (!over) return [];
  const fit = el("button", "fit", { textContent: "Fit height", title: "Make this frame as high as its mock" });
  fit.onclick = () => void edit("set_frame", { frame: f.id, height: Math.min(MOST, screen.offsetHeight + over) });
  return [el("span", "", { textContent: `${over} px hidden` }), fit];
}
/** The selected frame's bar: what its frame cuts of its mock; Duplicate, for a finger left and right, More. */
function drawBar() {
  const f = sel();
  bar.hidden = !f;
  bar.dataset.frame = f?.id ?? "";
  if (!f) return void placeBar();
  const b = (o) => button({ ...o, on: () => act(o.act) }).el;
  const line = el("div", "cutline"),
    keys = el("div", ""),
    notice = cutOf(f);
  if (notice.length) (notice[1].className = "erga-btn fit"), line.append(...notice);
  keys.innerHTML = sep;
  keys.prepend(
    b({ icon: icons.dup, label: "Duplicate", name: "Duplicate  ⌘D", act: "dup", cls: "wide" }),
    // (A finger has no drag of a frame and no arrow keys.)
    ...(phone() ? [b({ icon: icons.back, name: "Move left", act: "left" }), b({ icon: icons.next, name: "Move right", act: "right" })] : [])
  );
  keys.append(b({ icon: icons.more, name: "More", act: "more", menu: true }));
  bar.replaceChildren(...(notice.length ? [line] : []), keys);
  placeBar();
}
/**
 * The bar under its frame's mock, in the middle; at the window's end if the mock's end is out of view, and in the
 * window always. Out of sight with its frame. On a phone: a dock at the window's end, over Erga's strip of keys and
 * its agent's button. The note after a Delete stays over all of them.
 */
function placeBar() {
  // (On a phone Erga's strip of keys, with the keyboard under it, covers the window's end: the tools stay over it.)
  const strip = parseFloat(document.querySelector("erga-controls")?.style.getPropertyValue("--dock-h")) || 0,
    v = st.view(),
    dock = phone(),
    // (No button with the agent's panel open beside the page.)
    floor = v.y + v.h - Math.max(strip, dock && v.w == innerWidth ? FAB : 0),
    cur = tools.classList.contains("on") ? sel() : null;
  let top = floor;
  if (cur) {
    // (Under the frame's end: its note, if it has one, is under its mock.)
    const b = box(screenOf(cur)),
      fb = box(cur),
      a = st.toScreen({ x: b.x, y: b.y }),
      z = st.toScreen({ x: b.x + b.w, y: fb.y + fb.h });
    bar.hidden = !dock && (z.x < v.x || a.x > v.x + v.w || z.y < v.y || a.y > v.y + v.h);
    if (!bar.hidden) {
      const end = floor - bar.offsetHeight - 8,
        x = dock ? v.x + (v.w - bar.offsetWidth) / 2 : within((a.x + z.x - bar.offsetWidth) / 2, v.x + 8, v.x + v.w - bar.offsetWidth - 8),
        y = dock ? end : within(z.y + 10, v.y + 8, end);
      bar.style.translate = `${Math.round(x)}px ${Math.round(y)}px`;
      // (A bar at the window's end: the note goes over it.)
      if (y + bar.offsetHeight > floor - 64) top = y;
    }
  }
  tools.style.setProperty("--end", `${Math.round(innerHeight - top)}px`);
  // (The corner's buttons stay clear of what covers the window's side.)
  tools.style.setProperty("--right", `${Math.round(innerWidth - v.x - v.w)}px`);
}

/**
 * On a phone the dock is over the window's end, and over Erga's strip of keys: a caret under it moves the board up,
 * as Erga moves it for a caret under its strip: when the caret moves (`caretMoved`), not when a hand moves the board.
 * Never for a caret in the cut part of a mock (ergaPan, above).
 */
let caretMoved = false;
function clearDock() {
  if (!caretMoved) return;
  caretMoved = false;
  if (!phone() || bar.hidden || !typing()) return;
  const s = document.getSelection(),
    n = s.focusNode,
    block = n instanceof Element ? n : n?.parentElement;
  if (!frameOf(block) || inCut(block)) return;
  // (The caret's own box; WebKit gives a caret between two blocks none: then its block's.)
  const own = s.getRangeAt(0).getBoundingClientRect(),
    over = (own.height ? own : block.getBoundingClientRect()).bottom + 12 - bar.getBoundingClientRect().top;
  if (over > 0) st.panBy(0, -over);
}

/** The one menu, open at a button; its items say what they do by data-act (and data-row). */
function open(anchor, items) {
  openMenu(menu, anchor, items, { left: 0, top: 0, width: innerWidth, height: innerHeight }, anchor.matches(":focus-visible"));
  menu.anchor = anchor;
}
function shut() {
  if (menu.hidden) return;
  menu.hidden = true;
  menu.anchor?.setAttribute("aria-expanded", "false");
}
/** A row's menu: up, down, a copy, and its Delete, by name. */
function rowMenu(row, anchor) {
  if (!menu.hidden && menu.anchor == anchor) return shut();
  const rs = rows(),
    i = rs.indexOf(row),
    data = { row: row.id };
  open(anchor, [
    ...(i > 0 ? [{ act: "row-up", label: "Move up", data }] : []),
    ...(i < rs.length - 1 ? [{ act: "row-down", label: "Move down", data }] : []),
    { act: "row-dup", label: "Duplicate", data },
    ...(rs.length > 1 ? [{ act: "row-del", label: `Delete “${nameOf(row)}”`, danger: true, data }] : []),
  ]);
}
menu.addEventListener("click", (e) => {
  const item = e.target.closest?.("[data-act]");
  if (item) act(item.dataset.act, item.dataset);
});

/** What a button of the bar, an item of the menu or a key does to the selected frame, or to a row. */
function act(a, data = {}) {
  const f = sel(),
    anchor = bar.querySelector(`[data-act="${a}"]`);
  if (a == "more") {
    if (!menu.hidden && menu.anchor == anchor) return shut();
    return f && open(anchor, [{ act: "del", label: `Delete “${nameOf(f)}”`, danger: true }]);
  }
  shut();
  if (a.startsWith("row-")) {
    const rs = rows(),
      i = rs.findIndex((r) => r.id == data.row),
      row = rs[i];
    if (!row) return;
    // (No caret comes into a row that moved or went.)
    hold();
    if (a == "row-dup") return void edit("duplicate_row", { row: row.id });
    if (a == "row-del") return void edit("delete_row", { row: row.id }).then((ok) => ok && say(`Deleted “${nameOf(row)}”`));
    const after = a == "row-up" ? rs[i - 2] : rs[i + 1];
    return void edit("move_row", { row: row.id, ...(after ? { after: after.id } : {}) });
  }
  if (!f) return;
  // (A frame that is copied, moves or goes is an object: no caret is in it, to be left behind or to go to another frame.)
  hold();
  if (a == "dup") return void edit("duplicate_frame", { frame: f.id });
  if (a == "del") {
    const name = nameOf(f);
    select(null);
    return void edit("delete_frame", { frame: f.id }).then((ok) => ok && say(`Deleted “${name}”`));
  }
  const row = f.parentElement,
    fs = framesOf(row),
    rs = rows(),
    i = fs.indexOf(f),
    d = a == "left" ? -1 : 1,
    // (At its row's end, it goes on to the row before or after.)
    to = rs[rs.indexOf(row) + d];
  if (i + d >= 0 && i + d < fs.length) {
    const after = d < 0 ? fs[i - 2] : fs[i + 1];
    void edit("move_frame", { frame: f.id, ...(after ? { after: after.id } : {}) });
  } else if (to) {
    const last = d < 0 ? framesOf(to).at(-1) : null;
    void edit("move_frame", { frame: f.id, row: to.id, ...(last ? { after: last.id } : {}) });
  }
}

/**
 * A handle of the selected frame: a drag sizes it (a dashed outline and its width and height meanwhile), in steps of
 * 10 px, and its end is one edit. Shift at a corner keeps the frame's shape; Escape leaves it as it is.
 */
function grip(f, b, h) {
  const g = at(el("div", "t erga-handle", { title: "Drag to resize" }), h.x, h.y);
  g.dataset.handle = h.handle;
  g.dataset.frame = f.id;
  g.onpointerdown = (e) => {
    e.preventDefault();
    g.setPointerCapture(e.pointerId);
    dragging = true;
    const ghost = at(el("div", "ghost"), b.x, b.y),
      tip = el("div", "t tip pop"),
      from = st.toWorld({ x: e.clientX, y: e.clientY }),
      step = (n) => within(Math.round(n / 10) * 10, LEAST, MOST);
    const size = (ev) => {
      const p = st.toWorld({ x: ev.clientX, y: ev.clientY }),
        r = resize([], b, h.handle, p.x - from.x, p.y - from.y, { min: LEAST, ratio: ev.shiftKey ? b.w / b.h : 0 }).rect;
      return { w: h.handle == "s" ? b.w : step(r.w), h: h.handle == "e" ? b.h : step(r.h) };
    };
    const draw = (s) => {
      Object.assign(ghost.style, { width: `${s.w}px`, height: `${s.h}px` });
      at(tip, b.x + s.w, b.y + s.h).textContent = `${s.w} × ${s.h}`;
    };
    const end = (s) => {
      g.onpointermove = g.onpointerup = g.onpointercancel = null;
      removeEventListener("keydown", leave, true);
      dragging = false;
      ghost.remove();
      tip.remove();
      soon();
      if (!s || (s.w == b.w && s.h == b.h)) return;
      // (The end alone makes a long phone; a width of its own makes a free frame.)
      void edit(
        "set_frame",
        h.handle == "s" && sizeOf(f) != "free" ? { frame: f.id, height: s.h } : { frame: f.id, size: "free", width: s.w, height: s.h }
      );
    };
    const leave = (k) => k.key == "Escape" && (k.preventDefault(), k.stopImmediatePropagation(), end(null));
    draw(b);
    layer.append(ghost, tip);
    addEventListener("keydown", leave, true);
    g.onpointermove = (ev) => draw(size(ev));
    g.onpointerup = (ev) => end(size(ev));
    g.onpointercancel = () => end(null);
  };
  return g;
}

/** Where a frame that a hand moves would go, for a point of the board: the row, the frame it comes after, and the mark's place. */
function slotAt(p, f) {
  const far = (r) => ((b) => Math.max(b.y - p.y, p.y - b.y - b.h, 0))(box(r)),
    row = rows().sort((a, b) => far(a) - far(b))[0];
  if (!row) return null;
  const fs = framesOf(row).filter((x) => x != f),
    n = fs.filter((x) => ((b) => b.x + b.w / 2 < p.x)(box(screenOf(x)))).length,
    a = fs[n - 1] && box(screenOf(fs[n - 1])),
    z = fs[n] && box(screenOf(fs[n])),
    rb = box(row);
  return {
    row,
    after: fs[n - 1] ?? null,
    x: a && z ? (a.x + a.w + z.x) / 2 : a ? a.x + a.w + 48 : z ? z.x - 48 : rb.x,
    y: (a ?? z)?.y ?? rb.y + parseFloat(getComputedStyle(row).paddingTop),
    h: Math.max(a?.h ?? 0, z?.h ?? 0) || 300,
  };
}
// A drag of the selected frame's ground with a mouse moves it: a dashed outline goes with the pointer, a mark shows
// where the frame would go, and the release is one edit. Escape leaves it. (Any other drag moves the camera; a finger's
// too, and the bar's arrows move the frame.)
st.press = (e) => {
  const f = sel();
  if (!editing() || e.pointerType != "mouse" || e.button != 0 || !f || frameOf(e.target) != f) return null;
  const b = box(screenOf(f)),
    from = st.toWorld({ x: e.clientX, y: e.clientY }),
    prev = framesOf(f.parentElement)[framesOf(f.parentElement).indexOf(f) - 1] ?? null;
  let ghost = null,
    mark = null,
    slot = null,
    over = false;
  const done = () => {
    removeEventListener("keydown", leave, true);
    dragging = false;
    over = true;
    ghost?.remove();
    mark?.remove();
    ghost = slot = null;
    soon();
  };
  const leave = (k) => k.key == "Escape" && (k.preventDefault(), k.stopImmediatePropagation(), done());
  return {
    move(ev) {
      if (over || (!ghost && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 6)) return;
      const p = st.toWorld({ x: ev.clientX, y: ev.clientY });
      if (!ghost) {
        dragging = true;
        ghost = el("div", "ghost");
        mark = el("div", "mark");
        Object.assign(ghost.style, { width: `${b.w}px`, height: `${b.h}px` });
        layer.append(ghost, mark);
        addEventListener("keydown", leave, true);
      }
      at(ghost, b.x + p.x - from.x, b.y + p.y - from.y);
      slot = slotAt(p, f);
      if (slot) at(mark, slot.x, slot.y).style.height = `${slot.h}px`;
    },
    up() {
      const to = slot;
      done();
      if (!to || (to.row == f.parentElement && to.after == prev)) return;
      hold();
      void edit("move_frame", { frame: f.id, row: to.row.id, ...(to.after ? { after: to.after.id } : {}) });
    },
    cancel: done,
  };
};

/** A node's frame on the board. */
const frameOf = (n) => (n instanceof Element ? n : n?.parentElement)?.closest?.(".board figure.frame") ?? null;
// A click in a frame selects it; on its ground, not its words, it makes the frame an object. A click on the board's
// ground lets it go. (Never the press: the bar would come under the finger that is down and take its tap. The click
// of a drag that moved the camera selects nothing. The stage holds the pointer, so the click names no element: the
// one at its point is the one.)
let down = null;
addEventListener("pointerdown", (e) => (down = { x: e.clientX, y: e.clientY }), true);
/** The click ends a drag: the pointer moved since its press. */
const dragged = (e) => !!down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4;
addEventListener(
  "click",
  (e) => {
    if (!editing() || e.target == tools || dragged(e) || followsLink(e)) return;
    const t = document.elementFromPoint(e.clientX, e.clientY),
      f = frameOf(t);
    shut();
    select(f);
    if (f && !words(t)) hold();
  },
  true
);
// An image dropped on a frame is that frame's mock, whole (set_frame's file): Erga asks here where a drop goes, keeps
// the file with the document, and makes the edit. Any other drop: Erga's own rule.
window.ergaDrop = ({ x, y, files }) => {
  const f = files.length == 1 && files[0].kind == "image" ? frameOf(document.elementFromPoint(x, y)) : null;
  if (!f) return null;
  const r = screenOf(f).getBoundingClientRect();
  return {
    box: { x: r.x, y: r.y, width: r.width, height: r.height },
    into: screenOf(f),
    label: "in place of this mock",
    edit: "set_frame",
    input: { frame: f.id },
  };
};

// Finding the way (find.js): the way back to the board, a double click on a frame, the names' sizes. (After the click that selects: the fit
// moves the frames from under the pointer.)
const corner = root.appendChild(el("div", "corner"));
find({ st, corner, tools, board, box, frameOf, all, words, dragged });
// Presenting (show.js): the frames one at a time. The board's keys and tools rest meanwhile.
const showing = presenting({
  st,
  corner,
  tools,
  frames: () => rows().flatMap(framesOf),
  picked: () => sel() ?? frameOf(document.getSelection()?.anchorNode?.parentElement),
  box,
  nameOf,
});

// A press on a button of the tools leaves the caret where it is. (Before Erga's text editor, which puts the caret in
// the text nearest a press beside it: after Fit height the keys went into another block.)
// The middle button moves the board: it scrolls and pastes nothing.
addEventListener(
  "mousedown",
  (e) => (e.button == 1 || (e.target == tools && e.composedPath()[0].closest?.("button"))) && e.preventDefault(),
  true
);

/** The part that holds a node's text, as Erga's text editor has it: a figure, its caption, a marked title. */
const partOf = (n) => (n instanceof Element ? n : n?.parentElement)?.closest?.("figure, figcaption, [data-erga-apart]") ?? null;
document.addEventListener("selectionchange", () => {
  if (!editing()) return;
  const s = document.getSelection(),
    f = frameOf(s?.focusNode);
  // (The frame with the caret is the selected one, and on a phone the caret stays clear of its dock.)
  if (f && typing()) select(f), (caretMoved = true), soon();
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
// The keys. (Before Erga's text editor, which hears them on the document.)
addEventListener(
  "keydown",
  (e) => {
    const take = (does) => (e.preventDefault(), e.stopImmediatePropagation(), does?.());
    // Shift+1 shows the whole board, for a reader too. (Not from a field: there it types.)
    const field = e.composedPath()[0].closest?.("input, textarea, select"),
      whole = !field && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && e.code == "Digit1" && !e.isComposing;
    if (showing()) return;
    if (!editing()) return whole ? take(() => st.glide(all())) : undefined;
    // (Not while a handle or a frame is dragged: Escape is the drag's.)
    if (dragging || e.isComposing) return;
    // An open menu: Escape shuts it; its arrows.
    if (!menu.hidden && e.key == "Escape")
      return take(() => {
        const focused = menu.contains(root.activeElement);
        shut();
        if (focused) menu.anchor.focus({ preventScroll: true });
      });
    if (field) return;
    if (!menu.hidden && menuKey(menu, e)) return take();
    const f = sel(),
      mod = e.metaKey || e.ctrlKey,
      key = e.key.toLowerCase();
    if (f && mod && !e.shiftKey && !e.altKey && key == "d") return take(() => act("dup"));
    if (typing()) {
      // Enter in a frame's name, a row's title or the board's title ends it, and the caret goes on to the text after
      // it: a name is one line, and a frame has one.
      const n = document.getSelection()?.focusNode,
        name = (n instanceof Element ? n : n?.parentElement)?.closest?.(
          ".board > h1, .board > .row > h2, .board > .row > .frame > figcaption"
        );
      if (e.key != "Enter" || !name) return;
      take();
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
      return;
    }
    // (Shift+1 while no text is typed.) Shift+2 shows the selected frame.
    if (whole) return take(() => st.glide(all()));
    if (e.shiftKey && !mod && !e.altKey && e.code == "Digit2" && f) return take(() => st.glide(st.fit(box(f))));
    // The frame is an object: the arrows move it, Backspace deletes it, ⌘C and ⌘V copy it after the selected one,
    // Escape lets it go.
    if (!f || e.altKey) return;
    if (mod && key == "c") clip = f.id;
    else if (mod && key == "v" && clip) take(() => (hold(), void edit("duplicate_frame", { frame: clip, after: f.id })));
    else if (mod) return;
    else if (e.key == "ArrowLeft" || e.key == "ArrowRight") take(() => act(e.key == "ArrowLeft" ? "left" : "right"));
    else if (e.key == "Backspace" || e.key == "Delete") take(() => act("del"));
    else if (e.key == "Escape") take(() => select(null));
  },
  true
);

// The tools follow the layout: a change of the page (an edit, a word typed that makes a mock longer), Erga's strip of
// keys that comes and goes, the window, the fonts.
let due = 0;
const soon = () => {
  if (!due) due = requestAnimationFrame(() => ((due = 0), paint(), drawLinks(), added(), clearDock()));
};
let seen = board();
new MutationObserver(() => {
  // (A new board element: the camera moves it.)
  if (board() != seen) (seen = board()), st.setLayers([seen, layer, links, grips]);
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
drawLinks();
