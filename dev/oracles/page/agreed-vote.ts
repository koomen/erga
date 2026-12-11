// The pairing vote of the agreed text (document/model/agreed.ts, `vote`): what the vote gives for 25 of its
// real inputs, taken from the merges of `bun dev/oracles/page/merge-histories.ts` (seed 11). The merge's laws hold
// what a merge keeps; these hold the vote's own steps (the typed-on rule, the pairing, the two-people rule, the base's
// order) that the merge's guards can hide. Each input catches a fault planted in agreed.ts that the merge's laws let
// through. Today's output is the want: a change of the vote that changes one checks it against the merge's laws and
// sets the new one here. Imported by merge-tree-laws.ts.
//
// Survivors: of the faults that gaps.ts plants in agreed.ts, these get through; none of the 9,330 real inputs tells
// them apart from the vote:
//   - `same`'s `x.length < y.length` as `<=`: two words of one length are one only where they are equal, either way.
//   - `same` without its `struct(long) ? x == y` check: a tag is never in a word diff's removed and added parts both,
//     with letters more after its first letter.
//   - `on`'s `>=` as `>`: a word of the base with no letters more is that word, which the diff has as equal.
//   - The walk's `ci < c.length` and `ai < a.length` as `<=`, or the first half of `ci < c.length && paired.get(ci)
//     == ai` left out (4): one step past the end gives a unit with no place in the base and in one text only, which
//     is not pushed.
//   - The output's `x.length <= y.length` as `<` (1): two forms of one length, neither the base's, of one word.
//   - The `+` of the agreed text (2): gaps.ts swaps a `+` only of numbers, and these join strings.

import { vote } from "../../../document/model/agreed.ts";
import { defineOracle, differs, pass } from "../index.ts";

/** The base, current and incoming slices, with today's vote (null: no vote). */
const CASES: [string, string, string, string | null][] = [
  ["then there these", "there these", "the B1 then", "there then these"],
  ["a b", "R0 R1 R2 a S1", "B0 ab1 S1", "a S1"],
  ["a", "b R1", "b c", ""],
  ["four", "S0 R0 S1", "S0 S1", "S0 S1"],
  ["b a b", "R1 ar2 b", "a B0b1", "a b "],
  [" b", " a", "", null],
  ["b a", "b", "a", "b a"],
  ["", " S1", "b1 S1", "S1"],
  ["", "r1 S0", " S0", "S0"],
  ["a", "R0 as0", "as0b0", "as0"],
  ["", "R0 S0 ", "S0 B1 B0 ", "S0 "],
  ["the then there these", "tin ten", "the then there these this thats1 than thin", "the then there these"],
  ["", "a b ", "B1 b ", ""],
  ["four", "S1", "S1 fourb0", "S1 four"],
  ["two", "S0 S1 R0", "S0 B0 S1 two", "S0 S1 two"],
  ["the then", "R1 R0 thenr2", "B0 the B2", "the then"],
  ["a", "R2 ar0", "ab0", "a"],
  ["a b ", "ar0 b ", "", "a b "],
  ["the then", "thes1 S0r0", "B0 S0", "the S0"],
  ["a b", "ar0 S0 S1 R1", "B1 a S1 B2", "a "],
  ["there these this that", "there S1 these R0 that than thin", "the then", "there these that"],
  ["a a", "a", "a", "a"],
  ["the then", "the", "then", "the then"],
  ["", "<p>a</p>\n", "<p>B1 a b</p>\n", "<p>a</p>\n"],
  ["</p>\n<p>", " R2 ", " B0</p>\n<p>", null],
];

defineOracle<{ n: number }, { n: number }, unknown>({
  id: "page.agreed-vote",
  owns: ["document/model/agreed.ts"],
  law: {
    id: "the-vote-of-real-inputs",
    statement: "For each of the 25 real inputs, the pairing vote gives the agreed text given, or no vote where none is given.",
    authority: "document/model/agreed.ts",
  },
  histories: { fixed: CASES.map((_, n) => ({ name: CASES[n]!.slice(0, 3).join(" | "), history: { n } })) },
  model: (h) => CASES[h.n]![3],
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => observe("voted", vote(...(CASES[h.n]!.slice(0, 3) as [string, string, string])) ?? null),
    },
  ],
  check: (_h, trace, expected) =>
    differs("the-vote-of-real-inputs", "voted", trace.find((o) => o.checkpoint == "voted")?.value, expected) ?? pass,
});
