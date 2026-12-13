// Hands on a stop (the talk's editor: edit.js): a drag moves the stop, and a drag on one of its corners makes it larger
// or smaller. A stop is an element on the canvas, placed by its left, top and width.
//
//   const h = hands(cam, layer, { box, carry, commit, tap });   // cam: the talk's camera (talk.js); layer: where the corners go
//   h.select(element, key);     // the corners show on it (null: on none); key: what tells the box from the others
//                               // when the page writes its element anew (default: the element)
//   h.grab(event, element);     // a press on the box: answers the drag that moves it ({ move, up, cancel }), for the stage
//
// The keys work too: on a corner, an arrow makes the box larger or smaller, and with Alt an arrow moves it.
// A corner is one of Erga's handles (erga.css: .erga-handle), and a guide line one of its guides (.erga-guide).
//
// While the hand moves, the box shows at its new place by a translate and a scale only: the page's source stays as it
// is. When the hand lets go, the marks come off and commit(element, { x, y, w }) says the new left, top and width (whole
// px) in one call: the page makes its edit there, in the same handler, so the box shows at its new place in the same
// frame. A box let go where it was is no edit. A box keeps its shape (its width sets its size).
//
// The page's words:
//   box(element)       the box as it is: { x, y, w, h, r } (left, top, size, turn in degrees)
//   carry(element)     other elements that go with it (the smaller boxes inside it), if any
//   commit(element, { x, y, w }, kind)    the hand let go after a "move" or a "size"
//   tap(element, event)                   a press on the box that did not move
//   moving()                              a box in a hand shows at another place (h.where(element) says where)
//   hold(element)                         a corner of the box is held
//   snap(element, box, dx, dy, event)     a move of the box by (dx, dy) on the canvas, pulled into line with the
//                                         other boxes: { dx, dy, guides } (Erga's place.js, snapMove)
//   least, most        the smallest and the largest width (default 120 and 4000)
//   held               true: a press on a corner that did not move holds the corner (the class "held") and leaves the
//                      focus where it is. The arrows then act on the held corner, from wherever the keys are. For a
//                      page whose editor has the keys in its text (Erga's): its undo keys go on there.

import { turn } from "../stage.js";

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
/** Whether box b lies inside box a: b is smaller, and its middle is in a (in a's own axes). */
export function inside(a, b) {
  const d = turn(b.x + b.w / 2 - (a.x + a.w / 2), b.y + b.h / 2 - (a.y + a.h / 2), -a.r);
  return b.w < a.w && Math.abs(d.x) < a.w / 2 && Math.abs(d.y) < a.h / 2;
}

export function hands(cam, layer, on) {
  const least = on.least ?? 120,
    most = on.most ?? 4000;
  let sel = null,
    drag = null;
  const corners = ["nw", "ne", "se", "sw"].map((c) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "erga-handle";
    b.dataset.handle = c;
    // (One corner takes the keys: the arrows size the box, and with Alt they move it.)
    b.tabIndex = c == "se" ? 0 : -1;
    b.hidden = true;
    b.setAttribute(
      "aria-label",
      "Size and place. Drag, or press the arrow keys to make it larger or smaller. With Alt, the arrow keys move it."
    );
    layer.append(b);
    return b;
  });
  const middle = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  /** The lines that show what a moved box fell into line with ({ x, y1, y2 } upright, { y, x1, x2 } level, on the canvas). */
  const lines = layer.appendChild(document.createElement("div"));
  function guide(all) {
    lines.replaceChildren(
      ...all.map((g) => {
        const a = g.x != null ? cam.screen(g.x, g.y1) : cam.screen(g.x1, g.y),
          b = g.x != null ? cam.screen(g.x, g.y2) : cam.screen(g.x2, g.y),
          line = document.createElement("div");
        line.className = "erga-guide";
        line.style.cssText =
          g.x != null
            ? `left:${a.x - 0.5}px;top:${a.y - 8}px;width:1px;height:${b.y - a.y + 16}px`
            : `left:${a.x - 8}px;top:${a.y - 0.5}px;height:1px;width:${b.x - a.x + 16}px`;
        return line;
      })
    );
  }

  /** The corners, on the selected box where it shows now (during a drag: where the hand has it). */
  function seat() {
    const el = sel?.isConnected ? sel : null,
      b = !el ? null : drag?.el == el ? drag.now : on.box(el);
    for (const c of corners) {
      c.hidden = !b;
      if (!b) continue;
      const sx = /e/.test(c.dataset.handle) ? 1 : -1,
        sy = /s/.test(c.dataset.handle) ? 1 : -1,
        m = middle(b),
        d = turn((sx * b.w) / 2, (sy * b.h) / 2, b.r),
        p = cam.screen(m.x + d.x, m.y + d.y);
      c.style.transform = `translate(${p.x}px, ${p.y}px) rotate(${b.r - cam.cam.r}deg)`;
    }
  }
  let key = null;
  function select(el, as = el) {
    if (as !== key) hold(null);
    key = as;
    sel = el;
    seat();
  }
  /** The corner that the arrows act on with no focus of its own (the page's word: held); null for none. */
  let held = null;
  function hold(c) {
    held?.classList.remove("held");
    held = c;
    c?.classList.add("held");
    if (c && sel) on.hold?.(sel);
  }

  /** Starts a drag of `el` at the press `e`: a "move", or a "size" from the corner `c`. */
  function start(e, el, kind, c, cursor) {
    const from = on.box(el),
      others = (on.carry?.(el) ?? []).filter((o) => o != el);
    drag = {
      kind,
      el,
      id: e.pointerId,
      x0: e.clientX,
      y0: e.clientY,
      w0: cam.world(e.clientX, e.clientY),
      moved: false,
      from,
      now: from,
      down: e,
      touch: e.pointerType == "touch",
      cursor,
      c,
      // Each element that the drag shows at a new place: its box, and its style as the source has it.
      all: [el, ...others].map((o) => ({ el: o, box: on.box(o), style: o.getAttribute("style") })),
    };
    if (kind != "size") return;
    // The corner across from the hand stays where it is.
    const sx = /e/.test(c) ? 1 : -1,
      sy = /s/.test(c) ? 1 : -1,
      u = turn(1, 0, from.r),
      v = turn(0, 1, from.r),
      m = middle(from);
    Object.assign(drag, {
      sx,
      sy,
      u,
      v,
      ox: m.x - (sx * u.x * from.w) / 2 - (sy * v.x * from.h) / 2,
      oy: m.y - (sx * u.y * from.w) / 2 - (sy * v.y * from.h) / 2,
    });
  }
  /** Takes the drag's marks off: each element's style is the source's again. */
  function clear(d) {
    for (const o of d.all) {
      if (o.style == null) o.el.removeAttribute("style");
      else o.el.setAttribute("style", o.style);
    }
    lines.replaceChildren();
    document.documentElement.classList.remove("dragging");
    layer.classList.remove("dragging");
    layer.style.removeProperty("cursor");
  }
  /** Stops a drag under way, with no edit. */
  function cancel() {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.moved) clear(d);
    seat();
    on.moving?.();
  }

  function move(e) {
    const d = drag;
    if (!d || d.id != e.pointerId) return;
    if (!d.moved) {
      if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < (d.touch ? 7 : 4)) return;
      d.moved = true;
      // (One cursor over the whole window: the hand's for a stop that moves, the corner's for one that it sizes.)
      if (d.kind == "move") document.documentElement.classList.add("dragging");
      else {
        layer.classList.add("dragging");
        layer.style.cursor = d.cursor;
      }
      on.start?.(d.el, d.kind);
    }
    const w = cam.world(e.clientX, e.clientY),
      f = d.from,
      ratio = f.w / f.h;
    // (A box that moves falls into line with the others, where the page says how.)
    const by = (d.kind == "move" && on.snap?.(d.el, f, w.x - d.w0.x, w.y - d.w0.y, e)) || {
      dx: w.x - d.w0.x,
      dy: w.y - d.w0.y,
      guides: [],
    };
    let width = f.w,
      m = { x: middle(f).x + by.dx, y: middle(f).y + by.dy };
    if (d.kind == "size") {
      const dx = w.x - d.ox,
        dy = w.y - d.oy;
      width = clamp(Math.max((dx * d.u.x + dy * d.u.y) * d.sx, (dx * d.v.x + dy * d.v.y) * d.sy * ratio), least, most);
      const h = width / ratio;
      m = { x: d.ox + (d.sx * d.u.x * width) / 2 + (d.sy * d.v.x * h) / 2, y: d.oy + (d.sx * d.u.y * width) / 2 + (d.sy * d.v.y * h) / 2 };
    }
    const k = width / f.w,
      m0 = middle(f);
    d.now = { x: m.x - width / 2, y: m.y - width / ratio / 2, w: width, h: width / ratio, r: f.r };
    // Each element moves and scales with the box: what was at a point of the box stays at that point of it.
    for (const o of d.all) {
      const c = middle(o.box),
        to = { x: m.x + k * (c.x - m0.x), y: m.y + k * (c.y - m0.y) };
      o.el.style.translate = `${to.x - c.x}px ${to.y - c.y}px`;
      o.el.style.scale = String(k);
      o.now = { x: to.x - (k * o.box.w) / 2, y: to.y - (k * o.box.h) / 2, w: k * o.box.w, h: k * o.box.h, r: o.box.r };
    }
    seat();
    guide(by.guides);
    on.moving?.();
  }
  const lift = (e) => {
    const d = drag;
    if (!d || d.id != e.pointerId) return;
    drag = null;
    if (!d.moved) {
      // (A press on a corner that did not move gives it the keys: the arrows then size the box.)
      if (e.type == "pointerup" && d.kind == "size") {
        const c = corners.find((c) => c.dataset.handle == d.c);
        if (on.held) hold(c);
        else c?.focus({ preventScroll: true });
      } else if (e.type == "pointerup") on.tap?.(d.el, d.down);
      return;
    }
    // The marks come off and the edit is made in the same handler: the box shows at its new place in the same frame.
    clear(d);
    const to = { x: Math.round(d.now.x), y: Math.round(d.now.y), w: Math.round(d.now.w) },
      same = to.x == Math.round(d.from.x) && to.y == Math.round(d.from.y) && to.w == Math.round(d.from.w);
    // (A box let go where it was is no edit.)
    if (e.type == "pointerup" && !same) on.commit(d.el, to, d.kind);
    seat();
  };
  // The window lost the pointer (a menu, another window): the box goes back.
  addEventListener("blur", cancel);
  // Esc during a drag puts the box back (before the page's own keys see it).
  addEventListener(
    "keydown",
    (e) => {
      if (e.key != "Escape" || !drag?.moved) return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    },
    true
  );
  for (const c of corners) {
    c.addEventListener("pointerdown", (e) => {
      if (e.button != 0 || !sel?.isConnected || drag) return;
      e.preventDefault();
      c.setPointerCapture(e.pointerId);
      start(e, sel, "size", c.dataset.handle, getComputedStyle(c).cursor);
    });
    c.addEventListener("pointermove", move);
    c.addEventListener("pointerup", lift);
    c.addEventListener("pointercancel", lift);
    c.addEventListener("keydown", (e) => keys(c, e));
  }
  // The keys, on a corner: an arrow sizes the box by 10 px of the window (with Shift, 50), and the corner across
  // stays where it is. With Alt, an arrow moves the box that far. Each press is one edit. Answers whether it took the key.
  function keys(c, e) {
    const way = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!way || e.ctrlKey || e.metaKey || !sel?.isConnected || drag) return false;
    e.preventDefault();
    e.stopPropagation();
    const b = on.box(sel),
      step = (e.shiftKey ? 50 : 10) / cam.cam.s;
    if (e.altKey) {
      const d = turn(way[0] * step, way[1] * step, cam.cam.r);
      on.commit(sel, { x: Math.round(b.x + d.x), y: Math.round(b.y + d.y), w: b.w }, "move");
      return true;
    }
    const sx = /e/.test(c.dataset.handle) ? 1 : -1,
      sy = /s/.test(c.dataset.handle) ? 1 : -1,
      w = clamp(b.w + (way[0] + way[1]) * step, least, most),
      // (The middle moves half of the change, towards the corner that the keys are on.)
      d = turn((sx * (w - b.w)) / 2, (sy * (w - b.w) * b.h) / b.w / 2, b.r);
    if (Math.round(w) != Math.round(b.w))
      on.commit(
        sel,
        { x: Math.round(middle(b).x + d.x - w / 2), y: Math.round(middle(b).y + d.y - (w * b.h) / b.w / 2), w: Math.round(w) },
        "size"
      );
    return true;
  }
  // A held corner: the arrows are its own, before the page's text sees them. Esc lets it go, and so does a press
  // anywhere else, or a key that types.
  addEventListener(
    "keydown",
    (e) => {
      if (!held || held.hidden) return;
      if (e.key == "Escape") {
        e.preventDefault();
        e.stopPropagation();
        hold(null);
      } else if (!keys(held, e) && e.key.length == 1 && !e.ctrlKey && !e.metaKey) hold(null);
    },
    true
  );
  addEventListener("pointerdown", (e) => held && e.composedPath()[0] != held && hold(null), true);

  return {
    select,
    seat,
    cancel,
    /** A press on the box `el`: the drag that moves it, for the stage (null while a hand has a corner). */
    grab(e, el) {
      if (drag) return null;
      start(e, el, "move");
      return { move, up: lift, cancel };
    },
    /** Whether a hand has a box now. */
    busy: () => !!drag?.moved,
    /** Where a box shows while a hand has it, or a box that it carries: { x, y, w, h, r }. Else null. */
    where: (el) => (drag?.moved && drag.all.find((o) => o.el == el)?.now) || null,
  };
}
