// The cases of the law workspace.shown-lines (ops-laws.ts): what an answer shows of a file is what
// the agent has seen of it. A grep's matches, a part of a read, the nearest line of an edit that failed: each whole
// line in the answer, as it is now, and no other line. So a write with those lines as shown changes nothing in them,
// and what others did in the lines that no answer showed stays.
//
// A case: the agent reads `base` (whole, unless `unread`); then its steps. `others` sets the file's text, as people's
// typing would. `text` is the file at the end. The file is index.html, or `file` (one of `more`, which the agent reads
// whole first too).
//
// Survivors (document/room/workspace.ts, `like` and the pairing of lines in `shown`; with the room's laws, 61 of 76
// faults caught):
//   - The bounds of `like`'s two loops and how it adds them (14): the score only ranks the runs that a line may pair
//     with; a wrong pair keeps in what the agent saw a line that is no longer there, or one beside it, and a write
//     that takes it out or keeps it changes nothing in the file.
//   - `gone.length <= came.length` as `<` (1): with as many lines on each side, both ways pair them line for line.

import { files as yFiles } from "../../../document/model/content.ts";
import { agentOn } from "./write-merges.ts";

type Step =
  | { others: string }
  | { grep: string }
  | { read: { path?: string; offset?: number; limit?: number; selector?: string; version?: string } }
  | { edit: { oldText: string; newText: string } }
  | { write: string };

const P3 = "<p>one</p>\n<p>two</p>\n<p>three</p>\n";
// A line as the agent read it, as others made it, and as the agent writes it once it has seen theirs.
const OLD = "<p>one two three</p>",
  NOW = "<p>one two NEW three</p>",
  MINE = "<p>one NEW three</p>";

interface Case {
  base: string;
  unread?: true;
  more?: Record<string, string>;
  file?: string;
  steps: Step[];
  text: string;
}

export const SHOWN_CASES: Record<string, Case> = {
  // The three that the merge alone got wrong (a word two times, or in the wrong line).
  "their-new-word-shown-then-the-word-before-it-taken-out": {
    base: "<p>one two three</p>\n",
    steps: [{ others: "<p>one two NEW three</p>\n" }, { grep: "NEW" }, { write: "<p>one NEW three</p>\n" }],
    text: "<p>one NEW three</p>\n",
  },
  "their-new-word-shown-then-the-words-after-it-taken-out": {
    base: "<p>one two three</p>\n",
    steps: [{ others: "<p>one two NEW three</p>\n" }, { grep: "NEW" }, { write: "<p>one two NEW</p>\n" }],
    text: "<p>one two NEW</p>\n",
  },
  "their-word-shown-then-a-new-line-with-the-old-word": {
    base: "<p>a</p>\n<p>red</p>\n",
    steps: [{ others: "<p>a</p>\n<p>one</p>\n" }, { grep: "one" }, { write: "<p>a</p>\n<p>one</p>\n<p>red</p>\n" }],
    text: "<p>a</p>\n<p>one</p>\n<p>red</p>\n",
  },
  // Two lines next to each other changed, and the answer shows one: that one is seen, the other is not.
  "of-two-changed-lines-together-only-the-shown-one-is-seen": {
    base: "<p>one two three</p>\n<p>b</p>\n",
    steps: [{ others: "<p>one two NEW three</p>\n<p>B</p>\n" }, { grep: "NEW" }, { write: "<p>one NEW three</p>\n<p>b</p>\n" }],
    text: "<p>one NEW three</p>\n<p>B</p>\n",
  },
  // Only the lines in the answer: their change in another line stays over a write from memory.
  "a-search-shows-its-matches-and-no-other-line": {
    base: P3,
    steps: [
      { others: "<p>one</p>\n<p>TWO</p>\n<p>THREE</p>\n" },
      { grep: "THREE" },
      { write: "<h1>T</h1>\n<p>one</p>\n<p>two</p>\n<p>THREE</p>\n" },
    ],
    text: "<h1>T</h1>\n<p>one</p>\n<p>TWO</p>\n<p>THREE</p>\n",
  },
  // A line that the agent saw and then writes as it was before: it takes their change out, knowing of it.
  "a-shown-line-written-as-before-is-the-agents-change": {
    base: P3,
    steps: [{ others: "<p>one</p>\n<p>TWO</p>\n<p>three</p>\n" }, { grep: "TWO" }, { write: P3 }],
    text: P3,
  },
  "their-new-line-shown-then-a-line-after-it": {
    base: "<p>a</p>\n",
    steps: [{ others: "<p>a</p>\n<p>new</p>\n" }, { grep: "new" }, { write: "<p>a</p>\n<p>new</p>\n<p>mine</p>\n" }],
    text: "<p>a</p>\n<p>new</p>\n<p>mine</p>\n",
  },
  // A line that others took out, with no other change beside it, is in no answer: it stays out.
  "a-line-that-others-took-out-stays-out": {
    base: P3,
    steps: [{ others: "<p>one</p>\n<p>three</p>\n" }, { grep: "p" }, { write: "<p>one!</p>\n<p>two</p>\n<p>three</p>\n" }],
    text: "<p>one!</p>\n<p>three</p>\n",
  },
  // Two lines became one, and the answer shows that one: the agent saw the change whole (the answer has the line's
  // number), so the line that it writes back is its own.
  "two-lines-made-one-and-shown-then-written-as-two": {
    base: P3,
    steps: [{ others: "<p>one</p>\n<p>THREE</p>\n" }, { grep: "THREE" }, { write: "<p>one!</p>\n<p>two</p>\n<p>THREE</p>\n" }],
    text: "<p>one!</p>\n<p>two</p>\n<p>THREE</p>\n",
  },
  // Two lines became three, and the answer shows one of them: not the change whole, so the agent has not seen it.
  "two-lines-made-three-and-one-shown-is-not-seen": {
    base: P3,
    steps: [
      { others: "<p>one</p>\n<p>2</p>\n<p>2b</p>\n<p>3</p>\n" },
      { grep: "2b" },
      { write: "<p>one!</p>\n<p>two</p>\n<p>three</p>\n" },
    ],
    text: "<p>one!</p>\n<p>2</p>\n<p>2b</p>\n<p>3</p>\n",
  },
  // A line changed beside a line put in or taken out is one change of more lines than it had: the changed line pairs
  // with the line most like it, so a shown one is seen, and the line beside it is as the agent saw it.
  "a-line-put-in-before-a-shown-changed-line": {
    base: "<p>one</p>\n<p>two</p>\n",
    steps: [{ others: "<p>one</p>\n<p>new</p>\n<p>two!</p>\n" }, { grep: "two!" }, { write: "<p>one</p>\n<p>TWO</p>\n" }],
    text: "<p>one</p>\n<p>new</p>\n<p>TWO</p>\n",
  },
  "a-line-put-in-shown-before-a-changed-line": {
    base: "<p>one</p>\n<p>two</p>\n",
    steps: [
      { others: "<p>one</p>\n<p>new</p>\n<p>two!</p>\n" },
      { grep: "new" },
      { write: "<p>one</p>\n<p>new</p>\n<p>two</p>\n<p>end</p>\n" },
    ],
    text: "<p>one</p>\n<p>new</p>\n<p>two!</p>\n<p>end</p>\n",
  },
  "a-line-taken-out-before-a-shown-changed-line": {
    base: "<p>one</p>\n<p>x</p>\n<p>two</p>\n",
    steps: [{ others: "<p>one</p>\n<p>two!</p>\n" }, { grep: "two!" }, { write: "<p>one</p>\n<p>TWO</p>\n" }],
    text: "<p>one</p>\n<p>TWO</p>\n",
  },
  // (Shown all of the change: the line taken out is gone for it, so a write with the line puts it in again.)
  "a-line-taken-out-before-a-shown-changed-line-and-written-again": {
    base: "<p>one</p>\n<p>x</p>\n<p>two</p>\n",
    steps: [{ others: "<p>one</p>\n<p>two!</p>\n" }, { grep: "two!" }, { write: "<p>one</p>\n<p>x</p>\n<p>two!</p>\n" }],
    text: "<p>one</p>\n<p>x</p>\n<p>two!</p>\n",
  },
  "a-line-taken-out-after-a-shown-changed-line-and-written-again": {
    base: "<p>one</p>\n<p>two</p>\n<p>x</p>\n",
    steps: [{ others: "<p>one</p>\n<p>two!</p>\n" }, { grep: "two!" }, { write: "<p>one</p>\n<p>TWO</p>\n<p>x</p>\n" }],
    text: "<p>one</p>\n<p>TWO</p>\n<p>x</p>\n",
  },
  // (The line most like it by its end: the lines begin alike.)
  "a-line-put-in-after-a-shown-changed-line": {
    base: '<p class="a">one</p>\n',
    steps: [{ others: '<p class="b">one</p>\n<p class="a">new</p>\n' }, { grep: 'class="b"' }, { write: '<p class="b">ONE</p>\n' }],
    text: '<p class="b">ONE</p>\n<p class="a">new</p>\n',
  },
  "a-line-taken-out-before-two-changed-lines-and-one-shown": {
    base: "<p>one</p>\n<p>x</p>\n<p>two</p>\n<p>three</p>\n",
    steps: [
      { others: "<p>one</p>\n<p>two!</p>\n<p>three!</p>\n" },
      { grep: "two!" },
      { write: "<p>one</p>\n<p>x</p>\n<p>TWO</p>\n<p>three</p>\n" },
    ],
    text: "<p>one</p>\n<p>TWO</p>\n<p>three!</p>\n",
  },
  "of-their-new-lines-only-the-shown-one-is-seen": {
    base: "<p>a</p>\n",
    steps: [{ others: "<p>a</p>\n<p>new</p>\n<p>newer</p>\n" }, { grep: "newer" }, { write: "<p>A</p>\n<p>newer</p>\n" }],
    text: "<p>A</p>\n<p>new</p>\n<p>newer</p>\n",
  },
  // (In these, a line that the agent writes as shown would get their word two times if it had not seen the line.)
  "a-part-of-a-read-shows-its-lines-and-no-other": {
    base: `${OLD}\n${OLD}\n${OLD}\n${OLD}\n`,
    steps: [
      { others: `${NOW}\n${NOW}\n${NOW}\n${NOW}\n` },
      { read: { offset: 2, limit: 2 } },
      { write: `${OLD}\n${MINE}\n${MINE}\n${OLD}\n` },
    ],
    text: `${NOW}\n${MINE}\n${MINE}\n${NOW}\n`,
  },
  "a-read-with-a-limit-and-no-offset-shows-the-first-lines": {
    base: `${OLD}\n${OLD}\n${OLD}\n`,
    steps: [{ others: `${NOW}\n${NOW}\n${NOW}\n` }, { read: { limit: 1 } }, { write: `${MINE}\n${OLD}\n${OLD}\n` }],
    text: `${MINE}\n${NOW}\n${NOW}\n`,
  },
  "a-read-with-an-offset-and-no-limit-shows-the-rest": {
    base: `${OLD}\n${OLD}\n${OLD}`,
    steps: [{ others: `${NOW}\n${NOW}\n${NOW}` }, { read: { offset: 2 } }, { write: `${OLD}\n${MINE}\n${MINE}` }],
    text: `${NOW}\n${MINE}\n${MINE}`,
  },
  "an-elements-read-shows-its-whole-lines": {
    base: `${OLD}\n<div>one two three\n<b>x</b>\none two three</div>\n${OLD}\n`,
    steps: [
      { others: `${NOW}\n<div>one two NEW three\n<b>x</b>\none two NEW three</div>\n${NOW}\n` },
      { read: { selector: "div" } },
      { write: `${OLD}\n<div>one NEW three\n<b>x</b>\none NEW three</div>\n${OLD}\n` },
    ],
    text: `${NOW}\n<div>one NEW three\n<b>x</b>\none NEW three</div>\n${NOW}\n`,
  },
  // An element that is a part of a line: the line is not shown whole, so it is not seen.
  "an-element-inside-a-line-shows-no-whole-line": {
    base: "<p>one <b>x</b> two</p>\n<p>z</p>\n",
    steps: [
      { others: "<p>ONE <b>x</b> TWO</p>\n<p>z</p>\n" },
      { read: { selector: "b" } },
      { write: "<p>one <b>x</b> two</p>\n<p>Z</p>\n" },
    ],
    text: "<p>ONE <b>x</b> TWO</p>\n<p>Z</p>\n",
  },
  "an-element-from-inside-a-line-to-a-lines-end-shows-its-last-line": {
    base: "<p>a</p><div>x\none two three</div>\n",
    steps: [
      { others: "<p>A</p><div>x\none two NEW three</div>\n" },
      { read: { selector: "div" } },
      { write: "<p>a</p><div>x\none NEW three</div>\n<p>z</p>\n" },
    ],
    text: "<p>A</p><div>x\none NEW three</div>\n<p>z</p>\n",
  },
  "an-element-from-a-lines-start-to-inside-a-line-shows-its-first-line": {
    base: "<div>one two three\nx</div><p>a</p>\n",
    steps: [
      { others: "<div>one two NEW three\nx</div><p>A</p>\n" },
      { read: { selector: "div" } },
      { write: "<h1>T</h1>\n<div>one NEW three\nx</div><p>a</p>\n" },
    ],
    text: "<h1>T</h1>\n<div>one NEW three\nx</div><p>A</p>\n",
  },
  // An old version's lines are not the file's lines now.
  "a-read-of-an-old-version-shows-nothing-of-the-file-now": {
    base: `${OLD}\n<p>z</p>\n`,
    steps: [{ others: `${NOW}\n<p>z</p>\n` }, { read: { version: "v1" } }, { write: `${OLD}\n<p>Z</p>\n` }],
    text: `${NOW}\n<p>Z</p>\n`,
  },
  // A search answers 100 matches: a line after them is not in the answer.
  "a-match-after-the-first-hundred-is-not-seen": {
    base: `${"<p>m</p>\n".repeat(100)}<p>m one</p>\n`,
    steps: [
      { others: `${"<p>m</p>\n".repeat(100)}<p>m ONE</p>\n` },
      { grep: "m" },
      { write: `<p>M</p>\n${"<p>m</p>\n".repeat(99)}<p>m one</p>\n` },
    ],
    text: `<p>M</p>\n${"<p>m</p>\n".repeat(99)}<p>m ONE</p>\n`,
  },
  // The first sight of a file is of the file as it is; a later part adds its lines.
  "a-first-read-of-a-part-then-another-part": {
    base: P3,
    unread: true,
    steps: [
      { read: { offset: 1, limit: 1 } },
      { others: "<p>one</p>\n<p>TWO</p>\n<p>THREE</p>\n" },
      { read: { offset: 2, limit: 1 } },
      { write: "<p>one!</p>\n<p>TWO</p>\n<p>three</p>\n" },
    ],
    text: "<p>one!</p>\n<p>TWO</p>\n<p>THREE</p>\n",
  },
  // (The edit's oldText is in no text of the file: its error shows the nearest line, which others changed.)
  "the-nearest-line-of-an-edit-that-failed-is-shown": {
    base: `<p>a</p>\n${OLD}\n`,
    steps: [
      { others: `<p>A</p>\n${NOW}\n` },
      { edit: { oldText: "<p>one two NEWER three</p>", newText: "<p>3</p>" } },
      { write: `<p>a</p>\n${MINE}\n` },
    ],
    text: `<p>A</p>\n${MINE}\n`,
  },
  // A read of many files answers about 50 KB: a file that it leaves out is not seen.
  "a-file-that-a-read-of-many-leaves-out-is-not-seen": {
    base: "<p>index</p>\n",
    more: {
      "a.html": `${"<p>filler filler filler filler</p>\n".repeat(900)}`,
      "b.html": `<p>one</p>\n${"<p>filler filler filler filler</p>\n".repeat(900)}`,
    },
    file: "b.html",
    steps: [
      { others: `<p>ONE</p>\n${"<p>filler filler filler filler</p>\n".repeat(900)}` },
      { read: { path: "*.html" } },
      { write: `<p>one</p>\n${"<p>filler filler filler filler</p>\n".repeat(899)}<p>end</p>\n` },
    ],
    text: `<p>ONE</p>\n${"<p>filler filler filler filler</p>\n".repeat(899)}<p>end</p>\n`,
  },
  // (And one that it has in its answer is seen: the agent's line as before is its own change.)
  "a-file-in-the-answer-of-a-read-of-many-is-seen": {
    base: "<p>index</p>\n",
    more: { "a.html": "<p>one</p>\n<p>z</p>\n" },
    file: "a.html",
    steps: [{ others: "<p>ONE</p>\n<p>z</p>\n" }, { read: { path: "*.html" } }, { write: "<p>one</p>\n<p>z</p>\n" }],
    text: "<p>one</p>\n<p>z</p>\n",
  },
  // A line cut in the answer (over 300 characters) is not seen whole: their change in it stays.
  "a-line-that-the-answer-cut-is-not-seen": {
    base: `<p>${"long ".repeat(70)}end</p>\n<p>z</p>\n`,
    steps: [
      { others: `<p>${"long ".repeat(70)}END</p>\n<p>z</p>\n` },
      { grep: "long" },
      { write: `<p>${"long ".repeat(70)}end</p>\n<p>Z</p>\n` },
    ],
    text: `<p>${"long ".repeat(70)}END</p>\n<p>Z</p>\n`,
  },
};
export const SHOWN_CASE_NAMES = Object.keys(SHOWN_CASES) as [string, ...string[]];

/** The case on the real operations: the file at the end. */
export async function driveShown(name: string): Promise<{ text: string }> {
  const c = SHOWN_CASES[name]!;
  const { doc, call } = agentOn(c.base, c.more);
  const path = c.file ?? "index.html";
  const t = yFiles(doc).get(path)!;
  if (!c.unread) await call("read", { path });
  for (const s of c.steps) {
    if ("others" in s)
      doc.transact(() => {
        t.delete(0, t.length);
        t.insert(0, s.others);
      });
    else if ("grep" in s) await call("grep", { pattern: s.grep, literal: true });
    else if ("read" in s) await call("read", { path, ...s.read });
    else if ("edit" in s) await call("edit", { path, edits: [s.edit] });
    else await call("write", { path, content: s.write });
  }
  return { text: t.toString() };
}
