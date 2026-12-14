// A rewrite of several lines beside a person's one change (document/model/merge.ts: rebaseWithDrops with withShared,
// as an agent's write and the bridge merge; rebaseWithDrops alone, as a file that arrives whole in the room; and
// rebaseOnce, as a page that comes back). An agent changes words in two lines or more of a page while a person types
// one word, takes one out, or puts hers for one. Afterwards her word is there one time, in her line; every word is a
// word of hers or the agent's (no two made one: before, "one two" with her "two" and the agent's "NEW two" gave
// "NEWtwo", and her word typed where the agent took words out stood against its neighbour, "NEWHERS"); the word that
// she took out is not there (before, the word diff read "one two" made "NEW one" as two words changed in their
// places, with the space between them kept, and began in the middle of a word where two words start or end alike:
// her "one" came back; shared/diff.ts, diffWords); the rest is the agent's text (before, a page that came back had a
// word again that the agent took out beside the one that she took out: "two three four", her "two four" and the
// agent's "two" gave "two four"); and a line that the agent left alone is hers. Imported by
// merge-tree-laws.ts.
//
// Not held: where in a line that both changed her word stands, and the spaces (a second space, or one before "</p>",
// can stay where both took words out). For a page that comes back, not yet: that the word she took out stays out, and
// the rest of the line where she put her word for one (`notYet`).
//
// Survivors (of the faults planted in `apart`, 2026-12-10): `own[at + 1]` for `own[at - 1]` where a side's seam is
// found (1): it loses a side's mark at the start of a word, where the other side's seam is marked too. Two more
// planted faults never end, and the run's time limit stops them. In the line of `agreedSlice` that says
// what stands where the two differ, one fault by hand survives (the merger's): `was` for `theirs`, the base's whole
// text for what she left of it. In 113,866 random histories it changes 10 results, all with a base behind both, and
// in each only which of two new words comes first ("three NEW HERS" or "three HERS NEW"), which no law holds.
// Of the faults planted where `diff` begins its word diff from whole words (4): the two bounds `start > lo` and
// `end < hi`, as `>=`, `<=` and `||` (3): the bounds are at a line's end or the text's, where no word goes on, so the
// loop stops there with or without them; and `from <= to` for `from < to` (1): a text only put in is then diffed by
// words too, and the trim after it gives the same change. In diffWords (shared/diff.ts), of 29: a word that is the
// same in both always given with its spaces as a change (1): the same spaces out and in are no change.

import { Text } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import { changesBetween } from "../../../document/model/changes.ts";
import { rebaseOnce, rebaseWithDrops, withShared } from "../../../document/model/merge.ts";
import { defineOracle, differs, pass } from "../index.ts";

const POOL =
  "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty tens dozen score gross many".split(
    " "
  );
const RewriteSchema = Schema.Struct({
  /** How many words each line has. */
  lines: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 }))).check(Schema.isMinLength(2), Schema.isMaxLength(5)),
  agent: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(["change", "drop", "add"]),
      line: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
      word: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
    })
  ).check(Schema.isMinLength(2), Schema.isMaxLength(5)),
  person: Schema.Struct({
    kind: Schema.Literals(["types", "takes-out", "changes"]),
    line: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
    word: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
  }),
});
type Rewrite = typeof RewriteSchema.Type;
/**
 * What a merged page is: its lines, her word, the words that are nobody's, how many times the word that she took out
 * is there, the rest, and her line where it is hers alone. (null: not held.)
 */
type Seen = {
  lines: number;
  hers: number;
  hersLine: number;
  strangers: string[];
  out: number | null;
  rest: string[][] | null;
  own: string[] | null;
};

const page = (lines: string[][]) => lines.map((words) => `<p>${words.join(" ")}</p>\n`).join("");

/** The page before, with her change, and with the agent's; her line, the word she took out, and whether the agent changed her line. */
function texts(h: Rewrite) {
  let next = 0;
  const base = h.lines.map((n) => POOL.slice(next, (next += n)));
  const agent = base.map((l) => [...l]);
  const touched = new Set<number>();
  h.agent.forEach((op, t) => {
    const i = op.line % agent.length,
      l = agent[i]!;
    if (op.kind == "drop" && l.length < 2) return;
    if (op.kind == "add") l.splice(op.word % (l.length + 1), 0, `NEW${t}`);
    else l.splice(op.word % l.length, 1, ...(op.kind == "change" ? [`NEW${t}`] : []));
    touched.add(i);
  });
  const at = h.person.line % base.length;
  const person = base.map((l) => [...l]);
  // (She takes a word out, or puts hers for it; the last word of a line she only changes.)
  const takes = h.person.kind == "changes" || (h.person.kind == "takes-out" && person[at]!.length > 1);
  const out = takes ? person[at]!.splice(h.person.word % person[at]!.length, 1, ...(h.person.kind == "changes" ? ["HERS"] : []))[0]! : null;
  if (!takes) person[at]!.splice(h.person.word % (person[at]!.length + 1), 0, "HERS");
  return { base, agent, person, at, out, alone: !touched.has(at) };
}

function seen(h: Rewrite, text: string): Seen {
  const t = texts(h);
  const lines = text
    .split("\n")
    .filter(Boolean)
    .map((l) => (/^<p>(.*)<\/p>$/.exec(l)?.[1] ?? `?${l}`).split(/\s+/).filter(Boolean));
  const theirs = new Set([...t.base.flat(), ...t.agent.flat(), "HERS"]);
  return {
    lines: lines.length,
    hers: lines.flat().filter((w) => w == "HERS").length,
    hersLine: lines.findIndex((l) => l.includes("HERS")),
    strangers: lines.flat().filter((w) => !theirs.has(w)),
    out: lines.flat().filter((w) => w == t.out).length,
    rest: lines.map((l) => l.filter((w) => w != "HERS" && w != t.out)),
    own: t.alone ? (lines[t.at] ?? []) : null,
  };
}

/**
 * What a page that comes back does not hold yet: the word that she took out may be there again where the agent
 * changed the words beside it, and a word that the agent took out beside the one that she put hers for.
 */
const notYet = (h: Rewrite) => ({ out: null, ...(h.person.kind == "changes" ? { rest: null } : {}) });

const applied = (current: string, changes: { apply: (doc: Text) => Text }) => changes.apply(Text.of(current.split("\n"))).toString();

defineOracle<Rewrite, Rewrite, { write: Seen; whole: Seen; once: Seen; dropped: number; plain: boolean }>({
  id: "page.rewrite-keeps",
  owns: ["document/model/changes.ts", "document/model/merge.ts"],
  law: {
    id: "rewrite-of-lines-beside-one-change",
    statement:
      "An agent's rewrite of words in several lines, merged with a person's one word typed, taken out or put for another since: her typed word is there one time, in her line; every word is hers or the agent's, and no two are made one; the word that she took out is not there (by an agent's write and by a file that arrives whole); the other words are the agent's text; a line that the agent left alone is hers; no change is refused; and where no two words were made one, the changes are the one side's over the other's, as they are. The same by an agent's write, by a file that arrives whole, and by a page that comes back.",
    authority: "document/model/merge.ts",
  },
  arbitrary: Arbitrary.schema(RewriteSchema),
  histories: {
    fixedSeeds: [0, 1, 2, 3],
    runs: 250,
    fixed: [
      {
        name: "she-takes-out-the-word-that-the-agent-changes",
        history: {
          lines: [2, 2],
          agent: [
            { kind: "change", line: 0, word: 0 },
            { kind: "add", line: 1, word: 0 },
          ],
          person: { kind: "takes-out", line: 0, word: 0 },
        },
      },
      {
        name: "she-types-where-the-agent-takes-the-words-out",
        history: {
          lines: [2, 2],
          agent: [
            { kind: "change", line: 0, word: 0 },
            { kind: "drop", line: 0, word: 1 },
            { kind: "change", line: 1, word: 1 },
          ],
          person: { kind: "types", line: 0, word: 1 },
        },
      },
      {
        name: "she-types-before-the-last-word-that-the-agent-takes-out",
        history: {
          lines: [2, 5],
          agent: [
            { kind: "drop", line: 0, word: 1 },
            { kind: "drop", line: 1, word: 4 },
          ],
          person: { kind: "types", line: 1, word: 4 },
        },
      },
      {
        name: "she-takes-out-the-word-before-two-that-the-agent-puts-in",
        history: {
          lines: [3, 3],
          agent: [
            { kind: "add", line: 0, word: 0 },
            { kind: "change", line: 0, word: 1 },
            { kind: "drop", line: 1, word: 1 },
          ],
          person: { kind: "takes-out", line: 0, word: 0 },
        },
      },
      {
        name: "she-takes-out-the-last-word-that-the-agent-changes",
        history: {
          lines: [2, 2],
          agent: [
            { kind: "change", line: 0, word: 1 },
            { kind: "add", line: 1, word: 0 },
          ],
          person: { kind: "takes-out", line: 0, word: 1 },
        },
      },
      {
        name: "she-takes-out-a-word-and-the-agent-that-word-and-the-next",
        history: {
          lines: [1, 3],
          agent: [
            { kind: "drop", line: 1, word: 1 },
            { kind: "drop", line: 1, word: 1 },
          ],
          person: { kind: "takes-out", line: 1, word: 1 },
        },
      },
      // (Before, the word diff began in the middle of a word, "two" and "three" share their "t": the agent's change
      // read as "two three" made "three NEW", and her "three" came back.)
      {
        name: "she-takes-out-a-word-and-the-agent-the-word-before-it-with-a-new-one-after",
        history: {
          lines: [4, 2],
          agent: [
            { kind: "drop", line: 0, word: 1 },
            { kind: "add", line: 0, word: 2 },
          ],
          person: { kind: "takes-out", line: 0, word: 2 },
        },
      },
      // (Before, the word diff kept the space between two words and read both as changed in their places: "one two"
      // to "NEW one" was "one" made "NEW" and "two" made "one", and her "one" came back.)
      {
        name: "she-takes-out-the-first-word-and-the-agent-the-second-with-a-new-one-before",
        history: {
          lines: [2, 2],
          agent: [
            { kind: "add", line: 0, word: 0 },
            { kind: "drop", line: 0, word: 2 },
          ],
          person: { kind: "takes-out", line: 0, word: 0 },
        },
      },
      // (The same at a word's end: "ten" and "eleven" share their "en".)
      {
        name: "she-takes-out-a-word-and-the-agent-the-word-after-it-with-a-new-one-before",
        history: {
          lines: [5, 4, 2],
          agent: [
            { kind: "add", line: 2, word: 0 },
            { kind: "drop", line: 2, word: 2 },
          ],
          person: { kind: "takes-out", line: 2, word: 0 },
        },
      },
      {
        name: "she-puts-her-word-for-one-that-the-agent-takes-out",
        history: {
          lines: [3, 2],
          agent: [
            { kind: "drop", line: 0, word: 1 },
            { kind: "change", line: 1, word: 0 },
          ],
          person: { kind: "changes", line: 0, word: 1 },
        },
      },
      {
        name: "she-types-in-a-line-that-the-agent-leaves-alone",
        history: {
          lines: [3, 3, 3],
          agent: [
            { kind: "change", line: 0, word: 1 },
            { kind: "add", line: 2, word: 3 },
          ],
          person: { kind: "types", line: 1, word: 2 },
        },
      },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const t = texts(h);
        const [base, current, incoming] = [page(t.base), page(t.person), page(t.agent)];
        const write = rebaseWithDrops(withShared(base, current, incoming), current, incoming);
        const whole = rebaseWithDrops(base, current, incoming);
        const plain = changesBetween(base, incoming, false).map(changesBetween(base, current, false));
        observe("merged", {
          write: seen(h, applied(current, write.changes)),
          whole: seen(h, applied(current, whole.changes)),
          once: { ...seen(h, applied(current, rebaseOnce(base, current, incoming))), ...notYet(h) },
          dropped: write.dropped.length + whole.dropped.length,
          // (The one change over the other, with no look at the seams: these are the changes, where they made no two words one.)
          plain:
            seen(h, applied(current, plain)).strangers.length > 0 ||
            JSON.stringify(whole.changes.toJSON()) == JSON.stringify(plain.toJSON()),
        });
      },
    },
  ],
  model: (h) => {
    const t = texts(h);
    const typed = t.person[t.at]!.includes("HERS");
    const one: Seen = {
      lines: t.base.length,
      hers: typed ? 1 : 0,
      hersLine: typed ? t.at : -1,
      strangers: [],
      out: 0,
      rest: t.agent.map((l) => l.filter((w) => w != t.out)),
      own: t.alone ? t.person[t.at]! : null,
    };
    return { write: one, whole: one, once: { ...one, ...notYet(h) }, dropped: 0, plain: true };
  },
  check: (_h, trace, expected) =>
    differs("rewrite-of-lines-beside-one-change", "merged", trace.find((o) => o.checkpoint === "merged")?.value, expected) ?? pass,
});

/** The same seams with the texts as they are: `text` is the merge of `incoming` (an agent's) with `current`, both made from `base`, by each of the three ways. */
const SEAMS = {
  // (No tag in the text, and the seam at its start.)
  "the-first-word-of-a-text-with-no-tags": { base: "one two\n", current: "two\n", incoming: "NEW two\n", text: "NEW two\n" },
  // (Before: "oneX two three".)
  "a-word-put-in-beside-one-of-two-equal-words": {
    base: "<p>one two two three</p>\n",
    current: "<p>one two three</p>\n",
    incoming: "<p>one X two three</p>\n",
    text: "<p>one X two three</p>\n",
  },
  // A letter that one side puts at a word's end is no word: no space. (Where it is a word of the text too, as the
  // "s" of "cat s" made "cats s", the space comes: "dog s s". Not held.)
  "a-letter-at-the-end-of-a-word-that-the-agent-changes": {
    base: "<p>cat</p>\n",
    current: "<p>cats</p>\n",
    incoming: "<p>dog</p>\n",
    text: "<p>dogs</p>\n",
  },
  // The character that marks a seam, in a text of one of the two: the text keeps it, and the merge is as it was
  // before (the two words as one).
  "the-mark-of-a-seam-in-her-text": {
    base: "<p>one two</p>\n",
    current: "<p>two \uE000</p>\n",
    incoming: "<p>NEW two</p>\n",
    text: "<p>NEWtwo \uE000</p>\n",
  },
  "the-mark-of-a-seam-in-the-agents-text": {
    base: "<p>one two</p>\n",
    current: "<p>two</p>\n",
    incoming: "<p>NEW two \uE000</p>\n",
    text: "<p>NEWtwo \uE000</p>\n",
  },
  // A page that comes back (rebaseOnce) reads what both changed: a text of hers in the place of the base's is hers,
  // and what she left of the base's text is the base's.
  "she-puts-one-word-for-two-and-the-agent-changes-the-second": {
    base: "<p>one three four</p>\n",
    current: "<p>one HERS</p>\n",
    incoming: "<p>one three NEW</p>\n",
    text: "<p>one HERS NEW</p>\n",
  },
  "she-takes-a-word-out-and-the-agent-puts-one-word-for-it-and-the-next": {
    base: "<p>two three four</p>\n",
    current: "<p>two four</p>\n",
    incoming: "<p>two FIVE</p>\n",
    text: "<p>two FIVE</p>\n",
  },
  // (With her word read as the base's: "<p>two</p>", her word lost.)
  "she-changes-a-word-and-the-agent-takes-it-out": {
    base: "<p>one two</p>\n",
    current: "<p>HERS two</p>\n",
    incoming: "<p>two</p>\n",
    text: "<p>HERS two</p>\n",
  },
  // (With the base's own text where the two differ: "<p>HERS</p>", a word that neither took out lost.)
  "she-takes-the-second-word-out-and-the-agent-the-first-two": {
    base: "<p>one two three</p>\n",
    current: "<p>one three HERS</p>\n",
    incoming: "<p>three</p>\n",
    text: "<p>three HERS</p>\n",
  },
} as const;
type Seam = keyof typeof SEAMS;
const SEAM_NAMES = Object.keys(SEAMS) as [Seam, ...Seam[]];

defineOracle<{ name: Seam }, { name: Seam }, { write: string; whole: string; once: string }>({
  id: "page.merge-seams",
  owns: ["document/model/changes.ts", "document/model/merge.ts"],
  law: {
    id: "merge-seams-keep-words-apart",
    statement:
      "Where a merge sets a word of one side beside a word of the other, with the space between them taken out by one of the two, the two stay two words; a letter that a side puts in a word stays in the word; a text with the character that marks a seam merges as it is; and a page that comes back keeps a word of hers that stands for the base's, a word that neither took out, and no word that the agent took out.",
    authority: "document/model/merge.ts",
  },
  arbitrary: Arbitrary.schema(Schema.Struct({ name: Schema.Literals(SEAM_NAMES) })),
  histories: { fixedSeeds: [0], runs: 4, fixed: SEAM_NAMES.map((name) => ({ name, history: { name } })) },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const { base, current, incoming } = SEAMS[h.name];
        observe("merged", {
          write: applied(current, rebaseWithDrops(withShared(base, current, incoming), current, incoming).changes),
          whole: applied(current, rebaseWithDrops(base, current, incoming).changes),
          once: applied(current, rebaseOnce(base, current, incoming)),
        });
      },
    },
  ],
  model: (h) => ({ write: SEAMS[h.name].text, whole: SEAMS[h.name].text, once: SEAMS[h.name].text }),
  check: (_h, trace, expected) =>
    differs("merge-seams-keep-words-apart", "merged", trace.find((o) => o.checkpoint === "merged")?.value, expected) ?? pass,
});
