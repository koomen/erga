import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { DocSet, idAt, textAt, texts } from "../../../document/model/content";
import {
  Awareness,
  Decoder,
  docMessage,
  docOfMessage,
  MSG_STORED,
  MSG_SYNC,
  roomMessage,
  SYNC_STEP2,
  writeSyncStep1,
} from "../../../contracts/room/yjs";
import * as Y from "yjs";
import { Room } from "../../../document/room/room";
import { COMPACT, FileStore, fileStoreOf, KEYS, StateStore, stateStoreOf, textPrefix } from "../../../document/store/storage";
import { MemoryStorage } from "../../helpers/memory-store";
import { objectSql } from "../../helpers/memory-sql";
import { anchorFromJSON, anchorOf, anchorToJSON, resolveAnchor } from "../../../contracts/page/anchors";
import { CommentTables, fileNames, type Thread } from "../../../document/api/comments";
import { connect, joinLocal, participant } from "../../helpers/join-local";
import { until } from "../../helpers/until";

/** MemoryStorage that notes the keys of each put and delete. */
class Noted extends MemoryStorage {
  wrote: string[] = [];
  override async put(key: any, value?: any): Promise<void> {
    this.wrote.push(...(typeof key == "string" ? [key] : Object.keys(key)));
    return super.put(key, value);
  }
  override async delete(key: any): Promise<any> {
    this.wrote.push(...(typeof key == "string" ? [key] : key));
    return super.delete(key);
  }
}

/** A room on `storage` whose history has a journal for each text (document/model/content.ts, DocSet), open until `close`. */
async function open(storage: Noted, limits = COMPACT, fileDelay = 60_000, opts: Parameters<typeof stateStoreOf>[1] = {}) {
  const scope = Effect.runSync(Scope.make());
  const room = await Effect.runPromise(
    Room.make({ writeDelay: 5, fileDelay }).pipe(
      Effect.provideService(FileStore, fileStoreOf(storage, { touch: async () => {} })),
      Effect.provideService(StateStore, stateStoreOf(storage, { split: true, limits, ...opts })),
      Scope.provide(scope)
    )
  );
  return { room, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

// Per-text storage (projects/version-cut-stall, the 18:45Z design). A document of 654 texts, saved as one doc, with a
// comment, migrates as it loads: every text and the comment stay. Then a change to one page is written to that page's
// journal alone (and to its file), and so is the snapshot that a version cuts; the room opens again with every text as
// it was.
test("a split room: the migration keeps every text and comment; an edit and a cut write the edited text's journal alone, and the room opens again whole", async () => {
  const s = new Noted();
  const page = "<p>" + "Lorem ipsum dolor sit amet. ".repeat(40) + "</p>\n";
  for (let i = 0; i < 654; i++) await s.put(KEYS.file + `notes/${i}.html`, new TextEncoder().encode(page));
  await s.put(KEYS.file + "index.html", new TextEncoder().encode("<p>Hello</p>"));
  const old = await open(s, COMPACT, 10, { split: false });
  const all = (room: Room) => texts(room.doc).map(([p, t]) => [p, t.toString()]);
  const was = all(old.room);
  const tables = new CommentTables(objectSql());
  const notes = textAt(old.room.doc, "notes/7.html")!;
  const anchor = anchorToJSON(anchorOf(notes, 3, 8)!);
  tables.run({ op: "add", page: "notes/7.html", anchor, text: "Latin?", by: "ada" }, fileNames(old.room.doc));
  await old.close();
  const a = await open(s, { ...COMPACT, cutEntries: 2 }, 10, { migrated: (move) => tables.reanchor(move) });
  const id = idAt(a.room.doc, "index.html")!;
  expect(a.room.doc.split).toBe(true);
  expect(all(a.room)).toEqual(was);
  const [thread] = (tables.run({ op: "list", page: "notes/7.html" }, fileNames(a.room.doc)) as { threads: Thread[] }).threads;
  const r = resolveAnchor(textAt(a.room.doc, "notes/7.html")!, anchorFromJSON(thread.anchor!));
  expect(r.kind == "found" && [r.from, r.to, r.anchor]).toEqual([3, 8, null]);
  // As it opened: the tree's journal, and one for each text.
  const journal = (k: string) =>
    k.startsWith(KEYS.tree) ? KEYS.tree : k.startsWith(KEYS.text) ? k.slice(0, k.indexOf("/", KEYS.text.length) + 1) : null;
  const journals = new Set([...s.data.keys()].map(journal).filter(Boolean));
  expect(journals.size).toBe(656);
  expect(journals.has(KEYS.tree) && journals.has(textPrefix(id))).toBe(true);
  expect([...s.data.keys()].some((k) => k.startsWith(KEYS.room))).toBe(false);

  // An edit of index.html, then another, then a version's cut: index.html's keys alone.
  const ada = participant("ada");
  s.wrote = [];
  for (const word of ["one ", "two "]) {
    a.room.as(ada, () => textAt(a.room.doc, "index.html")!.insert(3, word));
    await until(() => a.room.saved);
  }
  await Effect.runPromise(a.room.settle);
  await until(() => s.wrote.some((k) => k == `${textPrefix(id)}head`));
  const own = (k: string) => k.startsWith(textPrefix(id));
  // (Besides the file itself, and the note of the files that wait to be written.)
  const file = [KEYS.file + "index.html", KEYS.at + "index.html", `${KEYS.tree}unwritten`];
  expect(s.wrote.filter((k) => !own(k) && !file.includes(k))).toEqual([]);
  const bytes = [...s.data].filter(([k]) => own(k)).reduce((n, [, v]) => (v instanceof Uint8Array ? n + v.length : n), 0);
  expect(bytes).toBeLessThan(2_000);

  // It opens again with every text as it was.
  const before = texts(a.room.doc).map(([p, t]) => [p, t.toString()]);
  await a.close();
  const b = await open(s);
  expect(b.room.doc.split).toBe(true);
  expect(texts(b.room.doc).map(([p, t]) => [p, t.toString()])).toEqual(before);

  expect(b.room.text("index.html")).toBe("<p>two one Hello</p>");
  await b.close();
});

// The wire of a split room: each text's doc syncs under its own key (contracts/room/yjs.ts, MSG_DOC). A tab that joins
// gets every doc; an edit goes to the others as its text's doc alone; what the files hold comes per doc; a reader never
// hears of a file for editors only.
test("a split room's tabs: each text syncs under its own key, an edit goes as that doc alone, a reader gets no doc for editors only", async () => {
  const s = new Noted();
  for (const [path, text] of [
    ["index.html", "<p>Hello</p>"],
    ["notes/a.html", "<p>A</p>"],
    ["editors-only/plan.html", "<p>Secret</p>"],
  ])
    await s.put(KEYS.file + path, new TextEncoder().encode(text));
  const { room, close } = await open(s, COMPACT, 10);
  const id = idAt(room.doc, "index.html")!,
    secret = idAt(room.doc, "editors-only/plan.html")!;
  const tab = () => {
    // (Split as the room's tree says: content.ts, DocSet.split.)
    const set = new DocSet();
    return { set, ...joinLocal(room, set, new Awareness(set.tree), participant("ada")) };
  };
  const a = tab(),
    b = tab();
  const heard: Uint8Array[] = [],
    read: Uint8Array[] = [];
  connect(room, participant("bo"), (m) => heard.push(m));
  connect(room, { ...participant("cy"), canEdit: () => false }, (m) => read.push(m));
  const all = (set: DocSet) => JSON.stringify(texts(set).map(([p, t]) => [p, t.toString()]));
  await until(() => all(a.set) == all(room.doc) && all(b.set) == all(room.doc));
  expect(texts(a.set).length).toBe(3);

  heard.length = 0;
  textAt(a.set, "index.html")!.insert(3, "Hi ");
  await until(() => b.set && textAt(b.set, "index.html")!.toString() == "<p>Hi Hello</p>");
  const synced = heard.filter((m) => docOfMessage(m)[1][0] == MSG_SYNC);
  expect(synced.map((m) => docOfMessage(m)[0])).toEqual([id]);
  // (The three characters, and the tab's name tag in that doc, which the room wrote: the tab wrote none.)
  expect(synced[0].length).toBeLessThan(200);
  // Written: what the files hold of index.html's doc, under its key.
  await until(() => heard.some((m) => docOfMessage(m)[0] == id && docOfMessage(m)[1][0] == MSG_STORED));

  // The reader heard every doc's messages but the one for editors only.
  const keys = new Set(read.map((m) => docOfMessage(m)[0]));
  expect(keys.has(id) && keys.has("")).toBe(true);
  expect(keys.has(secret)).toBe(false);
  a.leave();
  b.leave();
  await close();
});

// Was a bug (the second reader, 16 December): the room said the files held each doc as it was once the commit had
// ended, so an edit made while storage wrote was said to be stored, and a tab's base got ahead of its files.
test("the room says the files hold what its commit wrote: an edit made while storage writes waits for the next", async () => {
  let held: Promise<void> | null = null,
    waiting = false;
  const s = new (class extends Noted {
    override async put(key: any, value?: any): Promise<void> {
      // (The commit that writes the page's file: the one after which the room says what the files hold.)
      if (held && typeof key != "string" && KEYS.file + "index.html" in key) {
        waiting = true;
        await held;
      }
      return super.put(key, value);
    }
  })();
  await s.put(KEYS.file + "index.html", new TextEncoder().encode("<p>Hello</p>"));
  const { room, close } = await open(s, COMPACT, 1);
  const id = idAt(room.doc, "index.html")!;
  const said: number[] = [];
  connect(room, participant("bo"), (m) => {
    const [key, inner] = docOfMessage(m);
    if (key != id || inner[0] != MSG_STORED) return;
    const d = new Decoder(inner.subarray(1));
    for (let n = d.readUint(); n > 0; n--)
      if (d.readUint() == room.doc.clientID) said.push(d.readUint());
      else d.readUint();
  });
  const ada = participant("ada");
  let release!: () => void;
  held = new Promise((r) => (release = r));
  room.as(ada, () => textAt(room.doc, "index.html")!.insert(3, "one "));
  await until(() => waiting);
  const one = Y.getState(room.doc.doc(id)!.store, room.doc.clientID);
  room.as(ada, () => textAt(room.doc, "index.html")!.insert(3, "two "));
  const before = said.length;
  held = null;
  release();
  await until(() => said.length > before);
  expect(said[before]).toBe(one);
  await until(() => room.saved);
  expect(said.at(-1)).toBe(Y.getState(room.doc.doc(id)!.store, room.doc.clientID));
  await close();
});

// A reader's tab is synced once each doc it asked for has answered (page-runtime/room/collab.ts, asking). One that it
// may not read (a file it kept that went under editors-only/ since) has an empty answer: the tab is synced, and
// learns nothing of it.
test("a reader who asks for a text it may not read gets an empty answer, and nothing of the text", async () => {
  const s = new Noted();
  await s.put(KEYS.file + "index.html", new TextEncoder().encode("<p>Hi</p>"));
  await s.put(KEYS.file + "editors-only/plan.md", new TextEncoder().encode("Secret plan"));
  const { room, close } = await open(s);
  try {
    const plan = idAt(room.doc, "editors-only/plan.md")!;
    const heard: Uint8Array[] = [];
    const conn = room.connect(participant("bo"), (m) => heard.push(m), { readOnly: true })!;
    conn.receive(
      docMessage(
        plan,
        roomMessage(MSG_SYNC, (e) => writeSyncStep1(e, new Y.Doc()))
      )
    );
    const empty = roomMessage(MSG_SYNC, (e) => (e.writeUint(SYNC_STEP2), e.writeBytes(Y.encodeStateAsUpdate(new Y.Doc()))));
    expect(
      heard
        .map(docOfMessage)
        .filter(([k]) => k == plan)
        .map(([, m]) => [...m])
    ).toEqual([[...empty]]);
  } finally {
    await close();
  }
});
