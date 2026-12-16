// A text file of the document beside the page (main.typ, main.tex, data.csv), for the page's own script:
// `ergaEditor.file(path)` (page-runtime/inline/page-editing-api.ts) answers its handle while the editor is on the page.
//
//   text                       the file's text now
//   replace(from, to, insert)  one edit of the file itself, as the person's own: it saves, and reaches everybody
//                              else in the document, as an edit of the page's text does
//   subscribe(listener)        hears the file's text after each change that this handle did not make (another
//                              person, an agent, another tab), and the change itself as replacements, each one in
//                              the text after the ones before it: [{ from, to, insert }]. (None when the whole file
//                              was put there again.) It answers a function that stops it
//   caret(from, to)            says where the person's caret is in the file (`to`: their selection's other end),
//                              for everybody else in the document; caret(null): not in the file any longer
//   carets(listener)           hears where everybody else's caret is in the file, each time that changes:
//                              [{ name, color, from, to }], `from` <= `to`. It answers a function that stops it
//
// The file is one of the room's texts (document/model/content.ts): a page whose source is a file of its own
// (a Typst or LaTeX paper) edits it key by key through this, with no write of the whole file. A page that is only
// read has no handle: it fetches the file, as a browser fetches any file. The handle is of the file that was at
// `path` when the page asked: it stays that file's when someone renames or moves it. `file(path, { make: true })`
// answers a handle for a file not there yet too: its text is empty until someone makes it, and its first edit makes it.

import * as Y from "yjs";
import { assetsById, idAt, pathOf, pathsById, putText, stamp, textsById } from "../../document/model/content";
import type { Author } from "../../shared/author";

/** One replacement in a file's text: the characters from `from` to `to` became `insert`. */
export interface FileChange {
  from: number;
  to: number;
  insert: string;
}

/** Someone else's caret in a file: who (a name and their colour), and their selection (`from` == `to`: none). */
export interface FileCaret {
  name: string;
  color: string;
  from: number;
  to: number;
}

export interface FileHandle {
  readonly text: string;
  replace(from: number, to: number, insert: string): void;
  subscribe(listener: (text: string, changes?: FileChange[]) => void): () => void;
  caret(from: number | null, to?: number): void;
  carets(listener: (carets: FileCaret[]) => void): () => void;
}

/** The room, for the carets in a file: Collab (collab.ts). */
export interface CaretRoom {
  setCursor(anchor: number | null, head: number | null, file: { path: string; text: Y.Text }): void;
  peers(file: { path: string; text: Y.Text }): { name: string; color: string; anchor: number; head: number | null }[];
  awareness: { on(type: "change", heard: () => void): void; off(type: "change", heard: () => void): void };
}

/** A text's change (Yjs's delta) as replacements, each one in the text after the ones before it. */
function changesOf(delta: Y.YTextEvent["delta"]): FileChange[] {
  const out: FileChange[] = [];
  let at = 0;
  for (const op of delta) {
    if (op.retain) at += op.retain;
    else if (typeof op.insert == "string") {
      out.push({ from: at, to: at, insert: op.insert });
      at += op.insert.length;
    } else if (op.delete) out.push({ from: at, to: at + op.delete, insert: "" });
  }
  return out;
}

/**
 * The document's file that a page at `page` ("index.html", "notes/a.html") names by `path`: relative to the page's
 * folder, or from the document's root with a leading slash. Null: a path that leaves the document, or names none.
 */
export function filePathOf(page: string, path: string): string | null {
  if (typeof path != "string" || !path || /[\x00-\x1f\x7f]/.test(path) || /^[a-z][a-z0-9+.-]*:|^[/\\]{2}/i.test(path)) return null;
  const out = path.startsWith("/") ? [] : page.split("/").slice(0, -1);
  for (const raw of path.split(/[?#]/)[0].split("/")) {
    const decoded = decodePart(raw);
    if (/[\x00-\x1f\x7f]/.test(decoded)) return null;
    for (const part of decoded.split(/[\\/]/)) {
      if (!part || part == ".") continue;
      if (part == "..") {
        if (!out.length) return null;
        out.pop();
      } else out.push(part);
    }
  }
  return out.join("/") || null;
}

const decodePart = (part: string) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

/**
 * The id of a file that a handle makes: the same for each who makes the file at `path`, so that two people who make it
 * at once (the first key of a slide's notes, each in their own tab) have one file, and not two at one path. Undefined
 * (a new id) once any file has had that id: a file moved away from `path` keeps it, and a file made there again would
 * take its text; and the pieces of one deleted (Yjs keeps each key's last item) would make the new one a reader's GC.
 */
function madeId(doc: Y.Doc, path: string): string | undefined {
  let a = 0x811c9dc5,
    b = 0x01000193;
  for (const ch of path) (a = Math.imul(a ^ ch.charCodeAt(0), 16777619)), (b = Math.imul(b ^ ch.charCodeAt(0), 2246822519));
  const id = `f_${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`;
  return [textsById(doc), assetsById(doc), pathsById(doc)].some((m) => m._map.has(id)) ? undefined : id;
}

/**
 * The handle of the text file at `path` in the room's `doc`, whose edits are `me`'s; null: the document has no such text
 * file (with `make`, only when another kind of file is there).
 */
export function fileHandle(doc: Y.Doc, me: () => Author | null, path: string, room: CaretRoom, make = false): FileHandle | null {
  let id = idAt(doc, path);
  // (A file still to make is the first one at `path`: someone else's, or this handle's first edit.)
  const now = () => ((id ??= make ? idAt(doc, path) : undefined) == null ? null : (textsById(doc).get(id) ?? null));
  if (!now() && !(make && id == null)) return null;
  /** The file's path now, for a caret's place (the room's `cursor.path`, as for an agent's caret in the file). */
  const where = () => pathOf(doc, id!) ?? path;
  /** The origin of this handle's own transactions, which its listeners skip. */
  const own = { file: path };
  return {
    get text() {
      return now()?.toString() ?? "";
    },
    replace(from, to, insert) {
      const t = now() ?? (id == null && insert ? new Y.Text() : null);
      if (!t) return;
      const a = Math.max(0, Math.min(Math.trunc(from) || 0, t.length)),
        b = Math.max(a, Math.min(Math.trunc(to) || 0, t.length));
      const added = String(insert ?? "");
      if (a == b && !added) return;
      doc.transact(() => {
        if (!t.doc) id = putText(doc, path, t, madeId(doc, path));
        if (b > a) t.delete(a, b - a);
        if (added) t.insert(a, added);
        // (A transaction that only deleted names nobody: content.ts, stamp.)
        const by = me();
        if (b > a && !added && by) stamp(doc, by);
      }, own);
    },
    subscribe(listener) {
      const heard = (events: Y.YEvent<Y.AbstractType<unknown>>[], tr: Y.Transaction) => {
        if (tr.origin === own) return;
        const t: unknown = now();
        const all: unknown = textsById(doc);
        // The file's own text changed, or the file itself was put there again.
        const put = events.some((e) => e.target === all && (e as Y.YMapEvent<Y.Text>).keysChanged.has(id!));
        const changed = events.filter((e) => e.target === t) as Y.YTextEvent[];
        if (!t || (!put && !changed.length)) return;
        listener(String(t), put ? undefined : changed.flatMap((e) => changesOf(e.delta)));
      };
      textsById(doc).observeDeep(heard);
      return () => textsById(doc).unobserveDeep(heard);
    },
    caret(from, to) {
      const t = now();
      if (!t) return;
      const at = (i: unknown) => Math.max(0, Math.min(Math.trunc(Number(i)) || 0, t.length));
      room.setCursor(from == null ? null : at(from), to == null ? null : at(to), { path: where(), text: t });
    },
    carets(listener) {
      const say = () => {
        const t = now();
        const all = t ? room.peers({ path: where(), text: t }) : [];
        listener(
          all.map((p) => ({
            name: p.name,
            color: p.color,
            from: Math.min(p.anchor, p.head ?? p.anchor),
            to: Math.max(p.anchor, p.head ?? p.anchor),
          }))
        );
      };
      // (A caret moves when its person moves it, and when the text before it changes.)
      room.awareness.on("change", say);
      textsById(doc).observeDeep(say);
      say();
      return () => {
        room.awareness.off("change", say);
        textsById(doc).unobserveDeep(say);
      };
    },
  };
}
