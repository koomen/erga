// Where the rail's cards stand (comments.ts draws them there): each beside its text, as the cards in the margin of
// Google Docs do.
//
//   no card in use: each at its text's first line, under the one before it, in the order of their lines
//   a card in use (the new comment's, or the open thread's): it stands at its line, and the others make room for it:
//   those before it stand over it, those after it under it. So it is never under the others, off the screen.
//   While its line shows, it shows whole: it goes up from its line as far as the screen's bottom asks, and no further
//   than its line's bottom.
//   With none in use, no card stands over the page's top (`floor`). The cards before one in use may: it keeps its
//   place at its text, and they come back as it closes.
//
// All measures are px on the screen, from the top of the part of the page that shows. `end` is the lowest bottom of the
// cards as they stand with the card in use at its line itself: the page has room to scroll that far (comments.ts). It
// moves with the page as the page scrolls, and with nothing else.

/** A card: its text's first line (top and bottom), and how high the card is. */
export interface Spot {
  top: number;
  bottom: number;
  height: number;
}

/** Between two cards, and between a card and the screen's edge. */
export const GAP = 10;
export const EDGE = 8;

/** Each card's top (`use`: the card in use, -1 for none; `tall`: the screen's height), and where the lowest one ends. */
export function place(cards: readonly Spot[], use: number, tall: number, floor: number): { tops: number[]; end: number } {
  const order = cards.map((_, i) => i).sort((a, b) => cards[a]!.top - cards[b]!.top || a - b);
  const k = order.indexOf(use);
  /** The tops with the card in use at `at`. */
  const stand = (at: number): number[] => {
    const tops: number[] = [];
    // Those before the one in use: from it upwards, each at its line or over the next one.
    for (let i = k; i >= 0; i--) {
      const c = cards[order[i]!]!;
      tops[order[i]!] = i == k ? at : Math.min(c.top, tops[order[i + 1]!]! - GAP - c.height);
    }
    // The others, from it down (none in use: from the page's top): each at its line or under the one before it.
    let under = k < 0 ? floor : at + cards[use]!.height + GAP;
    for (const i of order.slice(k + 1)) {
      tops[i] = Math.max(cards[i]!.top, under);
      under = tops[i]! + cards[i]!.height + GAP;
    }
    return tops;
  };
  const used = cards[use];
  const natural = stand(used?.top ?? 0);
  const end = Math.max(...natural.map((top, i) => top + cards[i]!.height));
  if (!used) return { tops: natural, end };
  return { tops: stand(Math.max(used.bottom - used.height, Math.min(used.top, tall - EDGE - used.height))), end };
}
