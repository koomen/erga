// The menus at the caret, in the frame's text editor: the "/" menu of blocks and the "@" list of people
// (templates/shared/text/ui/slash.ts). The people come from the shell over the comment bridge (port-socket.ts).

import type { People, Slash, TextEditor, TextRuntime } from "../../contracts/page/editor";

/** The menus for `editor`. An image from the "/" menu is files the person picks, which go in as dropped ones do. */
export function mountMenus(
  T: TextRuntime,
  editor: TextEditor,
  o: {
    zoom: () => number;
    people: () => Promise<People>;
    mentioned: (at: { from: number; to: number }) => void;
    drop: (list: File[], to: { at: number }) => unknown;
  }
): Slash {
  return T.mountSlash(window, {
    zoom: o.zoom,
    people: o.people,
    mentioned: o.mentioned,
    editor,
    choose: (kind) => {
      const at = editor.slashBlock(kind);
      if (kind != "image" || at === false) return;
      void T.pickImages(document).then((list) => {
        if (list.length) o.drop(list, { at });
      });
    },
  });
}
