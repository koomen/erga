// "@agent": a person's tag for their own agent. In a comment it asks the agent to take the thread
// (server/operations/comments.ts). Typed in a page's text it opens a comment that starts with it
// (page-runtime/room/agent-tag.ts). Pure: the server, the comment box and the page's editor read a tag the same way.

import type * as M from "./manuscript";

import { BEFORE, AFTER, HANDLE, commentHandles } from "./comment-tags";
/** The handle is validated before it enters a regular expression. */
export const agentNames = (handle?: string) => (handle && HANDLE.test(handle) ? `(?:agent|${handle.slice(1)})` : "agent");

/** One tag, outside an address or a longer name. */
const TAG = new RegExp(`${BEFORE}@agent${AFTER}`, "gi");
export const tagMatches = (text: string, handle?: string) =>
  text.matchAll(handle ? new RegExp(`${BEFORE}@${agentNames(handle)}${AFTER}`, "gi") : TAG);

/** In a Markdown comment, examples in code stay examples. */
export function tagged(text: string, handle?: string) {
  const found = commentHandles(text);
  return handle && found.has(handle) ? "service" : found.has("@agent") ? "selected" : null;
}

/**
 * What the thread of a comment on an empty line says it is on, in place of text of the page: the line, by the end of
 * the text before it (`after`; none: the page's first line). An agent hears it as a place (server/operations/comments.ts).
 */
export const emptyLine = (after: string): string => (after ? `empty line after "${after}"` : "empty line at the start of the page");

/** Whether a thread's quote names an empty line (emptyLine): no text of the page. */
export const namesEmptyLine = (quote: string): boolean => /^empty line (after ".*"|at the start of the page)$/s.test(quote);

/** The line under a new comment's or a reply's box. */
export const tagHint = (handle?: string) => `Tag ${handle || "@agent"} to send this comment to the agent`;

/** Where each tag is in `text`: its "@". */
export const tagsIn = (text: string): number[] => [...tagMatches(text)].map((m) => m.index);

/** Whether `text` has a tag: its author asks their own agent. */
export const asksAgent = (text: string): boolean => tagsIn(text).length > 0;

/** Text a tag never counts in, and the "@" list never opens in (templates/shared/text/api/markdown.ts, mentionText). */
export const CODE = new Set(["pre", "code", "kbd", "samp"]);

/** Whether `pos` of `node` is in code. */
export function inCode(node: M.ElementNode, pos: number): boolean {
  for (const c of node.children) if (c.kind == "element" && c.from <= pos && pos < c.to) return CODE.has(c.tag) || inCode(c, pos);
  return false;
}
