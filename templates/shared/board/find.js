// board/find.js: finding the way on a board of any size (board.js loads it), for readers too.
//
// - The zoom's pill, at the window's end: it says the level, and a click shows the whole board; at the whole board a
//   click goes to 100%. With the board out of sight it says "Back to board".
// - A double click or a double tap on a frame fits the camera to that frame (in the editor on its ground, not its
//   words: there a double click selects a word; but under 50% on the words too, which are too small to read).
// - The names keep a size that can be read while the camera is far: a frame's name is 13 px on the screen at least,
//   a row's title 15 px; under 20% the frames' names go, and the rows' titles have their room. The selected frame's
//   handles go there too: they would cover it.
//
// It writes nothing into the page: the names' sizes are in a style sheet of this script's, not in an attribute (the
// page's elements are the document's source).

const NAME = 13,
  TITLE = 15;
/** Under this zoom the frames' names don't show. */
export const FAR = 0.2;
/** Under this zoom a mock's words are too small to read. */
const SMALL = 0.5;

/**
 * `st`: the board's stage; `root`, `tools`: the tools' shadow root and its host; `board()`: the board's element;
 * `box(el)`: an element's box on the board; `frameOf(node)`; `all()`: the camera that shows the whole board;
 * `words(el)`: in the editor, the element is text that a press types in.
 */
export function find({ st, root, tools, board, box, frameOf, all, words }) {
  const pill = Object.assign(document.createElement("button"), { className: "zoom pop" }),
    style = document.createElement("style"),
    sheet = new CSSStyleSheet();
  style.textContent = `
  .zoom { position: absolute; right: calc(var(--right, 0px) + 12px); bottom: calc(var(--end, 0px) + 10px); min-width: 54px; height: 32px;
    padding: 0 11px; border-radius: 16px; font: inherit; font-variant-numeric: tabular-nums; color: inherit; white-space: nowrap;
    cursor: pointer; pointer-events: auto; }
  .zoom:hover { background: color-mix(in srgb, var(--erga-chrome) 12%, var(--erga-pop-bg)); }
  :host(.phone) .zoom { min-width: 60px; height: 44px; border-radius: 22px; }
  :host(.far) .grips { display: none; }`;
  root.append(style, pill);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];

  /** No part of the board is in the window. */
  const lost = () => {
    const b = board();
    if (!b) return false;
    const v = st.view(),
      a = st.toScreen({ x: 0, y: 0 }),
      z = st.toScreen({ x: b.offsetWidth, y: b.offsetHeight });
    return z.x < v.x || a.x > v.x + v.w || z.y < v.y || a.y > v.y + v.h;
  };
  /** The camera shows the whole board, as `all()` puts it. */
  const whole = () => {
    const a = all(),
      c = st.cam;
    return Math.abs(a.s / c.s - 1) < 0.005 && Math.hypot(a.x - c.x, a.y - c.y) < 2;
  };
  pill.onclick = () => {
    const v = st.view();
    st.glide(!lost() && whole() ? st.zoomed(v.cx, v.cy, 1 / st.cam.s) : all());
  };

  let zoom = 0,
    said = "";
  /** The pill's words and the names' sizes, for the camera as it is. */
  function draw(c = st.cam) {
    const out = lost(),
      text = out ? "Back to board" : `${Math.round(c.s * 100)}%`,
      does = !out && whole() ? "Zoom to 100%" : "Show the whole board  ⇧1";
    if (text + does != said) {
      said = text + does;
      pill.textContent = text;
      pill.title = does;
      pill.setAttribute("aria-label", out ? text : `Zoom ${text}. ${does}`);
    }
    const right = `${Math.round(innerWidth - st.view().x - st.view().w)}px`;
    if (tools.style.getPropertyValue("--right") != right) tools.style.setProperty("--right", right);
    if (c.s == zoom) return;
    zoom = c.s;
    // (From the sizes that the page's own CSS gives them.)
    const size = (q) => parseFloat(getComputedStyle(board()?.querySelector(q) ?? document.body).fontSize) || 16,
      k = (px, q, most) => +Math.min(most, Math.max(1, px / (size(q) * c.s))).toFixed(3),
      names = k(NAME, ":scope > .row > .frame > figcaption", 4),
      titles = k(TITLE, ":scope > .row > h2", 4);
    tools.style.setProperty("--titles", String(titles));
    tools.classList.toggle("far", c.s < FAR);
    sheet.replaceSync(`@media screen {
  .board > .row > .frame > figcaption { transform-origin: 0 100%; scale: ${names}; align-self: flex-start; box-sizing: border-box;
    width: calc(100% / ${names});${c.s < FAR ? " visibility: hidden;" : ""} }
  .board > .row > h2 { transform-origin: 0 100%; scale: ${titles}; }
}`);
  }
  st.onMove(draw);
  draw();

  // A double click or tap on a frame fits it: two clicks, neither the end of a drag. (The stage holds the pointer, so
  // a click names no element: the one at its point is the one.)
  let last = null,
    down = null;
  addEventListener("pointerdown", (e) => (down = e), true);
  addEventListener(
    "click",
    (e) => {
      const t = document.elementFromPoint(e.clientX, e.clientY),
        f = frameOf(t),
        // (A press on words is Erga's text editor's, and is not heard here.)
        drag = !words(t) && !!down && Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) > 4,
        twice = !drag && !!f && !!last && e.timeStamp - last.at < 400 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 24;
      last = twice || drag ? null : { at: e.timeStamp, x: e.clientX, y: e.clientY };
      if (twice && (st.cam.s < SMALL || !words(t))) st.glide(st.fit(box(f)));
    },
    true
  );
}
