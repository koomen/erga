// deck/keys.js: the keys of the deck editor (deck/editor.js), outside the text and in it.
//
// With a box selected the arrows move it, Delete removes it, Enter and a letter go into its text (with several
// selected, the arrows and Delete are for them all, and no key types). With a slide of the
// list in the focus the arrows go through the slides, and with the modifier key they move it. Tab goes through the
// slide: a box, its bar, the next box, then the deck's bar. In text the keys are the text's, but three: Escape leaves
// it, Tab goes to the next box (in a list it moves the item, as the text has it), and Backspace at the start of a
// box's first line, a heading, does nothing (in a document it would make the heading a paragraph, which looks the
// same in a box and is no title any more). Copy, cut and paste outside the text are of the box or the slide (clip.js).
// While one of Erga's own menus is open, every key is that menu's.

import { menuKey } from "../controls.js";
import { isText, ROLE, roleOf } from "./bars.js";

const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** One of Erga's own menus is open over the page: the "/" menu of the text, or the text bar's menu of types. */
const ergaMenu = () =>
  ["erga-slash", "erga-controls"].some((name) =>
    document.querySelector(name)?.shadowRoot?.querySelector('[role="listbox"]:not([hidden]), [role="menu"]:not([hidden])')
  );
/** The element of a box's text that the caret is in, if it is one of these. */
const caretIn = (box, tags) => {
  const n = document.getSelection()?.focusNode,
    el = (n?.nodeType == 1 ? n : n?.parentElement)?.closest(tags);
  return el && box.contains(el) ? el : null;
};
/** The caret is at the start of a box whose first line is a heading. */
function atHeadStart(box) {
  const s = document.getSelection(),
    first = box.firstElementChild;
  if (!s?.isCollapsed || !first || !/^H[1-6]$/.test(first.tagName) || !first.contains(s.focusNode)) return false;
  const r = document.createRange();
  r.selectNodeContents(first);
  r.setEnd(s.focusNode, s.focusOffset);
  return !r.toString();
}

/**
 * A key pressed while the deck editor is on. `c` is what it works on: the editor's parts (root, ed, menu, boxbar,
 * deckbar), the store, the deck, the list of slides (film), what a person does (act), and the selection: sel, phone
 * and drag as they are now, boxes(), picked() (every box selected), inText(), setSel, objectMode, clearSel, textMode, closeMenu and say.
 */
export function onKey(e, c) {
  const { root, ed, menu, boxbar, deckbar, store, deck, film, act, boxes, inText, setSel, objectMode, clearSel, textMode, closeMenu, say } =
    c;
  const k = e.key,
    mod = mac ? e.metaKey : e.ctrlKey,
    has = root.activeElement,
    take = () => (e.preventDefault(), e.stopPropagation());
  if (c.drag && k == "Escape") {
    take();
    c.drag.h.cancel();
    return void (c.drag = null);
  }
  if (!menu.hidden && (k == "Escape" || k == "Tab")) return (take(), closeMenu(true));
  if (!menu.hidden && menuKey(menu, e)) return take();
  if (ergaMenu()) return;
  // In the slide's notes the keys are the text's. Escape leaves it.
  if (c.inNotes()) {
    if (k == "Escape") store.erga || take(), clearSel();
    return;
  }
  if (mod && !e.altKey && k.toLowerCase() == "z") {
    // (In Erga the text's own undo is the deck's undo: its editor takes the key there.)
    if (store.erga && inText()) return;
    return (take(), e.shiftKey ? act.redo() : act.undo());
  }
  if (mod && !e.altKey && !e.shiftKey && k.toLowerCase() == "y" && !mac && !(store.erga && inText())) return (take(), act.redo());
  if (mod && e.shiftKey && k == "Enter") return (take(), void act.addSlide());
  if (inText()) {
    // In text the keys are the text's. Escape leaves the text, and keeps the box.
    const el = c.sel.el;
    if (k == "Escape") {
      if (!store.erga) take();
      objectMode(el);
    } else if (k == "Tab" && !mod && !e.altKey && !caretIn(el, "li, pre, td, th")) {
      // The next box, to type in (a picture: selected); past the last one, the box itself, and Tab goes on from it.
      take();
      const all = boxes(),
        to = all[all.indexOf(el) + (e.shiftKey ? -1 : 1)];
      if (to && isText(to)) textMode(to, "end");
      else objectMode(to ?? el);
    } else if (k == "Backspace" && !mod && !e.altKey && atHeadStart(el)) take();
    return;
  }
  const th = has?.classList.contains("pick") ? has.closest(".thumb") : null;
  // Copy and cut (clip.js): a selected box, or the slide of the list that has the focus. (Paste is the browser's event.)
  if (mod && !e.altKey && !e.shiftKey && /^[cx]$/i.test(k)) return void (c.clip(k.toLowerCase(), th ? +th.dataset.i : null) && take());
  if (th) {
    const i = +th.dataset.i,
      fwd = k == "ArrowDown" || k == "ArrowRight",
      bwd = k == "ArrowUp" || k == "ArrowLeft";
    if (fwd || bwd) {
      take();
      if (mod) act.moveSlide(i, i + (fwd ? 1 : -1)).then(film.focus);
      else setSel(null), deck.show(i + (fwd ? 1 : -1)), film.focus();
    } else if (k == "Home" || k == "End") take(), deck.show(k == "Home" ? 0 : film.count - 1), film.focus();
    else if (k == "Enter" || k == " ") take(), deck.show(i), film.focus();
    else if (k == "Delete" || k == "Backspace") take(), act.delSlide(i).then(film.focus);
    else if (mod && k.toLowerCase() == "d") take(), act.dupSlide(i).then(film.focus);
    return;
  }
  // Tab goes through the slide: a box, its bar (the text style, the alignment), the next box, then the deck's controls.
  const list = boxes(),
    at = c.sel ? list.indexOf(c.sel.el) : -1,
    pick = (to) => {
      objectMode(to);
      ed.focus({ preventScroll: true });
      say(
        `${isText(to) ? ROLE[roleOf(to)] : "Picture"} box ${list.indexOf(to) + 1} of ${list.length}${to.textContent.trim() ? ": " + to.textContent.trim().slice(0, 60) : ""}`
      );
    };
  const tools = has?.closest?.(".bar");
  if (k == "Tab" && !mod && !e.altKey && tools) {
    // Along a bar, button by button, by this script: a browser that leaves buttons out of its own Tab order
    // (Safari) goes through them too.
    const buttons = [...tools.querySelectorAll("button:not([disabled])")],
      to = buttons[buttons.indexOf(has) + (e.shiftKey ? -1 : 1)];
    if (to) take(), to.focus({ preventScroll: true });
    else if (tools == boxbar && c.sel) {
      // Past the box's bar: the next box, or after the last box the deck's bar. Before it: the box again.
      take();
      if (e.shiftKey) ed.focus({ preventScroll: true });
      else if (list[at + 1]) pick(list[at + 1]);
      else setSel(null), deckbar.querySelector("button")?.focus({ preventScroll: true });
    }
    return;
  }
  // A control of this editor has the focus: Enter and the space bar press it.
  if (has && has != ed && (k == "Enter" || k == " " || k == "Tab")) return;
  if (k == "Tab" && !mod && !e.altKey) {
    const bar = c.sel && !c.phone && !e.shiftKey ? boxbar.querySelector("button") : null,
      to = c.sel ? list[at + (e.shiftKey ? -1 : 1)] : e.shiftKey ? list.at(-1) : list[0];
    if (bar) take(), bar.focus({ preventScroll: true });
    else if (to) take(), pick(to);
    else if (c.sel) setSel(null);
    return;
  }
  if (!c.sel) {
    // Nothing selected: the keys go through the deck. (erga/steps takes the left and right arrows.)
    if (k == "ArrowDown" || k == "PageDown") take(), deck.show(deck.at + 1);
    else if (k == "ArrowUp" || k == "PageUp") take(), deck.show(deck.at - 1);
    else if (k == "Home") take(), deck.show(0);
    else if (k == "End") take(), deck.show(film.count - 1);
    return;
  }
  const stepBy = e.shiftKey ? 2.5 : 0.5;
  if (k.startsWith("Arrow") && e.altKey && !mod) {
    if (k == "ArrowLeft" || k == "ArrowRight") take(), act.nudge(0, 0, k == "ArrowLeft" ? -stepBy : stepBy);
  } else if (k == "ArrowLeft") take(), act.nudge(-stepBy, 0);
  else if (k == "ArrowRight") take(), act.nudge(stepBy, 0);
  else if (k == "ArrowUp") take(), act.nudge(0, (-stepBy * 16) / 9);
  else if (k == "ArrowDown") take(), act.nudge(0, (stepBy * 16) / 9);
  else if (k == "Delete" || k == "Backspace") take(), act.delBox();
  else if (k == "Escape") take(), clearSel();
  else if (mod && k.toLowerCase() == "d") take(), act.dupBox();
  else if (c.picked().length > 1) return;
  else if (k == "Enter" && isText(c.sel.el)) take(), textMode(c.sel.el, "all");
  // A letter typed with a box selected goes into its text, at its end.
  else if (k.length == 1 && !mod && !e.altKey && !e.ctrlKey && !e.metaKey && isText(c.sel.el)) textMode(c.sel.el, "end");
}
