// The shape of a diff (document/model/merge.ts, changesBetween): what one small edit of a page is, as changes. A
// merge moves a person's caret, a comment's anchor and another's edit by these changes, so their shape is what stays
// whole beside them: a change is whole words and whole tags, a word is one change, a new paragraph is one change that
// is the paragraph. Imported by page-merge-tree.oracle.test.ts.

import { Text } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import { changesBetween } from "../../../document/model/merge.ts";
import { defineOracle, differs, pass } from "../index.ts";

const WORDS = ["one", "two", "three", "four", "five", "six", "seven", "eight"] as const;
const KINDS = ["word-in", "word-out", "word-changed", "line-in", "line-out", "bold", "class", "split"] as const;
const LineSchema = Schema.Struct({
  tag: Schema.Literals(["p", "li", "h2"]),
  words: Schema.Array(Schema.Literals(WORDS)).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
});
const ShapeSchema = Schema.Struct({
  lines: Schema.Array(LineSchema).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
  kind: Schema.Literals(KINDS),
  line: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
  word: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
});
type Shape = typeof ShapeSchema.Type;
type Line = { tag: string; cls?: string; words: readonly string[] };
/** What the changes are: how many, the texts taken out and put in (trimmed, in order), and what holds of each. */
type Seen = { same: boolean; count: number | null; took: string | null; put: string | null; wholeWords: boolean; wholeTags: boolean };

const element = (l: Line) => `<${l.tag}${l.cls ? ` class="${l.cls}"` : ""}>${l.words.join(" ")}</${l.tag}>`;
const page = (lines: readonly Line[]) => lines.map((l) => `${element(l)}\n`).join("");

/** The page after the edit, and what its changes must be (`count` null: a paragraph cut in two is one change or two). */
function edited(h: Shape): { now: Line[]; count: number | null; took: string | null; put: string | null } {
  const now: Line[] = h.lines.map((l) => ({ ...l, words: [...l.words] }));
  const i = h.line % now.length,
    l = now[i]!,
    j = h.word % l.words.length,
    words = [...l.words];
  const none = { now, count: 0, took: "", put: "" };
  switch (h.kind) {
    case "word-in":
      words.splice(j, 0, "NEW");
      now[i] = { ...l, words };
      return { now, count: 1, took: "", put: "NEW" };
    case "word-out":
      if (words.length < 2) return none;
      words.splice(j, 1);
      now[i] = { ...l, words };
      return { now, count: 1, took: l.words[j]!, put: "" };
    case "word-changed":
      words[j] = "CHANGED";
      now[i] = { ...l, words };
      return { now, count: 1, took: l.words[j]!, put: "CHANGED" };
    case "line-in": {
      const made = { tag: "p", words: ["a", "NEW", "line"] };
      now.splice(i, 0, made);
      return { now, count: 1, took: "", put: element(made) };
    }
    case "line-out":
      if (now.length < 2) return none;
      now.splice(i, 1);
      return { now, count: 1, took: element(l), put: "" };
    case "bold":
      words[j] = `<b>${words[j]}</b>`;
      now[i] = { ...l, words };
      return { now, count: 2, took: "", put: "<b>|</b>" };
    case "class":
      now[i] = { ...l, cls: "big" };
      return { now, count: 1, took: "", put: 'class="big"' };
    case "split":
      if (words.length < 2) return none;
      now.splice(i, 1, { ...l, words: words.slice(0, j || 1) }, { ...l, words: words.slice(j || 1) });
      return { now, count: null, took: null, put: null };
  }
}

const isWord = (c: string | undefined) => !!c && /[\p{L}\p{N}_]/u.test(c);
/** No part of a tag: each "<" has its ">" after it, and no ">" is before the first "<". */
const wholeTags = (s: string) => !/^[^<]*>/.test(s) && !/<[^>]*$/.test(s);

defineOracle<Shape, Shape, Seen>({
  id: "page.diff-shape",
  owns: ["document/model/merge.ts"],
  law: {
    id: "diff-shape-of-one-edit",
    statement:
      "The changes between a page and the page after one small edit give the page after, start and end at no place inside a word and cut no tag; a word put in, taken out or changed is one change of that word, a paragraph put in or taken out is one change that is the paragraph, a class put on a tag is one change, and a word made bold is the two tags.",
    authority: "document/model/merge.ts",
  },
  arbitrary: Arbitrary.schema(ShapeSchema),
  histories: {
    fixedSeeds: [0, 1, 2, 3],
    runs: 150,
    fixed: KINDS.map((kind) => ({
      name: `one-${kind}`,
      history: {
        lines: [
          { tag: "h2" as const, words: ["one" as const, "two" as const] },
          { tag: "p" as const, words: ["three" as const, "four" as const, "four" as const, "five" as const] },
          { tag: "li" as const, words: ["six" as const, "seven" as const, "eight" as const] },
        ],
        kind,
        line: 1,
        word: 2,
      },
    })),
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const a = page(h.lines),
          e = edited(h),
          b = page(e.now);
        const changes = changesBetween(a, b);
        const took: string[] = [],
          put: string[] = [];
        let wholeWords = true,
          whole = true;
        changes.iterChanges((from, to, _fb, _tb, text) => {
          const was = a.slice(from, to),
            ins = text.toString();
          took.push(was.trim());
          put.push(ins.trim());
          if (isWord(a[from - 1]) && isWord(was[0] ?? ins[0])) wholeWords = false;
          if (isWord(a[to]) && isWord(was.at(-1) ?? ins.at(-1))) wholeWords = false;
          if (!wholeTags(was) || !wholeTags(ins)) whole = false;
        });
        const sure = e.count != null;
        observe("changes", {
          same: changes.apply(Text.of(a.split("\n"))).toString() == b,
          count: sure ? took.length : null,
          took: sure ? took.filter(Boolean).join("|") : null,
          put: sure ? put.filter(Boolean).join("|") : null,
          wholeWords,
          wholeTags: whole,
        } satisfies Seen);
      },
    },
  ],
  model: (h) => {
    const e = edited(h);
    return { same: true, count: e.count, took: e.took, put: e.put, wholeWords: true, wholeTags: true };
  },
  check: (_h, trace, expected) =>
    differs("diff-shape-of-one-edit", "changes", trace.find((o) => o.checkpoint === "changes")?.value, expected) ?? pass,
});
