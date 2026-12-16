// Take an insertion out of the outgoing update only when the room has removed its place. Never guess by
// searching for the words. The room's clocks say which characters it already knows, even in repeated lines.
import * as Y from "yjs";
import { pathsById, textIds, textOf, type DocSet } from "../../document/model/content";
import type { ChangeSet } from "@codemirror/state";
import { changesBetween } from "../../document/model/changes";
import { rebaseOnce } from "../../document/model/merge";
import { goesAlong, movesComing, type Move } from "../../document/model/moves";

export type Draft = (path: string, source: string) => void;

/** Sync within a history. Remove the new runs from the local replica before computing the answer to
 * the room's state vector. Yjs then sends only their clocks and tombstones, never the private words.
 * Words typed in an element that moved since (`moves`: document/model/moves.ts) have a place, the moved element: they stay.
 * (A tab that opens again from what the browser kept gives no moves: its words there are drafts.) */
export function separateDrafts(
  set: DocSet,
  doc: Y.Doc,
  known: Map<number, number>,
  gone: ReturnType<typeof Y.createDeleteSetFromStructStore>,
  keep: Draft,
  moves: Move[]
) {
  if (!gone.clients.size) return;
  for (const id of textIds(set)) {
    // (The texts in `doc`: each of a set that is one doc, else the one whose doc it is.)
    const t = textOf(set, id);
    if (!t || t.doc !== doc) continue;
    // (For the person, the file's path: its id's, from before files had ids, where the replica has none.)
    const path = pathsById(set).get(id) ?? id;
    const spans: { from: number; to: number }[] = [];
    let pos = 0;
    for (let item = t._start; item; item = item.right) {
      if (item.deleted || !item.countable) continue;
      const from = pos + Math.max(0, (known.get(item.id.client) ?? 0) - item.id.clock);
      pos += item.length;
      if (from >= pos) continue;
      const last = spans.at(-1);
      if (last && last.to === from) last.to = pos;
      else spans.push({ from, to: pos });
    }
    if (!spans.length) continue;
    const idAt = (at: number) => Y.createRelativePositionFromTypeIndex(t, at).item;
    const lost = (at: number) => {
      const id = idAt(at);
      return !!id && Y.isDeleted(gone, id);
    };
    const removed = !!t._item && Y.isDeleted(gone, t._item.id);
    const conflicts = spans.filter(
      ({ from, to }) => removed || (from > 0 && to < t.length && lost(from - 1) && lost(to) && !goesAlong(moves, idAt(from - 1)!, gone))
    );
    if (!conflicts.length) continue;
    const source = t.toString();
    for (const { from, to } of conflicts) keep(path, source.slice(from, to));
    for (const { from, to } of conflicts.reverse()) t.delete(from, to - from);
  }
}

/**
 * The room's answer to a tab that is back on the network (its changes since: sync step 2) into the tab's doc, after
 * what the tab typed meanwhile where the room took the place out is out of it (separateDrafts). `known`: what the
 * room has of the tab's.
 */
export function takeAnswer(set: DocSet, key: string, known: Map<number, number>, update: Uint8Array, keep: Draft, origin: unknown): void {
  const doc = set.doc(key) ?? set.textDoc(key);
  doc.transact(() => {
    if ([...doc.store.clients.keys()].some((client) => Y.getState(doc.store, client) > (known.get(client) ?? 0))) {
      const got = Y.decodeUpdate(update);
      separateDrafts(set, doc, known, got.ds, keep, movesComing(got.structs));
    }
    Y.applyUpdate(doc, update, origin);
  }, origin);
}

/** After a history reset the room has new clocks. Compare both edits with the last saved text. */
export function survivingEdits(path: string, base: string, current: string | undefined, ours: string, keep: Draft): string {
  if (current === base || current === ours || base === ours) return ours;
  const cuts: { from: number; to: number }[] = [];
  if (current != null)
    changesBetween(base, current, false).iterChanges((from, to, _a, _b, ins) => {
      if (to > from && !ins.length) cuts.push({ from, to });
    });
  if (current != null && !cuts.length) return ours;
  let at = 0,
    safe = "";
  changesBetween(base, ours, false).iterChanges((from, to, a, b, ins) => {
    if (!ins.length || (current != null && !cuts.some((c) => c.from < from && c.to > to))) return;
    keep(path, ins.toString());
    safe += ours.slice(at, a) + base.slice(from, to);
    at = b;
  });
  return at ? safe + ours.slice(at) : ours;
}

/**
 * The edits of `ours` (a kept replica's text of a file) as changes of `current`, both made from `base` (adopt). Where
 * rebaseOnce throws (it does on some paragraphs joined by both), a plain merge of the two by lines, which can't: each
 * line of both sides stays, and a line that both changed may show two times. The page says so in its console, and the room hears so (fellBack).
 */
export function adopted(path: string, base: string, current: string, ours: string, fellBack: () => void): ChangeSet {
  try {
    return rebaseOnce(base, current, ours);
  } catch (e) {
    fellBack();
    console.error(`page editor: ${path}: what this tab kept went in by a plain merge (${e}); check the page`);
    return changesBetween(base, ours).map(changesBetween(base, current));
  }
}
