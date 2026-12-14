// What storage last had of each of a room's text files (room.ts): the base for merging a file that arrives whole, and
// what tells a write that a file is the same. It keeps each text's digest, and the text itself only while the room's
// differs from it: a large document's text is tens of MB, and its object has 128 MB (Erga Development, 2026-12-14: a
// second copy of all 21 MB). The text is read off the transaction that first changes the file after storage had it
// (`edited`, before Yjs collects what it deleted), or given with a write or a merge that leaves the room ahead.
//
// Every change of a file's text in the room is a transaction that `edited` hears (room.ts, noteDirty: each path that
// pathsTouched names), and a write or merge before the room hears its transactions gives the room's text with it. If a
// text was still missed, the base is the room's own text, never "": a file merged from "" would come in two times,
// while one merged from the room's text takes the room's edits since the last write out, and they stay in the room's
// history (`missed` says so).

import * as Y from "yjs";

export class Stored {
  private texts = new Map<string, string>();
  private digests = new Map<string, string>();
  /** Files whose change `edited` missed (their text from before was not storage's): it reads them no more, till `same`. */
  private unheard = new Set<string>();
  constructor(
    private readonly digest: (text: string) => string,
    private readonly missed: (path: string) => void
  ) {}

  /** Storage has `text` of the file now; the room has `now` (null: the same). */
  set(path: string, text: string, now: string | null): void {
    this.digests.set(path, this.digest(text));
    this.unheard.delete(path);
    if (now == null || now === text) this.texts.delete(path);
    else this.texts.set(path, text);
  }

  delete(path: string): void {
    this.texts.delete(path);
    this.digests.delete(path);
    this.unheard.delete(path);
  }

  /**
   * Whether storage has this text of the file. If it is the room's (edits that took themselves back: a write finds the
   * file the same), the text kept from before goes: storage's text is the room's again.
   */
  same(path: string, text: string, room: boolean): boolean {
    const same = this.digests.get(path) === this.digest(text);
    if (same && room) {
      this.texts.delete(path);
      this.unheard.delete(path);
    }
    return same;
  }

  /** The base for merging the file at `path`, whose text in the room is `now`: what storage has of it ("" if nothing). */
  base(path: string, now: string): string {
    const kept = this.texts.get(path);
    if (kept != null || !this.digests.has(path)) return kept ?? "";
    if (!this.same(path, now, false)) this.missed(path);
    return now;
  }

  /** A transaction `tr` changed `t`, the file at `path`: if storage had its text from before, that text is kept now. */
  edited(path: string, t: Y.Text, tr: Y.Transaction): void {
    if (this.texts.has(path) || this.unheard.has(path) || !this.digests.has(path)) return;
    const before = textBefore(t, tr);
    if (this.same(path, before, false)) this.texts.set(path, before);
    else this.unheard.add(path);
  }
}

/** The text of `t` before `tr`: what it had then and still has, or `tr` took out (still held until its cleanup ends). */
export function textBefore(t: Y.Text, tr: Y.Transaction): string {
  let out = "";
  for (let n = t._start; n; n = n.right) {
    if (!(n.content instanceof Y.ContentString) || n.id.clock >= (tr.beforeState.get(n.id.client) ?? 0)) continue;
    if (!n.deleted || Y.isDeleted(tr.deleteSet, n.id)) out += n.content.str;
  }
  return out;
}
