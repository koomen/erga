// The folder follows the document's moves (bridge/core/yjs-sync.ts, followMoves; bridge/core/sync-record.ts).
//
// Law (`bridge.sync.follows-moves`): when the document renames or moves a file, the folder's file goes to the new path
// as it is. What an agent wrote to it that the document has not yet goes with it, and is merged with the page's edit
// at the new path: nothing is kept aside, the file's bytes are not fetched again, and the document still holds the
// same file (its id). The same holds for a move that the document made while the bridge was stopped: the next mount
// follows it.
//
// The reason for the law (AGENTS.md, 6): without it a rename on the page while an agent works in the folder loses the
// agent's unsynced lines (the old path goes as "deleted by the document"), or keeps them aside where nobody looks.

import { Arbitrary, Schema } from "effect";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { walk } from "../../../bridge/core/folder-files.ts";
import { YjsDiskSync } from "../../../bridge/core/yjs-sync.ts";
import { applyChanges, idAt, movePath, textAt } from "../../../document/model/content.ts";
import { ChangeSet } from "@codemirror/state";
import { defineOracle, differs, pass } from "../index.ts";
import { settleTurns } from "./bridge-sync-net-checks.ts";
import { createVirtualWatcher, flushTurns, VirtualYjsRoom, withFetchStub, withTempDir, withVirtualWebSocket } from "./helpers.ts";

const LAW = "bridge.sync.follows-moves";
const NOTES = "notes.md";
const PIC = "pic.png";
const START = "one\ntwo\n";
/** The file that takes the text file's path (made before it: the folder's record has it first). */
const DRAFT = "draft.md";
/** And the one that takes that file's path in turn (made after the text file). */
const LATER = "later.md";

const MoveSchema = Schema.Struct({
  /** Where the document moves the text file. */
  to: Schema.Literals(["renamed.md", "docs/notes.md", "deep/er/notes.md"]),
  /** An agent wrote a line to the file, and the bridge has not sent it yet. */
  local: Schema.Boolean,
  /** The page types a line in the file as it moves it. */
  remote: Schema.Boolean,
  /** The image moves too. */
  image: Schema.Boolean,
  /** The bridge is stopped while the document moves the files: the next mount follows. */
  stopped: Schema.Boolean,
  /** Another file takes the path that the text file left, and a third one that file's, in the same change. */
  chain: Schema.Boolean,
  /** The text file is one that the folder got while the bridge was stopped: a mount takes it into the document. */
  adopted: Schema.Boolean,
});
type Move = typeof MoveSchema.Type;

const settled = async <A>(p: Promise<A>, label: string): Promise<void> => {
  const r = await settleTurns(p, label);
  if ("error" in r) throw r.error;
};

async function drive(h: Move, observe: (checkpoint: string, value: unknown) => void): Promise<void> {
  await withTempDir("erga-sync-moves-", async (home) => {
    const dir = join(home, "docs");
    const base = join(home, "base");
    const room = new VirtualYjsRoom("doc-1");
    room.setText("index.html", "<p>Home</p>");
    room.setText(DRAFT, "draft\n");
    if (!h.adopted) room.setText(NOTES, START);
    room.setText(LATER, "later\n");
    room.setAsset(PIC, new Uint8Array([137, 80, 78, 71, 1, 2, 3]));
    const picTo = h.image ? "img/pic.png" : PIC;
    const mount = () =>
      new YjsDiskSync({
        origin: "https://erga.example.com",
        docId: "doc-1",
        dir,
        base,
        token: async () => "tok",
        watch: createVirtualWatcher().watch,
      });
    /** The document's change: the moves, and the page's line at the top of the file. */
    const change = () => {
      room.doc.transact(() => {
        movePath(room.doc, NOTES, h.to);
        if (h.chain) {
          movePath(room.doc, DRAFT, NOTES);
          movePath(room.doc, LATER, DRAFT);
        }
        if (h.image) movePath(room.doc, PIC, picTo);
        if (h.remote) applyChanges(textAt(room.doc, h.to)!, ChangeSet.of({ from: 0, insert: "page\n" }, START.length));
      }, "server");
      if (h.image) {
        room.binaryFiles.set(picTo, room.binaryFiles.get(PIC)!);
        room.binaryFiles.delete(PIC);
      }
    };
    await withFetchStub(
      (input, init) => room.handleFetch(input, init),
      () =>
        withVirtualWebSocket({ onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) }, async () => {
          let sync = mount();
          try {
            await settled(sync.start(), "start");
            await settled(sync.flush(), "first flush");
            if (h.adopted) {
              // An agent made the file while the bridge was stopped: the next mount takes it into the document.
              await sync.stop();
              writeFileSync(join(dir, NOTES), START);
              sync = mount();
              await settled(sync.start(), "mount with the new file");
            }
            for (let i = 0; i < 3 && idAt(room.doc, NOTES) == null; i++) {
              await flushTurns(6);
              await settled(sync.flush(), "sent");
            }
            const ids = [NOTES, PIC, DRAFT, LATER].map((p) => idAt(room.doc, p));
            const fetched = room.httpLog.filter((r) => r.method == "GET" && r.path.startsWith("/doc/")).length;
            if (h.stopped) await sync.stop();
            // (Unsent: the watcher is the oracle's own, and says nothing of this write.)
            if (h.local) writeFileSync(join(dir, NOTES), `${START}agent\n`);
            // (And one to the file that takes its path: it goes with that file, when its turn to move comes.)
            if (h.local && h.chain) writeFileSync(join(dir, DRAFT), "draft\nagent too\n");
            change();
            if (h.stopped) {
              sync = mount();
              await settled(sync.start(), "remount");
            }
            for (let i = 0; i < 3; i++) {
              await flushTurns(6);
              await settled(sync.flush(), "flush");
            }
            const read = (rel: string) => (existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), "utf8") : null);
            observe("result", {
              folder: (await walk(dir, true)).sort(),
              document: sync.paths(),
              text: [read(h.to), room.snapshotTexts()[h.to] ?? null],
              sameFiles: [
                ids[0] != null && idAt(room.doc, h.to) == ids[0],
                idAt(room.doc, picTo) == ids[1],
                idAt(room.doc, h.chain ? NOTES : DRAFT) == ids[2],
                idAt(room.doc, h.chain ? DRAFT : LATER) == ids[3],
              ],
              chained: [
                read(h.chain ? NOTES : DRAFT),
                room.snapshotTexts()[h.chain ? NOTES : DRAFT] ?? null,
                read(h.chain ? DRAFT : LATER),
              ],
              image: existsSync(join(dir, picTo)) ? [...readFileSync(join(dir, picTo))] : null,
              fetchedAgain: room.httpLog.filter((r) => r.method == "GET" && r.path.startsWith("/doc/")).length - fetched,
              kept: sync.kept,
            });
          } finally {
            await sync.stop();
          }
        })
    );
  });
}

defineOracle<Move, Move, unknown>({
  id: "bridge-sync-follows-moves",
  owns: ["bridge/core/yjs-sync.ts", "bridge/core/sync-record.ts"],
  law: {
    id: LAW,
    statement:
      "When the document renames or moves a file, the folder's file goes to the new path as it is: an agent's unsent line goes with it and is merged with the page's edit there, nothing is kept aside, a file that isn't text is not fetched again, and the document holds the same files. A move made while the bridge was stopped is followed at the next mount.",
    authority: "bridge/core/yjs-sync.ts",
    limits: [
      "A text file and an image, each to a free path, and a file that takes the path the text file left: a move onto a path that the folder has a file at, and two files that trade places, are merged by the paths' passes (bridge-sync-crossing.ts).",
      "A pass over the folder that was waiting when the document's move came runs before the move is followed: a file that the folder changed in that moment is made again at the path it left, beside the moved one.",
      "A file renamed in the folder is a delete and a new file: the laws of the folder's pass hold it.",
    ],
  },
  arbitrary: Arbitrary.schema(MoveSchema),
  states: ["live", "stopped", "local", "remote", "image", "chain", "adopted"],
  histories: {
    fixedSeeds: [3],
    runs: 12,
    constructed: [
      {
        name: "an-agents-line-goes-with-a-rename",
        enters: ["live", "local", "remote"],
        build: (): Move => ({ to: "renamed.md", local: true, remote: true, image: false, stopped: false, chain: false, adopted: false }),
      },
      {
        name: "moved-into-folders-while-stopped",
        enters: ["stopped", "local", "remote", "image"],
        build: (): Move => ({
          to: "deep/er/notes.md",
          local: true,
          remote: true,
          image: true,
          stopped: true,
          chain: false,
          adopted: false,
        }),
      },
      {
        // The folder's file at a path must leave before the next one can take it: a pass for each.
        name: "another-file-takes-the-path-it-left",
        enters: ["live", "local", "chain"],
        build: (): Move => ({ to: "docs/notes.md", local: true, remote: false, image: false, stopped: false, chain: true, adopted: false }),
      },
      {
        // The record of where each file is has the files that the mount took from the folder.
        name: "the-folders-own-file-moves-too",
        enters: ["live", "local", "remote", "adopted"],
        build: (): Move => ({ to: "renamed.md", local: true, remote: true, image: false, stopped: false, chain: false, adopted: true }),
      },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        observe("reach", h.stopped ? "stopped" : "live");
        for (const k of ["local", "remote", "image", "chain", "adopted"] as const) if (h[k]) observe("reach", k);
        await drive(h, observe);
      },
    },
  ],
  model: (h) => {
    const text = `${h.remote ? "page\n" : ""}${START}${h.local ? "agent\n" : ""}`;
    const draft = h.local && h.chain ? "draft\nagent too\n" : "draft\n";
    const files = ["index.html", h.to, h.image ? "img/pic.png" : PIC, DRAFT, h.chain ? NOTES : LATER].sort();
    return {
      folder: files,
      document: files,
      text: [text, text],
      sameFiles: [true, true, true, true],
      chained: [draft, draft, "later\n"],
      image: [137, 80, 78, 71, 1, 2, 3],
      fetchedAgain: 0,
      kept: [],
    };
  },
  check: (_h, trace, expected) => differs(LAW, "result", trace.find((o) => o.checkpoint === "result")?.value, expected) ?? pass,
  determinism: false,
  calibrations: [
    {
      name: "rejects-an-agents-line-lost-in-a-move",
      law: LAW,
      history: "an-agents-line-goes-with-a-rename",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as object), text: [`page\n${START}`, `page\n${START}`] } } : o
        ),
    },
  ],
});
