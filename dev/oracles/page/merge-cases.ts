// Fixed diffs and merges of small pages (document/model/changes.ts, merge.ts, tags.ts): what changesBetween says
// changed, and the one page that two edits of a page merge to, by rebaseWithDrops (with nothing dropped) and by
// rebaseOnce, whichever of the two is `current`. Each case is here because a fault planted in the merge code changed
// its result and no other law saw it (those of words.ts, and those where the two ways round differ, are in
// merge-words.ts). By gaps.ts with all the oracles that own the files, 2026-12-13, when merge.ts held the diff of
// changes.ts too: of the faults that the tests reach in the two 72.7% were caught before these cases (974 of 1,339)
// and 78.2% are with them (1,015 of 1,298, ten more never end): in the diff's part, now changes.ts, 507 of 618
// (82.0%; three more never end), in the rest of merge.ts 508 of 680 (74.7%). In words.ts 103 of 114, in tags.ts 80 of
// 97. merge.ts is still under 80%, and the survivors of the two are not all listed: the law files of their parts
// list theirs (merge-histories-law.ts, merge-balance.ts). Only a result that is right is
// here: a merge with both edits whole in it, the same both ways round, and a diff whose changes lie along the words
// and tags. A case whose result changes for a good reason changes here with it. Imported by merge-tree-laws.ts.
//
// Survivors: in words.ts 4 that change no merge, and 7 that never end (a test that hangs).
//   - wholeWords: `from < to` in `out` (2): a range with no length overlaps nothing that was taken out.
//   - wholeWords: the change before and the change after as the bounds of the word (2): the word's own letters end
//     the walk first (of 136,000 merges of small pages, none differs).
// In tags.ts 17 (enclosingTagTouched 15, innermost 1, looseTags 1):
//   - `if (!m)` (2): each tag that the merge finds starts with a name.
//   - A tag that closes before the change, and is not the one open (4): only in a text whose tags do not pair.
//   - The tags after the change, and those still open at the end (10): they differ where one joined a block to the
//     next, or took its end out, and the other changed that block. Of 60,000 merges of small blocks 213 differ, and
//     in 208 of them the fault's merge is the better one (no paragraph in a paragraph, fewer changes dropped): a
//     case here would hold the worse result. In the oracle project's report, 2026-12-13.
//   - A tag that ends "/>" counted as one that opens (1): merge-balance.ts.

import { Arbitrary, Schema } from "effect";
import { changesBetween } from "../../../document/model/changes.ts";
import { rebaseOnce, rebaseWithDrops } from "../../../document/model/merge.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { applyCm } from "./probes.ts";

/** A change: where it starts in the first text, what goes, what comes. */
type Hunk = readonly [number, string, string];

/** A name, a text, the text after an edit, and the changes between them. */
const DIFFS: readonly (readonly [string, string, string, readonly Hunk[]])[] = [
  [
    "class-off-and-item-in",
    '<div class="p">\n  <p>eight one</p>\n</div>\n',
    '<div>\n  <li class="a">a five</li>\n  <p>eight one</p>\n</div>\n',
    [
      [4, ' class="p"', ""],
      [15, "", '\n  <li class="a">a five</li>'],
    ],
  ],
  [
    "id-off-break-in-heading-out-letter-in",
    '<h2 id="big">four three eight aab six</h2>\n\n<h2>built. aab five three review.</h2>\n\n<p>review. aa</p>',
    "<h2><br> four three eight aab six</h2>\n\n<p>review. aax</p>",
    [
      [3, ' id="big"', ""],
      [13, "", "<br> "],
      [43, "\n<h2>built. aab five three review.</h2>\n", ""],
      [97, "", "x"],
    ],
  ],
  [
    "item-out-and-the-other-changed",
    '<ul><li data-k="a">one review. two aab</li><li data-k="a">one review. two aab</li></ul>',
    '<ul><li id="big">one aa review. aab</li></ul>',
    [
      [8, "data-k", "id"],
      [16, "a", "big"],
      [23, "", "aa "],
      [30, " two", ""],
      [43, '<li data-k="a">one review. two aab</li>', ""],
    ],
  ],
  [
    "one-of-two-like-items-out",
    "<ul><li>aab</li><li>aab</li><li>a</li></ul>",
    '<ul><li data-k="b">aab</li><li>a</li></ul>',
    [
      [7, "", ' data-k="b"'],
      [16, "<li>aab</li>", ""],
    ],
  ],
  ["word-in", "<ul>\n<li>aab two done. a</li>\n</ul>", "<ul>\n<li>aab three two done. a</li>\n</ul>", [[12, "", " three"]]],
  [
    "two-paragraphs-swapped",
    "<p>five four</p>\n\n<p>review. three in in three</p>",
    "<p>review. three in in three</p>\n\n<p>five four</p>",
    [
      [0, "<p>five four</p>\n\n", ""],
      [50, "", "\n\n<p>five four</p>"],
    ],
  ],
  [
    "break-out-and-paragraph-after",
    "<h2><br> in</h2>",
    '<h2>in</h2>\n<p id="n">in</p>',
    [
      [4, "<br> ", ""],
      [16, "", '\n<p id="n">in</p>'],
    ],
  ],
  [
    "second-of-two-like-items-out",
    "<ul>\n<li>done.</li>\n<li>done.</li>\n</ul>\n",
    "<ul>\n<li>done.</li>\n</ul>\n",
    [[4, "\n<li>done.</li>", ""]],
  ],
  [
    "word-bold-and-word-after",
    "<div>\n<li>built.</li>\n</div>",
    "<div>\n<li><b>built.</b> done.</li>\n</div>",
    [
      [10, "", "<b>"],
      [15, "", ".</b> done"],
    ],
  ],
  [
    "item-cut-in-two-and-word-out",
    "<li>built. done.</li>\n<li>two done. aab aab Admin:</li>\n<p>the two Admin: built.</p>",
    "<li>built. done.</li>\n<li>two done.</li>\n<li>aab aab Admin:</li>\n<p>the two Admin:</p>",
    [
      [22, "", "<li>two done.</li>\n"],
      [26, "two done. ", ""],
      [73, " built.", ""],
    ],
  ],
  [
    "word-out-paragraph-twice-letter-out",
    "<p>done. the aa the review.</p>\n\n<p>two thex</p>\n\n<h2>four built. four</h2>",
    '<p>done. aa the review.</p>\n\n<p id="n">done. aa the review.</p>\n\n<p>two the</p>\n\n<h2>four built. four</h2>',
    [
      [9, "the ", ""],
      [32, "", '\n<p id="n">done. aa the review.</p>\n'],
      [43, "x", ""],
    ],
  ],
  [
    "id-in-and-item-twice",
    "<ul><li>one review. aab</li></ul>",
    '<ul id="p"><li>one review. aab</li><li>one review. aab</li></ul>',
    [
      [3, "", ' id="p"'],
      [4, "", "<li>one review. aab</li>"],
    ],
  ],
  [
    "two-paragraphs-swapped-and-changed",
    "<p>the review. five eight</p>\n<p>eight the done.</p>",
    "<p>eight aa done.</p>\n<p>the open. five eight</p>",
    [
      [0, "<p>the review. five eight</p>\n", ""],
      [39, "the", "aa"],
      [52, "", "\n<p>the open. five eight</p>"],
    ],
  ],
  [
    "letter-out-and-words-changed",
    "<div>\n<li>as a</li>\n<p>x the</p>\n<p>five done.</p>\n<p>five the two</p>\n</div>\n",
    "<div>\n<li>a a</li>\n<p>three</p>\n<p>five done.</p>\n<p>five the two</p>\n</div>\n",
    [
      [11, "s", ""],
      [23, "x the", "three"],
    ],
  ],
  [
    "heading-to-item-and-blocks-changed",
    "<div>\n<h2>a</h2>\n<li>two</li>\n<p>three</p>\n<p>five done.</p>\n<p>five the two</p>\n</div>\n",
    "<div>\n<li>a a</li>\n<p>open.</p>\n<p>five done.</p>\n<p>five</p>\n</div>\n",
    [
      [7, "h2", "li"],
      [11, "", " a"],
      [13, "h2", "li"],
      [17, "<li>two</li>\n", ""],
      [33, "three", "open."],
      [68, " the two", ""],
    ],
  ],
  [
    "swapped-and-one-three-times",
    "<p>review. three in in three</p>\n\n<p>five four</p>",
    "<p>five four</p>\n\n<p>review. three in in three</p>\n\n<p>review. three in in three</p>\n\n<p>review. three in in three</p>",
    [
      [0, "", "<p>five four</p>\n\n"],
      [37, "five four", "review. three in in three"],
      [50, "", "\n\n<p>review. three in in three</p>"],
    ],
  ],
  [
    "class-in-and-word-out",
    "<ul>\n<li>five eight built.</li>\n</ul>\n",
    '<ul class="p">\n<li>five eight</li>\n</ul>\n',
    [
      [3, "", ' class="p"'],
      [19, " built.", ""],
    ],
  ],
  [
    "two-paragraphs-joined",
    "<div>\n<p>one</p>\n<p>two seven</p>\n</div>",
    "<div>\n<p>one two seven</p>\n</div>",
    [
      [6, "<p>one</p>\n", ""],
      [20, "", "one "],
    ],
  ],
  ["word-in-at-the-start", "<ul><li>a</li></ul>", "<ul><li>aab a</li></ul>", [[8, "", "aab "]]],
  [
    "class-off-and-words-round-a-word",
    '<main class="page">\n<p class="a">the one three four</p>\n<h2>aab aa</h2>\n</main>',
    '<main class="page">\n<p>the one three four</p>\n<h2>word aab a more</h2>\n</main>',
    [
      [22, ' class="a"', ""],
      [60, "", "word "],
      [64, "aa", "a more"],
    ],
  ],
  // (Two changes with a whole block between them stay two. The fault: `crosses` with "or" for its "and", so that a
  // text with one tag that closes an element reads as going into the next. It changed 2,035 of 768,624 diffs.)
  [
    "word-to-a-break-and-the-last-block-out",
    "<p>one</p><p>two</p><p>three four</p>",
    "<p><br></p><p>two</p>",
    [
      [3, "one", "<br>"],
      [20, "<p>three four</p>", ""],
    ],
  ],
];

/** A name, a page, the page after one person's edit and after another's, and the page that the two merge to. */
const MERGES: readonly (readonly [string, string, string, string, string])[] = [
  [
    "break-in-and-word-out-of-a-heading",
    "<div>\n<h2>five built. done. a four</h2>\n<p>Admin: in seven six</p>\n</div>",
    "<div>\n<h2>five built. done. a four <br></h2>\n</div>",
    "<div>\n<h2>five built. done. four</h2>\n</div>",
    "<div>\n<h2>five built. done. four <br></h2>\n</div>",
  ],
  [
    "word-changed-and-made-bold",
    "<ul>\n<li>done.</li>\n</ul>\n",
    "<ul>\n<li>a</li>\n</ul>\n",
    "<ul>\n<li><b>done.</b></li>\n</ul>\n",
    "<ul>\n<li><b>a</b></li>\n</ul>\n",
  ],
  [
    "word-in-and-item-out-with-class-in",
    '<div>\n  <li class="a">a five</li>\n  <p>eight one</p>\n</div>\n',
    '<div>\n  <li class="a">a five</li>\n  <p>eight one open.</p>\n</div>\n',
    '<div class="p">\n  <p>eight one</p>\n</div>\n',
    '<div class="p">\n  <p>eight one open.</p>\n</div>\n',
  ],
  [
    "item-to-heading-and-id-and-word-in",
    "<ul><li>one review. aab</li></ul>",
    "<ul><h3>one review. aab</h3></ul>",
    '<ul><li id="big">one aa review. aab</li></ul>',
    '<ul><h3 id="big">one aa review. aab</h3></ul>',
  ],
  ["paragraph-to-heading-and-class-off", '<p class="a">Admin:</p>', '<h2 class="a">Admin:</h2>', "<p>Admin:</p>", "<h2>Admin:</h2>"],
  [
    "cut-in-two-and-blocks-changed",
    "<div>\n\n<p>in one</p>\n\n<h2>aa</h2>\n\n</div>\n\n",
    "<div>\n\n<p>in</p>\n\n<p>one</p>\n\n<h2>aa</h2>\n\n</div>\n\n",
    '<div>\n\n<h2>aa</h2>\n\n<p>in one</p>\n\n<h2 id="a">aa more</h2>\n\n</div>\n\n',
    '<div>\n\n<h2>aa</h2>\n\n<p>in</p>\n\n<p>one</p>\n\n<h2 id="a">aa more</h2>\n\n</div>\n\n',
  ],
  [
    "word-in-and-paragraph-to-heading",
    '<p class="a">Admin:</p>',
    '<p class="a">Admin: Admin:</p>',
    '<h2 class="a">Admin:</h2>',
    '<h2 class="a">Admin: Admin:</h2>',
  ],
  [
    "heading-out-and-item-bold",
    '<section id="s"><li>seven</li><h2>one eight five done.</h2></section>',
    '<section id="s"><li>seven</li></section>',
    '<section id="s"><li><b>seven</b></li><h2>one eight five done.</h2></section>',
    '<section id="s"><li><b>seven</b></li></section>',
  ],
  [
    "paragraph-out-by-both-and-break-in",
    "<p>five four</p>\n\n<p>review. three in in three</p>",
    "<p>five four</p>\n\n<p>review. in three</p>",
    "<p><br> five four</p>",
    "<p><br> five four</p>",
  ],
  [
    "word-out-and-paragraphs-joined",
    "<p>done.</p><p>four three seven seven in</p><hr/>",
    "<p>done.</p><p>four three seven seven</p><hr/>",
    "<p>done. four three seven seven</p><hr/>",
    "<p>done. four three seven seven</p><hr/>",
  ],
  [
    "item-cut-in-three-and-word-in",
    "<ul><li>one review. aab</li></ul>",
    "<ul><li>one review.</li><li>review. the five aab</li><li>aab</li></ul>",
    "<ul><li>one review. aab word</li></ul>",
    "<ul><li>one review. word</li><li>review. the five aab</li><li>aab</li></ul>",
  ],
  [
    "break-in-and-paragraph-to-div",
    '<div>\n\n<p>review. aa</p>\n\n<p class="a">one review. built. eight</p>\n\n</div>',
    '<div>\n\n<p>review. aa <br></p>\n\n<p class="a">one review. built. eight</p>\n\n</div>',
    "<div>\n\n<div>review. aa</div>\n\n</div>",
    "<div>\n\n<div>review. aa <br></div>\n\n</div>",
  ],
  [
    "blocks-in-and-heading-cut-in-two",
    "<p>eight a</p>\n<p>a four aa Admin: the</p>\n<p>four built. built.</p>\n<h2>done. Admin:</h2>",
    '<p>eight a eight</p>\n<p>a four aa Admin: the</p>\n<p>the four one</p>\n<p>four built. built.</p>\n<h2 id="a">done. Admin: more</h2>\n<h2>done. Admin:</h2>',
    "<p>eight a</p>\n<p>a four aa Admin: the</p>\n<p>four built. built.</p>\n<h2>done.</h2>\n<h2>Admin:</h2>",
    '<p>eight a eight</p>\n<p>a four aa Admin: the</p>\n<p>the four one</p>\n<p>four built. built.</p>\n<h2 id="a">done. Admin: more</h2>\n<h2>done.</h2>\n<h2>Admin:</h2>',
  ],
  [
    "word-out-of-an-item-joined-to-a-paragraph",
    '<section id="s"><p>built. the seven aa</p><li>built. done. done. eight</li><p>five</p><h2>seven in Admin:</h2></section>',
    '<section id="s"><p>built. the seven aa</p><li>done. done. eight</li><p>five</p><h2>seven in Admin:</h2></section>',
    '<section id="s"><p>built. the seven <b>aa</b> built. done. done. eight</p><p>five</p><h2>seven in Admin:</h2></section>',
    '<section id="s"><p>built. the seven <b>aa</b> done. done. eight</p><p>five</p><h2>seven in Admin:</h2></section>',
  ],
  [
    "heading-out-paragraph-cut-and-word-bold",
    '<main class="page">\n  <h2>done. six built. eight review.</h2>\n  <hr/>\n  <p>done. four one</p>\n  <p>four aa aab review.</p>\n  <p>review. Admin: aa a</p>\n</main>\n',
    '<main class="page">\n  <hr/>\n  <p>done.</p>\n  <p>four one</p>\n  <p>four aa aab review.</p>\n  <p>review. Admin: aa a</p>\n</main>\n',
    '<main class="page">\n  <h2>done. six built. eight review.</h2>\n  <hr/>\n  <p>done. four <b>one</b></p>\n  <p>four aa aab review. open.</p>\n  <p>review. Admin: aa a</p>\n</main>\n',
    '<main class="page">\n  <hr/>\n  <p>done.</p>\n  <p>four <b>one</b></p>\n  <p>four aa aab review. open.</p>\n  <p>review. Admin: aa a</p>\n</main>\n',
  ],
  [
    "class-and-bold-in-and-paragraph-out",
    '<section id="s"><li>two</li><p>four</p><p>in five in in</p></section>',
    '<section id="s"><li class="a">two</li><p><b>four</b></p></section>',
    '<section id="s"><li>two</li><p>four</p></section>',
    '<section id="s"><li class="a">two</li><p><b>four</b></p></section>',
  ],
  [
    "item-cut-in-two-and-word-changed",
    '<li>aa built. aab</li>\n\n<p class="a">seven done. done. three review.</p>',
    '<li>aa built.</li>\n\n<li>aab</li>\n\n<p class="a">seven done. done. three review.</p>',
    "<li>aa five aab</li>",
    "<li>aa five</li>\n\n<li>aab</li>",
  ],
  // (A join or a cut beside a change of the block's tags, or of a word in it.)
  [
    "paragraphs-joined-and-the-first-ones-word-made-bold",
    "<p>one</p><p>two</p>",
    "<p>one two</p>",
    "<p><b>one</b></p><p>two</p>",
    "<p><b>one</b> two</p>",
  ],
  [
    "items-joined-and-an-id-on-the-first-and-a-class-on-the-third",
    "<li>one</li>\n<li>two</li>\n<li>three</li>",
    '<li id="b">one</li>\n<li>two</li>\n<li class="a">three</li>',
    "<li>one two</li>\n<li>three</li>",
    '<li id="b">one two</li>\n<li class="a">three</li>',
  ],
  [
    "paragraph-made-a-heading-and-its-last-word-a-paragraph-with-a-break",
    "<p>one two</p>",
    "<h2>one two</h2>",
    "<p>one</p><p><br></p>",
    "<h2>one</h2><p><br></p>",
  ],
  // (tags.ts: the tags around a change, with a break or a tag that closes itself before it, and a block after it.)
  [
    "first-paragraph-made-a-heading-with-the-second-out-and-the-third-made-a-heading",
    "<p>one</p>\n<p>two</p>\n<p>three</p>",
    "<p>one</p>\n<p>two</p>\n<h2>three</h2>",
    "<h2>one</h2>\n<p>three</p>",
    "<h2>one</h2>\n<h2>three</h2>",
  ],
  [
    "paragraph-with-a-break-made-a-heading-and-a-word-of-the-next-made-bold",
    "<p>one<br>two</p>\n<p>three four</p>",
    "<h2>one<br>two</h2>\n<p>three four</p>",
    "<p>one<br>two</p>\n<p>three <b>four</b></p>",
    "<h2>one<br>two</h2>\n<p>three <b>four</b></p>",
  ],
  [
    "paragraph-with-a-tag-that-closes-itself-made-a-heading-and-a-word-of-the-next-made-bold",
    "<p>one<x-a/>two</p>\n<p>three four</p>",
    "<h2>one<x-a/>two</h2>\n<p>three four</p>",
    "<p>one<x-a/>two</p>\n<p>three <b>four</b></p>",
    "<h2>one<x-a/>two</h2>\n<p>three <b>four</b></p>",
  ],
  [
    "word-in-after-a-tag-that-closes-itself-in-a-paragraph-taken-out",
    "<p>one<x-a/></p>\n<p>three</p>",
    "<p>one<x-a/>more</p>\n<p>three</p>",
    "<p>three</p>",
    "<p>more</p>\n<p>three</p>",
  ],
];

const NAMES = [...DIFFS, ...MERGES].map(([name]) => name);
type Got = readonly (string | number)[] | readonly Hunk[];

function got(pick: number): Got {
  const diff = DIFFS[pick];
  if (diff) {
    const hunks: Hunk[] = [];
    changesBetween(diff[1], diff[2]).iterChanges((from, to, _fromB, _toB, insert) =>
      hunks.push([from, diff[1].slice(from, to), insert.toString()])
    );
    return hunks;
  }
  const [, base, a, b] = MERGES[pick - DIFFS.length];
  return [
    [a, b],
    [b, a],
  ].flatMap(([current, incoming]) => {
    const { changes, dropped } = rebaseWithDrops(base, current, incoming);
    return [applyCm(current, changes), dropped.length, applyCm(current, rebaseOnce(base, current, incoming))];
  });
}

function want(pick: number): Got {
  const diff = DIFFS[pick];
  if (diff) return diff[3];
  const merged = MERGES[pick - DIFFS.length][4];
  return [merged, 0, merged, merged, 0, merged];
}

defineOracle<{ pick: number }, number, Got>({
  id: "page.merge-cases",
  owns: ["document/model/changes.ts", "document/model/merge.ts", "document/model/tags.ts", "document/model/words.ts"],
  law: {
    id: "merge-fixed-pages",
    statement:
      "Each fixed pair of texts differs by its fixed changes, and each fixed pair of edits of a page merges to its fixed page with nothing dropped, by rebaseWithDrops and by rebaseOnce, whichever of the two is current.",
    authority: "document/model/merge.ts",
  },
  arbitrary: Arbitrary.schema(Schema.Struct({ pick: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: NAMES.length - 1 })) })),
  resolve: ({ pick }) => pick,
  histories: { fixedSeeds: [0], runs: 1, fixed: NAMES.map((name, pick) => ({ name, history: { pick } })) },
  targets: [{ name: "real", kind: "real", drive: (pick, observe) => observe("result", got(pick)) }],
  model: want,
  check: (_h, trace, expected) =>
    differs("merge-fixed-pages", "result", trace.find((o) => o.checkpoint === "result")?.value, expected) ?? pass,
});
