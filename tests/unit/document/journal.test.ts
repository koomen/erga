// The room's journal (document/store/storage.ts, `Journal`) under a real room
// (document/room/room.ts): a room opens again from its snapshot and log as it
// was, in two reads of storage (the tree's journal, the texts'); the log becomes a snapshot when it grows; a
// compaction stopped half way, or a write cut short, leaves a history that
// still loads whole; big states are cut into parts; files the room hadn't
// written yet are written when it opens again.

import { expect, setSystemTime, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Y from "yjs";
import { Awareness } from "../../../contracts/room/yjs";
import { Room } from "../../../document/room/room";
import { FileStore, StateStore } from "../../../document/store/storage";
import { fileStoreOf, Journal, KEYS, PART, stateStoreOf, type Storage } from "../../../document/store/storage";
import { MemoryStorage, savedSet } from "../../helpers/memory-store";
import { DocSet, introduce, textAt } from "../../../document/model/content";
import { joinLocal } from "../../helpers/join-local";
import { sleep } from "../../../shared/time";
import { until } from "../../helpers/until";

const tick = () => new Promise((r) => setTimeout(r, 0));
const ada = { user: "ada", name: "Ada", color: "#2f6fec", kind: "person" as const };

/** MemoryStorage that counts reads, and can be made to fail a write (a crash at that point). */
class Shaky extends MemoryStorage {
  reads = 0;
  /** The keys of every put asked for, as it was asked. */
  puts: string[] = [];
  failPut: ((keys: string[]) => boolean) | null = null;
  failDelete = false;
  override async get(key: any): Promise<any> {
    this.reads++;
    return super.get(key);
  }
  override async list<T>(o?: { prefix?: string; startAfter?: string; limit?: number }): Promise<Map<string, T>> {
    this.reads++;
    return super.list<T>(o);
  }
  override async put(key: any, value?: any): Promise<void> {
    const keys = typeof key == "string" ? [key] : Object.keys(key);
    this.puts.push(...keys);
    if (this.failPut?.(keys)) throw new Error("storage went away");
    return super.put(key, value);
  }
  override async delete(key: any): Promise<any> {
    if (this.failDelete) throw new Error("storage went away");
    return super.delete(key);
  }
}

/** A room on `storage` with a journal (`journal`: its own limits), open until `close`. */
/** A text of the room, loaded if it is not held (document/room/lazy.ts). */
const read = (room: Room, path: string) => Effect.runPromise(room.texts.text(path));

async function open(storage: Storage, opts: { journal?: Journal; writeDelay?: number; fileDelay?: number } = {}) {
  const scope = Effect.runSync(Scope.make());
  let edits = 0;
  const room = await Effect.runPromise(
    Room.make({ writeDelay: opts.writeDelay ?? 5, fileDelay: opts.fileDelay }).pipe(
      Effect.provideService(
        FileStore,
        fileStoreOf(storage, {
          touch: async () => {
            edits++;
          },
        })
      ),
      Effect.provideService(
        StateStore,
        stateStoreOf(storage, {
          journal: opts.journal,
          edited: async () => {
            edits++;
          },
        })
      ),
      Scope.provide(scope)
    )
  );
  const doc = new DocSet(),
    aw = new Awareness(doc.tree);
  aw.setLocalState({ user: ada });
  const { leave } = joinLocal(room, doc, aw);
  await tick();
  introduce(doc.tree, ada);
  await tick();
  return {
    room,
    doc,
    edits: () => edits,
    text: (p = "index.html") => textAt(doc, p)!,
    /** Whether the journal holds every edit made here: the room's writer wrote them (`writeDelay` after an edit). */
    written: async () => {
      const kept = opts.journal ? null : await savedSet(storage);
      if (!kept) {
        const one = new Y.Doc();
        for (const u of (await opts.journal!.load())?.updates ?? []) Y.applyUpdate(one, u);
        return covers(one, doc.tree);
      }
      return [...doc.all()].every(([key, d]) => covers(kept.doc(key) ?? new Y.Doc(), d));
    },
    /** Closes it as it closes normally: everything written. */
    close: async () => {
      leave();
      aw.destroy();
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
    /** Stops it without its last writes (the object was evicted, the machine stopped). */
    drop: () => {
      leave();
      aw.destroy();
      room.awareness.destroy();
    },
  };
}

const text = (s: Storage, p: string) => s.get<Uint8Array>(KEYS.file + p).then((b) => (b ? new TextDecoder().decode(b) : null));
const roomKeys = (s: MemoryStorage) => [...s.data.keys()].filter((k) => k.startsWith("room/")).sort();
const textKeys = (s: MemoryStorage) => [...s.data.keys()].filter((k) => k.startsWith(KEYS.text)).sort();
/** Whether `kept` has every edit of `doc`, each client's as far as it went. */
function covers(kept: Y.Doc, doc: Y.Doc) {
  const have = Y.decodeStateVector(Y.encodeStateVector(kept));
  return [...Y.decodeStateVector(Y.encodeStateVector(doc))].every(([client, clock]) => have.get(client) == clock);
}

test("a room opens again as it was: its tree's journal in one read of storage, each text's in one as it is asked for, no file read", async () => {
  const s = new Shaky();
  await s.put(KEYS.file + "index.html", new TextEncoder().encode("<p>Hello</p>"));
  await s.put(KEYS.file + "notes.md", new TextEncoder().encode("# Notes"));
  const a = await open(s);
  for (let i = 0; i < 30; i++) {
    a.text().insert(3, `${i} `);
    await sleep(i % 5 == 0 ? 12 : 0);
  }
  textAt(a.doc, "notes.md")!.insert(7, ", more");
  await tick();
  const before = Y.encodeStateVector(a.room.doc.tree),
    want = a.room.text("index.html");
  await a.close();
  expect(await text(s, "index.html")).toBe(want);

  s.reads = 0;
  const b = await open(s);
  // The journals (a list of the tree's, then one of each text's as the tab asks for it, answered from it), and nothing
  // else: no file was read.
  await until(() => s.reads == 3);
  expect(await read(b.room, "index.html")).toBe(want);
  expect(await read(b.room, "notes.md")).toBe("# Notes, more");
  expect(b.room.epoch).toBe(a.room.epoch);
  // Every edit it had, each client's as far as it went (the new peer adds its own).
  const after = Y.decodeStateVector(Y.encodeStateVector(b.room.doc.tree));
  for (const [client, clock] of Y.decodeStateVector(before)) expect(after.get(client)).toBe(clock);
  await b.close();
});

test("the log becomes a snapshot when it grows, and the history still loads whole", async () => {
  const s = new MemoryStorage();
  await s.put(KEYS.file + "index.html", new TextEncoder().encode("<p></p>"));
  const journal = new Journal(s, { logEntries: 4, logBytes: 1 << 20, cutEntries: 2, cutBytes: 1 << 20 });
  const a = await open(s, { journal });
  for (let i = 0; i < 11; i++) {
    a.text().insert(3, "x");
    await until(a.written);
    await until(() => journal.size.entries < 4);
  }
  // 11 writes, a snapshot every 4: the log never holds more than 3 for long.
  await until(() => roomKeys(s).filter((k) => k.startsWith("room/s/")).length == 1);
  // At a version, a shorter log is enough (2 here).
  a.text().insert(3, "y");
  await until(a.written);
  a.text().insert(3, "y");
  await tick();
  await Effect.runPromise(a.room.settle);
  // (After the version, not in it.)
  await until(() => journal.size.entries < 2);
  const want = a.room.text("index.html");
  await a.close();
  const b = await open(s);
  expect(await read(b.room, "index.html")).toBe(want);
  expect(want).toBe("<p>yyxxxxxxxxxxx</p>");
  await b.close();
});

test("a compaction stopped half way, or a write cut short, leaves a history that loads whole", async () => {
  const s = new Shaky();
  await s.put(KEYS.file + "index.html", new TextEncoder().encode("<p></p>"));
  // (A history that is one doc: its journal's limits. A split one's journals are the same code under other keys.)
  const one = (on: Storage) => ({ journal: new Journal(on, { logEntries: 1000, logBytes: 1 << 30, cutEntries: 1, cutBytes: 1 << 30 }) });
  const a = await open(s, one(s));
  a.text().insert(3, "one ");
  await until(a.written);

  // Stopped after writing the new snapshot's parts, before the head that points at them.
  s.failPut = (keys) => keys.includes("room/head");
  a.text().insert(3, "two ");
  await tick();
  await expect(Effect.runPromise(a.room.settle)).resolves.toBeUndefined();
  // (The compaction goes on after the version: wait for its head.)
  await until(() => s.puts.includes("room/head"));
  s.failPut = null;
  const first = cloneOf(s);
  let b = await open(first, one(first));
  expect(await read(b.room, "index.html")).toBe("<p>two one </p>");
  b.drop();

  // Stopped after the head, before the old snapshot and log were deleted: they're skipped, and go with the next write.
  s.failDelete = true;
  a.text().insert(3, "three ");
  await tick();
  s.puts = [];
  await Effect.runPromise(a.room.settle);
  await until(() => s.puts.includes("room/head"));
  await tick();
  s.failDelete = false;
  const left = cloneOf(s);
  expect(roomKeys(left).filter((k) => k.startsWith("room/s/")).length).toBeGreaterThan(1);
  b = await open(left, one(left));
  expect(await read(b.room, "index.html")).toBe("<p>three two one </p>");
  b.text().insert(3, "four ");
  await until(() => roomKeys(left).filter((k) => k.startsWith("room/s/")).length == 1);
  b.drop();

  // A write that fails (the room's update with its files) isn't lost: the next one takes it.
  let failed = 0;
  s.failPut = (keys) => keys.some((k) => k.startsWith("room/u/")) && ++failed > 0;
  a.text().insert(3, "five ");
  await until(() => failed > 0);
  s.failPut = null;
  await until(a.written);
  // Stopped before closing: what the journal has is what a new room finds.
  const after = cloneOf(s);
  a.drop();
  b = await open(after, one(after));
  expect(await read(b.room, "index.html")).toBe("<p>five three two one </p>");
  await b.close();
});

test("a state bigger than a stored value is cut into parts, each under the limit", async () => {
  const s = new MemoryStorage();
  // Two files of 1.4 MiB (a file is text up to 2 MB): 2.8 MiB of state.
  const big = "x".repeat(Math.round(PART * 1.4));
  await s.put(KEYS.file + "big.html", new TextEncoder().encode(big));
  await s.put(KEYS.file + "big2.html", new TextEncoder().encode(big));
  const a = await open(s);
  await a.close();
  // Each file's text in a journal of its own: its snapshot in two parts.
  const parts = textKeys(s).filter((k) => k.includes("/s/"));
  expect(parts.length).toBe(4);
  for (const k of parts) expect((s.data.get(k) as Uint8Array).length).toBeLessThanOrEqual(PART);
  // A huge edit is one log entry in parts too.
  const b = await open(s);
  textAt(b.doc, "big.html")!.insert(0, "y".repeat(PART + 10));
  const entries = () => textKeys(s).filter((k) => k.includes("/u/") && k.endsWith("-0002"));
  await until(() => entries().length > 0);
  const entry = entries();
  expect(entry.length).toBe(2);
  for (const k of entry) expect((s.data.get(k) as Uint8Array).length).toBeLessThanOrEqual(PART);
  b.drop();
  const c = await open(s);
  expect((await read(c.room, "big.html"))!.length).toBe(big.length + PART + 10);
  await c.close();
});

test("files are written lazily: one stopped before writing them writes them as it opens again", async () => {
  const s = new MemoryStorage();
  await s.put(KEYS.file + "index.html", new TextEncoder().encode("<p>one</p>"));
  const a = await open(s, { fileDelay: 10_000 });
  a.text().insert(3, "new ");
  await until(a.written);
  // In the journal, not yet in the file: the journal says which file is behind.
  expect(await text(s, "index.html")).toBe("<p>one</p>");
  expect(s.data.get(KEYS.unwritten)).toEqual(["index.html"]);
  expect(a.edits()).toBe(0);
  a.drop();

  const b = await open(s, { fileDelay: 10_000 });
  await until(() => b.edits() > 0);
  expect(await text(s, "index.html")).toBe("<p>new one</p>");
  expect(s.data.has(KEYS.unwritten)).toBe(false);
  expect(b.edits()).toBe(1);
  await b.close();
});

// Was a bug (seen in a journey, 1 December): a folder was in storage at once, and in the journal only a write delay
// later. A room opens from its journal alone, so a document stopped meanwhile (a deploy, a crash) had lost the folder;
// one renamed or deleted came back, empty.
test("a folder made, renamed or deleted is in the journal as the call ends: a room stopped right after opens with the same tree", async () => {
  const s = new MemoryStorage();
  await s.put(KEYS.file + "index.html", new TextEncoder().encode("<p>Hello</p>"));
  /** The tree (files, then folders) after `change`, in the next room: the one that made it stopped with no last write. */
  const stopped = async (change: (room: Room) => Effect.Effect<unknown, unknown>) => {
    const a = await open(s, { writeDelay: 60_000 });
    await Effect.runPromise(change(a.room));
    const was = [a.room.paths(), a.room.folderPaths()];
    a.drop();
    const b = await open(s, { writeDelay: 60_000 });
    const tree = [b.room.paths(), b.room.folderPaths()];
    b.drop();
    expect(tree).toEqual(was);
    return tree;
  };
  expect(await stopped((r) => r.mkdir("drafts/old"))).toEqual([["index.html"], ["drafts", "drafts/old"]]);
  expect(await stopped((r) => r.create("drafts/a.html", "<p>a</p>"))).toEqual([
    ["drafts/a.html", "index.html"],
    ["drafts", "drafts/old"],
  ]);
  expect(await stopped((r) => r.move("drafts", "notes"))).toEqual([
    ["index.html", "notes/a.html"],
    ["notes", "notes/old"],
  ]);
  expect(await stopped((r) => r.remove("notes/old"))).toEqual([["index.html", "notes/a.html"], ["notes"]]);
  expect(await stopped((r) => r.remove("notes"))).toEqual([["index.html"], []]);
  // The files and folders of storage are as the room's.
  expect([...s.data.keys()].filter((k) => k.startsWith(KEYS.file) || k.startsWith(KEYS.dir))).toEqual(["files/index.html"]);
});

/** A copy of what storage holds now (another object opening the same document, the first never closed). */
function cloneOf(s: MemoryStorage): MemoryStorage {
  const c = new MemoryStorage();
  for (const [k, v] of s.data) c.data.set(k, v);
  return c;
}

/**
 * A Durable Object's storage, as it holds the object: while a write is under way (until it is durable) the object
 * takes no other event. A write costs `msPerMB` a MB; `deliver` runs a tab's message once the object takes events.
 */
class Gated extends MemoryStorage {
  msPerMB = 0;
  /** The most bytes one call wrote. */
  biggest = 0;
  private busy: Promise<void> = Promise.resolve();
  private hold(bytes: number): Promise<void> {
    this.biggest = Math.max(this.biggest, bytes);
    const cost = (bytes / (1 << 20)) * this.msPerMB;
    this.busy = this.busy.then(() => sleep(cost));
    return this.busy;
  }
  override async put(key: any, value?: any): Promise<void> {
    const values = typeof key == "string" ? [value] : Object.values(key);
    await super.put(key, value);
    await this.hold(values.reduce((n: number, v) => n + (v instanceof Uint8Array ? v.length : 64), 0));
  }
  override async delete(key: any): Promise<any> {
    const n = await super.delete(key);
    await this.hold(64 * (Array.isArray(key) ? key.length : 1));
    return n;
  }
  override sync(): Promise<void> {
    return this.busy;
  }
  /** When a message sent now is taken: after the write under way. */
  async deliver(f: () => void): Promise<number> {
    const sent = performance.now();
    await this.busy;
    f();
    return performance.now() - sent;
  }
}

// Was a bug (ec852nfj, 15 December: 654 texts, 21 MB): at a version with 100 entries in its log, the room wrote its
// whole state as a snapshot in one write, inside the version's call. The object took nothing else for 17.9 s, and
// twice it ran out of memory and was reset.
test("a version of a 21 MB document leaves the room answering its tabs while its history becomes a snapshot", async () => {
  const s = new Gated();
  const page = "<p>" + "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(560) + "</p>\n";
  for (let i = 0; i < 654; i++) await s.put(KEYS.file + `notes/${i}.html`, new TextEncoder().encode(page));
  await s.put(KEYS.file + "index.html", new TextEncoder().encode("<p></p>"));
  const journal = new Journal(s, { logEntries: 500, logBytes: 1 << 20, cutEntries: 2, cutBytes: 64 << 10 });
  const a = await open(s, { journal });
  const state = journal.size.snapshotBytes;
  expect(state).toBeGreaterThan(20e6);
  a.text().insert(3, "one ");
  await until(a.written);
  a.text().insert(3, "two ");
  await until(a.written);

  // Writing costs 50 ms a MB from here: the snapshot, about 1 s.
  s.msPerMB = 50;
  s.biggest = 0;
  const started = performance.now();
  let cut = 0;
  const settled = Effect.runPromise(a.room.settle).then(() => (cut = performance.now() - started));
  // A tab types a letter every 10 ms, until the version is cut and the snapshot is the history's.
  const typing = 10;
  const waits: number[] = [];
  while (!cut || journal.size.snapshotBytes == state) {
    waits.push(await s.deliver(() => a.text().insert(3, "x")));
    await new Promise((r) => setTimeout(r, typing));
  }
  await settled;
  // The version's call doesn't wait for the snapshot; each message waits for one part at most, never the whole state.
  expect(cut).toBeLessThan(300);
  expect(Math.max(...waits)).toBeLessThan(300);
  expect(s.biggest).toBeLessThanOrEqual(PART + 4096);
  s.msPerMB = 0;
  const want = a.room.text("index.html");
  expect(want).toStartWith("<p>x");
  await a.close();
  const b = await open(s);
  expect(await read(b.room, "index.html")).toBe(want);
  expect(await read(b.room, "notes/653.html")).toBe(page);
  await b.close();
}, 30_000);

test("a snapshot written while a write goes on takes no key that a compaction stopped half way left", async () => {
  const s = new MemoryStorage();
  const enc = (t: string) => new TextEncoder().encode(t);
  const a = new Journal(s);
  await a.load();
  await a.commit({ update: enc("one"), files: {}, remove: [], unwritten: [] });
  await a.compact(enc("snap one"));
  // Stopped after the next snapshot's part, before its head: the part is stale.
  await s.put("room/s/000000000002/0000-0001", enc("half"));
  const b = new Journal(s);
  await b.load();
  // The write deletes the stale part while the compaction writes its own.
  const compacted = b.compact(enc("snap two"));
  await b.commit({ update: enc("two"), files: {}, remove: [], unwritten: [] });
  await compacted;
  expect(await new Journal(s).load()).toMatchObject({ updates: [enc("snap two"), enc("two")] });
});

// Per-text storage (projects/version-cut-stall, the 18:45Z design): each text's history is a journal of its own,
// `text/<id>/`, beside the tree's. A write that changes one text writes that text's entry only; a write that changes
// several writes each one's, in one transaction; a compaction of one rewrites that one only.
test("journals under one prefix: a write to one text writes its own entry, a compaction its own keys, and each loads its own history", async () => {
  const storage = new Shaky();
  const docs = { tree: new Y.Doc(), a: new Y.Doc(), b: new Y.Doc() };
  const tree = new Journal(storage, undefined, "tree/");
  const a = new Journal(storage, undefined, "text/a/"),
    b = new Journal(storage, undefined, "text/b/");
  const big = "x".repeat(200_000);
  docs.b.getText("text").insert(0, big);
  await Journal.commitAll(storage, [[b, Y.encodeStateAsUpdate(docs.b)]]);
  // One write of the tree and of a's text, together.
  const since = (d: Y.Doc, f: () => void) => {
    const sv = Y.encodeStateVector(d);
    f();
    return Y.encodeStateAsUpdate(d, sv);
  };
  const tu = since(docs.tree, () => docs.tree.getMap("paths").set("a", "index.html"));
  const au = since(docs.a, () => docs.a.getText("text").insert(0, "<h1>Hi</h1>"));
  // Stopped at its put (one transaction), it has written neither entry; tried again, both.
  const entries = async () => [
    (await tree.load())?.updates.length ?? 0,
    (await Journal.loadEach(storage, "text/")).get("a")?.updates.length ?? 0,
  ];
  storage.failPut = () => true;
  await expect(
    Journal.commitAll(storage, [
      [tree, tu],
      [a, au],
    ])
  ).rejects.toThrow();
  storage.failPut = null;
  expect(await entries()).toEqual([0, 0]);
  storage.puts = [];
  await Journal.commitAll(storage, [
    [tree, tu],
    [a, au],
  ]);
  expect(await entries()).toEqual([1, 1]);
  expect(storage.puts.every((k) => k.startsWith("tree/u/") || k.startsWith("text/a/u/"))).toBe(true);
  // A change of a's text alone writes a's entry alone: its bytes, not b's 200 KB.
  storage.puts = [];
  const au2 = since(docs.a, () => docs.a.getText("text").insert(4, "!"));
  await Journal.commitAll(storage, [[a, au2]]);
  expect(storage.puts.every((k) => k.startsWith("text/a/u/"))).toBe(true);
  const written = [...(await storage.list<Uint8Array>({ prefix: "text/a/" })).values()].reduce((n, v) => n + v.length, 0);
  expect(written).toBeLessThan(1000);
  // A compaction of a's journal writes and deletes a's keys only.
  const before = await storage.list({ prefix: "text/b/" });
  await a.compact(Y.encodeStateAsUpdate(docs.a));
  expect([...(await storage.list({ prefix: "text/b/" })).keys()]).toEqual([...before.keys()]);
  // Each loads its own history: from one list of text/, and the tree's from its own.
  const each = await Journal.loadEach(storage, "text/");
  const textOf = (updates: Uint8Array[]) => {
    const d = new Y.Doc();
    for (const u of updates) Y.applyUpdate(d, u);
    return d.getText("text").toString();
  };
  expect([...each.keys()].sort()).toEqual(["a", "b"]);
  expect(textOf(each.get("a")!.updates)).toBe("<h1>!Hi</h1>");
  expect(textOf(each.get("b")!.updates)).toBe(big);
  const t = new Y.Doc();
  for (const u of (await new Journal(storage, undefined, "tree/").load())!.updates) Y.applyUpdate(t, u);
  expect(t.getMap("paths").get("a")).toBe("index.html");
  // And the room's journal (room/) sees none of them.
  expect(await new Journal(storage).load()).toBeNull();
});

test("a commit that storage makes durable only after 250 ms or more is logged with its size, and the room doesn't wait for it", async () => {
  let durable = () => {};
  class Slow extends MemoryStorage {
    override sync() {
      return new Promise<void>((r) => (durable = r));
    }
  }
  const lines: string[] = [];
  const store = stateStoreOf(new Slow(), { log: (l) => lines.push(l) });
  const commit = (text: string) =>
    Effect.runPromise(store.commit({ updates: new Map([["", new Uint8Array(10)]]), write: [["a.html", text]], remove: [], unwritten: [] }));
  try {
    setSystemTime(new Date("2026-12-15T20:00:00Z"));
    await commit("fast");
    setSystemTime(new Date("2026-12-15T20:00:00.249Z"));
    durable();
    await tick();
    expect(lines).toEqual([]);
    setSystemTime(new Date("2026-12-15T20:00:10Z"));
    await commit("slow");
    setSystemTime(new Date("2026-12-15T20:00:13.5Z"));
    durable();
    await tick();
    expect(lines).toEqual(["  commit of 14 B: durable 3500 ms"]);
  } finally {
    setSystemTime();
  }
});
