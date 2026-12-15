// board/show.js: presenting a board (board.js loads it), for readers too.
//
// One button at the window's end, Present: the frames show one at a time, in the rows' order, over all of the screen.
// The screen is Erga's full screen (client/viewer/full.ts): its own button presents the board too. While it is on,
// the board has steps (window.ergaSteps, one for each frame), and Erga's steps (/erga/steps.js) draw back, the step
// and forward, with the way out, and take the arrow keys; a press on an element of a mock that names a frame (data-to)
// goes to that frame. Leaving full screen leaves the board at the frame it showed.
// Only in Erga: a board on a plain server has no button. It writes nothing into the page: the other frames are out
// of sight by a style sheet of this script's.

import { icons } from "../controls.js";

/** The room of Erga's steps at the window's end, more than a fit's own margin: px. */
const STEPS = 24;

/**
 * `st`: the board's stage; `corner`: the tools' corner, for the button; `tools`: their host (it gets the class
 * "show" while presenting); `frames()`: the board's frames, in order; `picked()`: the selected frame, or the caret's;
 * `box(el)`: an element's box on the board; `nameOf(frame)`. Answers whether the board is presenting.
 */
export function presenting({ st, corner, tools, frames, picked, box, nameOf }) {
  const shell = window.__ergaReader?.config?.shell;
  if (!shell) return () => false;
  const sheet = new CSSStyleSheet();
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  // (`left`: it left full screen, and the window has yet to take its size again.)
  let on = false,
    left = false,
    at = 0,
    id = "";
  const fit = () => frames()[at] && st.glide(st.fit(box(frames()[at])));
  /** Shows frame i, alone while presenting. */
  const go = (i) => {
    at = Math.max(0, Math.min(frames().length - 1, i));
    id = frames()[at]?.id ?? "";
    sheet.replaceSync(
      on && id ? `@media screen { .board > :not(.row), .board > .row > :not(#${CSS.escape(id)}) { visibility: hidden; } }` : ""
    );
    fit();
    dispatchEvent(new Event("ergastep"));
  };
  const present = Object.assign(document.createElement("button"), { className: "present pop", title: "Present", innerHTML: icons.present });
  corner.append(present);
  // (Erga's viewer goes full screen at a person's press, and says so: the board presents then.)
  present.onclick = () => parent.postMessage({ type: "erga-full", on: true }, shell);
  addEventListener("message", (e) => {
    if (e.source != parent || e.origin != shell || e.data?.type != "erga-full" || on == (e.data.on === true)) return;
    on = !on;
    left = !on;
    tools.classList.toggle("show", on);
    // From the selected frame or the caret's, else from the frame in the window's middle; no caret, no selected words.
    const v = st.view(),
      far = (f) => ((r) => Math.hypot(r.x + r.width / 2 - v.cx, r.y + r.height / 2 - v.cy))(f.getBoundingClientRect()),
      first = on ? frames().indexOf(picked()) : at;
    at = first < 0 ? frames().reduce((best, f, i, all) => (far(f) < far(all[best]) ? i : best), 0) : first;
    if (on) document.getSelection()?.removeAllRanges();
    // (The steps' room at the window's end comes, or goes: the board fits the frame again.)
    window.ergaInset({ top: v.y, left: v.x, right: innerWidth - v.x - v.w, bottom: innerHeight - v.y - v.h - (on ? 0 : STEPS) });
    go(at);
  });
  window.ergaSteps = {
    count: () => (on ? frames().length : 0),
    // (An edit meanwhile, a person's or an agent's: the frame that shows keeps its place in the count; if it is gone, the one in its place shows.)
    current: () => {
      const i = frames().findIndex((f) => f.id == id);
      if (i >= 0) at = i;
      else if (on && frames().length) go(at);
      return at;
    },
    go,
    label: (i) => (frames()[i] ? nameOf(frames()[i]) : ""),
  };
  void import("/erga/steps.js");
  // (The screen turned, or the window changed: the frame fits it again. Also once it has left full screen, until a hand moves the board.)
  const again = () => (on || left) && fit();
  addEventListener("resize", again);
  // (Erga's bars and its agent's panel come back after the window does.) While presenting, the window's end is the
  // steps': a frame fits over them.
  const inset = window.ergaInset;
  window.ergaInset = (to) => (inset(on ? { ...to, bottom: (+to?.bottom || 0) + STEPS } : to), again());
  for (const type of ["pointerdown", "keydown", "wheel"]) addEventListener(type, () => (left = false), { capture: true, passive: true });
  // A press on an element that names a frame goes there.
  addEventListener(
    "click",
    (e) => {
      // (Not the click's own target: the stage holds the pointer for a drag, and the click is its.)
      const to = on && document.elementFromPoint(e.clientX, e.clientY)?.closest?.(".screen [data-to]"),
        i = to ? frames().findIndex((f) => f.id == to.dataset.to) : -1;
      if (i >= 0) go(i);
    },
    true
  );
  return () => on;
}
