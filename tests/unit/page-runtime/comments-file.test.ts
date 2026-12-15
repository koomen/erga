// A page that draws a text file of its document (a Typst paper: main.typ) has its comments on that file:
// page-runtime/room/comments-file.ts. What the page says is read as a file's name, two numbers and ranges.

import { expect, test } from "bun:test";
import * as Y from "yjs";
import { putText } from "../../../document/model/content";
import { fileComments } from "../../../page-runtime/room/comments-file";

class FakeRange {}
(globalThis as { Range?: unknown }).Range ??= FakeRange;

test("a page's threads are on the file it names: Erga lists them, and the box adds them, there", () => {
  const doc = new Y.Doc();
  putText(doc, "paper/main.typ", new Y.Text("= Title"));
  const calls: unknown[] = [];
  const boxes: unknown[] = [];
  const call = async (...a: unknown[]) => (calls.push(a), {});
  const range = new (globalThis as unknown as { Range: new () => Range }).Range();
  let at: unknown = { from: 2, to: 7 };
  const said = { file: "main.typ", selection: () => at, ranges: (from: number, to: number) => [range, "no", { from, to }] };
  const own = fileComments(
    said,
    "paper/index.html",
    () => doc,
    call,
    (b) => boxes.push(b)
  );
  if (!own) throw new Error("the page named a file");

  expect(own.options.text()?.toString()).toBe("= Title");
  expect(own.options.button).toBe(true);
  void own.options.call("comments", {});
  void own.options.call("comment", { action: "resolve", thread: "th_1" });
  expect(calls).toEqual([
    ["comments", { page: "paper/main.typ" }],
    ["comment", { action: "resolve", thread: "th_1" }],
  ]);
  own.options.box({ op: "open" });
  own.options.box(null);
  expect(boxes).toEqual([{ op: "open", page: "paper/main.typ" }, null]);

  // Only whole numbers are a selection, and only ranges are drawn.
  expect(own.page.selectionNow()).toEqual({ from: 2, to: 7 });
  for (const wrong of [null, { from: "2", to: 7 }, { from: 1.5, to: 2 }]) {
    at = wrong;
    expect(own.page.selectionNow()).toEqual({ from: 0, to: 0 });
  }
  expect(own.page.textRanges(0, 3)).toEqual([range]);
});

test("a page that names no file of its document, or not how to find its text, has its comments on itself", () => {
  const none = () => {};
  const call = async () => ({});
  const selection = () => ({ from: 0, to: 0 });
  const ranges = () => [];
  for (const said of [
    undefined,
    null,
    { file: "main.typ" },
    { file: "../main.typ", selection, ranges },
    { file: 7, selection, ranges },
    { file: "main.typ", selection, ranges: "all" },
  ])
    expect(fileComments(said, "index.html", () => null, call, none)).toBeNull();
});
