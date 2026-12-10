// A person's change in the document and an agent's change of the same file in its folder that cross
// (bridge/core/yjs-sync.ts): the bridge has two passes, the document's changes to the folder (writeRemoteTexts, 250 ms
// after the change, and at each flush: the end of an agent's turn, daemon.ts) and the folder's changes to the
// document (applyDiskChanges, 80 ms after the watcher's word, or by the poll each second). Before, the first pass
// wrote the document's text over the file with no look at it: when it came first, the agent's change was gone from
// the folder and never reached the document. Each case here runs the real YjsDiskSync on a real folder, with a room
// and timers that the case holds. Imported by bridge-sync.oracle.test.ts.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import { YjsDiskSync } from "../../../bridge/core/yjs-sync.ts";
import { files } from "../../../document/model/content.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { settleTurns } from "./bridge-sync-net-checks.ts";
import { createVirtualWatcher, VirtualYjsRoom, withControlledTimers, withFetchStub, withTempDir, withVirtualWebSocket } from "./helpers.ts";

const WAS = "line one\nline two\nline three\n";
const AGENT = WAS.replace("line three", "line three AGENT");
const BOTH = `PERSON ${AGENT}`;

/**
 * `steps`, in order: "person" types in the document, "agent" writes the file in the folder ("unseen": with no word of
 * the watcher; "same": the text that the person's change makes), "timer" lets the pass that waits longest run,
 * "timers" every pass that waits, until none does, "flush" is the bridge's flush.
 */
const CASES = {
  "the-folders-pass-comes-first": { steps: ["agent", "person", "timers"], text: BOTH },
  "the-documents-pass-comes-first": { steps: ["person", "agent", "timers"], text: BOTH },
  "a-flush-with-both-changes-waiting": { steps: ["agent", "person", "flush"], text: BOTH },
  "the-documents-pass-comes-before-the-poll-has-seen-the-file": { steps: ["person", "unseen", "timers"], text: BOTH },
  "two-changes-of-the-person-around-the-agents": { steps: ["person", "agent", "timer", "person", "timers"], text: `PERSON ${BOTH}` },
  "the-same-change-by-both-and-the-documents-pass-first": { steps: ["person", "same", "timers"], text: `PERSON ${WAS}` },
  "the-same-change-by-both-and-the-folders-pass-first": { steps: ["same", "person", "timers"], text: `PERSON ${WAS}` },
  "the-person-alone": { steps: ["person", "timers"], text: `PERSON ${WAS}` },
  "the-agent-alone": { steps: ["agent", "timers"], text: AGENT },
} as const;
type Name = keyof typeof CASES;
const NAMES = Object.keys(CASES) as Name[];
type Seen = { document: string; folder: string };

function drive(name: Name): Promise<Seen> {
  return withTempDir("erga-sync-crossing-", async (home) => {
    const dir = join(home, "docs");
    const room = new VirtualYjsRoom("doc-crossing");
    room.setText("a.md", WAS);
    return withControlledTimers((timers) =>
      withFetchStub(
        (input, init) => room.handleFetch(input, init),
        () =>
          withVirtualWebSocket({ onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) }, async () => {
            const watcher = createVirtualWatcher();
            const sync = new YjsDiskSync({
              origin: "https://erga.example.com",
              docId: "doc-crossing",
              dir,
              base: join(home, "base"),
              token: async () => "tok",
              watch: watcher.watch,
            });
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
                else if (step == "flush") await settled(sync.flush(), "flush");
                else if (step == "timer" || step == "timers") {
                  for (let n = step == "timer" ? 1 : 20; n > 0 && timers.fireNext(); n--) await settled(idle(), "a pass");
                } else {
                  writeFileSync(join(dir, "a.md"), step == "same" ? `PERSON ${WAS}` : AGENT);
                  if (step != "unseen") watcher.emit("change", "a.md");
                }
              }
              await settled(idle(), "the last pass");
              return { document: room.snapshotTexts()["a.md"], folder: readFileSync(join(dir, "a.md"), "utf8") };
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
      "A person's change in the document and an agent's change of the same file in its folder, at other lines, are both in the document and in the folder afterwards, whichever of the bridge's two passes comes first, with the watcher's word or with none, and at a flush with both waiting.",
    authority: "bridge/core/yjs-sync.ts",
  },
  arbitrary: Arbitrary.schema(Schema.Struct({ name: Schema.Literals(NAMES) })),
  histories: { fixedSeeds: [0], runs: 4, fixed: NAMES.map((name) => ({ name, history: { name } })) },
  targets: [{ name: "real", kind: "real", drive: async (h, observe) => observe("settled", await drive(h.name)) }],
  model: (h) => ({ document: CASES[h.name].text, folder: CASES[h.name].text }),
  check: (_p, trace, expected) =>
    differs("bridge.sync.crossing-changes-keep-both", "settled", trace.find((o) => o.checkpoint === "settled")?.value, expected) ?? pass,
});
