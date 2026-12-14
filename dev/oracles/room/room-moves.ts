// Two people in the room at once: one moves an element of the page (a page's edit: contracts/page/ops.ts, op "move")
// while the other types a word in it. Why a law: a page's text is one Yjs text, which has no move. The move takes the
// element's characters out and puts a copy of them at the new place, and Yjs keeps a word typed at that moment with
// the characters taken out: the word was left loose where the element had been, and the moved element had the old
// text (seen 2026-12-13, with a sheet's table, a deck's slide and a paragraph). The change that moves an element says
// so in the doc (document/model/moves.ts), and the room puts the word in the element at its new place (room.ts,
// tidy). Imported by core-laws.ts.
//
// Survivors: 176 of the 210 faults that gaps.ts plants in moves.ts are caught, and 8 more never end (loops that stand
// still). The 26 others:
//   - movesIn's places for a line, its longest run, and each line coming one time (5), goesAlong's first character
//     of a move (1), goesBefore with no end to its loop (1) and follow's copy that the doc does not have (1):
//     tests/unit/document/moves.test.ts holds them. This law's page has no two blocks with the same lines, no text
//     inside a tag, and no record of a move that no change wrote and that reads as one.
//   - moving's count of what a change takes out and puts in, and its `doc &&` and `!doc ||` (7): the count only
//     spares reading the whole text, and a room's text has its doc.
//   - sameOf's whole text as one stretch (2): line by line it says the same, but for the white space at a line's
//     start; it keeps a record small.
//   - idsIn's `!item.countable` and strays' `ContentString` (2): a text file's live items are strings.
//   - idsIn's `a < b` as `<=` (1): a run of no characters. numberIn's `return -1` as undefined (1): no number
//     either way. goesBefore's `i < moves.length` as `<=` (1): one turn more finds the same move or none.
//   - numberIn without `clock >= k` (1): only a character between two runs of one client tells, one taken out of
//     the element before it moved; nothing asks for such a one here.
//   - The walk's search with `>=` (1): a taken-out item that starts where a move's stretch ends comes right after
//     that stretch in the text, where that move is the near one already.
//   - movesComing's `content.arr` for any content (1): what is no list of moves reads as none.
//   - follow's return for a doc with no moves (1): it spares the walk.

import { ChangeSet, Text } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Y from "yjs";
import { planPageOps, type PageOp } from "../../../contracts/page/ops.ts";
import { Awareness } from "../../../contracts/room/yjs.ts";
import { applyChanges, textAt } from "../../../document/model/content.ts";
import { movesOf, type Move as Moved } from "../../../document/model/moves.ts";
import { Room } from "../../../document/room/room.ts";
import { Workspace } from "../../../document/room/workspace.ts";
import { StateStore } from "../../../document/store/storage.ts";
import { takeAnswer } from "../../../page-runtime/room/offline-edits.ts";
import { joinLocal, participant } from "../../../tests/helpers/join-local.ts";
import { memoryFiles } from "../../../tests/helpers/memory-store.ts";
import { defineOracle, differs, pass } from "../index.ts";

const int = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }));
/** A move of block `el` (past the page's blocks: the one inside the section; 5: the section): before or after block `to`, or into the section. */
const Move = Schema.Struct({ el: int(0, 5), to: int(0, 4), how: Schema.Literals(["after", "before", "into"]) });
const Plan = Schema.Struct({
  /** How many words each block has; each word is its block's number and a letter, so no two are the same. */
  blocks: Schema.Array(int(1, 3)).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
  move: Move,
  /** The same person moves a block again (the same one or another), after the room has the first move. */
  again: Schema.NullOr(Move),
  /** The two moves are one change. */
  together: Schema.Boolean,
  /**
   * Where the other types NEW: in this block (past the page's blocks: the one inside the section), after this many of
   * its words. Or as a paragraph of its own: at the start of the line of the block's paragraph, before the line's
   * indentation ("line"); or at the end of the block's first line ("end").
   */
  typed: Schema.Struct({ at: int(0, 4), after: int(0, 3), where: Schema.Literals(["words", "words", "words", "line", "end"]) }),
  /**
   * Who they are. "tabs": two tabs. "agent moves", "agent types": the one is an agent, whose edit is made in the room.
   * "away": the tab that types is off the network while it types, and comes back after the room has the moves.
   */
  who: Schema.Literals(["tabs", "tabs", "agent moves", "agent types", "away"]),
  /** Whether the typing reaches the room first (two tabs, or an agent that moves). */
  typedFirst: Schema.Boolean,
  /** The typing reaches the room after both moves (two tabs, or an agent that moves): the second move is made before the room has it. */
  late: Schema.Boolean,
  /** "away": after the moves, what moved last is taken out, before the tab is back. */
  out: Schema.Boolean,
  /** Before all of it, the one who moves moves the first block after the second and back, this many moves. */
  earlier: Schema.Literals([0, 0, 1, 18]),
  /**
   * A tab writes among the doc's moves what is no move: before all of it, and after its own first move that move
   * again with a number that is none (a copy with no clock, or a clock below zero or in halves, a stretch with no
   * length, characters that went with a length below zero).
   */
  junk: Schema.Boolean,
  /** The words are several people's: before all of it a tab writes each word's last letter again, so an element's characters are no single run. */
  pieces: Schema.Boolean,
  /** The file is no page (notes.txt): the room puts no loose text in a paragraph there, and a word goes with its element all the same. */
  plain: Schema.Boolean,
});
/**
 * A text with changes, as a tab's editor makes them (two that come at one place: CodeMirror's order); `sorted`: as the
 * room's workspace makes an agent's, in the order of their places first (two blocks that one change moves to one
 * place then come in the other order: workspace.ts, change).
 */
const applied = (text: string, changes: { from: number; to: number; insert: string }[], sorted = false) =>
  ChangeSet.of(sorted ? [...changes].sort((a, b) => a.from - b.from) : changes, text.length)
    .apply(Text.of(text.split("\n")))
    .toString();
type Plan = typeof Plan.Type & {
  /**
   * The paragraph is typed beside the block, not in it: at the start of its first line ("above"), right before its
   * first character, after the line's indentation ("before"), or right after its last character ("after"). In the
   * fixed histories only: a move that puts a block at that very place puts it before the paragraph or after it, as
   * Yjs has it, and a tab off the network keeps the paragraph as a draft by what the page cut around it; the model
   * says neither.
   */
  readonly beside?: "above" | "before" | "after";
};

/** The page: blocks of three lines each, and a section with one block more, two spaces deeper. */
function page(p: Plan) {
  const words = [...p.blocks, 2].map((n, b) => Array.from({ length: n }, (_, w) => `${b}${"abc"[w]}`));
  const block = (b: number, ind: string) => `${ind}<div id="b${b}">\n${ind}  <p>${words[b].join(" ")}</p>\n${ind}</div>\n`;
  const last = words.length - 1;
  const start = `<main>\n${p.blocks.map((_, b) => block(b, "  ")).join("")}  <section id="in">\n${block(last, "    ")}  </section>\n</main>\n`;
  let base = start;
  for (let i = 0; i < p.earlier; i++) base = applied(base, changesOf(base, earlier(i)));
  const b = Math.min(p.typed.at, last),
    after = Math.min(p.typed.after, words[b].length);
  const div = base.indexOf(`<div id="b${b}">`);
  const at = {
    words: base.indexOf("<p>", div) + 3 + words[b].slice(0, after).join(" ").length,
    line: base.indexOf("\n", div) + 1,
    end: base.indexOf("\n", div),
    above: base.lastIndexOf("\n", div) + 1,
    before: div,
    after: base.indexOf("</div>", div) + 6,
  }[p.beside ?? p.typed.where];
  const type = { at, text: p.typed.where != "words" ? "<p>NEW</p>" : after ? " NEW" : "NEW " };
  return { start, base, last, type };
}
/** Move number `i` of the earlier ones. */
const earlier = (i: number): PageOp => ({ op: "move", el: "#b0", [i % 2 ? "before" : "after"]: "#b1" }) as PageOp;
/** What a move moves: a block, or the section. */
const sel = (el: number, last: number) => (el > 4 ? "#in" : `#b${Math.min(el, last)}`);
/**
 * The text as the law compares it: as it is; for a paragraph typed at a line's start, without its white space (the
 * paragraph is before the line's indentation, or after it where the move changed the indentation; above a block
 * that moved, it is at the end of the line before).
 */
const seen = (p: Plan, text: string) => (p.typed.where == "line" ? text.replace(/\s+/g, "") : text);
/** A move as the page's operation; null where the page has no such move (a block before itself). */
function opOf(m: typeof Move.Type, last: number): PageOp | null {
  const el = sel(m.el, last),
    to = sel(m.to, last);
  if (m.how == "into") return { op: "move", el, into: "#in" };
  return el == to ? null : ({ op: "move", el, [m.how]: to } as PageOp);
}
/** The moves, each a change: one of both moves, or the first and then the second. */
const steps = (p: Plan) => (p.again && p.together ? [[p.move, p.again]] : p.again ? [[p.move], [p.again]] : [[p.move]]);
/** What `out` takes out: what moved last. */
const outOf = (p: Plan, last: number): PageOp | null =>
  p.who == "away" && p.out ? { op: "remove", el: sel((p.again ?? p.move).el, last) } : null;
/** The changes of a move (or of taking a block out) to a text; none if the page refuses it (a block into itself). */
function changesOf(src: string, ...ops: (PageOp | null)[]) {
  const real = ops.filter((op) => op != null);
  const plan = real.length ? planPageOps(src, real) : { error: "no move" };
  return "error" in plan ? [] : plan.changes;
}

async function drive(p: Plan) {
  const t = page(p),
    file = p.plain ? "notes.txt" : "index.html";
  const data = new Map([[file, new TextEncoder().encode(t.start)]]);
  const store = memoryFiles(data);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const room = yield* Room.make({ writeDelay: 60_000, fileDelay: 60_000 });
        return yield* Effect.promise(async () => {
          const settle = async () => {
            for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
          };
          const tab = (who: string) => {
            const doc = new Y.Doc();
            const join = () => joinLocal(room, doc, new Awareness(doc), participant(who));
            return { doc, join, left: join() };
          };
          const [a, b] = [tab("ada"), tab("bo")];
          await settle();
          const text = (d: Y.Doc) => textAt(d, file)!;
          const agent = participant("cy", "an agent");
          /** An edit as a tab makes it (page-runtime/room/collab.ts, push), or as an agent's is made in the room (room/workspace.ts, change). */
          const edit = (by: Y.Doc | "agent", changes: (src: string) => { from: number; to: number; insert: string }[]) => {
            const doc = by == "agent" ? room.doc : by,
              src = text(doc).toString();
            if (by == "agent") Effect.runSync(new Workspace(room, agent).change(file, src, changes(src)));
            else doc.transact(() => void applyChanges(text(doc), ChangeSet.of(changes(src), src.length)));
          };
          const mover = p.who == "agent moves" ? "agent" : a.doc;
          const [first, second] = steps(p);
          const move = (ms: (typeof Move.Type)[]) => {
            const had = movesOf(a.doc).size;
            edit(mover, (src) => changesOf(src, ...ms.map((m) => opOf(m, t.last))));
            // (The move again, each time with one number that is none: the room reads none of them.)
            const [m] = movesOf(a.doc).size > had && p.junk ? (JSON.parse([...movesOf(a.doc).values()].at(-1)!) as Moved[]) : [];
            if (!m) return;
            const none: Partial<Moved>[] = [
              { copy: [m.copy[0]] as never },
              { copy: [m.copy[0], m.copy[1] - 1e9] },
              { copy: [m.copy[0], m.copy[1] + 0.5] },
              { same: [[0, 0] as never] },
              { old: [[m.old[0][0], m.old[0][1], -5], ...m.old] },
            ];
            none.forEach((part, k) => movesOf(a.doc).set(`none${k}.${m.copy[1]}`, JSON.stringify([{ ...m, ...part }])));
          };
          const type = () =>
            edit(p.who == "agent types" ? "agent" : b.doc, () => [{ from: t.type.at, to: t.type.at, insert: t.type.text }]);
          const drafts: string[] = [];
          if (p.pieces) {
            edit(a.doc, (src) => [...src.matchAll(/\d[abc]/g)].map((m) => ({ from: m.index + 1, to: m.index + 2, insert: m[0][1] })));
            await settle();
          }
          if (p.junk) for (const [k, junk] of ["{}", "[{}]", "no move", 7, null].entries()) a.doc.getMap("moves").set(`junk${k}`, junk);
          for (let i = 0; i < p.earlier; i++) {
            edit(mover, (src) => changesOf(src, earlier(i)));
            await settle();
          }
          if (p.who == "away") {
            b.left.leave();
            await settle();
            type();
            move(first);
            await settle();
            if (second) move(second);
            edit(a.doc, (src) => changesOf(src, outOf(p, t.last)));
            await settle();
            // As a tab does when it is back (page-runtime/room/collab.ts, receive): what it typed where the room took
            // the place out stays out of its doc, a draft of its person's; then it has the room's changes and sends its own.
            const update = Y.encodeStateAsUpdate(room.doc, Y.encodeStateVector(b.doc));
            takeAnswer(b.doc, Y.decodeStateVector(Y.encodeStateVector(room.doc)), update, (_path, text) => void drafts.push(text), null);
            b.join();
          } else if (p.late && p.who != "agent types") {
            // (The tab types before it has a move, and what it sends is behind both moves.)
            move(first);
            if (second) move(second);
            type();
          } else {
            // (An agent's edit is in the room at once: its typing is there before a tab's move arrives.)
            if (p.typedFirst || p.who == "agent types") type(), move(first);
            else move(first), type();
            await settle();
            if (second) move(second);
          }
          await settle();
          const merged = room.text(file)!;
          // (The room keeps the last 16 changes that move, and has more at most by what came since a tab's last change
          // to the text: two moves of an agent's, five that are none.)
          const few = movesOf(room.doc).size <= 18 + (p.junk ? 5 : 0);
          return { text: seen(p, merged), same: [a, b].every((x) => text(x.doc).toString() == merged), drafts, few };
        });
      })
    ).pipe(Effect.provide(StateStore.none.pipe(Layer.provideMerge(store))))
  );
}

const plan = (over: Partial<Plan>): Plan => ({
  blocks: [2, 2, 1],
  move: { el: 0, to: 2, how: "after" },
  again: null,
  together: false,
  typed: { at: 0, after: 2, where: "words" },
  who: "tabs",
  typedFirst: false,
  late: false,
  out: false,
  earlier: 0,
  junk: false,
  pieces: false,
  plain: false,
  ...over,
});

defineOracle({
  id: "room.typed-in-an-element-that-moves",
  owns: ["document/model/moves.ts"],
  law: {
    id: "room.typed-in-an-element-that-moves",
    statement:
      "While one person moves an element of a page or of another text file (a tab, or an agent in the room; a block, or the section around one; one time or two, as two changes or as one) and another types a word, in that element or in another (a tab, whose word reaches the room between the moves or after them, a tab off the network that comes back, or an agent), the room's text and both tabs' end the same: the file as it is with the word typed first and the element moved after, the word in its element at the element's new place, also where the move changed the indentation of its lines, where the element is in another that moved after, where the element's words are several people's, and after eighteen earlier moves, of which the room keeps the last sixteen changes, with what is no move among them. A word typed off the network is a draft of its person's only where its element was taken out since, moved or not.",
    authority: "document/model/moves.ts; document/room/room.ts; document/room/workspace.ts; page-runtime/room/offline-edits.ts",
  },
  arbitrary: Arbitrary.schema(Plan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 60,
    fixed: [
      { name: "typed-at-the-end-of-the-paragraph-of-the-block-that-moves", history: plan({}) },
      { name: "the-typing-reaches-the-room-first", history: plan({ typedFirst: true }) },
      {
        name: "typed-at-the-start-of-its-text",
        history: plan({ typed: { at: 0, after: 0, where: "words" }, move: { el: 0, to: 1, how: "after" } }),
      },
      { name: "the-block-moves-up", history: plan({ typed: { at: 2, after: 1, where: "words" }, move: { el: 2, to: 0, how: "before" } }) },
      // (The moved block's lines are two spaces deeper, or less deep: the word is at its place among them.)
      { name: "into-the-section-two-spaces-deeper", history: plan({ move: { el: 0, to: 0, how: "into" } }) },
      {
        name: "out-of-the-section",
        history: plan({ typed: { at: 3, after: 1, where: "words" }, move: { el: 3, to: 0, how: "before" }, typedFirst: true }),
      },
      { name: "typed-in-a-block-that-the-move-passes", history: plan({ typed: { at: 1, after: 1, where: "words" } }) },
      { name: "an-agent-moves-it-in-the-room-before-the-typing-reaches-the-room", history: plan({ who: "agent moves" }) },
      { name: "an-agent-types-in-it-before-the-move-reaches-the-room", history: plan({ who: "agent types" }) },
      { name: "typed-off-the-network-and-back-after-the-move", history: plan({ who: "away" }) },
      {
        // (The word goes to the place of the first move, which the second took out: from there to the second's.)
        name: "typed-off-the-network-and-back-after-two-moves-of-the-block",
        history: plan({ who: "away", again: { el: 0, to: 0, how: "into" } }),
      },
      // (The moved block was taken out after: the word has no place, and stays with its person.)
      { name: "typed-off-the-network-in-a-block-that-moved-and-was-taken-out", history: plan({ who: "away", out: true }) },
      {
        name: "typed-off-the-network-in-another-block-than-the-one-moved-and-taken-out",
        history: plan({ who: "away", out: true, typed: { at: 1, after: 1, where: "words" } }),
      },
      {
        // (The word is among the block's old characters, which are among the section's: it goes with the block.)
        name: "typed-off-the-network-in-a-block-that-moved-out-of-the-section-which-moved-after",
        history: plan({
          who: "away",
          typed: { at: 3, after: 1, where: "words" },
          move: { el: 3, to: 0, how: "before" },
          again: { el: 5, to: 0, how: "before" },
        }),
      },
      {
        name: "a-paragraph-typed-at-a-line's-start-in-a-block-that-moves-out-of-the-section",
        history: plan({ typed: { at: 3, after: 0, where: "line" }, move: { el: 3, to: 0, how: "before" } }),
      },
      { name: "a-paragraph-typed-at-a-line's-start-in-a-block-that-moves", history: plan({ typed: { at: 0, after: 0, where: "line" } }) },
      // (The room forgets the oldest moves, and what is no move, not the one that the word goes with.)
      { name: "after-eighteen-moves-and-what-is-no-move", history: plan({ who: "away", earlier: 18, junk: true }) },
      { name: "what-is-no-move-among-the-doc's-moves", history: plan({ junk: true }) },
      { name: "in-a-file-that-is-no-page", history: plan({ plain: true }) },
      { name: "after-eighteen-moves", history: plan({ who: "away", earlier: 18 }) },
      {
        // (The copy of the first of these moves is before the block's old place, and goes again: the walk passes it first.)
        name: "typed-off-the-network-in-a-block-that-moved-before-and-moves-up-and-on",
        history: plan({ who: "away", earlier: 1, move: { el: 0, to: 1, how: "before" }, again: { el: 0, to: 0, how: "into" } }),
      },
      { name: "a-paragraph-typed-at-the-end-of-a-block's-first-line", history: plan({ typed: { at: 0, after: 0, where: "end" } }) },
      {
        name: "a-paragraph-typed-at-the-end-of-the-first-line-of-a-block-that-moves-into-the-section",
        history: plan({ typed: { at: 0, after: 0, where: "end" }, move: { el: 0, to: 0, how: "into" } }),
      },
      // (The paragraph is not in the block: it stays where the block was.)
      { name: "a-paragraph-typed-above-a-block-that-moves", history: plan({ typed: { at: 0, after: 0, where: "line" }, beside: "above" }) },
      {
        // (The section's copy has the paragraph, above the block's place: it stays there when the block moves on.)
        name: "a-paragraph-typed-above-the-section's-block-and-the-section-moves-and-then-the-block",
        history: plan({
          typed: { at: 3, after: 0, where: "line" },
          beside: "above",
          move: { el: 5, to: 0, how: "before" },
          again: { el: 3, to: 0, how: "before" },
        }),
      },
      {
        // (The paragraph is in the section's copy, before the block's place there: the block's own move is not its move.)
        name: "a-paragraph-typed-before-the-section's-block-reaches-the-room-after-the-section-moved-and-then-the-block",
        history: plan({
          typed: { at: 3, after: 0, where: "line" },
          beside: "before",
          late: true,
          move: { el: 5, to: 0, how: "before" },
          again: { el: 3, to: 0, how: "before" },
        }),
      },
      {
        name: "the-word-reaches-the-room-after-the-block-moved-two-times",
        history: plan({ late: true, again: { el: 0, to: 0, how: "into" } }),
      },
      {
        // (The paragraph's place in the section's copy is after the block's last character there, which is no character of the block's own move.)
        name: "a-paragraph-typed-after-the-section's-block-reaches-the-room-after-the-section-moved-and-then-the-block",
        history: plan({
          typed: { at: 3, after: 0, where: "line" },
          beside: "after",
          late: true,
          move: { el: 5, to: 0, how: "before" },
          again: { el: 3, to: 0, how: "before" },
        }),
      },
      { name: "the-block's-words-are-several-people's", history: plan({ pieces: true }) },
      {
        name: "the-block's-words-are-several-people's-and-it-moves-two-times",
        history: plan({ pieces: true, late: true, again: { el: 0, to: 0, how: "into" } }),
      },
      {
        name: "typed-off-the-network-after-a-word-of-another's-in-a-block-that-moved-two-times",
        history: plan({ pieces: true, who: "away", typed: { at: 0, after: 1, where: "words" }, again: { el: 0, to: 0, how: "into" } }),
      },
      { name: "what-is-no-move-and-typed-off-the-network", history: plan({ junk: true, who: "away" }) },
      {
        // (Two elements go and two come in one change: the word goes with its own.)
        name: "two-blocks-move-in-one-change",
        history: plan({ again: { el: 1, to: 0, how: "into" }, together: true }),
      },
      {
        name: "two-blocks-move-in-one-change-and-the-word-is-in-the-second",
        history: plan({ again: { el: 1, to: 0, how: "into" }, together: true, typed: { at: 1, after: 1, where: "words" } }),
      },
    ],
  },
  targets: [{ name: "real", kind: "real", drive: async (p, observe) => observe("merged", await drive(p)) }],
  model: (p: Plan) => {
    const t = page(p);
    let text = t.base.slice(0, t.type.at) + t.type.text + t.base.slice(t.type.at);
    for (const ms of steps(p)) text = applied(text, changesOf(text, ...ms.map((m) => opOf(m, t.last))), p.who == "agent moves");
    text = applied(text, changesOf(text, outOf(p, t.last)));
    // (Typed off the network in the block that was taken out since: the word has no place, and is its person's draft.)
    return { text: seen(p, text), same: true, drafts: outOf(p, t.last) && !text.includes("NEW") ? [t.type.text] : [], few: true };
  },
  check: (_p, trace, expected) =>
    differs("room.typed-in-an-element-that-moves", "merged", trace.find((o) => o.checkpoint === "merged")?.value, expected) ?? pass,
});
