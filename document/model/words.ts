// Where the two sides of a merge meet in a word (merge.ts): the changes of one side, mapped over the other's, with
// each word whole and a space between two words that the merge would make one.

import { ChangeSet, Text } from "@codemirror/state";

type Hunk = { from: number; to: number; insert: string };

/** A letter of a word. */
export const WORD = /[\p{L}\p{N}_]/u;
const WORDS = /[\p{L}\p{N}_]+/gu;

/**
 * `side` (changes of a base, that make `own`), with letters put in at a word's end, where `other` put a text in too and
 * left that word as it was, as the word's last letter and them: the letters stay with their word, before the other's
 * text ("onex": "onexx", and "onex HERS" give "onexx HERS", not "onex HERSx").
 */
function atWordEnd(side: ChangeSet, own: string, other: ChangeSet): ChangeSet {
  // (A change that takes text out there, of either side, puts its text in at the same place, glued or not.)
  const at: number[] = [];
  other.iterChanges((from) => at.push(from));
  const hunks: Hunk[] = [];
  side.iterChanges((from, to, fromB, _tb, text) => {
    const insert = text.toString();
    const glue =
      at.includes(to) && WORD.test(own.charAt(fromB - 1)) && WORD.test(insert.charAt(0)) && !WORD.test(own.charAt(fromB + insert.length));
    hunks.push(glue ? { from: from - 1, to, insert: own[fromB - 1] + insert } : { from, to, insert });
  });
  return ChangeSet.of(hunks, side.length);
}

/**
 * `side` (changes of a base, that make `own`), with each change that puts letters in a word, where `other` takes
 * letters of that word out and puts none in, as a change of the whole word: the word stays whole as changed, and its
 * new letters do not land alone on the next word ("one a two": "as", and the word out, gave "one stwo").
 */
function wholeWords(side: ChangeSet, own: string, other: ChangeSet): ChangeSet {
  const outs: [number, number][] = [];
  other.iterChanges((from, to, _fb, _tb, text) => void (!text.length && outs.push([from, to])));
  const out = (from: number, to: number) => from < to && outs.some(([f, t]) => f < to && t > from);
  const hunks: (Hunk & { fromB: number; toB: number })[] = [];
  side.iterChanges((from, to, fromB, toB, text) => hunks.push({ from, to, fromB, toB, insert: text.toString() }));
  return ChangeSet.of(
    hunks.map(({ from, to, fromB, toB, insert }, i) => {
      let lo = fromB,
        hi = toB;
      if (WORD.test(insert.charAt(0))) while (lo > (hunks[i - 1]?.toB ?? 0) && WORD.test(own[lo - 1])) lo--;
      if (WORD.test(insert.charAt(insert.length - 1))) while (hi < (hunks[i + 1]?.fromB ?? own.length) && WORD.test(own[hi])) hi++;
      if (!out(from - (fromB - lo), from)) lo = fromB;
      if (!out(to, to + (hi - toB))) hi = toB;
      return { from: from - (fromB - lo), to: to + (hi - toB), insert: own.slice(lo, hi) };
    }),
    side.length
  );
}

/** Marks a seam of a merge, while `apart` looks at what stands on its two sides. (A private-use character.) */
const END = "\uE000";

/**
 * `theirs` over `ours` (both of `base`), as changes of `current`, with a space where the merge left two words as one
 * that neither side has: one side took a word out with the space beside it, and the other changed that word, or put
 * a word in beside it ("one two": "two" and "NEW two" gave "NEWtwo"). A seam is an end of a text that a side put in,
 * or the place of a text that it took out, where that side's own text has no word on one side at least (a letter
 * put in a word, and two words made one, are meant so). The space goes only between two words that the sides have.
 */
export function apart(current: string, incoming: string, theirs: ChangeSet, ours: ChangeSet): ChangeSet {
  [theirs, ours] = [wholeWords(theirs, incoming, ours), wholeWords(ours, current, theirs)];
  theirs = atWordEnd(theirs, incoming, ours);
  const plain = theirs.map(ours);
  if (current.includes(END) || incoming.includes(END)) return plain;
  const isWord = (c: string | undefined) => c != null && WORD.test(c);
  /** A side's changes with its seams marked, and the marks alone as changes of that side's own text. */
  const marked = (side: ChangeSet, own: string) => {
    const hunks: Hunk[] = [],
      marks: Hunk[] = [];
    side.iterChanges((from, to, fromB, toB, text) => {
      const seam = (at: number) => !(isWord(own[at - 1]) && isWord(own[at]));
      const [left, right] = [seam(fromB), seam(toB)];
      hunks.push({ from, to, insert: (left ? END : "") + text.toString() + (right ? END : "") });
      if (left) marks.push({ from: fromB, to: fromB, insert: END });
      if (right) marks.push({ from: toB, to: toB, insert: END });
    });
    return { changes: ChangeSet.of(hunks, side.length), marks: ChangeSet.of(marks, own.length) };
  };
  const mine = marked(ours, current);
  const mapped = marked(theirs, incoming).changes.map(mine.changes);
  const merged = mapped.apply(mine.marks.apply(Text.of(current.split("\n")))).toString();
  let words: Set<string> | null = null;
  const known = (w: string) => (words ??= new Set([...current.matchAll(WORDS), ...incoming.matchAll(WORDS)].map((m) => m[0]))).has(w);
  const fix: Hunk[] = [];
  let spaced = false;
  for (let at = merged.indexOf(END); at >= 0; ) {
    let end = at;
    while (merged[end] == END) end++;
    let lo = at,
      hi = end;
    while (isWord(merged[lo - 1])) lo--;
    while (isWord(merged[hi])) hi++;
    const [left, right] = [merged.slice(lo, at), merged.slice(end, hi)];
    const space = known(left) && known(right) && !known(left + right);
    spaced ||= space;
    fix.push({ from: at, to: end, insert: space ? " " : "" });
    at = merged.indexOf(END, end);
  }
  return spaced ? mine.marks.compose(mapped).compose(ChangeSet.of(fix, merged.length)) : plain;
}

/** The words of a text outside its tags. */
const wordsOf = (t: string): string[] => t.replace(/<[^<>]*>/g, " ").match(WORDS) ?? [];

/** How many times each of them is there. */
export function tally(text: string): Map<string, number> {
  const n = new Map<string, number>();
  for (const w of wordsOf(text)) n.set(w, (n.get(w) ?? 0) + 1);
  return n;
}

/**
 * Whether a merge (`changes` of `current`) keeps the words of `current`: each word that `theirs` (changes of `base`,
 * that make `incoming`) takes out somewhere is in the merged text no fewer times than in `current`, less the times
 * that `incoming` has it fewer than `base`. (A move is a word out and the same word in: with the one left out of the
 * merge and the other not, the word would be lost.)
 */
export function keepsWords(base: string, current: string, incoming: string, theirs: ChangeSet): (merged: string) => boolean {
  const out = new Set<string>();
  theirs.iterChanges((from, to) => void wordsOf(base.slice(from, to)).forEach((w) => out.add(w)));
  if (!out.size) return () => true;
  const [b, c, i] = [tally(base), tally(current), tally(incoming)];
  return (merged) => {
    const m = tally(merged);
    let all: string[] | undefined;
    for (const [w, n] of c) {
      if (!out.has(w)) continue;
      const least = n - Math.max(0, (b.get(w) ?? 0) - (i.get(w) ?? 0));
      // (A word with letters that one typed on it, "threes", is there.)
      if ((m.get(w) ?? 0) < least && (all ??= wordsOf(merged)).filter((x) => x.includes(w)).length < least) return false;
    }
    return true;
  };
}

type Change = Hunk & { n: number };
type Group = { hunks: Change[]; ins: Set<string> };

/** A side's changes of `base` in groups, each change with its number: those with tags and spaces alone between them. */
function groupsOf(base: string, tags: readonly { from: number; to: number }[], side: ChangeSet): Group[] {
  const groups: Group[] = [];
  let n = 0,
    t = 0;
  side.iterChanges((from, to, _fb, _tb, text) => {
    const last = groups[groups.length - 1],
      insert = text.toString();
    // (A change inside a tag has no words, and the tag's own text is none between two changes.)
    while (t < tags.length && tags[t].to <= from) t++;
    const inTag = t < tags.length && tags[t].from < from;
    const hunk = { from, to, insert: inTag ? "" : insert, n: n++ };
    const near = last && !wordsOf(base.slice(last.hunks[last.hunks.length - 1].to, inTag ? tags[t].from : from)).length;
    const g = near ? last : { hunks: [], ins: new Set<string>() };
    if (!near) groups.push(g);
    g.hunks.push(hunk);
    for (const w of wordsOf(hunk.insert)) g.ins.add(w);
  });
  return groups;
}

/**
 * Each change of one side's that takes out a word that the other side moved, there: a paragraph cut in two before its
 * last word, two paragraphs joined, or two blocks that change places, are by words a word taken out in one place and
 * put in at another. `found` gets whether the move is theirs, the move's group, the change that takes the word out,
 * with its group, and whether that group moved the word too, to the same text.
 */
function taken(
  base: string,
  mine: Group[],
  yours: Group[],
  found: (theirMove: boolean, move: Group, x: Change, taker: Group, same: boolean) => void
): void {
  const put = (g: Group) => g.hunks.map((y) => y.insert).join("");
  for (const theirMove of [true, false]) {
    const other = (theirMove ? mine : yours).flatMap((g) => g.hunks.map((h) => ({ h, g })));
    let first = 0;
    for (const g of theirMove ? yours : mine)
      for (const h of g.hunks) {
        const moved = new Set(wordsOf(base.slice(h.from, h.to)).filter((w) => g.ins.has(w)));
        // (The other side's changes that take one of the moved words out, there. Both in the order of the text.)
        while (first < other.length && other[first].h.to <= h.from) first++;
        for (let i = first; moved.size && i < other.length && other[i].h.from < h.to; i++) {
          const { h: x, g: taker } = other[i];
          const words = wordsOf(base.slice(Math.max(x.from, h.from), Math.min(x.to, h.to))).filter((w) => moved.has(w));
          const same = words.every((w) => taker.ins.has(w)) && (put(g).includes(put(taker)) || put(taker).includes(put(g)));
          if (words.length) found(theirMove, g, x, taker, same);
        }
      }
  }
}

/** Where each tag of a text is. */
export const tagsOf = (text: string) => [...text.matchAll(/<\/?[a-z][^<>]*>/gi)].map((m) => ({ from: m.index, to: m.index + m[0].length }));

/**
 * The changes of `theirs` (by number) that would bring back a word that one side took out, or have it two times,
 * where the other moved it. So where `ours` took that word out, or moved it too, their move would put it in again;
 * and where `ours` moved it, their change of it would do nothing, or leave the old word in its new place.
 */
export function stale(base: string, tags: readonly { from: number; to: number }[], theirs: ChangeSet, ours: ChangeSet): number[] {
  const out = new Set<number>();
  taken(base, groupsOf(base, tags, ours), groupsOf(base, tags, theirs), (theirMove, move, _x, taker) => {
    for (const y of theirMove ? move.hunks : taker.hunks) out.add(y.n);
  });
  return [...out];
}

/**
 * Whether a change of `base` (from..to) is of a move by one side of a word that the other took out, or is the
 * change that took it out; but not of a move that both made, to the same text. The two
 * removals of that word are not one change that both made (merge.ts, withShared): as one, the word that the move
 * puts in comes back, or is there two times. And, with its `insert`, whether a change of theirs that puts no word in
 * takes out a word that `current` has no fewer times than `base`: that change is not in `current`, however near it
 * brings `base`. (A word changed to another may be in `current` beside a new line with the old word.)
 */
export function movedApart(
  base: string,
  current: string,
  theirs: ChangeSet,
  ours: ChangeSet
): (from: number, to: number, insert?: string) => boolean {
  const tags = tagsOf(base);
  const apart = new Set<string>();
  taken(base, groupsOf(base, tags, ours), groupsOf(base, tags, theirs), (_theirMove, move, x, _taker, same) => {
    if (!same) for (const h of [...move.hunks, x]) apart.add(`${h.from} ${h.to}`);
  });
  const [was, now] = [tally(base), tally(current)];
  return (from, to, insert) =>
    apart.has(`${from} ${to}`) ||
    (insert != null && !wordsOf(insert).length && wordsOf(base.slice(from, to)).some((w) => (now.get(w) ?? 0) >= was.get(w)!));
}
