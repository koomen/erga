// The model and the driver of the law workspace.write-merges (workspace-room.oracle.test.ts): an agent that edits
// and writes a file from what it remembers of it (what it read, with its own edits and writes), while others change
// the same file. The agent never reads again unless the history says so: that is the case the law is for. It calls
// the document's operations, as an agent's tools do. A grep shows it one line as it is now, and it remembers that
// line so; document_api shows it no file, so it changes nothing of what it remembers. An edit of its own (one line, every match of a class, or a page's edit by call_edit) adds only
// that edit to what it remembers.
//
// The file is a list of lines, <p class="C" id="lN">WORD</p>. A change is to one line's word (its text) or to its
// class (inside its tag). The model merges line by line, three ways: the agent's change is what its content differs in
// from its memory; what others changed stays. A tag that both changed keeps the others' value, and the write says so.
// A change that the agent and others both made, the same one, is made one time. A word that both changed, each to
// another word, is outside this law (the model answers null).
//
// Survivors (document/model/merge.ts, sharedWhole; with page.merge-histories, 22 of 30 faults caught):
//   - the cap of 16 changes (2): it bounds the diffs a write makes; no history here has that many.
//   - the text between the tags, made smaller at its start (3): a change before the word in its paragraph would also be
//     one of the room's, which the rebase keeps either way; the merged text is the same.
//   - no `<` after the change (1): a change is always inside a page's paragraph here.
//   - `near >= far` as `near > far` (1): a change that brings the base no nearer leaves the merge the same.
//   - the tag filter, since taken out (1): the text between the tags holds it.
//   - Its line, as a change of words makes it (2 of 20; the room's and the edits' laws catch the rest): the line's
//     start sought from after the change's first letter, and its end from before it as far back as the change is long.
//     Each finds another line break only where a line break is in the element's text or close before the new words,
//     and then the line is no line of current, so the change is not taken as shared and the rebase makes it: no
//     history of 640,000 tells them apart.

import * as Effect from "effect/Effect";
import { Schema } from "effect";
import * as Y from "yjs";
import { type Reach, runOperation } from "../../../document/api/operations.ts";
import { DocSet, putText } from "../../../document/model/content.ts";
import { withShared } from "../../../document/model/merge.ts";
import type { Participant, Room } from "../../../document/room/room.ts";
import { Workspace } from "../../../document/room/workspace.ts";

const LINES = [0, 1, 2] as const;
const WORDS = ["one", "two", "red", "blue", "x"] as const;
const CLASSES = ["a", "b", "c"] as const;

export const MergeHistorySchema = Schema.Struct({
  steps: Schema.Array(
    Schema.Union([
      Schema.Struct({ op: Schema.Literal("read") }),
      // A search that shows the agent one line, as it is now.
      Schema.Struct({ op: Schema.Literal("grep"), line: Schema.Literals(LINES) }),
      Schema.Struct({ op: Schema.Literal("apis") }),
      Schema.Struct({ op: Schema.Literal("other"), line: Schema.Literals(LINES), word: Schema.Literals(WORDS) }),
      Schema.Struct({ op: Schema.Literal("otherTag"), line: Schema.Literals(LINES), cls: Schema.Literals(CLASSES) }),
      Schema.Struct({ op: Schema.Literal("otherAppend"), word: Schema.Literals(WORDS) }),
      Schema.Struct({ op: Schema.Literal("edit"), line: Schema.Literals(LINES), word: Schema.Literals(WORDS) }),
      // Every `class="C"` (C: the first line's class, as the agent remembers it) to another class, in one edit.
      Schema.Struct({ op: Schema.Literal("editAll"), cls: Schema.Literals(CLASSES) }),
      // erga/text's replace_text on one line's word, found by what the agent remembers of it.
      Schema.Struct({ op: Schema.Literal("callEdit"), line: Schema.Literals(LINES), word: Schema.Literals(WORDS) }),
      Schema.Struct({ op: Schema.Literal("write"), line: Schema.Literals(LINES), word: Schema.Literals(WORDS) }),
      Schema.Struct({ op: Schema.Literal("writeTag"), line: Schema.Literals(LINES), cls: Schema.Literals(CLASSES) }),
      // The agent writes the file as it is now (a search showed it the lines; it did not read) with a new last line.
      // The line's word is in no other line (the word and the line's number): a three-way merge cannot tell a word
      // that others replaced from the same word in a new line, and that is not this law.
      Schema.Struct({ op: Schema.Literal("writeSeen"), word: Schema.Literals(WORDS) }),
      // One write that changes the first line's class and the last line's word.
      Schema.Struct({ op: Schema.Literal("writeBoth"), cls: Schema.Literals(CLASSES), word: Schema.Literals(WORDS) }),
    ])
  ).check(Schema.isMaxLength(8)),
});
export type MergeHistory = typeof MergeHistorySchema.Type;

interface Line {
  cls: string;
  word: string;
}
const START: readonly Line[] = [
  { cls: "a", word: "alpha" },
  { cls: "a", word: "beta" },
  { cls: "a", word: "gamma" },
];
const lineOf = (l: Line, i: number) => `<p class="${l.cls}" id="l${i}">${l.word}</p>`;
const render = (lines: readonly Line[]) => lines.map(lineOf).join("\n") + "\n";

/** What the agent's call did, and the file after it. */
export interface MergeOutcome {
  op: "edit" | "editAll" | "callEdit" | "write";
  /**
   * edit: edited, same (no change), changed (the line isn't what the agent remembers); editAll: edited, same; callEdit:
   * edited, same, refused (the word isn't what the agent remembers); write: wrote, none, partial, dropped.
   */
  result: string;
  /** The lines of the agent's content whose change was not applied (1-based). */
  unapplied: number[];
  text: string;
}

/**
 * The model: null when the history has the agent and others change the same word to two words, or has the agent edit every match of
 * a class that others changed in a line it remembers (not this law).
 */
export function modelMerges(h: MergeHistory): { outcomes: MergeOutcome[]; text: string } | null {
  const actual: Line[] = START.map((l) => ({ ...l }));
  // What the agent remembers: it read the file as it opened.
  let mem: Line[] = actual.map((l) => ({ ...l }));
  const outcomes: MergeOutcome[] = [];
  for (const s of h.steps) {
    if (s.op == "read") mem = actual.map((l) => ({ ...l }));
    else if (s.op == "grep") mem[s.line] = { ...actual[s.line]! };
    else if (s.op == "apis") continue;
    else if (s.op == "other") actual[s.line]!.word = s.word;
    else if (s.op == "otherTag") actual[s.line]!.cls = s.cls;
    else if (s.op == "otherAppend") actual.push({ cls: "a", word: s.word });
    else if (s.op == "edit") {
      const mine = mem[s.line]!,
        now = actual[s.line]!;
      let result = "edited";
      if (mine.cls != now.cls || mine.word != now.word) result = "changed";
      else if (s.word == now.word) result = "same";
      else now.word = mine.word = s.word;
      outcomes.push({ op: "edit", result, unapplied: [], text: render(actual) });
    } else if (s.op == "editAll") {
      const cls = mem[0]!.cls;
      if (mem.some((l, i) => l.cls == cls && actual[i]!.cls != cls)) return null;
      if (s.cls != cls) {
        // Every match in the file as it is now, the lines that the agent has not seen too; it remembers its own.
        for (const l of [...actual, ...mem]) if (l.cls == cls) l.cls = s.cls;
      }
      outcomes.push({ op: "editAll", result: s.cls == cls ? "same" : "edited", unapplied: [], text: render(actual) });
    } else if (s.op == "callEdit") {
      const mine = mem[s.line]!,
        now = actual[s.line]!;
      let result = "edited";
      if (mine.word != now.word) result = "refused";
      else if (s.word == now.word) result = "same";
      else now.word = mine.word = s.word;
      outcomes.push({ op: "callEdit", result, unapplied: [], text: render(actual) });
    } else if (s.op == "writeSeen") {
      // What others did is in the agent's content, and is made one time; only the new line is the agent's.
      actual.push({ cls: "a", word: s.word + actual.length });
      mem = actual.map((l) => ({ ...l }));
      outcomes.push({ op: "write", result: "wrote", unapplied: [], text: render(actual) });
    } else {
      // The parts of the file that the agent's content changes: a word, a class, or both (in two lines).
      const word = s.op == "write" ? { line: s.line, word: s.word } : s.op == "writeBoth" ? { line: 2, word: s.word } : null;
      const tag = s.op == "writeTag" ? { line: s.line, cls: s.cls } : s.op == "writeBoth" ? { line: 0, cls: s.cls } : null;
      let wrote = false;
      const unapplied: number[] = [];
      if (tag) {
        const mine = mem[tag.line]!,
          now = actual[tag.line]!;
        if (tag.cls != mine.cls && tag.cls != now.cls) {
          // (The same change as the others': made one time, so nothing to do.)
          // Both changed the tag: the others' stays, and the agent is told.
          if (now.cls != mine.cls) unapplied.push(tag.line + 1);
          else {
            now.cls = tag.cls;
            wrote = true;
          }
        }
        // The agent remembers what it wrote.
        mine.cls = tag.cls;
      }
      if (word) {
        const mine = mem[word.line]!,
          now = actual[word.line]!;
        if (word.word != mine.word && word.word != now.word) {
          if (now.word != mine.word) return null;
          now.word = word.word;
          wrote = true;
        }
        mine.word = word.word;
      }
      const result = unapplied.length ? (wrote ? "partial" : "dropped") : wrote ? "wrote" : "none";
      outcomes.push({ op: "write", result, unapplied, text: render(actual) });
    }
  }
  return { outcomes, text: render(actual) };
}

/** The law's fixed histories: each a bug that it held, or a case that random histories reach seldom. */
export const MERGE_FIXED: { name: string; history: MergeHistory }[] = [
  {
    // The agent's change of a line to a word that another also gave it, beside a line that another added with the
    // line's old word: the added line was read as the old one, and took the agent's word.
    name: "a-change-both-made-leaves-the-line-another-added-with-the-old-word",
    history: {
      steps: [
        { op: "writeBoth", cls: "c", word: "two" },
        { op: "otherAppend", word: "two" },
        { op: "other", line: 2, word: "x" },
        { op: "writeBoth", cls: "b", word: "x" },
      ],
    },
  },
  {
    // A search showed the agent a line that others changed, beside a line that others added after it: the two read
    // as one change, so the shown line was not taken as seen, and the agent's write of the line as it saw it was
    // told that its change there was not applied.
    name: "a-searched-line-beside-a-line-others-added-is-seen",
    history: {
      steps: [
        { op: "otherAppend", word: "two" },
        { op: "otherTag", line: 2, cls: "b" },
        { op: "grep", line: 2 },
        { op: "otherTag", line: 2, cls: "c" },
        { op: "writeTag", line: 2, cls: "b" },
      ],
    },
  },
  {
    // The agent's change of a line's word to a word that others gave a line that they added after it: the diff of
    // the two read the added line's word as the agent's, so the agent's change was taken for theirs, and lost.
    name: "the-agents-word-beside-a-line-others-added-with-that-word-is-kept",
    history: {
      steps: [
        { op: "edit", line: 2, word: "x" },
        { op: "otherAppend", word: "blue" },
        { op: "otherTag", line: 2, cls: "c" },
        { op: "writeBoth", cls: "c", word: "blue" },
      ],
    },
  },
  {
    name: "write-after-own-edit-keeps-what-others-typed",
    history: {
      steps: [
        { op: "other", line: 1, word: "red" },
        { op: "edit", line: 2, word: "blue" },
        { op: "write", line: 0, word: "one" },
      ],
    },
  },
  {
    name: "second-write-with-no-read-between-keeps-what-others-typed",
    history: {
      steps: [
        { op: "other", line: 1, word: "red" },
        { op: "write", line: 0, word: "one" },
        { op: "write", line: 2, word: "two" },
      ],
    },
  },
  {
    name: "a-search-shows-the-agent-one-line-and-a-list-of-edits-none",
    history: {
      steps: [
        { op: "other", line: 1, word: "red" },
        { op: "grep", line: 0 },
        { op: "write", line: 0, word: "one" },
        { op: "otherAppend", word: "x" },
        { op: "apis" },
        { op: "write", line: 2, word: "two" },
      ],
    },
  },
  {
    name: "others-append-while-the-agent-writes-twice",
    history: {
      steps: [
        { op: "otherAppend", word: "x" },
        { op: "write", line: 0, word: "one" },
        { op: "otherAppend", word: "red" },
        { op: "write", line: 1, word: "two" },
        { op: "write", line: 1, word: "two" },
      ],
    },
  },
  {
    name: "edit-of-a-line-others-changed-says-changed-until-read",
    history: {
      steps: [
        { op: "other", line: 0, word: "red" },
        { op: "edit", line: 0, word: "blue" },
        { op: "write", line: 1, word: "x" },
        { op: "edit", line: 0, word: "blue" },
        { op: "read" },
        { op: "edit", line: 0, word: "blue" },
      ],
    },
  },
  {
    name: "a-tag-both-changed-stays-the-others-and-is-not-written-later",
    history: {
      steps: [
        { op: "otherTag", line: 0, cls: "b" },
        { op: "writeTag", line: 0, cls: "c" },
        { op: "writeTag", line: 1, cls: "c" },
        { op: "write", line: 2, word: "two" },
      ],
    },
  },
  {
    name: "a-write-applied-in-part-says-so",
    history: {
      steps: [
        { op: "otherTag", line: 0, cls: "b" },
        { op: "other", line: 1, word: "red" },
        { op: "writeBoth", cls: "c", word: "two" },
        { op: "writeBoth", cls: "c", word: "x" },
      ],
    },
  },
  {
    name: "a-change-that-the-agent-and-others-both-made-is-made-one-time",
    history: {
      steps: [
        { op: "other", line: 1, word: "two" },
        { op: "otherTag", line: 0, cls: "b" },
        { op: "grep", line: 2 },
        { op: "write", line: 1, word: "two" },
        { op: "writeBoth", cls: "b", word: "red" },
        { op: "other", line: 2, word: "x" },
        { op: "edit", line: 2, word: "x" },
        { op: "write", line: 2, word: "x" },
      ],
    },
  },
  {
    name: "a-line-of-the-agent-after-the-others-new-line-leaves-theirs-one-time",
    history: {
      steps: [
        { op: "otherAppend", word: "two" },
        { op: "other", line: 1, word: "red" },
        { op: "otherTag", line: 2, cls: "c" },
        { op: "grep", line: 0 },
        { op: "writeSeen", word: "blue" },
        { op: "otherAppend", word: "x" },
        { op: "writeSeen", word: "one" },
        { op: "write", line: 0, word: "two" },
      ],
    },
  },
  {
    name: "a-line-that-a-search-showed-is-seen-and-the-others-are-not",
    history: {
      steps: [
        { op: "other", line: 0, word: "two" },
        { op: "other", line: 1, word: "red" },
        { op: "otherTag", line: 1, cls: "b" },
        { op: "grep", line: 1 },
        { op: "edit", line: 1, word: "blue" },
        { op: "write", line: 2, word: "x" },
        { op: "writeTag", line: 1, cls: "c" },
        { op: "edit", line: 0, word: "one" },
      ],
    },
  },
  {
    name: "an-edit-of-every-match-then-a-write-keeps-what-others-typed",
    history: {
      steps: [
        { op: "other", line: 1, word: "two" },
        { op: "otherAppend", word: "red" },
        { op: "editAll", cls: "b" },
        { op: "write", line: 0, word: "blue" },
        { op: "writeTag", line: 2, cls: "c" },
      ],
    },
  },
  {
    name: "an-edit-of-every-match-is-not-remembered-in-a-line-that-others-changed",
    history: {
      steps: [
        { op: "writeTag", line: 1, cls: "b" },
        { op: "otherTag", line: 1, cls: "a" },
        { op: "editAll", cls: "c" },
        { op: "writeTag", line: 1, cls: "b" },
        { op: "writeTag", line: 1, cls: "a" },
      ],
    },
  },
  {
    name: "a-page-edit-then-a-write-keeps-what-others-typed",
    history: {
      steps: [
        { op: "other", line: 1, word: "two" },
        { op: "callEdit", line: 0, word: "red" },
        { op: "write", line: 2, word: "blue" },
        { op: "otherTag", line: 1, cls: "c" },
        { op: "callEdit", line: 1, word: "x" },
        { op: "callEdit", line: 2, word: "x" },
        { op: "writeTag", line: 0, cls: "b" },
      ],
    },
  },
];

/** The same history on the real operations, on a real Workspace and Y.Doc: the agent's content comes from its own memory. */
export async function driveMerges(h: MergeHistory): Promise<{ outcomes: MergeOutcome[]; text: string }> {
  const doc = new DocSet();
  const t = new Y.Text(render(START));
  doc.transact(() => putText(doc, "index.html", t));
  const p: Participant = {
    act: { login: "ada", via: "their agent" },
    author: { user: "ada", name: "Ada", color: "#12a594", kind: "agent" },
    canEdit: () => true,
  };
  const room = {
    doc,
    as: (_p: Participant, fn: () => void) => doc.transact(fn),
    refusal: () => null,
    texts: { needPaths: () => Effect.void },
  } as unknown as Room;
  // Only what these operations reach: the text, and a turn that runs at once. (No versions: a "changed" says only that.)
  const reach = {
    user: { id: "ada", name: "Ada" },
    ws: new Workspace(room, p),
    canEdit: () => true,
    edited: () => {},
    during: (_call: unknown, run: () => Promise<unknown>) => run(),
    versions: { state: () => Promise.reject(new Error("no versions here")) },
  } as unknown as Reach;
  /** A call's answer, or "refused: " and why. */
  const call = (name: string, args: Record<string, unknown>): Promise<string> =>
    runOperation(reach, name, args).then(
      (r) => (r[0]?.type == "text" ? r[0].text : ""),
      (e) => `refused: ${(e as Error).message}`
    );
  /** Others change a piece of a line, as a tab's keystrokes would: `find` in line `i`, replaced. */
  const others = (i: number, find: RegExp, put: string) => {
    const lines = t.toString().split("\n");
    const start = lines.slice(0, i).reduce((n, l) => n + l.length + 1, 0);
    const m = find.exec(lines[i]!)!;
    doc.transact(() => {
      t.delete(start + m.index, m[0].length);
      t.insert(start + m.index, put);
    });
  };
  const parse = (text: string): Line[] =>
    text
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const m = /^<p class="([^"]*)" id="l\d+">([^<]*)<\/p>$/.exec(l);
        if (!m) throw new Error(`not a line of the file: ${l}`);
        return { cls: m[1]!, word: m[2]! };
      });
  let mem = parse(await call("read", { path: "index.html" }));
  const outcomes: MergeOutcome[] = [];
  for (const s of h.steps) {
    if (s.op == "read") mem = parse(await call("read", { path: "index.html" }));
    else if (s.op == "grep") {
      const shown = (await call("grep", { pattern: `id="l${s.line}"`, literal: true })).replace(/^index\.html:\d+:/, "");
      mem[s.line] = parse(shown)[0]!;
    } else if (s.op == "apis") await call("document_api", {});
    else if (s.op == "other") others(s.line, /(?<=>)[^<]*(?=<\/p>)/, s.word);
    else if (s.op == "otherTag") others(s.line, /(?<=class=")[^"]*/, s.cls);
    else if (s.op == "otherAppend")
      doc.transact(() => t.insert(t.length, `${lineOf({ cls: "a", word: s.word }, t.toString().split("\n").length - 1)}\n`));
    else if (s.op == "edit") {
      const mine = mem[s.line]!;
      const said = await call("edit", {
        path: "index.html",
        edits: [{ oldText: lineOf(mine, s.line), newText: lineOf({ ...mine, word: s.word }, s.line) }],
      });
      let result: string;
      if (said.includes("the file changed since")) result = "changed";
      else if (said.startsWith("refused: ")) result = said;
      else if (said.startsWith("No change")) result = "same";
      else {
        result = "edited";
        mine.word = s.word;
      }
      outcomes.push({ op: "edit", result, unapplied: [], text: t.toString() });
    } else if (s.op == "editAll") {
      const cls = mem[0]!.cls;
      const said = await call("edit", {
        path: "index.html",
        edits: [{ oldText: `class="${cls}"`, newText: `class="${s.cls}"`, replaceAll: true }],
      });
      const result = said.startsWith("No change") ? "same" : said.startsWith("Edited index.html") ? "edited" : said;
      if (result == "edited") for (const l of mem) if (l.cls == cls) l.cls = s.cls;
      outcomes.push({ op: "editAll", result, unapplied: [], text: t.toString() });
    } else if (s.op == "callEdit") {
      const mine = mem[s.line]!;
      const said = await call("call_edit", {
        edit: "replace_text",
        input: { selector: `#l${s.line}`, find: mine.word, text: s.word },
      });
      const result = said.startsWith("refused: ") ? "refused" : said.includes("Edited index.html") ? "edited" : "same";
      if (result == "edited") mine.word = s.word;
      outcomes.push({ op: "callEdit", result, unapplied: [], text: t.toString() });
    } else {
      if (s.op == "writeSeen") {
        const now = parse(t.toString());
        mem = [...now, { cls: "a", word: s.word + now.length }];
      } else if (s.op == "write") mem[s.line]!.word = s.word;
      else if (s.op == "writeTag") mem[s.line]!.cls = s.cls;
      else {
        mem[0]!.cls = s.cls;
        mem[2]!.word = s.word;
      }
      const said = await call("write", { path: "index.html", content: render(mem) });
      const result = said.startsWith("No change to index.html.")
        ? "none"
        : said.startsWith("Wrote index.html.")
          ? "wrote"
          : said.startsWith("Partially wrote index.html.")
            ? "partial"
            : said.startsWith("Part of your change to index.html line ")
              ? "dropped"
              : said;
      const unapplied = [...said.matchAll(/index\.html line (\d+)/g)].map((m) => Number(m[1]));
      outcomes.push({ op: "write", result, unapplied, text: t.toString() });
    }
  }
  return { outcomes, text: t.toString() };
}

// ---- A change that the agent's write and others both made (law workspace.write-shared-change) ----
// The agent read `base`; others made it `current`; the agent, which learned of their change by no answer of the
// room's (the person told it), writes `content`. `text` is the file after the write: their change one time.

export const SHARED_CASES = {
  // The same text taken out by both is shared; a text that one took out and the other changed, or took out with
  // more, is not. (`agreed`: the base that withShared gives, where the written text alone does not tell.)
  "a-word-taken-out-by-the-others-and-changed-by-the-agent": {
    base: "<p>one</p>\n<p>NEW</p>\n",
    current: "<p>one</p>\n<p></p>\n",
    content: "<p>one</p>\n<p>OLD</p>\n",
    text: "<p>one</p>\n<p>OLD</p>\n",
    agreed: "<p>one</p>\n<p>NEW</p>\n",
  },
  "two-words-taken-out-by-the-others-and-the-first-of-them-by-the-agent": {
    base: "<p>one NEW point five</p>\n",
    current: "<p>one five</p>\n",
    content: "<p>one point five</p>\n",
    text: "<p>one five</p>\n",
  },
  // (Each took out a word of its own, of the same length: neither removal is the other's, and neither word comes back.)
  "two-words-of-one-length-taken-out-each-by-one": {
    base: "<p>one NEW point old five</p>\n",
    current: "<p>one point old five</p>\n",
    content: "<p>one NEW point five</p>\n",
    text: "<p>one point five</p>\n",
  },
  // (A diff names a word put in or taken out a little to one side when another change is before it: " NEW" or "NEW ".)
  "their-word-and-a-change-of-the-agent-before-it": {
    base: "<title>Old</title>\n<p>one two three</p>\n",
    current: "<title>Old</title>\n<p>one two NEW three</p>\n",
    content: "<title>New title</title>\n<p>one two NEW three</p>\n",
    text: "<title>New title</title>\n<p>one two NEW three</p>\n",
  },
  "the-same-word-taken-out-and-a-change-of-the-agent-before-it": {
    base: "<title>Old</title>\n<p>one NEW point</p>\n",
    current: "<title>Old</title>\n<p>one point</p>\n",
    content: "<title>New title</title>\n<p>one point</p>\n",
    text: "<title>New title</title>\n<p>one point</p>\n",
  },
  "the-same-word": {
    base: "<p>one two three</p>\n",
    current: "<p>one TWO three</p>\n",
    content: "<p>one TWO three</p>\n",
    text: "<p>one TWO three</p>\n",
  },
  "their-word-and-another-word-of-the-agent": {
    base: "<p>one two three</p>\n",
    current: "<p>one TWO three</p>\n",
    content: "<h1>T</h1>\n<p>one TWO four</p>\n",
    text: "<h1>T</h1>\n<p>one TWO four</p>\n",
  },
  "their-word-and-the-next-words-taken-out": {
    base: "<p>one two three</p>\n",
    current: "<p>one TWO three</p>\n",
    content: "<p>one TWO</p>\n",
    text: "<p>one TWO</p>\n",
  },
  "their-word-and-the-words-before-taken-out": {
    base: "<p>one two three</p>\n",
    current: "<p>one TWO three</p>\n",
    content: "<p>TWO three</p>\n",
    text: "<p>TWO three</p>\n",
  },
  "their-word-and-the-words-on-both-sides-taken-out": {
    base: "<p>one two three</p>\n",
    current: "<p>one TWO three</p>\n",
    content: "<p>TWO</p>\n",
    text: "<p>TWO</p>\n",
  },
  "their-word-inside-a-word-of-the-agent": {
    base: "<p>one two three</p>\n",
    current: "<p>one TWO three</p>\n",
    content: "<p>A-TWO-B</p>\n",
    text: "<p>A-TWO-B</p>\n",
  },
  // What they took out is no text that the agent's content has: the agent's word there stays (beside theirs, as before).
  "their-removal-is-not-shared-and-the-agents-word-stays": {
    base: "<p>x x <b>bold</b></p>\n",
    current: "<p>x a-b</p>\n",
    content: "<p>x NEW</p>\n",
    text: "<p>x a-NEW</p>\n",
  },
  "their-word-with-more-after-it": {
    base: "<p>Second point.</p>\n",
    current: "<p>Last point.</p>\n",
    content: "<p>Lastly, a point.</p>\n",
    text: "<p>Lastly, a point.</p>\n",
  },
  "their-word-with-more-before-it": {
    base: "<p>Second point.</p>\n",
    current: "<p>Last point.</p>\n",
    content: "<p>The Last point.</p>\n",
    text: "<p>The Last point.</p>\n",
  },
  "their-sentence-and-one-more": {
    base: "<p>Second point.</p>\n",
    current: "<p>Second point. More.</p>\n",
    content: "<p>Second point. More. And more.</p>\n",
    text: "<p>Second point. More. And more.</p>\n",
  },
  "their-new-paragraph-and-one-after-it": {
    base: "<p>a</p>\n",
    current: "<p>a</p>\n<p>new</p>\n",
    content: "<p>a</p>\n<p>new</p>\n<p>mine</p>\n",
    text: "<p>a</p>\n<p>new</p>\n<p>mine</p>\n",
  },
  "their-paragraph-taken-out-by-both": {
    base: "<p>a</p>\n<p>b</p>\n<p>c</p>\n",
    current: "<p>a</p>\n<p>c</p>\n",
    content: "<p>a</p>\n<p>c!</p>\n",
    text: "<p>a</p>\n<p>c!</p>\n",
  },
  // Their word, in a paragraph that the agent also puts in again changed before it: read by lines, the new paragraph is
  // taken for their paragraph changed, and their word would go in two times.
  "their-word-beside-a-like-paragraph-of-the-agent": {
    base: "<p>We go to Lisbon in May.</p>\n<p>Then Porto.</p>\n",
    current: "<p>We go to Lisbon in June.</p>\n<p>Then Porto.</p>\n",
    content: "<p>We go to Faro in May.</p>\n<p>We go to Lisbon in June.</p>\n<p>Then Porto.</p>\n",
    text: "<p>We go to Faro in May.</p>\n<p>We go to Lisbon in June.</p>\n<p>Then Porto.</p>\n",
  },
  // A word of the agent's that others gave a line they put in before: the line with it is not a line of theirs, so it
  // is not taken for their change (merge.ts, sharedWhole), and the agent's word stays.
  "the-agents-word-that-a-line-put-in-before-has": {
    base: '<p class="a" id="l0">x</p>',
    current: '<p class="a" id="l13">one two</p>\n<p class="a" id="l0">x</p>',
    content: '<p class="a" id="l0">one two</p>',
    text: '<p class="a" id="l13">one two</p>\n<p class="a" id="l0">one two</p>',
  },
  "the-agents-word-that-a-line-put-in-before-has-with-their-class": {
    base: '<p class="a" id="l0">x</p>',
    current: '<p class="a" id="l10">one two</p>\n<p class="b" id="l0">x</p>',
    content: '<p class="b" id="l0">one two</p>',
    text: '<p class="a" id="l10">one two</p>\n<p class="b" id="l0">one two</p>',
  },
  // Their word, made by both in the last line, which has no line break after it: the line is theirs, made one time.
  "the-same-word-in-a-last-line-with-no-line-break-after-lines-put-in-before": {
    base: '<p class="a" id="l0">!!</p>',
    current: '<p class="a" id="l13">x</p>\n<p class="a" id="l10">!!</p>\n<p class="a" id="l0">one two</p>',
    content: '<p class="a" id="l0">one two</p>',
    text: '<p class="a" id="l13">x</p>\n<p class="a" id="l10">!!</p>\n<p class="a" id="l0">one two</p>',
  },
  // Not the same change: the agent did not have their word, so both stay, as two words (merge.ts, apart).
  "another-word-in-the-same-place-keeps-both": {
    base: "<p>one two three</p>\n",
    current: "<p>one TWO three</p>\n",
    content: "<p>one 2 three</p>\n",
    text: "<p>one TWO 2 three</p>\n",
  },
  // Their change is not in the agent's content: it stays, with the agent's own.
  "their-word-that-the-agent-does-not-have-stays": {
    base: "<p>one two three</p>\n<p>z</p>\n",
    current: "<p>one TWO three</p>\n<p>z</p>\n",
    content: "<p>one two three</p>\n<p>Z</p>\n",
    text: "<p>one TWO three</p>\n<p>Z</p>\n",
  },
} as const;
export type SharedCase = keyof typeof SHARED_CASES;
export const SHARED_CASE_NAMES = Object.keys(SHARED_CASES) as [SharedCase, ...SharedCase[]];

/**
 * An agent's operations on a real Workspace with a file, index.html (and `more` files): its text, and a call's answer
 * (or "refused: " and why).
 */
export function agentOn(
  base: string,
  more: Record<string, string> = {}
): { t: Y.Text; doc: DocSet; call: (op: string, args: Record<string, unknown>) => Promise<string> } {
  const doc = new DocSet();
  const t = new Y.Text(base);
  doc.transact(() => {
    putText(doc, "index.html", t);
    for (const [path, text] of Object.entries(more)) putText(doc, path, new Y.Text(text));
  });
  const p: Participant = {
    act: { login: "ada", via: "their agent" },
    author: { user: "ada", name: "Ada", color: "#12a594", kind: "agent" },
    canEdit: () => true,
  };
  const room = {
    doc,
    as: (_p: Participant, fn: () => void) => doc.transact(fn),
    refusal: () => null,
    texts: { needPaths: () => Effect.void },
  } as unknown as Room;
  const reach = {
    user: { id: "ada", name: "Ada" },
    ws: new Workspace(room, p),
    canEdit: () => true,
    edited: () => {},
    during: (_call: unknown, run: () => Promise<unknown>) => run(),
    // (One old version, of any name: the file as it began.)
    versions: {
      state: () => Promise.reject(new Error("no versions here")),
      files: () => Promise.resolve(new Map([["index.html", new TextEncoder().encode(base)]])),
    },
  } as unknown as Reach;
  const call = (op: string, args: Record<string, unknown>): Promise<string> =>
    runOperation(reach, op, args).then(
      (r) => (r[0]?.type == "text" ? r[0].text : ""),
      (e) => `refused: ${(e as Error).message}`
    );
  return { t, doc, call };
}

/** The case on a real Workspace: the file after the agent's write, and what the write said. */
export async function driveShared(name: SharedCase): Promise<{ text: string; said: string; agreed?: string }> {
  const c: { base: string; current: string; content: string; agreed?: string } = SHARED_CASES[name];
  const { t, doc, call } = agentOn(c.base);
  await call("read", { path: "index.html" });
  doc.transact(() => {
    t.delete(0, t.length);
    t.insert(0, c.current);
  });
  const said = await call("write", { path: "index.html", content: c.content });
  const agreed = c.agreed != null ? { agreed: withShared(c.base, c.current, c.content) } : {};
  return { text: t.toString(), said: said.split(".")[0]!, ...agreed };
}
