// Turns an edit made on disk into CodeMirror changes, so it can be applied
// to the open document as a small edit rather than a wholesale replacement
// (the page patches only the units it touches, the caret stays put, and undo
// works), and merged with edits the editor hasn't saved yet.

import { ChangeSet, MapMode, Text } from "@codemirror/state";
import { diffLists, diffWords } from "../../shared/diff.ts";
import { vote } from "./agreed.ts";
import { enclosingTagTouched, innermost, looseTags, VOID } from "./tags.ts";
import { apart, keepsWords, movedApart, stale, tagsOf, tally, WORD } from "./words.ts";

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

/**
 * One plain sentence naming the file, line and tag that were not applied so a writer/agent can read again and retry.
 * (A line is named one time, with the first tag named for it: a word moved is two changes on one line.)
 */
export function describeUnapplied(items: readonly { path: string; line: number; tag?: string }[]): string {
  const places = new Map<string, string | undefined>();
  for (const u of items) places.set(`${u.path} line ${u.line}`, places.get(`${u.path} line ${u.line}`) ?? u.tag);
  const parts = [...places].map(([at, tag]) => `${at}${tag ? ` (${tag})` : ""}`);
  const more = parts.length > 5 ? ` and ${parts.length - 5} more` : "";
  const paths = [...new Set(items.map((u) => u.path))];
  const again = paths.length == 1 ? `read ${paths[0]} again and retry` : "read the affected files again and retry";
  return `Part of your change to ${parts.slice(0, 5).join(", ")}${more} was not applied because the same place changed at the same time; ${again}.`;
}

/**
 * `ours` (changes of `base`) with each run of changes that only tags and spaces part made one change, cut to what it
 * changes: a word diff of two paragraphs joined ("two</p>\n<p>three" to "twothree") takes the second paragraph's
 * start with the first one's text ("\n<p>two</p>" out, "two" in further on), and a word put in after "two" by the
 * other side then lands after the paragraph before (step 67). Cut, it is "</p>\n<p>" out, and the word stays.
 */
function tight(base: string, ours: ChangeSet, theirs: ChangeSet, only = (_from: number, _to: number, _cut: Hunk) => true): ChangeSet {
  /** Where `theirs` puts tags in (a paragraph of its own), and what it takes out: a cut around the one would put it
   * inside the join, and a cut across the other would leave half a paragraph. */
  const blocks: number[] = [];
  const outs: [number, number][] = [];
  theirs.iterChanges((from, to, _fb, _tb, text) => {
    if (/[<>]/.test(text.toString())) blocks.push(from);
    outs.push([from, to]);
  });
  const groups: Hunk[][] = [];
  ours.iterChanges((from, to, _fb, _tb, text) => {
    const last = groups[groups.length - 1]?.at(-1);
    const hunk = { from, to, insert: text.toString() };
    if (
      last &&
      !base
        .slice(last.to, from)
        .replace(/<[^<>]*>/g, "")
        .trim()
    )
      groups[groups.length - 1].push(hunk);
    else groups.push([hunk]);
  });
  const hunks = groups.flatMap((group): Hunk[] => {
    const from = group[0].from,
      to = group[group.length - 1].to;
    const insert = group.map((h, i) => (i ? base.slice(group[i - 1].to, h.from) : "") + h.insert).join("");
    const was = base.slice(from, to);
    const n = Math.min(was.length, insert.length);
    let a = 0,
      z = 0;
    while (a < n && was[a] == insert[a]) a++;
    while (z < n - a && was.at(-1 - z) == insert.at(-1 - z)) z++;
    // (Only where what is left is tags and spaces, as a join: else the word diff's own changes stay. So it cuts
    // between words: a cut inside one would make a word that neither side has when the other side's change meets it.)
    const cut = { from: from + a, to: to - z, insert: insert.slice(a, insert.length - z) };
    const bare = (t: string) => !t.replace(/<[^<>]*>/g, "").trim();
    const across = (at: number) => outs.some(([f, t]) => f < at && t > at);
    const around = blocks.some((at) => at > cut.from && at < cut.to) || across(cut.from) || across(cut.to);
    return (a || z) && !around && bare(base.slice(cut.from, cut.to)) && bare(cut.insert) && only(from, to, cut) ? [cut] : group;
  });
  return ChangeSet.of(hunks, base.length);
}

/**
 * The changes that bring `current` up to date with `incoming`, where both started from `base` (the last text the
 * editor and the disk agreed on), and the changes of `incoming` that did not go in. The editor's unsaved edits are
 * kept; the incoming edit is mapped over them. Conflicting edits inside an HTML tag (or inside a tag `current`
 * deleted) keep `current`'s intact tag. Where the merged text would still have more loose tags than the two edits
 * make (tags.ts), more changes of `incoming` stay out, as few as make it fine: the two tags of a word made bold whose
 * word `current` took out, the new tag name, at both ends, of a paragraph that `current` cut in two. And a change that
 * would bring back a word that one of the two took out (words.ts, `stale`) stays out, where the caller tells its
 * person what was dropped (`told`; a line in a log tells nobody): a word that only the word diff moved, in a paragraph
 * that was cut, joined or moved. Not told, that change goes in: left out, it would take with it the words that the
 * person typed beside it, with no notice, and a word that comes back is the smaller harm.
 */
export function rebaseWithDrops(
  base: string,
  current: string,
  incoming: string,
  told = false
): { changes: ChangeSet; dropped: DroppedChange[] } {
  if (current == base) return { changes: changesBetween(base, incoming), dropped: [] };
  // Both sides word by word, so that they part the text alike: a paragraph that both took out is one removal.
  const theirWords = changesBetween(base, incoming, false);
  const tags = tagsOf(base);
  const words = changesBetween(base, current, false);
  const ours = tight(base, words, theirWords);
  const ourRanges: [number, number][] = [];
  ours.iterChangedRanges((from, to) => ourRanges.push([from, to]));
  // (Whether the other side's unsound change keeps its element whole goes by the word diff: a join cut to its tags
  // touches the tags around the next paragraph, which the join keeps.)
  const wordRanges: [number, number][] = [];
  words.iterChangedRanges((from, to) => wordRanges.push([from, to]));
  /**
   * Whether `ours` breaks an unsound change of theirs at from..to, as a paragraph cut in two with "</p>\n<p>": it
   * overlaps it, or touches the tags of the element around it, which the change needs whole.
   */
  const breaks = (from: number, to: number) =>
    ourRanges.some(([cf, ct]) => (from < to ? cf < to && ct > from : cf < from && from < ct)) ||
    enclosingTagTouched(base, tags, from, to, wordRanges);
  /** Where `ours` put words in, and whether an element that `theirs` takes out keeps its tags for them. */
  const ourWords: number[] = [];
  ours.iterChanges((from, _to, _fb, _tb, text) => void (WORD.test(text.toString()) && ourWords.push(from)));
  const els = ourWords.map((at) => innermost(base, tags, at, at));
  // (A join of theirs where `ours` put words, in it or at its end, is cut to its tags too: the words stay with their
  // block's text, in the join, and not in a block of their own or before the text of the block before. And each block
  // that they cut in two: by words, a cut before the last word takes that word out and puts it in after the block, and
  // a word of ours after the cut would stay in the first half. Not where `ours` breaks the cut, and it would stay out
  // as tags alone: there it is as the word diff has it, and goes in.)
  const theirs = tight(base, theirWords, words, (from, to, cut) =>
    cut.insert.trim() ? !breaks(cut.from, cut.to) : ourWords.some((at) => at >= from && at <= to)
  );
  /** The merge without some of their changes (`out`, by number). */
  const merge = (out: ReadonlySet<number>): { changes: ChangeSet; dropped: DroppedChange[] } => {
    if (!tags.length && !out.size) return { changes: apart(current, incoming, theirs, words), dropped: [] };
    const kept: Hunk[] = [];
    const dropped: DroppedChange[] = [];
    /** The words that `theirs` put in elements that `ours` took out whole, by element. */
    const gone = new Map<number, { el: { open: { from: number; to: number }; close: { from: number; to: number } }; words: string[] }>();
    let split = false,
      n = -1;
    theirs.iterChanges((from, to, fromB, toB, text) => {
      n++;
      const insert = text.toString();
      const tag = tags.find((t) => from > t.from && to < t.to);
      const unsound = !tag && (!sound(insert) || !sound(base.slice(from, to)));
      const drop = () => {
        const raw = tag && base.slice(tag.from, tag.to);
        dropped.push({
          from: fromB,
          to: toB,
          line: lineAt(incoming, fromB),
          ...(raw ? { tag: raw.length > 80 ? `${raw.slice(0, 79)}…` : raw } : {}),
        });
      };
      if (out.has(n)) return drop();
      // Words put in an element that `ours` took out whole: they stay, in an element of their own where it was (step 68).
      const el = !tag && WORD.test(insert) && sound(insert) ? innermost(base, tags, from, to) : null;
      if (el && ourRanges.some(([cf, ct]) => cf <= el.open.from && ct >= el.close.to)) {
        const was = gone.get(el.open.from);
        if (was) was.words.push(insert.trim());
        else gone.set(el.open.from, { el, words: [insert.trim()] });
        return;
      }
      if (tag) {
        const broken = ourRanges.some(
          ([cf, ct]) =>
            // `ours` deleted or altered the tag's opening `<` or closing `>`.
            (cf <= tag.from && ct > tag.from) ||
            (cf < tag.to && ct >= tag.to) ||
            // `ours` overlaps this tag-internal hunk (e.g. attr edit vs attr removal).
            (from < to ? cf < to && ct > from && !(cf == ct && (cf == from || cf == to)) : cf < from && from < ct)
        );
        if (broken) return drop();
      } else if (unsound) {
        // An unsound hunk (e.g. splitting a paragraph with "</p>\n<p>") relies on its enclosing element staying intact.
        if (breaks(from, to)) return drop();
      }
      // An element that `theirs` takes out whole, in which `ours` put words: its tags stay, with those words (step 68).
      let at = from;
      for (const el of els) {
        if (!el || el.open.from < at || el.close.to > to) continue;
        // (Its line break stays with it: the one before it, where `theirs` takes lines out from a line break on, so
        // that it is on a line of its own after the line before; else the one after it, or the one before it.)
        const before = base[el.open.from - 1] == "\n" && el.open.from > at,
          after = !(before && base[from] == "\n") && base[el.close.to] == "\n" && el.close.to < to,
          start = el.open.from - (!after && before ? 1 : 0),
          end = el.close.to + (after ? 1 : 0);
        kept.push({ from: at, to: start, insert: at == from ? insert : "" }, { from: el.open.to, to: el.close.from, insert: "" });
        at = end;
        split = true;
      }
      kept.push({ from: at, to, insert: at == from ? insert : "" });
    });
    if (!dropped.length && !gone.size && !split) return { changes: apart(current, incoming, theirs, ours), dropped };
    for (const { el, words } of gone.values()) {
      // Where `ours` took it out, with the line break that `ours` took with it: before it, where `ours` took lines out
      // from a line break on; else after the element's line, or before it.
      const [cf, ct] = ourRanges.find(([cf, ct]) => cf <= el.open.from && ct >= el.close.to)!;
      // (Where `ours` joined the paragraphs around it too, the words go in the join, as words of that paragraph.)
      const joined = !sound(base.slice(cf, el.open.from) + base.slice(el.close.to, ct));
      const line = joined
        ? words.join(" ")
        : base.slice(el.open.from, el.open.to) + words.join(" ") + base.slice(el.close.from, el.close.to);
      const lead = base[el.open.from - 1] == "\n" && cf < el.open.from;
      const after = !joined && !(lead && base[cf] == "\n") && base[el.close.to] == "\n" && ct > el.close.to,
        before = !joined && !after && lead;
      const at = el.close.to + (after ? 1 : 0);
      // (First of what goes in at that place: the element was before the other side's text there.)
      kept.unshift({ from: at, to: at, insert: after ? `${line}\n` : before ? `\n${line}` : line });
    }
    kept.sort((a, b) => a.from - b.from || a.to - b.to);
    // (The seams are those of the text that the kept changes make: it is not the incoming text.)
    const safe = ChangeSet.of(kept, base.length);
    return { changes: apart(current, safe.apply(Text.of(base.split("\n"))).toString(), safe, ours), dropped };
  };
  // (No more loose tags than `current` has, and those that `incoming` has more than `base`.)
  const bound = looseTags(current) + Math.max(0, looseTags(incoming) - looseTags(base)),
    mine = Text.of(current.split("\n"));
  const keeps = told ? keepsWords(base, current, incoming, theirs) : () => true;
  const fine = (m: { changes: ChangeSet }) => {
    const text = m.changes.apply(mine).toString();
    return looseTags(text) <= bound && keeps(text);
  };
  // More of their changes stay out, by number, until the text is fine: the last that has to, found by halves, then
  // the last before it. Few merges, also of a long page. (Each time round the text is fine without the first `hi`
  // and `out`: without them all, it is `current`, and there the search ends in any case.)
  let count = 0;
  theirs.iterChanges(() => void count++);
  const out: number[] = told ? stale(base, tags, theirs, ours) : [];
  for (let hi = count; ; ) {
    const merged = merge(new Set(out));
    if (fine(merged) || !hi) return merged;
    let lo = 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (fine(merge(new Set([...out, ...Array(mid).keys()])))) hi = mid;
      else lo = mid + 1;
    }
    out.push(--hi);
  }
}

/** How much a change from `a` to `b` takes out and puts in, word by word. */
function cost(a: string, b: string): number {
  let n = 0;
  changesBetween(a, b, false).iterChanges((from, to, _fb, _tb, text) => (n += to - from + text.length));
  return n;
}

/**
 * `base` with each change of `incoming`'s that `current` has whole, though a diff of the two reads it as another: a
 * line's word changed by both, beside a line that another added with the old word, reads as the added line changed
 * (workspace.write-merges). A change is there when, made, it brings `base` nearer to `current`, and the rest
 * of the way changes nothing between the tags around it.
 */
function sharedWhole(
  base: string,
  current: string,
  their: ChangeSet,
  moved: (from: number, to: number, insert: string) => boolean
): string {
  const hunks: Hunk[] = [];
  their.iterChanges((from, to, _fb, _tb, text) => hunks.push({ from, to, insert: text.toString() }));
  if (hunks.length > 16) return base;
  let b = base,
    far = cost(base, current);
  for (const h of hunks.reverse()) {
    if (moved(h.from, h.to, h.insert)) continue;
    const next = b.slice(0, h.from) + h.insert + b.slice(h.to);
    // The text between the tags around it.
    const lo = next.lastIndexOf(">", h.from - 1) + 1,
      hi = next.indexOf("<", h.from + h.insert.length);
    // (A change of words in an element whose line, as the change makes it, is not a line of current: the change may be
    // another element's, read as this one, so it is not taken as shared.)
    const line = next.slice(
        next.lastIndexOf("\n", h.from - 1) + 1,
        (next.indexOf("\n", h.from + h.insert.length) + 1 || next.length + 1) - 1
      ),
      own = /[<>]/.test(h.insert + b.slice(h.from, h.to)) || `\n${current}\n`.includes(`\n${line}\n`);
    let near = 0,
      touched = hi < 0 || !own;
    changesBetween(next, current, false).iterChanges((from, to, _fb, _tb, text) => {
      near += to - from + text.length;
      if (from <= hi && to >= lo) touched = true;
    });
    if (near >= far || touched) continue;
    b = next;
    far = near;
  }
  return b;
}

/**
 * `base`, with each text in it that `current` put in and `incoming` has too, in the same place: that text, or a text
 * of the writer's with it inside (a paragraph after one of the others', a word around theirs), or with the words
 * around it taken out; and without each text that both took out. A rebase from it puts that text in, or takes it
 * out, one time, not two. A writer that learned of a change by other means than a read writes it again (workspace.ts,
 * merge); so does a file made from the room's text while storage has not yet what a person typed (room.ts, push).
 */
export function withShared(base: string, current: string, incoming: string, told = false): string {
  if (current == base || incoming == base) return base;
  const their = changesBetween(base, incoming, false),
    our = changesBetween(base, current, false);
  // (A word that one moved and the other took out is not out by both: rebaseWithDrops reads the move, where `told`.)
  const moved = told ? movedApart(base, current, their, our) : () => false;
  const whole = sharedWhole(base, current, their, moved);
  if (whole != base) return withShared(whole, current, incoming, told);
  const theirs: { from: number; to: number; insert: string }[] = [];
  their.iterChanges((from, to, _fb, _tb, text) => theirs.push({ from, to, insert: text.toString() }));
  let out = "",
    at = 0;
  our.iterChanges((from, to, _fb, _tb, text) => {
    const ours = text.toString();
    if (!ours) {
      // The same text taken out by both, which a diff may name a little to one side ("NEW " or " NEW"): a rebase of the
      // two takes out a letter more. (Not a text of the writer's in its place: that is not theirs.)
      const lo = (t: { from: number }) => Math.min(from, t.from),
        hi = (t: { from: number }) => Math.max(from, t.from);
      const same = theirs.some(
        (t) => !t.insert && t.to - t.from == to - from && base.slice(lo(t), hi(t)) == base.slice(lo(t) + to - from, hi(t) + to - from)
      );
      if (same && !moved(from, to)) {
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
    if (!has || moved(from, to)) return;
    out += base.slice(at, from) + ours;
    at = to;
  });
  return out + base.slice(at);
}

/** The merge alone, for a caller with no way to tell its person what stayed out (rebaseOnce: a page that comes back). */
export function rebase(base: string, current: string, incoming: string): ChangeSet {
  return rebaseWithDrops(base, current, incoming).changes;
}

/** Whether `hay` still holds `needle` split around at most one stretch of extra text. */
function keptAround(hay: string, needle: string): boolean {
  if (!needle || needle.length > hay.length) return false;
  let s = 0;
  while (s < needle.length && needle[s] == hay[s]) s++;
  return hay.endsWith(needle.slice(s));
}

/**
 * Advances `base` on one overlapping cluster where both `current` and `incoming` changed it: the vote of units
 * (agreed.ts, where it gives one), where both texts have some of the cluster and the vote has no word at an end where the
 * edits' own reading (editsAgreed) has a space or a tag there (it would glue to the word beside the cluster); else that
 * reading.
 */
function agreedSlice(base: string, current: string, incoming: string): string {
  const kept = editsAgreed(base, current, incoming),
    voted = vote(base, current, incoming);
  return current.trim() && incoming.trim() && voted !== undefined && !glues(voted, kept) ? voted : kept;
}

/** Whether a text has a word at an end where `other` has a space or a tag. */
const glues = (s: string, other: string) => [0, -1].some((i) => other.at(i) && !WORD.test(other.at(i)!) && WORD.test(s.at(i) ?? ""));

/** The agreed cluster by its edits: each place where the two differ is the base's, theirs, or nothing. */
function editsAgreed(base: string, current: string, incoming: string): string {
  const back = changesBetween(current, base, false);
  /** The tags of a text that is tags and spaces alone, as a join takes out. */
  const tagsOf = (t: string) => (t.replace(/<[^<>]*>/g, "").trim() ? "" : (t.match(/<[^<>]*>/g) ?? []).join(""));
  let differ: { from: number; to: number; insert: string; both?: boolean }[] = [];
  changesBetween(current, incoming, false).iterChanges((from, to, _fb, _tb, text) => differ.push({ from, to, insert: text.toString() }));
  back.iterChanges((from, to, _fb, _tb, text) => {
    const here = differ.filter((d) => d.from <= to && d.to >= from);
    // (Tags that `current` took out here and `incoming` has still, in a text beside them, were not taken out by both:
    // a join's space, read as the space after a word that the other put in after the join, would make the join both
    // sides', and the merge would take it out of `current`.)
    const had = tagsOf(text.toString()),
      has = !!had && here.some((d) => (d.insert.match(/<[^<>]*>/g) ?? []).join("").includes(had));
    if (!has && (!here.some((d) => d.both || d.insert) || !here.some((d) => d.to > d.from))) return;
    const all = { from: Math.min(from, here[0].from), to: Math.max(to, here[here.length - 1].to), insert: "", both: true };
    differ = [...differ.filter((d) => d.to < all.from), all, ...differ.filter((d) => d.from > all.to)];
  });
  const inside = (at: number) => back.mapPos(at, 1, MapMode.TrackDel) == null;
  let agreed = "",
    at = 0;
  for (const d of differ) {
    const was = base.slice(back.mapPos(d.from, -1), back.mapPos(d.to, 1)),
      theirs = current.slice(d.from, d.to);
    const curKept = (!was || keptAround(theirs, was)) && !inside(d.from) && !inside(d.to);
    const incKept = was == d.insert || (d.from == d.to && !!was && !!d.insert && (!theirs || keptAround(d.insert, was)));
    // (What `current` has left of the base's text here is the base's, not new: `incoming` took it out, or changed it.)
    // (And tags of the base's that `current` has still, where `incoming` took them out: the same join, the other way.)
    const tags = tagsOf(was),
      still = !!tags && (theirs.match(/<[^<>]*>/g) ?? []).join("").includes(tags);
    agreed += current.slice(at, d.from) + (d.both || curKept || incKept || still ? was : keptAround(was, theirs) ? theirs : "");
    at = d.to;
  }
  return agreed + current.slice(at);
}

/**
 * `rebase` for a base that may be behind both texts: each has a change that the base has not, and a plain rebase makes
 * that change two times. A replica of a history that the room lost goes in so (page-runtime/room/collab.ts, adopt): the
 * room stored an edit, the replica's own or another's, and its history went before the replica heard so.
 *
 * Only regions of `base` touched by both `current` and `incoming` can contain a shared edit missing from `base`:
 * everywhere else `base` stays verbatim so disjoint edits never corrupt unchanged blocks.
 */
export function rebaseOnce(base: string, current: string, incoming: string): ChangeSet {
  if (current == base) return changesBetween(base, incoming);
  if (incoming == base || current == incoming) return ChangeSet.empty(current.length);
  // Which edits both made is a question of words: by lines, two paragraphs put in at one place, a word apart, would be
  // one edit (agreedSlice keeps a text that the other extends).
  const ourWords = changesBetween(base, current, false),
    theirWords = changesBetween(base, incoming, false);
  // (A block that one side cut in two, where the other put words, is cut to its tags, as in rebaseWithDrops: by words,
  // a cut before a block's last word takes that word out and puts it in after the block, and with a word of the
  // other's there the two would read as a text that both changed, and the word would be there two times. Not a cut
  // that the other made too, which has a change of the other's as its own: it stays as the other's has it.)
  const meets = (side: ChangeSet, own: ChangeSet) => {
    const mine = new Set<string>(),
      words: number[] = [],
      both: number[] = [];
    own.iterChanges((from, to, _fb, _tb, text) => void mine.add(`${from} ${to} ${text}`));
    side.iterChanges((from, to, _fb, _tb, text) => {
      if (WORD.test(text.toString())) words.push(from);
      if (mine.has(`${from} ${to} ${text}`)) both.push(from);
    });
    const has = (at: number[], from: number, to: number) => at.some((p) => p >= from && p <= to);
    return (from: number, to: number, cut: Hunk) => !!cut.insert.trim() && has(words, from, to) && !has(both, from, to);
  };
  const ours = tight(base, ourWords, theirWords, meets(theirWords, ourWords)),
    theirs = tight(base, theirWords, ourWords, meets(ourWords, theirWords));
  const spans: { from: number; to: number; side: 1 | 2 }[] = [];
  ours.iterChangedRanges((from, to) => spans.push({ from, to, side: 1 }));
  theirs.iterChangedRanges((from, to) => spans.push({ from, to, side: 2 }));
  spans.sort((a, b) => a.from - b.from || a.to - b.to);
  const both: { from: number; to: number }[] = [];
  for (let i = 0; i < spans.length; ) {
    let from = spans[i].from,
      to = spans[i].to,
      mask: number = spans[i].side;
    for (i++; i < spans.length && spans[i].from <= to; i++) {
      if (spans[i].to > to) to = spans[i].to;
      mask |= spans[i].side;
    }
    if (mask == 3) both.push({ from, to });
  }
  if (!both.length) return rebase(base, current, incoming);
  let agreed = "",
    at = 0;
  for (const { from, to } of both) {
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
