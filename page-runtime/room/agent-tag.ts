// "@agent" typed in a page's text, in the editor: it starts a comment that tags the person's agent. comments.ts opens
// the new comment's card, and the window around the page its box, which starts with the tag. The comment is on the
// tag's paragraph. Sent, the tag goes out of the text, with the space before it; not sent, the text stays as typed, a
// plain "@agent". A tag alone in its paragraph stays in either case: it is all the text its comment can be on.
// Only a tag that the person just typed, whole: none in pasted text, in code, or in an address ("a@agent.example").

import * as M from "../../shared/manuscript";
import type { TypedSpan } from "../../contracts/page/source";
import { TAG_LENGTH, tagsIn } from "../../shared/agent-tag";

/**
 * A tag in a page's source: its "@", its end, where it goes out from when its comment goes (with the space before it),
 * and its paragraph's text there (null: the paragraph has no other).
 */
export interface Tag {
  at: number;
  end: number;
  out: number;
  on: { from: number; to: number } | null;
}

/** Text an agent's tag never counts in. */
const CODE = new Set(["pre", "code", "kbd", "samp"]);

/** Whether `pos` of `node` is in code. */
function inCode(node: M.ElementNode, pos: number): boolean {
  for (const c of node.children) if (c.kind == "element" && c.from <= pos && pos < c.to) return CODE.has(c.tag) || inCode(c, pos);
  return false;
}

/** The tags in a block of the page's source: none in code, in text that can't be edited, or across two of its runs. */
export function tagsOf(u: M.Unit, src: string): Tag[] {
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
  return tagsIn(text).flatMap((k) => {
    const i = run(k),
      r = u.runs[i];
    if (!r.editable || run(k + TAG_LENGTH - 1) != i || inCode(u.node, r.from)) return [];
    const alone = !(text.slice(0, k) + text.slice(k + TAG_LENGTH)).trim();
    // (The paragraph's text without the space around it. The tag is in it, until its comment goes.)
    const on = alone ? null : { from: pos(text.length - text.trimStart().length), to: end(text.trimEnd().length) };
    const spaced = k > starts[i] && /[ \u00a0]/.test(text[k - 1]);
    return [{ at: pos(k), end: end(k + TAG_LENGTH), out: pos(spaced ? k - 1 : k), on }];
  });
}

/** The tag that the person just typed the last letter of: whole in the text they are typing, the caret (`head`) at its end. */
export function typedTag(units: M.Unit[], src: string, typed: TypedSpan, head: number): Tag | null {
  const u = typed && M.unitAt(units, head);
  if (!u) return null;
  return tagsOf(u, src).find((t) => t.end == head && t.at >= typed.from && t.end <= typed.to) ?? null;
}
