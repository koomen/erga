// The look that the editor's own parts on a page share (the controls, the comments, the "/" menu, the signs of a drop
// and of a file on its way), the events that stay in them, and a note on the page that needs none of them.

import { TOP_ROOM } from "./top-room";

/** The controls' colours and font, light and dark (the comments' cards take them too: comments.ts). */
export const LOOK = `.c { --bg: #ffffff; --fg: #1c1c1f; --soft: #6b6b73; --chrome: #a1a1a9; --chrome-hover: #3f3f46; --rule: #e6e6ea;
  --caret: #3b7cf0; --link: #2563c9; --panel-border: #e6e6ea; --shadow: 0 8px 30px rgba(0, 0, 0, 0.08), 0 1px 2px rgba(0, 0, 0, 0.04);
  --font: "Erga Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; --ease: cubic-bezier(0.65, 0, 0.35, 1); --morph-ms: 240ms;
  font: 13px/1 var(--font); color: var(--fg); color-scheme: light; }
.c.dark { --bg: #18181b; --fg: #cacad2; --soft: #8f8f99; --chrome: #6c6c75; --chrome-hover: #d4d4da; --rule: #2c2c31;
  --caret: #6aa1ff; --link: #7aa9ff; --panel-border: #2f2f35; --shadow: 0 10px 34px rgba(0, 0, 0, 0.45); color-scheme: dark; }`;

/** A card of the editor's on the page, and a note in one. */
export const CARD = `.card { position: fixed; z-index: 2147483646; background: var(--bg); border: 1px solid var(--panel-border); box-shadow: var(--shadow); }`;
export const NOTE = `.note { pointer-events: none; left: 50%; bottom: calc(20px + var(--lift, 0px) + var(--dock-h, 0px)); transform: translateX(-50%); max-width: min(480px, calc(100vw - 32px)); padding: 10px 14px;
  border-radius: 10px; font: 13px/1.45 var(--font); animation: appear 140ms ease both; }`;
export const APPEAR = `@keyframes appear { from { opacity: 0; } }`;

/** Events that stay in the controls: neither the page's own handlers nor the editor's see them. */
export const KEPT = [
  "pointerdown",
  "pointerup",
  "mousedown",
  "mouseup",
  "click",
  "dblclick",
  "auxclick",
  "contextmenu",
  "keydown",
  "keyup",
  "keypress",
  "beforeinput",
  "input",
  "paste",
  "copy",
  "cut",
  "wheel",
];

/**
 * A note that stays on the page until taken off (the lock for source edits: frame.ts), in the controls' look (controls.ts), below the
 * viewer's bars. Returns what takes it off.
 */
export function noteOnPage(win: Window, text: string): () => void {
  const doc = win.document;
  const host = doc.createElement("erga-note");
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>:host { all: initial; }
${LOOK}
${CARD}
${NOTE}
.note.lasting { top: ${TOP_ROOM + 8}px; bottom: auto; animation: none; }</style><div class="c"><div class="card note lasting" role="status"></div></div>`;
  root.querySelector(".note")!.textContent = text;
  doc.documentElement.append(host);
  return () => host.remove();
}
