// canvas/editor.js: the canvas's editor, which canvas.js loads with the pencil: the tools, and the hands on the things.
// Seven tools at the bottom of the window (select, box, text, arrow, image, undo, redo). On the things themselves: a
// drag moves, a corner resizes, a blue dot beside a thing pulls an arrow out of it, a double click writes.
// Each change is one call of the canvas's own edits (the page's api.js: add, change, delete), made when the gesture
// ends: one step of undo. While a gesture goes on, the editor shows it on the page's own elements, and puts them back
// as the source has them just before the call. What it draws (handles, guides, the tools) is in its own elements, in
// a shadow root (editor-ui.js), so nothing of the editor gets into the page's source.
// Trap: in Erga's editor the page shows its source. Never leave a change on the canvas's elements that no edit made.

import { createEdits } from "./editor-edits.js";
import { createUi } from "./editor-ui.js";
import { dropFiles, followsLink } from "../local.js";
import { away, bounds, center, inside, overlap, resize, snapMove, stretch } from "../place.js";

const POINT = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;
const WRITES = ["box", "text", "arrow"];
const pt = (e) => ({ x: e.clientX, y: e.clientY });
/** Starts the editor on the canvas `C` (canvas.js); answers what stops it. */
export default function start(C) {
  const { stage, shadow } = C;
  const html = document.documentElement;
  const stops = [];
  const on = (target, type, f, opts) => {
    target.addEventListener(type, f, opts);
    stops.push(() => target.removeEventListener(type, f, opts));
  };

  const U = createUi(C),
    ui = U.el;
  stops.push(U.remove);

  // --- State --------------------------------------------------------------------------------------------------------
  /** The selection: each thing by its id (or its place, "@3", if it has none). */
  let sel = [],
    tool = "select",
    /** The label that is typed in. */
    editing = null,
    hover = null,
    drag = null,
    /** What a gesture shows: guides, a selection box, the thing an arrow would join. */
    fx = {},
    spaceDown = false,
    coarse = matchMedia("(pointer: coarse)").matches,
    lastTap = { t: 0, key: "" },
    pasting = 0,
    dropping = null,
    stopped = false;
  const narrow = () => innerWidth < 520;
  const DEF = () => (narrow() ? { w: 130, h: 50 } : { w: 150, h: 64 });
  const kids = C.kids;
  /** The canvas's edits, in turn, with their undo. */
  const X = createEdits(C, { sel: () => sel, select: (refs) => (sel = refs), busy: () => !!(editing || drag), paint });
  const { refOf, elOf, isThing, real, taken, fresh, inTurn, add, change, del } = X;
  const selEls = () => sel.map(elOf).filter(Boolean);
  /** The top thing under a point of the canvas. */
  const under = (w, skip) =>
    C.things()
      .reverse()
      .find((t) => t != skip && real(t) && t.offsetWidth && inside(C.rect(t), w));
  C.say = U.say;

  // --- Writing ------------------------------------------------------------------------------------------------------
  /** A label's nodes as they are, to put the same ones back: the page shows its source again when the typing ends. */
  const snap = (node) => ({ node, data: node.nodeType == 3 ? node.data : null, kids: [...node.childNodes].map(snap) });
  function unsnap(s) {
    if (s.data != null) s.node.data = s.data;
    else s.node.replaceChildren(...s.kids.map((k) => (unsnap(k), k.node)));
  }
  /** Keeps a thing clear of the window's edges and of a phone's keyboard. */
  function keepInView(el) {
    const vv = window.visualViewport,
      r = el.getBoundingClientRect(),
      v = stage.view();
    const top = Math.max(v.y, vv?.offsetTop ?? 0) + 12,
      bottom = Math.min(v.y + v.h, vv ? vv.offsetTop + vv.height : innerHeight) - (narrow() ? 20 : 76);
    let dy = r.bottom > bottom ? bottom - r.bottom : 0;
    if (r.top + dy < top) dy = top - r.top;
    let dx = r.right > v.x + v.w - 12 ? v.x + v.w - 12 - r.right : 0;
    if (r.left + dx < v.x + 12) dx = v.x + 12 - r.left;
    if (dx || dy) stage.panBy(dx, dy);
  }
  /**
   * A phone's browser zooms the page in on a small text that takes the caret, and the canvas has its own zoom. So
   * while a label is typed after a touch, the page's zoom is held (in its viewport's settings), and then let go.
   */
  const viewport = document.querySelector('meta[name="viewport"]');
  let viewportWas = null;
  function holdZoom(on) {
    if (on && coarse && viewport && viewportWas == null)
      (viewportWas = viewport.content), (viewport.content = `${viewportWas}, maximum-scale=1`);
    else if (!on && viewportWas != null) (viewport.content = viewportWas), (viewportWas = null);
  }
  /** Starts to type in a thing's label: a box's name, a text, an arrow's label. `draft`: a new text, not in the source yet. */
  function edit(el, draft = false, born = null) {
    if (editing) stopEdit();
    if (!el?.isConnected) return;
    const k = C.kind(el);
    const label = k == "box" ? (el.querySelector(":scope > p") ?? el) : WRITES.includes(k) ? el : null;
    if (!label) return;
    editing = {
      el,
      label,
      draft,
      kind: k,
      ref: draft ? null : refOf(el),
      snap: snap(label),
      text: label.innerText,
      focus: document.activeElement == el,
      style: el.getAttribute("style"),
      height: el.offsetHeight,
      /** The step that made this thing just now (a new box): its name becomes a part of that step. */
      born,
      /** A key of the person's is changing the label (from its beforeinput to the task after its input). */
      own: false,
    };
    // Somebody else (or the agent) may write this text meanwhile. The page shows theirs, as the source has it now:
    // that is the text to go back to, and the editor says so.
    const mine = editing;
    mine.watch = new MutationObserver(() => {
      if (editing != mine || mine.own) return;
      mine.snap = snap(label);
      mine.text = label.innerText;
      C.say?.("Somebody else changed this text while you typed in it.");
    });
    mine.watch.observe(label, { childList: true, characterData: true, subtree: true });
    sel = draft ? [] : [editing.ref];
    // A box grows with its name while it is typed.
    if (k == "box") (el.style.minHeight = `${el.offsetHeight}px`), (el.style.height = "auto");
    label.setAttribute("contenteditable", "plaintext-only");
    if (label.contentEditable != "plaintext-only") label.setAttribute("contenteditable", "true");
    C.typing = true;
    holdZoom(true);
    label.focus({ preventScroll: true });
    const r = document.createRange();
    r.selectNodeContents(label);
    const s = getSelection();
    s.removeAllRanges();
    s.addRange(r);
    keepInView(el);
    paint();
  }
  /**
   * Ends the typing. The page shows its source again at once; what was typed becomes the thing's text in one edit,
   * in its turn. `keep` false (Escape): what was typed is dropped. A text with nothing in it goes.
   */
  function stopEdit(keep = true) {
    const ed = editing;
    if (!ed) return;
    editing = null;
    ed.watch.disconnect();
    C.typing = false;
    const text = ed.label.innerText
      .replace(/\u00a0/g, " ")
      .replace(/\r/g, "")
      .trim();
    // A box that grew to hold its name keeps that height.
    const height = ed.kind == "box" && ed.el.offsetHeight > ed.height ? ed.el.offsetHeight : null;
    ed.label.removeAttribute("contenteditable");
    if (document.activeElement == ed.label) ed.label.blur();
    getSelection()?.removeAllRanges();
    holdZoom(false);
    if (ed.draft) {
      const x = ed.el.offsetLeft,
        y = ed.el.offsetTop;
      ed.el.remove();
      if (keep && text) inTurn(() => add([{ kind: "text", x, y, text }]).then(paint));
      return paint();
    }
    if (ed.style == null) ed.el.removeAttribute("style");
    else ed.el.setAttribute("style", ed.style);
    unsnap(ed.snap);
    if (keep && text != ed.text.trim()) inTurn(() => write(ed, text, height));
    // (With nothing to write, the keys stay on the thing that had them.)
    else if (ed.focus && ed.el.isConnected) ed.el.focus({ preventScroll: true });
    paint();
  }
  /** A thing's new text, as one edit. */
  async function write(ed, text, height) {
    const el = ed.el.isConnected ? ed.el : elOf(ed.ref);
    if (!el) return;
    const ref = refOf(el);
    if (!text && ed.kind == "text") return del([ref]);
    const id = el.id || fresh(ed.kind),
      was = C.clean(el),
      now = { text, ...(height ? { height } : {}) };
    was.id = id;
    const call = ["change", { things: [{ id: ref, ...(el.id ? {} : { name: id }), ...now }] }];
    // (The name of a box that was made just now: one step with the box.)
    const ok =
      ed.born && X.last() == ed.born
        ? await X.amend(ed.born, call, now)
        : await X.act(call, ["change", { things: [{ id, html: was.outerHTML }] }], ["change", { things: [{ id, ...now }] }]);
    if (ok) sel = [id];
    // (The keys stay on the thing that had them.)
    if (ed.focus && document.activeElement == document.body) reach(), elOf(id)?.focus({ preventScroll: true });
    paint();
  }
  /** A new text at a point of the canvas, to type in. It goes into the source when the typing ends. */
  function newText(w) {
    const p = document.createElement("p");
    p.className = "text";
    p.dataset.draft = "";
    p.style.left = `${Math.round(w.x - 4)}px`;
    p.style.top = `${Math.round(w.y - 10)}px`;
    C.root.append(p);
    setTool("select");
    edit(p, true);
  }
  on(document, "focusout", (e) => editing && e.target == editing.label && stopEdit());
  // The person's own keys change the label between these two events (the change is heard just after the second, before
  // any other task): any other change of it is somebody else's. (A key that changes nothing has no second event.)
  on(
    document,
    "beforeinput",
    (e) => {
      const ed = editing;
      if (!ed || e.target != ed.label) return;
      ed.own = true;
      setTimeout(() => (ed.own = false));
    },
    true
  );
  on(document, "input", (e) => {
    const ed = editing;
    if (ed && e.target == ed.label) queueMicrotask(() => (ed.own = false));
  });
  // Each thing can have the keys (Tab): the one that has them is the selection.
  const reached = new Set();
  function reach() {
    for (const k of kids())
      if (real(k) && !k.hasAttribute("tabindex") && (isThing(k) || C.lines.some((l) => l.el == k)))
        k.setAttribute("tabindex", "0"), reached.add(k);
  }
  on(document, "focusin", (e) => {
    const el = e.target;
    if (editing || drag || el.parentNode != C.root || !real(el) || !el.matches(":focus-visible")) return;
    sel = [refOf(el)];
    keepInView(el);
    paint();
  });
  stops.push(() => {
    for (const k of reached) if (k.getAttribute("tabindex") == "0") k.removeAttribute("tabindex");
  });
  // (A browser without plain-text editing would paste the clipboard's markup.)
  on(document, "paste", (e) => {
    if (!editing || e.target != editing.label || editing.label.contentEditable == "plaintext-only") return;
    e.preventDefault();
    const ed = editing;
    ed.own = true;
    setTimeout(() => (ed.own = false));
    document.execCommand("insertText", false, e.clipboardData?.getData("text/plain") ?? "");
  });
  if (window.visualViewport) on(visualViewport, "resize", () => editing && keepInView(editing.el));

  // --- Joining ------------------------------------------------------------------------------------------------------
  /** An arrow's end as the edit takes it: a thing's id (one for a thing that has none goes in `names`), or a point. */
  function endRef(end, names, used) {
    if (!(end instanceof Element)) return `${Math.round(end.x)},${Math.round(end.y)}`;
    if (end.id) return end.id;
    const ref = refOf(end);
    names[ref] ??= fresh(C.kind(end), used);
    return ref;
  }
  /** An arrow from a thing (or a point) to another. Two things have one arrow each way. */
  async function join(from, to) {
    if (from == to) return;
    const same = C.arrows().find(
      (a) => from instanceof Element && to instanceof Element && from.id && a.dataset.from == from.id && a.dataset.to == to.id
    );
    if (same) return void (sel = [refOf(same)]);
    const used = taken(),
      names = {};
    const thing = { kind: "arrow", from: endRef(from, names, used), to: endRef(to, names, used) };
    const made = await add([thing], Object.keys(names).length ? names : null);
    if (made) sel = made.map(refOf);
  }
  /** A new box with an arrow to it from `from`, as one edit; with keys at hand, it takes its name at once. */
  async function branch(from, r, keys) {
    const used = taken(),
      names = {},
      b = fresh("box", used);
    const things = [
      { kind: "box", id: b, x: r.x, y: r.y, width: r.w, height: r.h },
      { kind: "arrow", from: endRef(from, names, used), to: b },
    ];
    const made = await add(things, Object.keys(names).length ? names : null);
    const box = made?.find(isThing);
    if (box) keepInView(box), keys && edit(box, false, X.last());
    paint();
  }
  /** Where a new box goes, one step from a thing on a side: clear of the others. */
  function beside(from, side) {
    const o = C.rect(from),
      d = C.kind(from) == "box" ? { w: o.w, h: o.h } : DEF(),
      gap = narrow() ? 64 : 90,
      c = center(o);
    let x = side == "r" ? o.x + o.w + gap : side == "l" ? o.x - gap - d.w : c.x - d.w / 2,
      y = side == "b" ? o.y + o.h + gap : side == "t" ? o.y - gap - d.h : c.y - d.h / 2;
    const others = C.things().map(C.rect);
    for (let i = 0; i < 12 && others.some((q) => overlap(q, { x, y, w: d.w, h: d.h })); i++) {
      if (side == "r" || side == "l") y += d.h + 24;
      else x += d.w + 24;
    }
    return { x, y, w: d.w, h: d.h };
  }

  // --- Images -------------------------------------------------------------------------------------------------------
  const viewMiddle = () => ({ x: stage.view().cx, y: stage.view().cy - 20 });
  /**
   * Where a new thing goes that comes with no pointer (a picked or pasted image, pasted words, a tool's Enter): a
   * point of the window near the view's middle with nothing under a thing of `w` by `h` px of the canvas there; the
   * middle itself if the view is full.
   */
  function clearSpot(w, h) {
    const v = stage.view(),
      s = stage.cam.s,
      mid = viewMiddle(),
      half = { w: (w * s) / 2 + 12, h: (h * s) / 2 + 12 };
    const others = C.things().map((t) => {
      const r = C.rect(t),
        a = stage.toScreen(r);
      return { x: a.x, y: a.y, w: r.w * s, h: r.h * s };
    });
    const free = (p) =>
      p.x - half.w >= v.x &&
      p.x + half.w <= v.x + v.w &&
      p.y - half.h >= v.y &&
      p.y + half.h <= v.y + v.h - 70 &&
      !others.some((o) => overlap(o, { x: p.x - half.w, y: p.y - half.h, w: 2 * half.w, h: 2 * half.h }));
    const spots = [];
    for (let x = mid.x % 40; x < v.x + v.w; x += 40) for (let y = mid.y % 40; y < v.y + v.h; y += 40) spots.push({ x, y });
    spots.sort((a, b) => Math.hypot(a.x - mid.x, a.y - mid.y) - Math.hypot(b.x - mid.x, b.y - mid.y));
    return spots.find(free) ?? mid;
  }
  /** The same for an image whose size is not known yet: as wide as a new image may be, 3 to 2. */
  const imageSpot = () => {
    const w = Math.min(320, (innerWidth * 0.6) / stage.cam.s);
    return clearSpot(w, (w * 2) / 3);
  };
  /** Puts image files on the canvas, around a point of the window. */
  async function placeFiles(files, at) {
    const images = [...files].filter((f) => f.type.startsWith("image/"));
    if (!images.length) return;
    setTool("select");
    if (C.hosted) {
      // (Erga keeps them with the document, and asks the canvas where they go: window.ergaDrop.)
      return dropFiles(images, at.x, at.y);
    }
    const things = [];
    for (const [i, f] of images.entries()) {
      const im = await C.local.image(f);
      if (!im) continue;
      const most = Math.min(320, (innerWidth * 0.6) / stage.cam.s),
        w = Math.min(im.width, most),
        h = (w * im.height) / im.width,
        p = stage.toWorld(at);
      things.push({
        kind: "image",
        src: im.src,
        alt: (f.name ?? "").replace(/\.\w+$/, ""),
        x: p.x - w / 2 + 24 * i,
        y: p.y - h / 2 + 24 * i,
        width: w,
        natural: [im.width, im.height],
      });
    }
    if (!things.length) return C.say("That file is not an image that this browser can show.");
    await inTurn(() => add(things));
    paint();
  }
  // An image that Erga puts on the canvas after a drop is this person's own: a step of undo, and the selection.
  C.dropped = (n) => (dropping = { n, seen: new Set(C.things()), until: performance.now() + 10_000 });
  function tookDrop() {
    if (!dropping) return;
    const came = C.things().filter((t) => C.kind(t) == "image" && t.id && !dropping.seen.has(t));
    for (const img of came) {
      dropping.seen.add(img);
      dropping.n--;
      X.took(img);
    }
    if (came.length) sel = came.map((i) => i.id);
    if (dropping.n <= 0 || performance.now() > dropping.until) dropping = null;
  }
  const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");
  if (!C.hosted) {
    on(window, "dragover", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      if (!fx.drop) (fx.drop = true), paint();
    });
    on(window, "dragleave", (e) => !e.relatedTarget && ((fx.drop = false), paint()));
    on(window, "drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      fx.drop = false;
      placeFiles(e.dataTransfer.files, pt(e));
      paint();
    });
  }
  on(U.file, "change", () => {
    placeFiles(U.file.files, imageSpot());
    U.file.value = "";
  });

  // --- The pointer --------------------------------------------------------------------------------------------------
  /** What is at a point of the window `p`, where the press's target is `t`. */
  function hitAt(t, p) {
    if (!(t instanceof Element)) return { kind: "empty" };
    const w = stage.toWorld(p),
      ctl = t.closest(".erga-handle, .dot");
    if (ctl) {
      // A corner and a dot take a press a little way around them. Not where another thing is under the press.
      const r = ctl.getBoundingClientRect(),
        mine = ctl.matches(".dot") ? elOf(ctl.dataset.ref) : selEls()[0];
      const on = p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
      const label = (a) => ({
        x: a.offsetLeft - a.offsetWidth / 2,
        y: a.offsetTop - a.offsetHeight / 2,
        w: a.offsetWidth,
        h: a.offsetHeight,
      });
      // A dot never takes a press that is on another thing (but one that its own thing lies on: a frame around it);
      // its wide reach, and a corner's, none that is on an arrow's label.
      const below = ctl.matches(".dot") || !on ? under(w, mine) : null;
      const other =
        (below && !(mine && overlap(C.rect(below), C.rect(mine))) ? below : null) ??
        (on ? null : C.arrows().find((a) => a.textContent && a.offsetWidth && inside(label(a), w)));
      if (other) return { kind: isThing(other) ? "thing" : "arrow", el: other };
      if (ctl.matches(".erga-handle")) return { kind: "handle", h: ctl.dataset.handle };
      return { kind: "dot", el: elOf(ctl.dataset.ref), side: ctl.dataset.side };
    }
    const el = t.closest(".canvas > *");
    if (el && real(el)) return { kind: isThing(el) ? "thing" : "arrow", el };
    const line = lineAt(w);
    return line ? { kind: "arrow", el: line } : { kind: "empty" };
  }
  /** The arrow whose line is at a point of the canvas (the last drawn is on top); a finger has a wider reach. */
  function lineAt(w) {
    const reach = (coarse ? 14 : 7) / stage.cam.s;
    return C.lines.findLast((l) => away(l.pts, w) <= reach)?.el ?? null;
  }
  /** What a gesture changed on the page's elements, to put back: each one's style as the source has it, an arrow's ends. */
  const keep = (el) => ({ el, kind: C.kind(el), r: C.rect(el), style: el.getAttribute("style"), from: el.dataset.from, to: el.dataset.to });
  function revert(d) {
    for (const i of d.items ?? []) {
      if (i.style == null) i.el.removeAttribute("style");
      else i.el.setAttribute("style", i.style);
      if (i.kind == "arrow") (i.el.dataset.from = i.from), (i.el.dataset.to = i.to);
    }
    if (d.kind == "draw") d.el?.remove();
    d.pan?.cancel();
  }
  function setRect(el, r) {
    el.style.left = `${Math.round(r.x)}px`;
    el.style.top = `${Math.round(r.y)}px`;
    el.style.width = `${Math.round(r.w)}px`;
    if (C.kind(el) != "image") el.style.height = `${Math.round(r.h)}px`;
  }
  /** A press on the canvas: what the drag from it does. */
  function press(e) {
    coarse = e.pointerType == "touch";
    if (spaceDown || e.button == 1) return (editing && stopEdit(), null);
    const p = pt(e),
      d = { start: p, startW: stage.toWorld(p), moved: false, touch: e.pointerType == "touch", shift: e.shiftKey, hit: { kind: "empty" } };
    if (editing) {
      // The press ends the typing first. Its edit may put a new element in the page for the thing: what the press is
      // on is known when that is done. Till then the drag waits.
      stopEdit();
      d.kind = "wait";
      inTurn(() => {
        if (drag != d) return;
        const at = shadow.elementFromPoint(p.x, p.y) ?? document.elementFromPoint(p.x, p.y);
        aim(d, hitAt(ui.contains(at) ? at : document.elementFromPoint(p.x, p.y), p));
        // (Let go already: the click does now what it is on.)
        if (d.up) (drag = null), finish(d, d.up);
        paint();
      });
    } else aim(d, hitAt(e.composedPath()[0], p));
    drag = d;
    hover = null;
    paint();
    return { move: moveDrag, up: liftDrag, cancel: cancelDrag };
  }
  /** What a drag does, from what its press is on. */
  function aim(d, hit) {
    const w = d.startW;
    d.hit = hit;
    if (hit.kind == "handle" && selEls()[0]) {
      const el = selEls()[0];
      Object.assign(d, {
        kind: "resize",
        el,
        from: C.rect(el),
        items: [keep(el)],
        others: C.things()
          .filter((t) => t != el)
          .map(C.rect),
      });
    } else if (hit.kind == "dot" && hit.el) Object.assign(d, { kind: "connect", from: hit.el, side: hit.side, dot: true });
    else if (tool == "box") d.kind = "draw";
    else if (tool == "arrow") Object.assign(d, { kind: "connect", from: hit.kind == "thing" ? hit.el : { x: w.x, y: w.y } });
    else if (tool == "text") d.kind = "text";
    else if (hit.kind == "thing" || hit.kind == "arrow") {
      const ref = refOf(hit.el);
      if (d.shift) sel = sel.includes(ref) ? sel.filter((r) => r != ref) : [...sel, ref];
      else if (!sel.includes(ref)) sel = [ref];
      // What a drag moves: the selected things, and the loose ends of the selected arrows.
      const items = sel.includes(ref)
        ? selEls().filter((el) => isThing(el) || POINT.test(el.dataset.from) || POINT.test(el.dataset.to))
        : [];
      if (!items.length) d.kind = "tap";
      else {
        const things = items.filter(isThing);
        Object.assign(d, {
          kind: "move",
          items: items.map(keep),
          box: bounds(things.map(C.rect)),
          others: C.things()
            .filter((t) => !things.includes(t))
            .map(C.rect),
        });
      }
    } else if (d.touch) {
      // A finger on the empty canvas moves it; held still, it starts a selection box.
      d.kind = "pan";
      d.pan = stage.pan({ clientX: d.start.x, clientY: d.start.y });
      d.lp = setTimeout(() => {
        if (drag != d || d.moved) return;
        d.kind = "marquee";
        d.was = [];
        fx.marq = { x: w.x - 4 / stage.cam.s, y: w.y - 4 / stage.cam.s, w: 8 / stage.cam.s, h: 8 / stage.cam.s };
        paint();
      }, 380);
    } else Object.assign(d, { kind: "marquee", was: d.shift ? [...sel] : [] });
  }
  function moveDrag(e) {
    const d = drag;
    if (!d) return;
    const p = pt(e),
      w = stage.toWorld(p);
    if (d.kind == "wait" || (!d.moved && Math.hypot(p.x - d.start.x, p.y - d.start.y) < (d.touch ? 8 : 4))) return;
    if (!d.moved) clearTimeout(d.lp);
    d.moved = true;
    const dx = w.x - d.startW.x,
      dy = w.y - d.startW.y,
      reach = e.altKey || e.metaKey ? 0 : 6 / stage.cam.s;
    if (d.kind == "pan") d.pan.move(e);
    else if (d.kind == "move") {
      const r = d.box ? snapMove(d.others, d.box, dx, dy, reach) : { dx, dy, guides: [] };
      d.by = { x: Math.round(r.dx), y: Math.round(r.dy) };
      for (const i of d.items) {
        if (i.kind != "arrow") {
          i.el.style.left = `${i.r.x + d.by.x}px`;
          i.el.style.top = `${i.r.y + d.by.y}px`;
        } else
          for (const end of ["from", "to"]) {
            const m = POINT.exec(i[end] ?? "");
            if (m) i.el.dataset[end] = `${Math.round(+m[1] + d.by.x)},${Math.round(+m[2] + d.by.y)}`;
          }
      }
      fx.guides = r.guides;
    } else if (d.kind == "marquee") {
      const m = { x: Math.min(d.startW.x, w.x), y: Math.min(d.startW.y, w.y), w: Math.abs(dx), h: Math.abs(dy) };
      fx.marq = m;
      sel = [
        ...new Set([
          ...d.was,
          ...C.things()
            .filter((t) => real(t) && overlap(C.rect(t), m))
            .map(refOf),
        ]),
      ];
    } else if (d.kind == "draw" || d.kind == "resize") {
      if (d.kind == "draw" && !d.el) {
        d.others = C.things().map(C.rect);
        d.el = document.createElement("div");
        d.el.className = "box";
        d.el.dataset.draft = "";
        C.root.append(d.el);
      }
      // (An image keeps its shape; so does a box while Shift is down.)
      const ratio = d.kind == "resize" && (C.kind(d.el) == "image" || e.shiftKey) ? d.from.w / d.from.h : 0;
      const s =
        d.kind == "resize" ? resize(d.others, d.from, d.hit.h, dx, dy, { reach, ratio }) : stretch(d.others, d.startW, w, { reach });
      d.rect = s.rect;
      setRect(d.el, s.rect);
      // A box is never shorter than its name (at the width it has now); the edge across from the corner stays.
      const need = d.kind == "resize" && C.kind(d.el) == "box" ? fitHeight(d.el) : 0;
      if (d.rect.h < need) {
        d.rect = { ...d.rect, h: need, y: d.hit.h[0] == "n" ? d.from.y + d.from.h - need : d.rect.y };
        setRect(d.el, d.rect);
      }
      fx.guides = s.guides;
    } else if (d.kind == "connect") {
      const from = d.from instanceof Element ? d.from : null,
        tgt = under(w, from);
      fx.target = tgt ?? null;
      fx.dots = d.dot ? from : null;
      C.draft = { from: from ? C.rect(from) : { ...d.from, w: 0, h: 0 }, to: tgt ? C.rect(tgt) : { x: w.x, y: w.y, w: 0, h: 0 } };
      C.draw();
    }
    paint();
  }
  function cancelDrag() {
    const d = drag;
    if (!d) return;
    drag = null;
    clearTimeout(d.lp);
    revert(d);
    fx = {};
    C.draft = null;
    C.draw();
    paint();
  }
  /** The height that a box needs for its name, as it is now. */
  function fitHeight(el) {
    const cs = getComputedStyle(el),
      label = el.querySelector(":scope > p");
    return Math.ceil(
      (label?.offsetHeight ?? 0) + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + el.offsetHeight - el.clientHeight
    );
  }
  function liftDrag(e) {
    const d = drag;
    if (!d) return;
    // (A press that waits for a typing's edit: its release waits with it.)
    if (d.kind == "wait") return void (d.up = e);
    drag = null;
    finish(d, e);
  }
  /** The end of a drag: what it did becomes an edit, or the click does what it is on. */
  function finish(d, e) {
    clearTimeout(d.lp);
    const p = pt(e),
      w = stage.toWorld(p),
      now = performance.now();
    const k = d.hit.el ?? d.hit.kind;
    const twice = !d.moved && now - lastTap.t < 380 && lastTap.key == k && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 24;
    lastTap = d.moved || twice ? { t: 0, key: "" } : { t: now, key: k, x: p.x, y: p.y };
    /** Keys are at hand: a new box takes its name at once. */
    const keys = !d.touch,
      from = d.from instanceof Element ? d.from : null;
    fx = {};
    C.draft = null;
    revert(d);
    // Each change is an edit, made in its turn.
    if (d.kind == "draw") {
      const s = DEF(),
        r = d.rect ?? { x: w.x - s.w / 2, y: w.y - s.h / 2, ...s };
      setTool("select");
      inTurn(async () => {
        const made = await add([{ kind: "box", x: r.x, y: r.y, width: r.w, height: r.h }]);
        if (made?.[0]) keepInView(made[0]), keys && edit(made[0], false, X.last());
        paint();
      });
    } else if (d.kind == "text") {
      if (d.hit.kind != "empty" && WRITES.includes(C.kind(d.hit.el))) setTool("select"), edit(d.hit.el);
      else newText(w);
    } else if (d.kind == "connect") {
      const tgt = d.moved ? under(w, from) : null;
      setTool("select");
      // (Let go on the thing that the arrow came out of: no arrow.)
      if (d.moved && from && inside(C.rect(from), w)) {
      } else if (tgt) inTurn(() => join(d.from, tgt).then(paint));
      else if (d.dot && !d.moved) inTurn(() => branch(from, beside(from, d.side), keys));
      else if (d.dot) {
        // Let go on the empty canvas: a new box there, in line with the first when it is near.
        const o = C.rect(from),
          s = C.kind(from) == "box" ? { w: o.w, h: o.h } : DEF(),
          c = center(o),
          near = 14 / stage.cam.s;
        const r = {
          x: Math.abs(w.x - c.x) < near ? c.x - s.w / 2 : w.x - s.w / 2,
          y: Math.abs(w.y - c.y) < near ? c.y - s.h / 2 : w.y - s.h / 2,
          ...s,
        };
        inTurn(() => branch(from, r, keys));
      } else if (d.moved && Math.hypot(w.x - d.startW.x, w.y - d.startW.y) > 12) inTurn(() => join(d.from, { x: w.x, y: w.y }).then(paint));
    } else if (d.kind == "move") {
      if (!d.moved) {
        if (!d.shift && sel.length > 1) sel = [refOf(d.hit.el)];
        if (twice && WRITES.includes(C.kind(d.hit.el))) return edit(d.hit.el);
      } else if (d.by && (d.by.x || d.by.y)) {
        const list = d.items.map((i) => {
          if (i.kind != "arrow") return { el: i.el, was: { x: i.r.x, y: i.r.y }, now: { x: i.r.x + d.by.x, y: i.r.y + d.by.y } };
          const was = {},
            to = {};
          for (const end of ["from", "to"]) {
            const m = POINT.exec(i[end] ?? "");
            if (m) (was[end] = i[end]), (to[end] = `${Math.round(+m[1] + d.by.x)},${Math.round(+m[2] + d.by.y)}`);
          }
          return { el: i.el, was, now: to };
        });
        inTurn(() => change(list).then(paint));
      }
    } else if (d.kind == "resize") {
      if (d.moved && d.rect) {
        const image = C.kind(d.el) == "image";
        const geo = (q) => ({
          x: Math.round(q.x),
          y: Math.round(q.y),
          width: Math.round(q.w),
          ...(image ? {} : { height: Math.round(q.h) }),
        });
        inTurn(() => change([{ el: d.el, was: geo(d.from), now: geo(d.rect) }]).then(paint));
      }
    } else if (d.kind == "tap") {
      if (twice && d.hit.el && WRITES.includes(C.kind(d.hit.el))) return edit(d.hit.el);
    } else if (d.kind == "marquee" || d.kind == "pan") {
      if (!d.moved) {
        if (!d.shift) sel = [];
        if (twice && tool == "select") return newText(w);
      }
    }
    C.draw();
    paint();
  }
  stage.press = press;
  /** The dots show on the thing under the pointer, and stay while the pointer goes out to them. */
  stage.hover = (e) => {
    if (e.pointerType == "touch" || tool != "select" || editing) return;
    coarse = false;
    const w = stage.toWorld(pt(e)),
      reach = 30 / stage.cam.s;
    const onEl = C.foreign(e) ? null : (under(w) ?? (hover?.isConnected && inside(C.rect(hover), w, reach) ? hover : null));
    html.classList.toggle("canvas-on-line", !onEl && !C.foreign(e) && !!lineAt(w));
    if (onEl != hover) (hover = onEl), paint();
  };
  stops.push(() => ((stage.press = null), (stage.hover = null), stage.cancel()));
  // A plain click selects the thing. Stop navigation before the reader handles the click.
  on(document, "click", (e) => C.root.contains(e.target) && e.target.closest?.("a[href]") && !followsLink(e) && e.preventDefault(), true);

  // --- Keys, the clipboard ------------------------------------------------------------------------------------------
  function setTool(name) {
    tool = name;
    for (const t of ["box", "text", "arrow"]) html.classList.toggle(`canvas-t-${t}`, t == name);
  }
  /** The caret is in a text of the page that Erga edits (outside the canvas): the keys are that text's. */
  const inPageText = () => {
    const n = getSelection()?.focusNode,
      el = n && (n.nodeType == 1 ? n : n.parentElement);
    return document.body.isContentEditable && !!el?.closest?.("[data-erga-text]");
  };
  on(
    window,
    "keydown",
    (e) => {
      const t = e.composedPath()[0],
        mod = e.metaKey || e.ctrlKey,
        k = e.key.toLowerCase();
      if (editing) {
        if (e.isComposing || !(t instanceof Node) || !editing.label.contains(t)) return;
        // Enter and Tab keep what was typed; Escape drops it.
        if (k == "escape" || k == "tab" || (k == "enter" && !e.shiftKey)) {
          e.preventDefault();
          e.stopPropagation();
          stopEdit(k != "escape");
        }
        return;
      }
      const mine = t instanceof Node && t.getRootNode() == shadow;
      if ((C.foreign(e) && !mine) || inPageText()) return;
      // (A tool's button that has the focus keeps Enter and Space.)
      if (mine && (k == "enter" || k == " ")) return;
      let done = true;
      if (k == " ") (spaceDown = true), html.classList.add("canvas-space");
      else if (k == "escape") {
        if (drag) stage.cancel();
        else if (tool != "select" || sel.length) setTool("select"), (sel = []);
        else done = false;
      } else if (mod && k == "z") inTurn(() => X.step(e.shiftKey ? 1 : -1));
      else if (mod && k == "y") inTurn(() => X.step(1));
      else if (mod && k == "a") sel = kids().filter(real).map(refOf);
      else if (mod && k == "d") inTurn(X.duplicate);
      else if (mod && (k == "c" || k == "x")) {
        // The things are kept to paste, and their words go to the clipboard (in the copy event that this starts;
        // where that does not come, by the clipboard's own way).
        if (X.copy()) {
          if (!document.execCommand("copy") || !X.clip.out)
            navigator.clipboard?.writeText(X.clip.text).then(
              () => (X.clip.out = true),
              () => {}
            );
          if (k == "x") inTurn(() => del());
        } else done = false;
      } else if (mod && k == "v") {
        // (The paste event brings an image or words. Where it does not come, the copied things go in.)
        clearTimeout(pasting);
        pasting = setTimeout(() => inTurn(X.paste), 80);
        done = false;
      } else if (e.altKey && !mod && k.startsWith("arrow") && sel.length == 1 && elOf(sel[0]) && isThing(elOf(sel[0]))) {
        // Alt and an arrow key: a new box on that side, joined (as a tap on the dot there).
        const from = elOf(sel[0]);
        inTurn(() => branch(from, beside(from, { arrowleft: "l", arrowright: "r", arrowup: "t", arrowdown: "b" }[k]), true));
      } else if (mod || e.altKey) done = false;
      else if (k == "v") setTool("select");
      else if (k == "r") setTool("box");
      else if (k == "t") setTool("text");
      else if (k == "a") setTool("arrow");
      else if (k == "backspace" || k == "delete") inTurn(() => del());
      else if (k == "enter" && tool != "select") {
        // With no pointer: the tool's new thing goes in the middle of the view.
        const s = DEF(),
          w = stage.toWorld(tool == "text" ? clearSpot(160, 30) : clearSpot(s.w, s.h));
        if (tool == "text") newText(w);
        else if (tool == "box")
          inTurn(async () => {
            const made = await add([{ kind: "box", x: w.x - s.w / 2, y: w.y - s.h / 2, width: s.w, height: s.h }]);
            if (made?.[0]) edit(made[0], false, X.last());
          });
        setTool("select");
      } else if (k == "enter" && sel.length == 1 && elOf(sel[0]) && WRITES.includes(C.kind(elOf(sel[0])))) edit(elOf(sel[0]));
      else if (k.startsWith("arrow") && selEls().some(isThing)) {
        const n = e.shiftKey ? 10 : 1;
        inTurn(() =>
          X.nudge(k == "arrowleft" ? -n : k == "arrowright" ? n : 0, k == "arrowup" ? -n : k == "arrowdown" ? n : 0).then(paint)
        );
      } else done = false;
      if (done) {
        e.preventDefault();
        e.stopPropagation();
        paint();
      }
    },
    true
  );
  const spaceUp = () => ((spaceDown = false), html.classList.remove("canvas-space"));
  on(window, "keyup", (e) => e.key == " " && spaceUp());
  on(window, "blur", spaceUp);
  const quiet = (e) => editing || drag || (C.foreign(e) && e.composedPath()[0]?.getRootNode?.() != shadow) || inPageText();
  for (const type of ["copy", "cut"])
    on(document, type, (e) => {
      const clip = X.clip;
      if (quiet(e) || !clip || performance.now() - clip.t > 500) return;
      e.clipboardData?.setData("text/plain", clip.text);
      clip.out = true;
      e.preventDefault();
    });
  on(document, "paste", (e) => {
    if (quiet(e)) return;
    clearTimeout(pasting);
    const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/")),
      text = e.clipboardData?.getData("text/plain") ?? "";
    if (files.length) placeFiles(files, imageSpot());
    // (The copied things, unless the clipboard has other words since.)
    else if (X.clip && (text == X.clip.text || !text.trim())) inTurn(X.paste);
    else if (text.trim()) {
      const w = stage.toWorld(clearSpot(240, 40));
      inTurn(() => add([{ kind: "text", x: w.x - 120, y: w.y - 12, text: text.trim().slice(0, 2000) }]).then(paint));
    } else return;
    e.preventDefault();
  });

  // --- The editor's buttons -----------------------------------------------------------------------------------------
  on(ui, "click", (e) => {
    const b = e.target.closest("button");
    if (!b || b.disabled) return;
    // (What was typed is an edit of its own, before the button's.)
    if (editing) stopEdit();
    // (After a click by a pointer, the keys are the canvas's again.)
    if (e.detail) b.blur();
    const what = b.dataset.do;
    if (b.dataset.tool) setTool(b.dataset.tool);
    else if (what == "undo") inTurn(() => X.step(-1));
    else if (what == "redo") inTurn(() => X.step(1));
    else if (what == "image") U.file.click();
    else if (what == "edit") inTurn(() => edit(selEls()[0]));
    else if (what == "dup") inTurn(X.duplicate);
    else if (what == "del") inTurn(() => del());
    else if (what == "back") stage.glide(C.whole());
    paint();
  });

  // --- Drawing ------------------------------------------------------------------------------------------------------
  let queued = false,
    drawn = "";
  function paint() {
    if (!queued && !stopped) requestAnimationFrame(render);
    queued = true;
  }
  function render() {
    queued = false;
    if (stopped) return;
    tookDrop();
    reach();
    if (!drag) sel = sel.filter(elOf);
    if (hover && !hover.isConnected) hover = null;
    const els = selEls();
    // The selected arrows' lines are blue; they take a press only here.
    const arrows = els.filter((el) => !isThing(el));
    const mark = arrows.map(refOf).join();
    if (mark != drawn) {
      drawn = mark;
      C.selected = new Set(arrows);
      C.draw();
    }
    U.paint({
      els,
      tool,
      hover,
      coarse,
      fx,
      typing: !!editing,
      dragging: !!drag,
      moved: !!drag?.moved,
      undo: X.canUndo(),
      redo: X.canRedo(),
    });
  }
  // In Erga, a page with no text of its own to type in keeps no caret: the keys are the canvas's.
  const noCaret = () =>
    C.hosted &&
    !editing &&
    !stopped &&
    document.activeElement == document.body &&
    !document.querySelector("[data-erga-text]") &&
    document.body.blur();
  noCaret();
  setTimeout(noCaret, 400);
  stops.push(stage.onMove(paint));
  C.drawn.add(paint);
  stops.push(() => C.drawn.delete(paint));
  on(window, "resize", paint);
  setTool("select");
  paint();

  return {
    stop() {
      if (editing) stopEdit();
      if (drag) cancelDrag();
      stopped = true;
      for (const f of stops) f();
      setTool("select");
      html.classList.remove("canvas-space", "canvas-on-line");
      C.selected = new Set();
      C.draft = null;
      C.say = C.dropped = null;
      C.draw();
    },
  };
}
