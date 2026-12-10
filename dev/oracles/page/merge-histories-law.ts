// The merge's law over histories with paragraphs joined and cut (document/model/merge.ts; the histories and the count
// of what is wrong: ./merge-histories.ts). It holds the cases of the review of step 66 (the rewrite of rebaseOnce,
// 2026-12-10): histories and texts that the merge gets right, which a change of it is to keep. Imported by
// page-merge-tree.oracle.test.ts.
//
// HELD: histories as a page that comes back; the merged page has nothing wrong by the history's count of words.
// TEXTS: the three texts as they are (the base that the room last said, the room's text, the returning page's), with
// the merged text, or the words that it keeps one time; no throw, and every line a paragraph. In the first six a
// rewrite lost a word that she typed, or threw: in the page's adopt (page-runtime/room/collab.ts) the kept replica is
// taken out of the browser before the merge runs, so a throw there leaves nothing of what the tab typed off the network.
//
// Not held: KNOWN, the histories that the merge gets wrong today, each with what it has wrong (`wrong`, in the words
// of ./merge-histories.ts). They are skipped; MERGE_KNOWN=1 runs them, and one that passes then goes to HELD. No law
// over random histories either: of 30,000 (seed 11, half of them with lines joined, cut, put in or taken out) the
// merge has something wrong in 6,157 as a page that comes back. `bun dev/oracles/page/merge-histories.ts` counts them.
// The comment over each history: the base + the room's text + the returning side's.

import { Text } from "@codemirror/state";
import { describe, expect, test } from "bun:test";
import { rebaseOnce } from "../../../document/model/merge.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { type History, type Path, wrongs } from "./merge-histories.ts";

type Case = { path: Path; history: History };

const HELD: Record<string, Case> = {
  // "<p>one two</p>\n" + "<p>oner0</p>\n<p>two</p>\n" + "<p>two</p>\n"
  "a-line-that-both-cut-in-two-the-rooms-letters-in-the-first-half-and-the-first-half-taken-out-by-the-other": {
    path: "once",
    history: {
      lines: [2],
      pool: "apart",
      shared: [{ t: "split", line: 4, at: 0 }],
      room: [{ t: "letters", line: 0, at: 3 }],
      back: [{ t: "unline", line: 2 }],
    },
  },
  // "<p>a b</p>\n<p>a</p>\n<p>b</p>\n" + "<p>a b</p>\n<p>a b</p>\n" + "<p>a b a b</p>\n"
  "lines-that-both-joined-each-two-of-them": {
    path: "once",
    history: {
      lines: [2, 1, 1],
      pool: "same",
      shared: [],
      room: [{ t: "join", line: 4 }],
      back: [
        { t: "join", line: 1 },
        { t: "join", line: 2 },
      ],
    },
  },
  // "<p>one</p>\n<p>two</p>\n" + "<p>one two</p>\n" + "<p>oneb0 two</p>\n"
  "letters-typed-off-the-network-in-a-line-that-both-joined": {
    path: "once",
    history: { lines: [1, 1], pool: "apart", shared: [{ t: "join", line: 4 }], room: [], back: [{ t: "letters", line: 3, at: 4 }] },
  },
  // "<p>one two</p>\n<p>three</p>\n" + "<p>one twor0 three</p>\n" + "<p>B0 two</p>\n<p>three</p>\n"
  "a-word-changed-in-a-line-that-the-room-joined-to-the-next": {
    path: "once",
    history: {
      lines: [2, 1],
      pool: "apart",
      shared: [],
      room: [
        { t: "letters", line: 2, at: 1 },
        { t: "join", line: 0 },
      ],
      back: [{ t: "change", line: 4, at: 0 }],
    },
  },
  // "<p>one two three four</p>\n<p>five</p>\n" + "<p>one two S0 four</p>\n<p>five</p>\n" + "<p>one</p>\n<p>two S0</p>\n<p>four</p>\n<p>five</p>\n"
  "a-word-that-both-have-in-a-line-that-she-cut-in-three": {
    path: "once",
    history: {
      lines: [4, 1],
      pool: "apart",
      shared: [{ t: "change", line: 0, at: 2 }],
      room: [],
      back: [
        { t: "split", line: 2, at: 3 },
        { t: "split", line: 4, at: 5 },
      ],
    },
  },
  // "<p>a b a</p>\n<p>b c a a</p>\n" + "<p>a b a</p>\n<p>b S0 a a</p>\n" + "<p>a b a b S0 a a</p>\n"
  "a-word-that-both-have-in-a-line-that-she-joined-to-the-one-before": {
    path: "once",
    history: { lines: [3, 4], pool: "same", shared: [{ t: "change", line: 3, at: 1 }], room: [], back: [{ t: "join", line: 2 }] },
  },
  // "<p>one</p>\n<p>two three</p>\n<p>four</p>\n" + "<p>R0</p>\n<p>two three</p>\n<p>four</p>\n" + "<p>one two three</p>\n<p>B1x</p>\n<p>four</p>\n"
  "a-word-that-the-room-changed-where-the-other-joined-its-line-to-the-next": {
    path: "once",
    history: {
      lines: [1, 2, 1],
      pool: "apart",
      shared: [],
      room: [{ t: "change", line: 0, at: 5 }],
      back: [
        { t: "join", line: 3 },
        { t: "line", line: 3, words: 0 },
      ],
    },
  },
  // "<p>the then there these</p>\n<p>this that than</p>\n" + "<p>R0x</p>\n<p>the then there</p>\n<p>these</p>\n<p>this that than</p>\n" + "<p>the then there theseb1 this that than</p>\n"
  "letters-she-typed-off-the-network-in-a-line-that-the-room-cut": {
    path: "once",
    history: {
      lines: [4, 3],
      pool: "alike",
      shared: [],
      room: [
        { t: "line", line: 0, words: 0 },
        { t: "split", line: 4, at: 2 },
      ],
      back: [
        { t: "join", line: 2 },
        { t: "letters", line: 2, at: 3 },
      ],
    },
  },
  // "<p>the then there these this</p>\n<p>that</p>\n<p>than thin tin ten</p>\n<p>tens</p>\n" + "<p>the</p>\n<p>then there these this</p>\n<p>that</p>\n<p>than R0 thin tin</p>\n<p>ten</p>\n" + "<p>the B1</p>\n<p>then there these this</p>\n<p>thatb0</p>\n<p>than thin tin ten</p>\n"
  "words-that-neither-took-out-where-both-cut-and-took-out-lines": {
    path: "once",
    history: {
      lines: [5, 1, 4, 1],
      pool: "alike",
      shared: [
        { t: "split", line: 4, at: 4 },
        { t: "unline", line: 4 },
      ],
      room: [
        { t: "add", line: 3, at: 1 },
        { t: "split", line: 3, at: 3 },
      ],
      back: [
        { t: "letters", line: 2, at: 1 },
        { t: "add", line: 0, at: 5 },
      ],
    },
  },
  // "<p>one two</p>\n<p>three four five six</p>\n<p>seven eight nine ten</p>\n<p>eleven</p>\n" + "<p>one two</p>\n<p>R1x R1y R1z</p>\n<p>three four five six</p>\n<p>seven eight nine ten</p>\n" + "<p>one two three four five six</p>\n<p>seven eight nine ten</p>\n<p>S0</p>\n"
  "two-lines-joined-beside-the-rooms-new-line": {
    path: "once",
    history: {
      lines: [2, 4, 4, 1],
      pool: "apart",
      shared: [{ t: "change", line: 3, at: 2 }],
      room: [
        { t: "unline", line: 3 },
        { t: "line", line: 4, words: 2 },
      ],
      back: [{ t: "join", line: 0 }],
    },
  },
  // "<p>a b a b</p>\n<p>c a a b a</p>\n<p>b c a a</p>\n<p>b a</p>\n" + "<p>a b a b c R0 a a b a</p>\n<p>b c a a</p>\n<p>b a</p>\n" + "<p>a b a b c a a b a</p>\n<p>b c a a b a</p>\n"
  "two-lines-joined-beside-the-rooms-new-word": {
    path: "once",
    history: {
      lines: [4, 5, 4, 2],
      pool: "same",
      shared: [{ t: "join", line: 0 }],
      room: [{ t: "add", line: 3, at: 5 }],
      back: [{ t: "join", line: 4 }],
    },
  },
  // "<p>the then there these</p>\n" + "<p>ther2 there</p>\n" + "<p>B0 thenb1 thereb2 these</p>\n"
  "the-rooms-letters-at-a-words-end-beside-the-others-letters-and-word": {
    path: "once",
    history: {
      lines: [4],
      pool: "alike",
      shared: [],
      room: [
        { t: "drop", line: 1, at: 3 },
        { t: "drop", line: 0, at: 4 },
        { t: "letters", line: 0, at: 4 },
      ],
      back: [
        { t: "change", line: 0, at: 4 },
        { t: "letters", line: 4, at: 1 },
        { t: "letters", line: 0, at: 2 },
      ],
    },
  },
  // "<p>the then there these</p>\n<p>this that than thin</p>\n<p>tin</p>\n<p>ten</p>\n" + "<p>the thens0 there these this that than thin</p>\n<p>tin</p>\n<p>ten</p>\n" + "<p>the there</p>\n<p>these this that than thin</p>\n<p>tin</p>\n<p>ten</p>\n"
  "a-word-taken-out-off-the-network-beside-a-line-cut-again": {
    path: "once",
    history: {
      lines: [4, 4, 1, 1],
      pool: "alike",
      shared: [
        { t: "letters", line: 0, at: 5 },
        { t: "join", line: 4 },
      ],
      room: [],
      back: [
        { t: "drop", line: 0, at: 1 },
        { t: "split", line: 3, at: 1 },
      ],
    },
  },
  // "<p>the then</p>\n" + "<p>then R0</p>\n" + "<p>then B0</p>\n"
  "both-take-the-first-word-out-and-each-types-a-word-at-the-lines-end": {
    path: "once",
    history: {
      lines: [2],
      pool: "alike",
      shared: [],
      room: [
        { t: "add", line: 0, at: 2 },
        { t: "drop", line: 0, at: 0 },
      ],
      back: [
        { t: "add", line: 0, at: 2 },
        { t: "drop", line: 0, at: 0 },
      ],
    },
  },
  // "<p>the then there</p>\n" + "<p>thes0 then R0</p>\n" + "<p>thes0 thenb0 there</p>\n"
  "letters-she-typed-at-a-words-end-beside-the-rooms-word-for-the-next": {
    path: "once",
    history: {
      lines: [3],
      pool: "alike",
      shared: [{ t: "letters", line: 0, at: 0 }],
      room: [{ t: "change", line: 0, at: 2 }],
      back: [{ t: "letters", line: 0, at: 1 }],
    },
  },
};

const KNOWN: Record<string, Case & { wrong: string }> = {
  // "<p>one two</p>\n<p>three</p>\n<p>four</p>\n" + "<p>four</p>\n" + "<p>one two three</p>\n<p>four B0</p>\n"
  "a-page-comes-back-to-a-room-that-took-lines-out": {
    path: "once",
    history: {
      lines: [2, 1, 1],
      pool: "apart",
      shared: [{ t: "join", line: 3 }],
      room: [{ t: "unline", line: 0 }],
      back: [{ t: "add", line: 1, at: 5 }],
    },
    wrong: "threw",
  },
  // "<p>a b a b</p>\n<p>c a a</p>\n<p>b</p>\n" + "<p>a b a</p>\n<p>b</p>\n<p>c a a</p>\n<p>b</p>\n" + "<p>a b a b c a a</p>\n<p>B0 b</p>\n"
  "a-page-comes-back-to-a-room-that-cut-a-line-in-two": {
    path: "once",
    history: {
      lines: [4, 3, 1],
      pool: "same",
      shared: [{ t: "join", line: 0 }],
      room: [
        { t: "split", line: 0, at: 3 },
        { t: "split", line: 0, at: 2 },
      ],
      back: [{ t: "add", line: 3, at: 0 }],
    },
    wrong: "threw",
  },
  // "<p>one two</p>\n<p>three</p>\n<p>four</p>\n" + "<p>oner0 two three</p>\n<p>four</p>\n" + "<p>one two three</p>\n<p>fourb0</p>\n"
  "an-agents-write-beside-letters-typed-in-a-line-that-both-joined": {
    path: "write",
    history: {
      lines: [2, 1, 1],
      pool: "apart",
      shared: [{ t: "join", line: 0 }],
      room: [{ t: "letters", line: 4, at: 0 }],
      back: [{ t: "letters", line: 3, at: 0 }],
    },
    wrong: "threw",
  },
  // "<p>one two</p>\n<p>three</p>\n<p>four</p>\n" + "<p>one two</p>\n<p>R0x</p>\n<p>three</p>\n<p>four</p>\n" + "<p>one two three</p>\n<p>four B0</p>\n"
  "a-file-arrives-with-two-lines-joined-where-the-room-put-a-line-in": {
    path: "whole",
    history: {
      lines: [2, 1, 1],
      pool: "apart",
      shared: [],
      room: [{ t: "line", line: 1, words: 0 }],
      back: [
        { t: "add", line: 2, at: 5 },
        { t: "join", line: 0 },
      ],
    },
    wrong: "threw",
  },
  // "<p>the then there</p>\n<p>these</p>\n<p>this that than thin tin</p>\n<p>ten tens</p>\n" + "<p>these</p>\n<p>this that than thin tin ten tens</p>\n" + "<p>these</p>\n<p>this that than thin B0 ten tens</p>\n"
  "a-word-she-typed-off-the-network-where-both-joined-the-lines": {
    path: "once",
    history: {
      lines: [3, 1, 5, 2],
      pool: "alike",
      shared: [
        { t: "join", line: 2 },
        { t: "unline", line: 3 },
      ],
      room: [],
      back: [{ t: "change", line: 3, at: 4 }],
    },
    wrong: "lost back B0, back back tin",
  },
  // "<p>a</p>\n<p>b</p>\n<p>a b c a a</p>\n<p>b a b c</p>\n" + "<p>a</p>\n<p>b</p>\n<p>a b c a a b a b c</p>\n" + "<p>a</p>\n<p>b</p>\n<p>a b c a a B2 a b c</p>\n"
  "a-word-she-typed-off-the-network-where-she-joined-and-cut-the-lines-again": {
    path: "once",
    history: {
      lines: [1, 1, 5, 4],
      pool: "same",
      shared: [{ t: "join", line: 2 }],
      room: [],
      back: [
        { t: "join", line: 0 },
        { t: "split", line: 2, at: 1 },
        { t: "change", line: 2, at: 5 },
      ],
    },
    wrong: "lost back B2",
  },
  // "<p>the then</p>\n<p>there</p>\n<p>these</p>\n<p>this</p>\n" + "<p>the S0 R0</p>\n<p>there</p>\n<p>these</p>\n<p>this</p>\n" + "<p>the S0 then</p>\n<p>there</p>\n<p>these</p>\n<p>this</p>\n"
  "a-word-that-both-have-and-the-base-has-not": {
    path: "once",
    history: {
      lines: [2, 1, 1, 1],
      pool: "alike",
      shared: [{ t: "add", line: 4, at: 4 }],
      room: [{ t: "change", line: 0, at: 2 }],
      back: [],
    },
    wrong: "twice shared S0",
  },
  // "<p>a b a</p>\n" + "<p>a R0 as0</p>\n" + "<p>a b as0</p>\n"
  "letters-that-both-have-at-a-words-end": {
    path: "once",
    history: { lines: [3], pool: "same", shared: [{ t: "letters", line: 3, at: 2 }], room: [{ t: "change", line: 3, at: 4 }], back: [] },
    wrong: "twice shared s0",
  },
  // "<p>one</p>\n<p>two</p>\n" + "<p>R0 one</p>\n<p>two</p>\n" + "<p>two</p>\n"
  "her-word-typed-in-a-line-that-the-other-took-out": {
    path: "once",
    history: { lines: [1, 1], pool: "apart", shared: [], room: [{ t: "add", line: 2, at: 2 }], back: [{ t: "unline", line: 4 }] },
    wrong: "tags",
  },
  // "<p>a</p>\n<p>b</p>\n<p>a</p>\n<p>b</p>\n" + "<p>a</p>\n<p>b</p>\n<p>S0 b</p>\n" + "<p>a</p>\n<p>b</p>\n<p>S0</p>\n<p>b</p>\n"
  "a-word-that-both-have-beside-a-line-that-the-room-joined": {
    path: "once",
    history: { lines: [1, 1, 1, 1], pool: "same", shared: [{ t: "change", line: 2, at: 0 }], room: [{ t: "join", line: 2 }], back: [] },
    wrong: "twice shared S0, tags",
  },
  // "<p>the</p>\n<p>then</p>\n<p>there</p>\n" + "<p>the</p>\n<p>there</p>\n" + "<p>B0x</p>\n<p>the</p>\n<p>there</p>\n"
  "a-line-that-neither-took-out-where-one-put-a-line-in-before-it": {
    path: "once",
    history: { lines: [1, 1, 1], pool: "alike", shared: [{ t: "unline", line: 4 }], room: [], back: [{ t: "line", line: 4, words: 0 }] },
    wrong: "gone page the",
  },
  // "<p>one two</p>\n<p>three four</p>\n<p>five</p>\n<p>six</p>\n" + "<p>one two</p>\n<p>three</p>\n<p>four</p>\n<p>five</p>\n<p>six</p>\n" + "<p>one two three four</p>\n<p>six</p>\n"
  "lines-that-one-cut-and-the-other-joined": {
    path: "once",
    history: {
      lines: [2, 2, 1, 1],
      pool: "apart",
      shared: [],
      room: [{ t: "split", line: 1, at: 5 }],
      back: [
        { t: "join", line: 0 },
        { t: "unline", line: 4 },
      ],
    },
    wrong: "twice page three, twice page four, back back five",
  },
  // "<p>one</p>\n<p>two</p>\n" + "<p>one</p>\n" + "<p>one two</p>\n"
  "a-line-that-the-room-took-out-and-the-other-joined-to-the-line-before": {
    path: "once",
    history: { lines: [1, 1], pool: "apart", shared: [], room: [{ t: "unline", line: 1 }], back: [{ t: "join", line: 0 }] },
    wrong: "back room two",
  },
  // "<p>the</p>\n<p>then</p>\n" + "<p>the R0</p>\n" + "<p>then</p>\n"
  "the-rooms-typed-word-beside-a-word-taken-out": {
    path: "once",
    history: {
      lines: [1, 1],
      pool: "alike",
      shared: [],
      room: [
        { t: "change", line: 3, at: 5 },
        { t: "join", line: 2 },
      ],
      back: [{ t: "unline", line: 2 }],
    },
    wrong: "lost room R0, back back the, stranger R0n",
  },
  // "<p>the</p>\n<p>then there these this</p>\n<p>that than thin tin</p>\n" + "<p>the</p>\n<p>then there these this</p>\n<p>that than R0 tin</p>\n" + "<p>the</p>\n<p>then there these this</p>\n<p>than tin</p>\n"
  "her-typed-word-in-a-line-where-the-agent-took-two-words-out": {
    path: "write",
    history: {
      lines: [1, 4, 4],
      pool: "alike",
      shared: [],
      room: [{ t: "change", line: 2, at: 2 }],
      back: [
        { t: "drop", line: 2, at: 4 },
        { t: "drop", line: 2, at: 4 },
      ],
    },
    wrong: "lost room R0, gone page than, stranger thaR0",
  },
  // "<p>the</p>\n<p>then</p>\n<p>there</p>\n" + "<p>then</p>\n<p>R0x R0y R0z</p>\n<p>there</p>\n" + "<p>then</p>\n<p>there</p>\n"
  "the-rooms-new-line-where-both-took-a-line-out": {
    path: "write",
    history: { lines: [1, 1, 1], pool: "alike", shared: [{ t: "unline", line: 0 }], room: [{ t: "line", line: 3, words: 2 }], back: [] },
    wrong: "gone page then, stranger n, tags",
  },
  // "<p>the then there</p>\n<p>these this that than thin</p>\n" + "<p>the</p>\n<p>then</p>\n" + "<p>the then</p>\n<p>these this that than B0 thin</p>\n"
  "the-agents-typed-word-in-a-line-that-the-room-took-out": {
    path: "write",
    history: {
      lines: [3, 5],
      pool: "alike",
      shared: [{ t: "drop", line: 2, at: 2 }],
      room: [
        { t: "unline", line: 3 },
        { t: "split", line: 1, at: 5 },
      ],
      back: [{ t: "add", line: 1, at: 4 }],
    },
    wrong: "lost back B0, twice page the, gone page then, stranger B0n",
  },
  // "<p>the</p>\n<p>then there these</p>\n<p>this that than thin</p>\n" + "<p>the</p>\n<p>then there these</p>\n<p>this than</p>\n" + "<p>the</p>\n<p>then there these</p>\n<p>this B0 than thin</p>\n"
  "a-files-new-word-where-the-room-took-two-words-out": {
    path: "whole",
    history: {
      lines: [1, 3, 4],
      pool: "alike",
      shared: [],
      room: [
        { t: "drop", line: 2, at: 1 },
        { t: "drop", line: 2, at: 2 },
      ],
      back: [{ t: "change", line: 2, at: 5 }],
    },
    wrong: "lost back B0, gone page than, stranger B0n",
  },
  // "<p>the</p>\n<p>then there</p>\n<p>these</p>\n<p>this</p>\n" + "<p>the then there</p>\n<p>these</p>\n<p>this</p>\n" + "<p>then</p>\n<p>there</p>\n<p>these</p>\n<p>this</p>\n"
  "a-file-with-a-line-cut-where-the-room-joined-two": {
    path: "whole",
    history: {
      lines: [1, 2, 1, 1],
      pool: "alike",
      shared: [],
      room: [{ t: "join", line: 0 }],
      back: [
        { t: "unline", line: 4 },
        { t: "split", line: 3, at: 0 },
      ],
    },
    wrong: "back back the, gone page then, stranger n, tags",
  },
};

const p = (...lines: string[]) => lines.map((l) => `<p>${l}</p>\n`).join("");
const TEXTS: Record<string, { base: string; room: string; back: string; want?: string; keeps?: string[] }> = {
  // Both have the two paragraphs joined (she pressed Backspace at the second one's start; the room stored it and lost
  // its history), and the base has not. Off the network she typed one word more.
  "her-word-typed-after-a-join-that-both-have-is-kept": {
    base: p("one two", "three"),
    room: p("one two three"),
    back: p("one two HERS three"),
    want: p("one two HERS three"),
  },
  "her-letters-typed-after-a-join-that-both-have-are-kept": {
    base: p("one two", "three"),
    room: p("one two three"),
    back: p("one twos three"),
    want: p("one twos three"),
  },
  "both-joined-two-paragraphs-and-she-joined-a-third": {
    base: p("one", "two three four", "five six seven eight", "nine"),
    room: p("one", "two three four five six seven eight", "nine"),
    back: p("one", "two three four five six seven eight nine"),
    want: p("one", "two three four five six seven eight nine"),
  },
  "both-joined-two-paragraphs-the-room-cut-another-and-she-typed-letters-in-each": {
    base: p("one two three four", "five six seven eight nine", "ten eleven"),
    room: p("one two three four five six seven eight nine", "ten", "eleven"),
    back: p("one two threes four five six seven eight nine", "ten elevens"),
    want: p("one two threes four five six seven eight nine", "ten", "elevens"),
  },
  "the-room-joined-two-paragraphs-and-she-took-the-first-out-and-typed-in-the-second": {
    base: p("one two", "three"),
    room: p("one two three"),
    back: p("three HERS"),
    want: p("one two three HERS"),
  },
  // (The words that the room took out come back with hers: not held.)
  "the-room-took-a-paragraph-out-and-she-joined-it-to-the-one-before-and-typed-there": {
    base: p("one two three four", "five six seven"),
    room: p("one two three four"),
    back: p("one two three four HERS six seven"),
    keeps: ["HERS"],
  },
  // (No paragraph changed.)
  "both-took-the-first-word-out-and-each-typed-a-word-at-the-end": {
    base: p("the then"),
    room: p("then ROOM"),
    back: p("then HERS"),
    want: p("then ROOM HERS"),
  },
  "both-joined-two-paragraphs-and-she-typed-letters-in-the-first": {
    base: p("one", "two"),
    room: p("one two"),
    back: p("ones two"),
    want: p("ones two"),
  },
  "a-word-that-both-have-in-a-paragraph-that-she-cut-in-three": {
    base: p("one two three four", "five"),
    room: p("one two BOTH four", "five"),
    back: p("one", "two BOTH", "four", "five"),
    want: p("one", "two BOTH", "four", "five"),
  },
  "both-cut-a-paragraph-in-two-the-room-typed-letters-in-the-first-and-she-took-it-out": {
    base: p("one two"),
    room: p("ones", "two"),
    back: p("two"),
    want: p("ones", "two"),
  },
  // (A paragraph that both put in. "one", which she took out, comes back in its paragraph: not held.)
  "a-paragraph-that-both-put-in-the-rooms-new-one-after-it-and-a-paragraph-taken-out-by-each": {
    base: p("one", "two"),
    room: p("BOTH", "ROOM", "one"),
    back: p("BOTH", "two"),
    keeps: ["BOTH", "ROOM"],
  },
};

type Name = { name: string };
const NAMES = [...Object.keys(HELD), ...Object.keys(TEXTS)];
const said = (c: Case) =>
  wrongs(c.history, c.path).wrong.map((w) => `${w.kind} ${w.side} ${w.kind == "threw" ? "" : w.word}`.replace(/\s+/g, " ").trim());

/** A text case as it merges: the text (where the case has one), whether every line is a paragraph, and how many times each kept word is there. */
function merged(name: string) {
  const c = TEXTS[name]!;
  let text: string;
  try {
    text = rebaseOnce(c.base, c.room, c.back)
      .apply(Text.of(c.room.split("\n")))
      .toString();
  } catch (e) {
    text = `threw ${e}`;
  }
  return {
    text: c.want == null ? null : text,
    paragraphs: /^(<p>[^<>]*<\/p>\n)*$/.test(text),
    times: (c.keeps ?? []).map((w) => text.split(w).length - 1),
  };
}

defineOracle<Name, Name, unknown>({
  id: "page.merge-histories",
  owns: ["document/model/merge.ts"],
  law: {
    id: "merge-with-paragraphs-joined-and-cut",
    statement:
      "A page that comes back to a room where paragraphs were joined, cut, put in or taken out, by the room, by her, or by both with a base that is behind: in each held history every typed word and every letter typed at a word's end is there one time, no word that one took out is there, no word that neither took out is gone, every word is a word of one of the two texts, and every line is a paragraph; in each held text the merged text is the one given, or keeps the given words one time; and the merge does not throw.",
    authority: "document/model/merge.ts",
  },
  histories: { fixed: NAMES.map((name) => ({ name, history: { name } })) },
  model: (h) => {
    const c = TEXTS[h.name];
    return c ? { text: c.want ?? null, paragraphs: true, times: (c.keeps ?? []).map(() => 1) } : [];
  },
  targets: [{ name: "real", kind: "real", drive: (h, observe) => observe("merged", HELD[h.name] ? said(HELD[h.name]!) : merged(h.name)) }],
  check: (_h, trace, expected) =>
    differs("merge-with-paragraphs-joined-and-cut", "merged", trace.find((o) => o.checkpoint == "merged")?.value, expected) ?? pass,
});

describe("page.merge-histories: known, not held (MERGE_KNOWN=1 runs them)", () => {
  for (const [name, c] of Object.entries(KNOWN))
    test.skipIf(!process.env.MERGE_KNOWN)(`${c.path}: ${name} (${c.wrong})`, () => expect(said(c)).toEqual([]));
});
