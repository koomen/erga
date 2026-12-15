// The talk: one <main class="stage"> with one <div class="canvas"> in it, and on the canvas a <section class="stop">
// for each step, placed by the left, top and width of its style and turned by its rotate (index.html). A camera
// (Erga's stage: /erga/stage.js) moves over the canvas: each stop is a step (window.ergaSteps: erga/steps draws back,
// forward, the overview and the list of the stops), and the camera glides to the next stop in one smooth move. The
// overview shows all the stops with their path and numbers (the bar's button, the key O, or a pinch far out). The
// address says where the camera is, by the stop's id: "#s3" on that stop, "#s3@all" in the overview, "#s3@1280,640,0.5"
// once a hand moved it (and "#s3@all@1280,640,0.5" once a hand moved it in the overview). A stop with no id of its own
// is named by its number ("#3"): an address written so opens too. A stop of class "skip" stays on the canvas, and
// the talk passes over it and over the zoom-ins in it: the editor alone shows them, pale. A block in a stop that says
// data-step is a build: a reader's talk shows the stop without it first, and each build at a step of its own after
// that ("#s3.2": s3 with its first build, which the steps' list counts 3.2). The editor has no such steps.
//
// In the editor the text is the editor's, as on any page. The stops are the talk's: a drag on a stop's frame moves
// it, a drag on a corner sizes it (hands.js), and the strip under the top bars adds and deletes stops and changes
// their order (edit.js, loaded when the editor first comes on). Each is one of the talk's own edits (api.js), which
// agents call too. The path follows the order.
//
// On a plain server the page is the same talk. Add "?edit" to its address for the same tools there: they change the
// page in this browser only, and "Save a copy" downloads it.

import { createStage, turn } from "../stage.js";
import { glide } from "./flight.js";
import { picture } from "./picture.js";

const stageEl = document.querySelector(".stage"),
  canvas = stageEl.querySelector(".canvas");
const stops = () => [...canvas.querySelectorAll(":scope > section.stop")];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
/** Whether the talk passes over a stop: it has the class skip, or a stop that it is in has. */
function skipped(el, all = stops()) {
  for (let s = el, n = 0; s && n < 50; n++) {
    if (s.classList.contains("skip")) return true;
    const id = s.dataset.in;
    s = id ? all.find((o) => o.id == id) : null;
  }
  return false;
}
/** Whether a stop is one of the talk's steps: each one in the editor, else those that the talk does not pass over. */
const given = (el) => editing() || !skipped(el);
/** The blocks of text in a stop: in the editor a press on one places the caret. */
const TEXT = "h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, td, th, figcaption";

/** Erga's word to the page's script (none on a plain server), and this page's own editor there ("?edit"). */
const erga = window.ergaEditor ?? null;
// The talk has an editor of its own (the stops, the strip), and Erga's text editor types in the stops.
erga?.register({ text: true });
let own = false,
  speaking = false;
const editing = () => (erga ? !!erga.editing : own);
/** A stop's builds: its blocks that say data-step. Each comes at a step of its own in a reader's talk, in their order. */
const builds = (el) => [...(el?.querySelectorAll("[data-step]") ?? [])];
/** How many steps a stop's builds add to the talk: none in the editor, which shows them all. */
const built = (el) => (editing() ? 0 : builds(el).length);

// The stop the talk is at (and its element); whether a hand has the camera; whether the overview shows; and whether
// the camera is still on the stop, which a hand moved under it (then a step goes on from the stop).
let at = 0,
  cur = null,
  part = 0,
  free = false,
  over = false,
  onIt = false;
/** The stop that a flight goes to, further on in the talk: its line of the path draws itself (drawPath). */
let drawn = null;
// An edit of this hand's that the page has not shown yet: its kind, the stop to be at after it, and when it was made
// (an edit that changed nothing is forgotten: it says nothing of a later change).
let mine = null,
  next = null,
  mineAt = 0;
/** The stops' places, as last seen. */
let seen = "";
/** The editor's tools on the page (edit.js), once the editor was on. */
let tools = null;
const coarse = matchMedia("(pointer: coarse)");
// A finger types: Erga's row of text tools has the window's lower edge. Erga writes the row's height on its controls
// (--dock-h, templates/shared/text/ui/controls.ts), with the keyboard's where the window does not end at it. The
// steps' bar is out of the row's way then (talk.css), and seat() keeps the stop over the row, with more room where
// the window is short. (The row goes when the page loses the keys: so before the editor does.)
let dockEl = null,
  dock = 0;
function dockNow() {
  const h = parseFloat(dockEl.style.getPropertyValue("--dock-h")) || 0;
  if (h == dock) return;
  dock = h;
  document.documentElement.classList.toggle("typing", h > 0);
  settle((c) => void fly(c, 300));
}
const dockSeen = new MutationObserver(dockNow);
// (Erga's controls come with its editor; the row comes with a caret.)
document.addEventListener("selectionchange", () => {
  const el = document.querySelector("erga-controls");
  if (!el) return;
  if (el != dockEl) dockSeen.observe((dockEl = el), { attributes: true, attributeFilter: ["style"] });
  dockNow();
});
// The pill over the steps' bar, once a hand has taken the camera off the stop: a press brings the stop back.
const pill = document.createElement("talk-back");
pill.attachShadow({
  mode: "open",
}).innerHTML = `<style>:host { position: fixed; left: 50%; z-index: 2147483000; translate: -50% 0; } button { all: unset; box-sizing: border-box; padding: 8px 14px; border-radius: 999px; background: var(--ink, #1f2328); color: var(--paper, #fff); font: 500 13px/1 system-ui, sans-serif; white-space: nowrap; cursor: pointer; box-shadow: 0 2px 10px rgb(0 0 0 / .25); } button:focus-visible { outline: 2px solid var(--erga-caret, #2f6fed); outline-offset: 2px; } @media (pointer: coarse) { button { padding: 12px 18px; font-size: 15px; } }</style><button type="button"></button>`;
pill.hidden = true;
pill.shadowRoot.lastChild.addEventListener("click", () => void show(at));
document.documentElement.append(pill);

// ---------------------------------------------------------------- the camera

// The talk's camera is { x, y, s, r }: the canvas's point in the middle of the view, the zoom, and the turn in
// degrees. Erga's stage has the gestures and the places; the flight from stop to stop is the talk's own.
/** The camera's zoom: the whole canvas a few centimetres wide, a word filling the window. */
const LEAST = 0.02,
  MOST = 20;
/** How far the camera pulls back on a long move: 0 not at all. */
const RHO = 1.1;
const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
/** The shortest turn from angle `a` to angle `b`, in degrees. */
const swing = (a, b) => ((((b - a + 180) % 360) + 360) % 360) - 180;
// Above 0 while a move of the camera is not a hand's: the talk's own, or the stage's for a window of another size
// (this listener runs before the stage's, and the one after the stage runs after it).
let quiet = 0;
addEventListener("resize", () => quiet++);
const st = createStage([canvas], { address: false, least: LEAST, most: MOST, ignore });
addEventListener("resize", () => {
  quiet--;
  if (placed) settle();
});
let placed = false,
  run = 0,
  /** Where a flight under way takes the camera; null at rest. */
  bound = null;
/** What Erga's bars and its agent's panel cover of the window, at each edge (window.ergaInset, below). */
let inset = { top: 0, right: 0, bottom: 0, left: 0 },
  insetKnown = false,
  insetAt = 0,
  seated = "";

/** A press or a scroll that is not the canvas's: Erga's controls and the talk's, a link or a control in a stop, and in the editor a mouse's press on a stop's text (the caret's). */
function ignore(e) {
  const t = e.target instanceof Element ? e.target : null;
  if (!t || !stageEl.contains(t)) return true;
  if (e.type != "pointerdown") return false;
  if (t.closest("a[href], button, input, select, textarea, summary, label, audio, video")) return true;
  const text = editing() && e.pointerType != "touch" ? t.closest(TEXT) : null;
  return !!text && !!text.closest(".stop");
}
/**
 * The stage's clear part is what Erga's bars and the talk's own controls leave of the window: the strip in the editor
 * (one row, or two on a narrow window) with room under it for the selected stop's bar, and the steps' bar (larger for a
 * finger), or the text tools' row with a keyboard under it, while a finger types. Where the window is short then (a
 * phone on its side), the strip and the stop's bar are out, and the stop has their room. The picture stays where it
 * is on the screen: settle() then moves the camera.
 */
function seat() {
  const tight = editing() && dock > 0 && innerHeight - inset.top - dock < 360;
  tools?.fold(tight);
  const to = {
    top: inset.top + (!editing() ? 0 : tight ? 8 : (tools?.height() ?? 36) + (coarse.matches ? 64 : 54)),
    right: inset.right + 12,
    bottom: inset.bottom + Math.max(coarse.matches ? 68 : 58, dock + 8),
    left: inset.left + 12,
  };
  const key = Object.values(to).join();
  pill.style.bottom = `${to.bottom + 8}px`;
  if (key == seated) return;
  seated = key;
  const was = st.view(),
    c = st.cam;
  quiet++;
  try {
    st.setInset(to, 0);
    // (A turned camera turns about the middle of the view, which moved.)
    const now = st.view(),
      d = { x: was.cx - now.cx, y: was.cy - now.cy },
      k = turn(d.x, d.y, c.r || 0);
    st.set({ ...c, x: c.x + k.x - d.x, y: c.y + k.y - d.y });
  } finally {
    quiet--;
  }
}
/**
 * The view changed (Erga's bars or its panel, the strip, the window): the camera goes back to the talk's stop, or, in
 * a hand, keeps the point of the canvas that is in its middle. So the address, which names that point, brings back
 * the same picture when the page loads again. `move`: how the camera goes there (at once, or in a flight).
 */
function settle(move = jump) {
  const c = bound ?? here();
  seat();
  move(rest() ?? c);
}
/** Where the camera is. */
function here() {
  const v = st.view(),
    c = st.cam;
  return { x: (v.cx - c.x) / c.s, y: (v.cy - c.y) / c.s, s: c.s, r: c.r || 0 };
}
/** A camera of the talk, as the stage says it. */
function staged(c) {
  const v = st.view();
  return { x: v.cx - c.x * c.s, y: v.cy - c.y * c.s, s: c.s, r: c.r || 0 };
}
/** Puts the camera, as the talk's own move. */
function put(c) {
  placed = true;
  quiet++;
  try {
    st.set(staged(c));
  } finally {
    quiet--;
  }
}
/** The camera that shows a box ({ x, y, w, h, r }: its left, top, size and turn) whole, in `room` of the view. */
function fit(b, room = 1) {
  seat();
  const v = st.view();
  return { x: b.x + b.w / 2, y: b.y + b.h / 2, s: clamp(Math.min(v.w / b.w, v.h / b.h) * room, LEAST, MOST), r: b.r ?? 0 };
}
/** How far apart the ground's dots are, on the canvas. */
const GRID = 40;
// Each move of the camera: lines keep their width on the screen (--inv: 1 / zoom), a backdrop (a child of the stage
// with data-depth="0.3") moves slower than the canvas, and the corners of the selected stop follow it. A move that
// is not the talk's own is a hand's: a drag, a pinch, the wheel.
st.onMove(() => {
  const c = here(),
    v = st.view();
  canvas.style.setProperty("--inv", String(1 / c.s));
  // (The ground's dots, which the page's style draws: a grid on the canvas, GRID apart, where the camera sees it. Its
  // box is twice the stage and turns about the stage's middle.)
  const step = GRID * c.s,
    w = stageEl.clientWidth,
    h = stageEl.clientHeight,
    d = turn(v.cx - w / 2, v.cy - h / 2, c.r),
    wrap = (n) => `${(((n % step) + step) % step).toFixed(2)}px`;
  for (const [k, val] of [
    ["step", `${step.toFixed(3)}px`],
    ["x", wrap(w + d.x - c.x * c.s)],
    ["y", wrap(h + d.y - c.y * c.s)],
    ["turn", `${-c.r}deg`],
    ["dots", clamp((step - 7) / 9, 0, 1).toFixed(2)],
  ])
    stageEl.style.setProperty(`--ground-${k}`, val);
  for (const back of stageEl.querySelectorAll(":scope > [data-depth]")) {
    const k = clamp(Number(back.dataset.depth) || 0, 0, 1);
    back.style.transform = `translate(${v.cx}px, ${v.cy}px) rotate(${-c.r}deg) scale(${c.s ** k}) translate(${-c.x * k}px, ${-c.y * k}px)`;
  }
  if (!quiet) {
    run++;
    bound = null;
    canvas.style.willChange = "";
    free = true;
    onIt = false;
    noteSoon();
  }
  tools?.hands.seat();
});

/** With reduced motion: the picture fades out, the camera is at `b`, the picture fades in. Nothing travels. */
function cut(b, id) {
  const layers = [canvas, ...stageEl.querySelectorAll(":scope > [data-depth]")];
  const fade = (from, to, ms) => {
    const all = layers.map((l) => l.animate({ opacity: [from, to] }, { duration: ms, fill: "forwards" }));
    return Promise.all(all.map((a) => a.finished.catch(() => {}))).then(() => all.forEach((a) => a.cancel()));
  };
  return fade(1, 0, 110).then(() => {
    if (id != run) return false;
    bound = null;
    put(b);
    void fade(0, 1, 160);
    return true;
  });
}
/**
 * The camera to `b`, eased at both ends, in `ms` (else: a longer path takes a little longer, a turn too). Answers a
 * Promise of false if another move took over. A move that starts during another starts from where the camera is.
 */
function fly(b, ms) {
  // (A talk with no stop has no place to go to.)
  if (!b) return Promise.resolve(false);
  seat();
  const id = ++run,
    a = here();
  if (!placed) return Promise.resolve(void put(b)).then(() => true);
  bound = b;
  if (still()) return cut(b, id);
  const { S, at: point } = glide(a, b, st.view().w, RHO),
    dr = swing(a.r, b.r);
  if (!(S >= 1e-4 || Math.abs(dr) >= 0.01)) {
    bound = null;
    return Promise.resolve(void put(b)).then(() => true);
  }
  ms ??= clamp(650 + 300 * S + Math.abs(dr) * 6, 650, 1750);
  // (For the page's style: what moves with the flight takes its time.)
  stageEl.style.setProperty("--flight", `${Math.round(ms)}ms`);
  canvas.style.willChange = "transform";
  return new Promise((done) => {
    const t0 = performance.now();
    const tick = (now) => {
      if (id != run) return done(false);
      const t = Math.min(1, (now - t0) / ms),
        e = (1 - Math.cos(Math.PI * t)) / 2;
      put(t < 1 ? { ...point(e), r: a.r + dr * e } : b);
      if (t < 1) return requestAnimationFrame(tick);
      bound = null;
      // (The canvas is drawn again at its new size: its text is sharp.)
      canvas.style.willChange = "";
      done(true);
    };
    requestAnimationFrame(tick);
  });
}
/** The camera at `c` at once: a move under way stops. */
function jump(c) {
  if (!c) return;
  seat();
  run++;
  bound = null;
  canvas.style.willChange = "";
  put(c);
}
/** The camera, for the code below and for the editor's tools: where it is, its moves, and the places. */
const cam = {
  get cam() {
    return here();
  },
  fit,
  fly,
  jump,
  place: put,
  /** A point of the window, on the canvas; and a point of the canvas, in the window. */
  world: (x, y) => st.toWorld({ x, y }),
  screen: (x, y) => st.toScreen({ x, y }),
};
/** The camera where the talk wants it now; null while a hand has it. */
const rest = () => (free ? null : over ? onAll() : onStop(at));

// A press on the stage. Viewing, a drag moves the canvas and one finger steps (two fingers move and zoom it; one finger
// moves it too, once a pinch brought the stop closer). In the
// editor a drag on a stop moves the stop (a mouse: off its text, which is the caret's; a finger: the selected stop,
// off its text), a drag on an image moves the image, and any other drag moves the canvas. A press that did not move is a tap.
st.press = (e) => {
  const stop = e.target.closest?.(".stop"),
    touch = e.pointerType == "touch";
  // (Closer than the stop rests, after a pinch: the finger moves across it.)
  if (!editing()) return drag(e, touch && !(free && !over && here().s > (onStop(at)?.s ?? Infinity) * 1.05));
  // (An image is its own: of the canvas, or of a stop. A finger moves one of the selected stop, or of the canvas.)
  const img = e.target.closest?.("img");
  if (img && tools?.isItem(img) && (!touch || !stop || stop == cur)) return tools.hands.grab(e, img);
  if (stop && tools && (!touch || (stop == cur && !e.target.closest(TEXT)))) return tools.hands.grab(e, stop);
  return drag(e, false);
};
// (A drag that starts on an image is the stage's: the browser takes no picture of it away.)
stageEl.addEventListener("dragstart", (e) => e.preventDefault());
function drag(e, swipe) {
  const pan = swipe ? null : st.pan(e),
    x0 = e.clientX,
    y0 = e.clientY;
  let moved = false;
  return {
    move(m) {
      if (!moved && Math.hypot(m.clientX - x0, m.clientY - y0) < 5) return;
      moved = true;
      pan?.move(m);
    },
    up(u) {
      pan?.up(u);
      if (!moved) return tap(e);
      const dx = u.clientX - x0,
        dy = u.clientY - y0;
      if (swipe && Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.2) step(dx < 0 ? 1 : -1);
    },
    cancel() {
      pan?.cancel();
    },
  };
}
function tap(e) {
  // (A reader's finger at the window's left or right edge steps, as on a deck: also on a stop there.)
  const x = e.clientX / innerWidth;
  if (!editing() && !over && e.pointerType == "touch" && Math.abs(x - 0.5) > 0.35) return step(x < 0.5 ? -1 : 1);
  const i = stops().indexOf(e.target.closest?.(".stop"));
  if (i < 0) return;
  if (editing()) select(i);
  else if (i != at || over || free) void show(i);
}
// Two fingers let go. A pinch far out shows the overview; a pinch in, from the overview, goes to the stop in the middle.
const fingers = new Set();
let pinching = false;
addEventListener(
  "pointerdown",
  (e) => {
    if (e.pointerType != "touch") return;
    fingers.add(e.pointerId);
    if (fingers.size == 2) pinching = true;
  },
  true
);
for (const type of ["pointerup", "pointercancel"])
  addEventListener(
    type,
    (e) => {
      if (!fingers.delete(e.pointerId) || fingers.size || !pinching) return;
      pinching = false;
      if (editing()) return;
      const one = onStop(at),
        all = onAll(),
        s = here().s;
      if (!over && one && s < one.s * 0.7) overview(true);
      else if (over && all && s > all.s * 1.35) void show(nearest());
    },
    true
  );
// Erga's zoom (its keys): k times closer around the middle of the view, as a hand's move; 0 goes back to the stop.
window.ergaZoom = (k) => {
  if (!(k > 0)) return void show(at);
  const v = st.view();
  st.place(st.zoomed(v.cx, v.cy, k));
};
// Erga gives a page with this function the whole window, and tells it what its bars and its agent's panel cover of
// it ({ top, right, bottom, left }, in px), at the start and at each change. The picture stays where it is on the
// screen; from there the camera moves to where the talk rests (in a hand: to the same point of the canvas in the
// middle of what is clear), in the time the panel takes to open (at once while the panel's edge is dragged: a change
// right after another).
window.ergaInset = (to) => {
  const first = !insetKnown;
  inset = { top: +to?.top || 0, right: +to?.right || 0, bottom: +to?.bottom || 0, left: +to?.left || 0 };
  insetKnown = true;
  if (!placed) return;
  const t = performance.now(),
    dragged = t - insetAt < 120;
  insetAt = t;
  settle(first || dragged || still() ? jump : (c) => void fly(c, 560));
};
// The editor may scroll the stage to show the caret; the camera alone moves the canvas.
stageEl.addEventListener("scroll", () => {
  stageEl.scrollTop = stageEl.scrollLeft = 0;
});

// ---------------------------------------------------------------- the stops and the camera

/** A stop's box on the canvas: its left, top and size in px, and its turn in degrees. */
function box(el) {
  return {
    x: el.offsetLeft,
    y: el.offsetTop,
    w: el.offsetWidth,
    h: el.offsetHeight,
    r: Number.parseFloat(getComputedStyle(el).rotate) || 0,
  };
}
const middle = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
/** A stop's name, for an edit (api.js) and for the address: its id, or its number from 1 where it has no id of its own. */
function nameOf(el) {
  const all = stops();
  return el.id && all.filter((s) => s.id == el.id).length == 1 ? el.id : all.indexOf(el) + 1;
}
const title = (el, i) => el?.querySelector("h1, h2, h3")?.textContent?.trim() || el?.textContent?.trim().slice(0, 60) || `Stop ${i + 1}`;

/** The camera on stop i, and the camera that shows every stop. */
function onStop(i) {
  const el = stops()[i];
  return el ? cam.fit(box(el), 0.9) : null;
}
function onAll() {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const el of stops().filter(given)) {
    const b = box(el),
      m = middle(b);
    for (const [sx, sy] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ]) {
      const d = turn((sx * b.w) / 2, (sy * b.h) / 2, b.r);
      x0 = Math.min(x0, m.x + d.x);
      x1 = Math.max(x1, m.x + d.x);
      y0 = Math.min(y0, m.y + d.y);
      y1 = Math.max(y1, m.y + d.y);
    }
  }
  return x1 > x0 ? cam.fit({ x: x0, y: y0, w: x1 - x0, h: y1 - y0, r: 0 }, 0.84) : null;
}
/** The stop whose middle is nearest the middle of the view. */
function nearest() {
  const c = here();
  let best = 0,
    least = Infinity;
  stops().forEach((el, i) => {
    const m = middle(box(el)),
      d = Math.hypot(m.x - c.x, m.y - c.y);
    if (d < least && given(el)) [least, best] = [d, i];
  });
  return best;
}

/** Stop i is the current one, with the first p of its builds: as many as before on the same stop, none on another. */
function mark(i, p) {
  const all = stops(),
    was = cur;
  at = clamp(i | 0, 0, Math.max(0, all.length - 1));
  // (A stop that the talk passes over is no step of it: the next one is, or the last one before.)
  if (all[at] && !given(all[at])) {
    const to = all.findIndex((s, k) => k > at && given(s)),
      back = all.findLastIndex(given);
    at = to >= 0 ? to : back >= 0 ? back : at;
  }
  cur = all[at] ?? null;
  // (The same stop: its element, or after an edit that wrote it anew the one with its id.)
  part = clamp(p ?? (cur && (cur == was || (cur.id && cur.id == known.id)) ? part : 0), 0, built(cur));
  known = { sign: cur ? signOf(cur) : "", id: cur?.id ?? "", count: all.length };
  // (The stop that holds the current one, when that is a zoom-in: the page's style clears its words.)
  const host = cur?.dataset.in ? all.find((s) => s.id == cur.dataset.in) : null;
  let n = 0;
  all.forEach((s, k) => {
    const out = skipped(s, all),
      // (Each stop's number, for the page's style: content: attr(data-n). A reader's count has the talk's steps alone.)
      number = String(editing() ? k + 1 : out ? "" : ++n);
    s.classList.toggle("current", k == at);
    s.classList.toggle("host", s == host);
    s.classList.toggle("out", out);
    if (s.dataset.n != number) s.dataset.n = number;
    // (The builds that show, for the page's style: those of the stops before, and the current stop's first ones. The
    // editor has no class on them: nothing of the talk's state is in the page's source.)
    builds(s).forEach((b, j) => {
      const on = !editing() && (k < at || (k == at && j < part));
      if (b.classList.contains("built") == on) return;
      b.classList.toggle("built", on);
      if (!b.classList.length) b.removeAttribute("class");
    });
  });
  dispatchEvent(new Event("ergastep"));
}
/** What tells a stop from the others: its place and its words. */
const signOf = (el) => `${el.getAttribute("style")}\n${el.textContent}`;
/** The current stop's sign and its id, and how many stops there were, when it was marked. */
let known = { sign: "", id: "", count: 0 };
/**
 * The current stop after a change to the canvas. The editor, or the viewer, may write a stop anew or write another
 * stop's content into its element (an undo, an agent's or another person's edit before it): then the stop with the
 * same id, or the same place and words, is the current one. With none, the current stop was changed (it stays), or
 * deleted (the stop before it is the current one, as after the strip's delete).
 */
function follow(all) {
  if (!cur) return at;
  if (cur.isConnected && signOf(cur) == known.sign) return all.indexOf(cur);
  const same = all.findIndex((s) => (known.id ? s.id == known.id : signOf(s) == known.sign));
  if (same >= 0) return same;
  if (all.length < known.count) return Math.max(0, at - 1);
  return cur.isConnected ? all.indexOf(cur) : at;
}
/** What the stage and the tools show of the talk's state. */
function paint() {
  stageEl.classList.toggle("overview", over);
  stageEl.classList.toggle("editing", editing());
  // (A line draws itself with the flight that it came with: not again after the overview or the editor.)
  if (drawn && (over || editing())) {
    drawn = null;
    drawPath();
  }
  tools?.paint();
}
/**
 * In the editor: a caret in another stop's text goes to the end of this stop's first text. Typing is where the camera
 * is. `first`: also a caret in this stop's later text (a new stop with no words: Erga's caret is in its last text).
 * Answers true when it moved the caret.
 */
function caretTo(el, first = false) {
  const sel = document.getSelection(),
    n = sel?.focusNode,
    text = el?.querySelector(TEXT);
  if (!text || !n || !canvas.contains(n) || (first ? text.contains(n) : el.contains(n))) return;
  if (own) text.focus({ preventScroll: true });
  sel.selectAllChildren(text);
  sel.collapseToEnd();
  return true;
}
/** Goes to stop i, with the first p of its builds (mark): the camera glides to it. */
function show(i, animate = true, p) {
  const was = cur;
  mark(i, p);
  // (The path's line to a stop further on draws itself during the flight: drawPath.)
  if (cur != was) drawn = animate && was && stops().indexOf(was) < at ? cur : null;
  over = false;
  free = onIt = false;
  if (editing()) caretTo(cur);
  paint();
  note();
  const to = onStop(at);
  if (!to) return Promise.resolve(false);
  if (animate) return cam.fly(to);
  cam.jump(to);
  return Promise.resolve(true);
}
/** Shows all the stops, or goes back to the current one. */
function overview(on = !over) {
  if (!on) return void show(at);
  const to = onAll();
  if (!to) return;
  over = true;
  free = onIt = false;
  paint();
  note();
  void cam.fly(to);
}
/** Whether the camera is away from the current stop: in the overview, or where a hand left it. */
const away = () => over || (free && !onIt);
/**
 * A step forward or back. From the overview, or from where a hand left the camera, back goes to the current stop, and
 * so does forward at the last stop. (The bar's buttons and the arrow keys do the same: erga/steps, with away().)
 */
function step(d) {
  const off = away(),
    all = stops();
  // (The current stop's builds first: forward shows the next one, back hides the last.)
  if (d > 0 ? part < built(cur) : !off && part > 0) return void show(at, true, part + d);
  let to = at;
  if (d > 0 || !off) {
    do to += d;
    while (all[to] && !given(all[to]));
  }
  if (!all[to]) to = at;
  // (Back to the stop before: all of it.)
  if (to != at || off) void show(to, true, to < at ? Infinity : undefined);
}
/** Whether a stop's middle is in the window, where the camera is or where its flight takes it. */
function inSight(el) {
  const p = st.toScreen(middle(box(el)), bound ? staged(bound) : st.cam);
  return p.x >= 0 && p.y >= 0 && p.x <= innerWidth && p.y <= innerHeight;
}
/** In the editor: stop i is the selected one. The camera stays, unless the stop is out of sight. */
function select(i) {
  if (i < 0 || (i == at && cur?.isConnected)) return;
  onIt = false;
  mark(i);
  caretTo(cur);
  paint();
  note();
  if (!inSight(cur)) void show(at);
}

// The address says where the camera is, so a reload, a link, and the page loaded again for an edit to its files (an
// agent's, say) all open at the same view. replaceState: a move adds no entry to the history.
let noting = 0;
function note() {
  clearTimeout(noting);
  pill.hidden = !cur || !free || onIt;
  pill.shadowRoot.lastChild.textContent = `Back to stop ${cur?.dataset.n}`;
  let view = over ? "@all" : "";
  if (free) {
    // (The camera goes exactly where the address says: the page that loads again there is the same picture.)
    const c = here(),
      to = { x: +c.x.toFixed(2), y: +c.y.toFixed(2), s: +c.s.toPrecision(5), r: +c.r.toFixed(2) };
    cam.place(to);
    view += `@${to.x},${to.y},${to.s}${to.r ? "," + to.r : ""}`;
  }
  const hash = `#${cur ? nameOf(cur) : at + 1}${part ? `.${part + 1}` : ""}${view}`;
  if (location.hash == hash) return;
  try {
    history.replaceState(history.state, "", hash);
  } catch {
    /* too many in a short time (Safari): the next one says it */
  }
}
/** The address follows once the camera rests: not at each move of a drag. */
function noteSoon() {
  clearTimeout(noting);
  noting = setTimeout(note, 200);
}
/** Opens at the view the address names: its stop, the overview, or where a hand left the camera (in the overview or not). */
function fromAddress(animate) {
  const m = /^#([^@]+)(@all)?(?:@(-?[\d.]+),(-?[\d.]+),([\d.]+)(?:,(-?[\d.]+))?)?$/.exec(location.hash),
    /** The stop that the address names: by its id, else by its number. */
    named = /^#([^@]+)/.exec(location.hash)?.[1] ?? "1",
    // (With some of its builds: "#s3.2" is s3 and its first build, the list's step 3.2. An id may have a dot of its own.)
    [, name, n] = stops().some((s) => s.id == named) ? [0, named] : /^(.*?)(?:\.(\d+))?$/.exec(named),
    byId = stops().findIndex((s) => s.id == name),
    i = byId >= 0 ? byId : /^\d+$/.test(name) ? name - 1 : 0,
    p = n ? n - 1 : 0;
  const c = m?.[5] ? { x: +m[3], y: +m[4], s: clamp(+m[5], 0.02, 20), r: +m[6] || 0 } : null,
    hand = !!c && Number.isFinite(c.x + c.y + c.s + c.r),
    all = !!m?.[2] && stops().length > 0;
  // (An address whose view does not read still names its stop.)
  if (!hand && !all) return void show(i, animate, p);
  mark(i, p);
  over = all;
  free = hand;
  paint();
  if (hand) return cam.jump(c);
  const to = onAll();
  if (animate) void cam.fly(to);
  else cam.jump(to);
}
addEventListener("hashchange", () => fromAddress(true));

// ---------------------------------------------------------------- the path, and the page as it changes

/** The dotted path from each stop's edge to the next one's, in their order: one line for each (none into a zoom-in: it is inside its stop). */
function pathD(boxes) {
  /** Where the line from a's middle towards (x, y) leaves a, and a little further; null if (x, y) is inside a. */
  const edge = (a, x, y) => {
    const m = middle(a),
      d = turn(x - m.x, y - m.y, -a.r),
      t = Math.min(a.w / 2 / Math.max(1e-6, Math.abs(d.x)), a.h / 2 / Math.max(1e-6, Math.abs(d.y)));
    if (t >= 1) return null;
    const k = Math.min(1, t + 34 / Math.hypot(x - m.x, y - m.y));
    return [m.x + (x - m.x) * k, m.y + (y - m.y) * k];
  };
  const f = (n) => n.toFixed(1);
  const d = [];
  for (let i = 0; i < boxes.length - 1; i++) {
    const a = boxes[i],
      b = boxes[i + 1],
      from = edge(a, middle(b).x, middle(b).y),
      to = edge(b, middle(a).x, middle(a).y);
    if (!from || !to) continue;
    const dx = to[0] - from[0],
      dy = to[1] - from[1],
      bend = 0.14;
    d.push([
      i + 1,
      `M${f(from[0])} ${f(from[1])}C${f(from[0] + dx / 3 - dy * bend)} ${f(from[1] + dy / 3 + dx * bend)} ${f(to[0] - dx / 3 - dy * bend)} ${f(to[1] - dy / 3 + dx * bend)} ${f(to[0])} ${f(to[1])}`,
    ]);
  }
  return d;
}
/**
 * Draws the path through the stops, each where it shows now (a stop in a hand: where the hand has it). For the page's
 * style, which shows it in a reader's talk: a line that the talk has gone is "walked", the line to the stop of a
 * flight further on "arriving", and each has its length (--len).
 */
function drawPath() {
  const all = stops(),
    on = all.filter((el) => !skipped(el, all)),
    boxes = on.map((el) => tools?.hands.where(el) ?? box(el)),
    now = on.indexOf(cur);
  const svg = canvas.querySelector(":scope > svg.path");
  if (!svg) return;
  // (A line of its own for each move, so that the page's style can end each in an arrowhead.)
  const lines = [...svg.querySelectorAll(":scope > path")];
  pathD(boxes).forEach(([to, d], i) => {
    const p = lines[i] ?? svg.appendChild(document.createElementNS("http://www.w3.org/2000/svg", "path"));
    if (p.getAttribute("d") != d) {
      p.setAttribute("d", d);
      p.style.setProperty("--len", Math.ceil(p.getTotalLength()));
    }
    p.classList.toggle("walked", to <= now);
    p.classList.toggle("arriving", on[to] == drawn);
    lines[i] = null;
  });
  for (const p of lines) p?.remove();
}
/** What shows with no words in it. */
const MEDIA = "img, svg, video, canvas, iframe";
/** The air that a stop's text keeps at the stop's upper and lower edges, in px. */
const airOf = (el) => el.clientHeight * 0.04;
/**
 * A stop with more text than it holds: its type steps down a size, then one more (data-fit: the page's style has the
 * sizes), and where the text still runs off the stop, the stop says so (data-over: in the editor a mark on it offers
 * to split it: edit.js). The text alone counts, not an image that a hand placed.
 */
const spills = (el) => {
  const h = el.clientHeight,
    air = airOf(el);
  // (An empty line has nothing to show: it spills nothing.)
  const ink = (c) => c.textContent.trim() || c.matches(MEDIA) || c.querySelector(MEDIA);
  return [...el.children].some(
    (c) => ink(c) && getComputedStyle(c).position != "absolute" && (c.offsetTop + c.offsetHeight > h - air || c.offsetTop < air)
  );
};
/** Each stop's width and content when its text was last fitted. */
let fitted = new WeakMap();
function fitText() {
  for (const el of stops()) {
    const sign = `${el.offsetWidth}\n${el.innerHTML}`;
    if (fitted.get(el) == sign) continue;
    fitted.set(el, sign);
    el.removeAttribute("data-fit");
    for (let fit = 1; fit <= 2 && spills(el); fit++) el.setAttribute("data-fit", fit);
    el.toggleAttribute("data-over", spills(el));
  }
}
// (The page's typefaces come after its first picture: the text has other sizes then.)
document.fonts?.ready.then(() => {
  fitted = new WeakMap();
  fitText();
  paint();
});

/**
 * Reads the stops again, after any change to the canvas (a hand's edit, another person's, an agent's): the current
 * stop, the path, the tools. The camera follows a change that is not this hand's, unless a hand has the camera.
 */
function refresh() {
  if (tools?.hands.busy()) return;
  fitText();
  const all = stops(),
    boxes = all.map(box),
    now = boxes.map((b) => [b.x, b.y, b.w, b.h, b.r].join()).join("|"),
    changed = now != seen;
  drawPath();
  if (own) tools?.arm();
  // (An image's edit moves no stop: it says nothing of a later change.)
  if (mine == "item" || performance.now() - mineAt > 3000) mine = next = null;
  const kind = changed ? mine : null,
    hint = changed ? next : null;
  if (changed) mine = next = null;
  // (A change that no hand of this page made, after the load: an undo, or another's edit.)
  if (changed && !kind && seen) outside = performance.now();
  seen = now;
  const was = cur,
    i = hint ?? follow(all);
  // A new stop: the camera goes to it. A stop that this hand placed: the camera stays where the hand has it.
  if (kind == "add" || kind == "copy") {
    void show(i);
    caretTo(cur, true);
    // (A copy has its words: the caret is at the end of the first of them, and none is selected to type over.)
    if (kind == "copy") document.getSelection()?.collapseToEnd();
    return;
  }
  if (kind == "place") {
    free = onIt = true;
    jump(here());
  }
  mark(i < 0 ? at : i);
  paint();
  note();
  // The page tells erga/steps of a change: the steps' pictures are old.
  dispatchEvent(new Event("ergaedit"));
  if (changed && !free && kind != "order" && kind != "place") void cam.fly(over ? onAll() : onStop(at));
  // Another stop is the current one now (its order changed, a stop was deleted, an undo): never out of sight.
  else if (cur && cur != was && !inSight(cur) && !(over && !free)) void show(at);
  else tools?.hands.seat();
}
new MutationObserver((records) => {
  // (The camera's own word on the canvas, each frame of a move, and the path that this file draws, are no change.)
  const path = canvas.querySelector(":scope > svg.path");
  if (records.some((r) => !(r.target == canvas && r.type == "attributes") && !(path && path.contains(r.target)))) refresh();
}).observe(canvas, {
  childList: true,
  subtree: true,
  characterData: true,
  attributes: true,
  attributeFilter: ["style", "class", "data-tone"],
});

// ---------------------------------------------------------------- keys, the steps, a dropped image

// Space, Page Up and Down, Home and End step, O shows the overview, Esc leaves it: except in text. (erga/steps has ← and →.)
addEventListener("keydown", (e) => {
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
  const t = e.composedPath()[0];
  if (t instanceof Element) {
    if (t.isContentEditable || t.closest("input, textarea, select")) return;
    // (A button or a link with the focus keeps the key that presses it: the other keys are the talk's.)
    if (e.key == " " && t.closest("button, a[href], summary")) return;
  }
  const n = stops().length,
    keys = {
      " ": () => step(e.shiftKey ? -1 : 1),
      PageDown: () => step(1),
      PageUp: () => step(-1),
      Home: () => void show(0, true, 0),
      End: () => void show(n - 1, true, Infinity),
      o: () => overview(),
      O: () => overview(),
      Escape: () => (over || free) && void show(at),
    };
  if (!n || !Object.hasOwn(keys, e.key) || (e.key == "Escape" && !over && !free)) return;
  e.preventDefault();
  keys[e.key]();
});

/** The talk's steps: the stops that it gives, in their order, each one more time for each of its builds: [the stop, how many of its builds show]. */
const steps = () =>
  stops()
    .filter(given)
    .flatMap((el) => Array.from({ length: built(el) + 1 }, (_, p) => [el, p]));
const stepAt = (i) => steps()[i] ?? [];
const MARK = "ergaSpeaker" + location.pathname;
function openSpeaker() {
  const shell = window.__ergaReader?.config.shell,
    made = window.open(shell ? shell + location.pathname : location.href, "erga-speaker", "popup,width=1180,height=720");
  // (No mark for a window that the browser did not open: a later load of this talk would take it.)
  if (!made) return;
  try {
    localStorage[MARK] = Date.now();
  } catch {
    // (With no storage the window is one more viewer.)
  }
  void import("./speaker.js").then((m) => m.join());
}
window.ergaSteps = {
  count: () => steps().length,
  current: () =>
    Math.max(
      0,
      steps().findIndex(([el, p]) => el == cur && p == part)
    ),
  go(i) {
    const [el, p] = stepAt(i);
    void show(stops().indexOf(el), true, p);
  },
  label(i) {
    const [el] = stepAt(i);
    // (A stop with no words is named by its number in the talk.)
    return title(el, (el?.dataset.n || i + 1) - 1);
  },
  image(i, size) {
    const [el, p] = stepAt(i);
    // (Without the builds that come after the step. The editor shows them all.)
    return picture(el, el && box(el), size, editing() ? [] : builds(el).slice(p));
  },
  // (The stop of step i, where some stop has builds: then the list counts 3.1, 3.2 and draws a line between the stops.)
  get slide() {
    const all = steps(),
      of = stops().filter(given);
    return all.length > of.length ? (i) => of.indexOf(all[i]?.[0]) : undefined;
  },
  overview(on) {
    if (on != null && !!on != over) overview(!!on);
    return over;
  },
  away,
  // The speaker's window (speaker.js): a reader's talk has the button for it, but in that window. It opens in the
  // press itself (a browser lets no later one through): in Erga the document in Erga's viewer, the page's own
  // address being its frame's. The mark is for the talk that loads there, and this talk then keeps step with it.
  get speaker() {
    return editing() || speaking ? undefined : openSpeaker;
  },
  shape: () => 16 / 9,
  // (The strip in the editor: the list opens under it.)
  top: () => (editing() && tools?.height() ? tools.height() + 4 : 0),
};

// Where a dropped image lands. Erga asks while files are dragged over the canvas, and one more time at the drop: the
// answer is the box the image will have in the window, what takes it, a few words, and the talk's own edit that puts
// it there (api.js, add_image). An image goes where the pointer is: on the canvas at the canvas's zoom, or in the stop
// under the pointer, a quarter of its width, which it then moves and scales with. One image dropped on an image that
// is an item takes its place (replace_item). Any other file: Erga's own rule.
window.ergaDrop = ({ x, y, files }) => {
  const file = files[0];
  if (file?.kind != "image") return null;
  const under = document.elementFromPoint(x, y),
    on = files.length == 1 && under?.closest("img");
  if (on && tools?.isItem(on)) {
    const r = on.getBoundingClientRect();
    return {
      box: { x: r.x, y: r.y, width: r.width, height: r.height },
      into: on,
      label: "in place of this image",
      edit: "replace_item",
      input: tools.itemName(on),
    };
  }
  const stop = under?.closest(".canvas > .stop") ?? null,
    n = stop ? stops().indexOf(stop) + 1 : 0,
    s = here().s,
    at = cam.world(x, y),
    // (An image that says no size, or none above zero, takes 3 to 2.)
    sized = file.width > 0 && file.height > 0,
    shape = sized ? file.height / file.width : 2 / 3;
  if (!n) {
    const w = Math.min(sized ? file.width : 480, 480),
      h = w * shape;
    return {
      box: { x: x - (w * s) / 2, y: y - (h * s) / 2, width: w * s, height: h * s },
      label: `on the canvas, at ${Math.round(s * 100)}%`,
      edit: "add_image",
      input: { stop: 0, x: Math.round(at.x - w / 2), y: Math.round(at.y - h / 2), width: Math.round(w) },
    };
  }
  const b = box(stop),
    w = b.w / 4,
    h = w * shape,
    d = turn(at.x - middle(b).x, at.y - middle(b).y, -b.r),
    pct = (v) => Math.round(v * 1000) / 10;
  return {
    box: { x: x - (w * s) / 2, y: y - (h * s) / 2, width: w * s, height: h * s },
    into: stop,
    label: `in the stop “${title(stop, n - 1)}”`,
    edit: "add_image",
    input: { stop: nameOf(stop), x: pct((d.x + b.w / 2 - w / 2) / b.w), y: pct((d.y + b.h / 2 - h / 2) / b.h), width: 25 },
  };
};

// ---------------------------------------------------------------- in the editor

/** One of the talk's edits (api.js), as this hand's: `then` is the stop to be at after it (from 0). */
function edit(kind, name, input, then) {
  mine = kind;
  next = then;
  mineAt = performance.now();
  if (!erga) return void tools.apply(name, input);
  // (Erga puts the caret in the stop after the edit. A control that had the keys keeps them: the next key is its own.
  // Not after a new stop or a copy: the caret is in its title.)
  const back = kind == "add" || kind == "copy" ? null : tools.focus(),
    at = mineAt;
  const call = () =>
    void erga.call(name, input).then((r) => {
      // (An edit made since is the one that says where the keys go: also one made before the next frame.)
      if (at != mineAt) return;
      if (r?.ok === false) mine = next = null;
      if (back) requestAnimationFrame(() => at == mineAt && back());
    });
  // The caret is in the hand's stop before the edit: undo puts the caret back where it was, in this stop, and the talk
  // stays. (On a phone the caret is in another stop until a tap on this one's text: in the first, at the start.) Erga
  // hears of a caret that the page placed at the next selectionchange (its listener is older than this one, and so
  // before it): the edit waits for that.
  if (caretTo(cur)) document.addEventListener("selectionchange", call, { once: true });
  else call();
}
/** What the editor's tools (edit.js) use of the talk. */
const talk = {
  caretTo,
  drawPath: () => drawPath(),
  stageEl,
  canvas,
  cam,
  erga,
  TEXT,
  stops,
  skipped,
  box,
  title,
  name: nameOf,
  air: airOf,
  show,
  select,
  edit,
  editing,
  get at() {
    return at;
  },
  get cur() {
    return cur;
  },
  get own() {
    return own;
  },
  /** An edit that did nothing says nothing of a later change. */
  forget: () => void (mine = next = null),
  /** After an undo or a redo on a plain server: the stop that the change was on is the current one again. */
  backTo(i) {
    cur = null;
    at = i;
  },
  /** Leaves this page's own editor (a plain server). */
  leave() {
    own = false;
    const url = new URL(location.href);
    url.searchParams.delete("edit");
    history.replaceState(history.state, "", url);
    void onMode();
  },
};

// For an agent, which cannot see a stop (by eval_in_page): the stops whose text runs off them (edit.js, over), after
// the page's typefaces.
window.talkOverflow = async () => (await document.fonts.ready, (await import("./edit.js")).over(talk));

/** The editor went on or off: the tools show or go, and the camera makes room for the strip. */
let making = null;
async function onMode() {
  const on = editing();
  stageEl.classList.toggle("editing", on);
  if (on && !tools) {
    try {
      // (A file that the server failed to give is asked for one more time, by another address: a failed import is kept.)
      making ??= import("./edit.js").catch(() => import("./edit.js?again")).then((m) => m.makeTools(talk));
      tools = await making;
    } catch (e) {
      // The tools did not load (the network): the talk still shows, and the next turn of the pencil asks again.
      making = null;
      console.warn("The talk's editing tools did not load.", e);
    }
  }
  if (!on) tools?.hands.cancel();
  if (!erga) tools?.arm();
  // (A reader's talk has no stop that it passes over: its steps and their numbers are others.)
  mark(at);
  note();
  dispatchEvent(new Event("ergaedit"));
  paint();
  if (stops().length) settle((c) => void fly(c, 460));
}
addEventListener("erga-editing", () => void onMode());
// The stop with the caret is the selected one, when a hand put the caret there (a press or a key, just before):
// the caret that the editor has as the page loads says nothing, and the talk opens where its address says.
let acted = -1e9,
  outside = -1e9;
for (const type of ["pointerdown", "keydown"]) addEventListener(type, () => ((acted = performance.now()), (outside = -1e9)), true);
// (Erga keeps a press on its text from the page: the click that follows says where the hand was.)
addEventListener(
  "click",
  (e) => {
    const text = editing() && e.target instanceof Element ? e.target.closest(TEXT) : null;
    if (text) select(stops().indexOf(text.closest(".stop")));
  },
  true
);
document.addEventListener("selectionchange", () => {
  if (!editing()) return;
  // (After an undo the talk stays on its stop, and a caret in another comes to it: the next key types there.)
  if (performance.now() - outside < 1000) return void caretTo(cur);
  if (performance.now() - acted > 1000) return;
  const n = document.getSelection()?.focusNode,
    i = stops().indexOf((n?.nodeType == 1 ? n : n?.parentElement)?.closest?.(".stop"));
  if (i >= 0) select(i);
});
const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
// ⌘⇧Enter (Ctrl+Shift+Enter elsewhere), in the editor: a new stop after this one, with the caret in its empty title.
addEventListener(
  "keydown",
  (e) => {
    if (e.defaultPrevented || e.key != "Enter" || !e.shiftKey || e.altKey || !(mac ? e.metaKey : e.ctrlKey) || !editing() || !tools) return;
    e.preventDefault();
    e.stopPropagation();
    edit("add", "add_stop", { after: cur ? nameOf(cur) : 0 }, cur ? at + 1 : 0);
  },
  true
);

// ⌘D (Ctrl+D elsewhere), in the editor: a copy of this stop after it.
addEventListener(
  "keydown",
  (e) => {
    if (
      e.defaultPrevented ||
      e.key.toLowerCase() != "d" ||
      e.shiftKey ||
      e.altKey ||
      !(mac ? e.metaKey : e.ctrlKey) ||
      !editing() ||
      !tools ||
      !cur
    )
      return;
    e.preventDefault();
    e.stopPropagation();
    tools.dup();
  },
  true
);

// ---------------------------------------------------------------- start

fromAddress(false);
refresh();
own = !erga && new URLSearchParams(location.search).has("edit");
if (editing()) void onMode();
// The speaker's window: a talk that loads with its own mark (MARK) is the speaker's.
try {
  speaking = !!sessionStorage[MARK] || localStorage[MARK] > Date.now() - 15000;
} catch {
  // (A page with no storage of its own, as an agent's picture of it: no speaker.)
}
if (speaking) void import("./speaker.js").then((m) => m.speak(MARK));
