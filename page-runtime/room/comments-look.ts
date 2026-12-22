// The look of the comments on the page (comments.ts draws them): the cards' styles, in the controls' look, their
// measures, and their icons.

import { BOX } from "../../shared/browser/comment-look";
import { LOOK } from "../../shared/browser/look";

/** The rail's cards: their width, their gap to the text's column, and the room they need after it (8 px). */
export const RAIL = { width: 272, gap: 24, after: 8 };
/** A thread's card under its text, where the rail has no room: its width. */
export const UNDER = 320;
export const STYLE = `
:host { all: initial; }
${LOOK}
[hidden] { display: none !important; }
.card { position: fixed; z-index: 2147483645; background: var(--bg); border: 1px solid var(--panel-border); box-shadow: var(--shadow);
  color: var(--fg); font: 13px/1.35 var(--font); box-sizing: border-box; }
.th { width: ${RAIL.width}px; border-radius: 12px; padding: 12px; cursor: default; display: flex; flex-direction: column; }
/* A long thread scrolls in its card (draw() sets the card's largest height); its box stays at the card's bottom, and a
   fade over the last line says that more is below. Its scrollbar is in the card's right padding: one that draws over
   the text (a Mac's) was over ✓ and ✎ (Pete, 2026-12-17). */
.msgs { flex: 0 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin;
  margin-right: -12px; padding-right: 12px; }
.more { position: relative; height: 0; flex: none; }
.more::before { content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 28px; pointer-events: none;
  background: linear-gradient(to bottom, color-mix(in srgb, var(--bg) 0%, transparent), var(--bg)); }
.more[hidden] { display: none; }
/* A card at rest stands on the page, not on the screen: it scrolls with its text in the same frame (draw() adds the
   page's scroll to its place). The card in use stays on the screen, with the window's box over it. */
.th.dim { position: absolute; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05); cursor: pointer; }
.about { margin: 0 6px 8px; color: var(--soft); font: 12px/16px var(--font); overflow-wrap: anywhere; }
.who { display: flex; align-items: center; gap: 8px; margin: 0; }
.a { width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; color: #fff; font: 600 11px/1 var(--font); flex: none; }
/* An agent's picture: Erga's mark, or a shared agent's letter, on black. */
.a.ag { background: #1c1c1f; }
.a.ag svg { width: 13px; height: 13px; stroke: none; }
/* (A long name wraps: ✓ and ✎ stay in the row.) */
.nm { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
.via { color: var(--soft); font-size: 12px; font-weight: 400; }
.t { color: var(--soft); font-size: 12px; white-space: nowrap; }
.sp { flex: 1; }
/* (As wide as an edit's box has room for its text, and its lines as high: the text stays where it is as the box opens.) */
.msg { margin: 4px 6px 10px 30px; font-size: 13.5px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; }
.msg :where(p, ul, ol, pre, blockquote, h1, h2, h3, h4, h5, h6) { margin: 0; font-size: inherit; }
.msg > * + *, .msg blockquote > * + * { margin-top: 6px; }
.msg a { color: var(--link); text-underline-offset: 2px; }
.msg :is(ul, ol) { padding-left: 18px; }
.msg li.task { list-style: none; }
.msg li.task::before { content: "☐ "; margin-left: -16px; }
.msg li.done::before { content: "☑ "; }
.msg blockquote { padding-left: 8px; border-left: 2px solid var(--rule); }
.msg :is(code, pre) { font: 12px/17px ui-monospace, monospace; background: color-mix(in srgb, var(--rule) 70%, transparent);
  border-radius: 4px; padding: 1px 3px; }
.msg pre { padding: 6px; white-space: pre; }
.msg pre code { background: none; padding: 0; }
.msg :is(pre, .table) { overflow-x: auto; scrollbar-width: thin; }
.msg table { border-collapse: collapse; width: max-content; }
.msg :is(th, td) { padding: 2px 4px; border: 1px solid var(--rule); max-width: 180px; text-align: left; }
.msg .r { text-align: right; }
.msg .c { text-align: center; }
.mention { background: color-mix(in srgb, var(--caret) 14%, transparent); color: var(--link); border-radius: 5px; padding: 1px 4px; }
.dim .msg:last-child { margin-bottom: 0; }
/* A comment's pictures, small; one opens whole over the page (#whole). */
.pics { margin: 4px 6px 10px 30px; display: flex; flex-wrap: wrap; gap: 6px; }
.dim .pics:last-child { margin-bottom: 0; }
.pic { width: 72px; height: 72px; padding: 0; border: 1px solid var(--rule); border-radius: 6px; overflow: hidden; background: var(--rule); cursor: zoom-in; }
.pic img { width: 100%; height: 100%; object-fit: cover; display: block; }
#whole { position: fixed; inset: 0; z-index: 2147483647; display: grid; place-items: center; background: rgba(0, 0, 0, 0.8); cursor: zoom-out; }
#whole img { max-width: 92%; max-height: 92%; object-fit: contain; box-shadow: var(--shadow); }
.err { margin: 0 0 6px; color: #c2410c; font-size: 12.5px; }
/* A suggestion: what would take the thread's words' place, and Accept (for someone who edits). */
.sug { margin: 0 6px 8px; display: flex; align-items: flex-start; gap: 8px; font-size: 13px; line-height: 18px; }
.sug ins { flex: 1; text-decoration: none; white-space: pre-wrap; overflow-wrap: anywhere; padding: 2px 6px; border-radius: 6px; background: color-mix(in srgb, #16a34a 14%, transparent); }
.sug button { height: 24px; padding: 0 9px; border-radius: 6px; font: 600 12px/1 var(--font); background: var(--caret); color: #fff; }
/* Words that are not sent, and a press that would lose them: the question, over their box. */
.ask { margin: 0 0 6px; display: flex; align-items: center; gap: 6px; font-size: 12.5px; }
.ask span { flex: 1; }
.ask button { height: 24px; padding: 0 9px; border-radius: 6px; font: 600 12px/1 var(--font); color: var(--soft); }
.ask [data-act=discard] { background: #c2410c; color: #fff; }
.ask.edit { margin: 4px 0 6px 30px; }
/* Room for the page to scroll to the lowest card's end: no more than a place on the page, as far down as that. */
#room { position: absolute; left: 0; width: 1px; height: 1px; visibility: hidden; pointer-events: none; }
.c.dark .err { color: #f59a6a; }
/* The box's place, and the box as it looks: the window around the page draws what the person types over it
   (comment-box.ts), and says how high it is. Its words are no text of the card's. */
${BOX}
.slot { margin: 2px 0 0; min-height: 36px; flex: none; display: grid; }
.msgs:not(:has(.msg)) + .more + .slot { margin-top: 10px; }
.text { display: flex; flex-direction: column; justify-content: flex-end; overflow: hidden; }
.text::before { content: attr(data-ph); color: var(--chrome); flex: none; }
.reply.was .text::before { content: attr(data-text); color: inherit; }
:is(.act, .hint)::before { content: attr(data-l); }
/* (The window's box is over it: its buttons are the ones that show.) */
.reply.edit:not(.was) .acts { visibility: hidden; }
/* A comment open for editing: its box around its text, which stays where it was; the card as high as with its box for a reply. */
.slot.edit { margin: -1px 0 11px 22px; min-height: 0; }
/* Under a new comment's or a reply's box: how its words reach the agent. (An edit's card keeps its room.) */
.hint { flex: none; margin: 4px 2px 0 11px; color: var(--soft); font: 12px/16px var(--font); }
.hint.gap { visibility: hidden; }
/* A thread on a line with no text: a mark at the line's start, in its highlight's colours (render.ts). */
.pin { position: fixed; z-index: 2147483644; box-sizing: border-box; border-radius: 2px; background: rgba(250, 204, 21, 0.3);
  border-bottom: 2px solid #e0b100; }
.pin.on { background: rgba(250, 204, 21, 0.55); }
.pin.unread { background: rgba(250, 204, 21, 0.74); }
@media (prefers-reduced-motion: no-preference) {
  .pin.unread { animation: pulse 2.4s ease-in-out infinite; }
  @keyframes pulse { 0%, 100% {background: rgba(250,204,21,.34)} 50% {background: rgba(250,204,21,.65)} }
}
.err.edit { margin: 4px 0 6px 30px; }
/* The person's agent, asked by them: "Agent is typing…" until its reply comes, or why there is none. */
.msg.why, .msg.typing { color: var(--soft); }
button { border: 0; background: transparent; padding: 0; font: inherit; color: inherit; cursor: pointer; display: grid; place-items: center; flex: none; }
button:focus-visible { outline: 2px solid var(--caret); outline-offset: 1px; }
svg { fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; }
.rs { width: 26px; height: 26px; border-radius: 7px; color: var(--chrome); }
.who:has([data-act=close]) { gap: 6px; }
.who:has([data-act=close]) > .rs + .rs { margin-left: -4px; }
.rs:hover { color: var(--chrome-hover); background: color-mix(in srgb, var(--chrome) 14%, transparent); }
.rs svg { width: 17px; height: 17px; stroke-width: 1.8; }
/* (A row's last button stands 4 px further in: a Mac's scrollbar, once its thumb has been used, takes the 14 px at
   the thread's right edge for its own presses.) */
.who > .rs:last-child { margin-right: 4px; }
.pill { left: 50%; bottom: 20px; transform: translateX(-50%); display: flex; align-items: center; gap: 10px; border-radius: 10px;
  padding: 7px 8px 7px 12px; white-space: nowrap; }
/* The button at the selection, on a commenter's page. */
.cbtn { display: flex; align-items: center; gap: 6px; border-radius: 9px; padding: 6px 11px 6px 9px; font-weight: 600; white-space: nowrap;
  border: 1px solid var(--panel-border); background: var(--bg); }
.cbtn svg { width: 16px; height: 16px; stroke-width: 1.8; }
.pill .u { color: var(--caret); font-weight: 600; padding: 2px 4px; border-radius: 6px; }
.under { width: ${UNDER}px; }
/* (Its bottom leaves room for the shell's agent circle, which floats over the page's bottom left. While its box has
   the keys, the shell shows no circle, client/styles/agent.css: the box and its note are the sheet's end.) */
.sheet { bottom: 0; border-radius: 16px 16px 0 0; padding: 8px 14px 72px; overflow-y: auto; overscroll-behavior: contain; }
.sheet:has(.reply.focus) { padding-bottom: 8px; }
.grab { width: 36px; height: 4px; border-radius: 2px; background: var(--rule); margin: 0 auto 10px; }
.th:not(.sheet) .grab { display: none; }
::highlight(erga-find) { background-color: rgba(250, 204, 21, 0.38); color: inherit; }
::highlight(erga-find-current) { background-color: #ff9632; color: #111113; }
`;

export const ICON = {
  check: '<path d="m5.5 12.5 4 4 9-9.5"/>',
  up: '<path d="M12 19V6M6.5 11.5 12 6l5.5 5.5"/>',
  x: '<path d="M7.5 7.5l9 9M16.5 7.5l-9 9"/>',
  comment: '<path d="M5 6.5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-5.5L7.5 19v-3.5H7a2 2 0 0 1-2-2z"/>',
  pen: '<path d="M4.75 19.25l1-4L15.6 5.4a1.4 1.4 0 0 1 2 0l1 1a1.4 1.4 0 0 1 0 2L8.75 18.25zM13.75 7.25l3 3"/>',
};
export const svg = (d: string) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
/** What the box's row ends with, as the card draws it (the window's buttons are over these): an edit's Cancel and Save, else the send button. */
export const PRESSES = {
  edit: '<div class="acts"><span class="act" data-l="Cancel"></span><span class="act save" data-l="Save"></span></div>',
  send: `<span class="go">${svg(ICON.up)}</span>`,
};
