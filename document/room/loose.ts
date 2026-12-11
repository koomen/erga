// Which loose text a tab's change left in an HTML file of the room (document/room/room.ts, tidy, puts it in a block).

import * as Y from "yjs";
import { looseRuns } from "../../shared/syntax-check.ts";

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
