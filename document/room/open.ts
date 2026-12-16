// Opening a document's room: the room on the document's storage (or, for a
// document on disk, on the folder there), with its participants in it
// (participants.ts), and what the document holds once it is open (Opened). Every edit to the
// files reaches the document (`edited`), with the name of who made it, from
// where the change came in. The document's host puts what serves the open
// document around it (document/api/host.ts).

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import type * as Y from "yjs";
import { byLine, SYSTEM, type Act } from "../../shared/attribution.ts";
import type { Open } from "../history/history.ts";
import type { DocumentDeps, DocumentInfo } from "../life/document.ts";
import { DocSet, fileIds, filePaths, folders, idAt, isTextFile, pathOf, pathsTouched, textsTouched } from "../model/content.ts";
import { paperPath } from "../model/pages.ts";
import type { BlobRef } from "../store/blobs.ts";
import { fileStoreOf, FileStore, RefIndex, StateStore, stateStoreOf, TimeIndex } from "../store/storage.ts";
import type { Participants } from "./participants.ts";
import { Room } from "./room.ts";

/** The document once its room is open. */
export interface Opened extends Open {
  room: Room;
  /** Whoever is in the document (participants.ts). */
  participants: Participants;
  /** Its files' store (refs, blobs). */
  files: FileStore["Service"];
  /** Every file as it is now, with each blob as its ref: what a copy takes. */
  entries(): Promise<Map<string, Uint8Array | BlobRef>>;
  /** Back in touch with disk: every file there, and every one the room holds, is looked at again. */
  catchUp(): Promise<void>;
  /** The participants' work stops (their sockets wait for the next open), and the room writes what is left. */
  close(): Promise<void>;
}

/** What opening the room needs of its document. */
export interface RoomHost {
  deps: DocumentDeps;
  /** What the document is, as it opens. */
  info: DocumentInfo;
  /** Whoever is in the document: they are of this room while it is open. */
  participants: Participants;
  /** A file changed: the document has been edited. */
  touch(): Promise<void>;
  /** An edit to the files reached the room, by `author` (its line: "ada", "ada, via their agent"): `paths`, the files it changed, and `by`, the actor. */
  edited(author: string, paths: string[], by: Act | null): void;
}

/** Opens the room on the document's storage, for as long as the document stays open. */
export async function openRoom(h: RoomHost): Promise<Opened> {
  const { deps, info, participants } = h;
  // A document on disk has its files there, and the rest of its storage here.
  const storage = info.disk && deps.disk ? deps.disk.storage(info.disk.only ? info.index : null) : deps.storage;
  // Its files that aren't text are blobs (none on disk: it keeps its own files there), and which those are, the file
  // store and the room's writes share.
  const blobs = info.disk ? undefined : deps.blobs;
  const refs = new RefIndex(storage),
    times = new TimeIndex(storage);
  const files = fileStoreOf(storage, { touch: () => h.touch() }, { blobs, refs, times });
  // Its history, with its files written in the same transaction (and its record, as touch notes the edit).
  // On disk the files change while it's closed, so it reads them all as it opens.
  const state = stateStoreOf(storage, {
    reconcile: !!info.disk,
    edited: () => h.touch(),
    blobs,
    refs,
    times,
    log: deps.log,
    migrated: deps.reanchor,
  });

  // The room's scope lasts until the document closes (idle, deleted, replaced): closing it writes what's left.
  const scope = Effect.runSync(Scope.make());
  const room = await Effect.runPromise(
    Room.make({ log: deps.log, writeDelay: deps.timing.writeDelay, fileDelay: deps.timing.fileDelay }).pipe(
      Effect.provideService(FileStore, files),
      Effect.provideService(StateStore, state),
      Scope.provide(scope)
    )
  ).catch(async (e) => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    throw e;
  });
  // (Its page, and a paper's source beside it, held from the start and kept: its title and its first tab need them.
  // Each other text loads as it is used, and leaves memory when unused: lazy.ts.)
  const keep = async (path: string | null) => {
    if (path == null) return;
    await Effect.runPromise(room.texts.needPaths([path])).catch(async (e) => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      throw e;
    });
    const id = idAt(room.doc, path);
    if (id) room.doc.keep(id);
  };
  await keep(info.index);
  await keep(paperPath(room.texts.held(info.index) ?? ""));
  participants.opened(room, info.disk?.only ? info.index : null);
  // Each text's hash at the last version, by its file's id, while it has not changed since (`forVersion`), held or not;
  // a change forgets it. And each text read for a cut under way: a change forgets it too.
  const versioned = new Map<string, string>(),
    reading = new Set<string>();
  // Every edit to the files, and who made it: a version is cut once a burst of them ends (History.noteEdit).
  room.doc.onTransaction((key, tr) => {
    for (const id of textsTouched(room.doc, key, tr)) {
      versioned.delete(id);
      reading.delete(id);
    }
    const paths = filesTouched(room.doc, key, tr);
    if (!paths) return;
    // Its name comes from where the change came in: a tab can't put another user's name on its edit.
    const by = room.madeBy(tr.origin);
    h.edited(by ? byLine(by.login, by.via) : by === null ? (info.disk ? "on disk" : "files uploaded") : byLine(SYSTEM), paths, by ?? null);
  });
  /** A file that the room holds no text of, from storage: a blob as its ref (no bytes read). */
  const fileOf = async (path: string) =>
    (files.ref ? await Effect.runPromise(Effect.orElseSucceed(files.ref(path), () => null)) : null) ??
    (await Effect.runPromise(Effect.orElseSucceed(files.read(path), () => null)));
  /** The participant that a call of the server's own names: it checked that they may edit. */
  const who = (by: Act) => participants.of({ id: by.login, name: by.login }, by.via, true, by.grant);
  const paths = () => filePaths(room.doc);

  return {
    room,
    participants,
    files,
    // Every file as it is now: text from the room (the latest keystroke), the rest from storage.
    current: async () => {
      const out = new Map<string, Uint8Array>();
      const encoder = new TextEncoder();
      for (const path of paths()) {
        // (A text the room does not hold is storage's file: lazy.ts.)
        const text = room.texts.held(path);
        const bytes = text != null ? encoder.encode(text) : await Effect.runPromise(Effect.orElseSucceed(files.read(path), () => null));
        if (bytes) out.set(path, bytes);
      }
      return out;
    },
    // The same, with a blob as its ref (no bytes read): what a version, a copy and a restore take.
    entries: async () => {
      const out = new Map<string, Uint8Array | BlobRef>();
      const encoder = new TextEncoder();
      for (const path of paths()) {
        const text = room.texts.held(path);
        if (text != null) {
          out.set(path, encoder.encode(text));
          continue;
        }
        const data = await fileOf(path);
        if (data) out.set(path, data);
      }
      return out;
    },
    // The same for a version: a text that has not changed since the last one goes as its hash there, with no bytes
    // made (a large document's text is tens of MB, and its object has 128 MB).
    forVersion: async () => {
      const out = new Map<string, Uint8Array | Pick<BlobRef, "hash">>();
      const read: [string, string][] = [];
      const encoder = new TextEncoder();
      for (const path of paths()) {
        const id = idAt(room.doc, path) ?? "",
          hash = versioned.get(id);
        if (hash) {
          out.set(path, { hash });
          continue;
        }
        // (Noted before it is read: an edit meanwhile forgets it. A text the room does not hold is its file: lazy.ts.)
        if (isTextFile(room.doc, path)) {
          reading.add(id);
          read.push([id, path]);
        }
        const text = room.texts.held(path),
          data = text != null ? encoder.encode(text) : await fileOf(path);
        if (data) out.set(path, data);
      }
      return {
        files: out,
        stored: (manifest) => {
          for (const [id, path] of read) if (reading.has(id) && manifest[path]) versioned.set(id, manifest[path]);
        },
      };
    },
    ids: () => fileIds(room.doc),
    place: (ids, by) =>
      Effect.gen(function* () {
        const theirs = new Set(Object.values(ids));
        // A pass for each file whose path another of them had to leave first. A file in the way that the version has
        // not, goes with the move (the restore takes it away anyhow); a folder there, and two files that traded places,
        // stay: the restore writes those paths by their text.
        for (let moved = true; moved; ) {
          moved = false;
          for (const [path, id] of Object.entries(ids)) {
            const now = pathOf(room.doc, id),
              there = idAt(room.doc, path);
            if (now == null || now == path || (there == null ? room.exists(path) != null : theirs.has(there))) continue;
            yield* room.move(now, path, who(by));
            moved = true;
          }
        }
      }),
    folders: () => room.folderPaths(),
    isFolder: (path) => room.exists(path) == "folder",
    removeFolder: (path, by) => room.remove(path, who(by)),
    makeFolder: (path, by) => room.mkdir(path, who(by)),
    settle: () => room.settle,
    catchUp: async () => {
      const all = new Set([...(await Effect.runPromise(files.list)), ...paths()]);
      for (const path of all) await Effect.runPromise(room.fileChanged(path)).catch(() => {});
      await Effect.runPromise(room.syncFolders).catch(() => {});
    },
    close: () => {
      participants.detach();
      return Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
}

/**
 * The files a transaction changed: each text whose content changed, and each file added, taken away or replaced
 * (texts and other files: images). Null if it changed none, nor the list of folders.
 */
function filesTouched(doc: DocSet, key: string, tr: Y.Transaction): string[] | null {
  const paths = pathsTouched(doc, key, tr);
  return paths.size || tr.changed.has(folders(doc) as Y.AbstractType<any>) ? [...paths] : null;
}
