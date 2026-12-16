// Cross-module oracle: a comment's anchor (contracts/page/anchors.ts) through every path that edits a page's text.
//   - typing in the editor: the smallest change, straight into the room's Y.Text
//   - an agent's edit (document/room/workspace.ts, edit): its oldText may span many lines, the anchored one among them
//   - an agent's write of the whole file (workspace.ts, write: merged with document/model/merge.ts)
//   - a page's edit (call_edit: workspace.ts, change), one change over many lines
//   - a whole file from outside: a restore, an upload, a file changed on disk (Room.push and Room.fileChanged merge it
//     with document/model/merge.ts, rebaseWithDrops)
//
// Law (`anchor-follows-its-text`): a block put in, taken out or changed elsewhere in the page, by any of these paths,
// moves the anchor with its text. Its Yjs positions still name the same characters: it resolves to its own text where
// that text is now, with no new anchor (no fallback to finding the quote). So too when its own block changes outside
// it (words put in at the block's end, an attribute on its tag), and when one edit takes a block out before it and
// puts one in after it (the reported case: a word diff read that as a rewrite of the anchored block).

import { Arbitrary, Effect, Schema } from "effect";
import * as Y from "yjs";
import { anchorOf, resolveAnchor } from "../../../contracts/page/anchors.ts";
import { applyChanges, DocSet, putText } from "../../../document/model/content.ts";
import { rebaseWithDrops } from "../../../document/model/merge.ts";
import type { Participant, Room } from "../../../document/room/room.ts";
import { Workspace } from "../../../document/room/workspace.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const LAW = "anchor-follows-its-text";
const PATH = "index.html";

/** Paragraphs of a page: each its own words, as a person's page has. */
const SENTENCES = [
  "We go to Lisbon in May, before the crowds.",
  "First we pack the bags and check the tickets twice.",
  "Then Porto by train, three hours along the coast.",
  "The hotel has a roof with a view of the river.",
  "Budget two thousand for the whole week.",
  "Ask Ana about the fado bar near the castle.",
  "Rain is likely on Tuesday, so plan the museum.",
  "Book the dinner on Friday for four people.",
] as const;
/** New paragraphs, each much like one of the page's: a word diff may take one for the other. */
const NEW = [
  "We go to Faro in June, after the crowds.",
  "First we pack the car and check the maps twice.",
  "Then Braga by bus, two hours along the river.",
] as const;
const MORE = ["and more", "maybe later", "if we can"] as const;

const PATHS = ["type", "edit", "write", "change", "disk"] as const;
const KINDS = ["putBefore", "putAfter", "takeOther", "changeOther", "growOwn", "tagOwn", "takeAndPut"] as const;

const AnchorHistorySchema = Schema.Struct({
  count: Schema.Literals([3, 4, 5]),
  /** Which block holds the anchor, and which of its words it covers. */
  at: Schema.Literals([0, 1, 2]),
  word: Schema.Literals([0, 1, 2, 3]),
  words: Schema.Literals([1, 2, 3]),
  steps: Schema.Array(
    Schema.Struct({
      path: Schema.Literals(PATHS),
      kind: Schema.Literals(KINDS),
      /** Which other block (counted from the anchored one, either way), and which new text. */
      other: Schema.Literals([1, 2, 3]),
      text: Schema.Literals([0, 1, 2]),
    })
  ).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
});
type AnchorHistory = typeof AnchorHistorySchema.Type;

interface Block {
  tag: string;
  text: string;
}
const render = (blocks: readonly Block[]) => `<body>\n${blocks.map((b) => `<p${b.tag}>${b.text}</p>`).join("\n")}\n</body>\n`;

/** Where the anchor's text is in the page: the anchored block's start, and the anchor's place in its text. */
const placeIn = (blocks: readonly Block[], own: number, offset: number, length: number) => {
  const before = render(blocks.slice(0, own)).replace(/\n<\/body>\n$/, "\n").length;
  const from = (own ? before : "<body>\n".length) + `<p${blocks[own]!.tag}>`.length + offset;
  return { from, to: from + length };
};

interface Plan {
  blocks: Block[];
  own: number;
  offset: number;
  quote: string;
  /** Each step: its path, the page after it, and where the anchor's text is in it. */
  steps: {
    path: (typeof PATHS)[number];
    kind: (typeof KINDS)[number];
    text: string;
    from: number;
    to: number;
    /** The keys a person presses for it: its changes, where they put them, the last first. */
    typed: { from: number; to: number; insert: string }[];
  }[];
}

/** The pages that the history makes, and where the anchor's text is in each. */
function planOf(h: AnchorHistory): Plan {
  const blocks: Block[] = SENTENCES.slice(0, h.count).map((text) => ({ tag: "", text }));
  const own = Math.min(h.at, h.count - 1);
  const words = [...blocks[own]!.text.matchAll(/\S+/g)];
  const first = words[Math.min(h.word, words.length - 1)]!,
    last = words[Math.min(h.word + h.words - 1, words.length - 1)]!;
  const offset = first.index,
    quote = blocks[own]!.text.slice(offset, last.index + last[0].length);
  let at = own;
  const steps: Plan["steps"] = [];
  /** Where block i's line starts. */
  const line = (i: number) => "<body>\n".length + blocks.slice(0, i).reduce((n, b) => n + `<p${b.tag}>${b.text}</p>\n`.length, 0);
  for (const s of h.steps) {
    // The other block: after the anchored one if there is one so far away, else before it.
    const other = at + s.other < blocks.length ? at + s.other : Math.max(0, at - s.other) == at ? -1 : Math.max(0, at - s.other);
    const fresh = NEW[s.text]!,
      put = (i: number) => ({ from: line(i), to: line(i), insert: `<p>${fresh}</p>\n` });
    let typed: Plan["steps"][number]["typed"] = [];
    if (s.kind == "putBefore") {
      typed = [put(at)];
      blocks.splice(at, 0, { tag: "", text: fresh });
      at++;
    } else if (s.kind == "putAfter") {
      typed = [put(at + 1)];
      blocks.splice(at + 1, 0, { tag: "", text: fresh });
    } else if (s.kind == "takeAndPut" && at > 0 && blocks[Math.max(0, at - s.other)]!.text != fresh) {
      const before = Math.max(0, at - s.other);
      typed = [put(at + 1), { from: line(before), to: line(before + 1), insert: "" }];
      blocks.splice(at + 1, 0, { tag: "", text: fresh });
      blocks.splice(before, 1);
      at--;
    } else if (s.kind == "takeOther" && other >= 0) {
      typed = [{ from: line(other), to: line(other + 1), insert: "" }];
      blocks.splice(other, 1);
      if (other < at) at--;
    } else if (s.kind == "changeOther" && other >= 0) {
      const from = line(other) + `<p${blocks[other]!.tag}>`.length;
      typed = [{ from, to: from, insert: `${fresh} ` }];
      blocks[other] = { ...blocks[other]!, text: `${fresh} ${blocks[other]!.text}` };
    } else if (s.kind == "growOwn") {
      const from = line(at + 1) - "</p>\n".length;
      typed = [{ from, to: from, insert: ` ${MORE[s.text]}` }];
      blocks[at] = { ...blocks[at]!, text: `${blocks[at]!.text} ${MORE[s.text]}` };
    } else if (s.kind == "tagOwn") {
      const tag = ` class="c${s.text}"`;
      typed = [{ from: line(at) + 2, to: line(at) + 2 + blocks[at]!.tag.length, insert: tag }];
      blocks[at] = { ...blocks[at]!, tag };
    }
    steps.push({ path: s.path, kind: s.kind, text: render(blocks), typed, ...placeIn(blocks, at, offset, quote.length) });
  }
  return { blocks: SENTENCES.slice(0, h.count).map((text) => ({ tag: "", text })), own, offset, quote, steps };
}

/** One change over every line of the body, the anchored one among them: an agent's edit with a long oldText, or a page's edit. */
function wide(a: string, b: string) {
  const from = "<body>\n".length,
    end = "</body>\n".length;
  return { from, to: a.length - end, insert: b.slice(from, b.length - end) };
}

/** Drives the history through the real paths; `whole` replaces each text whole (the calibration's broken path). */
const drive =
  (whole = false) =>
  (plan: Plan, observe: (checkpoint: string, value: unknown) => void) =>
    Effect.gen(function* () {
      const doc = new DocSet();
      const t = new Y.Text(render(plan.blocks));
      doc.transact(() => putText(doc, PATH, t));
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
      const ws = new Workspace(room, p);
      const start = placeIn(plan.blocks, plan.own, plan.offset, plan.quote.length);
      const anchor = anchorOf(t, start.from, start.to)!;
      for (const [i, s] of plan.steps.entries()) {
        const was = t.toString();
        observe("reach", s.path);
        observe("reach", s.kind);
        if (whole) doc.transact(() => (t.delete(0, t.length), t.insert(0, s.text)));
        else if (s.path == "type") {
          doc.transact(() => {
            for (const c of s.typed) t.delete(c.from, c.to - c.from), t.insert(c.from, c.insert);
          });
        } else if (s.path == "edit") {
          const c = wide(was, s.text);
          yield* ws.edit(PATH, [{ oldText: was.slice(c.from, c.to), newText: c.insert }]);
        } else if (s.path == "write") {
          yield* ws.read(PATH);
          yield* ws.write(PATH, s.text);
        } else if (s.path == "change") yield* ws.change(PATH, was, [wide(was, s.text)]);
        else doc.transact(() => void applyChanges(t, rebaseWithDrops(was, was, s.text).changes));
        const r = resolveAnchor(t, anchor);
        observe(`step:${i}`, {
          text: t.toString() == s.text,
          anchor: r.kind == "found" ? { from: r.from, to: r.to, quote: t.toString().slice(r.from, r.to), renewed: r.anchor != null } : null,
        });
      }
    });

const stepsOf = (trace: readonly Observation[]) => trace.filter((o) => o.checkpoint.startsWith("step:"));

defineOracle<AnchorHistory, Plan, unknown[]>({
  id: "composition.comment-anchors",
  owns: ["contracts/page/anchors.ts", "document/model/changes.ts", "document/model/merge.ts", "document/room/workspace.ts"],
  law: {
    id: LAW,
    statement:
      "A block put in, taken out or changed elsewhere in a page, or its own block changed outside it, by typing, an agent's edit or write, a page's edit or a whole file from outside (restore, upload, disk), leaves a comment's anchor on its own text: its positions resolve to that text where it now is, with no fallback to the quote.",
    authority: "contracts/page/anchors.ts, document/model/merge.ts, document/room/workspace.ts",
    limits: [
      "The pages are paragraphs of distinct sentences: a word diff of near-identical lines may still pair them otherwise.",
      "No block is moved past the anchored one (taken out and put in again as it was): which of the two moved is not in the texts.",
      "Rebases over others' concurrent edits are workspace.write-merges' law; here each path starts from the text as it is.",
    ],
  },
  arbitrary: Arbitrary.schema(AnchorHistorySchema),
  resolve: planOf,
  states: [...PATHS, ...KINDS],
  histories: {
    fixedSeeds: [3, 17],
    runs: 60,
    constructed: PATHS.map((path) => ({
      name: `every-kind-by-${path}`,
      enters: [path, ...KINDS],
      build: (): AnchorHistory => ({
        count: 5,
        at: 1,
        word: 3,
        words: 3,
        // takeAndPut puts in the paragraph much like the anchored one (NEW[1], like SENTENCES[1]).
        steps: KINDS.map((kind, i) => ({
          path,
          kind,
          other: ((i % 3) + 1) as 1 | 2 | 3,
          text: kind == "takeAndPut" ? 1 : ((i % 3) as 0 | 1 | 2),
        })),
      }),
    })),
  },
  model: (plan) => plan.steps.map((s) => ({ text: true, anchor: { from: s.from, to: s.to, quote: plan.quote, renewed: false } })),
  targets: [{ name: "real", kind: "real", drive: drive() }],
  check: (plan, trace, expected) => {
    const got = stepsOf(trace).map((o) => o.value);
    for (const [i, want] of expected.entries()) {
      const v = differs(LAW, `step:${i} (${plan.steps[i]!.path} ${plan.steps[i]!.kind})`, got[i], want, "the anchor left its text");
      if (v) return v;
    }
    return pass;
  },
  calibrations: [
    {
      name: "a-whole-replace-loses-the-anchor",
      law: LAW,
      difference: "the anchor left its text",
      history: "every-kind-by-write",
      driver: drive(true),
    },
  ],
  determinism: true,
});
