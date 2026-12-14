// The merge's law over histories with paragraphs joined and cut (document/model/merge.ts; the histories and the count
// of what is wrong: ./merge-histories.ts). It holds the cases of the review of step 66 (the rewrite of rebaseOnce,
// 2026-12-10): histories and texts that the merge gets right, which a change of it is to keep. Imported by
// merge-tree-laws.ts.
//
// HELD: histories as a page that comes back; the merged page has nothing wrong by the history's count of words.
// TEXTS: the three texts as they are (the base that the room last said, the room's text, the returning page's, as a
// page that comes back unless `path` says another way), with the merged text, or the words that it keeps one time,
// each as a word; no throw, and every line a paragraph (but in those marked `html`, of elements in elements, where
// the text is given). In the first six a rewrite lost a word that she typed, or threw: in the page's adopt
// (page-runtime/room/collab.ts) the kept replica is taken out of the browser before the merge runs, so a throw there
// leaves nothing of what the tab typed off the network.
//
// Not held: KNOWN, the histories that the merge gets wrong today, each with what it has wrong (`wrong`, in the words
// of ./merge-histories.ts). They are skipped; MERGE_KNOWN=1 runs them, and one that passes then goes to HELD. Over
// random histories, a ratchet (`WRONG`): those of seeds 1 to 1,000 that the merge gets right stay right.
// `bun dev/oracles/page/merge-histories.ts` counts what it has wrong in many more.
// The comment over each history: the base + the room's text + the returning side's.
//
// Survivors: 140 of the 165 faults that gaps.ts plants in the lines of steps 67 and 68 (tags.ts: innermost; merge.ts: tight,
// and the gone and split parts of rebaseWithDrops) are caught, by merge-tree-laws.ts.
//   - tight: `blocks` for any change of theirs (1), and the ends of the loops and of the cut (8, 2 of them timeouts):
//     a cut that the bare check lets through has tags and spaces at its ends, so one more or less of them, or the
//     change of theirs at an end, gives the same join.
//   - The early returns with no tags and no change left out, the word diff there, and `split` true from the start (4):
//     the same changes.
//   - The split's `at == from` and `el.open.from > at` (5): only a change of theirs that takes out two elements, and
//     puts text in, in one hunk, tells them apart; the word diff makes those two hunks.
//   - The gone element's place: its line break, the space between its words, and the sort of the kept changes (7):
//     the seams (apart) and the tie of two changes at one place give the same text.

import { describe, expect, test } from "bun:test";
import { defineOracle, differs, pass } from "../index.ts";
import { type History, MAIN, PATHS, type Path, paths, random, rng, wrongs } from "./merge-histories.ts";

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
    history: {
      lines: [1, 1],
      pool: "apart",
      shared: [{ t: "join", line: 4 }],
      room: [],
      back: [{ t: "letters", line: 3, at: 4 }],
    },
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
    history: {
      lines: [3, 4],
      pool: "same",
      shared: [{ t: "change", line: 3, at: 1 }],
      room: [],
      back: [{ t: "join", line: 2 }],
    },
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
  // "<p>one</p>\n<p>two</p>\n" + "<p>R0 one</p>\n<p>two</p>\n" + "<p>two</p>\n"
  "her-word-typed-in-a-line-that-the-other-took-out": {
    path: "once",
    history: {
      lines: [1, 1],
      pool: "apart",
      shared: [],
      room: [{ t: "add", line: 2, at: 2 }],
      back: [{ t: "unline", line: 4 }],
    },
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
  },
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
  },
  // The pairing vote of the agreed text (merge.ts, agreedSlice; the review of rebaseOnce, 2026-12-10).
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
  },
  // "<p>a b a</p>\n" + "<p>a R0 as0</p>\n" + "<p>a b as0</p>\n"
  "letters-that-both-have-at-a-words-end": {
    path: "once",
    history: {
      lines: [3],
      pool: "same",
      shared: [{ t: "letters", line: 3, at: 2 }],
      room: [{ t: "change", line: 3, at: 4 }],
      back: [],
    },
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
  },
  // "<p>one</p>\n" + "<p>R0 S0</p>\n" + "<p>S0 one</p>\n"
  "a-word-that-both-put-in-before-a-word-that-the-room-changed": {
    path: "once",
    history: {
      lines: [1],
      pool: "apart",
      shared: [{ t: "add", line: 0, at: 0 }],
      room: [
        { t: "add", line: 0, at: 0 },
        { t: "drop", line: 4, at: 2 },
      ],
      back: [],
    },
  },
  // "<p>one</p>\n<p>two</p>\n" + "<p>one two</p>\n" + "<p>two</p>\n"
  "a-line-that-the-other-took-out-where-the-room-joined-it-to-the-next": {
    path: "once",
    history: {
      lines: [1, 1],
      pool: "apart",
      shared: [],
      room: [{ t: "join", line: 4 }],
      back: [{ t: "unline", line: 4 }],
    },
  },
  // "<p>one</p>\n" + "<p>S0</p>\n" + "<p>one S0</p>\n"
  "a-word-that-the-room-took-out-before-a-word-that-both-put-in": {
    path: "once",
    history: {
      lines: [1],
      pool: "apart",
      shared: [{ t: "add", line: 0, at: 5 }],
      room: [{ t: "drop", line: 0, at: 2 }],
      back: [],
    },
  },
  // "<p>one two</p>\n" + "<p>R0 twos0</p>\n" + "<p>oneb0 twos0</p>\n"
  "letters-that-both-typed-beside-a-word-that-the-room-changed-and-the-other-typed-on": {
    path: "once",
    history: {
      lines: [2],
      pool: "apart",
      shared: [{ t: "letters", line: 3, at: 1 }],
      room: [{ t: "change", line: 3, at: 0 }],
      back: [{ t: "letters", line: 0, at: 2 }],
    },
  },
  // "<p>the</p>\n<p>then there these this</p>\n<p>that than thin tin</p>\n" + "...<p>that than R0 tin</p>\n" + "...<p>than tin</p>\n"
  "a-word-that-the-room-changed-between-two-that-the-other-took-out": {
    path: "once",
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
  },
};

const KNOWN: Record<string, Case & { wrong: string }> = {
  // "<p>one two three four five</p>\n<p>six seven</p>\n" + "<p>R0x R0y</p>\n<p>one two four five six seven</p>\n" + "<p>one four fiveb1 six seven</p>\n"
  "a-word-she-took-out-comes-back-where-the-room-moved-the-words-to-the-next-line": {
    path: "once",
    history: {
      lines: [5, 2],
      pool: "apart",
      shared: [
        { t: "join", line: 0 },
        { t: "drop", line: 2, at: 2 },
      ],
      room: [{ t: "line", line: 4, words: 1 }],
      back: [
        { t: "drop", line: 4, at: 1 },
        { t: "letters", line: 3, at: 2 },
      ],
    },
    wrong: "back back two",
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
  // "<p>a</p>\n<p>b</p>\n<p>a</p>\n<p>b</p>\n" + "<p>a</p>\n<p>b</p>\n<p>S0 b</p>\n" + "<p>a</p>\n<p>b</p>\n<p>S0</p>\n<p>b</p>\n"
  "a-word-that-both-have-beside-a-line-that-the-room-joined": {
    path: "once",
    history: {
      lines: [1, 1, 1, 1],
      pool: "same",
      shared: [{ t: "change", line: 2, at: 0 }],
      room: [{ t: "join", line: 2 }],
      back: [],
    },
    wrong: "twice shared S0, tags",
  },
  // "<p>the</p>\n<p>then</p>\n<p>there</p>\n" + "<p>the</p>\n<p>there</p>\n" + "<p>B0x</p>\n<p>the</p>\n<p>there</p>\n"
  "a-line-that-neither-took-out-where-one-put-a-line-in-before-it": {
    path: "once",
    history: {
      lines: [1, 1, 1],
      pool: "alike",
      shared: [{ t: "unline", line: 4 }],
      room: [],
      back: [{ t: "line", line: 4, words: 0 }],
    },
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
    history: {
      lines: [1, 1],
      pool: "apart",
      shared: [],
      room: [{ t: "unline", line: 1 }],
      back: [{ t: "join", line: 0 }],
    },
    wrong: "back room two",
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
    history: {
      lines: [1, 1, 1],
      pool: "alike",
      shared: [{ t: "unline", line: 0 }],
      room: [{ t: "line", line: 3, words: 2 }],
      back: [],
    },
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
};

const p = (...lines: string[]) => lines.map((l) => `<p>${l}</p>\n`).join("");
const TEXTS: Record<string, { base: string; room: string; back: string; want?: string; keeps?: string[]; html?: true; path?: Path }> = {
  // The pairing vote's parts (document/model/agreed.ts), each a case that fails without it. A word of the one is not the
  // other's typed on where the two are two words of the base:
  "a-word-of-the-base-that-she-typed-after-is-not-the-rooms-other-word": {
    base: p("the then"),
    room: p("the", "then"),
    back: p("the B0"),
    want: p("the", "B0"),
  },
  // a word of the base that one text alone has is in it one time:
  "letters-that-each-typed-on-a-word-that-she-took-the-word-before-out-of": {
    base: p("one two three four five"),
    room: p("one twor0 three four five"),
    back: p("twob1 three four five"),
    want: p("twob1r0 three four five"),
  },
  // the words of the base that one text alone has go in in the base's order:
  "a-word-that-she-took-out-after-a-word-that-the-room-changed": {
    base: p("the then"),
    room: p("R0 then"),
    back: p("the"),
    want: p("R0"),
  },
  // a word typed on is the nearest word taken out there, the longest:
  "letters-she-typed-on-a-word-after-a-word-that-both-put-in": {
    base: p("the then there"),
    room: p("S0 then"),
    back: p("S0 thenb0"),
    want: p("S0 thenb0"),
  },
  // no vote where the room has no word of the base there, nor one of hers:
  "a-word-that-the-room-changed-where-both-put-a-line-in-before-it": {
    base: p("the", "then", "there", "these"),
    room: p("S0x S0y", "R0", "there", "these"),
    back: p("S0x S0y", "the", "there", "these"),
    want: p("S0x S0y", "R0", "there", "these"),
  },
  // The pairing vote (merge.ts, agreedSlice): a word of the base is not one with letters taken out ("tin" is not "thin").
  // And no vote where the room moved all the line's words to the next: her letters stay. The text as main merges it
  // (KNOWN has what is wrong in it, "two" back where she took it out); with the vote, "b1" was lost.
  "letters-she-typed-where-the-room-moved-the-words-to-the-next-line": {
    base: p("one two three four five", "six seven"),
    room: p("R0x R0y", "one two four five six seven"),
    back: p("one four fiveb1 six seven"),
    want: "<p>R0x R0yb1 six seven</p>\n<p>one two four five </p>\n",
  },
  "a-word-of-another-line-is-not-a-word-of-the-base-with-a-letter-taken-out": {
    base: p("the then there these", "this that", "than thin", "tin ten"),
    room: p("R0x", "the then there these this that", "tin ten"),
    back: p("theb0 then there these this that", "tin", "ten"),
    keeps: ["tin"],
  },
  // Both have the two paragraphs joined (she pressed Backspace at the second one's start; the room stored it and lost
  // its history), and the base has not. Off the network she typed one word more.
  // She typed a word after the paragraph's last word; the page (an agent's write, a page that comes back, a file)
  // typed a letter at that word's end. The letter stays with its word, not glued to hers.
  ...Object.fromEntries(
    (["once", "write", "whole"] as const).map((path) => [
      `${path}-a-letter-at-a-words-end-stays-with-it-where-she-typed-a-word-after-it`,
      { base: p("onex"), room: p("onex HERS"), back: p("onexx"), want: p("onexx HERS"), path },
    ])
  ),
  // An agent's write of a line that the room cut, with the room's new word in the first part: the room's word, made by
  // both, is made one time (merge.ts, sharedWhole).
  // A line taken out by both: a change of tags, not of words, is taken as theirs as it is (merge.ts, sharedWhole), so
  // what is left is a paragraph.
  "a-line-taken-out-by-both-beside-a-word-the-room-took-out": {
    base: p("a b", "a b c"),
    room: p("b"),
    back: p("a b c"),
    want: p("b"),
    path: "write",
  },
  "a-word-made-by-both-in-a-line-that-the-room-cut": {
    base: p("one two"),
    room: p("S0", "two"),
    back: p("S0"),
    keeps: ["S0"],
    path: "write",
  },
  // Only there: after a mark, or inside a word, the room's text comes first, as everywhere (merge.ts, atWordEnd).
  ...Object.fromEntries(
    (["once", "write", "whole"] as const).flatMap((path) => [
      [
        `${path}-a-word-that-each-typed-after-a-comma-the-rooms-first`,
        { base: p("one, two"), room: p("one,HERS two"), back: p("one,x two"), want: p("one,HERS x two"), path },
      ],
      [
        `${path}-letters-that-each-typed-inside-a-word-the-rooms-first`,
        { base: p("one two"), room: p("oxne two"), back: p("osne two"), want: p("oxsne two"), path },
      ],
    ])
  ),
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
  // Step 67: she joins two paragraphs (Backspace at the second's start) while the agent puts a word in the first: the
  // agent's word stays in the paragraph, not after the one before it.
  "she-joined-two-paragraphs-while-the-agent-put-a-word-in-the-first": {
    base: p("zero", "two", "three"),
    room: p("zero", "twothree"),
    back: p("zero", "two NEW", "three"),
    keeps: ["NEW"],
  },
  // Step 68: she takes a paragraph out while the agent changes a word in it: the agent's words stay, in a paragraph.
  "she-took-a-paragraph-out-while-the-agent-changed-a-word-in-it": {
    base: p("one", "two three"),
    room: p("one"),
    back: p("one", "two NEW"),
    keeps: ["NEW"],
  },
  // (A paragraph that both put in. "one", which she took out, comes back in its paragraph: not held.)
  "a-paragraph-that-both-put-in-the-rooms-new-one-after-it-and-a-paragraph-taken-out-by-each": {
    base: p("one", "two"),
    room: p("BOTH", "ROOM", "one"),
    back: p("BOTH", "two"),
    keeps: ["BOTH", "ROOM"],
  },
  // She put a word in a paragraph and took out the one after it, while the agent cut her paragraph in two (a change of
  // the agent's is left out): her word is not glued to the word before it.
  "her-word-in-a-paragraph-that-the-agent-cut-while-she-took-the-next-one-out": {
    base: "<p>one two three</p>\n<p>four</p>\n",
    room: "<p>one two R0 three</p>\n",
    back: "<p>one</p>\n<p>two three</p>\n",
    keeps: ["R0"],
  },
  // She joined two paragraphs while the agent put one in between them: it stays a paragraph of its own, after the join.
  "she-joined-two-paragraphs-while-the-agent-put-one-in-between": {
    base: "<p>a</p>\n<p>b</p>\n",
    room: "<p>a b</p>\n",
    back: "<p>a</p>\n<p>NEW</p>\n<p>b</p>\n",
    want: "<p>a b</p>\n<p>NEW</p>\n",
  },
  // She joined three paragraphs while the agent put a word in the middle one: it goes in the join, as a word.
  "she-joined-three-paragraphs-while-the-agent-put-a-word-in-the-middle-one": {
    base: "<p>one</p>\n<p>two three four five</p>\n<p>six</p>\n<p>seven eight nine</p>\n",
    room: "<p>one</p>\n<p>two three four five seven eight nine</p>\n",
    back: "<p>one</p>\n<p>two three four five</p>\n<p>sixb0</p>\n<p>seven eight nine</p>\n",
    want: "<p>one</p>\n<p>two three four five b0 seven eight nine</p>\n",
  },
  // She joined two paragraphs while the agent took the first out: the join stays whole.
  "she-joined-two-paragraphs-while-the-agent-took-the-first-out": {
    base: "<p>a</p>\n<p>b a</p>\n",
    room: "<p>a b a</p>\n",
    back: "<p>b a</p>\n",
    want: "<p>a b a</p>\n",
  },
  // The agent took out a paragraph in which she put a word: the paragraph stays, with her word (step 68; the space
  // before it stays too, a known limit).
  "the-agent-took-out-a-paragraph-in-which-she-put-a-word": {
    base: "<p>one</p>\n<p>two</p>\n",
    room: "<p>one R0</p>\n<p>two</p>\n",
    back: "<p>two</p>\n",
    want: "<p> R0</p>\n<p>two</p>\n",
  },
  "the-agent-took-out-two-paragraphs-and-she-put-a-word-in-the-second": {
    base: "<p>zero</p>\n<p>one</p>\n<p>two</p>\n<p>three</p>\n",
    room: "<p>zero</p>\n<p>one</p>\n<p>two R0</p>\n<p>three</p>\n",
    back: "<p>zero</p>\n<p>three</p>\n",
    want: "<p>zero</p>\n<p> R0</p>\n<p>three</p>\n",
  },
  "the-agent-took-out-the-last-paragraph-and-changed-the-one-before-while-she-put-a-word-in-the-last": {
    base: "<p>one</p>\n<p>two</p>\n",
    room: "<p>one</p>\n<p>two R0</p>\n",
    back: "<p>one NEW</p>\n",
    want: "<p>one NEW</p>\n<p> R0</p>\n",
  },
  // Both joined two paragraphs with a word between: no paragraph of its own for that word, which is no word put in an
  // element that she took out.
  "both-joined-two-paragraphs-with-a-word-between": {
    base: "<p>one two three</p>\n<p>four five six seven</p>\n",
    room: "<p>R0 one two three S0 four five six seven</p>\n",
    back: "<p>one two three S0 four five six seven</p>\n",
    want: "<p>R0 one two three S0 four five six seven</p>\n",
    path: "write",
  },
  // She joined two paragraphs and the page joined the next two, with a word typed in the join (the review of
  // fd8e9454, seed 21): her join, cut to its tags, does not take the page's join out, and the word stays.
  "she-joined-two-paragraphs-and-the-page-joined-the-next-two-with-a-word": {
    base: "<p>a</p>\n<p>b a b c a</p>\n<p>a b a</p>\n",
    room: "<p>a b a b c a</p>\n<p>a b a</p>\n",
    back: "<p>a</p>\n<p>b a b c a B1 a b a</p>\n",
    want: "<p>a b a b c a B1 a b a</p>\n",
  },
  // Elements in elements (`html`: the text is the one given, and not every line is a paragraph). She took out an
  // element in which the agent put a word: it stays, as the innermost element around the word, with that word.
  "she-took-out-a-list-item-while-the-agent-put-a-word-in-it": {
    base: "<ul>\n<li>one two</li>\n<li>three</li>\n</ul>\n",
    room: "<ul>\n<li>three</li>\n</ul>\n",
    back: "<ul>\n<li>one NEW two</li>\n<li>three</li>\n</ul>\n",
    want: "<ul>\n<li>NEW</li>\n<li>three</li>\n</ul>\n",
    html: true,
  },
  "she-took-out-a-list-item-with-a-line-break-in-it-while-the-agent-put-a-word-in-it": {
    base: "<ul>\n<li>one<br>two</li>\n<li>three</li>\n</ul>\n",
    room: "<ul>\n<li>three</li>\n</ul>\n",
    back: "<ul>\n<li>one<br/>two NEW</li>\n<li>three</li>\n</ul>\n",
    want: "<ul>\n<li>NEW</li>\n<li>three</li>\n</ul>\n",
    html: true,
  },
  "she-took-out-a-section-while-the-agent-put-a-word-in-a-paragraph-of-it": {
    base: "<div>\n<div>in</div>\n<p>one two</p>\n</div>\n<p>z</p>\n",
    room: "<p>z</p>\n",
    back: "<div>\n<div>in</div>\n<p>one two NEW</p>\n</div>\n<p>z</p>\n",
    want: "<p>NEW</p>\n<p>z</p>\n",
    html: true,
  },
  "she-took-out-a-section-with-a-section-in-it-while-the-agent-put-a-word-in-its-text": {
    base: "<div><div>in</div> one two</div>\n<p>z</p>\n",
    room: "<p>z</p>\n",
    back: "<div><div>in</div> one NEW two</div>\n<p>z</p>\n",
    want: "<div>NEW</div>\n<p>z</p>\n",
    html: true,
  },
  "she-took-out-a-list-item-while-the-agent-put-a-word-before-bold-text-in-it": {
    base: "<ul>\n<li>one two <b>bold</b> end</li>\n<li>three</li>\n</ul>\n",
    room: "<ul>\n<li>three</li>\n</ul>\n",
    back: "<ul>\n<li>one two NEW <b>bold</b> end</li>\n<li>three</li>\n</ul>\n",
    want: "<ul>\n<li>NEW</li>\n<li>three</li>\n</ul>\n",
    html: true,
  },
  "the-agent-took-out-the-last-paragraph-of-a-section-in-which-she-put-a-word": {
    base: "<main>\n<p>one</p>\n<p>two</p>\n</main>\n",
    room: "<main>\n<p>one</p>\n<p>two R0</p>\n</main>\n",
    back: "<main>\n<p>one</p>\n</main>\n",
    want: "<main>\n<p>one</p>\n<p> R0</p>\n</main>\n",
    html: true,
  },
  // (Text in no element: the word stays as it is.)
  "she-took-out-text-in-no-element-while-the-agent-put-a-word-in-it": {
    base: "one two\n<p>z</p>\n",
    room: "<p>z</p>\n",
    back: "one NEW two\n<p>z</p>\n",
    want: "NEW <p>z</p>\n",
    html: true,
  },
  "she-took-out-a-quote-while-the-agent-put-a-word-in-its-paragraph": {
    base: "<p>z</p>\n<blockquote><p>one two</p></blockquote>\n",
    room: "<p>z</p>\n",
    back: "<p>z</p>\n<blockquote><p>one two NEW</p></blockquote>\n",
    want: "<p>z</p>\n<p>NEW</p>",
    html: true,
  },
  // (A paragraph cut in two before its last word is, by words, that word out and a paragraph with it in. Where the
  // other side typed there, the cut is taken as the tags alone, and the two are not one text that both changed; but
  // not a cut that both made, and not where the other took a word out.)
  "she-cut-a-paragraph-in-two-while-the-agent-put-in-a-copy-of-it": {
    base: "<p>z</p>\n<p>in one</p>\n<p>end</p>\n",
    room: "<p>z</p>\n<p>in</p>\n<p>one</p>\n<p>end</p>\n",
    back: "<p>z</p>\n<p>in one</p>\n<p>in one</p>\n<p>end</p>\n",
    want: "<p>z</p>\n<p>in one</p>\n<p>in</p>\n<p>one</p>\n<p>end</p>\n",
  },
  "both-cut-a-paragraph-in-two-at-one-place-and-each-typed-a-word-in-the-first-half": {
    base: "<p>one two three</p>\n",
    room: "<p>R0 one two</p>\n<p>three</p>\n",
    back: "<p>one two NEW</p>\n<p>three</p>\n",
    want: "<p>R0 one two NEW</p>\n<p>three</p>\n",
  },
  "she-cut-a-paragraph-in-two-while-the-agent-took-out-the-word-after-the-cut": {
    base: "<p>in a one two</p>\n",
    room: "<p>in a</p>\n<p>one two</p>\n",
    back: "<p>in a two</p>\n",
    want: "<p>in a</p>\n<p>two</p>\n",
  },
  // (Lines taken out from a line break on: the kept item is on a line of its own, after that line break. It was on
  // the line of the item before, with an empty line after it. The space before her word is the one she typed with it,
  // as in the section's last paragraph above.)
  "she-took-out-the-last-two-items-of-a-list-while-the-agent-put-a-word-in-the-first-of-them": {
    base: "<ul>\n<li>one</li>\n<li>two</li>\n<li>three</li>\n</ul>\n",
    room: "<ul>\n<li>one</li>\n</ul>\n",
    back: "<ul>\n<li>one</li>\n<li>two NEW</li>\n<li>three</li>\n</ul>\n",
    want: "<ul>\n<li>one</li>\n<li>NEW</li>\n</ul>\n",
    html: true,
  },
  "the-agent-took-out-the-last-two-items-of-a-list-in-the-first-of-which-she-put-a-word": {
    base: "<ul>\n<li>one</li>\n<li>two</li>\n<li>three</li>\n</ul>\n",
    room: "<ul>\n<li>one</li>\n<li>two R0</li>\n<li>three</li>\n</ul>\n",
    back: "<ul>\n<li>one</li>\n</ul>\n",
    want: "<ul>\n<li>one</li>\n<li> R0</li>\n</ul>\n",
    html: true,
  },
};

/**
 * The histories of seeds 1 to 1,000 of the generator (./merge-histories.ts, `random(rng(seed))`), in each of the three
 * ways: the merge has nothing wrong in each, except in those listed (seed and way: o once, w write, f whole), which it
 * gets wrong today. One that it gets right goes out of the list; one that it gets wrong goes in only with the reason.
 */
const WRONG = new Set(
  "5o 6o 6w 6f 9w 11w 18o 18w 19o 19w 30o 30w 33w 36o 36w 37o 37w 40w 49o 49w 52o 52w 54o 58o 58w 67o 67w 68o 68w 68f 74w 76o 76w 80o 80w 81w 86o 86w 87o 87w 89o 89w 92o 92w 92f 96w 98o 98w 101w 104o 104w 106w 110w 112w 115w 117w 123o 123w 125o 125w 127w 129o 129w 133o 133w 134o 139w 141o 145o 145w 146w 151o 151w 157w 158o 158w 161o 161w 166o 166w 170o 170w 173w 179o 180o 180w 183w 185o 185w 188o 188w 192o 192w 196o 199w 208o 208w 211o 211w 211f 212o 212w 223w 223f 225o 225w 226o 226w 227w 230o 230w 237o 237w 246w 250w 252o 252w 254o 254w 263w 264o 264w 264f 265w 269o 269w 275o 275w 276w 287o 287w 292w 293o 293w 296o 296w 298o 298w 302o 308o 313w 314o 314w 317o 322w 325o 325w 325f 327o 327w 335o 335w 336o 336w 341o 341w 346o 346w 351o 351w 351f 354w 360o 360w 365o 365w 370w 374w 378o 378w 382o 382w 383o 383w 386o 386w 386f 390o 390w 392w 394o 394w 397w 409o 409w 415o 415w 417o 417w 417f 423o 423w 424o 424w 425o 425w 426o 426w 431o 431w 432w 439o 439w 439f 445w 450o 450w 453w 455o 455w 466o 466w 470w 475w 476o 476w 476f 478o 478w 478f 479o 479w 479f 480o 480w 485o 485w 486o 486w 496o 496w 496f 497w 500o 500w 506o 506w 507w 517w 524o 525w 529w 531w 537o 537w 538o 538w 540w 541o 541w 542w 554w 558o 561o 561w 561f 562o 563o 563w 565o 565w 565f 572o 572w 572f 577o 577w 578o 578w 579o 582o 582w 586w 586f 591o 591w 591f 602o 607w 608o 608w 620o 621o 621w 624w 626o 626w 631o 632w 639o 639w 648w 651w 653w 660o 660w 661o 664o 667o 670w 672o 672w 675w 679o 679w 681o 681w 682o 690o 690w 692w 699o 699w 712o 712w 712f 723o 723w 726o 726w 732o 733o 733w 739o 739w 743o 743w 745w 747o 747w 751o 751w 751f 756o 756w 757o 757w 757f 766o 768o 768w 769o 773o 773w 774w 777o 777w 777f 779o 779w 780o 780w 781o 781w 783o 783w 790o 790w 792w 794o 794w 796o 796w 800w 806o 807o 807w 808o 808w 808f 812w 818o 818w 820o 820w 820f 823w 825f 826w 827o 827w 834o 834w 834f 842w 845o 845w 845f 850w 852o 852w 852f 857w 863w 864w 866o 866w 868w 869o 869w 880o 882o 883w 884w 885o 885w 892w 894o 894w 898o 898w 903o 903w 904o 904w 907w 913w 915o 925o 925w 926o 926w 926f 931w 932w 954o 957w 960o 960w 974o 974w 974f 976o 976w 981o 981w 982o 982w 983o 985o 985w 986w 991w 995o 995w".split(
    " "
  )
);
function ratchet(): string[] {
  const now: string[] = [];
  for (let seed = 1; seed <= 1000; seed++) {
    const h = random(rng(seed));
    for (const path of PATHS) {
      if (path == "whole" && h.shared.length) continue;
      const key = `${seed}${path == "whole" ? "f" : path[0]}`;
      if (!WRONG.has(key) && wrongs(h, path).wrong.length) now.push(key);
    }
  }
  return now;
}

type Name = { name: string };
const NAMES = [...Object.keys(HELD), ...Object.keys(TEXTS), "seeds-1-to-1000"];
const said = (c: Case) =>
  wrongs(c.history, c.path).wrong.map((w) => `${w.kind} ${w.side} ${w.kind == "threw" ? "" : w.word}`.replace(/\s+/g, " ").trim());

/** A text case as it merges: the text (where the case has one), whether every line is a paragraph, and how many times each kept word is there. */
function merged(name: string) {
  const c = TEXTS[name]!;
  let text: string;
  try {
    text = paths(MAIN)[c.path ?? "once"](c.base, c.room, c.back);
  } catch (e) {
    text = `threw ${e}`;
  }
  return {
    text: c.want == null ? null : text,
    paragraphs: c.html || /^(<p>[^<>]*<\/p>\n)*$/.test(text),
    // (As a word: a kept word glued to another, "NEWtwo", is not there.)
    times: (c.keeps ?? []).map((w) => text.match(new RegExp(`(?<![\\p{L}\\p{N}_])${w}(?![\\p{L}\\p{N}_])`, "gu"))?.length ?? 0),
  };
}

defineOracle<Name, Name, unknown>({
  id: "page.merge-histories",
  owns: ["document/model/changes.ts", "document/model/merge.ts", "document/model/tags.ts", "document/model/words.ts"],
  law: {
    id: "merge-with-paragraphs-joined-and-cut",
    statement:
      "A page that comes back to a room where paragraphs were joined, cut, put in or taken out, by the room, by her, or by both with a base that is behind: in each held history every typed word and every letter typed at a word's end is there one time, no word that one took out is there, no word that neither took out is gone, every word is a word of one of the two texts, and every line is a paragraph; in each held text the merged text is the one given, or keeps the given words one time; and the merge does not throw.",
    authority: "document/model/merge.ts",
  },
  histories: { fixed: NAMES.map((name) => ({ name, history: { name } })) },
  model: (h) => {
    const c = TEXTS[h.name];
    return c
      ? {
          text: c.want ?? null,
          paragraphs: true,
          times: (c.keeps ?? []).map(() => 1),
        }
      : [];
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => observe("merged", HELD[h.name] ? said(HELD[h.name]!) : TEXTS[h.name] ? merged(h.name) : ratchet()),
    },
  ],
  check: (_h, trace, expected) =>
    differs("merge-with-paragraphs-joined-and-cut", "merged", trace.find((o) => o.checkpoint == "merged")?.value, expected) ?? pass,
});

// (Not under gaps.ts, whose workers run the oracle outside `bun test`: there `describe` throws.)
if (!process.env.ERGA_GAPS_MODE)
  describe("page.merge-histories: known, not held (MERGE_KNOWN=1 runs them)", () => {
    for (const [name, c] of Object.entries(KNOWN))
      test.skipIf(!process.env.MERGE_KNOWN)(`${c.path}: ${name} (${c.wrong})`, () => expect(said(c)).toEqual([]));
  });
