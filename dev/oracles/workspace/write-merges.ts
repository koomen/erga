// The model and the driver of the law workspace.write-merges (workspace-room.oracle.test.ts): an agent that edits
// and writes a file from what it remembers of it (what it read, with its own edits and writes), while others change
// the same file. The agent never reads again unless the history says so: that is the case the law is for. It calls
// the document's operations, as an agent's tools do; grep and document_api show it no file, so they change nothing
// of what it remembers. An edit of its own (one line, every match of a class, or a page's edit by call_edit) adds only
// that edit to what it remembers.
//
// The file is a list of lines, <p class="C" id="lN">WORD</p>. A change is to one line's word (its text) or to its
// class (inside its tag). The model merges line by line, three ways: the agent's change is what its content differs in
// from its memory; what others changed stays. A tag that both changed keeps the others' value, and the write says so.
// A change that the agent and others both made, the same one, is made one time. A word that both changed, each to
// another word, is outside this law (the model answers null).

import { Schema } from "effect";
import * as Y from "yjs";
import { type Reach, runOperation } from "../../../document/api/operations.ts";
import { files as yFiles } from "../../../document/model/content.ts";
import type { Participant, Room } from "../../../document/room/room.ts";
import { Workspace } from "../../../document/room/workspace.ts";

const LINES = [0, 1, 2] as const;
const WORDS = ["one", "two", "red", "blue", "x"] as const;
const CLASSES = ["a", "b", "c"] as const;

export const MergeHistorySchema = Schema.Struct({
  steps: Schema.Array(
    Schema.Union([
      Schema.Struct({ op: Schema.Literal("read") }),
      Schema.Struct({ op: Schema.Literal("grep") }),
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
    else if (s.op == "grep" || s.op == "apis") continue;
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

/** The same history on the real operations, on a real Workspace and Y.Doc: the agent's content comes from its own memory. */
export async function driveMerges(h: MergeHistory): Promise<{ outcomes: MergeOutcome[]; text: string }> {
  const doc = new Y.Doc();
  const t = new Y.Text(render(START));
  doc.transact(() => yFiles(doc).set("index.html", t));
  const p: Participant = {
    act: { login: "ada", via: "their agent" },
    author: { user: "ada", name: "Ada", color: "#12a594", kind: "agent" },
    canEdit: () => true,
  };
  const room = { doc, as: (_p: Participant, fn: () => void) => doc.transact(fn), refusal: () => null } as unknown as Room;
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
    else if (s.op == "grep") await call("grep", { pattern: "class=" });
    else if (s.op == "apis") await call("document_api", {});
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
      if (s.op == "write") mem[s.line]!.word = s.word;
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
