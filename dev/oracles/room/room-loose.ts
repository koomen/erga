// Two tabs in the room at once: one takes out paragraphs (or a list's items) while the other types a word, in one of
// them or another. Why a law: Yjs keeps the typed word and takes out the tags around it, so the word was left loose
// beside the blocks, where nobody can edit it by hand (shared/syntax-check.ts, htmlStructureFaults). The room puts it
// in a paragraph (an item) of its own, in the same update (room.ts, tidy; loose.ts). Imported by room-core.oracle.test.ts.
//
// Survivors: (loose.ts, 15/18; room.ts tidy, 12/15)
// - tookTag's `&&` as `||`: a struct that is no Item has no text, so the test reads it as no tag either way.
// - the run's ends `<` / `>` as `<=` / `>=`: typed text that only touches a run's end is in no history here.
// - tidy's `.html?` and `tr.changed` tests: every file here is one HTML file that the change touched; they save work.
// - the newline after the closing tag: the law reads blocks, not where a line breaks.
// - syntax-check.ts looseRuns (4/5): its one survivor leaves every run these histories make the same.

import { Arbitrary, Schema } from "effect";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Y from "yjs";
import { Awareness } from "../../../contracts/room/yjs.ts";
import { files } from "../../../document/model/content.ts";
import { Room } from "../../../document/room/room.ts";
import { FileStore, StateStore } from "../../../document/store/storage.ts";
import { looseRuns } from "../../../shared/syntax-check.ts";
import { joinLocal, participant } from "../../../tests/helpers/join-local.ts";
import { defineOracle, differs, pass } from "../index.ts";

const Plan = Schema.Struct({
  list: Schema.Boolean,
  /** How many words each block has; each word is its block's number and a letter, so no two are the same. */
  blocks: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 }))).check(Schema.isMinLength(2), Schema.isMaxLength(5)),
  /** The blocks that one tab takes out: from this one (past the end: the last), this many. */
  out: Schema.Struct({
    at: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
    n: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 })),
  }),
  /** Where the other types NEW: in this block, after this many of its words. */
  typed: Schema.Struct({
    at: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
    after: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
  }),
  /** Whether the typing reaches the room first. */
  typedFirst: Schema.Boolean,
});
/**
 * `legacy`: the page has loose text of its own ("OLD"), beside a paragraph that an agent took out before. `own`: then
 * one tab takes OLD out, and the other types loose text of its own where it was, two times ("TMP", which the first
 * takes out, then "OWN"). `agent`: an agent takes the blocks out, in the room.
 */
type Plan = typeof Plan.Type & { legacy?: true; own?: true; agent?: true };

const LEGACY = "<main>\nOLD\n";

function texts(p: Plan) {
  const [outer, tag] = p.list ? ["ul", "li"] : ["main", "p"];
  const words = p.blocks.map((n, b) => Array.from({ length: n }, (_, w) => `${b}${"abcd"[w]}`));
  const lines = words.map((ws) => `<${tag}>${ws.join(" ")}</${tag}>\n`);
  const head = p.legacy ? LEGACY : `<${outer}>\n`;
  const base = `${head}${p.legacy ? "<p>x</p>\n" : ""}${lines.join("")}</${outer}>\n`;
  const start = (b: number) => head.length + lines.slice(0, b).join("").length;
  const from = Math.min(p.out.at, lines.length - 1),
    to = Math.min(from + p.out.n, lines.length);
  const b = Math.min(p.typed.at, lines.length - 1),
    after = Math.min(p.typed.after, words[b].length);
  const typeAt = start(b) + `<${tag}>`.length + words[b].slice(0, after).join(" ").length;
  return {
    outer,
    tag,
    base,
    out: [start(from), start(to)] as const,
    type: { at: typeAt, text: after ? " NEW" : "NEW " },
    kept: words.filter((_, i) => i < from || i >= to).flat(),
    gone: words.slice(from, to).flat(),
  };
}

async function drive(p: Plan) {
  const t = texts(p);
  const data = new Map([["index.html", new TextEncoder().encode(t.base)]]);
  const store = Layer.succeed(FileStore, {
    list: Effect.sync(() => [...data.keys()]),
    read: (path: string) => Effect.sync(() => data.get(path) ?? null),
    write: (path: string, s: string) => Effect.sync(() => void data.set(path, new TextEncoder().encode(s))),
  } as never);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const room = yield* Room.make({ writeDelay: 60_000, fileDelay: 60_000 });
        return yield* Effect.promise(async () => {
          const tick = () => new Promise((r) => setTimeout(r, 0));
          const tab = (who: string) => {
            const doc = new Y.Doc();
            joinLocal(room, doc, new Awareness(doc), participant(who));
            return doc;
          };
          if (p.legacy)
            room.as(participant("cy", "an agent"), () => files(room.doc).get("index.html")!.delete(LEGACY.length, "<p>x</p>\n".length));
          const [a, b] = [tab("ada"), tab("bo")];
          for (let i = 0; i < 3; i++) await tick();
          const text = (d: Y.Doc) => files(d).get("index.html")!;
          if (p.own)
            // (A word typed and taken out first: the room has taken out text that a tab typed, beside it.)
            for (const [by, f] of [
              [a, (t: Y.Text) => t.delete(LEGACY.indexOf("OLD"), 3)],
              [b, (t: Y.Text) => t.insert(LEGACY.indexOf("OLD"), "TMP")],
              [a, (t: Y.Text) => t.delete(LEGACY.indexOf("OLD"), 3)],
              [b, (t: Y.Text) => t.insert(LEGACY.indexOf("OLD"), "OWN")],
            ] as const) {
              f(text(by));
              for (let i = 0; i < 3; i++) await tick();
            }
          const out = () =>
            p.agent
              ? room.as(participant("cy", "an agent"), () =>
                  files(room.doc)
                    .get("index.html")!
                    .delete(t.out[0], t.out[1] - t.out[0])
                )
              : text(a).delete(t.out[0], t.out[1] - t.out[0]);
          const type = () => text(b).insert(t.type.at, t.type.text);
          if (p.typedFirst) type(), out();
          else out(), type();
          for (let i = 0; i < 6; i++) await tick();
          const merged = room.text("index.html")!;
          const has = (w: string) => merged.split(/[^\w]+/).filter((x) => x == w).length;
          return {
            loose: looseRuns(merged).map((r) => merged.slice(r.from, r.to)),
            // (Each line the list or a block of it: the typed word's own too, on a line of its own. With every block
            // taken out, the word is the list's only text, which is no loose text: htmlStructureFaults.)
            lines: merged.includes(`<${t.tag}>`)
              ? merged
                  .trimEnd()
                  .split("\n")
                  .filter((l) => !new RegExp(`^\\s*(</?${t.outer}>|<${t.tag}>[^<>]*</${t.tag}>)$`).test(l))
              : [],
            typed: has("NEW"),
            lost: t.kept.filter((w) => has(w) != 1),
            back: t.gone.filter((w) => has(w)),
            same: [a, b].every((d) => text(d).toString() == merged),
            old: merged.includes(`${t.outer}>\nOLD\n`),
          };
        });
      })
    ).pipe(Effect.provide(StateStore.none.pipe(Layer.provideMerge(store))))
  );
}

const plan = (over: Partial<Plan>): Plan => ({
  list: false,
  blocks: [2, 2, 1],
  out: { at: 0, n: 1 },
  typed: { at: 0, after: 2 },
  typedFirst: false,
  ...over,
});

defineOracle({
  id: "room.typed-in-a-block-taken-out",
  owns: ["document/room/room.ts"],
  law: {
    id: "room.typed-in-a-block-taken-out",
    statement:
      "While one tab takes out paragraphs or a list's items and another types a word, in one of them or not, the room's text and both tabs' end the same, each line the list or one block of it, with the typed word there one time and in no loose text, every word of the blocks kept there one time, and none of the blocks taken out.",
    authority: "document/room/room.ts; document/room/loose.ts",
  },
  arbitrary: Arbitrary.schema(Plan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    fixed: [
      { name: "typed-at-the-end-of-the-paragraph-taken-out", history: plan({}) },
      { name: "the-typing-reaches-the-room-first", history: plan({ typedFirst: true }) },
      { name: "typed-at-the-start-of-a-list-item-taken-out", history: plan({ list: true, typed: { at: 0, after: 0 } }) },
      { name: "typed-in-the-second-of-two-taken-out", history: plan({ out: { at: 0, n: 2 }, typed: { at: 1, after: 1 } }) },
      { name: "typed-in-a-paragraph-that-stays", history: plan({ typed: { at: 2, after: 1 } }) },
      // (Loose text of the page's own, which no tab changed now, stays as it is.)
      { name: "the-pages-own-loose-text-stays", history: plan({ legacy: true, out: { at: 2, n: 1 }, typed: { at: 2, after: 1 } }) },
      {
        // (An agent takes it out in the room itself, before the typing reaches it. After it, the agent's text has the
        // typing, which goes with the paragraph.)
        name: "an-agent-takes-the-paragraph-out-before-the-typing-reaches-the-room",
        history: plan({ agent: true, typed: { at: 0, after: 1 } }),
      },
      // (And loose text that a tab typed as such, where another had taken out a word, not a block.)
      {
        name: "loose-text-typed-where-a-word-was-taken-out-stays",
        history: plan({ legacy: true, own: true, out: { at: 2, n: 1 }, typed: { at: 2, after: 1 } }),
      },
    ],
  },
  targets: [{ name: "real", kind: "real", drive: async (p, observe) => observe("merged", await drive(p)) }],
  model: (p: Plan) => {
    const old = p.own ? ["OWN"] : p.legacy ? ["OLD"] : [];
    return { loose: old, lines: old, typed: 1, lost: [], back: [], same: true, old: !!p.legacy && !p.own };
  },
  check: (_p, trace, expected) =>
    differs("room.typed-in-a-block-taken-out", "merged", trace.find((o) => o.checkpoint === "merged")?.value, expected) ?? pass,
});
