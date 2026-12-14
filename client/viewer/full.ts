// Full screen, from the button upper right, viewing and editing alike (server/pages/viewer.ts, client/editor.html): the
// page's frame fills the screen at its own layout, with nothing of Erga's over it: a presentation draws its own controls
// in its page (templates/shared/steps), which this tells when full screen is on ("erga-full": { on }), and whose way out asks this
// to leave. The keys go to the page (a deck's arrows). Escape (the browser's own), or that way out, leaves, and the page
// stays where it was, with the focus back where it was. It says so to the editor (client/shell/main.ts) with an
// "erga-full" event: { on }.
//
// And the keys of a presentation pressed here, outside the viewer's text, go to the page ("erga-step-key"): it steps by
// the arrows, Space (back with Shift), Page Up and Down, Home and End, and O shows all of it, whichever has the focus.
// (Not Escape: it closes the viewer's own menus.)
//
// A page with a button of its own for it (a deck's Present) asks for it the same way: "erga-full" { on: true }, at a
// person's press in the page, which lets the browser allow it. Where the browser has no full screen (an iPhone), or
// refuses it, the frame goes over the rest of this page all the same, and the page's way out leaves.
//
// What goes full screen is this page, with the frame over the rest of it (viewer.css, html.erga-full), not the frame
// itself: Chrome sends the clicks on anything over a frame that is itself full screen to the frame. Safari before 16.4
// names it all webkit…; where a page can't go full screen (an iPhone), the button stays hidden (viewer.css:
// html.erga-can-full), but on a page with steps (html.erga-has-steps): a presentation's controls have the way out, so
// there the button puts the frame over the rest of this page.
// A page that has no such controls is never left there: this leaves as it shows after a load (its steps went, or it is
// no presentation now), at a finger's tap at its left or right edge, and at Escape, here or in the page
// (page-runtime/reader/page-header.ts).

import { decodeFromPage } from "../../contracts/page/messages";

type Doc = Document & { webkitFullscreenElement?: Element | null; webkitFullscreenEnabled?: boolean; webkitExitFullscreen?: () => void };
type Root = HTMLElement & { webkitRequestFullscreen?: () => void };

const KEYS = ["ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", " ", "o"] as const;

export function mountFull(): void {
  const d = document as Doc,
    root = document.documentElement as Root;
  document.addEventListener("keydown", (e) => {
    if (e.key == "Escape" && over) return leave();
    const t = e.target as HTMLElement | null,
      key = KEYS.find((k) => k == e.key);
    if (!key || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || (e.shiftKey && key != " ")) return;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ""))) return;
    // (A button or a link with the focus keeps the key that presses it.)
    if (key == " " && t?.closest("button, a[href], summary, [role=button]")) return;
    ergaFrames.send({ type: "erga-step-key", key, shift: e.shiftKey });
  });
  const can = !!(d.fullscreenEnabled || d.webkitFullscreenEnabled);
  if (can) root.classList.add("erga-can-full");
  /** The frame is over all of this page with no full screen of the browser's (a page asked, and the browser has none or refused). */
  let over = false;
  /** The document's page in the frame: another one may have no way out. */
  let path: string | null = null;
  const full = () => over || (d.fullscreenElement || d.webkitFullscreenElement) == root;
  const stuck = () => over && !root.classList.contains("erga-has-steps");
  const leave = () => {
    if (over) {
      over = false;
      changed();
    } else if (d.exitFullscreen) d.exitFullscreen().catch(() => {});
    else d.webkitExitFullscreen?.();
  };
  let back: Element | null = null;
  /** Goes full screen. `asked`: a page asked (not this page's button): without the browser's full screen, the frame still goes over all. */
  const enter = (asked = false) => {
    back = document.activeElement;
    const without = () => {
      if (!asked || full()) return;
      over = true;
      changed();
    };
    if (!can) without();
    else if (root.requestFullscreen) root.requestFullscreen().catch(without);
    else root.webkitRequestFullscreen?.();
  };
  const button = (e: Event) => (e.target as Element | null)?.closest?.(".erga-full-button");
  // The button keeps the focus where it was: in the page, which has the keys at once.
  document.addEventListener(
    "mousedown",
    (e) => {
      if (button(e)) e.preventDefault();
    },
    true
  );
  document.addEventListener("click", (e) => {
    if (!button(e)) return;
    e.preventDefault();
    if (full()) {
      leave();
      return;
    }
    enter(root.classList.contains("erga-has-steps"));
  });
  function changed() {
    const on = full();
    if (on == root.classList.contains("erga-full")) return;
    root.classList.toggle("erga-full", on);
    if (on) ergaFrames.frame.focus();
    else if (back instanceof HTMLElement && back.isConnected && back != document.body) back.focus({ preventScroll: true });
    ergaFrames.send({ type: "erga-full", on });
    dispatchEvent(new CustomEvent("erga-full", { detail: { on } }));
  }
  // The page's controls: their way out, and their ask as they come (another page in the frame).
  addEventListener("message", (e) => {
    if (!ergaFrames.from(e)) return;
    const m = decodeFromPage(e.data);
    if (!m) return;
    // (A page's steps come and go with it.)
    if (m.type == "erga-nav") {
      if (over && m.path != path) leave();
      path = m.path;
    } else if (m.type == "erga-hello") root.classList.remove("erga-has-steps");
    else if (m.type == "erga-steps") {
      root.classList.toggle("erga-has-steps", m.on);
      // (Its steps went, and their way out with them.)
      if (!m.on && over) leave();
    }
    // (The page that loaded again shows, or a finger's tap at its edge, where a talk's steps: with no steps it has no
    // way out.)
    else if ((m.type == "erga-placed" || (m.type == "erga-pointer" && m.tap && Math.abs(m.x / innerWidth - 0.5) > 0.35)) && stuck())
      leave();
    else if (m.type == "erga-full" && !m.on && full()) leave();
    // (Only after a person's press: a page never takes the window by itself.)
    else if (m.type == "erga-full" && m.on && !full() && navigator.userActivation?.isActive !== false) enter(true);
    else if (m.type == "erga-full-ask") ergaFrames.send({ type: "erga-full", on: full() });
  });
  document.addEventListener("fullscreenchange", changed);
  document.addEventListener("webkitfullscreenchange", changed);
}
