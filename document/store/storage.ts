// What a document keeps between runs, as the small interface the document
// needs: values by key (its files, its folders, its record, the room's Yjs
// state, its versions), listed by prefix and in order, and one alarm (when
// an unedited document expires). A Durable Object's storage is one as it is
// (worker/objects/document.ts); MemoryStorage is one for the tests, and
// a folder on disk is one in local development (dev/).
//
// The room's history is a journal under `room/` (see `Journal`): a snapshot
// of the whole Yjs state, cut into parts of at most PART bytes, and a log of
// the updates since, one entry per write. It uses the same key-value
// storage as everything else (in a SQLite-backed Durable Object, one row per
// key), so a document's storage is still one list of keys: local development keeps it beside a folder on
// disk, and the tests keep it in memory.

import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { isBlobRef, OBJECT_MAX, storeBlob, type BlobRef, type BlobStore } from "./blobs.ts";
import * as Y from "yjs";
import { migrate } from "../model/content.ts";

/** Storage failed: a file couldn't be listed, read or written. */
export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", { message: Schema.String }) {}

/** A storage call's failure, as a StoreError. */
const storeError = (e: unknown) => (e instanceof StoreError ? e : new StoreError({ message: e instanceof Error ? e.message : String(e) }));
/** A call to the document's storage (or to the directory, the blob store: Promise-based, from outside), its failure a StoreError. */
export const io = <A>(f: () => Promise<A>) => Effect.tryPromise({ try: f, catch: storeError });

/** Asked of a document that doesn't exist (not made yet, or deleted). */
export class NoSuchDocument extends Schema.TaggedError<NoSuchDocument>()("NoSuchDocument", { message: Schema.String }) {}

/**
 * Where a room's files live: a Durable Object's storage, or a folder on disk
 * (local development). The folder operations are optional: a store without
 * them keeps no folders of its own (the room's are then only in its state)
 * and can't delete or copy files.
 */
export class FileStore extends Context.Service<
  FileStore,
  {
    /** Every file's path, relative, "/"-separated. */
    readonly list: Effect.Effect<string[], StoreError>;
    /** A file's bytes, or null if it doesn't exist. */
    readonly read: (path: string) => Effect.Effect<Uint8Array | null, StoreError>;
    readonly write: (path: string, text: string) => Effect.Effect<void, StoreError>;
    /** Writes a file that isn't text (an image moved elsewhere). */
    readonly writeBytes?: (path: string, bytes: Uint8Array) => Effect.Effect<void, StoreError>;
    /** Deletes a file (nothing if it isn't there). */
    readonly remove?: (path: string) => Effect.Effect<void, StoreError>;
    /** Every folder made as one, empty ones included (folders holding files may be left out). */
    readonly folders?: Effect.Effect<string[], StoreError>;
    /** Makes a folder (and those it's in). */
    readonly mkdir?: (path: string) => Effect.Effect<void, StoreError>;
    /** Deletes a folder and whatever is still in it. */
    readonly rmdir?: (path: string) => Effect.Effect<void, StoreError>;
    /** A file kept as a blob: its ref; null for any other (document/store/blobs.ts). Absent: the store keeps no blobs. */
    readonly ref?: (path: string) => Effect.Effect<BlobRef | null, StoreError>;
    /** Makes a file the blob `ref`, whose bytes the blob store has. */
    readonly putBlob?: (path: string, ref: BlobRef) => Effect.Effect<void, StoreError>;
    /** Copies a file to another path, a blob by its ref (no bytes read); false if there's no such file. */
    readonly copy?: (from: string, to: string) => Effect.Effect<boolean, StoreError>;
    /** What storage knows of its files beyond their bytes: a blob's size, hash and time, a text file's last write. */
    readonly stats?: Effect.Effect<Map<string, { size?: number; at?: number; hash?: string }>, StoreError>;
  }
>()("erga/FileStore") {}

/** What a room saved: each doc's history (a snapshot, then the updates after it, in order). */
export interface Saved {
  /** By the doc's key (document/model/content.ts, DocSet): "" the tree, else a text's file id. A split one's: the tree's alone (each text loads as it is used: `loadText`). */
  docs: Map<string, Uint8Array[]>;
  /** Whether each text has a doc (and a journal) of its own. */
  split: boolean;
  /** Storage's files may differ from the history (changed while the room was closed): read and merge each one. */
  reconcile: boolean;
  /** Files whose latest text storage doesn't have yet: the room writes them. */
  unwritten: string[];
  /** Each file's id by its path, as the last write that changed the tree said: a room that can't read its history gives its files these again. */
  ids?: Record<string, string>;
}

/** One write: each doc's Yjs update since the last one (by its key), the text files written with it, and the files deleted. */
export interface Commit {
  updates: Map<string, Uint8Array>;
  write: [path: string, text: string][];
  remove: string[];
  /** Files whose latest text storage still lacks after this commit (written later). */
  unwritten: string[];
  /** Each file's id by its path, when the tree changed since the commit before. */
  ids?: Record<string, string>;
}

/**
 * How the room keeps its history between runs (the journal in a Durable
 * Object's storage, document/store/storage.ts), and writes its files with it.
 */
export class StateStore extends Context.Service<
  StateStore,
  {
    /** The saved history, or null if there's none. */
    readonly load: Effect.Effect<Saved | null, StoreError>;
    /**
     * A split document's text's history (its journal: one list of storage), as the room first uses it: its journal
     * then takes the text's writes. `peek`: only read, for a walk (the journal of a text that is not held is unused).
     */
    readonly loadText: (id: string, peek?: boolean) => Effect.Effect<Uint8Array[], StoreError>;
    /** Writes one commit: in one transaction where storage has them. */
    readonly commit: (c: Commit) => Effect.Effect<void, StoreError>;
    /**
     * Makes each doc's whole state (`state(key)`, asked only if needed; null: that doc is skipped) its journal's snapshot
     * in place of its log, if `when` calls for it: "log" when the log is long, "cut" (a version) when it's long for the
     * snapshot, "always".
     * `keys`: every doc the room holds. Whether it did, for any.
     */
    readonly compact: (
      state: (key: string) => Uint8Array | null,
      when: "log" | "cut" | "always",
      keys: Iterable<string>
    ) => Effect.Effect<boolean, StoreError>;
    /** Whether the history loaded (or, with none, a new one) has a doc for each text (document/model/content.ts, DocSet). */
    readonly split: () => boolean;
    /** Its files may be written after the journal (lazily): it keeps the history, and nothing else changes them. */
    readonly lazyFiles: boolean;
  }
>()("erga/StateStore") {
  /** No saved history: every run starts a new epoch from the files, written through the FileStore at every write. */
  static readonly none = Layer.effect(
    StateStore,
    Effect.gen(function* () {
      const files = yield* FileStore;
      return StateStore.of({
        load: Effect.succeed(null),
        loadText: () => Effect.succeed([]),
        commit: (c) =>
          Effect.gen(function* () {
            for (const [path, text] of c.write) yield* files.write(path, text);
            if (files.remove) for (const path of c.remove) yield* files.remove(path);
          }),
        compact: () => Effect.succeed(false),
        split: () => false,
        lazyFiles: false,
      });
    })
  );
}

/** The storage a document's versions live in: Durable Object storage's shape (get and put of many keys at once). */
export interface KV {
  get<T>(key: string): Promise<T | undefined>;
  get<T>(keys: string[]): Promise<Map<string, T>>;
  put(entries: Record<string, unknown>): Promise<void>;
}

export interface Storage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  put<T>(key: string, value: T): Promise<void>;
  put<T>(entries: Record<string, T>): Promise<void>;
  /** Whether the key was there. */
  delete(key: string): Promise<boolean>;
  /** How many were there. */
  delete(keys: string[]): Promise<number>;
  /** Entries in key order: those with the prefix, after `startAfter`, at most `limit` of them. */
  list<T = unknown>(options?: { prefix?: string; startAfter?: string; limit?: number }): Promise<Map<string, T>>;
  /** Every entry goes; the alarm stays. */
  deleteAll(): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
  /** Resolves once every write asked for before it is durable (a Durable Object holds its messages out until then). */
  sync(): Promise<void>;
}

/**
 * Storage keys: a file's bytes, a file kept as a blob (its BlobRef: the
 * bytes are in the blob store, document/store/blobs.ts), when a text file was
 * last written (ms: TimeIndex; a blob's time is in its ref), a folder made as one
 * (empty ones too), what the document is, the room's journal and the files
 * whose latest text storage doesn't have yet (in it) with the files' ids, and a write that waits for its bytes (waits.ts).
 *
 * A file with a ref is a blob: its bytes are only in the blob store (a
 * `files/` value an older server left beside the ref is never read). A file
 * without one is its `files/` value.
 */
export const KEYS = {
  file: "files/",
  ref: "refs/",
  at: "at/",
  dir: "folders/",
  meta: "info",
  /** A document saved as one doc, before its migration (stateStoreOf): its journal. */
  room: "room/",
  /** Its files whose latest text storage doesn't have yet: read where a closed document's file is (host.ts). */
  roomUnwritten: "room/unwritten",
  /** The tree's journal (document/model/content.ts, DocSet), and each text's under its id. */
  tree: "tree/",
  text: "text/",
  unwritten: "tree/unwritten",
  ids: "tree/ids",
  /** Put with the migrated tree's first entry, or a new document's first write: its history is under tree/ and text/. */
  layout: "tree/layout",
  /** Put with the migrated tree's first entry, and taken out once the old journal (room/) is: a load that finds it takes out the rest. */
  migrating: "tree/migrating",
  wait: "waits/",
} as const;

/**
 * Which files have a ref (KEYS.ref), as the file store and the room's
 * writes share it: a text written over a blob drops the blob's ref, so a
 * ref is never stale. Read once, as the room opens.
 */
export class RefIndex {
  private paths: Promise<Set<string>> | null = null;
  constructor(private storage: Storage) {}
  /** Read at the first use (a room that only opens reads nothing more). */
  load(): Promise<Set<string>> {
    return (this.paths ??= this.storage
      .list({ prefix: KEYS.ref })
      .then((m) => new Set([...m.keys()].map((k) => k.slice(KEYS.ref.length)))));
  }
  async has(path: string): Promise<boolean> {
    return (await this.load()).has(path);
  }
  async add(path: string): Promise<void> {
    (await this.load()).add(path);
  }
  async drop(path: string): Promise<boolean> {
    return (await this.load()).delete(path);
  }
  async all(): Promise<string[]> {
    return [...(await this.load())];
  }
}

/**
 * When each text file was last written (KEYS.at), as the room's writes keep
 * it: at most once a minute for each file (TIME_STEP), so a file someone
 * types in costs one more small write a minute, not one a keystroke.
 */
export class TimeIndex {
  private times: Promise<Map<string, number>> | null = null;
  constructor(private storage: Storage) {}
  load(): Promise<Map<string, number>> {
    return (this.times ??= this.storage
      .list<number>({ prefix: KEYS.at })
      .then((m) => new Map([...m].map(([k, v]) => [k.slice(KEYS.at.length), Number(v) || 0]))));
  }
  /** A file written at `now`: true if its time should be written (it's new, or a step old). */
  async written(path: string, now: number): Promise<boolean> {
    const times = await this.load();
    if (now - (times.get(path) ?? 0) < TIME_STEP) return false;
    times.set(path, now);
    return true;
  }
  /** Forgets a file's time; whether it had one. */
  async drop(path: string): Promise<boolean> {
    return (await this.load()).delete(path);
  }
}

/** A text file's time is written at most this often (ms). */
export const TIME_STEP = 60_000;

/**
 * The room's files in a Storage, as the FileStore it reads and writes:
 * `touch` runs for every change to them (the document is edited). With
 * `blobs`, a file that isn't text is a blob there (its ref here), and
 * `refs` is the index the room's writes share.
 */
export function fileStoreOf(
  storage: Storage,
  hooks: { touch: () => Promise<void> },
  opts: { blobs?: BlobStore; refs?: RefIndex; times?: TimeIndex } = {}
): FileStore["Service"] {
  const { file: FILE, ref: REF, at: AT, dir: DIR } = KEYS;
  const { blobs } = opts;
  const refs = opts.refs ?? new RefIndex(storage);
  const times = opts.times ?? new TimeIndex(storage);
  const refOf = async (path: string): Promise<BlobRef | null> => {
    if (!(await refs.has(path))) return null;
    const r = await storage.get<BlobRef>(REF + path);
    return isBlobRef(r) ? r : null;
  };
  /** Makes `path` the blob `ref`. */
  const putBlob = async (path: string, ref: BlobRef) => {
    await storage.put(REF + path, ref);
    await refs.add(path);
    await storage.delete(FILE + path);
    await hooks.touch();
  };
  /** Drops a file's ref (written as text now, or gone). */
  const dropRef = async (path: string) => {
    if (await refs.has(path)) {
      await storage.delete(REF + path);
      await refs.drop(path);
    }
  };
  return FileStore.of({
    list: io(async () => [
      ...new Set([...[...(await storage.list({ prefix: FILE })).keys()].map((k) => k.slice(FILE.length)), ...(await refs.all())]),
    ]),
    read: (path) =>
      io(async () => {
        const ref = await refOf(path);
        if (ref) return blobs ? await blobs.bytes(ref.hash) : null;
        return (await storage.get<Uint8Array>(FILE + path)) ?? null;
      }),
    write: (path, text) =>
      io(async () => {
        await storage.put(FILE + path, new TextEncoder().encode(text));
        await dropRef(path);
        await hooks.touch();
      }),
    writeBytes: (path, bytes) =>
      io(async () => {
        if (!blobs) {
          await Promise.all([storage.put(FILE + path, bytes), hooks.touch()]);
          return;
        }
        await putBlob(path, await Effect.runPromise(storeBlob(blobs, bytes)));
      }),
    remove: (path) =>
      io(async () => {
        const hadRef = await refs.has(path);
        const hadTime = (await times.load()).has(path);
        const keys = [FILE + path, ...(hadRef ? [REF + path] : []), ...(hadTime ? [AT + path] : [])];
        const removed = await storage.delete(keys);
        if (hadRef) await refs.drop(path);
        if (hadTime) await times.drop(path);
        if (removed > 0 || hadRef) await hooks.touch();
      }),
    stats: io(async () => {
      const [refMap, timeMap] = await Promise.all([storage.list<BlobRef>({ prefix: REF }), times.load()]);
      const out = new Map<string, { size?: number; at?: number; hash?: string }>();
      for (const [path, at] of timeMap) out.set(path, { at });
      for (const [key, ref] of refMap)
        if (isBlobRef(ref))
          out.set(key.slice(REF.length), { ...out.get(key.slice(REF.length)), size: ref.size, at: ref.at, hash: ref.hash });
      return out;
    }),
    ...(blobs
      ? {
          ref: (path: string) => io(() => refOf(path)),
          putBlob: (path: string, ref: BlobRef) => io(() => putBlob(path, ref)),
        }
      : {}),
    copy: (from, to) =>
      io(async () => {
        const ref = await refOf(from);
        if (ref) {
          await putBlob(to, ref);
          return true;
        }
        const bytes = await storage.get<Uint8Array>(FILE + from);
        if (!bytes) return false;
        await storage.put(FILE + to, bytes);
        await dropRef(to);
        await hooks.touch();
        return true;
      }),
    folders: io(async () => [...(await storage.list({ prefix: DIR })).keys()].map((k) => k.slice(DIR.length))),
    mkdir: (path) =>
      io(async () => {
        const all = path.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"));
        await storage.put(Object.fromEntries(all.map((d) => [DIR + d, true])));
        await hooks.touch();
      }),
    rmdir: (path) =>
      io(async () => {
        const inRefs = (await refs.all()).filter((p) => p.startsWith(path + "/"));
        const inTimes = [...(await times.load()).keys()].filter((p) => p.startsWith(path + "/"));
        const keys = [
          ...(await storage.list({ prefix: FILE + path + "/" })).keys(),
          ...inRefs.map((p) => REF + p),
          ...inTimes.map((p) => AT + p),
          ...(await storage.list({ prefix: DIR + path + "/" })).keys(),
          DIR + path,
        ];
        for (let i = 0; i < keys.length; i += BATCH) await storage.delete(keys.slice(i, i + BATCH));
        for (const p of inRefs) await refs.drop(p);
        for (const p of inTimes) await times.drop(p);
        await hooks.touch();
      }),
  });
}

// ---------------------------------------------------------------- the journal

/** The most bytes one stored value holds: a SQLite-backed Durable Object takes 2 MiB, so a part has room to spare. */
export const PART = 1 << 20;
/** A Durable Object's storage takes at most 128 keys in one put or delete. */
const BATCH = 128;

/** What KEYS.layout holds: the layout's number (the one before it, one doc under room/, had no key). */
const LAYOUT = 2;

/** Takes every key under `prefix` out of storage, a batch at a time. */
async function dropAll(storage: Storage, prefix: string): Promise<void> {
  for (;;) {
    const keys = [...(await storage.list({ prefix, limit: BATCH })).keys()];
    if (!keys.length) return;
    await storage.delete(keys);
    await storage.sync();
  }
}

/**
 * When the log becomes a snapshot. As the room writes ("log"): once it has
 * `logEntries` entries, or more bytes than the snapshot (and `logBytes`).
 * At a version ("cut"): sooner, `cutEntries`, or a quarter of the snapshot.
 */
export const COMPACT = { logEntries: 500, logBytes: 1 << 20, cutEntries: 100, cutBytes: 64 << 10 };

/**
 * Where a text's journal is: `text/<id>/`, its id escaped (an id from before files had ids is a path, with its "/").
 */
export const textPrefix = (id: string) => `${KEYS.text}${encodeURIComponent(id)}/`;

/** A part's key after its record's prefix: `<record>/<part>-<parts>`. */
const PART_KEY = /^(\d{12})\/(\d{4})-(\d{4})$/;
const pad = (n: number, width: number) => String(n).padStart(width, "0");

/** Which snapshot is the history's (`gen`, in `parts` parts, `bytes` long), and the last log entry it holds (`through`). */
interface Head {
  gen: number;
  parts: number;
  through: number;
  bytes: number;
}

/** A record (a snapshot, a log entry) as keys of at most PART bytes each, each part cut only as it is asked for. */
function* partsOf(record: string, bytes: Uint8Array): Generator<[string, Uint8Array]> {
  const count = Math.max(1, Math.ceil(bytes.length / PART));
  for (let i = 0; i < count; i++)
    yield [
      `${record}/${pad(i, 4)}-${pad(count, 4)}`,
      // A view on a bigger buffer would be stored with all of it: each part gets its own.
      count == 1 && bytes.byteOffset == 0 && bytes.byteLength == bytes.buffer.byteLength ? bytes : bytes.slice(i * PART, (i + 1) * PART),
    ];
}

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length == 1) return parts[0];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * Puts and deletes in one turn: a Durable Object's storage commits the
 * writes asked for in one turn as one transaction. `also`: more writes for
 * the same transaction (the document's record).
 * Trap: every put and delete is asked for before the first await. An await of other I/O between them (R2, D1, a
 * fetch) would split the transaction, and a commit across journals (commitAll) would no longer load all or none.
 */
async function writeAll(storage: Storage, put: Record<string, unknown>, del: string[], also?: () => Promise<void>): Promise<void> {
  const keys = Object.keys(put),
    work: Promise<unknown>[] = [];
  for (let i = 0; i < keys.length; i += BATCH) work.push(storage.put(Object.fromEntries(keys.slice(i, i + BATCH).map((k) => [k, put[k]]))));
  for (let i = 0; i < del.length; i += BATCH) work.push(storage.delete(del.slice(i, i + BATCH)));
  if (also) work.push(also());
  await Promise.all(work);
}

/**
 * One Yjs doc's history in a Storage, under its `prefix` (the room's: `room/`; a text's: `text/<id>/`): a snapshot and
 * the log after it.
 *
 *   <prefix>head                      which snapshot is current, and the last log entry it holds
 *   <prefix>s/<gen>/<part>-<parts>    the snapshot: the whole Yjs state, in parts
 *   <prefix>u/<seq>/<part>-<parts>    a log entry: one write's Yjs update (one part, unless it's huge)
 *   <prefix>unwritten                 the files whose latest text storage doesn't have yet (the tree's journal: room/ or tree/)
 *   <prefix>ids                       each file's id by its path (document/model/content.ts), as of the last change of the tree
 *
 * A write appends one entry, in the same transaction as the files it
 * writes, and as the entries of the other journals it changed (`commitAll`). A compaction writes the new snapshot's
 * parts, then the head that points at them, then deletes what they replace, its own keys only: stopped after any of
 * those steps, the history still loads whole (parts no head points at, and
 * entries the head already holds, are skipped and deleted later). Loading
 * is one list of the prefix (`loadEach`: one list for every journal under a prefix).
 */
export class Journal {
  private head: Head = { gen: 0, parts: 0, through: 0, bytes: 0 };
  /** The current snapshot's keys. */
  private snapKeys: string[] = [];
  /** The log after the snapshot: each entry's number, keys and size. */
  private log: { seq: number; keys: string[]; bytes: number }[] = [];
  private seq = 0;
  /** Keys a compaction left behind (stopped half way): deleted with the next write. */
  private stale: string[] = [];
  /** The unwritten files as stored. */
  private unwritten = "";

  private readonly HEAD: string;
  private readonly SNAP: string;
  private readonly LOG: string;

  constructor(
    private storage: Storage,
    readonly limits = COMPACT,
    /** Where its keys are: each ends with "/". */
    readonly prefix: string = KEYS.room
  ) {
    this.HEAD = prefix + "head";
    this.SNAP = prefix + "s/";
    this.LOG = prefix + "u/";
    this.tree = prefix == KEYS.room || prefix == KEYS.tree;
  }

  /** Whether it is the tree's journal (one doc's, room/; a split document's tree, tree/): it keeps the unwritten files and the ids. */
  private readonly tree: boolean;

  /**
   * The history, in order (the snapshot, then each log entry), and the files
   * storage doesn't have the latest text of; null if there's none.
   */
  async load(listed?: Map<string, unknown>): Promise<{ updates: Uint8Array[]; unwritten: string[]; ids?: Record<string, string> } | null> {
    const all = listed ?? (await this.storage.list<unknown>({ prefix: this.prefix }));
    return all.size ? this.from(all) : null;
  }

  /**
   * Every journal under `root` (`text/`: one for each id, at `text/<id>/`), each loaded, from one list of storage.
   * A journal whose keys are all stale loads with no updates.
   */
  static async loadEach(
    storage: Storage,
    root: string,
    limits = COMPACT
  ): Promise<Map<string, { journal: Journal; updates: Uint8Array[] }>> {
    const byId = new Map<string, Map<string, unknown>>();
    for (const [key, value] of await storage.list<unknown>({ prefix: root })) {
      const slash = key.indexOf("/", root.length);
      if (slash < 0) continue;
      const id = decodeURIComponent(key.slice(root.length, slash));
      const keys = byId.get(id) ?? new Map<string, unknown>();
      keys.set(key, value);
      byId.set(id, keys);
    }
    const out = new Map<string, { journal: Journal; updates: Uint8Array[] }>();
    for (const [id, keys] of byId) {
      const journal = new Journal(storage, limits, `${root}${encodeURIComponent(id)}/`);
      out.set(id, { journal, updates: journal.from(keys).updates });
    }
    return out;
  }

  /** Loads from the journal's keys, as listed. */
  private from(all: Map<string, unknown>): { updates: Uint8Array[]; unwritten: string[]; ids?: Record<string, string> } {
    const { HEAD, SNAP, LOG } = this;
    const head = (all.get(HEAD) as Head | undefined) ?? { gen: 0, parts: 0, through: 0, bytes: 0 };
    const snap: Uint8Array[] = [],
      snapKeys: string[] = [],
      stale: string[] = [];
    const entries = new Map<number, { parts: Uint8Array[]; keys: string[]; count: number }>();
    for (const [key, value] of all) {
      const record = key.startsWith(SNAP) ? SNAP : key.startsWith(LOG) ? LOG : null;
      if (!record) continue;
      const m = PART_KEY.exec(key.slice(record.length));
      if (!m) {
        stale.push(key);
        continue;
      }
      const [n, i, count] = [Number(m[1]), Number(m[2]), Number(m[3])];
      if (count == 0 || i >= count) {
        stale.push(key);
        continue;
      }
      if (record == SNAP) {
        if (n == head.gen && count == head.parts && !snap[i]) {
          snap[i] = value as Uint8Array;
          snapKeys.push(key);
        } else stale.push(key);
      } else if (n <= head.through) stale.push(key);
      else {
        const e = entries.get(n) ?? { parts: [], keys: [], count };
        if (e.count != count || e.parts[i]) {
          stale.push(key);
          continue;
        }
        e.parts[i] = value as Uint8Array;
        e.keys.push(key);
        entries.set(n, e);
      }
    }
    const missing = head.parts && Array.from({ length: head.parts }, (_, i) => snap[i]).some((p) => !p);
    if (missing) throw new Error(`the journal ${this.prefix}'s snapshot ${head.gen} is missing parts`);
    const updates = head.parts ? [concat(snap)] : [];
    const log: Journal["log"] = [];
    for (const [seq, e] of [...entries].sort(([a], [b]) => a - b)) {
      // Each entry is written in one transaction: one that isn't whole was never written.
      if (Array.from({ length: e.count }, (_, i) => e.parts[i]).some((p) => !p)) {
        stale.push(...e.keys);
        continue;
      }
      const bytes = concat(e.parts);
      updates.push(bytes);
      log.push({ seq, keys: e.keys, bytes: bytes.length });
    }
    const unwritten = this.tree ? ((all.get(this.prefix + "unwritten") as string[] | undefined) ?? []) : [];
    Object.assign(this, {
      head,
      snapKeys,
      log,
      stale,
      seq: Math.max(head.through, ...log.map((e) => e.seq)),
      unwritten: [...unwritten].sort().join("\n"),
    });
    const ids = this.tree ? (all.get(this.prefix + "ids") as Record<string, string> | undefined) : undefined;
    return { updates, unwritten, ...(ids ? { ids } : {}) };
  }

  /** The keys and values of a log entry for `update` (none for null), and what to note once they are written. */
  private entry(update: Uint8Array | null): { put: Record<string, unknown>; del: string[]; done: () => void } {
    const del = [...this.stale];
    const done = (entry: Journal["log"][number] | null) => () => {
      if (entry) {
        this.seq = entry.seq;
        this.log.push(entry);
      }
      // (Only those it deleted: a compaction under way may have named more.)
      const gone = new Set(del);
      this.stale = this.stale.filter((k) => !gone.has(k));
    };
    if (!update) return { put: {}, del, done: done(null) };
    const seq = this.seq + 1;
    const parts = [...partsOf(this.LOG + pad(seq, 12), update)];
    return { put: Object.fromEntries(parts), del, done: done({ seq, keys: parts.map(([k]) => k), bytes: update.length }) };
  }

  /**
   * One write to several journals: each one's update as its log entry, and `put` and `del` besides, in one
   * transaction: they load all or none.
   */
  static async commitAll(
    storage: Storage,
    entries: [journal: Journal, update: Uint8Array][],
    put: Record<string, unknown> = {},
    del: string[] = []
  ): Promise<void> {
    const made = entries.map(([j, u]) => j.entry(u));
    await writeAll(storage, Object.assign({}, put, ...made.map((m) => m.put)), [...del, ...made.flatMap((m) => m.del)]);
    for (const m of made) m.done();
  }

  /**
   * One write: `files` (keys and values) and the log entry for `update`, the
   * files deleted (and other keys: `drop`), the unwritten list if it
   * changed, and each of `others`' entries (a split document's texts), in one transaction.
   */
  async commit(
    c: {
      update: Uint8Array | null;
      files: Record<string, unknown>;
      remove: string[];
      unwritten: string[];
      drop?: string[];
      ids?: Record<string, string>;
    },
    also?: () => Promise<void>,
    others: [journal: Journal, update: Uint8Array][] = []
  ): Promise<void> {
    const made = [this.entry(c.update), ...others.map(([j, u]) => j.entry(u))];
    const put: Record<string, unknown> = Object.assign({ ...c.files }, ...made.map((m) => m.put));
    if (c.ids) put[this.prefix + "ids"] = c.ids;
    const del = [...c.remove.map((p) => KEYS.file + p), ...(c.drop ?? []), ...made.flatMap((m) => m.del)];
    const unwritten = [...c.unwritten].sort().join("\n");
    if (unwritten != this.unwritten) {
      if (unwritten) put[this.prefix + "unwritten"] = [...c.unwritten].sort();
      else del.push(this.prefix + "unwritten");
    }
    await writeAll(this.storage, put, del, also);
    for (const m of made) m.done();
    this.unwritten = unwritten;
  }

  /** Whether the log is long enough to become a snapshot: at a write ("log"), at a version ("cut"), or "always". */
  wants(when: "log" | "cut" | "always"): boolean {
    if (when == "always") return true;
    const n = this.log.length,
      bytes = this.log.reduce((s, e) => s + e.bytes, 0);
    if (!n) return false;
    if (when == "log") return n >= this.limits.logEntries || bytes >= Math.max(this.limits.logBytes, this.head.bytes);
    return n >= this.limits.cutEntries || bytes >= Math.max(this.limits.cutBytes, this.head.bytes / 4);
  }

  /**
   * Makes `state` (the whole Yjs state, holding at least every entry logged so far) the snapshot, in place of the
   * entries logged before it. One part a transaction, each durable before the next, and each cut from `state` only
   * as it is written: a Durable Object holds its events and messages while a write is under way, so one write of the
   * whole state stalled the room for seconds and held the state twice (ec852nfj, 21 MB). Writes go on meanwhile:
   * their entries come after the snapshot's and stay.
   */
  async compact(state: Uint8Array): Promise<void> {
    const through = this.seq;
    // After any snapshot a compaction stopped half way left (its keys are stale): none of its keys is written again.
    const { SNAP } = this;
    const gens = this.stale.map((k) => (k.startsWith(SNAP) ? Number(PART_KEY.exec(k.slice(SNAP.length))?.[1] ?? 0) : 0));
    const gen = Math.max(this.head.gen, ...gens) + 1;
    const snapKeys: string[] = [];
    for (const [key, part] of partsOf(SNAP + pad(gen, 12), state)) {
      await this.storage.put(key, part);
      await this.storage.sync();
      snapKeys.push(key);
    }
    const head: Head = { gen, parts: snapKeys.length, through, bytes: state.length };
    await this.storage.put(this.HEAD, head);
    const replaced = [...this.snapKeys, ...this.log.filter((e) => e.seq <= through).flatMap((e) => e.keys), ...this.stale];
    Object.assign(this, { head, snapKeys, log: this.log.filter((e) => e.seq > through), stale: replaced });
    for (let i = 0; i < replaced.length; i += BATCH) {
      await this.storage.delete(replaced.slice(i, i + BATCH));
      await this.storage.sync();
    }
    const gone = new Set(replaced);
    this.stale = this.stale.filter((k) => !gone.has(k));
  }

  /** The log's length and size, and the snapshot's size (for the tests and the benchmark). */
  get size(): { entries: number; logBytes: number; snapshotBytes: number } {
    return { entries: this.log.length, logBytes: this.log.reduce((s, e) => s + e.bytes, 0), snapshotBytes: this.head.bytes };
  }
}

/**
 * The room's history in a Storage (a Journal), and its files written with
 * it. `reconcile`: the files can change while the room is closed (a folder
 * on disk), so the room reads them all as it opens, and writes them at
 * every write. `edited`: a file was written or deleted (the document's
 * record notes it, in the same transaction). With `blobs`, a text whose
 * stored copy would be over OBJECT_MAX is stored as a blob (its ref, in
 * `refs`): the file stays text in the room, whatever its size. With `log`, a
 * commit that storage takes DURABLE_SLOW_MS or more to make durable is logged
 * (a Durable Object holds its answers, D1 calls and socket sends until then);
 * the room doesn't wait for it.
 */
export function stateStoreOf(
  storage: Storage,
  opts: {
    reconcile?: boolean;
    edited?: () => Promise<void>;
    /** The journal of a history that is one doc (the tests': with their limits, which every journal then has). */
    journal?: Journal;
    /** When each journal's log becomes a snapshot (the tests': sooner). */
    limits?: typeof COMPACT;
    /** A new history (none saved) has a doc and a journal for each text: so unless `journal` is given. */
    split?: boolean;
    /**
     * A document saved as one doc becomes a split one as it loads (content.ts, migrate): before its tree is written,
     * each position anchored to an old text (a comment's) is moved to the new one (`move`; null: leave it).
     */
    migrated?: (move: (id: string, pos: Uint8Array) => Uint8Array | null) => void;
    blobs?: BlobStore;
    refs?: RefIndex;
    times?: TimeIndex;
    log?: (line: string) => void;
  } = {}
): StateStore["Service"] {
  const limits = opts.journal?.limits ?? opts.limits ?? COMPACT;

  let split = opts.split ?? !opts.journal;
  /** Whether storage has the layout's key (KEYS.layout): the first write of a new split history puts it. */
  let marked = false;
  /** The tree's journal: one doc's (room/), or a split document's tree (tree/). */
  let journal = opts.journal ?? new Journal(storage, limits, split ? KEYS.tree : KEYS.room);
  /** A split document's texts' journals, by file id: loaded (`loadText`), or made for a new text by its first update. */
  const texts = new Map<string, Journal>();
  // Trap: a text's journal writes only after it has loaded (a new text's: nothing there), so its entries come after
  // the history in storage (a room of a new epoch that keeps the files' ids, or a text whose first load failed).
  const journalOf = async (key: string): Promise<Journal> => {
    if (key == "") return journal;
    const known = texts.get(key);
    if (known) return known;
    const j = new Journal(storage, limits, textPrefix(key));
    await j.load();
    if (!texts.has(key)) texts.set(key, j);
    return texts.get(key)!;
  };
  const refs = opts.refs ?? new RefIndex(storage);
  const times = opts.times ?? new TimeIndex(storage);
  const encoder = new TextEncoder();

  /** The old journal goes, then the key that says it is still there. */
  const dropOld = async () => {
    await dropAll(storage, KEYS.room);
    await storage.delete([KEYS.migrating]);
    await storage.sync();
  };
  /** A split document: the tree's journal alone, from one list of storage (each text's loads as it is used). */
  const loadSplit = async (listed: Map<string, unknown>): Promise<Saved | null> => {
    const tree = new Journal(storage, limits, KEYS.tree);
    const saved = await tree.load(listed);
    if (!saved) return null;
    split = true;
    journal = tree;
    const docs = new Map<string, Uint8Array[]>([["", saved.updates]]);
    return { docs, split, unwritten: saved.unwritten, ...(saved.ids ? { ids: saved.ids } : {}), reconcile: !!opts.reconcile };
  };

  /**
   * The migration of a document saved as one doc (`old`, its journal's history) to a split one (content.ts,
   * migrate), as it loads. First the anchored positions move (`migrated`); then each text's journal, one
   * transaction each; then the tree's journal with the layout's key, in one transaction: from then on the document is
   * split. Then the old journal goes. A migration that stops before the tree is written starts again at the next
   * load, from the old journal, and makes the same texts (whatever it wrote of them goes first); one that stops after
   * it loads split, and takes out what is left of the old journal.
   */
  const migrateFrom = async (old: { updates: Uint8Array[]; unwritten: string[]; ids?: Record<string, string> }): Promise<Saved | null> => {
    await dropAll(storage, KEYS.tree);
    await dropAll(storage, KEYS.text);
    // (Held as little as can be, for the largest documents: a Durable Object has 128 MB. The old history's bytes go
    // as they are read, each text as it is written, and the texts come back from storage as a split load reads them.)
    const doc = new Y.Doc();
    for (let u = old.updates.shift(); u; u = old.updates.shift()) Y.applyUpdate(doc, u);
    const m = migrate(doc, `${doc.getMap<string>("room").get("epoch") ?? ""}~docs`);
    // The comments first, while the old texts are there (`move` reads them). Made again after a stop, it moves
    // nothing: a position in a new doc names no old character.
    opts.migrated?.(m.move);
    let count = 0;
    for (const [id, state] of m.texts()) {
      count++;
      await new Journal(storage, limits, textPrefix(id)).commit({ update: state, files: {}, remove: [], unwritten: [] });
      await storage.sync();
    }
    const tree = new Journal(storage, limits, KEYS.tree);
    await tree.commit({
      update: m.tree,
      files: { [KEYS.layout]: LAYOUT, [KEYS.migrating]: true },
      remove: [],
      unwritten: old.unwritten,
      ...(old.ids ? { ids: old.ids } : {}),
    });
    await storage.sync();
    doc.destroy();
    await dropOld();
    const saved = await loadSplit(await storage.list<unknown>({ prefix: KEYS.tree }));
    marked = true;
    opts.log?.(`  the history is a doc per text now: ${count} texts`);
    return saved;
  };

  return StateStore.of({
    load: io(async () => {
      // The tests' history that is one doc, kept so.
      if (opts.journal) {
        const saved = await opts.journal.load();
        return (
          saved && {
            docs: new Map([["", saved.updates]]),
            split,
            unwritten: saved.unwritten,
            ...(saved.ids ? { ids: saved.ids } : {}),
            reconcile: !!opts.reconcile,
          }
        );
      }
      const listed = await storage.list<unknown>({ prefix: KEYS.tree });
      if (listed.has(KEYS.layout)) {
        marked = true;
        // (A migration that stopped as it took the old history out: the rest of it goes now.)
        if (listed.has(KEYS.migrating)) await dropOld();
        return loadSplit(listed);
      }
      const old = await new Journal(storage, limits, KEYS.room).load();
      if (!old) return loadSplit(listed);
      return migrateFrom(old);
    }),
    loadText: (id, peek) =>
      io(async () => {
        if (!split) return [];
        // The room's journal of a text is the one whose load worked: it knows the history's end, and all it wrote since.
        // A load again (it may be compacting) only reads; so does a peek.
        const j = new Journal(storage, limits, textPrefix(id));
        const loaded = await j.load();
        if (!peek && !texts.has(id)) texts.set(id, j);
        return loaded?.updates ?? [];
      }),
    commit: (c) =>
      io(async () => {
        const files: Record<string, unknown> = {},
          drop: string[] = [];
        const now = Date.now();
        const refAdd: string[] = [],
          refDrop: string[] = [],
          timeWrite: string[] = [],
          timeDrop: string[] = [];
        const knownRefs = await refs.load();
        const knownTimes = await times.load();
        const refState = new Set(knownRefs);
        const timeState = new Map(knownTimes);
        for (const [path, text] of c.write) {
          if (now - (timeState.get(path) ?? 0) >= TIME_STEP) {
            files[KEYS.at + path] = now;
            timeState.set(path, now);
            timeWrite.push(path);
          }
          const bytes = encoder.encode(text);
          if (opts.blobs && bytes.length > OBJECT_MAX) {
            // Stored first: the ref goes in with the history, in one transaction.
            files[KEYS.ref + path] = await Effect.runPromise(storeBlob(opts.blobs, bytes));
            drop.push(KEYS.file + path);
            refState.add(path);
            refAdd.push(path);
          } else {
            files[KEYS.file + path] = bytes;
            if (refState.delete(path)) {
              drop.push(KEYS.ref + path);
              refDrop.push(path);
            }
          }
        }
        for (const path of c.remove) {
          if (refState.delete(path)) {
            drop.push(KEYS.ref + path);
            refDrop.push(path);
          }
          if (timeState.delete(path)) {
            drop.push(KEYS.at + path);
            timeDrop.push(path);
          }
        }
        const others: [Journal, Uint8Array][] = [];
        for (const [key, update] of c.updates) if (key != "") others.push([await journalOf(key), update]);
        // A new split history's first write says what layout it is.
        const marking = split && !marked;
        if (marking) files[KEYS.layout] = LAYOUT;
        await journal.commit(
          { update: c.updates.get("") ?? null, files, remove: c.remove, unwritten: c.unwritten, drop, ...(c.ids ? { ids: c.ids } : {}) },
          c.write.length || c.remove.length ? opts.edited : undefined,
          others
        );
        if (marking) marked = true;
        const { log } = opts;
        if (log) {
          const wrote = Date.now();
          const bytes = Object.values(files).reduce<number>(
            (n, v) => n + (v instanceof Uint8Array ? v.length : 0),
            [...c.updates.values()].reduce((n, u) => n + u.length, 0)
          );
          // (A sync that fails: the next write fails as well, and the room says so.)
          storage.sync().then(
            () => {
              const ms = Date.now() - wrote;
              if (ms >= DURABLE_SLOW_MS) log(`  commit of ${bytes} B: durable ${ms} ms`);
            },
            () => {}
          );
        }
        for (const path of timeWrite) knownTimes.set(path, now);
        for (const path of refAdd) knownRefs.add(path);
        for (const path of refDrop) knownRefs.delete(path);
        for (const path of timeDrop) knownTimes.delete(path);
      }),
    compact: (state, when, keys) =>
      io(async () => {
        let did = false;
        // (One journal at a time: a split document compacts only those whose log has grown.)
        for (const key of split ? keys : [""]) {
          const j = await journalOf(key);
          const now = j.wants(when) ? state(key) : null;
          if (!now) continue;
          await j.compact(now);
          did = true;
        }
        // (A new history's first snapshots: the layout's key goes with them. A tree/ without it loads split too.)
        if (did && split && !marked) {
          await storage.put(KEYS.layout, LAYOUT);
          marked = true;
        }
        return did;
      }),
    split: () => split,
    lazyFiles: !opts.reconcile,
  });
}

/** A commit that takes this long to be durable is logged (stateStoreOf's `log`). */
export const DURABLE_SLOW_MS = 250;

/** A Storage as the versions' KV. */
export function kvOf(storage: Storage): KV {
  return {
    get: ((k: string | string[]) => storage.get(k as string)) as KV["get"],
    put: (entries) => storage.put(entries),
  };
}
