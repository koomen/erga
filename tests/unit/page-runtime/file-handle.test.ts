// A text file of the document beside the page, for the page's own script (ergaEditor.file: page-runtime/room/file-handle.ts):
// a Typst or LaTeX source is one of the room's texts, and the page edits it key by key.

import { expect, test } from "bun:test";
import * as Y from "yjs";
import { authors, isTextPath, movePath, putText, textAt } from "../../../document/model/content";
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
  const doc = new Y.Doc();
  const me = { user: "ada", name: "Ada" } as Author;
  putText(doc, "main.typ", new Y.Text("= Title\nText"));
  expect(fileHandle(doc, () => me, "none.typ")).toBeNull();
  const file = fileHandle(doc, () => me, "main.typ")!;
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
  expect([file.text, authors(doc).get(String(doc.clientID))]).toEqual(["= Paper\nText", me]);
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
});
