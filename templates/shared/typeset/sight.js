// sight.js: the part of the window that a typeset page's person sees (typeset.js): under Erga's bars, and over the
// dock, a phone's keyboard and Erga's card of problems.

/**
 * Keeps the page's element `root` told of that part (--kb, --vvh, --vvtop and --notes: typeset.css), and answers
 * sight(scroller): the part of the window that a pane's text can use, { top, bottom }. `dock`: the bar with the news
 * over it (on a phone with its keyboard up, the place over the keys' row). `split()`: whether each pane has its own
 * scroll. `changed()`: the part in sight changed.
 */
export function sightOf(root, dock, split, changed) {
  const vv = window.visualViewport;
  const look = () => {
    // (Zoomed in with two fingers, the part in sight is smaller for another reason than a keyboard.)
    const plain = !vv || vv.scale > 1.01;
    const kb = plain ? 0 : Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    root.style.setProperty("--kb", `${kb > 60 ? Math.round(kb) : 0}px`);
    root.style.setProperty("--vvh", plain || kb <= 60 ? "100%" : `${vv.height}px`);
    root.style.setProperty("--vvtop", plain || kb <= 60 ? "0px" : `${vv.offsetTop}px`);
  };
  vv?.addEventListener("resize", () => {
    look();
    changed();
  });
  vv?.addEventListener("scroll", look);
  look();
  // Erga's card of problems is at the window's bottom, and Erga says how much it takes (as the card changes, and
  // with the editor's mode, for a card that is up as the page loads): the dock stays over it.
  const shell = window.__ergaReader?.config.shell;
  window.addEventListener("message", (e) => {
    if (e.source != parent || e.origin != shell || !/^erga-(notes|mode)$/.test(e.data?.type) || !(e.data.notes >= 0)) return;
    // (The card is 12 px over what Erga says it takes; then 8 px of air.)
    root.style.setProperty("--notes", `${e.data.notes > 0 ? e.data.notes + 20 : 0}px`);
    changed();
  });
  return (scroller) => {
    const s = split() ? scroller.getBoundingClientRect() : { top: 0, bottom: vv?.height ?? window.innerHeight };
    const inset = parseFloat(getComputedStyle(root).getPropertyValue("--top")) || 0;
    return { top: s.top + (s.top < inset + 30 ? inset + 14 : 12), bottom: Math.min(s.bottom, dock.getBoundingClientRect().top) - 10 };
  };
}
