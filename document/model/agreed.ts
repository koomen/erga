// The text that two texts both come from, where a base is behind both (merge.ts, rebaseOnce): a vote of units.

import { bare, diffLists, unitsOf } from "../../shared/diff.ts";

const WORD = /[\p{L}\p{N}_]/u;
const STRUCT = /(?:<[^<>]*>|\n)(?:[^\S\n]*(?:<[^<>]*>|\n))*[^\S\n]*/g;
/** Whether a unit is of tags and line ends. */
const struct = (key: string) => /[<\n]/.test(key);

/** A text in units: its words and other characters (unitsOf), and each run of tags and line ends as one. */
function pieces(text: string): string[] {
  const out: string[] = [];
  let at = 0;
  for (const m of text.matchAll(STRUCT)) {
    out.push(...unitsOf(text.slice(at, m.index)), m[0]);
    at = m.index + m[0].length;
  }
  return [...out, ...unitsOf(text.slice(at))];
}

/** Whether two words are one: the same, or one with a stretch of letters more after its first letter (typed on). */
function same(x: string, y: string): boolean {
  const [long, short] = x.length < y.length ? [y, x] : [x, y];
  return struct(long)
    ? x == y
    : Array.from(short, (_, s) => s + 1).some((s) => long.startsWith(short.slice(0, s)) && long.endsWith(short.slice(s)));
}

/** For each unit of `now`, the unit of `was` that it is, or -1: the units that are the same first, then those typed on. */
function unitsFrom(was: string[], now: string[], ok = (_x: number, _y: number) => true): number[] {
  const from: number[] = Array(now.length).fill(-1);
  let i = 0,
    j = 0;
  const parts = diffLists(was, now)!;
  parts.forEach((part, n) => {
    const next = parts[n + 1];
    if (part.removed) {
      // A word typed on is the nearest of the words taken out there: the longest.
      let lo = 0;
      for (const [k, y] of (next?.added ? next.value : []).entries()) {
        let best = -1;
        part.value.forEach((x, m) => {
          if (
            m >= lo &&
            same(x, y) &&
            ok(i + m, j + k) &&
            (best < 0 || Math.min(x.length, y.length) > Math.min(part.value[best].length, y.length))
          )
            best = m;
        });
        if (best < 0) continue;
        from[j + k] = i + best;
        lo = best + 1;
      }
      i += part.value.length;
    } else if (part.added) j += part.value.length;
    else for (const _ of part.value) from[j++] = i++;
  });
  return from;
}

/**
 * The text that `current` and `incoming` both come from, advanced from `base`. A unit that both texts have is in it one
 * time, in the form that both have (typed on, "twi" for "twice", the shorter); a unit of the base that one text alone
 * has is in it (the other took it out); the rest is not. Where each has a word of its own directly beside a word that
 * both put in, the two texts are two people's: the words that both put in between two units that both kept are not in
 * it, and all of both stays.
 */
export function vote(base: string, current: string, incoming: string): string | undefined {
  const [b, c, a] = [base, current, incoming].map(pieces);
  const [kb, kc, ka] = [b, c, a].map((units) => units.map(bare));
  // (A word of the base in a text is that word, or it typed on: not one with letters taken out.)
  const on = (was: string[], now: string[]) => (x: number, y: number) => now[y].length >= was[x].length;
  const [fromC, fromA] = [unitsFrom(kb, kc, on(kb, kc)), unitsFrom(kb, ka, on(kb, ka))];
  // (A word of the one is not the other's typed on where the two are two words of the base.)
  const pair = unitsFrom(kc, ka, (ci, ai) => fromC[ci] < 0 || fromA[ai] < 0 || fromC[ci] == fromA[ai]);
  /** For a unit of current that incoming has too, where. */
  const paired = new Map(pair.map((ci, ai) => [ci, ai] as const).filter(([ci]) => ci >= 0));
  // (Where current has no word of the base, nor of incoming, it may have moved them all to another place: no vote.)
  const word = (ci: number) => WORD.test(kc[ci]);
  if (!fromC.some((m, ci) => m >= 0 && word(ci)) && ![...paired.keys()].some(word)) return undefined;
  /** Whether a unit is a text's own: a word put in that the other text has not. */
  const ownC = (n: number) => !paired.has(n) && fromC[n] < 0 && WORD.test(kc[n]);
  const ownA = (n: number) => pair[n] < 0 && fromA[n] < 0 && WORD.test(ka[n]);
  /** The units of the agreed text: where each is in the base, in current and in incoming (-1: not there). */
  const units: number[][] = [];
  let place: number[][] = [];
  const close = () => {
    const both = place.filter(([m, ci, ai]) => m < 0 && ci >= 0 && ai >= 0);
    const keep = !both.some(([, ci, ai]) => (ownC(ci - 1) && ownA(ai - 1)) || (ownC(ci + 1) && ownA(ai + 1)));
    const done = new Set<number>();
    // (The units of the base that one text alone has, in the base's order.)
    const alone = place.filter(([m, ci, ai]) => m >= 0 && (ci < 0 || ai < 0));
    const sorted = [...alone].sort((x, y) => x[0] - y[0]);
    for (const unit of place.map((unit) => sorted[alone.indexOf(unit)] ?? unit)) {
      const [m, ci, ai] = unit;
      if (ci >= 0 && ai >= 0 ? m >= 0 || keep : m >= 0 && !done.has(m)) units.push(unit);
      done.add(m);
    }
    place = [];
  };
  for (let ci = 0, ai = 0; ci < c.length || ai < a.length; ) {
    if (ci < c.length && paired.get(ci) == ai) {
      place.push([fromC[ci] >= 0 ? fromC[ci] : fromA[ai], ci, ai]);
      ci++;
      ai++;
    } else if (ci < c.length && !paired.has(ci)) place.push([fromC[ci], ci++, -1]);
    else place.push([fromA[ai], -1, ai++]);
  }
  close();
  const [texts, keys] = [
    [b, c, a],
    [kb, kc, ka],
  ];
  let agreed = "";
  for (const unit of units) {
    const [m, ci, ai] = unit;
    const [x, y] = [kc[ci], ka[ai]];
    // A unit in its form that both have: the one of both, or the base's where one typed on it, or the shorter.
    const own = ci < 0 || ai < 0 ? 0 : x == y ? 1 : m >= 0 && (kb[m] == x || kb[m] == y) ? 0 : x.length <= y.length ? 1 : 2;
    const key = keys[own][unit[own]];
    agreed += (WORD.test(agreed.slice(-1)) && WORD.test(key[0]) ? " " : "") + key + texts[own][unit[own]].slice(key.length);
  }
  return agreed;
}
