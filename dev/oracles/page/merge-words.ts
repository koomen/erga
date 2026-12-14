// Whole words after a merge (document/model/merge.ts and words.ts, rebaseWithDrops and rebaseOnce). Four cases lost
// a person's words, or a join, or put a word in the wrong block, with no notice (held since 2026-12-13):
//   - One put letters in a word ("a" to "as") and the other took that word out: the letters landed on the next word
//     ("one stwo"). The changed word stays whole, as a word that one changed whole and the other took out did before.
//   - One joined two blocks and the other put a word in the second. With the join incoming, the word landed in a
//     block of its own ("<li> three</li>"): it stays with its block's text, in the join.
//   - The same, with the word at the start of the second block: rebaseOnce read the join's space as the space after
//     the new word, so as a change that both made, and took the join out of the page that had it.
//   - One cut a block in two and the other changed the word after the cut, or put a word in after it. With the cut
//     incoming, the new word landed in the first half ("<li>one three</li>", then "<li>two</li>"), the old word came
//     back beside the changed one, or its bold was lost; rebaseOnce had the word two times. The word stays in the
//     second half, with the words around it.
// Each way round, by both functions, with nothing dropped. Imported by merge-tree-laws.ts.

import { Arbitrary, Schema } from "effect";
import { rebaseOnce, rebaseWithDrops } from "../../../document/model/merge.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { applyCm } from "./probes.ts";

/** A page, it after one person's edit and after another's, and the page that the two merge to. */
type Texts = { base: string; a: string; b: string; want: string; ways?: Ways };
/** Where the two ways round differ: the merge with `a` current, what it drops, and rebaseOnce's; then with `b` current. */
type Ways = readonly [string, number, string, string, number, string];

const CASES: readonly [name: string, base: string, a: string, b: string, want: string, ways?: Ways][] = [
  ["letter-at-the-end-of-a-word-taken-out", "<p>one a two</p>", "<p>one as two</p>", "<p>one two</p>", "<p>one as two</p>"],
  ["letter-at-the-start-of-a-word-taken-out", "<p>one cat two</p>", "<p>one xcat two</p>", "<p>one two</p>", "<p>one xcat two</p>"],
  ["letter-inside-a-word-taken-out", "<p>one cat two</p>", "<p>one caxt two</p>", "<p>one two</p>", "<p>one caxt two</p>"],
  ["letter-in-the-last-word-taken-out", "<p>one two cat</p>", "<p>one two cats</p>", "<p>one two</p>", "<p>one two cats</p>"],
  ["letter-in-the-first-word-taken-out", "<p>cat one two</p>", "<p>cats one two</p>", "<p>one two</p>", "<p>cats one two</p>"],
  ["letter-in-one-of-two-words-taken-out", "<p>one cat dog two</p>", "<p>one cats dog two</p>", "<p>one two</p>", "<p>one cats two</p>"],
  ["letter-in-a-word-taken-out-of-a-text-with-no-tags", "one cat two", "one cats two", "one two", "one cats two"],
  [
    "items-joined-and-a-word-at-the-end-of-the-second",
    "<ul>\n<li>one</li>\n<li>two</li>\n</ul>",
    "<ul>\n<li>one</li>\n<li>two three</li>\n</ul>",
    "<ul>\n<li>one two</li>\n</ul>",
    "<ul>\n<li>one two three</li>\n</ul>",
  ],
  [
    "items-joined-and-a-word-at-the-start-of-the-second",
    "<ul>\n<li>one</li>\n<li>two</li>\n</ul>",
    "<ul>\n<li>one</li>\n<li>more two</li>\n</ul>",
    "<ul>\n<li>one two</li>\n</ul>",
    "<ul>\n<li>one more two</li>\n</ul>",
  ],
  [
    "paragraphs-joined-and-a-word-at-the-start-of-the-second",
    "<p>cat dog</p>\n\n<p>tree leaf</p>",
    "<p>cat dog</p>\n\n<p>more tree leaf</p>",
    "<p>cat dog tree leaf</p>",
    "<p>cat dog more tree leaf</p>",
  ],
  // (A join of the other's is cut to its tags only where this side put words in it: else it is as the word diff has it.)
  [
    "items-joined-and-an-id-and-a-break-in-the-first",
    "<ul><li>aab</li><li>a</li></ul>",
    '<ul><li id="big"><br> aab</li><li>a</li></ul>',
    "<ul><li>aab a</li></ul>",
    '<ul><li id="big"><br> aab a</li></ul>',
  ],
  // (And a paragraph that the other cut in two is not: its first half takes the new tag name. The other way round the
  // cut stays as `current` has it, and the new tag name, both tags, is reported.)
  [
    "paragraph-cut-in-two-and-its-tag-changed",
    "<p>one two</p>",
    "<div>one two</div>",
    "<p>one</p>\n<p>two</p>",
    "<div>one</div>\n<p>two</p>",
    ["<div>one</div>\n<p>two</p>", 0, "<div>one</div>\n<p>two</p>", "<p>one</p>\n<p>two</p>", 2, "<p>one</p>\n<p>two</p>"],
  ],
  [
    "paragraph-cut-in-two-and-its-last-word-changed",
    "<p>one the</p>",
    "<p>one two</p>",
    "<p>one</p>\n<p>the</p>",
    "<p>one</p>\n<p>two</p>",
  ],
  [
    "paragraph-cut-in-two-and-its-last-word-made-bold",
    "<p>five four</p>",
    "<p>five <b>four</b></p>",
    "<p>five</p>\n<p>four</p>",
    "<p>five</p>\n<p><b>four</b></p>",
  ],
  [
    "paragraph-cut-in-two-and-a-block-put-in-after-it",
    "<p>one two</p>\n<p>end</p>",
    "<p>one two</p>\n<h2>new</h2>\n<p>end</p>",
    "<p>one</p>\n<p>two</p>\n<p>end</p>",
    "<p>one</p>\n<p>two</p>\n<h2>new</h2>\n<p>end</p>",
  ],
  // (A word put in at the cut itself is in the second half, whichever of the two is current.)
  [
    "paragraph-cut-in-two-and-a-word-put-in-at-the-cut",
    "<p>one two</p>",
    "<p>one more two</p>",
    "<p>one</p>\n<p>two</p>",
    "<p>one</p>\n<p>more two</p>",
  ],
  [
    "heading-cut-in-two-and-a-break-put-in-at-its-start",
    "<h2>one two three</h2>",
    "<h2><br> one two three</h2>",
    "<h2>one</h2>\n\n<h2>two three</h2>",
    "<h2><br> one</h2>\n\n<h2>two three</h2>",
  ],
  // (A join that comes in where `current` changed the first block's tag stays out, and is reported; the other way
  // round it stays, and a new tag name is reported, both tags.)
  [
    "items-joined-and-a-class-and-a-letter-in-the-first",
    "<li>one</li>\n<li>two</li>",
    "<li>one two</li>",
    '<li class="a">ones</li>\n<li>two</li>',
    '<li class="a">ones two</li>',
    [
      '<li class="a">ones two</li>',
      0,
      '<li class="a">ones two</li>',
      '<li class="a">ones</li>\n<li>two</li>',
      1,
      '<li class="a">ones</li>\n<li>two</li>',
    ],
  ],
  [
    "paragraphs-joined-and-the-first-made-a-heading-with-a-word-more",
    "<p>one</p><p>two</p>",
    "<p>one two</p>",
    "<h2>one more</h2><p>two</p>",
    "<p>one more two</p>",
    ["<p>one more two</p>", 2, "<p>one more two</p>", "<h2>one more</h2><p>two</p>", 1, "<h2>one more</h2><p>two</p>"],
  ],
  // (A word whole as one changed it, where the other took letters of it out, and a space between two words that the
  // merge would make one: each was a fault in words.ts that no law saw.)
  ["words-made-one-and-a-letter-before-the-first", "<p>cat dog</p>", "<p>xcat dog</p>", "<p>catdog</p>", "<p>xcatdog</p>"],
  ["words-made-one-and-a-letter-after-the-second", "<p>cat dog</p>", "<p>cat dogs</p>", "<p>catdog</p>", "<p>catdogs</p>"],
  ["words-made-one-and-a-word-between-them", "<p>one two</p>", "<p>onetwo</p>", "<p>one more two</p>", "<p>one more two</p>"],
  ["words-made-one-by-both-one-with-the-comma", "<p>cat, dog</p>", "<p>cat,dog</p>", "<p>catdog</p>", "<p>catdog</p>"],
  ["letter-before-a-word-and-the-next-word-made-its-end", "<p>cat dog</p>", "<p>scat dog</p>", "<p>caty</p>", "<p>scaty</p>"],
  [
    "letter-after-a-word-taken-out-and-a-word-in-later",
    "<p>one cat two</p>",
    "<p>one cats two three</p>",
    "<p>one two</p>",
    "<p>one cats two three</p>",
  ],
  [
    "letter-before-a-word-taken-out-and-a-word-in-earlier",
    "<p>one cat two</p>",
    "<p>zero one xcat two</p>",
    "<p>one two</p>",
    "<p>zero one xcat two</p>",
  ],
  ["letter-after-the-first-word-of-a-text-with-no-tags-taken-out", "cat one two", "cats one two", "one two", "cats one two"],
  ["letter-before-the-last-word-of-a-text-with-no-tags-taken-out", "one two cat", "one two xcat", "one two", "one two xcat"],
];

const WORDS = ["cat", "dog", "bird", "fish", "tree", "leaf", "root", "seed", "rain", "wind", "snow", "hail"] as const;
const WordsSchema = Schema.Struct({
  /** Under the number of cases: that case. Else the page and the edits here. */
  pick: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 99 })),
  tag: Schema.Literals(["p", "li"]),
  sep: Schema.Literals(["", "\n", "\n\n"]),
  wrap: Schema.Boolean,
  /** How many words each block has: the first block has the first words of the list, the next the next four's. */
  blocks: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 4 }))).check(Schema.isMinLength(2), Schema.isMaxLength(3)),
  kind: Schema.Literals(["letters", "join", "cut"]),
  block: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  word: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  where: Schema.Literals(["start", "inside", "end"]),
});
type Words = typeof WordsSchema.Type;

function texts(h: Words): Texts {
  const fixed = CASES[h.pick];
  if (fixed) return { base: fixed[1], a: fixed[2], b: fixed[3], want: fixed[4], ways: fixed[5] };
  const page = (blocks: readonly (readonly string[])[]) => {
    const body = blocks.map((words) => `<${h.tag}>${words.join(" ")}</${h.tag}>`).join(h.sep);
    return h.wrap ? `<div>${h.sep}${body}${h.sep}</div>` : body;
  };
  const base = h.blocks.map((n, k) => WORDS.slice(4 * k, 4 * k + n));
  const withBlock = (at: number, block: readonly string[]) => base.map((b, k) => (k == at ? block : b));
  if (h.kind == "letters") {
    const at = h.block % base.length,
      w = h.word % base[at].length,
      word = base[at][w];
    const changed = h.where == "start" ? `x${word}` : h.where == "inside" ? `${word[0]}x${word.slice(1)}` : `${word}s`;
    const a = page(
      withBlock(
        at,
        base[at].map((x, i) => (i == w ? changed : x))
      )
    );
    return {
      base: page(base),
      a,
      b: page(
        withBlock(
          at,
          base[at].filter((_, i) => i != w)
        )
      ),
      want: a,
    };
  }
  if (h.kind == "cut") {
    // A block cut in two, and the word after the cut changed, or a word put in at the block's end.
    const at = h.block % base.length,
      block = base[at],
      cut = 1 + (h.word % (block.length - 1)),
      word = block[cut];
    const changed = h.where == "start" ? `x${word}` : h.where == "inside" ? `${word}s` : word;
    const edited = [...block.slice(0, cut), changed, ...block.slice(cut + 1), ...(h.where == "end" ? ["more"] : [])];
    const halves = (b: readonly string[]) => [...base.slice(0, at), b.slice(0, cut), b.slice(cut), ...base.slice(at + 1)];
    return { base: page(base), a: page(halves(block)), b: page(withBlock(at, edited)), want: page(halves(edited)) };
  }
  // The two blocks from `at` made one, and a word put in the second of them.
  const at = h.block % (base.length - 1),
    second = base[at + 1],
    w = h.where == "start" ? 0 : h.where == "inside" ? 1 : second.length,
    more = [...second.slice(0, w), "more", ...second.slice(w)];
  const joined = (tail: readonly string[]) => [...base.slice(0, at), [...base[at], ...tail], ...base.slice(at + 2)];
  return { base: page(base), a: page(joined(second)), b: page(withBlock(at + 1, more)), want: page(joined(more)) };
}

defineOracle<Words, Texts, readonly (string | number)[]>({
  id: "page.merge-words",
  owns: ["document/model/changes.ts", "document/model/merge.ts", "document/model/words.ts"],
  law: {
    id: "merge-keeps-words-whole",
    statement:
      "A word that one person put letters in and the other took out stays whole as changed; a word put in the second of two blocks that the other joined stays with that block's text, in the join; and a word changed or put in after the place where the other cut a block in two stays in the second half: by rebaseWithDrops, with nothing dropped, and by rebaseOnce, whichever of the two is current.",
    authority: "document/model/merge.ts",
  },
  arbitrary: Arbitrary.schema(WordsSchema),
  resolve: texts,
  histories: {
    fixedSeeds: [0, 1],
    runs: 100,
    fixed: CASES.map(([name], pick) => ({
      name,
      history: {
        pick,
        tag: "p" as const,
        sep: "" as const,
        wrap: false,
        blocks: [2, 2],
        kind: "letters" as const,
        block: 0,
        word: 0,
        where: "end" as const,
      },
    })),
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: ({ base, a, b }, observe) =>
        observe(
          "merged",
          [
            [a, b],
            [b, a],
          ].flatMap(([current, incoming]) => {
            const { changes, dropped } = rebaseWithDrops(base, current, incoming);
            return [applyCm(current, changes), dropped.length, applyCm(current, rebaseOnce(base, current, incoming))];
          })
        ),
    },
  ],
  model: ({ want, ways }) => ways ?? [want, 0, want, want, 0, want],
  check: (_h, trace, expected) =>
    differs("merge-keeps-words-whole", "merged", trace.find((o) => o.checkpoint === "merged")?.value, expected) ?? pass,
});
