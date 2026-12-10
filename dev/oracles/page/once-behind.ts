// A page that comes back with a base behind both texts (document/model/merge.ts, rebaseOnce): the room stored an edit
// and lost its history before the replica heard so, and both texts have that edit, which the base has not. Afterwards
// each line has the words of the text that both come from, without those that one of the two took out, and with each
// word that one put in: each one time. (Before, of 14,834 random histories of this kind: a word two times in 12%, as
// "NEW0 BOTH BOTH"; a removal undone in 9%, as "BOTH two" for her "BOTH".) One shape is the merge's own rule that two
// people's different text at one place is never one (tests/unit/document/merge.test.ts, "Launch the dog the cat"):
// where each of the two put a word of its own directly at the same side of the word that both have, all of both stays,
// and that word is there two times. Imported by page-merge-tree.oracle.test.ts.
//
// Not held: the order of the words in a line, and the spaces.
//
// Survivors (of the faults planted in `agreedSlice` and `rebaseOnce`, 2026-12-10: 215 of 232 caught, and 3 more
// never end): 14, and none changes a result. A bound one past the end, where nothing is: `i <= side.length`,
// `ce <= c.length` (2). `j >= i` for the next kept sign after a line end that is not kept: the line end itself is
// not one (1). `first <= back[i]`: the line end is then set to itself (1). `?? -1` taken away at three places and
// `?? []` at one: no unit is at "undefined", and the list diff always answers without a limit of edits (4).
// `return undefined` for `return false` (1). In `same` and where a word that both put in is written, `<=` for `<`
// or the other way: with two words of one length, the two are the same word (2). The three early answers of
// rebaseOnce (a text that is the base, or the two the same): the long way gives the same change (3).

import { Text } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import { rebaseOnce } from "../../../document/model/merge.ts";
import { defineOracle, differs, pass } from "../index.ts";

const POOL = "one two three four five six seven eight nine ten eleven twelve".split(" ");
const Edit = Schema.Struct({
  kind: Schema.Literals(["add", "drop", "change"]),
  line: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  word: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
});
const BehindSchema = Schema.Struct({
  /** How many words each line has. */
  lines: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 4 }))).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  /** The edit that both have, and the base has not. */
  both: Edit,
  hers: Schema.Array(Edit).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
  agents: Schema.Array(Edit).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
});
type Behind = typeof BehindSchema.Type;
type Lines = string[][];

const page = (lines: Lines) => lines.map((words) => `<p>${words.join(" ")}</p>\n`).join("");

/** The base, the text that both come from, hers and the agent's; and the words that one of the two took out. */
function texts(h: Behind) {
  let next = 0;
  const base: Lines = h.lines.map((n) => POOL.slice(next, (next += n)));
  const gone = new Set<string>();
  /** A text with one edit more. The word that both have stays in both: no edit takes it out. */
  const edit = (lines: Lines, op: Behind["both"], word: string): Lines => {
    const out = lines.map((l) => [...l]);
    const l = out[op.line % out.length]!;
    const at = op.word % l.length;
    if (op.kind == "add") l.splice(op.word % (l.length + 1), 0, word);
    else if (l[at] != "BOTH" && (op.kind == "change" || l.length > 1))
      gone.add(l.splice(at, 1, ...(op.kind == "change" ? [word] : []))[0]!);
    return out;
  };
  const shared = edit(base, h.both, "BOTH");
  gone.clear();
  const current = h.hers.reduce((lines, op, n) => edit(lines, op, `HERS${n}`), shared);
  const incoming = h.agents.reduce((lines, op, n) => edit(lines, op, `NEW${n}`), shared);
  // Whether each put a word of its own directly at one side of the word that both have.
  const line = shared.findIndex((l) => l.includes("BOTH"));
  const own = (l: string[], mark: string) => [-1, 1].map((side) => !!l[l.indexOf("BOTH") + side]?.startsWith(mark));
  const sides = line < 0 ? [] : [own(current[line]!, "HERS"), own(incoming[line]!, "NEW")];
  const apart = line >= 0 && [0, 1].some((side) => sides[0]![side] && sides[1]![side]);
  return { base, shared, current, incoming, gone, apart, line };
}

/** The words of each line, in the order of the letters. */
const seen = (text: string): Lines =>
  text
    .split("\n")
    .filter(Boolean)
    .map((l) => (/^<p>(.*)<\/p>$/.exec(l)?.[1] ?? `?${l}`).split(/\s+/).filter(Boolean).sort());

const edits = (both: Behind["both"], hers: Behind["hers"], agents: Behind["agents"], lines = [2]) => ({ lines, both, hers, agents });

defineOracle<Behind, Behind, { once: Lines }>({
  id: "page.once-behind",
  owns: ["document/model/merge.ts"],
  law: {
    id: "a-base-behind-both-keeps-each-word-one-time",
    statement:
      "A page that comes back with a base that is behind both texts by one edit that both have: each line has the words of the text that both come from, without those that one of the two took out, and with each word that one of them put in, each one time. Where each of the two put a word of its own at the same side of the word that both have, with no word between that both kept, the two are two people's texts: all of both stays, and that word is there two times.",
    authority: "document/model/merge.ts",
  },
  arbitrary: Arbitrary.schema(BehindSchema),
  histories: {
    fixedSeeds: [0, 1, 2, 3],
    runs: 250,
    fixed: [
      // "BOTH one two": hers "BOTH one", the agent's "BOTH one NEW0 two".
      {
        name: "a-word-both-put-in-her-word-taken-out-and-the-agents-word-before-it",
        history: edits({ kind: "add", line: 0, word: 0 }, [{ kind: "drop", line: 0, word: 2 }], [{ kind: "add", line: 0, word: 2 }]),
      },
      // "one BOTH": hers "HERS0 BOTH", the agent's "one BOTH NEW0". (Before: "HERS0 BOTH BOTH NEW0".)
      {
        name: "her-word-before-the-word-both-have-and-the-agents-after-it",
        history: edits({ kind: "change", line: 0, word: 1 }, [{ kind: "change", line: 0, word: 0 }], [{ kind: "add", line: 0, word: 2 }]),
      },
      // "one BOTH two": hers "one BOTH", the agent's "NEW0 BOTH two". (Before: "NEW0 BOTH BOTH".)
      {
        name: "she-takes-out-the-word-after-the-word-both-have-and-the-agent-changes-the-one-before",
        history: edits({ kind: "add", line: 0, word: 1 }, [{ kind: "drop", line: 0, word: 2 }], [{ kind: "change", line: 0, word: 0 }]),
      },
      // "BOTH one two": hers "BOTH", the agent's "BOTH two". (Before: "BOTH two", her removal of "two" undone.)
      {
        name: "she-takes-out-both-words-after-the-word-both-have-and-the-agent-one",
        history: edits(
          { kind: "add", line: 0, word: 0 },
          [
            { kind: "drop", line: 0, word: 1 },
            { kind: "drop", line: 0, word: 1 },
          ],
          [{ kind: "drop", line: 0, word: 1 }]
        ),
      },
      // Both took "two" out: "one three". Hers "HERS0 three", the agent's "NEW0 one three".
      {
        name: "a-word-both-took-out-and-each-a-change-beside-it",
        history: edits(
          { kind: "drop", line: 0, word: 1 },
          [{ kind: "change", line: 0, word: 0 }],
          [{ kind: "add", line: 0, word: 0 }],
          [3]
        ),
      },
      // Two people's texts: "one two BOTH", hers "one two BOTH HERS0", the agent's "one two BOTH NEW0": "BOTH HERS0 BOTH NEW0".
      {
        name: "each-puts-a-word-of-its-own-after-the-word-both-have",
        history: edits({ kind: "add", line: 0, word: 2 }, [{ kind: "add", line: 0, word: 3 }], [{ kind: "add", line: 0, word: 3 }]),
      },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const t = texts(h);
        const [base, current, incoming] = [page(t.base), page(t.current), page(t.incoming)];
        observe("merged", {
          once: seen(
            rebaseOnce(base, current, incoming)
              .apply(Text.of(current.split("\n")))
              .toString()
          ),
        });
      },
    },
  ],
  model: (h) => {
    const t = texts(h);
    return {
      once: t.shared.map((_, n) =>
        [...new Set([...t.current[n]!, ...t.incoming[n]!]), ...(t.apart && n == t.line ? ["BOTH"] : [])]
          .filter((w) => !t.gone.has(w))
          .sort()
      ),
    };
  },
  check: (_h, trace, expected) =>
    differs("a-base-behind-both-keeps-each-word-one-time", "merged", trace.find((o) => o.checkpoint === "merged")?.value, expected) ?? pass,
});

/** The same merge with the texts as they are: `text` is `current` with what `incoming` changed. */
const EXACT = {
  // The room stored a part of what the replica typed, and the replica typed on, also in the word: the longer form stays.
  "the-replica-typed-on-in-a-word-that-the-room-has": {
    base: "<h1>Launch</h1>\n",
    current: "<h1>Launch not</h1>\n",
    incoming: "<h1>Launch notes, short</h1>\n",
    text: "<h1>Launch notes, short</h1>\n",
  },
  "the-room-has-more-letters-of-a-word-than-the-replica": {
    base: "<h1>Launch</h1>\n",
    current: "<h1>Launch notes</h1>\n",
    incoming: "<h1>Launch not</h1>\n",
    text: "<h1>Launch notes</h1>\n",
  },
  // With nothing that both put in, the base is as it was: her second space is her change, and stays.
  "her-second-space-beside-the-agents-word": {
    base: "<p>one two</p>\n",
    current: "<p>one  two</p>\n",
    incoming: "<p>one two NEW</p>\n",
    text: "<p>one  two NEW</p>\n",
  },
  // The spaces after a word are those of the text that has the next word after it: one space, not two, where the
  // other took the word out.
  "a-word-both-put-in-after-a-sentence-that-the-agent-took-out": {
    base: "<p>x one.</p>\n",
    current: "<p>x one. BOTH</p>\n",
    incoming: "<p>x BOTH NEW</p>\n",
    text: "<p>x BOTH NEW</p>\n",
  },
  "a-word-both-put-in-after-a-sentence-that-she-took-out": {
    base: "<p>x one.</p>\n",
    current: "<p>x BOTH HERS</p>\n",
    incoming: "<p>x one. BOTH</p>\n",
    text: "<p>x BOTH HERS</p>\n",
  },
  "a-sentence-both-put-in-and-the-agents-after-it": {
    base: "<p>A page.</p>\n",
    current: "<p>A page. Stored.</p>\n",
    incoming: "<p>A page. Stored. More.</p>\n",
    text: "<p>A page. Stored. More.</p>\n",
  },
  // Two people's different text at one place is never one: all of both stays.
  "two-peoples-texts-that-start-with-the-same-word": {
    base: "<h1>Launch</h1>\n",
    current: "<h1>Launch the dog</h1>\n",
    incoming: "<h1>Launch the cat</h1>\n",
    text: "<h1>Launch the dog the cat</h1>\n",
  },
  // A word that both put in a line, and each a word of its own in the next.
  "a-word-both-put-in-one-line-and-each-a-word-in-the-next": {
    base: "<p>one</p>\n<p>two</p>\n",
    current: "<p>one BOTH</p>\n<p>two HERS</p>\n",
    incoming: "<p>one BOTH</p>\n<p>NEW two</p>\n",
    text: "<p>one BOTH</p>\n<p>NEW two HERS</p>\n",
  },
  "her-second-space-and-the-agents-word-before-it": {
    base: "<p>one two</p>\n",
    current: "<p>one  two</p>\n",
    incoming: "<p>NEW one two</p>\n",
    text: "<p>NEW one  two</p>\n",
  },
  "her-second-space-and-a-word-both-put-in": {
    base: "<p>one two</p>\n",
    current: "<p>one  two BOTH</p>\n",
    incoming: "<p>one two BOTH NEW</p>\n",
    text: "<p>one  two BOTH NEW</p>\n",
  },
  // The two name one change at two words of a line: she at the word she took out, the agent at the start.
  "a-word-both-put-in-before-the-word-she-took-out-and-the-agents-at-the-start": {
    base: "<p>one two</p>\n",
    current: "<p>one BOTH</p>\n",
    incoming: "<p>NEW BOTH two</p>\n",
    text: "<p>NEW BOTH</p>\n",
  },
  // At the end of the text the two changes are at one place, with no letter between them.
  "a-line-both-put-in-at-the-end-and-the-agents-after-it": {
    base: "<p>one</p>\n",
    current: "<p>one</p>\n<p>BOTH</p>\n",
    incoming: "<p>one</p>\n<p>BOTH</p>\n<p>NEW</p>\n",
    text: "<p>one</p>\n<p>BOTH</p>\n<p>NEW</p>\n",
  },
  "a-text-with-no-line-end": { base: "one", current: "one BOTH", incoming: "one BOTH NEW", text: "one BOTH NEW" },
  // One word that each put at another place is two people's: only the words of one place are asked.
  "the-same-word-after-another-word-of-the-line-hers-later": {
    base: "<p>one two three</p>\n",
    current: "<p>one two W three</p>\n",
    incoming: "<p>NEW one W two three</p>\n",
    text: "<p>NEW one W two W three</p>\n",
  },
  "the-same-word-after-another-word-of-the-line-the-agents-later": {
    base: "<p>one two three</p>\n",
    current: "<p>NEW one W two three</p>\n",
    incoming: "<p>one two W three</p>\n",
    text: "<p>NEW one W two W three</p>\n",
  },
  // What both took out is out of the base: a paragraph, and a word.
  "a-paragraph-both-took-out-and-each-a-change-in-the-next": {
    base: "<p>one two three</p>\n<p>four five</p>\n",
    current: "<p>five</p>\n",
    incoming: "<p>NEW</p>\n",
    text: "<p>NEW</p>\n",
  },
  "a-paragraph-both-took-out-her-new-one-and-the-agents-word-out": {
    base: "<p>one two</p>\n<p>three four</p>\n",
    current: "<p>three four</p>\n<p>HERS</p>\n",
    incoming: "<p>four</p>\n",
    text: "<p>four</p>\n<p>HERS</p>\n",
  },
  // A paragraph that both put in is one, also where one of the two took out the paragraph beside it.
  "a-paragraph-both-put-in-at-the-end-she-took-out-the-two-before-and-the-agent-one": {
    base: "<p>one two</p>\n<p>three four</p>\n",
    current: "<p>BOTH BOTH</p>\n",
    incoming: "<p>three four</p>\n<p>BOTH BOTH</p>\n",
    text: "<p>BOTH BOTH</p>\n",
  },
  "a-paragraph-both-put-in-she-took-out-one-before-and-the-agent-changed-a-word-there": {
    base: "<p>one two three four</p>\n<p>five six</p>\n",
    current: "<p>five six</p>\n<p>BOTH BOTH</p>\n",
    incoming: "<p>five NEW</p>\n<p>BOTH BOTH</p>\n",
    text: "<p>five NEW</p>\n<p>BOTH BOTH</p>\n",
  },
  "a-paragraph-both-put-in-her-word-before-it-and-the-agents-paragraph-after-it": {
    base: "<p>one two</p>\n",
    current: "<p>one HERS two</p>\n<p>BOTH BOTH</p>\n",
    incoming: "<p>one two</p>\n<p>BOTH BOTH</p>\n<p>NEW NEW</p>\n",
    text: "<p>one HERS two</p>\n<p>BOTH BOTH</p>\n<p>NEW NEW</p>\n",
  },
  "a-paragraph-both-put-in-with-the-agents-word-and-her-word-in-the-next": {
    base: "<p>one two</p>\n",
    current: "<p>BOTH BOTH</p>\n<p>one two HERS</p>\n",
    incoming: "<p>BOTH BOTH NEW</p>\n<p>one two</p>\n",
    text: "<p>BOTH BOTH NEW</p>\n<p>one two HERS</p>\n",
  },
  "a-paragraph-both-put-in-at-the-start-she-took-out-the-next-and-the-agent-a-word-of-it": {
    base: "<p>one two</p>\n",
    current: "<p>BOTH BOTH</p>\n",
    incoming: "<p>BOTH BOTH</p>\n<p>one</p>\n",
    text: "<p>BOTH BOTH</p>\n",
  },
  // Two new paragraphs have the same tags: tags alone are no text that both put in.
  "a-word-both-took-out-and-each-a-new-paragraph": {
    base: "<p>one two three</p>\n",
    current: "<p>HERS HERS</p>\n<p>one three</p>\n",
    incoming: "<p>one three</p>\n<p>NEW NEW</p>\n",
    text: "<p>HERS HERS</p>\n<p>one three</p>\n<p>NEW NEW</p>\n",
  },
  // A word that she typed in is not out, where the agent put another for it: its letter goes on the agent's word.
  "her-word-with-a-letter-more-and-the-agents-other-word": {
    base: "<p>cat</p>\n",
    current: "<p>cats</p>\n",
    incoming: "<p>dog</p>\n",
    text: "<p>dogs</p>\n",
  },
  // Letters before a word make another word: no word that one of the two typed on.
  "two-new-paragraphs-with-the-end-of-one-word-as-the-others-word": {
    base: "<p>first</p>\n<p>keep</p>",
    current: "<p>keep</p>\n<p>c</p>",
    incoming: "<p>first</p>\n<p>keep</p>\n<p>inc</p>",
    text: "<p>keep</p>\n<p>c</p>\n<p>inc</p>",
  },
  "letters-in-the-middle-of-words-that-the-room-has": {
    base: "<h1>Launch</h1>\n",
    current: "<h1>Launch nots, shrt</h1>\n",
    incoming: "<h1>Launch notes, short</h1>\n",
    text: "<h1>Launch notes, short</h1>\n",
  },
  // A paragraph that both put in or took out, with a change of one of the two in it or beside it: the two name its
  // line ends alike.
  "a-paragraph-both-put-in-with-her-word-and-the-agents-word-in-the-one-before": {
    base: "<p>one two</p>\n",
    current: "<p>one two</p>\n<p>BOTH BOTH HERS</p>\n",
    incoming: "<p>one NEW two</p>\n<p>BOTH BOTH</p>\n",
    text: "<p>one NEW two</p>\n<p>BOTH BOTH HERS</p>\n",
  },
  "a-paragraph-both-put-in-between-two-that-each-changed": {
    base: "<p>one</p>\n<p>two</p>\n",
    current: "<p>one HERS</p>\n<p>BOTH BOTH</p>\n<p>two</p>\n",
    incoming: "<p>one</p>\n<p>BOTH BOTH</p>\n<p>NEW two</p>\n",
    text: "<p>one HERS</p>\n<p>BOTH BOTH</p>\n<p>NEW two</p>\n",
  },
  "a-paragraph-both-put-in-her-new-one-before-and-the-agents-after": {
    base: "<p>one two</p>\n",
    current: "<p>HERS</p>\n<p>one two</p>\n<p>BOTH BOTH</p>\n",
    incoming: "<p>one two</p>\n<p>BOTH BOTH</p>\n<p>NEW</p>\n",
    text: "<p>HERS</p>\n<p>one two</p>\n<p>BOTH BOTH</p>\n<p>NEW</p>\n",
  },
  "the-middle-paragraph-both-took-out-and-each-a-word-beside-it": {
    base: "<p>one</p>\n<p>two</p>\n<p>three</p>\n",
    current: "<p>one</p>\n<p>three HERS</p>\n",
    incoming: "<p>one NEW</p>\n<p>three</p>\n",
    text: "<p>one NEW</p>\n<p>three HERS</p>\n",
  },
  "the-middle-paragraph-both-took-out-and-each-a-word-in-the-last": {
    base: "<p>one two</p>\n<p>three</p>\n<p>four</p>\n",
    current: "<p>one two</p>\n<p>four HERS</p>\n",
    incoming: "<p>one two</p>\n<p>NEW four</p>\n",
    text: "<p>one two</p>\n<p>NEW four HERS</p>\n",
  },
  "the-middle-paragraph-both-took-out-her-word-in-the-last-and-the-agents-word-out-of-it": {
    base: "<p>one</p>\n<p>two</p>\n<p>three four</p>\n",
    current: "<p>one</p>\n<p>three four HERS</p>\n",
    incoming: "<p>one</p>\n<p>three</p>\n",
    text: "<p>one</p>\n<p>three HERS</p>\n",
  },
  "the-middle-paragraph-both-took-out-she-the-last-too-and-the-agents-word-in-the-first": {
    base: "<p>one</p>\n<p>two</p>\n<p>three</p>\n",
    current: "<p>one</p>\n",
    incoming: "<p>one NEW</p>\n<p>three</p>\n",
    text: "<p>one NEW</p>\n",
  },
  "the-first-paragraph-both-took-out-and-each-a-word-in-the-next": {
    base: "<p>one</p>\n<p>two three</p>\n",
    current: "<p>two HERS three</p>\n",
    incoming: "<p>two three NEW</p>\n",
    text: "<p>two HERS three NEW</p>\n",
  },
  "the-first-paragraph-both-took-out-and-each-a-new-one": {
    base: "<p>one two</p>\n<p>three</p>\n",
    current: "<p>three</p>\n<p>HERS</p>\n",
    incoming: "<p>NEW</p>\n<p>three</p>\n",
    text: "<p>NEW</p>\n<p>three</p>\n<p>HERS</p>\n",
  },
  "the-last-paragraph-both-took-out-her-word-out-and-the-agents-word-in": {
    base: "<p>one two</p>\n<p>three four</p>\n",
    current: "<p>two</p>\n",
    incoming: "<p>one two NEW</p>\n",
    text: "<p>two NEW</p>\n",
  },
  "the-last-paragraph-both-took-out-and-each-another-thing-out": {
    base: "<p>one two</p>\n<p>three</p>\n<p>four five six</p>\n",
    current: "<p>one</p>\n<p>three</p>\n",
    incoming: "<p>one</p>\n",
    text: "<p>one</p>\n",
  },
  // The word in its shorter form goes in, and the letters more are the change of the one who typed them.
  "a-word-both-put-for-another-and-the-agent-typed-on": {
    base: "<p>one</p>\n",
    current: "<p>BOT</p>\n",
    incoming: "<p>BOTH</p>\n",
    text: "<p>BOTH</p>\n",
  },
  "a-paragraph-both-put-in-with-the-agents-word-and-its-other-word-for-the-one-before": {
    base: "<p>one</p>\n",
    current: "<p>one</p>\n<p>BOTH</p>\n",
    incoming: "<p>NEW</p>\n<p>BOTH NEW1</p>\n",
    text: "<p>NEW</p>\n<p>BOTH NEW1</p>\n",
  },
  "a-paragraph-both-put-in-with-the-agents-word-and-her-other-word-for-the-one-before": {
    base: "<p>one</p>\n",
    current: "<p>HERS</p>\n<p>BOTH BOTH</p>\n",
    incoming: "<p>one</p>\n<p>BOTH BOTH NEW</p>\n",
    text: "<p>HERS</p>\n<p>BOTH BOTH NEW</p>\n",
  },
  "the-middle-paragraph-both-took-out-her-word-out-of-the-first-and-the-agent-all-of-it": {
    base: "<p>one two</p>\n<p>three four</p>\n<p>five</p>\n",
    current: "<p>one</p>\n<p>five</p>\n",
    incoming: "<p>five</p>\n",
    text: "<p>five</p>\n",
  },
  "the-last-paragraph-both-took-out-her-word-out-and-the-agents-new-paragraph": {
    base: "<p>one two</p>\n<p>three</p>\n",
    current: "<p>one</p>\n",
    incoming: "<p>one two</p>\n<p>NEW</p>\n",
    text: "<p>one</p>\n<p>NEW</p>\n",
  },
  "the-middle-paragraph-both-took-out-her-other-word-in-it-and-the-agent-the-first-out": {
    base: "<p>one</p>\n<p>two</p>\n<p>three</p>\n",
    current: "<p>one</p>\n<p>HERS</p>\n",
    incoming: "<p>three</p>\n",
    text: "<p>HERS</p>\n",
  },
  // Where the base's word is out, the word before the one that both put in keeps one space, and no word is two as one.
  "a-word-both-put-for-another-with-her-word-before-it": {
    base: "<p>one</p>\n",
    current: "<p>one HERS BOTH</p>\n",
    incoming: "<p>BOTH</p>\n",
    text: "<p>HERS BOTH</p>\n",
  },
  "a-word-both-put-for-another-with-the-agents-words-around-it": {
    base: "<p>one</p>\n",
    current: "<p>BOTH</p>\n",
    incoming: "<p>one NEW BOTH NEW1</p>\n",
    text: "<p>NEW BOTH NEW1</p>\n",
  },
  // Two new paragraphs at one place, with no change that both have: all of both stays, in whole lines.
  "two-new-paragraphs-before-the-one-of-the-base": {
    base: "<p>one</p>\n",
    current: "<p>HERS</p>\n<p>one</p>\n",
    incoming: "<p>NEW NEWb</p>\n<p>one</p>\n",
    text: "<p>HERS</p>\n<p>NEW NEWb</p>\n<p>one</p>\n",
  },
  "a-paragraph-both-put-in-she-took-out-the-one-before-and-the-agents-word-in-the-next": {
    base: "<p>one</p>\n<p>two</p>\n",
    current: "<p>BOTH BOTHb</p>\n<p>two</p>\n",
    incoming: "<p>one</p>\n<p>BOTH BOTHb</p>\n<p>NEW two</p>\n",
    text: "<p>BOTH BOTHb</p>\n<p>NEW two</p>\n",
  },
  "the-middle-paragraph-both-took-out-her-word-out-of-the-last-and-the-agents-new-paragraph": {
    base: "<p>one</p>\n<p>two three</p>\n<p>four five</p>\n",
    current: "<p>one</p>\n<p>five</p>\n",
    incoming: "<p>one</p>\n<p>NEW NEWb</p>\n<p>four five</p>\n",
    text: "<p>one</p>\n<p>NEW NEWb</p>\n<p>five</p>\n",
  },
  // The same in a text of plain lines, where a line ends after a word.
  "plain-lines-a-word-both-took-out-and-she-one-more": {
    base: "one two three\n",
    current: "one\n",
    incoming: "one two\n",
    text: "one\n",
  },
  "plain-lines-she-took-out-the-first-and-the-agent-changed-the-second": {
    base: "one\ntwo\n",
    current: "two\n",
    incoming: "one\nNEW\n",
    text: "NEW\n",
  },
  "plain-lines-a-word-both-put-in-she-took-out-the-first-line-and-the-agent-the-word-before": {
    base: "one\ntwo\n",
    current: "two BOTH\n",
    incoming: "one\nBOTH\n",
    text: "BOTH\n",
  },
  // Lines of one letter and empty lines: a line end stands directly beside the next one, or the text's start.
  "an-empty-line-the-agent-took-out-and-her-letter-in-the-other": {
    base: "\n\na\n",
    current: "H\n\n",
    incoming: "\n",
    text: "H\n",
  },
  "a-line-she-took-out-and-one-the-agent-made-empty": {
    base: "a\nb\n",
    current: "a\n",
    incoming: "\nb\n",
    text: "\n",
  },
  "an-empty-first-line-she-took-out-and-the-agents-letter-in-the-next": {
    base: "\na\n",
    current: "a\n",
    incoming: "\nN\n",
    text: "N\n",
  },
  "a-line-she-made-empty-and-the-agents-letter-out-of-the-first": {
    base: "a b\nc\n",
    current: "a b\n\n",
    incoming: "a\n",
    text: "a\n\n",
  },
  "the-first-letter-the-agents-for-it-and-the-last-out-in-hers": {
    base: "a b\n",
    current: "a Q\n",
    incoming: "N Q b\n",
    text: "N Q\n",
  },
  "the-only-letter-hers-for-it-and-the-agents-after-it": {
    base: "a\n",
    current: "Q H\n",
    incoming: "Q a N\n",
    text: "Q H N\n",
  },
  "the-only-letter-hers-for-it-and-the-agents-empty-line-after": {
    base: "a\n",
    current: "Q H\n",
    incoming: "Q\n\n",
    text: "Q H\n\n",
  },
} as const;
type Exact = keyof typeof EXACT;
const EXACT_NAMES = Object.keys(EXACT) as [Exact, ...Exact[]];

defineOracle<{ name: Exact }, { name: Exact }, { once: string }>({
  id: "page.once-exact",
  owns: ["document/model/merge.ts"],
  law: {
    id: "a-page-that-comes-back-merges-these-texts-so",
    statement:
      "A page that comes back: a word that one of the two typed on in stays in its longer form; a change of spaces alone is the change of the one who made it; the spaces around a word that both put in are one text's, not both's; a change that the two name at two words of a line, or at the end of the text, is one; two people's texts that start with the same word both stay whole, and so does one word that each put at another place.",
    authority: "document/model/merge.ts",
  },
  arbitrary: Arbitrary.schema(Schema.Struct({ name: Schema.Literals(EXACT_NAMES) })),
  histories: { fixedSeeds: [0], runs: 4, fixed: EXACT_NAMES.map((name) => ({ name, history: { name } })) },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const { base, current, incoming } = EXACT[h.name];
        observe("merged", {
          once: rebaseOnce(base, current, incoming)
            .apply(Text.of(current.split("\n")))
            .toString(),
        });
      },
    },
  ],
  model: (h) => ({ once: EXACT[h.name].text }),
  check: (_h, trace, expected) =>
    differs("a-page-that-comes-back-merges-these-texts-so", "merged", trace.find((o) => o.checkpoint === "merged")?.value, expected) ??
    pass,
});
