// typeset/zoom.js: the paper under Erga's zoom of the document (⌘+, ⌘−, ⌘0, a pinch: Erga draws the page's frame
// larger or smaller, and tells the page with the message erga-zoomed). A paper is zoomed as a normal document is: only
// magnified, with the lines it has, never typeset again for another width. Three things make it so.
//
// Its column. Erga magnifies a page whose text is one column, and finds a document's column by its paragraphs. The
// paper's text is the engine's picture, so the paper names its column itself (window.ergaColumn: the element around
// the text of the pane in the window), and says with the event erga-edges on the window that it changed. Side by side,
// where two panes fill the window and scroll in themselves, there is no one column: Erga then zooms the paper as it
// does any page of another shape (the window is laid out again).
//
// Its bars. The dock and a phone's row of keys are fixed to the window, which Erga draws at the level, larger than its
// place on the screen: they stay their own size, at the bottom of the part in sight (typeset.css: --z, the level;
// --sl and --sr, the part in sight across while it is zoomed in; --so, how far the window's bottom is out of sight).
//
// Its caret. Zoomed in, the column can be wider than the screen: a caret that a key moves out of sight across brings
// the page across to it (erga-pan), as it scrolls down to it.
//
// On a plain server nothing says erga-zoomed, and the paper is as it was.

/**
 * `root`: the paper's root element (.ts). `column`: the element around the one column of text in the window now, or
 * null. Returns `column()`, to call when that changed, and `across(el, lead)`, for the caret's mark as it moves (`lead`:
 * px before the mark that stay in sight with it).
 */
export function underZoom(root, column) {
  /** The viewer's last word: the level, and the part of the page's window in sight (px of the page). */
  let said = null;
  // (On the bars themselves, not on the paper's root: a value there is the style of each of the paper's elements to
  // work out again, a picture of many thousands on a long paper, at each step of the zoom.)
  const set = (name, value) => {
    for (const el of root.querySelectorAll(".dock, .keys"))
      value == null ? el.style.removeProperty(name) : el.style.setProperty(name, value);
  };
  function place() {
    const z = said?.zoom ?? 1,
      s = said?.shows;
    set("--z", z == 1 ? null : String(z));
    set("--sl", s && z > 1 ? `${s.left}px` : null);
    set("--sr", s && z > 1 ? `${s.right}px` : null);
    set("--so", s && z != 1 ? `${Math.max(0, window.innerHeight - s.bottom)}px` : null);
  }
  const hear = (m) => {
    if (m?.type != "erga-zoomed" || typeof m.zoom != "number" || !(m.zoom > 0)) return;
    said = m;
    place();
  };
  window.addEventListener("message", (e) => e.source == window.parent && e.source != window && hear(e.data));
  window.addEventListener("resize", place);
  // (What Erga said before this script ran: its reader kept it.)
  hear(window.__ergaReader?.zoomed);
  window.ergaColumn = () => {
    const el = column();
    return el ? [el] : [];
  };
  return {
    column: () => window.dispatchEvent(new Event("erga-edges")),
    across(el, lead = 0) {
      const z = said?.zoom ?? 1,
        r = el?.getBoundingClientRect();
      // (A mark that is not laid out has no place.)
      if (!(z > 1) || !r?.height) return;
      const room = 24,
        { left, right } = said.shows,
        dx = r.left - lead < left + room ? r.left - lead - room - left : r.right > right - room ? r.right + room - right : 0;
      if (!dx) return;
      // (Until Erga says where the page is now, the next key counts from where this one asked for.)
      said = { ...said, shows: { ...said.shows, left: left + dx, right: right + dx } };
      window.parent.postMessage({ type: "erga-pan", dx: dx * z, dy: 0 }, "*");
    },
  };
}
