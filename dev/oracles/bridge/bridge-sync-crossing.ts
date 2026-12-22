// A person's change in the document and an agent's change of the same file in its folder that cross
// (bridge/core/yjs-sync.ts): the bridge has two passes, the document's changes to the folder (writeRemoteTexts, 250 ms
// after the change, and at each flush: the end of an agent's turn, daemon-agents.ts) and the folder's changes to the
// document (applyDiskChanges, 80 ms after the watcher's word, or by the poll each second). Before, the first pass
// wrote the document's text over the file with no look at it: when it came first, the agent's change was gone from
// the folder and never reached the document. Each case here runs the real YjsDiskSync on a real folder, with a room
// and timers that the case holds. The same for a file that one of them removed while the other changed it: before,
// the pass that came first decided, and the document's pass removed the agent's changed file, the folder's pass the
// file with the person's new words. And for a new file of one name that both made, with other text: before, the pass
// that came first decided whose text stayed, and the other's was gone. And for a host that makes the document again
// while the folder has a new file that the bridge has not read: before, the bridge removed it. Not held here: two such files that cross in
// the room itself, before the bridge has both (Yjs keeps one). And for an agent's write while the bridge writes the
// file (bridge/core/write-over.ts): before, the bridge's write went over it. The cases spy on `node:fs/promises` to
// put the agent's write, or the folder's refusal, at one moment of the bridge's write. Imported by sync-laws.ts.
//
// Survivors: 120 of the 148 faults that gaps.ts plants in write-over.ts and reaches are caught (8 sites unreached).
//   - The macOS branch of the swap's loader (1): the tests run on macOS.
//   - The folder's ask (8): asked again, it gives the same answer, and the mount's answer is not used (each write asks);
//     a folder that can't be written yet is held by tests/unit/bridge/bridge-swap.test.ts; a swap that can't load
//     throws inside the ask and is caught as "no"; a text read with no encoding compares equal as text; the ask's
//     files are there for rm.
//   - "No swap from now on" after a refused swap (3): the next swap is refused again, and the write goes as before.
//   - A refused swap on a name that is gone, taken as refused (1): the rename then takes the free name, as link does.
//   - A swap back that the folder refuses (2): only a folder whose file system changes inside one write does that.
//   - A link refused for another reason than a taken name, taken as taken (1): no test folder refuses a link.
//   - `undefined` or the other boolean for an answer (8): a refused write and a written one end the same here (the
//     pass after reads the text it wrote).
//   - recover's own folder as a prefix with no "/" (1): one document's folder per case.
//   - recover's guards (4): a text the bridge has, put back, has the document's text go over it again; a rename takes
//     a free name as link does; after a rename nothing is beside the name, and after a swap something always is.

import { spyOn } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import { native } from "../../../bridge/core/write-over.ts";
import { YjsDiskSync } from "../../../bridge/core/yjs-sync.ts";
import { folders, dropFile, textAt } from "../../../document/model/content.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { settleTurns } from "./bridge-sync-net-checks.ts";
import {
  createVirtualWatcher,
  flushTurns,
  VirtualYjsRoom,
  withControlledTimers,
  withFetchStub,
  withTempDir,
  withVirtualWebSocket,
} from "./helpers.ts";

const WAS = "line one\nline two\nline three\n";
const AGENT = WAS.replace("line three", "line three AGENT");
const BOTH = `PERSON ${AGENT}`;
/** The agent's second change, and all three. */
const AGENT2 = AGENT.replace("line two", "line two MORE");
const MORE = `PERSON ${AGENT2}`;
/** The system's swap where the folder can't swap: it can't load, the folder refuses it, or it renames (FAT). */
const NO_SWAP = {
  none: null,
  refuses: () => -1,
  renames: (a: Buffer, b: Buffer) => (renameSync(a.toString().slice(0, -1), b.toString().slice(0, -1)), 0),
};
/**
 * The agent's moves around the bridge's write of a.md (write-over.ts): its text (null: it removes the file) "before"
 * the bridge's new text swaps with the file (`file`: or takes a free name), with the watcher's word unless `unseen`, and "after" (the name has the bridge's text);
 * `fails`: the folder refuses one time to give the text that swapped out.
 */
const AROUND: Record<string, { file?: string; before?: string | null; unseen?: boolean; after?: string | null; fails?: "read" }> = {
  before: { before: AGENT },
  "before-more": { before: AGENT2 },
  twice: { before: AGENT, after: AGENT2 },
  "removed-before": { before: null },
  "before-unseen": { before: AGENT, unseen: true },
  "removed-after": { before: AGENT, after: null },
  "makes-while": { file: "b.md", before: "The agent's new file.\n" },
  "makes-while-unseen": { file: "b.md", before: "The agent's new file.\n", unseen: true },
  "read-fails": { before: AGENT, fails: "read" },
};
const TWO_COPIES = {
  "a.md": WAS,
  "b.md": "The person's new file.\n",
  "b (agent copy).md": "An older copy.\n",
  "b (agent copy 2).md": "The agent's new file.\n",
};
/** A file that is not text, as the cases write it: its bytes. */
const bytesOf = (bytes: Uint8Array) => `bytes ${[...bytes].join(" ")}`;
const PNG_A = new Uint8Array([137, 80, 78, 71, 1]);
const PNG_P = new Uint8Array([137, 80, 78, 71, 2]);
const COPY = { "a.md": WAS, "b.md": "The person's new file.\n", "b (agent copy).md": "The agent's new file.\n" };

/**
 * `steps`, in order: "person" types in the document, "agent" writes the file in the folder ("unseen": with no word of
 * the watcher; "same": the text that the person's change makes; "more": that text with the agent's change too, and
 * no word of the watcher), "stop" and "start": the bridge goes, and mounts the folder again, "reset": the host makes
 * the document again from its files ("behind": from files that lack the person's change; "without": that lack a.md and
 * each file that is not text), "timer" lets the pass that
 * waits longest run, "timers" every pass that waits, until none does, "flush" is the bridge's flush. "removes": the
 * agent removes the file, "person-removes": the person does, in the document. "makes": the agent makes a new file
 * b.md ("makes-unseen": with no word of the watcher; "makes-same": with the person's text), "person-makes": the person
 * does, with another text; "-image" and "-plain": a file that is not text, pic.png and v1.2/LICENSE (no ending, in a folder with a dot).
 * AROUND's steps put the agent's moves in the bridge's write; "killed-out" and "killed-known": a stopped bridge's write
 * left a text beside a.md (the agent's, or the one the bridge saw), "unseen-more": the agent writes again,
 * "writes-after-the-look": the agent writes again just after the bridge looked at a.md. `files`: the
 * document's files and the folder's, afterwards (`folder`: the folder's, where they are not the same).
 */
const CASES = {
  "the-folders-pass-comes-first": { steps: ["agent", "person", "timers"], files: { "a.md": BOTH } },
  "the-documents-pass-comes-first": { steps: ["person", "agent", "timers"], files: { "a.md": BOTH } },
  // The agent writes the file while the bridge writes it (write-over.ts): after the bridge's look, before its new
  // text takes the name; once more after, over the bridge's text; in the document's pass or the folder's
  // (steady.e2e.ts, in three gates: the bridge's write went over the agent's).
  "the-agent-writes-while-the-documents-pass-writes": { steps: ["person", "before", "timers"], files: { "a.md": BOTH } },
  "the-agent-writes-while-the-folders-pass-writes": { steps: ["agent", "person", "before-more", "timers"], files: { "a.md": MORE } },
  "the-agent-writes-twice-while-the-bridge-writes": { steps: ["person", "twice", "timers"], files: { "a.md": MORE } },
  // (Its text came out of the name, and the name is gone when it goes back: it takes the free name.)
  "the-agent-writes-and-removes-the-file-while-the-bridge-writes": {
    steps: ["person", "removed-after", "timers"],
    files: { "a.md": BOTH },
  },
  "the-agent-removes-the-file-while-the-bridge-writes": {
    steps: ["person", "removed-before", "timers"],
    files: { "a.md": `PERSON ${WAS}` },
  },
  // The folder refuses to give the text that came out of the name: it waits beside it, and the next pass puts it back.
  "the-folder-refuses-the-text-that-came-out": { steps: ["person", "read-fails", "timers"], files: { "a.md": BOTH } },
  // A bridge stopped in a write (a kill): the next mount puts the agent's text that came out back, and removes a text
  // that the bridge has.
  "a-mount-after-a-kill-with-the-agents-text-out": { steps: ["stop", "killed-out", "start", "timers"], files: { "a.md": AGENT } },
  "a-mount-after-a-kill-with-the-bridges-text-out": {
    steps: ["person", "stop", "killed-known", "start", "timers"],
    files: { "a.md": `PERSON ${WAS}` },
  },
  // (A write while the bridge was stopped has the name: the agent's text that came out stays beside it.)
  "a-mount-after-a-kill-and-a-later-write": {
    steps: ["stop", "killed-out", "unseen-more", "start", "timers"],
    files: { "a.md": AGENT2 },
    folder: { "a.md": AGENT2, "a.md.offline": AGENT },
  },
  "a-mount-after-a-kill-and-a-write-as-the-mount-looks": {
    steps: ["stop", "killed-out", "writes-after-the-look", "start", "timers"],
    files: { "a.md": AGENT },
    folder: { "a.md": AGENT, "a.md.offline": AGENT2 },
  },
  // (The agent makes a file of the name while the bridge makes it: both stay, as when both made it.)
  "the-agent-makes-the-file-while-the-bridge-makes-it": { steps: ["person-makes", "makes-while", "timers"], files: COPY },
  "the-agent-makes-the-file-unseen-while-the-bridge-makes-it": { steps: ["person-makes", "makes-while-unseen", "timers"], files: COPY },
  // (The agent's write while the bridge writes, with no word of the watcher: the bridge's own pass asks for the next.)
  "the-agent-writes-unseen-while-the-documents-pass-writes": { steps: ["person", "before-unseen", "timers"], files: { "a.md": BOTH } },
  "a-flush-with-both-changes-waiting": { steps: ["agent", "person", "flush"], files: { "a.md": BOTH } },
  "the-documents-pass-comes-before-the-poll-has-seen-the-file": { steps: ["person", "unseen", "timers"], files: { "a.md": BOTH } },
  "two-changes-of-the-person-around-the-agents": {
    steps: ["person", "agent", "timer", "person", "timers"],
    files: { "a.md": `PERSON ${BOTH}` },
  },
  "the-same-change-by-both-and-the-documents-pass-first": { steps: ["person", "same", "timers"], files: { "a.md": `PERSON ${WAS}` } },
  "the-same-change-by-both-and-the-folders-pass-first": { steps: ["same", "person", "timers"], files: { "a.md": `PERSON ${WAS}` } },
  // A file that one removed and the other changed stays, with the change, whichever pass comes first.
  "the-agent-removes-the-file-that-the-person-changed-and-the-folders-pass-first": {
    steps: ["removes", "person", "timers"],
    files: { "a.md": `PERSON ${WAS}` },
  },
  "the-agent-removes-the-file-that-the-person-changed-and-the-documents-pass-first": {
    steps: ["person", "removes", "timers"],
    files: { "a.md": `PERSON ${WAS}` },
  },
  "the-agent-removes-the-file-that-the-person-changed-and-a-flush": {
    steps: ["removes", "person", "flush"],
    files: { "a.md": `PERSON ${WAS}` },
  },
  "the-person-removes-the-file-that-the-agent-changed-and-the-folders-pass-first": {
    steps: ["agent", "person-removes", "timers"],
    files: { "a.md": AGENT },
  },
  "the-person-removes-the-file-that-the-agent-changed-and-the-documents-pass-first": {
    steps: ["person-removes", "agent", "timers"],
    files: { "a.md": AGENT },
  },
  // A mount merges what the folder changed while the bridge was away, as the live passes do.
  "a-mount-after-both-changed-the-file": { steps: ["stop", "person", "unseen", "start"], files: { "a.md": BOTH } },
  "a-mount-after-both-made-one-change-and-the-agent-one-more": { steps: ["stop", "person", "more", "start"], files: { "a.md": BOTH } },
  // The host loses its state and makes the document again from its files, which have the agent's change: once.
  "the-host-starts-again-after-the-agents-change-reached-it": {
    steps: ["person", "timers", "more", "flush", "reset", "timers", "flush"],
    files: { "a.md": BOTH },
  },
  // The host loses its state and makes the document again from files that lack the person's change. The bridge only
  // wrote her change to the folder: it is not the folder's own, and the bridge does not put it back as if it were.
  "the-host-starts-again-from-files-without-the-persons-change": {
    steps: ["person", "timers", "behind", "timers", "flush"],
    files: { "a.md": WAS },
  },
  // Both make a file of one name, with other text: the document's keeps the name, the folder's goes beside it.
  "both-make-a-file-of-one-name-and-the-documents-pass-first": { steps: ["person-makes", "makes", "timers"], files: COPY },
  "both-make-a-file-of-one-name-and-the-folders-pass-first": { steps: ["makes", "person-makes", "timers"], files: COPY },
  "both-make-a-file-of-one-name-and-a-flush-before-the-watchers-word": {
    steps: ["person-makes", "makes-unseen", "flush", "timers"],
    files: COPY,
  },
  // (The copy's name is taken, in the document only or in the folder only: the next one. A file in a folder with a dot in its name.)
  "both-make-a-file-of-one-name-and-the-document-has-its-copys-name": {
    steps: ["makes", "copy-there", "person-makes", "timers"],
    files: TWO_COPIES,
  },
  "both-make-a-file-of-one-name-and-the-folder-has-its-copys-name": {
    steps: ["copy-unseen", "makes", "person-makes", "timers", "flush"],
    files: TWO_COPIES,
  },
  "both-make-a-file-of-one-name-in-a-folder": {
    steps: ["person-makes-deep", "makes-deep", "timers"],
    files: { "a.md": WAS, "v1.2/b.md": "The person's new file.\n", "v1.2/b (agent copy).md": "The agent's new file.\n" },
  },
  // The same for a file that is not text: an image, and a file with no ending.
  "both-make-an-image-of-one-name": {
    steps: ["makes-image", "person-makes-image", "timers"],
    files: { "a.md": WAS, "pic.png": bytesOf(PNG_P), "pic (agent copy).png": bytesOf(PNG_A) },
  },
  "both-make-an-image-of-one-name-with-no-word-of-the-watcher": {
    steps: ["makes-image-unseen", "person-makes-image", "timers"],
    files: { "a.md": WAS, "pic.png": bytesOf(PNG_P), "pic (agent copy).png": bytesOf(PNG_A) },
  },
  "both-make-a-file-with-no-ending": {
    steps: ["makes-plain", "person-makes-plain", "timers"],
    files: { "a.md": WAS, "v1.2/LICENSE": bytesOf(PNG_P), "v1.2/LICENSE (agent copy)": bytesOf(PNG_A) },
  },
  "both-make-an-image-of-one-name-with-the-same-bytes": {
    steps: ["makes-image-same", "person-makes-image", "timers"],
    files: { "a.md": WAS, "pic.png": bytesOf(PNG_P) },
  },
  // (The person's is text and the agent's is not, and the document's pass comes first.)
  "the-person-makes-a-text-and-the-agent-bytes-of-one-name": {
    steps: ["person-makes", "makes-bytes", "timers"],
    files: { "a.md": WAS, "b.md": "The person's new file.\n", "b (agent copy).md": bytesOf(PNG_A) },
  },
  // (Erga does not take the folder's bytes: nothing moves, and nothing is said. When it takes them, both stay.)
  "both-make-an-image-of-one-name-and-erga-refuses-the-upload": {
    steps: ["upload-fails", "makes-image", "person-makes-image", "timers"],
    files: { "a.md": WAS, "pic.png": bytesOf(PNG_P) },
    folder: { "a.md": WAS, "pic.png": bytesOf(PNG_A) },
  },
  "both-make-an-image-of-one-name-and-erga-takes-the-upload-later": {
    steps: ["upload-fails", "makes-image", "person-makes-image", "timers", "upload-works", "flush", "timers"],
    files: { "a.md": WAS, "pic.png": bytesOf(PNG_P), "pic (agent copy).png": bytesOf(PNG_A) },
  },
  "the-agent-makes-an-image-alone": { steps: ["makes-image", "timers"], files: { "a.md": WAS, "pic.png": bytesOf(PNG_A) } },
  "the-person-makes-an-image-alone": { steps: ["person-makes-image", "timers"], files: { "a.md": WAS, "pic.png": bytesOf(PNG_P) } },
  "both-make-a-file-of-one-name-with-one-text": {
    steps: ["person-makes", "makes-same", "timers"],
    files: { "a.md": WAS, "b.md": "The person's new file.\n" },
  },
  // The host loses its history while the agent's new file is in the folder and the bridge has not read it yet.
  "the-host-starts-again-before-the-bridge-read-the-agents-new-file": {
    steps: ["makes-unseen", "reset", "timers", "flush"],
    files: { "a.md": WAS, "b.md": "The agent's new file.\n" },
  },
  "the-host-starts-again-before-the-pass-for-the-agents-new-file": {
    steps: ["makes", "reset", "timers", "flush"],
    files: { "a.md": WAS, "b.md": "The agent's new file.\n" },
  },
  "the-host-starts-again-before-the-bridge-read-the-agents-new-image": {
    steps: ["makes-image-unseen", "reset", "timers"],
    files: { "a.md": WAS, "pic.png": bytesOf(PNG_A) },
  },
  // That host's files lack a file that the bridge had synced: it goes from the folder, unless the agent changed it.
  "the-host-starts-again-without-the-files": { steps: ["makes-image", "timers", "without", "timers", "flush"], files: {} },
  "the-host-starts-again-without-the-file-that-the-agent-changed": {
    steps: ["unseen", "without", "timers", "flush"],
    files: { "a.md": AGENT },
  },
  "the-agent-removes-the-file-alone": { steps: ["removes", "timers"], files: {} },
  "the-person-removes-the-file-alone": { steps: ["person-removes", "timers"], files: {} },
  "the-agent-makes-a-file-alone": { steps: ["makes", "timers"], files: { "a.md": WAS, "b.md": "The agent's new file.\n" } },
  "the-person-makes-a-file-alone": { steps: ["person-makes", "timers"], files: { "a.md": WAS, "b.md": "The person's new file.\n" } },
  // Where the folder can't swap (write-over.ts): the bridge writes as before the swap, and each pass's change gets
  // through; a kill's text goes back. The same where the swap worked at the mount and stops (another file system).
  ...Object.fromEntries(
    (["none", "refuses", "renames"] as const).flatMap((swap) => [
      [`with-${swap}-swap-the-documents-pass-comes-first`, { swap, steps: ["person", "agent", "timers"], files: { "a.md": BOTH } }],
      [`with-${swap}-swap-the-folders-pass-comes-first`, { swap, steps: ["agent", "person", "timers"], files: { "a.md": BOTH } }],
      [
        `with-${swap}-swap-the-person-makes-a-file`,
        { swap, steps: ["person-makes", "timers"], files: { "a.md": WAS, "b.md": "The person's new file.\n" } },
      ],
      [
        `with-${swap}-swap-a-kill-left-the-agents-text`,
        { swap, steps: ["stop", "killed-out", "start", "timers"], files: { "a.md": AGENT } },
      ],
      [
        `with-${swap}-swap-a-kill-left-the-agents-text-and-no-file`,
        { swap, steps: ["stop", "killed-gone", "start", "timers"], files: { "a.md": AGENT } },
      ],
      [
        `with-${swap}-swap-a-kill-and-a-later-write`,
        {
          swap,
          steps: ["stop", "killed-out", "unseen-more", "start", "timers"],
          files: { "a.md": AGENT2 },
          folder: { "a.md": AGENT2, "a.md.offline": AGENT },
        },
      ],
      [
        `with-a-swap-that-${swap}-after-the-mount`,
        { steps: [`swap-${swap}`, "person", "timers", "person", "timers"], files: { "a.md": `PERSON PERSON ${WAS}` } },
      ],
    ])
  ),
  "a-mount-after-a-kill-left-the-agents-text-and-no-file": { steps: ["stop", "killed-gone", "start", "timers"], files: { "a.md": AGENT } },
  "the-person-alone": { steps: ["person", "timers"], files: { "a.md": `PERSON ${WAS}` } },
  "the-agent-alone": { steps: ["agent", "timers"], files: { "a.md": AGENT } },
} as const;
type Name = keyof typeof CASES;
const NAMES = Object.keys(CASES) as Name[];
type Files = Record<string, string>;
/** `told`: what the bridge told the agent's pane of (the kinds of its problems). */
type Seen = { document: Files; folder: Files; emptyFolder: boolean; told: string[] };

function drive(name: Name): Promise<Seen> {
  return withTempDir("erga-sync-crossing-", async (home) => {
    const dir = join(home, "docs");
    const room = new VirtualYjsRoom("doc-crossing");
    room.setText("a.md", WAS);
    // (Two files more: the bridge refuses to delete more than half of a document's files in one pass.)
    for (const other of ["y.md", "z.md"]) room.setText(other, "Another file.\n");
    // (And a folder with no file in it, inside another: each mount makes it in the agent's folder, also when it is there.)
    room.doc.transact(() => folders(room.doc).set("kept/deep", true));
    return withControlledTimers((timers) =>
      withFetchStub(
        (input, init) => room.handleFetch(input, init),
        () =>
          withVirtualWebSocket({ onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) }, async () => {
            const watcher = createVirtualWatcher();
            const told: string[] = [];
            const mount = () =>
              new YjsDiskSync({
                origin: "https://erga.example.com",
                docId: "doc-crossing",
                dir,
                base: join(home, "base"),
                token: async () => "tok",
                watch: watcher.watch,
                onProblem: (p) => told.push(p.kind),
              });
            let sync = mount();
            const restores: (() => void)[] = [];
            // (The system's swap as the case has it: none (it can't load), one the folder refuses, one that renames.)
            const { swap } = CASES[name] as { swap?: keyof typeof NO_SWAP };
            if (swap) native.exchange = NO_SWAP[swap];
            restores.push(() => (native.exchange = undefined));
            // (FAT has no hard links either.)
            if (swap == "renames") {
              const links = spyOn(fsp, "link").mockRejectedValue(Object.assign(new Error("ENOTSUP: no links here"), { code: "ENOTSUP" }));
              restores.push(() => links.mockRestore());
            }
            const settled = async (work: Promise<void>, label: string) => {
              const r = await settleTurns(work, label);
              if ("error" in r) throw r.error;
            };
            try {
              await settled(sync.start(), "start");
              await settled(sync.flush(), "first flush");
              // (Each pass is a piece of work in the sync's one queue: a case waits for the queue, never for a time.)
              const idle = () => (sync as unknown as { queue: Promise<void> }).queue;
              for (const step of CASES[name].steps) {
                if (step == "person") room.doc.transact(() => textAt(room.doc, "a.md")!.insert(0, "PERSON "), "server");
                else if (step in AROUND) {
                  const { file: name = "a.md", before, unseen, after, fails } = AROUND[step]!;
                  const file = join(dir, name);
                  const beside = (path: unknown) => String(path).startsWith(`${file}.`) && String(path).endsWith(".new.tmp");
                  const { writeFile, readFile } = fsp;
                  const writes = spyOn(fsp, "writeFile").mockImplementation(async (path, data, ...rest) => {
                    await writeFile(path, data, ...rest);
                    if (!beside(path)) return;
                    writes.mockRestore();
                    if (before === null) rmSync(file);
                    else if (before) writeFileSync(file, before);
                    if (before !== undefined && !unseen) watcher.emit("change", name);
                  });
                  const reads = spyOn(fsp, "readFile").mockImplementation((async (path: string, ...rest: []) => {
                    if (!beside(path)) return readFile(path, ...rest);
                    reads.mockRestore();
                    if (after === null) rmSync(file);
                    else if (after) writeFileSync(file, after);
                    if (fails) throw Object.assign(new Error("EIO: the folder refuses the read"), { code: "EIO" });
                    return readFile(path, ...rest);
                  }) as typeof readFile);
                  restores.push(
                    () => writes.mockRestore(),
                    () => reads.mockRestore()
                  );
                } else if (step.startsWith("swap-")) native.exchange = NO_SWAP[step.slice(5) as keyof typeof NO_SWAP];
                else if (step == "killed-out" || step == "killed-known" || step == "killed-gone") {
                  // (Killed after the swap: the name has the bridge's new text, which is the document's; or none.)
                  if (step == "killed-gone") rmSync(join(dir, "a.md"));
                  else writeFileSync(join(dir, "a.md"), step == "killed-out" ? WAS : `PERSON ${WAS}`);
                  writeFileSync(join(dir, "a.md.4242.new.tmp"), step == "killed-known" ? WAS : AGENT);
                } else if (step == "unseen-more") {
                  writeFileSync(join(dir, "a.md"), AGENT2);
                } else if (step == "writes-after-the-look") {
                  // (The agent writes a.md again right after the next mount looked at it.)
                  const { readFile } = fsp;
                  const looks = spyOn(fsp, "readFile").mockImplementation((async (path: string, ...rest: []) => {
                    const read = await readFile(path, ...rest);
                    if (path != join(dir, "a.md")) return read;
                    looks.mockRestore();
                    writeFileSync(path, AGENT2);
                    return read;
                  }) as typeof readFile);
                  restores.push(() => looks.mockRestore());
                } else if (step == "person-removes") room.doc.transact(() => dropFile(room.doc, "a.md"), "server");
                else if (step == "person-makes") room.setText("b.md", "The person's new file.\n");
                else if (step == "person-makes-deep") room.setText("v1.2/b.md", "The person's new file.\n");
                else if (step == "person-makes-image") room.setAsset("pic.png", PNG_P);
                else if (step == "makes-bytes") {
                  writeFileSync(join(dir, "b.md"), PNG_A);
                  watcher.emit("rename", "b.md");
                } else if (step == "upload-fails" || step == "upload-works") room.uploadStatus = step == "upload-fails" ? 500 : 200;
                else if (step == "person-makes-plain") room.setAsset("v1.2/LICENSE", PNG_P);
                else if (step.startsWith("makes-image") || step == "makes-plain") {
                  const name = step == "makes-plain" ? "v1.2/LICENSE" : "pic.png";
                  mkdirSync(join(dir, "v1.2"), { recursive: true });
                  writeFileSync(join(dir, name), step == "makes-image-same" ? PNG_P : PNG_A);
                  if (step != "makes-image-unseen") watcher.emit("rename", name);
                } else if (step == "copy-there") room.setText("b (agent copy).md", "An older copy.\n");
                else if (step == "copy-unseen") writeFileSync(join(dir, "b (agent copy).md"), "An older copy.\n");
                else if (step == "makes-deep") {
                  mkdirSync(join(dir, "v1.2"), { recursive: true });
                  writeFileSync(join(dir, "v1.2/b.md"), "The agent's new file.\n");
                  watcher.emit("rename", "v1.2/b.md");
                } else if (step == "removes") {
                  rmSync(join(dir, "a.md"));
                  watcher.emit("rename", "a.md");
                } else if (step.startsWith("makes")) {
                  writeFileSync(join(dir, "b.md"), step == "makes-same" ? "The person's new file.\n" : "The agent's new file.\n");
                  if (step != "makes-unseen") watcher.emit("rename", "b.md");
                } else if (step == "flush") await settled(sync.flush(), "flush");
                else if (step == "stop") await sync.stop();
                else if (step == "reset" || step == "behind" || step == "without") {
                  const { "a.md": a, ...rest } = room.snapshotTexts();
                  room.resetEpoch("ep-2", step == "without" ? rest : { ...rest, "a.md": step == "behind" ? WAS : a });
                  if (step == "without") room.binaryFiles.clear();
                  for (const [f, bytes] of room.binaryFiles) room.setAsset(f, bytes);
                  await flushTurns(8);
                } else if (step == "start") await settled((sync = mount()).start(), "mount");
                else if (step == "timer" || step == "timers") {
                  // (A pass for a file that is not text waits for no timer: it is in the queue at once.)
                  await settled(idle(), "the queue");
                  for (let n = step == "timer" ? 1 : 20; n > 0 && timers.fireNext(); n--) await settled(idle(), "a pass");
                } else {
                  writeFileSync(join(dir, "a.md"), step == "same" ? `PERSON ${WAS}` : step == "more" ? BOTH : AGENT);
                  if (step == "agent" || step == "same") watcher.emit("change", "a.md");
                }
              }
              await settled(idle(), "the last pass");
              // (A file whose bytes are no text reads as its bytes.)
              const read = (f: string) => {
                const raw = readFileSync(join(dir, f));
                return Buffer.from(raw.toString("utf8")).equals(raw) ? raw.toString("utf8") : bytesOf(new Uint8Array(raw));
              };
              const folder = (readdirSync(dir, { recursive: true }) as string[])
                .filter((f) => /^(a|b|v1\.2\/b|pic|v1\.2\/LICENSE)([. ]|$)/.test(f) && statSync(join(dir, f)).isFile())
                .sort()
                .map((f) => [f.replace(/\.offline-.*$/, ".offline"), read(f)]);
              const { "y.md": _y, "z.md": _z, ...texts } = room.snapshotTexts();
              const document = { ...texts, ...Object.fromEntries([...room.binaryFiles].map(([f, b]) => [f, bytesOf(b)])) };
              return { document, folder: Object.fromEntries(folder), emptyFolder: existsSync(join(dir, "kept/deep")), told };
            } finally {
              for (const restore of restores) restore();
              await sync.stop();
            }
          })
      )
    );
  });
}

defineOracle<{ name: Name }, { name: Name }, Seen>({
  id: "bridge.sync.crossing-changes",
  owns: ["bridge/core/yjs-sync.ts", "bridge/core/write-over.ts"],
  law: {
    id: "bridge.sync.crossing-changes-keep-both",
    statement:
      "A person's change in the document and an agent's change of the same file in its folder, at other lines, are both in the document and in the folder afterwards, whichever of the bridge's two passes comes first, with the watcher's word or with none, and at a flush with both waiting. A file that one of them removed and the other changed stays in both, with the change. A new file of one name that both made, with other text, is two files in both: the document's under the name, the folder's beside it as \"<name> (agent copy).<ext>\", also for a file that is not text, and the agent's pane is told. A mount of the folder, and a host that makes the document again from its files, have a change of both one time; that host gets from the bridge the folder's own changes only, and a new file in the folder that the bridge had not read then stays and reaches the document. An agent's write while the bridge writes the file, at any moment of it, is kept as for a crossing, and a later write over the bridge's text wins; a text that came out of the name and that the folder refuses to give, or that a kill left beside it, goes back at the next pass or mount, and when a later write has the name it stays beside it as a kept file.",
    authority: "bridge/core/yjs-sync.ts",
  },
  arbitrary: Arbitrary.schema(Schema.Struct({ name: Schema.Literals(NAMES) })),
  histories: { fixedSeeds: [0], runs: 4, fixed: NAMES.map((name) => ({ name, history: { name } })) },
  targets: [{ name: "real", kind: "real", drive: async (h, observe) => observe("settled", await drive(h.name)) }],
  model: (h) => {
    const { files, folder }: { files: Files; folder?: Files } = CASES[h.name];
    // (One word to the agent's pane for each copy that the bridge made.)
    const copies = Object.entries(files).filter(([name, its]) => name.includes("(agent copy") && its != "An older copy.\n");
    return { document: files, folder: folder ?? files, emptyFolder: true, told: copies.map(() => "kept_both") };
  },
  check: (_p, trace, expected) =>
    differs("bridge.sync.crossing-changes-keep-both", "settled", trace.find((o) => o.checkpoint === "settled")?.value, expected) ?? pass,
});
