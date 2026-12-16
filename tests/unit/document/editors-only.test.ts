// Files for editors only (document/model/editors-only.ts) in a document's room: a tab that may only read holds the
// room's doc without them (no byte, no name: not in its sync, its start, its hello, its events nor others' carets),
// stays in step with the editors' edits around them, and loads again when a file crosses the folder's edge.

import * as Effect from "effect/Effect";
import { expect, test } from "bun:test";
import * as Y from "yjs";
import { Encoder } from "../../../contracts/room/yjs";
import { DocSet, filePaths, movePath, putText, textAt } from "../../../document/model/content";
import { applyStart, decodeStart } from "../../../contracts/room/socket";
import { editorsOnly, readersEvent, readersUpdate, watchEditorsOnly } from "../../../document/model/editors-only";
import { Directory } from "../../../server/directory/index.ts";
import { memory } from "../../helpers/memory-sql";
import { type FakeTab, World } from "../../helpers/room-world";

const SECRET = "SECRET-SPEAKER-NOTES";
const bo = { id: "bo", name: "Bo" };

async function world() {
  const dir = new Directory(memory(), { admins: ["ada"] });
  await dir.add({ id: "eonly123", owner: "ada", title: "Deck", created: Date.now(), expires: null });
  await Effect.runPromise(dir.users.add({ login: "ada", admin: true }, "bo"));
  await Effect.runPromise(dir.share({ login: "ada" }, "eonly123", "bo", "viewer"));
  const w = new World(dir);
  await Effect.runPromise(
    w.document.create("ada", "eonly123", { "index.html": "<p>Hi</p>", "editors-only/notes.json": `{"notes":"${SECRET}"}` }, "index.html", {
      expires: null,
    })
  );
  const editor = await w.connect(true);
  const reader = await w.connect(true, bo, undefined, true);
  return { w, editor, reader };
}

/** Everything a tab was sent, as text: no byte of it may name the folder or hold the secret. */
const heard = (tab: FakeTab) => tab.binary.map((m) => new TextDecoder().decode(m)).join("\n") + JSON.stringify(tab.events);
const leaks = (text: string) => text.includes(SECRET) || text.includes("editors-only") || text.includes("MORE");

test("a reader's tab holds the room without the files for editors only, and stays in step with the edits around them", async () => {
  const { w, editor, reader } = await world();
  expect(filePaths(editor.doc)).toEqual(["editors-only/notes.json", "index.html"]);
  expect(filePaths(reader.doc)).toEqual(["index.html"]);
  expect(reader.events[0]).toMatchObject({ type: "hello", tree: { canEdit: false, entries: [{ path: "index.html" }] } });
  // The editor types in the notes and on the page, and makes another file there, and a folder: the reader gets the page.
  textAt(editor.doc, "editors-only/notes.json")!.insert(0, "MORE ");
  editor.type(3, "there ");
  editor.doc.transact(() => putText(editor.doc, "editors-only/b.txt", new Y.Text(SECRET)));
  editor.doc.tree.getMap<boolean>("folders").set("editors-only/drafts", true);
  await w.settle();
  expect(reader.text()).toBe("<p>there Hi</p>");
  expect(filePaths(reader.doc)).toEqual(["index.html"]);
  expect(textAt(editor.doc, "editors-only/notes.json")!.toString()).toContain("MORE");
  // Its doc is in step: all that the room has, it has, as pieces taken out.
  expect(Y.encodeStateVector(reader.doc.tree)).toEqual(Y.encodeStateVector(editor.doc.tree));
  // A caret in the notes shows to the reader with no file.
  const e = new Encoder();
  e.writeUint(1);
  e.writeBytes(
    (() => {
      const u = new Encoder();
      u.writeUint(1);
      u.writeUint(editor.doc.clientID);
      u.writeUint(1);
      u.writeString(JSON.stringify({ user: { name: "Ada" }, cursor: { path: "editors-only/notes.json", anchor: 1 } }));
      return u.toBytes();
    })()
  );
  w.deliver(editor, e.toBytes());
  await w.settle();
  expect(heard(editor)).toContain("editors-only/notes.json");
  expect(reader.presence.length).toBeGreaterThan(0);
  expect(leaks(heard(reader))).toBe(false);
  // The start (GET /api/start): a reader's has the page and not the notes; an editor's has both.
  const start = async (login: string) => {
    const r = await Effect.runPromise(
      w.document.handle(
        new Request("http://doc/api/start", {
          headers: { "x-erga-person": JSON.stringify({ id: login, name: login }), "x-erga-who": JSON.stringify({ login }) },
        })
      )
    );
    const bytes = new Uint8Array(await r.arrayBuffer());
    const fresh = new DocSet();
    applyStart(fresh, decodeStart(bytes).parts);
    return { text: new TextDecoder().decode(bytes), paths: filePaths(fresh) };
  };
  const theirs = await start("bo");
  expect(theirs.paths).toEqual(["index.html"]);
  expect(leaks(theirs.text)).toBe(false);
  expect((await start("ada")).paths).toEqual(["editors-only/b.txt", "editors-only/notes.json", "index.html"]);
  // The viewer's page (a watcher): its version's digests name no such file.
  const page = await w.watch();
  await w.settle();
  expect(JSON.stringify(page.events)).toContain("index.html");
  expect(leaks(JSON.stringify(page.events))).toBe(false);
});

test("a file that leaves editors-only loads the reader's tab again, and it has the file; one that goes in is gone from it", async () => {
  const { w, editor, reader } = await world();
  editor.doc.transact(() => movePath(editor.doc, "editors-only/notes.json", "notes.json"));
  await w.settle();
  expect([reader.closed, editor.closed]).toEqual([4409, null]);
  const again = await w.connect(true, bo, undefined, true);
  expect(filePaths(again.doc)).toEqual(["index.html", "notes.json"]);
  editor.doc.transact(() => movePath(editor.doc, "index.html", "editors-only/index.html"));
  textAt(editor.doc, "editors-only/index.html")!.insert(0, "MORE");
  await w.settle();
  expect([again.closed, filePaths(again.doc)]).toEqual([null, ["notes.json"]]);
  expect(heard(again)).not.toContain("MORE");
  // Made an editor, the reader's tab loads again (its doc counts the pieces it lacks: joined again, it would never get them).
  await w.tabs.permissionsChanged(async () => "editor");
  expect(again.closed).toBe(4409);
});

test("what a reader hears names no file for editors only, however it is spelled: a save's broken pages, a hello's recent saves", () => {
  expect(readersEvent({ type: "file-edit", paths: ["index.html"], broken: ["editors-only/x.html", "b.html"] })).toEqual({
    type: "file-edit",
    paths: ["index.html"],
    broken: ["b.html"],
  });
  const hello = { type: "hello", tree: { entries: [], moved: [] }, recentExternalSaves: { "./editors-only/n.json": 5, "a.html": 1 } };
  expect(readersEvent(hello)).toEqual({ ...hello, recentExternalSaves: { "a.html": 1 } } as typeof hello);
  expect(["/editors-only/a", "editors-only\\a", "./editors-only", "x/editors-only/a", "editors-only.html"].map(editorsOnly)).toEqual([
    true,
    true,
    true,
    false,
    false,
  ]);
});

test("a room that opens with a file for editors only is filtered from its first update", () => {
  const opened = new DocSet();
  opened.transact(() => putText(opened, "editors-only/n.txt", new Y.Text(SECRET)));
  watchEditorsOnly(opened.tree);
  expect(new TextDecoder().decode(readersUpdate(opened.tree, Y.encodeStateAsUpdate(opened.tree)))).not.toContain(SECRET);
});
