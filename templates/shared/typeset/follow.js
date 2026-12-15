// follow.js: Side by side, the pane that a person scrolls takes the other with it (typeset.js): the block at the top of
// the one is at the top of the other, as far through. Only a person's own scroll (the wheel, a finger, the scroll
// bar): a pane that the page moves to the caret, after a key or a press, leaves the other where it is.

/**
 * How far the other pane moves: `lead` is the block at the top of the pane that the person scrolls, { top, height },
 * its top from the top of what is in sight there (under 0: a part of it is past); `mate` is the same block in the
 * other pane. The block is as far through in both; one that starts under the top starts as far under it in both.
 */
export const follow = (lead, mate) => mate.top + (lead.top < 0 ? Math.min(1, -lead.top / (lead.height || 1)) * mate.height : -lead.top);

/** The first block (`sel`) of a pane that is not past `top`, the top of what is in sight there. */
export const topOf = (pane, sel, top) => [...pane.querySelectorAll(sel)].find((el) => el.getBoundingClientRect().bottom > top + 4);

/**
 * Hears the scroll of the two panes, [source, page]. `on()`: whether they are side by side now, with the same blocks.
 * `sight(pane)`: the part of the window that a pane's text can use, { top }.
 */
export function together(panes, on, sight) {
  const blocks = [".sb", ".blk"];
  // The pane that a hand moves, when it was heard last (its scroll goes on a while after the hand left), and whether
  // the hand holds its scroll bar. A key or a press in the text ends it: the scroll after that is the caret's.
  let hand = null,
    at = 0,
    held = false;
  addEventListener("pointerup", () => (held = false));
  addEventListener("keydown", () => (hand = null), true);
  for (const pane of panes) {
    const mine = () => ((hand = pane), (at = performance.now()));
    for (const type of ["wheel", "touchmove"]) pane.addEventListener(type, mine, { passive: true });
    // (A scroll bar with its own width is right of what the pane holds.)
    pane.addEventListener("pointerdown", (e) => {
      held = e.target == pane && e.offsetX >= pane.clientWidth;
      hand = held ? pane : null;
    });
    pane.addEventListener("scroll", () => {
      const now = performance.now();
      if (hand != pane || !(held || now - at < 400) || !on()) return;
      at = now;
      const i = panes.indexOf(pane),
        mate = panes[1 - i],
        top = sight(pane).top;
      // (A pane at its start or its end has the other at its own.)
      if (pane.scrollTop <= 0 || pane.scrollTop >= pane.scrollHeight - pane.clientHeight - 1)
        return void (mate.scrollTop = pane.scrollTop <= 0 ? 0 : mate.scrollHeight);
      // (The same block in the other pane, where both are laid out.)
      const lead = topOf(pane, blocks[i], top),
        same = lead && mate.querySelector(`${blocks[1 - i]}[data-i="${lead.dataset.i}"]`);
      if (!same?.getClientRects().length) return;
      const [a, b] = [lead.getBoundingClientRect(), same.getBoundingClientRect()];
      mate.scrollTop += follow({ top: a.top - top, height: a.height }, { top: b.top - sight(mate).top, height: b.height });
    });
  }
}
