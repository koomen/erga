// Which loose text a tab's change left in an HTML file of the room (document/room/room.ts, tidy, puts it in a block).

import * as Y from "yjs";
import { looseRuns } from "../../shared/syntax-check.ts";
import { type DocSet, pathOf, textAt, texts } from "../model/content.ts";
import { follow, movesOf } from "../model/moves.ts";

/** Whether `tr` took out a tag: a block, or a part of one. (Read before the doc forgets what it took out.) */
export function tookTag(tr: Y.Transaction): boolean {
  let tag = false;
  Y.iterateDeletedStructs(tr, tr.deleteSet, (s) => {
    if (s instanceof Y.Item && s.content instanceof Y.ContentString && /[<>]/.test(s.content.str)) tag = true;
  });
  return tag;
}

/** What a change took out (Yjs's delete set). */
export type Taken = Y.Transaction["deleteSet"];

/**
 * The runs of loose text in `text` (shared/syntax-check.ts, looseRuns) that a block taken out left: text typed in it
 * while one of `gone` (changes that took out a tag: tookTag) took it out. Yjs keeps the typed text with the place it
 * was typed at, its origins (the text on each side of it), among what was taken out. (Text typed in a block has its origin in
 * it, its opening tag at least; a split item has the text before it as its origin, so the item is of the run itself.)
 * Each such text is wrapped in the update that makes it (room.ts, tidy): an agent's change, or a file's, takes the
 * blocks out of a room that has the typing, which goes with them. Loose text typed as such is the source's own.
 */
export function looseLeft(text: Y.Text, gone: Taken[]): ReturnType<typeof looseRuns> {
  const left: [number, number][] = [];
  let pos = 0;
  for (let item = text._start; item; item = item.right) {
    if (item.deleted) continue;
    // (In a block: the text on both sides of it, as it was typed, is there and taken out. Text typed before text that is there,
    // beside text taken out before it was typed, is typed as such: Yjs's insert passes over the text taken out.)
    const [at, right] = [item.origin, item.rightOrigin];
    if ([at, right].every((id) => id && gone.some((ds) => Y.isDeleted(ds, id)))) left.push([pos, pos + item.length]);
    pos += item.length;
  }
  return looseRuns(text.toString()).filter((r) => left.some(([from, to]) => from < r.to && to > r.from));
}

/**
 * Text that a tab's change (`tr`) left loose beside blocks, where it changed and beside text taken out (a paragraph
 * that one took out while another typed in it: Yjs keeps the words and takes out the tags around them), put in a
 * paragraph of its own in the same update, so that people can edit it (`edit`: the room's door, as the tab's author).
 * The room does it, and only it: two tabs that did it each would make two. (Loose text that a tab typed as such, with
 * nothing taken out beside it, stays: a source's own.) `gone` holds each doc's changes that took out a tag, by its key:
 * a tab writes each doc of a split document as the same Yjs client, so one doc's ids say nothing of another's.
 */
export function tidy(set: DocSet, tr: Y.Transaction, gone: [key: string, Taken][], edit: (f: () => void) => void): void {
  // (A split document's change is of one doc: its text alone, not a look at each of the document's texts.)
  const key = set.key(tr.doc);
  const path = set.split && key ? pathOf(set, key) : undefined;
  const candidates = !set.split ? texts(set) : path && textAt(set, path) ? [[path, textAt(set, path)!] as const] : [];
  for (const [path, text] of candidates) {
    if (!tr.changed.has(text as Y.AbstractType<any>)) continue;
    // (A change across the docs only when there is one to make: it opens a transaction on each doc of the set.)
    if (movesOf(text.doc!).size) edit(() => follow(text));
    if (!/\.html?$/i.test(path)) continue;
    const src = text.toString(),
      key = set.key(text.doc!),
      runs = looseLeft(
        text,
        gone.filter(([k]) => k == key).map(([, t]) => t)
      );
    if (runs.length)
      edit(() => {
        for (const r of runs.reverse()) {
          // (Beside items of a list, an item of its own; with a line break after it, unless the text has one there.)
          const tag = r.beside == "li" ? "li" : "p";
          text.insert(r.to, `</${tag}>${src.slice(r.to, r.node[1]).includes("\n") ? "" : "\n"}`);
          text.insert(r.from, `<${tag}>`);
        }
      });
  }
}
