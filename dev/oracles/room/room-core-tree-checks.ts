// Write-commit, sayStored, push, fileChanged, and tree-operation boundary checks for `document/room/room.ts`.

import * as Effect from "effect/Effect";
import * as Y from "yjs";
import { MSG_STORED, MSG_SYNC, roomMessage, writeUpdate } from "../../../contracts/room/yjs.ts";
import {
  assetsById,
  authors,
  idAt,
  DocSet,
  folders,
  TEXT_MAX,
  assetAt,
  dropFile,
  putAsset,
  putText,
  textAt,
} from "../../../document/model/content.ts";
import { Room, digest } from "../../../document/room/room.ts";
import { until } from "../../../tests/helpers/until.ts";
import {
  ADA,
  ADA_AUTHOR,
  captureLocalUpdate,
  check,
  dec,
  decodeStoredFrame,
  enc,
  expectStoreError,
  makeMemoryEnv,
  withRoom,
} from "./room-core-checks.ts";

export async function checkWritesCommitsAndSayStored(failures: string[]): Promise<void> {
  const env = makeMemoryEnv({ "a.html": enc("<p>a</p>"), "pic.png": new Uint8Array([9, 8, 7]) });
  const storedBroadcasts: Map<number, number>[] = [];
  const logs: string[] = [];
  await withRoom(
    Room.make({ writeDelay: 60_000, fileDelay: 60_000, log: (l) => logs.push(l) }).pipe(Effect.provide(env.layer())),
    null,
    async (room) => {
      room.tell = (msg) => {
        if (msg[0] === MSG_STORED) storedBroadcasts.push(decodeStoredFrame(msg));
      };
      // Clean flush -> 0 commits, 0 MSG_STORED.
      env.commits.length = 0;
      await Effect.runPromise(room.flush);
      check(failures, env.commits.length === 0 && storedBroadcasts.length === 0, "clean flush skips commit and MSG_STORED");

      // Title-only change: writes.paths empty, unsaved non-empty -> saved=false; save writes update only -> saved=true & MSG_STORED!
      room.setTitle("T1");
      check(failures, !room.saved, "unsaved-only change makes room.saved=false");
      await Effect.runPromise(room.save);
      check(
        failures,
        room.saved &&
          env.commits.length === 1 &&
          env.commits[0]!.updates.size > 0 &&
          env.commits[0]!.write.length === 0 &&
          env.commits[0]!.remove.length === 0 &&
          storedBroadcasts.length === 1 &&
          storedBroadcasts[0]!.has(room.doc.clientID),
        "save on metadata-only change commits update, sets saved=true, broadcasts MSG_STORED"
      );

      // File edit on lazy store: save writes journal ONLY (later=["a.html"]), NO MSG_STORED, saved still false!
      env.commits.length = 0;
      storedBroadcasts.length = 0;
      room.as(ADA, () => textAt(room.doc, "a.html")!.insert(3, "1"));
      await Effect.runPromise(room.save);
      check(
        failures,
        env.commits.length === 1 &&
          env.commits[0]!.write.length === 0 &&
          env.commits[0]!.unwritten.includes("a.html") &&
          storedBroadcasts.length === 0 &&
          !room.saved &&
          dec(env.disk.get("a.html")!) === "<p>a</p>",
        "save writes journal only (not lazy files), broadcasts no MSG_STORED, leaves saved=false"
      );
      // Repeated save while waiting & unsaved=[] -> 0 commits (c.later.length == before.paths.size)!
      await Effect.runPromise(room.save);
      check(failures, env.commits.length === 1, "repeated save while waiting with no new updates skips commit");

      // Flush writes a.html with update=null, broadcasts MSG_STORED, compacts with "log"! The room's compactor runs
      // after the call, apart from it (a version's call never waits for a snapshot).
      env.compactReasons.length = 0;
      await Effect.runPromise(room.flush);
      await until(() => env.compactReasons.includes("log"));
      check(
        failures,
        env.commits.length === 2 &&
          env.commits[1]!.updates.size === 0 &&
          env.commits[1]!.write.length === 1 &&
          dec(env.disk.get("a.html")!) === "<p>1a</p>" &&
          env.compactReasons.includes("log") &&
          storedBroadcasts.length === 1,
        "flush writes waiting file with update=null, compacts with 'log', broadcasts MSG_STORED"
      );

      // Tab edit advances ONLY tab client 303 -> sayStored broadcasts ONLY client 303 (omits unchanged room.doc.clientID)!
      const tabDoc = new DocSet({ clientID: 303 });
      Y.applyUpdate(tabDoc.tree, Y.encodeStateAsUpdate(room.doc.tree));
      const c = room.connect(ADA, () => {})!;
      const tabUp = captureLocalUpdate(tabDoc, () => {
        authors(tabDoc.tree).set("303", ADA_AUTHOR);
        textAt(tabDoc, "a.html")!.insert(3, "2");
      });
      c.receive(roomMessage(MSG_SYNC, (e) => writeUpdate(e, tabUp)));
      storedBroadcasts.length = 0;
      await Effect.runPromise(room.flush);
      check(
        failures,
        storedBroadcasts.length === 1 && storedBroadcasts[0]!.has(303) && !storedBroadcasts[0]!.has(room.doc.clientID),
        "sayStored sends only newly advanced client clocks"
      );
      c.close();

      // look() "same" (edit then revert), "asset" (temp text over asset then deleted), "gone" (deleted text file).
      env.commits.length = 0;
      room.as(ADA, () => {
        const t = textAt(room.doc, "a.html")!;
        t.insert(0, "X");
        t.delete(0, 1);
      });
      await Effect.runPromise(room.flush);
      check(failures, env.commits.length === 1 && env.commits[0]!.write.length === 0, "look returns 'same' when text matches stored");

      env.commits.length = 0;
      const pic = idAt(room.doc, "pic.png")!;
      room.as(ADA, () => room.doc.tree.getMap("files").set(pic, new Y.Text("tmp")));
      room.as(ADA, () => room.doc.tree.getMap("files").delete(pic));
      await Effect.runPromise(room.flush);
      check(
        failures,
        env.commits.length === 1 && !env.commits[0]!.remove.includes("pic.png") && env.disk.has("pic.png"),
        "look returns 'asset' and does not remove existing asset"
      );

      env.commits.length = 0;
      room.as(ADA, () => dropFile(room.doc, "a.html"));
      await Effect.runPromise(room.flush);
      check(
        failures,
        env.commits.length === 1 && env.commits[0]!.remove.includes("a.html") && !env.disk.has("a.html"),
        "look returns 'gone' and removes deleted text file"
      );

      // Failed commit preserves unsaved Yjs updates for the retry!
      await Effect.runPromise(room.create("rec.html", "BASE", ADA));
      const snapBeforeFail = Y.encodeStateAsUpdate(room.doc.tree);
      env.commits.length = 0;
      room.as(ADA, () => textAt(room.doc, "rec.html")!.insert(4, "_RECOVERED"));
      env.setFailCommitOnce(true);
      await Effect.runPromise(room.flush);
      check(failures, !room.saved && env.commits.length === 0, "failed commit leaves room unsaved");
      await Effect.runPromise(room.flush);
      const retryCommit = env.commits[0];
      const replay = new DocSet();
      Y.applyUpdate(replay.tree, snapBeforeFail);
      if (retryCommit?.updates.get("")) Y.applyUpdate(replay.tree, retryCommit.updates.get("")!);
      check(
        failures,
        retryCommit?.updates.get("") != null && textAt(replay, "rec.html")?.toString() === "BASE_RECOVERED",
        "failed commit preserves unsaved journal updates on retry"
      );

      // compact failure in write() and settle() ("cut") caught and logged without failing.
      logs.length = 0;
      env.compactReasons.length = 0;
      env.setFailCompactOnce(true);
      room.as(ADA, () => textAt(room.doc, "rec.html")!.insert(0, "C"));
      await Effect.runPromise(room.flush);
      await until(() => logs.some((l) => l.includes("compact log boom")));
      check(
        failures,
        logs.some((l) => l.includes("compact log boom")),
        "write catches compact failure"
      );
      logs.length = 0;
      env.compactReasons.length = 0;
      env.setFailCompactOnce(true);
      await Effect.runPromise(room.settle);
      await until(() => logs.some((l) => l.includes("compact cut boom")));
      check(
        failures,
        env.compactReasons.includes("cut") && logs.some((l) => l.includes("compact cut boom")),
        "settle compacts with 'cut' and catches failure"
      );

      // Leave an edit for Scope.close finalizer to flush!
      room.as(ADA, () => textAt(room.doc, "rec.html")!.insert(0, "FINAL_"));
    }
  );
  check(failures, dec(env.disk.get("rec.html")!) === "FINAL_CBASE_RECOVERED", "Scope.close finalizer flushes unsaved edits");
}

export async function checkPushFileChangedAndTreeOps(failures: string[]): Promise<void> {
  const env = makeMemoryEnv({
    "index.html": enc("<p>init</p>"),
    "lazy.html": enc("<p>lazy</p>"),
    "bin.dat": new Uint8Array([1, 2, 3]),
  });
  const logs: string[] = [];
  await withRoom(
    Room.make({ writeDelay: 60_000, fileDelay: 60_000, log: (l) => logs.push(l) }).pipe(Effect.provide(env.layer())),
    null,
    async (room) => {
      // 1. push boundaries: TEXT_MAX exact vs +1, new file stale etag=null, idempotent no-op, disk-same + room-dirty merge,
      //    out-of-band disk base, push matching already-edited room text, replacing asset with text.
      const rExact = await Effect.runPromise(room.push("exact.txt", "a".repeat(TEXT_MAX), "storage", null, ADA));
      const rOver = await Effect.runPromise(room.push("over.txt", "a".repeat(TEXT_MAX + 1), "storage", null, ADA));
      check(failures, rExact.ok && !rOver.ok && rOver.reason === "binary", "push enforces exact TEXT_MAX boundary");

      const rNewStale = await Effect.runPromise(room.push("brandnew.html", "hi", "storage", "deadbeef", ADA));
      check(
        failures,
        !rNewStale.ok && rNewStale.reason === "stale" && rNewStale.etag === null,
        "push new file with stale ifMatch returns etag:null"
      );

      env.commits.length = 0;
      const rSame = await Effect.runPromise(room.push("index.html", "<p>init</p>", "storage", null, ADA));
      check(failures, rSame.ok && env.commits.length === 0, "idempotent push skips commit");

      // Room has unsaved edit, disk still has "<p>init</p>", push sends "<p>init</p>" -> MUST NOT short-circuit!
      room.as(ADA, () => textAt(room.doc, "index.html")!.insert(3, "ROOM_"));
      const rDirtySameDisk = await Effect.runPromise(room.push("index.html", "<p>init</p>", "storage", null, ADA));
      check(
        failures,
        rDirtySameDisk.ok &&
          dec(env.disk.get("index.html")!) === "<p>ROOM_init</p>" &&
          rDirtySameDisk.etag === digest(env.disk.get("index.html")!),
        "push with disk==incoming but dirty room merges and flushes immediately"
      );

      // Push where disk changed out-of-band to old text and push sends that same old text while room is clean (writes.paths empty):
      // take() sees text==base (no noteDirty), so ONLY takeText's step({ on: "edited", paths: [path] }) marks it for write(true)!
      await Effect.runPromise(room.flush);
      const roomCleanText = room.text("index.html")!;
      env.disk.set("index.html", enc("<p>old-disk</p>"));
      const rMatchBase = await Effect.runPromise(room.push("index.html", "<p>old-disk</p>", "storage", null, ADA));
      check(
        failures,
        rMatchBase.ok && dec(env.disk.get("index.html")!) === roomCleanText,
        "push with text==disk on clean room writes room text via takeText step"
      );

      // Out-of-band disk change ("v1" -> "v2") before push ("v3" based on "v2"): base updated from disk!
      await Effect.runPromise(room.create("oob.html", "line1\nline2", ADA));
      env.disk.set("oob.html", enc("line1\nDISK2"));
      room.as(ADA, () => textAt(room.doc, "oob.html")!.insert(0, "HEAD\n"));
      const rOob = await Effect.runPromise(room.push("oob.html", "line1\nDISK2\nPUSH3", "storage", digest(enc("line1\nDISK2")), ADA));
      check(failures, rOob.ok && room.text("oob.html") === "HEAD\nline1\nline2\nPUSH3", "push sets stored base from disk before merging");

      // Replacing a binary asset with text via push deletes from assets.
      await Effect.runPromise(room.putBlob("swap.html", { hash: "c".repeat(64), size: 3, at: 1 }, ADA));
      check(failures, assetAt(room.doc, "swap.html") != null, "swap.html starts as asset");
      const rSwap = await Effect.runPromise(room.push("swap.html", "<p>now text</p>", "storage", null, ADA));
      check(
        failures,
        rSwap.ok && !(assetAt(room.doc, "swap.html") != null) && room.text("swap.html") === "<p>now text</p>",
        "push text over asset removes asset entry"
      );

      // 2. fileChanged: identical disk is no-op (no "changed on disk" log even with dirty room), binary add/same-hash/delete, 2-hunk partial!
      logs.length = 0;
      let upCount = 0;
      const countUp = () => upCount++;
      room.doc.tree.on("update", countUp);
      await Effect.runPromise(room.fileChanged("index.html"));
      room.doc.tree.off("update", countUp);
      check(
        failures,
        upCount === 0 && !logs.some((l) => l.includes("partial merge") || l.includes("changed on disk")),
        "identical fileChanged emits 0 updates and 0 logs"
      );

      env.disk.set("newbin.dat", new Uint8Array([4, 5, 6]));
      await Effect.runPromise(room.fileChanged("newbin.dat"));
      check(failures, assetAt(room.doc, "newbin.dat") === digest(new Uint8Array([4, 5, 6])), "fileChanged adds binary asset");
      let binAssetWrites = 0;
      const onBinAsset = () => binAssetWrites++;
      assetsById(room.doc).observe(onBinAsset);
      await Effect.runPromise(room.fileChanged("newbin.dat"));
      assetsById(room.doc).unobserve(onBinAsset);
      check(failures, binAssetWrites === 0, "fileChanged with identical binary hash skips assets.set");
      env.disk.delete("newbin.dat");
      await Effect.runPromise(room.fileChanged("newbin.dat"));
      check(failures, !(assetAt(room.doc, "newbin.dat") != null), "fileChanged removes deleted binary asset");

      // Two-hunk conflicting tag edits on disk -> both dropped (changes.empty=true), comma-joined log, line 810 marks dirty!
      await Effect.runPromise(room.create("tags2.html", '<p class="alpha">1</p>\n<p class="beta">2</p>\n', ADA));
      room.as(ADA, () => {
        const t = textAt(room.doc, "tags2.html")!;
        const i1 = t.toString().indexOf('"alpha"');
        t.delete(i1, 7);
        t.insert(i1, '"live1"');
        const i2 = t.toString().indexOf('"beta"');
        t.delete(i2, 6);
        t.insert(i2, '"live2"');
      });
      await Effect.runPromise(room.save);
      env.disk.set("tags2.html", enc('<p class="al⟦1⟧pha">1</p>\n<p class="be⟦2⟧ta">2</p>\n'));
      logs.length = 0;
      await Effect.runPromise(room.fileChanged("tags2.html"));
      check(
        failures,
        logs.some((l) => l.includes("partial merge on tags2.html: 2 change(s)") && l.includes(", ")) && !room.saved,
        "fileChanged 2-hunk partial logs comma-joined drops and marks dirty for flush"
      );
      await Effect.runPromise(room.flush);
      check(
        failures,
        dec(env.disk.get("tags2.html")!) === '<p class="live1">1</p>\n<p class="live2">2</p>\n',
        "flush writes intact HTML back"
      );

      // 3. onTree microtask coalescing across two separate synchronous transactions in one burst + second burst.
      let treeTicks = 0;
      const stopTree = room.onTree(() => treeTicks++);
      room.as(ADA, () => putText(room.doc, "imp/f1.txt", new Y.Text("1")));
      room.as(ADA, () => putText(room.doc, "imp/f2.txt", new Y.Text("2")));
      await Promise.resolve();
      const afterBurst1 = treeTicks;
      room.as(ADA, () => putText(room.doc, "imp/f3.txt", new Y.Text("3")));
      await Promise.resolve();
      stopTree();
      check(failures, afterBurst1 === 1 && treeTicks === 2, "onTree coalesces per microtask burst and resets for next burst");
      check(
        failures,
        room.exists("imp") === "folder" && room.exists("im") === null,
        "exists finds implicit ancestor folder and rejects non-boundary prefix"
      );

      // 4. Tree ops on lazy StateStore: mkdir (write(false) keeps lazy.html unwritten), create (write(true)),
      //    remove top-level vs nested vs folder (keeps sibling), removeOne, putBlob order/dup/error, move, moveFile.
      room.as(ADA, () => textAt(room.doc, "lazy.html")!.insert(3, "WAIT"));
      await Effect.runPromise(room.save);
      env.ops.length = 0;
      await Effect.runPromise(room.mkdir("d1/d2/d3", ADA));
      check(
        failures,
        folders(room.doc).get("d1") === true &&
          folders(room.doc).get("d1/d2") === true &&
          folders(room.doc).get("d1/d2/d3") === true &&
          env.ops.includes("mkdir:d1/d2/d3") &&
          dec(env.disk.get("lazy.html")!) === "<p>lazy</p>",
        "mkdir adds all ancestor folders=true, calls store.mkdir, writes journal only (not lazy files)"
      );
      check(failures, room.exists("d1/d2/d3") === "folder", "exists finds explicit empty folder");

      await Effect.runPromise(room.create("imm.html", "<p>imm</p>", ADA));
      check(failures, dec(env.disk.get("imm.html")!) === "<p>imm</p>", "create flushes immediately on lazy store");

      // Helper to mark lazy.html as waiting on disk so we can prove write(true) vs write(false) on tree ops!
      let lazySeq = 0;
      const seedLazy = async () => {
        const tag = `W${++lazySeq}`;
        room.as(ADA, () => textAt(room.doc, "lazy.html")!.insert(3, tag));
        await Effect.runPromise(room.save);
        return room.text("lazy.html")!;
      };

      env.ops.length = 0;
      const lazyBeforeRm = await seedLazy();
      await Effect.runPromise(room.remove("imm.html", ADA));
      check(
        failures,
        !env.disk.has("imm.html") && !env.ops.some((o) => o.startsWith("mkdir:")) && dec(env.disk.get("lazy.html")!) === lazyBeforeRm,
        "remove top-level file flushes all waiting files (write(true)) and skips mkdir"
      );

      // Nested implicit folder kept when its only file is removed!
      await Effect.runPromise(room.create("impkeep/only.html", "<p>1</p>", ADA));
      env.ops.length = 0;
      await Effect.runPromise(room.remove("impkeep/only.html", ADA));
      check(
        failures,
        folders(room.doc).get("impkeep") === true && env.ops.includes("mkdir:impkeep"),
        "remove nested file materializes parent folder"
      );

      // Folder remove keeps sibling rmf2, flushes waiting files (write(true)), and calls rmdir("rmf").
      await Effect.runPromise(room.mkdir("rmf/sub", ADA));
      await Effect.runPromise(room.mkdir("rmf2", ADA));
      await Effect.runPromise(room.create("rmf/a.html", "a", ADA));
      const lazyBeforeRmf = await seedLazy();
      env.ops.length = 0;
      await Effect.runPromise(room.remove("rmf", ADA));
      check(
        failures,
        !folders(room.doc).has("rmf") &&
          !folders(room.doc).has("rmf/sub") &&
          folders(room.doc).has("rmf2") &&
          !env.disk.has("rmf/a.html") &&
          dec(env.disk.get("lazy.html")!) === lazyBeforeRmf &&
          env.ops.includes("rmdir:rmf"),
        "remove folder deletes folder/children immediately (write(true)), preserves sibling, calls rmdir"
      );

      await Effect.runPromise(room.create("one.html", "1", ADA));
      const lazyBeforeOne = await seedLazy();
      check(
        failures,
        (await Effect.runPromise(room.removeOne("one.html", ADA))) === true &&
          !env.disk.has("one.html") &&
          dec(env.disk.get("lazy.html")!) === lazyBeforeOne,
        "removeOne flushes immediately (write(true))"
      );

      // putBlob ordering (text removed & committed with write(true) BEFORE store.putBlob), duplicate hash flushes write(true)!
      await Effect.runPromise(room.create("pb.html", "old", ADA));
      const lazyBeforePbText = await seedLazy();
      env.ops.length = 0;
      let lazyFlushedBeforePutBlob = false;
      const origPutBlob = env.disk.get("lazy.html");
      await Effect.runPromise(room.putBlob("pb.html", { hash: "1".repeat(64), size: 2, at: 1 }, ADA));
      const rmIdx = env.ops.findIndex((o) => o.startsWith("commit:") && o.includes("r=pb.html"));
      const pbIdx = env.ops.findIndex((o) => o.startsWith("putBlob:pb.html:"));
      lazyFlushedBeforePutBlob = rmIdx >= 0 && env.ops[rmIdx]!.includes("w=lazy.html");
      check(
        failures,
        rmIdx >= 0 &&
          pbIdx > rmIdx &&
          lazyFlushedBeforePutBlob &&
          origPutBlob !== undefined &&
          dec(env.disk.get("lazy.html")!) === lazyBeforePbText,
        "putBlob over text commits text removal with write(true) before store.putBlob"
      );

      const lazyBeforePbDup = await seedLazy();
      env.ops.length = 0;
      let assetWrites = 0;
      assetsById(room.doc).observe(() => assetWrites++);
      await Effect.runPromise(room.putBlob("pb.html", { hash: "1".repeat(64), size: 2, at: 2 }, ADA));
      check(
        failures,
        assetWrites === 0 && !env.ops.some((o) => o.includes("r=pb.html")) && dec(env.disk.get("lazy.html")!) === lazyBeforePbDup,
        "putBlob with same hash skips assets.set/text delete and still flushes write(true)"
      );

      // Move top-level (no mkdir), nested (keeps parent), folder (moves empty subfolders, keeps sibling, calls rmdir).
      await Effect.runPromise(room.create("topmv.html", "T", ADA));
      env.ops.length = 0;
      await Effect.runPromise(room.move("topmv.html", "topmv2.html", ADA));
      check(
        failures,
        !env.ops.some((o) => o.startsWith("mkdir:")) && dec(env.disk.get("topmv2.html")!) === "T" && !env.disk.has("topmv.html"),
        "move top-level file skips mkdir and flushes immediately"
      );

      await Effect.runPromise(room.create("mvdir/only.html", "M", ADA));
      env.ops.length = 0;
      await Effect.runPromise(room.move("mvdir/only.html", "elsewhere.html", ADA));
      check(
        failures,
        folders(room.doc).get("mvdir") === true && env.ops.includes("mkdir:mvdir"),
        "move nested file preserves parent folder"
      );

      await Effect.runPromise(room.mkdir("src/empty-sub", ADA));
      await Effect.runPromise(room.mkdir("src2", ADA));
      await Effect.runPromise(room.create("src/f.html", "F", ADA));
      env.ops.length = 0;
      await Effect.runPromise(room.move("src", "dst", ADA));
      check(
        failures,
        folders(room.doc).has("dst/empty-sub") &&
          folders(room.doc).has("src2") &&
          !folders(room.doc).has("dst2") &&
          !folders(room.doc).has("src") &&
          dec(env.disk.get("dst/f.html")!) === "F" &&
          env.ops.includes("rmdir:src"),
        "move folder relocates nested empty subfolders, preserves sibling, flushes and rmdirs source"
      );

      // moveFile: blob ref + copy=true (keeps assets hash over ref.hash), copy=false (no dst asset), binary with ref=null uses writeBytes,
      // binary with read=null returns quietly!
      await Effect.runPromise(room.putBlob("b1.png", { hash: "2".repeat(64), size: 3, at: 1 }, ADA));
      room.as(ADA, () => putAsset(room.doc, "b1.png", "custom-asset-hash"));
      env.ops.length = 0;
      await Effect.runPromise(room.move("b1.png", "b2.png", ADA));
      check(
        failures,
        env.ops.includes("copy:b1.png->b2.png") && assetAt(room.doc, "b2.png") === "custom-asset-hash",
        "moveFile copies blob ref and preserves existing assets hash"
      );

      env.setCopyReturns(false);
      await Effect.runPromise(room.move("b2.png", "b3.png", ADA));
      check(failures, !(assetAt(room.doc, "b3.png") != null), "moveFile skips asset set when store.copy returns false");
      env.setCopyReturns(true);

      // bin.dat has NO ref (only disk bytes) while store.copy & store.writeBytes both exist -> MUST use writeBytes, NOT copy!
      env.ops.length = 0;
      await Effect.runPromise(room.move("bin.dat", "bin2.dat", ADA));
      check(
        failures,
        !env.ops.some((o) => o.startsWith("copy:bin.dat")) &&
          env.ops.includes("writeBytes:bin2.dat:3") &&
          assetAt(room.doc, "bin2.dat") === digest(new Uint8Array([1, 2, 3])),
        "moveFile falls back to read+writeBytes when ref is null"
      );

      // Missing bytes on read during move returns quietly without calling writeBytes.
      env.disk.delete("bin2.dat");
      env.ops.length = 0;
      await Effect.runPromise(room.move("bin2.dat", "bin3.dat", ADA));
      check(
        failures,
        !env.ops.some((o) => o.startsWith("writeBytes:")) && !(assetAt(room.doc, "bin3.dat") != null),
        "moveFile handles null read"
      );
    }
  );

  // Store without optional putBlob, rmdir, copy, writeBytes: exact error messages & safe folder ops!
  const minEnv = makeMemoryEnv({ "x.bin": new Uint8Array([7, 8]) });
  minEnv.setCaps({ putBlob: false, rmdir: false, copy: false, writeBytes: false });
  await withRoom(Room.make({ writeDelay: 60_000, fileDelay: 60_000 }).pipe(Effect.provide(minEnv.layer())), null, async (room) => {
    const putMsg = await expectStoreError(room.putBlob("x.bin", { hash: "a", size: 1, at: 1 }, ADA));
    check(failures, putMsg === "this document keeps no files but text", "putBlob without store.putBlob returns exact error");
    const mvMsg = await expectStoreError(room.move("x.bin", "y.bin", ADA));
    check(failures, mvMsg.includes("can't be moved here"), "move binary without writeBytes fails with StoreError");
    await Effect.runPromise(room.mkdir("f1", ADA));
    await Effect.runPromise(room.move("f1", "f2", ADA));
    await Effect.runPromise(room.remove("f2", ADA));
    check(failures, room.exists("f2") === null, "move and remove folder work without store.rmdir");
  });
}
