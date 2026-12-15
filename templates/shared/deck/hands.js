// deck/hands.js: the deck's own rules for a box under a hand, for the deck editor (deck/editor.js).
//
// Where a box of a slide may go, how narrow it may be, and where a new one fits; where the slide sits in the window,
// and how a phone's zoomed slide follows the caret. The pull into line with the other boxes is place.js's. Pure geometry, with no page and no pointer: a box is { x, y, w, h } in percent of its slide
// (x and w of the width, y and h of the height). The editor reads the pointer, draws the guides and writes the box.

import { resize, snapMove } from "../place.js";

export const r1 = (v) => Math.round(v * 10) / 10;
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/** How near (percent of the slide's width) a box's edge must be to a line to go to it. */
const NEAR = 0.9;
/** The narrowest a box may be (percent of the slide's width). */
const MIN_W = 8;

/**
 * The boxes that a moved box falls into line with: the slide inside its margins (its margins and its middle), and
 * the other boxes. `margin` is { x, y } in percent.
 */
export const snapLines = (margin, others) => [{ x: margin.x, y: margin.y, w: 100 - 2 * margin.x, h: 100 - 2 * margin.y }, ...others];

/** place.js's guide lines as the editor draws them: one upright line (v, an x) and one level line (h, a y), or null. */
const lines = (guides) => ({ v: guides.find((g) => "x" in g)?.x ?? null, h: guides.find((g) => "y" in g)?.y ?? null });

/**
 * A box moved by (dx, dy) percent from where it started: its new place, and the guides to draw. `aspect` is the
 * slide's width over its height (so the reach is the same distance both ways); `free` moves it with no pull (a
 * person holds a modifier key).
 */
export function moveBox(from, dx, dy, others, aspect, free = false) {
  const m = snapMove(others, from, dx, dy, free ? 0 : { x: NEAR, y: NEAR * aspect });
  // A box never leaves the slide whole: a strip of it stays in reach.
  return { x: r1(clamp(from.x + m.dx, 4 - from.w, 96)), y: r1(clamp(from.y + m.dy, 4 - from.h, 96)), guides: lines(m.guides) };
}

/**
 * A box's width changed from one side ("w" or "e") by dx percent: its new x and w, and the guide to draw. It stays
 * between the narrowest (or as narrow as it is already) and the slide's width, and its other side stays where it is.
 */
export function resizeBox(from, side, dx, others, free = false) {
  const { rect, guides } = resize(others, from, side, dx, 0, { reach: free ? 0 : NEAR, min: Math.min(MIN_W, from.w) });
  const w = r1(Math.min(rect.w, 100)),
    x = side == "e" ? from.x : r1(from.x + from.w - Math.min(rect.w, 100));
  return { x, w, guides: rect.w > 100 ? { v: null, h: null } : lines(guides) };
}

/**
 * Boxes moved together by (dx, dy) percent from where they started (`from`: their places): each one the same way,
 * as far as every one of them keeps a strip on the slide. So they keep their places among themselves.
 */
export function moveAll(from, dx, dy) {
  const x = clamp(dx, Math.max(...from.map((b) => 4 - b.w - b.x)), Math.min(...from.map((b) => 96 - b.x))),
    y = clamp(dy, Math.max(...from.map((b) => 4 - b.h - b.y)), Math.min(...from.map((b) => 96 - b.y)));
  return from.map((b) => ({ x: r1(b.x + x), y: r1(b.y + y) }));
}

/**
 * A picture sized from a corner ("nw", "ne", "sw", "se") that moved by (dx, dy) percent: its new x, y and w, and the
 * guide to draw. It keeps its shape (its height follows its width), the corner across stays where it is, and of the
 * pointer's two ways the longer one counts.
 */
export function resizeCorner(from, corner, dx, dy, others, free = false) {
  const east = corner[1] == "e",
    wide = east ? dx : -dx,
    high = ((corner[0] == "s" ? dy : -dy) * from.w) / from.h,
    grow = Math.abs(wide) >= Math.abs(high) ? wide : high;
  const { x, w, guides } = resizeBox(from, east ? "e" : "w", east ? grow : -grow, others, free);
  return { x, y: r1(corner[0] == "n" ? from.y + from.h - (from.h * w) / from.w : from.y), w, guides };
}

/** Do two places share a part of the slide? (A marquee selects the boxes that it touches.) */
export const touches = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

/**
 * Where a new box of width w fits with no point given: in the middle, at the first height where no box is; else a
 * little lower and to the right of the last one put there.
 */
export function freeSpot(w, others) {
  let x = (100 - w) / 2,
    y = 44;
  const free = [44, 62, 74, 20, 84].find((c) => !others.some((k) => k.x < x + w && k.x + k.w > x && k.y < c + 9 && k.y + k.h > c - 1));
  if (free != null) y = free;
  else while (others.some((b) => Math.abs(b.x - x) < 1 && Math.abs(b.y - y) < 1) && y < 86) (x += 2.5), (y += 4.5);
  return { x: r1(clamp(x, 0, 100 - w)), y: r1(clamp(y, 0, 90)) };
}

/** A box's place in percent of its slide, from the two rectangles on the screen. */
export const placeIn = (s, r) => ({
  x: ((r.left - s.left) / s.width) * 100,
  y: ((r.top - s.top) / s.height) * 100,
  w: (r.width / s.width) * 100,
  h: (r.height / s.height) * 100,
});

/** Does a box reach outside its slide (by more than a hair)? */
export const isOver = (b) => b.x < -0.3 || b.y < -0.5 || b.x + b.w > 100.3 || b.y + b.h > 100.5;

/** Does it run off the slide's bottom alone: text that is too long for its place? (What Fit and Split mend.) */
export const isLong = (b) => isOver(b) && !isOver({ ...b, h: Math.min(b.h, 100 - b.y) });

/** A box's lines, as split_box counts them (api.js): its paragraphs and such, and each item of a list. */
export const linesOf = (el) =>
  [...el.children]
    .filter((c) => !/^(STYLE|SCRIPT)$/.test(c.tagName))
    .flatMap((c) => (/^(UL|OL)$/.test(c.tagName) ? [...c.children].filter((li) => li.tagName == "LI") : [c]));

/** Does the rectangle `r` end on the slide `s` (both as drawn)? To a pixel of a slide 960 wide, at any zoom and in a small copy. */
export const endsOn = (s, r) => r.bottom <= s.bottom + s.width / 960;

/**
 * The largest size, from `now` down to six tenths of it, at which `fits(size)` holds, to a hundredth. Null: the
 * smallest does not fit either.
 */
export function fitSize(now, fits) {
  let lo = now * 0.6,
    hi = now;
  if (!fits(lo)) return null;
  for (let i = 0; i < 9; i++) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return Math.floor(lo * 100) / 100;
}

/**
 * The boxes under a box that a person types in, as it is when the typing starts (`typed` and `others`: places):
 * each one that begins at its bottom edge or lower, in its columns, with its top then (`home`) and its distance from
 * that edge (`gap`).
 */
export const under = (typed, others) =>
  others.flatMap((o, i) =>
    o.y >= typed.y + typed.h - 0.5 && o.x < typed.x + typed.w && o.x + o.w > typed.x ? [{ i, home: o.y, gap: o.y - typed.y - typed.h }] : []
  );
/** Where such a box goes as the typed box's bottom edge moves: it keeps its distance, and never goes above where it was. */
export const flowTop = (bottom, { home, gap }) => r1(Math.max(home, bottom + gap));

/**
 * A small slide of the list dragged by (dx, dy) px. `places`: each one's middle as the list is laid out ({ x, y }: a
 * column on a desktop, two wide on a phone). Gives the place it lands at (`to`, from 0: the one whose middle is
 * nearest) and how far each other one eases aside for it, to its neighbour's place ({ x, y } px).
 */
export function sortAt(places, i, dx, dy) {
  const at = { x: places[i].x + dx, y: places[i].y + dy },
    far = (p) => (p.x - at.x) ** 2 + (p.y - at.y) ** 2,
    to = places.reduce((best, p, k) => (far(p) < far(places[best]) ? k : best), i);
  return {
    to,
    shifts: places.map((p, k) => {
      const n = k > i && k <= to ? places[k - 1] : k < i && k >= to ? places[k + 1] : p;
      return { x: n.x - p.x, y: n.y - p.y };
    }),
  };
}

/**
 * Where the slide sits in a window of W by H px, under `top` px of the page's own bar. A desktop: beside the list
 * (`film` px wide), over its notes (56 px) and the deck's bar. A phone upright: at the top, as wide as the window; its tools and its list
 * go under it. A phone on its side (`side`): between a narrow list and the tools, which are a column at the right
 * (`rows` of 44 px in it; a second column where seven tools are too high), at the window's full height. A phone
 * while a person types (`bar`: the px that Erga's own bar and the keyboard take at the window's end): the deck's tools
 * do not show, and the slide has the room over that bar.
 */
export function slidePlace(W, H, top, bar = 0) {
  // (On its side: a low window, wider than high. Upright with the keyboard up, a phone is still narrow.)
  const side = W > H && W >= 480 && W < 1000 && H < 500,
    phone = side || W < 640,
    // (The list's room at the left: nothing of the slide shows over it. A small window has a narrower list.)
    film = side ? 132 : phone ? 0 : W < 900 || H < 480 ? 152 : 188,
    rows = side ? Math.max(1, Math.floor((H - top - 18) / 44)) : 1;
  let x, y, w;
  if (phone && !side) {
    w = Math.min(W, ((bar ? Math.max(68, H - bar - top - 8) : Math.max(160, (H - top) * 0.46)) * 16) / 9);
    x = (W - w) / 2;
    y = top;
  } else {
    const [L, R, T, B] = side
      ? [film + 4, bar ? W - 8 : W - Math.ceil(7 / rows) * 44 - 18, top + 4, H - bar - 8]
      : [film + 8, W - 28, top + 6, H - 126];
    w = Math.max(120, Math.min(R - L, ((B - T) * 16) / 9));
    x = L + Math.max(0, (R - L - w) / 2);
    y = T + Math.max(0, (B - T - (w * 9) / 16) / 2);
  }
  return { phone, side, film, rows, x, y, w, h: (w * 9) / 16 };
}

/**
 * A phone's zoomed slide moves so that the caret shows: `zoom` is { s, x, y } (changed in place), `geo` the slide's
 * window, `c` the caret on the unzoomed slide ({ x, top, bottom } in px). While a person types, it moves only as far
 * as the caret needs. After a tap (`tapped`) the caret goes to the middle of the width: what is beside it shows.
 */
export function panTo(zoom, geo, c, tapped = false) {
  const x = zoom.x + c.x * zoom.s,
    t = zoom.y + c.top * zoom.s,
    b = zoom.y + c.bottom * zoom.s;
  if (tapped && (x > geo.w * 0.75 || x < geo.w * 0.25)) zoom.x += geo.w / 2 - x;
  else if (x > geo.w - 28) zoom.x -= x - (geo.w - 28);
  else if (x < 14) zoom.x += 14 - x;
  if (b > geo.h - 10) zoom.y -= b - (geo.h - 10);
  else if (t < 8) zoom.y += 8 - t;
  cover(zoom, geo);
}
/** The zoomed slide always covers its window: no empty band at an edge. */
function cover(zoom, geo) {
  zoom.x = clamp(zoom.x, geo.w - geo.w * zoom.s, 0);
  zoom.y = clamp(zoom.y, geo.h - geo.h * zoom.s, 0);
  return zoom;
}

/**
 * A person's zoom of the slide ({ s, x, y }, as above): `by` times closer around the point `at`, which stays where it
 * is, then moved by `dx`, `dy` (px in the slide's window). From the whole slide (`by` 0 goes back to it) to 8 times it.
 */
export function zoomed(view, geo, by, at, dx = 0, dy = 0) {
  const s = by > 0 ? clamp(view.s * by, 1, 8) : 1,
    k = s / view.s;
  return cover({ s, x: at.x - (at.x - view.x) * k + dx, y: at.y - (at.y - view.y) * k + dy }, geo);
}
