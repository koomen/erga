// Cross-module oracle: a file through renames and moves (document/room/room.ts, move), with a comment on it
// (document/api/comments.ts), a tab that types in it (off the network too) and an agent that edits it
// (document/room/workspace.ts), on a room that closes and opens again from its journal (document/store/storage.ts).
//
// Law (`a-file-keeps-its-text-and-comments`): a rename, a move into a folder, a move of the folder that holds it and
// a move back change only where the file is. Its comment's thread is listed at its path now and at no other, and
// its anchor's positions still name the same characters: Ada's comment stays on the second "Bring boots", with no
// fallback to the first one. What a tab typed before the move, off the network, reaches the same file once it is back.
// A new page made at the path that the file left is another file: the thread is not on it.
//
// The reason for the oracle (AGENTS.md, 6): a failure here loses a person's work (their comment's place, their
// typing off the network) or shows a comment on a page it was never written on.

import { Arbitrary, Effect, Exit, Scope, Schema } from "effect";
import * as Y from "yjs";
import { anchorFromJSON, anchorOf, anchorToJSON, resolveAnchor } from "../../../contracts/page/anchors.ts";
import { Encoder, MSG_SYNC, writeUpdate } from "../../../contracts/room/yjs.ts";
import { CommentTables, fileNames, type Thread } from "../../../document/api/comments.ts";
import { textAt } from "../../../document/model/content.ts";
import { Room, type Participant } from "../../../document/room/room.ts";
import { Workspace } from "../../../document/room/workspace.ts";
import { FileStore, fileStoreOf, StateStore, stateStoreOf } from "../../../document/store/storage.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import { MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const LAW = "a-file-keeps-its-text-and-comments";
/** The file's first path, and the names and folders it goes to. */
const FIRST = "routes.html";
const NAMES = ["hikes.html", "walks.html", FIRST] as const;
const DIRS = ["trips", "plans"] as const;
const WEST = "<p><strong>West.</strong> Bring boots.</p>";
const EAST = "<p><strong>East.</strong> Bring boots.</p>";
const page = (before: string[], after: string[]) => `<body>\n${[...before, WEST, EAST, ...after].join("\n")}\n</body>\n`;
/** The page made at the path the file left: another file, with the same words. */
const OTHER = "<body>\n<p>Bring boots.</p>\n</body>\n";
const QUOTE = "Bring boots";

const OPS = ["rename", "into", "folder", "top", "reuse", "agent", "tab", "offline", "online", "reopen"] as const;
const FileHistorySchema = Schema.Struct({
  steps: Schema.Array(Schema.Struct({ op: Schema.Literals(OPS), n: Schema.Literals([0, 1, 2]) })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(12)
  ),
});
type FileHistory = typeof FileHistorySchema.Type;

/** One step as the room gets it, and the file after it. */
interface Step {
  op: (typeof OPS)[number];
  /** A move: of the file, or of the folder that holds it. */
  move?: { from: string; to: string };
  /** A note typed into the page: by the agent (before West), or by the tab (after East). */
  note?: string;
  /** Where the file is after the step, and what the room and the tab hold of it. */
  path: string;
  text: string;
  tab: string;
  online: boolean;
  /** Whether another file is at the file's first path now. */
  reused: boolean;
}
interface Plan {
  steps: Step[];
}

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

/** The steps that the history makes of the file, and the file after each (a step that can't be done does nothing). */
function planOf(h: FileHistory): Plan {
  let dir = "",
    name: string = FIRST,
    online = true,
    reused = false;
  const agent: string[] = [],
    tab: string[] = [],
    /** The tab's notes that the room has. */
    sent: string[] = [];
  const steps: Step[] = [];
  for (const [i, s] of h.steps.entries()) {
    const at = join(dir, name);
    const step: Partial<Step> = { op: s.op };
    const free = (p: string) => p != at && !(reused && p == FIRST);
    if (s.op == "rename" && free(join(dir, NAMES[s.n]))) {
      step.move = { from: at, to: join(dir, NAMES[s.n]) };
      name = NAMES[s.n];
    } else if (s.op == "into" && dir != DIRS[s.n % 2]) {
      step.move = { from: at, to: join(DIRS[s.n % 2]!, name) };
      dir = DIRS[s.n % 2]!;
    } else if (s.op == "folder" && dir) {
      const to = DIRS.find((d) => d != dir)!;
      step.move = { from: dir, to };
      dir = to;
    } else if (s.op == "top" && dir && free(name)) {
      step.move = { from: at, to: name };
      dir = "";
    } else if (s.op == "reuse" && at != FIRST && !reused) reused = true;
    else if (s.op == "agent") agent.push((step.note = `<p>Agent ${i}.</p>`));
    else if (s.op == "tab") tab.push((step.note = `<p>Tab ${i}.</p>`));
    else if (s.op == "offline") online = false;
    else if (s.op == "online") online = true;
    if (online) sent.splice(0, sent.length, ...tab);
    steps.push({
      ...(step as Step),
      path: join(dir, name),
      text: page(agent, sent),
      tab: page(online ? agent : tabSaw(steps), tab),
      online,
      reused,
    });
  }
  return { steps };
}

/** The agent's notes that a tab off the network holds: those the page had at the last step it was on it. */
function tabSaw(steps: Step[]): string[] {
  const last = [...steps].reverse().find((s) => s.online);
  return last ? [...last.text.matchAll(/<p>Agent \d+\.<\/p>/g)].map((m) => m[0]) : [];
}

const frame = (update: Uint8Array) => {
  const e = new Encoder();
  e.writeUint(MSG_SYNC);
  writeUpdate(e, update);
  return e.toBytes();
};

/** The room's text of the file at `path`. */
const yText = (doc: Y.Doc, path: string) => textAt(doc, path) ?? null;

/**
 * Drives the history through the real room, comments, workspace and journal. `recreate`: a move makes the file again
 * at its new path and deletes the one before (the calibration's broken path).
 */
const drive =
  (recreate = false) =>
  (plan: Plan, observe: (checkpoint: string, value: unknown) => void) =>
    Effect.promise(async () => {
      const storage = new MemoryStorage();
      const store = fileStoreOf(storage, { touch: async () => {} });
      const state = stateStoreOf(storage);
      let scope = Effect.runSync(Scope.make());
      const open = () =>
        Effect.runPromise(
          Room.make({ writeDelay: 60_000, fileDelay: 60_000 }).pipe(
            Effect.provideService(FileStore, store),
            Effect.provideService(StateStore, state),
            Scope.provide(scope)
          )
        );
      const run = <A>(e: Effect.Effect<A, unknown>) => Effect.runPromise(e);
      const ada: Participant = {
        act: { login: "ada" },
        author: { user: "ada", name: "Ada", color: "#12a594", kind: "person" },
        canEdit: () => true,
      };
      const bot: Participant = { ...ada, act: { login: "ada", via: "their agent" }, author: { ...ada.author, kind: "agent" } };
      let room = await open();
      try {
        await run(room.create("index.html", "<body>\n<p>Home.</p>\n</body>\n", ada));
        await run(room.create(FIRST, page([], []), ada));
        // Ada's comment, on the second "Bring boots".
        const tables = new CommentTables(objectSql());
        const first = yText(room.doc, FIRST)!;
        const from = first.toString().lastIndexOf(QUOTE);
        const added = tables.run(
          { op: "add", page: FIRST, anchor: anchorToJSON(anchorOf(first, from, from + QUOTE.length)!), text: "Still flooded?", by: "ada" },
          fileNames(room.doc)
        );
        const thread = (added as { thread: Thread }).thread;
        const anchor = anchorFromJSON(thread.anchor!);
        // The tab: a replica on a connection of the room's, with the file's text as it found it.
        const tab = new Y.Doc();
        let online = true,
          conn = room.connect(ada, () => {})!;
        const sync = () => {
          Y.applyUpdate(tab, Y.encodeStateAsUpdate(room.doc, Y.encodeStateVector(tab)), "room");
          conn.receive(frame(Y.encodeStateAsUpdate(tab, Y.encodeStateVector(room.doc))));
          Y.applyUpdate(tab, Y.encodeStateAsUpdate(room.doc, Y.encodeStateVector(tab)), "room");
        };
        sync();
        let mine = yText(tab, FIRST)!;
        const move = async (from: string, to: string) => {
          if (!recreate) return run(room.move(from, to, ada));
          for (const p of room.paths().filter((p) => p == from || p.startsWith(`${from}/`))) {
            await run(room.create(to + p.slice(from.length), room.text(p)!, ada));
            await run(room.remove(p, ada));
          }
        };
        for (const [i, s] of plan.steps.entries()) {
          observe("reach", s.op);
          const before = plan.steps[i - 1]?.path ?? FIRST;
          if (s.move) await move(s.move.from, s.move.to);
          else if (s.op == "reuse" && s.reused && !plan.steps[i - 1]?.reused) await run(room.create(FIRST, OTHER, ada));
          else if (s.op == "agent") await run(new Workspace(room, bot).edit(before, [{ oldText: WEST, newText: `${s.note}\n${WEST}` }]));
          else if (s.op == "tab") tab.transact(() => mine.insert(mine.toString().lastIndexOf("</body>"), `${s.note}\n`));
          else if (s.op == "reopen") {
            await Effect.runPromise(Scope.close(scope, Exit.void));
            scope = Effect.runSync(Scope.make());
            room = await open();
            conn = room.connect(ada, () => {}, { epoch: room.epoch })!;
          }
          online = s.online;
          if (online) {
            sync();
            // (The window around the page follows a move: the tab is on the file where it is now.)
            mine = yText(tab, s.path) ?? mine;
          }
          const t = yText(room.doc, s.path);
          const r = t ? resolveAnchor(t, anchor) : null;
          const list = (p: string | null) => (tables.run({ op: "list", page: p }, fileNames(room.doc)) as { threads: Thread[] }).threads;
          observe(`step:${i}`, {
            text: t?.toString() ?? null,
            tab: mine.toString(),
            anchor: r?.kind == "found" ? { from: r.from, to: r.to, renewed: r.anchor != null } : null,
            page: list(null)[0]?.page ?? null,
            here: list(s.path).map((x) => x.id == thread.id),
            first: s.path == FIRST ? null : list(FIRST).length,
          });
        }
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }
    });

const stepsOf = (trace: readonly Observation[]) => trace.filter((o) => o.checkpoint.startsWith("step:"));

defineOracle<FileHistory, Plan, unknown[]>({
  id: "composition.file-ids",
  owns: ["document/model/content.ts", "document/room/room.ts", "document/api/comments.ts"],
  law: {
    id: LAW,
    statement:
      "A rename or a move of a file, or of the folder that holds it, changes only its path: its comment's thread is listed at its path now and nowhere else, the anchor's positions name the same characters (no fallback to the quote), what a tab typed off the network before the move reaches the file, and a new page at the path it left is another file.",
    authority: "document/model/content.ts, document/room/room.ts, document/api/comments.ts",
    limits: [
      "One file with one thread, and one tab: two files that trade places, and two tabs off the network, are not here.",
      "A room that lost its journal starts a new history from its files: tests/unit/document/file-ids.test.ts holds what stays then.",
      "The folder on a person's disk (the bridge) follows a move by its own laws (bridge.sync.follows-moves).",
    ],
  },
  arbitrary: Arbitrary.schema(FileHistorySchema),
  resolve: planOf,
  states: [...OPS],
  histories: {
    fixedSeeds: [5, 23],
    runs: 60,
    constructed: [
      {
        // The plan's demo: Original, Rename, Move.
        name: "rename-then-move",
        enters: ["rename", "into"],
        build: (): FileHistory => ({
          steps: [
            { op: "rename", n: 0 },
            { op: "into", n: 0 },
          ],
        }),
      },
      {
        name: "typed-off-the-network-before-every-move",
        enters: [...OPS],
        build: (): FileHistory => ({
          steps: [
            { op: "offline", n: 0 },
            { op: "tab", n: 0 },
            { op: "rename", n: 0 },
            { op: "agent", n: 0 },
            { op: "reuse", n: 0 },
            { op: "into", n: 1 },
            { op: "reopen", n: 0 },
            { op: "tab", n: 0 },
            { op: "folder", n: 0 },
            { op: "online", n: 0 },
            { op: "top", n: 0 },
            { op: "rename", n: 1 },
          ],
        }),
      },
    ],
  },
  model: (plan) =>
    plan.steps.map((s) => {
      const from = s.text.lastIndexOf(QUOTE);
      return {
        text: s.text,
        tab: s.tab,
        anchor: { from, to: from + QUOTE.length, renewed: false },
        page: s.path,
        here: [true],
        first: s.path == FIRST ? null : 0,
      };
    }),
  targets: [{ name: "real", kind: "real", drive: drive() }],
  check: (plan, trace, expected) => {
    const got = stepsOf(trace).map((o) => o.value);
    for (const [i, want] of expected.entries()) {
      const v = differs(LAW, `step:${i} (${plan.steps[i]!.op})`, got[i], want, "the file lost its text or its comment");
      if (v) return v;
    }
    return pass;
  },
  calibrations: [
    {
      name: "a-file-made-again-loses-them",
      law: LAW,
      difference: "the file lost its text or its comment",
      history: "rename-then-move",
      driver: drive(true),
    },
  ],
  determinism: true,
});
