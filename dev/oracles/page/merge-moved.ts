// A word that one person took out stays out (document/model/merge.ts and words.ts: withShared and rebaseWithDrops,
// `told`, as an agent's write and a push). The word diff writes a block cut in two before its last word, two blocks made
// one, and two blocks that change places as a word taken out in one place and put in at another. Where the other person
// took that word out, the two removals were one, and the word that the first "put in" came back: a deletion undone
// with no notice, whichever of the two was `current`. And where both moved the word, each to another place, it was
// there two times. (Held since 2026-12-13: of 102,852 merges of small edits of small pages, 5,869 brought a word back
// and 3,231 had a word two times, with nothing reported.) Now the change that would bring the word back stays out and
// is reported as dropped, or the word is out of the merge; and no word that both kept is lost for it.
// Not where nobody is told what stayed out: the bridge and a file changed on disk write it in a log, and a page that
// comes back to its room (rebaseOnce) has no way to say it. With this rule they lost words that the person typed,
// with no notice. There the word still comes back, which is the smaller harm; the cases hold that too. And not a
// word that the other person moved past other words: that word is put in where they put it.
// Imported by merge-tree-laws.ts.
//
// Survivors: 15 of the 117 faults that gaps.ts plants in the new lines of words.ts (tally, keepsWords, groupsOf, taken,
// stale, movedApart), none of the 36 in merge.ts's.
//   - keepsWords: `if (!out.size)` (1), and the exact count before the loose one (4: its `?? 0`, its `<`, the test
//     itself, `return false` as undefined): the loose count alone gives the same answer. They save work.
//   - keepsWords: `b.get(w) ?? 0` (1): each word that is counted is a word of `base`.
//   - keepsWords: `i.get(w) ?? 0` (1): it differs only where `current` has a word more times than `base`, `incoming`
//     has it no more, and a merge would lose the one that `current` put in. None of 128,104 merges does.
//   - groupsOf: a group listed again for each of its changes (1): `taken` finds the same pairs again.
//   - taken: the bounds of its search through the other side's changes (4): a change that only touches the moved
//     one has no word in it, and one past it has none. They save work on a long page.
//   - movedApart: `now.get(w) ?? 0` (1): no count is no less than a word's count in `base`.
//   - movedApart: a word changed to another counted as a removal (2): caught by workspace.write-merges, in the room's
//     oracle (a-change-both-made-leaves-the-line-another-added-with-the-old-word).

import { Arbitrary, Schema } from "effect";
import { rebaseOnce, rebaseWithDrops, withShared } from "../../../document/model/merge.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { applyCm } from "./probes.ts";

/** The merge with `a` current and how many changes it drops, then the same with `b` current. */
type Want = readonly [string, number, string, number];
/** A page, it with words taken out by one person (`a`), it with blocks cut, joined, moved or renamed by another (`b`). */
type Texts = { base: string; a: string; b: string; gone: readonly string[]; want?: Want; once?: Once; plain?: readonly [string, string] };

const LONG = Array.from({ length: 2100 }, (_, i) => `a${i} b${i} c${i}`).join("\n");

/** What rebaseOnce gives both ways, or with `a` current and then with `b` (null: not held, it is wrong). */
type Once = string | readonly [string, string] | null;

/** A name, the three texts, the merge each way round, what rebaseOnce gives, and the merge of a caller that is not told. */
const CASES: readonly [name: string, base: string, a: string, b: string, want: Want, once: Once, plain?: readonly [string, string]][] = [
  [
    "word-out-and-a-cut-before-it",
    "<p>one two</p>",
    "<p>one</p>",
    "<p>one</p>\n<p>two</p>",
    ["<p>one</p>", 2, "<p>one</p>\n<p>two</p>", 1],
    "<p>one</p>\n<p>two</p>",
  ],
  [
    "block-out-and-it-joined-to-the-block-before",
    "<p>one</p>\n<p>two</p>",
    "<p>one</p>",
    "<p>one two</p>",
    ["<p>one</p>", 2, "<p>one two</p>", 1],
    "<p>one two</p>",
  ],
  [
    "block-out-and-it-moved-after-the-next",
    "<p>one</p>\n<p>two</p>\n<p>three</p>",
    "<p>one</p>\n<p>three</p>",
    "<p>one</p>\n<p>three</p>\n<p>two</p>",
    ["<p>one</p>\n<p>three</p>", 2, "<p>one</p>\n<p>three</p>\n<p>two</p>", 1],
    "<p>one</p>\n<p>three</p>\n<p>two</p>",
  ],
  // (A join that moves no word: both changes go in.)
  [
    "word-out-of-a-block-joined-to-the-block-before",
    "<p>one</p>\n<p>two three</p>",
    "<p>one</p>\n<p>three</p>",
    "<p>one two three</p>",
    ["<p>one three</p>", 0, "<p>one three</p>", 0],
    "<p>one three</p>",
  ],
  // (With other changes beside the two: only the move stays out, and the word that the other put in goes in.)
  [
    "word-out-with-a-word-in-and-a-cut-before-it",
    "<p>one two</p>",
    "<p>NEW one</p>",
    "<p>one</p><p>two</p>",
    ["<p>NEW one</p>", 2, "<p>NEW one</p><p>two</p>", 1],
    "<p>NEW one</p><p>two</p>",
  ],
  [
    "block-out-and-it-joined-with-an-id",
    "<p>one</p>\n<p>two</p>",
    "<p>one</p>",
    '<p id="b">one two</p>',
    ['<p id="b">one</p>', 2, '<p id="b">one two</p>', 1],
    '<p id="b">one two</p>',
  ],
  [
    "block-out-with-a-class-and-it-joined",
    "<p>one</p>\n<p>two</p>",
    '<p class="a">one</p>',
    "<p>one two</p>",
    ['<p class="a">one</p>', 2, '<p class="a">one two</p>', 1],
    '<p class="a">one two</p>',
  ],
  // (The other put a word in beside the move: rebaseOnce keeps it, and so the word that came back with it.)
  [
    "block-out-and-blocks-change-places-with-a-word",
    "<p>one</p>\n<p>two</p>",
    "<p>one</p>",
    "<p>two</p>\n<p>NEW one</p>",
    ["<p>one</p>", 2, "<p>two</p>\n<p>NEW one</p>", 1],
    "<p>two</p>\n<p>NEW one</p>",
  ],
  // (A move with one half left out would lose words that both kept: more stays out, until they are there.)
  [
    "heading-out-and-it-joined-with-a-bold",
    "<p>one two three</p>\n<h2>four five</h2>",
    "<p>one two three</p>",
    "<p><b>one</b> two three four five</p>",
    ["<p>one two three</p>", 5, "<p><b>one</b> two three four five</p>", 1],
    null,
  ],
  // (rebaseOnce counts no words: it keeps the word that the other typed, "more". With the count it would give the
  // page of `a` as it is, and the typed word would be lost with no notice.)
  [
    "blocks-joined-and-the-last-moved-after-a-block-with-a-word-typed",
    "<h2>one two</h2>\n<h2>three four five</h2>\n<p>six</p>",
    "<h2>one two three four five</h2>\n<p>six</p>",
    "<h2>one two</h2>\n<p>more six</p>\n<h2>three four five</h2>",
    ["<h2>one two three four five</h2>\n<p>six</p>", 6, "<h2>one two</h2>\n<p>more six</p>\n<h2>three four five</h2>", 1],
    ["<h2>one two more six</h2>\n<h2>three four five</h2>", "<h2>one two</h2>\n<p>more six</p>\n<h2>three four five</h2>"],
  ],
  // (And with those words in another block too: each word is counted as many times as it is there.)
  [
    "heading-out-and-it-joined-with-a-bold-after-a-block-with-the-same-words",
    "<p>two three</p>\n<p>one two three</p>\n<h2>four five</h2>",
    "<p>two three</p>\n<p>one two three</p>",
    "<p>two three</p>\n<p><b>one</b> two three four five</p>",
    ["<p>two three</p>\n<p>one two three</p>", 5, "<p>two three</p>\n<p><b>one</b> two three four five</p>", 1],
    null,
  ],
  [
    "block-out-with-a-heading-and-a-word-moved-to-it",
    "<p>one two three</p>\n<p>four five six</p>",
    "<h2>one two three</h2>",
    "<p>one two</p>\n<p>three four five six</p>",
    ["<h2>one two three</h2>", 2, "<p>one two</p>\n<p>three four five six</p>", 2],
    null,
  ],
  // (A tag's name is no word: a block that changes places and tags moves its words alone.)
  [
    "heading-made-a-paragraph-and-blocks-change-places-with-a-word",
    "<h2>one</h2>\n\n<p>two</p>",
    "<p>one</p>\n\n<p>two</p>",
    "<p>two NEW</p>\n\n<h2>one</h2>",
    ["<p>two NEW</p>\n\n<h2>one</h2>", 0, "<p>two NEW</p>\n\n<h2>one</h2>", 0],
    "<p>two NEW</p>\n\n<h2>one</h2>",
  ],
  // (Both moved the word: each keeps its own cut, and the word is there one time.)
  [
    "both-cut-before-a-word-one-with-a-heading",
    "<h2>one two</h2>",
    "<h2>one</h2>\n<p>two</p>",
    "<h2>one</h2>\n<h2>two</h2>",
    ["<h2>one</h2>\n<p>two</p>", 2, "<h2>one</h2>\n<h2>two</h2>", 2],
    null,
  ],
  [
    "word-out-and-the-next-block-with-that-word-joined",
    "<p>one two</p>\n<p>two</p>",
    "<p>one</p>\n<p>two</p>",
    "<p>one two two</p>",
    ["<p>one two</p>", 0, "<p>one two</p>", 0],
    "<p>one two</p>",
  ],
  // (A block taken out is by words the block before it out, and its words put in the next: a move over two changes
  // of the other's, an id and a word out. The id was text in the page, " id=\"b\"<p>one...", with no notice.)
  [
    "last-block-out-with-a-bold-and-the-bold-word-out-with-an-id",
    "<p>one two</p>\n<p>four</p>",
    "<p>one <b>two</b></p>",
    '<p id="b">one</p>\n<p>four</p>',
    ["<p>one <b>two</b></p>", 2, '<p id="b">one</p>\n<p>four</p>', 2],
    null,
  ],
  // (The one who took the word out changed its block too: their change of it is apart from the move as well.)
  [
    "word-out-of-a-block-joined-to-the-block-before-and-blocks-change-places",
    "<p>one</p>\n<p>two three</p>",
    "<p>one three</p>",
    "<p>two three</p>\n<p>one</p>",
    ["<p>one three</p>", 2, "<p>two three</p>\n<p>one</p>", 2],
    null,
  ],
  // (A change that both made, the id, is in the base first: the move is read again after it.)
  [
    "last-block-out-with-an-id-and-it-joined-with-the-same-id",
    "<div>\n<h2>one two three</h2>\n<p>four</p>\n</div>",
    '<div>\n<h2 id="b">one two three</h2>\n</div>',
    '<div>\n<h2 id="b">one two three four</h2>\n</div>',
    ['<div>\n<h2 id="b">one two three</h2>\n</div>', 2, '<div>\n<h2 id="b">one two three four</h2>\n</div>', 1],
    '<div>\n<h2 id="b">one two three four</h2>\n</div>',
  ],
  // (A letter typed on a word whose block the other moved: the word is there with its letter, and nothing stays out
  // for it. The letter is on the other word, as before: not this law's.)
  [
    "letter-on-a-word-and-blocks-change-places",
    "<p>one</p><p>two</p>",
    "<p>ones</p><p>two</p>",
    "<p>two</p><p>one</p>",
    ["<p>twos</p><p>one</p>", 0, "<p>twos</p><p>one</p>", 0],
    null,
  ],
  // (Both moved the word to the same text: that is one change that both made, and the other's word goes in.)
  [
    "both-cut-before-a-word-one-with-a-word-in",
    "<li>one two</li>",
    "<li>one NEW</li><li>two</li>",
    "<li>one</li><li>two</li>",
    ["<li>one NEW</li><li>two</li>", 0, "<li>one NEW</li><li>two</li>", 0],
    "<li>one NEW</li><li>two</li>",
  ],
  // (Both moved a block, and one took a word of it out: not the same move, with one word of it alone in both.)
  [
    "blocks-change-places-by-both-and-a-word-out-by-one",
    "<ul><p>one</p><p>two three four</p></ul>",
    "<ul><p>three four</p><p>one</p></ul>",
    "<ul><p>two three four</p><p>one</p></ul>",
    ["<ul><p>three four</p><p>one</p></ul>", 2, "<ul><p>two three four</p><p>one</p></ul>", 2],
    null,
  ],
  // (Where the block that was taken out ends with a word of the block that moved: only the part of a change that
  // lies in the move counts.)
  [
    "heading-out-and-the-next-block-joined-to-it-with-its-last-word-again",
    "<h2>three one</h2>\n\n<p>one four</p>",
    "<p>one four</p>",
    "<h2>three one one four</h2>",
    ["<h2>one four</h2>\n", 0, "<h2> one four</h2>", 0],
    null,
  ],
  // (A change that both made, the bold, is one change though it takes no word out: only a removal is counted.)
  [
    "bold-by-both-one-with-a-class",
    "<p>one</p>",
    '<p class="a"><b>one</b></p>',
    "<p><b>one</b></p>",
    ['<p class="a"><b>one</b></p>', 0, '<p class="a"><b>one</b></p>', 0],
    null,
  ],
  // (A word is counted each time it is there: with "two" in another block too, the block that both took out is one
  // removal still. The break in a block of its own, the other way round, is as it was.)
  [
    "block-out-by-both-with-its-word-in-another-block-too",
    "<p>one two three</p><p>four a five</p><p>two</p><h2>six five seven</h2>",
    "<p>one <b>two</b> three</p><p>four <b>a</b> five</p><h2>six five seven</h2>",
    "<p>one <b>two</b> three</p><p>four <br> a five</p><h2>six five seven</h2>",
    [
      "<p>one <b>two</b> three</p><p>four <b><br> a</b> five</p><h2>six five seven</h2>",
      0,
      "<p>one <b>two</b> three</p><p><br> </p><p>four <b>a</b> five</p><h2>six five seven</h2>",
      0,
    ],
    null,
  ],
  // (Not told, as the bridge: nothing stays out for the word. The merge is as it was, wrong as it is.)
  [
    "first-block-out-with-an-id-on-the-next-and-blocks-change-places",
    "<p>one two</p><p>three</p>",
    "<p>three</p><p>one two</p>",
    '<p id="b">three</p>',
    ["<p>three</p><p>one two</p>", 2, '<p id="b">three</p>', 2],
    null,
    ['<p id="b">three</p><p>one two</p>', '<p>three</p><p id="b">one two</p>'],
  ],
  // (Past 2,000 changed words the word diff of a side is one change, all its words out and in: two such changes
  // gave each word two times. Now the one that comes in stays out, and is reported.)
  [
    "text-with-more-than-2000-words-out-by-each",
    LONG,
    LONG.replace(/a\d+ /g, ""),
    LONG.replace(/ c\d+/g, ""),
    [LONG.replace(/a\d+ /g, ""), 1, LONG.replace(/ c\d+/g, ""), 1],
    null,
  ],
];

const WORDS = ["cat", "dog", "bird", "fish", "tree", "leaf", "root", "seed", "rain"] as const;
const MovedSchema = Schema.Struct({
  /** Under the number of cases: that case. Else the page and the edits here. */
  pick: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 99 })),
  tag: Schema.Literals(["p", "li", "h2"]),
  sep: Schema.Literals(["", "\n", "\n\n"]),
  wrap: Schema.Boolean,
  /** How many words each block has: the first block has the first words of the list, the next the next three's. */
  blocks: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))).check(Schema.isMinLength(2), Schema.isMaxLength(3)),
  /** What one person takes out: a word of a block, or the block. */
  out: Schema.Literals(["word", "block"]),
  block: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  word: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  /** What the other does: cuts a block in two, joins it to the next, moves it after the next, or cuts it and renames the first half. */
  shape: Schema.Literals(["cut", "join", "move", "cut-renamed"]),
  at: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  cut: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
});
type Moved = typeof MovedSchema.Type;

function texts(h: Moved): Texts {
  const fixed = CASES[h.pick];
  if (fixed) return { base: fixed[1], a: fixed[2], b: fixed[3], gone: [], want: fixed[4], once: fixed[5], plain: fixed[6] };
  type Block = { tag: string; words: readonly string[] };
  const page = (blocks: readonly Block[]) => {
    const body = blocks.map(({ tag, words }) => `<${tag}>${words.join(" ")}</${tag}>`).join(h.sep);
    return h.wrap ? `<div>${h.sep}${body}${h.sep}</div>` : body;
  };
  const base: Block[] = h.blocks.map((n, k) => ({ tag: h.tag, words: WORDS.slice(3 * k, 3 * k + n) }));
  const ob = h.block % base.length,
    whole = h.out == "block" || base[ob].words.length == 1,
    gone = whole ? base[ob].words : [base[ob].words[h.word % base[ob].words.length]];
  const a = whole
    ? base.filter((_, k) => k != ob)
    : base.map((b, k) => (k == ob ? { ...b, words: b.words.filter((w) => w != gone[0]) } : b));
  const at = h.at % base.length,
    next = at + 1 < base.length ? at : at - 1,
    long = base[at].words.length > 1 ? at : base.findIndex((b) => b.words.length > 1);
  let b: Block[];
  if ((h.shape == "cut" || h.shape == "cut-renamed") && long >= 0) {
    const { tag, words } = base[long],
      cut = 1 + (h.cut % (words.length - 1));
    const halves = [
      { tag: h.shape == "cut" ? tag : tag == "h2" ? "p" : "h2", words: words.slice(0, cut) },
      { tag, words: words.slice(cut) },
    ];
    b = [...base.slice(0, long), ...halves, ...base.slice(long + 1)];
  } else if (h.shape == "move") b = [...base.slice(0, next), base[next + 1], base[next], ...base.slice(next + 2)];
  else
    b = [...base.slice(0, next), { tag: base[next].tag, words: [...base[next].words, ...base[next + 1].words] }, ...base.slice(next + 2)];
  return { base: page(base), a: page(a), b: page(b), gone };
}

/** The words of a text outside its tags. */
const wordsOf = (text: string): string[] => text.replace(/<[^<>]*>/g, " ").match(/[a-z]+/g) ?? [];

type Seen = { words: readonly string[] | null; merged: Want | null; once: readonly string[] | null; plain: readonly string[] | null };

defineOracle<Moved, Texts, Seen>({
  id: "page.merge-moved",
  owns: ["document/model/changes.ts", "document/model/merge.ts", "document/model/words.ts"],
  law: {
    id: "merge-keeps-a-word-out",
    statement:
      "A word that one person took out of a page, where the other cut its block in two, joined it to another or moved it, is not in the merge of a caller that is told what stayed out (withShared and rebaseWithDrops, `told`), or the merge reports a dropped change; it is never in a merge onto the page of the person who took it out; each word that both kept is in the merge, and none is there two times. A caller that is not told, and rebaseOnce, keep the other person's change.",
    authority: "document/model/merge.ts",
  },
  arbitrary: Arbitrary.schema(MovedSchema),
  resolve: texts,
  histories: {
    fixedSeeds: [0, 1, 2],
    runs: 150,
    fixed: CASES.map(([name], pick) => ({
      name,
      history: {
        pick,
        tag: "p" as const,
        sep: "" as const,
        wrap: false,
        blocks: [2, 2],
        out: "word" as const,
        block: 0,
        word: 0,
        shape: "cut" as const,
        at: 0,
        cut: 0,
      },
    })),
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: ({ base, a, b, gone, want, once, plain }, observe) => {
        const kept = wordsOf(base).filter((w) => !gone.includes(w));
        const merged: (string | number)[] = [];
        const words = [
          [a, b],
          [b, a],
        ].map(([current, incoming]) => {
          const { changes, dropped } = rebaseWithDrops(withShared(base, current, incoming, true), current, incoming, true);
          const text = applyCm(current, changes),
            has = wordsOf(text);
          merged.push(text, dropped.length);
          const back = gone.filter((w) => has.includes(w) && (current == a || !dropped.length));
          const wrong = kept.filter((w) => has.filter((x) => x == w).length != 1);
          return back.length || wrong.length
            ? `back: ${back.join(" ")}; lost or twice: ${wrong.join(" ")}; ${dropped.length} dropped: ${text}`
            : "";
        });
        observe("merged", {
          words: want ? null : words,
          merged: want ? merged : null,
          once: once ? [applyCm(a, rebaseOnce(base, a, b)), applyCm(b, rebaseOnce(base, b, a))] : null,
          plain: plain
            ? [
                applyCm(a, rebaseWithDrops(withShared(base, a, b), a, b).changes),
                applyCm(b, rebaseWithDrops(withShared(base, b, a), b, a).changes),
              ]
            : null,
        });
      },
    },
  ],
  model: ({ want, once, plain }) => ({
    words: want ? null : ["", ""],
    merged: want ?? null,
    once: typeof once == "string" ? [once, once] : (once ?? null),
    plain: plain ?? null,
  }),
  check: (_h, trace, expected) =>
    differs("merge-keeps-a-word-out", "merged", trace.find((o) => o.checkpoint === "merged")?.value, expected) ?? pass,
});
