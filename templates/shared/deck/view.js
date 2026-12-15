// deck/view.js: where the slide sits in the deck editor's window (deck/editor.js), and how it is zoomed.
//
// The slide's place (hands.js, slidePlace: beside the list on a desktop, over the tools on a phone), written as a
// style of the page; a phone's zoom while a person types (the text at 16 px, the caret in sight); and a person's own
// zoom of the slide alone (zoomBy). `h` is the editor: its deck, its elements (ed, stagewin, curtains), its selection
// (h.sel), and its drawFrames and objectMode.

import { alignOf } from "./bars.js";
import { clamp, panTo, slidePlace, zoomed } from "./hands.js";

export function makeView(h) {
  const { deck, ed, stagewin, curtains } = h;
  /** The layout is a phone's (one bar of tools: a row under the slide, or a column beside it), and the pointer is a finger (a tap selects first). */
  let phone = false,
    touch = false,
    /** The list of slides is two wide under the tools (a phone upright), not a column at the side. */
    grid = false,
    /** The room at the window's top that the page's own bar takes (a plain server), or none (in Erga). */
    topRoom = 8,
    /** The slide's place in the window. */
    geo = { side: false, film: 0, rows: 1, x: 0, y: 0, w: 0, h: 0 },
    /** A phone, typing: how the slide is zoomed ({ s, x, y }), so the text is easy to read. */
    zoom = null,
    /** A person's own zoom of the slide ({ s, x, y }): the whole slide at 1. */
    view = { s: 1, x: 0, y: 0 },
    /** Typing in Erga by touch: the px that Erga's own bar of text tools, and the keyboard under it, take at the window's end. */
    strip = 0,
    stripHost = null;

  const sheet = new CSSStyleSheet();
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  function ergaBar() {
    const host = document.querySelector("erga-controls");
    // (Erga writes the bar's height on its controls: the slide follows when it comes, goes, or the keyboard does.)
    if (host && host != stripHost) stripWatch.observe((stripHost = host), { attributes: true, attributeFilter: ["style"] });
    return (h.sel?.text && host && parseFloat(host.style.getPropertyValue("--dock-h"))) || 0;
  }
  const keysWithErga = () => !!document.activeElement?.localName.startsWith("erga-");
  const stripWatch = new MutationObserver(() => {
    const now = ergaBar();
    if (now == strip) return;
    // (Gone on a phone as the keys left the text, by its own key that puts the keyboard away: the typing is over, and
    // the box stays. Not when the keys went to Erga's own box on the page, its link bar: they stay there.)
    if (!now && phone && h.sel?.text && !keysWithErga()) h.objectMode(h.sel.el);
    else layout();
  });
  function layout() {
    const W = innerWidth,
      H = innerHeight,
      top = deck.inErga ? 8 : 58;
    strip = ergaBar();
    ({ phone, ...geo } = slidePlace(W, H, top, strip));
    // A phone, typing under Erga's bar: that bar is the one bar (its Done lets go of the text), and the deck's is away;
    // also while the keys are in Erga's own box on the page (its link bar), which hides that bar for the while.
    const typing = phone && (strip > 0 || (!!h.sel?.text && keysWithErga()));
    const { x, y, w } = geo;
    touch = matchMedia("(pointer: coarse)").matches;
    topRoom = top;
    grid = phone && !geo.side;
    ed.className = `ed ${phone ? "phone" : "desktop"} ${grid ? "grid" : "col"}${geo.side ? " side" : ""}${touch ? " touch" : ""}${W < 780 ? " tight" : ""}${typing ? " typing" : ""}`;
    ed.style.setProperty("--top", top + "px");
    ed.style.setProperty("--film", Math.max(0, geo.film - 4) + "px");
    ed.style.setProperty("--dock-top", geo.y + geo.h + 10 + "px");
    ed.style.setProperty("--film-top", geo.y + geo.h + (typing ? 10 : 68) + "px");
    ed.style.setProperty("--rows", geo.rows);
    Object.assign(
      stagewin.style,
      phone
        ? { inset: "auto", left: x + "px", top: y + "px", width: w + "px", height: geo.h + "px" }
        : { inset: "0", left: geo.film + "px", top: "", width: "", height: "" }
    );
    // A phone: what the zoomed slide would cover around its window is covered instead, in the page's own colour.
    const desk = getComputedStyle(document.body).backgroundColor;
    curtains.innerHTML = phone
      ? [
          `left:0;top:0;right:0;height:${y}px`,
          `left:0;top:${y + geo.h}px;right:0;bottom:0`,
          `left:0;top:${y}px;width:${x}px;height:${geo.h}px`,
          `left:${x + w}px;top:${y}px;right:0;height:${geo.h}px`,
        ]
          .map((s) => `<i style="${s};background:${desk}"></i>`)
          .join("")
      : "";
    view = zoomed(view, geo, 1, { x: 0, y: 0 });
    applyZoom();
  }
  function paint() {
    const z = (phone && zoom) || (view.s > 1 ? view : null);
    sheet.replaceSync(
      `erga-steps { display: none !important; }
body > section > .box:focus { outline: none; }
@media screen { html body > section { position: fixed !important; left: ${geo.x}px !important; top: ${geo.y}px !important; width: ${geo.w}px !important; margin: 0 !important;
  border-radius: ${geo.w < innerWidth ? 6 : 0}px; box-shadow: var(--erga-pop-shadow) !important;
  overflow: ${phone && !z ? "clip" : "visible"} !important;${phone ? "" : ` clip-path: inset(-200vh -200vw -200vh ${((geo.film - geo.x - (z?.x ?? 0)) / (z?.s ?? 1)).toFixed(1)}px);`} transform-origin: 0 0; transform: ${z ? `translate(${z.x.toFixed(1)}px, ${z.y.toFixed(1)}px) scale(${z.s.toFixed(3)})` : "none"};${phone && z != view ? " transition: transform 260ms cubic-bezier(.3, 0, .15, 1);" : ""} } }
@media (prefers-reduced-motion: reduce) { html body > section { transition: none !important; } }` +
        // A desktop: the slide's notes are under it, to type in (slides.js hides them everywhere else).
        (phone
          ? ""
          : `\nhtml body > section > aside:nth-child(n) { display: block !important; position: absolute; left: 0; top: calc(100% + 10px); box-sizing: border-box; width: 100%; min-height: 20px; max-height: 40px; overflow: auto; margin: 0; padding: 0 2px; font: 13px/20px var(--erga-ui, system-ui); letter-spacing: 0; text-align: left; color: var(--erga-soft, #808088); }
html body > section > aside:nth-child(n) > * { margin: 0; font: inherit; color: inherit; }`)
    );
    h.drawFrames();
    // (The frames follow the slide while it zooms.)
    if (phone) for (const t of [90, 180, 280, 340]) setTimeout(() => !h.stopped && h.drawFrames(), t);
  }

  // A phone, typing: the slide zooms until the text is 16 px, and follows the caret.
  function applyZoom() {
    const el = phone && h.sel?.text && h.sel.el.isConnected ? h.sel.el : null;
    if (!el) {
      zoom = null;
      return paint();
    }
    const f = parseFloat(getComputedStyle(el).fontSize) || 12,
      s = Math.max(clamp(16 / f, 1, 3), view.s),
      bw = el.offsetWidth * s;
    // (The same box at the same size keeps its place: where the caret, or a tap, last put it. A pinch while typing makes
    // the text larger, and the caret stays in sight: the box is placed again.)
    if (zoom?.el != el || zoom.s != s)
      zoom = { el, s, x: bw <= geo.w - 16 ? (geo.w - bw) / 2 - el.offsetLeft * s : 10 - el.offsetLeft * s, y: 14 - el.offsetTop * s };
    followCaret(true);
  }
  /**
   * A person's zoom (Erga's keys and its pinch: window.ergaZoom; two fingers; the wheel moves it): the slide alone,
   * never the bars or the list. `at`: the point of the window that stays where it is (none: the slide's middle).
   */
  function zoomBy(by, at, dx = 0, dy = 0) {
    const inside = at && at.x >= geo.x && at.x <= geo.x + geo.w && at.y >= geo.y && at.y <= geo.y + geo.h;
    view = zoomed(view, geo, by, inside ? { x: at.x - geo.x, y: at.y - geo.y } : { x: geo.w / 2, y: geo.h / 2 }, dx, dy);
    applyZoom();
  }
  function caretRect() {
    const s = document.getSelection();
    if (s?.rangeCount && h.sel.el.contains(s.focusNode)) {
      const range = s.getRangeAt(0).cloneRange();
      range.collapse(false);
      const r = range.getClientRects()[0];
      if (r?.height) return r;
      const n = s.focusNode,
        at = (n.nodeType == 1 ? n : n.parentElement).getBoundingClientRect();
      const a = alignOf(h.sel.el);
      return { left: a == "center" ? at.left + at.width / 2 : a == "right" ? at.right : at.left, top: at.top, bottom: at.bottom };
    }
    const r = h.sel.el.getBoundingClientRect();
    return { left: r.left, top: r.top, bottom: r.bottom };
  }
  /** The zoomed slide follows the caret. `tapped`: a tap put the caret there (no key did): it goes to the window's middle, and shows what is beside it. */
  function followCaret(always, tapped) {
    if (!zoom || !h.sel?.el.isConnected) return;
    const sr = h.sel.el.parentElement.getBoundingClientRect(),
      k = sr.width / geo.w || 1,
      c = caretRect(),
      before = `${zoom.x},${zoom.y}`;
    // (The caret's place on the unzoomed slide.)
    panTo(zoom, geo, { x: (c.left - sr.left) / k, top: (c.top - sr.top) / k, bottom: (c.bottom - sr.top) / k }, tapped);
    if (always || before != `${zoom.x},${zoom.y}`) paint();
  }

  return {
    layout,
    zoomBy,
    followCaret,
    /** After the selection changed: the slide's place (Erga's bar came or went), or the phone's zoom on the text. */
    follow: () => (ergaBar() != strip ? layout() : applyZoom()),
    stop() {
      stripWatch.disconnect();
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s != sheet);
    },
    get phone() {
      return phone;
    },
    get touch() {
      return touch;
    },
    get grid() {
      return grid;
    },
    get topRoom() {
      return topRoom;
    },
    get geo() {
      return geo;
    },
    /** How many times closer than the whole slide a person's zoom is. */
    get s() {
      return view.s;
    },
    /** A phone's zoom on the text that is typed in is on. */
    get typing() {
      return !!(phone && zoom);
    },
  };
}
