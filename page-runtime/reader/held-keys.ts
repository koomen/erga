// The page loaded again in the editor, with the focus in its text (the editor kept that with its state:
// page-runtime/room/frame.ts, Carry.focus). The viewer gives this page the keys when this script says that it is up, and
// the editor's script runs later: a key pressed between the two was lost. They are held here, for the editor. A press
// meanwhile is held too, in its place among them: the editor puts its carried caret back as it starts, and the
// keys after the press went there instead.

import type { HeldInput } from "../../contracts/page/editor";
import { heldKey, listKey } from "../../shared/browser/app-keys";
import { GUARD_NOT_TEXT } from "../../shared/page-html";

/** The viewer opened this page in the editor. */
export const opensInEditor = () => /[?&]erga-edit(=|&|$)/.test(location.search);

/** Holds the keys and presses from now on, if the editor starts with the focus; `letGo` ends that (contracts/page/reader.ts). */
export function holdKeys(): { held: HeldInput[]; letGo(): void } {
  const keys: HeldInput[] = [];
  // (Not what the page's own boxes take: its fields, and what the editor leaves alone.)
  const pagesOwn = (e: Event) => e.target instanceof Element && !!e.target.closest(GUARD_NOT_TEXT);
  const holdKey = (e: KeyboardEvent) => {
    if (e.isComposing || ((e.metaKey || e.ctrlKey) && !listKey(e)) || e.key == "Escape" || pagesOwn(e)) return;
    e.preventDefault();
    keys.push(heldKey(e));
  };
  // (A press on a box of the page's own has no place in the text: replayed, it moves no caret. presses.ts.)
  const holdPress = (e: PointerEvent) => void keys.push({ click: { x: e.clientX, y: e.clientY } });
  // (The editor replays it: the browser's caret there would take the keys held before it.)
  const holdDown = (e: MouseEvent) => pagesOwn(e) || e.preventDefault();
  try {
    if (opensInEditor() && JSON.parse(sessionStorage.getItem("erga:carry:" + location.pathname) || "null")?.focus) {
      addEventListener("keydown", holdKey, true);
      addEventListener("pointerdown", holdPress, true);
      addEventListener("mousedown", holdDown, true);
    }
  } catch {
    /* no storage */
  }
  return {
    held: keys,
    letGo() {
      removeEventListener("keydown", holdKey, true);
      removeEventListener("pointerdown", holdPress, true);
      removeEventListener("mousedown", holdDown, true);
    },
  };
}
