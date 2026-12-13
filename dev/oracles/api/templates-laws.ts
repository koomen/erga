// A person's own templates and the server's standard ones (law templates; server/operations/documents.ts
// list_documents with templates and template_document, server/directory/lists.ts): a small model of one document of
// Ada's, who it is shared with, who made it their template, and whether it is a standard template, beside a real
// server. New's dialog shows a template's title and its page's description, and makes a copy of it, so a wrong list
// shows a person a document they may not open:
//   - a document is among a person's own templates exactly while they made it one and may open it now;
//   - a share taken away takes it off their list, though the mark stays: shared again, it is back;
//   - another person's mark lists nothing for them;
//   - someone who may not open it makes no template of it, takes none off, and copies nothing;
//   - but a standard template is on everyone's list, as a standard one alone, and everyone copies it;
//   - only an admin who may share the document makes it a standard template (Root, while Ada has him as an editor);
//   - it stays one when that admin's share goes, until an admin or its owner takes it off: nobody else does;
//   - taken off, it is again only for those who may open it.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { person, server } from "../../../tests/helpers/app.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { disposeServer } from "./fixtures.ts";

const READERS = ["bob", "cy"] as const;
type Reader = (typeof READERS)[number];
const Who = Schema.Literals(READERS);
/** The admin. He has the document only while Ada shares it with him. */
const ADMIN = "dee";
const Role = Schema.Literals(["editor", "commenter", "viewer"]);
const Op = Schema.Union([
  // Ada shares her document with someone or with the admin, or stops.
  Schema.Struct({ t: Schema.Literal("share"), to: Schema.Literals([...READERS, ADMIN]), role: Schema.NullOr(Role) }),
  // The admin, Ada (its owner, no admin) or Bob makes it a standard template, or takes it off.
  Schema.Struct({ t: Schema.Literal("standard"), by: Schema.Literals([ADMIN, "ada", "bob"]), on: Schema.Boolean }),
  // Someone makes it their template, or stops.
  Schema.Struct({ t: Schema.Literal("mark"), who: Who, on: Schema.Boolean }),
  // Someone makes a copy of it, as New's dialog does from a template.
  Schema.Struct({ t: Schema.Literal("copy"), who: Who }),
]);
const History = Schema.Struct({ ops: Schema.Array(Op).check(Schema.isMaxLength(7)) });
type History = typeof History.Type;

const LAW = "templates";

/**
 * After a step: whether a mark, a copy or a change of the standard list was done (null: a share), and how the document
 * is among each reader's templates: their own, a standard one, or not at all.
 */
interface Seen {
  done: boolean | null;
  listed: Record<Reader, "own" | "standard" | null>;
}

function model(plan: History): { steps: Seen[]; reached: Set<string> } {
  const open = new Set<Reader>(),
    marked = new Set<Reader>();
  let admin: typeof Role.Type | null = null,
    standard = false;
  const reached = new Set<string>();
  const steps: Seen[] = [];
  for (const op of plan.ops) {
    let done: boolean | null = null;
    if (op.t == "standard") {
      // On: an admin who may share it, which an editor by name may. Off: its owner, or an admin (who finds one that is
      // no standard template only if he may open it).
      done = op.on ? op.by == ADMIN && admin == "editor" : op.by == "ada" || (op.by == ADMIN && (standard || admin != null));
      if (done) {
        if (op.on != standard)
          reached.add(op.on ? "an-admin-who-may-share-it-adds-it" : op.by == "ada" ? "its-owner-takes-it-off" : "an-admin-takes-it-off");
        standard = op.on;
      } else reached.add(op.on ? "a-standard-refused" : "a-take-off-refused");
    } else if (op.t == "share") {
      if (op.to == ADMIN) admin = op.role;
      else if (!op.role && open.has(op.to) && marked.has(op.to)) reached.add("a-share-gone-hides-it");
      else if (op.role && !open.has(op.to) && marked.has(op.to)) reached.add("shared-again-it-is-back");
      if (op.to != ADMIN && op.role) open.add(op.to);
      else if (op.to != ADMIN) open.delete(op.to);
    } else {
      done = open.has(op.who) || (op.t == "copy" && standard);
      if (op.t == "copy" && done && !open.has(op.who)) reached.add("a-standard-template-copied-by-someone-who-may-not-open-it");
      if (!done) reached.add(op.t == "copy" ? "a-copy-refused" : "a-mark-refused");
      else if (op.t == "mark") {
        if (op.on) marked.add(op.who);
        else marked.delete(op.who);
        reached.add(op.on ? "a-mark-lists-it" : "a-mark-off-unlists-it");
      }
    }
    if (READERS.some((who) => open.has(who) && !marked.has(who)) && marked.size) reached.add("anothers-mark-lists-nothing");
    const how = (who: Reader) => (standard ? "standard" : open.has(who) && marked.has(who) ? "own" : null);
    steps.push({ done, listed: Object.fromEntries(READERS.map((who) => [who, how(who)])) as Seen["listed"] });
  }
  return { steps, reached };
}

/** A trace whose step `i` is changed. */
const says = (i: number, change: (seen: Seen) => Seen) => (trace: Observation[]) =>
  trace.map((o) => (o.checkpoint == `step:${i}` ? { ...o, value: change(o.value as Seen) } : o));
const share = (to: Reader | typeof ADMIN, role: typeof Role.Type | null = "viewer") => ({ t: "share", to, role }) as const;
const standard = (by: typeof ADMIN | "ada" | "bob", on = true) => ({ t: "standard", by, on }) as const;
const mark = (who: Reader, on = true) => ({ t: "mark", who, on }) as const;

defineOracle<History, History, Seen[]>({
  id: "api.templates",
  owns: ["server/directory/lists.ts", "server/operations/documents.ts"],
  law: {
    id: LAW,
    statement:
      "A document is among a person's own templates (list_documents with templates) exactly while they made it one and may open it now: a share taken away takes it off their list and a share made again brings it back, another person's mark lists nothing for them, and someone who may not open it marks nothing and copies nothing. A standard template is on everyone's list and everyone copies it, from when an admin who may share the document adds it until an admin or its owner takes it off; nobody else adds or takes off one.",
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
      {
        // Cy may not open it: he copies it only while it is a standard template. Bob, who has it as his own, has it once.
        name: "a-standard-template-is-everyones-until-its-owner-takes-it-off",
        enters: [
          "an-admin-who-may-share-it-adds-it",
          "a-standard-template-copied-by-someone-who-may-not-open-it",
          "its-owner-takes-it-off",
        ],
        history: {
          ops: [
            share("bob"),
            mark("bob"),
            share(ADMIN, "editor"),
            standard(ADMIN),
            { t: "copy", who: "cy" },
            standard("ada", false),
            { t: "copy", who: "cy" },
          ],
        },
      },
      {
        // An admin with no share, or a viewer's, adds nothing; nor does the owner. Bob takes nothing off; the admin
        // does, also when he may no longer open it.
        name: "who-adds-a-standard-template-and-who-takes-it-off",
        enters: ["a-standard-refused", "a-take-off-refused", "an-admin-takes-it-off"],
        history: {
          ops: [
            standard(ADMIN),
            share(ADMIN, "viewer"),
            standard(ADMIN),
            standard("ada"),
            share(ADMIN, "editor"),
            standard(ADMIN),
            share(ADMIN, null),
            standard("bob", false),
            standard(ADMIN, false),
          ],
        },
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
    "an-admin-who-may-share-it-adds-it",
    "a-standard-refused",
    "a-standard-template-copied-by-someone-who-may-not-open-it",
    "its-owner-takes-it-off",
    "an-admin-takes-it-off",
    "a-take-off-refused",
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
          // The admin, with admin power (the dev server's ?user= comes with it for an admin).
          const root = await person(s, ADMIN);
          await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, ADMIN, "admin"));
          const by = { ada, bob: people.bob, [ADMIN]: root };
          for (const [i, op] of plan.ops.entries()) {
            let done: boolean | null = null;
            if (op.t == "share") await ada.share(id, op.to, op.role ?? "none");
            else if (op.t == "standard")
              done = (await by[op.by].tool("template_document", { document: id, standard: op.on })).status == 200;
            else if (op.t == "mark")
              done = (await people[op.who].tool("template_document", { document: id, make_template: op.on })).status == 200;
            else done = (await people[op.who].tool("create_document", { from: id })).status == 200;
            const listed = {} as Seen["listed"];
            for (const who of READERS) {
              const own = await people[who].tool("list_documents", { templates: true });
              const mine = (own.result?.documents ?? []).filter((d: { id: string }) => d.id == id) as { standard?: true }[];
              listed[who] = mine.length == 0 ? null : mine.length > 1 ? ("twice" as never) : mine[0].standard ? "standard" : "own";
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
      corrupt: says(2, (s) => ({ ...s, listed: { ...s.listed, cy: "own" } })),
    },
    {
      // Ada stopped sharing it with Bob, and it is still among his templates.
      name: "catches-a-template-listed-after-its-share-went",
      law: LAW,
      history: "a-share-gone-hides-it-and-made-again-shows-it",
      corrupt: says(2, (s) => ({ ...s, listed: { ...s.listed, bob: "own" } })),
    },
    {
      // Cy, who may not open it, got a copy of it.
      name: "catches-a-copy-for-someone-who-may-not-open-it",
      law: LAW,
      history: "who-may-not-open-it-marks-and-copies-nothing",
      corrupt: says(1, (s) => ({ ...s, done: true })),
    },
    {
      // Its owner took it off the standard templates, and Cy, who may not open it, still got a copy.
      name: "catches-a-copy-of-a-template-taken-off",
      law: LAW,
      history: "a-standard-template-is-everyones-until-its-owner-takes-it-off",
      corrupt: says(6, (s) => ({ ...s, done: true })),
    },
    {
      // An admin who may only view the document made it a standard template.
      name: "catches-a-standard-template-by-an-admin-who-may-not-share-it",
      law: LAW,
      history: "who-adds-a-standard-template-and-who-takes-it-off",
      corrupt: says(2, (s) => ({ ...s, done: true, listed: { bob: "standard", cy: "standard" } })),
    },
    {
      // Bob, no admin and not its owner, took it off the standard templates.
      name: "catches-a-take-off-by-someone-else",
      law: LAW,
      history: "who-adds-a-standard-template-and-who-takes-it-off",
      corrupt: says(7, (s) => ({ ...s, done: true, listed: { bob: null, cy: null } })),
    },
  ],
});
