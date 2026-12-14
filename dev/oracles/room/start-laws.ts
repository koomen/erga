// Oracle for a tab's start in parts (contracts/room/socket.ts: statePages, startParts, decodeStart, applyStart): a large document's
// start must never hold its whole state in one buffer (Erga Development, 2026-12-13: a 22 MB state, built in one
// buffer, put its document's object over 128 MB and no editor started), and must give the reader every character.
// Model: Yjs's own whole state (Y.encodeStateAsUpdate), applied to a new doc.
//
// Survivors: none.

import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { applyStart, decodeStart, startParts, statePages } from "../../../contracts/room/socket.ts";
import { pathsById, putText, textsById } from "../../../document/model/content.ts";
import { defineOracle, differs, pass, type OracleTarget } from "../index.ts";

const Op = Schema.Struct({
  client: Schema.Literals([0, 1, 2]),
  file: Schema.Literals([0, 1, 2, 3]),
  at: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  del: Schema.Literals([0, 0, 1, 3, 40]),
  ins: Schema.Literals(["", "a", "hello ", "é—あ😀", "x".repeat(70)]),
  drop: Schema.Boolean,
  sync: Schema.Boolean,
  hold: Schema.Boolean,
});
type Op = typeof Op.Type;
const PlanSchema = Schema.Struct({
  ops: Schema.Array(Op).check(Schema.isMinLength(1), Schema.isMaxLength(24)),
  between: Schema.Array(Op).check(Schema.isMaxLength(6)),
  budget: Schema.Literals([1, 16, 64, 1_000_000]),
  undo: Schema.Boolean,
});
type Plan = typeof PlanSchema.Type;

const FILES = ["index.html", "a.css", "notes/b.md", "c.js"];

/**
 * Plays the ops: each on its client's doc, sent to the server at once; a client hears the server first when `sync`.
 * An update with `hold` stays away (the updates after it that need it wait in the server's doc: pending): it is given
 * back, for the reader to have it later.
 */
function play(server: Y.Doc, clients: Y.Doc[], ops: readonly Op[], held: Uint8Array[] = []): Uint8Array[] {
  for (const op of ops) {
    const c = clients[op.client];
    if (op.sync) Y.applyUpdate(c, Y.encodeStateAsUpdate(server, Y.encodeStateVector(c)));
    const before = Y.encodeStateVector(c);
    c.transact(() => {
      const path = FILES[op.file];
      const files = textsById(c);
      let id = [...c.getMap<string>("paths")].find(([, p]) => p == path)?.[0];
      if (op.drop && id != null) {
        files.delete(id);
        c.getMap<string>("paths").delete(id);
        return;
      }
      if (id == null) id = putText(c, path, new Y.Text(), `${op.file}@${c.clientID}`);
      const t = files.get(id)!;
      const at = Math.floor((t.length * op.at) / 100);
      t.delete(at, Math.min(op.del, t.length - at));
      t.insert(at, op.ins);
    });
    const update = Y.encodeStateAsUpdate(c, before);
    if (op.hold) held.push(update);
    else Y.applyUpdate(server, update);
  }
  return held;
}

/**
 * The room's doc, with `undo` as in the room: an undo history over the files keeps what it deletes (participants.ts,
 * history): a kept item keeps its text and is no GC, and only the delete set says it was deleted. With none, a dropped
 * file's structs become GC, and merge.
 */
const roomDoc = (undo: boolean) => {
  const doc = new Y.Doc();
  if (undo) new Y.UndoManager([textsById(doc), pathsById(doc)], { captureTimeout: 0 });
  return doc;
};

const newClients = () => [1, 2, 3].map((n) => Object.assign(new Y.Doc(), { clientID: n * 1000 + 7 }));

/** Each file by its id (two clients may make a file at one path): its path and its text. */
const textsOf = (doc: Y.Doc) =>
  Object.fromEntries(
    [...doc.getMap<string>("paths")]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([id, p]) => [id, `${p}: ${textsById(doc).get(id)?.toString() ?? null}`])
  );

/** A new doc from a state, and then the updates that were held. */
const freshFrom = (state: readonly Uint8Array[], held: readonly Uint8Array[]) => {
  const d = new Y.Doc();
  applyStart(d, state);
  for (const u of held) Y.applyUpdate(d, u);
  return d;
};

type Out = {
  texts: Record<string, string>;
  sameHistory: boolean;
  converged: Record<string, string>;
  convergedHistory: boolean;
  partsBounded: boolean;
  refusesBadEnds: boolean;
};

const realTarget: OracleTarget<Plan> = {
  name: "real",
  kind: "real",
  drive(plan, observe) {
    // Still: the parts, read with nothing between, are the whole state.
    const server = roomDoc(plan.undo);
    const held = play(server, newClients(), plan.ops);
    let largest = 0;
    for (const structs of server.store.clients.values()) for (const s of structs) largest = Math.max(largest, s.length);
    const parts = [...startParts({ type: "hello" }, statePages(server, plan.budget))];
    const bound = 3 * (plan.budget + largest) + 64;
    // The delete set and what waits pending go whole, as Yjs holds them (ranges, and a live room's few edits): the
    // pages of structs before them are bounded.
    const partsBounded = parts.slice(1, -2).every((p) => p.length <= bound);
    const answer = Uint8Array.from(parts.flatMap((p) => [...p]));
    const still = decodeStart<{ type: string }>(answer);
    const throws = (bytes: Uint8Array) => {
      try {
        decodeStart(bytes);
        return false;
      } catch {
        return true;
      }
    };
    const refusesBadEnds = throws(answer.subarray(0, -1)) && throws(Uint8Array.from([...answer, 0]));
    const reader = freshFrom(still.parts, []);
    const sameHistory = Y.equalSnapshots(Y.snapshot(reader), Y.snapshot(server)) && still.hello.type == "hello";
    for (const u of held) Y.applyUpdate(reader, u);
    // Moving: edits land between the parts; the reader's sync step 1 brings what the parts missed.
    const moving = roomDoc(plan.undo);
    const movers = newClients();
    const heldMoving = play(moving, movers, plan.ops);
    const got: Uint8Array[] = [];
    let i = 0;
    for (const p of startParts({ type: "hello" }, statePages(moving, plan.budget))) {
      got.push(p);
      if (i < plan.between.length) play(moving, movers, [plan.between[i++]], heldMoving);
    }
    play(moving, movers, plan.between.slice(i), heldMoving);
    const late = freshFrom(decodeStart(Uint8Array.from(got.flatMap((p) => [...p]))).parts, heldMoving);
    Y.applyUpdate(late, Y.encodeStateAsUpdate(moving, Y.encodeStateVector(late)));
    const whole = freshFrom([Y.encodeStateAsUpdate(moving)], heldMoving);
    const convergedHistory = Y.equalSnapshots(Y.snapshot(late), Y.snapshot(whole));
    observe("out", {
      texts: textsOf(reader),
      sameHistory,
      converged: textsOf(late),
      convergedHistory,
      partsBounded,
      refusesBadEnds,
    } satisfies Out);
  },
};

defineOracle<Plan, Plan, Out>({
  id: "room.start-parts",
  owns: ["contracts/room/socket.ts"],
  law: {
    id: "room.start-parts",
    statement:
      "A start in parts gives the reader the room's whole state (every file's text, the same history and deletions, what waits pending), each part of its structs at most about its budget plus one struct, and a cut or overlong answer is refused; with edits between the parts, one sync step after it the reader holds the room's text and history.",
    authority: "contracts/room/socket.ts",
  },
  arbitrary: Arbitrary.schema(PlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 60,
    fixed: [
      {
        name: "one-struct-a-page-with-deletes-and-a-dropped-file",
        history: {
          ops: [
            { client: 0, file: 0, at: 0, del: 0, ins: "hello ", drop: false, sync: false, hold: false },
            { client: 1, file: 0, at: 50, del: 0, ins: "é—あ😀", drop: false, sync: true, hold: false },
            { client: 2, file: 1, at: 0, del: 0, ins: "x".repeat(70), drop: false, sync: false, hold: false },
            { client: 0, file: 0, at: 20, del: 3, ins: "a", drop: false, sync: true, hold: false },
            { client: 2, file: 1, at: 0, del: 0, ins: "", drop: true, sync: true, hold: false },
            { client: 1, file: 2, at: 0, del: 0, ins: "hello ", drop: false, sync: false, hold: false },
          ],
          between: [{ client: 1, file: 0, at: 30, del: 40, ins: "a", drop: false, sync: true, hold: false }],
          budget: 1,
          undo: true,
        },
      },
      {
        name: "an-update-held-back-leaves-the-server-pending",
        history: {
          ops: [
            { client: 0, file: 0, at: 0, del: 0, ins: "hello ", drop: false, sync: false, hold: false },
            { client: 0, file: 0, at: 100, del: 0, ins: "a", drop: false, sync: false, hold: true },
            { client: 0, file: 0, at: 100, del: 0, ins: "é—あ😀", drop: false, sync: false, hold: false },
            { client: 0, file: 0, at: 0, del: 3, ins: "", drop: false, sync: false, hold: false },
          ],
          between: [],
          budget: 16,
          undo: true,
        },
      },
      {
        // One struct a page; the edits between are none until the page of "hello " (after the hello and the file's two
        // entries) went: then the file is dropped, its structs become one GC struct, and the next page starts inside it.
        name: "a-struct-merged-across-a-page-boundary",
        history: {
          ops: [
            { client: 0, file: 0, at: 0, del: 0, ins: "hello ", drop: false, sync: false, hold: false },
            { client: 0, file: 0, at: 0, del: 0, ins: "a", drop: false, sync: false, hold: false },
            { client: 0, file: 0, at: 0, del: 0, ins: "é—あ😀", drop: false, sync: false, hold: false },
          ],
          between: [
            { client: 1, file: 0, at: 0, del: 0, ins: "", drop: false, sync: true, hold: false },
            { client: 1, file: 0, at: 0, del: 0, ins: "", drop: false, sync: true, hold: false },
            { client: 1, file: 0, at: 0, del: 0, ins: "", drop: false, sync: true, hold: false },
            { client: 1, file: 0, at: 0, del: 0, ins: "", drop: true, sync: true, hold: false },
          ],
          budget: 1,
          undo: false,
        },
      },
    ],
  },
  targets: [realTarget],
  model: (plan) => {
    const server = roomDoc(plan.undo);
    const held = play(server, newClients(), plan.ops);
    const moving = roomDoc(plan.undo);
    const movers = newClients();
    const heldMoving = play(moving, movers, [...plan.ops, ...plan.between]);
    return {
      texts: textsOf(freshFrom([Y.encodeStateAsUpdate(server)], held)),
      sameHistory: true,
      converged: textsOf(freshFrom([Y.encodeStateAsUpdate(moving)], heldMoving)),
      convergedHistory: true,
      partsBounded: true,
      refusesBadEnds: true,
    };
  },
  check: (_p, trace, expected) => differs("room.start-parts", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-a-lost-file",
      law: "room.start-parts",
      history: "one-struct-a-page-with-deletes-and-a-dropped-file",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "out" ? { ...o, value: { ...(o.value as Out), texts: {} } } : o)),
    },
  ],
  determinism: true,
});
