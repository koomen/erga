// Take an insertion out of the outgoing update only when the room has removed its place. Never guess by
// searching for the words. The room's clocks say which characters it already knows, even in repeated lines.
import * as Y from "yjs";
import { pathsById, textsById } from "../../document/model/content";
import { changesBetween } from "../../document/model/changes";

export type Draft = (path: string, source: string) => void;

/** Sync within a history. Remove the new runs from the local replica before computing the answer to
 * the room's state vector. Yjs then sends only their clocks and tombstones, never the private words. */
export function separateDrafts(
  doc: Y.Doc,
  known: Map<number, number>,
  gone: ReturnType<typeof Y.createDeleteSetFromStructStore>,
  keep: Draft
) {
  if (!gone.clients.size) return;
  for (const [id, t] of textsById(doc)) {
    // (For the person, the file's path: its id's, from before files had ids, where the replica has none.)
    const path = pathsById(doc).get(id) ?? id;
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
    const lost = (at: number) => {
      const id = Y.createRelativePositionFromTypeIndex(t, at).item;
      return !!id && Y.isDeleted(gone, id);
    };
    const removed = !!t._item && Y.isDeleted(gone, t._item.id);
    const conflicts = spans.filter(({ from, to }) => removed || (from > 0 && to < t.length && lost(from - 1) && lost(to)));
    if (!conflicts.length) continue;
    const source = t.toString();
    for (const { from, to } of conflicts) keep(path, source.slice(from, to));
    for (const { from, to } of conflicts.reverse()) t.delete(from, to - from);
  }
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
