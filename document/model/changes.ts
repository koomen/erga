// Turns an edit made on disk into CodeMirror changes, so it can be applied
// to the open document as a small edit rather than a wholesale replacement
// (the page patches only the units it touches, the caret stays put, and undo
// works). merge.ts merges them with edits that the editor hasn't saved yet.

import { ChangeSet } from "@codemirror/state";
import { diffLists, diffWords } from "../../shared/diff.ts";
import { VOID } from "./tags.ts";
import { tally, WORD } from "./words.ts";

/** The changes that turn `a` into `b`, line by line and then word by word (`byLine` false: word by word only). */
export function changesBetween(a: string, b: string, byLine = true): ChangeSet {
  return ChangeSet.of(diff(a, { from: 0, to: a.length, insert: b }, 0, a.length, byLine), a.length);
}

/** A stretch of a text, and the text that takes its place. */
export type Hunk = { from: number; to: number; insert: string };

/** Whether a text goes from one element into the next: it has a tag that closes an element, and one that opens one. */
const crosses = (s: string) => /<\/[^<>]*>/.test(s) && /<[^/<>][^<>]*>/.test(s);

/** Whether one of some hunks cuts a tag: a text that it takes out or puts in is no whole elements, and has a part of a tag. */
const cuts = (a: string, hunks: Hunk[]) => hunks.some((h) => !sound(h.insert) || !sound(a.slice(h.from, h.to)));

/** Whether some hunks are a better reading of a change than others: they cut no tag, or else take out and put in less. */
function better(a: string, one: Hunk[], than: Hunk[]): boolean {
  return cuts(a, one) != cuts(a, than) ? cuts(a, than) : size(one) < size(than);
}

/** How much more a change by lines may take out and put in than the one by words alone. */
const LINES_WORTH = 2;

/** How much some hunks take out and put in. */
const size = (hunks: Hunk[]) => hunks.reduce((n, h) => n + h.to - h.from + h.insert.length, 0);

/** A hunk without the text that its two sides share at their ends: at its start first, or (`last`) at its end first. */
function trim(a: string, { from, to, insert }: Hunk, last = false): Hunk {
  let start = 0,
    end = 0;
  const max = Math.min(to - from, insert.length);
  const atStart = () => {
    while (start < max - end && a.charCodeAt(from + start) == insert.charCodeAt(start)) start++;
  };
  if (!last) atStart();
  while (end < max - start && a.charCodeAt(to - 1 - end) == insert.charCodeAt(insert.length - 1 - end)) end++;
  atStart();
  return { from: from + start, to: to - end, insert: insert.slice(start, insert.length - end) };
}

/**
 * The small changes that one change is, line by line (`byLine`) and then word by word. They may only move within the
 * unchanged text around it, from `lo` to `hi`.
 */
function diff(a: string, change: Hunk, lo: number, hi: number, byLine = true): Hunk[] {
  // Trim the common ends first: most edits touch one spot of a long file.
  const { from, to, insert } = trim(a, change);
  if (from == to && !insert) return [];
  // Lines the change keeps part it: each run of changed lines between them is a change of its own.
  const runs = byLine && from < to && insert ? lineRuns(a, from, to, insert, lo, hi) : null;
  // (Not where the words alone are a much smaller change: a paragraph cut in two is "</p>\n<p>" put in.)
  if (runs) {
    const byLines = runs.flatMap((r) => diff(a, r, r.lo, r.hi)),
      byWords = diff(a, change, lo, hi, false);
    return size(byLines) <= LINES_WORTH * size(byWords) ? byLines : byWords;
  }
  // Give up on a diff that would be big (a rewrite) and replace the middle
  // whole: past 2000 edits, the diff stops.
  // (From whole words: the trim may stop in a word, "two" and "three" share their "t", and what is left of the two
  // words is then no word that the other text has.)
  let start = from,
    end = to;
  while (start > lo && INSIDE.test(a.slice(start - 1, start + 1))) start--;
  while (end < hi && INSIDE.test(a.slice(end - 1, end + 1))) end++;
  const was = a.slice(start, end),
    now = a.slice(start, from) + insert + a.slice(to, end);
  const parts = from < to && insert ? diffWords(was, now, 2000) : undefined;
  let hunks = parts ? hunksOf(parts, start) : [{ from, to, insert }];
  joinHunks(a, hunks);
  // (A word diff reads a mark as its words: "⟦p1.36⟧" put in before " waits." may keep its "." for the sentence's, and
  // a change made at that "." elsewhere then lands inside the mark. Where the words cut a mark, the diff by characters,
  // each mark one unit, if that cuts none.)
  if (parts && cutsUnits(was, now, hunks, start)) {
    const byUnits = diffLists(was.match(UNIT) ?? [], now.match(UNIT) ?? [], { maxEdits: 2000 })?.map((p) => ({
      ...p,
      value: p.value.join(""),
    }));
    const other = byUnits && hunksOf(byUnits, start);
    if (other) joinHunks(a, other);
    if (other && !cutsUnits(was, now, other, start)) hunks = other;
  }
  const out: Hunk[] = [];
  // The hunks of one text or of one run of tags, together: those with no text between them that goes from one element
  // into the next.
  for (let i = 0, j = 1; i < hunks.length; i = j++) {
    while (j < hunks.length && !crosses(a.slice(hunks[j - 1].to, hunks[j].from))) j++;
    const low = out.at(-1)?.to ?? lo,
      high = hunks[j]?.from ?? hi;
    // Each hunk may only move within the unchanged text between its neighbours.
    let done: Hunk[] = [];
    for (let k = i; k < j; k++) done.push(...tidy(a, hunks[k], done.at(-1)?.to ?? low, hunks[k + 1]?.from ?? hi));
    // The word diff takes a new block's text for the old text beside it where it can: the '="' of an attribute that
    // changed for one in the block, and all of a block's start for the start of a new block of its kind before it (the
    // old block then reads as the new one, with tags put around its words). So when the hunks cut a tag, or are more
    // than one: they as one change, and that change with the text that is the same at its end kept first. Each may be
    // a block and a rest (`split`), and is then the change if it cuts no tag, or else if it is smaller.
    if (j > i + 1 || cuts(a, done)) {
      let text = "";
      for (let k = i; k < j; k++) text += hunks[k].insert + (k + 1 < j ? a.slice(hunks[k].to, hunks[k + 1].from) : "");
      const all = { from: hunks[i].from, to: hunks[j - 1].to, insert: text };
      for (const h of [all, trim(a, { from: low, to: all.to, insert: a.slice(low, all.from) + text }, true)]) {
        const one = split(a, h, low, high);
        if (one && better(a, one, done)) done = one;
      }
    }
    out.push(...done);
  }
  return out;
}

/**
 * The runs of changed lines of a change (trimmed: a[from, to) becomes `insert`), each with the unchanged text around
 * it (lo, hi), where the change keeps lines between them; null where it keeps none. A line and its new version (most of
 * their words the same) are a run of their own. A word diff alone may read a paragraph taken out before another and one
 * put in after it as that other rewritten: its characters then stand for the new paragraph's, and what is anchored to
 * them (a comment, a caret, a peer's edit in a rebase) moves with them.
 */
function lineRuns(
  a: string,
  from: number,
  to: number,
  insert: string,
  lo: number,
  hi: number
): (Hunk & { lo: number; hi: number })[] | null {
  // Whole lines: the line of `from` from its start, the line of `to` to its end, both within lo..hi.
  const start = Math.max(lo, from && a.lastIndexOf("\n", from - 1) + 1),
    end = a[to - 1] == "\n" ? to : Math.min(hi, a.indexOf("\n", to) + 1 || a.length);
  const was = lines(a.slice(start, end)),
    now = lines(a.slice(start, from) + insert + a.slice(to, end));
  // The lines both keep; then, in each run of changed lines, the lines that are one line changed.
  const exact = diffLists(was, now, { maxEdits: 2000, equal: (x, y) => x == y || x.replace(/\n$/, "") == y.replace(/\n$/, "") });
  if (!exact) return null;
  const parts = exact.flatMap((p, i) => {
    const next = exact[i + 1];
    if (p.added) return exact[i - 1]?.removed ? [] : [p];
    if (!p.removed || !next?.added) return [p];
    const pair = pairs(p.value, next.value);
    return diffLists(p.value, next.value, { equal: (x, y) => pair.get(x) === y })!;
  });
  // The text in order: lines both keep, and runs of changed lines.
  const spans: ({ same: true; from: number; to: number } | (Hunk & { same?: false; pair?: true }))[] = [];
  let pos = start,
    j = 0;
  const change = (h: Hunk) => {
    const prev = spans.at(-1);
    if (prev && !prev.same && !prev.pair) {
      prev.to = h.to;
      prev.insert += h.insert;
    } else spans.push(h);
  };
  for (const p of parts)
    for (const line of p.value) {
      const to = p.added ? pos : pos + line.length;
      if (p.added) change({ from: pos, to, insert: now[j++] });
      else if (p.removed) change({ from: pos, to, insert: "" });
      else if (line == now[j++]) spans.push({ same: true, from: pos, to });
      // A line and its new version: a run of its own.
      else spans.push({ from: pos, to, insert: now[j - 1], pair: true });
      pos = to;
    }
  const runs: (Hunk & { lo: number; hi: number })[] = [];
  spans.forEach((h, k) => {
    if (h.same) return;
    const before = spans[k - 1],
      after = spans[k + 1];
    const around = { lo: !before ? lo : before.same ? before.from : h.from, hi: !after ? hi : after.same ? after.to : h.to };
    runs.push({ from: h.from, to: h.to, insert: h.insert, ...around });
  });
  // Nothing parted: the change as it is.
  return runs.length < spans.length || runs.length > 1 ? runs : null;
}

/** A text's lines, each with its line break. */
const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/**
 * The lines of `was` that are each a line of `now` changed, with that line: two thirds of the words of the shorter are
 * in the longer, and each is the other's likest. None past 100 lines a side.
 */
function pairs(was: string[], now: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (was.length > 100 || now.length > 100) return out;
  const [ws, ns] = [was.map(tally), now.map(tally)];
  const like = (x: Map<string, number>, y: Map<string, number>) => {
    let nx = 0,
      ny = 0,
      both = 0;
    for (const [w, n] of x) {
      nx += n;
      both += Math.min(n, y.get(w) ?? 0);
    }
    for (const n of y.values()) ny += n;
    return both && 3 * both >= 2 * Math.min(nx, ny) ? (2 * both) / (nx + ny) : 0;
  };
  const score = ws.map((x) => ns.map((y) => like(x, y)));
  const best = (row: number[]) => row.reduce((b, v, k) => (v > row[b] ? k : b), 0);
  score.forEach((row, i) => {
    const j = best(row);
    if (row[j] && best(score.map((r) => r[j])) == i) out.set(was[i], now[j]);
  });
  return out;
}

/**
 * The word diff can read one small edit as two: where two stretches start alike ("⟦p1.49⟧arset⟦p1.51⟧" with the first
 * mark deleted), it may keep the start of the first for the second ("arset" added before "⟦p1.", "49⟧arset⟦p1." deleted
 * after it). Then a change made between them elsewhere (rebase) lands in the wrong place: inside the second mark. Two
 * hunks next to each other that are together one plain insertion or deletion become that one (in place). Two that are
 * a smaller change, in which one side is a piece of the other, become the two plain ones around that piece: "things "
 * put in before a "⟦" and "p1.53⟧t⟦p2.107⟧hings ⟦" taken out after it are "⟦p1.53⟧" and "⟦p2.107⟧" taken out.
 */
function joinHunks(a: string, hunks: Hunk[]): void {
  for (let i = 0; i + 1 < hunks.length; ) {
    const h = hunks[i],
      n = hunks[i + 1];
    const was = a.slice(h.from, n.to),
      now = h.insert + a.slice(h.to, n.from) + n.insert;
    let start = 0;
    const max = Math.min(was.length, now.length);
    while (start < max && was.charCodeAt(start) == now.charCodeAt(start)) start++;
    let end = 0;
    while (end < max - start && was.charCodeAt(was.length - 1 - end) == now.charCodeAt(now.length - 1 - end)) end++;
    const one = { from: h.from + start, to: n.to - end, insert: now.slice(start, now.length - end) };
    if (start + end < max) {
      const two = size([one]) < size([h, n]) ? around(a, one) : null;
      if (two) hunks.splice(i, 2, ...two);
      i++;
      continue;
    }
    if (one.from == one.to && !one.insert) hunks.splice(i, 2);
    else hunks.splice(i, 2, one);
    if (i > 0) i--;
  }
}

/** Parts of a diff from `start` on, as hunks: each a stretch of a, and the text of b that takes its place. */
function hunksOf(parts: { value: string; added?: boolean; removed?: boolean }[], start: number): Hunk[] {
  const hunks: Hunk[] = [];
  let pos = start;
  let open: Hunk | null = null;
  for (const p of parts) {
    if (!p.added && !p.removed) {
      open = null;
      pos += p.value.length;
      continue;
    }
    if (!open) hunks.push((open = { from: pos, to: pos, insert: "" }));
    if (p.added) open.insert += p.value;
    else {
      open.to += p.value.length;
      pos += p.value.length;
    }
  }
  return hunks;
}

/** A mark ("⟦p1.36⟧": no space in it), or else one character. */
const UNIT = /⟦[^\s⟦⟧]*⟧|[\s\S]/gu;

/** Whether a hunk (of was, from `start` on, into now) starts or ends inside a mark, on either side. */
function cutsUnits(was: string, now: string, hunks: Hunk[], start: number): boolean {
  const inside = (t: string) => {
    const at = new Set<number>();
    for (const m of t.matchAll(UNIT)) for (let k = 1; k < m[0].length; k++) at.add(m.index + k);
    return at;
  };
  const [ia, ib] = [inside(was), inside(now)];
  let shift = -start;
  return hunks.some((h) => {
    const cut =
      [h.from - start, h.to - start].some((x) => ia.has(x)) || [h.from + shift, h.from + shift + h.insert.length].some((x) => ib.has(x));
    shift += h.insert.length - (h.to - h.from);
    return cut;
  });
}

/** A change whose one side is a piece of the other, as the two plain changes around that piece (whole ones first). */
function around(a: string, { from, to, insert }: Hunk): Hunk[] | null {
  const taken = a.slice(from, to),
    out = taken.includes(insert),
    [big, piece] = out ? [taken, insert] : [insert, taken];
  let best: Hunk[] | null = null;
  for (let k = big.indexOf(piece); k >= 0; k = big.indexOf(piece, k + 1)) {
    const before = big.slice(0, k),
      after = big.slice(k + piece.length);
    const two = out
      ? [
          { from, to: from + k, insert: "" },
          { from: to - after.length, to, insert: "" },
        ]
      : [
          { from, to: from, insert: before },
          { from: to, to, insert: after },
        ];
    if (sound(before) && sound(after)) return two;
    best ??= two;
  }
  return best;
}

/** Two characters of one word. */
const INSIDE = /^[\p{L}\p{N}_]{2}$/u;
/**
 * Text that starts with an opening bracket and ends with a closing one, white space at its ends aside: a tag, an
 * element, a mark, a block with the line break that parts it from the next. An insertion or a deletion that can be
 * such text is that one, before any other equivalent one. The diff's own choice shares a bracket with a neighbour
 * ("<li>b</li>" between two items reads as "b</li><li>" after the next item's "<li>"): when someone elsewhere deletes
 * that neighbour at the same time, its bracket goes, and the new text is left broken.
 */
function whole(s: string): boolean {
  const text = s.trim();
  return text != "" && "<⟦([{".includes(text[0]) && ">⟧)]}".includes(text[text.length - 1]);
}

const TAG = /<(\/?)([a-z][^\s/<>]*)[^<>]*>|[<>]/gi;
/**
 * Whether a text is whole elements, with any text between them: each tag in it is whole, and closes in it. An
 * insertion or a deletion that can be such text is that one, also before a `whole` one. A block put in before a block
 * of its kind reads, to the diff, as text put into that block's open tag (' id="a">…</section>\n\n<section' after
 * "<section"): merged with a deletion of that block, it was left with no "<section" at its start. And
 * "<b>x</b></li><li>" is `whole`, but no element.
 */
function elements(s: string): boolean {
  const open: string[] = [];
  let any = false;
  for (const [tag, close, name] of s.matchAll(TAG)) {
    // A piece of a tag, or a bracket in the text of a script or a style (`whole` is for those).
    if (!name) return false;
    any = true;
    if (VOID.test(name) || tag.endsWith("/>")) continue;
    if (!close) open.push(name.toLowerCase());
    else if (open.pop() != name.toLowerCase()) return false;
  }
  return any && !open.length;
}

const BRACKET = /[<>]/;
/** Whether a text leaves the tags around it whole: it has no part of a tag, or is whole elements. */
export const sound = (s: string) => !BRACKET.test(s) || elements(s);

/** Where each tag of a text ends that closes an element from before the text, and where each starts that no tag in it closes. */
function loose(s: string): { closes: number[]; opens: number[] } {
  const closes: number[] = [],
    opens: number[] = [];
  for (const m of s.matchAll(TAG)) {
    const [tag, slash, name] = m;
    if (tag == ">" || (name && (VOID.test(name) || tag.endsWith("/>")))) continue;
    if (!slash) opens.push(m.index);
    else if (!opens.length) closes.push(m.index + tag.length);
    else opens.pop();
  }
  return { closes, opens };
}

/** Each place where a plain insertion or deletion is the same change, from the leftmost on. */
function* places(a: string, h: Hunk, lo: number, hi: number): Generator<Hunk> {
  let { from, to, insert } = h;
  if (insert) {
    while (from > lo && a[from - 1] == insert[insert.length - 1]) {
      from--;
      insert = a[from] + insert.slice(0, -1);
    }
    for (; ; from++) {
      yield { from, to: from, insert };
      if (from >= hi || a[from] != insert[0]) return;
      insert = insert.slice(1) + a[from];
    }
  }
  while (from > lo && a[from - 1] == a[to - 1]) {
    from--;
    to--;
  }
  for (; ; from++, to++) {
    yield { from, to, insert: "" };
    if (to >= hi || a[from] != a[to]) return;
  }
}

/**
 * A change that puts in or takes out a block and also changes the tag beside it, as two changes: the block, as whole
 * elements between tags, and the rest. Words put in at the end of a paragraph with a paragraph after it read, to the
 * diff, as one text in the first (" more</p>\n<p>New"), and a block before a block that gets an attribute as one text
 * in that block's open tag (' id="a">…</section>\n<section class="b"'): merged with a deletion of that neighbour, a
 * tag was left open.
 *
 * The text before the change is the same in both texts. So the first tag in the change that closes an element from
 * before it is the same tag in both: the end of the block before. On the side with the block, what is after that tag
 * is the block, and what is before it the rest. The second such tag is the end of the block around that one, and so
 * on. Likewise from the end, for the tags that nothing in the change closes: the start of the block after.
 *
 * The other side is read past the change's ends for its tag, but no further than the change is long: the diff may
 * have kept the block's last words for the neighbour's ("done." of "<li>Admin: done.</li>", when that became
 * "in review." and "<li>Bridge: done.</li>" came after it), and those words are then taken out and put in again. A
 * paragraph cut in two has long text after the cut, and stays the small change that it is.
 */
function split(a: string, h: Hunk, lo: number, hi: number): Hunk[] | null {
  const was = a.slice(h.from, h.to);
  if (!BRACKET.test(h.insert + was)) return null;
  let best: Hunk[] | null = null;
  /** The two parts, if the block's is whole elements, at one of its places, and the rest cuts no tag. */
  const take = (rest: Hunk, part: Hunk, first: boolean) => {
    const r = trim(a, rest),
      p = trim(a, part);
    if (!sound(r.insert) || !sound(a.slice(r.from, r.to)) || !p.insert == (p.from == p.to)) return;
    for (const found of first ? places(a, p, lo, p.to) : places(a, p, p.from, hi)) {
      if (!elements(found.insert || a.slice(found.from, found.to))) continue;
      const all = first ? [found, ...diff(a, rest, found.to, hi)] : [...diff(a, rest, lo, found.from), found];
      if (!best || better(a, all, best)) best = all;
      return;
    }
  };
  // The block is put in, or taken out.
  for (const put of [true, false]) {
    const rawText = put ? h.insert : was,
      rawOther = put ? was : h.insert;
    // A hunk starting inside a tag can end with `<...` because `trim` matched the closing `>` at `a[h.to]`.
    if (a[h.to] == ">" && /<[^<>]*$/.test(rawText) && !rawOther.includes(">")) {
      const full = rawText + ">",
        gt = full.indexOf(">");
      if (gt >= 0 && gt < full.length - 1) {
        const restPart = { from: h.from, to: h.to, insert: put ? full.slice(0, gt) : rawOther };
        const blockPart = put
          ? { from: h.to + 1, to: h.to + 1, insert: full.slice(gt + 1) }
          : { from: h.from + gt + 1, to: h.to + 1, insert: "" };
        take(restPart, blockPart, false);
      }
    }
    const text = rawText,
      other = rawOther,
      { closes, opens } = loose(text);
    const after = a.slice(h.to, Math.min(hi, h.to + text.length)),
      before = a.slice(Math.max(lo, h.from - text.length), h.from),
      ends = loose(other + after).closes,
      starts = loose(before + other).opens;
    closes.forEach((close, k) => {
      const all = other + after,
        end = ends[k] ?? 0,
        past = Math.max(0, end - other.length);
      let n = 0;
      while (n < close && n < end && text[close - 1 - n] == all[end - 1 - n]) n++;
      const mid = h.from + (put ? end : close);
      if (put)
        take(
          { from: h.from, to: mid - n, insert: text.slice(0, close - n) },
          { from: mid, to: Math.max(mid, h.to), insert: text.slice(close) + after.slice(0, past) },
          false
        );
      else
        take({ from: h.from, to: mid - n, insert: all.slice(0, end - n) }, { from: mid, to: h.to + past, insert: other.slice(end) }, false);
    });
    opens.forEach((open, k) => {
      const all = before + other,
        start = starts.at(k - opens.length) ?? all.length,
        past = Math.max(0, before.length - start);
      let n = 0;
      while (open + n < text.length && start + n < all.length && text[open + n] == all[start + n]) n++;
      const mid = h.from + (put ? start - before.length : open);
      if (put)
        take(
          { from: mid + n, to: h.to, insert: text.slice(open + n) },
          { from: Math.min(mid, h.from), to: mid, insert: before.slice(start) + text.slice(0, open) },
          true
        );
      else
        take(
          { from: mid + n, to: h.to, insert: all.slice(start + n) },
          { from: h.from - past, to: mid, insert: other.slice(0, Math.max(0, start - before.length)) },
          true
        );
    });
  }
  return best;
}

/**
 * The word diff can align a hunk loosely ("Where th" -> "Wher" rather than
 * deleting "the"). Trim what both sides share. A pure insertion or deletion
 * then slides along repeated characters to where it meets word boundaries,
 * if it can, and otherwise stays exactly as small as it is (adding an "s"
 * marks the "s"). A replacement is widened to whole words ("quick" ->
 * "quack", not "i" -> "a"). (Never moved needlessly: when this change is
 * merged with others, which characters it sits between matters.) A change
 * with a block in it is the block and the rest (`split`).
 */
function tidy(a: string, h: Hunk, lo: number, hi: number): Hunk[] {
  let { from, to, insert } = trim(a, h);
  const isWord = (c: string | undefined) => c != null && WORD.test(c);
  const here = { from, to, insert },
    plain = !insert != (from == to),
    text = insert || a.slice(from, to);
  /** The first of its places where the change's text is of a kind: where it is, and else from the leftmost on. */
  const place = (ok: (text: string, p: Hunk) => boolean) => {
    if (ok(text, here)) return here;
    for (const p of places(a, here, lo, hi)) if (ok(p.insert || a.slice(p.from, p.to), p)) return p;
  };
  // A block first, whole. (A text has a bracket at each of its places, or at none.)
  const block = plain && text.includes("<") && place(elements);
  if (block) return [block];
  const parts = split(a, here, lo, hi);
  if (parts) return parts;
  if (plain) {
    const clean = (s: string, p: Hunk) => !(isWord(a[p.from - 1]) && isWord(s[0])) && !(isWord(s[s.length - 1]) && isWord(a[p.to]));
    // (Where it can, a text put in stands apart, with a space or a tag on each side that has text: " sat." after
    // "waits.", not ". sat" before its ".", which a change at that "." elsewhere would then cut.)
    const solid = (c: string | undefined) => c != null && /[^\s<>]/.test(c);
    const apart = (s: string, p: Hunk) => !(solid(a[p.from - 1]) && solid(s[0])) && !(solid(s[s.length - 1]) && solid(a[p.to]));
    return [(/[<⟦([{]/.test(text) && place(whole)) || place(apart) || place(clean) || here];
  }
  // Widen to word boundaries. Outside the hunk a and b agree, so the characters
  // taken in are the same on both sides.
  while (from > lo && isWord(a[from - 1]) && (isWord(from < to ? a[from] : undefined) || isWord(insert[0]))) {
    from--;
    insert = a[from] + insert;
  }
  while (to < hi && isWord(a[to]) && (isWord(from < to ? a[to - 1] : undefined) || isWord(insert[insert.length - 1]))) {
    insert += a[to];
    to++;
  }
  return [{ from, to, insert }];
}
