// A suggestion: a comment's thread with a replacement for its words (`replace`: document/api/comments.ts). It is
// words in the thread's card, and changes nothing. Someone who edits accepts it in their own tab: the replacement goes
// over the thread's words as an edit of theirs, if those are still what was quoted, and the thread is resolved.
// Only on a page that draws a text file (comments-file.ts: a paper's main.typ), where the words are the file's source
// and so is the replacement. On an HTML page the replacement would go into the page's markup: no Accept there.

import type * as Y from "yjs";
import { resolveAnchor, type Anchor } from "../../contracts/page/anchors";
import { esc } from "../../shared/html";

/** The card's line for a suggestion: what would take the words' place, and Accept where this person can take it. */
export const suggestHTML = (replace: string | undefined, accepts: boolean) =>
  replace == null
    ? ""
    : `<p class="sug"><ins>${replace ? esc(replace) : "(take these words out)"}</ins>${accepts ? '<button type="button" data-act="accept">Accept</button>' : ""}</p>`;

/** Where a suggestion's replacement goes in `text`: the thread's words, if they are still what was quoted; else null. */
export function acceptAt(text: Y.Text | null, anchor: Anchor | null, quote: string): { from: number; to: number } | null {
  const at = text && anchor ? resolveAnchor(text, anchor) : null;
  return at && at.kind == "found" && text!.toString().slice(at.from, at.to) == quote ? { from: at.from, to: at.to } : null;
}
