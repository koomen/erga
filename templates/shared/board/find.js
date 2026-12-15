// board/find.js: finding the way on a board of any size (board.js loads it), for readers too.
//
// - With no part of the board in the window, a button at the window's end says "Back to board" and shows it whole.
// - A double click or a double tap on a frame fits the camera to that frame (in the editor on its ground, not its
//   words: there a double click selects a word; but under 50% on the words too, which are too small to read).
// - The names keep a size that can be read while the camera is far: a frame's name is 13 px on the screen at least,
//   a row's title 15 px; under 20% the frames' names go, and the rows' titles have their room. The selected frame's
//   handles go there too: they would cover it.
//
// It writes nothing into the page: the names' sizes are in a style sheet of this script's, not in an attribute (the
// page's elements are the document's source).

import { overlap } from "../place.js";

const NAME = 13,
  TITLE = 15;
/** Under this zoom the frames' names don't show. */
export const FAR = 0.2;
/** Under this zoom a mock's words are too small to read. */
const SMALL = 0.5;

/**
 * `st`: the board's stage; `root`, `tools`: the tools' shadow root and its host (it gets the class "far" under 20%,
 * and the titles' scale as --titles); `board()`: the board's element; `box(el)`: an element's box on the board;
 * `frameOf(node)`; `all()`: the camera that shows the whole board; `words(el)`: in the editor, the element is text
 * that a press types in; `dragged(click)`: the pointer moved since its press.
 */
export function find({ st, root, tools, board, box, frameOf, all, words, dragged }) {
  const sheet = new CSSStyleSheet(),
    back = Object.assign(document.createElement("button"), { className: "back pop", textContent: "Back to board", hidden: true });
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  root.append(back);
  back.onclick = () => st.glide(all());

  let zoom = 0;
  /** The way back and the names' sizes, for the camera as it is. */
  function draw(c = st.cam) {
    // (Lost: no part of the board is in the window.)
    const b = board(),
      v = st.view(),
      a = st.toScreen({ x: 0, y: 0 });
    back.hidden = !b || overlap({ x: a.x, y: a.y, w: b.offsetWidth * c.s, h: b.offsetHeight * c.s }, v);
    if (!back.hidden) back.style.right = `${Math.round(innerWidth - v.x - v.w) + 12}px`;
    if (c.s == zoom) return;
    zoom = c.s;
    // (From the sizes that the page's own CSS gives them.)
    const size = (q) => parseFloat(getComputedStyle(board()?.querySelector(q) ?? document.body).fontSize) || 16,
      k = (px, q, most) => +Math.min(most, Math.max(1, px / (size(q) * c.s))).toFixed(3),
      names = k(NAME, ":scope > .row > .frame > figcaption", 4),
      titles = k(TITLE, ":scope > .row > h2", 4);
    // (A move's end is its aim but for the last digits: 20% is not far.)
    const far = c.s < FAR - 1e-6;
    tools.style.setProperty("--titles", String(titles));
    tools.classList.toggle("far", far);
    sheet.replaceSync(`@media screen {
  .board > .row > .frame > figcaption { transform-origin: 0 100%; scale: ${names}; align-self: flex-start; box-sizing: border-box;
    width: calc(100% / ${names});${far ? " visibility: hidden;" : ""} }
  .board > .row > h2 { transform-origin: 0 100%; scale: ${titles}; }
}`);
  }
  st.onMove(draw);
  draw();

  // A double click or tap on a frame fits it: two clicks, neither the end of a drag. (The stage holds the pointer, so
  // a click names no element: the one at its point is the one.)
  let last = null;
  addEventListener(
    "click",
    (e) => {
      const t = document.elementFromPoint(e.clientX, e.clientY),
        f = frameOf(t),
        // (A press on words is Erga's text editor's, and is not heard here.)
        drag = !words(t) && dragged(e),
        twice = !drag && !!f && !!last && e.timeStamp - last.at < 400 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 24;
      last = twice || drag ? null : { at: e.timeStamp, x: e.clientX, y: e.clientY };
      if (twice && (st.cam.s < SMALL || !words(t))) st.glide(st.fit(box(f)));
    },
    true
  );
}
