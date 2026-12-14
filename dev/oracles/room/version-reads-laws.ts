// Oracle for what a version reads of the open room (document/room/open.ts: forVersion): a text that has not changed
// since the last version goes into the next as its hash there, with no bytes made (Erga Development, 2026-12-14: each
// cut encoded all 21 MB of its text again, and its object, near its 128 MB, ran out of memory). A hash that is not the
// text's own would put another text in a person's version, so: every file a version reads is its text as it is then.
// Model: each file's text, and whether a stored version holds it unchanged since.
//
// Survivors: none known.

import { Arbitrary, Schema } from "effect";
import * as Effect from "effect/Effect";
import { movePath, textAt } from "../../../document/model/content.ts";
import type { DocumentDeps, DocumentInfo } from "../../../document/life/document.ts";
import { openRoom } from "../../../document/room/open.ts";
import { Participants } from "../../../document/room/participants.ts";
import { sha256Hex } from "../../../shared/bytes.ts";
import { MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { defineOracle, differs, pass, type OracleTarget } from "../index.ts";

const FILES = ["index.html", "a.css", "notes/b.md"];
const Op = Schema.Union([
  Schema.Struct({ op: Schema.Literal("edit"), file: Schema.Literals([0, 1, 2]), ins: Schema.Literals(["a", "é—", ""]) }),
  Schema.Struct({ op: Schema.Literal("move"), file: Schema.Literals([0, 1, 2]) }),
  // A cut reads the files; an edit may come while it is stored (`during`); a cut that fails stores nothing.
  Schema.Struct({ op: Schema.Literal("cut"), ok: Schema.Boolean, during: Schema.Literals([-1, 0, 1, 2]) }),
]);
const PlanSchema = Schema.Struct({ ops: Schema.Array(Op).check(Schema.isMinLength(1), Schema.isMaxLength(16)) });
type Plan = typeof PlanSchema.Type;
/** Each cut's read: each file's path, whether it came as its hash, and whether that is its text as it is then. */
type Out = [string, "hash" | "bytes", boolean][][];

const pathOf = (file: number, moved: boolean) => (moved ? `moved/${FILES[file]}` : FILES[file]);

const realTarget: OracleTarget<Plan> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const storage = new MemoryStorage();
    for (const [i, f] of FILES.entries()) await storage.put(`files/${f}`, new TextEncoder().encode(`file ${i}`));
    const participants = new Participants({ all: () => [], tabOf: () => null, keep: () => {} }, {
      isOpen: () => true,
      reopen: () => Effect.succeed(true),
      activity: () => {},
      viewed: () => Effect.succeed(null),
      greet: () => {},
      avatarOf: () => undefined,
      hello: async () => ({}),
      joined: () => {},
      left: () => {},
      cutVersion: async () => null,
      setTitle: async () => true,
    } as never);
    const info: DocumentInfo = { id: "doc1", owner: "ada", index: "index.html", created: 1000 };
    const deps = { storage, timing: { idleMs: 100, maxMs: 500, writeDelay: 0, fileDelay: 0 }, log: () => {} } as unknown as DocumentDeps;
    const opened = await openRoom({ deps, info, participants, touch: async () => {}, edited: () => {} });
    const doc = opened.room.doc;
    const moved = FILES.map(() => false);
    const edit = (file: number, ins: string) => {
      const t = textAt(doc, pathOf(file, moved[file]))!;
      doc.transact(() => t.insert(t.length, ins));
    };
    const out: Out = [];
    try {
      for (const op of plan.ops) {
        if (op.op == "edit") edit(op.file, op.ins);
        else if (op.op == "move") {
          doc.transact(() => movePath(doc, pathOf(op.file, moved[op.file]), pathOf(op.file, !moved[op.file])));
          moved[op.file] = !moved[op.file];
        } else {
          const read = await opened.forVersion();
          const seen: Out[number] = [];
          const manifest: Record<string, string> = {};
          for (const [path, data] of [...read.files].sort(([a], [b]) => a.localeCompare(b))) {
            const now = await sha256Hex(new TextEncoder().encode(opened.room.text(path) ?? ""));
            const hash = data instanceof Uint8Array ? await sha256Hex(data) : data.hash;
            manifest[path] = hash;
            seen.push([path, data instanceof Uint8Array ? "bytes" : "hash", hash == now]);
          }
          out.push(seen);
          if (op.during >= 0) edit(op.during, "!");
          if (op.ok) read.stored(manifest);
        }
      }
    } finally {
      await opened.close();
    }
    observe("out", out);
  },
};

function model(plan: Plan): Out {
  const moved = FILES.map(() => false);
  const versioned = FILES.map(() => false);
  const out: Out = [];
  for (const op of plan.ops) {
    // An edit that inserts nothing changes nothing.
    if (op.op == "edit") versioned[op.file] &&= op.ins == "";
    else if (op.op == "move") moved[op.file] = !moved[op.file];
    else {
      out.push(
        FILES.map((_, i) => [pathOf(i, moved[i]), versioned[i] ? "hash" : "bytes", true] as Out[number][number]).sort(([a], [b]) =>
          a.localeCompare(b)
        )
      );
      if (op.ok) for (const i of FILES.keys()) versioned[i] = true;
      if (op.during >= 0) versioned[op.during] = false;
    }
  }
  return out;
}

defineOracle<Plan, Plan, Out>({
  id: "room.version-reads",
  owns: ["document/room/open.ts"],
  law: {
    id: "room.version-reads",
    statement:
      "Every file a version reads of the open room is its text as it is then; a text that no edit changed since a stored version's read (a move is no change) comes as its hash, and one changed since, or read only by a cut that failed, as its bytes.",
    authority: "document/room/open.ts",
  },
  arbitrary: Arbitrary.schema(PlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "edit-during-a-cut-a-failed-cut-and-a-move",
        history: {
          ops: [
            { op: "cut", ok: true, during: 1 },
            { op: "cut", ok: false, during: -1 },
            { op: "move", file: 0 },
            { op: "cut", ok: true, during: -1 },
            { op: "edit", file: 2, ins: "é—" },
            { op: "cut", ok: true, during: -1 },
            { op: "cut", ok: true, during: -1 },
          ],
        },
      },
    ],
  },
  targets: [realTarget],
  model,
  check: (_p, trace, expected) => differs("room.version-reads", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
});
