// A picture's description (its alt): the box on a picture (templates/shared/text/ui/controls.ts) reads and changes it.
// Pure: the change to the picture's tag, and the box's states. A dropped picture starts with its file's name as its
// description (ui/input.ts, insertFiles).

import type * as M from "../../../../shared/manuscript";
import { escapeAttr } from "../../../../shared/html";
import { attrOf, findDiff, setAttr } from "../../../../contracts/page/source";
import type { Change } from "./lists";

/** A picture's description, as its tag in `src` has it ("" with none). */
export const descriptionOf = (src: string, img: M.ElementNode) => attrOf(src.slice(img.from, img.openTo), "alt") ?? "";

/**
 * The change that gives the picture `text` as its description: one stretch of its tag, the rest of the page as it
 * was. Its spaces become one, and its ends go. None for the description it has, or for no text: an empty box keeps
 * the one it had.
 */
export function describe(src: string, img: M.ElementNode, text: string): Change[] {
  const alt = text.replace(/\s+/g, " ").trim();
  const open = src.slice(img.from, img.openTo);
  if (!alt || alt == descriptionOf(src, img)) return [];
  const next = setAttr(open, "alt", escapeAttr(alt)),
    d = findDiff(open, next, open.length)!;
  return [{ from: img.from + d.from, to: img.from + d.toA, insert: next.slice(d.from, d.toB) }];
}

/** The box on a picture: none, its button (Edit description), or its field. `P`: what the picture is (its element). */
export type PictureBox<P> = { at: "off" } | { at: "picked"; pic: P } | { at: "editing"; pic: P };

/**
 * What happens to the box: a click on a picture; its button (or Enter on it); Save (Enter in the field); Cancel (Esc
 * in the field); Esc on the button; a press elsewhere on the page; the picture gone from the text.
 */
export type PictureEvent<P> =
  | { type: "pick"; pic: P }
  | { type: "edit" }
  | { type: "save" }
  | { type: "cancel" }
  | { type: "leave" }
  | { type: "press" }
  | { type: "gone" };

/**
 * What the owner does: the field's text becomes the description (of the picture the box was on, before the
 * new state); the keys go to the button, to the field (its text the description, all selected), or back to the text
 * after the picture.
 */
export type PictureEffect = "save" | "focus-button" | "focus-field" | "focus-text";

export function step<P>(s: PictureBox<P>, e: PictureEvent<P>): { state: PictureBox<P>; effects: PictureEffect[] } {
  const was = s.at == "editing" ? (["save"] as PictureEffect[]) : [];
  switch (e.type) {
    case "pick":
      return { state: { at: "picked", pic: e.pic }, effects: [...was, "focus-button"] };
    case "edit":
      return s.at == "picked" ? { state: { at: "editing", pic: s.pic }, effects: ["focus-field"] } : { state: s, effects: [] };
    case "save":
    case "cancel":
      return s.at == "editing"
        ? { state: { at: "picked", pic: s.pic }, effects: [...(e.type == "save" ? was : []), "focus-button"] }
        : { state: s, effects: [] };
    case "leave":
      return s.at == "off" ? { state: s, effects: [] } : { state: { at: "off" }, effects: ["focus-text"] };
    // (A press elsewhere saves what the field has, as the link bar applies its own.)
    case "press":
      return { state: { at: "off" }, effects: was };
    case "gone":
      return { state: { at: "off" }, effects: [] };
  }
}
