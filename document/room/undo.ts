// A participant's undo history across a document's docs (document/model/content.ts, DocSet): one Yjs UndoManager
// for each doc it changes (a manager takes one doc), made at its first change there, kept as one history of steps. A step is one call's changes, in
// every doc it changed, and Undo takes back all of them at once (projects/version-cut-stall, the 18:45Z design).
//
// Each manager's items of one step carry the step's number (`STEP`): the steps' order across all of a user's
// participants (participants.ts, replay), handed out by `next`.
//
// Trap: Undo runs inside the room's door (room.as), in a transaction whose origin is this history: each manager tracks
// it, and keeps its undoing (redoing) flag on until that transaction ends, else the step it takes back goes on no
// stack (Yjs turns the flag off as undo() returns). `settle` turns them off after.

import * as Y from "yjs";
import { undoScope, type DocSet } from "../model/content.ts";

/** Where an undo step keeps its place in the order of its user's steps. */
const STEP = "step";

export class SetUndo {
  private readonly managers: Y.UndoManager[] = [];
  /** The number of the step under way: changes until `settle` are one step. */
  private current: number | null = null;
  private readonly stops: (() => void)[] = [];

  constructor(
    set: DocSet,
    /** Who may make the changes it takes (the participant). */
    origin: unknown,
    /** The next step's number. */
    private readonly next: () => number
  ) {
    const add = (doc: Y.Doc) => {
      const m = new Y.UndoManager(undoScope(set, doc), {
        trackedOrigins: new Set([origin, this]),
        captureTimeout: Infinity,
      });
      m.on("stack-item-added", ({ stackItem }) => void stackItem.meta.set(STEP, (this.current ??= this.next())));
      this.managers.push(m);
      // (A text with a history to undo stays held: its manager has the doc.)
      const key = set.key(doc);
      if (key) this.stops.push(set.keep(key));
      return m;
    };
    // (A doc's manager comes with this participant's first change there, and takes that change: a document of many
    // texts has a manager for each text the participant changed, not for each text.)
    const watch = (doc: Y.Doc) => {
      const first = (tr: Y.Transaction) => {
        if ((tr.origin !== origin && tr.origin !== this) || !tr.changed.size) return;
        doc.off("afterTransaction", first);
        add(doc).afterTransactionHandler(tr);
      };
      doc.on("afterTransaction", first);
      this.stops.push(() => doc.off("afterTransaction", first));
    };
    for (const [, doc] of set.all()) watch(doc);
    this.stops.push(set.onDoc((_key, doc) => watch(doc)));
  }

  /** How many steps Undo (Redo) can take. */
  count(which: "undo" | "redo"): number {
    return new Set(this.managers.flatMap((m) => this.stack(m, which).map((i) => i.meta.get(STEP)))).size;
  }

  /** The number of the step that Undo (Redo) takes next; -1 for none. */
  newest(which: "undo" | "redo"): number {
    return Math.max(-1, ...this.managers.map((m) => this.top(m, which)));
  }

  /** Takes back (puts back) the newest step, in every doc it changed. Inside the room's door: then `settle`. */
  take(which: "undo" | "redo"): void {
    const step = this.newest(which);
    if (step < 0) return;
    this.current = this.next();
    for (const m of this.managers)
      if (this.top(m, which) == step) {
        m[which]();
        if (which == "undo") m.undoing = true;
        else m.redoing = true;
      }
  }

  /** After a step taken, or a call's end: what comes next is a step of its own. */
  settle(): void {
    for (const m of this.managers) {
      m.undoing = m.redoing = false;
      m.stopCapturing();
    }
    this.current = null;
  }

  destroy(): void {
    for (const stop of this.stops) stop();
    for (const m of this.managers) m.destroy();
  }

  private stack(m: Y.UndoManager, which: "undo" | "redo") {
    return which == "undo" ? m.undoStack : m.redoStack;
  }

  private top(m: Y.UndoManager, which: "undo" | "redo"): number {
    return (this.stack(m, which).at(-1)?.meta.get(STEP) as number | undefined) ?? -1;
  }
}
