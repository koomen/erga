// Oracle for a tab's start in answers and parts (contracts/room/socket.ts: nextStart, startParts, decodeStart, wholeStart,
// applyStart): a large document's start must hold no answer larger than an agent's view takes, nor its whole state in
// one buffer (Erga Development, 2026-12-13: a 22 MB start in one answer; a render takes 8 MiB, worker/render.ts, so no
// agent's view of its editor started), and must give the reader every character.
// Model: Yjs's own whole state (Y.encodeStateAsUpdate), applied to a new doc.
//
// Survivors: three, of no harm. Going on to the next client while one's structs are not all out (`k++` at each turn) only
// makes an answer smaller; the next answer, reckoned from the reader's state vector, sends the rest. A text reckoned
// shorter before it is written (`bytesOf`) lets one more struct in, which the law allows. `continue` for `break` after a
// part with no struct: there is one only when the answer is full, and both end it.

import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { applyStart, decodeStart, encodeStart, nextStart, startParts, wholeStart, type StartPart } from "../../../contracts/room/socket.ts";
import { DocSet, putText } from "../../../document/model/content.ts";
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
  answer: Schema.Literals([1, 40, 1_000_000]),
  undo: Schema.Boolean,
});
type Plan = typeof PlanSchema.Type;

const FILES = ["index.html", "a.css", "notes/b.md", "c.js"];

/**
 * Plays the ops: each on its client's doc, sent to the server at once; a client hears the server first when `sync`.
 * An update with `hold` stays away (the updates after it that need it wait in the server's doc: pending): it is given
 * back, for the reader to have it later.
 */
function play(server: Y.Doc, clients: DocSet[], ops: readonly Op[], held: Uint8Array[] = []): Uint8Array[] {
  for (const op of ops) {
    const set = clients[op.client];
    const c = set.tree;
    if (op.sync) Y.applyUpdate(c, Y.encodeStateAsUpdate(server, Y.encodeStateVector(c)));
    const before = Y.encodeStateVector(c);
    c.transact(() => {
      const path = FILES[op.file];
      const files = c.getMap<Y.Text>("files");
      let id = [...c.getMap<string>("paths")].find(([, p]) => p == path)?.[0];
      if (op.drop && id != null) {
        files.delete(id);
        c.getMap<string>("paths").delete(id);
        return;
      }
      if (id == null) id = putText(set, path, new Y.Text(), `${op.file}@${c.clientID}`);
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
  if (undo) new Y.UndoManager([doc.getMap("files"), doc.getMap("paths")], { captureTimeout: 0 });
  return doc;
};

const newClients = () => [1, 2, 3].map((n) => new DocSet({ clientID: n * 1000 + 7 }));

/** Each file by its id (two clients may make a file at one path): its path and its text. */
const textsOf = (doc: Y.Doc) =>
  Object.fromEntries(
    [...doc.getMap<string>("paths")]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([id, p]) => [id, `${p}: ${doc.getMap<Y.Text>("files").get(id)?.toString() ?? null}`])
  );

/** A new doc from a state, and then the updates that were held. */
const freshFrom = (state: readonly StartPart[], held: readonly Uint8Array[]) => {
  const d = new Y.Doc();
  // (One doc: every part is the tree's.)
  applyStart({ transact: (f, origin) => d.transact(f, origin), apply: (_, u, origin) => Y.applyUpdate(d, u, origin) }, state);
  for (const u of held) Y.applyUpdate(d, u);
  return d;
};

type Out = {
  texts: Record<string, string>;
  sameHistory: boolean;
  caughtUp: boolean;
  converged: Record<string, string>;
  convergedHistory: boolean;
  answersBounded: boolean;
  refusesBadEnds: boolean;
};

/** An answer of the room's, as the host gives it (document/api/http.ts): what a reader holding `have` lacks. */
const answerOf = (doc: Y.Doc, have: Uint8Array, plan: Plan) => {
  const { parts, next } = nextStart(doc, have, plan.answer, plan.budget);
  const tree = (function* () {
    for (const p of parts) yield ["", p] as StartPart;
  })();
  return [...startParts(have.length ? { epoch: "e1" } : { type: "hello", epoch: "e1" }, tree, next)];
};
const joined = (parts: readonly Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]));

/** The reader's whole start from `doc`, with `between` (an op each) played on it after each answer but the last. */
const startFrom = async (doc: Y.Doc, plan: Plan, between: () => void) => {
  let bounded = true,
    asked = 0;
  const ask = (have: Uint8Array) => {
    if (++asked > 1000) throw new Error("a start that never ends");
    // (The doc's largest struct as of this answer: the edits between may add one.)
    let largest = 0;
    for (const structs of doc.store.clients.values()) for (const s of structs) largest = Math.max(largest, s.length);
    const bound = 3 * (plan.budget + largest) + 64;
    const parts = answerOf(doc, have, plan);
    const last = decodeStart(joined(parts)).next == null;
    // An answer with more after it: parts of about a page, about `answer` in all. The last is what is left, whole.
    if (!last)
      bounded &&=
        parts.slice(1, -1).every((p) => p.length <= bound) &&
        parts.slice(1, -1).reduce((n, p) => n + p.length, 0) <= Math.max(plan.answer, 3 * largest + 8) + 64 * (parts.length - 2);
    return joined(parts);
  };
  const first = ask(new Uint8Array());
  const got = await wholeStart<{ type: string; epoch?: string }>(first, async (next) => (between(), ask(next)));
  return { got, bounded };
};

const realTarget: OracleTarget<Plan> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    // Still: the answers, read with nothing between, are the whole state.
    const server = roomDoc(plan.undo);
    const held = play(server, newClients(), plan.ops);
    const still = await startFrom(server, plan, () => {});
    const answer = joined(answerOf(server, new Uint8Array(), plan));
    const throws = (bytes: Uint8Array) => {
      try {
        decodeStart(bytes);
        return false;
      } catch {
        return true;
      }
    };
    // An answer of another history after the first (the room started a new epoch between the two) is refused.
    const otherHistory = encodeStart({ epoch: "e2" }, ["", Y.encodeStateAsUpdate(server)]);
    const firstOfMore = joined([...startParts({ type: "hello", epoch: "e1" }, [], () => Y.encodeStateVector(new Y.Doc()))]);
    const refusesOtherHistory = await wholeStart(firstOfMore, async () => otherHistory).then(
      () => false,
      () => true
    );
    const refusesBadEnds = throws(answer.subarray(0, -1)) && throws(Uint8Array.from([...answer, 0])) && refusesOtherHistory;
    const reader = freshFrom(still.got.parts, []);
    const sameHistory = Y.equalSnapshots(Y.snapshot(reader), Y.snapshot(server)) && still.got.hello.type == "hello";
    for (const u of held) Y.applyUpdate(reader, u);
    // Moving: edits land between the answers; the reader holds the room as of the last answer.
    const moving = roomDoc(plan.undo);
    const movers = newClients();
    const heldMoving = play(moving, movers, plan.ops);
    let i = 0;
    const went = await startFrom(moving, plan, () => {
      if (i < plan.between.length) play(moving, movers, [plan.between[i++]], heldMoving);
    });
    const late = freshFrom(went.got.parts, []);
    const caughtUp = Y.equalSnapshots(Y.snapshot(late), Y.snapshot(moving));
    // The rest, after it, as the reader's sync step 1 brings it.
    play(moving, movers, plan.between.slice(i), heldMoving);
    for (const u of heldMoving) Y.applyUpdate(late, u);
    Y.applyUpdate(late, Y.encodeStateAsUpdate(moving, Y.encodeStateVector(late)));
    const whole = freshFrom([["", Y.encodeStateAsUpdate(moving)]], heldMoving);
    const convergedHistory = Y.equalSnapshots(Y.snapshot(late), Y.snapshot(whole));
    observe("out", {
      texts: textsOf(reader),
      sameHistory,
      caughtUp,
      converged: textsOf(late),
      convergedHistory,
      answersBounded: still.bounded && went.bounded,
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
      "A start in answers gives the reader the room's whole state (every file's text, the same history and deletions, what waits pending); each answer but the last holds parts of at most about a page plus one struct, and at most its budget in all (or one struct); a cut or overlong answer, or a later one of another history, is refused; with edits between the answers, the reader holds the room as of the last answer, and one sync step after it, its text and history.",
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
          answer: 40,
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
          answer: 1,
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
          answer: 1,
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
      texts: textsOf(freshFrom([["", Y.encodeStateAsUpdate(server)]], held)),
      sameHistory: true,
      caughtUp: true,
      converged: textsOf(freshFrom([["", Y.encodeStateAsUpdate(moving)]], heldMoving)),
      convergedHistory: true,
      answersBounded: true,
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
