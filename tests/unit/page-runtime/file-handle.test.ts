// A text file of the document beside the page, for the page's own script (ergaEditor.file: page-runtime/room/file-handle.ts):
// a Typst or LaTeX source is one of the room's texts, and the page edits it key by key.

import { expect, test } from "bun:test";
import * as Y from "yjs";
import { DocSet, authors, dropFile, isTextPath, movePath, putText, textAt } from "../../../document/model/content";
import { readersUpdate, watchEditorsOnly } from "../../../document/model/editors-only";
import { mimeOf } from "../../../document/api/view";
import { fileHandle, filePathOf } from "../../../page-runtime/room/file-handle";
import type { Author } from "../../../shared/author";

test("a page names a file of its document relative to its own folder, or from the root; never one outside", () => {
  expect(filePathOf("index.html", "main.typ")).toBe("main.typ");
  expect(filePathOf("index.html", "./data/a%20b.csv?x=1#y")).toBe("data/a b.csv");
  expect(filePathOf("notes/a.html", "main.tex")).toBe("notes/main.tex");
  expect(filePathOf("notes/a.html", "../main.tex")).toBe("main.tex");
  expect(filePathOf("notes/a.html", "/main.tex")).toBe("main.tex");
  for (const out of ["../main.tex", "https://example.com/a.typ", "//example.com/a.typ", "", "/"])
    expect(filePathOf("index.html", out)).toBeNull();
});

test("a Typst or LaTeX source is a text file, served as text", () => {
  for (const path of ["main.typ", "paper/main.tex", "MAIN.TYP"]) expect(isTextPath(path)).toBe(true);
  expect(isTextPath("compiler.wasm")).toBe(false);
  expect([mimeOf("main.typ"), mimeOf("main.tex")]).toEqual(["text/plain; charset=utf-8", "text/plain; charset=utf-8"]);
});

test("the handle edits the file's own text as the person, and hears every change but its own", () => {
  const doc = new DocSet();
  const me = { user: "ada", name: "Ada" } as Author;
  // The room, for the carets: what the handle says of this person's, and the others' as the room has them.
  const said: unknown[][] = [];
  let others: { name: string; color: string; anchor: number; head: number | null }[] = [];
  const hears = new Set<() => void>();
  const room = {
    setCursor: (anchor: number | null, head: number | null, file: { path: string; text: Y.Text }) =>
      void said.push([anchor, head, file.path, String(file.text)]),
    peers: () => others,
    awareness: { on: (_: "change", f: () => void) => void hears.add(f), off: (_: "change", f: () => void) => void hears.delete(f) },
  };
  putText(doc, "main.typ", new Y.Text("= Title\nText"));
  expect(fileHandle(doc, () => me, "none.typ", room)).toBeNull();
  const file = fileHandle(doc, () => me, "main.typ", room)!;
  expect(file.text).toBe("= Title\nText");
  const heard: string[] = [];
  const changes: unknown[] = [];
  const stop = file.subscribe((text, how) => (heard.push(text), changes.push(how)));
  // One key: one small edit of the file itself. Its own edits are not told back to it.
  file.replace(2, 7, "Paper");
  expect([file.text, textAt(doc, "main.typ")!.toString(), heard]).toEqual(["= Paper\nText", "= Paper\nText", []]);
  // Past the end, or backwards: within the text.
  file.replace(100, 5, "!");
  expect(file.text).toBe("= Paper\nText!");
  // A delete alone names its person (an insert carries the client's own id).
  file.replace(12, 13, "");
  expect([file.text, authors(doc.tree).get(String(doc.clientID))]).toEqual(["= Paper\nText", me]);
  // Someone else's edit, and the file put there again (an agent's write of the whole file): both are heard.
  doc.transact(() => textAt(doc, "main.typ")!.insert(0, "// by Bo\n"), "remote");
  putText(doc, "main.typ", new Y.Text("= New"));
  expect(heard).toEqual(["// by Bo\n= Paper\nText", "= New"]);
  // (With the change itself, as replacements; none for a file that was put there whole.)
  expect(changes).toEqual([[{ from: 0, to: 0, insert: "// by Bo\n" }], undefined]);
  // Two changes in one step: each replacement is in the text after the one before it.
  doc.transact(() => {
    const t = textAt(doc, "main.typ")!;
    t.insert(1, "ab");
    t.delete(4, 2);
  }, "remote");
  expect([heard.pop(), changes.pop()]).toEqual([
    "=ab w",
    [
      { from: 1, to: 1, insert: "ab" },
      { from: 4, to: 6, insert: "" },
    ],
  ]);
  expect(file.text).toBe("=ab w");
  // Another file's change is not this one's.
  putText(doc, "other.typ", new Y.Text("x"));
  // The file moved: the handle is still its own, and no other file's at the path it left.
  movePath(doc, "main.typ", "paper.typ");
  putText(doc, "main.typ", new Y.Text("another"));
  doc.transact(() => textAt(doc, "paper.typ")!.insert(0, "+"), "remote");
  expect([file.text, heard.pop()]).toEqual(["+=ab w", "+=ab w"]);
  stop();
  textAt(doc, "paper.typ")!.insert(0, "!");
  expect(heard.length).toBe(2);

  // The person's caret in the file goes to the room as a place in the file's own text (within it), under the path
  // that the file has now. caret(null): the caret left the file.
  file.caret(2, 4);
  file.caret(99);
  file.caret(null);
  expect(said).toEqual([
    [2, 4, "paper.typ", "!+=ab w"],
    [7, null, "paper.typ", "!+=ab w"],
    [null, null, "paper.typ", "!+=ab w"],
  ]);
  // Everybody else's carets in it: now, when one of them moves theirs, and when the text changes. A selection is
  // said from its start to its end, whichever way it was made.
  const seen: unknown[] = [];
  others = [{ name: "Bo", color: "#0a7", anchor: 5, head: 2 }];
  const end = file.carets((list) => seen.push(list));
  others = [{ name: "Bo", color: "#0a7", anchor: 3, head: null }];
  for (const hear of hears) hear();
  textAt(doc, "paper.typ")!.insert(0, "?");
  expect(seen).toEqual([
    [{ name: "Bo", color: "#0a7", from: 2, to: 5 }],
    [{ name: "Bo", color: "#0a7", from: 3, to: 3 }],
    [{ name: "Bo", color: "#0a7", from: 3, to: 3 }],
  ]);
  end();
  textAt(doc, "paper.typ")!.insert(0, "?");
  expect([seen.length, hears.size]).toEqual([3, 0]);
});

test("a file made by a handle takes no id that a file had: notes moved away keep their text, and a file made again reaches a reader", () => {
  const doc = new DocSet();
  const me = { user: "ada", name: "Ada" } as Author;
  const NO_ROOM = { setCursor() {}, peers: () => [], awareness: { on() {}, off() {} } };
  const make = (path: string, text: string) => fileHandle(doc, () => me, path, NO_ROOM, true)!.replace(0, 0, text);
  // A slide's notes, moved with the slide to another deck; then new notes for the first deck's slide of that id.
  make("editors-only/notes/index/slide-1.txt", "Old talk");
  movePath(doc, "editors-only/notes/index/slide-1.txt", "editors-only/notes/talk/slide-1.txt");
  make("editors-only/notes/index/slide-1.txt", "New talk");
  expect([
    textAt(doc, "editors-only/notes/talk/slide-1.txt")?.toString(),
    textAt(doc, "editors-only/notes/index/slide-1.txt")?.toString(),
  ]).toEqual(["Old talk", "New talk"]);
  // A public file made so, moved into the folder, deleted and made again: a reader who had each update has it.
  const reader = new DocSet();
  watchEditorsOnly(doc.tree);
  doc.tree.on("update", (u: Uint8Array) => Y.applyUpdate(reader.tree, readersUpdate(doc.tree, u)));
  Y.applyUpdate(reader.tree, readersUpdate(doc.tree, Y.encodeStateAsUpdate(doc.tree)));
  make("a.txt", "First");
  movePath(doc, "a.txt", "editors-only/a.txt");
  dropFile(doc, "editors-only/a.txt");
  make("a.txt", "Again");
  expect(textAt(reader, "a.txt")?.toString()).toBe("Again");
});
