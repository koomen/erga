// A comment's anchor: the text a thread is about. Two Yjs relative positions name its first and last characters, so
// the range moves with the text around it, and the quote is the text it covered. The quote finds the text again where
// the positions can't: an undo puts deleted text back as new characters (the editor's history is CodeMirror's), and a
// rename or a new room has none of the old characters. The undo's characters start where the deletion did, which is
// before the comment's text when the deletion took more than it (Backspace on a paragraph's last word takes the space
// before it): the deleted characters that stand before the comment's first say how far into them its text is. A
// comment on an empty line (once made by a tag alone on its line; such threads are kept) is on the line's element in the source, and its quote is
// the line's name: an undo's empty line is found by its form, at the same place.
// Trap: Yjs keeps no order of deletions, and nothing tells an undo's characters from others. Characters deleted
// earlier just before the comment's place count as that deletion's (the editor leaves six with each space typed, its
// "&nbsp;"), so where an undo put the text is not known: it is the text that stands where an undo of that deletion
// alone puts it, or right after the spaces at the place, or one time only from the place to as far as deleted
// characters stand before it. So with no undo, the same text there is taken as put back: after a deletion that began
// before the comment's text, its thread is on the same words further on, when they stand that near, and is not hidden.
// (An empty line is looked for at the first two places only: every empty line is the same.)
// Pure: the editor and the server decide the same way.

import * as Y from "yjs";
import { namesEmptyLine } from "../../shared/agent-tag";
import { base64, fromBase64 } from "../../shared/bytes";

/** Where a thread is: its first and last characters (Y.encodeRelativePosition), and the text they covered. */
export interface Anchor {
  start: Uint8Array;
  end: Uint8Array;
  quote: string;
}

/** An anchor in JSON: its positions in base64. */
export interface AnchorJSON {
  start: string;
  end: string;
  quote: string;
}

/**
 * The anchor's text now. Found: its range, and the anchor to keep from now on when it changed (new positions, or a new
 * quote after an edit inside), else null. Deleted: its text is gone, and the thread is hidden.
 */
export type Resolved = { kind: "found"; from: number; to: number; anchor: Anchor | null } | { kind: "deleted" };

/**
 * A page's own words for what a comment is on, when that is no text (a selected shape: window.ergaAbout), as a thread
 * keeps them in place of a quote, with no anchor: one line, 200 characters. "": none.
 */
export const aboutOf = (words: unknown): string => (typeof words == "string" ? words.replace(/\s+/g, " ").trim().slice(0, 200) : "");

/** An anchor for text[from, to); null for an empty range. */
export function anchorOf(text: Y.Text, from: number, to: number): Anchor | null {
  if (from < 0 || to > text.length || to <= from) return null;
  return {
    // The character at `from`, and the one before `to`: typing just outside the range stays outside it.
    start: Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, from, 0)),
    end: Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, to, -1)),
    quote: text.toString().slice(from, to),
  };
}

/**
 * An anchor on `quote`, where it is in the text one time only: an agent names the text it comments on by its words.
 * Else why not: it isn't in the text, or it is there more than one time.
 */
export function anchorOfQuote(text: Y.Text, quote: string): Anchor | { error: string } {
  const s = text.toString(),
    at = quote ? s.indexOf(quote) : -1;
  if (at < 0) return { error: "isn't on the page" };
  if (s.indexOf(quote, at + 1) >= 0) return { error: "is on the page more than one time: give a longer quote" };
  return anchorOf(text, at, at + quote.length)!;
}

/** Where an anchor's text is now. */
export function resolveAnchor(text: Y.Text, anchor: Anchor): Resolved {
  const s = text.toString(),
    q = anchor.quote;
  const from = place(text, anchor.start),
    to = place(text, anchor.end);
  // Positions lost (a rename, a new room): the quote, the first time it's in the text.
  if (from == null || to == null) {
    const at = q ? s.indexOf(q) : -1;
    return at < 0 ? { kind: "deleted" } : found(text, at, at + q.length);
  }
  if (to > from && s.slice(from, to) == q) return { kind: "found", from, to, anchor: null };
  // The quote at the old place. Or an undo put the text (or the deleted part of it) back, as new characters, which
  // start where the deletion did: the quote's first is then as far after the place as deleted characters stand before
  // the old one (`back`), or as the spaces at the place are long, or nearer than `back`. With its last character not
  // deleted, the quote ends there: the same text after it is other text.
  const back = from + deletedBefore(text, anchor.start);
  SPACES.lastIndex = from;
  const spaces = SPACES.exec(s)![0].length,
    puts = to > from ? [Math.min(back, Math.max(from, to - q.length))] : [back, ...(from + spaces <= back ? [from + spaces] : [])];
  const at = covering(s, q, from, puts, to > from ? from : back, Math.max(from, to));
  if (at != null) return found(text, at, at + q.length);
  if (to <= from) {
    // An empty line's comment, its line deleted: an empty line where an undo puts it is it (as new characters).
    // The block ends after the <br>: a closing tag there for each opening one. (Not placeholderBr of ./source.ts: it
    // needs the whole page parsed, at each change of the text.)
    for (const i of namesEmptyLine(q) ? puts : []) {
      EMPTY_BLOCK.lastIndex = i;
      const line = EMPTY_BLOCK.exec(s),
        tags = line ? line[1].split("<").length - 1 : 0,
        shut = line ? line[2].match(/<[^>]*>/g)!.slice(0, tags) : [];
      if (!line || shut.length < tags) continue;
      const end = i + line[0].length - line[2].length + shut.join("").length;
      return { kind: "found", from: i, to: end, anchor: { ...anchorOf(text, i, end)!, quote: q } };
    }
    return { kind: "deleted" };
  }
  const now = s.slice(from, to);
  // Part of it deleted: the quote stays, so an undo of the rest finds the whole again.
  if (q.startsWith(now) || q.endsWith(now)) return { kind: "found", from, to, anchor: null };
  // An edit inside: the text now is the quote.
  return { kind: "found", from, to, anchor: { start: anchor.start, end: anchor.end, quote: now } };
}

export const anchorToJSON = (a: Anchor): AnchorJSON => ({ start: base64(a.start), end: base64(a.end), quote: a.quote });

/** Throws on a position that isn't base64. */
export const anchorFromJSON = (j: AnchorJSON): Anchor => ({ start: fromBase64(j.start), end: fromBase64(j.end), quote: j.quote });

/** At `lastIndex`: opening tags ($1), a <br>, closing tags ($2): a block with the <br> alone in it, when $2 has as many closing tags as $1 has opening ones. */
const EMPTY_BLOCK = /((?:<[a-z][^<>]*>)+)<br\s*\/?>((?:<\/[a-z][^<>]*>)+)/iy;

const SPACES = /\s*/y;

/** A position's index in `text`, or null when it names no character of it. */
function place(text: Y.Text, bytes: Uint8Array): number | null {
  // Not following undone deletions: Y.UndoManager's links to the text it put back stay in the replica that undid, so
  // other replicas (the server) would decide otherwise.
  const abs = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(bytes), text.doc!, false);
  return abs && abs.type === text ? abs.index : null;
}

/**
 * How many deleted characters stand just before a position's character, itself deleted, back to a live one; 0 when it
 * is live. (Every replica has the same deleted characters in the same order, so each decides the same way.)
 */
function deletedBefore(text: Y.Text, bytes: Uint8Array): number {
  // (No character: a position at the text's end.)
  const id = Y.decodeRelativePosition(bytes).item,
    item = id && Y.getItem(text.doc!.store, id);
  if (!item?.deleted) return 0;
  let n = id!.clock - item.id.clock;
  for (let left = item.left; left?.deleted; left = left.left) n += left.length;
  return n;
}

/**
 * Where `q` is in `s`: at one of `puts`, where an undo puts it; else from `from` or before it to `end` or after it;
 * else after `from`, no further than `back`, when it is there one time only; else null.
 */
function covering(s: string, q: string, from: number, puts: number[], back: number, end: number): number | null {
  const lo = end - q.length;
  if (!q) return null;
  for (const i of puts) if (i >= lo && s.startsWith(q, i)) return i;
  const i = s.indexOf(q, lo);
  if (i <= from) return i < 0 ? null : i;
  const again = s.indexOf(q, i + 1);
  return i <= back && (again < 0 || again > back) ? i : null;
}

const found = (text: Y.Text, from: number, to: number): Resolved => ({ kind: "found", from, to, anchor: anchorOf(text, from, to) });
