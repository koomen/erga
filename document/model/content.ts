// The shared document: what a document room holds and every tab replicates, as a set of docs (doc-set.ts): the
// tree, and each text in a doc of its own. Shared by the host and the shell, so both sides agree on its shape.
// The tree's maps:
//
//   files    id -> for each text file in the folder (pages, stylesheets, scripts): its Y.Text in a set that is one
//            doc; split, `true`, and the text is its own doc's (`textOf`).
//   assets   id -> content hash, for every other file. The bytes stay in
//            storage; the hash is the versioned reference (last write wins),
//            so a changed image re-renders the page.
//   paths    id -> where the file is now: its path, relative, with "/" separators. A rename or a move writes only
//            this. A file's id never changes: its text, its history and what is anchored to its characters (a
//            comment, a caret) stay with it. A file made before files had ids has its first path as its id (the
//            room gives it its entry here as it opens: document/room/room.ts, nameFiles).
//   authors  (in each doc) Yjs client id -> who that client is: the name tag that a tab
//            shows on an edit and its marks. A tab writes its own entry on
//            joining, and the room holds it to who its socket is: a tag that
//            says anything else is put right in the same update. The room
//            writes its one client's entry for each change made on the
//            server (document/room/room.ts). The server never reads a name
//            from it: it names each edit from where the change came in.
//   folders  path -> true, for every folder made as one (a new folder, or one
//            moved): empty ones too. Folders holding files are there anyway,
//            from the files' paths (document/model/pages.ts puts the two together).
//   room     the room's epoch: a fresh id whenever a room starts without
//            its saved history. A tab only ever merges into the epoch its
//            history came from. "layout": DOCS in a split document (DocSet.split).
//
// Trap: a key of `files` or `assets` is an id, never a path. Ask for a file by its path with the functions here
// (textAt, assetAt, idAt, pathOf), and change the tree with putText, putAsset, dropFile and movePath: they keep the
// three maps together. A file with no path, and a path whose file is gone, are no file: nothing lists them. Of two
// files that say one path (each made off the network), the one with the smaller id has it until the room gives the
// other one a path of its own (room.ts, nameFiles).
//
// Trap: a change across docs is one transaction per doc, not one transaction. `transact` opens one on the tree and on
// each doc the set holds, all with its origin, and ends them together, so their observers see one change. A doc made
// inside it (a new file) has its own transaction, with the same origin: change a new file's text by giving putText
// the text it starts with, not by editing it after in the same call.

import * as Y from "yjs";
import { ChangeSet, type ChangeSpec } from "@codemirror/state";
import { sameAuthor, type Author } from "../../shared/author.ts";
import { base64, fromBase64, randomToken } from "../../shared/bytes.ts";
import { moving } from "./moves.ts";
import { Decoder, Encoder } from "../../contracts/room/yjs.ts";
import { extAt } from "./pages.ts";

// ------------------------------------------------------------ the set of docs
//
// A document's docs: one small tree doc and one doc per text file (projects/version-cut-stall, the 18:45Z design).
//
//   tree       the folder: which files there are and where (`files`, `assets`, `paths`, `folders`, `room`,
//              below). Small: no text is in it.
//   text docs  one per text file, by the file's id: its text (`file` -> "text"), the name tags of the clients that
//              wrote it (`authors`) and its moves (moves.ts). A tag and a move land in the same transaction as the
//              edit they are about.
//
// Each doc has its own clocks, updates and history, so a change to one file is that file's update only: the room
// writes it to that file's journal (document/store/storage.ts, Journal under `text/<id>/`), and a tab can hold the
// files it shows and no others. Every doc of a set has one Yjs client id, the set's.
//
// Its key on the wire and in storage: "" for the tree, else the file's id (`TREE`).
//
// Until every part of Erga holds a set split this way, a set can be one doc (`split` false): its texts are in the
// tree's `files`, as before, and every key gives the tree. The functions here read either; the rest of the code
// asks them.

/** The tree's key; a text doc's key is its file's id. */
export const TREE = "";
/** The tree's `room` map has "layout" = DOCS in a split document (DocSet.split). */
export const DOCS = "docs";

export type DocListener = (key: string, update: Uint8Array, origin: unknown, doc: Y.Doc) => void;
export type TransactionListener = (key: string, tr: Y.Transaction) => void;

/** A text the set has but does not hold now (DocSet `unloaded`): load it first (the room's `need`). */
export class NotLoaded extends Error {
  constructor(readonly id: string) {
    super(`The text ${id} is not loaded`);
  }
}

export class DocSet {
  readonly tree: Y.Doc;
  /**
   * The texts the set has and does not hold (the room's: it loads a text as it is used, room.ts `need`). Reading or
   * making one throws NotLoaded: an empty doc in its place would take its edits over the journal's.
   */
  private readonly unloaded = new Set<string>();
  /** Whether each text has a doc of its own, as the room set it (else as its tree says: a tab's, the bridge's). */
  private readonly fixed: boolean | undefined;
  private readonly texts = new Map<string, Y.Doc>();
  private readonly keyOf = new WeakMap<Y.Doc, string>();
  private readonly listeners = new Set<DocListener>();
  private readonly ended = new Set<TransactionListener>();
  private readonly made = new Set<(key: string, doc: Y.Doc) => void>();
  private origin: unknown = null;
  private open = 0;

  constructor(opts: { gc?: boolean; clientID?: number; split?: boolean } = {}) {
    this.fixed = opts.split;
    this.tree = new Y.Doc({ gc: opts.gc ?? true });
    if (opts.clientID != null) this.tree.clientID = opts.clientID;
    this.watch(TREE, this.tree);
  }

  get clientID(): number {
    return this.tree.clientID;
  }

  /** Whether each text has a doc of its own (else every text is in the tree, as one doc): the room's `room` map says. */
  get split(): boolean {
    return this.fixed ?? this.tree.getMap("room").get("layout") === DOCS;
  }

  /** The doc under a key ("" the tree); undefined for a text the set does not hold. */
  doc(key: string): Y.Doc | undefined {
    return key == TREE || !this.split ? this.tree : this.texts.get(key);
  }

  /** The doc of file `id`'s text, made empty if the set holds none. */
  textDoc(id: string): Y.Doc {
    if (!this.split) return this.tree;
    let doc = this.texts.get(id);
    if (doc) return doc;
    if (this.unloaded.has(id)) throw new NotLoaded(id);
    doc = new Y.Doc({ gc: this.tree.gc });
    doc.clientID = this.tree.clientID;
    this.texts.set(id, doc);
    this.watch(id, doc);
    for (const f of this.made) f(id, doc);
    return doc;
  }

  /** Whether `id` is a text the set has and does not hold now. */
  isUnloaded(id: string): boolean {
    return this.unloaded.has(id);
  }

  /** The texts `ids` are the set's and not held: each loads with `load`. */
  holdsNot(ids: Iterable<string>): void {
    for (const id of ids) if (!this.texts.has(id)) this.unloaded.add(id);
  }

  /** Holds text `id` again, from its history: no update is heard of it (it changes nothing). */
  load(id: string, updates: Iterable<Uint8Array>): Y.Doc {
    const doc = new Y.Doc({ gc: this.tree.gc });
    doc.transact(() => {
      for (const u of updates) Y.applyUpdate(doc, u);
    });
    // (After: the history may hold the set's own edits, from before an unload. Yjs would take a new client for them.)
    doc.clientID = this.tree.clientID;
    this.unloaded.delete(id);
    this.texts.set(id, doc);
    this.watch(id, doc);
    for (const f of this.made) f(id, doc);
    return doc;
  }

  /** Holds text `id` no more: its history is the journal's (`load` takes it back). False: it is kept (`keep`). */
  unload(id: string): boolean {
    const doc = this.texts.get(id);
    if (!doc || this.kept.has(id)) return false;
    this.texts.delete(id);
    this.unloaded.add(id);
    doc.destroy();
    return true;
  }

  private readonly kept = new Map<string, number>();

  /** Keeps text `id` held until the call it gives back (an undo history of it, the index page): `unload` leaves it. */
  keep(id: string): () => void {
    this.kept.set(id, (this.kept.get(id) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = this.kept.get(id)! - 1;
      if (n) this.kept.set(id, n);
      else this.kept.delete(id);
    };
  }

  /** The key a doc of this set is under; undefined for a doc that is not one. */
  key(doc: Y.Doc): string | undefined {
    return this.keyOf.get(doc);
  }

  /** Every doc: the tree first, then each text doc. */
  *all(): Generator<[key: string, doc: Y.Doc]> {
    yield [TREE, this.tree];
    yield* this.texts;
  }

  /** Each update of any doc, with its key. Gives the call that stops it. */
  onUpdate(f: DocListener): () => void {
    this.listeners.add(f);
    return () => void this.listeners.delete(f);
  }

  /** Each transaction of any doc as it ends (Yjs's afterTransaction), with its doc's key. Gives the call that stops it. */
  onTransaction(f: TransactionListener): () => void {
    this.ended.add(f);
    return () => void this.ended.delete(f);
  }

  /** Each text doc the set makes from now on (a new file, or one loaded). Gives the call that stops it. */
  onDoc(f: (key: string, doc: Y.Doc) => void): () => void {
    this.made.add(f);
    return () => void this.made.delete(f);
  }

  /** The origin of the `transact` running now (null outside one): a doc made inside it takes it. */
  get transacting(): unknown {
    return this.open ? this.origin : null;
  }

  /** One change across the docs: a transaction on each, with `origin`, all ended together (see the Trap above). */
  transact<A>(f: () => A, origin: unknown = null): A {
    const docs = [...this.all()].map(([, d]) => d);
    const was = this.origin;
    this.origin = origin;
    this.open++;
    const nest = (i: number): A => (i == docs.length ? f() : docs[i].transact(() => nest(i + 1), origin));
    try {
      return nest(0);
    } finally {
      this.open--;
      this.origin = was;
    }
  }

  /** Applies an update to the doc under `key` (made if it is a text the set does not hold). */
  apply(key: string, update: Uint8Array, origin: unknown = null): void {
    Y.applyUpdate(key == TREE || !this.split ? this.tree : this.textDoc(key), update, origin);
  }

  destroy(): void {
    for (const [, d] of this.all()) d.destroy();
    this.texts.clear();
    this.listeners.clear();
    this.ended.clear();
    this.made.clear();
  }

  private watch(key: string, doc: Y.Doc): void {
    this.keyOf.set(doc, key);
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      for (const f of this.listeners) f(key, update, origin, doc);
    });
    doc.on("afterTransaction", (tr: Y.Transaction) => {
      for (const f of this.ended) f(key, tr);
    });
  }
}

/** Each doc's updates (a list of them with their keys, in order), as one update per key. */
export function mergeByKey(updates: Iterable<[key: string, update: Uint8Array]>): Map<string, Uint8Array> {
  const byKey = new Map<string, Uint8Array[]>();
  for (const [key, u] of updates) byKey.set(key, [...(byKey.get(key) ?? []), u]);
  return new Map([...byKey].map(([key, us]) => [key, us.length == 1 ? us[0] : Y.mergeUpdates(us)]));
}

// ------------------------------------------------------------ the tree's maps

/** Which files are texts, by id (in a set that is one doc, each one's Y.Text; split, `true`: its text has a doc). */
const filesMap = (set: DocSet) => set.tree.getMap<Y.Text | true>("files");
/** The ids of the text files (with a path or not). */
export const textIds = (set: DocSet): string[] => [...filesMap(set).keys()];
/** Whether `id` is a text file's. */
export const isText = (set: DocSet, id: string) => filesMap(set).has(id);
/** Whether the file at `path` is a text (held or not: DocSet `unloaded`). */
export const isTextFile = (set: DocSet, path: string) => isText(set, idAt(set, path) ?? "");
/** A text doc's own text (split: under `file`). */
const fileMap = (doc: Y.Doc) => doc.getMap<Y.Text>("file");
/** The text of file `id`; undefined if it is not a text, or its doc is not held. */
export function textOf(set: DocSet, id: string): Y.Text | undefined {
  const t = filesMap(set).get(id);
  if (t == null) return undefined;
  if (!set.split) return t as Y.Text;
  if (set.isUnloaded(id)) throw new NotLoaded(id);
  return set.doc(id) && fileMap(set.doc(id)!).get("text");
}
/** Each other file's content hash, by the file's id. */
export const assetsById = (set: DocSet) => set.tree.getMap<string>("assets");
/** Each file's path now, by the file's id. */
export const pathsById = (set: DocSet) => set.tree.getMap<string>("paths");
/** The name tag of each Yjs client that wrote a doc (each doc of a set has its own). */
export const authors = (doc: Y.Doc) => doc.getMap<Author>("authors");
export const folders = (set: DocSet) => set.tree.getMap<boolean>("folders");
/** The room's own facts: its `epoch` (which history this is), the `lock` for source edits, the `title` that someone set (room.ts). */
export const roomInfo = (set: DocSet) => set.tree.getMap<string>("room");
/**
 * What an undo history of one doc of the set takes back: of the tree, each file's path (and in a set that is one doc,
 * its text); of a text's doc, its text.
 */
export const undoScope = (set: DocSet, doc: Y.Doc = set.tree): Y.AbstractType<any>[] =>
  doc === set.tree ? [filesMap(set), pathsById(set)] : [fileMap(doc)];

/** The Yjs types whose changes are a change of the tree (a file made, gone, moved, or its hash). */
export const treeMaps = (set: DocSet): Y.Map<any>[] => [filesMap(set), assetsById(set), pathsById(set)];

// ------------------------------------------------------------ the files, by path

/** A new file's id: nothing of its path is in it. */
const newFileId = () => `f_${randomToken(9)}`;

/** Each set's files by path, worked out when asked and kept until the tree changes. */
const byPath = new WeakMap<DocSet, { ids: Map<string, string> | null }>();

/** Path -> id, of every file the set holds (a text or a hash, with a path), in the paths' order. */
function index(set: DocSet): Map<string, string> {
  let kept = byPath.get(set);
  if (!kept) {
    const made = (kept = { ids: null as Map<string, string> | null });
    byPath.set(set, made);
    for (const map of treeMaps(set)) map.observe(() => void (made.ids = null));
  }
  if (kept.ids) return kept.ids;
  const ids = new Map<string, string>();
  const texts = filesMap(set),
    hashes = assetsById(set);
  for (const [id, path] of pathsById(set)) {
    if (!texts.has(id) && !hashes.has(id)) continue;
    const other = ids.get(path);
    if (other == null || id < other) ids.set(path, id);
  }
  return (kept.ids = new Map([...ids].sort(([a], [b]) => (a < b ? -1 : 1))));
}
/** After a change of the three maps inside a transaction (their observers run only at its end). */
function changed(set: DocSet): void {
  const kept = byPath.get(set);
  if (kept) kept.ids = null;
}

/** The id of the file at a path. */
export const idAt = (set: DocSet, path: string): string | undefined => index(set).get(path);
/** Where a file is now; undefined if the doc holds no such file. */
export const pathOf = (set: DocSet, id: string): string | undefined =>
  isText(set, id) || assetsById(set).has(id) ? pathsById(set).get(id) : undefined;
/** The text of the text file at a path. */
export function textAt(set: DocSet, path: string): Y.Text | undefined {
  const id = idAt(set, path);
  return id == null ? undefined : textOf(set, id);
}
/** The content hash of the file at a path, if it is kept whole (not a text). */
export function assetAt(set: DocSet, path: string): string | undefined {
  const id = idAt(set, path);
  return id == null || isText(set, id) ? undefined : assetsById(set).get(id);
}
/** Each file's id, by its path: what the journal keeps of the tree (document/store/storage.ts, Commit.ids). */
export const fileIds = (set: DocSet): Record<string, string> => Object.fromEntries(index(set));
/**
 * The id of a file that comes back at `path` in a doc that lost its history: the one that the journal last said the
 * path had; with no record of it, the path (a file from before files had ids had that one, and its comments name it).
 * Undefined (a new id) if a file has each of them, or one is at the path.
 */
export const idFor = (set: DocSet, path: string, ids: Record<string, string>): string | undefined =>
  hasFile(set, path) ? undefined : [ids[path], path].find((id) => id != null && !isText(set, id) && !assetsById(set).has(id));
/** Whether a file is at a path. */
export const hasFile = (set: DocSet, path: string) => index(set).has(path);
/** Every file's path, text and other, sorted. */
export const filePaths = (set: DocSet): string[] => [...index(set).keys()];
/** Every text file: its path and its text, in the paths' order. */
export function texts(set: DocSet): [path: string, text: Y.Text][] {
  const out: [string, Y.Text][] = [];
  for (const [path, id] of index(set)) {
    const t = textOf(set, id);
    if (t) out.push([path, t]);
  }
  return out;
}
/** Every file kept whole: its path and its content hash, in the paths' order. */
export function assets(set: DocSet): [path: string, hash: string][] {
  const out: [string, string][] = [];
  for (const [path, id] of index(set)) {
    const h = isText(set, id) ? undefined : assetsById(set).get(id);
    if (h != null) out.push([path, h]);
  }
  return out;
}
/** The id of the file that a text is: split, its doc's key; one doc, the key it is under. */
function idOfText(set: DocSet, t: Y.AbstractType<any>): string | null {
  if (set.split) {
    const key = t.doc ? set.key(t.doc) : undefined;
    return key == null || key == TREE ? null : key;
  }
  const item = t._item;
  return item && item.parent === filesMap(set) && item.parentSub != null ? item.parentSub : null;
}

/**
 * Makes `text` the text file at `path`: in place of the file there (which keeps its id), else as a new file (`id`: the
 * one it had, where a record says so). Inside the caller's transaction, as each of these.
 */
export function putText(set: DocSet, path: string, text: Y.Text, id = idAt(set, path) ?? newFileId()): string {
  if (!set.split) filesMap(set).set(id, text);
  else {
    if (filesMap(set).get(id) !== true) filesMap(set).set(id, true);
    const doc = set.textDoc(id);
    doc.transact(() => fileMap(doc).set("text", text), set.transacting);
  }
  if (assetsById(set).has(id)) assetsById(set).delete(id);
  if (pathsById(set).get(id) != path) pathsById(set).set(id, path);
  changed(set);
  return id;
}
/** Makes the file at `path` one kept whole, with this content hash: the file there (which keeps its id), else a new file. */
export function putAsset(set: DocSet, path: string, hash: string, id = idAt(set, path) ?? newFileId()): string {
  if (assetsById(set).get(id) != hash) assetsById(set).set(id, hash);
  if (isText(set, id)) filesMap(set).delete(id);
  if (pathsById(set).get(id) != path) pathsById(set).set(id, path);
  changed(set);
  return id;
}
/** Takes the file at `path` out of the doc; whether there was one. */
export function dropFile(set: DocSet, path: string): boolean {
  const id = idAt(set, path);
  if (id == null) return false;
  filesMap(set).delete(id);
  assetsById(set).delete(id);
  pathsById(set).delete(id);
  changed(set);
  return true;
}
/** The file at `from` is at `to` from now on: the same file, with its text and its history. False: there is none at `from`. */
export function movePath(set: DocSet, from: string, to: string): boolean {
  const id = idAt(set, from);
  if (id == null) return false;
  pathsById(set).set(id, to);
  changed(set);
  return true;
}

/** The first path like `path` that isn't `taken`: "notes (2).md". */
function freePath(path: string, taken: (path: string) => boolean): string {
  const cut = extAt(path);
  for (let n = 2; ; n++) {
    const p = `${path.slice(0, cut)} (${n})${path.slice(cut)}`;
    if (!taken(p)) return p;
  }
}

/**
 * Every file has one path, and no two files have one: the trees of all who hold the doc agree, and no file is out of
 * sight. The room does it, as it opens (`tr` null) and after a tab's update (`tr`, before the tabs hear of it):
 *   - a file with no path gets its id as its path: a file from before files had ids, whose id is its first path
 *     (and one that a client from before then made);
 *   - of two files that say one path (each made off the network), the one that had it first keeps it, and the other
 *     gets a path beside it ("notes (2).md"): both stay;
 *   - a path whose file is gone, goes.
 * Gives the writes to do, in the caller's transaction; null for a doc in order.
 */
export function nameFiles(set: DocSet, tr: Y.Transaction | null): (() => void) | null {
  const paths = pathsById(set),
    live = (id: string) => isText(set, id) || assetsById(set).has(id);
  /** The files whose path this update wrote: they come after the ones that were there. */
  const late = new Set(tr?.changed.get(paths as Y.AbstractType<any>) ?? []);
  const ids = [...new Set([...textIds(set), ...assetsById(set).keys()])].sort();
  const taken = new Map<string, string>(),
    put: [id: string, path: string][] = [];
  for (const id of [...ids.filter((id) => paths.has(id) && !late.has(id)), ...ids.filter((id) => !paths.has(id) || late.has(id))]) {
    const said = paths.get(id) ?? id;
    const path = taken.has(said) ? freePath(said, (p) => taken.has(p)) : said;
    taken.set(path, id);
    if (paths.get(id) != path) put.push([id, path]);
  }
  const gone = [...paths.keys()].filter((id) => !live(id));
  if (!put.length && !gone.length) return null;
  return () => {
    for (const id of gone) paths.delete(id);
    for (const [id, path] of put) paths.set(id, path);
    changed(set);
  };
}

/**
 * The ids of the files whose text a transaction of the doc under `key` changed, or which it made a text or took away
 * as one. A text doc's name tags and moves alone are no change of its file.
 */
export function textsTouched(set: DocSet, key: string, tr: Y.Transaction): Set<string> {
  const out = new Set<string>();
  if (set.split && key != TREE) {
    const own = fileMap(tr.doc) as Y.AbstractType<any>;
    for (const type of tr.changed.keys()) if (type === own || type._item?.parent === own) return out.add(key);
    return out;
  }
  const files = filesMap(set) as Y.AbstractType<any>;
  for (const [type, keys] of tr.changed) {
    if (type === files) for (const id of keys) if (id != null) out.add(id);
    if (!set.split && type._item?.parent === files) {
      const id = idOfText(set, type);
      if (id != null) out.add(id);
    }
  }
  return out;
}

/**
 * The paths of the files that a transaction of the doc under `key` changed: a text that changed, a file made or taken
 * away, and a file that moved (the path it left, and the one it has now). `hashes` false: but a file kept whole whose
 * content alone changed.
 * Trap: a doc whose maps nobody asked for before the transaction ran gives nothing (Yjs makes a map anew when it is
 * first asked for, and the transaction names the one before).
 */
export function pathsTouched(set: DocSet, key: string, tr: Y.Transaction, hashes = true): Set<string> {
  const paths = pathsById(set);
  const out = new Set<string>();
  const at = (id: string | null) => {
    const path = id == null ? undefined : paths.get(id);
    if (path != null) out.add(path);
  };
  for (const id of textsTouched(set, key, tr)) at(id);
  if (set.split && key != TREE) return out;
  for (const [type, keys] of tr.changed) {
    if (hashes && type === (assetsById(set) as Y.AbstractType<any>)) for (const id of keys) at(id);
    else if (type === (paths as Y.AbstractType<any>))
      for (const [id, was] of new Y.YMapEvent(paths, tr, keys).keys) {
        if (typeof was.oldValue == "string") out.add(was.oldValue);
        at(id);
      }
  }
  return out;
}

/**
 * The set a saved history makes (each doc's updates by its key; `split`: a doc for each text), or null if it doesn't
 * load whole or has no epoch (a new one starts).
 */
export function docOf(docs: Map<string, Uint8Array[]>, split: boolean, log: (line: string) => void): DocSet | null {
  const doc = new DocSet({ split });
  try {
    for (const [key, updates] of docs) {
      const d = key == TREE ? doc.tree : doc.textDoc(key);
      d.transact(() => {
        for (const u of updates) Y.applyUpdate(d, u);
      });
    }
  } catch (e) {
    log(`  saved room state unreadable, starting afresh: ${(e as Error).message}`);
    return null;
  }
  if (roomInfo(doc).get("epoch")) return doc;
  log("  saved room state has no epoch; starting afresh");
  return null;
}

/** Files the room holds as text (a Typst or LaTeX source too: people edit it live, as a page's text); anything else is an asset. */
const TEXT = /\.(html?|md|markdown|css|js|mjs|cjs|ts|json|svg|txt|xml|csv|ya?ml|toml|typ|tex)$/i;
export const isTextPath = (path: string) => TEXT.test(path);
/**
 * The most bytes a file can have and still be text: a file that arrives whole bigger than this is a blob (D5: two
 * kinds). The bridge asks it too, so that a file in a folder is the kind Erga makes it.
 */
export const TEXT_MAX = 2_000_000;

/** What an agent calls itself ("Pete’s agent"). Its work is attributed to its person, via it: byLine. */
export const agentName = (owner: string) => `${owner}’s agent`;

/** Records who this doc's client is, so its edits can be attributed. */
export function introduce(doc: Y.Doc, me: Author): void {
  doc.transact(() => authors(doc).set(String(doc.clientID), me));
}

/**
 * Who made a transaction: the clients whose clocks it advanced. An edit that
 * only deletes advances no clock, so each participant also re-stamps its
 * `authors` entry in a transaction that deletes without inserting (`stamp`).
 */
export function authorOf(doc: Y.Doc, tr: Y.Transaction): Author | null {
  const moved = (client: number) => (tr.beforeState.get(client) ?? 0) != tr.afterState.get(client);
  // A tag written with the change names it (the room put a tab's right, as its own client: that one wrote no text).
  // (By its entries: a type that came in an update before anyone asked for the map is another object, with the same.)
  const map = authors(doc);
  for (const [type, keys] of tr.changed)
    if (type._map === map._map)
      for (const key of keys) {
        const a = key && moved(Number(key)) ? map.get(key) : undefined;
        if (a) return a;
      }
  for (const [client, clock] of tr.afterState) {
    if ((tr.beforeState.get(client) ?? 0) == clock) continue;
    const a = authors(doc).get(String(client));
    if (a) return a;
  }
  return null;
}

/**
 * After a tab's update, as its participant `author`: the Yjs clients that it wrote for (`wrote`), and the name tags to
 * put right (`right`): the tag of each of those clients is the participant's, and any other tag that the update
 * changed goes back (undefined: there was none).
 */
export function rightTags(doc: Y.Doc, tr: Y.Transaction, author: Author): { right: Map<string, Author | undefined>; wrote: Set<string> } {
  const tags = authors(doc);
  const right = new Map<string, Author | undefined>();
  const wrote = new Set<string>();
  for (const [client, clock] of tr.afterState) if ((tr.beforeState.get(client) ?? 0) < clock) wrote.add(String(client));
  for (const key of wrote) if (!sameAuthor(tags.get(key), author)) right.set(key, author);
  const changed = tr.changed.get(tags as Y.AbstractType<any>);
  if (changed) for (const [key, was] of new Y.YMapEvent(tags, tr, changed).keys) if (!wrote.has(key)) right.set(key, was.oldValue);
  return { right, wrote };
}

/**
 * One change across `set`'s docs, with `origin`, whose name tag is `author`: written in each doc that the change wrote,
 * when it differs from the one there (`tagged`: each doc's, by its key, kept by the caller), and again for a change
 * that only deletes (which moves no clock). Every change made there has the set's one client (the room's: room.ts).
 */
export function asAuthor<A>(set: DocSet, author: Author, tagged: Map<string, Author>, origin: unknown, f: () => A): A {
  return set.transact(() => {
    const me = set.clientID;
    const docs = [...set.all()].map(([key, d]) => ({ key, d, before: Y.getState(d.store, me) }));
    const a = f();
    for (const { key, d, before } of docs) {
      const inserted = Y.getState(d.store, me) != before;
      if (inserted ? tagged.get(key) !== author : !!d._transaction?.deleteSet.clients.size) {
        authors(d).set(String(me), author);
        tagged.set(key, author);
      }
    }
    // A text made in it has a doc made in it, whose own transaction has ended (the Trap at the top): its tag follows.
    const had = new Set(docs.map(({ key }) => key));
    for (const [key, d] of set.all())
      if (!had.has(key)) {
        d.transact(() => authors(d).set(String(me), author), origin);
        tagged.set(key, author);
      }
    return a;
  }, origin);
}

/** Inside a local transaction that only deleted, marks it as ours (see `authorOf`). */
export function stamp(doc: Y.Doc, me: Author): void {
  authors(doc).set(String(doc.clientID), me);
}

/**
 * Applies a CodeMirror change set to a Y.Text (inside the caller's transaction). A change that moves an element says
 * so in the doc (moves.ts), for what another person types in the element at that moment.
 */
export function applyChanges(text: Y.Text, changes: ChangeSet): { inserted: boolean; deleted: boolean } {
  const moved = moving(text, changes);
  let adj = 0,
    n = 0,
    inserted = false,
    deleted = false;
  changes.iterChanges((fromA, toA, _fromB, _toB, ins) => {
    const insert = ins.sliceString(0, ins.length, "\n");
    if (toA > fromA) {
      text.delete(fromA + adj, toA - fromA);
      deleted = true;
    }
    if (insert) {
      moved?.came(n);
      text.insert(fromA + adj, insert);
      inserted = true;
    }
    adj += insert.length - (toA - fromA);
    n++;
  });
  moved?.done();
  return { inserted, deleted };
}

/** A Y.Text event's delta as a CodeMirror change set over the text before it. */
export function deltaToChanges(delta: Y.YTextEvent["delta"], length: number): ChangeSet {
  const specs: ChangeSpec[] = [];
  let pos = 0;
  for (const op of delta) {
    if (op.retain != null) pos += op.retain;
    else if (op.delete != null) {
      specs.push({ from: pos, to: pos + op.delete });
      pos += op.delete;
    } else if (typeof op.insert == "string") specs.push({ from: pos, insert: op.insert });
  }
  return ChangeSet.of(specs, length);
}

// ------------------------------------------------------------ state vectors

/**
 * A participant's state vectors, one per doc it holds, so another can wait until it has seen everything the first had
 * (view_page renders the agent's latest edits).
 */
export const stateVector = (set: DocSet): string =>
  JSON.stringify(Object.fromEntries([...set.all()].map(([key, doc]) => [key, base64(Y.encodeStateVector(doc))])));

/** Whether `set` holds everything that `vector` (stateVector's) names, in each doc. */
export function hasSeen(set: DocSet, vector: string): boolean {
  for (const [key, sv] of Object.entries(JSON.parse(vector) as Record<string, string>)) {
    const doc = set.doc(key);
    if (!doc || !holds(doc, fromBase64(sv))) return false;
  }
  return true;
}

// ------------------------------------------------------------ a set's state as bytes
//
// What a tab keeps of its set (page-runtime/room/kept.ts), and hands to the page that loads in its place (collab.ts,
// held): each doc's update with its key, docs with nothing in them left out.

/** Each doc's update, by its key, as one value: how many, then each key and update. */
export function writeDocs(updates: Iterable<[key: string, update: Uint8Array]>): Uint8Array {
  const list = [...updates];
  const e = new Encoder();
  e.writeUint(list.length);
  for (const [key, u] of list) {
    e.writeString(key);
    e.writeBytes(u);
  }
  return e.toBytes();
}

/** What writeDocs wrote. */
export function readDocs(bytes: Uint8Array): Map<string, Uint8Array> {
  const d = new Decoder(bytes);
  const docs = new Map<string, Uint8Array>();
  for (let n = d.readUint(); n > 0; n--) docs.set(d.readString(), d.readBytes());
  if (!d.done()) throw new Error("Docs with bytes after their end");
  return docs;
}

/** What `set` holds beyond `have` (each doc's state vector, by its key; none: all of that doc), as writeDocs writes it. */
export const docsUpdate = (set: DocSet, have = new Map<string, Uint8Array>()): Uint8Array =>
  writeDocs(
    [...set.all()]
      .map(([key, doc]): [string, Uint8Array] => [key, Y.encodeStateAsUpdate(doc, have.get(key))])
      .filter(([, u]) => u.length > 2)
  );

/** Several values of writeDocs as one: each doc's updates merged. */
export const mergeDocs = (values: Uint8Array[]): Uint8Array =>
  values.length == 1 ? values[0] : writeDocs(mergeByKey(values.flatMap((v) => [...readDocs(v)])));

/** Each doc's update (readDocs) into `set`, the tree's first (it says whether the set is split), as one change. */
export function applyDocs(set: DocSet, docs: Map<string, Uint8Array>, origin: unknown = null): void {
  set.transact(() => {
    const tree = docs.get(TREE);
    if (tree) set.apply(TREE, tree, origin);
    for (const [key, u] of docs) if (key != TREE) set.apply(key, u, origin);
  }, origin);
}

/** Each doc's state vector in a value of writeDocs, by its key. */
export const docsVectors = (value: Uint8Array): Map<string, Uint8Array> =>
  new Map([...readDocs(value)].map(([key, u]) => [key, Y.encodeStateVectorFromUpdate(u)]));

/** Whether a doc holds everything that a state vector of it names. */
export function holds(doc: Y.Doc, sv: Uint8Array): boolean {
  for (const [client, clock] of Y.decodeStateVector(sv)) if (Y.getState(doc.store, client) < clock) return false;
  return true;
}

/**
 * Who reads a document's versions (the list, an old file, a diff): only people who may edit it. A version may hold
 * text that its authors removed before they shared the document.
 */
export const EDITORS_READ_VERSIONS = "Only people who can edit a document read its versions.";

// ------------------------------------------------------------ the migration to a split document
//
// A document saved as one doc (its texts in the tree's `files`, as Y.Text) becomes a split one once, as it loads
// (document/store/storage.ts, stateStoreOf). Each text's doc is its text alone, made by one fixed client (MIGRATED)
// in one insert: a migration made again (after a crash before it was done) makes the same docs, so what was anchored
// to them meanwhile (a comment's positions) stays right. The name tags of the old characters and the moves go; the
// files keep their ids, paths and hashes; the history starts a new epoch, so a tab or a bridge that held the old
// one loads again rather than merging into it.

/** The Yjs client that a migrated document's docs are made by. Never a tab's: Yjs never gives a client id 0. */
export const MIGRATED = 0;

/** A text's doc as the migration makes it: the same each time for the same text. */
function migratedText(text: string): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = MIGRATED;
  fileMap(doc).set("text", new Y.Text(text));
  return doc;
}

/**
 * The docs of a split document, from `old`, one doc with every text in it: each text's state, made when it is
 * asked for (`texts`: a large document's texts are not all in memory at once; each goes out of `old` once it is
 * made), and the tree's, of history `epoch`. `move`: where an old relative position in text `id`
 * (Y.encodeRelativePosition) is in its new doc; null for one that names no live character of it (a deleted one, or
 * one of a new doc already). Trap: `move` reads the old texts: ask it before `texts`.
 */
export function migrate(
  old: Y.Doc,
  epoch: string
): { tree: Uint8Array; texts: () => Generator<[id: string, state: Uint8Array]>; move: (id: string, pos: Uint8Array) => Uint8Array | null } {
  const files = old.getMap<Y.Text>("files");
  const tree = new Y.Doc();
  tree.clientID = MIGRATED;
  tree.transact(() => {
    for (const id of [...files.keys()].sort()) tree.getMap<true>("files").set(id, true);
    for (const name of ["assets", "paths", "folders", "room"]) {
      const to = tree.getMap(name);
      for (const [k, v] of old.getMap(name)) to.set(k, v);
    }
    tree.getMap("room").set("epoch", epoch);
    tree.getMap("room").set("layout", DOCS);
  });
  let cached: [string, Y.Text] | null = null;
  return {
    tree: Y.encodeStateAsUpdate(tree),
    texts: function* () {
      for (const id of [...files.keys()].sort()) {
        const text = files.get(id)!;
        const doc = migratedText(text.toString());
        yield [id, Y.encodeStateAsUpdate(doc)];
        doc.destroy();
        // (Its characters go from the old doc, which lets their strings go: a 20 MB document holds one text twice, not all.)
        old.transact(() => text.delete(0, text.length));
      }
    },
    move(id, pos) {
      const text = files.get(id);
      if (!text) return null;
      const rel = Y.decodeRelativePosition(pos);
      if (!rel.item || Y.getState(old.store, rel.item.client) <= rel.item.clock) return null;
      const item = Y.getItem(old.store, rel.item);
      if (!(item instanceof Y.Item) || item.deleted) return null;
      const at = Y.createAbsolutePositionFromRelativePosition(rel, old, false);
      if (!at || at.type !== text) return null;
      if (cached?.[0] != id) cached = [id, fileMap(migratedText(text.toString())).get("text")!];
      return Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(cached[1], at.index, rel.assoc));
    },
  };
}

/**
 * A change (`tr`, of the tree) that wrote a text into `files` as the layout before did (a Y.Text: a tab or a bridge
 * of before the migration) puts in a split document's tree what it never holds: what makes each such text one of its
 * own doc, as the room does at once (null: none). The tree keeps no text.
 */
export function reshape(set: DocSet, tr: Y.Transaction): (() => void) | null {
  const files = filesMap(set);
  const keys = set.split ? tr.changed.get(files as Y.AbstractType<any>) : null;
  const old = [...(keys ?? [])].filter((id): id is string => id != null && files.get(id) instanceof Y.Text);
  if (!old.length) return null;
  return () => {
    for (const id of old) {
      const text = files.get(id);
      if (!(text instanceof Y.Text)) continue;
      const words = text.toString();
      files.set(id, true);
      const doc = set.textDoc(id);
      if (!fileMap(doc).has("text")) doc.transact(() => fileMap(doc).set("text", new Y.Text(words)), set.transacting);
    }
  };
}
