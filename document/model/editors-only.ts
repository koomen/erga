// Files for the document's editors only (Pete, Dec 15): every file under the top-level folder `editors-only/` is read
// only by someone who may edit the document, person or agent. Nobody else gets its bytes or its name: not a viewer, a
// commenter, a visitor of a link or of a published site, nor an export, a copy, a version or a search made for them.
// One rule on the path, and no other: the server never reads a page to decide it.
//
// Each way out applies it where it reads the files (`editorsOnly`, `forReaders`), and answers 404 for such a file, as
// for one that isn't there. The room's shared doc goes whole to an editor's tab; a tab that may only read gets it
// without these files (`readersUpdate`): each piece of their text, their entry in the three maps of files and their
// folders' entries is a GC struct of the same length, as Yjs sends a piece taken out and collected. The tab's doc
// stays in step (the clocks are all there), and holds no byte or name of them.
//
// Trap: a file that moves out of editors-only/ is one that the readers' tabs hold as GC structs, and Yjs gives a GC
// struct no content later: each such tab is told to load again (`crossed`; document/room/room.ts, `readersStale`).

import * as Y from "yjs";
import { Decoder, Encoder, MSG_AWARENESS, MSG_SYNC, SYNC_STEP2, SYNC_UPDATE, mapAwarenessUpdate } from "../../contracts/room/yjs.ts";
import { cleanPath } from "./pages.ts";

/** The folder, at the top of the document. */
export const EDITORS_ONLY = "editors-only";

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

/** Whether all of `s` is deleted in `doc` (which may hold it as more than one piece). */
function deleted(doc: Y.Doc, s: Y.Item): boolean {
  for (let clock = s.id.clock; clock < s.id.clock + s.length; ) {
    const piece = Y.getItem(doc.store, Y.createID(s.id.client, clock));
    if (!piece.deleted) return false;
    clock = piece.id.clock + piece.length;
  }
  return true;
}

/**
 * `update` (Yjs's first encoding, as the room sends it) as a reader may have it: each struct of a file or folder for
 * editors only, and each that `doc` doesn't hold as an item now (collected, or not yet in it: nothing tells whose it is),
 * a GC struct of the same length; each deleted one, with no content. `doc` holds all that the update does (the room's,
 * after it took it). The same bytes when nothing in it is hidden or deleted.
 */
export function readersUpdate(doc: Y.Doc, update: Uint8Array): Uint8Array {
  const { structs, ds } = Y.decodeUpdate(update);
  let changed = false;
  const kept = structs.map((s) => {
    if (!(s instanceof Y.Item)) return s;
    let mine: Y.Item | Y.GC | null = null;
    try {
      mine = Y.getItem(doc.store, s.id) as Y.Item | Y.GC;
    } catch {}
    if (!(mine instanceof Y.Item) || hidden(doc, mine)) {
      changed = true;
      return new Y.GC(s.id, s.length);
    }
    if (s.content instanceof Y.ContentDeleted || !deleted(doc, s)) return s;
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

/**
 * One of the room's messages (contracts/room/yjs.ts) as a reader may have it: an update or the answer to its sync
 * without the pieces for editors only (`readersUpdate`), presence without a caret there. The same bytes otherwise.
 */
export function readersMessage(doc: Y.Doc, message: Uint8Array): Uint8Array {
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
