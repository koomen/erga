// The document's zoom, in the page (shared/browser/zoom.ts): the pinches and the panning of a zoomed page go to the
// viewer, which draws the page's frame at the level (client/viewer/zoom.ts), and the point that was zoomed stays where
// it is as the page is laid out again. A page that zooms itself (window.ergaZoom) says so to the viewer.

import { catchZoomGestures, type ZoomAim, type Zoomed } from "../../shared/browser/zoom";

export function pageZoom(tell: (m: unknown) => void) {
  const root = document.documentElement;
  /** Whether the page zooms itself, as the viewer last heard (null: not yet). */
  let itself: boolean | null = null;
  /** The viewer's last word on the zoom. */
  const said = () => (window.__ergaReader?.zoomed ?? null) as Zoomed | null;
  const pinched = () => said()?.pinched === true;
  catchZoomGestures(
    window,
    (by, e) => tell({ type: "erga-zoom", zoom: by, x: e.clientX, y: e.clientY }),
    (by) => !said()?.off && !(pinched() && (!by || "by" in by))
  );
  // Zoom anchor (shared/browser/zoom.ts): keep the zoomed point fixed across layout resize.
  let aim: { el: Element; part: number; to: number; w: number } | null = null;
  const view = document.createElement("erga-view");
  view.style.cssText = "all: initial; position: fixed; inset: 0; visibility: hidden; pointer-events: none";
  function aimAt(m: ZoomAim) {
    if (m.top && scrollY <= 0) return void (aim = null);
    const el = document.elementFromPoint(Math.max(0, Math.min(m.x, innerWidth - 1)), Math.max(0, Math.min(m.y, innerHeight - 1))) ?? root,
      r = el.getBoundingClientRect();
    aim = { el, part: r.height ? (m.y - r.top) / r.height : 0, to: m.to, w: m.w };
  }
  function keepAim() {
    if (!aim || Math.abs(innerWidth - aim.w) > 1) return;
    const r = aim.el.getBoundingClientRect();
    scrollBy({ top: r.top + aim.part * r.height - aim.to, behavior: "instant" });
    aim = null;
  }
  new ResizeObserver(keepAim).observe(view);
  addEventListener("resize", keepAim);
  // Panning a zoomed page that keeps all or width of its layout; a column page's picture, too, past its end.
  addEventListener(
    "wheel",
    (e) => {
      const z = said();
      if (e.ctrlKey || e.defaultPrevented || !z || z.keep == "none" || z.zoom == 1) return;
      const k = e.deltaMode == 1 ? 16 : 1,
        dx = (e.deltaX || (e.shiftKey ? e.deltaY : 0)) * k,
        dy = e.shiftKey ? 0 : e.deltaY * k;
      if (z.keep == "column" && Math.abs(dy) > Math.abs(dx)) {
        // (Up and down, the page scrolls; at its top or its end, its picture moves.)
        if (dy > 0 ? scrollY + innerHeight < root.scrollHeight - 1 : scrollY > 0) return;
        e.preventDefault();
        return tell({ type: "erga-pan", dx: 0, dy: Math.max(-4999, Math.min(4999, dy)) });
      }
      if (z.zoom < 1) return;
      if ((z.keep == "width" || z.keep == "column") && (!dx || Math.abs(dy) > Math.abs(dx))) return;
      e.preventDefault();
      tell({ type: "erga-pan", dx, dy: z.keep == "all" ? dy : 0 });
    },
    { passive: false, capture: true }
  );
  // Touch pinch-to-zoom and single-finger pan when zoomed. Uses transform-invariant screenX/screenY so scaling or
  // translating #frame never feeds back into the finger span or pan delta, and yields whenever the browser itself is pinched.
  let span = 0,
    finger: { x: number; y: number } | null = null;
  const apart = (t: TouchList) => Math.hypot(t[0].screenX - t[1].screenX, t[0].screenY - t[1].screenY);
  const trackTouches = (t: TouchList) => {
    span = t.length == 2 ? apart(t) : 0;
    finger = t.length == 1 ? { x: t[0].screenX, y: t[0].screenY } : null;
  };
  addEventListener("touchstart", (e) => trackTouches(e.touches), { passive: true });
  addEventListener("touchend", (e) => trackTouches(e.touches), { passive: true });
  addEventListener(
    "touchcancel",
    () => {
      span = 0;
      finger = null;
    },
    { passive: true }
  );
  addEventListener(
    "touchmove",
    (e) => {
      const z = said();
      if (z?.off || itself || e.defaultPrevented || pinched()) return;
      const t = e.touches;
      if (t.length == 2 && span) {
        e.preventDefault();
        const d = apart(t);
        if (d)
          tell({ type: "erga-zoom", zoom: { by: d / span }, x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 });
        span = d;
      } else if (t.length == 1 && finger && z && z.keep != "none" && z.zoom > 1) {
        if (z.keep == "all") e.preventDefault();
        tell({ type: "erga-pan", dx: finger.x - t[0].screenX, dy: z.keep == "all" ? finger.y - t[0].screenY : 0 });
        finger = { x: t[0].screenX, y: t[0].screenY };
      }
    },
    { passive: false }
  );
  const tellItself = (again = false) => {
    const on = typeof (window as Window & { ergaZoom?: unknown }).ergaZoom == "function";
    if (on === itself && !again) return;
    itself = on;
    tell({ type: "erga-zooms", on });
  };
  addEventListener("load", () => tellItself());
  // (A page that zooms itself only at times, a deck while its editor is on, says so with this event.)
  addEventListener("erga-zooms", () => tellItself());

  return {
    said,
    /** The browser's own pinch is on: it moves the picture, not the page. */
    pinched,
    itself: () => itself,
    /** Tells the viewer whether the page zooms itself, if that changed; `again`: in any case. */
    tellItself,
    /** A point waits to be put back where it was on the screen. */
    aimed: () => aim != null,
    aimAt,
    /** The viewer zooms the page: from now on a change of its width puts the point back. */
    watchWidth() {
      if (!view.isConnected) root.append(view);
    },
  };
}
