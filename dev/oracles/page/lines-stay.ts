// Two sides change the lines of a page at one time (document/model/merge.ts): each joins two paragraphs, cuts one in
// two, puts one in or takes one out, and types a word, takes one out or puts its own for one. By each of the three ways
// (rebaseWithDrops with withShared, as an agent's write and the bridge merge; rebaseWithDrops alone, as a file that
// arrives whole in the room; rebaseOnce, as a page that comes back) the merge gives changes of the current text: they
// apply to it. (Before, the merge threw "Invalid change range" where it left a part of the incoming change out, as a
// join of two paragraphs beside a paragraph that the other put in between them: the seams of what was left were looked
// for in the whole incoming text, past its end.)
// Imported by merge-tree-laws.ts.
//
// Survivors (of the 6 faults planted in the lines of rebaseWithDrops that this holds, 2026-12-10): 1, the early answer
// where nothing is left out, taken away: the kept changes are then all of them, and their text is the incoming text.

import { Text } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import { rebaseOnce, rebaseWithDrops, withShared } from "../../../document/model/merge.ts";
import { defineOracle, differs, pass } from "../index.ts";

const POOL = "one two three four five six seven eight nine ten eleven twelve".split(" ");
const Op = Schema.Struct({
  kind: Schema.Literals(["add", "drop", "change", "line", "unline", "cut", "join"]),
  line: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  word: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
});
const LinesSchema = Schema.Struct({
  /** How many words each line has. */
  lines: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  hers: Schema.Array(Op).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
  agents: Schema.Array(Op).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
});
type Lines = typeof LinesSchema.Type;

const page = (lines: string[][]) => lines.map((words) => `<p>${words.join(" ")}</p>\n`).join("");

/** The base, her text and the agent's. */
function texts(h: Lines) {
  let next = 0;
  const base = h.lines.map((n) => POOL.slice(next, (next += n)));
  const edit = (ops: Lines["hers"], who: string) =>
    ops.reduce((lines, op, n) => {
      const out = lines.map((l) => [...l]);
      const at = op.line % out.length;
      const l = out[at]!;
      const word = `${who}${n}`;
      if (op.kind == "add") l.splice(op.word % (l.length + 1), 0, word);
      else if (op.kind == "drop") l.length > 1 && l.splice(op.word % l.length, 1);
      else if (op.kind == "change") l[op.word % l.length] = word;
      else if (op.kind == "line") out.splice(at, 0, [`${word}x`, `${word}y`].slice(0, 1 + (op.word % 2)));
      else if (op.kind == "unline") out.length > 1 && out.splice(at, 1);
      else if (op.kind == "cut")
        l.length > 1 && out.splice(at, 1, l.slice(0, 1 + (op.word % (l.length - 1))), l.slice(1 + (op.word % (l.length - 1))));
      else if (at + 1 < out.length) out.splice(at, 2, [...l, ...out[at + 1]!]);
      return out;
    }, base);
  return { base: page(base), current: page(edit(h.hers, "HERS")), incoming: page(edit(h.agents, "NEW")) };
}

/** Whether some changes apply to the current text: "applies", or what they throw. */
function applies(current: string, changes: () => { apply: (doc: Text) => Text }): string {
  try {
    changes().apply(Text.of(current.split("\n")));
    return "applies";
  } catch (error) {
    return String(error);
  }
}

defineOracle<Lines, Lines, { write: string; whole: string; once: string }>({
  id: "page.lines-stay",
  owns: ["document/model/changes.ts", "document/model/merge.ts"],
  law: {
    id: "a-merge-of-changed-lines-applies-to-the-current-text",
    statement:
      "Two sides join, cut, put in and take out the paragraphs of a page and change its words at one time: by an agent's write, a file that arrives whole and a page that comes back, the merge gives changes that apply to the current text.",
    authority: "document/model/merge.ts",
  },
  arbitrary: Arbitrary.schema(LinesSchema),
  histories: {
    fixedSeeds: [0, 1, 2, 3],
    runs: 250,
    fixed: [
      {
        name: "she-puts-a-paragraph-in-between-two-that-the-agent-joins",
        history: {
          lines: [2, 1, 1],
          hers: [{ kind: "line", line: 1, word: 0 }],
          agents: [
            { kind: "join", line: 0, word: 0 },
            { kind: "add", line: 1, word: 1 },
          ],
        },
      },
      {
        name: "she-takes-out-the-paragraphs-that-the-agent-joins",
        history: {
          lines: [2, 1, 1],
          hers: [
            { kind: "unline", line: 0, word: 0 },
            { kind: "unline", line: 0, word: 0 },
          ],
          agents: [
            { kind: "join", line: 0, word: 0 },
            { kind: "add", line: 1, word: 1 },
          ],
        },
      },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const { base, current, incoming } = texts(h);
        observe("merged", {
          write: applies(current, () => rebaseWithDrops(withShared(base, current, incoming), current, incoming).changes),
          whole: applies(current, () => rebaseWithDrops(base, current, incoming).changes),
          once: applies(current, () => rebaseOnce(base, current, incoming)),
        });
      },
    },
  ],
  model: () => ({ write: "applies", whole: "applies", once: "applies" }),
  check: (_h, trace, expected) =>
    differs(
      "a-merge-of-changed-lines-applies-to-the-current-text",
      "merged",
      trace.find((o) => o.checkpoint === "merged")?.value,
      expected
    ) ?? pass,
});
