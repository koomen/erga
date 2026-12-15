// Zooming the document, not Erga: ⌘+ and ⌘− (Ctrl on other systems), ⌘0, a pinch on the trackpad (a wheel with
// ctrlKey; Safari's gesture events) and Ctrl with the mouse wheel would zoom the whole window, the bars and the agent
// too. The viewer takes them instead, wherever they happen (the shell, the frame, the page), keeps the zoom (zoomStep:
// one state, one function) and draws the page's frame at it (client/viewer/zoom.ts; viewer-band.css,
// html.erga-zoomed). Viewing, at rest the page is laid out again for its place at the level, as the browser's own zoom
// does: its frame is `level` times smaller than its place, and drawn that much larger, so it fills the place and
// nothing is cut off. Editing, the page keeps the width it has at 100%, the layout its readers get, and is only
// magnified: wider than its place, the wheel moves it across, and it scrolls down as it always does (Keep). During a pinch the page keeps its layout and only its picture scales, around the pinch's point, so the
// text stays under the fingers; when the pinch rests, the page is laid out again, and that point stays where it is on
// the screen (zoomAim; page-runtime/reader/reader.ts scrolls it there). A page that zooms itself (window.ergaZoom: a
// canvas's camera) gets the gestures instead.
//
// Fit (the zoom's menu) is a level that follows the page's place: its text, or its slide, as large as the place lets it
// be with a gutter at each side (fitLevel, gutterOf), again each time the place gets another size (the window, the
// agent's panel) or the page says other edges. A level, a key, a pinch or ⌘0 leaves it; the wheel does not.
//
// A column page (most documents: its text is one column, whose edges the page says: Band) is only magnified, viewing
// and editing alike, and never laid out again: what shows when a pinch rests is what showed as it ended. Larger than
// 100%, its text stays where it is across while it fits in the place (a pinch keeps the point under the fingers only up
// and down), and when it is wider, the pinch and the wheel move it no further than the text's edges; past the page's end
// the wheel moves its picture up and down, so that its every part shows. Smaller, it sits in the middle, its top under
// the bars, and its window is that much taller, so that it reaches the place's bottom. (No page's frame is told that
// a pinch goes on, with will-change: the browser would draw it again when the pinch stops.)
//
// A column page that has the whole window (a paper: templates/shared/typeset.js; window.ergaInset, the agent's panel over
// its side) is a column page in the part that the panel leaves clear (`Pad`, pictureOf): its place for the zoom is that
// part, as a document's frame is, and what covers it is said in its px at 100% (client/viewer/band.ts), so that it too
// is never laid out again. A page whose text is not its body's own paragraphs names its column itself
// (window.ergaColumn: page-runtime/reader/page-edges.ts).
//
// A deck (a page that fits itself: its slide, whose edges it says, Band) is only magnified too. On each axis, a slide
// smaller than its place sits in the place's middle, and a pinch keeps it there; larger, the pinch keeps the point under
// the fingers, and the wheel moves it that way, to the slide's edges and no further. At 100% it is where the page put it.
//
// Trap: the browser's own pinch (the whole window larger: visualViewport.scale)
// has no way back from a script. While the window is zoomed so, a pinch stays
// the browser's (catchZoomGestures' `when`), or nobody could pinch back out to
// the bars; and a wheel that can't be cancelled is a pinch the browser has
// already: zooming the page with it too would zoom twice.

import { normalizePagePath } from "./live-scope";
import { TOP_ROOM } from "./top-room";

export const MIN_ZOOM = 0.5,
  MAX_ZOOM = 2;
/** The browser's own steps, for the keys and the mouse wheel. */
const STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
export const clampZoom = (z: number) => (Number.isFinite(z) ? Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z)) : 1);

/**
 * A pinch sticks at 100%: its level holds at exactly 1 while the fingers spread or close 10% in all (5% each way,
 * in the log of their ratio), then goes on from 1, smoothly. 10%: more than a pinch's jitter as the fingers lift
 * (2-3%), so a pinch that ends near 100% rests at 100%; less than a slow pinch's tenth of a second, so it never
 * feels stuck. The pinch keeps its own measure (`raw`: the log of the fingers' ratio, with the detent in it).
 */
export const DETENT = Math.log(1.1) / 2;
export const detentLevel = (raw: number) => clampZoom(Math.exp(Math.sign(raw) * Math.max(0, Math.abs(raw) - DETENT)));
export const detentRaw = (level: number) => {
  const u = Math.log(clampZoom(level));
  return u == 0 ? 0 : u + Math.sign(u) * DETENT;
};
/** A pinch's measure after `by` more, from `s`: it stops at the levels' ends, so a pinch back turns at once. */
const pinchRaw = (s: Shown, by: number) =>
  Math.min(detentRaw(MAX_ZOOM), Math.max(detentRaw(MIN_ZOOM), (s.phase == "pinching" ? s.raw : detentRaw(s.level)) + Math.log(by)));

/** The next step in (1) or out (-1) from `z`, which may be between steps (after a pinch). */
export function stepZoom(z: number, dir: 1 | -1): number {
  if (dir > 0) return STEPS.find((s) => s > z + 0.001) ?? MAX_ZOOM;
  return [...STEPS].reverse().find((s) => s < z - 0.001) ?? MIN_ZOOM;
}

/** What a zoom key does: a step in or out, back to 100% ("reset"), or null for any other key. */
export function zoomKey(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean }, isMac: boolean): 1 | -1 | "reset" | null {
  if (!(isMac ? e.metaKey : e.ctrlKey) || e.altKey) return null;
  if (e.key == "=" || e.key == "+") return 1;
  if (e.key == "-" || e.key == "_") return -1;
  if (e.key == "0") return "reset";
  return null;
}

/**
 * The page's point that stays where it is on the screen as the viewer lays it out again (zoomAim): the page scrolls it
 * there once its window is `w` px wide.
 */
export type ZoomAim = { type: "erga-zoom-aim"; x: number; y: number; to: number; w: number; top: boolean };

/** A part of the page's window: px of the page, from its left edge and from its top. */
export type Shows = { left: number; right: number; top: number; bottom: number };

/** The viewer's word to the page on the zoom (client/viewer/zoom.ts), viewing and editing alike. */
export type Zoomed = {
  type: "erga-zoomed";
  /** The level the page's frame is drawn at. */
  zoom: number;
  /** The levels the page is laid out for, across and down (layOf). */
  lay: Lay;
  /** The browser has the whole window zoomed (its own pinch): a pinch on the page stays the browser's. */
  pinched: boolean;
  /** No zoom now (full screen): the keys and gestures are the browser's. */
  off: boolean;
  /** What of its layout the page keeps (Keep): drawn larger than its place, the wheel moves it (erga-pan); a column page, also past its end. */
  keep: Keep;
  /** The part of the page that shows on the screen, px of the page's window, after the zoom: not what the agent's panel covers. */
  shows: Shows;
};

/** A zoom asked for: a step (the keys, a mouse wheel's notch), or a factor (a pinch, as it goes). */
export type ZoomBy = { step: 1 | -1 } | { by: number };

/** A wheel with ctrlKey: a mouse wheel's notch is a step; a trackpad's pinch comes in small, fractional deltas. */
export function wheelZoom(e: { deltaY: number; deltaMode: number }): ZoomBy | null {
  if (!e.deltaY) return null;
  if (e.deltaMode != 0 || (Number.isInteger(e.deltaY) && Math.abs(e.deltaY) >= 50)) return { step: e.deltaY < 0 ? 1 : -1 };
  return { by: Math.exp(-Math.max(-50, Math.min(50, e.deltaY)) / 100) };
}

/** The level after `z` takes `zoom`. */
export const applyZoom = (z: number, zoom: ZoomBy) => clampZoom("step" in zoom ? stepZoom(z, zoom.step) : z * zoom.by);

/** A zoom as a factor, for a page that zooms itself (window.ergaZoom): a step is a quarter closer, or back. */
export const zoomFactor = (zoom: ZoomBy) => ("step" in zoom ? (zoom.step > 0 ? 1.25 : 0.8) : zoom.by);

/** A point in the page's place on the screen: px from its top left. */
export type Point = { x: number; y: number };

/**
 * What of its layout the page keeps as it zooms. "none": it is laid out again for its place at the level, as the
 * browser's own zoom does (viewing). "width": the width it has at 100%, which its readers get; only its window's height
 * is laid out again, so that it scrolls down as always (editing). Wider than its place, it moves across (`x`); narrower,
 * it sits in the middle. "all": a page that fits itself to its window (a deck's slide: erga/steps says so), which laid
 * out again would only fit itself again: its picture is larger or smaller, moved `x`, `y`; larger than its place, it
 * covers it and the wheel moves around in it; smaller, it sits in the middle. "column": a page whose text is one column
 * (`Band`): only magnified, never laid out again (above).
 */
export type Keep = "none" | "width" | "all" | "column";

/** The edges of a column page's text (across: `t` and `b` are not used), or of a deck's slide: px of the page at 100%, from its top left. */
export type Band = { l: number; t: number; r: number; b: number };

/**
 * The gutter of a place `w` px wide: the room that Fit leaves between the place's edges and a column page's text or a
 * deck's slide, and the least that the wheel leaves there as it moves a column across. px of the screen: 4% of the
 * place, from the reader's own gutter on a phone (18 px: templates/shared/erga.css) to 64 px on a wide window.
 */
export const gutterOf = (w: number) => Math.round(Math.min(64, Math.max(18, w / 25)));

/**
 * What of its layout the page keeps: a deck keeps all of it; editing keeps its 100% width on wide windows so the
 * readers' layout stays fixed, while on narrow phones (`narrow`) it reflows (`"none"`) so zoomed-out pages fill the
 * screen width instead of floating in a narrow strip.
 */
export function keepFor(o: { fits: boolean; column: boolean; editing: boolean; narrow: boolean }): Keep {
  return o.fits ? "all" : o.column ? "column" : o.editing && !o.narrow ? "width" : "none";
}

/** The levels the page's frame is laid out for: its place's width (`w`) and height (`h`), divided by these. */
export type Lay = { w: number; h: number };

/**
 * The document's zoom. `level`: how much larger than its own size the page is drawn. Still, the page is laid out for
 * its place at that level (but what it keeps: Keep), and fills it. "pinching": a pinch goes on: the page keeps the layout it had (`lay`: the
 * level it is laid out for), and its picture is scaled to `level` and moved `x`, `y` px from the place's top left, so
 * that the page's point under the pinch's point `at` stays there.
 */
type Shown =
  | { phase: "still"; keep: Keep; band: Band | null; level: number; x: number; y: number }
  | { phase: "pinching"; keep: Keep; band: Band | null; level: number; lay: number; raw: number; x: number; y: number; at: Point };
/** `fit`: the level follows the place (Fit, above). */
export type Zoom = Shown & { fit: boolean };

/**
 * Fit's level in a place `w` by `h` px: a column page's text as wide as the place less its gutter at each side; a
 * deck's slide as large as the place lets it be, with that gutter at its sides; any other page fills its place at 100%
 * already.
 */
export function fitLevel(keep: Keep, band: Band | null, w: number, h: number): number {
  if (!band || !(band.r > band.l) || !(w > 0)) return 1;
  const room = w - 2 * gutterOf(w),
    wide = band.r - band.l;
  // (Smaller than 100%, the page sits in the place's middle, and its text's middle may be elsewhere, as beside a
  // scrollbar: the edge of its text that is farther from the place's middle fits.)
  if (keep == "column") return clampZoom(room > wide ? room / wide : room / 2 / Math.max(w / 2 - band.l, band.r - w / 2));
  if (keep == "all" && band.b > band.t && h > 0) return clampZoom(Math.min(room / wide, h / (band.b - band.t)));
  return 1;
}

/** A phone: a narrow window whose pointer is a finger. It keeps no level (client/viewer/zoom.ts). */
export const PHONE = "(max-width: 759.98px) and (pointer: coarse)";
/** Where this browser keeps a page's level: each page of a document its own (the path from the document's root). */
export const zoomPlace = (doc: string, page: string | null | undefined) => `erga:zoom:v2:${doc}:${normalizePagePath(page)}`;
/** What this browser keeps of a page's zoom: its level, and Fit ("fit:" and the level it had). */
export const keptZoom = (v: string | null) => ({ fit: !!v?.startsWith("fit:"), level: clampZoom(Number(v?.replace(/^fit:/, "") || 1)) });
export const keepZoom = (s: { fit: boolean; level: number }) =>
  s.fit || s.level != 1 ? `${s.fit ? "fit:" : ""}${Math.round(s.level * 1000) / 1000}` : null;

export type ZoomEvent =
  /** A zoom, around the point `at` of the page's place (null: its middle), which is `w` by `h` px. */
  | { type: "zoom"; by: ZoomBy; at: Point | null; w: number; h: number }
  /** A level picked (the zoom's menu), around the middle of the page's place, which is `w` by `h` px. */
  | { type: "to"; level: number; w: number; h: number }
  /** Fit picked (the zoom's menu). */
  | { type: "fit"; w: number; h: number }
  /** The page's place is `w` by `h` px now (the window, the agent's panel). */
  | { type: "size"; w: number; h: number }
  /** The wheel, on a page that keeps its width or fits itself: its picture moves `dx`, `dy` px the other way. */
  | { type: "pan"; dx: number; dy: number; w: number; h: number }
  /** What of its layout the page keeps now (a page came, or said it fits itself or where its column is; the editor opened or closed). */
  | { type: "keep"; keep: Keep; band: Band | null; w: number; h: number }
  /** Back to 100%. */
  | { type: "reset" }
  /** REST_MS after the pinch's last move. */
  | { type: "rest"; w: number; h: number };

/**
 * draw: the frame at the state (and first, where the page is laid out again, zoomAim: the point that stays). wait: "rest"
 * after REST_MS. save: the level, for this document. say: the level, in a toast.
 */
export type ZoomEffect = "draw" | "wait" | "save" | "say";

/** A pinch is over this long after its last move. */
export const REST_MS = 160;

/** The levels the page is laid out for, across and down. */
export function layOf(s: Shown): Lay {
  const lay = s.phase == "pinching" ? s.lay : s.level;
  if (s.keep == "column") return { w: 1, h: Math.min(1, s.level) };
  return s.keep == "all" ? { w: 1, h: 1 } : s.keep == "width" ? { w: 1, h: lay } : { w: lay, h: lay };
}

/**
 * Where a deck's picture sits on one axis (`v`: x or y) at `level`, for its slide from `a` to `b` (px of the page; null:
 * all of it) in a place `size` px long: smaller than the place, the slide in its middle; larger, within its edges.
 */
function deckAxis(v: number, level: number, a: number | null, b: number | null, size: number): number {
  const sz = Number.isFinite(size) && size > 0 ? size : 0,
    lo = a ?? 0,
    hi = b ?? sz;
  if ((hi - lo) * level <= sz) return sz / 2 - ((lo + hi) / 2) * level;
  return Math.min(-lo * level, Math.max(sz - hi * level, Number.isFinite(v) ? v : 0));
}

/** Where a deck's picture is at `level`, around `x`, `y`, in a place `w` by `h` px: deckAxis, across and down. */
const deckAt = (band: Band | null, level: number, x: number, y: number, w: number, h: number) =>
  level == 1
    ? { x: 0, y: 0 }
    : { x: deckAxis(x, level, band?.l ?? null, band?.r ?? null, w), y: deckAxis(y, level, band?.t ?? null, band?.b ?? null, h) };

/** A still state: its picture moved `x` (a page that keeps its width, within its place `w` by `h`; a deck: deckAt); else at 0. */
function still(keep: Keep, band: Band | null, level: number, x: number, y: number, w: number, h: number): Shown {
  if (keep == "all") return { phase: "still", keep, band, level, ...deckAt(band, level, x, y, w, h) };
  const sz = Number.isFinite(w) && w > 0 ? w : 0,
    v = Number.isFinite(x) ? x : 0,
    across = level >= 1 ? Math.min(0, Math.max(sz * (1 - level), v)) : (sz * (1 - level)) / 2;
  return { phase: "still", keep, band: null, level, x: keep == "none" ? 0 : across, y: 0 };
}

const num = (n: number) => (Number.isFinite(n) ? n : 0);

/** Where a column page's picture sits across (`x`) at `level`, in a place `w` px wide: zoom.ts, above. */
function across(x: number, level: number, band: Band, w: number): number {
  if (level <= 1) return (w * (1 - level)) / 2;
  const mid = (band.l + band.r) / 2,
    lo = w - gutterOf(w) - band.r * level,
    hi = gutterOf(w) - band.l * level;
  // (The text fits: where its middle is at 100%, inside the place's edges. Wider: within its edges.)
  return lo >= hi ? Math.min(lo, Math.max(hi, mid * (1 - level))) : Math.min(hi, Math.max(lo, x));
}

/** Where a column page's picture sits up and down (`y`) at `level`, in a place `h` px tall: zoom.ts, above. */
function upDown(y: number, level: number, h: number): number {
  return level < 1 ? Math.min(TOP_ROOM * (1 - level), Math.max(0, y)) : Math.min(0, Math.max(h * (1 - level), y));
}

/** A column page's zoom (zoomStep, for keep "column"). */
function columnStep(s: Shown, e: Exclude<ZoomEvent, { type: "keep" | "fit" | "size" }>): { state: Shown; effects: ZoomEffect[] } {
  const none = { state: s, effects: [] },
    band = s.band!;
  const at = (level: number, x: number, y: number, w: number, h: number) => ({
    keep: s.keep,
    band,
    level,
    x: across(x, level, band, w),
    // (Smaller than 100%: its top under the bars.)
    y: level < 1 ? TOP_ROOM * (1 - level) : upDown(y, level, h),
  });
  switch (e.type) {
    case "zoom": {
      const step = "step" in e.by,
        raw = "by" in e.by ? pinchRaw(s, e.by.by) : 0,
        level = "by" in e.by ? detentLevel(raw) : applyZoom(s.level, e.by);
      if (step ? level == s.level && s.phase == "still" : s.phase == "pinching" && raw == s.raw) return none;
      const w = num(e.w),
        h = num(e.h),
        // (A key keeps the line at the window's top where it is, as a page at its top keeps its top.)
        p = !step && e.at ? { x: num(e.at.x), y: num(e.at.y) } : { x: w / 2, y: step ? 0 : h / 2 },
        k = level / s.level,
        next = at(level, p.x - (p.x - s.x) * k, p.y - (p.y - s.y) * k, w, h);
      if (step) return { state: { phase: "still", ...next }, effects: ["draw", "save", "say"] };
      return { state: { phase: "pinching", ...next, lay: 1, raw, at: p }, effects: ["draw", "wait"] };
    }
    case "to": {
      const level = clampZoom(e.level),
        k = level / s.level,
        w = num(e.w),
        h = num(e.h);
      if (level == s.level && s.phase == "still") return none;
      return {
        state: { phase: "still", ...at(level, w / 2 - (w / 2 - s.x) * k, s.y * k, w, h) },
        effects: ["draw", "save"],
      };
    }
    case "pan": {
      if (s.phase != "still") return none;
      const x = s.level > 1 ? across(s.x - num(e.dx), s.level, band, num(e.w)) : s.x,
        y = upDown(s.y - num(e.dy), s.level, num(e.h));
      return x == s.x && y == s.y ? none : { state: { ...s, x, y }, effects: ["draw"] };
    }
    case "reset":
      return s.phase == "still" && s.level == 1
        ? none
        : { state: { phase: "still", keep: s.keep, band, level: 1, x: 0, y: 0 }, effects: ["draw", "save", "say"] };
    case "rest": {
      if (s.phase != "pinching") return none;
      // (Where it is: nothing moves at rest. Near 100% it is 100% already: the detent.)
      return { state: { phase: "still", keep: s.keep, band, level: s.level, x: s.x, y: s.y }, effects: ["draw", "save"] };
    }
  }
}

export function zoomStep(s: Zoom, e: ZoomEvent): { state: Zoom; effects: ZoomEffect[] } {
  if (e.type == "fit" || e.type == "size") {
    if (e.type == "size" && !s.fit) return { state: s, effects: [] };
    const to = shownStep(s, { type: "to", level: fitLevel(s.keep, s.band, e.w, e.h), w: e.w, h: e.h });
    // (Fit picked shows "Fit" and is kept, at the level it has already too.)
    return { state: { ...to.state, fit: true }, effects: e.type == "fit" && !s.fit ? ["draw", "save"] : to.effects };
  }
  const next = shownStep(s, e);
  // The wheel and the page's own news keep Fit (a new column: its level again); the rest leave it.
  if (s.fit && (e.type == "pan" || e.type == "rest")) return { state: { ...next.state, fit: true }, effects: next.effects };
  if (s.fit && e.type == "keep") {
    if (!next.effects.length) return { state: s, effects: [] };
    const fit = zoomStep({ ...next.state, fit: true }, { type: "size", w: e.w, h: e.h });
    return { state: fit.state, effects: ["draw", ...fit.effects.filter((f) => f != "draw")] };
  }
  // (Leaving Fit at the level it has: the bar says the level, and it is kept as a level.)
  if (s.fit && !next.effects.length)
    return {
      state: { ...s, fit: false },
      effects: e.type == "reset" || (e.type == "zoom" && "step" in e.by) ? ["draw", "save", "say"] : ["draw", "save"],
    };
  return { state: { ...next.state, fit: false }, effects: next.effects };
}

function shownStep(s: Shown, e: Exclude<ZoomEvent, { type: "fit" | "size" }>): { state: Shown; effects: ZoomEffect[] } {
  const none = { state: s, effects: [] };
  if (s.keep == "column" && s.band && e.type != "keep") return columnStep(s, e);
  switch (e.type) {
    case "zoom": {
      const step = "step" in e.by,
        raw = "by" in e.by ? pinchRaw(s, e.by.by) : 0,
        level = "by" in e.by ? detentLevel(raw) : applyZoom(s.level, e.by);
      if (step ? level == s.level && s.phase == "still" : s.phase == "pinching" && raw == s.raw) return none;
      // The page's point under `at` stays there: its distance from the picture's corner grows with the level.
      const w = Number.isFinite(e.w) ? e.w : 0,
        h = Number.isFinite(e.h) ? e.h : 0,
        rawAt = !step && e.at ? e.at : { x: w / 2, y: h / 2 },
        at = { x: Number.isFinite(rawAt.x) ? rawAt.x : w / 2, y: Number.isFinite(rawAt.y) ? rawAt.y : h / 2 },
        k = level / s.level,
        x = at.x - (at.x - s.x) * k,
        y = at.y - (at.y - s.y) * k;
      if (step) return { state: still(s.keep, s.band, level, x, y, w, h), effects: ["draw", "save", "say"] };
      // (A deck: its slide where it fits, in the middle.)
      const p = s.keep == "all" ? deckAt(s.band, level, x, y, w, h) : { x, y };
      return { state: { phase: "pinching", keep: s.keep, band: s.band, level, lay: layOf(s).h, raw, ...p, at }, effects: ["draw", "wait"] };
    }
    case "to": {
      const level = clampZoom(e.level),
        k = level / s.level,
        w = Number.isFinite(e.w) ? e.w : 0,
        h = Number.isFinite(e.h) ? e.h : 0;
      if (level == s.level && s.phase == "still") return none;
      return {
        state: still(s.keep, s.band, level, w / 2 - (w / 2 - s.x) * k, h / 2 - (h / 2 - s.y) * k, w, h),
        effects: ["draw", "save"],
      };
    }
    case "pan": {
      if (s.keep == "none" || s.phase != "still") return none;
      const dx = Number.isFinite(e.dx) ? e.dx : 0,
        dy = Number.isFinite(e.dy) ? e.dy : 0;
      const next = still(s.keep, s.band, s.level, s.x - dx, s.y - dy, e.w, e.h);
      return next.x == s.x && next.y == s.y ? none : { state: next, effects: ["draw"] };
    }
    case "keep": {
      const band = e.keep == "column" || e.keep == "all" ? e.band : null;
      if (e.keep == s.keep && JSON.stringify(band) == JSON.stringify(s.band)) return none;
      const w = num(e.w),
        h = num(e.h);
      // (A column page: at its top, its text where it is across; the others around the middle.)
      if (e.keep == "column" && band) {
        const level = s.level,
          was = s.keep == "column";
        const x = across(was ? s.x : (w * (1 - level)) / 2, level, band, w),
          y = level < 1 ? TOP_ROOM * (1 - level) : was ? upDown(s.y, level, h) : 0;
        return { state: { phase: "still", keep: "column", band, level, x, y }, effects: ["draw"] };
      }
      return { state: still(e.keep, band, s.level, (w * (1 - s.level)) / 2, (h * (1 - s.level)) / 2, w, h), effects: ["draw"] };
    }
    case "reset":
      return s.phase == "still" && s.level == 1 ? none : { state: still(s.keep, s.band, 1, 0, 0, 0, 0), effects: ["draw", "save", "say"] };
    case "rest":
      return s.phase == "pinching" ? { state: still(s.keep, s.band, s.level, s.x, s.y, e.w, e.h), effects: ["draw", "save"] } : none;
  }
}

/** What the agent's panel covers at the sides of a frame over the whole window (the page keeps clear of it itself): px of the screen. */
export type Pad = { l: number; r: number };
/**
 * What the panel covers of a frame, of the room it takes at each side (`l`, `r`): that room of a frame over the whole
 * window (`whole`); nothing of any other frame, which is beside the panel, and nothing in full screen (`full`), where
 * the frame is over the panel.
 */
export const padOf = (whole: boolean, full: boolean, l: number, r: number): Pad => (whole && !full ? { l, r } : { l: 0, r: 0 });

/**
 * The picture of the page's frame, `w` by `h` px at 100%, of which the panel covers `pad`: how far it is moved across
 * (`x`, from the frame's own corner), the part of the frame that is drawn (`clip`: its place), and the part of the
 * page in sight beside the panel (`shows`): both px of the page's window. A column page's place is the part that the
 * panel leaves clear, as a document's frame is: the state's `x` is from that part's corner, the picture shows only
 * there, and the page keeps the layout it has at 100%, so a point `pad.l` px into the frame stays where it is as the
 * level changes.
 */
export function pictureOf(o: { keep: Keep; level: number; lay: Lay; x: number; y: number; w: number; h: number; pad: Pad }): {
  x: number;
  clip: Shows;
  shows: Shows;
} {
  const column = o.keep == "column",
    x = o.x + (column ? o.pad.l * (1 - o.level) : 0),
    frame = {
      left: Math.max(0, -x / o.level),
      right: Math.min(o.w / o.lay.w, (o.w - x) / o.level),
      top: Math.max(0, -o.y / o.level),
      bottom: Math.min(o.h / o.lay.h, (o.h - o.y) / o.level),
    },
    shows = { ...frame, left: Math.max(frame.left, (o.pad.l - x) / o.level), right: Math.min(frame.right, (o.w - o.pad.r - x) / o.level) };
  return { x, clip: column ? shows : frame, shows };
}

/**
 * Where the page is laid out again (from `s` to `next`, in a place `w` by `h` px): the page's point that stays where it
 * is on the screen (`x`, `y`: px of its window now), the place in its new window it goes to (`to`, px from the top), and
 * the new window's width. The pinch's point, or the middle for a key (`top`: a page at its top stays there). Null: the
 * layout stays.
 */
export function zoomAim(s: Shown, next: Shown, w: number, h: number): Omit<ZoomAim, "type"> | null {
  const was = layOf(s),
    now = layOf(next);
  if ((was.w == now.w && was.h == now.h) || s.keep == "all" || next.keep == "all" || s.keep == "column" || next.keep == "column")
    return null;
  const at = s.phase == "pinching" ? s.at : { x: w / 2, y: h / 2 };
  return { x: (at.x - s.x) / s.level, y: (at.y - s.y) / s.level, to: at.y / next.level, w: w / now.w, top: s.phase != "pinching" };
}

/**
 * Takes the zoom gestures in window `win` from the browser and hands them to `to`, with where they happened: ctrl with
 * the wheel, and on a Mac's Safari its pinch (gesture events), while `when` holds for the gesture (null: one that zooms
 * nothing). On a touch screen (a phone's Safari) the gesture events are taken too, but zoom nothing: the touches zoom
 * (client/viewer/zoom.ts, page-runtime/reader/reader.ts), and a pinch left to Safari is its own: below its least zoom,
 * it shows the tabs. A page that takes a ctrl-wheel itself (a map: preventDefault) keeps it.
 */
export function catchZoomGestures(
  win: Window,
  to: (zoom: ZoomBy, at: { clientX: number; clientY: number }) => void,
  when: (zoom: ZoomBy | null) => boolean = () => true
): () => void {
  const off: (() => void)[] = [];
  const on = (type: string, f: (e: Event) => void, opts?: AddEventListenerOptions) => {
    win.addEventListener(type, f, opts);
    off.push(() => win.removeEventListener(type, f, opts));
  };
  const stop = () => {
    for (const f of off) f();
  };
  on(
    "wheel",
    (e) => {
      const w = e as WheelEvent;
      // (Not cancelable: the browser zooms the window with this pinch already.)
      if (!w.ctrlKey || w.defaultPrevented || !w.cancelable) return;
      const z = wheelZoom(w);
      if (!when(z)) return;
      w.preventDefault();
      if (z) to(z, w);
    },
    { passive: false }
  );
  if (!("GestureEvent" in win)) return stop;
  const touch = navigator.maxTouchPoints > 0;
  const pinch: ZoomBy = { by: 1 };
  let last = 1;
  on("gesturestart", (e) => {
    if (!e.defaultPrevented && when(pinch)) {
      e.preventDefault();
      last = 1;
    }
  });
  on("gesturechange", (e) => {
    if (e.defaultPrevented || !when(pinch)) return;
    e.preventDefault();
    const g = e as Event & { scale?: number; clientX?: number; clientY?: number };
    if (touch || !g.scale || !Number.isFinite(g.scale) || g.scale <= 0) return;
    to({ by: g.scale / last }, { clientX: g.clientX ?? 0, clientY: g.clientY ?? 0 });
    last = g.scale;
  });
  on("gestureend", (e) => {
    if (!e.defaultPrevented && when(pinch)) e.preventDefault();
  });
  return stop;
}
