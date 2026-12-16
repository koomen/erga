// The document room: one per document, holding the shared Yjs doc (document/model/content.ts) that every participant
// edits. A tab joins over a WebSocket (`connect`) and sends its edits as Yjs updates. A change made on the server (an
// operation of the document, an upload, the tree) is made on the room's own doc, through one door: `as(participant,
// change)`.
//
// The room names each change from where it came in (`madeBy`): the participant of the connection that sent it, or the
// one that made it through the door, never from what the change says of itself. A tab's name tag (the authors map:
// `tags`) and its presence (`receive`) say who its participant is, and nothing of another's.
//
// The room keeps no list of who is in it: participants.ts has the one record of each participant, with its tabs'
// connections, and sends them the room's messages (`tell`).
//
// Trap: every change of the room's doc on the server goes through `as` (or the room's own `act`, in a turn of its
// queue: `inTurn`). A transaction that goes around them has no name ("the system"), no check of the participant's
// right and no check of the lock (tests/rules/room-door.test.ts refuses one).
//
// While it's open the room is the source of truth. Its history is a journal (`StateStore`): each write appends the
// Yjs updates made since the one before (400ms after the edits), and now and then a doc's whole state becomes its
// snapshot in place of its log. A room opens from its journals alone: a split room from its tree's, and each text
// from its own as it is first used (lazy.ts). A tab's edit may wait for that write: the tab holds it, and sends it
// again. A change that the server makes (an operation's edit, the tree) is written before its answer (`save`).
//
// The files are a view of the room, written from it, so an upload, the CLI and git still see ordinary files. Over a
// journal they're written lazily (each at most every `fileDelay`, 2 s, and all as the room closes), and the journal
// names the files storage doesn't have yet, so a room stopped first writes them as it opens. After each write that
// leaves no file behind, the room tells every participant what the files hold now ("stored"). Edits that arrive as
// files (an editor, git) are merged in as ordinary edits: diffed word by word against the last version both sides
// agreed on, and rebased over the room's edits since. Writes and merges take turns on one queue.
//
// A file is its id (document/model/content.ts): a rename or a move writes only its path, so its text, its history and
// its comments stay with it, as does an edit that a tab made off the network before the move. Storage keeps the files
// by path, as a folder does. The room holds every file to one path of its own (`nameFiles`).
//
// A restarted room picks up the same history, so tabs that stayed open reconnect and merge as if nothing happened.
// Without it (the state lost), the room starts a new *epoch* from the files: a tab still holding the old history
// would double the document, so the room refuses it (`connect` returns null) and the tab reloads. A store whose files
// change while the room is closed (a folder on disk) says so: the room then reads every file as it opens.
//
// Platform-neutral: storage is the `FileStore` and `StateStore` services, connections are `send` callbacks. A room is
// a scoped resource (`Room.make`): it writes on a fiber in its scope; closing the scope writes what is unsaved. Talking
// to participants is synchronous (`connect`); what touches storage (a text's load) is an Effect.

import { createHash } from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Y from "yjs";
import { type Encoder, type Decoder, Awareness, type AwarenessChange, docMessage, readSyncMessage } from "../../contracts/room/yjs.ts";
import { rebaseWithDrops, withShared, type DroppedChange } from "../model/merge";
import {
  applyChanges,
  assetAt,
  authors,
  docOf,
  dropFile,
  filePaths,
  folders,
  fileIds,
  hasFile,
  idFor,
  isTextPath,
  movePath,
  nameFiles,
  pathsById,
  pathsTouched,
  putAsset,
  putText,
  rightTags,
  roomInfo,
  TEXT_MAX,
  textAt,
  texts,
  textIds,
  idAt,
  isTextFile,
  pathOf,
  treeMaps,
  asAuthor,
  DocSet,
  TREE,
  mergeByKey,
  DOCS,
  reshape,
} from "../model/content";
import type { Author } from "../../shared/author.ts";
import { type BlobRef } from "../store/blobs";
import { FileStore, StateStore, StoreError } from "../store/storage";
import { parentOf } from "../model/pages";
import { NOTHING, nextWrites, retryIn, type Commit as Planned, type WriteEvent, type Writes } from "./writes";
import type { Act } from "../../shared/attribution.ts";
import { awarenessMessage, storedMessage, syncUpdate } from "./messages.ts";
import { crossed, readersMessage, watchEditorsOnly } from "../model/editors-only";
import { connectTab } from "./connect.ts";
import { tidy, tookTag, type Taken } from "./loose.ts";
import { Stored } from "./stored.ts";
import { LazyTexts } from "./lazy.ts";

/** One tab of a participant, joined to the room (its socket). Its participant's record keeps it: the room has no list. */
export interface Connection {
  /** Someone who may only view: it gets everything, and its edits are dropped. */
  readonly readOnly: boolean;
  /** Carries one of the room's messages to the tab. */
  send(message: Uint8Array): void;
  /** A message from the tab; false: malformed (hang up). `doc`: its text's, read for it alone (lazy.ts). */
  receive(message: Uint8Array, doc?: Y.Doc): boolean;
  close(): void;
}

/**
 * Whoever is in the document, as the room needs them (participants.ts keeps them): who acts and how (a user in
 * person, or via one of their agents), the name tag that others see on their edits, and whether they may edit now.
 */
export interface Participant {
  readonly act: Act;
  readonly author: Author;
  canEdit(): boolean;
}

/** Why a participant can't change the document now: they may only view it. */
export type Refusal = { why: "view"; message: string };

/** Why a file pushed to the room wasn't taken, or the parts left unapplied on a partial merge. */
export type PushResult =
  | { ok: true; etag: string; partial?: true; unapplied?: DroppedChange[] }
  | { ok: false; etag: string | null; reason: "stale" | "binary" };

export class Room {
  readonly awareness: Awareness;
  /** What storage last had of each text file: the base for merging edits made there (stored.ts). */
  private stored = new Stored(hashText, (path) => this.log(`  no base kept for ${path}: merged from the room's text`));
  /**
   * What the files hold of each doc: its clocks at the last write that left no file behind (none: behind since the
   * room opened). A page takes this as its edits' base (a new epoch starts from the files: collab.ts, adopt).
   */
  private filed = new Map<string, Map<number, number>>();
  /** The docs changed since the files last held all of the history. */
  private unfiled = new Set<string>();
  /** What it must still write of each file (writes.ts). */
  private writes: Writes = NOTHING;
  /** The Yjs updates made since the last write, for the journal. */
  private unsaved: [key: string, update: Uint8Array][] = [];
  /** A doc's whole state, by its key; null: a text that left memory meanwhile. */
  private stateOf = (key: string): Uint8Array | null => {
    const doc = key ? this.doc.doc(key) : this.doc.tree;
    return doc ? Y.encodeStateAsUpdate(doc) : null;
  };
  /** The keys of every doc the room holds. */
  private keys(): string[] {
    return [...this.doc.all()].map(([key]) => key);
  }
  /** Open while there are edits to write: the writer waits on it. */
  private pending = Latch.makeUnsafe(false);
  /** Writes and merges, one at a time. */
  private turn = Semaphore.makeUnsafe(1);
  /** Open while the history should become one snapshot, "cut" (at a version) or "log": the compactor waits on it. */
  private compactor = Latch.makeUnsafe(false);
  private compactWhen: "log" | "cut" = "log";
  /** Where the room's messages go: to every tab but `except`'s connection. Set by participants.ts (the room has no list). */
  tell: (message: Uint8Array, except: unknown) => void = () => {};
  /** A file came out of editors-only/ (editors-only.ts, crossed): the readers' tabs load again. Set as `tell`. */
  readersStale: () => void = () => {};
  /** While the room takes a tab's update: its connection, tag, and the updates made of it, sent with it as one (`tags`). */
  private taking: { conn: Connection; author: Author; updates: [key: string, update: Uint8Array][] } | null = null;
  /** The name tag that the shared doc has now for the room's Yjs client: every change made here shares that client. */
  private tagged = new Map<string, Author>();
  private blocksOut: [key: string, Taken][] = [];
  private readonly me: Author = { user: "disk", name: "On disk", color: "#6b7280", kind: "disk" };
  private decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  /** Who hears that the tree changed (a file or folder added, removed or moved). */
  private treeListeners = new Set<() => void>();
  private treeQueued = false;
  /** How long a file's text may wait to be written: no wait without a journal. */
  readonly fileDelay: number;
  /** The room's epoch, locked once restored so no tab can overwrite or delete it. */
  private initialEpoch = "";
  /** The tree changed since the journal last took the files' ids (storage.ts, Commit.ids). */
  private idsDirty = false;
  /** A split room's texts, each held from its first use. */
  readonly texts: LazyTexts;

  private constructor(
    readonly doc: DocSet,
    private store: FileStore["Service"],
    private state: StateStore["Service"],
    private log: (line: string) => void,
    readonly writeDelay: number,
    fileDelay: number
  ) {
    this.awareness = new Awareness(doc.tree);
    this.texts = new LazyTexts(
      doc,
      (id, peek) => state.loadText(id, peek),
      (id) => this.loadedText(id),
      (path) => store.read(path),
      (path, text) => {
        this.log(`  ${path}'s history is unreadable: it starts again from its file`);
        this.act(() => void (text == null ? dropFile(doc, path) : putText(doc, path, new Y.Text(text))));
      }
    );
    // The room itself is not a visible participant.
    this.awareness.setLocalState(null);
    this.fileDelay = state.lazyFiles ? fileDelay : 0;
  }

  /**
   * Opens the room on its storage, for as long as the scope lasts. `writeDelay`: how long after an edit it's written to
   * the journal (400ms, or sooner in a test); `fileDelay`: how long a file's text may wait to be written (2 s,
   * or `writeDelay` if longer); `idle`: a text unused this long leaves memory at a write.
   */
  static make(
    opts: { log?: (line: string) => void; writeDelay?: number; fileDelay?: number; idle?: number } = {}
  ): Effect.Effect<Room, StoreError, FileStore | StateStore | Scope.Scope> {
    return Effect.gen(function* () {
      const store = yield* FileStore,
        state = yield* StateStore;
      const log = opts.log ?? (() => {});
      const writeDelay = opts.writeDelay ?? 400;
      // A history that fails to load fails the open (the next request tries again).
      const saved = yield* state.load;
      const doc = saved && saved.docs.get(TREE)?.length ? docOf(saved.docs, saved.split, log) : null;
      const room = new Room(
        doc ?? new DocSet({ split: state.split() }),
        store,
        state,
        log,
        writeDelay,
        Math.max(writeDelay, opts.fileDelay ?? 2000)
      );
      // (A split room opens holding no text: lazy.ts.)
      if (room.doc.split) room.doc.holdsNot(textIds(room.doc));
      watchEditorsOnly(room.doc.tree);
      // Every change from here on goes to its doc's journal with the next write.
      room.doc.onUpdate((key, update) => {
        room.unsaved.push([key, update]);
        room.unfiled.add(key);
        room.pending.openUnsafe();
      });
      yield* room.restore(!doc || saved!.reconcile, saved?.unwritten ?? [], doc ? null : (saved?.ids ?? {}));
      // A lock from before the room closed has no holder now.
      if (roomInfo(room.doc).has("lock")) room.note(() => roomInfo(room.doc).delete("lock"));
      // The files are as the room is, unless the journal names some that wait.
      if (!room.writes.paths.size) room.sayStored(room.filing(room.keys()));
      room.doc.onUpdate((key, update, origin) => {
        if (room.taking) room.taking.updates.push([key, update]);
        else room.tell(docMessage(key, syncUpdate(update)), origin);
      });
      room.doc.onTransaction((key, tr) => {
        room.noteDirty(key, tr);
        // (The last changes that took out a tag: loose text beside what they took out is a block's: tidy.)
        if (tookTag(tr)) room.blocksOut = [...room.blocksOut.slice(-31), [key, tr.deleteSet]];
        if (room.taking && tr.origin === room.taking.conn) {
          room.tags(tr, room.taking.author);
          if (key == TREE) room.nameFiles(tr);
          // (A tab or bridge of the layout before writes a text into the tree: it gets a doc of its own.)
          const old = key == TREE && reshape(room.doc, tr);
          if (old) room.transact(room.taking.author, room, old);
          const author = room.taking.author;
          tidy(room.doc, tr, room.blocksOut, (f) => room.transact(author, room, f));
        }
      });
      // The tree changed: files or folders came or went (a file's text changing isn't one).
      const treeChanged = (e: { keysChanged: Set<string> }) => {
        if (e.keysChanged.size) room.treeChanged();
      };
      for (const map of treeMaps(room.doc))
        map.observe((e) => {
          room.idsDirty = true;
          treeChanged(e);
        });
      pathsById(room.doc).observe((e) => {
        if (crossed(e)) room.readersStale();
      });
      folders(room.doc).observe(treeChanged);
      room.awareness.on("update", ({ added, updated, removed }: AwarenessChange, origin: unknown) =>
        room.tell(awarenessMessage(room.awareness, [...added, ...updated, ...removed]), origin)
      );
      // The writer: once there's something to write, wait out the delay (edits made meanwhile ride along), then write
      // it; files not yet written wake it when they're due.
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            const due = room.waitingDue(yield* Clock.currentTimeMillis);
            const wokeByTimer =
              due != null
                ? yield* Effect.raceFirst(Effect.as(room.pending.await, false), Effect.as(Effect.sleep(due), true))
                : (yield* room.pending.await, false);
            // After a failed commit, longer each time; not again for files that came due.
            if (!wokeByTimer || room.writes.failures > 0) yield* Effect.sleep(retryIn(room.writes, room.writeDelay));
            yield* Semaphore.withPermit(room.turn, room.write(false));
          })
        )
      );
      if (opts.idle != null) room.texts.idle = opts.idle;
      // The compactor: apart from the writes and the caller, so the room takes tabs' messages meanwhile.
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            yield* room.compactor.await;
            room.compactor.closeUnsafe();
            const when = room.compactWhen;
            room.compactWhen = "log";
            yield* Effect.uninterruptible(room.compact(when));
          })
        )
      );
      // Closing: everything not yet written goes to storage.
      yield* Effect.addFinalizer(() =>
        room.flush.pipe(
          Effect.andThen(
            Effect.sync(() => {
              room.awareness.destroy();
            })
          )
        )
      );
      return room;
    });
  }

  /**
   * One change by the room itself (a file taken from storage, the tree), in the turn of the queue of whoever sent
   * the file (`inTurn`), else "On disk". A room that changes nothing adds nothing to the history.
   */
  private act(f: () => void): void {
    this.transact(this.actor?.author ?? this.me, this, f);
  }

  /** A change of the room's own facts (its epoch, the lock's name): no file changes, so it has no name tag. */
  private note(f: () => void): void {
    this.doc.tree.transact(f, this);
  }

  /**
   * The one door for a participant's edit on the server (an operation's, an undo): refused for one who may not edit
   * (ask `refusal` first, for the words). One transaction, whose origin (the participant, or `origin`: its undo
   * history) names it. (A whole file and a tree change come in a turn of the queue: `inTurn`.)
   */
  as<A>(p: Participant, change: () => A, origin: object = p): A {
    const no = this.refusal(p);
    if (no) throw new Error(no.message);
    return this.by(p, () => this.transact(p.author, origin, change));
  }

  /** Runs `f` as `p`'s: each change of the doc in it is theirs (`madeBy`). */
  private by<A>(p: Participant, f: () => A): A {
    const was = this.actor;
    this.actor = p;
    try {
      return f();
    } finally {
      this.actor = was;
    }
  }

  /** Why `p` can't change the document now; null when they can. */
  refusal(p: Participant): Refusal | null {
    if (!p.canEdit()) return { why: "view", message: viewOnly(p) };
    return null;
  }

  /**
   * One transaction on the room's doc, with `author` as its name tag. Every change made here has the room's one Yjs
   * client, so the tag says whose it is to the tabs (content.ts, authorOf): written when it differs from the last
   * one, and again for a change that only deletes (which moves no clock). The server itself reads the origin.
   */
  private transact<A>(author: Author, origin: object, f: () => A): A {
    return asAuthor(this.doc, author, this.tagged, origin, f);
  }

  /** The room's epoch: which history it holds (see the top of this file). */
  get epoch(): string {
    return this.initialEpoch || (roomInfo(this.doc).get("epoch") as string);
  }

  /**
   * Takes the saved history as what storage's files hold (but those the journal names unwritten, written soon), or,
   * with `reconcile`, reads every file and merges what changed while closed; with no history, a new epoch starts from
   * the files, its history one snapshot.
   */
  private restore(reconcile: boolean, unwritten: string[], ids: Record<string, string> | null): Effect.Effect<void, StoreError> {
    const self = this;
    return Effect.gen(function* () {
      // (A split room's tree says so: the tabs and the bridge read it, content.ts DocSet.split.)
      if (!roomInfo(self.doc).get("epoch"))
        self.note(() => {
          roomInfo(self.doc).set("epoch", crypto.randomUUID());
          if (self.doc.split) roomInfo(self.doc).set("layout", DOCS);
        });
      self.initialEpoch = roomInfo(self.doc).get("epoch") as string;
      self.nameFiles();
      if (!reconcile) {
        const behind = new Set(unwritten);
        // Due at once: storage has an older text of these.
        const waiting = filePaths(self.doc).filter((path) => behind.has(path) && isTextFile(self.doc, path));
        if (waiting.length) {
          self.step({ on: "waiting", paths: waiting });
          self.pending.openUnsafe();
        }
        // (Storage has each other text as the room does: a split room's, as each loads, `loadedText`.)
        if (self.doc.split) return yield* self.texts.needPaths(waiting);
        for (const [path, t] of texts(self.doc)) if (!behind.has(path)) self.stored.set(path, t.toString(), null);
        return;
      }
      yield* self.texts.need(textIds(self.doc));
      const paths = new Set(yield* self.store.list);
      for (const path of paths) {
        const bytes = yield* self.store.read(path);
        if (bytes) self.reconcile(path, bytes, ids);
      }
      self.forgetMissing(paths);
      yield* self.syncFolders;
      self.unsaved = [];
      yield* Effect.catch(self.state.compact(self.stateOf, "always", self.keys()), (e) =>
        Effect.sync(() => {
          self.log(`  could not save the room's state: ${e.message}`);
          // The next write takes it all instead.
          for (const key of self.keys()) self.unsaved.push([key, self.stateOf(key)!]);
          self.pending.openUnsafe();
        })
      );
    });
  }

  /** Brings one file from storage into the restored room. `ids`: it has no history (a new epoch: content.ts, idFor). */
  private reconcile(path: string, bytes: Uint8Array, ids: Record<string, string> | null): void {
    const text = this.asText(path, bytes);
    const t = textAt(this.doc, path);
    const id = ids ? idFor(this.doc, path, ids) : undefined;
    if (text == null) {
      if (!t) this.act(() => putAsset(this.doc, path, digest(bytes), id));
      return;
    }
    if (!t) {
      this.act(() => {
        const nt = new Y.Text();
        nt.insert(0, text);
        putText(this.doc, path, nt, id);
      });
    } else if (t.toString() != text) {
      // Changed in storage while the room was closed (on disk). The room writes its files with its history, so the two
      // agree unless someone else changed the file since: their version wins, applied as an edit (the history stays, so
      // open tabs still merge).
      this.mergeText(t, t.toString(), text);
    }
    this.stored.set(path, text, this.text(path));
  }

  /** Files deleted while the room was closed. */
  private forgetMissing(paths: Set<string>): void {
    for (const path of filePaths(this.doc)) if (!paths.has(path)) this.act(() => dropFile(this.doc, path));
  }

  private asText(path: string, bytes: Uint8Array): string | null {
    if (!isTextPath(path) || bytes.length > TEXT_MAX) return null;
    try {
      return this.decoder.decode(bytes);
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------ participants

  /** A participant's tab joins (connect.ts): `send` carries the room's messages to it. */
  connect(
    participant: Participant,
    send: (message: Uint8Array) => void,
    opts: { epoch?: string | null; readOnly?: boolean } = {}
  ): Connection | null {
    const sync = (conn: Connection, doc: Y.Doc, decoder: Decoder, reply: Encoder) => {
      const taking = (this.taking = { conn, author: participant.author, updates: [] });
      try {
        this.by(participant, () => readSyncMessage(decoder, reply, doc, conn));
      } finally {
        this.taking = null;
      }
      // The tab's update alone goes to the others; with more (its name tags put right), to the tab itself too.
      const alone = taking.updates.length == 1;
      for (const [key, u] of mergeByKey(taking.updates)) this.tell(docMessage(key, syncUpdate(u)), alone ? conn : null);
    };
    const forReaders = (message: Uint8Array) => readersMessage(this.doc, message);
    const room = { epoch: this.epoch, docs: this.doc, awareness: this.awareness, filed: this.filed, log: this.log, sync, forReaders };
    return connectTab(room, participant, send, opts);
  }

  /**
   * After a tab's update, before the tabs hear of it: each Yjs client's name tag that it wrote for is its
   * participant's, and any other tag it changed goes back. An honest tab's is right already: nothing is written.
   */
  private tags(tr: Y.Transaction, author: Author): void {
    const key = this.doc.key(tr.doc)!,
      tags = authors(tr.doc);
    const { right, wrote } = rightTags(tr.doc, tr, author);
    // (It wrote as the room's own client: the room's next change writes its tag again.)
    if (wrote.has(String(this.doc.clientID))) this.tagged.delete(key);
    const info = roomInfo(this.doc);
    const epochTampered =
      (!!this.initialEpoch && info.get("epoch") !== this.initialEpoch) || info.get("layout") !== (this.doc.split ? DOCS : undefined);
    // (In the doc that the update wrote: a split document's text has its own tags.)
    if (right.size) tr.doc.transact(() => right.forEach((tag, key) => (tag ? tags.set(key, tag) : tags.delete(key))), this);
    if (epochTampered)
      this.note(() => (info.set("epoch", this.initialEpoch), this.doc.split ? info.set("layout", DOCS) : info.delete("layout")));
  }

  /** As the room opens, and after a tab's update (content.ts, nameFiles). */
  private nameFiles(tr: Y.Transaction | null = null): void {
    const fix = nameFiles(this.doc, tr);
    if (fix) this.note(fix);
  }

  /**
   * The title that someone set for the document. It is in the room, so a tab's own rename comes as its edits do: its
   * replica keeps it until the room has it (page-runtime/room/collab.ts). "": the title follows the page's first heading.
   * Undefined: nobody set one here.
   */
  get title(): string | undefined {
    return roomInfo(this.doc).get("title");
  }

  /** The room's own write of the title (an operation's rename), so every replica has it. */
  setTitle(title: string): void {
    if (this.title !== title) this.note(() => roomInfo(this.doc).set("title", title));
  }

  /** `hear`: each time a tab sets the title (the room's own write is not one). */
  onTitle(hear: () => void): void {
    roomInfo(this.doc).observe((e, tr) => {
      if (e.keysChanged.has("title") && tr.origin !== this) hear();
    });
  }

  /**
   * Who a change is by, from where it came in (never what it says of itself): the connection's participant, the
   * door's (`as`), the sender's of a file taken in (`inTurn`); null for the room's own; undefined: nobody known. Ask
   * while the change is made (in its transaction's observer): the room keeps no record after.
   */
  madeBy(origin: unknown): Act | null | undefined {
    return this.actor ? this.actor.act : origin === this ? null : undefined;
  }

  /** Each doc under `keys` as it is now (its state vector), taken out of those the files lack: what a commit writes. */
  private filing(keys: Iterable<string>): [key: string, vector: Uint8Array][] {
    const out: [string, Uint8Array][] = [];
    for (const key of keys) {
      this.unfiled.delete(key);
      const doc = this.doc.doc(key);
      if (doc) out.push([key, Y.encodeStateVector(doc)]);
    }
    return out;
  }

  /** The files hold each doc as far as its vector (`filing`): every participant hears what is new of each. */
  private sayStored(vectors: [key: string, vector: Uint8Array][]): void {
    for (const [key, vector] of vectors) {
      const filed = this.filed.get(key) ?? new Map<number, number>();
      this.filed.set(key, filed);
      const news = new Map<number, number>();
      for (const [client, clock] of Y.decodeStateVector(vector)) {
        if (filed.get(client) == clock) continue;
        filed.set(client, clock);
        news.set(client, clock);
      }
      if (news.size) this.tell(docMessage(key, storedMessage(news)), null);
    }
  }

  // ------------------------------------------------------------ storage

  /** The current text of a file, if the room holds it as text (a split room's: loaded, else NotLoaded: `texts`). */
  text(path: string): string | null {
    return textAt(this.doc, path)?.toString() ?? null;
  }

  /** A text was loaded: storage has it as it is, unless a write of it is due (restore's "waiting", a move). */
  private loadedText(id: string): void {
    const path = pathOf(this.doc, id);
    const t = path != null && !this.writes.paths.has(path) && textAt(this.doc, path);
    if (t) this.stored.set(path!, t.toString(), null);
  }

  /** The paths whose file storage may not have as the room does, after a change. */
  private noteDirty(key: string, tr: Y.Transaction): void {
    const edited = pathsTouched(this.doc, key, tr, false);
    for (const path of edited) {
      // (A text not held changed only its path: storage writes it there, and loads it to.)
      const id = idAt(this.doc, path);
      const t = id != null && !this.doc.isUnloaded(id) && textAt(this.doc, path);
      if (t) this.stored.edited(path, t, tr);
    }
    this.texts.changed(edited);
    if (edited.size) this.markDirty(...edited);
  }

  private markDirty(...paths: string[]): void {
    this.step({ on: "edited", paths });
    this.pending.openUnsafe();
  }

  private step(e: WriteEvent): Planned | undefined {
    const t = nextWrites(this.writes, e);
    this.writes = t.writes;
    return t.commit;
  }

  /** In how many ms the files that wait are due; null if none waits. */
  private waitingDue(now: number): number | null {
    if (![...this.writes.paths.values()].includes("waiting")) return null;
    return Math.max(0, this.writes.since + this.fileDelay - now);
  }

  /** Whether storage has everything the room holds: nothing waits to be written. */
  get saved(): boolean {
    return this.writes.paths.size == 0 && this.unsaved.length == 0;
  }

  /**
   * Who makes the change that runs now: the participant at the door (`as`), the one whose tab's update the room takes
   * (`connect`), or who sent the files of this turn of the queue (`inTurn`); null: nobody named.
   */
  private actor: Participant | null = null;

  /**
   * Runs `work` in one turn of the queue, its edits by `by` (refused if they may only view), so two uploads never
   * mix. The lock for source edits doesn't stop it: a whole file or a tree change is in nobody's typing.
   */
  private inTurn<A, E>(by: Participant | null, work: Effect.Effect<A, E>): Effect.Effect<A, E | StoreError> {
    return Semaphore.withPermit(
      this.turn,
      Effect.suspend(() => {
        if (by && !by.canEdit()) return Effect.fail(new StoreError({ message: viewOnly(by) })) as Effect.Effect<A, E | StoreError>;
        this.actor = by;
        return Effect.ensuring(
          work,
          Effect.sync(() => {
            this.actor = null;
          })
        );
      })
    );
  }

  /** Writes everything: the journal, and every file whose text storage doesn't have yet. */
  get flush(): Effect.Effect<void> {
    return Semaphore.withPermit(this.turn, this.write(true)).pipe(Effect.withSpan("Room.flush"));
  }

  /**
   * Writes the journal now (the files follow, lazily). A change that the server made and answered for is in storage
   * before its answer: no tab holds it, and a server that stops (a deploy, a crash) writes nothing more.
   */
  get save(): Effect.Effect<void> {
    return Semaphore.withPermit(this.turn, this.write(false));
  }

  /**
   * One write (inside the queue): the updates since the last go to the journals with the files due (all with `all`,
   * else once they've waited `fileDelay`) and those deleted, in one commit. A long log then becomes a snapshot.
   */
  private write(all: boolean): Effect.Effect<void> {
    // (The files to write, loaded: one moved, or that storage lacked at the open, may not be held.)
    const load = Effect.match(
      this.texts.needAll(() => this.writes.paths.keys()),
      {
        onFailure: (e) => {
          this.log(`  could not load a text: ${e.message}`);
          this.step({ on: "failed", commit: { write: [], remove: [], later: [] } });
          return false;
        },
        onSuccess: () => true,
      }
    );
    return Effect.flatMap(Effect.zip(load, Clock.currentTimeMillis), ([ok, now]) => {
      if (!ok) return Effect.void;
      this.pending.closeUnsafe();
      const before = this.writes;
      const c = this.step({
        on: "write",
        now,
        all,
        fileDelay: this.fileDelay,
        look: (path) => {
          const text = this.text(path);
          // Deleted in the room (an agent's undo of a file it made), or moved away: storage follows.
          if (text == null) return hasFile(this.doc, path) ? "asset" : "gone";
          return this.stored.same(path, text, true) ? "same" : "text";
        },
      })!;
      const updates = this.unsaved;
      if (!updates.length && !c.write.length && !c.remove.length && c.later.length == before.paths.size) return Effect.void;
      this.unsaved = [];
      const merged = mergeByKey(updates);
      const write = c.write.map((path) => [path, this.text(path)!] as [string, string]);
      // With no file left for later, the files are the room as it is now (not once they are written).
      const filed = c.later.length ? null : this.filing(this.filed.size ? [...this.unfiled] : this.keys());
      // (The files' ids: a room that loses its history gives each file its own again, restore.)
      const ids = this.idsDirty ? fileIds(this.doc) : undefined;
      this.idsDirty = false;
      return this.state.commit({ updates: merged, write, remove: c.remove, unwritten: c.later, ...(ids ? { ids } : {}) }).pipe(
        Effect.map(() => {
          this.step({ on: "committed" });
          for (const [path, text] of write) this.stored.set(path, text, this.text(path));
          for (const path of c.remove) this.stored.delete(path);
          if (filed) this.sayStored(filed);
          this.texts.sweep(now, [...this.unsaved.map(([k]) => k), ...this.writes.paths.keys()]);
        }),
        Effect.andThen(Effect.sync(() => this.compactSoon("log"))),
        Effect.catch((e) =>
          Effect.sync(() => {
            // Tried again with the next write, a little later each time: nothing is lost.
            this.log(`  could not write the room's edits: ${e.message}`);
            this.unsaved = [...updates, ...this.unsaved];
            for (const [key] of filed ?? []) this.unfiled.add(key);
            if (ids) this.idsDirty = true;
            this.step({ on: "failed", commit: c });
            this.pending.openUnsafe();
          })
        )
      );
    });
  }

  /**
   * At a version: writes what's left, and asks the compactor to make the history one snapshot if its log has grown long
   * against the snapshot (document.ts cuts one).
   */
  get settle(): Effect.Effect<void> {
    return Semaphore.withPermit(this.turn, this.write(true).pipe(Effect.andThen(Effect.sync(() => this.compactSoon("cut")))));
  }

  /** Asks the compactor for a snapshot, if the log is long enough (`when`: at a version, a shorter log is). */
  private compactSoon(when: "log" | "cut"): void {
    if (when == "cut") this.compactWhen = when;
    this.compactor.openUnsafe();
  }

  private compact(when: "log" | "cut"): Effect.Effect<unknown> {
    const started = Date.now();
    return this.state.compact(this.stateOf, when, this.keys()).pipe(
      Effect.map((done) => done && this.log(`  the room's history is one snapshot (${when}): ${Date.now() - started} ms`)),
      Effect.catch((e) => Effect.sync(() => this.log(`  could not compact the room's history: ${e.message}`)))
    );
  }

  /**
   * Applies storage's change (from `base` to `incoming`) on top of the room's text; returns hunks dropped to keep HTML
   * tags intact and, where the sender is `told` of them, those that would bring back a word that was taken out.
   */
  private mergeText(t: Y.Text, base: string, incoming: string, told = false): DroppedChange[] {
    const { changes, dropped } = rebaseWithDrops(base, t.toString(), incoming, told);
    if (!changes.empty) this.act(() => void applyChanges(t, changes));
    return dropped;
  }

  /**
   * A file changed in storage (the watcher says so): unless it's our write, the change from the last agreed version is
   * rebased over the room's edits since. Edits that would break a tag stay out, and are logged (merge.ts, `told`).
   */
  fileChanged(path: string, by: Participant | null = null): Effect.Effect<void, StoreError> {
    return this.inTurn(
      by,
      Effect.map(Effect.andThen(this.texts.needPaths([path]), this.store.read(path)), (bytes) => {
        const dropped = this.take(path, bytes);
        if (dropped.length)
          this.log(
            `  partial merge on ${path}: ${dropped.length} change(s) not applied (${dropped.map((d) => `line ${d.line}${d.tag ? ` ${d.tag}` : ""}`).join(", ")})`
          );
      })
    );
  }

  /**
   * A whole file arriving (an upload): written and merged in one turn of the queue. With `ifMatch` (an etag) it's
   * refused if storage moved on since. `from`, the merge's base: "storage" (an upload, a git pull) or the text it was
   * made from (`{ text }`). No default: a file made from the room's text, merged from storage, puts typing in two
   * times (dev/oracles/room/push-shared.ts).
   */
  push(
    path: string,
    text: string,
    from: "storage" | { text: string },
    ifMatch: string | null = null,
    by: Participant | null = null
  ): Effect.Effect<PushResult, StoreError> {
    const self = this;
    return this.inTurn(
      by,
      Effect.gen(function* () {
        // Big text arriving whole is a blob (D5): only an edit makes a text that big.
        if (!isTextPath(path) || new TextEncoder().encode(text).length > TEXT_MAX)
          return { ok: false, etag: null, reason: "binary" } as const;
        yield* self.texts.needPaths([path]);
        const before = yield* self.store.read(path);
        const current = before ? digest(before) : null;
        if (ifMatch != null && ifMatch != current) return { ok: false, etag: current, reason: "stale" } as const;
        const bytes = new TextEncoder().encode(text);
        if (current == digest(bytes) && self.text(path) == text) return { ok: true, etag: current } as const;
        // The file was made from what storage holds: the room's edits since (not written yet) stay, merged with it.
        // (One made from the room's text has them already: they are in one time. withShared.)
        const base = from == "storage" ? before && self.asText(path, before) : from.text;
        // (The sender is told what stayed out, `unapplied`.)
        const shared = base != null ? withShared(base, self.text(path) ?? base, text, true) : undefined;
        const dropped = self.takeText(path, text, shared, true);
        yield* self.write(true);
        const written = self.text(path);
        return {
          ok: true,
          etag: digest(written != null ? new TextEncoder().encode(written) : bytes),
          ...(dropped.length ? { partial: true as const, unapplied: dropped } : {}),
        } as const;
      })
    );
  }

  /**
   * A text arriving whole that storage doesn't have yet (a push, a new page, a moved file): merged in as storage's
   * would be, and written with the next write, in the same commit as the change to the history.
   */
  private takeText(path: string, text: string, base?: string, told = false): DroppedChange[] {
    // (Text in place of a file kept whole, a blob: the file is text from now on, putText.)
    const dropped = this.take(path, new TextEncoder().encode(text), base, told);
    this.stored.delete(path);
    this.step({ on: "edited", paths: [path] });
    return dropped;
  }

  /** Takes storage's version of a file into the room (inside the queue). */
  private take(path: string, bytes: Uint8Array | null, given?: string, told = false): DroppedChange[] {
    const t = textAt(this.doc, path);
    if (!bytes) {
      // Deleted (or renamed away, on disk). Text the room has unsaved edits to stays.
      if (t ? this.stored.same(path, t.toString(), false) : hasFile(this.doc, path)) this.act(() => dropFile(this.doc, path));
      this.stored.delete(path);
      return [];
    }
    const text = this.asText(path, bytes);
    if (text == null) {
      const h = digest(bytes);
      // (Over a text, the text stays the file: a file changes kind only replaced whole, putBlob.)
      if (!t && assetAt(this.doc, path) != h) this.act(() => putAsset(this.doc, path, h));
      return [];
    }
    if (!t) {
      this.stored.set(path, text, null);
      this.act(() => {
        const nt = new Y.Text();
        nt.insert(0, text);
        putText(this.doc, path, nt);
      });
      this.log(`  new file: ${path}`);
      return [];
    }
    const base = given ?? this.stored.base(path, t.toString());
    if (text == base) return [];
    const dropped = this.mergeText(t, base, text, told);
    this.stored.set(path, text, t.toString());
    this.log(`  changed on disk: ${path}`);
    // The room had edits storage didn't: write the merge back.
    if (t.toString() != text) this.markDirty(path);
    return dropped;
  }

  // ------------------------------------------------------------ the tree
  //
  // Files and folders made, moved and deleted as such (document/model/pages.ts checks what's asked first): storage and
  // the shared doc change together, in one turn of the queue, so every participant sees the new tree at once.
  //
  // Trap: each of them ends with a write of the journal, after its last change of the shared doc. A room opens from
  // its journal alone, and reads no folder of storage: a change that waits for the writer is lost when the server
  // stops first (a folder made is gone; one moved or deleted is back, empty).

  /** Hears whenever the tree changes, from anyone (once per burst). Returns the way to stop. */
  onTree(listener: () => void): () => void {
    this.treeListeners.add(listener);
    return () => {
      this.treeListeners.delete(listener);
    };
  }

  private treeChanged(): void {
    if (this.treeQueued) return;
    this.treeQueued = true;
    queueMicrotask(() => {
      this.treeQueued = false;
      for (const l of this.treeListeners) l();
    });
  }

  /** Every file the room holds, text or not. */
  paths(): string[] {
    return filePaths(this.doc);
  }

  /** The folders made as such (empty ones too). */
  folderPaths(): string[] {
    return [...folders(this.doc).keys()].sort();
  }

  /** Whether a file or folder is at a path. */
  exists(path: string): "file" | "folder" | null {
    if (hasFile(this.doc, path)) return "file";
    if (folders(this.doc).has(path)) return "folder";
    const inside = `${path}/`;
    for (const p of [...filePaths(this.doc), ...folders(this.doc).keys()]) if (p.startsWith(inside)) return "folder";
    return null;
  }

  /** The folders storage keeps (empty ones included), into the shared doc: as the room opens, and when back in touch with disk. */
  get syncFolders(): Effect.Effect<void, StoreError> {
    const self = this;
    return Effect.gen(function* () {
      if (!self.store.folders) return;
      const stored = new Set(yield* self.store.folders);
      const map = folders(self.doc);
      self.act(() => {
        for (const d of stored) if (!map.has(d)) map.set(d, true);
        for (const d of [...map.keys()]) if (!stored.has(d)) map.delete(d);
      });
    });
  }

  /** Makes a folder, and those it's in. */
  mkdir(path: string, by: Participant | null = null): Effect.Effect<void, StoreError> {
    return this.inTurn(by, Effect.andThen(this.makeFolder(path), this.write(false)));
  }

  private makeFolder(path: string): Effect.Effect<void, StoreError> {
    const self = this;
    return Effect.gen(function* () {
      const map = folders(self.doc);
      const all = path.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"));
      if (self.store.mkdir) yield* self.store.mkdir(path);
      self.act(() => {
        for (const d of all) if (!map.has(d)) map.set(d, true);
      });
    });
  }

  /** A new text file (a page from the template): written, and in the room. */
  create(path: string, text: string, by: Participant | null = null): Effect.Effect<void, StoreError> {
    const self = this;
    return this.inTurn(
      by,
      Effect.andThen(
        self.texts.needPaths([path]),
        Effect.suspend(() => {
          self.takeText(path, text);
          return self.write(true);
        })
      )
    );
  }

  /** Deletes a file, or a folder and everything in it. */
  remove(path: string, by: Participant | null = null): Effect.Effect<void, StoreError> {
    const self = this;
    return this.inTurn(
      by,
      Effect.gen(function* () {
        if (hasFile(self.doc, path)) {
          self.removeFile(path);
          // The folder it was in stays, as a folder on disk would, even if that was its last file.
          if (path.includes("/")) yield* self.makeFolder(parentOf(path));
          return yield* self.write(true);
        }
        const inside = `${path}/`;
        for (const p of self.paths()) if (p.startsWith(inside)) self.removeFile(p);
        const map = folders(self.doc);
        self.act(() => {
          for (const d of [...map.keys()]) if (d == path || d.startsWith(inside)) map.delete(d);
        });
        yield* self.write(true);
        if (self.store.rmdir) yield* self.store.rmdir(path);
      })
    );
  }

  /** Deletes one file (an upload that removes it); nothing if the room has no such file. */
  removeOne(path: string, by: Participant | null = null): Effect.Effect<boolean, StoreError> {
    return this.inTurn(
      by,
      Effect.suspend(() => {
        if (!hasFile(this.doc, path)) return Effect.succeed(false);
        this.removeFile(path);
        return Effect.as(this.write(true), true);
      })
    );
  }

  /**
   * Makes a file the blob `ref` (its bytes in the blob store already), in one turn: storage keeps the ref, the room
   * the hash. A text there is replaced: a file changes kind only so, never while someone edits it.
   */
  putBlob(path: string, ref: BlobRef, by: Participant | null = null): Effect.Effect<void, StoreError> {
    const self = this;
    return this.inTurn(
      by,
      Effect.gen(function* () {
        if (!self.store.putBlob) return yield* Effect.fail(new StoreError({ message: "this document keeps no files but text" }));
        // A text there goes first (its stored copy with it), then the blob takes its place.
        if (isTextFile(self.doc, path)) {
          self.removeFile(path);
          yield* self.write(true);
        }
        yield* self.store.putBlob(path, ref);
        self.step({ on: "stored", path });
        if (assetAt(self.doc, path) != ref.hash) self.act(() => putAsset(self.doc, path, ref.hash));
        yield* self.write(true);
      })
    );
  }

  /** Takes a file out of the room; storage deletes it with the next write. */
  private removeFile(path: string): void {
    this.stored.delete(path);
    this.step({ on: "removed", path });
    this.act(() => void dropFile(this.doc, path));
  }

  /**
   * Moves (or renames) a file or a folder and everything in it. Each file stays the file it is (its id): only its
   * path changes. Storage has it at its new path, and no more at the one before, with the same write as the history.
   */
  move(from: string, to: string, by: Participant | null = null): Effect.Effect<void, StoreError> {
    const self = this;
    return this.inTurn(
      by,
      Effect.gen(function* () {
        if (from == to) return;
        const map = folders(self.doc);
        if (hasFile(self.doc, from)) {
          yield* self.moveFile(from, to);
          if (from.includes("/")) yield* self.makeFolder(parentOf(from));
          return yield* self.write(true);
        }
        const inside = `${from}/`;
        // The folder itself, then every folder and file inside it, each at its new place.
        yield* self.makeFolder(to);
        for (const d of [...map.keys()]) if (d.startsWith(inside)) yield* self.makeFolder(to + d.slice(from.length));
        for (const p of self.paths()) if (p.startsWith(inside)) yield* self.moveFile(p, to + p.slice(from.length));
        self.act(() => {
          for (const d of [...map.keys()]) if (d == from || d.startsWith(inside)) map.delete(d);
        });
        yield* self.write(true);
        if (self.store.rmdir) yield* self.store.rmdir(from);
      })
    );
  }

  /**
   * One file to its new path: the room's change is its path alone (noteDirty then has storage write it there, and
   * delete it at the path it left). A file kept whole is in storage there first: a blob by its ref, no bytes read.
   */
  private moveFile(from: string, to: string): Effect.Effect<void, StoreError> {
    const self = this;
    return Effect.gen(function* () {
      if (!isTextFile(self.doc, from)) {
        const ref = self.store.ref ? yield* self.store.ref(from) : null;
        if (ref && self.store.copy) {
          if (!(yield* self.store.copy(from, to))) return;
        } else {
          const bytes = yield* self.store.read(from);
          if (!bytes) return;
          if (!self.store.writeBytes)
            return yield* Effect.fail(new StoreError({ message: `${from} can't be moved here: only text files can` }));
          yield* self.store.writeBytes(to, bytes);
        }
      }
      self.stored.delete(from);
      self.stored.delete(to);
      self.act(() => {
        dropFile(self.doc, to);
        movePath(self.doc, from, to);
      });
    });
  }
}

const viewOnly = (p: Participant) => `${p.author.name} can only view this document, so nothing was changed.`;

/** A short content hash: an asset's versioned reference, and a file's etag. */
export function digest(bytes: Uint8Array): string {
  return createHash("sha1").update(bytes).digest("hex").slice(0, 16);
}
export const hashText = (text: string) => digest(new TextEncoder().encode(text));
