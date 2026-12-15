// The comments of a page that draws a text file of the document itself (a Typst paper: main.typ). Such a page says so
// as its script first runs, `ergaEditor.register({ comments: { file, selection, ranges } })`
// (page-runtime/inline/page-editing-api.ts). Its threads are then on that file, and their anchors in the file's text:
// the page says where its selection is in that text (`selection()`: { from, to }), and which DOM ranges show a part
// of it (`ranges(from, to)`). Erga draws the cards and the highlights as on any page (comments.ts; the CSS highlights
// erga-comment and erga-comment-on: a page that draws in a shadow root styles them there), and the page draws any
// other mark itself. It says that its text moved with the window's event `ergaplaced`. A page where the person edits
// that file also gives `replace(from, to, insert)`, for a suggestion's Accept: it puts `insert` there as the person's
// own edit and answers true; with nothing to put (0, 0, ""), it only answers whether the person edits.
// Trap: what the page says is its authors' code. It is read as a file's name, two numbers, ranges and true, and no
// more.

import type * as Y from "yjs";
import { textAt } from "../../document/model/content";
import type { CommentsOptions, CommentsPage } from "./comments";
import { filePathOf } from "./file-handle";

/**
 * The comments' page and options (mountComments) for what the page at `path` `said`; null: it said nothing of the
 * kind, and its comments are on the page itself. `doc`: the room's. `call`, `box`: the frame's, which get the file.
 */
export function fileComments(
  said: unknown,
  path: string,
  doc: () => Y.Doc | null | undefined,
  call: CommentsOptions["call"],
  box: CommentsOptions["box"]
): { page: CommentsPage; options: Pick<CommentsOptions, "text" | "call" | "box" | "button" | "replace"> } | null {
  const s = said as { file?: unknown; selection?: unknown; ranges?: unknown; replace?: unknown } | null;
  const file = s && typeof s.file == "string" ? filePathOf(path, s.file) : null;
  const { selection, ranges, replace } = s ?? {};
  if (!file || typeof selection != "function" || typeof ranges != "function") return null;
  return {
    page: {
      selectionNow() {
        const at = selection() as { from?: unknown; to?: unknown } | null;
        return at && Number.isInteger(at.from) && Number.isInteger(at.to)
          ? { from: at.from as number, to: at.to as number }
          : { from: 0, to: 0 };
      },
      textRanges(from, to) {
        const shown: unknown = ranges(from, to);
        return Array.isArray(shown) ? shown.filter((r): r is Range => r instanceof Range) : [];
      },
      lineAt: () => null,
      focus() {},
    },
    options: {
      text: () => {
        const d = doc();
        return (d && textAt(d, file)) ?? null;
      },
      call: (op, args) => call(op, op == "comments" ? { ...args, page: file } : args),
      box: (word) => box(word && typeof word == "object" ? { ...word, page: file } : word),
      button: true,
      // (The page puts the words in its file itself, as the person's own edit there: its Undo takes them back.)
      replace: (from, to, insert) => typeof replace == "function" && replace(from, to, insert) === true,
    },
  };
}
