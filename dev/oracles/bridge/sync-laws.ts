// Erga Oracle for YjsDiskSync (`bridge/core/yjs-sync.ts`):
//   - managedDocDir / managedBaseDir path traversal confinement (F8b)
//   - bidirectional text/binary sync, '%' filenames (F9), failed binary upload not in merged (F10),
//     a text that grows large kept across a remount (F11), offline adoptDisk merge/keepAside, bulk delete guard
//   - 4409 epoch reset + transient 503 retry recovery (F12) & deterministic scheduleFrom stop-during-token race (F7b)
//   - a person's change and an agent's change of one file that cross, a file that one removed and the other changed,
//     the mount's merge and the host's new start (bridge-sync-crossing.ts)
//
// Survivors (89 faults in bridge/core/yjs-sync.ts, 2026-12-10; "seen" = by a probe, the others by reading):
//   - localIgnored's list (.git, node_modules, .erga, .erga-attachments, .DS_Store; 10): `ignored` refuses each of
//     them first, as a dotfile or node_modules. The list stays as a second lock.
//   - The watcher asks localIgnored, and the folder's pass asks again (3): each holds for the other. Seen: with both
//     out, the lifecycle check fails.
//   - rooted() in pollDisk and deleteRemote, and in the queue (3): each holds for the others, since the queue asks
//     before every piece of work. Seen: a folder replaced by another changes and deletes nothing.
//   - `closed` asked a second time (rooted, connectSocket, the folder's pass), and rooted()'s true after a lost
//     mount (6): stop() has cleared each timer and closed the socket by then, so nothing reaches the document.
//   - `return false` made undefined (7): every caller asks only whether it is true.
//   - A timer cleared only if it is set (8): clearing one that is not set does nothing.
//   - Conditions around a no-op (13): no file that waits, no asset touched, a promise settled a second time, the
//     stored word (the bridge does nothing with it), `if (!changes.empty)` (2), an asset deleted that is not there
//     (2), the assets' record saved again.
//   - One meaning either way (11): LOCAL and REMOTE are compared as objects; the first status and the first rescan;
//     an epoch of null or undefined; both arms of the socket's bytes; "utf8" and a null record of the assets (both
//     end as "no record" or the same JSON); the record of the document's text set to undefined, then deleted.
//   - `force: true` of rm (4): the file is there, or the error is caught.
//   - The poll's stamps (4): a file just written or walked is a file; a stamp lost makes the poll read the file
//     again, with the same result.
//   - The watcher (6): the oracles give their own, so node's own and `recursive` are the daemon's; `sep` is "/"
//     here; a nested change with no word of the watcher is found by the poll. The document's events have one shape.
//     A change of the assets by the bridge itself is a delete, and the sync of it removes a file that is gone.
//   - Logs and the text of a page's problem report (8).
//   - A file that both made, when Erga refuses the folder's bytes (3): without the early way out, the document's
//     pass leaves the folder's file once more (seen: the case of the refused upload holds), and one pass more runs.
//     The copy's name for a name that starts with a dot (1): such a file is never synced.
//   - The folder's pass after "both made it" went its own way (2): a text with no base is the document's text here
//     (`prev ?? theirs`: the merge of one text with itself changes nothing), and a synced text has a base and is in
//     the document (`||` for `&&`, when bytes take its place).
//   19 more faults are in code that no case of this oracle runs (gaps.ts does not name them).

import { Arbitrary, Schema } from "effect";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { stamp } from "../../../bridge/core/folder-files.ts";
import type { SyncProblem } from "../../../bridge/core/problems.ts";
import { YjsDiskSync } from "../../../bridge/core/yjs-sync.ts";
import { managedBaseDir, managedDocDir } from "../../../bridge/core/doc-paths.ts";
import { folders, TEXT_MAX, assetAt, dropFile } from "../../../document/model/content.ts";
import { defineOracle, differs, pass, scheduleFrom } from "../index.ts";
import { pumpUnsynced, runSyncDiskAndAdoptChecks } from "./bridge-sync-disk-checks.ts";
import { runSyncNetworkAndEpochChecks, settleTurns } from "./bridge-sync-net-checks.ts";
import "./bridge-sync-crossing.ts";
import {
  createVirtualWatcher,
  flushTurns,
  VirtualYjsRoom,
  withControlledTimers,
  withFetchStub,
  withTempDir,
  withVirtualWebSocket,
} from "./helpers.ts";

const startFast = async (s: YjsDiskSync, label = "sync.start"): Promise<void> => {
  const r = await settleTurns(s.start(), label);
  if ("error" in r) throw r.error;
};

const flushFast = async (s: YjsDiskSync, label = "sync.flush"): Promise<void> => {
  const r = await settleTurns(s.flush(), label);
  if ("error" in r) throw r.error;
};

// ================================================================ 1. Managed directory path confinement (F8b)

const ManagedDirCaseSchema = Schema.Struct({
  origin: Schema.Literals(["https://erga.example.com", "http://localhost:4400"]),
  owner: Schema.Literals(["ada", "..", ".", "../evil", "team/sub", ""]),
  slug: Schema.Literals(["notes", "..", ".", "../escape", "doc/1", ""]),
});

type ManagedDirCase = typeof ManagedDirCaseSchema.Type;

defineOracle({
  id: "bridge-sync-managed-dir-confinement",
  owns: ["bridge/core/yjs-sync.ts"],
  law: {
    id: "bridge.sync.managed_dir_confinement",
    statement:
      "managedDocDir and managedBaseDir must confine resolved paths strictly inside <home>/docs/<host>/ and <home>/state/synced/<host>/ regardless of '..', '.', empty, or slash-containing owner/slug segments.",
    authority: "bridge/core/yjs-sync.ts",
  },
  arbitrary: Arbitrary.schema(ManagedDirCaseSchema),
  states: ["dotdot-neutralized", "normal-confined"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "dotdot-owner-and-slug",
        history: { origin: "https://erga.example.com", owner: "..", slug: ".." },
        enters: ["dotdot-neutralized"],
      },
      {
        name: "normal-owner-and-slug",
        history: { origin: "https://erga.example.com", owner: "ada", slug: "notes" },
        enters: ["normal-confined"],
      },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (c: ManagedDirCase, observe) => {
        const home = "/tmp/erga-home";
        const host = new URL(c.origin).host.replace(/[^a-zA-Z0-9._-]+/g, "_");
        const docDir = resolve(managedDocDir(home, c.origin, c.owner, c.slug));
        const baseDir = resolve(managedBaseDir(home, c.origin, c.owner, c.slug));
        const docsHostRoot = `${resolve(join(home, "docs", host))}/`;
        const baseHostRoot = `${resolve(join(home, "state", "synced", host))}/`;
        const docInside = docDir.startsWith(docsHostRoot);
        const baseInside = baseDir.startsWith(baseHostRoot);
        const depth = docDir.slice(docsHostRoot.length).split("/").filter(Boolean).length;
        observe("reach", c.owner === ".." || c.slug === ".." ? "dotdot-neutralized" : "normal-confined");
        observe("result", { docInside, baseInside, depth });
      },
    },
  ],
  model: () => ({ docInside: true, baseInside: true, depth: 2 }),
  check: (_c, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.sync.managed_dir_confinement", "result", obs, expected) ?? pass;
  },
  determinism: true,
  calibrations: [
    {
      name: "rejects-doc-dir-escape",
      law: "bridge.sync.managed_dir_confinement",
      history: "dotdot-owner-and-slug",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "result" ? { ...o, value: { docInside: false, baseInside: true, depth: 2 } } : o)),
    },
  ],
});

// ================================================================ 2. Percent filenames, binary upload failure, TEXT_MAX & bulk-delete guard

const SyncScenarioSchema = Schema.Literals([
  "percent-filenames",
  "failed-binary-adopt",
  "text-max-growth",
  "no-blob-store",
  "bulk-delete-refused",
]);
type SyncScenario = typeof SyncScenarioSchema.Type;

defineOracle({
  id: "bridge-sync-files-and-boundaries",
  owns: ["bridge/core/yjs-sync.ts", "bridge/core/folder-files.ts", "bridge/core/sync-record.ts"],
  law: {
    id: "bridge.sync.files_and_boundaries",
    statement:
      "YjsDiskSync mirrors '%' filenames ('100%.md', 'foo%20bar.md') losslessly, excludes failed binary uploads from sync.merged while preserving the local file, keeps a text that grows past 512 KB in the folder and in the document across a remount (Erga's TEXT_MAX, 2 MB, decides its kind: a text up to it, a file past it; a document with no blob store keeps a text of any size, and a mount merges the folder's change into it), and refuses deleting more than half of the document's files in one pass.",
    authority: "bridge/core/yjs-sync.ts",
  },
  states: ["percent-filenames", "failed-binary-adopt", "text-max-growth", "no-blob-store", "bulk-delete-refused"],
  histories: {
    fixed: [
      { name: "percent-filenames", history: "percent-filenames" as SyncScenario, enters: ["percent-filenames"] },
      { name: "failed-binary-adopt", history: "failed-binary-adopt" as SyncScenario, enters: ["failed-binary-adopt"] },
      { name: "text-max-growth", history: "text-max-growth" as SyncScenario, enters: ["text-max-growth"] },
      { name: "no-blob-store", history: "no-blob-store" as SyncScenario, enters: ["no-blob-store"] },
      { name: "bulk-delete-refused", history: "bulk-delete-refused" as SyncScenario, enters: ["bulk-delete-refused"] },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (scenario: SyncScenario, observe) => {
        observe("reach", scenario);
        await withTempDir(`erga-sync-${scenario}-`, async (home) => {
          const origin = "https://erga.example.com";
          const dir = join(home, "docs");
          const base = join(home, "base");

          if (scenario === "percent-filenames") {
            const room = new VirtualYjsRoom("doc-1");
            room.setText("100%.md", "v1");
            room.setText("foo%20bar.md", "v1");
            await withFetchStub(
              (input, init) => room.handleFetch(input, init),
              async () => {
                await withVirtualWebSocket(
                  { onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) },
                  async () => {
                    const sync = new YjsDiskSync({
                      origin,
                      docId: "doc-1",
                      dir,
                      base,
                      token: async () => "tok",
                      watch: createVirtualWatcher().watch,
                    });
                    try {
                      await startFast(sync);
                      await sync.flush();
                      room.setText("100%.md", "REMOTE-100");
                      room.setText("foo%20bar.md", "REMOTE-20");
                      await flushTurns(2);
                      await sync.flush();
                      observe("result", {
                        disk100: existsSync(join(dir, "100%.md")) ? readFileSync(join(dir, "100%.md"), "utf8") : null,
                        diskPct20: existsSync(join(dir, "foo%20bar.md")) ? readFileSync(join(dir, "foo%20bar.md"), "utf8") : null,
                      });
                    } finally {
                      await sync.stop();
                    }
                  }
                );
              }
            );
            return;
          }

          if (scenario === "failed-binary-adopt") {
            mkdirSync(dir, { recursive: true });
            mkdirSync(base, { recursive: true });
            writeFileSync(join(base, "assets.json"), "{}");
            writeFileSync(join(dir, "offline.bin"), new Uint8Array([0, 255, 1, 2]));
            const room = new VirtualYjsRoom("doc-1");
            room.setText("index.html", "hi");
            room.uploadStatus = 500;
            await withFetchStub(
              (input, init) => room.handleFetch(input, init),
              async () => {
                await withVirtualWebSocket(
                  { onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) },
                  async () => {
                    const sync = new YjsDiskSync({
                      origin,
                      docId: "doc-1",
                      dir,
                      base,
                      token: async () => "tok",
                      watch: createVirtualWatcher().watch,
                    });
                    try {
                      await startFast(sync);
                      await flushTurns(4);
                      observe("result", {
                        uploadedToServer: room.binaryFiles.has("offline.bin"),
                        reportedInMerged: sync.merged.includes("offline.bin"),
                        keptOnDisk: existsSync(join(dir, "offline.bin")),
                      });
                    } finally {
                      await sync.stop();
                    }
                  }
                );
              }
            );
            return;
          }

          if (scenario === "no-blob-store") {
            // A document with no blob store keeps a text of any size as text (uploads.ts, \`!blobs ||\`). A folder's
            // text that grows past TEXT_MAX goes to it as bytes and comes back a text: the bridge deletes none of it.
            // Then a mount, with the document's text over TEXT_MAX and a change the folder made while unmounted: the
            // mount reads the file as the text the document holds (\`theirs ||\`), merges it, and keeps nothing aside.
            const room = new VirtualYjsRoom("doc-1");
            room.blobs = false;
            room.setText("grows.md", "small");
            const huge = `${"z".repeat(TEXT_MAX)}\nend\n`;
            const edited = `${huge}a line written while unmounted\n`;
            const mount = () =>
              new YjsDiskSync({ origin, docId: "doc-1", dir, base, token: async () => "tok", watch: createVirtualWatcher().watch });
            await withFetchStub(
              (input, init) => room.handleFetch(input, init),
              async () => {
                await withVirtualWebSocket(
                  { onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) },
                  async () => {
                    const first = mount();
                    try {
                      await startFast(first);
                      await flushTurns(4);
                      writeFileSync(join(dir, "grows.md"), huge);
                      await first.flush();
                      await flushTurns(4);
                      await first.flush();
                      await flushTurns(4);
                    } finally {
                      await first.stop();
                    }
                    const read = () => (existsSync(join(dir, "grows.md")) ? readFileSync(join(dir, "grows.md"), "utf8") : null);
                    const grown = { inDoc: room.snapshotTexts()["grows.md"] === huge, onDisk: read() === huge };
                    writeFileSync(join(dir, "grows.md"), edited);
                    const again = mount();
                    try {
                      await startFast(again, "remount");
                      await again.flush();
                      await flushTurns(4);
                      observe("result", {
                        grown,
                        inDoc: room.snapshotTexts()["grows.md"] === edited,
                        onDisk: read() === edited,
                        keptAside: again.kept.length,
                      });
                    } finally {
                      await again.stop();
                    }
                  }
                );
              }
            );
            return;
          }

          if (scenario === "text-max-growth") {
            // A text that grows past the bridge's old 512 KB (and one past Erga's TEXT_MAX), then a remount: each stays
            // in the folder, the first as the document's text, the second as a file in its place.
            const room = new VirtualYjsRoom("doc-1");
            room.setText("grows.md", "small");
            room.setText("huge.md", "small");
            room.setText("back.md", "small");
            const grown = "x".repeat(600 * 1024);
            const huge = "y".repeat(TEXT_MAX + 1);
            const mount = () =>
              new YjsDiskSync({ origin, docId: "doc-1", dir, base, token: async () => "tok", watch: createVirtualWatcher().watch });
            await withFetchStub(
              (input, init) => room.handleFetch(input, init),
              async () => {
                await withVirtualWebSocket(
                  { onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) },
                  async () => {
                    const first = mount();
                    try {
                      await startFast(first);
                      await flushTurns(4);
                      writeFileSync(join(dir, "grows.md"), grown);
                      writeFileSync(join(dir, "huge.md"), huge);
                      writeFileSync(join(dir, "back.md"), huge);
                      await first.flush();
                      await flushTurns(4);
                      // (A file again the text it was before it grew: a text again.)
                      writeFileSync(join(dir, "back.md"), "small");
                      await first.flush();
                      await flushTurns(4);
                    } finally {
                      await first.stop();
                    }
                    const again = mount();
                    try {
                      await startFast(again, "remount");
                      await again.flush();
                      await flushTurns(4);
                      const read = (rel: string) => (existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), "utf8") : null);
                      observe("result", {
                        grownOnDisk: read("grows.md") === grown,
                        grownInDoc: room.snapshotTexts()["grows.md"] === grown,
                        hugeOnDisk: read("huge.md") === huge,
                        hugeAFile: room.binaryFiles.has("huge.md") && !("huge.md" in room.snapshotTexts()),
                        // (A text goes to the document as a text, merged, never as an upload that takes its place.)
                        grownSentAsText: !room.httpLog.some((r) => r.method == "PUT" && r.path == "/files/grows.md"),
                        backInDoc: room.snapshotTexts()["back.md"] === "small" && !(assetAt(room.doc, "back.md") != null),
                      });
                    } finally {
                      await again.stop();
                    }
                  }
                );
              }
            );
            return;
          }

          // bulk-delete-refused: deleting 2 of 3 files (>50%) is refused and notifies onProblem.
          const room = new VirtualYjsRoom("doc-1");
          room.setText("a.md", "A");
          room.setText("b.md", "B");
          room.setText("c.md", "C");
          const problems: boolean[] = [];
          await withFetchStub(
            (input, init) => room.handleFetch(input, init),
            async () => {
              await withVirtualWebSocket(
                { onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) },
                async () => {
                  const sync = new YjsDiskSync({
                    origin,
                    docId: "doc-1",
                    dir,
                    base,
                    token: async () => "tok",
                    watch: createVirtualWatcher().watch,
                    onProblem: (p) => problems.push(p.kind == "mount_lost"),
                  });
                  try {
                    await startFast(sync);
                    await flushTurns(4);
                    rmSync(join(dir, "a.md"));
                    rmSync(join(dir, "b.md"));
                    await sync.flush();
                    await flushTurns(4);
                    observe("result", {
                      remoteCount: Object.keys(room.snapshotTexts()).length,
                      reportedProblem: problems.length === 1 && problems[0] === false,
                    });
                  } finally {
                    await sync.stop();
                  }
                }
              );
            }
          );
        });
      },
    },
  ],
  model: (scenario) => {
    if (scenario === "percent-filenames") return { disk100: "REMOTE-100", diskPct20: "REMOTE-20" };
    if (scenario === "failed-binary-adopt") return { uploadedToServer: false, reportedInMerged: false, keptOnDisk: true };
    if (scenario === "no-blob-store") return { grown: { inDoc: true, onDisk: true }, inDoc: true, onDisk: true, keptAside: 0 };
    if (scenario === "text-max-growth")
      return { grownOnDisk: true, grownInDoc: true, hugeOnDisk: true, hugeAFile: true, grownSentAsText: true, backInDoc: true };
    return { remoteCount: 3, reportedProblem: true };
  },
  check: (_s, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.sync.files_and_boundaries", "result", obs, expected) ?? pass;
  },
  determinism: false,
  calibrations: [
    {
      name: "rejects-a-grown-text-lost-at-remount",
      law: "bridge.sync.files_and_boundaries",
      history: "text-max-growth",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: { grownOnDisk: false, grownInDoc: false, hugeOnDisk: true, hugeAFile: true, grownSentAsText: true, backInDoc: true },
              }
            : o
        ),
    },
  ],
});

// ================================================================ 3. 4409 epoch 503 recovery (F12) & stop-during-token race (F7b)

const RaceHistorySchema = Schema.Struct({
  kind: Schema.Literal("stop-during-token"),
  choices: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))).check(Schema.isBetweenLength(2, 4)),
});

type RaceHistory = { readonly kind: "epoch-503-recovery" | "stop-during-token"; readonly choices: readonly number[] };

defineOracle<RaceHistory>({
  id: "bridge-sync-epoch-and-stop-races",
  owns: ["bridge/core/yjs-sync.ts"],
  law: {
    id: "bridge.sync.epoch_and_stop_races",
    statement:
      "A transient HTTP 503 during 4409 reAdoptEpoch must transition to reconnecting and recover local edits once the server returns; calling stop() while token() is pending must never leak a live room WebSocket.",
    authority: "bridge/core/yjs-sync.ts",
  },
  arbitrary: Arbitrary.schema(RaceHistorySchema) as Arbitrary.Arbitrary<RaceHistory>,
  states: ["epoch-503-recovery", "stop-during-token"],
  histories: {
    fixedSeeds: [0],
    runs: 1,
    fixed: [
      { name: "epoch-503-recovery", history: { kind: "epoch-503-recovery", choices: [0, 1] }, enters: ["epoch-503-recovery"] },
      { name: "stop-before-token-resolves", history: { kind: "stop-during-token", choices: [1, 0] }, enters: ["stop-during-token"] },
      { name: "token-before-stop-resolves", history: { kind: "stop-during-token", choices: [0, 1] }, enters: ["stop-during-token"] },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: RaceHistory, observe) => {
        observe("reach", h.kind);
        await withTempDir(`erga-race-${h.kind}-`, async (home) => {
          const origin = "https://erga.example.com";
          const dir = join(home, "docs");
          const base = join(home, "base");

          if (h.kind === "epoch-503-recovery") {
            const room = new VirtualYjsRoom("doc-1", "ep-1");
            room.setText("index.html", "v1\n");
            const statuses: string[] = [];
            let onSaw503!: () => void;
            const saw503 = new Promise<void>((r) => {
              onSaw503 = r;
            });
            let onSaw200Retry!: () => void;
            const saw200Retry = new Promise<void>((r) => {
              onSaw200Retry = r;
            });
            let saw503Done = false;
            await withControlledTimers(async (timers) => {
              await withFetchStub(
                (input, init) => {
                  const res = room.handleFetch(input, init);
                  if (res.status === 503) {
                    saw503Done = true;
                    onSaw503();
                  } else if (saw503Done && res.status === 200) {
                    onSaw200Retry();
                  }
                  return res;
                },
                async () => {
                  await withVirtualWebSocket(
                    { onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) },
                    async () => {
                      const sync = new YjsDiskSync({
                        origin,
                        docId: "doc-1",
                        dir,
                        base,
                        token: async () => "tok",
                        watch: createVirtualWatcher().watch,
                        onStatus: (s) => statuses.push(s),
                      });
                      try {
                        await startFast(sync);
                        await flushFast(sync);
                        room.startStatus = 503;
                        room.resetEpoch("ep-2", { "index.html": "v2\n" });
                        await settleTurns(saw503, "saw503");
                        await flushFast(sync);
                        const sawReconnecting = statuses.at(-1) === "reconnecting";
                        const scheduledRetry = timers.count() > 0;
                        room.startStatus = 200;
                        writeFileSync(join(dir, "index.html"), "v1\nlocal after 503");
                        await flushFast(sync);
                        timers.fireAll();
                        await settleTurns(saw200Retry, "saw200Retry");
                        await flushFast(sync);
                        await flushTurns(4);
                        observe("result", {
                          sawReconnecting,
                          scheduledRetry,
                          recoveredSocket: room.sockets.size > 0,
                          recoveredText: room.snapshotTexts()["index.html"] ?? null,
                        });
                      } finally {
                        await sync.stop();
                      }
                    }
                  );
                }
              );
            });
            return;
          }

          // stop-during-token interleaved deterministically with scheduleFrom
          const sched = scheduleFrom(h.choices);
          const room = new VirtualYjsRoom("doc-1", "ep-1");
          room.setText("index.html", "v1");
          let tokenCalls = 0;
          let onTokenRequested!: () => void;
          const tokenRequested = new Promise<void>((r) => {
            onTokenRequested = r;
          });
          await withFetchStub(
            (input, init) => room.handleFetch(input, init),
            async () => {
              await withVirtualWebSocket(
                { onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) },
                async (hub) => {
                  const sync = new YjsDiskSync({
                    origin,
                    docId: "doc-1",
                    dir,
                    base,
                    watch: createVirtualWatcher().watch,
                    token: () => {
                      tokenCalls++;
                      if (tokenCalls === 3) {
                        onTokenRequested();
                        return sched.schedule("tok", "token resolve", "token");
                      }
                      return Promise.resolve("tok");
                    },
                  });
                  const starting = sync.start().catch(() => {});
                  await settleTurns(tokenRequested, "tokenRequested");
                  const stopping = sched.schedule(undefined, "stop call", "stop").then(() => sync.stop());
                  await settleTurns(sched.waitIdle(), "sched.waitIdle");
                  await settleTurns(Promise.allSettled([starting, stopping]), "stop-during-token settle");
                  await flushTurns(4);
                  const rel = sched.released();
                  const openAfterStop = hub.sockets.filter((s) => s.readyState === s.OPEN).length;
                  const openedWhenStopFirst = rel[0] === "stop call" ? hub.sockets.length : 0;
                  observe("result", { openAfterStop, openedWhenStopFirst });
                }
              );
            }
          );
        });
      },
    },
  ],
  model: (h) =>
    h.kind === "epoch-503-recovery"
      ? { sawReconnecting: true, scheduledRetry: true, recoveredSocket: true, recoveredText: "v2\nlocal after 503" }
      : { openAfterStop: 0, openedWhenStopFirst: 0 },
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.sync.epoch_and_stop_races", "result", obs, expected) ?? pass;
  },
  determinism: false,
  calibrations: [
    {
      name: "rejects-dead-sync-after-503",
      law: "bridge.sync.epoch_and_stop_races",
      history: "epoch-503-recovery",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? { ...o, value: { sawReconnecting: false, scheduledRetry: false, recoveredSocket: false, recoveredText: "v2" } }
            : o
        ),
    },
  ],
});

// ================================================================ 4. Watcher, ignored patterns, 3-way rebase, offline adopt, lost mount & unsynced

defineOracle<string>({
  id: "bridge-sync-watcher-offline-and-lifecycle",
  owns: ["bridge/core/yjs-sync.ts"],
  law: {
    id: "bridge.sync.watcher_offline_lifecycle",
    statement:
      "YjsDiskSync ignores local tool artifacts, mirrors nested folders/binary assets/remote deletes, handles watcher & null-rescan events and watch-failure fallback, rebases concurrent local+remote edits, merges/keeps-aside offline changes cleanly, reports unsynced files, deletes <=50% removals, and halts without remote deletion on a lost mount.",
    authority: "bridge/core/yjs-sync.ts",
  },
  states: ["live-sync-and-watcher", "offline-adopt-and-keepaside", "lost-mount-and-unsynced"],
  histories: {
    fixed: [
      {
        name: "all-yjs-sync-lifecycle",
        history: "all",
        enters: ["live-sync-and-watcher", "offline-adopt-and-keepaside", "lost-mount-and-unsynced"],
      },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(_h, observe) {
        const origin = "https://erga.example.com";
        const stampOk = /^\d{8}-\d{6}$/.test(stamp());

        // 1. Live sync: ignored files, nested dirs, folders(doc), binary download/delete, remote delete, watcher & rebase, <=50% delete
        let liveChecks: Record<string, unknown> = {};
        await withTempDir("erga-sync-live-", async (home) => {
          const dir = join(home, "docs");
          const base = join(home, "base");
          const room = new VirtualYjsRoom("doc-live");
          room.setText("a.md", "hello world");
          room.setText("b.md", "keep b");
          room.setText("c.md", "keep c");
          room.setAsset("img/pic.png", new Uint8Array([1, 2, 3, 4]));
          room.doc.transact(() => folders(room.doc).set("empty-dir", true));

          await withControlledTimers(async (timers) => {
            await withFetchStub(
              (input, init) => room.handleFetch(input, init),
              async () => {
                await withVirtualWebSocket(
                  { onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) },
                  async () => {
                    const vw = createVirtualWatcher();
                    const statuses: string[] = [];
                    const sync = new YjsDiskSync({
                      origin,
                      docId: "doc-live",
                      dir,
                      base,
                      token: async () => "tok",
                      watch: vw.watch,
                      onStatus: (s) => statuses.push(s),
                    });
                    try {
                      await startFast(sync);
                      await flushFast(sync);

                      // Write EVERY ignored artifact type + a real nested file
                      mkdirSync(join(dir, ".git"), { recursive: true });
                      mkdirSync(join(dir, "node_modules"), { recursive: true });
                      mkdirSync(join(dir, ".erga"), { recursive: true });
                      mkdirSync(join(dir, ".erga-attachments"), { recursive: true });
                      mkdirSync(join(dir, "sub"), { recursive: true });
                      writeFileSync(join(dir, ".git", "HEAD"), "ref");
                      writeFileSync(join(dir, "node_modules", "x.js"), "x");
                      writeFileSync(join(dir, ".erga", "cfg"), "c");
                      writeFileSync(join(dir, ".erga-attachments", "att.txt"), "a");
                      writeFileSync(join(dir, ".DS_Store"), "ds");
                      writeFileSync(join(dir, "a.swp"), "s");
                      writeFileSync(join(dir, "a.swo"), "s");
                      writeFileSync(join(dir, "a.tmp"), "s");
                      writeFileSync(join(dir, "a~"), "s");
                      writeFileSync(join(dir, ".#lock"), "s");
                      writeFileSync(join(dir, "a.md.offline-20261201-203105"), "offline");
                      writeFileSync(join(dir, "sub", "deep.md"), "deep text");

                      // Drive watcher with specific filename, ignored filename, and null (rescan)
                      vw.emit("change", ".git/HEAD");
                      vw.emit("change", "sub/deep.md");
                      timers.fireAll();
                      await flushTurns(6);
                      writeFileSync(join(dir, "rescan.md"), "rescanned");
                      vw.emit("change", null);
                      timers.fireAll();
                      await flushTurns(6);
                      await flushFast(sync);

                      // Remote edit drains to disk, then local edit syncs back cleanly
                      room.setText("a.md", "hello world!");
                      await flushFast(sync);
                      await flushTurns(4);
                      writeFileSync(join(dir, "a.md"), "HELLO world!");
                      await flushFast(sync);
                      await flushTurns(4);

                      // Remote delete of text & binary removes local disk files
                      room.deleteText("c.md");
                      room.binaryFiles.delete("img/pic.png");
                      room.doc.transact(() => dropFile(room.doc, "img/pic.png"), "server");
                      await flushTurns(6);
                      await flushFast(sync);

                      // Delete 1 of 4 files (<= 50%) -> allowed & deletes remotely!
                      rmSync(join(dir, "rescan.md"));
                      await flushFast(sync);
                      await flushTurns(4);

                      const unsyncedWhileKept = await pumpUnsynced(sync, timers);
                      const syncedPaths = sync.paths();
                      const remoteKeys = Object.keys(room.snapshotTexts()).sort();

                      liveChecks = {
                        syncedStatus: statuses.includes("synced"),
                        emptyFolderCreated: existsSync(join(dir, "empty-dir")),
                        deepSynced: room.snapshotTexts()["sub/deep.md"] === "deep text",
                        noIgnoredSynced: !remoteKeys.some(
                          (k) =>
                            k.includes(".git") ||
                            k.includes("node_modules") ||
                            k.includes(".erga") ||
                            k.includes(".DS_Store") ||
                            k.endsWith(".swp") ||
                            k.endsWith(".swo") ||
                            k.endsWith(".tmp") ||
                            k.endsWith("~") ||
                            k.includes(".#") ||
                            k.includes(".offline-")
                        ),
                        rebasedText: room.snapshotTexts()["a.md"] === "HELLO world!",
                        remoteTextDeletedDisk: !existsSync(join(dir, "c.md")),
                        remoteBinDeletedDisk: !existsSync(join(dir, "img/pic.png")),
                        singleDeletePropagated: !("rescan.md" in room.snapshotTexts()),
                        pathsSorted: JSON.stringify(syncedPaths) === JSON.stringify(["a.md", "b.md", "sub/deep.md"]),
                        unsyncedReportsKept: Array.isArray(unsyncedWhileKept) && unsyncedWhileKept.includes("a.md.offline-20261201-203105"),
                      };
                    } finally {
                      await sync.stop();
                    }
                    liveChecks.unsyncedAfterStopNull = (await sync.unsynced()) === null;
                  }
                );
              }
            );
          });
        });
        observe("reach", "live-sync-and-watcher");

        // 2. Offline adoptDisk: known base merges text + adds new text + uploads binary + drops remotely deleted; unknown base keeps aside!
        let offlineChecks: Record<string, unknown> = {};
        await withTempDir("erga-sync-offline-", async (home) => {
          const dir = join(home, "docs");
          const base = join(home, "base");
          const room = new VirtualYjsRoom("doc-off");
          room.setText("shared.md", "base line\nremote line");
          room.setText("stay.md", "stay");
          mkdirSync(dir, { recursive: true });
          mkdirSync(join(base, "text"), { recursive: true });
          writeFileSync(join(base, "assets.json"), "{}");
          writeFileSync(join(base, "text", "shared.md"), "base line\n");
          writeFileSync(join(base, "text", "gone-remote.md"), "old");
          writeFileSync(join(dir, "shared.md"), "local line\nbase line\n");
          writeFileSync(join(dir, "new-offline.md"), "added offline");
          writeFileSync(join(dir, "gone-remote.md"), "old"); // unchanged locally -> removed because remote dropped it!
          writeFileSync(join(dir, "new.bin"), new Uint8Array([9, 8, 7, 0, 255]));

          await withFetchStub(
            (input, init) => room.handleFetch(input, init),
            async () => {
              await withVirtualWebSocket(
                { onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) },
                async () => {
                  const sync = new YjsDiskSync({
                    origin,
                    docId: "doc-off",
                    dir,
                    base,
                    token: async () => "tok",
                    watch: createVirtualWatcher({ throwOnWatch: true }).watch, // exercises watch() catch fallback!
                  });
                  try {
                    await startFast(sync);
                    await flushTurns(4);
                    offlineChecks = {
                      mergedContainsAll:
                        sync.merged.includes("shared.md") && sync.merged.includes("new-offline.md") && sync.merged.includes("new.bin"),
                      sharedMergedHasBoth:
                        room.snapshotTexts()["shared.md"]?.includes("local line") &&
                        room.snapshotTexts()["shared.md"]?.includes("remote line"),
                      newOfflineUploaded: room.snapshotTexts()["new-offline.md"] === "added offline",
                      newBinUploaded: room.binaryFiles.has("new.bin"),
                      goneRemoteCleaned: !existsSync(join(dir, "gone-remote.md")),
                      stayWritten: readFileSync(join(dir, "stay.md"), "utf8") === "stay",
                    };
                  } finally {
                    await sync.stop();
                  }

                  // Unknown base (no assets.json) + differing local file -> kept aside!
                  const dir2 = join(home, "docs2");
                  const base2 = join(home, "base2");
                  mkdirSync(dir2, { recursive: true });
                  writeFileSync(join(dir2, "stay.md"), "conflicting unknown local");
                  const sync2 = new YjsDiskSync({
                    origin,
                    docId: "doc-off",
                    dir: dir2,
                    base: base2,
                    token: async () => "tok",
                    watch: createVirtualWatcher().watch,
                  });
                  try {
                    await startFast(sync2);
                    offlineChecks.unknownKeptAside =
                      sync2.kept.length === 1 &&
                      sync2.kept[0]!.startsWith("stay.md.offline-") &&
                      existsSync(join(dir2, sync2.kept[0]!)) &&
                      readFileSync(join(dir2, "stay.md"), "utf8") === "stay";
                  } finally {
                    await sync2.stop();
                  }
                }
              );
            }
          );
        });
        observe("reach", "offline-adopt-and-keepaside");

        // 3. Lost mount (dir replaced with new inode): stops sync, reports lost:true, deletes NOTHING remotely!
        let lostChecks: Record<string, unknown> = {};
        await withTempDir("erga-sync-lost-", async (home) => {
          const dir = join(home, "docs");
          const base = join(home, "base");
          const room = new VirtualYjsRoom("doc-lost");
          room.setText("keep.md", "precious");
          const problems: SyncProblem[] = [];
          await withFetchStub(
            (input, init) => room.handleFetch(input, init),
            async () => {
              await withVirtualWebSocket(
                { onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) },
                async () => {
                  const sync = new YjsDiskSync({
                    origin,
                    docId: "doc-lost",
                    dir,
                    base,
                    token: async () => "tok",
                    watch: createVirtualWatcher().watch,
                    onProblem: (p) => problems.push(p),
                  });
                  try {
                    await startFast(sync);
                    await sync.flush();
                    // Replace dir with a fresh directory at the same path (different inode!)
                    renameSync(dir, join(home, "docs-moved"));
                    mkdirSync(dir, { recursive: true });
                    await sync.flush();
                    await flushTurns(4);
                    lostChecks = {
                      reportedLost:
                        problems.length === 1 && problems[0]!.kind == "mount_lost" && problems[0]!.text.includes("was replaced"),
                      remotePreserved: room.snapshotTexts()["keep.md"] === "precious",
                      unsyncedNullBecauseStopped: (await sync.unsynced()) === null,
                    };
                  } finally {
                    await sync.stop();
                  }
                }
              );
            }
          );
        });
        observe("reach", "lost-mount-and-unsynced");

        observe("result", { stampOk, liveChecks, offlineChecks, lostChecks });
      },
    },
  ],
  model: () => ({
    stampOk: true,
    liveChecks: {
      syncedStatus: true,
      emptyFolderCreated: true,
      deepSynced: true,
      noIgnoredSynced: true,
      rebasedText: true,
      remoteTextDeletedDisk: true,
      remoteBinDeletedDisk: true,
      singleDeletePropagated: true,
      pathsSorted: true,
      unsyncedReportsKept: true,
      unsyncedAfterStopNull: true,
    },
    offlineChecks: {
      mergedContainsAll: true,
      sharedMergedHasBoth: true,
      newOfflineUploaded: true,
      newBinUploaded: true,
      goneRemoteCleaned: true,
      stayWritten: true,
      unknownKeptAside: true,
    },
    lostChecks: {
      reportedLost: true,
      remotePreserved: true,
      unsyncedNullBecauseStopped: true,
    },
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.sync.watcher_offline_lifecycle", "result", obs, expected) ?? pass;
  },
  determinism: false,
  calibrations: [
    {
      name: "rejects-lost-mount-remote-wipe",
      law: "bridge.sync.watcher_offline_lifecycle",
      history: "all-yjs-sync-lifecycle",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, any>),
                  lostChecks: { ...(o.value as Record<string, any>).lostChecks, remotePreserved: false },
                },
              }
            : o
        ),
    },
  ],
});

// ================================================================ 5. Deep behavioral checks across YjsDiskSync

defineOracle<"net" | "disk", "net" | "disk", { ok: boolean }>({
  id: "bridge-sync-deep",
  owns: ["bridge/core/yjs-sync.ts"],
  law: {
    id: "bridge.sync.deep_contracts",
    statement:
      "YjsDiskSync enforces socket lifecycle/backoff/4404/awareness/runtime-problems/reAdoptEpoch and disk polling/rebase/binary-upload/50%-delete-guard/adoptDisk/rooted/unsynced contracts.",
    authority: "bridge/core/yjs-sync.ts",
  },
  histories: {
    enumerated: [
      { name: "net", history: "net" },
      { name: "disk", history: "disk" },
    ],
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(h, observe) {
        if (h === "net") await runSyncNetworkAndEpochChecks();
        else await runSyncDiskAndAdoptChecks();
        observe("res", { ok: true });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "res")?.value;
    return differs("bridge.sync.deep_contracts", "res", obs, expected) ?? pass;
  },
  determinism: false,
  calibrations: [
    {
      name: "catches-sync-deep-failure",
      law: "bridge.sync.deep_contracts",
      history: "net",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "res" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});
