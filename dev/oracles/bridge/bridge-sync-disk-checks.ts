// Deep disk, poller, rebase, deleteRemote, adoptDisk, rooted(), unsynced() & path checks for bridge/core/yjs-sync.ts.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { YjsDiskSync, type SyncProblem } from "../../../bridge/core/yjs-sync.ts";
import { managedBaseDir, managedDocDir } from "../../../bridge/core/doc-paths.ts";
import { encodeStart } from "../../../contracts/room/socket.ts";
import { assets, files, folders, TEXT_MAX } from "../../../document/model/content.ts";
import { settleTurns, waitFsHops, withControlledIntervals } from "./bridge-sync-net-checks.ts";
import {
  createVirtualWatcher,
  flushTurns,
  sha256Hex,
  VirtualYjsRoom,
  withControlledTimers,
  withFetchStub,
  withTempDir,
  withVirtualWebSocket,
} from "./helpers.ts";
import { deadline } from "../index.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/** Pumps `sync.unsynced()` through controlled timers (0 ms real wait, fails fast if retries exceed 10!). */
export async function pumpUnsynced(sync: YjsDiskSync, timers: { count(): number; fireAll(): number }): Promise<string[] | null> {
  let done = false;
  let value: string[] | null = null;
  let error: unknown;
  void sync.unsynced().then(
    (v) => {
      value = v;
      done = true;
    },
    (e) => {
      error = e;
      done = true;
    }
  );
  let fires = 0;
  const end = Date.now() + deadline(400);
  while (!done) {
    if (timers.count() > 0) {
      if (++fires > 12) throw new Error("unsynced() exceeded retry cap");
      timers.fireAll();
    }
    if (Date.now() > end) throw new Error("unsynced() did not finish promptly");
    await new Promise<void>((r) => setImmediate(r));
  }
  if (error !== undefined) throw error;
  return value;
}

/** Pumps controlled timers via setImmediate until `pred()` holds (zero fixed pauses, deterministic across libuv FS ticks). */
async function waitForCondition(
  pred: () => boolean,
  timers: { count(): number; fireAll(): number } | null,
  label: string,
  ms = 400
): Promise<void> {
  const end = Date.now() + deadline(ms);
  while (!pred()) {
    if (timers && timers.count() > 0) timers.fireAll();
    if (Date.now() > end) throw new Error(`condition not met: ${label}`);
    await new Promise<void>((r) => setImmediate(r));
  }
}

const ORIGIN = "https://erga.example.com";

async function withMountedRoom(
  room: VirtualYjsRoom,
  home: string,
  tag: string,
  opts: { pollEveryMs?: number; onProblem?: (p: SyncProblem) => void; log?: (l: string) => void },
  fn: (sync: YjsDiskSync, dir: string) => Promise<void>
): Promise<void> {
  const dir = join(home, `docs-${tag}`);
  await withFetchStub(
    (i, init) => room.handleFetch(i, init),
    async () => {
      await withVirtualWebSocket({ onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) }, async () => {
        const sync = new YjsDiskSync({
          origin: ORIGIN,
          docId: room.docId,
          dir,
          base: join(home, `base-${tag}`),
          pollEveryMs: opts.pollEveryMs,
          token: async () => "tok",
          watch: createVirtualWatcher().watch,
          onProblem: opts.onProblem,
          log: opts.log,
        });
        try {
          await settleTurns(sync.start(), `${tag} start`);
          await fn(sync, dir);
        } finally {
          await sync.stop();
        }
      });
    }
  );
}

export async function runSyncDiskAndAdoptChecks(): Promise<void> {
  const origin = ORIGIN;

  // 0. managedDocDir / managedBaseDir fallback segment names
  const dotPath = managedDocDir("/tmp/h", origin, "..", ".");
  assert(dotPath.endsWith("/erga.example.com/doc/untitled"), `expected fallback doc/untitled, got ${dotPath}`);
  const emptyBase = managedBaseDir("/tmp/h", origin, "", "..");
  assert(emptyBase.endsWith("/state/synced/erga.example.com/doc/untitled"), `expected base fallback, got ${emptyBase}`);

  // 1. Live disk sync: local-edit coalescer guard (kills L323/L336 timeouts!), walk subdirs/symlinks/.env, pollDisk idle vs add/edit/delete,
  //    watcher debounce dedup/flush/rescan/closed, writeRemoteTexts/syncRemoteAssets guards & headers, the TEXT_MAX boundary,
  //    EACCES stat skip, prev??existing, live dropped-change log, binary upload failures/headers/nested path, dropBase/saveAssets skip,
  //    exact 50% vs exact 5-of-9 vs >5-of-7 refused delete, and unsynced() exact retry counts & closed no-fetch
  await withTempDir("erga-sync-disk-", async (home) => {
    const dir = join(home, "docs");
    const base = join(home, "base");
    const room = new VirtualYjsRoom("doc-disk");
    room.setText("a.md", "line1\nline2\n");
    room.setText("b.md", "B");
    room.setText("tag.html", '<div class="old">a</div>\n<p>aaa bbb</p>');
    room.setAsset("swap.txt", new Uint8Array([0, 1, 2, 3])); // binary at a text path -> replaced by text later!
    room.setAsset("pic.bin", new Uint8Array([5, 6, 7, 8]));

    const putHeaders: { url: string; auth: string | null; ct: string | null; ua: string | null }[] = [];
    const getDocs: { url: string; ua: string | null }[] = [];
    const logs: string[] = [];
    const problems: SyncProblem[] = [];

    await withControlledTimers(async (timers) => {
      await withControlledIntervals(async (intervals) => {
        let tokenFail = false;
        let failUploadNetwork = false;
        let failDownload = false;
        let failStartOnce = false;
        let startCalls = 0;
        let staleStartRemaining = 0;

        await withFetchStub(
          (input, init) => {
            const url = String(input);
            if (url.includes("/api/start")) {
              startCalls++;
              if (failStartOnce) return new Response("err", { status: 500 });
              if (staleStartRemaining > 0) {
                staleStartRemaining--;
                const d = new Y.Doc();
                files(d).set("a.md", new Y.Text("STALE-SNAPSHOT"));
                const state = Y.encodeStateAsUpdate(d);
                d.destroy();
                return new Response(new Uint8Array(encodeStart({ epoch: room.epoch }, state)), { status: 200 });
              }
            }
            if (url.includes("/doc/")) {
              const h = new Headers(init?.headers);
              getDocs.push({ url, ua: h.get("user-agent") });
              if (failDownload) return new Response("err", { status: 500 });
            }
            if (init?.method === "PUT" && url.includes("/api/files/")) {
              const h = new Headers(init.headers);
              putHeaders.push({
                url,
                auth: h.get("authorization"),
                ct: h.get("content-type"),
                ua: h.get("user-agent"),
              });
              if (failUploadNetwork) return Promise.reject(new Error("net down"));
            }
            return room.handleFetch(input, init);
          },
          async () => {
            await withVirtualWebSocket(
              { onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) },
              async () => {
                const vw = createVirtualWatcher();
                let tokenCalls = 0;
                const sync = new YjsDiskSync({
                  origin,
                  docId: "doc-disk",
                  dir,
                  base,
                  pollEveryMs: 999,
                  token: async () => {
                    tokenCalls++;
                    if (tokenFail) throw new Error("no token");
                    return "tok-disk";
                  },
                  watch: vw.watch,
                  onProblem: (p) => problems.push(p),
                  log: (l) => logs.push(l),
                });
                const fenceQueue = async (tag: string) => {
                  writeFileSync(join(dir, "b.md"), tag);
                  vw.emit("change", "b.md");
                  timers.fireNext();
                  await waitForCondition(() => room.snapshotTexts()["b.md"] === tag, null, `queue fence ${tag}`);
                };
                try {
                  await settleTurns(sync.start(), "disk start");
                  await settleTurns(sync.flush(), "disk init flush");
                  timers.fireAll();

                  // Pure LOCAL disk edit must NOT mark remoteCoalescer dirty (timers.count() === 0 -> kills L323 & L336 directly!)
                  writeFileSync(join(dir, "a.md"), "line1\nline2\n"); // unchanged first -> L732 skip check!
                  const baseAIno = statSync(join(base, "text", "a.md")).ino;
                  vw.emit("change", "a.md");
                  vw.emit("change", "a.md"); // second emit clears first debounce (L659) -> still 1 timer!
                  assert(timers.count() === 1, `debounce deduplicates to 1 timer, got ${timers.count()}`);
                  timers.fireNext();
                  await fenceQueue("B-f1");
                  assert(statSync(join(base, "text", "a.md")).ino === baseAIno, "unchanged text skips setBase rewrite");

                  // Clean local edit: does not trigger remoteCoalescer AND does not rewrite disk (merged === text, L755)!
                  writeFileSync(join(dir, "a.md"), "line1\nline2-edited\n");
                  const diskAIno = statSync(join(dir, "a.md")).ino;
                  vw.emit("change", "a.md");
                  timers.fireNext();
                  await fenceQueue("B-f2");
                  assert(
                    room.snapshotTexts()["a.md"] === "line1\nline2-edited\n" &&
                      timers.count() === 0 &&
                      statSync(join(dir, "a.md")).ino === diskAIno,
                    `local edit must not schedule remoteCoalescer timers (${timers.count()}) or rewrite disk`
                  );

                  // Restore a.md & b.md; flush() clears armed debounce (L247)
                  writeFileSync(join(dir, "a.md"), "line1\nline2\n");
                  writeFileSync(join(dir, "b.md"), "B");
                  vw.emit("change", "a.md");
                  assert(timers.count() === 1, "debounce armed before flush");
                  await settleTurns(sync.flush(), "flush clears debounce");
                  assert(timers.count() === 0, "flush() clears pending debounce timer");

                  // Idle pollDisk schedules ZERO timers after libuv hops finish (kills L684, L690, L697, L703!)
                  intervals.fireMatching(999);
                  await waitFsHops(dir, 10);
                  assert(timers.count() === 0, `idle pollDisk must schedule 0 timers, got ${timers.count()}`);

                  // Watcher string name does NOT set rescan (L641/L710/L711); null name DOES set rescan (L642)!
                  writeFileSync(join(dir, "unwatched.md"), "wait-for-null");
                  vw.emit("change", "a.md");
                  timers.fireNext();
                  await fenceQueue("B-f3");
                  assert(!("unwatched.md" in room.snapshotTexts()), "string watcher event does not rescan unwatched file");
                  vw.emit("change", null);
                  timers.fireNext();
                  await waitForCondition(
                    () => room.snapshotTexts()["unwatched.md"] === "wait-for-null",
                    null,
                    "null watcher event rescans unwatched file"
                  );
                  // After rescan completes, rescan is cleared back to false (L711): a new unwatched file is NOT picked up by string event!
                  writeFileSync(join(dir, "unwatched2.md"), "still-unwatched");
                  vw.emit("change", "a.md");
                  timers.fireNext();
                  await fenceQueue("B");
                  assert(!("unwatched2.md" in room.snapshotTexts()), "rescan flag resets to false after pass");
                  rmSync(join(dir, "unwatched2.md"));
                  rmSync(join(dir, "unwatched.md"));
                  await settleTurns(sync.flush(), "clean unwatched");

                  // Walk subdirectories (L115), skip dotfiles via ignored() (.env -> L59!), skip symlinks (L116/L688) via pollDisk
                  mkdirSync(join(dir, "nest"), { recursive: true });
                  writeFileSync(join(dir, "nest", "walked.md"), "nested-v1");
                  writeFileSync(join(dir, ".env"), "SECRET=1");
                  symlinkSync(join(dir, "a.md"), join(dir, "link.md"));
                  symlinkSync(join(dir, "does-not-exist"), join(dir, "broken-link.md"));
                  writeFileSync(join(dir, "polled.md"), "polled-v1");
                  intervals.fireMatching(999);
                  await waitForCondition(
                    () => room.snapshotTexts()["polled.md"] === "polled-v1" && room.snapshotTexts()["nest/walked.md"] === "nested-v1",
                    timers,
                    "pollDisk synced added file and nested subdir"
                  );
                  assert(
                    !(".env" in room.snapshotTexts()) &&
                      !("link.md" in room.snapshotTexts()) &&
                      !("broken-link.md" in room.snapshotTexts()),
                    "pollDisk/walk ignores .env and symlinks"
                  );
                  rmSync(join(dir, "link.md"));
                  rmSync(join(dir, "broken-link.md"));
                  rmSync(join(dir, ".env"));

                  // Modify size so stamp changes -> pollDisk detects edit
                  writeFileSync(join(dir, "polled.md"), "polled-v2-longer");
                  intervals.fireMatching(999);
                  await waitForCondition(
                    () => room.snapshotTexts()["polled.md"] === "polled-v2-longer",
                    timers,
                    "pollDisk synced modified file"
                  );

                  // Delete polled.md -> pollDisk detects removal AND dropBase deletes base/text/polled.md (L860)!
                  rmSync(join(dir, "polled.md"));
                  intervals.fireMatching(999);
                  await waitForCondition(() => !("polled.md" in room.snapshotTexts()), timers, "pollDisk synced deleted file");
                  await flushTurns(4);
                  assert(!existsSync(join(base, "text", "polled.md")), "dropBase removes base/text/<rel>");

                  // Remote ignored paths in writeRemoteTexts (L588) & syncRemoteAssets (L610) are NOT written to disk!
                  room.setText(".git/evil", "nope");
                  room.setAsset(".DS_Store", new Uint8Array([1, 2, 3]));
                  await settleTurns(sync.flush(), "remote ignored flush");
                  assert(!existsSync(join(dir, ".git", "evil")) && !existsSync(join(dir, ".DS_Store")), "remote ignored paths not written");
                  room.deleteText(".git/evil");
                  room.doc.transact(() => assets(room.doc).delete(".DS_Store"), "server");
                  await settleTurns(sync.flush(), "cleanup remote ignored");

                  // writeRemoteTexts skips disk rewrite when diskBase === content && existsSync (L599)
                  const inoBeforeSameRemote = statSync(join(dir, "a.md")).ino;
                  room.setText("a.md", "line1\nline2\n");
                  await settleTurns(sync.flush(), "same remote flush");
                  assert(
                    statSync(join(dir, "a.md")).ino === inoBeforeSameRemote,
                    "writeRemoteTexts skips rewrite when content matches diskBase"
                  );

                  // syncRemoteAssets: nested URL "/" (L622), User-Agent (L623), server-tag cache hit (L619), deleted-on-disk re-download (L619), tokenFail skip (L620), HTTP 500 skip (L626)
                  const deepBytes = new Uint8Array([11, 22, 33, 44]);
                  room.binaryFiles.set("sub/deep.bin", deepBytes);
                  const getCountBefore = getDocs.length;
                  room.doc.transact(() => assets(room.doc).set("sub/deep.bin", "srv-tag-1"), "server");
                  await waitForCondition(() => existsSync(join(dir, "sub", "deep.bin")), timers, "nested remote asset downloaded");
                  const deepGet = getDocs.slice(getCountBefore).find((g) => g.url.endsWith("/doc/sub/deep.bin"));
                  assert(deepGet?.ua === "erga-bridge", "syncRemoteAssets fetches nested path with erga-bridge UA");
                  // Re-touch with identical server tag while file exists on disk -> 0 new GET requests (L619 remoteAssetHashes == hash)!
                  const getCountAfterFirst = getDocs.length;
                  room.doc.transact(() => {
                    assets(room.doc).delete("sub/deep.bin");
                    assets(room.doc).set("sub/deep.bin", "srv-tag-1");
                  }, "server");
                  await settleTurns(sync.flush(), "asset cache hit flush");
                  assert(
                    getDocs.length === getCountAfterFirst,
                    "syncRemoteAssets skips re-download when remoteAssetHashes matches & file exists"
                  );
                  // Delete local file while keeping same tag -> MUST re-download (kills && existsSync -> || existsSync)!
                  rmSync(join(dir, "sub", "deep.bin"));
                  room.doc.transact(() => {
                    assets(room.doc).delete("sub/deep.bin");
                    assets(room.doc).set("sub/deep.bin", "srv-tag-1");
                  }, "server");
                  await waitForCondition(() => existsSync(join(dir, "sub", "deep.bin")), timers, "deleted asset re-downloaded");
                  assert(getDocs.length === getCountAfterFirst + 1, "missing disk asset triggers re-download");
                  // Update sub/deep.bin to its real content digest so later unsynced() sees it clean
                  room.setAsset("sub/deep.bin", deepBytes);
                  await settleTurns(sync.flush(), "sync real deep.bin digest");
                  // tokenFail -> 0 GET request (L620)
                  const getCountBeforeTokFail = getDocs.length;
                  tokenFail = true;
                  room.setAsset("notok-dl.bin", new Uint8Array([1, 2]));
                  await flushTurns(6);
                  await settleTurns(sync.flush(), "asset tok fail flush");
                  assert(
                    getDocs.length === getCountBeforeTokFail && !existsSync(join(dir, "notok-dl.bin")),
                    "missing token skips remote asset GET"
                  );
                  tokenFail = false;
                  // HTTP 500 -> not written to disk (L626)
                  failDownload = true;
                  room.setAsset("err-dl.bin", new Uint8Array([3, 4]));
                  await flushTurns(6);
                  await settleTurns(sync.flush(), "asset 500 flush");
                  assert(!existsSync(join(dir, "err-dl.bin")), "HTTP 500 remote asset not written to disk");
                  failDownload = false;
                  room.doc.transact(() => {
                    assets(room.doc).delete("notok-dl.bin");
                    assets(room.doc).delete("err-dl.bin");
                  }, "server");
                  await settleTurns(sync.flush(), "cleanup failed remote assets");

                  // Remote asset deleted while Y.Text exists at same path keeps disk file (kills L616 if (true)!)
                  room.setText("dual.txt", "dual-text");
                  room.setAsset("dual.txt", new Uint8Array([1, 2, 3]));
                  await settleTurns(sync.flush(), "dual setup");
                  room.doc.transact(() => assets(room.doc).delete("dual.txt"), "server");
                  await settleTurns(sync.flush(), "dual asset delete");
                  assert(existsSync(join(dir, "dual.txt")), "remote asset deletion keeps disk file when Y.Text still exists");
                  room.deleteText("dual.txt");
                  await settleTurns(sync.flush(), "dual cleanup");

                  // Replace binary asset swap.txt with valid UTF-8 text -> removes assets(doc) entry without firing local syncRemoteAssets token() (L339)!
                  const tokensBeforeSwap = tokenCalls;
                  writeFileSync(join(dir, "swap.txt"), "now plain text");
                  await settleTurns(sync.flush(), "swap text flush");
                  await flushTurns(4);
                  assert(
                    room.snapshotTexts()["swap.txt"] === "now plain text" &&
                      !assets(sync.doc).has("swap.txt") &&
                      existsSync(join(dir, "swap.txt")) &&
                      tokenCalls === tokensBeforeSwap,
                    "text replacing binary deletes asset entry without removing disk file or calling syncRemoteAssets"
                  );

                  // Exact TEXT_MAX (Erga's, 2 MB) stays text in applyDiskChanges, and goes as a text, not an upload (<= vs <)!
                  writeFileSync(join(dir, "exact512.txt"), "x".repeat(TEXT_MAX));
                  await settleTurns(sync.flush(), "exact512 flush");
                  assert(
                    files(room.doc).has("exact512.txt") &&
                      !assets(room.doc).has("exact512.txt") &&
                      !room.httpLog.some((r) => r.method == "PUT" && r.path == "/files/exact512.txt"),
                    "a file of exactly TEXT_MAX syncs as text"
                  );
                  rmSync(join(dir, "exact512.txt"));
                  await settleTurns(sync.flush(), "rm exact512");

                  // Non-ENOENT stat error (EACCES inside chmod 0o000 subdir) must NOT delete file remotely (L721/L722)!
                  mkdirSync(join(dir, "locked"), { recursive: true });
                  writeFileSync(join(dir, "locked", "secret.md"), "top-secret");
                  await settleTurns(sync.flush(), "sync locked file");
                  assert(room.snapshotTexts()["locked/secret.md"] === "top-secret", "locked/secret.md synced");
                  chmodSync(join(dir, "locked"), 0o000);
                  try {
                    await settleTurns(sync.flush(), "flush with EACCES subdir");
                  } finally {
                    chmodSync(join(dir, "locked"), 0o700);
                  }
                  if (process.getuid?.() !== 0) {
                    assert(
                      room.snapshotTexts()["locked/secret.md"] === "top-secret" && !logs.some((l) => l.includes("sync error:")),
                      "EACCES stat error skips cleanly without deleting file or throwing sync error"
                    );
                  }
                  rmSync(join(dir, "locked", "secret.md"));
                  // ENOTDIR stat error (parent dir replaced by file) IS treated as deleted (kills L721 "ENOTDIR" -> ""!)
                  rmSync(join(dir, "nest"), { recursive: true, force: true });
                  writeFileSync(join(dir, "nest"), "now-a-file");
                  await settleTurns(sync.flush(), "enotdir flush");
                  assert(!("nest/walked.md" in room.snapshotTexts()), "ENOTDIR parent-replaced-by-file deletes child remotely");
                  rmSync(join(dir, "nest"));
                  await settleTurns(sync.flush(), "rm nest file");

                  // Concurrent remote edit + local edit (clean rebase -> merged !== text writes disk & base, NO partial merge log!)
                  timers.fireAll();
                  await settleTurns(sync.flush(), "pre-rebase flush");
                  writeFileSync(join(dir, "a.md"), "local-head\nline1\nline2\n");
                  vw.emit("change", "a.md");
                  room.setText("a.md", "line1\nline2\nremote-tail\n");
                  timers.fireNext();
                  await settleTurns(sync.flush(), "post-rebase flush");
                  const mergedDisk = readFileSync(join(dir, "a.md"), "utf8");
                  const mergedBase = readFileSync(join(base, "text", "a.md"), "utf8");
                  assert(
                    mergedDisk.includes("local-head") &&
                      mergedDisk.includes("remote-tail") &&
                      mergedBase === mergedDisk &&
                      !logs.some((l) => l.includes("partial merge on a.md:")),
                    `concurrent rebase writes merged text back to disk and base without partial-merge log`
                  );

                  // Live partial merge (2 drops: 1 with tag, 1 without tag -> kills L746 & L748!)
                  timers.fireAll();
                  await settleTurns(sync.flush(), "pre-tag flush");
                  writeFileSync(join(dir, "tag.html"), '<div class="new">a</div>\n<p>aaa </span>YYY</p>');
                  vw.emit("change", "tag.html");
                  room.setText("tag.html", "a\n<p>aaa XXX</p>");
                  timers.fireNext();
                  await settleTurns(sync.flush(), "post-tag flush");
                  assert(
                    logs.some((l) => l.includes('partial merge on tag.html: 2 change(s) not applied (line 1 <div class="old">, line 2)')),
                    "conflicting HTML edits log both tagged and untagged drops joined by ', '"
                  );

                  // Remote-created file not yet in diskBase: (a) local text of another kind is kept beside it (keepBoth); (b) local bytes are kept beside it too!
                  timers.fireAll();
                  writeFileSync(join(dir, "race-t2.md"), "local-race");
                  vw.emit("change", "race-t2.md");
                  room.setText("race-t2.md", "remote-race");
                  timers.fireNext();
                  await settleTurns(sync.flush(), "race-t2 flush");
                  assert(
                    room.snapshotTexts()["race-t2.md"] === "remote-race" &&
                      room.snapshotTexts()["race-t2 (agent copy).md"] === "local-race",
                    "a file that both made stays as two: the document's under the name, the folder's as its agent copy"
                  );

                  writeFileSync(join(dir, "race-b2.md"), new Uint8Array([0, 1, 2, 255]));
                  vw.emit("change", "race-b2.md");
                  room.setText("race-b2.md", "remote-text");
                  timers.fireNext();
                  await settleTurns(sync.flush(), "race-b2 flush");
                  assert(
                    room.snapshotTexts()["race-b2.md"] === "remote-text" &&
                      readFileSync(join(dir, "race-b2.md"), "utf8") === "remote-text" &&
                      !room.binaryFiles.has("race-b2.md") &&
                      room.binaryFiles.has("race-b2 (agent copy).md"),
                    "bytes that the folder made under the name of the document's new text stay beside it, as the agent copy"
                  );

                  // Upload failure: network error, token failure on existing text (L834!), HTTP 500 on existing text (L764/L847!); valid nested upload sends exact PUT headers & "/" path (L835!)
                  failUploadNetwork = true;
                  writeFileSync(join(dir, "fail.bin"), new Uint8Array([1, 0, 2, 255]));
                  await settleTurns(sync.flush(), "net fail upload");
                  assert(
                    logs.some((l) => l.includes("upload failed for fail.bin: network error")),
                    "network upload failure logged"
                  );
                  failUploadNetwork = false;

                  tokenFail = true;
                  writeFileSync(join(dir, "b.md"), new Uint8Array([3, 0, 4, 255]));
                  await settleTurns(sync.flush(), "tok fail overwrite");
                  assert(
                    files(room.doc).has("b.md") && !room.binaryFiles.has("b.md"),
                    "token-failed binary upload preserves existing Y.Text"
                  );
                  tokenFail = false;

                  room.uploadStatus = 500;
                  await settleTurns(sync.flush(), "500 fail overwrite");
                  assert(
                    files(room.doc).has("b.md") && logs.some((l) => l.includes("upload failed for b.md: 500")),
                    "500 binary upload preserves existing Y.Text and logs HTTP status"
                  );
                  room.uploadStatus = 200;
                  writeFileSync(join(dir, "b.md"), "B");

                  // Succeed upload of fail.bin AND nested sub/nested.bin -> verify PUT headers & "/" join!
                  writeFileSync(join(dir, "sub", "nested.bin"), new Uint8Array([7, 0, 8, 255]));
                  await settleTurns(sync.flush(), "succeed uploads");
                  await flushTurns(4);
                  const lastPut = putHeaders.find((p) => p.url.endsWith("/api/files/fail.bin"));
                  const nestedPut = putHeaders.find((p) => p.url.endsWith("/api/files/sub/nested.bin"));
                  assert(
                    lastPut?.auth === "Bearer tok-disk" &&
                      lastPut.ct === "application/octet-stream" &&
                      lastPut.ua === "erga-bridge" &&
                      room.binaryFiles.has("fail.bin") &&
                      nestedPut != null,
                    "binary upload sends exact Authorization, Content-Type, User-Agent & nested slash path"
                  );

                  // Binary asset deletion (<= 50%): removes pic.bin from remote assets AND persists assets.json (L774/L804)!
                  rmSync(join(dir, "pic.bin"));
                  await settleTurns(sync.flush(), "rm pic.bin");
                  await flushTurns(4);
                  assert(
                    !assets(room.doc).has("pic.bin") && !readFileSync(join(base, "assets.json"), "utf8").includes("pic.bin"),
                    "single binary asset deletion propagates remotely and updates assets.json"
                  );

                  // saveAssets skips rewrite when unchanged (L865!)
                  const assetsIno = statSync(join(base, "assets.json")).ino;
                  await settleTurns(sync.flush(), "no-op assets flush");
                  assert(statSync(join(base, "assets.json")).ino === assetsIno, "saveAssets skips write when assets unchanged");

                  // unsynced(): clean returns [] in 1 /api/start call; transient drift retries & returns [] in 3 calls; stuck binary retries 10 times; askStart fail returns null; closed returns null with 0 calls!
                  const startsBeforeClean = startCalls;
                  const cleanUn = await pumpUnsynced(sync, timers);
                  assert(
                    Array.isArray(cleanUn) && cleanUn.length === 0 && startCalls === startsBeforeClean + 1,
                    `clean unsynced returns [] in 1 call (got ${JSON.stringify(cleanUn)}, calls=${startCalls - startsBeforeClean})`
                  );

                  staleStartRemaining = 2;
                  const startsBeforeTransient = startCalls;
                  const transientUn = await pumpUnsynced(sync, timers);
                  assert(
                    Array.isArray(transientUn) && transientUn.length === 0 && startCalls === startsBeforeTransient + 3,
                    `transient drift retries 3 times then returns [] (got ${JSON.stringify(transientUn)}, calls=${startCalls - startsBeforeTransient})`
                  );

                  room.uploadStatus = 500;
                  writeFileSync(join(dir, "stuck.bin"), new Uint8Array([9, 0, 9, 255]));
                  const startsBeforeStuck = startCalls;
                  const diffBin = await pumpUnsynced(sync, timers);
                  assert(
                    Array.isArray(diffBin) && diffBin.includes("stuck.bin") && startCalls === startsBeforeStuck + 10,
                    `unsynced reports stuck binary after 10 attempts (got ${JSON.stringify(diffBin)}, calls=${startCalls - startsBeforeStuck})`
                  );
                  room.uploadStatus = 200;
                  rmSync(join(dir, "stuck.bin"));

                  failStartOnce = true;
                  const failUn = await pumpUnsynced(sync, timers);
                  assert(failUn === null, "unsynced returns null when askStart fails");
                  failStartOnce = false;
                  // exiting:true keeps watcher callback attached so vw.emit tests scheduleDiskPass closed guard (L658)!
                  await sync.stop({ exiting: true });
                } finally {
                  await sync.stop();
                }

                // After stop({exiting:true}): watcher callback actually runs scheduleDiskPass -> 0 timers (L658); unsynced() -> 0 fetches (L968)!
                timers.fireAll();
                vw.emit("change", "a.md");
                assert(timers.count() === 0, "watcher event after stop schedules no debounce timer");
                const startsAfterStop = startCalls;
                assert(
                  (await sync.unsynced()) === null && startCalls === startsAfterStop,
                  "unsynced after stop returns null without fetching"
                );

                // Exact 50% boundary (1 of 2 deleted -> ALLOWED!)
                const room50 = new VirtualYjsRoom("doc-50");
                room50.setText("one.md", "1");
                room50.setText("two.md", "2");
                const probs50: SyncProblem[] = [];
                await withMountedRoom(room50, home, "50", { onProblem: (p) => probs50.push(p) }, async (s, d) => {
                  await settleTurns(s.flush(), "50% init");
                  rmSync(join(d, "one.md"));
                  await settleTurns(s.flush(), "50% rm");
                  await flushTurns(4);
                  assert(
                    probs50.length === 0 && !("one.md" in room50.snapshotTexts()) && "two.md" in room50.snapshotTexts(),
                    "deleting exact 50% (1 of 2) is allowed"
                  );
                });

                // Deleting EXACTLY 5 of 9 files (>50%, === 5 files -> logs ", " join WITHOUT ", …" ellipsis! Kills L789!)
                const room5 = new VirtualYjsRoom("doc-five");
                for (let i = 1; i <= 9; i++) room5.setText(`f${i}.md`, `v${i}`);
                const logs5: string[] = [];
                await withMountedRoom(room5, home, "five", { log: (l) => logs5.push(l) }, async (s, d) => {
                  await settleTurns(s.flush(), "5-of-9 init");
                  for (let i = 1; i <= 5; i++) rmSync(join(d, `f${i}.md`));
                  await settleTurns(s.flush(), "5-of-9 rm");
                  const refLog = logs5.find((l) => l.includes("refused to delete 5 of this document's 9 files"));
                  assert(
                    refLog != null && refLog.includes(", ") && !refLog.includes(", …"),
                    `exact 5 refused logs comma-space without ellipsis, got ${refLog}`
                  );
                });

                // Deleting 6 of 7 files (>50% AND >5 files -> logs ", …", refuses both text and binary deletes!)
                const roomBulk = new VirtualYjsRoom("doc-bulk");
                for (let i = 1; i <= 6; i++) roomBulk.setText(`f${i}.md`, `v${i}`);
                roomBulk.setAsset("b1.bin", new Uint8Array([1, 2, 3, 4]));
                const bulkLogs: string[] = [];
                const bulkProbs: SyncProblem[] = [];
                await withMountedRoom(
                  roomBulk,
                  home,
                  "bulk",
                  { log: (l) => bulkLogs.push(l), onProblem: (p) => bulkProbs.push(p) },
                  async (s, d) => {
                    await settleTurns(s.flush(), "bulk init");
                    for (let i = 1; i <= 5; i++) rmSync(join(d, `f${i}.md`));
                    rmSync(join(d, "b1.bin"));
                    await settleTurns(s.flush(), "bulk rm");
                    await flushTurns(4);
                    assert(
                      bulkProbs.length === 1 &&
                        bulkProbs[0]!.kind == "delete_refused" &&
                        bulkProbs[0]!.text.includes("6 of this document's 7 files") &&
                        bulkLogs.some((l) => l.includes(", …")) &&
                        Object.keys(roomBulk.snapshotTexts()).length === 6 &&
                        assets(roomBulk.doc).has("b1.bin"),
                      "refusing >50% (>5 files) preserves both text & binary remotely and logs ellipsis"
                    );
                  }
                );
              }
            );
          }
        );
      });
    });
  });

  // 2. adoptDisk branches: binary matches base (L923), binary matches theirHash without GET (L924/L619), binary conflicts (keepAside),
  //    text-vs-remote-binary clash (keepAside), exact TEXT_MAX new text (L898 <=), UTF-8 bytes in .bin stays binary (L898 &&),
  //    text===base & text===theirs skip (L901), partial merge on mount (L905), deleted-remote edited locally (L910), ignored folder (L942),
  //    stale diskBase & stale assetHashes pruned (L948/L949), merged log join (L951), corrupt/missing assets.json -> unknown base (L873/L877/L928/L951)!
  await withTempDir("erga-sync-adopt-edges-", async (home) => {
    const dir = join(home, "docs");
    const base = join(home, "base");
    const room = new VirtualYjsRoom("doc-adopt");
    const sameBaseBytes = new Uint8Array([10, 20, 30, 40]);
    const sameRemoteNewBytes = new Uint8Array([10, 20, 30, 99]); // remote changed while local stayed at base!
    const matchTheirBytes = new Uint8Array([50, 60, 70, 80]);
    const conflictRemoteBytes = new Uint8Array([90, 91, 92, 93]);
    const conflictLocalBytes = new Uint8Array([99, 98, 97, 96]);
    room.setAsset("same.bin", sameRemoteNewBytes);
    room.setAsset("match-their.bin", matchTheirBytes);
    room.setAsset("conflict.bin", conflictRemoteBytes);
    room.setAsset("clash.md", new Uint8Array([1, 2, 0, 3]));
    // Changed offline; the document's is as at the last sync by its blob hash (assets-doc.json).
    const offlineWas = new Uint8Array([5, 6, 7, 8]);
    room.setAsset("offline.bin", offlineWas);
    room.setText("big.md", `${"a".repeat(520 * 1024)}\nremote-end`);
    room.setText("same-theirs.md", "identical-to-remote");
    room.setText("same-base.md", "remote-updated");
    room.setText("drop-mount.html", "a\n<p>aaa XXX</p>");
    room.doc.transact(() => folders(room.doc).set(".git", true));

    const sha1_16 = (b: Uint8Array) => new Bun.CryptoHasher("sha1").update(b).digest("hex").slice(0, 16);
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(base, "text"), { recursive: true });
    writeFileSync(
      join(base, "assets.json"),
      JSON.stringify({
        "same.bin": sha1_16(sameBaseBytes),
        "match-their.bin": "0000000000000000",
        "conflict.bin": "1111111111111111",
        "stale.bin": "2222222222222222",
        "offline.bin": sha1_16(offlineWas),
      })
    );
    writeFileSync(join(base, "assets-doc.json"), JSON.stringify({ "offline.bin": sha256Hex(offlineWas) }));
    writeFileSync(join(base, "text", "big.md"), `${"a".repeat(520 * 1024)}\n`);
    writeFileSync(join(base, "text", "same-base.md"), "old-base");
    writeFileSync(join(base, "text", "drop-mount.html"), '<div class="old">a</div>\n<p>aaa bbb</p>');
    writeFileSync(join(base, "text", "removed-rem.md"), "was-synced");
    writeFileSync(join(base, "text", "stale-base.md"), "gone-from-remote");

    writeFileSync(join(dir, "same.bin"), sameBaseBytes);
    writeFileSync(join(dir, "match-their.bin"), matchTheirBytes);
    writeFileSync(join(dir, "conflict.bin"), conflictLocalBytes);
    writeFileSync(join(dir, "offline.bin"), new Uint8Array([5, 6, 7, 9]));
    writeFileSync(join(dir, "clash.md"), "local text vs remote binary");
    writeFileSync(join(dir, "big.md"), `local-start\n${"a".repeat(520 * 1024)}\n`);
    writeFileSync(join(dir, "same-theirs.md"), "identical-to-remote");
    writeFileSync(join(dir, "same-base.md"), "old-base");
    writeFileSync(join(dir, "drop-mount.html"), '<div class="new">a</div>\n<p>aaa </span>YYY</p>');
    writeFileSync(join(dir, "removed-rem.md"), "edited-after-remote-delete");
    writeFileSync(join(dir, "exact512.md"), "z".repeat(TEXT_MAX));
    writeFileSync(join(dir, "text-in-bin.bin"), "plain utf8 in binary ext");

    const putPaths: string[] = [];
    const getPaths: string[] = [];
    const adoptLogs: string[] = [];
    await withFetchStub(
      (input, init) => {
        const url = String(input);
        if (init?.method === "PUT") putPaths.push(url);
        else if (url.includes("/doc/")) getPaths.push(url);
        return room.handleFetch(input, init);
      },
      async () => {
        await withVirtualWebSocket({ onConnect: (ws) => room.onWsConnect(ws), onSend: (ws, data) => room.onWsSend(ws, data) }, async () => {
          const sync = new YjsDiskSync({
            origin,
            docId: "doc-adopt",
            dir,
            base,
            token: async () => "tok",
            watch: createVirtualWatcher().watch,
            log: (l) => adoptLogs.push(l),
          });
          try {
            await settleTurns(sync.start(), "adopt edges start");
            await flushTurns(4);
            assert(
              putPaths.length === 2 &&
                putPaths.some((u) => u.endsWith("/api/files/text-in-bin.bin")) &&
                !files(room.doc).has("text-in-bin.bin"),
              `puts=${JSON.stringify(putPaths)}`
            );
            assert(
              sync.merged.includes("offline.bin") &&
                !sync.kept.some((k) => k.startsWith("offline.bin")) &&
                room.binaryFiles.get("offline.bin")?.[3] === 9,
              "offline.bin uploaded, not kept aside"
            );
            assert(!getPaths.some((u) => u.endsWith("/doc/match-their.bin")), "match-their.bin skips GET download via assetHashes hit");
            assert(
              !sync.merged.includes("same.bin") &&
                !sync.kept.some((k) => k.startsWith("same.bin")) &&
                Buffer.from(readFileSync(join(dir, "same.bin"))).equals(sameRemoteNewBytes),
              "hash==base binary takes remote bytes without merge/keepAside"
            );
            assert(
              !sync.merged.includes("match-their.bin") &&
                !sync.kept.some((k) => k.startsWith("match-their.bin")) &&
                !sync.merged.includes("same-theirs.md") &&
                !sync.kept.some((k) => k.startsWith("same-theirs.md")) &&
                !sync.merged.includes("same-base.md") &&
                readFileSync(join(dir, "same-base.md"), "utf8") === "remote-updated",
              "matching base or theirs skips merge/keepAside and updates same-base from remote"
            );
            assert(
              sync.kept.some((k) => k.startsWith("conflict.bin.offline-")) &&
                sync.kept.some((k) => k.startsWith("clash.md.offline-")) &&
                sync.kept.some((k) => k.startsWith("removed-rem.md.offline-")),
              "conflicting binary, text-vs-binary clash, and edited remotely-deleted file kept aside"
            );
            assert(
              sync.merged.includes("big.md") &&
                sync.merged.includes("exact512.md") &&
                files(room.doc).has("exact512.md") &&
                room.snapshotTexts()["big.md"]?.startsWith("local-start\n") &&
                room.snapshotTexts()["big.md"]?.endsWith("\nremote-end"),
              "large >512KB existing text merges and a new text of exactly TEXT_MAX adopts as text"
            );
            assert(
              adoptLogs.some((l) =>
                l.includes('partial merge on mount drop-mount.html: 2 change(s) not applied (line 1 <div class="old">, line 2)')
              ) &&
                !adoptLogs.some((l) => l.includes("partial merge on mount big.md:")) &&
                adoptLogs.some((l) => l.includes("merged what changed while unmounted:") && l.includes(", ")),
              "mount partial-merge and comma-joined merged summary logged accurately"
            );
            assert(
              !existsSync(join(dir, ".git")) &&
                !existsSync(join(base, "text", "stale-base.md")) &&
                existsSync(join(base, "text", "big.md")) &&
                !readFileSync(join(base, "assets.json"), "utf8").includes("stale.bin") &&
                readFileSync(join(base, "assets.json"), "utf8").includes("same.bin"),
              "ignored remote folder skipped; stale base text & stale assetHashes pruned while live entries preserved"
            );
          } finally {
            await sync.stop();
          }

          // Corrupt assets.json AND missing assets.json -> loadBase returns false -> brand new local text & binary kept aside, 0 merged log!
          for (const kind of ["corrupt", "missing"] as const) {
            const d2 = join(home, `docs-${kind}`);
            const b2 = join(home, `base-${kind}`);
            mkdirSync(d2, { recursive: true });
            if (kind === "corrupt") {
              mkdirSync(b2, { recursive: true });
              writeFileSync(join(b2, "assets.json"), "{not-valid-json");
            }
            writeFileSync(join(d2, "brand-new.md"), "new-local-text");
            writeFileSync(join(d2, "brand-new.bin"), new Uint8Array([7, 8, 9, 0]));
            const logs2: string[] = [];
            const sync2 = new YjsDiskSync({
              origin,
              docId: "doc-adopt",
              dir: d2,
              base: b2,
              token: async () => "tok",
              watch: createVirtualWatcher().watch,
              log: (l) => logs2.push(l),
            });
            try {
              await settleTurns(sync2.start(), `${kind} base start`);
              assert(
                sync2.kept.some((k) => k.startsWith("brand-new.md.offline-")) &&
                  sync2.kept.some((k) => k.startsWith("brand-new.bin.offline-")) &&
                  sync2.merged.length === 0 &&
                  !logs2.some((l) => l.includes("merged what changed while unmounted:")),
                `${kind} assets.json treated as unknown base: keeps aside new text+binary and logs no merged summary`
              );
            } finally {
              await sync2.stop();
            }
          }
        });
      }
    );
  });

  // 3. rooted(): "is gone" via pollDisk (L683) + closed guard (L283), "was replaced" blocks edits from syncing (L300/L778/L991), and "cannot be read"
  await withTempDir("erga-sync-rooted-", async (home) => {
    const room = new VirtualYjsRoom("doc-root");
    room.setText("safe.md", "keep");

    await withControlledTimers(async (timers) => {
      await withControlledIntervals(async (intervals) => {
        const probsGone: SyncProblem[] = [];
        await withMountedRoom(room, home, "gone", { pollEveryMs: 888, onProblem: (p) => probsGone.push(p) }, async (s, d) => {
          rmSync(d, { recursive: true, force: true });
          intervals.fireMatching(888);
          await waitForCondition(() => probsGone.length === 1, null, "pollDisk reported lost mount");
          assert(
            probsGone[0]!.kind == "mount_lost" &&
              probsGone[0]!.text.includes("is gone") &&
              timers.count() === 0 &&
              room.snapshotTexts()["safe.md"] === "keep",
            "deleted mount dir via pollDisk reports 'is gone', schedules 0 timers, deletes nothing remotely"
          );
          await settleTurns(s.flush(), "post-lost flush");
          assert(probsGone.length === 1, "rooted() returns false cleanly after closed without duplicate onProblem");
        });

        const probsRep: SyncProblem[] = [];
        await withMountedRoom(room, home, "rep", { onProblem: (p) => probsRep.push(p) }, async (s, d) => {
          renameSync(d, join(home, "docs-rep-old"));
          mkdirSync(d, { recursive: true });
          writeFileSync(join(d, "safe.md"), "MUTATED-IN-REPLACED-DIR");
          room.setText("safe.md", "REMOTE-AFTER-REPLACE");
          await settleTurns(s.flush(), "rooted rep flush");
          assert(
            probsRep.length === 1 &&
              probsRep[0]!.kind == "mount_lost" &&
              probsRep[0]!.text.includes("was replaced") &&
              room.snapshotTexts()["safe.md"] === "REMOTE-AFTER-REPLACE" &&
              readFileSync(join(d, "safe.md"), "utf8") === "MUTATED-IN-REPLACED-DIR",
            "replaced mount dir stops sync without writing remote edits into replacement dir or syncing local edits"
          );
        });

        const probsNR: SyncProblem[] = [];
        await withMountedRoom(room, home, "noread", { onProblem: (p) => probsNR.push(p) }, async (s, d) => {
          chmodSync(d, 0o000);
          try {
            await settleTurns(s.flush(), "rooted noread flush");
          } finally {
            chmodSync(d, 0o700);
          }
          if (process.getuid?.() !== 0) {
            assert(
              probsNR.length === 1 && probsNR[0]!.kind == "mount_lost" && probsNR[0]!.text.includes("cannot be read"),
              "unreadable mount dir reports lost:true with 'cannot be read'"
            );
          }
        });
      });
    });
  });
}
