// "@agent" typed in a page's text, in the editor: it starts a comment that tags the person's agent. comments.ts opens
// the new comment's card, and the window around the page its box, which starts with the tag. The comment is on the
// tag's paragraph: on its text; or, with no other text there, on the paragraph itself, in the source, which the tag
// leaves an empty line (comments.ts marks it; its thread says where it is in words: lineName). Sent, the tag goes out
// of the text, with the space before it; not sent, the text stays as typed, a plain "@agent".
// Only a tag that the person just typed, whole: none in pasted text, in code, or in an address ("a@agent.example").

import * as M from "../../shared/manuscript";
import { emptyIn, holdsEmpty, type TypedSpan } from "../../contracts/page/source";
import { emptyLine, TAG_LENGTH, tagsIn } from "../../shared/agent-tag";

/**
 * A tag in a page's source: its "@", its end, where it goes out from when its comment goes (with the space before it),
 * and what its comment is on there: its paragraph's text; or (`alone`: the paragraph has no other text) the paragraph
 * itself, tags and all.
 */
export interface Tag {
  at: number;
  end: number;
  out: number;
  on: { from: number; to: number };
  alone: boolean;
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
    const on = alone ? { from: u.from, to: u.to } : { from: pos(text.length - text.trimStart().length), to: end(text.trimEnd().length) };
    const spaced = k > starts[i] && /[ \u00a0]/.test(text[k - 1]);
    return [{ at: pos(k), end: end(k + TAG_LENGTH), out: pos(spaced ? k - 1 : k), on, alone }];
  });
}

/** The longest end of a line's text that names the empty line after it. */
const NAMED = 60;

/**
 * What the thread of a comment on an empty line says it is on, for a person and an agent to read: the line `u`, by
 * the end of the text before it.
 */
export function lineName(units: M.Unit[], u: M.Unit): string {
  for (let i = u.id - 1; i >= 0; i--) {
    const text = units[i].runs
      .map((r) => r.text)
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    // (Its last words, whole: a long line's start is cut at a space.)
    if (text) return emptyLine(text.length > NAMED ? `…${text.slice(-NAMED).replace(/^\S*\s/, "")}` : text);
  }
  return emptyLine("");
}

/**
 * The tag that the person just typed the last letter of: whole in the text they are typing, the caret (`head`) at its
 * end. `quote`: what its comment's thread says it is on: its paragraph's text as it will be without the tag, or its
 * empty line's name.
 */
export function typedTag(units: M.Unit[], src: string, typed: TypedSpan, head: number): (Tag & { quote: string }) | null {
  const u = typed && M.unitAt(units, head);
  const t = u && tagsOf(u, src).find((t) => t.end == head && t.at >= typed.from && t.end <= typed.to);
  if (!u || !t) return null;
  return { ...t, quote: t.alone ? lineName(units, u) : (src.slice(t.on.from, t.out) + src.slice(t.end, t.on.to)).trim() };
}

/** A space, as the source has one. */
const SPACE = String.raw`(?: |\u00a0|&nbsp;)`;

/**
 * The change that takes the typed tag of a comment just sent out of the text: [from, to) of the source, the tag with
 * the space before it. At the start of its paragraph's text, the space after it goes too; a paragraph that it leaves
 * empty keeps a line's height (its <br>). Null: the text there is no longer the tag.
 */
export function tagOut(units: M.Unit[], src: string, from: number, to: number): { from: number; to: number; insert: string } | null {
  const u = M.unitAt(units, from);
  if (!u || !new RegExp(`^${SPACE}?@agent$`, "i").test(src.slice(from, to))) return null;
  if (holdsEmpty(src, u, from, to)) return { from, to, insert: "<br>" };
  const after = emptyIn(src, u, u.contentFrom, from) ? new RegExp(`^${SPACE}`).exec(src.slice(to, u.contentTo)) : null;
  return { from, to: to + (after?.[0].length ?? 0), insert: "" };
}
