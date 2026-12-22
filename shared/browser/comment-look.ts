/**
 * The comment box's look. Two draw it, one over the other, and a person sees one box: the page draws it in its card,
 * with nothing of the person's in it (page-runtime/room/comments.ts), and so it is there in the card's every frame;
 * the window around the page draws over it what the person types and presses (client/common/comment-box.ts). An
 * edit's box (.edit) is around its comment's text, where the text was (.msg: comments.ts), with Cancel and Save; the
 * others have a send button. The card's header holds Close.
 */
export const BOX = `.reply { display: flex; align-items: flex-end; gap: 6px; box-sizing: border-box; background: var(--bg); border: 1px solid var(--rule);
  border-radius: 9px; padding: 5px 5px 5px 10px; }
.reply.focus { border-color: var(--caret); }
.draft { position: relative; flex: 1; min-width: 0; }
.text, textarea, .marks { display: block; width: 100%; box-sizing: border-box; margin: 0; padding: 3px 0; border: 0; font: 13px/18px var(--font);
  color: var(--fg); min-height: 24px; max-height: 160px; white-space: pre-wrap; overflow-wrap: break-word; }
.go, .act { border: 0; padding: 0; cursor: pointer; display: grid; place-items: center; flex: none; height: 24px; border-radius: 6px; }
.go { width: 24px; background: var(--rule); color: var(--soft); }
.go svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.acts { display: none; justify-content: flex-end; gap: 4px; margin-top: 4px; }
.act { padding: 0 9px; font: 600 12px/1 var(--font); background: var(--bg); color: var(--soft); }
.act.save { background: var(--caret); color: #fff; }
.reply.edit { display: block; padding: 1px 5px 5px 7px; }
.reply.edit .go { display: none; }
.reply.edit .acts { display: flex; }
.reply.edit :is(.text, textarea, .marks) { font-size: 13.5px; }
@media (pointer: coarse) { :is(.reply, .reply.edit) :is(.text, textarea, .marks) { font-size: 16px; line-height: 22px; padding: 1px 0; } }`;
