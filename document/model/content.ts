// The shared document: what a document room holds and every tab replicates.
// Shared by the host and the shell, so both sides agree on its shape.
//
//   files    id -> Y.Text, one per text file in the folder (pages, stylesheets, scripts).
//   assets   id -> content hash, for every other file. The bytes stay in
//            storage; the hash is the versioned reference (last write wins),
//            so a changed image re-renders the page.
//   paths    id -> where the file is now: its path, relative, with "/" separators. A rename or a move writes only
//            this. A file's id never changes: its text, its history and what is anchored to its characters (a
//            comment, a caret) stay with it. A file made before files had ids has its first path as its id (the
//            room gives it its entry here as it opens: document/room/room.ts, nameFiles).
//   authors  Yjs client id -> who that client is: the name tag that a tab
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
//            history came from.
//
// Trap: a key of `files` or `assets` is an id, never a path. Ask for a file by its path with the functions here
// (textAt, assetAt, idAt, pathOf), and change the tree with putText, putAsset, dropFile and movePath: they keep the
// three maps together. A file with no path, and a path whose file is gone, are no file: nothing lists them. Of two
// files that say one path (each made off the network), the one with the smaller id has it until the room gives the
// other one a path of its own (room.ts, nameFiles).

import * as Y from "yjs";
import { ChangeSet, type ChangeSpec } from "@codemirror/state";
import { sameAuthor, type Author } from "../../shared/author.ts";
import { base64, fromBase64, randomToken } from "../../shared/bytes.ts";

/** Each text file's text, by the file's id. */
export const textsById = (doc: Y.Doc) => doc.getMap<Y.Text>("files");
/** Each other file's content hash, by the file's id. */
export const assetsById = (doc: Y.Doc) => doc.getMap<string>("assets");
/** Each file's path now, by the file's id. */
export const pathsById = (doc: Y.Doc) => doc.getMap<string>("paths");
export const authors = (doc: Y.Doc) => doc.getMap<Author>("authors");
export const folders = (doc: Y.Doc) => doc.getMap<boolean>("folders");
/** The room's own facts: its `epoch` (which history this is), the `lock` for source edits, the `title` that someone set (room.ts). */
export const roomInfo = (doc: Y.Doc) => doc.getMap<string>("room");

// ------------------------------------------------------------ the files, by path

/** A new file's id: nothing of its path is in it. */
export const newFileId = () => `f_${randomToken(9)}`;

/** Each doc's files by path, worked out when asked and kept until the tree changes. */
const byPath = new WeakMap<Y.Doc, { ids: Map<string, string> | null }>();

/** Path -> id, of every file the doc holds (a text or a hash, with a path), in the paths' order. */
function index(doc: Y.Doc): Map<string, string> {
  let kept = byPath.get(doc);
  if (!kept) {
    const made = (kept = { ids: null as Map<string, string> | null });
    byPath.set(doc, made);
    for (const map of [textsById(doc), assetsById(doc), pathsById(doc)]) map.observe(() => void (made.ids = null));
  }
  if (kept.ids) return kept.ids;
  const ids = new Map<string, string>();
  const texts = textsById(doc),
    hashes = assetsById(doc);
  for (const [id, path] of pathsById(doc)) {
    if (!texts.has(id) && !hashes.has(id)) continue;
    const other = ids.get(path);
    if (other == null || id < other) ids.set(path, id);
  }
  return (kept.ids = new Map([...ids].sort(([a], [b]) => (a < b ? -1 : 1))));
}
/** After a change of the three maps inside a transaction (their observers run only at its end). */
function changed(doc: Y.Doc): void {
  const kept = byPath.get(doc);
  if (kept) kept.ids = null;
}

/** The id of the file at a path. */
export const idAt = (doc: Y.Doc, path: string): string | undefined => index(doc).get(path);
/** Where a file is now; undefined if the doc holds no such file. */
export const pathOf = (doc: Y.Doc, id: string): string | undefined =>
  textsById(doc).has(id) || assetsById(doc).has(id) ? pathsById(doc).get(id) : undefined;
/** The text of the text file at a path. */
export function textAt(doc: Y.Doc, path: string): Y.Text | undefined {
  const id = idAt(doc, path);
  return id == null ? undefined : textsById(doc).get(id);
}
/** The content hash of the file at a path, if it is kept whole (not a text). */
export function assetAt(doc: Y.Doc, path: string): string | undefined {
  const id = idAt(doc, path);
  return id == null || textsById(doc).has(id) ? undefined : assetsById(doc).get(id);
}
/** Each file's id, by its path: what the journal keeps of the tree (document/store/storage.ts, Commit.ids). */
export const fileIds = (doc: Y.Doc): Record<string, string> => Object.fromEntries(index(doc));
/**
 * The id of a file that comes back at `path` in a doc that lost its history: the one that the journal last said the
 * path had; with no record of it, the path (a file from before files had ids had that one, and its comments name it).
 * Undefined (a new id) if a file has each of them, or one is at the path.
 */
export const idFor = (doc: Y.Doc, path: string, ids: Record<string, string>): string | undefined =>
  hasFile(doc, path) ? undefined : [ids[path], path].find((id) => id != null && !textsById(doc).has(id) && !assetsById(doc).has(id));
/** Whether a file is at a path. */
export const hasFile = (doc: Y.Doc, path: string) => index(doc).has(path);
/** Every file's path, text and other, sorted. */
export const filePaths = (doc: Y.Doc): string[] => [...index(doc).keys()];
/** Every text file: its path and its text, in the paths' order. */
export function texts(doc: Y.Doc): [path: string, text: Y.Text][] {
  const out: [string, Y.Text][] = [];
  for (const [path, id] of index(doc)) {
    const t = textsById(doc).get(id);
    if (t) out.push([path, t]);
  }
  return out;
}
/** Every file kept whole: its path and its content hash, in the paths' order. */
export function assets(doc: Y.Doc): [path: string, hash: string][] {
  const out: [string, string][] = [];
  for (const [path, id] of index(doc)) {
    const h = textsById(doc).has(id) ? undefined : assetsById(doc).get(id);
    if (h != null) out.push([path, h]);
  }
  return out;
}
/** The id of the file that a text is (the key it is under). */
export function idOfText(t: Y.AbstractType<any>): string | null {
  const item = t._item;
  return item && item.parent instanceof Y.Map && item.parentSub != null ? item.parentSub : null;
}
/** Where the file of a text is now. */
export function pathOfText(doc: Y.Doc, t: Y.AbstractType<any>): string | undefined {
  const id = t._item?.parent === textsById(doc) ? idOfText(t) : null;
  return id == null ? undefined : pathOf(doc, id);
}

/**
 * Makes `text` the text file at `path`: in place of the file there (which keeps its id), else as a new file (`id`: the
 * one it had, where a record says so). Inside the caller's transaction, as each of these.
 */
export function putText(doc: Y.Doc, path: string, text: Y.Text, id = idAt(doc, path) ?? newFileId()): string {
  textsById(doc).set(id, text);
  if (assetsById(doc).has(id)) assetsById(doc).delete(id);
  if (pathsById(doc).get(id) != path) pathsById(doc).set(id, path);
  changed(doc);
  return id;
}
/** Makes the file at `path` one kept whole, with this content hash: the file there (which keeps its id), else a new file. */
export function putAsset(doc: Y.Doc, path: string, hash: string, id = idAt(doc, path) ?? newFileId()): string {
  if (assetsById(doc).get(id) != hash) assetsById(doc).set(id, hash);
  if (textsById(doc).has(id)) textsById(doc).delete(id);
  if (pathsById(doc).get(id) != path) pathsById(doc).set(id, path);
  changed(doc);
  return id;
}
/** Takes the file at `path` out of the doc; whether there was one. */
export function dropFile(doc: Y.Doc, path: string): boolean {
  const id = idAt(doc, path);
  if (id == null) return false;
  textsById(doc).delete(id);
  assetsById(doc).delete(id);
  pathsById(doc).delete(id);
  changed(doc);
  return true;
}
/** The file at `from` is at `to` from now on: the same file, with its text and its history. False: there is none at `from`. */
export function movePath(doc: Y.Doc, from: string, to: string): boolean {
  const id = idAt(doc, from);
  if (id == null) return false;
  pathsById(doc).set(id, to);
  changed(doc);
  return true;
}

/** The first path like `path` that isn't `taken`: "notes (2).md". */
export function freePath(path: string, taken: (path: string) => boolean): string {
  const dot = path.lastIndexOf(".");
  const cut = dot > path.lastIndexOf("/") + 1 ? dot : path.length;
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
export function nameFiles(doc: Y.Doc, tr: Y.Transaction | null): (() => void) | null {
  const paths = pathsById(doc),
    live = (id: string) => textsById(doc).has(id) || assetsById(doc).has(id);
  /** The files whose path this update wrote: they come after the ones that were there. */
  const late = new Set(tr?.changed.get(paths as Y.AbstractType<any>) ?? []);
  const ids = [...new Set([...textsById(doc).keys(), ...assetsById(doc).keys()])].sort();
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
    changed(doc);
  };
}

/**
 * The paths of the files that a transaction changed: a text that changed, a file made or taken away, and a file that
 * moved (the path it left, and the one it has now). `hashes` false: but a file kept whole whose content alone changed.
 * Trap: a doc whose maps nobody asked for before the transaction ran gives nothing (Yjs makes a map anew when it is
 * first asked for, and the transaction names the one before).
 */
export function pathsTouched(doc: Y.Doc, tr: Y.Transaction, hashes = true): Set<string> {
  const texts = textsById(doc) as Y.AbstractType<any>,
    paths = pathsById(doc);
  const out = new Set<string>();
  const at = (id: string | null) => {
    const path = id == null ? undefined : paths.get(id);
    if (path != null) out.add(path);
  };
  for (const [type, keys] of tr.changed) {
    if (type === texts || (hashes && type === (assetsById(doc) as Y.AbstractType<any>))) for (const id of keys) at(id);
    else if (type === (paths as Y.AbstractType<any>))
      for (const [id, was] of new Y.YMapEvent(paths, tr, keys).keys) {
        if (typeof was.oldValue == "string") out.add(was.oldValue);
        at(id);
      }
    else if (type._item?.parent === texts) at(idOfText(type));
  }
  return out;
}

/** The doc a saved history makes, or null if it doesn't load whole or has no epoch (a new one starts). */
export function docOf(updates: Uint8Array[], log: (line: string) => void): Y.Doc | null {
  const doc = new Y.Doc();
  try {
    doc.transact(() => {
      for (const u of updates) Y.applyUpdate(doc, u);
    });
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

/** Inside a local transaction that only deleted, marks it as ours (see `authorOf`). */
export function stamp(doc: Y.Doc, me: Author): void {
  authors(doc).set(String(doc.clientID), me);
}

/** Applies a CodeMirror change set to a Y.Text (inside the caller's transaction). */
export function applyChanges(text: Y.Text, changes: ChangeSet): { inserted: boolean; deleted: boolean } {
  let adj = 0,
    inserted = false,
    deleted = false;
  changes.iterChanges((fromA, toA, _fromB, _toB, ins) => {
    const insert = ins.sliceString(0, ins.length, "\n");
    if (toA > fromA) {
      text.delete(fromA + adj, toA - fromA);
      deleted = true;
    }
    if (insert) {
      text.insert(fromA + adj, insert);
      inserted = true;
    }
    adj += insert.length - (toA - fromA);
  });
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
 * A participant's state vector, so another can wait until it has seen
 * everything the first had (view_page renders the agent's latest edits).
 */
export const stateVector = (doc: Y.Doc) => base64(Y.encodeStateVector(doc));

export function hasSeen(doc: Y.Doc, vector: string): boolean {
  const want = Y.decodeStateVector(fromBase64(vector));
  for (const [client, clock] of want) if (Y.getState(doc.store, client) < clock) return false;
  return true;
}

/**
 * Who reads a document's versions (the list, an old file, a diff): only people who may edit it. A version may hold
 * text that its authors removed before they shared the document.
 */
export const EDITORS_READ_VERSIONS = "Only people who can edit a document read its versions.";
