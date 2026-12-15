// A page's scopes: parts of a page that a key never leaves, and never reaches into (a deck's boxes, each a text of its
// own beside the others: templates/shared/deck/slides.js names them, ergaEditor.register({ text: true, scope })).
// Without them the page's text is one flow, and Backspace at the start of a box joins it to the box before, which may
// be on a slide that does not show.
//
// `scoped` is `rules` (rules.ts) for such a page. Pure, as the rules are: a scope is an element of the source.
//
// - A range with its ends in two scopes is not typed over, deleted or pasted on.
// - A step that would change the source outside the caret's scope, or leave the caret outside it, is not made:
//   Backspace at a scope's start and Delete at its end stay. (Backspace there still takes a quote's paragraph out of
//   its quote, and makes a list's first item a paragraph: blocks.ts, backspaceBlock. A heading stays as it is.)
// - Tab moves a list's item or types in a code block. It gives no paragraph a margin: a scope is laid out by its page.

import { ChangeSet } from "@codemirror/state";
import * as M from "../../../../shared/manuscript";
import { backspaceBlock } from "./blocks";
import { itemOf } from "./lists";
import { rules, type Intent, type Page, type Step } from "./rules";

/** The scope a block of text is in: an element of the source around it, or null where the page names none. */
export type ScopeOf = (u: M.Unit) => M.ElementNode | null;

/** Whether a step changes nothing outside `home`, and leaves the caret in it. From outside every scope: no scope. */
function within(page: Page, of: ScopeOf, home: M.ElementNode | null, step: Step): boolean {
  const ends = step.changes.map((c) => [c.from, c.to ?? c.from]);
  // (Every scope of the page: a range from the text before a slide to the text after it holds the slide's boxes. A
  // join with a block in a scope has a change there, also where it puts nothing in it: the caret would go into it.)
  if (!home) return !page.units.map(of).some((o) => o && ends.some(([from, to]) => to > o.from && from < o.to));
  if (!ends.every(([from, to]) => from >= home.openTo && to <= home.closeFrom)) return false;
  const set = ChangeSet.of(step.changes, page.src.length),
    lo = set.mapPos(home.openTo, -1),
    hi = set.mapPos(home.closeFrom, 1);
  return [step.selection.anchor, step.selection.head ?? step.selection.anchor].every((p) => p >= lo && p <= hi);
}

/** The step for a key on a page with scopes: the rules' step, where it stays in the caret's scope; else "stay". */
export function scoped(page: Page, of: ScopeOf, sel: { anchor: number; head: number }, intent: Intent): Step | "stay" | null {
  const { src, units } = page;
  const [from, to] = intent.kind == "type" ? [intent.from, intent.to] : [Math.min(sel.anchor, sel.head), Math.max(sel.anchor, sel.head)];
  const a = M.unitAt(units, from),
    b = M.unitAt(units, to);
  // (An end in no text, between two blocks: the scope is the other end's, and the step is checked as any other.)
  const home = a ? of(a) : b ? of(b) : null;
  if (a && b && of(b) != home) return "stay";
  if (intent.kind == "indent" && home && !(a && b && units.slice(a.id, b.id + 1).every((u) => u.tag == "pre" || itemOf(u)))) return "stay";
  const step = rules(page, sel, intent);
  if (!step || step == "stay") return step;
  if (within(page, of, home, step)) return step;
  // Backspace at the scope's start: what the block itself does there, with no block before it to join.
  const block = intent.kind == "delete" && !intent.forward && from == to && a && page.editable(a) ? backspaceBlock(src, a, from) : null,
    own: Step | null = block && { ...block, undo: "own" };
  return own && within(page, of, home, own) ? own : "stay";
}
