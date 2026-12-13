// "@agent": a person's tag for their own agent. In a comment it asks the agent to take the thread
// (server/operations/comments.ts). Typed in a page's text it opens a comment that starts with it
// (page-runtime/room/agent-tag.ts). Pure: the server, the comment box and the page's editor read a tag the same way.

/** What stands before a tag's "@" and after its name, as a regex's source: no address, no longer name. */
export const BEFORE = String.raw`(?<![\w@.\/-])`,
  AFTER = String.raw`(?![\w.-]*\w)`;

/** One tag. Not in an address or a longer name ("x@agent.example", "@agents", "@agent-x"). */
const TAG = new RegExp(`${BEFORE}@agent${AFTER}`, "gi");

/** A tag's length. */
export const TAG_LENGTH = "@agent".length;

/**
 * What the thread of a comment on an empty line says it is on, in place of text of the page: the line, by the end of
 * the text before it (`after`; none: the page's first line). An agent hears it as a place (server/operations/comments.ts).
 */
export const emptyLine = (after: string): string => (after ? `empty line after "${after}"` : "empty line at the start of the page");

/** Whether a thread's quote names an empty line (emptyLine): no text of the page. */
export const namesEmptyLine = (quote: string): boolean => /^empty line (after ".*"|at the start of the page)$/s.test(quote);

/** The line under a new comment's or a reply's box. */
export const TAG_HINT = "Tag @agent to send this comment to the agent";

/** Where each tag is in `text`: its "@". */
export const tagsIn = (text: string): number[] => [...text.matchAll(TAG)].map((m) => m.index);

/** Whether `text` has a tag: its author asks their own agent. */
export const asksAgent = (text: string): boolean => tagsIn(text).length > 0;
