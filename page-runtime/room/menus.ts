// The menus at the caret, in the frame's text editor: the "/" menu of blocks and the "@" list of people
// (templates/shared/text/ui/slash.ts). The people come from the shell over the comment bridge (comment-bridge.ts).

import type { People, Slash, TextEditor, TextRuntime } from "../../contracts/page/editor";

/**
 * The menus for `editor`, once their script is in (TextRuntime.menus: it comes after the editor's, so a "/" typed
 * before opens no menu), and only while the page is still `live`: `set` gets them, and null again at `unwatch`. An
 * image from the "/" menu is files the person picks, which go in as dropped ones do.
 */
export async function mountMenus(
  T: TextRuntime,
  editor: TextEditor,
  o: {
    zoom: () => number;
    handle?: string;
    people: () => Promise<People>;
    mentioned: (at: { from: number; to: number }) => void;
    drop: (list: File[], to: { at: number }) => unknown;
    live: () => boolean;
    unwatch: (() => void)[];
    set: (menu: Slash | null) => void;
  }
): Promise<void> {
  const M = await T.menus();
  if (!o.live()) return;
  const menu = M.mountSlash(window, {
    zoom: o.zoom,
    people: o.people,
    handle: o.handle,
    mentioned: o.mentioned,
    editor,
    choose: (kind) => {
      const at = editor.slashBlock(kind);
      if (kind != "image" || at === false) return;
      void M.pickImages(document).then((list) => {
        if (list.length) o.drop(list, { at });
      });
    },
  });
  o.set(menu);
  o.unwatch.push(() => (menu.remove(), o.set(null)));
}
