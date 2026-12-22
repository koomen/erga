// canvas/canvas.js: a canvas with no edges for block diagrams and images: it moves the camera and draws the arrows.
//
// The canvas template's page loads it, with Erga's look before it and the canvas's own edits beside the page:
//
//   <link rel="stylesheet" href="/erga/erga.css">
//   <meta name="erga-api" content="api.js">
//   <script type="module" src="/erga/canvas/canvas.js"></script>
//   <div class="canvas"></div>
//
// Every Erga server gives this file out at that address. A plain server does too, if it holds this folder as "erga".
// The address always gives the newest version. A page that needs to change the canvas's scripts, or to keep one
// version of them, copies the folder canvas/ (with stage.js, place.js, controls.js and erga.css) and loads the copy.
//
// The canvas is one element with the class "canvas". Each of its children is a thing, placed by its left and top:
//   a box      <div class="box" id="b1" style="left: 40px; top: 40px; width: 150px; height: 64px"><p>Name</p></div>
//   a text     <p class="text" id="t1" style="left: 40px; top: 140px">Words</p>
//   an image   <img id="i1" src="images/photo.png" alt="" style="left: 40px; top: 200px; width: 320px">
//   an arrow   <p class="arrow" id="a1" data-from="b1" data-to="b2">label</p>
// An arrow names its two ends (a thing's id, or a point of the canvas: "420,180") and holds no coordinates: this
// script draws its line from the two ends as they are now. A look is a class on a thing, with its rule in the page.
//
// This script moves the camera (../stage.js: a drag or the wheel moves, a pinch zooms, the view rests in the
// address) and draws the arrows. A reader gets only this. With the pencil on, it loads the editor (editor.js), whose
// changes are the canvas's own edits (the page's api.js: add, change, delete, add_image), the same ones that agents
// call. In Erga the pencil is Erga's (window.ergaEditor) and Erga makes the edits. On a plain server the canvas has
// a pencil of its own, makes the edits itself, and keeps the drawing in the browser (local.js).
// Nothing of the editor is in the page's source: what this script and the editor draw is in elements of their own,
// beside the page's <body> (which holds only what the source has). The arrows' lines are in a layer under the body:
// the body is clear (this script sees to it), and the page's ground is on <html>.

import { esc, followsLink } from "../local.js";
import { createStage } from "../stage.js";

const NS = "http://www.w3.org/2000/svg";
const POINT = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;
const html = document.documentElement;
/** The canvas's element. Erga may put a new one in its place (an edit that changes it whole): canvas() has the one in the page. */
let root = document.querySelector(".canvas");
const center = (r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

/** Erga shows the page (its viewer, its editor, a published site): then Erga says who edits, and saves. */
const hosted = !!(window.ergaEditor || window.ergaLLM || document.querySelector("script[data-erga], erga-controls"));
// The canvas has an editor of its own, and no other: Erga's text editor stays away (it is never loaded).
window.ergaEditor?.register();

// --- An arrow's line ------------------------------------------------------------------------------------------------
/** Where the line from r's middle towards q leaves r. */
function clip(r, q) {
  const c = center(r),
    dx = q.x - c.x,
    dy = q.y - c.y;
  if (!r.w || !r.h || (!dx && !dy)) return [c.x, c.y];
  const t = Math.min(dx ? r.w / 2 / Math.abs(dx) : Infinity, dy ? r.h / 2 / Math.abs(dy) : Infinity);
  return t >= 1 ? [c.x, c.y] : [c.x + dx * t, c.y + dy * t];
}
/** An arrow's points from A to B: a straight line when the two are in line or an end is a point, else one bend. */
export function route(A, B) {
  const ac = center(A),
    bc = center(B);
  if (!A.w || !B.w) return [clip(A, bc), clip(B, ac)];
  const gx = Math.max(B.x - (A.x + A.w), A.x - (B.x + B.w)),
    gy = Math.max(B.y - (A.y + A.h), A.y - (B.y + B.h));
  if (gx < 0 && gy < 0) return [clip(A, bc), clip(B, ac)];
  if (gx >= gy) {
    const right = bc.x >= ac.x,
      x1 = right ? A.x + A.w : A.x,
      x2 = right ? B.x : B.x + B.w;
    const lo = Math.max(A.y, B.y),
      hi = Math.min(A.y + A.h, B.y + B.h);
    if (Math.abs(ac.y - bc.y) < 1 || hi - lo > Math.min(A.h, B.h) * 0.5) {
      const y = Math.abs(ac.y - bc.y) < 1 ? ac.y : (lo + hi) / 2;
      return [
        [x1, y],
        [x2, y],
      ];
    }
    const mx = (x1 + x2) / 2;
    return [
      [x1, ac.y],
      [mx, ac.y],
      [mx, bc.y],
      [x2, bc.y],
    ];
  }
  const down = bc.y >= ac.y,
    y1 = down ? A.y + A.h : A.y,
    y2 = down ? B.y : B.y + B.h;
  const lo = Math.max(A.x, B.x),
    hi = Math.min(A.x + A.w, B.x + B.w);
  if (Math.abs(ac.x - bc.x) < 1 || hi - lo > Math.min(A.w, B.w) * 0.5) {
    const x = Math.abs(ac.x - bc.x) < 1 ? ac.x : (lo + hi) / 2;
    return [
      [x, y1],
      [x, y2],
    ];
  }
  const my = (y1 + y2) / 2;
  return [
    [ac.x, y1],
    [ac.x, my],
    [bc.x, my],
    [bc.x, y2],
  ];
}
const f1 = (n) => +n.toFixed(1);
/** The points as a path with round corners, and the head at the last one. */
function pathOf(pts) {
  const p = pts.map((q) => [...q]),
    n = p.length,
    e = p[n - 1],
    b = p[n - 2];
  const len = Math.hypot(e[0] - b[0], e[1] - b[1]) || 1,
    ux = (e[0] - b[0]) / len,
    uy = (e[1] - b[1]) / len;
  const head = `M${f1(e[0])} ${f1(e[1])}L${f1(e[0] - ux * 10 - uy * 4.5)} ${f1(e[1] - uy * 10 + ux * 4.5)}L${f1(e[0] - ux * 10 + uy * 4.5)} ${f1(e[1] - uy * 10 - ux * 4.5)}Z`;
  if (len > 8) p[n - 1] = [e[0] - ux * 6, e[1] - uy * 6];
  let d = `M${f1(p[0][0])} ${f1(p[0][1])}`;
  for (let i = 1; i < n - 1; i++) {
    const [px, py] = p[i - 1],
      [x, y] = p[i],
      [nx, ny] = p[i + 1];
    const l1 = Math.hypot(x - px, y - py),
      l2 = Math.hypot(nx - x, ny - y),
      r = Math.min(9, l1 / 2, l2 / 2);
    if (r < 0.5) {
      d += `L${f1(x)} ${f1(y)}`;
      continue;
    }
    d += `L${f1(x - ((x - px) / l1) * r)} ${f1(y - ((y - py) / l1) * r)}Q${f1(x)} ${f1(y)} ${f1(x + ((nx - x) / l2) * r)} ${f1(y + ((ny - y) / l2) * r)}`;
  }
  return { d: `${d}L${f1(p[n - 1][0])} ${f1(p[n - 1][1])}`, head };
}
/** The points moved `d` px to one side of the way they go (the same side all along). */
function aside(pts, d) {
  const n = pts.slice(1).map((q, i) => {
    const dx = q[0] - pts[i][0],
      dy = q[1] - pts[i][1],
      l = Math.hypot(dx, dy) || 1;
    return [(-dy / l) * d, (dx / l) * d];
  });
  return pts.map((p, i) => {
    const a = n[i - 1],
      b = n[i];
    const v = a && b ? [a[0] + b[0], a[1] + b[1]] : (a ?? b);
    return [p[0] + v[0], p[1] + v[1]];
  });
}
/** The middle of the path, by length: where the label sits. */
export function middle(pts) {
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  let left = total / 2;
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (left <= l && l > 0) {
      const k = left / l;
      return { x: pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * k, y: pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * k };
    }
    left -= l;
  }
  return { x: pts[0][0], y: pts[0][1] };
}

// --- The canvas -----------------------------------------------------------------------------------------------------
/** What a child of the canvas is. */
const kind = (el) =>
  el.classList.contains("arrow")
    ? "arrow"
    : el.classList.contains("box")
      ? "box"
      : el.classList.contains("text")
        ? "text"
        : el.localName == "img"
          ? "image"
          : "other";
/** A thing's rectangle on the canvas. */
const rect = (el) => ({ x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight });
const kids = () => (root ? [...canvas().children] : []);
const things = () => kids().filter((el) => kind(el) != "arrow");
const arrows = () => kids().filter((el) => kind(el) == "arrow");
/** An arrow's end: the thing it names (its rectangle), or a point. */
function endOf(v, byId, self) {
  const m = POINT.exec(v ?? "");
  if (m) return { x: +m[1], y: +m[2], w: 0, h: 0 };
  const el = v ? byId.get(v) : null;
  return el && el != self && kind(el) != "arrow" ? rect(el) : null;
}
/** An arrow's points, from its two ends as they are now; null if an end is missing. */
function pointsOf(el, byId = new Map(kids().map((k) => [k.id, k]))) {
  const a = endOf(el.dataset.from, byId, el),
    b = endOf(el.dataset.to, byId, el);
  return a && b ? route(a, b) : null;
}

/** Hears that the page has a new element for the canvas. */
let adopted = () => {};
function canvas() {
  if (!root.isConnected) {
    const now = document.querySelector(".canvas");
    if (now && now != root) (root = now), adopted();
  }
  return root;
}

/** The canvas as the editor and the plain server's saver use it. */
export const C = {
  get root() {
    return canvas();
  },
  hosted,
  kind,
  rect,
  kids,
  things,
  arrows,
  pointsOf,
  middle,
  /** The arrows drawn as selected (their elements), and one being drawn ({ from, to }: rectangles). */
  selected: new Set(),
  draft: null,
  /** Each arrow that has a line, with its points: as last drawn. */
  lines: [],
  /** Heard after each draw. */
  drawn: new Set(),
  /** A label is being typed in. */
  typing: false,
};

/** A document that shows nothing: a copy made in it loads no image again. */
const inert = document.implementation.createHTMLDocument("");
/** A thing (or the whole canvas) as the page's source has it: a copy without what the scripts drew on it. */
C.clean = (el = canvas()) => {
  const copy = inert.importNode(el, true);
  for (const e of [copy, ...copy.querySelectorAll("*")]) {
    if (e.hasAttribute("data-draft")) {
      e.remove();
      continue;
    }
    e.removeAttribute("contenteditable");
    // (The editor lets the keys reach each thing: that is not the source's.)
    if (e.getAttribute("tabindex") == "0" && (e == copy ? el != root : e.parentNode == copy)) e.removeAttribute("tabindex");
    if (e == copy && el == root) e.style.removeProperty("transform");
    if (e.classList.contains("arrow")) for (const p of ["left", "top", "display"]) e.style.removeProperty(p);
    // (A style as the page's own edits write it: none when it is empty, and no ";" after its last part.)
    const style = e.getAttribute("style");
    if (style === "") e.removeAttribute("style");
    else if (style && /;\s*$/.test(style)) e.setAttribute("style", style.replace(/;\s*$/, ""));
  }
  return copy;
};

if (root) start();

async function start() {
  // What this script draws: the arrows' lines under the canvas (in a layer as large as the window, which cuts off what
  // goes past its edges), and the controls over it.
  const under = document.createElement("div");
  under.className = "canvas-under";
  under.style.cssText = `position: fixed; inset: 0; overflow: ${CSS.supports("overflow", "clip") ? "clip" : "hidden"}; pointer-events: none;`;
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", "canvas-arrows");
  svg.setAttribute("aria-hidden", "true");
  under.append(svg);
  html.insertBefore(under, document.body);
  // The lines show through the body: it has no ground of its own. A page that gave its ground to the body only
  // (as other pages do) has it on <html> now.
  const clear = (c) => /^(transparent|rgba\([^)]*,\s*0\))$/.test(c);
  const ground = getComputedStyle(document.body).backgroundColor,
    through = document.createElement("style");
  through.dataset.canvas = "";
  through.textContent = `${clear(getComputedStyle(html).backgroundColor) && !clear(ground) ? `html { background: ${ground}; } ` : ""}body { background: none !important; } @page { size: landscape; margin: 0.4in; } @media print { .canvas-ui { display: none !important; } html, body, .canvas-under { print-color-adjust: exact; -webkit-print-color-adjust: exact; } .canvas, .canvas-arrows { left: 50% !important; top: 50% !important; } }`;
  document.head.append(through);
  const host = document.createElement("div");
  host.className = "canvas-ui";
  host.style.cssText = "position: fixed; inset: 0; z-index: 10; pointer-events: none;";
  html.append(host);
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `<style>
:host { --it: var(--erga-inset-top, 0px); --ir: var(--erga-inset-right, 0px); --ib: var(--erga-inset-bottom, 0px); --il: var(--erga-inset-left, 0px);
  font: 14px/1.4 var(--erga-ui, system-ui, sans-serif); color: var(--erga-ink, #1c1c1f); }
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
.hint { position: absolute; left: var(--il); right: var(--ir); top: 44%; transform: translateY(-50%); margin: 0; padding: 0 28px; text-align: center;
  color: var(--erga-soft, #6b6b73); font-size: 15px; line-height: 1.7; text-wrap: balance; }
.hint kbd { font: 500 12px/1 inherit; font-family: inherit; padding: 2px 6px; border-radius: 5px; background: var(--erga-hover); color: var(--erga-ink);
  box-shadow: inset 0 0 0 0.5px var(--erga-line); }
.own { position: absolute; top: calc(12px + var(--it) + env(safe-area-inset-top, 0px)); right: calc(12px + var(--ir) + env(safe-area-inset-right, 0px));
  display: flex; gap: 2px; padding: 3px; pointer-events: auto; }
.own .erga-btn[aria-pressed="true"] { background: var(--erga-hover); }
</style><p class="hint" hidden></p>`;
  /** Erga's look for the controls in the shadow root (the page's own link does not reach them): one link, when the first control comes. Answers when it has come. */
  let look = null;
  C.look = () =>
    (look ??= new Promise((done) => {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = new URL("../erga.css", import.meta.url).href;
      link.addEventListener("load", done);
      link.addEventListener("error", done);
      shadow.prepend(link);
    }));
  const hintEl = shadow.querySelector(".hint");
  Object.assign(C, { under, shadow });

  /** A press, a scroll or a key that is not the canvas's: Erga's own controls on the page, a field, a label being typed. */
  C.foreign = (e) => {
    // At the window a wheel over any part of our tools targets their host. Erga's bars have their own hosts.
    if (e.type == "wheel" && e.target == host) return false;
    const path = e.composedPath?.() ?? [];
    const t = path[0];
    if (!(t instanceof Element)) return false;
    if (path.some((n) => n instanceof Element && (n.localName.startsWith("erga-") || n.hasAttribute("data-erga")))) return true;
    if (t.closest("button, input, textarea, select, label, [data-erga-text]")) return true;
    // (The canvas's own bars, between their buttons too.)
    if (path.some((n) => n instanceof Element && n.matches(".tools, .selbar, .own, .back"))) return true;
    // The stage captures the pointer for drags. Leave link presses on the original target.
    if (!html.classList.contains("canvas-edit") && t.closest("a[href]")) return true;
    if ((e.type == "pointerdown" || e.type == "mousedown") && followsLink(e)) return true;
    const own = t.closest("[contenteditable]");
    return !!own && own.getAttribute("contenteditable") != "false" && own != document.body;
  };
  // (In Erga, the stage is the page's zoom: Erga's zoom keys zoom the camera, and "fit" shows the whole drawing.)
  const stage = createStage([svg, root], { ignore: C.foreign, whole: () => C.whole() });
  C.stage = stage;
  adopted = () => stage.setLayers([svg, root]);
  // A press on the canvas never starts a selection of text, puts a caret, or drags an image as a file.
  addEventListener(
    "mousedown",
    (e) => {
      if (C.foreign(e)) return;
      e.preventDefault();
      window.focus();
    },
    true
  );
  addEventListener("dragstart", (e) => !C.foreign(e) && e.preventDefault(), true);

  // On a plain server the canvas saves for itself: the drawing as this browser left it comes back first.
  let localEdit = false,
    ownControls = null;
  if (!hosted) {
    try {
      const [local, controls] = await Promise.all([import("./local.js"), import("../controls.js")]);
      C.local = local.default(C);
      ownControls = controls;
      C.local.restore();
      localEdit = C.local.editing();
    } catch (e) {
      // (Without them the page is a reader's: it shows the drawing, and has no pencil.)
      console.warn(`canvas: the page's own pencil did not load: ${e.message}`);
    }
  }
  /** Makes one of the canvas's own edits (api.js): Erga does, or the canvas itself. Answers whether it was made. */
  C.call = async (edit, input) => {
    if (!hosted) return C.local.call(edit, input);
    const r = await window.ergaEditor.call(edit, input);
    // (Erga puts the focus in the page's text after an edit. The canvas has none: with the focus off the text, the
    // keys are the canvas's, and a phone opens no keyboard.)
    if (!C.typing && document.activeElement == document.body) document.body.blur();
    return !!r?.ok;
  };

  // --- Drawing the arrows -------------------------------------------------------------------------------------------
  let queued = false,
    last = "";
  function draw() {
    queued = false;
    const all = kids(),
      byId = new Map(all.map((k) => [k.id, k]));
    // (All the reads first, then the writes.)
    const rows = all.filter((el) => kind(el) == "arrow").map((el) => ({ el, pts: pointsOf(el, byId) }));
    // Two arrows between the same two things, one each way, run side by side, each with its label on its own side.
    const ways = new Set(rows.filter((r) => r.pts).map((r) => `${r.el.dataset.from}>${r.el.dataset.to}`));
    for (const r of rows) {
      const twin = r.pts && !POINT.test(r.el.dataset.from) && ways.has(`${r.el.dataset.to}>${r.el.dataset.from}`);
      r.at = r.pts && middle(twin ? aside(r.pts, 16) : r.pts);
      if (twin) r.pts = aside(r.pts, 6);
    }
    let out = "";
    const one = (pts, cls) => {
      const { d, head } = pathOf(pts);
      out += `<g class="${esc(cls)}"><path class="line" d="${d}"/><path class="head" d="${head}"/></g>`;
    };
    C.lines = rows.filter((r) => r.pts);
    for (const { el, pts, at: m } of rows) {
      // (An arrow that names a thing the canvas does not have has no line, and its label has no place.)
      const lost = pts ? "" : "none";
      if (el.style.display != lost) el.style.display = lost;
      if (!pts) continue;
      one(pts, `${el.className}${C.selected.has(el) ? " on" : ""}`);
      const x = `${f1(m.x)}px`,
        y = `${f1(m.y)}px`;
      if (el.style.left != x) el.style.left = x;
      if (el.style.top != y) el.style.top = y;
    }
    if (C.draft) one(route(C.draft.from, C.draft.to), "arrow draft");
    if (out != last) svg.innerHTML = last = out;
    hint();
    for (const f of C.drawn) f();
  }
  C.draw = () => {
    if (!queued) requestAnimationFrame(draw);
    queued = true;
  };
  // Each change in the canvas draws the arrows again. (Not the camera's own move, which changes the canvas's transform.)
  new MutationObserver((list) => {
    const was = root,
      now = canvas();
    if (now != was || list.some((m) => now.contains(m.target) && (m.target != now || m.type != "attributes"))) C.draw();
  }).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
  // An image that has its size now: the first view shows the whole drawing. Only until the person does something.
  let untouched = true;
  for (const type of ["pointerdown", "keydown", "wheel"])
    addEventListener(type, () => (untouched = false), { capture: true, passive: true });
  document.addEventListener("load", (e) => root.contains(e.target) && (C.draw(), untouched && !stage.moved && stage.open(C.all())), true);
  document.fonts?.ready.then(C.draw);

  // --- Who edits ----------------------------------------------------------------------------------------------------
  const editing = () => (hosted ? !!window.ergaEditor?.editing : localEdit);
  let editor = null,
    loading = null;
  async function sync() {
    const on = editing();
    html.classList.toggle("canvas-edit", on);
    if (on && !editor) {
      const made = await (loading ??= import("./editor.js"));
      if (editing() && !editor) editor = made.default(C);
    } else if (!on && editor) {
      editor.stop();
      editor = null;
    }
    hint();
  }
  /** One line on an empty canvas. The editor's own line is in its place while it is on. */
  function hint() {
    const empty = !canvas().children.length,
      on = editing();
    hintEl.hidden = !empty || !!editor;
    const text = on
      ? ""
      : hosted
        ? window.ergaEditor
          ? "This canvas is empty. Turn on the pencil to draw on it."
          : "This canvas is empty."
        : "This canvas is empty. Press the pencil to draw on it.";
    if (hintEl.textContent != text) hintEl.textContent = text;
  }
  if (hosted) {
    addEventListener("erga-editing", sync);
    new MutationObserver(sync).observe(html, { attributes: true, attributeFilter: ["data-erga-editing"] });
  } else if (C.local) {
    // The plain server's pencil, and a copy of the page to keep.
    const { button, icons } = ownControls;
    const own = document.createElement("div");
    own.className = "own erga-glass";
    const save = button({ icon: icons.download, name: "Download a copy of this page" }).el,
      pencil = button({ icon: icons.pencil, name: "Edit", pressed: false }).el;
    save.dataset.do = "save";
    pencil.dataset.do = "edit";
    own.append(save, pencil);
    own.hidden = true;
    C.look().then(() => (own.hidden = false));
    shadow.append(own);
    const show = () => {
      pencil.setAttribute("aria-pressed", String(localEdit));
      save.hidden = !localEdit;
    };
    pencil.addEventListener("click", (e) => {
      // (After a click by a pointer, the keys are the canvas's again: Space and Enter do not press the button.)
      if (e.detail) pencil.blur();
      localEdit = !localEdit;
      C.local.editing(localEdit);
      show();
      sync();
    });
    save.addEventListener("click", (e) => {
      if (e.detail) save.blur();
      C.local.download();
    });
    show();
  }

  // --- Erga's hooks -------------------------------------------------------------------------------------------------
  const around = (rs) => {
    const x = Math.min(...rs.map((r) => r.x)),
      y = Math.min(...rs.map((r) => r.y));
    return { x, y, w: Math.max(...rs.map((r) => r.x + r.w)) - x, h: Math.max(...rs.map((r) => r.y + r.h)) - y };
  };
  /**
   * The drawing, as a rectangle of the canvas; null if the canvas is empty. Things too far apart to show together at
   * the smallest zoom (one that an agent put a long way off): the ones around the middle one.
   */
  C.all = () => {
    const rs = things()
      .map(rect)
      .filter((r) => r.w || r.h);
    if (!rs.length) return null;
    const all = around(rs),
      v = stage.view(),
      s = stage.fit(all, 0).s;
    if (all.w * s <= v.w + 1 && all.h * s <= v.h + 1) return all;
    const mid = (list) => list.sort((a, b) => a - b)[list.length >> 1],
      m = { x: mid(rs.map((r) => center(r).x)), y: mid(rs.map((r) => center(r).y)) },
      off = (r) => Math.max(Math.abs(center(r).x - m.x) / v.w, Math.abs(center(r).y - m.y) / v.h);
    const near = rs.filter((r) => off(r) <= 0.5 / s);
    return around(near.length ? near : [rs.reduce((a, b) => (off(b) < off(a) ? b : a))]);
  };
  /** The camera that shows all of the drawing. */
  C.whole = () => {
    const b = C.all();
    return b ? stage.fit(b) : stage.home();
  };
  // The keys move the camera too: the arrows, + and -, and 0 (or Shift and 1) for the whole drawing. In Erga, the
  // zoom keys with Ctrl or Cmd are Erga's own, which zoom the camera (stage.js, window.ergaZoom); on a plain server they do it here.
  addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.altKey || C.typing || C.foreign(e)) return;
    const mod = e.metaKey || e.ctrlKey,
      k = e.key,
      v = stage.view(),
      by = e.shiftKey ? 240 : 60;
    const pan = { ArrowLeft: [by, 0], ArrowRight: [-by, 0], ArrowUp: [0, by], ArrowDown: [0, -by] }[k];
    if (mod && hosted) return;
    if (pan && !mod) stage.glide({ ...stage.cam, x: stage.cam.x + pan[0], y: stage.cam.y + pan[1] }, 120);
    else if (k == "=" || k == "+") stage.glide(stage.zoomed(v.cx, v.cy, 1.25), 160);
    else if (k == "-" || k == "_") stage.glide(stage.zoomed(v.cx, v.cy, 0.8), 160);
    else if (k == "0" && mod) stage.glide(stage.zoomed(v.cx, v.cy, 1 / stage.cam.s), 160);
    else if (k == "0" || k == "!" || (k == "1" && e.shiftKey)) stage.glide(C.whole());
    else return;
    e.preventDefault();
  });
  // Where a dropped image lands: Erga asks while files are dragged over the page, and at the drop. It draws the box
  // and makes the edit (api.js, add_image). Other files: Erga's own rule.
  window.ergaDrop = ({ x, y, files, final }) => {
    if (!editing() || !files.length || files.some((f) => f.kind != "image")) return null;
    // (An image's size is not known while it is dragged, and some have none: then 3 to 2.)
    const f = files[0],
      s = stage.cam.s,
      most = Math.round(Math.min(320, (innerWidth * 0.6) / s)),
      sized = f.width > 0 && f.height > 0;
    const w = Math.max(1, Math.min(sized ? f.width : most, most)),
      h = sized ? (w * f.height) / f.width : (w * 2) / 3,
      p = stage.toWorld({ x, y });
    if (final) C.dropped?.(files.length);
    return {
      box: { x: x - (w * s) / 2, y: y - (h * s) / 2, width: w * s, height: h * s },
      label: `on the canvas, at ${Math.round(s * 100)}%`,
      edit: "add_image",
      // (Each image of the drop gets its own size, around this point: api.js, add_image.)
      input: { cx: Math.round(p.x), cy: Math.round(p.y), max: most },
    };
  };

  let printCam = null;
  addEventListener("beforeprint", () => {
    if (!printCam) printCam = { ...stage.cam };
    const rs = things()
      .map(rect)
      .filter((r) => r.w || r.h);
    if (!rs.length) return;
    const b = around(rs),
      // Fits inside both US Letter (979×739 px) and A4 (1045×717 px) landscape with 0.4in margins.
      s = Math.min(1, 920 / Math.max(1, b.w), 660 / Math.max(1, b.h));
    stage.set({ x: -(b.x + b.w / 2) * s, y: -(b.y + b.h / 2) * s, s });
    draw();
  });
  addEventListener("afterprint", () => {
    if (!printCam) return;
    stage.set(printCam);
    printCam = null;
  });

  stage.open(C.all());
  draw();
  sync();
}
