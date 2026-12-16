import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { DocSet, idAt, movePath, textAt, textIds, texts } from "../../../document/model/content";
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
import { Workspace } from "../../../document/room/workspace";
import { runOperation, type Reach } from "../../../document/api/operations";
import { COMPACT, FileStore, fileStoreOf, KEYS, StateStore, stateStoreOf, textPrefix } from "../../../document/store/storage";
import { loadAll, MemoryStorage } from "../../helpers/memory-store";
import { objectSql } from "../../helpers/memory-sql";
import { anchorFromJSON, anchorOf, anchorToJSON, resolveAnchor } from "../../../contracts/page/anchors";
import { CommentTables, fileNames, type Thread } from "../../../document/api/comments";
import { connect, joinLocal, participant } from "../../helpers/join-local";
import { until } from "../../helpers/until";

/** MemoryStorage that notes the keys of each put and delete, and of each read (a list: its prefix). */
class Noted extends MemoryStorage {
  wrote: string[] = [];
  read: string[] = [];
  override async get(key: any): Promise<any> {
    this.read.push(...(typeof key == "string" ? [key] : key));
    return super.get(key);
  }
  override async list(options: any = {}): Promise<any> {
    this.read.push(options.prefix ?? "");
    return super.list(options);
  }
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
async function open(storage: Noted, limits = COMPACT, fileDelay = 60_000, opts: Parameters<typeof stateStoreOf>[1] = {}, idle?: number) {
  const scope = Effect.runSync(Scope.make());
  const room = await Effect.runPromise(
    Room.make({ writeDelay: 5, fileDelay, idle }).pipe(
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
  // (A reopened room holds each text as it is used: all of them, read here.)
  const all = async (room: Room) => (await loadAll(room), texts(room.doc).map(([p, t]) => [p, t.toString()]));
  const was = await all(old.room);
  const tables = new CommentTables(objectSql());
  const notes = textAt(old.room.doc, "notes/7.html")!;
  const anchor = anchorToJSON(anchorOf(notes, 3, 8)!);
  tables.run({ op: "add", page: "notes/7.html", anchor, text: "Latin?", by: "ada" }, fileNames(old.room.doc));
  await old.close();
  const a = await open(s, { ...COMPACT, cutEntries: 2 }, 10, { migrated: (move) => tables.reanchor(move) });
  const id = idAt(a.room.doc, "index.html")!;
  expect(a.room.doc.split).toBe(true);
  expect(await all(a.room)).toEqual(was);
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

  // It opens again holding its tree alone (document/room/lazy.ts): an edit of one page holds that page until a write
  // once it is written and unused (here at once); a page nobody holds reads as its file, one read of storage.
  await a.close();
  const b = await open(s, COMPACT, 1, {}, 0);
  expect(b.room.doc.split).toBe(true);
  expect(b.room.doc.isUnloaded(id)).toBe(true);
  const held = () => [...b.room.doc.all()].map(([key]) => key);
  const seven = idAt(b.room.doc, "notes/7.html")!;
  await Effect.runPromise(b.room.texts.text("notes/7.html"));
  b.room.as(ada, () => textAt(b.room.doc, "notes/7.html")!.insert(3, "Hi "));
  expect(held()).toEqual(["", seven]);
  await until(() => b.room.doc.isUnloaded(seven));
  expect(s.data.get(KEYS.file + "notes/7.html")).toEqual(new TextEncoder().encode("<p>Hi " + page.slice(3)));
  s.read = [];
  expect(await Effect.runPromise(b.room.texts.now("notes/9.html"))).toBe(page);
  // (Besides the list of blobs over storage's limit, read once.)
  expect([s.read.filter((k) => k != KEYS.ref), held()]).toEqual([[KEYS.file + "notes/9.html"], [""]]);
  // A tab that joins gets every text from its journal, and the room holds none of them for it.
  const set = new DocSet();
  const tab = joinLocal(b.room, set, new Awareness(set.tree), participant("bo"));
  await until(() => textIds(set).every((t) => set.doc(t)) && textAt(set, "notes/7.html")?.toString() == "<p>Hi " + page.slice(3));
  for (let i = 0; i < 20; i++) await Bun.sleep(0);
  expect(held()).toEqual([""]);
  tab.leave();
  // And every text as it was.
  const before = { ...Object.fromEntries(was), "notes/7.html": "<p>Hi " + page.slice(3), "index.html": "<p>two one Hello</p>" };
  expect(Object.fromEntries(await all(b.room))).toEqual(before);
  // (Loaded again, its doc makes the room's edits as the room's one client: content.ts, DocSet.load.)
  expect(b.room.doc.doc(seven)!.clientID).toBe(b.room.doc.clientID);
  await b.close();
});

// The wire of a split room: each text's doc syncs under its own key (contracts/room/yjs.ts, MSG_DOC). A tab gets each
// doc it asks for; an edit goes to the others that hold it as its text's doc alone; what the files hold comes per doc; a reader never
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
  // (Bo asks for every text, as a tab that holds them; Cy, who reads, for the page: a text's edits go to the tabs that
  // hold it.)
  const ask = (key: string) =>
    docMessage(
      key,
      roomMessage(MSG_SYNC, (e) => writeSyncStep1(e, new Y.Doc()))
    );
  const bo = connect(room, participant("bo"), (m) => heard.push(m));
  for (const key of textIds(room.doc)) bo.receive(ask(key));
  connect(room, { ...participant("cy"), canEdit: () => false }, (m) => read.push(m)).receive(ask(id));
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

// A text whose history storage can't read starts again from its file, as the same file: its id, so its comments stay
// (document/room/lazy.ts, broken).
test("a text whose journal can't be read starts again from its file, as the same file", async () => {
  const s = new Noted();
  await s.put(KEYS.file + "index.html", new TextEncoder().encode("<p>Hello</p>"));
  await s.put(KEYS.file + "notes.html", new TextEncoder().encode("<p>Notes</p>"));
  const a = await open(s, COMPACT, 1);
  const id = idAt(a.room.doc, "notes.html")!;
  await a.close();
  const broken = [...s.data.keys()].filter((k) => k.startsWith(textPrefix(id)) && s.data.get(k) instanceof Uint8Array);
  expect(broken.length).toBeGreaterThan(0);
  for (const k of broken) s.data.set(k, new Uint8Array([1, 2, 3]));
  const b = await open(s);
  expect(await Effect.runPromise(b.room.texts.text("notes.html"))).toBe("<p>Notes</p>");
  expect(idAt(b.room.doc, "notes.html")).toBe(id);
  await b.close();
});

// A text that leaves memory while a compaction is under way (the compactor runs beside the writes): its state is none
// (room.ts, stateOf), and its journal stays as it is, never the tree's state in its place.
test("a compaction leaves the journal of a text it has no state of as it is", async () => {
  const s = new Noted();
  const st = stateStoreOf(s, { split: true, limits: COMPACT });
  const enc = (t: string) => new TextEncoder().encode(t);
  await Effect.runPromise(st.load);
  await Effect.runPromise(
    st.commit({
      updates: new Map([
        ["", enc("tree")],
        ["t1", enc("text")],
      ]),
      write: [],
      remove: [],
      unwritten: [],
    })
  );
  const of = (key: string) => [...s.data].filter(([k]) => k.startsWith(textPrefix(key)));
  const before = of("t1");
  expect(await Effect.runPromise(st.compact((key) => (key ? null : enc("tree's state")), "always", ["", "t1"]))).toBe(true);
  expect([before.length > 0, of("t1")]).toEqual([true, before]);
});

// A text used again (loaded) while its own journal is being compacted: the load only reads, so the compaction's new
// snapshot stays whole and the journal loads afterwards (storage.ts, loadText).
test("a text loaded again during its own journal's compaction: the journal stays whole", async () => {
  const s = new (class extends Noted {
    held: Promise<void> | null = null;
    override async sync(): Promise<void> {
      await this.held;
    }
  })();
  const st = stateStoreOf(s, { split: true, limits: COMPACT });
  await Effect.runPromise(st.load);
  const doc = new Y.Doc();
  const up: Uint8Array[] = [];
  doc.on("update", (u: Uint8Array) => up.push(u));
  doc.getText("t").insert(0, "one");
  doc.getText("t").insert(3, " two");
  for (const u of up) await Effect.runPromise(st.commit({ updates: new Map([["t1", u]]), write: [], remove: [], unwritten: [] }));
  expect((await Effect.runPromise(st.loadText("t1"))).length).toBe(2);
  let open!: () => void;
  s.held = new Promise((r) => (open = r));
  const compacting = Effect.runPromise(st.compact(() => Y.encodeStateAsUpdate(doc), "always", ["t1"]));
  await until(() => [...s.data.keys()].some((k) => k.startsWith(`${textPrefix("t1")}s/`)));
  const during = await Effect.runPromise(st.loadText("t1"));
  s.held = null;
  open();
  await compacting;
  const again = new Y.Doc();
  for (const u of await Effect.runPromise(stateStoreOf(s, { split: true, limits: COMPACT }).loadText("t1"))) Y.applyUpdate(again, u);
  expect([during.length, again.getText("t").toString()]).toEqual([2, "one two"]);
});

// A text not held that moves while a write loads another one it must write: the write loads it too, and both files land.
test("a split room writes a text that moved while its write was loading another", async () => {
  const s = new (class extends Noted {
    held: Promise<void> | null = null;
    loading = 0;
    override async list(options: any = {}): Promise<any> {
      if (this.held && String(options.prefix ?? "").startsWith(KEYS.text)) this.loading++, await this.held;
      return super.list(options);
    }
  })();
  for (const p of ["index.html", "a.html", "b.html"]) await s.put(KEYS.file + p, new TextEncoder().encode(`<p>${p}</p>`));
  await (await open(s, COMPACT, 1)).close();
  const { room, close } = await open(s, COMPACT, 1);
  const ada = participant("ada");
  let go!: () => void;
  s.held = new Promise((r) => (go = r));
  room.as(ada, () => movePath(room.doc, "a.html", "c.html"));
  await until(() => s.loading > 0);
  room.as(ada, () => movePath(room.doc, "b.html", "d.html"));
  s.held = null;
  go();
  const file = (p: string) => s.data.get(KEYS.file + p) && new TextDecoder().decode(s.data.get(KEYS.file + p) as Uint8Array);
  await until(() => file("c.html") == "<p>a.html</p>" && file("d.html") == "<p>b.html</p>" && room.saved);
  await close();
});

// A text a tab keeps typing in stays in memory past `idle`: each write of its file is a use (document/room/lazy.ts).
test("a split room holds a text while a tab types in it", async () => {
  const s = new Noted();
  for (const p of ["index.html", "a.html"]) await s.put(KEYS.file + p, new TextEncoder().encode("<p>A</p>"));
  await (await open(s, COMPACT, 1)).close();
  const { room, close } = await open(s, COMPACT, 1, {}, 300);
  const set = new DocSet();
  const tab = joinLocal(room, set, new Awareness(set.tree), participant("bo"));
  const a = await until(() => textAt(set, "a.html"));
  const id = idAt(room.doc, "a.html")!;
  for (const start = Date.now(); Date.now() - start < 700; ) {
    a.insert(3, "x");
    await until(() => !room.doc.isUnloaded(id) && textAt(room.doc, "a.html")!.length == a.length && room.saved);
    expect(room.doc.isUnloaded(id)).toBe(false);
  }
  tab.leave();
  await close();
});

// A text's first load fails (storage), and a later one works: the room's journal of it is the one that loaded, so its
// next entry comes after those in storage (storage.ts, loadText).
test("a text whose first load failed loads again, and its next edit is written after its history", async () => {
  const s = new (class extends Noted {
    fail = false;
    override async list(options: any = {}): Promise<any> {
      if (this.fail) throw new Error("storage is away");
      return super.list(options);
    }
  })();
  const st = stateStoreOf(s, { split: true, limits: COMPACT });
  await Effect.runPromise(st.load);
  const doc = new Y.Doc();
  const up: Uint8Array[] = [];
  doc.on("update", (u: Uint8Array) => up.push(u));
  const commit = (u: Uint8Array) => Effect.runPromise(st.commit({ updates: new Map([["t1", u]]), write: [], remove: [], unwritten: [] }));
  doc.getText("t").insert(0, "one");
  doc.getText("t").insert(3, " two");
  for (const u of up) await commit(u);
  const reopened = stateStoreOf(s, { split: true, limits: COMPACT });
  await Effect.runPromise(reopened.load);
  s.fail = true;
  expect(await Effect.runPromise(Effect.result(reopened.loadText("t1"))).then((r) => r._tag)).toBe("Failure");
  s.fail = false;
  expect((await Effect.runPromise(reopened.loadText("t1"))).length).toBe(2);
  doc.getText("t").insert(7, " three");
  await Effect.runPromise(reopened.commit({ updates: new Map([["t1", up[2]!]]), write: [], remove: [], unwritten: [] }));
  const again = new Y.Doc();
  for (const u of await Effect.runPromise(stateStoreOf(s, { split: true, limits: COMPACT }).loadText("t1"))) Y.applyUpdate(again, u);
  expect(again.getText("t").toString()).toBe("one two three");
});

// A write to a text's journal that the room never loaded (a new epoch's room that keeps the files' ids): it goes after
// the history in storage, never over it (storage.ts, journalOf).
test("a write to the journal of a text the room never loaded goes after its history", async () => {
  const s = new Noted();
  const st = stateStoreOf(s, { split: true, limits: COMPACT });
  await Effect.runPromise(st.load);
  const doc = new Y.Doc();
  const up: Uint8Array[] = [];
  doc.on("update", (u: Uint8Array) => up.push(u));
  doc.getText("t").insert(0, "one");
  doc.getText("t").insert(3, " two");
  doc.getText("t").insert(7, " three");
  const write = (store: typeof st, u: Uint8Array) =>
    Effect.runPromise(store.commit({ updates: new Map([["t1", u]]), write: [], remove: [], unwritten: [] }));
  await write(st, up[0]!);
  await write(st, up[1]!);
  const reopened = stateStoreOf(s, { split: true, limits: COMPACT });
  await Effect.runPromise(reopened.load);
  await write(reopened, up[2]!);
  const again = new Y.Doc();
  for (const u of await Effect.runPromise(stateStoreOf(s, { split: true, limits: COMPACT }).loadText("t1"))) Y.applyUpdate(again, u);
  expect(again.getText("t").toString()).toBe("one two three");
});

// Each operation on a text the room doesn't hold: it loads, and the operation answers (it gave "An asynchronous Effect
// was executed with Effect.runSync" for every text but index.html).
test("the document operations read and change texts the room doesn't hold", async () => {
  const s = new Noted();
  const put = (path: string, text: string) => s.put(KEYS.file + path, new TextEncoder().encode(text));
  await put("index.html", "<p>Hello</p>");
  await put("notes.md", "one\ntwo\n");
  await put("style.css", ".a { color: red; }\n");
  await put("other.html", '<script src="/erga/text.js"></script><p id="o">Other</p>');
  await (await open(s, COMPACT, 10, { split: false })).close();
  const { room, close } = await open(s, COMPACT, 10, {}, 0);
  expect(room.doc.isUnloaded(idAt(room.doc, "notes.md")!)).toBe(true);
  const c = {
    user: { id: "ada", name: "Ada" },
    ws: new Workspace(room, participant("ada")),
    canEdit: () => true,
    edited: () => {},
    during: (_: unknown, run: () => Promise<unknown>) => run(),
  } as unknown as Reach;
  const call = async (name: string, args: object) => {
    const [r] = await runOperation(c, name, args);
    return (r as { text: string }).text;
  };
  expect(await call("read", { path: "notes.md" })).toContain("two");
  expect(await call("read", { path: "*.css" })).toContain("==> style.css <==\n.a { color: red; }");
  expect(await call("grep", { pattern: "color" })).toBe("style.css:1:.a { color: red; }");
  await call("edit", { path: "*.css", edits: [{ oldText: "red", newText: "blue" }] });
  await call("call_edit", { path: "other.html", edit: "replace_text", input: { selector: "#o", find: "Other", text: "Else" } });
  expect(await call("read", { path: "style.css" })).toContain("blue");
  expect(await call("read", { path: "other.html" })).toContain("Else");
  await close();
});
