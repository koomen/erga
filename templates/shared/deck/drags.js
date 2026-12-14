// deck/drags.js: what a drag does in the deck editor (deck/editor.js): it moves a box (with the others selected),
// sets its width or a picture's size, selects the boxes under a marquee, or moves a zoomed slide. Each answers
// { move(dx, dy, e), end(), cancel() } for the editor's pointer (px from the press).
//
// A box follows the pointer on the page at once, with the guides of the lines it falls into (hands.js); where the
// drag ends, the deck gets one edit (act.placeAll). `h` is the editor: its slide() and boxes(), placeOf, its elements
// (stagewin, guides, lasso), drawFrames, settle, caretNow, the selected boxes (picked(), pick(list)), what a person
// does (act), and its view (view.js: zoomBy, followCaret).

import { moveAll, moveBox, placeIn, r1, resizeBox, resizeCorner, snapLines, touches } from "./hands.js";

/** The slide's margins, where a box snaps: percent of its width, and of its height. */
const MARGIN = { x: 6, y: 10 };
const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

export function makeDrags(h) {
  const { slide, boxes, placeOf, stagewin, guides, lasso, drawFrames, settle, caretNow, picked, pick, act, view } = h;
  function showGuides(g) {
    const o = stagewin.getBoundingClientRect(),
      s = slide()?.getBoundingClientRect();
    guides.innerHTML =
      !g || !s
        ? ""
        : (g.v == null
            ? ""
            : `<i class="erga-guide" style="left:${Math.round(s.left - o.left + (g.v / 100) * s.width)}px;top:${s.top - o.top - 8}px;width:1px;height:${s.height + 16}px"></i>`) +
          (g.h == null
            ? ""
            : `<i class="erga-guide" style="top:${Math.round(s.top - o.top + (g.h / 100) * s.height)}px;left:${s.left - o.left - 8}px;height:1px;width:${s.width + 16}px"></i>`);
  }
  /** The lines that `els` fall into: the margins, and the boxes that stay. */
  const lines = (els) =>
    snapLines(
      MARGIN,
      boxes()
        .filter((b) => !els.includes(b))
        .map(placeOf)
    );
  const restore = (el, was) => (was == null ? el.removeAttribute("style") : el.setAttribute("style", was));
  /** Moves a box, and with it the others that are selected with it: the box under the hand falls into line. */
  function beginMove(el) {
    const els = picked().includes(el) ? [el, ...picked().filter((b) => b != el)] : [el],
      from = els.map(placeOf),
      was = els.map((b) => b.getAttribute("style")),
      snap = lines(els);
    let to = null;
    const back = () => (els.forEach((b, i) => restore(b, was[i])), showGuides(null), drawFrames());
    return {
      move(dx, dy, e) {
        const s = slide().getBoundingClientRect();
        // Shift keeps it on one line; the modifier key lets it go where no line is.
        if (e.shiftKey) Math.abs(dx) > Math.abs(dy) ? (dy = 0) : (dx = 0);
        const lead = moveBox(from[0], (dx / s.width) * 100, (dy / s.height) * 100, snap, s.width / s.height, mac ? e.metaKey : e.ctrlKey);
        to = moveAll(from, lead.x - from[0].x, lead.y - from[0].y);
        els.forEach((b, i) => ((b.style.left = to[i].x + "%"), (b.style.top = to[i].y + "%")));
        // (Where another of them stopped at the slide's edge, the box is on no line.)
        showGuides(to[0].x == lead.x && to[0].y == lead.y ? lead.guides : null);
        drawFrames();
      },
      async end() {
        showGuides(null);
        const moved = els
          .map((b, i) => ({ el: b, to: to?.[i], was: was[i] }))
          .filter((m, i) => m.to && (m.to.x != r1(from[i].x) || m.to.y != r1(from[i].y)));
        if (!moved.length) return back();
        if (!(await act.placeAll(moved))) back();
        settle();
      },
      cancel: back,
    };
  }
  /** A marquee from a press at `at` (px of the window): the boxes that it touches are selected, after `keep` (the ones selected before it). */
  function beginMarquee(at, keep) {
    const done = () => (lasso.hidden = true);
    return {
      move(dx, dy) {
        const o = stagewin.getBoundingClientRect(),
          r = { left: Math.min(at.x, at.x + dx), top: Math.min(at.y, at.y + dy), width: Math.abs(dx), height: Math.abs(dy) },
          area = placeIn(slide().getBoundingClientRect(), r);
        Object.assign(lasso.style, {
          left: r.left - o.left + "px",
          top: r.top - o.top + "px",
          width: r.width + "px",
          height: r.height + "px",
        });
        lasso.hidden = false;
        // (A press on a plain page starts a selection of its words, which the pointer would drag on.)
        document.getSelection()?.removeAllRanges();
        pick([...keep, ...boxes().filter((b) => !keep.includes(b) && touches(area, placeOf(b)))]);
      },
      end: done,
      cancel: () => (done(), pick(keep)),
    };
  }
  function beginPan() {
    let x = 0,
      y = 0;
    return { pan: true, move: (dx, dy) => (view.zoomBy(1, null, dx - x, dy - y), (x = dx), (y = dy)), end() {}, cancel() {} };
  }
  /** Sets a box's width from a side ("w", "e"), or a picture's size from a corner ("nw", "ne", "sw", "se"). */
  function beginResize(el, side) {
    const from = placeOf(el),
      was = el.getAttribute("style"),
      snap = lines([el]),
      caret = caretNow();
    let to = null;
    const back = () => (restore(el, was), showGuides(null), drawFrames());
    return {
      move(dx, dy, e) {
        const s = slide().getBoundingClientRect(),
          free = mac ? e.metaKey : e.ctrlKey,
          x = (dx / s.width) * 100;
        to = side.length == 2 ? resizeCorner(from, side, x, (dy / s.height) * 100, snap, free) : resizeBox(from, side, x, snap, free);
        el.style.left = to.x + "%";
        el.style.width = to.w + "%";
        if (to.y != null) el.style.top = to.y + "%";
        showGuides(to.guides);
        drawFrames();
        view.followCaret();
      },
      async end() {
        showGuides(null);
        if (!to || (to.x == r1(from.x) && to.w == r1(from.w))) return back();
        // (Only what the side moved: the side across, and a picture's lower edge from an upper corner, stay.)
        const place = { w: to.w, ...(side.endsWith("w") ? { x: to.x } : {}), ...(side[0] == "n" ? { y: to.y } : {}) };
        if (!(await act.place(el, place, was))) back();
        settle(caret);
      },
      cancel: back,
    };
  }

  return { beginMove, beginPan, beginResize, beginMarquee };
}
