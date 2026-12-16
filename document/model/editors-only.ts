// Files for the document's editors only (Pete, Dec 15): every file under the top-level folder `editors-only/` is read
// only by someone who may edit the document, person or agent. Nobody else gets its bytes or its name: not a viewer, a
// commenter, a visitor of a link or of a published site, nor an export, a copy, a version or a search made for them.
// One rule on the path, and no other: the server never reads a page to decide it.
//
// Each way out applies it where it reads the files (`editorsOnly`, `forReaders`), and answers 404 for such a file, as
// for one that isn't there. The room's shared doc goes whole to an editor's tab; a tab that may only read gets it
// without these files (`readersUpdate`): each piece of their text, their entry in the three maps of files and their
// folders' entries is a GC struct of the same length, as Yjs sends a piece taken out and collected. The tab's doc
// stays in step (the clocks are all there), and holds no byte or name of them. In a document whose texts each have a
// doc (document/model/content.ts, DocSet), such a text's doc never goes to the tab at all (`readersMessage`).
//
// Trap: a file that moves out of editors-only/ is one that the readers' tabs hold as GC structs, and Yjs gives a GC
// struct no content later: each such tab is told to load again (`crossed`; document/room/room.ts, `readersStale`).

import * as Y from "yjs";
import {
  Decoder,
  Encoder,
  MSG_AWARENESS,
  MSG_SYNC,
  SYNC_STEP2,
  SYNC_UPDATE,
  docOfMessage,
  mapAwarenessUpdate,
} from "../../contracts/room/yjs.ts";
import { type DocSet, pathsById } from "./content.ts";
import { cleanPath } from "./pages.ts";

/** The folder, at the top of the document. */
const EDITORS_ONLY = "editors-only";

/** Whether a file or folder at `path` is for editors only, however it is spelled ("./editors-only/a", "/editors-only\\a"). */
export const editorsOnly = (path: string): boolean => {
  const clean = cleanPath(path);
  return clean == EDITORS_ONLY || !!clean?.startsWith(EDITORS_ONLY + "/");
};

/** What a reader may see of a list of paths (or of things that have one): those not for editors only. */
export const forReaders = <T>(items: Iterable<T>, pathOf: (item: T) => string = (p) => p as unknown as string): T[] =>
  [...items].filter((item) => !editorsOnly(pathOf(item)));

/** The three maps keyed by a file's id (document/model/content.ts), and the folders keyed by path. */
const BY_ID = new Set(["files", "assets", "paths"]);

/**
 * Whether a piece of `doc` (an item that it holds, found by id) is of a file or folder for editors only: a file by its
 * path now. A file with no path (yet: its path may come in a later update) is no file to a reader either. (A file's id
 * may be the path it was made at, editors-only/ too: one moved out of the folder is everyone's, and so is that name.)
 */
function hidden(doc: Y.Doc, item: Y.Item): boolean {
  let top = item;
  while (top.parent instanceof Y.AbstractType && top.parent._item) top = top.parent._item;
  const root = top.parent instanceof Y.AbstractType ? Y.findRootTypeKey(top.parent) : null;
  const key = top.parentSub;
  if (key == null || root == null) return false;
  if (root == "folders") return editorsOnly(key);
  if (!BY_ID.has(root)) return false;
  const path = doc.getMap<string>("paths").get(key);
  return path == null || editorsOnly(path);
}

const watched = new WeakSet<Y.Doc>();
const touched = new WeakSet<Y.Doc>();

/**
 * Watches `doc` from now on (document/room/room.ts, as it opens): whether a file or folder for editors only was in it
 * since. Until one was, and while every file has its path, a reader's sync is the editors' as it is: nothing in it, nor
 * a deleted piece that undo keeps, was ever hidden. (Its deleted pieces from before it opened were collected as it
 * loaded.) Re-encoding a large doc for readers costs: 0.25 s for 770,000 pieces.
 */
export function watchEditorsOnly(doc: Y.Doc): void {
  if (watched.has(doc)) return;
  watched.add(doc);
  const paths = doc.getMap<string>("paths"),
    folders = doc.getMap<boolean>("folders");
  const mark = (yes: boolean) => yes && touched.add(doc);
  mark([...paths.values()].some(editorsOnly) || [...folders.keys()].some(editorsOnly));
  // Each path or folder that a transaction made, also one that it took away again (its old value, which undo keeps).
  const secret = (s: Y.Item) =>
    (s.parent === paths && s.content.getContent().some((v) => typeof v == "string" && editorsOnly(v))) ||
    (s.parent === folders && editorsOnly(s.parentSub ?? ""));
  const keys = (map: object, tr: Y.Transaction) =>
    [...(tr.changed.get(map as unknown as Y.AbstractType<Y.YEvent<any>>) ?? [])].filter((k) => k != null);
  doc.on("afterTransaction", (tr: Y.Transaction) => {
    if (touched.has(doc)) return;
    mark(keys(paths, tr).some((id) => editorsOnly(paths.get(id) ?? "")) || keys(folders, tr).some(editorsOnly));
    Y.iterateDeletedStructs(tr, tr.deleteSet, (s) => mark(s instanceof Y.Item && secret(s)));
  });
}

/** Whether every file of `doc` has its path (a file's text may come before it). */
const named = (doc: Y.Doc) => {
  const paths = doc.getMap<string>("paths");
  for (const map of ["files", "assets"]) for (const id of doc.getMap(map).keys()) if (!paths.has(id)) return false;
  return true;
};

/**
 * A finder of `doc`'s pieces by id, for ids in clock order by client (an update's structs come so): a cursor that moves
 * on, not a search for each (a doc of 770,000 pieces: 0.26 s less). Null for an id that it doesn't hold.
 */
function piecesOf(doc: Y.Doc) {
  let client = -1,
    list: Y.Item[] = [],
    i = 0;
  return (id: Y.ID): Y.Item | Y.GC | null => {
    if (id.client != client) (client = id.client), (list = (doc.store.clients.get(client) ?? []) as Y.Item[]), (i = -1);
    try {
      if (!(list[i]?.id.clock <= id.clock)) i = Y.findIndexSS(list, id.clock);
      while (list[i].id.clock + list[i].length <= id.clock) i++;
      return list[i];
    } catch {
      return null;
    }
  };
}

/**
 * `update` (Yjs's first encoding, as the room sends it) as a reader may have it: each struct of a file or folder for
 * editors only, and each that `doc` doesn't hold as an item now (collected, or not yet in it: nothing tells whose it is),
 * a GC struct of the same length; each deleted one, with no content. `doc` holds all that the update does (the room's,
 * after it took it). The same bytes when nothing in it is hidden or deleted.
 */
export function readersUpdate(doc: Y.Doc, update: Uint8Array): Uint8Array {
  // (A doc nobody watched from its start may have had a name here: filtered.)
  if (watched.has(doc) && !touched.has(doc) && named(doc)) return update;
  const { structs, ds } = Y.decodeUpdate(update);
  const piece = piecesOf(doc);
  // Whether each text is hidden, asked once for all its pieces (a doc of 770,000 pieces: 0.6 s less).
  const texts = new Map<Y.AbstractType<unknown>, boolean>();
  const hides = (item: Y.Item) => {
    const text = item.parent instanceof Y.AbstractType && item.parent._item ? item.parent : null;
    if (!text) return hidden(doc, item);
    if (!texts.has(text)) texts.set(text, hidden(doc, item));
    return texts.get(text)!;
  };
  /** Whether all of `s` is deleted (the doc may hold it as more than one piece). */
  const deleted = (s: Y.Item) => {
    for (let clock = s.id.clock; clock < s.id.clock + s.length; ) {
      const p = piece(Y.createID(s.id.client, clock));
      if (!p?.deleted) return false;
      clock = p.id.clock + p.length;
    }
    return true;
  };
  let changed = false;
  const kept = structs.map((s) => {
    if (!(s instanceof Y.Item)) return s;
    const mine = piece(s.id);
    if (!(mine instanceof Y.Item) || hides(mine)) {
      changed = true;
      return new Y.GC(s.id, s.length);
    }
    if (s.content instanceof Y.ContentDeleted || !deleted(s)) return s;
    // Deleted, its content is kept (each participant's undo keeps it: document/room/participants.ts), from a time when
    // it may have been hidden: a file's text or a name it had under editors-only/. A reader has it as Yjs collects it.
    changed = true;
    return new Y.Item(s.id, null, s.origin, null, s.rightOrigin, s.parent, s.parentSub, new Y.ContentDeleted(s.length));
  });
  if (!changed) return update;
  // Written as Yjs writes an update (utils/encoding.js, writeStructs; utils/DeleteSet.js, writeDeleteSet): each
  // client's structs after their count, the client and the first clock, then the delete set. (The first encoding's
  // numbers are all varuints, so writeLen writes any of them.)
  const e = new Y.UpdateEncoderV1();
  const uint = (n: number) => e.writeLen(n);
  const byClient = new Map<number, (Y.Item | Y.GC | Y.Skip)[]>();
  for (const s of kept) {
    const list = byClient.get(s.id.client);
    if (list) list.push(s);
    else byClient.set(s.id.client, [s]);
  }
  uint(byClient.size);
  for (const [client, list] of byClient) {
    uint(list.length);
    e.writeClient(client);
    uint(list[0].id.clock);
    for (const s of list) s.write(e, 0);
  }
  uint(ds.clients.size);
  for (const [client, items] of ds.clients) {
    e.resetDsCurVal();
    uint(client);
    uint(items.length);
    for (const d of items) {
      e.writeDsClock(d.clock);
      e.writeDsLen(d.len);
    }
  }
  return e.toUint8Array();
}

/**
 * Whether a change of the paths shows a reader a file whose pieces it was given as hidden: a file moved out of
 * editors-only/, or one given its first path, outside it, after its text or hash came (without a path, a reader got
 * none of it). A file moved in needs nothing: the reader's doc takes its old path's end, and the file is gone there.
 */
export const crossed = (e: Y.YMapEvent<string>): boolean =>
  [...e.changes.keys].some(([id, change]) => {
    const now = e.target.get(id);
    if (now == null || editorsOnly(now)) return false;
    if (change.action == "update") return editorsOnly(change.oldValue);
    const doc = e.target.doc!;
    const entry = doc.getMap("files")._map.get(id) ?? doc.getMap("assets")._map.get(id);
    return !!entry && (e.transaction.beforeState.get(entry.id.client) ?? 0) > entry.id.clock;
  });

/** A tab's presence as a reader may have it: no caret in a file for editors only, nor its name. */
export function readersPresence<S extends Record<string, unknown> | null>(state: S): S {
  const cursor = state?.cursor as { path?: unknown } | null | undefined;
  return typeof cursor?.path == "string" && editorsOnly(cursor.path) ? { ...state, cursor: null } : state;
}

/** Whether someone who may only read sees text `id`'s own doc: a file with a path, not one for editors only. */
export function readerSees(set: DocSet, id: string): boolean {
  const path = pathsById(set).get(id);
  return path != null && !editorsOnly(path);
}

/**
 * One of the room's messages (contracts/room/yjs.ts) as a reader may have it: an update or the answer to its sync
 * without the pieces for editors only (`readersUpdate`), presence without a caret there. The same bytes otherwise. A
 * message of a text's own doc (split: MSG_DOC) is the reader's whole, or none (null) for a file for editors only, or
 * one with no path.
 */
export function readersMessage(set: DocSet, message: Uint8Array): Uint8Array | null {
  const [key] = docOfMessage(message);
  if (key) return readerSees(set, key) ? message : null;
  const doc = set.tree;
  const d = new Decoder(message);
  const type = d.readUint();
  const e = new Encoder();
  e.writeUint(type);
  if (type == MSG_SYNC) {
    const kind = d.readUint();
    if (kind != SYNC_STEP2 && kind != SYNC_UPDATE) return message;
    const update = d.readBytes(),
      shown = readersUpdate(doc, update);
    if (shown === update) return message;
    e.writeUint(kind);
    e.writeBytes(shown);
  } else if (type == MSG_AWARENESS) return readersPresenceMessage(message);
  else return message;
  return e.toBytes();
}

/** A presence message (MSG_AWARENESS) as a reader may have it (`readersPresence`). */
export function readersPresenceMessage(message: Uint8Array): Uint8Array {
  const d = new Decoder(message);
  const e = new Encoder();
  e.writeUint(d.readUint());
  e.writeBytes(mapAwarenessUpdate(d.readBytes(), (_, state) => readersPresence(state)));
  return e.toBytes();
}

/**
 * One of the JSON messages that every tab hears (participants.ts, tellAll; the hello; the viewer's greet) as a reader
 * may have it: its paths, entries, digests and files on their way without those for editors only; null when it was
 * only about them (a move or a deletion there, an edit only there).
 */
export function readersEvent<T>(msg: T): T | null {
  const m = { ...msg } as Record<string, any>;
  const hid = (p: unknown) => typeof p == "string" && editorsOnly(p);
  const crossing = (x?: { from?: unknown; to?: unknown }) => hid(x?.from) || hid(x?.to);
  for (const key of ["paths", "broken"]) if (m[key]) m[key] = m[key].filter((p: unknown) => !hid(p));
  if (m.type == "file-edit" && !m.paths.length) return null;
  for (const key of ["entries", "files", "digests", "recentExternalSaves"])
    if (Array.isArray(m[key])) m[key] = m[key].filter((e: { path?: unknown }) => !hid(e.path));
    else if (m[key]) m[key] = Object.fromEntries(Object.entries(m[key]).filter(([p]) => !hid(p)));
  if (Array.isArray(m.moved)) m.moved = m.moved.filter((x) => !crossing(x));
  else if (crossing(m.moved)) return null;
  if (hid(m.deleted)) return null;
  if (m.tree) m.tree = readersEvent(m.tree);
  return m as T;
}

/** A document's files by path (a snapshot's, a version's) as a reader may have them. */
export const readersFiles = <T>(files: Record<string, T>): Record<string, T> =>
  Object.fromEntries(forReaders(Object.entries(files), ([path]) => path));
