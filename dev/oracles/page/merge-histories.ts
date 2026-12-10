// A maker of merge histories with paragraphs joined and cut (document/model/merge.ts: rebaseOnce as a page that comes
// back, rebaseWithDrops with withShared as an agent's write, rebaseWithDrops alone as a file that arrives whole), and a
// count of what a merged page has wrong. A history is a page of lines of words; edits that both sides have and the base
// has not (`shared`); the room's edits since (`room`, the merge's `current`) and the returning side's (`back`, the
// merge's `incoming`). An edit puts a word in, takes one out, puts one for another, types letters at a word's end, puts a
// line in, takes one out, cuts a line in two, or joins it to the next. Every word that an edit puts in is new and its
// own ("R0", "B1", "S0"), so what the merged page must hold is counted by words, whatever their order:
//
//   lost      a word that a side typed is not there
//   twice     a word that a side typed, or a word of the page before, is there two times
//   back      a word that a side took out is there again
//   gone      a word that neither side took out is not there
//   stranger  a word that neither side's text has (two words made one, a word cut)
//   tags      the page is no longer lines of <p>…</p>
//   threw     the merge threw
//
// Letters that a side types at a word's end are counted by themselves (the word stays the page's).
//
// The law with its cases is ./merge-histories-law.ts. Run by hand, to count random histories and to compare two trees:
//   bun dev/oracles/page/merge-histories.ts [histories] [seed]
//   MERGE=<path to another tree's merge.ts>: that merge in this tree's place; OTHER=<path>: that merge beside this one,
//   with what it has wrong where this one has nothing wrong ("worse"), and the reverse ("better").

import { Text } from "@codemirror/state";

export type Merge = typeof import("../../../document/model/merge.ts");
const load = (path: string): Promise<Merge> => import(path);
/** This tree's merge (or MERGE=<path to another tree's merge.ts> in its place), and another tree's beside it (OTHER=<path>). */
export const MAIN = await load(process.env.MERGE ?? "../../../document/model/merge.ts");
export const OTHER = process.env.OTHER ? await load(process.env.OTHER) : null;

export type Tok = { id: number; w: string };
/** What a side typed: a word of its own, or letters at the end of a word that was there (the word keeps its id). */
export type Typed = { id: number; text: string; letters: boolean };
export type Page = Tok[][];
export type Op =
  | { t: "add"; line: number; at: number }
  | { t: "drop"; line: number; at: number }
  | { t: "change"; line: number; at: number }
  | { t: "letters"; line: number; at: number }
  | { t: "line"; line: number; words: number }
  | { t: "unline"; line: number }
  | { t: "split"; line: number; at: number }
  | { t: "join"; line: number };
export type History = { lines: number[]; pool: "apart" | "alike" | "same"; shared: Op[]; room: Op[]; back: Op[] };

const APART =
  "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(
    " "
  );
// Words that start or end alike, which a diff may cut inside; and a page of few words, each many times.
const ALIKE = "the then there these this that than thin tin ten tens tent tend end ends send sent set sets nets".split(" ");
const SAME = "a b a b c a".split(" ");

export const render = (p: Page) => p.map((l) => `<p>${l.map((t) => t.w).join(" ")}</p>\n`).join("");
const copy = (p: Page): Page => p.map((l) => l.map((t) => ({ ...t })));

/** The page before: its words from the history's pool, each with its own id. */
export function start(h: History): Page {
  const pool = h.pool == "apart" ? APART : h.pool == "alike" ? ALIKE : SAME;
  let n = 0;
  return h.lines.map((len) => Array.from({ length: len }, () => ({ id: n, w: pool[n++ % pool.length]! })));
}

/** A side's edits on a page: the page after, the ids it took out, and the words it typed. `who`: "S", "R" or "B". */
export function edit(page: Page, ops: Op[], who: string, ids: { next: number }) {
  const p = copy(page);
  const out = new Set<number>(),
    typed: Typed[] = [];
  const fresh = (i: number, w = `${who}${i}`) => {
    const t = { id: ids.next++, w };
    typed.push({ id: t.id, text: w, letters: false });
    return t;
  };
  ops.forEach((op, i) => {
    if (!p.length) return;
    const li = op.line % p.length,
      l = p[li]!;
    if (op.t == "add") l.splice(op.at % (l.length + 1), 0, fresh(i));
    else if (op.t == "drop") {
      if (l.length > 1) out.add(l.splice(op.at % l.length, 1)[0]!.id);
    } else if (op.t == "change") out.add(l.splice(op.at % l.length, 1, fresh(i))[0]!.id);
    else if (op.t == "letters") {
      // Letters typed at a word's end: the word stays, longer.
      const was = l[op.at % l.length]!;
      const text = `${who.toLowerCase()}${i}`;
      was.w += text;
      typed.push({ id: was.id, text, letters: true });
    } else if (op.t == "line")
      p.splice(
        li,
        0,
        Array.from({ length: 1 + (op.words % 3) }, (_, k) => fresh(i, `${who}${i}${"xyz"[k]}`))
      );
    else if (op.t == "unline") {
      if (p.length > 1) for (const t of p.splice(li, 1)[0]!) out.add(t.id);
    } else if (op.t == "split") {
      if (l.length > 1) {
        const at = 1 + (op.at % (l.length - 1));
        p.splice(li, 1, l.slice(0, at), l.slice(at));
      }
    } else if (op.t == "join") {
      if (li + 1 < p.length) p.splice(li, 2, [...l, ...p[li + 1]!]);
    }
  });
  // (A word typed and taken out again by the same side was never there.)
  const there = new Set(p.flat().map((t) => t.id));
  return { page: p, out, typed: typed.filter((t) => there.has(t.id)) };
}

export function texts(h: History) {
  const ids = { next: 10_000 };
  const before = start(h);
  const shared = edit(before, h.shared, "S", ids);
  const room = edit(shared.page, h.room, "R", ids);
  const back = edit(shared.page, h.back, "B", ids);
  return { before, shared, room, back, base: render(before), current: render(room.page), incoming: render(back.page) };
}

const WORDS = /[\p{L}\p{N}_]+/gu;
const wordsOf = (text: string) => [...text.replace(/<\/?p>/g, " ").matchAll(WORDS)].map((m) => m[0]);
const applied = (current: string, changes: { apply: (doc: Text) => Text }) => changes.apply(Text.of(current.split("\n"))).toString();

export const paths = (merge: Merge) => ({
  /** A page that comes back (page-runtime/room/collab.ts, adopt; bridge/core/yjs-sync.ts, reAdoptEpoch). */
  once: (b: string, c: string, i: string) => applied(c, merge.rebaseOnce(b, c, i)),
  /** An agent's write and the bridge's merge (document/room/workspace.ts; yjs-sync.ts). */
  write: (b: string, c: string, i: string) => applied(c, merge.rebaseWithDrops(merge.withShared(b, c, i), c, i).changes),
  /** A file that arrives whole in the room (document/room/room.ts). */
  whole: (b: string, c: string, i: string) => applied(c, merge.rebaseWithDrops(b, c, i).changes),
});
export type Path = keyof ReturnType<typeof paths>;
export const PATHS = ["once", "write", "whole"] as const;

export type Wrong = { kind: "lost" | "twice" | "back" | "gone" | "stranger" | "tags" | "threw"; side: string; word: string };

/**
 * What a merged page has wrong, by the history's own count of words. Only what the three texts say with no doubt:
 * a typed word is its own; a word of the page before is counted where the page's words are each their own (not the
 * pool "same"); an edit that both have, which one of them changed again, is not counted (by the texts it is two
 * edits at one place).
 */
export function wrongs(h: History, path: Path, merge: Merge = MAIN): { merged: string; wrong: Wrong[] } {
  const t = texts(h);
  const wrong: Wrong[] = [];
  let text: string;
  try {
    text = paths(merge)[path](t.base, t.current, t.incoming);
  } catch (e) {
    return { merged: String(e), wrong: [{ kind: "threw", side: "", word: String((e as Error).message).slice(0, 60) }] };
  }
  // Letters typed at a word's end are counted by themselves, wherever they stand, and the word without them
  // ("cat" made "cats" and made "dog" is "dogs": page.merge-seams).
  const all = [t.shared, t.room, t.back].flatMap((e) => e.typed);
  const letters = all.filter((x) => x.letters).map((x) => x.text);
  const lettered = new Set(all.filter((x) => x.letters).map((x) => x.id));
  const bare = (text: string) =>
    wordsOf(text).flatMap((w) => letters.reduce((parts, l) => parts.flatMap((x) => x.split(l)), [w]).filter(Boolean));
  const have = new Map<string, number>();
  for (const w of bare(text)) have.set(w, (have.get(w) ?? 0) + 1);
  const n = (w: string) => have.get(w) ?? 0;
  const times = (part: string) => text.split(part).length - 1;
  // Each word that a side typed: there one time. Letters typed at a word's end: there one time.
  for (const [side, e] of [
    ["room", t.room],
    ["back", t.back],
    ["shared", t.shared],
  ] as const)
    for (const x of e.typed) {
      if (side == "shared" && (t.room.out.has(x.id) || t.back.out.has(x.id))) continue;
      const k = x.letters ? times(x.text) : n(x.text);
      if (k != 1) wrong.push({ kind: k ? "twice" : "lost", side, word: x.text });
    }
  if (h.pool != "same") {
    // The words of the page before: one time where neither side took the word out, else not there. (A word that one
    // took out and the other typed letters at: not counted.)
    const after = new Set(t.shared.page.flat().map((tok) => tok.id));
    for (const tok of t.before.flat()) {
      const by = !after.has(tok.id) ? "shared" : t.back.out.has(tok.id) ? "back" : t.room.out.has(tok.id) ? "room" : "";
      if (by && lettered.has(tok.id)) continue;
      const k = n(tok.w);
      if (by ? k > 0 : k > 1) wrong.push({ kind: by ? "back" : "twice", side: by || "page", word: tok.w });
      else if (!by && k < 1) wrong.push({ kind: "gone", side: "page", word: tok.w });
    }
  }
  // (An agent's write and a file that arrives say which of the incoming changes they left out: that is no silent loss.)
  if (
    path != "once" &&
    merge.rebaseWithDrops(path == "write" ? merge.withShared(t.base, t.current, t.incoming) : t.base, t.current, t.incoming).dropped.length
  )
    for (let i = wrong.length - 1; i >= 0; i--)
      if (wrong[i]!.side == "back" && (wrong[i]!.kind == "lost" || wrong[i]!.kind == "back")) wrong.splice(i, 1);
  const known = new Set([...bare(t.current), ...bare(t.incoming)]);
  for (const w of have.keys()) if (!known.has(w)) wrong.push({ kind: "stranger", side: "", word: w });
  if (!/^(<p>[^<>]*<\/p>\n)*$/.test(text)) wrong.push({ kind: "tags", side: "", word: "" });
  return { merged: text, wrong };
}

// ---------------------------------------------------------------- random histories

/** A small seeded generator (mulberry32). */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS = ["add", "add", "drop", "change", "change", "letters", "line", "unline", "split", "join"] as const;
export function random(r: () => number, structure = true): History {
  const int = (n: number) => Math.floor(r() * n);
  const op = (): Op => {
    const t = KINDS[int(structure ? KINDS.length : 6)]!;
    return { t, line: int(5), at: int(6), words: int(3) } as Op;
  };
  const ops = (lo: number, hi: number) => Array.from({ length: lo + int(hi - lo + 1) }, op);
  return {
    lines: Array.from({ length: 1 + int(4) }, () => 1 + int(5)),
    pool: (["apart", "apart", "alike", "same"] as const)[int(4)]!,
    shared: r() < 0.5 ? [] : ops(1, 2),
    room: ops(1, 3),
    back: ops(1, 3),
  };
}

/** The history with edits, lines and words taken away, while `still` holds. */
export function smaller(h: History, still: (x: History) => boolean): History {
  let best = h;
  for (let again = true; again; ) {
    again = false;
    for (const key of ["shared", "room", "back"] as const)
      for (let i = 0; i < best[key].length; i++) {
        const x = { ...best, [key]: best[key].filter((_, k) => k != i) };
        if (still(x)) {
          best = x;
          again = true;
          i--;
        }
      }
    // A line less, then a word less in a line: each only makes the page smaller.
    for (const less of [
      (l: number[], i: number) => l.filter((_, k) => k != i),
      (l: number[], i: number) => l.map((n, k) => (k == i ? n - 1 : n)),
    ])
      for (let i = 0; i < best.lines.length; i++) {
        const lines = less(best.lines, i);
        if (!lines.length || lines.some((n) => n < 1)) continue;
        const x = { ...best, lines };
        if (still(x)) {
          best = x;
          again = true;
          i--;
        }
      }
  }
  return best;
}

if (import.meta.main) {
  const runs = Number(process.argv[2] ?? 20_000),
    seed = Number(process.argv[3] ?? 1);
  const r = rng(seed);
  // What this tree's merge has wrong; and, with OTHER, what the other tree's has wrong where this one has nothing wrong
  // ("worse"), and the reverse ("better").
  const count: Record<string, number> = {};
  const first: Record<string, { h: History; still: (x: History) => boolean; path: Path }> = {};
  const has = (x: History, path: Path, m: Merge, kind: string, side: string) =>
    wrongs(x, path, m).wrong.some((w) => w.kind == kind && w.side == side);
  const note = (key: string, h: History, path: Path, still: (x: History) => boolean) => {
    count[key] = (count[key] ?? 0) + 1;
    first[key] ??= { h, path, still };
  };
  for (let i = 0; i < runs; i++) {
    const h = random(r, i % 2 == 0);
    for (const path of PATHS) {
      // (A file that arrives whole has no edit that the base has not.)
      if (path == "whole" && h.shared.length) continue;
      const main = wrongs(h, path).wrong;
      const pool = h.pool == "same" ? "same" : "own";
      for (const w of main) note(`main ${path} ${w.kind} ${w.side || "-"} ${pool}`, h, path, (x) => has(x, path, MAIN, w.kind, w.side));
      if (!OTHER) continue;
      const other = wrongs(h, path, OTHER).wrong;
      for (const w of other) {
        note(`other ${path} ${w.kind} ${w.side || "-"} ${pool}`, h, path, (x) => has(x, path, OTHER!, w.kind, w.side));
        if (!main.length)
          note(
            `worse ${path} ${w.kind} ${w.side || "-"} ${pool}`,
            h,
            path,
            (x) => has(x, path, OTHER!, w.kind, w.side) && !wrongs(x, path).wrong.length
          );
      }
      if (!other.length)
        for (const w of main)
          note(
            `better ${path} ${w.kind} ${w.side || "-"} ${pool}`,
            h,
            path,
            (x) => has(x, path, MAIN, w.kind, w.side) && !wrongs(x, path, OTHER!).wrong.length
          );
    }
  }
  const out: unknown[] = [];
  for (const [key, { h, path, still }] of Object.entries(first)) {
    const s = smaller(h, still);
    const t = texts(s);
    out.push({
      key,
      n: count[key],
      history: s,
      base: t.base,
      current: t.current,
      incoming: t.incoming,
      main: wrongs(s, path),
      ...(OTHER ? { other: wrongs(s, path, OTHER) } : {}),
    });
  }
  console.log(JSON.stringify({ runs, seed, count, examples: out }, null, 1));
}
