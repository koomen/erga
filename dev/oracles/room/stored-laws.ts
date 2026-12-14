// Oracle for what a room keeps of what storage has of each text file (document/room/stored.ts). It is the base that a
// file arriving whole merges from: a wrong base puts back text a person took out, or takes out what they typed. A
// room keeps only digests, and the texts of the files the room changed since storage had them (Erga
// Development, 2026-12-14: a second copy of all 21 MB of its text, with its object near its 128 MB), and reads such a
// text off the transaction that changed the file (`textBefore`), with deleted text that an undo history keeps.
// Model: storage's text of each file, as a string, beside the room's.
//
// Survivors: four, each the same as the code. In `edited`: its early returns for a file already kept or already missed
// (`unheard`), and noting a missed one, spare a read of the whole file at each keystroke and change nothing else (a
// read again finds the same); and its check that the text before is storage's asked with the room's flag set (nothing
// is kept, nor missed, when it is storage's). In `base`, the same check with the flag set (the room's text is storage's
// then: nothing is kept, and nothing is missed). A capture dropped (every one, one file's, or the room not calling
// `edited`), a kept text not let go when the room's is storage's again, or a missed file not heard again after it: each
// is caught.

import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { Stored, textBefore } from "../../../document/room/stored.ts";
import { defineOracle, differs, pass, type OracleTarget } from "../index.ts";

const File = Schema.Literals([0, 1]);
const Op = Schema.Union([
  // A client's edit, which reaches the room in one update (`sync`: the client hears the room first).
  Schema.Struct({
    op: Schema.Literal("edit"),
    client: Schema.Literals([0, 1, 2]),
    file: File,
    at: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 40 })),
    del: Schema.Literals([0, 1, 3, 12]),
    ins: Schema.Literals(["", "a", "é—", "word "]),
    sync: Schema.Boolean,
    format: Schema.Boolean,
  }),
  // The room writes a file; `late`: an edit comes while the write is under way, so the room has more than storage.
  Schema.Struct({ op: Schema.Literal("write"), file: File, late: Schema.Boolean }),
  // Another text of the file arrives in storage (a folder on disk, an upload): the room merges it in from the base.
  Schema.Struct({ op: Schema.Literal("arrive"), file: File, text: Schema.Literals(["", "new text", "<p>Hello</p>"]) }),
  // Storage has the file no more.
  Schema.Struct({ op: Schema.Literal("drop"), file: File }),
  // A change of the room's text that the room does not hear (none should: this is the fallback for one that it missed).
  Schema.Struct({ op: Schema.Literal("unseen"), file: File }),
  // The room's text goes back to storage's (edits that take themselves back), and the room asks whether it is the same.
  Schema.Struct({ op: Schema.Literal("back"), file: File }),
]);
type Op = typeof Op.Type;
const PlanSchema = Schema.Struct({ ops: Schema.Array(Op).check(Schema.isMinLength(1), Schema.isMaxLength(24)) });
type Plan = typeof PlanSchema.Type;
/**
 * After each op: the room's texts, and for each file the base, whether storage has the room's text, whether its text
 * is kept, and whether the base fell back to the room's text (a change missed).
 */
type Out = { room: string[]; files: { base: string; same: boolean; kept: boolean; fell: boolean }[] }[];

const FILES = ["index.html", "notes.md"];
const START = ["<p>Hello there</p>", "one two three"];
/** A doc with a fixed client id: two inserts at one place go in the order of their clients' ids, the same in the model. */
const doc = (id: number) => Object.assign(new Y.Doc(), { clientID: id });
const fnv = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return `${s.length}:${h >>> 0}`;
};

/** The room and its clients, and the ops that both sides play the same way. */
function world() {
  const room = doc(9);
  room.transact(() => START.forEach((s, i) => room.getText(FILES[i]).insert(0, s)));
  const clients = [0, 1, 2].map((i) => {
    const c = doc(i + 1);
    Y.applyUpdate(c, Y.encodeStateAsUpdate(room));
    return c;
  });
  const text = (file: number) => room.getText(FILES[file]).toString();
  const edit = (op: Extract<Op, { op: "edit" }>) => {
    const c = clients[op.client];
    if (op.sync) Y.applyUpdate(c, Y.encodeStateAsUpdate(room, Y.encodeStateVector(c)));
    const before = Y.encodeStateVector(c);
    const t = c.getText(FILES[op.file]);
    c.transact(() => {
      const at = Math.min(op.at, t.length);
      t.delete(at, Math.min(op.del, t.length - at));
      t.insert(at, op.ins);
      if (op.format && t.length > at) t.format(at, Math.min(4, t.length - at), { b: true });
    });
    Y.applyUpdate(room, Y.encodeStateAsUpdate(c, before));
  };
  /** The room's own change of a file: `text` in place of its own if it had none since `base`, else after it. */
  const merge = (file: number, base: string, text: string) => {
    const t = room.getText(FILES[file]);
    const now = t.toString();
    room.transact(() => {
      if (now == base) t.delete(0, t.length);
      t.insert(t.length, text);
    });
  };
  const late = (file: number) => room.transact(() => room.getText(FILES[file]).insert(0, "~"));
  const unseen = (file: number) => room.transact(() => room.getText(FILES[file]).insert(0, "?"));
  const back = (file: number, text: string) =>
    room.transact(() => {
      const t = room.getText(FILES[file]);
      t.delete(0, t.length);
      t.insert(0, text);
    });
  return { room, text, edit, merge, late, unseen, back };
}

const realTarget: OracleTarget<Plan> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const w = world();
    // The room's participants keep an undo history, which keeps deleted text in the doc (participants.ts).
    new Y.UndoManager(FILES.map((f) => w.room.getText(f)));
    const missed: string[] = [];
    const stored = new Stored(fnv, (path) => missed.push(path));
    let hearing = true;
    // What the harness gave storage (only for `back`: the room's bookkeeping is Stored's).
    const had: (string | null)[] = [...START];
    FILES.forEach((f, i) => stored.set(f, w.text(i), null));
    // The room's afterTransaction (room.ts, noteDirty): each text the transaction changed.
    let befores: string[] | null = null;
    w.room.on("afterTransaction", (tr: Y.Transaction) => {
      if (!hearing) return;
      for (const f of FILES) if (tr.changed.has(w.room.getText(f) as Y.AbstractType<any>)) stored.edited(f, w.room.getText(f), tr);
      // (The first: Yjs tidies formatting in a transaction of its own after it.)
      befores ??= FILES.map((f) => textBefore(w.room.getText(f), tr));
    });
    const out: Out = [];
    for (const op of plan.ops) {
      if (op.op == "edit") {
        const texts = FILES.map((_, i) => w.text(i));
        befores = null;
        w.edit(op);
        // textBefore gives each text as it was before the transaction.
        if (befores && (befores as string[]).some((b, i) => b != texts[i])) throw new Error(`textBefore: ${befores} != ${texts}`);
      } else if (op.op == "write") {
        const text = w.text(op.file);
        if (op.late) w.late(op.file);
        stored.set(FILES[op.file], text, w.text(op.file));
        had[op.file] = text;
      } else if (op.op == "arrive") {
        w.merge(op.file, stored.base(FILES[op.file], w.text(op.file)), op.text);
        stored.set(FILES[op.file], op.text, w.text(op.file));
        had[op.file] = op.text;
      } else if (op.op == "unseen") {
        hearing = false;
        w.unseen(op.file);
        hearing = true;
      } else if (op.op == "back") {
        const text = had[op.file];
        if (text != null) w.back(op.file, text);
        // The room's next write asks, and finds the file the same.
        stored.same(FILES[op.file], w.text(op.file), true);
      } else {
        stored.delete(FILES[op.file]);
        had[op.file] = null;
      }
      const room = FILES.map((_, i) => w.text(i));
      missed.length = 0;
      const files = FILES.map((f, i) => ({
        base: stored.base(f, room[i]),
        fell: missed.includes(f),
        same: stored.same(f, room[i], false),
        kept: (stored as unknown as { texts: Map<string, string> }).texts.has(f),
      }));
      out.push({ room, files });
    }
    observe("out", out);
  },
};

function model(plan: Plan): Out {
  const w = world();
  const storage: (string | null)[] = [...START];
  // Whether the room changed the file since storage had its text (formatting too: Yjs says the text changed).
  const changed = FILES.map(() => false);
  // Whether a change went unheard before any was heard: the room's own text is the base then.
  const missed = FILES.map(() => false);
  let hearing = true;
  w.room.on("afterTransaction", (tr: Y.Transaction) => {
    if (hearing)
      FILES.forEach((f, i) => {
        if (tr.changed.has(w.room.getText(f) as Y.AbstractType<any>)) changed[i] = true;
      });
  });
  const out: Out = [];
  for (const op of plan.ops) {
    const base = (i: number) => (missed[i] ? w.text(i) : (storage[i] ?? ""));
    if (op.op == "edit") w.edit(op);
    else if (op.op == "write") {
      storage[op.file] = w.text(op.file);
      if (op.late) w.late(op.file);
      changed[op.file] = w.text(op.file) != storage[op.file];
      missed[op.file] = false;
    } else if (op.op == "arrive") {
      w.merge(op.file, base(op.file), op.text);
      storage[op.file] = op.text;
      changed[op.file] = w.text(op.file) != op.text;
      missed[op.file] = false;
    } else if (op.op == "unseen") {
      if (storage[op.file] != null && !changed[op.file]) missed[op.file] = true;
      hearing = false;
      w.unseen(op.file);
      hearing = true;
    } else if (op.op == "back") {
      const text = storage[op.file];
      if (text != null) {
        w.back(op.file, text);
        changed[op.file] = missed[op.file] = false;
      }
    } else {
      storage[op.file] = null;
      missed[op.file] = false;
    }
    const room = FILES.map((_, i) => w.text(i));
    const files = FILES.map((_, i) => ({
      base: base(i),
      same: room[i] == storage[i],
      kept: storage[i] != null && changed[i] && !missed[i],
      fell: missed[i] && room[i] != storage[i],
    }));
    out.push({ room, files });
  }
  return out;
}

defineOracle<Plan, Plan, Out>({
  id: "room.stored-base",
  owns: ["document/room/stored.ts"],
  law: {
    id: "room.stored-base",
    statement:
      "The base a room merges a file arriving whole from is the text storage has of it (none once storage has none; the room's own text, said so, if a change of it went unheard), and a write is the same exactly when storage has the room's text; the room keeps a file's text only from its first change after storage had it, until storage has the room's text again.",
    authority: "document/room/stored.ts",
  },
  arbitrary: Arbitrary.schema(PlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 80,
    fixed: [
      {
        name: "edited-written-late-arrived-dropped",
        history: {
          ops: [
            { op: "edit", client: 0, file: 0, at: 3, del: 3, ins: "é—", sync: false, format: false },
            { op: "edit", client: 1, file: 0, at: 5, del: 12, ins: "word ", sync: false, format: true },
            { op: "write", file: 0, late: true },
            { op: "arrive", file: 0, text: "new text" },
            { op: "arrive", file: 0, text: "<p>Hello</p>" },
            { op: "edit", client: 2, file: 1, at: 4, del: 3, ins: "a", sync: true, format: false },
            { op: "arrive", file: 1, text: "" },
            { op: "unseen", file: 0 },
            { op: "edit", client: 1, file: 0, at: 2, del: 1, ins: "a", sync: true, format: false },
            { op: "arrive", file: 0, text: "new text" },
            { op: "back", file: 0 },
            { op: "edit", client: 0, file: 0, at: 1, del: 0, ins: "a", sync: true, format: false },
            { op: "back", file: 0 },
            // A change missed, a change heard after it (nothing kept), then back to storage's text: the next is kept.
            { op: "write", file: 1, late: false },
            { op: "unseen", file: 1 },
            { op: "edit", client: 1, file: 1, at: 1, del: 0, ins: "é—", sync: true, format: false },
            { op: "back", file: 1 },
            { op: "edit", client: 1, file: 1, at: 2, del: 0, ins: "a", sync: true, format: false },
            // The same, with a write in place of the way back.
            { op: "write", file: 1, late: false },
            { op: "unseen", file: 1 },
            { op: "edit", client: 1, file: 1, at: 1, del: 0, ins: "word ", sync: true, format: false },
            { op: "write", file: 1, late: false },
            { op: "edit", client: 1, file: 1, at: 2, del: 1, ins: "", sync: true, format: false },
            { op: "drop", file: 1 },
            { op: "edit", client: 2, file: 1, at: 0, del: 1, ins: "", sync: true, format: false },
          ],
        },
      },
    ],
  },
  targets: [realTarget],
  model,
  check: (_p, trace, expected) => differs("room.stored-base", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
});
