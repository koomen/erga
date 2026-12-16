// A picture's description in the page editor: the box on a picture (picture-box.ts) reads and changes it through
// this, and deletes the picture. The pure change is templates/shared/text/api/picture.ts's (describe). The editor loads this file at the first
// click on a picture (editor.ts, pictures), so the editor's scripts before it takes typing don't hold it.

import { EditorSelection } from "@codemirror/state";
import type { PicturePage } from "../../../../contracts/page/editor";
import * as M from "../../../../shared/manuscript";
import { describe, descriptionOf } from "../api/picture";
import { apply, type TextState } from "./edit";

/** The pictures of the text in `ts`, for their box. */
export function picturePage(ts: TextState): PicturePage {
  const h = ts.host;
  /** The picture `el` is in the text: its tag in the source; null for one that isn't the text's (a widget's, a part the page edits itself). */
  const nodeOf = (el: Element): M.ElementNode | null => {
    if (h.readOnly || el.localName != "img" || el.closest(`[${M.NO_EDIT_ATTR}]`)) return null;
    const u = h.unitOf(el);
    if (!u || !h.verify(u)) return null;
    const find = (n: M.ElementNode): M.ElementNode | null => {
      for (const c of n.children) {
        if (c.kind != "element") continue;
        if (c.tag == "img" && h.nodeOf(c) == el) return c;
        const inner = find(c);
        if (inner) return inner;
      }
      return null;
    };
    return find(u.node);
  };
  return {
    pictureAt(el) {
      const img = nodeOf(el);
      return img && { alt: descriptionOf(h.src(), img), rect: el.getBoundingClientRect() };
    },
    describePicture(el, text) {
      const img = nodeOf(el);
      if (!img) return "The picture is no longer in the text.";
      const changes = describe(h.src(), img, text);
      if (changes.length) h.dispatch({ changes: h.state.changes(changes), userEvent: "input.format" });
      return null;
    },
    toPicture(el) {
      const img = nodeOf(el);
      if (img) h.dispatch({ selection: EditorSelection.cursor(img.to), userEvent: "select" });
      h.focus();
    },
    deletePicture(el) {
      const img = nodeOf(el);
      if (!img) return "The picture is no longer in the text.";
      const doc = h.state.doc;
      apply(ts, { kind: "delete", forward: true }, { anchor: img.from, head: img.to });
      if (h.state.doc == doc) return "This picture can't be deleted here.";
      h.focus();
      return null;
    },
  };
}
