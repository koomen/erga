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
 * while one of `gone` (changes that took out a tag: tookTag) took it out. Yjs keeps the typed text, with the place it was
 * typed at (its origin, the text left of it, or its right origin) among what was taken out: an item of the run's text
 * itself (a split item takes the text before it as its origin). Only where `tr` typed it, or
 * where `tr` is the one that took it out. Loose text typed as such, beside nothing taken out, is the source's own.
 */
export function looseLeft(text: Y.Text, tr: Y.Transaction, gone: Taken[]): ReturnType<typeof looseRuns> {
  const out = (id: Y.ID | null) => !!id && gone.some((ds) => Y.isDeleted(ds, id));
  const took = gone.includes(tr.deleteSet);
  const left: [number, number][] = [];
  let pos = 0;
  for (let item = text._start; item; item = item.right) {
    if (item.deleted) continue;
    const typed = took || item.id.clock >= (tr.beforeState.get(item.id.client) ?? 0);
    if (typed && (out(item.origin) || out(item.rightOrigin))) left.push([pos, pos + item.length]);
    pos += item.length;
  }
  return looseRuns(text.toString()).filter((r) => left.some(([from, to]) => from < r.to && to > r.from));
}
