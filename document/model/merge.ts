// Merges an edit that comes in whole (a file from disk, an agent's write, a push, a page that comes back) with the
// edits made since the text it was made from: its changes (changes.ts), rebased over theirs.

import { ChangeSet, MapMode, Text } from "@codemirror/state";
import { vote } from "./agreed.ts";
import { changesBetween, type Hunk, sound } from "./changes.ts";
import { enclosingTagTouched, innermost, looseTags } from "./tags.ts";
import { apart, keepsWords, movedApart, stale, tagsOf, WORD } from "./words.ts";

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

/** The log's line for a merge that left out some of the changes to `path`. */
export const partialMerge = (path: string, dropped: readonly { line: number; tag?: string }[]) =>
  `partial merge on ${path}: ${dropped.length} change(s) not applied (${dropped.map((d) => `line ${d.line}${d.tag ? ` ${d.tag}` : ""}`).join(", ")})`;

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

/** The end of an element and the start of the next, with space between at most: what a join of the two takes out. */
const JOIN = /^<\/[^<>]*>\s*<[a-z][^<>]*>$/i;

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
  // (A join of two elements is no change of the tags around their change: the element around it is whole still,
  // with the first one's start and the second one's end. Read as a break, their cut stayed as the word diff has it,
  // a whole block put in at the place that the join took out, and went in the joined paragraph: merge.test.ts.)
  const touching = wordRanges.filter(([f, t]) => !JOIN.test(base.slice(f, t)));
  /**
   * Whether `ours` breaks an unsound change of theirs at from..to, as a paragraph cut in two with "</p>\n<p>": it
   * overlaps it, or touches the tags of the element around it, which the change needs whole.
   */
  const breaks = (from: number, to: number) =>
    ourRanges.some(([cf, ct]) => (from < to ? cf < to && ct > from : cf < from && from < ct)) ||
    enclosingTagTouched(base, tags, from, to, touching);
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
  // (And no more blocks in a paragraph, where the caller tells its person what stayed out: not told, a change left out
  // for it would take typed words with it, and a block in a paragraph is the smaller harm.)
  const loose = (text: string) => looseTags(text, told);
  const bound = loose(current) + Math.max(0, loose(incoming) - loose(base)),
    mine = Text.of(current.split("\n"));
  const keeps = told ? keepsWords(base, current, incoming, theirs) : () => true;
  const fine = (m: { changes: ChangeSet }) => {
    const text = m.changes.apply(mine).toString();
    return loose(text) <= bound && keeps(text);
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
