// The document's zoom (shared/browser/zoom.ts): its one state and the function that moves it, the point that stays as
// the page is laid out again, and what a wheel with ctrl asks for.

import { expect, test } from "bun:test";
import {
  catchZoomGestures,
  DETENT,
  detentLevel,
  detentRaw,
  fitLevel,
  gutterOf,
  keepFor,
  keepZoom,
  keptZoom,
  layOf,
  MAX_ZOOM,
  MIN_ZOOM,
  padOf,
  pictureOf,
  wheelZoom,
  zoomAim,
  zoomStep,
  type Point,
  type Zoom,
  type ZoomBy,
  type ZoomEvent,
} from "../../../shared/browser/zoom";

const still: Zoom = { phase: "still", keep: "none", band: null, level: 1, x: 0, y: 0, fit: false };
const W = 1000,
  H = 800;
/** The state after the events, and the effects of the last one. */
const after = (s: Zoom, ...events: ZoomEvent[]) => events.reduce((at, e) => zoomStep(at.state, e), { state: s, effects: [] as string[] });
/** Where on the screen (in the page's place) the page's point `u` (px of its window) is drawn. */
const drawnAt = (s: Zoom, u: Point) => ({ x: s.x + u.x * s.level, y: s.y + u.y * s.level });
/** A pinch: `n` moves of the trackpad at `at`, each `by` times closer. */
const pinch = (at: Point, by: number, n: number): ZoomEvent[] =>
  Array.from({ length: n }, () => ({ type: "zoom", by: { by }, at, w: W, h: H }));
const key = (step: 1 | -1): ZoomEvent => ({ type: "zoom", by: { step }, at: null, w: W, h: H });

test("a pinch scales the picture around the pointer, the page's point under it in each move, with the layout it began with", () => {
  const at = { x: 300, y: 200 };
  let s = zoomStep(still, key(1)).state;
  expect(s).toEqual({ ...still, level: 1.1 });
  const under = { x: at.x / 1.1, y: at.y / 1.1 };
  for (const e of [...pinch(at, 1.02, 30), ...pinch(at, 0.98, 20)]) {
    const next = zoomStep(s, e);
    expect(next.effects).toEqual(["draw", "wait"]);
    s = next.state;
    expect(s).toMatchObject({ phase: "pinching", lay: 1.1 });
    expect(drawnAt(s, under).x).toBeCloseTo(at.x, 6);
    expect(drawnAt(s, under).y).toBeCloseTo(at.y, 6);
  }
  // It rests: laid out again at its level, still, and saved once. The point the page keeps there.
  const level = s.level,
    rest = zoomStep(s, { type: "rest", w: W, h: H });
  expect(rest).toEqual({ state: { ...still, level }, effects: ["draw", "save"] });
  const aim = zoomAim(s, rest.state, W, H)!;
  expect(aim.x).toBeCloseTo(under.x, 6);
  expect(aim.y).toBeCloseTo(under.y, 6);
  // (In its new window, at the level: the same place on the screen. Its window: the place at that level.)
  expect(aim.to * level).toBeCloseTo(at.y, 6);
  expect(aim.w).toBeCloseTo(W / level, 6);
  expect(zoomStep(rest.state, { type: "rest", w: W, h: H }).effects).toEqual([]);
  // During the pinch, the layout stays: no aim.
  expect(zoomAim(zoomStep(still, key(1)).state, zoomStep(zoomStep(still, key(1)).state, pinch(at, 1.1, 1)[0]).state, W, H)).toBe(null);
});

test("the keys step through the browser's levels to 50% and 200%, around the middle; ⌘0 goes back to 100%", () => {
  const one = zoomStep(still, key(1));
  expect(one).toEqual({ state: { ...still, level: 1.1 }, effects: ["draw", "save", "say"] });
  // The page's middle stays in the middle.
  expect(zoomAim(still, one.state, W, H)).toEqual({ x: W / 2, y: H / 2, to: H / 2 / 1.1, w: W / 1.1, top: true });
  const most = after(still, ...Array.from({ length: 20 }, () => key(1)));
  expect([most.state, MAX_ZOOM]).toEqual([{ ...still, level: 2 }, 2]);
  expect(most.effects).toEqual([]);
  expect(after(most.state, ...Array.from({ length: 30 }, () => key(-1))).state).toEqual({ ...still, level: MIN_ZOOM });
  // After a pinch, between two levels: the next level, and ⌘0 from anywhere.
  const pinched = after(still, ...pinch({ x: 200, y: 100 }, 1.03, 20), { type: "rest", w: W, h: H }).state;
  // (The pinch's 1.03^20, less the 100% detent's half.)
  expect(pinched.level).toBeCloseTo(1.03 ** 20 / Math.sqrt(1.1), 9);
  expect(zoomStep(pinched, key(1)).state.level).toBe(1.75);
  expect(zoomStep(pinched, { type: "reset" })).toEqual({ state: still, effects: ["draw", "save", "say"] });
  expect(zoomStep(still, { type: "reset" }).effects).toEqual([]);
  // A level picked in the menu: at once, around the middle, saved; the same one again does nothing.
  const picked = zoomStep(still, { type: "to", level: 1.5, w: W, h: H });
  expect(picked).toEqual({ state: { ...still, level: 1.5 }, effects: ["draw", "save"] });
  expect(zoomAim(still, picked.state, W, H)).toMatchObject({ x: W / 2, y: H / 2, top: true });
  expect(zoomStep(picked.state, { type: "to", level: 1.5, w: W, h: H }).effects).toEqual([]);
});

test("a page that fits itself keeps its layout: its picture grows around the middle, the wheel moves it to its edges; smaller, it sits in the middle", () => {
  const fit = zoomStep(still, { type: "keep", keep: "all", band: null, w: W, h: H });
  expect(fit).toEqual({ state: { ...still, keep: "all" }, effects: ["draw"] });
  const big = after(fit.state, key(1), key(1)).state;
  expect(big).toMatchObject({ phase: "still", keep: "all", level: 1.25 });
  expect([big.x, big.y].map(Math.round)).toEqual([-125, -100]);
  // Its layout stays: no aim, the same window.
  expect(zoomAim(fit.state, big, W, H)).toBe(null);
  // The wheel, far down and right: its bottom right corner at the place's.
  const moved = after(big, { type: "pan", dx: 5000, dy: 5000, w: W, h: H });
  expect(moved.state).toMatchObject({ x: -250, y: -200 });
  expect(zoomStep(moved.state, { type: "pan", dx: 10, dy: 10, w: W, h: H }).effects).toEqual([]);
  // A pinch at the place's top left keeps the page's point there (200, 160), and rests within the place.
  const pinched = after(moved.state, ...pinch({ x: 0, y: 0 }, 1.05, 3), { type: "rest", w: W, h: H }).state;
  expect(pinched).toMatchObject({ phase: "still", keep: "all" });
  const corner = drawnAt(pinched, { x: 200, y: 160 });
  expect([corner.x, corner.y].map((v) => Math.round(v * 1000) / 1000)).toEqual([0, 0]);
  // Smaller: in the middle, and the wheel does nothing.
  const small = after(still, { type: "keep", keep: "all", band: null, w: W, h: H }, key(-1), key(-1)).state;
  expect(small).toMatchObject({ phase: "still", keep: "all", level: 0.8 });
  expect([small.x, small.y].map(Math.round)).toEqual([100, 80]);
  // A page that doesn't fit itself has no pan.
  expect(zoomStep(after(still, key(1)).state, { type: "pan", dx: 10, dy: 0, w: W, h: H }).effects).toEqual([]);
});

test("a deck's slide smaller than its place sits in its middle, across and down; larger on a side, the wheel moves it that way only, to the slide's edge", () => {
  // A 16:9 slide, 1000 by 562.5 px, in the middle of a place 1000 by 800: empty above and below it.
  const slide = { l: 0, t: 118.75, r: 1000, b: 681.25 },
    deck = after(still, { type: "keep", keep: "all", band: slide, w: W, h: H }).state;
  expect(deck).toMatchObject({ keep: "all", band: slide, level: 1, x: 0, y: 0 });
  /** Where the slide is drawn in the place. */
  const drawn = (s: Zoom) => ({
    l: s.x + slide.l * s.level,
    t: s.y + slide.t * s.level,
    r: s.x + slide.r * s.level,
    b: s.y + slide.b * s.level,
  });
  // 125%: wider than the place, not taller. Down, it stays in the middle, and the wheel does not move it that way.
  const wide = after(deck, key(1), key(1)).state;
  expect(wide.level).toBe(1.25);
  expect((drawn(wide).t + drawn(wide).b) / 2).toBeCloseTo(H / 2, 6);
  expect(after(wide, { type: "pan", dx: 0, dy: 300, w: W, h: H }).effects).toEqual([]);
  const across = after(wide, { type: "pan", dx: 5000, dy: 5000, w: W, h: H }).state;
  expect([drawn(across).r, across.y]).toEqual([W, wide.y]);
  // A pinch at the place's top left: across, its point stays; down, the slide stays in the middle, and at rest nothing moves.
  const pinched = after(wide, ...pinch({ x: 0, y: 0 }, 1.03, 3)).state;
  expect((drawn(pinched).t + drawn(pinched).b) / 2).toBeCloseTo(H / 2, 6);
  const rested = after(pinched, { type: "rest", w: W, h: H }).state;
  expect([rested.x, rested.y]).toEqual([pinched.x, pinched.y]);
  // 150%: taller too. The wheel moves it down until the slide's bottom is at the place's, not the empty part below it.
  const tall = after(deck, { type: "to", level: 1.5, w: W, h: H }).state;
  const down = after(tall, { type: "pan", dx: 0, dy: 5000, w: W, h: H }).state;
  expect(drawn(down).b).toBeCloseTo(H, 6);
  expect(drawn(after(tall, { type: "pan", dx: 0, dy: -5000, w: W, h: H }).state).t).toBeCloseTo(0, 6);
  // 80%: in the middle, across and down.
  const small = after(deck, key(-1), key(-1)).state;
  expect([(drawn(small).l + drawn(small).r) / 2, (drawn(small).t + drawn(small).b) / 2]).toEqual([W / 2, H / 2]);
});

test("editing, the page keeps its width: only its height is laid out again, it moves across, and the level stays", () => {
  const zoomed = after(still, key(1), key(1)).state;
  const edit = zoomStep(zoomed, { type: "keep", keep: "width", band: null, w: W, h: H });
  // Its width stays (the readers' layout); its window is shorter by the level, so it fills the place's height.
  expect(edit.state).toMatchObject({ phase: "still", keep: "width", level: 1.25, x: -125, y: 0 });
  expect(layOf(edit.state)).toEqual({ w: 1, h: 1.25 });
  // A key: the window's new height, and the middle stays (the page scrolls it there); across, around the middle.
  const more = zoomStep(edit.state, key(1)).state;
  expect(more).toMatchObject({ level: 1.5, x: -250, y: 0 });
  expect(zoomAim(edit.state, more, W, H)).toMatchObject({ y: H / 2 / 1.25, to: H / 2 / 1.5, w: W });
  // The wheel moves it across, to its edges, never down: the page scrolls down itself.
  expect(zoomStep(more, { type: "pan", dx: 5000, dy: 300, w: W, h: H }).state).toMatchObject({ x: -500, y: 0 });
  // A pinch keeps its point's place across; down, the page scrolls it there.
  const pinched = after(more, ...pinch({ x: 100, y: 200 }, 1.05, 3), { type: "rest", w: W, h: H }).state;
  expect(drawnAt(pinched, { x: (100 + 250) / 1.5, y: 0 }).x).toBeCloseTo(100, 6);
  expect(pinched.y).toBe(0);
  // Back to viewing: laid out again at the same level, and zoomAim anchors across none <-> width reflows.
  const back = zoomStep(more, { type: "keep", keep: "none", band: null, w: W, h: H }).state;
  expect(layOf(back)).toEqual({ w: 1.5, h: 1.5 });
  expect(zoomAim(zoomed, edit.state, W, H)).toMatchObject({ w: W, top: true });
  expect(zoomAim(more, back, W, H)).toMatchObject({ w: W / 1.5, top: true });
});

test("keepFor reflows editing on narrow phones so zoomed-out documents fill screen width, while keeping width on desktop and all on decks", () => {
  expect(keepFor({ fits: true, column: false, editing: false, narrow: true })).toBe("all");
  expect(keepFor({ fits: true, column: false, editing: true, narrow: false })).toBe("all");
  expect(keepFor({ fits: false, column: false, editing: false, narrow: false })).toBe("none");
  expect(keepFor({ fits: false, column: false, editing: true, narrow: false })).toBe("width");
  expect(keepFor({ fits: false, column: false, editing: true, narrow: true })).toBe("none");
});

test("a wheel with ctrl: a mouse's notch is a step, a trackpad's pinch a small factor, and a huge delta is held", () => {
  expect(wheelZoom({ deltaY: 100, deltaMode: 0 })).toEqual({ step: -1 });
  expect(wheelZoom({ deltaY: -3, deltaMode: 1 })).toEqual({ step: 1 });
  expect(wheelZoom({ deltaY: -1.5, deltaMode: 0 })).toEqual({ by: Math.exp(0.015) });
  expect(wheelZoom({ deltaY: 400.5, deltaMode: 0 })).toEqual({ by: Math.exp(-0.5) });
  expect(wheelZoom({ deltaY: 0, deltaMode: 0 })).toBe(null);
});

test("a column page is only magnified: its text stays put across while it fits, a pinch rests where it ended, below 100% it sits in the middle under the bars, and past the page's end the wheel moves its picture", () => {
  const rest: ZoomEvent = { type: "rest", w: W, h: H };
  // Its text from 300 to 700: 400 px wide, in the middle of a place 1000 px wide.
  const col = after(still, { type: "keep", keep: "column", band: { l: 300, t: 0, r: 700, b: 2000 }, w: W, h: H }).state;
  expect(col).toMatchObject({ keep: "column", level: 1, x: 0, y: 0 });
  expect(keepFor({ fits: false, column: true, editing: false, narrow: true })).toBe("column");
  expect(keepFor({ fits: true, column: true, editing: true, narrow: false })).toBe("all");
  // A pinch over the left of the text: the text's middle stays where it is across; the point under the pointer stays
  // only up and down. It rests where it ended, laid out as it was: never again.
  const at = { x: 350, y: 200 };
  const pinched = after(col, ...pinch(at, 1.1, 5)).state;
  expect(drawnAt(pinched, { x: 500, y: 0 }).x).toBeCloseTo(500, 6);
  expect(drawnAt(pinched, at).y).toBeCloseTo(200, 6);
  const rested = after(pinched, rest);
  expect(rested.state).toEqual({
    phase: "still",
    keep: "column",
    band: pinched.band,
    level: pinched.level,
    x: pinched.x,
    y: pinched.y,
    fit: false,
  });
  expect(layOf(pinched)).toEqual({ w: 1, h: 1 });
  expect(layOf(rested.state)).toEqual({ w: 1, h: 1 });
  expect(zoomAim(pinched, rested.state, W, H)).toBe(null);
  // At 200% (the most), a wider text (100 to 900) is wider than its place: the wheel moves it across until its edge
  // is the place's gutter (40 px of 1000) inside, no further. The narrower one stays where it is.
  const big = after(
    col,
    { type: "keep", keep: "column", band: { l: 100, t: 0, r: 900, b: 2000 }, w: W, h: H },
    { type: "to", level: 3, w: W, h: H }
  ).state;
  expect(big.level).toBe(2);
  const right = after(big, { type: "pan", dx: 5000, dy: 0, w: W, h: H }).state;
  expect(right.x + 900 * 2).toBe(W - 40);
  const left = after(big, { type: "pan", dx: -5000, dy: 0, w: W, h: H }).state;
  expect(left.x + 100 * 2).toBe(40);
  const fits = after(col, { type: "to", level: 2, w: W, h: H });
  expect(after(fits.state, { type: "pan", dx: 300, dy: 0, w: W, h: H }).effects).toEqual([]);
  // Up and down (the wheel past the page's end): as far as the picture's bottom, and back to its top.
  expect(after(big, { type: "pan", dx: 0, dy: 5000, w: W, h: H }).state.y).toBe(H * (1 - 2));
  expect(after(big, { type: "pan", dx: 0, dy: -5000, w: W, h: H }).state.y).toBe(0);
  // Below 100%: in the middle, its top under the bars, its window taller so that it reaches the place's bottom.
  const small = after(col, key(-1), key(-1), key(-1), key(-1), key(-1)).state;
  expect(small).toMatchObject({ level: 0.5, x: W / 4, y: 28 });
  expect(layOf(small)).toEqual({ w: 1, h: 0.5 });
  expect(after(small, { type: "pan", dx: 0, dy: 100, w: W, h: H }).state.y).toBe(0);
  // ⌘0: back to 100%, where it was.
  expect(after(big, { type: "reset" }).state).toMatchObject({ level: 1, x: 0, y: 0 });
});

test("the agent's panel covers the sides of a frame over the whole window alone, and nothing in full screen", () => {
  expect(padOf(true, false, 412, 0)).toEqual({ l: 412, r: 0 });
  expect(padOf(true, false, 0, 396)).toEqual({ l: 0, r: 396 });
  // (A document's frame is beside the panel. In full screen the frame is over it.)
  expect(padOf(false, false, 412, 396)).toEqual({ l: 0, r: 0 });
  expect(padOf(true, true, 412, 396)).toEqual({ l: 0, r: 0 });
});

test("the frame's picture: a page laid out again shows in its whole place; a column page over the whole window, only beside the agent's panel, where its point at the panel's edge stays", () => {
  const frame = { w: 1100, h: 800, pad: { l: 400, r: 0 } };
  // A page laid out again at 150% (its window is 733 px wide), moved 100 px to the left: all of its place shows it,
  // and the page is told what the panel covers.
  expect(pictureOf({ keep: "none", level: 1.5, lay: { w: 1.5, h: 1.5 }, x: -100, y: 0, ...frame })).toEqual({
    x: -100,
    clip: { left: 100 / 1.5, right: 1100 / 1.5, top: 0, bottom: 800 / 1.5 },
    shows: { left: 500 / 1.5, right: 1100 / 1.5, top: 0, bottom: 800 / 1.5 },
  });
  // A column page: the state's x is from the corner of the part beside the panel. At 0 the page's point at the
  // panel's edge (400 px into its window) is drawn at the panel's edge, and nothing shows under the panel.
  const at = pictureOf({ keep: "column", level: 1.5, lay: { w: 1, h: 1 }, x: 0, y: -150, ...frame });
  expect(at.x + 400 * 1.5).toBe(400);
  expect(at.clip).toEqual(at.shows);
  expect(at.shows).toEqual({ left: 400, right: (1100 + 200) / 1.5, top: 100, bottom: (800 + 150) / 1.5 });
  // The panel at the right: nothing shows under it either, and a page that is laid out again is told so.
  const right = { w: 1100, h: 800, pad: { l: 0, r: 400 } };
  const beside = pictureOf({ keep: "column", level: 1.5, lay: { w: 1, h: 1 }, x: -100, y: 0, ...right });
  expect(beside.x).toBe(-100);
  expect(beside.clip).toEqual(beside.shows);
  expect(beside.shows).toEqual({ left: 100 / 1.5, right: (1100 - 400 + 100) / 1.5, top: 0, bottom: 800 / 1.5 });
  const again = pictureOf({ keep: "none", level: 1.5, lay: { w: 1.5, h: 1.5 }, x: 0, y: 0, ...right });
  expect([again.clip.right, again.shows.right]).toEqual([1100 / 1.5, 700 / 1.5]);
  // With no panel a column page's picture is where the state says, as a document's frame is.
  expect(pictureOf({ keep: "column", level: 2, lay: { w: 1, h: 1 }, x: -550, y: 0, w: 1100, h: 800, pad: { l: 0, r: 0 } })).toEqual({
    x: -550,
    clip: { left: 275, right: 825, top: 0, bottom: 400 },
    shows: { left: 275, right: 825, top: 0, bottom: 400 },
  });
});

test("a pinch sticks at 100%: its level holds at exactly 1 for the detent's width of the fingers' travel, rises and falls with them elsewhere, without a jump at either edge, the same way in and out", () => {
  // The curve: the pinch's own measure (the log of the fingers' ratio, with the detent in it) to the level.
  const raws = Array.from({ length: 401 }, (_, i) => -0.3 + (i * 0.6) / 400),
    levels = raws.map(detentLevel);
  for (let i = 1; i < levels.length; i++) {
    expect(levels[i]).toBeGreaterThanOrEqual(levels[i - 1]);
    // (Continuous: a small move of the fingers never moves the level by more.)
    expect(Math.abs(Math.log(levels[i] / levels[i - 1]))).toBeLessThanOrEqual(raws[i] - raws[i - 1] + 1e-12);
  }
  expect(raws.filter((r, i) => levels[i] === 1).every((r) => Math.abs(r) <= DETENT)).toBe(true);
  for (const r of [0, DETENT / 2, -DETENT, DETENT]) expect(detentLevel(r)).toBe(1);
  for (const r of [0.05, 0.12, 0.25]) expect(detentLevel(r) * detentLevel(-r)).toBeCloseTo(1, 12);
  for (const level of [0.6, 0.95, 1.05, 1.7]) expect(detentLevel(detentRaw(level))).toBeCloseTo(level, 12);
  // The width: 10% of the fingers' spread, in all, holds at 100%.
  expect(Math.exp(2 * DETENT)).toBeCloseTo(1.1, 12);

  // A pinch out of 90%, in steps of 1%, to past 100% and back: the page's level follows, holds at exactly 1, then goes on.
  const at = { x: 300, y: 200 };
  let z = after(still, { type: "to", level: 0.9, w: W, h: H }).state;
  const out: number[] = [];
  for (let i = 0; i < 30; i++) out.push((z = zoomStep(z, pinch(at, 1.01, 1)[0]).state).level);
  const back: number[] = [];
  for (let i = 0; i < 30; i++) back.push((z = zoomStep(z, pinch(at, 1 / 1.01, 1)[0]).state).level);
  expect(out.filter((l) => l === 1).length).toBeGreaterThanOrEqual(9);
  for (let i = 1; i < out.length; i++) expect(out[i] / out[i - 1]).toBeLessThanOrEqual(1.01 + 1e-9);
  expect(back.at(-1)).toBeCloseTo(0.9, 9);
  // At rest in the detent, the level is exactly 1 (the page is laid out for it again: zoomAim keeps it still).
  let mid = after(still, { type: "to", level: 0.9, w: W, h: H }).state;
  while (mid.level < 1) mid = zoomStep(mid, pinch(at, 1.01, 1)[0]).state;
  mid = zoomStep(mid, pinch(at, 1.01, 1)[0]).state;
  expect(mid.level).toBe(1);
  const rested = zoomStep(mid, { type: "rest", w: W, h: H }).state;
  expect(rested).toEqual(still);
});

test("on a phone, Safari's own pinch (its gesture events) is taken from it, so a pinch below 100% never shows its tabs; the touches zoom, once", () => {
  const was = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { maxTouchPoints: 5 }, configurable: true });
  try {
    const win = Object.assign(new EventTarget(), { GestureEvent: class {} }) as unknown as Window,
      zooms: ZoomBy[] = [];
    let mine = true;
    const stop = catchZoomGestures(
      win,
      (z) => zooms.push(z),
      () => mine
    );
    const gesture = (type: string, scale: number) => {
      const e = Object.assign(new Event(type, { cancelable: true }), { scale, clientX: 100, clientY: 100 });
      win.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect([gesture("gesturestart", 1), gesture("gesturechange", 0.6), gesture("gestureend", 0.6)]).toEqual([true, true, true]);
    expect(zooms).toEqual([]);
    // A window Safari has zoomed itself (when: false): its pinch is Safari's, for the way back.
    mine = false;
    expect(gesture("gesturestart", 1)).toBe(false);
    stop();
  } finally {
    if (was) Object.defineProperty(globalThis, "navigator", was);
  }
});

test("Fit: a column's text as wide as its place less the place's gutter at each side (4% of it, 18 to 64 px), a deck's slide too, again as the place or the column changes, kept; a level, a key, a pinch or ⌘0 leave it, the wheel does not", () => {
  // A 600 px column in the middle of a 1000 px place.
  const band = { l: 200, t: 0, r: 800, b: 0 };
  const column = after(still, { type: "keep", keep: "column", band, w: W, h: H }).state;
  const fit = after(column, { type: "fit", w: W, h: H });
  expect(fit.effects).toEqual(["draw", "save"]);
  expect([390, 646, 1058, 1440, 2400].map(gutterOf)).toEqual([18, 26, 42, 58, 64]);
  expect(fit.state).toMatchObject({ fit: true, level: (W - 80) / 600 });
  /** The text's edges on the screen, px from the place's left. */
  const text = (s: Zoom) => [s.x + band.l * s.level, s.x + band.r * s.level].map(Math.round);
  expect(text(fit.state)).toEqual([40, W - 40]);
  // The place narrower (the window, the agent's panel): the level again, the text at the edges again.
  const narrow = after(fit.state, { type: "size", w: 700, h: H }).state;
  expect(narrow).toMatchObject({ fit: true, level: (700 - 56) / 600 });
  expect(after(narrow, { type: "pan", dx: 0, dy: 100, w: 700, h: H }).state.fit).toBe(true);
  // The page says another column (its window narrowed): Fit follows it.
  const moved = after(narrow, { type: "keep", keep: "column", band: { l: 50, t: 0, r: 650, b: 0 }, w: 700, h: H });
  expect(moved.state).toMatchObject({ fit: true, level: (700 - 56) / 600 });
  expect(moved.effects[0]).toBe("draw");
  // Without Fit, the size changes nothing; the limits hold.
  expect(after(column, { type: "size", w: 300, h: H }).effects).toEqual([]);
  expect(fitLevel("column", band, 5000, H)).toBe(MAX_ZOOM);
  expect(fitLevel("column", band, 100, H)).toBe(MIN_ZOOM);
  expect(fitLevel("none", null, W, H)).toBe(1);
  // A deck's slide: as high as the place, or as wide as it less the gutter at each side.
  expect(fitLevel("all", { l: 0, t: 0, r: 400, b: 200 }, W, H)).toBe(2);
  expect(fitLevel("all", { l: 0, t: 0, r: W, b: 100 }, W, H)).toBe((W - 80) / W);
  // Smaller than 100% the page is in the place's middle. Its text is not, beside a scrollbar of 15 px: the gutter at
  // the side where the text comes nearer the place's edge, and more at the other.
  const beside = { l: 8, t: 0, r: 377, b: 0 },
    small = after(still, { type: "keep", keep: "column", band: beside, w: 400, h: H }, { type: "fit", w: 400, h: H }).state,
    gaps = [small.x + beside.l * small.level, 400 - small.x - beside.r * small.level];
  expect(small.level).toBeLessThan(1);
  expect(gaps.map(Math.round)).toEqual([18, 32]);
  // Leaving it: each says the level, and keeps it as a level.
  for (const e of [{ type: "to", level: 1.5, w: W, h: H }, key(1), pinch({ x: 10, y: 10 }, 1.1, 1)[0], { type: "reset" }] as ZoomEvent[])
    expect(after(fit.state, e).state.fit, e.type).toBe(false);
  // At the level it has already: still out of Fit, drawn and kept.
  const at1 = after(
    still,
    { type: "keep", keep: "column", band: { l: 26, t: 0, r: 626, b: 0 }, w: 652, h: H },
    { type: "fit", w: 652, h: H }
  ).state;
  expect(at1).toMatchObject({ fit: true, level: 1 });
  expect(after(at1, { type: "reset" })).toMatchObject({ state: { fit: false, level: 1 }, effects: ["draw", "save", "say"] });
  expect(after(at1, { type: "to", level: 1, w: 652, h: H })).toMatchObject({ state: { fit: false }, effects: ["draw", "save"] });
  // This browser keeps it, with its level for the first frame.
  expect(keepZoom(fit.state)).toBe(`fit:${Math.round(((W - 80) / 600) * 1000) / 1000}`);
  expect(keptZoom(keepZoom(fit.state))).toEqual({ fit: true, level: Math.round(((W - 80) / 600) * 1000) / 1000 });
  expect(keepZoom({ fit: false, level: 1 })).toBe(null);
  expect(keptZoom(null)).toEqual({ fit: false, level: 1 });
  expect(keptZoom("1.5")).toEqual({ fit: false, level: 1.5 });
});
