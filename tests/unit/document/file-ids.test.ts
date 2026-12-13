// Files by id (document/model/content.ts) at the edges that the composition law (dev/oracles/composition/
// file-ids-laws.ts) does not reach: a document from before files had ids, a room that lost its history, and trees
// that two tabs changed apart. A failure here loses a comment's place or a person's typing off the network.

import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Y from "yjs";
import { anchorFromJSON, anchorOf, anchorToJSON, resolveAnchor } from "../../../contracts/page/anchors";
import { Encoder, MSG_SYNC, writeUpdate } from "../../../contracts/room/yjs";
import { CommentTables, fileNames, type Thread } from "../../../document/api/comments";
import { idAt, pathsById, putText, textAt, textsById } from "../../../document/model/content";
import { Room, type Participant } from "../../../document/room/room";
import { Workspace } from "../../../document/room/workspace";
import { FileStore, fileStoreOf, KEYS, StateStore, stateStoreOf } from "../../../document/store/storage";
import { objectSql } from "../../helpers/memory-sql";
import { MemoryStorage } from "../../helpers/memory-store";

const PAGE = "<body>\n<p>West: Bring boots.</p>\n<p>East: Bring boots.</p>\n</body>\n";
const QUOTE = "Bring boots";
const ada: Participant = {
  act: { login: "ada" },
  author: { user: "ada", name: "Ada", color: "#12a594", kind: "person" },
  canEdit: () => true,
};
const run = <A>(e: Effect.Effect<A, unknown>) => Effect.runPromise(e);
const bytes = (s: string) => new TextEncoder().encode(s);

/** A room on `storage`, with its journal; `close` writes everything. */
async function open(storage: MemoryStorage) {
  const scope = Effect.runSync(Scope.make());
  const room = await Effect.runPromise(
    Room.make({ writeDelay: 60_000, fileDelay: 60_000 }).pipe(
      Effect.provideService(FileStore, fileStoreOf(storage, { touch: async () => {} })),
      Effect.provideService(StateStore, stateStoreOf(storage)),
      Scope.provide(scope)
    )
  );
  return { room, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

/** A tab's replica on a connection of the room's: `sync` sends what each has that the other has not. */
function tabOf(room: Room, doc = new Y.Doc()) {
  const conn = room.connect(ada, () => {}, { epoch: room.epoch })!;
  const sync = () => {
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(room.doc, Y.encodeStateVector(doc)), "room");
    const e = new Encoder();
    e.writeUint(MSG_SYNC);
    writeUpdate(e, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(room.doc)));
    conn.receive(e.toBytes());
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(room.doc, Y.encodeStateVector(doc)), "room");
  };
  return { doc, sync };
}

/** A comment on the second "Bring boots" of the page at `path`; and where its anchor is in a text now. */
function comment(tables: CommentTables, room: Room, path: string) {
  const text = textAt(room.doc, path)!;
  const from = text.toString().lastIndexOf(QUOTE);
  const added = tables.run(
    { op: "add", page: path, anchor: anchorToJSON(anchorOf(text, from, from + QUOTE.length)!), text: "Still flooded?", by: "ada" },
    fileNames(room.doc)
  ) as { thread: Thread };
  const anchor = anchorFromJSON(added.thread.anchor!);
  return (doc: Y.Doc, at: string) => {
    const t = textAt(doc, at);
    const r = t ? resolveAnchor(t, anchor) : null;
    return r?.kind == "found" ? { from: r.from, renewed: r.anchor != null } : null;
  };
}
const listed = (tables: CommentTables, room: Room, page: string | null = null) =>
  (tables.run({ op: "list", page }, fileNames(room.doc)) as { threads: Thread[] }).threads.map((t) => t.page);

/** Storage as a document from before files had ids left it: its history names each file by its path, and has no paths. */
async function legacy() {
  const doc = new Y.Doc();
  doc.transact(() => {
    doc.getMap<string>("room").set("epoch", "before-ids");
    doc.getMap<Y.Text>("files").set("routes.html", new Y.Text(PAGE));
    doc.getMap<Y.Text>("files").set("trips/notes.md", new Y.Text("# Notes\n"));
    doc.getMap<string>("assets").set("map.png", "0123456789abcdef");
  });
  const storage = new MemoryStorage();
  await storage.put(KEYS.file + "routes.html", bytes(PAGE));
  await storage.put(KEYS.file + "trips/notes.md", bytes("# Notes\n"));
  await storage.put(KEYS.file + "map.png", new Uint8Array([1, 2, 3]));
  await run(stateStoreOf(storage).compact(() => Y.encodeStateAsUpdate(doc), "always"));
  return { storage, doc };
}

test("a document from before files had ids opens as it was: each file's id is its path, and a comment made then is on its words", async () => {
  const { storage, doc: old } = await legacy();
  // A comment as the code before ids kept it: its page is the path.
  const tables = new CommentTables(objectSql());
  const before = old.getMap<Y.Text>("files").get("routes.html")!;
  const from = PAGE.lastIndexOf(QUOTE);
  const anchor = anchorToJSON(anchorOf(before, from, from + QUOTE.length)!);
  tables.run({ op: "add", page: "routes.html", anchor, text: "Still flooded?", by: "ada" }, { idAt: (p) => p, pathOf: (id) => id });

  const { room, close } = await open(storage);
  try {
    expect(room.epoch).toBe("before-ids");
    expect(room.paths()).toEqual(["map.png", "routes.html", "trips/notes.md"]);
    expect(room.paths().map((p) => idAt(room.doc, p))).toEqual(["map.png", "routes.html", "trips/notes.md"]);
    expect(room.text("routes.html")).toBe(PAGE);
    expect(listed(tables, room, "routes.html")).toEqual(["routes.html"]);

    // What a tab typed off the network, on the history from before ids, reaches the file: after a rename too.
    const tab = tabOf(room, old);
    old.getMap<Y.Text>("files").get("routes.html")!.insert(PAGE.indexOf("</body>"), "<p>Typed off the network.</p>\n");
    await run(room.move("routes.html", "trips/hikes.html", ada));
    tab.sync();
    expect(room.text("trips/hikes.html")).toContain("<p>Typed off the network.</p>");
    expect(textAt(tab.doc, "trips/hikes.html")?.toString()).toBe(room.text("trips/hikes.html")!);
    expect(room.paths()).toEqual(["map.png", "trips/hikes.html", "trips/notes.md"]);

    // The comment went with the file, on the second "Bring boots", by its positions (no search for the quote).
    expect(listed(tables, room)).toEqual(["trips/hikes.html"]);
    expect(listed(tables, room, "routes.html")).toEqual([]);
    const r = resolveAnchor(textAt(room.doc, "trips/hikes.html")!, anchorFromJSON(anchor));
    expect(r.kind == "found" && { from: r.from, renewed: r.anchor != null }).toEqual({ from, renewed: false });
  } finally {
    await close();
  }
  // Storage has the file at its new path alone, and the next room opens with the same tree.
  expect(await storage.get(KEYS.file + "routes.html")).toBeUndefined();
  expect(new TextDecoder().decode(await storage.get<Uint8Array>(KEYS.file + "trips/hikes.html"))).toContain("Typed off the network");
  const again = await open(storage);
  expect(again.room.paths()).toEqual(["map.png", "trips/hikes.html", "trips/notes.md"]);
  expect(idAt(again.room.doc, "trips/hikes.html")).toBe("routes.html");
  await again.close();
});

test("a room that lost its history gives each file its id again, so a comment stays on a renamed file", async () => {
  const storage = new MemoryStorage();
  const first = await open(storage);
  await run(first.room.create("routes.html", PAGE, ada));
  const tables = new CommentTables(objectSql());
  const where = comment(tables, first.room, "routes.html");
  await run(first.room.move("routes.html", "hikes.html", ada));
  const id = idAt(first.room.doc, "hikes.html")!;
  expect(id).toMatch(/^f_/);
  await first.close();
  expect(await storage.get<Record<string, string>>(KEYS.ids)).toEqual({ "hikes.html": id });

  // The history goes (its snapshot and log), and the record of the ids stays: a new epoch from the files.
  for (const key of (await storage.list({ prefix: KEYS.room })).keys()) if (key != KEYS.ids) await storage.delete(key);
  const second = await open(storage);
  expect(second.room.epoch).not.toBe(first.room.epoch);
  expect(idAt(second.room.doc, "hikes.html")).toBe(id);
  expect(listed(tables, second.room)).toEqual(["hikes.html"]);
  // (Its positions are of the history that is gone: the quote finds the words, as for any lost history.)
  expect(where(second.room.doc, "hikes.html")).not.toBeNull();
  await second.close();

  // With no record of the ids either, a file's id is its path: a comment from before ids is still on its page.
  for (const key of (await storage.list({ prefix: KEYS.room })).keys()) await storage.delete(key);
  const third = await open(storage);
  expect(idAt(third.room.doc, "hikes.html")).toBe("hikes.html");
  await third.close();
});

test("two tabs that made a file at one path, each off the network: both files stay, one beside the other", async () => {
  const { room, close } = await open(new MemoryStorage());
  try {
    const a = tabOf(room),
      b = tabOf(room);
    a.sync();
    b.sync();
    a.doc.transact(() => void putText(a.doc, "notes.md", new Y.Text("Ada's notes\n")));
    b.doc.transact(() => void putText(b.doc, "notes.md", new Y.Text("Bo's notes\n")));
    a.sync();
    b.sync();
    a.sync();
    expect(room.paths()).toEqual(["notes (2).md", "notes.md"]);
    expect(room.text("notes.md")).toBe("Ada's notes\n");
    expect(room.text("notes (2).md")).toBe("Bo's notes\n");
    for (const tab of [a, b]) expect([...pathsById(tab.doc).values()].sort()).toEqual(["notes (2).md", "notes.md"]);
  } finally {
    await close();
  }
});

test("a tab from before files had ids makes a file by its path, and deletes one: the room gives it a path, and takes the other's away", async () => {
  const { room, close } = await open(new MemoryStorage());
  try {
    await run(room.create("old.md", "old\n", ada));
    const tab = tabOf(room);
    tab.sync();
    tab.doc.transact(() => {
      textsById(tab.doc).set("made.md", new Y.Text("made\n"));
      textsById(tab.doc).delete(idAt(tab.doc, "old.md")!);
    });
    tab.sync();
    expect(room.paths()).toEqual(["made.md"]);
    expect(room.text("made.md")).toBe("made\n");
    expect([...pathsById(tab.doc)]).toEqual([["made.md", "made.md"]]);
  } finally {
    await close();
  }
});

test("a file that is deleted takes its threads out of the list: the whole one, and its path's", async () => {
  const { room, close } = await open(new MemoryStorage());
  await run(room.create("routes.html", PAGE, ada));
  const tables = new CommentTables(objectSql());
  comment(tables, room, "routes.html");
  expect(listed(tables, room)).toEqual(["routes.html"]);
  await run(room.remove("routes.html", ada));
  expect([listed(tables, room), listed(tables, room, "routes.html")]).toEqual([[], []]);
  await close();
});

test("an agent's write of the whole file after a rename merges from what it saw of the file before: the other's typing stays", async () => {
  const { room, close } = await open(new MemoryStorage());
  await run(room.create("routes.html", PAGE, ada));
  const agent = new Workspace(room, { ...ada, act: { login: "ada", via: "their agent" }, author: { ...ada.author, kind: "agent" } });
  const saw = await run(agent.read("routes.html"));
  await run(room.move("routes.html", "hikes.html", ada));
  // Ada types in the page; the agent then writes the file it read, with its own line.
  room.as(ada, () => textAt(room.doc, "hikes.html")!.insert(PAGE.indexOf("<p>West"), "<p>Ada was here.</p>\n"));
  await run(agent.write("hikes.html", saw.replace("</body>", "<p>Agent's line.</p>\n</body>")));
  expect(room.text("hikes.html")).toBe(
    PAGE.replace("<p>West", "<p>Ada was here.</p>\n<p>West").replace("</body>", "<p>Agent's line.</p>\n</body>")
  );
  await close();
});
