/** What stands before a tag's "@" and after its name, as a regex's source: no address, no longer name. */
export const BEFORE = String.raw`(?<![\w@.\/-])`,
  AFTER = String.raw`(?![\w.-]*\w)`;

export const HANDLE = /^@[a-z][a-z0-9-]{0,38}$/i;

/** The handles in a Markdown comment, ignoring addresses, code spans and fenced blocks. */
export function commentHandles(text: string) {
  const words = text.replace(/^(?: {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|(?![\s\S]))|(`+)[^`\n]+\2/gm, " ");
  return new Set([...words.matchAll(new RegExp(`${BEFORE}@[a-z][a-z0-9-]{0,38}${AFTER}`, "gi"))].map((m) => m[0].toLowerCase()));
}
