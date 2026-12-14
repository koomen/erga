// A page with an editor of its own may open other files of its folder in it (a paper's chapter): it says which
// endings (`ergaEditor.register({ opens: [".typ"] })`, page-runtime/inline/page-editing-api.ts), and a click on
// such a file in the editor's file tree goes to the page (the window's event erga-open) in place of a new tab.
// The page is anyone's text: what it says is read here, and it claims no file outside its own folder.

/** A file's ending, as a page may say it: ".typ". */
const END = /^\.[a-z0-9]{1,8}$/;

/** The endings that a page said, as far as they are endings: eight at most. */
export const endsOf = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((e): e is string => typeof e == "string" && END.test(e)).slice(0, 8) : [];

/**
 * Whether the page at `page` (its path in the document) opens the document's file `file` in its own editor: a file
 * in the page's folder or under it, with one of the endings that the page said (`ends`, as endsOf read them).
 */
export function claims(page: string, ends: readonly string[], file: string): boolean {
  const dir = page.slice(0, page.lastIndexOf("/") + 1),
    parts = file.split("/"),
    name = parts.at(-1)!.toLowerCase();
  return (
    file.startsWith(dir) &&
    file != page &&
    !parts.some((p) => !p || p == "." || p == "..") &&
    ends.some((e) => name.endsWith(e) && name.length > e.length)
  );
}
