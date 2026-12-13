// Where the two sides of a merge meet in a word (merge.ts): the changes of one side, mapped over the other's, with
// each word whole and a space between two words that the merge would make one.

import { ChangeSet, Text } from "@codemirror/state";

type Hunk = { from: number; to: number; insert: string };

/** A letter of a word. */
export const WORD = /[\p{L}\p{N}_]/u;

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
  const WORDS = /[\p{L}\p{N}_]+/gu;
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
