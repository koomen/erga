// Oracles for Room core and write scheduler (`document/room/{room,writes}.ts`).
// Owned modules: document/room/{room,writes}.ts.

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { Encoder, MSG_AWARENESS, MSG_QUERY_AWARENESS, roomMessage } from "../../../contracts/room/yjs.ts";
import { DocSet, roomInfo, putText, textAt } from "../../../document/model/content.ts";
import { Room, digest, type Participant } from "../../../document/room/room.ts";
import { isAwareness, presenceAs } from "../../../document/room/messages.ts";
import { NOTHING, nextWrites, retryIn, type Commit, type Look, type Writes } from "../../../document/room/writes.ts";
import { FileStore, StateStore, StoreError, fileStoreOf, stateStoreOf } from "../../../document/store/storage.ts";
import type { Author } from "../../../shared/author.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { defineOracle, differs, pass, violation, type Observation, type OracleTarget } from "../index.ts";
import "./room-loose.ts";
import { PUSH_CASES, PUSH_CASE_NAMES, drivePush, type PushCase } from "./push-shared.ts";
import { checkLazyWriteTiming, runRoomCoreBoundaryChecks } from "./room-core-checks.ts";
import { RoomHistorySchema, realRoomTarget, toyRoomTarget, type RoomHistory } from "./room-driver.ts";
import { toyNextWrites, toyRetryIn } from "./toy.ts";

const runSyncModel = <H>(target: OracleTarget<H>, plan: H): Observation[] => {
  const trace: Observation[] = [];
  target.drive(plan, (checkpoint, value) => {
    if (checkpoint !== "reach") trace.push({ checkpoint, value });
  });
  return trace;
};
const publicTrace = (trace: readonly Observation[]) => trace.filter((o) => o.checkpoint !== "reach");

// ============================================================================
// 1. Room session, Yjs sync, attribution, live revocation, epoch & move(p,p)
// ============================================================================

defineOracle<RoomHistory, RoomHistory, Observation[]>({
  id: "room.session-sync-attribution",
  owns: ["document/room/room.ts"],
  law: {
    id: "room.session-sync-attribution",
    statement:
      "Room enforces epoch admission & immutability, live canEdit revocation, read-only drop, authentic author tags, awareness attribution & slot protection, server door refusal, conditional push, move(p,p) preservation, and convergence on flush.",
    authority: "document/room/room.ts",
  },
  arbitrary: Arbitrary.schema(RoomHistorySchema),
  states: [
    "epoch-rejected",
    "live-revoked",
    "epoch-protected",
    "readonly-dropped",
    "author-restored",
    "awareness-authenticated",
    "awareness-slot-protected",
    "server-refused",
    "push-refused",
    "push-stale",
    "push-binary",
    "move-self-noop",
    "flushed-converged",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      {
        name: "epoch-revocation-tamper-and-spoof",
        enters: ["epoch-rejected", "live-revoked", "epoch-protected", "readonly-dropped", "author-restored", "flushed-converged"],
        build: () => [
          { op: "connect", peer: "ada", readOnly: false, epochMode: "stale" },
          { op: "connect", peer: "ada", readOnly: false, epochMode: "none" },
          { op: "tabEdit", peer: "ada", path: "index.html", kind: "append", text: "A", spoofVictim: false },
          { op: "tamperEpoch", peer: "ada", action: "overwrite" },
          { op: "tamperEpoch", peer: "ada", action: "delete" },
          { op: "connect", peer: "bo", readOnly: false, epochMode: "current" },
          { op: "tabEdit", peer: "bo", path: "index.html", kind: "prepend", text: "B", spoofVictim: true },
          { op: "revoke", peer: "bo" },
          { op: "tabEdit", peer: "bo", path: "index.html", kind: "append", text: "!", spoofVictim: false },
          { op: "connect", peer: "dee", readOnly: true, epochMode: "current" },
          { op: "tabEdit", peer: "dee", path: "index.html", kind: "append", text: "x", spoofVictim: false },
          { op: "flush" },
        ],
      },
      {
        name: "awareness-spoof-and-slot-protection",
        enters: ["awareness-authenticated", "awareness-slot-protected"],
        build: () => [
          { op: "connect", peer: "ada", readOnly: false, epochMode: "none" },
          { op: "awareness", peer: "ada", targetPeer: "ada", spoofName: true, withUser: true },
          { op: "connect", peer: "bo", readOnly: true, epochMode: "current" },
          { op: "awareness", peer: "bo", targetPeer: "ada", spoofName: false, withUser: true },
          { op: "leave", peer: "ada" },
        ],
      },
      {
        // A tab types loose text at the start of a file that the server wrote whole: Yjs gives the text the old
        // text, taken out by that write, as its origin, and the room put it in a paragraph as a block's that was
        // taken out while it typed. It is the tab's own, typed as such.
        name: "loose-text-typed-at-the-start-of-a-file-written-whole-stays",
        enters: ["flushed-converged"],
        build: () => [
          { op: "connect", peer: "dee", readOnly: false, epochMode: "none" },
          { op: "serverAs", peer: "bo", canEdit: true, path: "index.html", text: "<p>s1</p>" },
          { op: "tabEdit", peer: "dee", path: "index.html", kind: "prepend", text: "B", spoofVictim: false },
          { op: "flush" },
        ],
      },
      {
        name: "server-refused-push-guards-and-self-move",
        enters: ["server-refused", "push-refused", "push-stale", "push-binary", "move-self-noop"],
        build: () => [
          { op: "serverAs", peer: "dee", canEdit: false, path: "index.html", text: "<p>s1</p>" },
          { op: "push", path: "index.html", text: "<p>p1</p>", etagMode: "none", canEdit: false },
          { op: "push", path: "index.html", text: "<p>p1</p>", etagMode: "stale", canEdit: true },
          { op: "push", path: "pic.png", text: "body", etagMode: "none", canEdit: true },
          { op: "push", path: "index.html", text: "<p>p2</p>", etagMode: "current", canEdit: true },
          { op: "moveSelf", path: "index.html", canEdit: true },
        ],
      },
    ],
  },
  targets: [realRoomTarget, toyRoomTarget],
  model: (plan) => runSyncModel(toyRoomTarget, plan),
  check: (_plan, trace, expected) =>
    differs("room.session-sync-attribution", "trace", publicTrace(trace), expected, "room step trace differs from reference model") ?? pass,
  differential: { against: ["real", "toy"], project: publicTrace },
  calibrations: [
    {
      name: "catches-readonly-edit-leak",
      law: "room.session-sync-attribution",
      history: "epoch-revocation-tamper-and-spoof",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "step:8" ? { ...o, value: { ...(o.value as Record<string, unknown>), applied: true } } : o)),
    },
    {
      name: "catches-epoch-tamper",
      law: "room.session-sync-attribution",
      history: "epoch-revocation-tamper-and-spoof",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "step:3" ? { ...o, value: { op: "tamperEpoch", epochIntact: false } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// 2. Room merged push etag, folder self-move, and lazy fileDelay timing
// ============================================================================

const PushEdgeSchema = Schema.Struct({
  roomSuffix: Schema.Literals([" room", " edited", "!"]),
  pushedText: Schema.Literals(["line1\nline2", "PUSHED\nline2"]),
  followupText: Schema.Literals(["final1", "final2"]),
  checkLazyTiming: Schema.Literal(false),
});
type PushEdge = {
  readonly roomSuffix: " room" | " edited" | "!";
  readonly pushedText: "line1\nline2" | "PUSHED\nline2";
  readonly followupText: "final1" | "final2";
  readonly checkLazyTiming: boolean;
};

const realPushEdgeTarget: OracleTarget<PushEdge> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const storeData = new Map<string, Uint8Array>([
      ["index.html", new TextEncoder().encode("line1\nline2")],
      ["docs/a.html", new TextEncoder().encode("<p>a</p>")],
    ]);
    const fileLayer = Layer.succeed(FileStore, {
      list: Effect.sync(() => [...storeData.keys()]),
      read: (p) => Effect.sync(() => storeData.get(p) ?? null),
      write: (p, text) => Effect.sync(() => void storeData.set(p, new TextEncoder().encode(text))),
      remove: (p) => Effect.sync(() => void storeData.delete(p)),
    });
    const scope = Effect.runSync(Scope.make());
    let clean = false;
    try {
      const room = await Effect.runPromise(
        Room.make({ writeDelay: 60_000, fileDelay: 60_000 }).pipe(
          Effect.provide(StateStore.none.pipe(Layer.provideMerge(fileLayer))),
          Scope.provide(scope)
        )
      );
      const author: Author = { user: "ada", name: "Ada", color: "#2f6fec", kind: "person" };
      const ada: Participant = { act: { login: "ada" }, author, canEdit: () => true };
      const initialEtag = digest(storeData.get("index.html")!);
      room.as(ada, () => {
        const t = textAt(room.doc, "index.html")!;
        t.insert(t.length, plan.roomSuffix);
      });
      const r1 = await Effect.runPromise(room.push("index.html", plan.pushedText, "storage", initialEtag, ada));
      const storageEtagAfterFirst = digest(storeData.get("index.html")!);
      const r2 = r1.ok ? await Effect.runPromise(room.push("index.html", plan.followupText, "storage", r1.etag, ada)) : null;

      // Self-move on folder preserves its file and folder entry.
      await Effect.runPromise(room.mkdir("docs", ada));
      await Effect.runPromise(room.move("docs", "docs", ada));
      const folderPreserved = room.exists("docs") === "folder" && room.text("docs/a.html") === "<p>a</p>";

      let noDoubleSleep = true;
      if (plan.checkLazyTiming) {
        noDoubleSleep = await checkLazyWriteTiming();
        observe("reach", "lazy-delay-timed");
      }

      observe("out", {
        firstOk: r1.ok,
        etagMatchesStorage: r1.ok && r1.etag === storageEtagAfterFirst,
        secondOk: r2?.ok ?? false,
        folderPreserved,
        noDoubleSleep,
      });
      clean = true;
    } finally {
      if (clean) await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  },
};

defineOracle<
  PushEdge,
  PushEdge,
  { firstOk: boolean; etagMatchesStorage: boolean; secondOk: boolean; folderPreserved: boolean; noDoubleSleep: boolean }
>({
  id: "room.push-etag-folder-move-and-delay",
  owns: ["document/room/room.ts"],
  law: {
    id: "room.push-etag-folder-move-and-delay",
    statement:
      "Room.push returns the digest of the merged bytes written to storage so chained conditional pushes succeed; Room.move(dir,dir) preserves folders; lazy file writes do not double-sleep writeDelay after fileDelay.",
    authority: "document/room/room.ts",
  },
  arbitrary: Arbitrary.schema(PushEdgeSchema),
  states: ["lazy-delay-timed"],
  histories: {
    fixedSeeds: [0],
    runs: 8,
    fixed: [
      {
        name: "chained-push-and-lazy-timing",
        enters: ["lazy-delay-timed"],
        history: { roomSuffix: " edited", pushedText: "PUSHED\nline2", followupText: "final1", checkLazyTiming: true },
      },
    ],
  },
  targets: [realPushEdgeTarget],
  model: () => ({ firstOk: true, etagMatchesStorage: true, secondOk: true, folderPreserved: true, noDoubleSleep: true }),
  check: (_p, trace, expected) =>
    differs("room.push-etag-folder-move-and-delay", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-stale-merged-etag",
      law: "room.push-etag-folder-move-and-delay",
      history: "chained-push-and-lazy-timing",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), etagMatchesStorage: false } } : o
        ),
    },
  ],
  determinism: true,
});

// ============================================================================
// 3. Dirty-file write scheduler (`document/room/writes.ts`)
// ============================================================================

const WPATHS = ["a.html", "b.css", "c.md", "img.png"] as const;
const LOOKS = ["text", "same", "gone", "asset"] as const;

const WriteStepSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("edited"),
    paths: Schema.Array(Schema.Literals(WPATHS)).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  }),
  Schema.Struct({
    op: Schema.Literal("waiting"),
    paths: Schema.Array(Schema.Literals(WPATHS)).check(Schema.isMinLength(0), Schema.isMaxLength(3)),
  }),
  Schema.Struct({ op: Schema.Literal("removed"), path: Schema.Literals(WPATHS) }),
  Schema.Struct({ op: Schema.Literal("stored"), path: Schema.Literals(WPATHS) }),
  Schema.Struct({
    op: Schema.Literal("write"),
    dt: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3000 })),
    all: Schema.Boolean,
    fileDelay: Schema.Literals([0, 1000, 2000]),
    lookA: Schema.Literals(LOOKS),
    lookB: Schema.Literals(LOOKS),
    lookC: Schema.Literals(LOOKS),
    lookImg: Schema.Literals(LOOKS),
  }),
  Schema.Struct({ op: Schema.Literal("committed") }),
  Schema.Struct({ op: Schema.Literal("failed") }),
  Schema.Struct({ op: Schema.Literal("retryIn"), writeDelay: Schema.Literals([100, 400, 10_000, 90_000]) }),
]);

const WriteHistorySchema = Schema.Array(WriteStepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(20));
type WriteHistory = typeof WriteHistorySchema.Type;

function driveWrites(
  stepFn: typeof nextWrites,
  retryFn: typeof retryIn,
  plan: WriteHistory,
  observe: (checkpoint: string, value: unknown) => void
): void {
  let w: Writes = NOTHING;
  let now = 1000;
  let lastCommit: Commit = { write: [], remove: [], later: [] };
  const snap = (state: Writes, extra: Record<string, unknown>) => ({
    paths: Object.fromEntries([...state.paths.entries()].sort(([a], [b]) => a.localeCompare(b))),
    since: state.since,
    failures: state.failures,
    ...extra,
  });

  for (let i = 0; i < plan.length; i++) {
    const s = plan[i]!;
    if (s.op === "edited") {
      if (s.paths.some((p) => w.paths.get(p) === "waiting")) observe("reach", "waiting-preserved-on-edit");
      w = stepFn(w, { on: "edited", paths: s.paths }).writes;
      observe(`step:${i}`, snap(w, { op: "edited" }));
    } else if (s.op === "waiting") {
      const beforeSince = w.since;
      const hadPaths = w.paths.size > 0;
      w = stepFn(w, { on: "waiting", paths: s.paths }).writes;
      if (s.paths.length > 0) observe("reach", "waiting-seeded");
      if (s.paths.length === 0 && hadPaths && w.since === beforeSince) observe("reach", "empty-waiting-preserves-since");
      observe(`step:${i}`, snap(w, { op: "waiting" }));
    } else if (s.op === "removed") {
      w = stepFn(w, { on: "removed", path: s.path }).writes;
      observe(`step:${i}`, snap(w, { op: "removed" }));
    } else if (s.op === "stored") {
      w = stepFn(w, { on: "stored", path: s.path }).writes;
      observe(`step:${i}`, snap(w, { op: "stored" }));
    } else if (s.op === "write") {
      now += s.dt;
      const looks: Record<string, Look> = { "a.html": s.lookA, "b.css": s.lookB, "c.md": s.lookC, "img.png": s.lookImg };
      const r = stepFn(w, { on: "write", now, all: s.all, fileDelay: s.fileDelay, look: (p) => looks[p] ?? "text" });
      w = r.writes;
      lastCommit = r.commit!;
      if (lastCommit.later.length > 0) observe("reach", "deferred-waiting");
      if (lastCommit.write.length > 0) observe("reach", "due-written");
      if (lastCommit.remove.length > 0) observe("reach", "removed-flushed");
      observe(`step:${i}`, snap(w, { op: "write", commit: lastCommit }));
    } else if (s.op === "committed") {
      const hadFailures = w.failures > 0;
      w = stepFn(w, { on: "committed" }).writes;
      if (hadFailures && w.failures === 0) observe("reach", "recovered-committed");
      observe(`step:${i}`, snap(w, { op: "committed" }));
    } else if (s.op === "failed") {
      const hadW = lastCommit.write.some((p) => w.paths.get(p) === "edited");
      const hadR = lastCommit.remove.some((p) => w.paths.get(p) === "edited");
      w = stepFn(w, { on: "failed", commit: lastCommit }).writes;
      if (lastCommit.write.length > 0 || lastCommit.remove.length > 0) observe("reach", "failed-recovered");
      if (hadW) observe("reach", "concurrent-edit-preserved");
      if (hadR) observe("reach", "concurrent-remove-reedit-preserved");
      observe(`step:${i}`, snap(w, { op: "failed" }));
    } else if (s.op === "retryIn") {
      const ms = retryFn(w, s.writeDelay);
      if (w.failures > 0 && ms === 60_000) observe("reach", "backoff-capped");
      observe(`step:${i}`, { op: "retryIn", ms });
    }
  }
}

const realWritesTarget: OracleTarget<WriteHistory> = {
  name: "real",
  kind: "real",
  drive: (p, o) => driveWrites(nextWrites, retryIn, p, o),
};
const toyWritesTarget: OracleTarget<WriteHistory> = {
  name: "toy",
  kind: "toy",
  drive: (p, o) => driveWrites(toyNextWrites, toyRetryIn, p, o),
};
const wOp = (dt: number, all: boolean, lookB: Look = "text", lookImg: Look = "text"): WriteHistory[number] => ({
  op: "write",
  dt,
  all,
  fileDelay: 2000,
  lookA: "text",
  lookB,
  lookC: "text",
  lookImg,
});

defineOracle<WriteHistory, WriteHistory, Observation[]>({
  id: "room.write-scheduler",
  owns: ["document/room/writes.ts"],
  law: {
    id: "room.write-scheduler",
    statement:
      "Dirty-file write scheduler preserves one state per path, preserves since on empty waiting([]), batches lazy writes for fileDelay without extending wait on re-edit, dispatches due/all writes & removals, recovers failed commits without clobbering concurrent edits, and caps retry backoff at 60s.",
    authority: "document/room/writes.ts",
  },
  arbitrary: Arbitrary.schema(WriteHistorySchema),
  states: [
    "waiting-seeded",
    "empty-waiting-preserves-since",
    "waiting-preserved-on-edit",
    "deferred-waiting",
    "due-written",
    "removed-flushed",
    "failed-recovered",
    "concurrent-edit-preserved",
    "concurrent-remove-reedit-preserved",
    "backoff-capped",
    "recovered-committed",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "lazy-delay-empty-waiting-reedit-and-flush",
        enters: [
          "waiting-seeded",
          "empty-waiting-preserves-since",
          "waiting-preserved-on-edit",
          "deferred-waiting",
          "due-written",
          "removed-flushed",
        ],
        build: () => [
          { op: "waiting", paths: ["c.md"] },
          { op: "stored", path: "c.md" },
          { op: "edited", paths: ["a.html", "b.css", "img.png"] },
          { op: "removed", path: "c.md" },
          wOp(0, false, "same", "asset"),
          { op: "waiting", paths: [] },
          { op: "edited", paths: ["a.html"] },
          wOp(1999, false),
          wOp(1, false),
        ],
      },
      {
        name: "failure-recovery-concurrent-edit-and-backoff-cap",
        enters: [
          "failed-recovered",
          "concurrent-edit-preserved",
          "concurrent-remove-reedit-preserved",
          "backoff-capped",
          "recovered-committed",
        ],
        build: () => [
          { op: "edited", paths: ["a.html", "b.css"] },
          { op: "removed", path: "c.md" },
          { op: "removed", path: "img.png" },
          wOp(0, true),
          { op: "edited", paths: ["b.css", "c.md"] },
          { op: "failed" },
          { op: "retryIn", writeDelay: 10_000 },
          { op: "failed" },
          { op: "failed" },
          { op: "failed" },
          { op: "retryIn", writeDelay: 10_000 },
          { op: "committed" },
          { op: "retryIn", writeDelay: 10_000 },
          { op: "retryIn", writeDelay: 90_000 },
        ],
      },
    ],
  },
  targets: [realWritesTarget, toyWritesTarget],
  model: (plan) => runSyncModel(toyWritesTarget, plan),
  check: (_plan, trace, expected) =>
    differs("room.write-scheduler", "trace", publicTrace(trace), expected, "write scheduler trace differs from reference model") ?? pass,
  differential: { against: ["real", "toy"], project: publicTrace },
  calibrations: [
    {
      name: "catches-dropped-failed-write",
      law: "room.write-scheduler",
      history: "failure-recovery-concurrent-edit-and-backoff-cap",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "step:5" ? { ...o, value: { ...(o.value as Record<string, unknown>), paths: {} } } : o)),
    },
    {
      name: "catches-empty-waiting-clobbering-since",
      law: "room.write-scheduler",
      history: "lazy-delay-empty-waiting-reedit-and-flush",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "step:5" ? { ...o, value: { ...(o.value as Record<string, unknown>), since: 1 } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// 4. Room journal restore, tree operations, fileChanged, title, blobs & failure recovery
// ============================================================================

const RoomTreePlanSchema = Schema.Struct({
  mode: Schema.Literals(["journal-and-tree", "reconcile-and-recovery"]),
});
type RoomTreePlan = typeof RoomTreePlanSchema.Type;

const realRoomTreeTarget: OracleTarget<RoomTreePlan> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const enc = (s: string) => new TextEncoder().encode(s);
    const adaAuthor: Author = { user: "ada", name: "Ada", color: "#2f6fec", kind: "person" };
    const ada: Participant = { act: { login: "ada" }, author: adaAuthor, canEdit: () => true };
    const ro: Participant = {
      act: { login: "bo" },
      author: { user: "bo", name: "Bo", color: "#888", kind: "person" },
      canEdit: () => false,
    };

    if (plan.mode === "journal-and-tree") {
      const st = new MemoryStorage();
      const blobs = new MemoryBlobs();
      await st.put("files/index.html", enc("<h1>Home</h1>"));
      await st.put("files/pic.png", new Uint8Array([1, 2, 3, 4]));
      let treeEvents = 0;
      let titleEvents = 0;
      const scope1 = Effect.runSync(Scope.make());
      let clean1 = false;
      let firstEpoch = "";
      try {
        const room = await Effect.runPromise(
          Room.make({ writeDelay: 60_000, fileDelay: 60_000 }).pipe(
            Effect.provideService(FileStore, fileStoreOf(st, { touch: async () => {} }, { blobs })),
            Effect.provideService(StateStore, stateStoreOf(st)),
            Scope.provide(scope1)
          )
        );
        firstEpoch = room.epoch;
        const unsub = room.onTree(() => treeEvents++);
        room.onTitle(() => titleEvents++);
        room.setTitle("Own Title");
        // Own setTitle does not fire onTitle; external transaction setting title DOES fire onTitle.
        const ownTitleDidNotFire = titleEvents === 0 && room.title === "Own Title";
        room.as(ada, () => roomInfo(room.doc).set("title", "Tab Title"));
        const tabTitleFired = titleEvents === 1 && room.title === "Tab Title";

        // Tree operations: mkdir, create, exists, paths, folderPaths, move file/folder/blob, remove file (keeps parent folder), remove folder, removeOne, putBlob.
        await Effect.runPromise(room.mkdir("a/b", ada));
        await Effect.runPromise(room.create("a/b/p.html", "<p>p</p>", ada));
        await Effect.runPromise(room.putBlob("a/b/img.png", { hash: "a".repeat(64), size: 4, at: 1 }, ada));
        await Effect.runPromise(room.putBlob("a/b/p.html", { hash: "b".repeat(64), size: 5, at: 1 }, ada)); // text -> blob replacement
        await Effect.runPromise(room.create("a/b/note.html", "<p>note</p>", ada));
        await Effect.runPromise(room.move("a/b/note.html", "a/b/note2.html", ada));
        await Effect.runPromise(room.move("a/b/img.png", "a/b/img2.png", ada));
        await Effect.runPromise(room.move("a", "x", ada));
        const afterMoveOk =
          room.exists("x") === "folder" &&
          room.exists("x/b") === "folder" &&
          room.exists("x/b/note2.html") === "file" &&
          room.exists("x/b/img2.png") === "file" &&
          room.exists("a") === null &&
          room.text("x/b/note2.html") === "<p>note</p>";

        // Removing a file inside x/b keeps x/b folder; removeOne on missing returns false, on existing returns true; removing x removes folder & children.
        await Effect.runPromise(room.remove("x/b/note2.html", ada));
        const parentKept = room.exists("x/b") === "folder" && room.exists("x/b/note2.html") === null;
        const rmMissing = await Effect.runPromise(room.removeOne("nope.html", ada));
        const rmOneOk = await Effect.runPromise(room.removeOne("x/b/img2.png", ada));
        await Effect.runPromise(room.remove("x", ada));
        const folderGone = room.exists("x") === null && !room.folderPaths().includes("x");

        // Read-only inTurn fails cleanly.
        const roCreateRes = await Effect.runPromise(Effect.result(room.create("ro.html", "<p>no</p>", ro)));

        // MSG_QUERY_AWARENESS & malformed wire frame returning false & presenceAs / isAwareness.
        const replies: Uint8Array[] = [];
        const conn = room.connect(ada, (m) => replies.push(m))!;
        const qOk = conn.receive(roomMessage(MSG_QUERY_AWARENESS, () => {}));
        const badOk = conn.receive(new Uint8Array([0, 99]));
        conn.close();
        const awEnc = new Encoder();
        awEnc.writeUint(1);
        awEnc.writeUint(77);
        awEnc.writeUint(1);
        awEnc.writeString(JSON.stringify({ user: { name: "Fake" } }));
        const awFrame = roomMessage(MSG_AWARENESS, (w) => w.writeBytes(awEnc.toBytes()));
        const presOk =
          isAwareness(awFrame) &&
          !isAwareness(new Uint8Array([])) &&
          presenceAs(awFrame, adaAuthor) !== null &&
          presenceAs(awFrame, adaAuthor, () => false) !== null &&
          presenceAs(new Uint8Array([MSG_AWARENESS, 99, 99]), adaAuthor) === null;

        await Promise.resolve();
        unsub();
        // Edit without flushing files (`save` only writes journal -> `saved === false`), then `settle` flushes & compacts (`saved === true`).
        room.as(ada, () => textAt(room.doc, "index.html")!.insert(4, "X"));
        const dirtyBeforeFlush = !room.saved;
        await Effect.runPromise(room.save);
        await Effect.runPromise(room.settle);
        const savedAfterSettle = room.saved;

        // Re-open on same storage: preserves epoch via saved journal (reconcile=false)!
        const scope2 = Effect.runSync(Scope.make());
        let reopenedSameEpoch = false;
        let reopenedText = "";
        try {
          const room2 = await Effect.runPromise(
            Room.make({ writeDelay: 60_000, fileDelay: 60_000 }).pipe(
              Effect.provideService(FileStore, fileStoreOf(st, { touch: async () => {} }, { blobs })),
              Effect.provideService(StateStore, stateStoreOf(st)),
              Scope.provide(scope2)
            )
          );
          reopenedSameEpoch = room2.epoch === firstEpoch;
          reopenedText = (await Effect.runPromise(room2.texts.text("index.html"))) ?? "";
        } finally {
          await Effect.runPromise(Scope.close(scope2, Exit.void));
        }

        observe("out", {
          ownTitleDidNotFire,
          tabTitleFired,
          afterMoveOk,
          parentKept,
          rmMissing,
          rmOneOk,
          folderGone,
          roFailed: roCreateRes._tag === "Failure",
          qOk,
          badOk,
          presOk,
          treeEvents: treeEvents >= 1,
          dirtyBeforeFlush,
          savedAfterSettle,
          reopenedSameEpoch,
          reopenedText,
        });
        clean1 = true;
      } finally {
        if (clean1) await Effect.runPromise(Scope.close(scope1, Exit.void));
      }
      return;
    }

    // Mode 2: reconcile (changed/deleted/binary on disk), corrupt journal fallback, stale lock cleared, commit failure recovery, fileChanged merge & delete-with-unsaved-edits guard, move binary without writeBytes.
    const disk = new Map<string, Uint8Array>([
      ["index.html", enc("<p>disk1</p>")],
      ["bin.dat", new Uint8Array([0xff, 0x00, 0xaa])],
    ]);
    const diskFolders = new Set<string>(["kept-dir"]);
    let failNextCommit = false;
    /** A change that comes while the next commit is under way (once). */
    let duringCommit: (() => void) | null = null;
    let savedDocUpdates: Uint8Array[] = [new Uint8Array([0xff, 0xff, 0xff])]; // corrupt journal -> docOf returns null -> fresh epoch!
    let loadReconcile = true;
    const logs: string[] = [];

    const fileLayer = Layer.succeed(FileStore, {
      list: Effect.sync(() => [...disk.keys()]),
      read: (p) => Effect.sync(() => disk.get(p) ?? null),
      write: (p, text) => Effect.sync(() => void disk.set(p, enc(text))),
      remove: (p) => Effect.sync(() => void disk.delete(p)),
      folders: Effect.sync(() => [...diskFolders]),
      mkdir: (p) => Effect.sync(() => void diskFolders.add(p)),
      rmdir: (p) => Effect.sync(() => void diskFolders.delete(p)),
    });
    const stateLayer = Layer.succeed(StateStore, {
      loadText: () => Effect.succeed([]),
      lazyFiles: true,
      load: Effect.sync(() => ({
        docs: new Map([["", savedDocUpdates]]),
        split: false,
        reconcile: loadReconcile,
        unwritten: ["index.html"],
      })),
      commit: (c) =>
        Effect.suspend(() => {
          if (failNextCommit) {
            failNextCommit = false;
            return Effect.fail(new StoreError({ message: "commit failed" }));
          }
          for (const [p, text] of c.write) disk.set(p, enc(text));
          for (const p of c.remove) disk.delete(p);
          const late = duringCommit;
          duringCommit = null;
          late?.();
          return Effect.void;
        }),
      compact: () => Effect.succeed(false),
      split: () => false,
    });

    const scope = Effect.runSync(Scope.make());
    let clean = false;
    try {
      const room = await Effect.runPromise(
        Room.make({ writeDelay: 60_000, fileDelay: 60_000, log: (l) => logs.push(l) }).pipe(
          Effect.provide(Layer.merge(fileLayer, stateLayer)),
          Scope.provide(scope)
        )
      );
      const corruptRecovered =
        room.text("index.html") === "<p>disk1</p>" && room.paths().includes("bin.dat") && room.folderPaths().includes("kept-dir");

      // fileChanged: new file, changed file merged over unsaved room edit, deleted clean file removed, deleted dirty file kept!
      disk.set("added.html", enc("<p>new</p>"));
      await Effect.runPromise(room.fileChanged("added.html"));
      const addedOk = room.text("added.html") === "<p>new</p>";
      disk.delete("added.html");
      await Effect.runPromise(room.fileChanged("added.html"));
      const cleanDeletedOk = room.text("added.html") === null;

      // Unsaved room edit + external fileChanged merge + external delete keeps unsaved edit.
      room.as(ada, () => textAt(room.doc, "index.html")!.insert(3, "ROOM "));
      disk.set("index.html", enc("<p>disk1 DISK</p>"));
      await Effect.runPromise(room.fileChanged("index.html"));
      // A second change on disk before the room wrote the first merge: its base is the first change, not the room's text.
      disk.set("index.html", enc("<p>disk1 DISK MORE</p>"));
      await Effect.runPromise(room.fileChanged("index.html"));
      const mergedDiskOk = room.text("index.html") === "<p>ROOM disk1 DISK MORE</p>";
      disk.delete("index.html");
      await Effect.runPromise(room.fileChanged("index.html"));
      const dirtyKeptOnDelete = room.text("index.html") === "<p>ROOM disk1 DISK MORE</p>";

      // Commit failure preserves unsaved edits and succeeds on next flush!
      failNextCommit = true;
      await Effect.runPromise(room.flush);
      const failedNotSaved = !room.saved && logs.some((l) => l.includes("commit failed"));
      await Effect.runPromise(room.flush);
      const recoveredSaved = room.saved && new TextDecoder().decode(disk.get("index.html")!) === "<p>ROOM disk1 DISK MORE</p>";
      // An edit while the room writes: what the room wrote is the base for a change on disk after it.
      room.as(ada, () => textAt(room.doc, "index.html")!.insert(3, "X "));
      duringCommit = () => room.as(ada, () => textAt(room.doc, "index.html")!.insert(3, "LATE "));
      await Effect.runPromise(room.flush);
      disk.set("index.html", enc("<p>X ROOM disk1 DISK MORE!</p>"));
      await Effect.runPromise(room.fileChanged("index.html"));
      const lateEditMergedOk = room.text("index.html") === "<p>LATE X ROOM disk1 DISK MORE!</p>";

      // putBlob without store.putBlob fails cleanly; move binary without writeBytes fails cleanly.
      const noBlobRes = await Effect.runPromise(Effect.result(room.putBlob("x.bin", { hash: "h", size: 1, at: 1 }, ada)));
      const noMoveBinRes = await Effect.runPromise(Effect.result(room.move("bin.dat", "bin2.dat", ada)));

      // Reopen with saved doc that has a stale "lock" and a missing file on disk (reconcile=true clears lock & forgets missing).
      const lockDoc = new DocSet();
      roomInfo(lockDoc).set("epoch", "ep-lock");
      roomInfo(lockDoc).set("lock", "stale-holder");
      const ghostT = new Y.Text("<p>ghost</p>");
      putText(lockDoc, "ghost.html", ghostT);
      savedDocUpdates = [Y.encodeStateAsUpdate(lockDoc.tree)];
      loadReconcile = true;
      const scopeLock = Effect.runSync(Scope.make());
      let lockAndGhostCleared = false;
      try {
        const roomLock = await Effect.runPromise(
          Room.make({ writeDelay: 60_000, fileDelay: 60_000 }).pipe(
            Effect.provide(Layer.merge(fileLayer, stateLayer)),
            Scope.provide(scopeLock)
          )
        );
        lockAndGhostCleared = roomLock.epoch === "ep-lock" && !roomInfo(roomLock.doc).has("lock") && roomLock.text("ghost.html") === null;
      } finally {
        await Effect.runPromise(Scope.close(scopeLock, Exit.void));
      }

      const boundaryErr = await runRoomCoreBoundaryChecks();
      if (boundaryErr) throw new Error(`room-core boundaries: ${boundaryErr}`);

      observe("out", {
        corruptRecovered,
        addedOk,
        cleanDeletedOk,
        mergedDiskOk,
        dirtyKeptOnDelete,
        failedNotSaved,
        recoveredSaved,
        lateEditMergedOk,
        noBlobFailed: noBlobRes._tag === "Failure",
        noMoveBinFailed: noMoveBinRes._tag === "Failure",
        lockAndGhostCleared,
      });
      clean = true;
    } finally {
      if (clean) await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  },
};

defineOracle<RoomTreePlan, RoomTreePlan, Record<string, unknown>>({
  id: "room.lifecycle-tree-and-journal",
  owns: ["document/room/room.ts"],
  law: {
    id: "room.lifecycle-tree-and-journal",
    statement:
      "Room preserves epoch across journal reopen, recovers from corrupt journals, clears stale locks, merges disk fileChanged with unsaved edits, retries failed commits without data loss, and executes mkdir/create/move/remove/putBlob/title/presenceAs faithfully.",
    authority: "document/room/room.ts",
  },
  arbitrary: Arbitrary.schema(RoomTreePlanSchema),
  histories: {
    fixedSeeds: [0],
    runs: 4,
    fixed: [
      { name: "journal-and-tree", history: { mode: "journal-and-tree" } },
      { name: "reconcile-and-recovery", history: { mode: "reconcile-and-recovery" } },
    ],
  },
  targets: [realRoomTreeTarget],
  model: (plan) =>
    plan.mode === "journal-and-tree"
      ? {
          ownTitleDidNotFire: true,
          tabTitleFired: true,
          afterMoveOk: true,
          parentKept: true,
          rmMissing: false,
          rmOneOk: true,
          folderGone: true,
          roFailed: true,
          qOk: true,
          badOk: false,
          presOk: true,
          treeEvents: true,
          dirtyBeforeFlush: true,
          savedAfterSettle: true,
          reopenedSameEpoch: true,
          reopenedText: "<h1>XHome</h1>",
        }
      : {
          corruptRecovered: true,
          addedOk: true,
          cleanDeletedOk: true,
          mergedDiskOk: true,
          dirtyKeptOnDelete: true,
          failedNotSaved: true,
          recoveredSaved: true,
          lateEditMergedOk: true,
          noBlobFailed: true,
          noMoveBinFailed: true,
          lockAndGhostCleared: true,
        },
  check: (_p, trace, expected) => {
    const got = trace.find((o) => o.checkpoint === "out")?.value;
    if (!got) return violation("room.lifecycle-tree-and-journal", "out", "missing observation");
    return differs("room.lifecycle-tree-and-journal", "out", got, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-lost-edits-on-commit-failure",
      law: "room.lifecycle-tree-and-journal",
      history: "reconcile-and-recovery",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), recoveredSaved: false } } : o
        ),
    },
  ],
  determinism: true,
});

// ============================================================================
// 5. Room.push partial/unapplied reporting & Room.fileChanged partial logging
// ============================================================================

const PushPartialSchema = Schema.Struct({
  mode: Schema.Literals(["clean", "partial-tag", "disk-partial"]),
  prefixLines: Schema.Literals([0, 1, 2]),
  withBodyEdit: Schema.Boolean,
});
type PushPartial = typeof PushPartialSchema.Type;

interface PushPartialOut {
  readonly ok: boolean;
  readonly partial: boolean | null;
  readonly unappliedCount: number;
  readonly firstLine: number | null;
  readonly firstTag: string | null;
  readonly tokenAbsent: boolean;
  readonly bodyKept: boolean;
  readonly etagMatchesStorage: boolean;
  readonly loggedPartial: boolean;
}

const realPushPartialTarget: OracleTarget<PushPartial> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const prefix = Array.from({ length: plan.prefixLines }, (_, i) => `<p>L${i + 1}</p>\n`).join("");
    const initial = `${prefix}<p class="alpha">Hello</p>\n<p>Tail</p>\n`;
    const storeData = new Map<string, Uint8Array>([["index.html", new TextEncoder().encode(initial)]]);
    const fileLayer = Layer.succeed(FileStore, {
      list: Effect.sync(() => [...storeData.keys()]),
      read: (p) => Effect.sync(() => storeData.get(p) ?? null),
      write: (p, text) => Effect.sync(() => void storeData.set(p, new TextEncoder().encode(text))),
      remove: (p) => Effect.sync(() => void storeData.delete(p)),
    });
    const logs: string[] = [];
    const scope = Effect.runSync(Scope.make());
    let clean = false;
    try {
      const room = await Effect.runPromise(
        Room.make({ writeDelay: 60_000, fileDelay: 60_000, log: (l) => logs.push(l) }).pipe(
          Effect.provide(StateStore.none.pipe(Layer.provideMerge(fileLayer))),
          Scope.provide(scope)
        )
      );
      const author: Author = { user: "ada", name: "Ada", color: "#2f6fec", kind: "person" };
      const ada: Participant = { act: { login: "ada" }, author, canEdit: () => true };
      const baseEtag = digest(storeData.get("index.html")!);
      // Room edits <p class="alpha"> -> <p class="live"> in unsaved Yjs state.
      room.as(ada, () => {
        const t = textAt(room.doc, "index.html")!;
        const at = t.toString().indexOf('class="alpha"');
        t.delete(at, 'class="alpha"'.length);
        t.insert(at, 'class="live"');
      });

      if (plan.mode === "clean") {
        observe("reach", "clean-push");
        const incoming = initial.replace("Tail", "Tail!");
        const r = await Effect.runPromise(room.push("index.html", incoming, "storage", baseEtag, ada));
        const storedEtag = digest(storeData.get("index.html")!);
        const now = room.text("index.html") ?? "";
        observe("out", {
          ok: r.ok,
          partial: r.ok && r.partial !== undefined ? r.partial : null,
          unappliedCount: r.ok && r.unapplied ? r.unapplied.length : 0,
          firstLine: r.ok && r.unapplied?.[0] ? r.unapplied[0].line : null,
          firstTag: r.ok && r.unapplied?.[0]?.tag ? r.unapplied[0].tag : null,
          tokenAbsent: true,
          bodyKept: now.includes("Tail!") && now.includes('class="live"'),
          etagMatchesStorage: r.ok && r.etag === storedEtag,
          loggedPartial: false,
        } satisfies PushPartialOut);
      } else if (plan.mode === "partial-tag") {
        observe("reach", "partial-tag-push");
        const incoming = initial
          .replace('class="alpha"', 'class="al⟦pub.123⟧pha"')
          .replace("Tail", plan.withBodyEdit ? "Tail edited" : "Tail");
        const r = await Effect.runPromise(room.push("index.html", incoming, "storage", baseEtag, ada));
        const storedEtag = digest(storeData.get("index.html")!);
        const now = room.text("index.html") ?? "";
        observe("out", {
          ok: r.ok,
          partial: r.ok && r.partial !== undefined ? r.partial : null,
          unappliedCount: r.ok && r.unapplied ? r.unapplied.length : 0,
          firstLine: r.ok && r.unapplied?.[0] ? r.unapplied[0].line : null,
          firstTag: r.ok && r.unapplied?.[0]?.tag ? r.unapplied[0].tag : null,
          tokenAbsent: !now.includes("⟦pub.123⟧") && now.includes('class="live"'),
          bodyKept: plan.withBodyEdit ? now.includes("Tail edited") : now.includes("Tail"),
          etagMatchesStorage: r.ok && r.etag === storedEtag,
          loggedPartial: false,
        } satisfies PushPartialOut);
      } else {
        observe("reach", "disk-partial-log");
        const onDisk = initial.replace('class="alpha"', 'class="al⟦disk.1⟧pha"');
        storeData.set("index.html", new TextEncoder().encode(onDisk));
        await Effect.runPromise(room.fileChanged("index.html", ada));
        const now = room.text("index.html") ?? "";
        const line = plan.prefixLines + 1;
        observe("out", {
          ok: true,
          partial: null,
          unappliedCount: 0,
          firstLine: null,
          firstTag: null,
          tokenAbsent: !now.includes("⟦disk.1⟧") && now.includes('class="live"'),
          bodyKept: true,
          etagMatchesStorage: true,
          loggedPartial: logs.some(
            (l) => l.includes("partial merge on index.html") && l.includes(`line ${line}`) && l.includes('<p class="alpha">')
          ),
        } satisfies PushPartialOut);
      }
      clean = true;
    } finally {
      if (clean) await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  },
};

defineOracle<PushPartial, PushPartial, PushPartialOut>({
  id: "room.push-partial-unapplied",
  owns: ["document/room/room.ts"],
  law: {
    id: "room.push-partial-unapplied",
    statement:
      "Room.push reports partial: true and unapplied with line/tag whenever rebase drops a conflicting tag hunk (never taking a token inside a tag the room changed), omits both on clean pushes, keeps storage etag accurate, and Room.fileChanged logs dropped hunks.",
    authority: "document/room/room.ts",
  },
  arbitrary: Arbitrary.schema(PushPartialSchema),
  states: ["clean-push", "partial-tag-push", "disk-partial-log"],
  histories: {
    fixedSeeds: [0],
    runs: 18,
    constructed: [
      {
        name: "clean-push-omits-partial",
        enters: ["clean-push"],
        build: () => ({ mode: "clean", prefixLines: 1, withBodyEdit: true }),
      },
      {
        name: "conflicting-tag-push-reports-partial",
        enters: ["partial-tag-push"],
        build: () => ({ mode: "partial-tag", prefixLines: 2, withBodyEdit: true }),
      },
      {
        name: "disk-file-changed-logs-partial",
        enters: ["disk-partial-log"],
        build: () => ({ mode: "disk-partial", prefixLines: 1, withBodyEdit: false }),
      },
    ],
  },
  targets: [realPushPartialTarget],
  model: (plan): PushPartialOut => ({
    ok: true,
    partial: plan.mode === "partial-tag" ? true : null,
    unappliedCount: plan.mode === "partial-tag" ? 1 : 0,
    firstLine: plan.mode === "partial-tag" ? plan.prefixLines + 1 : null,
    firstTag: plan.mode === "partial-tag" ? '<p class="alpha">' : null,
    tokenAbsent: true,
    bodyKept: true,
    etagMatchesStorage: true,
    loggedPartial: plan.mode === "disk-partial",
  }),
  check: (_p, trace, expected) =>
    differs("room.push-partial-unapplied", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-silent-partial-push",
      law: "room.push-partial-unapplied",
      history: "conflicting-tag-push-reports-partial",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), partial: null, unappliedCount: 0 } } : o
        ),
    },
    {
      name: "catches-spurious-partial-on-clean",
      law: "room.push-partial-unapplied",
      history: "clean-push-omits-partial",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), partial: true } } : o)),
    },
  ],
  determinism: true,
});

defineOracle<{ name: PushCase }, { name: PushCase }, { text: string; stored: string; partial: boolean }>({
  id: "room.push-shared-change",
  owns: ["document/room/room.ts", "document/model/changes.ts", "document/model/merge.ts"],
  law: {
    id: "room.push-shared-change",
    statement:
      "A file that arrives whole while the room has typing that storage has not yet: typing that the file has too (it was made from the room's text) is in the room and in storage one time, a word taken out by both takes no letter beside it, and typing that the file has not stays beside the file's change.",
    authority: "document/room/room.ts; document/model/merge.ts",
  },
  arbitrary: Arbitrary.schema(Schema.Struct({ name: Schema.Literals(PUSH_CASE_NAMES) })),
  histories: { fixedSeeds: [0], runs: 4, fixed: PUSH_CASE_NAMES.map((name) => ({ name, history: { name } })) },
  targets: [{ name: "real", kind: "real", drive: async (h, observe) => observe("pushed", await drivePush(h.name)) }],
  model: (h) => ({ text: PUSH_CASES[h.name].text, stored: PUSH_CASES[h.name].text, partial: false }),
  check: (_p, trace, expected) =>
    differs("room.push-shared-change", "pushed", trace.find((o) => o.checkpoint === "pushed")?.value, expected) ?? pass,
});
