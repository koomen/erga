// The presses held among the keys across the page's reload (page-runtime/reader/reader.ts holds them, input.ts
// replays them): each is where it was on the page as it was pressed, read as a place in the text when the keys are
// handed over, and moved with the text as the keys before it change it.

import type { HeldInput } from "../../../../contracts/page/editor";
import { findDiff } from "../../../../contracts/page/source";
import { EditorSelection } from "@codemirror/state";
import type { TextState } from "./edit";

/** Where each held press is in the text (handOver), as the keys before it change the text. */
const pressed = new WeakMap<HeldInput, number | null>();

/** A held press's place in the text, from its point in the window: null if it was on no text. */
function pressAt(ts: TextState, p: { x: number; y: number }): number | null {
  const r = ts.host.doc?.caretRangeFromPoint?.(p.x, p.y);
  return r ? ts.host.posFromDOM(r.startContainer, r.startOffset) : null;
}

/** A press's place after a change of the text from `was` to `now`: at its text, after what went in at its place. */
export function moved(at: number, was: string, now: string): number {
  const d = findDiff(was, now, -1);
  return !d || at < d.from ? at : at >= d.toA ? at + d.toB - d.toA : d.toB;
}

/** The held presses after a key that changed the text. */
export function movePresses(ts: TextState, was: string, now: string): void {
  for (const k of ts.held) {
    const at = pressed.get(k);
    if (at != null) pressed.set(k, moved(at, was, now));
  }
}

/** As the keys are handed over: each held press's place in the text, from the page as it shows the view it had. */
export function findPresses(ts: TextState): void {
  for (const k of ts.held) if ("click" in k) pressed.set(k, pressAt(ts, k.click));
}

/** A held press, replayed: the caret goes to its place in the text. */
export function press(ts: TextState, k: Extract<HeldInput, { click: unknown }>): void {
  const at = pressed.has(k) ? pressed.get(k)! : pressAt(ts, k.click);
  if (at != null) ts.host.setSelection(EditorSelection.single(at)), ts.host.syncDOMSelection(true);
}
