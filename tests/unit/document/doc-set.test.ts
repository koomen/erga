import { expect, test } from "bun:test";
import * as Y from "yjs";
import { DocSet, dropFile, idAt, movePath, pathsTouched, putText, stamp, textAt, texts, TREE } from "../../../document/model/content";
import { SetUndo } from "../../../document/room/undo";

// A document split into docs (projects/version-cut-stall, the 18:45Z design): the tree, and each text in a doc of its
// own. A change to one text is that text's update only, and a change across docs ends as one, with one origin.
test("a split set: each text in a doc of its own, an edit is its doc's update alone, and a change across docs ends as one", () => {
  const set = new DocSet({ split: true });
  const updates: [string, number][] = [];
  set.onUpdate((key, update) => updates.push([key, update.length]));
  set.transact(() => {
    putText(set, "index.html", new Y.Text("<h1>Hi</h1>"));
    putText(set, "report.md", new Y.Text("x".repeat(100_000)));
  }, "made");
  const page = idAt(set, "index.html")!,
    report = idAt(set, "report.md")!;
  expect(texts(set).map(([p, t]) => [p, t.length])).toEqual([
    ["index.html", 11],
    ["report.md", 100_000],
  ]);
  // The tree holds no text: its update is small; each text's doc has its own.
  expect(new Set(updates.map(([k]) => k))).toEqual(new Set([TREE, page, report]));
  expect(updates.find(([k]) => k == TREE)![1]).toBeLessThan(500);

  // An edit of the page is the page's doc's update alone, of its size.
  updates.length = 0;
  const origins: unknown[] = [];
  set.onTransaction((key, tr) => key == page && origins.push(tr.origin));
  set.transact(() => textAt(set, "index.html")!.insert(4, "!"), "typed");
  expect(updates.map(([k]) => k)).toEqual([page]);
  expect(updates[0][1]).toBeLessThan(100);
  expect(origins).toEqual(["typed"]);

  // A move is the tree's; the text and its id stay. Every doc has the set's one client.
  updates.length = 0;
  let touched: string[] = [];
  set.onTransaction((key, tr) => (touched = [...touched, ...pathsTouched(set, key, tr)]));
  set.transact(() => movePath(set, "index.html", "home.html"), "moved");
  expect(updates.map(([k]) => k)).toEqual([TREE]);
  expect(touched.sort()).toEqual(["home.html", "index.html"]);
  expect([idAt(set, "home.html"), textAt(set, "home.html")!.toString()]).toEqual([page, "<h1>!Hi</h1>"]);
  expect([...set.all()].every(([, d]) => d.clientID == set.clientID)).toBe(true);

  // A name tag goes in the doc of the text it is about; a file taken away keeps its doc (its journal, until a cleanup).
  stamp(textAt(set, "home.html")!.doc!, { user: "ada", name: "Ada", color: "#000", kind: "person" });
  expect(set.doc(page)!.getMap("authors").size).toBe(1);
  expect(set.tree.getMap("authors").size).toBe(0);
  set.transact(() => dropFile(set, "report.md"));
  expect([textAt(set, "report.md"), set.doc(report)?.getMap<Y.Text>("file").get("text")?.length]).toEqual([undefined, 100_000]);

  // Another replica takes each doc's updates by key, and has the same texts.
  const other = new DocSet({ split: true });
  for (const [key, doc] of set.all()) other.apply(key, Y.encodeStateAsUpdate(doc));
  expect(texts(other).map(([p, t]) => [p, t.toString()])).toEqual([["home.html", "<h1>!Hi</h1>"]]);
});

// Undo across a split document's docs (document/room/undo.ts): one call's changes, in each doc it changed, are one
// step; Undo takes back all of them at once, and an edit of someone else's since stays.
test("undo in a split set: one step takes back a call's changes in every doc, and leaves another person's edit", () => {
  const set = new DocSet({ split: true });
  set.transact(() => {
    putText(set, "index.html", new Y.Text("<h1>Hi</h1>"));
    putText(set, "style.css", new Y.Text("h1 {}"));
  });
  const agent = { agent: true },
    bo = { bo: true };
  let seq = 0;
  const undo = new SetUndo(set, agent, () => ++seq);
  // One call: an edit of each file, and a move.
  set.transact(() => {
    textAt(set, "index.html")!.insert(4, "Hello and ");
    textAt(set, "style.css")!.insert(3, "color: red ");
    movePath(set, "style.css", "site.css");
  }, agent);
  undo.settle();
  set.transact(() => textAt(set, "index.html")!.insert(0, "<!-- Bo -->"), bo);
  expect([undo.count("undo"), undo.count("redo")]).toEqual([1, 0]);

  set.transact(() => undo.take("undo"), undo);
  undo.settle();
  expect(texts(set).map(([p, t]) => [p, t.toString()])).toEqual([
    ["index.html", "<!-- Bo --><h1>Hi</h1>"],
    ["style.css", "h1 {}"],
  ]);
  expect([undo.count("undo"), undo.count("redo")]).toEqual([0, 1]);

  set.transact(() => undo.take("redo"), undo);
  undo.settle();
  expect(texts(set).map(([p, t]) => [p, t.toString()])).toEqual([
    ["index.html", "<!-- Bo --><h1>Hello and Hi</h1>"],
    ["site.css", "h1 color: red {}"],
  ]);
  // A text with a history to undo stays held (document/room/lazy.ts): its manager has the doc. Once it goes, it may go.
  const page = idAt(set, "index.html")!;
  expect(set.unload(page)).toBe(false);
  undo.destroy();
  expect(set.unload(page)).toBe(true);
});
