// The page editor's editing rules: every key it takes (typing, a paste of text, Backspace and Delete, Enter and
// Shift+Enter, Tab and Shift+Tab, a delete of a range, a paste of blocks) as one pure function, `rules`, from the HTML, the selection and
// the intent to the change to the HTML, the selection after it, and how undo takes it. No DOM: the page is known only
// by what the HTML says, and by whether a block can be edited (the editor locks a block whose text the page's script
// changed). tests/unit/templates/editing-rules.test.ts and tests/unit/shared/lists.test.ts run it with no browser.
//
// It owns the two answers the keys share: where a range stops at a block's edge (blockRange), and how two blocks join
// (joinBlocks). The rules of each kind
// of block are in blocks.ts (paragraphs, headings, quotes, code, summaries) and lists.ts (list items); this module
// picks the one a key needs.

import * as M from "../../../../shared/manuscript";
import { escapeHtmlText } from "../../../../shared/html";
import { ChangeSet, EditorSelection, findClusterBreak } from "@codemirror/state";
import {
  BLOCK_SPLIT,
  CONTENT_TAG,
  contentIn,
  dropped,
  emptyIn,
  encodeInsert,
  exitAnchorEnd,
  FORMAT_TAGS,
  HEADING,
  holdsEmpty,
  lineHolder,
  mergeSpaceChanges,
  placeholderBr,
  preserveExposedSpace,
  revertNbspAround,
  spaceContext,
  SPLITS,
  textIn,
  TODO_BOX,
  todoBox,
  WHOLE_BLOCKS,
  undoOf,
} from "../../../../contracts/page/source";
import { backspaceBlock, enterBlock, headingUnderBlank, indentBlocks, removeBlankBlock } from "./blocks";
import {
  carryLists,
  compatibleLists,
  dropBlankItem,
  elements,
  enterItem,
  indentItems,
  isList,
  itemOf,
  itemSplit,
  listNeighbors,
  trimEnd,
  type Change,
  untodo,
  unwrapItemP,
} from "./lists";
import * as C from "../../../../contracts/page/clipboard";

/** The page as the rules know it: its HTML, the text blocks in it, and what the page says about them. */
export interface Page {
  src: string;
  units: M.Unit[];
  decode: M.EntityDecoder;
  /** Whether a block's text can be edited: the page shows it as its HTML says (not locked). */
  editable(u: M.Unit): boolean;
  /** Whether a <summary>'s <details> are open on the page. */
  open(u: M.Unit): boolean;
}

/** What a key asks for. */
export type Intent =
  /** [from, to) replaced by text (typing, a paste of text, a delete of a range: text ""). */
  | { kind: "type"; from: number; to: number; text: string; userEvent: string }
  /** Backspace (forward: Delete): the selection, else one character, a line break, or the edge of a block. */
  | { kind: "delete"; forward: boolean }
  /** Enter (shift: Shift+Enter). */
  | { kind: "enter"; shift: boolean }
  /** Tab (out: Shift+Tab). */
  | { kind: "indent"; out: boolean }
  /** A paste of blocks (paragraphs, items, headings: clipboard-html.ts), in place of the selection. */
  | { kind: "paste"; blocks: C.Block[] };

/**
 * A key's result: its changes on the HTML before it (none: the caret only moves), the selection after them, and its
 * undo step: "type" joins the typing before it, as an editor's history does; "own" is a step of its own.
 */
export interface Step {
  changes: Change[];
  selection: { anchor: number; head?: number };
  userEvent: string;
  undo: "type" | "own";
}

type Sel = { anchor: number; head: number };

/**
 * The step for a key, or null where the key does nothing the editor takes (a locked block, the edge of the page), or
 * "stay" where the editor takes the key and nothing changes (Shift+Tab in a code block).
 */
export function rules(page: Page, sel: Sel, intent: Intent): Step | "stay" | null {
  switch (intent.kind) {
    case "type":
      return replace(page, intent.from, intent.to, intent.text, intent.userEvent);
    case "delete":
      return deleteKey(page, sel, intent.forward);
    case "enter":
      return enter(page, sel, intent.shift);
    case "indent":
      return indent(page, sel, intent.out);
    case "paste":
      return paste(page, sel, intent.blocks);
  }
}

// ------------------------------------------------------------------ the two shared answers

/**
 * Where a range stops at a block's edge. A selection that ends at the start of a block's text (a triple-click's)
 * holds none of that block: it ends at the end of the block before. A delete from a caret (a word, the rest of the
 * line: Ctrl+K) stays in the caret's block (`caret`): Chrome's range can reach into the next block's text.
 */
export function blockRange(units: M.Unit[], from: number, to: number, caret?: number): { from: number; to: number } {
  if (caret != null) {
    const u = M.unitAt(units, caret);
    return u ? { from: Math.max(from, M.textStart(u)), to: Math.min(to, M.textEnd(u)) } : { from, to };
  }
  const b = from < to ? M.unitAt(units, to) : null;
  if (b && b.id > 0 && from < M.textStart(b) && to <= M.textStart(b)) to = Math.max(from, M.textEnd(units[b.id - 1]));
  return { from, to };
}

/**
 * The changes that join two blocks, or null if they can't be (M.gap): `next`'s element goes, with any element around
 * it that it leaves empty (a list of one item, say), and its content goes after `prev`'s text. With a rule between,
 * only the rule goes. `at` is where the caret goes, before the changes.
 */
export function joinBlocks(src: string, prev: M.Unit, next: M.Unit, pos: number): (Change[] & { at: number }) | null {
  if (M.fixed(src, prev) || M.fixed(src, next)) return null;
  // Don't delete a blank block that still owns non-editable controls (e.g. a row's `<button>` beside an empty `<span>`).
  if ((placeholderBr(src, next) && next.runs.some((r) => !r.editable)) || (placeholderBr(src, prev) && prev.runs.some((r) => !r.editable)))
    return null;
  const between = M.gap(src, prev, next);
  if (between.kind == "apart") return null;
  if (between.kind == "rule") {
    // If the rule sits between two compatible lists, removing it joins them into one list.
    const listA = itemOf(prev)?.list,
      listB = itemOf(next)?.list;
    if (
      listA &&
      listB &&
      listA != listB &&
      listA.parent &&
      listA.parent == listB.parent &&
      compatibleLists(src, listA, listB) &&
      !src.slice(listA.to, between.from).trim() &&
      !src.slice(between.to, listB.from).trim()
    )
      return Object.assign([{ from: trimEnd(src, listA.closeFrom), to: listB.openTo }], { at: pos });
    // The rule, with the spaces and line break before it.
    let from = between.from;
    while (from > prev.to && /[ \t]/.test(src[from - 1])) from--;
    if (src[from - 1] == "\n") from--;
    return Object.assign([{ from, to: between.to }], { at: pos });
  }
  const blankItem = dropBlankItem(src, prev, next);
  if (blankItem) return Object.assign([blankItem], { at: placeholderBr(src, next)?.from ?? M.textStart(next) });
  // The element that goes: next's, or the one around it that holds nothing else, but not one around prev too. A list
  // item with lists in it goes whole, and its lists go where lists.ts says (carryLists).
  const carried = carryLists(src, prev, next);
  // Two blocks of one kind side by side (two items, two paragraphs): only the tags between their texts go, and the
  // text stays where it is, so a caret in it, a key typed in it in another tab, and undo's history keep their place.
  if (
    !carried &&
    prev.tag == next.tag &&
    prev.tag != "pre" &&
    prev.node.parent == next.node.parent &&
    M.adjacent(src, prev, next) &&
    !todoBox(src, next) &&
    !placeholderBr(src, prev) &&
    // (A block that shows nothing goes whole, with its empty inline tags.)
    contentIn(src, next, next.contentFrom, next.contentTo) &&
    !/<br\s*\/?>\s*$/i.test(src.slice(prev.contentFrom, prev.contentTo))
  ) {
    let at = prev.contentTo,
      to = next.contentFrom;
    while (at > prev.contentFrom && /\s/.test(src[at - 1])) at--;
    while (to < next.contentTo && /\s/.test(src[to])) to++;
    return Object.assign([{ from: at, to }], { at });
  }
  let gone: M.ElementNode = carried?.gone ?? next.node;
  for (let up = carried ? null : gone.parent; up?.parent && up.from >= prev.to; up = up.parent) {
    const only = up.children.every((c) => c == gone || (c.kind == "text" && !/\S/.test(src.slice(c.from, c.to))));
    if (!only) break;
    gone = up;
  }
  const pre = prev.tag == "pre" || next.tag == "pre";
  const br = placeholderBr(src, prev);
  // The join: after prev's text, before the spaces and line breaks the page doesn't show, and before a <br> that ends it.
  let at = prev.contentTo;
  const back = () => {
    if (!pre) while (at > prev.contentFrom && /\s/.test(src[at - 1])) at--;
  };
  back();
  // A code block's text is in its <code>: the join goes in it too.
  const code = prev.tag == "pre" ? /<\/code>$/i.exec(src.slice(prev.contentFrom, at)) : null;
  if (code) at -= code[0].length;
  const lastBr = /<br\s*\/?>$/i.exec(src.slice(prev.contentFrom, at));
  if (lastBr && !br) {
    at -= lastBr[0].length;
    back();
  }
  // (A to-do item's checkbox doesn't go with its text.)
  let moved = "";
  const from = todoBox(src, next)?.to ?? next.contentFrom;
  if (contentIn(src, next, from, next.contentTo)) {
    moved = src.slice(from, next.contentTo);
    if (!pre) moved = moved.trim();
  }
  if (br && !moved) at = br.from;
  // Spaces and line breaks before the element go with it, so no blank line is left.
  let goFrom = gone.from;
  while (goFrom > prev.to && /\s/.test(src[goFrom - 1])) goFrom--;
  const changes: Change[] = [];
  // Two blank blocks: one <br> stays, to keep the one left a line high.
  if (!moved && !br && placeholderBr(src, next) && !contentIn(src, prev, prev.contentFrom, prev.contentTo)) moved = "<br>";
  // If deleting `gone` removes the last nested list from `prev`'s <li>, unwrap its plain <p> in the same pass.
  const unwrap = isList(gone) ? unwrapItemP(src, prev.node, new Set([gone])) : null;
  if (unwrap) {
    changes.push(unwrap.open);
    if (br && moved && br.to <= at) changes.push(br);
    if (at == unwrap.closeFrom) changes.push({ from: at, to: unwrap.closeTo, insert: moved + (carried?.after ?? "") });
    else changes.push({ from: at, insert: moved + (carried?.after ?? "") }, { from: unwrap.closeFrom, to: unwrap.closeTo });
    changes.push(...(carried?.changes ?? []));
    return Object.assign(changes, { at });
  }
  // If deleting `gone` brings two compatible lists directly together, merge them in the same pass.
  let delFrom = goFrom,
    delTo = gone.to;
  const siblings = gone.parent ? elements(gone.parent) : [];
  const idx = siblings.indexOf(gone);
  const sibPrev = idx > 0 ? siblings[idx - 1] : null;
  const sibNext = idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
  if (
    sibPrev &&
    sibNext &&
    compatibleLists(src, sibPrev, sibNext) &&
    !src.slice(sibPrev.to, gone.from).trim() &&
    !src.slice(gone.to, sibNext.from).trim()
  ) {
    delFrom = trimEnd(src, sibPrev.closeFrom);
    delTo = sibNext.openTo;
  } else {
    const listA = itemOf(prev)?.list,
      listB = gone.parent;
    if (
      listA &&
      listB &&
      listA != listB &&
      listA.parent &&
      listA.parent == listB.parent &&
      elements(listA.parent)[elements(listA.parent).indexOf(listA) + 1] == listB &&
      compatibleLists(src, listA, listB) &&
      !src.slice(listA.to, listB.from).trim() &&
      elements(listB)[0] == gone &&
      !src.slice(listB.openTo, gone.from).trim()
    )
      delFrom = trimEnd(src, listA.closeFrom);
  }
  if (br && moved && br.to <= at) changes.push(br);
  changes.push({ from: at, insert: moved + (carried?.after ?? "") }, { from: delFrom, to: delTo }, ...(carried?.changes ?? []));
  return Object.assign(changes, { at });
}

// ------------------------------------------------------------------ typing and deleting

/** Whether the text at `pos` in a block can be typed in (not a button's label, a script's text). */
export function editableAt(u: M.Unit, pos: number): boolean {
  const i = M.runAt(u, pos);
  return i < 0 || u.runs[i].editable;
}

/**
 * Deletions for the placeholder <br>s of `units` that an edit leaves in place (outside [from, to)) in the one block
 * they end up in. A <br> is kept only as the sole content of an otherwise empty block: when the block gets content
 * (`hasContent`), all go; else all but the first.
 */
export function placeholderDrops(
  src: string,
  units: M.Unit[],
  from: number,
  to: number,
  hasContent: boolean
): { from: number; to: number }[] {
  const left = units.map((u) => placeholderBr(src, u)).filter((br) => br && (br.to <= from || br.from >= to)) as {
    from: number;
    to: number;
  }[];
  return hasContent ? left : left.slice(1);
}

const step = (changes: Change[], selection: Step["selection"], userEvent: string, src: string): Step => ({
  changes,
  selection,
  userEvent,
  undo: undoOf(src, ChangeSet.of(changes, src.length), userEvent),
});

/**
 * [from, to) replaced by text. Within one block that is a splice; across blocks the inline elements open at each end
 * are closed and reopened so the joined block stays well-formed, and it keeps the first block's element (a heading
 * joined with a paragraph stays a heading). The join only happens when nothing but whitespace separates the blocks;
 * otherwise the blocks in between go, and the two at the ends keep what's outside the range.
 */
export function replace(page: Page, from: number, to: number, text: string, userEvent: string): Step | null {
  const { src, units } = page;
  const a = M.unitAt(units, from),
    b = M.unitAt(units, to);
  if (!a || !b || !page.editable(a) || (a != b && !page.editable(b))) return null;
  // A selection that ends at the start of a block's text (a triple-click, a word selected to a block's end) takes
  // none of that block: it ends with the block before, and the two stay apart. All of one block's text: removable
  // formatting tags around it go too, while non-removable wrappers (<span>, <code> in <pre>, id'd elements) stay.
  const bStart = placeholderBr(src, b)?.from ?? M.textStart(b);
  if (a != b && to <= bStart) {
    const aStart = placeholderBr(src, a)?.from ?? M.textStart(a);
    const end = M.textEnd(units[b.id - 1]);
    const f = Math.min(from, end);
    const rng = b.id - 1 == a.id && from <= aStart ? pruneEmptyInline(src, a, f, end) : { from: f, to: end };
    return replace(page, rng.from, rng.to, text, userEvent);
  }
  if (!editableAt(a, from)) return null;
  if (a == b) {
    if (from == to && text) from = to = exitAnchorEnd(src, a, from);
    if (!text && from < to) ({ from, to } = pruneEmptyInline(src, a, from, to));
    const encoded = text ? encodeInsert(src, a, from, to, text) : null;
    const insert = encoded ? encoded.insert : "";
    // Text typed, pasted or composed into an empty block takes the place of the <br> that held it open.
    // The same for the <br> that holds an empty last line open, typed on.
    const holder = lineHolder(src, a);
    const drops = insert ? placeholderDrops(src, [a], from, to, true) : [];
    if (
      insert &&
      holder &&
      to <= holder.from &&
      !src.slice(to, holder.from).trim() &&
      (a.tag == "pre" ? /\n$/ : /<br\s*\/?>\s*$/i).test(src.slice(a.contentFrom, from))
    )
      drops.push(holder);
    // Deleting all of a block's text (or a last line's text after a line break): a <br> holds it open with the caret in it.
    const brHold = !insert && (holdsLine(src, a, from, to) || holdsEmpty(src, a, from, to));
    const main = cut(src, a, from, to, insert || (brHold ? "<br>" : ""));
    const exposed = !insert && !brHold && from < to ? preserveExposedSpace(src, a, from, to) : null;
    const { changes, leftShift } = mergeSpaceChanges(
      main,
      encoded?.leftRevert ?? exposed?.leftPromote ?? null,
      encoded?.rightRevert ?? exposed?.rightPromote ?? null
    );
    return step([...changes, ...drops], { anchor: from + leftShift + insert.length - dropped(drops, from) }, userEvent, src);
  }
  const insert = text ? escapeHtmlText(text) : "";
  // Across blocks.
  const between = units.slice(a.id, b.id + 1);
  const joinable = !M.fixed(src, a) && between.every((u, i) => i == 0 || (!M.fixed(src, u) && M.adjacent(src, between[i - 1], u)));
  if (!joinable) {
    // The text inside the two end blocks goes, and so do the paragraphs, headings and list items in between (climbing
    // to any container like a list left completely empty between `a` and `b`); other blocks (a table's cells, a
    // widget's label) only lose their text, so the page keeps its shape.
    const midUnits = between.slice(1, -1);
    const deletedEls = new Set<M.ElementNode>();
    const keptUnits: M.Unit[] = [];
    let last = M.textEnd(a);
    for (const u of midUnits) {
      if (u.from < last || u.to > M.textStart(b)) continue;
      if (!WHOLE_BLOCKS.test(u.tag) || M.fixed(src, u)) {
        keptUnits.push(u);
        last = u.contentTo;
      } else {
        deletedEls.add(u.node);
        last = u.to;
      }
    }
    let grew = true;
    while (grew) {
      grew = false;
      for (const el of [...deletedEls]) {
        const p = el.parent;
        if (!p?.parent || deletedEls.has(p) || p.from < a.to || p.to > b.from) continue;
        if (p.children.every((c) => (c.kind == "element" ? deletedEls.has(c) : !/\S/.test(src.slice(c.from, c.to))))) {
          deletedEls.add(p);
          grew = true;
        }
      }
    }
    const topDeleted = [...deletedEls].filter((el) => !el.parent || !deletedEls.has(el.parent));
    const unwrap = unwrapItemP(src, a.node, deletedEls);
    const changes: Change[] = [];
    if (unwrap) changes.push(unwrap.open);
    let aFrom = Math.min(from, M.textEnd(a)),
      aTo = M.textEnd(a);
    if (!insert && aFrom < aTo) ({ from: aFrom, to: aTo } = pruneEmptyInline(src, a, aFrom, aTo));
    const aHold = !insert && (holdsLine(src, a, aFrom, aTo) || holdsEmpty(src, a, aFrom, aTo));
    const aDrops = insert ? placeholderDrops(src, [a], aFrom, aTo, true) : [];
    const aCut = cut(src, a, aFrom, aTo, insert || (aHold ? "<br>" : ""));
    if (unwrap && aCut.to == unwrap.closeFrom) changes.push({ from: aCut.from, to: unwrap.closeTo, insert: aCut.insert });
    else {
      changes.push(aCut);
      if (unwrap) changes.push({ from: unwrap.closeFrom, to: unwrap.closeTo });
    }
    changes.push(...aDrops);
    const midPieces: { from: number; to: number; whole: boolean }[] = [
      ...keptUnits.map((u) => ({ from: u.contentFrom, to: u.contentTo, whole: false })),
      ...topDeleted
        .filter((el) => !unwrap || el.from >= unwrap.closeTo || el.to <= unwrap.closeFrom)
        .map((el) => ({ from: el.from, to: el.to, whole: true })),
    ].sort((x, y) => x.from - y.from);
    let cursor = unwrap ? unwrap.closeTo : M.textEnd(a);
    for (const m of midPieces) {
      if (m.whole) {
        // The whole element, with the indent and line break before it.
        const indent = /\n[ \t]*$/.exec(src.slice(cursor, m.from));
        changes.push({ from: indent ? m.from - indent[0].length : m.from, to: m.to, insert: "" });
      } else {
        changes.push({ from: m.from, to: m.to, insert: "<br>" });
      }
      cursor = m.to;
    }
    let bFrom = M.textStart(b),
      bTo = to;
    if (bFrom < bTo) ({ from: bFrom, to: bTo } = pruneEmptyInline(src, b, bFrom, bTo));
    const bHold = holdsLine(src, b, bFrom, bTo) || holdsEmpty(src, b, bFrom, bTo);
    changes.push(cut(src, b, bFrom, bTo, bHold ? "<br>" : ""));
    const deleted = ChangeSet.of(changes, src.length);
    const caret1 = deleted.mapPos(aFrom, -1) + insert.length;
    const plain = step(changes, { anchor: caret1 }, userEvent, src);
    // Text blocks at both ends, and only whole ones between: the two join, as Backspace would join them then (a
    // paragraph and a list item, two items of two lists).
    if (!WHOLE_BLOCKS.test(a.tag) || !WHOLE_BLOCKS.test(b.tag) || !midUnits.every((u) => WHOLE_BLOCKS.test(u.tag))) return plain;
    const src1 = applyTo(src, deleted);
    const units1 = M.analyzeHtml(src1, page.decode).units;
    const a1 = M.unitAt(units1, caret1),
      b1 = a1 && units1[a1.id + 1];
    const join = a1 && b1 && b1.from == deleted.mapPos(b.from) ? joinBlocks(src1, a1, b1, caret1) : null;
    if (!join) return plain;
    const joined = ChangeSet.of(join, src1.length);
    return composed(src, deleted, joined, { anchor: joined.mapPos(join.at, -1) }, userEvent);
  }
  if (!insert) {
    from = pruneEmptyEnd(src, a, from, true);
    to = pruneEmptyEnd(src, b, to, false);
  }
  const head = M.closeTags(M.inlineStackAt(src, a, from));
  const kept = !!insert || contentIn(src, a, a.contentFrom, from) || contentIn(src, b, to, b.contentTo);
  const drops = placeholderDrops(src, [a, b], from, to, kept);
  const keptBr = kept ? null : ([a, b].map((u) => placeholderBr(src, u)).find((br) => br && (br.to <= from || br.from >= to)) ?? null);
  const brInsert = !kept && !keptBr ? "<br>" : "";
  const changes: Change[] = [{ from, to, insert: head + insert + brInsert + M.openTags(M.inlineStackAt(src, b, to)) }, ...drops];
  // The joined block is the first one's element: its close tag ends it.
  if (a.tag != b.tag) changes.push({ from: b.contentTo, to: b.to, insert: src.slice(a.contentTo, a.to) });
  const anchor =
    keptBr && keptBr.to <= from ? keptBr.from - dropped(drops, keptBr.from) : from + head.length + insert.length - dropped(drops, from);
  return step(changes, { anchor }, userEvent, src);
}

/** Backspace or Delete. */
function deleteKey(page: Page, sel: Sel, forward: boolean): Step | null {
  const userEvent = forward ? "delete.forward" : "delete.backward";
  if (sel.anchor != sel.head) return replace(page, Math.min(sel.anchor, sel.head), Math.max(sel.anchor, sel.head), "", userEvent);
  const { src, units } = page;
  const pos = sel.head;
  const u = M.unitAt(units, pos);
  if (!u || !page.editable(u)) return null;
  // At the start of a to-do item's text: the checkbox goes, and the item is a list item again.
  const box = forward ? null : untodo(src, u, pos);
  if (box) return { ...box, undo: "own" };
  // A block that shows nothing has no text to delete: only its placeholder <br>, or only empty inline tags (the last
  // letter of bold text went). The caret, anywhere in it, is at both ends.
  const blank = !!placeholderBr(src, u) || emptyIn(src, u, u.contentFrom, u.contentTo);
  if (!forward && (blank || pos <= M.textStart(u))) {
    // An empty title at the top of the page stays a title: a new document's, which names it. Over another title
    // (Enter at the title's start made it), it goes.
    if (blank && u.tag == "h1" && u.id == 0) return units[1]?.tag == "h1" ? join(page, 0, 1, pos, true) : null;
    const rule = (blank && u.id ? null : backspaceBlock(src, u, pos)) ?? headingUnderBlank(page, u);
    return rule ? { ...rule, undo: "own" } : join(page, u.id - 1, u.id, pos, false);
  }
  if (forward && (blank || pos >= M.textEnd(u))) return join(page, u.id, u.id + 1, pos, true);
  // A line break (<br>) between the caret and the text that way: the break goes, and the two lines join. With it
  // goes the <br> that held an empty last line open (lineHolder).
  const texts = u.runs.filter((r) => r.text.length);
  const gap = forward
    ? [pos, texts.find((r) => r.from >= pos)?.from ?? u.contentTo]
    : [[...texts].reverse().find((r) => r.to <= pos)?.to ?? u.contentFrom, pos];
  const brs = [...src.slice(gap[0], gap[1]).matchAll(/<br\s*\/?>/gi)].map((m) => ({
    from: gap[0] + m.index,
    to: gap[0] + m.index + m[0].length,
  }));
  const br = forward ? brs[0] : brs.at(-1);
  const inText = texts.some((r) => (forward ? r.from <= pos && pos < r.to : r.from < pos && pos <= r.to));
  if (br && !blank && !inText) {
    const holder = lineHolder(src, u);
    const end = holder && /<br\s*\/?>(\s*)$/i.exec(src.slice(0, holder.from));
    const partner = end && { from: end.index, to: end.index + end[0].length - end[1].length };
    if (holder && partner && (br.from == holder.from || br.from == partner.from)) {
      const keepOne = emptyIn(src, u, u.contentFrom, partner.from) && emptyIn(src, u, holder.to, u.contentTo);
      return step(keepOne ? [holder] : [partner, holder], { anchor: keepOne || !forward ? partner.from : pos }, userEvent, src);
    }
    // Joining two lines across <br>: revert an adjacent &nbsp; that is now between visible characters.
    let leftRev = null,
      rightRev = null;
    if (u.tag != "pre") {
      const left = spaceContext(src, u, br.from, br.from).left;
      const right = spaceContext(src, u, br.to, br.to).right;
      if (left.kind == "nbsp" && left.editable && left.outer == "char" && (right.kind == "char" || right.kind == "nbsp")) {
        leftRev = { from: left.from, to: left.to, insert: " " };
      }
      if (right.kind == "nbsp" && right.editable && right.outer == "char" && (left.kind == "char" || (left.kind == "nbsp" && !leftRev))) {
        rightRev = { from: right.from, to: right.to, insert: " " };
      }
    }
    const { changes, leftShift } = mergeSpaceChanges({ from: br.from, to: br.to, insert: "" }, leftRev, rightRev);
    return step(changes, { anchor: (forward ? pos : br.from) + leftShift }, userEvent, src);
  }
  // One grapheme within the block's text, past inline tags.
  let run: M.TextRun | undefined,
    k = 0;
  const i = M.runAt(u, pos, !forward);
  if (i >= 0) {
    run = u.runs[i];
    k = M.runOffset(run, pos);
    if ((!forward && k == 0) || (forward && k >= run.text.length)) run = undefined;
  }
  if (!run) {
    run = forward
      ? u.runs.find((r) => r.from >= pos && r.text.length > 0 && r.editable)
      : [...u.runs].reverse().find((r) => r.to <= pos && r.text.length > 0 && r.editable);
    if (!run) return null;
    k = forward ? 0 : run.text.length;
  }
  if (!run.editable) return null;
  const other = findClusterBreak(run.text, k, forward);
  const from = M.runPos(run, Math.min(k, other)),
    to = M.runPos(run, Math.max(k, other));
  if (from == to) return null;
  // A code block's last line break goes with the <br> that held the empty line after it open, unless the line
  // before is empty too (then the <br> holds that one).
  const holder = !forward && u.tag == "pre" && run.text.slice(Math.min(k, other), Math.max(k, other)) == "\n" ? lineHolder(src, u) : null;
  if (holder && !src.slice(to, holder.from).trim() && !/\n$/.test(src.slice(u.contentFrom, from)))
    return step([{ from, to: emptyIn(src, u, u.contentFrom, from) ? to : holder.to }], { anchor: from }, userEvent, src);
  const del = pruneEmptyInline(src, u, from, to);
  let extra = emptyInlineAt(src, u, pos, del.from, del.to);
  if (extra?.to == del.from) {
    del.from = extra.from;
    extra = null;
    Object.assign(del, pruneEmptyInline(src, u, del.from, del.to));
  } else if (extra?.from == del.to) {
    del.to = extra.to;
    extra = null;
    Object.assign(del, pruneEmptyInline(src, u, del.from, del.to));
  }
  const brHold = holdsLine(src, u, del.from, del.to) || holdsEmpty(src, u, del.from, del.to);
  const exposed = !brHold ? preserveExposedSpace(src, u, del.from, del.to) : null;
  const disjoint = (c: { from: number; to: number } | null) => (c && (!extra || c.to <= extra.from || c.from >= extra.to) ? c : null);
  const { changes: mainChanges, leftShift } = mergeSpaceChanges(
    { from: del.from, to: del.to, insert: brHold ? "<br>" : "" },
    disjoint(exposed?.leftPromote ?? null) as { from: number; to: number; insert: string } | null,
    disjoint(exposed?.rightPromote ?? null) as { from: number; to: number; insert: string } | null
  );
  const changes: Change[] = extra ? [...mainChanges, { from: extra.from, to: extra.to }].sort((a, b) => a.from - b.from) : mainChanges;
  const extraShift = extra && extra.to <= del.from ? extra.to - extra.from : 0;
  return step(changes, { anchor: del.from + leftShift - extraShift }, userEvent, src);
}

/**
 * Backspace at the start of a block, or Delete at the end of the one before (the caret at `pos`): `next` goes, and its
 * content moves to the end of `prev`, which keeps its own tag (joinBlocks). Where the two can't join (a table's edge,
 * a picture or a widget between), the caret goes to the other block: the end of `prev`, or the start of `next`. At
 * the edge of a part (M.part), nothing: null.
 */
function join(page: Page, prevId: number, nextId: number, pos: number, forward: boolean): Step | null {
  const prev = page.units[prevId],
    next = page.units[nextId];
  if (!prev || !next) return null;
  const changes = page.editable(prev) && page.editable(next) ? joinBlocks(page.src, prev, next, pos) : null;
  if (!changes) {
    const gone = forward ? prev : next;
    const target = forward ? next : prev;
    if (page.editable(gone) && (!!placeholderBr(page.src, gone) || emptyIn(page.src, gone, gone.contentFrom, gone.contentTo))) {
      const removed = removeBlankBlock(page.src, gone, target, !forward);
      if (removed) return { ...removed, undo: "own" };
    }
    // (A part's edge: the caret stays, so a key held down deletes nothing beyond it.)
    if (M.part(page.src, prev) != M.part(page.src, next)) return null;
    const br = placeholderBr(page.src, target);
    return {
      changes: [],
      selection: { anchor: br ? br.from : forward ? M.textStart(next) : M.textEnd(prev) },
      userEvent: "select",
      undo: "type",
    };
  }
  const set = ChangeSet.of(changes, page.src.length);
  return {
    changes,
    selection: { anchor: set.mapPos(changes.at, -1) },
    userEvent: forward ? "delete.forward" : "delete.backward",
    undo: "own",
  };
}

// ------------------------------------------------------------------ Enter and Tab

/** Enter: the block splits (Shift: a line break). Over a selection, the delete of the selection and the split are one step. */
function enter(page: Page, sel: Sel, shift: boolean): Step | null {
  if (sel.anchor == sel.head) return enterAt(page, sel.head, shift);
  const deleted = replace(page, Math.min(sel.anchor, sel.head), Math.max(sel.anchor, sel.head), "", "delete");
  if (!deleted) return null;
  const set = ChangeSet.of(deleted.changes, page.src.length);
  const src1 = applyTo(page.src, set);
  // (The blocks after the delete aren't on the page yet: the delete checked the ones it came from.)
  const page1 = { ...page, src: src1, units: M.analyzeHtml(src1, page.decode).units, editable: () => true };
  const split = enterAt(page1, deleted.selection.anchor, shift);
  if (!split) return { ...deleted, undo: "own" };
  return composed(page.src, set, ChangeSet.of(split.changes, src1.length), split.selection, split.userEvent);
}

function enterAt(page: Page, pos: number, shift: boolean): Step | null {
  const { src, units } = page;
  const u = M.unitAt(units, pos);
  if (!u || !page.editable(u) || !editableAt(u, pos)) return null;
  pos = exitAnchorEnd(src, u, pos);
  const at = (insert: string, caret: number) => step([{ from: pos, insert }], { anchor: caret }, "input", src);
  const rule = shift && u.tag != "pre" ? null : enterBlock(src, u, pos, u.tag == "summary" && page.open(u));
  if (rule) return { ...rule, undo: "own" };
  if (shift || !BLOCK_SPLIT.has(u.tag) || M.fixed(src, u)) {
    // At the end of a block's text, a second <br> holds the new, empty line open (see lineHolder).
    const last = !emptyIn(src, u, u.contentFrom, pos) && emptyIn(src, u, pos, u.contentTo) && !/<br\b/i.test(src.slice(pos, u.contentTo));
    return at(last ? "<br><br>" : "<br>", pos + 4);
  }
  // In a list item: leaving the list, and the splits that are an item's, not a block's (lists.ts).
  const item = enterItem(src, units, u, pos);
  if (item) return { ...item, undo: "own" };
  const stack = M.inlineStackAt(src, u, pos);
  const ph = placeholderBr(src, u);
  const atEnd = !contentIn(src, u, pos, u.contentTo);
  const openTag = HEADING.test(u.tag) && atEnd ? "<p>" : src.slice(u.openFrom, u.openTo);
  const newTag = HEADING.test(u.tag) && atEnd ? "p" : u.tag;
  const indent = M.lineIndent(src, u.openFrom);
  // An empty half keeps a <br>, so it has a line's height on the page too; typing into it takes the <br> out (replace).
  // A to-do item's next item is one too, not done yet; its checkbox holds it open, with no <br>.
  const todo = todoBox(src, u);
  const box = todo && pos >= todo.to ? TODO_BOX : "";
  const brBefore = emptyIn(src, u, u.contentFrom, pos) && !(newTag != u.tag && ph && ph.from >= pos) ? "<br>" : "";
  const brAfter = !box && (newTag != u.tag || emptyIn(src, u, pos, u.contentTo)) ? "<br>" : "";
  if (newTag != u.tag) {
    // The end of a heading over an empty paragraph (a new document's title, over its first line): the caret goes into
    // that paragraph, and no second empty one is made.
    const next = emptyParagraphAfter(page, src, units, u);
    if (next)
      return { changes: [], selection: { anchor: placeholderBr(src, next)?.from ?? M.textStart(next) }, userEvent: "select", undo: "type" };
    // The end of a heading: close it as it was written and start a new, empty paragraph.
    const head = brBefore + src.slice(pos, u.contentTo) + src.slice(u.contentTo, u.to) + `\n${indent}<${newTag}>`;
    return step([{ from: pos, to: u.to, insert: head + `${brAfter}</${newTag}>` }], { anchor: pos + head.length }, "input", src);
  }
  if (brBefore && !brAfter) {
    // At the start of the text: a blank block goes before, and the text stays in its block. A block with a <br> alone
    // stays too, with what is on its line (a comment): the blank one goes after it.
    const insert = openTag + `<br></${u.tag}>\n${indent}`;
    if (ph?.from != u.contentFrom || ph.to != u.contentTo)
      return step([{ from: u.from, insert }], { anchor: pos + insert.length }, "input", src);
    const open = `\n${indent}${openTag}`;
    return step([{ from: u.to, insert: `${open}<br></${u.tag}>` }], { anchor: u.to + open.length }, "input", src);
  }
  const insert = brBefore + M.closeTags(stack) + `</${u.tag}>\n${indent}` + openTag + box + M.openTags(stack);
  return at(insert + brAfter, pos + insert.length);
}

/**
 * Tab in a list item, and Shift+Tab (lists.ts, indentItems). In a code block Tab types an indent: a tab if the block's
 * lines start with tabs, else two spaces. In paragraphs, headings and quotes it indents them one step, and Shift+Tab
 * takes the step back (blocks.ts, indentBlocks). The editor always takes the key: the browser would move the focus to
 * the next block, or out of the page, and the keys after it would go there.
 */
function indent(page: Page, sel: Sel, out: boolean): Step | "stay" {
  const { src, units } = page;
  const range = EditorSelection.range(sel.anchor, sel.head);
  const edit = indentItems(src, units, range, out, (u) => page.editable(u));
  if (edit == "stay") return "stay";
  if (edit) return { ...edit, undo: "own" };
  const u = M.unitAt(units, range.from);
  if (u?.tag == "pre") {
    if (out || M.unitAt(units, range.to) != u || !page.editable(u) || !editableAt(u, range.from)) return "stay";
    return replace(page, range.from, range.to, /^\t/m.test(src.slice(u.contentFrom, u.contentTo)) ? "\t" : "  ", "input.type") ?? "stay";
  }
  const changes = indentBlocks(src, units, range.from, range.to, out);
  if (!changes?.length) return "stay";
  const set = ChangeSet.of(changes, src.length);
  return {
    changes,
    selection: { anchor: set.mapPos(sel.anchor, 1), head: set.mapPos(sel.head, 1) },
    userEvent: "input.indent",
    undo: "own",
  };
}

// ------------------------------------------------------------------ paste

/**
 * Blocks at the selection, in place of the selected text. One paragraph goes into the block at the caret. More split
 * that block at the caret: the first paragraph ends its first half, the last starts its second half, and the others go
 * between as blocks of their own. In a list item, each paragraph is an item and a list's items join the list. In a
 * block that can't split (a table cell), the paragraphs are lines. One step, with the delete of the selection.
 */
function paste(page: Page, sel: Sel, blocks: C.Block[]): Step | null {
  let before: ChangeSet | null = null,
    src = page.src,
    units = page.units,
    pos = Math.min(sel.anchor, sel.head);
  if (sel.anchor != sel.head) {
    const deleted = replace(page, pos, Math.max(sel.anchor, sel.head), "", "input.paste");
    if (!deleted) return null;
    before = ChangeSet.of(deleted.changes, src.length);
    src = applyTo(src, before);
    units = M.analyzeHtml(src, page.decode).units;
    pos = deleted.selection.anchor;
  } else {
    const at = M.unitAt(units, pos);
    if (!at || !page.editable(at) || !editableAt(at, pos)) return null;
  }
  const u = M.unitAt(units, pos);
  if (!u) return null;
  pos = exitAnchorEnd(src, u, pos);
  const stack = M.inlineStackAt(src, u, pos);
  const indent = M.lineIndent(src, u.openFrom);
  // A heading is one line: of lines pasted at its end, the first is the heading's, and the others are a paragraph.
  const heading = /^h[1-6]$/.test(u.tag) && !contentIn(src, u, pos, u.contentTo);
  if (heading && blocks[0]?.tag == "p") {
    const [line, rest] = C.firstLine(blocks[0]);
    if (rest) blocks = [line, rest, ...blocks.slice(1)];
  }
  // In a list item, the pieces are items; an item with its text in a <p> splits as an item (lists.ts, itemSplit).
  const split = itemSplit(src, u);
  const inList = !!split || (u.tag == "li" && (u.node.parent?.tag == "ul" || u.node.parent?.tag == "ol"));
  const pieces: { src: string; html: string | null; listTag?: "ul" | "ol" }[] = inList
    ? C.items(blocks).map((i) => ({ src: C.itemSource(i, indent), html: i.lists.length ? null : i.html }))
    : blocks.map((b) => ({
        src: C.toSource([b], indent),
        html: b.tag == "p" ? b.html : null,
        ...(b.tag == "ul" || b.tag == "ol" ? { listTag: b.tag } : {}),
      }));
  let insert: string, from: number, to: number, caret: number;
  let leftRevert: Change | null = null,
    rightRevert: Change | null = null;
  if ((!inList && (!SPLITS.test(u.tag) || M.fixed(src, u))) || (pieces.length == 1 && pieces[0].html != null)) {
    // Into the block, inside the formatting at the caret; a link or inline code can't hold a link.
    let inner = pieces.length == 1 && pieces[0].html != null ? pieces[0].html : C.flatHtml(blocks).join("<br>");
    if (stack.some((t) => t.tag == "a" || t.tag == "code")) inner = inner.replace(/<\/?a\b[^>]*>/g, "");
    const plain = inner.replace(/<[^>]*>/g, "");
    const startsVisible = (plain.length > 0 && !/^[ \t\n\r\f]/.test(plain)) || /^<(img|svg|video|audio|canvas|input)\b/i.test(inner);
    const endsVisible = (plain.length > 0 && !/[ \t\n\r\f]$/.test(plain)) || /<(img|svg|video|audio|canvas|input)\b[^>]*>$/i.test(inner);
    const rev = revertNbspAround(src, u, pos, pos, startsVisible, endsVisible);
    leftRevert = rev.leftRevert;
    rightRevert = rev.rightRevert;
    ({ insert, from, to, caret } = { insert: inner, from: pos, to: pos, caret: inner.length });
  } else {
    const open = split?.open ?? src.slice(u.openFrom, u.openTo),
      close = split?.close ?? src.slice(u.contentTo, u.to),
      sep = "\n" + indent;
    const hasHead = contentIn(src, u, u.contentFrom, pos),
      hasTail = contentIn(src, u, pos, u.contentTo);
    // (At a heading's end, the last paragraph stays a paragraph: only a block cut in two ends as it began.)
    const first = pieces[0].html,
      last = pieces.length > 1 && !heading ? pieces.at(-1)!.html : null;
    // An empty title at the top of the page stays, over what is pasted there: it names the document.
    const title = heading && u.tag == "h1" && u.id == 0;
    const middle = pieces.slice(first != null ? 1 : 0, last != null ? -1 : undefined).map((p) => ({ ...p }));
    // The block's first half, ended with the first paragraph; it goes if it would be empty.
    const head = hasHead || first != null || title ? (hasHead ? M.closeTags(stack) : "") + (first ?? "") + close : "";
    from = hasHead ? pos : first != null || title ? u.contentFrom : (split?.from ?? u.from);
    const keepTail = hasTail || last != null || (split && split.to == null);
    // Join pasted list blocks directly into compatible neighboring lists so no split lists remain.
    let joinedPrev: M.ElementNode | null = null;
    if (!inList && middle.length && !head && from == u.from && middle[0].listTag) {
      joinedPrev = listNeighbors(src, u.node, middle[0].listTag).prev;
      if (joinedPrev) {
        from = trimEnd(src, joinedPrev.closeFrom);
        middle[0].src = middle[0].src.slice(middle[0].listTag.length + 2);
      }
    }
    let joinedNext: M.ElementNode | null = null;
    if (!inList && middle.length && !keepTail && middle[middle.length - 1].listTag) {
      joinedNext = listNeighbors(src, u.node, middle[middle.length - 1].listTag!).next;
      if (joinedNext) {
        middle[middle.length - 1].src = middle[middle.length - 1].src.replace(/\s*<\/(ul|ol)>$/i, "");
        if (!(middle.length == 1 && joinedPrev)) {
          const last = middle[middle.length - 1];
          last.src = src.slice(joinedNext.from, joinedNext.openTo) + last.src.slice(last.listTag!.length + 2);
        }
      }
    }
    insert = head;
    caret = 0;
    for (const p of middle) {
      insert += (insert ? sep : "") + p.src;
      caret = insert.length - (/(\s*<\/[a-z0-9]+>)+\s*$/i.exec(p.src)?.[0].length ?? 0);
    }
    // The second half, started with the last paragraph (an item with lists in it keeps one, for them).
    if (keepTail) {
      insert += (insert ? sep : "") + open + (last ?? "");
      if (hasTail || last != null) caret = insert.length;
      insert += hasTail ? M.openTags(stack) : last == null ? "<br>" : "";
      to = hasTail ? pos : u.contentTo;
    } else to = joinedNext ? joinedNext.openTo : (split?.to ?? u.to);
    // (Paragraphs pasted at a heading's end take the place of an empty paragraph under it: a new document's first line.)
    const spare = heading && middle.length && !joinedNext ? emptyParagraphAfter(page, src, units, u) : null;
    if (spare) to = spare.to;
  }
  const drops: { from: number; to: number }[] = from == pos && to == pos ? placeholderDrops(src, [u], pos, pos, true) : [];
  if (split?.drop && from > u.openFrom) drops.push({ from: split.drop.from, to: split.drop.to ?? split.drop.from });
  const merged = mergeSpaceChanges(
    { from, to, insert },
    leftRevert as { from: number; to: number; insert: string } | null,
    rightRevert as { from: number; to: number; insert: string } | null
  );
  const after = ChangeSet.of([...merged.changes, ...drops], src.length);
  const selection = { anchor: from + merged.leftShift + caret - dropped(drops, from) };
  return before
    ? composed(page.src, before, after, selection, "input.paste")
    : composed(page.src, after, ChangeSet.empty(after.newLength), selection, "input.paste");
}

// ------------------------------------------------------------------ helpers

/** The empty paragraph right after a block (a new document's first line, under its title), if the person may edit it. */
function emptyParagraphAfter(page: Page, src: string, units: M.Unit[], u: M.Unit): M.Unit | null {
  const next = units[u.id + 1];
  const empty =
    next?.tag == "p" &&
    !/\S/.test(src.slice(u.to, next.from)) &&
    (emptyIn(src, next, next.contentFrom, next.contentTo) || !!placeholderBr(src, next)) &&
    page.editable(next);
  return empty ? next : null;
}

/** The inline elements of a block that hold `pos`, outermost first. */
export function inlineAt(u: M.Unit, pos: number): M.ElementNode[] {
  const out: M.ElementNode[] = [];
  for (let node: M.ElementNode | undefined = u.node; node; ) {
    node = node.children.find((c): c is M.ElementNode => c.kind == "element" && !c.selfClosing && c.openTo <= pos && pos <= c.closeFrom);
    if (node) out.push(node);
  }
  return out;
}

/** Attributes that mark an inline element as script/UI-addressed rather than bare prose formatting. */
const SEMANTIC_ATTR = /\s(?:data-[a-z0-9_-]*|hidden|role|aria-[a-z0-9_-]*)(?=[\s=/>])/i;

/** Whether an inline element can be dropped when deleting leaves it empty (formatting tag, no id, name, or semantic/hidden attr). */
const removableInline = (src: string, el: M.ElementNode): boolean => {
  if (!FORMAT_TAGS.has(el.tag)) return false;
  const open = src.slice(el.from, el.openTo);
  return !M.ID_ATTR.test(open) && !SEMANTIC_ATTR.test(open);
};

/** Whether [from, to) of `u` holds no text (even spaces) and no content element (<img>, <br>, ...). */
const hasNothing = (src: string, u: M.Unit, from: number, to: number): boolean =>
  textIn([u], from, to) == "" && !CONTENT_TAG.test(src.slice(from, to));

/**
 * Expands a deletion range [from, to) within `u` to include any removable inline formatting elements (`<code>`, `<a>`,
 * `<strong>`, ...) that deleting [from, to) would leave empty.
 */
function pruneEmptyInline(src: string, u: M.Unit, from: number, to: number): { from: number; to: number } {
  if (u.tag == "pre" || from >= to) return { from, to };
  for (;;) {
    let grew = false;
    const a = inlineAt(u, from),
      b = inlineAt(u, to);
    let k = 0;
    while (k < a.length && k < b.length && a[k] == b[k]) k++;
    const common = k > 0 ? a[k - 1] : null;
    if (common && removableInline(src, common) && hasNothing(src, u, common.openTo, from) && hasNothing(src, u, to, common.closeFrom)) {
      from = common.from;
      to = common.to;
      grew = true;
      continue;
    }
    const left = a.length > k ? a[a.length - 1] : null;
    if (left && removableInline(src, left) && hasNothing(src, u, left.openTo, from)) {
      from = left.from;
      grew = true;
    }
    const right = b.length > k ? b[b.length - 1] : null;
    if (right && removableInline(src, right) && hasNothing(src, u, to, right.closeFrom)) {
      to = right.to;
      grew = true;
    }
    if (!grew) return { from, to };
  }
}

/**
 * The outermost removable empty inline formatting element in `u` touching `pos` that lies disjoint from [from, to);
 * null if none.
 */
function emptyInlineAt(src: string, u: M.Unit, pos: number, from: number, to: number): M.ElementNode | null {
  if (u.tag == "pre") return null;
  const walk = (node: M.ElementNode): M.ElementNode | null => {
    for (const c of node.children) {
      if (c.kind != "element" || c.selfClosing || c.to < pos || c.from > pos) continue;
      if (removableInline(src, c) && hasNothing(src, u, c.openTo, c.closeFrom) && (c.to <= from || c.from >= to)) return c;
      const hit = walk(c);
      if (hit) return hit;
    }
    return null;
  };
  return walk(u.node);
}

/**
 * [from, to) of one block replaced by `insert`, with the inline tags the range opens or closes kept, so the HTML stays
 * well-formed: `Bu[ild <em>co]ol</em>` and "x" give `Bux<em>ol</em>`.
 */
function cut(src: string, u: M.Unit, from: number, to: number, insert: string): { from: number; to: number; insert: string } {
  const a = inlineAt(u, from),
    b = inlineAt(u, to);
  let k = 0;
  while (k < a.length && k < b.length && a[k] == b[k]) k++;
  const tags = (l: M.ElementNode[]) => l.map((e) => ({ tag: e.tag, open: src.slice(e.from, e.openTo) }));
  return { from, to, insert: insert + M.closeTags(tags(a.slice(k))) + M.openTags(tags(b.slice(k))) };
}

/**
 * Whether deleting [from, to) of `u` takes all the text of the block's last line after a line break
 * (`text<br><br>s`, Backspace; in a code block, `text\ns`): then a <br> must take its place, or the line goes too
 * (lineHolder).
 */
function holdsLine(src: string, u: M.Unit, from: number, to: number): boolean {
  const pre = u.tag == "pre";
  return (
    !emptyIn(src, u, from, to) &&
    (pre ? /\n$/ : /<br\s*\/?>\s*$/i).test(src.slice(u.contentFrom, from)) &&
    (pre ? /^(?:<\/[a-z][^>]*>)*$/i : /^(?:\s|<\/[a-z][^>]*>)*$/i).test(src.slice(to, u.contentTo))
  );
}

/** Expands one end of a cross-block deletion over removable inline formatting tags it leaves empty. */
function pruneEmptyEnd(src: string, u: M.Unit, pos: number, start: boolean): number {
  if (u.tag == "pre") return pos;
  for (;;) {
    const el = inlineAt(u, pos).at(-1);
    if (!el || !removableInline(src, el)) return pos;
    if (start ? hasNothing(src, u, el.openTo, pos) : hasNothing(src, u, pos, el.closeFrom)) pos = start ? el.from : el.to;
    else return pos;
  }
}

/** `src` after `changes`. */
function applyTo(src: string, changes: ChangeSet): string {
  let out = "",
    pos = 0;
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    out += src.slice(pos, fromA) + inserted.toString();
    pos = toA;
  });
  return out + src.slice(pos);
}

/** Two changes, the second on the HTML after the first, as one step of its own: its changes on the HTML before both. */
function composed(src: string, first: ChangeSet, second: ChangeSet, selection: Step["selection"], userEvent: string): Step {
  const all = first.compose(second);
  const changes: Change[] = [];
  all.iterChanges((fromA, toA, _fromB, _toB, inserted) => changes.push({ from: fromA, to: toA, insert: inserted.toString() }));
  return { changes, selection, userEvent, undo: undoOf(src, all, userEvent) };
}
