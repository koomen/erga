// A file made from the room's text, pushed whole with that text named as its base (Room.push's `from`, which has no
// default: every sender says "storage" or the text it made the file from; set_head gives its text). Why a law: without
// the base, a file made from the room's text and one made from storage's can be the same bytes and need two different
// merges ("<p>a</p>" stored, "<p>a b</p>" typed, "<p>a b b</p>" sent: one " b" or two?), so Room.push's guess
// (withShared) is a net, wrong for about one random room-made file in four (dev/oracles/room/push-shared.ts). With the
// base named there is nothing to guess: the file lands as sent, what was typed after it was made stays beside it, and
// storage's text (behind or not) is not the base. Imported by room-core.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { applyChanges, files } from "../../../document/model/content.ts";
import { changesBetween } from "../../../document/model/merge.ts";
import { Room } from "../../../document/room/room.ts";
import { FileStore, StateStore } from "../../../document/store/storage.ts";
import { defineOracle, differs, pass } from "../index.ts";

const WORDS = ["one", "two", "three", "point", "the", "NEW"];
const Line = Schema.Struct({ words: Schema.Array(Schema.Literals(WORDS)).check(Schema.isMinLength(1), Schema.isMaxLength(4)) });

/** One line put in place of line `at` (of the lines, counted from 0; past the end: the last). */
const Change = Schema.Struct({ at: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })), line: Line });

const Plan = Schema.Struct({
  /** The lines that storage holds; each gets its number, so no two are the same. */
  lines: Schema.Array(Line).check(Schema.isMinLength(3), Schema.isMaxLength(6)),
  /** Typing that storage has not yet, before the file was made from the room's text. */
  before: Schema.Array(Change).check(Schema.isMaxLength(2)),
  /** The file's change to that text. */
  file: Change,
  /** Typing after the file was made, before it arrives: on a line two away from the file's, or none. */
  after: Schema.NullOr(Change),
});
type Plan = typeof Plan.Type;

const text = (lines: readonly string[]) => lines.map((l) => `${l}\n`).join("");
const put = (lines: readonly string[], c: typeof Change.Type, tag: string) => {
  const out = [...lines];
  out[Math.min(c.at, out.length - 1)] = `<p>${tag} ${c.line.words.join(" ")}</p>`;
  return out;
};

/** The texts of one history: storage's, the room's when the file was made, the file, the room's when it arrives. */
function texts(p: Plan) {
  const stored = p.lines.map((l, i) => `<p>${i} ${l.words.join(" ")}</p>`);
  const made = p.before.reduce((ls, c, i) => put(ls, c, `t${i}`), stored);
  const fileAt = Math.min(p.file.at, made.length - 1);
  const sent = put(made, p.file, "f");
  const afterAt = p.after && Math.min(p.after.at, made.length - 1);
  const after = p.after && afterAt != null && Math.abs(afterAt - fileAt) >= 2 ? p.after : null;
  const room = after ? put(made, after, "a") : made;
  return {
    stored: text(stored),
    made: text(made),
    sent: text(sent),
    room: text(room),
    expected: text(after ? put(sent, after, "a") : sent),
  };
}

async function drive(p: Plan): Promise<{ text: string; stored: string; partial: boolean }> {
  const t = texts(p);
  const data = new Map([["index.html", new TextEncoder().encode(t.stored)]]);
  const store = Layer.succeed(FileStore, {
    list: Effect.sync(() => [...data.keys()]),
    read: (path: string) => Effect.sync(() => data.get(path) ?? null),
    write: (path: string, s: string) => Effect.sync(() => void data.set(path, new TextEncoder().encode(s))),
  } as never);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const room = yield* Room.make({ writeDelay: 60_000, fileDelay: 60_000 });
        const f = files(room.doc).get("index.html")!;
        room.doc.transact(() => applyChanges(f, changesBetween(t.stored, t.room)));
        const r = yield* room.push("index.html", t.sent, { text: t.made });
        return { text: f.toString(), stored: new TextDecoder().decode(data.get("index.html")), partial: r.ok && r.partial === true };
      })
    ).pipe(Effect.provide(StateStore.none.pipe(Layer.provideMerge(store))))
  );
}

const plan = (over: Partial<Plan>): Plan => ({
  lines: [{ words: ["one", "two"] }, { words: ["three"] }, { words: ["point", "the"] }, { words: ["NEW"] }],
  before: [{ at: 1, line: { words: ["NEW", "two"] } }],
  file: { at: 1, line: { words: ["one", "NEW"] } },
  after: null,
  ...over,
});

defineOracle({
  id: "room.push-from-the-rooms-text",
  owns: ["document/room/room.ts", "document/model/merge.ts"],
  law: {
    id: "room.push-from-the-rooms-text",
    statement:
      "A file pushed with the text it was made from as its base lands as sent, also on the very line just typed and while storage is behind the room; what was typed after the file was made, on another line, stays beside it; storage gets the same text.",
    authority: "document/room/room.ts",
  },
  arbitrary: Arbitrary.schema(Plan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 60,
    fixed: [
      { name: "the-file-changes-the-line-just-typed", history: plan({}) },
      { name: "storage-has-the-rooms-text", history: plan({ before: [] }) },
      { name: "typing-after-the-file-was-made", history: plan({ after: { at: 3, line: { words: ["the"] } } }) },
      {
        name: "two-typings-before-and-one-after",
        history: plan({
          before: [
            { at: 0, line: { words: ["two"] } },
            { at: 3, line: { words: ["point"] } },
          ],
          file: { at: 0, line: { words: ["NEW", "NEW"] } },
          after: { at: 3, line: { words: ["one", "two", "three"] } },
        }),
      },
    ],
  },
  targets: [{ name: "real", kind: "real", drive: async (p, observe) => observe("pushed", await drive(p)) }],
  model: (p: Plan) => {
    const t = texts(p);
    return { text: t.expected, stored: t.expected, partial: false };
  },
  check: (_p, trace, expected) =>
    differs("room.push-from-the-rooms-text", "pushed", trace.find((o) => o.checkpoint === "pushed")?.value, expected) ?? pass,
});
