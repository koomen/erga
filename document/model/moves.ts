// An element that moves in a file's text, and what another person typed in it at that moment.
//
// A file's text is one Yjs text, which has no move: a change that moves an element takes its characters out and puts
// a copy of them at the new place. Yjs keeps what another person typed in the element at that moment with the
// characters taken out: it was left as loose text where the element had been, and the moved element had the old text.
// So a change that moves an element says so in the doc, with the change (`moving`; all its moves are one entry):
// which characters went, and which came for them. The room, which has every change, puts text that is among the
// characters that went into the copy, at its place (`follow`: room.ts, tidy; in every text file). The room alone
// does it: two tabs that did it each would put the text there two times.
//
// A move is read from the change itself (`movesIn`): lines (an element's, or of any kind) that go at one place and
// come at another, the same but for their indentation. Every edit of a text is made by content.ts's applyChanges, which
// asks here: a page's own edit (contracts/page/ops.ts, op "move"), an agent's, and a file's whose lines moved.
//
// A tab that comes back to the network keeps what it typed where the room took the place out as its person's draft
// (page-runtime/room/offline-edits.ts). Text typed in an element that moved has a place, and is no draft
// (`goesAlong`): the tab sends it, and the room puts it in the moved element.
//
// Limits. A word that another person deleted in the element at that moment is still in the moved one: a deletion
// leaves nothing to find among the characters that went. The person's caret stays where the element was. The room
// keeps the doc's last KEEP changes that move: text typed off the network in an element that moved before those
// stays loose where the element was (in a page the room puts it in a paragraph: room.ts, tidy), or is a draft. So
// does text typed right after the end of an element that moved out of another one, which moved after it. A tab
// that opens again from what the browser kept reads no moves: what it typed in a moved element is a draft.
//
// Trap: the walk reads Yjs's own fields (a type's _start, an item's right, deleted, id), as room/loose.ts does: a
// text's characters have no ids in Yjs's API.

import type { ChangeSet } from "@codemirror/state";
import * as Y from "yjs";

/** Characters that follow each other in a Yjs text and in their ids: `length` of them from (client, clock). */
type Run = [client: number, clock: number, length: number];
/** A stretch that the element's old text and its copy share: `length` characters from `old` in the one and from `copy` in the other. */
type Same = [old: number, copy: number, length: number];
/**
 * A move: the characters that went (in the text's order), the copy's first character, and the stretches that the two
 * share (all of them, but for the lines' indentation).
 */
export type Move = { old: Run[]; copy: [client: number, clock: number]; same: Same[] };

/** The moves that the doc knows: each change's as JSON (a list) under a key of its own; in the room, in the order they came to it. */
export const movesOf = (doc: Y.Doc) => doc.getMap<string>("moves");
/** How many changes that move the room keeps: the last that came to it. */
const KEEP = 16;
/** A change that moves takes out this much at one place, and puts in this much at one: an element's text, <p></p>. */
const MIN = 7;

const indent = (line: string) => line.length - line.trimStart().length;

/**
 * The stretches that a text's lines and its copy's share: all of it where the two are the same; else each line
 * from its first character on, its line break with it (the two are the same line by line but for the indentation).
 */
function sameOf(old: string[], copy: string[]): Same[] {
  const text = old.join("\n");
  if (text == copy.join("\n")) return [[0, 0, text.length]];
  let i = 0,
    j = 0;
  return old.map((line, k) => {
    const run: Same = [i + indent(line), j + indent(copy[k]), line.trimStart().length + (k < old.length - 1 ? 1 : 0)];
    i += line.length + 1;
    j += copy[k].length + 1;
    return run;
  });
}

/**
 * The moves in a change to the text `before`: each some lines that go (`from` to `to`) and come again in the text
 * that change number `change` puts in, `at` characters into it; the same lines but for their indentation, from the
 * first one's first character on. Two elements side by side go as one stretch, and two that come at one place as
 * one text: so of the lines that come, each run is the longest that goes anywhere, and each line that goes comes
 * one time.
 */
export function movesIn(before: string, changes: ChangeSet): { from: number; to: number; change: number; at: number; same: Same[] }[] {
  type Gone = { lines: string[]; bare: (string | null)[]; at: number[] };
  const come: { change: number; text: string }[] = [],
    /** The lines that go, by their text without its indentation (but the empty ones). */
    gone = new Map<string, [g: Gone, i: number][]>();
  let n = 0;
  changes.iterChanges((fromA, toA, _fromB, _toB, ins) => {
    const lines = before.slice(fromA, toA).split("\n");
    let at = fromA;
    const g: Gone = {
      lines,
      bare: lines.map((line) => line.trimStart()),
      at: lines.map((line) => (at += line.length + 1) - line.length - 1),
    };
    g.bare.forEach((line, i) => line && gone.set(line, [...(gone.get(line) ?? []), [g, i]]));
    come.push({ change: n++, text: ins.sliceString(0, ins.length, "\n") });
  });
  const out: ReturnType<typeof movesIn> = [];
  for (const c of come) {
    const lines = c.text.split("\n"),
      bare = lines.map((line) => line.trimStart());
    for (let j = 0, at = 0; j < lines.length; ) {
      let run: { g: Gone; i: number; k: number } | undefined;
      for (const [g, i] of gone.get(bare[j]) ?? []) {
        let k = 0;
        while (j + k < lines.length && g.bare[i + k] === bare[j + k]) k++;
        if (k > (run?.k ?? 0)) run = { g, i, k };
      }
      // (One line at least, so that the walk goes on whatever the run is.)
      const k = Math.max(1, run?.k ?? 0);
      if (run) {
        const old = run.g.lines.slice(run.i, run.i + k),
          copy = lines.slice(j, j + k),
          from = run.g.at[run.i] + indent(old[0]);
        const same = sameOf([old[0].trimStart(), ...old.slice(1)], [copy[0].trimStart(), ...copy.slice(1)]);
        out.push({ from, to: run.g.at[run.i] + old.join("\n").length, change: c.change, at: at + indent(copy[0]), same });
        run.g.bare.fill(null, run.i, run.i + k);
      }
      for (const end = j + k; j < end; j++) at += lines[j].length + 1;
    }
  }
  return out;
}

/** The ids of the characters of `text` from `from` to `to`, in order. */
function idsIn(text: Y.Text, from: number, to: number): Run[] {
  const out: Run[] = [];
  let pos = 0;
  for (let item = text._start; item; item = item.right) {
    if (item.deleted || !item.countable) continue;
    const a = Math.max(from, pos),
      b = Math.min(to, pos + item.length);
    if (a < b) out.push([item.id.client, item.id.clock + a - pos, b - a]);
    pos += item.length;
  }
  return out;
}

/**
 * The moves of a change that is about to be made to `text`, to say in the doc: `came(i)` just before change number
 * i's text goes in, `done()` after the last change. Null: the change moves nothing.
 */
export function moving(text: Y.Text, changes: ChangeSet): { came(change: number): void; done(): void } | null {
  const doc = text.doc;
  let out = 0,
    put = 0;
  changes.iterChanges((fromA, toA, _fromB, _toB, ins) => {
    out = Math.max(out, toA - fromA);
    put = Math.max(put, ins.length);
  });
  // (The whole text is read only for a change that takes out an element's length and puts one in.)
  const found = doc && Math.min(out, put) >= MIN ? movesIn(text.toString(), changes) : [];
  if (!doc || !found.length) return null;
  const old = found.map((m) => idsIn(text, m.from, m.to));
  const clocks = new Map<number, number>();
  return {
    came: (change) => void clocks.set(change, Y.getState(doc.store, doc.clientID)),
    done: () => {
      const list = found.map((m, k): Move => ({ old: old[k], copy: [doc.clientID, clocks.get(m.change)! + m.at], same: m.same }));
      movesOf(doc).set(`${doc.clientID}.${list[0].copy[1]}`, JSON.stringify(list));
    },
  };
}

/** A change's moves as the doc has them; none for what is no such list (a tab can write what it likes). */
function read(raw: unknown): Move[] {
  try {
    const list = JSON.parse(raw as string) as Move[];
    // (What is no list throws here, and is none.)
    const ints = (x: number[], n: number) => x.length == n && x.every((v) => Number.isSafeInteger(v) && v >= 0);
    return list.every((m) => m.old.every((r) => ints(r, 3)) && m.same.every((r) => ints(r, 3)) && ints(m.copy, 2)) ? list : [];
  } catch {
    return [];
  }
}

/** The number of a character among those that a move took out, or -1. */
function numberIn(m: Move, client: number, clock: number): number {
  let at = 0;
  for (const [c, k, n] of m.old) {
    if (c == client && clock >= k && clock < k + n) return at + clock - k;
    at += n;
  }
  return -1;
}
/** The copy's character for the old one number `at`, or for the next one that the copy has. */
function copyOf(m: Move, at: number): [client: number, clock: number] | null {
  for (const [old, copy, length] of m.same) if (at < old + length) return [m.copy[0], m.copy[1] + copy + Math.max(0, at - old)];
  return null;
}

/**
 * The character that text goes before, which was typed after number `after` of the characters that the move `m` took
 * out: the copy's, or, where a later move took the copy out too, that move's copy's. (Not where the character was
 * that move's first: the text was before its element, and stays where the element was.) Null: `m` has no such
 * character.
 */
function goesBefore(moves: Move[], m: Move, after: number): [client: number, clock: number] | null {
  let before = copyOf(m, after + 1);
  for (let i = 0; before && i < moves.length; i++) {
    const [client, clock] = before;
    const next = moves.find((x) => numberIn(x, client, clock) > 0);
    if (!next) break;
    before = copyOf(next, numberIn(next, client, clock));
  }
  return before;
}

/**
 * Text that is among the characters that a move took out of `text`: typed there by someone who did not have the
 * move yet. Each with its first character's id, and the id of the character that it goes before (goesBefore).
 */
function strays(moves: Move[], text: Y.Text): { id: Y.ID; text: string; before: [client: number, clock: number] }[] {
  /** For each move: the last of its characters that the walk has passed (its number). */
  const zones = moves.map((m) => ({ m, last: -1 }));
  /** By client, the moves' characters in the clocks' order: each stretch with its move, and the number of its first character there. */
  const runs = new Map<number, { clock: number; length: number; z: (typeof zones)[number]; at: number }[]>();
  for (const z of zones) {
    let at = 0;
    for (const [client, clock, length] of z.m.old) {
      if (!runs.has(client)) runs.set(client, []);
      runs.get(client)!.push({ clock, length, z, at });
      at += length;
    }
  }
  for (const list of runs.values()) list.sort((a, b) => a.clock - b.clock);
  const out: ReturnType<typeof strays> = [];
  /** The move whose character the walk passed last: of two, an element in another, the inner one while the walk is in it. */
  let near: (typeof zones)[number] | undefined;
  for (let item = text._start; item; item = item.right) {
    if (item.deleted) {
      const list = runs.get(item.id.client) ?? [],
        end = item.id.clock + item.length;
      // (The first stretch that ends after the item's first character; then each that starts before its end.)
      let lo = 0;
      for (let hi = list.length; lo < hi; ) {
        const mid = (lo + hi) >> 1;
        if (list[mid].clock + list[mid].length > item.id.clock) hi = mid;
        else lo = mid + 1;
      }
      for (; lo < list.length && list[lo].clock < end; lo++) {
        const r = list[lo];
        r.z.last = Math.max(r.z.last, r.at + Math.min(end, r.clock + r.length) - 1 - r.clock);
        near = r.z;
      }
      continue;
    }
    if (!near || !(item.content instanceof Y.ContentString)) continue;
    // (After the move's last character there is none that the text goes before: it stays.)
    const before = goesBefore(moves, near.m, near.last);
    if (before) out.push({ id: item.id, text: item.content.str, before });
  }
  return out;
}

/** The moves that an update brings (its structs, decoded: Y.decodeUpdate): what in it reads as a change's moves. */
export const movesComing = (structs: readonly unknown[]): Move[] =>
  structs.flatMap((s) => ((content) => (content instanceof Y.ContentAny ? content.arr : []))((s as Partial<Y.Item>).content)).flatMap(read);

/**
 * Whether text typed off the network after the character `left`, which was taken out since as was the one after
 * the text, goes with an element that moved: `left` is among a move's characters, and the character that the text
 * goes before then is not in `gone` (the moved element was not taken out after). The tab then sends the text, and
 * the room puts it there (follow).
 */
export function goesAlong(moves: Move[], left: Y.ID, gone: Parameters<typeof Y.isDeleted>[0]): boolean {
  const m = moves.find((x) => numberIn(x, left.client, left.clock) >= 0);
  const before = m && goesBefore(moves, m, numberIn(m, left.client, left.clock));
  return !!before && !Y.isDeleted(gone, Y.createID(before[0], before[1]));
}

/**
 * Puts the text that is among the characters that a move took out of `text` into the move's copy, at its place
 * there, and forgets the doc's oldest changes that move. In the caller's transaction; the room's alone.
 */
export function follow(text: Y.Text): void {
  const doc = text.doc;
  if (!doc || !movesOf(doc).size) return;
  const all = [...movesOf(doc)];
  for (const [key] of all.splice(0, Math.max(0, all.length - KEEP))) movesOf(doc).delete(key);
  /** Where a character is in the text (where it was, for one taken out); undefined for one that the text does not have. */
  const index = (client: number, clock: number) => {
    const at = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON({ item: { client, clock }, assoc: 0 }), doc);
    return at?.type == text ? at.index : undefined;
  };
  for (const s of strays(
    all.flatMap(([, raw]) => read(raw)),
    text
  )) {
    if (index(...s.before) == null) continue;
    text.delete(index(s.id.client, s.id.clock)!, s.text.length);
    text.insert(index(...s.before)!, s.text);
  }
}
