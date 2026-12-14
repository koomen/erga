// The deck editor's rules for a box under a hand (templates/shared/deck/hands.js): pure geometry, with no page.
import { describe, expect, test } from "bun:test";
import {
  fitSize,
  linesOf,
  flowTop,
  freeSpot,
  isLong,
  isOver,
  moveAll,
  moveBox,
  panTo,
  resizeBox,
  resizeCorner,
  slidePlace,
  snapLines,
  sortAt,
  touches,
  under,
  zoomed,
  // @ts-expect-error: the deck editor's module is plain JavaScript, as every Erga gives it out.
} from "../../../templates/shared/deck/hands.js";

describe("a box of a slide under a hand", () => {
  const MARGIN = { x: 6, y: 10 };
  const other = { x: 60, y: 50, w: 20, h: 10 };
  const lines = snapLines(MARGIN, [other]);
  const box = { x: 10, y: 20, w: 30, h: 10 };

  test("a move falls into line with the margins, the slide's middle and the other boxes; a held key lets it go free", () => {
    // Its left edge to the left margin, its top to the top margin.
    expect(moveBox(box, -3.5, -9.2, lines, 16 / 9)).toEqual({ x: 6, y: 10, guides: { v: 6, h: 10 } });
    // Its middle to the slide's middle; its top to the other box's top.
    expect(moveBox(box, 24.6, 29, lines, 16 / 9)).toEqual({ x: 35, y: 50, guides: { v: 50, h: 50 } });
    // Its right edge to the other box's left edge.
    expect(moveBox(box, 19.5, 5, lines, 16 / 9)).toEqual({ x: 30, y: 25, guides: { v: 60, h: null } });
    expect(moveBox(box, -3.5, -9.2, lines, 16 / 9, true)).toEqual({ x: 6.5, y: 10.8, guides: { v: null, h: null } });
    // Too far from each line: where the hand put it.
    expect(moveBox(box, 3, 4, lines, 16 / 9)).toEqual({ x: 13, y: 24, guides: { v: null, h: null } });
  });

  test("a box never leaves the slide whole: a strip of it stays in reach", () => {
    expect(moveBox(box, -500, -500, lines, 16 / 9)).toMatchObject({ x: -26, y: -6 });
    expect(moveBox(box, 500, 500, lines, 16 / 9)).toMatchObject({ x: 96, y: 96 });
  });

  test("a width from one side: the other side stays; it goes to a line, to the narrowest, and to the slide's width", () => {
    expect(resizeBox(box, "e", 19.4, lines)).toEqual({ x: 10, w: 50, guides: { v: 60, h: null } });
    expect(resizeBox(box, "e", 54.5, lines)).toEqual({ x: 10, w: 84, guides: { v: 94, h: null } });
    expect(resizeBox(box, "e", -100, lines)).toEqual({ x: 10, w: 8, guides: { v: null, h: null } });
    expect(resizeBox(box, "e", 500, lines)).toEqual({ x: 10, w: 100, guides: { v: null, h: null } });
    expect(resizeBox(box, "w", -4.4, lines)).toEqual({ x: 6, w: 34, guides: { v: 6, h: null } });
    expect(resizeBox(box, "w", 100, lines)).toEqual({ x: 32, w: 8, guides: { v: null, h: null } });
    expect(resizeBox(box, "w", -500, lines)).toEqual({ x: -60, w: 100, guides: { v: null, h: null } });
    // A picture that is narrower than the narrowest already may stay so.
    expect(resizeBox({ ...box, w: 3 }, "e", -10, lines)).toMatchObject({ w: 3 });
    expect(resizeBox(box, "e", 19.4, lines, true)).toEqual({ x: 10, w: 49.4, guides: { v: null, h: null } });
  });

  test("boxes moved together go the same way, as far as each keeps a strip on the slide; a marquee selects what it touches", () => {
    const two = [box, other];
    expect(moveAll(two, 5, -4)).toEqual([
      { x: 15, y: 16 },
      { x: 65, y: 46 },
    ]);
    // The one at the right stops the two: its left edge goes no further than 96.
    expect(moveAll(two, 80, 0)).toEqual([
      { x: 46, y: 20 },
      { x: 96, y: 50 },
    ]);
    // And the upper one: a strip of 4 stays under the slide's top.
    expect(moveAll(two, 0, -90)).toEqual([
      { x: 10, y: -6 },
      { x: 60, y: 24 },
    ]);
    expect([
      touches({ x: 35, y: 25, w: 30, h: 30 }, box),
      touches({ x: 40, y: 25, w: 20, h: 30 }, box),
      touches({ x: 35, y: 30, w: 30, h: 30 }, box),
    ]).toEqual([true, false, false]);
  });

  test("a picture sized from a corner keeps its shape, and the corner across stays; the pointer's longer way counts", () => {
    const pic = { x: 20, y: 20, w: 40, h: 20 };
    expect(resizeCorner(pic, "se", 10, 0, [], true)).toEqual({ x: 20, y: 20, w: 50, guides: { v: null, h: null } });
    // Up and to the left from the upper left corner: larger, and its lower right corner stays at (60, 40).
    expect(resizeCorner(pic, "nw", -10, 0, [], true)).toMatchObject({ x: 10, y: 15, w: 50 });
    // Down by 10 of the height is 20 of the width for this shape: more than the 4 to the side.
    expect(resizeCorner(pic, "sw", -4, 10, [], true)).toMatchObject({ x: 0, y: 20, w: 60 });
    expect(resizeCorner(pic, "ne", -20, 0, [], true)).toMatchObject({ x: 20, y: 30, w: 20 });
    // Its side falls into line with another box's right edge (80), as a width does.
    expect(resizeCorner(pic, "se", 19.5, 0, lines)).toMatchObject({ w: 60, guides: { v: 80 } });
  });

  test("a new box goes in the middle at the first free height, else a little lower and to the right; a box over the edge says so", () => {
    expect(freeSpot(30, [])).toEqual({ x: 35, y: 44 });
    expect(
      freeSpot(30, [
        { x: 6, y: 32, w: 88, h: 14 },
        { x: 6, y: 52, w: 88, h: 12 },
      ])
    ).toEqual({ x: 35, y: 74 });
    const full = [44, 62, 74, 20, 84].map((y) => ({ x: 35, y, w: 30, h: 8 }));
    expect(freeSpot(30, full)).toEqual({ x: 37.5, y: 48.5 });
    expect([isOver(box), isOver({ ...box, x: 71 }), isOver({ ...box, y: -1 }), isOver({ ...box, x: 70.2 })]).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  test("text too long for its place: it is over the bottom alone; Fit finds the largest size that fits, down to six tenths", () => {
    expect([isLong({ x: 6, y: 30, w: 88, h: 80 }), isLong({ x: 6, y: 30, w: 98, h: 80 }), isLong({ x: 6, y: 30, w: 88, h: 60 })]).toEqual([
      true,
      false,
      false,
    ]);
    // (A box whose height is 20 times its text's size: it fits in 50 at 2.5 and under.)
    expect(fitSize(2.8, (s: number) => s * 20 <= 50)).toBe(2.49);
    expect(fitSize(2.8, (s: number) => s * 20 <= 30)).toBeNull();
    expect(fitSize(2.8, () => true)).toBe(2.79);
  });

  test("a box's lines, for Split and for an agent's question: each paragraph, each item of a list, no style or script", () => {
    const el = (tagName: string, ...children: object[]) => ({ tagName, children });
    const box = el("DIV", el("H2"), el("STYLE"), el("UL", el("LI"), el("LI")), el("P"), el("OL", el("LI")), el("SCRIPT"));
    expect(linesOf(box).map((l: { tagName: string }) => l.tagName)).toEqual(["H2", "LI", "LI", "P", "LI"]);
  });

  test("the boxes under a box that grows keep their distance from it, and come back as it shrinks, never above where they were", () => {
    const title = { x: 6, y: 32, w: 88, h: 14 },
      others = [
        { x: 6, y: 52, w: 88, h: 8 },
        { x: 6, y: 10, w: 88, h: 8 },
        { x: 96, y: 70, w: 3, h: 8 },
        { x: 40, y: 80, w: 30, h: 8 },
      ];
    const below = under(title, others);
    expect(below).toEqual([
      { i: 0, home: 52, gap: 6 },
      { i: 3, home: 80, gap: 34 },
    ]);
    // A second line (the title ends at 60): both go down by it. One line again: back. Empty: no higher than they were.
    expect(below.map((b: object) => flowTop(60, b))).toEqual([66, 94]);
    expect(below.map((b: object) => flowTop(46, b))).toEqual([52, 80]);
    expect(below.map((b: object) => flowTop(40, b))).toEqual([52, 80]);
  });

  test("a phone's zoomed slide follows the caret: as far as it needs while a person types, to the middle after a tap", () => {
    const geo = { w: 390, h: 219 };
    const zoom = { s: 1.5, x: -20, y: 0 };
    // The caret is in sight: nothing moves.
    panTo(zoom, geo, { x: 150, top: 40, bottom: 60 });
    expect(zoom).toEqual({ s: 1.5, x: -20, y: 0 });
    // Typed past the right edge: just far enough to show it.
    panTo(zoom, geo, { x: 262, top: 40, bottom: 60 });
    expect(zoom.x).toBeCloseTo(-31);
    // A tap in the outer quarter: the caret goes to the middle of the width, and the slide still covers its window.
    panTo(zoom, geo, { x: 255, top: 40, bottom: 60 }, true);
    expect(zoom.x).toBeCloseTo(-187.5);
    panTo(zoom, geo, { x: 389, top: 40, bottom: 160 }, true);
    expect([Math.round(zoom.x), Math.round(zoom.y)]).toEqual([-195, -31]);
  });

  test("a person's zoom of the slide keeps the point under the fingers, moves with them, and the slide covers its window from 1 to 8 times", () => {
    const geo = { w: 400, h: 225 },
      whole = { s: 1, x: 0, y: 0 };
    // Twice closer around a point: the point stays where it is.
    const at = { x: 300, y: 100 },
      two = zoomed(whole, geo, 2, at);
    expect(two).toEqual({ s: 2, x: -300, y: -100 });
    expect([(at.x - two.x) / two.s, (at.y - two.y) / two.s]).toEqual([300, 100]);
    // Moved: as far as asked, and no further than the slide's edge.
    expect(zoomed(two, geo, 1, at, 50, -20)).toEqual({ s: 2, x: -250, y: -120 });
    expect(zoomed(two, geo, 1, at, 900, -900)).toEqual({ s: 2, x: 0, y: -225 });
    // Never past 8 times, never smaller than its window; 0 is the whole slide again.
    expect(zoomed(two, geo, 100, { x: 0, y: 0 }).s).toBe(8);
    expect(zoomed(two, geo, 0.1, at)).toEqual(whole);
    expect(zoomed(two, geo, 0, at)).toEqual(whole);
  });

  test("a small slide dragged in the list lands at the nearest place, and the ones it passes ease aside to their neighbour's place", () => {
    // A desktop's column.
    const col = [50, 150, 250, 350].map((y) => ({ x: 90, y }));
    const ys = (r: { to: number; shifts: { x: number; y: number }[] }) => [r.to, r.shifts.map((p) => p.y)];
    expect(ys(sortAt(col, 0, 0, 40))).toEqual([0, [0, 0, 0, 0]]);
    expect(ys(sortAt(col, 0, 0, 210))).toEqual([2, [0, -100, -100, 0]]);
    expect(ys(sortAt(col, 0, 0, 900))).toEqual([3, [0, -100, -100, -100]]);
    expect(ys(sortAt(col, 2, 0, -120))).toEqual([1, [0, 100, 0, 0]]);
    expect(ys(sortAt(col, 3, 0, -900))).toEqual([0, [100, 100, 100, 0]]);
    // A phone's list, two wide: the first one dragged to the second row's right place; each one it passes goes to the place before it.
    const grid = [
      { x: 90, y: 50 },
      { x: 280, y: 50 },
      { x: 90, y: 160 },
      { x: 280, y: 160 },
    ];
    expect(sortAt(grid, 0, 180, 100)).toEqual({
      to: 3,
      shifts: [
        { x: 0, y: 0 },
        { x: -190, y: 0 },
        { x: 190, y: -110 },
        { x: -190, y: 0 },
      ],
    });
  });

  test("the slide's place in the window: beside the list on a desktop, over a row of tools on a phone, between the list and a column of tools on a phone on its side", () => {
    expect(slidePlace(1280, 800, 58)).toEqual({ phone: false, side: false, film: 188, rows: 1, x: 196, y: 100, w: 1056, h: 594 });
    // (A small window has a narrower list.)
    expect(slidePlace(800, 600, 8)).toMatchObject({ phone: false, side: false, film: 152 });
    expect(slidePlace(390, 844, 8)).toMatchObject({ phone: true, side: false, film: 0, x: 0, y: 8, w: 390 });
    // (Upright with the keyboard up, the window is lower than wide: the layout stays.)
    expect(slidePlace(390, 300, 8)).toMatchObject({ phone: true, side: false, y: 8 });
    // On its side: the slide takes the height (here the width between the list and one column of tools ends it first).
    expect(slidePlace(844, 390, 8)).toMatchObject({ phone: true, side: true, film: 132, rows: 8, x: 136, w: 646 });
    // A lower window: five tools high, so a second column, and the slide as high as the window lets it.
    const low = slidePlace(844, 250, 8);
    expect(low).toMatchObject({ phone: true, side: true, rows: 5, y: 12, h: 230 });
    expect(low.x + low.w).toBeLessThanOrEqual(844 - 2 * 44 - 18);
    // A phone, typing, with Erga's own bar and the keyboard over the window's last 387 px: the slide is as wide as
    // the window where the room over the bar lets it, else as high as that room; no tool of the deck is beside it.
    expect(slidePlace(390, 700, 8, 387)).toMatchObject({ phone: true, x: 0, y: 8, w: 390 });
    const tight = slidePlace(390, 500, 8, 387);
    expect(tight.h).toBe(97);
    expect(tight.y + tight.h).toBeLessThanOrEqual(500 - 387 - 8);
    const typing = slidePlace(844, 390, 8, 250);
    expect(typing).toMatchObject({ phone: true, side: true, y: 12, h: 120 });
    expect(typing.x + typing.w / 2).toBe((136 + 836) / 2);
    // (A desktop has no such bar.)
    expect(slidePlace(1280, 800, 58, 300)).toEqual(slidePlace(1280, 800, 58));
  });
});
