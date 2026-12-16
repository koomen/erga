// A page's kept replica (page-runtime/room/kept.ts) whose database did not open (the page had none, or the open
// failed): the next call opens it, instead of keeping the failure for the life of the page.

import { afterAll, expect, test } from "bun:test";
import { readDrafts, writeDraft } from "../../../page-runtime/room/kept";
import { createFakeIndexedDB } from "../../helpers/fake-indexeddb";

const g = globalThis as Record<string, unknown>;
const real = g.indexedDB;
afterAll(() => {
  if (real === undefined) delete g.indexedDB;
  else g.indexedDB = real;
});

test("a database that did not open is opened at the next call", async () => {
  const draft = { name: "kept-open", id: "d1", path: "index.html", text: "<p>Typed.</p>" };
  delete g.indexedDB;
  expect(await writeDraft(draft, "save")).toBeNull();
  g.indexedDB = createFakeIndexedDB().indexedDB;
  expect(await writeDraft(draft, "save")).toBe(true);
  expect(await readDrafts("kept-open")).toEqual([draft]);
});
