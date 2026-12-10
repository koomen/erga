// A person's change in the document and an agent's change of the same file in its folder that cross
// (bridge/core/yjs-sync.ts): the bridge has two passes, the document's changes to the folder (writeRemoteTexts, 250 ms
// after the change, and at each flush: the end of an agent's turn, daemon.ts) and the folder's changes to the
// document (applyDiskChanges, 80 ms after the watcher's word, or by the poll each second). Before, the first pass
// wrote the document's text over the file with no look at it: when it came first, the agent's change was gone from
// the folder and never reached the document. Each case here runs the real YjsDiskSync on a real folder, with a room
// and timers that the case holds. The same for a file that one of them removed while the other changed it: before,
// the pass that came first decided, and the document's pass removed the agent's changed file, the folder's pass the
// file with the person's new words. And for a new file of one name that both made, with other text: before, the pass
// that came first decided whose text stayed, and the other's was gone. And for a host that makes the document again
// while the folder has a new file that the bridge has not read: before, the bridge removed it. Not held here: two such files that cross in
// the room itself, before the bridge has both (Yjs keeps one). Imported by bridge-sync.oracle.test.ts.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import { YjsDiskSync } from "../../../bridge/core/yjs-sync.ts";
import { files, folders } from "../../../document/model/content.ts";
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
 * does, with another text; "-image" and "-plain": a file that is not text, pic.png and v1.2/LICENSE (no ending, in a folder with a dot). `files`: the
 * document's files and the folder's, afterwards (`folder`: the folder's, where they are not the same).
 */
const CASES = {
  "the-folders-pass-comes-first": { steps: ["agent", "person", "timers"], files: { "a.md": BOTH } },
  "the-documents-pass-comes-first": { steps: ["person", "agent", "timers"], files: { "a.md": BOTH } },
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
                if (step == "person") room.doc.transact(() => files(room.doc).get("a.md")!.insert(0, "PERSON "), "server");
                else if (step == "person-removes") room.doc.transact(() => files(room.doc).delete("a.md"), "server");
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
              await sync.stop();
            }
          })
      )
    );
  });
}

defineOracle<{ name: Name }, { name: Name }, Seen>({
  id: "bridge.sync.crossing-changes",
  owns: ["bridge/core/yjs-sync.ts"],
  law: {
    id: "bridge.sync.crossing-changes-keep-both",
    statement:
      "A person's change in the document and an agent's change of the same file in its folder, at other lines, are both in the document and in the folder afterwards, whichever of the bridge's two passes comes first, with the watcher's word or with none, and at a flush with both waiting. A file that one of them removed and the other changed stays in both, with the change. A new file of one name that both made, with other text, is two files in both: the document's under the name, the folder's beside it as \"<name> (agent copy).<ext>\", also for a file that is not text, and the agent's pane is told. A mount of the folder, and a host that makes the document again from its files, have a change of both one time; that host gets from the bridge the folder's own changes only, and a new file in the folder that the bridge had not read then stays and reaches the document.",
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
