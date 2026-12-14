// Which lines of a change move (document/model/moves.ts, movesIn), where the room's law has no such page
// (dev/oracles/room/room-moves.ts: its blocks have no two lines the same but their closing tags). And what the law's
// page cannot hold: text after a moved line's first character (in a page, inside a tag), and records of moves that
// no change wrote, which must not stop the room or move text. And an agent's edit that moves one block and changes
// another (document/room/workspace.ts, change): a comment on the other's words stays on them.

import { expect, test } from "bun:test";
import { ChangeSet } from "@codemirror/state";
import * as Effect from "effect/Effect";
import * as Y from "yjs";
import { anchorOf, resolveAnchor } from "../../../contracts/page/anchors";
import { applyChanges, putText } from "../../../document/model/content";
import { follow, goesAlong, movesIn, movesOf, type Move } from "../../../document/model/moves";
import type { Participant, Room } from "../../../document/room/room";
import { Workspace } from "../../../document/room/workspace";

const box = (text: string) => `<div class="box">\n  <p>${text}</p>\n</div>\n`;
const size = box("one").length;
/** The moves of a change that takes the stretches `out` out of `src` and puts `put` at its end: where each went from, and where in `put` it came. */
const moves = (src: string, out: [from: number, to: number][], put: string) =>
  movesIn(src, ChangeSet.of([...out.map(([from, to]) => ({ from, to })), { from: src.length, insert: put }], src.length)).map((m) => [
    m.from,
    m.at,
  ]);

test("of two elements that begin with the same line, the one that comes is the one whose lines all go", () => {
  const src = `${box("one")}<hr>\n${box("two")}`;
  expect(
    moves(
      src,
      [
        [0, size],
        [size + 5, src.length],
      ],
      box("two")
    )
  ).toEqual([[size + 5, 0]]);
});

test("two elements with the same text that move in one change are two moves, each line that goes coming one time", () => {
  const src = `${box("one")}<hr>\n${box("one")}<hr>\n`;
  expect(
    moves(
      src,
      [
        [0, size],
        [size + 5, size + 5 + size],
      ],
      box("one") + box("one")
    )
  ).toEqual([
    [0, 0],
    [size + 5, size],
  ]);
});

test("text typed after the first character of a line that moved goes along with it; text in a line that stayed does not", () => {
  const doc = new Y.Doc(),
    text = doc.getText("t");
  text.insert(0, "apples\nbananas\n");
  doc.transact(() =>
    applyChanges(
      text,
      ChangeSet.of(
        [
          { from: 0, to: 7 },
          { from: 15, insert: "apples\n" },
        ],
        15
      )
    )
  );
  expect(text.toString()).toBe("bananas\napples\n");
  const moves = [...movesOf(doc).values()].flatMap((raw) => JSON.parse(raw) as Move[]);
  const none = Y.createDeleteSet();
  expect([0, 5, 7].map((clock) => goesAlong(moves, Y.createID(doc.clientID, clock), none))).toEqual([true, true, false]);
});

test("a record of a move that no change wrote stops nothing and moves nothing: its copy among its own characters, not in the doc, or in another file", () => {
  for (const copy of [
    [0, 2],
    [1, 2],
    [0, 20],
  ]) {
    const doc = new Y.Doc(),
      text = doc.getText("t"),
      other = new Y.Doc();
    text.insert(0, "x\napples\nbananas\n");
    doc.getText("u").insert(0, "another file");
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    other.getText("t").insert(5, "NEW");
    text.delete(2, 7);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
    movesOf(doc).set(
      "no change",
      JSON.stringify([{ old: [[doc.clientID, 2, 7]], copy: [doc.clientID + copy[0], copy[1]], same: [[0, 0, 7]] }])
    );
    doc.transact(() => follow(text));
    expect(text.toString()).toBe("x\nNEWbananas\n");
  }
});

test("an agent's page edit that moves one block and changes a word of another keeps a comment on the other's words", () => {
  const lines = [
    "<p>One block that moves away.</p>",
    "<p>Stays.</p>",
    "<p>We go to Lisbon in May, before the crowds.</p>",
    "<p>Stays too.</p>",
    "<p>Last.</p>",
  ];
  const src = `<body>\n${lines.join("\n")}\n</body>\n`;
  const at = (line: number) => src.indexOf(lines[line]);
  const doc = new Y.Doc(),
    t = new Y.Text(src);
  doc.transact(() => putText(doc, "index.html", t));
  const p: Participant = {
    act: { login: "ada", via: "their agent" },
    author: { user: "ada", name: "Ada", color: "#12a594", kind: "agent" },
    canEdit: () => true,
  };
  const room = { doc, as: (_p: Participant, fn: () => void) => doc.transact(fn), refusal: () => null } as unknown as Room;
  const quote = src.indexOf("before the crowds");
  const anchor = anchorOf(t, quote, quote + "before the crowds".length)!;
  Effect.runSync(
    new Workspace(room, p).change("index.html", src, [
      { from: at(0), to: at(1), insert: "" },
      { from: at(4), to: at(4), insert: `${lines[0]}\n` },
      { from: at(2), to: at(3), insert: `${lines[2].replace("Lisbon", "Faro")}\n` },
    ])
  );
  expect(t.toString()).toBe(
    `<body>\n${[lines[1], lines[2].replace("Lisbon", "Faro"), lines[3], lines[0], lines[4]].join("\n")}\n</body>\n`
  );
  expect(movesOf(doc).size).toBe(1);
  const r = resolveAnchor(t, anchor);
  expect(r.kind == "found" && { quote: t.toString().slice(r.from, r.to), renewed: r.anchor != null }).toEqual({
    quote: "before the crowds",
    renewed: false,
  });
  // A new paragraph where a block was, and the block where another was: each change is the move's own, as given.
  const now = t.toString(),
    [stays, last] = [now.indexOf(lines[1]), now.indexOf(lines[4])];
  Effect.runSync(
    new Workspace(room, p).change("index.html", now, [
      { from: stays, to: stays + lines[1].length, insert: "<p>New.</p>" },
      { from: last, to: last + lines[4].length, insert: lines[1] },
    ])
  );
  expect(movesOf(doc).size).toBe(2);
});
