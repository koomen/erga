// Where the rail's cards stand (page-runtime/room/comments-place.ts): the laws of the placement, over many pages.
// Pete saw a new comment's card under the others, off the screen, and a last card that the page could not scroll to.
import { describe, expect, test } from "bun:test";
import { EDGE, GAP, place, type Spot } from "../../../page-runtime/room/comments-place";

/** Numbers that are the same in each run. */
function numbers(seed: number) {
  let s = seed;
  return (below: number) => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s % below;
  };
}

const TALL = 700;
/** A page's cards: lines 20 px high, some on one line, some over the screen's top or under its bottom. */
const pages = Array.from({ length: 400 }, (_, seed) => {
  const next = numbers(seed + 1);
  const cards: Spot[] = Array.from({ length: next(7) + 1 }, () => {
    const top = next(1400) - 300;
    return { top, bottom: top + 20, height: 60 + next(500) };
  });
  return { cards, use: next(cards.length + 1) - 1, floor: EDGE - next(300) };
});
const inOrder = (cards: readonly Spot[]) => cards.map((_, i) => i).sort((a, b) => cards[a]!.top - cards[b]!.top || a - b);

describe("the rail's cards", () => {
  test("stand in their lines' order, with room between them, also around one in use", () => {
    for (const { cards, use, floor } of pages) {
      const { tops } = place(cards, use, TALL, floor);
      const order = inOrder(cards);
      for (let i = 1; i < order.length; i++)
        expect(tops[order[i]!]! - (tops[order[i - 1]!]! + cards[order[i - 1]!]!.height)).toBeGreaterThanOrEqual(GAP);
    }
  });

  test("none in use: each at its line, or close under the one before it; none over the page's top", () => {
    for (const { cards, floor } of pages) {
      const { tops } = place(cards, -1, TALL, floor);
      let under = floor;
      for (const i of inOrder(cards)) {
        expect(tops[i]).toBe(Math.max(cards[i]!.top, under));
        under = tops[i]! + cards[i]!.height + GAP;
      }
    }
  });

  test("the one in use is at its text: whole on the screen while its line shows, and never away from its line", () => {
    for (const { cards, floor } of pages) {
      for (let use = 0; use < cards.length; use++) {
        const { tops } = place(cards, use, TALL, floor);
        const c = cards[use]!,
          top = tops[use]!;
        // At its line, or up from it: its line is never under it or over it.
        expect(top).toBeLessThanOrEqual(c.top);
        expect(top + c.height).toBeGreaterThanOrEqual(c.bottom);
        // Its line shows, and the screen has room for it: all of it shows.
        if (c.top >= 0 && c.bottom <= TALL - EDGE && c.height <= TALL - EDGE) expect(top + c.height).toBeLessThanOrEqual(TALL - EDGE);
        // It goes up no further than the screen's bottom asks.
        if (top < c.top) expect(top).toBe(Math.max(c.bottom - c.height, TALL - EDGE - c.height));
        // The others make room: those before it at their lines or over them, those after it at theirs or under them.
        const order = inOrder(cards),
          k = order.indexOf(use);
        order.forEach((i, at) => {
          if (at < k) expect(tops[i]).toBeLessThanOrEqual(cards[i]!.top);
          if (at > k) expect(tops[i]).toBeGreaterThanOrEqual(cards[i]!.top);
        });
      }
    }
  });

  test("the page's room: under every card as it stands with none moved up for the screen, and it moves with the page alone", () => {
    for (const { cards, use, floor } of pages) {
      const { tops, end } = place(cards, use, TALL, floor);
      // No shorter than the cards as they stand: the one in use only ever goes up from its line, and the rest with it.
      for (let i = 0; i < cards.length; i++) expect(end).toBeGreaterThanOrEqual(tops[i]! + cards[i]!.height);
      // A screen of another height: the same room.
      expect(place(cards, use, 300, floor).end).toBe(end);
      // The page scrolled by 137 px: the room is 137 px further up, so the page's height stays as it is.
      const moved = cards.map((c) => ({ ...c, top: c.top - 137, bottom: c.bottom - 137 }));
      expect(place(moved, use, TALL, floor - 137).end).toBe(end - 137);
    }
  });
});
