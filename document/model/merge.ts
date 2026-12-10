// Turns an edit made on disk into CodeMirror changes, so it can be applied
// to the open document as a small edit rather than a wholesale replacement
// (the page patches only the units it touches, the caret stays put, and undo
// works), and merged with edits the editor hasn't saved yet.

import { ChangeSet, Text } from "@codemirror/state";
import { bare, diffLists, diffWords, unitsOf } from "../../shared/diff.ts";

/** The changes that turn `a` into `b`, line by line and then word by word (`byLine` false: word by word only). */
export function changesBetween(a: string, b: string, byLine = true): ChangeSet {
  return ChangeSet.of(diff(a, { from: 0, to: a.length, insert: b }, 0, a.length, byLine), a.length);
}

/** A stretch of a text, and the text that takes its place. */
type Hunk = { from: number; to: number; insert: string };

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
  const parts = from < to && insert ? diffWords(a.slice(start, end), a.slice(start, from) + insert + a.slice(to, end), 2000) : undefined;
  // Gather the parts into hunks (a stretch of a replaced by a stretch of b).
  const hunks: Hunk[] = [];
  if (!parts) {
    hunks.push({ from, to, insert });
  } else {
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
  }
  joinHunks(a, hunks);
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
  const words = (s: string) => {
    const m = new Map<string, number>();
    for (const [w] of s.replace(/<[^<>]*>/g, " ").matchAll(/[\p{L}\p{N}_]+/gu)) m.set(w, (m.get(w) ?? 0) + 1);
    return m;
  };
  const [ws, ns] = [was.map(words), now.map(words)];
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
 * hunks next to each other that are together one plain insertion or deletion become that one (in place).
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
    if (start + end < max) {
      i++;
      continue;
    }
    const one = { from: h.from + start, to: n.to - end, insert: now.slice(start, now.length - end) };
    if (one.from == one.to && !one.insert) hunks.splice(i, 2);
    else hunks.splice(i, 2, one);
    if (i > 0) i--;
  }
}

const WORD = /[\p{L}\p{N}_]/u;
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
const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/i;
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
const sound = (s: string) => !BRACKET.test(s) || elements(s);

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
    return [(/[<⟦([{]/.test(text) && place(whole)) || place(clean) || here];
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

/**
 * The changes that bring `current` up to date with `incoming`, where both
 * started from `base` (the last text the editor and the disk agreed on).
 * The editor's unsaved edits are kept; the incoming edit is mapped over them.
 * Conflicting edits inside an HTML tag (or inside a tag `current` deleted) keep
 * `current`'s intact tag so merging never leaves broken tag syntax.
 */
/** Whether any range in `ourRanges` overlaps an open or close tag enclosing `[from, to]` in `base`. */
function enclosingTagTouched(
  base: string,
  tags: readonly { from: number; to: number }[],
  from: number,
  to: number,
  ourRanges: readonly [number, number][]
): boolean {
  const stack: { from: number; to: number; name: string; inner?: boolean }[] = [];
  const enclosing: { from: number; to: number }[] = [];
  for (const t of tags) {
    const raw = base.slice(t.from, t.to);
    const m = /^<(\/?)([a-z][^\s/>]*)/i.exec(raw);
    if (!m) continue;
    const close = !!m[1],
      name = m[2].toLowerCase();
    if (VOID.test(name) || raw.endsWith("/>")) continue;
    if (t.to <= from) {
      if (!close) stack.push({ ...t, name });
      else if (stack.length && stack[stack.length - 1].name == name) stack.pop();
    } else if (t.from >= to) {
      if (!close) stack.push({ ...t, name, inner: true });
      else if (stack.length && stack[stack.length - 1].name == name) {
        const open = stack.pop()!;
        if (!open.inner) enclosing.push(open, t);
      }
    }
  }
  for (const open of stack) if (!open.inner) enclosing.push(open);
  return enclosing.some((t) => ourRanges.some(([cf, ct]) => cf < t.to && ct > t.from));
}

/** A change from `incoming` that `rebase` did not apply so concurrent edits never break HTML tags. */
export interface DroppedChange {
  /** Character range in `incoming` that was not applied. */
  from: number;
  to: number;
  /** 1-based line number in `incoming` where `from` lies. */
  line: number;
  /** The HTML tag in `base` that conflicted, when the change lay inside a tag (clipped if long). */
  tag?: string;
}

/** 1-based line number of character offset `pos` in `text`. */
function lineAt(text: string, pos: number): number {
  let line = 1;
  for (let i = 0; i < pos && i < text.length; i++) if (text.charCodeAt(i) == 10) line++;
  return line;
}

/** One plain sentence naming the file, line and tag that were not applied so a writer/agent can read again and retry. */
export function describeUnapplied(items: readonly { path: string; line: number; tag?: string }[]): string {
  const parts = items.slice(0, 5).map((u) => `${u.path} line ${u.line}${u.tag ? ` (${u.tag})` : ""}`);
  const more = items.length > 5 ? ` and ${items.length - 5} more` : "";
  const paths = [...new Set(items.map((u) => u.path))];
  const again = paths.length == 1 ? `read ${paths[0]} again and retry` : "read the affected files again and retry";
  return `Part of your change to ${parts.join(", ")}${more} was not applied because the room changed the same HTML tag concurrently; ${again}.`;
}

export function rebaseWithDrops(base: string, current: string, incoming: string): { changes: ChangeSet; dropped: DroppedChange[] } {
  if (current == base) return { changes: changesBetween(base, incoming), dropped: [] };
  // Both sides word by word, so that they part the text alike: a paragraph that both took out is one removal.
  const theirs = changesBetween(base, incoming, false);
  const ours = changesBetween(base, current, false);
  const tags: { from: number; to: number }[] = [];
  for (const m of base.matchAll(/<\/?[a-z][^<>]*>/gi)) tags.push({ from: m.index, to: m.index + m[0].length });
  if (!tags.length) return { changes: apart(current, incoming, theirs, ours), dropped: [] };
  const ourRanges: [number, number][] = [];
  ours.iterChangedRanges((from, to) => ourRanges.push([from, to]));
  const kept: Hunk[] = [];
  const dropped: DroppedChange[] = [];
  theirs.iterChanges((from, to, fromB, toB, text) => {
    const insert = text.toString();
    const tag = tags.find((t) => from > t.from && to < t.to);
    if (tag) {
      const broken = ourRanges.some(
        ([cf, ct]) =>
          // `ours` deleted or altered the tag's opening `<` or closing `>`.
          (cf <= tag.from && ct > tag.from) ||
          (cf < tag.to && ct >= tag.to) ||
          // `ours` overlaps this tag-internal hunk (e.g. attr edit vs attr removal).
          (from < to ? cf < to && ct > from && !(cf == ct && (cf == from || cf == to)) : cf < from && from < ct)
      );
      if (broken) {
        const raw = base.slice(tag.from, tag.to);
        dropped.push({ from: fromB, to: toB, line: lineAt(incoming, fromB), tag: raw.length > 80 ? `${raw.slice(0, 79)}…` : raw });
        return;
      }
    } else if (!sound(insert) || !sound(base.slice(from, to))) {
      // An unsound hunk (e.g. splitting a paragraph with "</p>\n<p>") relies on its enclosing element staying intact.
      const broken =
        ourRanges.some(([cf, ct]) => (from < to ? cf < to && ct > from : cf < from && from < ct)) ||
        enclosingTagTouched(base, tags, from, to, ourRanges);
      if (broken) {
        dropped.push({ from: fromB, to: toB, line: lineAt(incoming, fromB) });
        return;
      }
    }
    kept.push({ from, to, insert });
  });
  const safe = dropped.length ? ChangeSet.of(kept, base.length) : theirs;
  return { changes: apart(current, incoming, safe, ours), dropped };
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
function apart(current: string, incoming: string, theirs: ChangeSet, ours: ChangeSet): ChangeSet {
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

/**
 * `base`, with each text in it that `current` put in and `incoming` has too, in the same place: that text, or a text
 * of the writer's with it inside (a paragraph after one of the others', a word around theirs), or with the words
 * around it taken out; and without each text that both took out. A rebase from it puts that text in, or takes it
 * out, one time, not two. A writer that learned of a change by other means than a read writes it again (workspace.ts,
 * merge); so does a file made from the room's text while storage has not yet what a person typed (room.ts, push).
 */
export function withShared(base: string, current: string, incoming: string): string {
  if (current == base || incoming == base) return base;
  const theirs: { from: number; to: number; insert: string }[] = [];
  changesBetween(base, incoming, false).iterChanges((from, to, _fb, _tb, text) => theirs.push({ from, to, insert: text.toString() }));
  let out = "",
    at = 0;
  changesBetween(base, current, false).iterChanges((from, to, _fb, _tb, text) => {
    const ours = text.toString();
    if (!ours) {
      // The same text taken out by both, which a diff may name a little to one side ("NEW " or " NEW"): a rebase of the
      // two takes out a letter more. (Not a text of the writer's in its place: that is not theirs.)
      const lo = (t: { from: number }) => Math.min(from, t.from),
        hi = (t: { from: number }) => Math.max(from, t.from);
      const same = theirs.some(
        (t) => !t.insert && t.to - t.from == to - from && base.slice(lo(t), hi(t)) == base.slice(lo(t) + to - from, hi(t) + to - from)
      );
      if (same) {
        out += base.slice(at, from);
        at = to;
      }
      return;
    }
    // A text put in may be named at more than one place, each of which gives the same text (" NEW" after a word, "NEW "
    // before the next): theirs has it at any of them.
    let p = from,
      s = ours,
      has = false;
    if (from == to) while (p > 0 && base[p - 1] == s[s.length - 1]) s = base[--p] + s.slice(0, -1);
    for (let n = 0; !has && n < 256; n++) {
      const end = from == to ? p : to;
      has = theirs.some((t) => t.from <= p && t.to >= end && t.insert.includes(s));
      if (from != to || base[p] != s[0]) break;
      s = s.slice(1) + base[p++];
    }
    if (!has) return;
    out += base.slice(at, from) + ours;
    at = to;
  });
  return out + base.slice(at);
}

export function rebase(base: string, current: string, incoming: string): ChangeSet {
  return rebaseWithDrops(base, current, incoming).changes;
}

/**
 * Advances `base` on some whole lines that `current` and `incoming` changed: the base, without what both took out,
 * and with each unit put in one time that both put in (a unit: a word, a line end or another character, with the
 * spaces after it). What both did is asked place by place (a place: what stands between two units of the base that
 * both kept). There, the units that one of the two put in are among the other's, as they are or typed on ("twi" for
 * "twice"): they go in, in their shorter form, and what the other has more is its change. Where each has a word of
 * its own directly beside a word that both put in, the two texts are two people's: the base stays as it is there,
 * and all of both stays.
 */
function agreedSlice(base: string, current: string, incoming: string): string {
  const [lb, lc, la] = [base, current, incoming].map((text) => text.split(/(?<=\n)/));
  const [pb, pc, pa] = [lb, lc, la].map((lines) => lines.map((line) => line.replace("\n", "")));
  const [b, c, a] = [lb, lc, la].map((lines) => lines.flatMap((line) => unitsOf(line)));
  // A line that both texts have and the base has not is put in, whole: no line of the base that a text changed, and
  // its units are those of that line alone (the mark, for each unit of a text).
  const marks = (own: string[], plain: string[], other: string[]) =>
    own.flatMap((line, i) => unitsOf(line).map(() => (other.includes(plain[i]) && !pb.includes(plain[i]) ? END + plain[i] : "")));
  const [markC, markA] = [marks(lc, pc, pa), marks(la, pa, pc)];
  const [kb, kc, ka] = [b, c, a].map((units) => units.map(bare));
  let pos = 0;
  /** Where each unit of the base starts. */
  const starts = new Map(b.map((unit, m) => [(pos += unit.length) - unit.length, m] as const));
  /**
   * For each unit of a text, the base's unit that it is (or -1: the base has it not), by the changes that a merge
   * works with: they pair the lines and keep an element whole, where a list of words takes the tags of one line for
   * another's.
   */
  const origin = (side: string, units: string[], keys: string[], marks: string[]) => {
    const back: number[] = Array(side.length).fill(-1);
    changesBetween(base, side).iterGaps((was, now, length) => {
      for (let i = 0; i < length; i++) back[now + i] = was + i;
    });
    // Of the line ends that a kept line end may be, it is the first, so that the two texts name a line alike that
    // they put in or took out: "\nX" before a line end is "X\n" after it.
    for (let i = 0; i < side.length; i++) {
      if (side[i] != "\n") continue;
      const next = back.findIndex((m, j) => j > i && m >= 0);
      const first = base.indexOf("\n", back[i - 1] + 1);
      if (back[i] < 0 && side[next] == "\n") [back[i], back[next]] = [back[next], -1];
      else if (back[i - 1] >= 0 && first < back[i]) back[i] = first;
    }
    let at = 0;
    return units.map((unit, n) => {
      const [from, last] = [back[at], back[at + keys[n].length - 1]];
      at += unit.length;
      const m = starts.get(from) ?? -1;
      return !marks[n] && kb[m] == keys[n] && last == from + keys[n].length - 1 ? m : -1;
    });
  };
  const [fromC, fromA] = [origin(current, c, kc, markC), origin(incoming, a, ka, markA)];
  /** Where each unit of the base is in a text. */
  const [inC, inA] = [fromC, fromA].map((from) => new Map(from.map((at, n) => [at, n] as const).filter(([at]) => at >= 0)));
  /** For each unit of a text, the last unit of the base before it (or -1). */
  const [lastC, lastA] = [fromC, fromA].map((from) => {
    let last = -1;
    return from.map((at) => {
      const before = last;
      last = Math.max(last, at);
      return before;
    });
  });
  /** For each of some units in a row, whether it is a word of the text: no part of a tag. */
  const worded = (keys: string[]) => {
    let tag = false;
    return keys.map((key) => !(tag = key == "<" || (tag && key != ">")) && WORD.test(key));
  };
  /**
   * Whether one word is the other, as it is or with one stretch of letters more after its first letter ("twi" for
   * "twice", "nots" for "notes"). A unit of a marked line: as it is.
   */
  const same = (x: string, y: string) => {
    const [long, short] = x.length < y.length ? [y, x] : [x, y];
    return long.includes(END)
      ? x == y
      : Array.from(short, (_, s) => s + 1).some((s) => long.startsWith(short.slice(0, s)) && long.endsWith(short.slice(s)));
  };
  /** Before each unit of the base (and after the last), the units that both put in: where each is in the two texts. */
  const put: [number, number, number][][] = Array.from({ length: b.length + 1 }, () => []);
  /** The units of the base that both took out. */
  const out = new Set<number>();
  for (let ci = 0, ai = 0, bi = 0; ci <= c.length; ) {
    // A place: up to the next unit of the base that both have.
    let ce = ci;
    while (ce < c.length && !inA.has(fromC[ce])) ce++;
    const [ae, be] = [inA.get(fromC[ce]) ?? a.length, fromC[ce] ?? b.length];
    const mine = [...Array(ce - ci).keys()].map((n) => n + ci).filter((n) => fromC[n] < 0);
    const theirs = [...Array(ae - ai).keys()].map((n) => n + ai).filter((n) => fromA[n] < 0);
    let n = 0;
    /** What the two put in here, in runs: of one text alone, or of both (each unit: where it is in the two texts). */
    // (A unit of the other text alone: two times where it is there.)
    const runs = (diffLists(mine, theirs, { equal: (x, y) => same(kc[x] + markC[x], ka[y] + markA[y]) }) ?? []).map((p) => ({
      ...p,
      units: p.value.map((at) => [at, p.removed ? -1 : theirs[n++]]),
    }));
    // Two people's texts: each has a word of its own directly at one side of a unit that both put in (no tag, and no
    // line end: those are of two new lines too).
    const people = runs.some((run, i) => {
      if (!run.removed || !runs[i + 1]?.added) return false;
      const [hers, others, before, after] = [run.units, runs[i + 1].units, runs[i - 1]?.units.at(-1), runs[i + 2]?.units[0]];
      return (
        (before && !/[>\n]$/.test(kc[before[0]]) && hers[0][0] == before[0] + 1 && others[0][1] == before[1] + 1) ||
        (after &&
          !/^<|\n$/.test(kc[after[0]] + kc[hers.at(-1)![0]]) &&
          hers.at(-1)![0] == after[0] - 1 &&
          others.at(-1)![1] == after[1] - 1)
      );
    });
    const both = runs.flatMap((run) => (run.removed || run.added ? [] : run.units));
    if (!people) {
      // (Tags alone are no text that both put in. Each unit goes after the last unit of the base before it, in either
      // text.)
      if (worded(both.map(([at]) => kc[at])).some(Boolean))
        for (const [at, other] of both) put[Math.max(lastC[at], lastA[other]) + 1].push([-1, at, other]);
      // (A unit that one of the two has with letters more, as its own, is not out: that one typed in it.)
      const typed = (m: number) =>
        runs.some((run) => run.units.some(([at, other]) => (run.removed && same(kb[m], kc[at])) || (run.added && same(kb[m], ka[other]))));
      for (let m = bi; m < be; m++) if (!inC.has(m) && !inA.has(m) && !typed(m)) out.add(m);
    }
    [ci, ai, bi] = [ce + 1, ae + 1, be + 1];
  }
  // A line of the base with none of its words left, and no unit that both kept, is out as a whole: its tags are no
  // line of either text.
  for (let from = 0, to = 0; from < b.length; from = to) {
    to = kb.indexOf("\n", from) + 1 || b.length;
    const line = [...Array(to - from).keys()].map((n) => n + from);
    const word = worded(kb.slice(from, to));
    const words = line.filter((_, n) => word[n]);
    if (words.length && words.every((m) => out.has(m)) && !line.some((m) => inC.has(m) && inA.has(m))) for (const m of line) out.add(m);
  }
  /** The agreed units: where each is in the base and the two texts (-1: not there). */
  const units = put.flatMap((both, at) => [
    ...both,
    ...(at < b.length && !out.has(at) ? [[at, inC.get(at) ?? -1, inA.get(at) ?? -1]] : []),
  ]);
  const [texts, keys] = [
    [b, c, a],
    [kb, kc, ka],
  ];
  let agreed = "";
  units.forEach((unit, i) => {
    // The word in its shorter form, with the spaces of a text that has the next unit after it (the base before the
    // others: a change of spaces alone is the change of the one who made it), or else its own; and never two words as
    // one.
    const own = unit[0] >= 0 ? 0 : kc[unit[1]].length <= ka[unit[2]].length ? 1 : 2;
    const t = [0, 1, 2].find((t) => unit[t] >= 0 && units[i + 1]?.[t] == unit[t] + 1) ?? own;
    const word = keys[own][unit[own]];
    agreed += (WORD.test(agreed.slice(-1)) && WORD.test(word[0]) ? " " : "") + word + texts[t][unit[t]].slice(keys[t][unit[t]].length);
  });
  return agreed;
}

/**
 * `rebase` for a base that may be behind both texts: each has a change that the base has not, and a plain rebase makes
 * that change two times. A replica of a history that the room lost goes in so (page-runtime/room/collab.ts, adopt): the
 * room stored an edit, the replica's own or another's, and its history went before the replica heard so.
 *
 * Only the lines of `base` that one of the two changed can have an edit of both that `base` has not: everywhere else
 * `base` stays verbatim, so disjoint edits never corrupt unchanged blocks.
 */
export function rebaseOnce(base: string, current: string, incoming: string): ChangeSet {
  if (current == base) return changesBetween(base, incoming);
  if (incoming == base || current == incoming) return ChangeSet.empty(current.length);
  const ours = changesBetween(base, current),
    theirs = changesBetween(base, incoming);
  // (Each as whole lines: the two may name one change at two words of a line.)
  const spans: { from: number; to: number }[] = [];
  for (const changes of [ours, theirs])
    changes.iterChangedRanges((from, to) =>
      spans.push({ from: from && base.lastIndexOf("\n", from - 1) + 1, to: base.indexOf("\n", to) + 1 || base.length })
    );
  spans.sort((a, b) => a.from - b.from);
  let agreed = "",
    at = 0;
  for (let i = 0; i < spans.length; ) {
    const from = spans[i].from;
    let to = spans[i].to;
    for (i++; i < spans.length && spans[i].from <= to; i++) to = Math.max(to, spans[i].to);
    agreed +=
      base.slice(at, from) +
      agreedSlice(
        base.slice(from, to),
        current.slice(ours.mapPos(from, -1), ours.mapPos(to, 1)),
        incoming.slice(theirs.mapPos(from, -1), theirs.mapPos(to, 1))
      );
    at = to;
  }
  return rebase(agreed + base.slice(at), current, incoming);
}
