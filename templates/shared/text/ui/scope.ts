// A page's scopes on the page itself (api/scope.ts has the keys' rules): which element is one, by the selector the
// page's own script gave (ergaEditor.register({ text: true, scope }): page-runtime/inline/page-editing-api.ts), and
// the selection, which stays in one: a key that moves the caret stops at its scope's edge, and a selection that a
// drag or Shift+click pulls out of its scope ends at the edge too. A click puts the caret in any scope.

import { EditorSelection } from "@codemirror/state";
import * as M from "../../../../shared/manuscript";
import type { ScopeOf } from "../api/scope";
import type { TextState } from "./edit";

type ScopeWindow = Window & { __ergaScope?: () => string | null };

/** The page's scopes, or null on a page that names none. */
export function scopeOf(ts: TextState): ScopeOf | null {
  const h = ts.host,
    selector = (h.win as ScopeWindow | null)?.__ergaScope?.();
  if (!selector) return null;
  return (u) => {
    try {
      for (let n: M.ElementNode | null = u.node; n; n = n.parent) if (h.nodeOf(n)?.matches(selector)) return n;
    } catch {}
    return null;
  };
}

/** The keys that move the caret: it stays in the scope it is in when one goes down. */
const MOVES = /^(Arrow|Home$|End$|Page)/;

/** Keeps the selection in one scope, from now on. */
export function bindScope(ts: TextState): void {
  const h = ts.host,
    doc = h.doc!;
  const on = (type: string, f: (e: Event) => void, capture = true) => h.onCleanup(h.listenAsEditor(doc, type, f, capture));
  /** A scope's element on the page: the same one after the source is read again. */
  const elOf = (of: ScopeOf, u: M.Unit | null) => {
    const node = u && of(u);
    return node ? (h.nodeOf(node) ?? null) : null;
  };
  const elAt = (of: ScopeOf, pos: number) => elOf(of, M.unitAt(h.units, pos));
  /**
   * The scope the caret was in when the first of a run of keys that move it went down. (Not each key's own: a key held
   * down comes again before the page says where the last one took the caret.)
   */
  let from: Element | null = null,
    /** A pointer is down: its drag selects as the browser has it, and the selection is put right when it lets go. */
    down = false;
  on("keydown", (e) => {
    const key = (e as KeyboardEvent).key;
    if (/^(Shift|Meta|Control|Alt)$/.test(key)) return;
    const of = MOVES.test(key) ? scopeOf(ts) : null;
    from = of ? (from ?? elAt(of, h.currentSelection().head)) : null;
    down = false;
  });
  on("pointerdown", () => ((from = null), (down = true)));
  // (After the editor's own listener, input.ts: the editor's selection is the page's by now.)
  const clamp = () => {
    const of = scopeOf(ts);
    if (!of || down || h.writingSelection || h.composing || h.rendering || !h.readSelection()) return;
    const main = h.currentSelection(),
      home = main.empty ? from : elAt(of, main.anchor);
    if (!home || elAt(of, main.head) == home) return;
    const mine = h.units.filter((u) => elOf(of, u) == home);
    if (!mine.length) return;
    const edge = main.head > M.textEnd(mine[mine.length - 1]) ? M.textEnd(mine[mine.length - 1]) : M.textStart(mine[0]);
    h.dispatch({ selection: EditorSelection.single(main.empty ? edge : main.anchor, edge), userEvent: "select" });
    h.syncDOMSelection(true);
  };
  on("selectionchange", clamp, false);
  for (const type of ["pointerup", "pointercancel"]) on(type, () => ((down = false), clamp()), false);
}
