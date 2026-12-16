// The text editor's half of a document's page (the build's text.js): the keys, the caret, the styles, the "/" menu and
// the clipboard, for a page whose text people type in. Room sync (page-runtime/room/frame.ts, the build's frame.js) is
// on every page that is edited, and imports this half only where the page takes typing: a page with an editor of its
// own never loads it.
//
// The "/" menu and the "@" list (slash.ts) are a chunk of their own, which room sync loads once the editor is up: they
// are no part of what it needs before it takes typing (shared/assets.ts, beforeTyping; tests/e2e/shell/release.e2e.ts
// holds that size).

export { createTextEditor } from "./editor";
export { mountControls } from "./controls";
export { drawCaret } from "./caret";
export const menus = () => import("./slash");
