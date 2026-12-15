// canvas/editor-ui.js: what the canvas's editor draws (editor.js): the tools, a selection's outline and handles, the dots, the guides.
// The tools, the small bar on a selection, and over the things the selection's outline, its handles, the blue dots
// and the guide lines are in the canvas's shadow root, in Erga's look (../erga.css and ../controls.js; editor.css
// places them). Two things the page itself must draw: the grid of dots under the canvas, and a few rules for the page
// while the editor is on (the tools' cursors, the caret in a label, a selected arrow's colour).

import { button, icons, sep } from "../controls.js";
import { bounds, center, handlePoints, overlap } from "../place.js";

const icon = (inner) => `<svg viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`;
/** The tools' icons: the canvas's own, and Erga's (controls.js). */
const I = {
  select: icon('<path d="M6 4.5l12.5 5.6-5.3 1.9-2 5.4z"/>'),
  box: icon('<rect x="4.5" y="6.5" width="15" height="11" rx="2.5"/>'),
  text: icons.text,
  arrow: icon('<path d="M5.5 18.5l13-13M10 5.5h8.5V14"/>'),
  image: icons.image,
  undo: icons.undo,
  redo: icons.redo,
  edit: icons.text,
  dup: icons.dup,
  del: icons.trash,
};
/** A button of Erga's (controls.js) as HTML, with what it does in its data. */
function control(o, data, keys) {
  const b = button(o).el;
  Object.assign(b.dataset, data);
  if (keys) b.setAttribute("aria-keyshortcuts", keys);
  return b.outerHTML;
}
const WRITES = ["box", "text", "arrow"];
const POINT = /^\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*$/;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const LOOK = `
html.canvas-edit { cursor: default; }
html.canvas-t-box, html.canvas-t-arrow { cursor: crosshair; }
html.canvas-t-text { cursor: text; }
html.canvas-space { cursor: grab; }
.canvas [contenteditable]:not([contenteditable="false"]) { outline: none; cursor: text; user-select: text; -webkit-user-select: text; min-width: 4px; min-height: 1.3em; }
p.arrow[contenteditable]:not([contenteditable="false"]) { display: block; }
/* An arrow without a label has a small place in the middle of its line, which the keys can reach. */
html.canvas-edit p.arrow:empty { display: block; width: 16px; height: 16px; padding: 0; background: none; }
html.canvas-on-line { cursor: pointer; }
.canvas-arrows g.on, .canvas-arrows g.draft { color: var(--erga-caret, #3b7cf0); }
.canvas-arrows g.draft .line { stroke-dasharray: 5 4; }
.canvas > :focus { outline: none; }
.canvas > :focus-visible { outline: 2px solid var(--erga-caret, #3b7cf0); outline-offset: 3px; }
.canvas-grid { position: absolute; inset: 0; background-image: radial-gradient(circle, rgba(128, 128, 128, 0.3) 1px, transparent 1.4px);
  background-image: radial-gradient(circle, color-mix(in srgb, var(--ink, #18202c) 15%, transparent) 1px, transparent 1.4px); }
html.stage-pan { cursor: grabbing; }`;

/** Makes the editor's controls on the canvas `C`. Answers them, `paint` (draws a state), `say` and `remove`. */
export function createUi(C) {
  const { stage, shadow } = C;
  const key = (k) => (isMac ? `⌘${k}` : `Ctrl+${k}`);
  const tool1 = (name, label, k) => control({ icon: I[name], name: `${label}  ${k}`, pressed: false }, { tool: name }, k);
  const do1 = (name, label, k) => control({ icon: I[name], name: k ? `${label}  ${k}` : label }, { do: name });
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = new URL("editor.css", import.meta.url).href;
  const ui = document.createElement("div");
  ui.className = "ed";
  ui.hidden = true;
  ui.innerHTML = `<div class="ov"></div><p class="hint" hidden></p><div class="selbar erga-glass" role="toolbar" aria-label="Selection" hidden></div><div class="back erga-glass" hidden>${control({ label: "Back to the drawing" }, { do: "back" })}</div><div class="tools erga-glass" role="toolbar" aria-label="Canvas tools">${tool1("select", "Select", "V")}${tool1("box", "Box", "R")}${tool1("text", "Text", "T")}${tool1("arrow", "Arrow", "A")}${do1("image", "Image")}${sep}${do1("undo", "Undo", key("Z"))}${do1("redo", "Redo", key("⇧Z"))}</div><input type="file" accept="image/*" multiple hidden><div class="toast erga-pop" role="status" aria-live="polite" hidden></div><i class="safe"></i>`;
  // (The controls show when their look has come: Erga's, and their own places.)
  const placed = new Promise((done) => {
    link.addEventListener("load", done);
    link.addEventListener("error", done);
  });
  Promise.all([C.look(), placed]).then(() => (ui.hidden = false));
  shadow.append(link, ui);
  const $ = (s) => ui.querySelector(s);
  const ov = $(".ov"),
    tools = $(".tools"),
    selbar = $(".selbar"),
    back = $(".back"),
    hintEl = $(".hint"),
    toastEl = $(".toast"),
    safe = $(".safe");
  const look = document.createElement("style");
  look.dataset.canvas = "";
  look.textContent = LOOK;
  document.head.append(look);
  const grid = document.createElement("div");
  grid.className = "canvas-grid";
  C.under.prepend(grid);
  /** The dots of the page's grid, which move with the camera. */
  function gridAt(cam) {
    let g = 24 * cam.s;
    while (g < 16) g *= 2;
    while (g > 48) g /= 2;
    grid.style.backgroundSize = `${g}px ${g}px`;
    grid.style.backgroundPosition = `${cam.x - g / 2}px ${cam.y - g / 2}px`;
  }
  const unhear = stage.onMove(gridAt);
  gridAt(stage.cam);
  const narrow = () => innerWidth < 520;
  let toastTimer = 0,
    drawn = { ov: "", bar: "" };

  /**
   * Draws a state of the editor: the selected elements (`els`), the tool, the thing under the pointer (`hover`), a
   * touch screen (`coarse`), what a gesture shows (`fx`: guides, marq, target, dots, drop), and whether a label is
   * typed in, a drag goes on (and has moved), and undo and redo have a step.
   */
  function paint({ els, tool, hover, coarse, fx, typing, dragging, moved, undo, redo }) {
    const s = stage.cam.s,
      v = stage.view(),
      things = els.filter((el) => C.kind(el) != "arrow");
    let o = "";
    const box = (r, cls) => {
      const a = stage.toScreen(r);
      return `<div class="${cls}" style="left:${a.x}px;top:${a.y}px;width:${r.w * s}px;height:${r.h * s}px"></div>`;
    };
    for (const el of things) o += box(C.rect(el), "erga-outline sel");
    if (fx.target?.isConnected) o += box(C.rect(fx.target), "target");
    const busy = typing || moved || tool != "select";
    const one = els.length == 1 && things.length == 1 ? things[0] : null;
    /** A thing that the zoom made small has no corners and no dots: they would cover it, and the things beside it. */
    const tiny = (el) => s < 1 && Math.min(el.offsetWidth, el.offsetHeight) * s < (coarse ? 36 : 24);
    if (one && !busy && !tiny(one) && ["box", "image"].includes(C.kind(one))) {
      // (Each handle has its middle on the thing's outline: place.js.)
      for (const h of handlePoints(C.rect(one))) {
        const p = stage.toScreen(h);
        o += `<div class="erga-handle" data-handle="${h.handle}" style="left:${p.x}px;top:${p.y}px"></div>`;
      }
    }
    const dotsOn = fx.dots ?? (busy ? null : (hover ?? one));
    if (dotsOn?.isConnected && dotsOn.offsetWidth && !tiny(dotsOn)) {
      const r = C.rect(dotsOn),
        c = center(r),
        gap = coarse ? 20 : 16,
        ref = (dotsOn.id || `@${C.kids().indexOf(dotsOn) + 1}`).replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
      for (const [side, x, y, gx, gy] of [
        ["t", c.x, r.y, 0, -gap],
        ["r", r.x + r.w, c.y, gap, 0],
        ["b", c.x, r.y + r.h, 0, gap],
        ["l", r.x, c.y, -gap, 0],
      ]) {
        const p = stage.toScreen({ x, y });
        o += `<div class="dot" data-ref="${ref}" data-side="${side}" style="left:${p.x + gx}px;top:${p.y + gy}px"></div>`;
      }
    }
    for (const g of fx.guides ?? []) {
      if (g.x != null) {
        const a = stage.toScreen({ x: g.x, y: g.y1 }),
          b = stage.toScreen({ x: g.x, y: g.y2 });
        o += `<div class="erga-guide" style="left:${a.x - 0.5}px;top:${a.y - 8}px;width:1px;height:${b.y - a.y + 16}px"></div>`;
      } else {
        const a = stage.toScreen({ x: g.x1, y: g.y }),
          b = stage.toScreen({ x: g.x2, y: g.y });
        o += `<div class="erga-guide" style="left:${a.x - 8}px;top:${a.y - 0.5}px;height:1px;width:${b.x - a.x + 16}px"></div>`;
      }
    }
    if (fx.marq) o += box(fx.marq, "marq");
    if (fx.drop) o += `<div class="drop"></div>`;
    if (o != drawn.ov) ov.innerHTML = drawn.ov = o;

    ui.classList.toggle("coarse", coarse);
    ui.classList.toggle("narrow", narrow());
    ui.classList.toggle("erga", C.hosted);
    for (const b of tools.querySelectorAll("[data-tool]")) b.setAttribute("aria-pressed", String(b.dataset.tool == tool));
    tools.querySelector('[data-do="undo"]').disabled = !undo;
    tools.querySelector('[data-do="redo"]').disabled = !redo;
    hintEl.hidden = !!C.kids().length || dragging;
    const hint =
      coarse || narrow()
        ? "Tap a tool to start. Pinch to zoom."
        : "Double-click to write. Press <kbd>R</kbd> to draw a box. Drop or paste an image.";
    if (hintEl.dataset.h != hint) hintEl.innerHTML = hintEl.dataset.h = hint;
    // Far from the drawing (no thing of it is in view): a button brings it back.
    const seen = (el) => {
      const r = C.rect(el),
        a = stage.toScreen(r);
      return overlap({ x: a.x, y: a.y, w: r.w * s, h: r.h * s }, v);
    };
    back.hidden = dragging || !C.all() || C.things().some(seen);
    // The small bar over a selection, where there are no keys: a phone, a touch screen. Not for a selection that is
    // out of view.
    const pts = things.length || !els.length ? null : C.pointsOf(els[0]),
      m = pts && C.middle(pts);
    const r = bounds(things.map(C.rect)) ?? (m ? { x: m.x, y: m.y, w: 0, h: 0 } : null);
    const p = r && stage.toScreen(r);
    selbar.hidden = !(coarse && r && !typing && !moved && overlap({ x: p.x - 1, y: p.y - 1, w: r.w * s + 2, h: r.h * s + 2 }, v));
    if (selbar.hidden) return;
    const writes = els.length == 1 && WRITES.includes(C.kind(els[0]));
    const copies = things.length || els.some((el) => POINT.test(el.dataset.from) && POINT.test(el.dataset.to));
    const inner = `${writes ? do1("edit", "Edit text") : ""}${copies ? do1("dup", "Duplicate") : ""}${do1("del", "Delete")}`;
    if (inner != drawn.bar) selbar.innerHTML = drawn.bar = inner;
    // Above the selection, or below it: where it covers no other thing, and none of the canvas's own controls.
    const W = selbar.offsetWidth || 132,
      H = 46,
      x = clamp(p.x + (r.w * s) / 2, v.x + W / 2 + 8, v.x + v.w - W / 2 - 8),
      top = v.y + 8 + safe.offsetHeight,
      floor = tools.getBoundingClientRect().top - 8;
    const around = (e) => {
      const q = e.getBoundingClientRect();
      return { x: q.x - 6, y: q.y - 6, w: q.width + 12, h: q.height + 12 };
    };
    const others = [
      ...C.things()
        .filter((t) => !things.includes(t))
        .map((t) => ({ ...stage.toScreen(C.rect(t)), w: t.offsetWidth * s, h: t.offsetHeight * s })),
      ...[...shadow.querySelectorAll(".own"), ...(back.hidden ? [] : [back])].map(around),
    ];
    const fits = (y) => y >= top && y + H <= floor;
    const clear = (y) => fits(y) && !others.some((q) => overlap(q, { x: x - W / 2, y, w: W, h: H }));
    const spots = [p.y - H - 36, p.y + r.h * s + 36, p.y - H - 96, p.y + r.h * s + 96, p.y + r.h * s + 156, p.y - H - 156];
    selbar.style.left = `${x}px`;
    selbar.style.top = `${spots.find(clear) ?? spots.find(fits) ?? clamp(spots[0], top, floor - H)}px`;
  }

  return {
    el: ui,
    back,
    file: $("input"),
    paint,
    /** Says a line to the person, for a few seconds. */
    say(text) {
      toastEl.textContent = text;
      toastEl.hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => (toastEl.hidden = true), 5000);
    },
    remove() {
      unhear();
      clearTimeout(toastTimer);
      for (const el of [link, ui, look, grid]) el.remove();
    },
  };
}
