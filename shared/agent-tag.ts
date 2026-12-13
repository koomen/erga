// "@agent": a person's tag for their own agent. In a comment it asks the agent to take the thread
// (server/operations/comments.ts). In a page's text it asks with what it stands in (page-runtime/room/agent-tag.ts):
// its line, or, when it opens a note in parentheses or brackets ("(@agent ...)", "[@agent ...]"), that note alone.
// Pure: the server, the comment box and the page's editor read a tag the same way.

/** What stands before a tag's "@" and after its name, as a regex's source: no address, no longer name. */
export const BEFORE = String.raw`(?<![\w@.\/-])`,
  AFTER = String.raw`(?![\w.-]*\w)`;

/** One tag. Not in an address or a longer name ("x@agent.example", "@agents", "@agent-x"). */
const TAG = new RegExp(`${BEFORE}@agent${AFTER}`, "gi");

/** A tag's length, and the most of a request's: a comment's (server/operations/comments.ts). */
export const TAG_LENGTH = "@agent".length,
  REQUEST_MAX = 10_000;

/** The line under a new comment's or a reply's box. */
export const TAG_HINT = "Tag @agent to send this comment to the agent";

/** Where each tag is in `text`: its "@". */
export const tagsIn = (text: string): number[] => [...text.matchAll(TAG)].map((m) => m.index);

/** Whether `text` has a tag: its author asks their own agent. */
export const asksAgent = (text: string): boolean => tagsIn(text).length > 0;

/** The tag that asked with all of `text` (a request's words): the one whose line or note they are; else the first. */
export function askingTag(text: string): number | undefined {
  const tags = tagsIn(text);
  const all = (at: number, q = tagScope(text, at).request) => q?.from == 0 && q.to == text.length;
  return tags.find((at) => all(at)) ?? tags[0];
}

const CLOSE: Record<string, string> = { "(": ")", "[": "]" };

/**
 * What the tag at `at` in a block's text stands in, as [from, to) of the text: the note it opens, between its marks
 * (to the mark that closes it: a note in it has its own); else its line (a block's lines are apart by "\n"). `request`:
 * that without the space around it, or null when it holds nothing but tags and marks (nothing to ask), or more than
 * a comment can.
 */
export function tagScope(text: string, at: number): { from: number; to: number; request: { from: number; to: number } | null } {
  const start = text.lastIndexOf("\n", at - 1) + 1,
    end = text.indexOf("\n", at);
  let from = start,
    to = end < 0 ? text.length : end;
  const open = text.slice(from, at).trimEnd().at(-1) ?? "",
    close = CLOSE[open];
  for (let i = at, depth = 0; close && i < to; i++) {
    if (text[i] == open) depth++;
    else if (text[i] == close && depth-- == 0) [from, to] = [at, i];
  }
  const part = text.slice(from, to),
    lead = part.length - part.trimStart().length;
  const said = part.trim().length <= REQUEST_MAX && /[^\s\p{P}]/u.test(part.replace(TAG, ""));
  return { from, to, request: said ? { from: from + lead, to: from + part.trimEnd().length } : null };
}
