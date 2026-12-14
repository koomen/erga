// Whole tags after a merge (document/model/merge.ts, rebaseWithDrops and rebaseOnce): two people change a page whose
// tags are whole, and each leaves them whole; the merged page's tags are whole too, whichever of the two is `current`.
// A change that cannot go in is reported as dropped, never left as one tag of a pair, and no word lands in a tag that
// closes ("</p more>"). Held since 2026-12-13: of 4,052 pairs of small edits of a small page, merged each way round,
// 141 of the 8,104 merges left a tag open or closed twice (a word made bold that the other took out; a paragraph cut
// in two, or two joined, whose tag the other changed) or a word in a closing tag. The first six cases below are
// those by hand, the other ten the smallest of the first 70. Where the two edits are of one base that both had, the
// case also holds what the merge is and how many changes it reports as dropped, each way round (not where the base
// is behind both: a plain rebase then makes a shared change two times, and rebaseOnce is for that). Imported by
// merge-tree-laws.ts.
//
// Survivors: 17 of the 18 faults that gaps.ts plants in looseTags (tags.ts) are caught.
//   - A tag that ends "/>" counted as one that opens (1): it counts the same in each text that the merge compares.
//   tests/unit/document/merge.test.ts holds that count.

import { Arbitrary, Schema } from "effect";
import { rebaseOnce, rebaseWithDrops } from "../../../document/model/merge.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { applyCm, isBalancedHtml } from "./probes.ts";

/** The merge with `a` current and how many changes it drops, then the same with `b` current. */
type Want = readonly [string, number, string, number];
/** A page, and it after one person's edit and after another's. */
type Texts = { base: string; a: string; b: string; want?: Want };

const CASES: readonly [name: string, base: string, a: string, b: string, want?: Want][] = [
  // (The bold goes with its word, both tags, and is reported; the other way round the word goes and the tags stay.)
  [
    "word-out-and-bold",
    "<p>aab done. a review.</p>",
    "<p>aab a review.</p>",
    "<p>aab <b>done.</b> a review.</p>",
    ["<p>aab a review.</p>", 2, "<p>aab <b></b>a review.</p>", 0],
  ],
  [
    "next-word-out-and-bold",
    "<p>review. aa</p>",
    "<p>review.</p>",
    "<p><b>review.</b></p>",
    ["<p>review.</p>", 2, "<p><b>review.</b></p>", 0],
  ],
  // (The paragraph stays as `current` has it: the new tag name, both tags, or the cut, is reported.)
  [
    "cut-in-two-and-new-tag",
    "<h2>one two three four</h2>",
    "<h2>one two</h2><h2>three four</h2>",
    "<p>one two three four</p>",
    ["<h2>one two</h2><h2>three four</h2>", 2, "<p>one two three four</p>", 1],
  ],
  [
    "joined-and-new-tag",
    "<p>one two</p>\n<p>three four</p>\n",
    "<p>one two three four</p>\n",
    "<p>one two</p>\n<div>three four</div>\n",
    ["<p>one two three four</p>\n", 2, "<p>one two</p>\n<div>three four</div>\n", 1],
  ],
  // (Only the bold stays out: the other's changes before it and after it go in.)
  [
    "bold-out-and-the-rest-in",
    "<p>one two</p>\n<p>aab done. a review.</p>\n<p>five four</p>\n",
    "<p>one two</p>\n<p>aab a review.</p>\n<p>five four</p>\n",
    "<p>ONE two</p>\n<p>aab <b>done.</b> a review.</p>\n<p>FIVE four</p>\n",
    ["<p>ONE two</p>\n<p>aab a review.</p>\n<p>FIVE four</p>\n", 2, "<p>ONE two</p>\n<p>aab <b></b>a review.</p>\n<p>FIVE four</p>\n", 0],
  ],
  // (A word put in a paragraph that the other took out, beside one with a new tag name: it went into "</div more>".)
  [
    "word-in-a-block-the-other-took-out",
    "<p>one</p>\n<p>two three</p>\n",
    "<div>one</div>\n",
    "<p>one</p>\n<p>two three more</p>\n",
    ["<div>one</div>\n", 1, "<p>one</p>\n<p>two three more</p>\n", 2],
  ],
  [
    "cut-in-two-and-new-tag-long",
    "<h2>aa review. five five seven</h2>",
    "<h2>aa review. five</h2><h2>five seven</h2>",
    "<p>aa review. five five seven</p>",
  ],
  [
    "both-joined-one-adds-a-word",
    '<p>the</p>\n<p class="a">eight two six eight a</p>',
    "<p>the eight two six eight a</p>",
    "<p>the eight two six aab eight a</p>",
  ],
  [
    "both-took-a-block-out-one-bold",
    '<p>six five eight four</p><h2 class="a">aab one a six</h2>',
    "<p>six fivex eight four</p>",
    "<p>six five eight <b>four</b></p>",
  ],
  [
    "both-took-a-block-out-one-new-tag",
    '<p class="a">three six six</p>\n<p>in eight seven Admin:</p>\n',
    "<p>in eight seven Admin:</p>\n",
    "<h2>in eight seven Admin:</h2>\n",
  ],
  [
    "joined-and-bold-and-new-tag",
    '<p>the</p>\n<p class="a">eight two six eight a</p>',
    "<p>the eight two six eight a</p>",
    "<p><b>the</b></p>\n<div>eight two six eight a</div>",
  ],
  [
    "both-bold-one-adds-a-block",
    "<h2>aa review. five five seven</h2>",
    '<h2 class="a"><b>aa</b> review. five five seven</h2>',
    "<h2>aab</h2><h2><b>aa</b> review. five five seven</h2>",
  ],
  [
    "word-out-and-bold-two-lines",
    "<p>the review. five eight</p>\n<p>eight aa done.</p>",
    "<p>the two two five</p>\n<p>eight aa</p>",
    "<p>the review. five eight</p>\n<p>eight aa <b>done.</b></p>",
    ["<p>the two two five</p>\n<p>eight aa</p>", 2, "<p>the two two five</p>\n<p>eight aa<b></b></p>", 0],
  ],
  [
    "both-joined-one-new-tag",
    "<ul><li>two six a</li><li>five one done. one a</li></ul>",
    "<ul><li>five one done. <br> one a NEWx</li></ul>",
    "<ul><div>five one done. one a NEWx</div></ul>",
  ],
  [
    "both-took-a-heading-out-one-new-tag",
    '<section id="s"><li>seven</li><h2>one eight five done.</h2></section>',
    '<section id="s"><li>seven</li></section>',
    '<section id="s"><h3>seven</h3></section>',
  ],
  [
    "word-out-and-bold-after-heading",
    "<h2>four three eight aab six</h2>\n\n<p>review. aa</p>",
    "<h2>four three eight aab six</h2>\n\n<p>review.</p>",
    "<h2>four three eight aab six</h2>\n\n<p><b>review.</b></p>",
    ["<h2>four three eight aab six</h2>\n\n<p>review.</p>", 2, "<h2>four three eight aab six</h2>\n\n<p><b>review.</b></p>", 0],
  ],
  // (Each keeps their page, and the other's changes are reported: with a fault in tags.ts the first gave "<ul>h2 h2></ul>"
  // in a list, and the second a bold in a bold.)
  [
    "heading-made-with-the-next-paragraph-out-and-the-first-out",
    "<p>one</p>\n<p>two</p>",
    "<h2>one</h2>",
    "<p>two</p>",
    ["<h2>one</h2>", 1, "<p>two</p>", 2],
  ],
  [
    "id-and-bold-and-heading-with-the-same-bold",
    "<p>one</p>",
    '<p id="b"><b>one</b></p>',
    "<h2><b>one</b></h2>",
    ['<p id="b"><b>one</b></p>', 3, "<h2><b>one</b></h2>", 2],
  ],
];

const WORDS = ["one", "two", "three", "four", "five", "done.", "Admin:", "aa", "aab"] as const;
const KINDS = [
  "word-in",
  "word-out",
  "word-changed",
  "letter",
  "bold",
  "break",
  "class",
  "class-off",
  "new-tag",
  "block-in",
  "block-out",
  "block-twice",
  "cut-in-two",
  "joined",
  "swapped",
] as const;
const EditSchema = Schema.Struct({
  kind: Schema.Literals(KINDS),
  block: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  word: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
});
const BalanceSchema = Schema.Struct({
  /** Under the number of cases: that case. Else the page and the edits here. */
  pick: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 199 })),
  blocks: Schema.Array(
    Schema.Struct({
      tag: Schema.Literals(["p", "li", "h2"]),
      cls: Schema.Boolean,
      words: Schema.Array(Schema.Literals(WORDS)).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
    })
  ).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  sep: Schema.Literals(["\n", "", "\n\n"]),
  wrap: Schema.Literals(["", "ul", "section"]),
  ours: Schema.Array(EditSchema).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
  theirs: Schema.Array(EditSchema).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
});
type Balance = typeof BalanceSchema.Type;
type Edit = typeof EditSchema.Type;
type Block = { tag: string; cls?: string; items: { w: string; b?: boolean }[] };

/** Whether each tag of a page closes, in order, and each tag that closes holds its name alone. */
const whole = (page: string) => isBalancedHtml(page) && !/<\/[a-z0-9]*[^a-z0-9>]/i.test(page);

/** The blocks after one edit: each kind leaves every tag whole. */
function edited(was: readonly Block[], e: Edit): Block[] {
  const blocks = was.map((b) => ({ ...b, items: b.items.map((it) => ({ ...it })) }));
  const i = e.block % blocks.length,
    b = blocks[i]!,
    j = e.word % b.items.length;
  switch (e.kind) {
    case "word-in":
      b.items.splice(j, 0, { w: "NEW" });
      break;
    case "word-out":
      if (b.items.length > 1) b.items.splice(j, 1);
      break;
    case "word-changed":
      b.items[j]!.w = "CHANGED";
      break;
    case "letter":
      b.items[j]!.w += "s";
      break;
    case "bold":
      b.items[j]!.b = true;
      break;
    case "break":
      b.items.splice(j, 0, { w: "<br>" });
      break;
    case "class":
      b.cls = "big";
      break;
    case "class-off":
      delete b.cls;
      break;
    case "new-tag":
      b.tag = b.tag == "div" ? "h3" : "div";
      break;
    case "block-in":
      blocks.splice(i, 0, { tag: b.tag, items: [{ w: "NEW" }, { w: "line" }] });
      break;
    case "block-out":
      if (blocks.length > 1) blocks.splice(i, 1);
      break;
    case "block-twice":
      blocks.splice(i, 0, { ...b, items: b.items.map((it) => ({ ...it })) });
      break;
    case "cut-in-two":
      if (b.items.length > 1) blocks.splice(i, 1, { ...b, items: b.items.slice(0, j || 1) }, { ...b, items: b.items.slice(j || 1) });
      break;
    case "joined":
      if (i + 1 < blocks.length) blocks.splice(i, 2, { ...b, items: [...b.items, ...blocks[i + 1]!.items] });
      break;
    case "swapped":
      if (i + 1 < blocks.length) blocks.splice(i, 2, blocks[i + 1]!, b);
      break;
  }
  return blocks;
}

function texts(h: Balance): Texts {
  const fixed = CASES[h.pick];
  if (fixed) return { base: fixed[1], a: fixed[2], b: fixed[3], want: fixed[4] };
  const page = (blocks: readonly Block[]) => {
    const body = blocks
      .map(
        (b) => `<${b.tag}${b.cls ? ` class="${b.cls}"` : ""}>${b.items.map((it) => (it.b ? `<b>${it.w}</b>` : it.w)).join(" ")}</${b.tag}>`
      )
      .join(h.sep);
    return h.wrap ? `<${h.wrap}>${h.sep}${body}${h.sep}</${h.wrap}>` : body;
  };
  const base: Block[] = h.blocks.map((b) => ({ tag: b.tag, ...(b.cls ? { cls: "a" } : {}), items: b.words.map((w) => ({ w })) }));
  return { base: page(base), a: page(h.ours.reduce(edited, base)), b: page(h.theirs.reduce(edited, base)) };
}

defineOracle<Balance, Texts, { broken: string[]; got: readonly (string | number)[] | null }>({
  id: "page.merge-balance",
  owns: ["document/model/changes.ts", "document/model/merge.ts", "document/model/tags.ts"],
  law: {
    id: "merge-keeps-tags-whole",
    statement:
      "Two edits of a page whose tags are whole, each leaving them whole, merge to a page whose tags are whole, by rebaseWithDrops and by rebaseOnce, whichever of the two is current; a change that stays out is reported as dropped.",
    authority: "document/model/merge.ts",
  },
  arbitrary: Arbitrary.schema(BalanceSchema),
  resolve: texts,
  histories: {
    fixedSeeds: [0, 1, 2, 3],
    runs: 150,
    fixed: CASES.map(([name], pick) => ({
      name,
      history: {
        pick,
        blocks: [{ tag: "p" as const, cls: false, words: ["one" as const] }],
        sep: "\n" as const,
        wrap: "" as const,
        ours: [{ kind: "word-in" as const, block: 0, word: 0 }],
        theirs: [{ kind: "letter" as const, block: 0, word: 0 }],
      },
    })),
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: ({ base, a, b, want }, observe) => {
        const broken: string[] = [],
          got: (string | number)[] = [];
        for (const [way, current, incoming] of [
          ["a|b", a, b],
          ["b|a", b, a],
        ] as const) {
          const { changes, dropped } = rebaseWithDrops(base, current, incoming);
          const merged = applyCm(current, changes),
            once = applyCm(current, rebaseOnce(base, current, incoming));
          if (!whole(merged)) broken.push(`rebase ${way}: ${merged}`);
          if (!whole(once)) broken.push(`once ${way}: ${once}`);
          got.push(merged, dropped.length);
        }
        observe("merged", { broken, got: want ? got : null });
      },
    },
  ],
  model: ({ want }) => ({ broken: [], got: want ?? null }),
  check: (_h, trace, expected) =>
    differs("merge-keeps-tags-whole", "merged", trace.find((o) => o.checkpoint === "merged")?.value, expected) ?? pass,
});
