// follow.js: Side by side, the pane that a person scrolls takes the other with it (typeset.js): the block at the top of
// the one is at the top of the other, as far through. Only a person's own scroll (the wheel, a finger, the scroll
// bar): a pane that the page moves to the caret leaves the other where it is.

/**
 * How far the other pane moves: `lead` is the block at the top of the pane that the person scrolls, { top, height },
 * its top from the top of what is in sight there (under 0: a part of it is past); `mate` is the same block in the
 * other pane. The block is as far through in both; one that starts under the top starts as far under it in both.
 */
export const follow = (lead, mate) => mate.top + (lead.top < 0 ? Math.min(1, -lead.top / (lead.height || 1)) * mate.height : -lead.top);

/**
 * Hears the scroll of the two panes, [source, page]. `on()`: whether they are side by side now, with the same blocks. `sight(pane)`: the
 * part of the window that a pane's text can use, { top }.
 */
export function together(panes, on, sight) {
  const blocks = [".sb", ".blk"];
  // The pane that a hand moves, and when it was heard last: its scroll goes on a while after the hand left.
  let hand = null,
    at = 0;
  for (const pane of panes) {
    const mine = () => ((hand = pane), (at = performance.now()));
    for (const type of ["wheel", "touchmove"]) pane.addEventListener(type, mine, { passive: true });
    // (A press on the pane's scroll bar, right of what it holds: a press in the text is no scroll.)
    pane.addEventListener("pointerdown", (e) => e.target == pane && e.offsetX >= pane.clientWidth && mine());
    pane.addEventListener("scroll", () => {
      const now = performance.now();
      if (hand != pane || now - at > 400 || !on()) return;
      at = now;
      const i = panes.indexOf(pane),
        mate = panes[1 - i],
        top = sight(pane).top;
      // (A pane at its start or its end has the other at its own.)
      if (pane.scrollTop <= 0 || pane.scrollTop >= pane.scrollHeight - pane.clientHeight - 1)
        return void (mate.scrollTop = pane.scrollTop <= 0 ? 0 : mate.scrollHeight);
      // (The first block that is not past, and the same block in the other pane, where both are laid out.)
      const rect = (el) => el.getBoundingClientRect();
      const lead = [...pane.querySelectorAll(blocks[i])].find((el) => rect(el).bottom > top + 4),
        same = lead && mate.querySelector(`${blocks[1 - i]}[data-i="${lead.dataset.i}"]`);
      if (!same?.getClientRects().length) return;
      const [a, b] = [rect(lead), rect(same)];
      mate.scrollTop += follow({ top: a.top - top, height: a.height }, { top: b.top - sight(mate).top, height: b.height });
    });
  }
}
