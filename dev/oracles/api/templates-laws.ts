// A person's own templates (law templates; server/operations/documents.ts list_documents with templates,
// server/directory/lists.ts): a small model of one document of Ada's, who it is shared with, and who made it their
// template, beside a real server. New's dialog shows a template's title and its page's description, and makes a copy of
// it, so a wrong list shows a person a document they may not open:
//   - a document is among a person's templates exactly while they made it one and may open it now;
//   - a share taken away takes it off their list, though the mark stays: shared again, it is back;
//   - another person's mark lists nothing for them;
//   - someone who may not open it makes no template of it, takes none off, and copies nothing.

import { Arbitrary, Schema } from "effect";
import { person, server } from "../../../tests/helpers/app.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { disposeServer } from "./fixtures.ts";

const READERS = ["bob", "cy"] as const;
type Reader = (typeof READERS)[number];
const Who = Schema.Literals(READERS);
const Op = Schema.Union([
  // Ada shares her document with someone, or stops.
  Schema.Struct({ t: Schema.Literal("share"), to: Who, role: Schema.NullOr(Schema.Literals(["editor", "commenter", "viewer"])) }),
  // Someone makes it their template, or stops.
  Schema.Struct({ t: Schema.Literal("mark"), who: Who, on: Schema.Boolean }),
  // Someone makes a copy of it, as New's dialog does from a template.
  Schema.Struct({ t: Schema.Literal("copy"), who: Who }),
]);
const History = Schema.Struct({ ops: Schema.Array(Op).check(Schema.isMaxLength(7)) });
type History = typeof History.Type;

const LAW = "templates";

/** After a step: whether a mark or a copy was done (null: a share), and whether the document is among each reader's templates. */
interface Seen {
  done: boolean | null;
  listed: Record<Reader, boolean>;
}

function model(plan: History): { steps: Seen[]; reached: Set<string> } {
  const open = new Set<Reader>(),
    marked = new Set<Reader>();
  const reached = new Set<string>();
  const steps: Seen[] = [];
  for (const op of plan.ops) {
    let done: boolean | null = null;
    if (op.t == "share") {
      if (!op.role && open.has(op.to) && marked.has(op.to)) reached.add("a-share-gone-hides-it");
      if (op.role && !open.has(op.to) && marked.has(op.to)) reached.add("shared-again-it-is-back");
      if (op.role) open.add(op.to);
      else open.delete(op.to);
    } else {
      done = open.has(op.who);
      if (!done) reached.add(op.t == "copy" ? "a-copy-refused" : "a-mark-refused");
      else if (op.t == "mark") {
        if (op.on) marked.add(op.who);
        else marked.delete(op.who);
        reached.add(op.on ? "a-mark-lists-it" : "a-mark-off-unlists-it");
      }
    }
    if (READERS.some((who) => open.has(who) && !marked.has(who)) && marked.size) reached.add("anothers-mark-lists-nothing");
    steps.push({ done, listed: Object.fromEntries(READERS.map((who) => [who, open.has(who) && marked.has(who)])) as Seen["listed"] });
  }
  return { steps, reached };
}

/** A trace whose step `i` is changed. */
const says = (i: number, change: (seen: Seen) => Seen) => (trace: Observation[]) =>
  trace.map((o) => (o.checkpoint == `step:${i}` ? { ...o, value: change(o.value as Seen) } : o));
const share = (to: Reader, role: "viewer" | null = "viewer") => ({ t: "share", to, role }) as const;
const mark = (who: Reader, on = true) => ({ t: "mark", who, on }) as const;

defineOracle<History, History, Seen[]>({
  id: "api.templates",
  owns: ["server/directory/lists.ts", "server/operations/documents.ts"],
  law: {
    id: LAW,
    statement:
      "A document is among a person's own templates (list_documents with templates) exactly while they made it one and may open it now: a share taken away takes it off their list and a share made again brings it back, another person's mark lists nothing for them, and someone who may not open it marks nothing and copies nothing.",
    authority: "server/operations/documents.ts (list_documents, template_document); server/directory/lists.ts (templates)",
  },
  arbitrary: Arbitrary.schema(History),
  histories: {
    fixedSeeds: [1],
    runs: 6,
    fixed: [
      {
        name: "a-mark-lists-it-for-its-maker-alone",
        enters: ["a-mark-lists-it", "anothers-mark-lists-nothing"],
        history: { ops: [share("bob"), share("cy"), mark("bob")] },
      },
      {
        name: "a-share-gone-hides-it-and-made-again-shows-it",
        enters: ["a-share-gone-hides-it", "shared-again-it-is-back"],
        history: { ops: [share("bob"), mark("bob"), share("bob", null), share("bob")] },
      },
      {
        name: "who-may-not-open-it-marks-and-copies-nothing",
        enters: ["a-mark-refused", "a-copy-refused"],
        history: { ops: [mark("cy"), { t: "copy", who: "cy" }, share("cy")] },
      },
      {
        name: "a-mark-off-unlists-it",
        enters: ["a-mark-off-unlists-it"],
        history: { ops: [share("bob"), mark("bob"), mark("bob", false)] },
      },
    ],
  },
  states: [
    "a-mark-lists-it",
    "a-mark-off-unlists-it",
    "anothers-mark-lists-nothing",
    "a-share-gone-hides-it",
    "shared-again-it-is-back",
    "a-mark-refused",
    "a-copy-refused",
  ],
  model: (plan) => model(plan).steps,
  reached: (plan) => model(plan).reached,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const s = server();
        try {
          const ada = await person(s, "ada");
          const people = { bob: await person(s, "bob"), cy: await person(s, "cy") };
          const id = await ada.make();
          for (const [i, op] of plan.ops.entries()) {
            let done: boolean | null = null;
            if (op.t == "share") await ada.share(id, op.to, op.role ?? "none");
            else if (op.t == "mark")
              done = (await people[op.who].tool("template_document", { document: id, make_template: op.on })).status == 200;
            else done = (await people[op.who].tool("create_document", { from: id })).status == 200;
            const listed = {} as Seen["listed"];
            for (const who of READERS) {
              const own = await people[who].tool("list_documents", { templates: true });
              listed[who] = (own.result?.documents ?? []).some((d: { id: string }) => d.id == id);
            }
            observe(`step:${i}`, { done, listed } satisfies Seen);
          }
        } finally {
          await disposeServer(s);
        }
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs(
      LAW,
      "steps",
      trace.filter((o) => o.checkpoint.startsWith("step:")).map((o) => o.value),
      expected
    ) ?? pass,
  calibrations: [
    {
      // Bob made it his template, and Cy, who only may open it, has it among his.
      name: "catches-anothers-mark-listed",
      law: LAW,
      history: "a-mark-lists-it-for-its-maker-alone",
      corrupt: says(2, (s) => ({ ...s, listed: { ...s.listed, cy: true } })),
    },
    {
      // Ada stopped sharing it with Bob, and it is still among his templates.
      name: "catches-a-template-listed-after-its-share-went",
      law: LAW,
      history: "a-share-gone-hides-it-and-made-again-shows-it",
      corrupt: says(2, (s) => ({ ...s, listed: { ...s.listed, bob: true } })),
    },
    {
      // Cy, who may not open it, got a copy of it.
      name: "catches-a-copy-for-someone-who-may-not-open-it",
      law: LAW,
      history: "who-may-not-open-it-marks-and-copies-nothing",
      corrupt: says(1, (s) => ({ ...s, done: true })),
    },
  ],
});
