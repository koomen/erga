// "@agent" typed in a page's text, in the editor: it starts a comment that tags the person's agent. comments.ts opens
// the new comment's card, and the window around the page its box, which starts with the tag. The comment is on the
// tag itself, which stays in the text, sent or not. (A mention picked from the "@" list starts one the same way:
// templates/shared/text/ui/slash.ts.)
// Only a tag that the person just typed, whole: none in pasted text, in code, or in an address ("a@agent.example").

import * as M from "../../shared/manuscript";
import type { TypedSpan } from "../../contracts/page/source";
import { CODE, inCode, tagMatches } from "../../shared/agent-tag";

/** A tag in a page's source: its "@", and its end. */
export interface Tag {
  at: number;
  end: number;
}

/** The tags in a block of the page's source: none in code, in text that can't be edited, or across two of its runs. */
export function tagsOf(u: M.Unit, src: string, handle?: string): Tag[] {
  for (let n: M.ElementNode | null = u.node; n; n = n.parent) if (CODE.has(n.tag)) return [];
  // The block's text as the page shows it (a <br> between two of its runs is a new line), and where each run starts in it.
  let text = "";
  const starts: number[] = [];
  u.runs.forEach((r, i) => {
    if (i && /<br\b/i.test(src.slice(u.runs[i - 1].to, r.from))) text += "\n";
    starts.push(text.length);
    text += r.text;
  });
  /** The run that has character `k` of the text. */
  const run = (k: number) => {
    let i = starts.length - 1;
    while (i > 0 && starts[i] > k) i--;
    return i;
  };
  /** The source position of character `k`; an end's: after the character before it, in that one's run. */
  const pos = (k: number, i = run(k)) => M.runPos(u.runs[i], k - starts[i]);
  const end = (k: number) => pos(k, run(k - 1));
  return [...tagMatches(text, handle)].flatMap((m) => {
    const k = m.index,
      length = m[0].length;
    const i = run(k),
      r = u.runs[i];
    if (!r.editable || run(k + length - 1) != i || inCode(u.node, r.from)) return [];
    return [{ at: pos(k), end: end(k + length) }];
  });
}

/** The tag that the person just typed the last letter of: whole in the text they are typing, the caret (`head`) at its end. */
export function typedTag(units: M.Unit[], src: string, typed: TypedSpan, head: number, handle?: string): Tag | null {
  const u = typed && M.unitAt(units, head);
  return (u && tagsOf(u, src, handle).find((t) => t.end == head && t.at >= typed.from && t.end <= typed.to)) || null;
}
