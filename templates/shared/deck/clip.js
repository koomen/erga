// deck/clip.js: the clipboard of the deck editor (deck/editor.js): ⌘C, ⌘X and ⌘V on a selected box, or on the slide
// of the list that has the focus. In a box's text the three keys are the text's.
//
// A copy is kept here as the deck's file has it, and ⌘V puts that in: a box on the slide that shows (at its place, or
// beside the box that is there), a slide after the one that shows. The clipboard itself gets the copy's words, so a
// paste elsewhere has them; and when it holds other words since, the paste is not this editor's.
//
// Trap: never put the clipboard's own HTML in the deck: any page can write it. So a copy goes from slide to slide of
// one deck in one window, and not to another deck.

const LINES = "h1, h2, h3, h4, h5, h6, p, li, pre, td, th";
/** The words of a box or a slide: its lines, apart as paragraphs are (so a paste in a box's text makes each a line again). */
export const wordsOf = (el) =>
  [...el.querySelectorAll(LINES)]
    .filter((line) => !line.querySelector(LINES))
    .map((line) => line.textContent.trim())
    .filter(Boolean)
    .join("\n\n");
/** The clipboard's words are the copy's (or it has none): a browser may write the ends of lines its own way. */
export const sameWords = (a, b) => !a.trim() || a.replace(/\s+/g, " ").trim() == b.replace(/\s+/g, " ").trim();

/**
 * `c` is what the keys work on (keys.js); `on` listens (the editor stops it). Answers the keys' part: (key, i) for c,
 * x and v outside the text, with the slide of the list that has the focus (i, from 0) or null; true when the key is
 * taken.
 */
export function makeClip(c, on) {
  let kept = null,
    writing = false,
    pasting = 0,
    after = null;
  const paste = () => {
    if (!kept) return;
    if (kept.slide) c.act.pasteSlide(after ?? c.deck.at, kept.html).then(() => after != null && c.film.focus());
    else c.act.pasteBox(kept.html);
  };
  for (const type of ["copy", "cut"])
    on(document, type, (e) => {
      // (Only the copy event that ⌘C here starts: one in a box's text or in a field is not this editor's.)
      if (!writing) return;
      e.clipboardData?.setData("text/plain", kept.text);
      kept.out = true;
      e.preventDefault();
    });
  on(
    document,
    "paste",
    (e) => {
      clearTimeout(pasting);
      if (!kept || c.inText() || e.composedPath()[0]?.closest?.("input, textarea")) return;
      // (An image in the clipboard is a picture for the slide: store.js. Other words: not the copy any more.)
      if (e.clipboardData?.files.length || !sameWords(e.clipboardData?.getData("text/plain") ?? "", kept.text)) return;
      e.preventDefault();
      e.stopPropagation();
      paste();
    },
    true
  );
  return (k, i) => {
    if (k == "v") {
      // (The paste event says what the clipboard holds. Where a browser sends none outside the text, the copy goes in.)
      after = i;
      clearTimeout(pasting);
      if (kept) pasting = setTimeout(paste, 80);
      return false;
    }
    const el = i == null ? c.sel?.el : c.deck.slides()[i];
    if (!el?.isConnected) return false;
    const copy = c.deck.clean(el);
    kept = { slide: i != null, html: copy.outerHTML, text: wordsOf(copy) || copy.getAttribute("alt") || " " };
    writing = true;
    const sent = document.execCommand("copy");
    writing = false;
    if (!sent || !kept.out) navigator.clipboard?.writeText(kept.text).catch(() => {});
    if (k == "x") i == null ? c.act.delBox() : c.act.delSlide(i).then(c.film.focus);
    else c.say(i == null ? "Box copied" : `Slide ${i + 1} copied`);
    return true;
  };
}
