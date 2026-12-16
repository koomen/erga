// The migration of a document saved as one doc to a doc per text (document/store/storage.ts, stateStoreOf; content.ts,
// migrate), as its room loads it. The document is real-shaped: four files (one for editors only), two versions, a
// comment, an edit in the journal that its file lacks, and a tab that typed off the network with its replica kept in
// the browser. Storage stops at each of the migration's writes in turn (a crash), and the room that loads next has
// the same texts, the comment on the same words and the same versions; the tab's words arrive one time. A tab or a
// bridge of the layout before is refused, and nothing of its history puts the old shape back.

import { afterAll, beforeAll, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Y from "yjs";
import { ChangeSet } from "@codemirror/state";
import { anchorFromJSON, anchorOf, anchorToJSON, resolveAnchor, type AnchorJSON } from "../../../contracts/page/anchors";
import { Decoder, MSG_SYNC, roomMessage, writeUpdate } from "../../../contracts/room/yjs";
import { encodeStart, type StartPart } from "../../../contracts/room/socket";
import { CommentTables, type FileNames, type Thread } from "../../../document/api/comments";
import { Versions } from "../../../document/history/versions";
import { applyDocs, DocSet, idAt, pathOf, readDocs, texts, textAt } from "../../../document/model/content";
import { Room, type Connection } from "../../../document/room/room";
import { FileStore, fileStoreOf, Journal, KEYS, kvOf, StateStore, stateStoreOf, textPrefix } from "../../../document/store/storage";
import { Collab } from "../../../page-runtime/room/collab";
import { readKept } from "../../../page-runtime/room/kept";
import { createFakeIndexedDB } from "../../helpers/fake-indexeddb";
import { connect, participant } from "../../helpers/join-local";
import { objectSql } from "../../helpers/memory-sql";
import { loadAll, MemoryStorage, savedSet } from "../../helpers/memory-store";
import { until } from "../../helpers/until";

const PAGE = "index.html",
  PLAN = "editors-only/plan.md";
const QUOTE = "Bring boots";
const START: Record<string, string> = {
  [PAGE]: "<body>\n<p>West: Bring boots.</p>\n<p>East: Bring boots.</p>\n</body>\n",
  "notes.md": "# Notes\n",
  [PLAN]: "# Plan\nOnly editors read this.\n",
  "style.css": "p { color: navy; }\n",
};
const OFFLINE = "<p>Typed off the network.</p>\n";
/** The name the page keeps its replica under. */
const KEPT = "migrating-page";
const ada = participant("ada"),
  bo = participant("bo");
const run = <A>(e: Effect.Effect<A, unknown>) => Effect.runPromise(e);
const bytes = (s: string) => new TextEncoder().encode(s);

/** Storage that stops at its `at`-th write (a put or a delete, each one transaction), before it: a crash there. */
class Crashing extends MemoryStorage {
  writes = 0;
  constructor(
    data: Map<string, unknown>,
    public at = Infinity
  ) {
    super();
    for (const [k, v] of data) this.data.set(k, v);
  }
  step(): void {
    if (++this.writes == this.at) throw new Error(`the storage stopped at its write ${this.at}`);
  }
  override async put(key: any, value?: any): Promise<void> {
    this.step();
    return super.put(key, value);
  }
  override async delete(key: any): Promise<any> {
    this.step();
    return super.delete(key);
  }
}

/** A room on `storage` (`split`: false, the layout before); `migrated`: where a migration moves the comments. */
async function roomOn(storage: MemoryStorage, opts: Parameters<typeof stateStoreOf>[1] & { fileDelay?: number } = {}) {
  const scope = Effect.runSync(Scope.make());
  const room = await run(
    Room.make({ writeDelay: 2, fileDelay: opts.fileDelay ?? 60_000 }).pipe(
      Effect.provideService(FileStore, fileStoreOf(storage, { touch: async () => {} })),
      Effect.provideService(StateStore, stateStoreOf(storage, opts)),
      Scope.provide(scope)
    )
  ).catch(async (e) => {
    await run(Scope.close(scope, Exit.void));
    throw e;
  });
  Socket.room = room;
  // (Each text as it is used: these tests read them all.)
  await loadAll(room);
  return { room, close: () => run(Scope.close(scope, Exit.void)) };
}

/** A page's socket on `Socket.room`. `carries` false: the network is down, and nothing the page sends arrives. */
class Socket {
  static room: Room;
  readyState: number = WebSocket.OPEN;
  early: ArrayBuffer[] = [];
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  carries = true;
  private conn: Connection;
  constructor() {
    this.conn = connect(Socket.room, ada, (m) => {
      const data = m.slice().buffer;
      if (!this.carries) return;
      if (this.onmessage) queueMicrotask(() => this.onmessage?.({ data }));
      else this.early.push(data);
    });
  }
  send(m: Uint8Array | string): void {
    if (typeof m != "string" && this.carries) queueMicrotask(() => this.conn.receive(m));
  }
  close(): void {}
}

/** A page whose replica the browser keeps ("page"): on a socket that is open, with the start's answer (none: nothing). */
function page(start: ArrayBuffer | null = null) {
  const socket = new Socket();
  const collab = new Collab({
    onEvent: () => {},
    onRemote: () => {},
    onFiles: () => {},
    onPresence: () => {},
    onStatus: () => {},
    onStale: () => {},
    url: () => "ws://room/",
    early: socket as unknown as WebSocket,
    start: Promise.resolve(start),
    keep: KEPT,
  });
  collab.join(ada.author, PAGE, null);
  return { collab, socket };
}

const g = globalThis as Record<string, unknown>;
const idb = createFakeIndexedDB();
const real = { WebSocket: g.WebSocket, window: g.window, document: g.document, indexedDB: g.indexedDB };
beforeAll(() => {
  Object.assign(Socket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  Object.assign(g, {
    WebSocket: Socket,
    window: globalThis,
    document: { hidden: false, hasFocus: () => true, addEventListener() {}, removeEventListener() {} },
    indexedDB: idb.indexedDB,
  });
});
afterAll(() => {
  // (The page's database lets go of this one: kept.ts opens it once for the process.)
  idb.resetKeptConnection();
  for (const [k, v] of Object.entries(real)) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
});

/**
 * A document as the layout before left it, stopped (the object evicted) with an edit in its journal that its file
 * lacks: its storage, its comment's anchor, its files' ids, its epoch and texts, and its storage's versions.
 */
async function before() {
  const storage = new MemoryStorage();
  for (const [path, text] of Object.entries(START)) await storage.put(KEYS.file + path, bytes(text));
  const { room } = await roomOn(storage, { split: false, fileDelay: 300 });
  expect(room.doc.split).toBe(false);
  const ids = Object.fromEntries(room.paths().map((p) => [p, idAt(room.doc, p)!]));
  const all = () => new Map(texts(room.doc).map(([p, t]) => [p, bytes(t.toString())]));
  const versions = new Versions(kvOf(storage));
  await run(versions.cut(all(), PAGE, ["ada"], "The first version", [], [], ids));
  room.as(ada, () => textAt(room.doc, PAGE)!.insert(START[PAGE].indexOf("</body>"), "<p>North: dry.</p>\n"));
  await run(versions.cut(all(), PAGE, ["ada"], "North is dry", [], [], ids));

  // Ada's comment on the second "Bring boots"; then Bo's edit before it, which moves it.
  const text = textAt(room.doc, PAGE)!;
  const from = text.toString().lastIndexOf(QUOTE);
  const anchor = anchorToJSON(anchorOf(text, from, from + QUOTE.length)!);
  room.as(bo, () => text.insert("<body>\n".length, "<p>South: wet.</p>\n"));

  // Ada's page, whose replica the browser keeps: it syncs and hears that the files hold the page, then the network
  // goes, and she types.
  const { collab, socket } = page();
  await collab.ready();
  const base = () => textAt((collab as unknown as { base: DocSet }).base, PAGE)?.toString();
  await until(() => base() == text.toString());
  socket.carries = false;
  const at = collab.current().indexOf("</body>");
  collab.push(ChangeSet.of({ from: at, insert: OFFLINE }, collab.current().length));
  await until(async () => {
    const k = await readKept(KEPT);
    const kept = new DocSet();
    if (k) applyDocs(kept, readDocs(k.update));
    return !!textAt(kept, PAGE)?.toString().includes(OFFLINE);
  });
  // The page goes (its tab closed): what its files held, as it knew, is kept beside the replica.
  globalThis.dispatchEvent(new Event("pagehide"));
  await until(async () => !!(await readKept(KEPT))?.baseHashes?.[PAGE]);
  collab.close();

  // Bo's last edit: in the journal, not yet in its file. The object is evicted then.
  room.as(bo, () => textAt(room.doc, "notes.md")!.insert(8, "Bring a map.\n"));
  await until(async () => {
    const kept = new Y.Doc();
    for (const u of (await new Journal(storage, undefined, KEYS.room).load())?.updates ?? []) Y.applyUpdate(kept, u);
    return kept.getMap<Y.Text>("files").get(ids["notes.md"])?.toString().includes("Bring a map") ?? false;
  });
  const stopped = new Map(storage.data);
  const want = Object.fromEntries(texts(room.doc).map(([p, t]) => [p, t.toString()]));
  expect(want[PAGE]).not.toContain("Typed off the network");
  expect(new TextDecoder().decode(stopped.get(KEYS.file + "notes.md") as Uint8Array)).toBe(START["notes.md"]);
  expect(stopped.get(KEYS.roomUnwritten)).toEqual(expect.arrayContaining(["notes.md"]));
  return { stopped, anchor, ids, epoch: room.epoch, want, versions: [...stopped].filter(([k]) => k.startsWith("versions/")) };
}

/** Ada's comment, as the comments' table held it before the migration (by its file's id). */
function commented(anchor: AnchorJSON, ids: Record<string, string>) {
  const tables = new CommentTables(objectSql());
  const names: FileNames = { idAt: (p) => ids[p], pathOf: (id) => Object.keys(ids).find((p) => ids[p] == id) };
  tables.run({ op: "add", page: PAGE, anchor, text: "Still flooded?", by: "ada" }, names);
  return tables;
}

test("a migration stopped at any of its writes leaves a document that loads with the same texts, the comment on its words and the same versions; a kept tab's words arrive once", async () => {
  const old = await before();
  const names = (room: Room): FileNames => ({ idAt: (p) => idAt(room.doc, p), pathOf: (id) => pathOf(room.doc, id) });
  let stops = 0;
  for (let at = 1; ; at++) {
    const storage = new Crashing(old.stopped, at);
    const tables = commented(old.anchor, old.ids);
    const migrated = (move: (id: string, pos: Uint8Array) => Uint8Array | null) => {
      storage.step();
      tables.reanchor(move);
    };
    const first = await roomOn(storage, { migrated }).catch(() => null);
    if (first) await first.close();
    else stops++;
    storage.at = Infinity;
    const { room, close } = first ? await roomOn(storage) : await roomOn(storage, { migrated });
    try {
      expect([room.doc.split, room.epoch]).toEqual([true, `${old.epoch}~docs`]);
      expect(Object.fromEntries(texts(room.doc).map(([p, t]) => [p, t.toString()]))).toEqual(old.want);
      expect(room.paths().map((p) => idAt(room.doc, p))).toEqual(
        Object.values(old.ids).sort((a, b) => pathOf(room.doc, a)!.localeCompare(pathOf(room.doc, b)!))
      );
      // The comment: on the second "Bring boots", by its positions (the quote is not searched for).
      const thread = (tables.run({ op: "list", page: PAGE }, names(room)) as { threads: Thread[] }).threads[0];
      const r = resolveAnchor(textAt(room.doc, PAGE)!, anchorFromJSON(thread.anchor!));
      expect(r.kind == "found" && { from: r.from, renewed: r.anchor != null }).toEqual({
        from: old.want[PAGE].lastIndexOf(QUOTE),
        renewed: false,
      });
      // The versions, as they were.
      expect([...storage.data].filter(([k]) => k.startsWith("versions/"))).toEqual(old.versions);
      const list = await run(new Versions(kvOf(storage)).list());
      expect(list.versions.map((v) => v.description)).toEqual(["North is dry", "The first version"]);
      expect(new TextDecoder().decode((await run(new Versions(kvOf(storage)).files(list.versions[0]))).get(PAGE))).toContain("North: dry");
      // No key of the layout before is left, and the layout's key says what storage holds.
      expect([...storage.data.keys()].filter((k) => k.startsWith(KEYS.room))).toEqual([]);
      expect([storage.data.get(KEYS.layout), storage.data.has(KEYS.migrating)]).toEqual([2, false]);
    } finally {
      await close();
    }
    if (first) {
      // The last run: nothing stopped it. Each write before was a stop that the next load got over.
      expect(stops).toBe(at - 1);
      expect(stops).toBeGreaterThanOrEqual(Object.keys(START).length + 3);
      // Ada's page loads again, from what the browser kept of the history before: her words go in, one time.
      const next = await roomOn(storage);
      // (Its start's answer: the room's hello and state, as /api/start gives them.)
      const parts = [...next.room.doc.all()].map(([key, d]): StartPart => [key, Y.encodeStateAsUpdate(d)]);
      const { collab } = page(encodeStart({ type: "hello", epoch: next.room.epoch }, ...parts).slice().buffer);
      await collab.ready();
      await until(() => next.room.text(PAGE)?.includes("Typed off the network") ?? false);
      expect(next.room.text(PAGE)!.split("Typed off the network").length).toBe(2);
      expect(next.room.text("notes.md")).toBe(old.want["notes.md"]);
      collab.close();
      await next.close();
      break;
    }
  }
});

// The start's answer as a bridge of the layout before reads it (contracts/room/socket.ts, decodeStart, before the docs).
function startBefore(answer: Uint8Array) {
  const d = new Decoder(answer);
  JSON.parse(d.readString());
  if (d.readBytes().length) throw new Error("Not a start answer of this version");
  return d;
}

test("a tab or a bridge of the layout before is refused by the migrated document, and its history never puts the old shape back", async () => {
  const old = await before();
  const storage = new MemoryStorage();
  for (const [k, v] of old.stopped) storage.data.set(k, v);
  const { room, close } = await roomOn(storage);
  try {
    // A socket that names the history before (a tab's, or a bridge's): refused.
    expect(room.connect(ada, () => {}, { epoch: old.epoch })).toBeNull();
    // A bridge before this change fails its start, and tries again later: the version after the hello is the new one's.
    expect(() => startBefore(encodeStart({ epoch: room.epoch }, ["", Y.encodeStateAsUpdate(room.doc.tree)]))).toThrow(
      "Not a start answer of this version"
    );

    // Worst of all: a tab with the whole history before, on a socket that names none, sends it all.
    const was = new MemoryStorage();
    for (const [k, v] of old.stopped) was.data.set(k, v);
    const tree = new Y.Doc();
    for (const u of (await new Journal(was, undefined, KEYS.room).load())!.updates) Y.applyUpdate(tree, u);
    expect(tree.getMap("files").size).toBe(Object.keys(START).length);
    const conn = room.connect(ada, () => {})!;
    conn.receive(roomMessage(MSG_SYNC, (e) => writeUpdate(e, Y.encodeStateAsUpdate(tree))));
    // The tree keeps no text, and every text is as it was.
    expect([...room.doc.tree.getMap("files").values()].every((v) => v === true)).toBe(true);
    expect(Object.fromEntries(texts(room.doc).map(([p, t]) => [p, t.toString()]))).toEqual(old.want);
    await until(() => room.saved);
  } finally {
    await close();
  }
  const saved = await savedSet(storage);
  expect([...saved.tree.getMap("files").values()].every((v) => v === true)).toBe(true);
  expect(Object.fromEntries(texts(saved).map(([p, t]) => [p, t.toString()]))).toEqual(old.want);
});

// A Durable Object that runs out of memory as it migrates dies there: what it wrote stays, the rest never runs. Its
// next load migrates again from the old journal, whole, and the one after it loads split: no load migrates twice.
test("a migration that runs out of memory at its Nth text: the next load migrates from the old journal, and the one after loads split", async () => {
  const page = (i: number) => `<p>Page ${i}: ${"words ".repeat(50)}</p>\n`;
  const base = new MemoryStorage();
  for (let i = 0; i < 20; i++) await base.put(KEYS.file + `p/${String(i).padStart(2, "0")}.html`, bytes(page(i)));
  const made = await roomOn(base, { split: false, fileDelay: 2 });
  made.room.as(ada, () => textAt(made.room.doc, "p/07.html")!.insert(0, "<p>Ada was here.</p>\n"));
  const want = Object.fromEntries(texts(made.room.doc).map(([p, t]) => [p, t.toString()]));
  const ids = made.room
    .paths()
    .map((p) => idAt(made.room.doc, p)!)
    .sort();
  await made.close();
  for (const n of [0, 9, 19]) {
    const storage = new MemoryStorage();
    for (const [k, v] of base.data) storage.data.set(k, v);
    // (The isolate's death, at the Nth text's write: an error that no code of the room catches.)
    const put = storage.put.bind(storage);
    let dead = false;
    storage.put = (async (key: any, value?: any) => {
      const keys = typeof key == "string" ? [key] : Object.keys(key);
      if (!dead && keys.some((k) => k.startsWith(textPrefix(ids[n])))) {
        dead = true;
        throw new RangeError("Out of memory");
      }
      return put(key, value);
    }) as typeof storage.put;
    expect(
      await roomOn(storage).then(
        () => "opened",
        (e: Error) => e.message
      )
    ).toContain("Out of memory");
    // What it left: the old journal whole, and no layout's key (the tree was never written).
    expect([storage.data.has(KEYS.layout), [...storage.data.keys()].some((k) => k.startsWith(KEYS.room))]).toEqual([false, true]);
    for (const migrates of [true, false]) {
      const lines: string[] = [];
      const { room, close } = await roomOn(storage, { log: (l) => lines.push(l) });
      expect(room.doc.split).toBe(true);
      expect(Object.fromEntries(texts(room.doc).map(([p, t]) => [p, t.toString()]))).toEqual(want);
      expect(lines.some((l) => l.includes("a doc per text now"))).toBe(migrates);
      expect([...storage.data.keys()].filter((k) => k.startsWith(KEYS.room))).toEqual([]);
      await close();
    }
  }
});
