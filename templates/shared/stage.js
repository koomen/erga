// stage.js: the camera over a surface with no edges: a drag or the wheel moves it, a pinch zooms, and the view rests in the address.
//
// Import it from a module script:
//
//   import { createStage } from "/erga/stage.js";
//   const stage = createStage([canvas], { ignore: (e) => e.type == "pointerdown" && e.target.closest("button") });
//
// Every Erga server gives this file out at that address. A plain server does too, if it holds this folder as "erga".
// The address always gives the newest version. A page that needs to change this file, or to keep one version of it,
// copies the file into its own folder and imports the copy. The file imports nothing.
//
// The page gives the layers that move together (each with transform-origin: 0 0), and gets the gestures (a drag, two
// fingers, the wheel, Ctrl and the wheel, Safari's own pinch), the places (toWorld, toScreen) and the moves (fit,
// glide, open). The camera is { x, y, s, r }: a point of the surface shows at x * s + cam.x in the window, and r
// turns the camera by that many degrees about the middle of the view (0, or none: no turn), so that a thing on the
// surface with rotate: r shows level. turn(x, y, degrees) turns a point as CSS rotate() does.
//
//   createStage(layers, { ignore, least, most, address, whole })
//     ignore(event)    a press or a scroll that is not the surface's. A tool takes a press but usually leaves the wheel here.
//     least, most      the limits of the zoom (0.1 and 8)
//     address: false   the page keeps location.hash itself. Else the view rests there as "#@x,y,zoom" (the surface's
//                      point in the middle of the view, and the zoom): a reload and a link open at the same place.
//     whole()          the camera that shows everything, for Erga's "fit" (else the home view)
//   stage.press = (event) => ({ move, up, cancel }) | null     the page's editor takes a press; null: a drag that pans
//   stage.hover = (event) => …                                 the pointer moved with nothing pressed
//   stage.cam, stage.moved, view(), toWorld(p), toScreen(p), place(cam), set(cam), panBy(dx, dy), zoomAt(x, y, k),
//   zoomed(x, y, k), fit(rect, pad, max), home(), glide(cam, ms), open(bounds), setInset(inset), setLayers(list),
//   pan(event), cancel(), onMove(f)
//
// In Erga, the stage is the page's zoom: it defines window.ergaZoom (Erga's zoom keys and menu zoom the camera),
// window.ergaInset (the page has the whole window, and Erga says what its bars cover) and window.ergaPan (Erga moves
// the surface by so many px, where it would scroll another page). While a drag pans, <html> has
// the class "stage-pan" (for a cursor).

const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
/** (x, y) turned by `deg` degrees, as CSS rotate() turns it. */
export function turn(x, y, deg) {
  if (!deg) return { x, y };
  const a = (deg * Math.PI) / 180,
    c = Math.cos(a),
    n = Math.sin(a);
  return { x: x * c - y * n, y: x * n + y * c };
}
/** The shortest turn from angle `a` to angle `b`, in degrees. */
const swing = (a, b) => ((((b - a + 180) % 360) + 360) % 360) - 180;
const ADDRESS = /^#@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/;

/**
 * `layers`: the elements that move with the camera (each with transform-origin 0 0).
 * `o`: ignore, least, most, address, whole (see the top of the file).
 */
export function createStage(layers, o = {}) {
  const least = o.least ?? 0.1,
    most = o.most ?? 8,
    addressed = o.address !== false,
    html = document.documentElement;
  /** A point of the surface shows at x * s + cam.x in the window. */
  let cam = { x: 0, y: 0, s: 1, r: 0 },
    inset = { top: 0, right: 0, bottom: 0, left: 0 },
    size = { w: innerWidth, h: innerHeight },
    run = 0,
    noting = 0,
    /** Erga said one time already what covers the window's edges. */
    covered = false,
    /** Where a smooth move that is on its way will end. */
    aim = null,
    /** A hand moved the camera since the first view. */
    moved = false;
  const heard = new Set();
  const draw = () => {
    // (Whole px at 100%, so text stays sharp.)
    const x = cam.s == 1 ? Math.round(cam.x) : cam.x,
      y = cam.s == 1 ? Math.round(cam.y) : cam.y;
    // (A turned camera turns about the middle of the view.)
    const v = cam.r ? view() : null,
      about = v ? `translate(${v.cx}px, ${v.cy}px) rotate(${-cam.r}deg) translate(${-v.cx}px, ${-v.cy}px) ` : "";
    for (const l of layers) l.style.transform = `${about}translate(${x}px, ${y}px) scale(${cam.s})`;
  };
  /** A point of the window as it is before the camera's turn (`way` 1), or after it (`way` -1). */
  const about = (p, c, way) => {
    if (!c.r) return p;
    const v = view(),
      d = turn(p.x - v.cx, p.y - v.cy, way * c.r);
    return { x: v.cx + d.x, y: v.cy + d.y };
  };
  const clamp = (s) => Math.min(most, Math.max(least, s));

  /** The part of the window that nothing covers: its corner, its size, its middle. */
  function view() {
    const w = Math.max(1, innerWidth - inset.left - inset.right),
      h = Math.max(1, innerHeight - inset.top - inset.bottom);
    return { x: inset.left, y: inset.top, w, h, cx: inset.left + w / 2, cy: inset.top + h / 2 };
  }
  const toWorld = (p, c = cam) => {
    const q = about(p, c, 1);
    return { x: (q.x - c.x) / c.s, y: (q.y - c.y) / c.s };
  };
  const toScreen = (p, c = cam) => about({ x: p.x * c.s + c.x, y: p.y * c.s + c.y }, c, -1);

  function set(c) {
    cam = { x: c.x, y: c.y, s: c.s, r: c.r || 0 };
    draw();
    for (const f of heard) f(cam);
  }
  /** The view's place in the address, once it rests. */
  function note() {
    const v = view(),
      w = toWorld({ x: v.cx, y: v.cy });
    const hash = `#@${Math.round(w.x)},${Math.round(w.y)},${+cam.s.toFixed(3)}`;
    if (location.hash != hash) history.replaceState(history.state, "", hash);
  }
  function noteSoon() {
    if (!addressed) return;
    clearTimeout(noting);
    noting = setTimeout(() => ((noting = 0), note()), 250);
  }
  /** A gesture ended: the address has the view at once (a page that loads again just after opens at the same place). */
  function rest() {
    if (!addressed || !noting) return;
    clearTimeout(noting);
    noting = 0;
    note();
  }
  /** Puts the camera, by hand: a move that was on its way stops. */
  function place(c) {
    run++;
    aim = null;
    moved = true;
    set(c);
    noteSoon();
  }
  function panBy(dx, dy) {
    const d = turn(dx, dy, cam.r);
    place({ ...cam, x: cam.x + d.x, y: cam.y + d.y });
  }
  /** Zooms k times closer; the surface's point under (px, py) stays there. */
  function zoomed(px, py, k, c = cam) {
    const s = clamp(c.s * k),
      q = about({ x: px, y: py }, c, 1);
    return { ...c, x: q.x - ((q.x - c.x) / c.s) * s, y: q.y - ((q.y - c.y) / c.s) * s, s };
  }
  const zoomAt = (px, py, k) => place(zoomed(px, py, k));
  /** The camera that shows a rectangle of the surface whole, in the clear part of the window. */
  function fit(r, pad = 48, max = 1) {
    const v = view(),
      s = clamp(Math.min(max, (v.w - 2 * pad) / Math.max(1, r.w), (v.h - 2 * pad) / Math.max(1, r.h)));
    return { x: v.cx - (r.x + r.w / 2) * s, y: v.cy - (r.y + r.h / 2) * s, s };
  }
  /** The camera of an empty canvas: its point (0, 0) in the corner of the clear part, at 100%. */
  const home = () => ({ x: view().x, y: view().y, s: 1 });
  /** Moves the camera smoothly. A move by hand meanwhile stops it. `auto`: not a person's move. */
  function glide(to, ms = 320, auto = false) {
    if (!auto) moved = true;
    const id = ++run,
      from = cam,
      t0 = performance.now();
    aim = to;
    // (A note of the view that was due waits for the move's end.)
    clearTimeout(noting);
    noting = 0;
    if (still() || ms <= 0) return void ((aim = null), set(to), noteSoon());
    const ease = (p) => (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2);
    const step = (now) => {
      if (id != run) return;
      const p = Math.min(1, (now - t0) / ms),
        k = ease(p);
      // (The zoom goes by its ratio, so the move looks even.)
      const s = from.s * (to.s / from.s) ** k;
      set({ x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k, s, r: from.r + swing(from.r, to.r || 0) * k });
      if (p < 1) requestAnimationFrame(step);
      else (aim = null), noteSoon();
    };
    requestAnimationFrame(step);
  }
  /** The camera that the address names; null if it names none. */
  function fromAddress() {
    const m = addressed ? ADDRESS.exec(location.hash) : null;
    if (!m) return null;
    const v = view(),
      s = clamp(+m[3]);
    return { x: v.cx - m[1] * s, y: v.cy - m[2] * s, s };
  }
  /** The first view: the one in the address, else all of `bounds` (a rectangle of the surface), else its middle. */
  function open(bounds) {
    run++;
    aim = null;
    moved = false;
    set(fromAddress() ?? (bounds ? fit(bounds) : home()));
  }
  /** What covers the window's edges changed (bars, a panel): the same point of the surface stays in the middle. */
  function setInset(to, ms = 360) {
    const was = view();
    inset = { top: +to?.top || 0, right: +to?.right || 0, bottom: +to?.bottom || 0, left: +to?.left || 0 };
    const now = view();
    // (From where a move that is on its way will end: a second change meanwhile loses none of the first. The first
    // time, as the page opens, with no move to see.)
    const c = aim ?? cam;
    if (now.cx != was.cx || now.cy != was.cy) glide({ ...c, x: c.x + now.cx - was.cx, y: c.y + now.cy - was.cy }, covered ? ms : 0, true);
    covered = true;
  }
  addEventListener("resize", () => {
    const dx = (innerWidth - size.w) / 2,
      dy = (innerHeight - size.h) / 2;
    size = { w: innerWidth, h: innerHeight };
    if (dx || dy) set({ ...cam, x: cam.x + dx, y: cam.y + dy });
  });
  if (addressed)
    addEventListener("hashchange", () => {
      const c = fromAddress();
      if (c) glide(c);
    });
  // Erga's zoom keys and menu zoom the camera (k times closer; 0: everything). The page has the whole window: Erga
  // says what its bars and its agent's panel cover of it.
  window.ergaZoom = (k) => glide(k > 0 ? zoomed(view().cx, view().cy, k) : (o.whole?.() ?? home()), 200);
  window.ergaInset = (to) => setInset(to);
  // (Nothing scrolls here: where Erga would scroll a page to keep the caret over its keyboard strip, the surface moves.)
  window.ergaPan = (dx, dy) => panBy(dx, dy);

  // --- The gestures ---------------------------------------------------------------------------------------------
  const pointers = new Map();
  /** What the press in progress does (move, up, cancel), and two fingers' last middle and distance. */
  let handler = null,
    pinch = null;
  const pt = (e) => ({ x: e.clientX, y: e.clientY });
  const two = () => {
    const [a, b] = [...pointers.values()];
    return { mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
  };
  /** A drag that moves the surface. */
  function pan(e) {
    let last = pt(e),
      moved = false;
    const end = () => html.classList.remove("stage-pan");
    return {
      move(e) {
        const p = pt(e);
        if (!moved && Math.hypot(p.x - last.x, p.y - last.y) < 4) return;
        if (!moved) html.classList.add("stage-pan");
        moved = true;
        panBy(p.x - last.x, p.y - last.y);
        last = p;
      },
      up: end,
      cancel: end,
    };
  }
  addEventListener("pointerdown", (e) => {
    if (o.ignore?.(e) || (e.button != 0 && e.button != 1)) return;
    pointers.set(e.pointerId, pt(e));
    try {
      html.setPointerCapture(e.pointerId);
    } catch {
      /* a pointer that is gone */
    }
    if (pointers.size == 2) {
      // A second finger: the two pinch and pan, and what the first one did is undone.
      handler?.cancel();
      handler = null;
      pinch = two();
    } else if (pointers.size == 1) {
      handler = stage.press?.(e) ?? pan(e);
      handler.id = e.pointerId;
    }
  });
  addEventListener("pointermove", (e) => {
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, pt(e));
    if (pinch) {
      if (pointers.size < 2) return;
      const now = two();
      if (pinch.mid) {
        const z = zoomed(pinch.mid.x, pinch.mid.y, now.dist / pinch.dist),
          d = turn(now.mid.x - pinch.mid.x, now.mid.y - pinch.mid.y, z.r);
        place({ ...z, x: z.x + d.x, y: z.y + d.y });
      }
      pinch = now;
    } else if (handler) {
      if (handler.id == e.pointerId) handler.move(e);
    } else stage.hover?.(e);
  });
  const lift = (e) => {
    if (!pointers.delete(e.pointerId)) return;
    if (pinch) {
      // (The finger that stays does nothing more.)
      pinch = pointers.size ? {} : null;
      if (!pinch) rest();
      return;
    }
    const h = handler;
    if (!h || h.id != e.pointerId) return;
    handler = null;
    if (e.type == "pointercancel") h.cancel();
    else h.up(e);
    rest();
  };
  addEventListener("pointerup", lift);
  addEventListener("pointercancel", lift);
  // Scroll moves the surface; a pinch on a trackpad (or Ctrl and scroll) zooms. The pinch is taken first (capture), so
  // that Erga, which gives a page's pinch to its viewer unless the page took it (preventDefault), leaves it here: else
  // the camera zoomed twice, here at the fingers and there around the middle, and went on moving after they stopped.
  const unitOf = (e) => (e.deltaMode == 1 ? 16 : e.deltaMode == 2 ? innerHeight : 1);
  addEventListener(
    "wheel",
    (e) => {
      if (!(e.ctrlKey || e.metaKey) || o.ignore?.(e)) return;
      e.preventDefault();
      zoomAt(e.clientX, e.clientY, Math.exp(-Math.max(-40, Math.min(40, e.deltaY * unitOf(e))) * 0.008));
    },
    { passive: false, capture: true }
  );
  addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || e.metaKey || e.defaultPrevented || o.ignore?.(e)) return;
      // A field with its own scroll keeps it. A checkbox in a mock has none.
      const field = e.composedPath()[0]?.closest?.("input, select, textarea");
      if (field && (field.scrollHeight > field.clientHeight || field.scrollWidth > field.clientWidth)) return;
      e.preventDefault();
      // (Shift and the wheel moves sideways. macOS gives it so, as deltaX; Windows and Linux give deltaY, with the key.)
      const side = e.shiftKey && !e.deltaX;
      panBy(-(side ? e.deltaY : e.deltaX) * unitOf(e), side ? 0 : -e.deltaY * unitOf(e));
    },
    { passive: false }
  );
  // Safari's own pinch on a trackpad (taken first too). (On a touch screen the two fingers above do it.)
  let pinched = 1;
  const first = { capture: true };
  addEventListener(
    "gesturestart",
    (e) => {
      e.preventDefault();
      pinched = 1;
    },
    first
  );
  addEventListener(
    "gesturechange",
    (e) => {
      e.preventDefault();
      if (pointers.size < 2) zoomAt(e.clientX, e.clientY, e.scale / pinched);
      pinched = e.scale;
    },
    first
  );
  addEventListener("gestureend", (e) => e.preventDefault(), first);

  const stage = {
    /** A press on the surface: answers what it does ({ move(e), up(e), cancel() }), or null for a drag that pans. */
    press: null,
    /** The pointer moved with nothing pressed. */
    hover: null,
    get cam() {
      return cam;
    },
    get moved() {
      return moved;
    },
    view,
    toWorld,
    toScreen,
    place,
    /** Puts the camera with no mark of a hand's move and no note in the address: a page's own flight, frame by frame. */
    set(c) {
      run++;
      aim = null;
      set(c);
    },
    panBy,
    zoomAt,
    zoomed,
    fit,
    home,
    glide,
    open,
    setInset,
    pan,
    /** Other elements move with the camera now (one of them was put anew in the page). */
    setLayers(list) {
      layers = list;
      draw();
    },
    /** Ends the press in progress, undone. */
    cancel() {
      handler?.cancel();
      handler = null;
    },
    /** Hears each move of the camera; answers what stops it. */
    onMove(f) {
      heard.add(f);
      return () => heard.delete(f);
    },
  };
  return stage;
}
