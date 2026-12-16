// Erga Oracle for Page Runtime offline IndexedDB replica store (`page-runtime/room/kept.ts`).
//
// Survivors: 146 of the 178 faults that gaps.ts plants in kept.ts are caught.
//   - The upgrade's guards, lines 61 and 65 (4): a new database has no room to move, and a v1 one has no `bases`
//     store: the same result.
//   - The end of the cursor and a v1 room with no texts (2): the callback throws, and the fake database goes on.
//   - `if (d)` in withDb (1): with no database the call throws and is caught: null either way.
//   - readKept's `!room || !parts.length` (2): no history leaves a record without rows, or rows without a record.
//   - One update merged, one row written again (4): merging a single update gives it back.
//   - claimKept's `b.text != null` (1): only the hash row has no text, and its path is "".
//   - `typeof document` and the listeners taken off at a stop (9): the histories have a document, and after a stop
//     nothing waits, so a late flush writes nothing.
//   - A first write's `parts` and its second `pending = []` (2): the first write takes the document's whole state.
//   - `if (!fresh && !parts?.length && !texts) return` (1): a write with nothing in it adds nothing.
//   - `was?.epoch ?? null` (1): keepStep treats undefined as null.
//   - `cleared || !initialSv` at line 208 (1): differs only for an empty document.
//   - `effect == "record"` (1): a record comes with an add; its work done at the add too writes the same rows.
//   - `state == "refused"` (2): a refused keeper writes nothing, whether or not it stops listening.
//   - `pendingBase ? … : …` (1): spreading null adds nothing.

import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { applyDocs, DocSet, readDocs } from "../../../document/model/content.ts";
import { claimKept, keepReplica, readKept, textHash, readDrafts, writeDraft } from "../../../page-runtime/room/kept.ts";
import { COALESCE_DEBOUNCE_MS, COALESCE_MAX_WAIT_MS } from "../../../shared/coalesce.ts";
import { KEPT_DB } from "../../../shared/offline.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { flushMicrotasks, saveGlobals, withFakeTimers } from "./room-timers.ts";
import { createFakeIndexedDB, FakeIDBOpenReq } from "../../../tests/helpers/fake-indexeddb.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ===========================================================================
// ORACLE: `kept.ts` (IndexedDB Yjs replica persistence, migration, claiming)
// ===========================================================================

function referenceTextHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  return `${text.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

const KeptCaseSchema = Schema.Struct({
  room: Schema.Literals(["doc-a", "doc-b"]),
  initialText: Schema.Literals(["hello", "world"]),
  edit1: Schema.Literals([" foo", " bar"]),
  edit2: Schema.Literals(["!", "?"]),
  timescale: Schema.Literals([1, 0.5]),
  extraTag: Schema.Literals(["shell-v1", "page-v2"]),
});

function docText(doc: DocSet): string {
  return doc.tree.getText("main").toString();
}

/** A set with a kept replica's docs in it (document/model/content.ts, writeDocs). */
function setOf(update: Uint8Array): DocSet {
  const d = new DocSet();
  applyDocs(d, readDocs(update));
  return d;
}

function applyUpdateToText(update: Uint8Array): string {
  return docText(setOf(update));
}

defineOracle({
  id: "page.room.kept-replica-idb",
  owns: ["page-runtime/room/kept.ts"],
  law: {
    id: "kept-idb-migration-coalesce-claim-and-epoch-safety",
    statement:
      "textHash computes length + dual FNV-1a hashes; readKept merges multi-part updates into one and exposes only hash indexes; claimKept atomically takes a matching-epoch replica and its full bases once; keepReplica migrates v1 inline bases, skips redundant empty deltas on matching initialSv, coalesces bursts without touching bases on edit-only writes, flushes on hidden/pagehide/flush()/stop(true), discards on stop(false), stops on epoch takeover, and obeys sign-out undo.",
    authority: "page-runtime/room/kept.ts",
  },
  arbitrary: Arbitrary.schema(KeptCaseSchema),
  histories: {
    fixedSeeds: [7, 23, 59],
    runs: 6,
    fixed: [
      {
        name: "standard-doc-a-full-lifecycle",
        enters: [
          "kept-v1-migrated",
          "kept-empty-delta-skipped",
          "kept-edit-skips-bases-store",
          "kept-multi-update-compacted",
          "kept-claim-exclusive",
          "kept-epoch-refused-stops",
          "kept-stop-discard-and-save",
          "kept-signout-blocks-and-undoes",
        ],
        history: { room: "doc-a", initialText: "hello", edit1: " foo", edit2: "!", timescale: 1, extraTag: "shell-v1" },
      },
      {
        name: "scaled-doc-b-full-lifecycle",
        history: { room: "doc-b", initialText: "world", edit1: " bar", edit2: "?", timescale: 0.5, extraTag: "page-v2" },
      },
    ],
  },
  states: [
    "kept-v1-migrated",
    "kept-empty-delta-skipped",
    "kept-edit-skips-bases-store",
    "kept-multi-update-compacted",
    "kept-claim-exclusive",
    "kept-epoch-refused-stops",
    "kept-stop-discard-and-save",
    "kept-signout-blocks-and-undoes",
  ],
  model: (h) => ({
    hashesMatch: true,
    freshDbSchemaOk: true,
    migration: {
      roomHasNoInlineBase: true,
      otherRoomKept: true,
      readEpoch: "e0",
      readText: "v1-content",
      baseHashes: { "index.html": referenceTextHash("<p>v1</p>"), "a.css": referenceTextHash("body{}") },
      wrongEpochClaimNull: true,
      claimedBases: { "index.html": "<p>v1</p>", "a.css": "body{}" },
      secondClaimNull: true,
      readAfterClaimNull: true,
      draft: [true, true, true, true, true],
    },
    lifecycle: {
      freshText: h.initialText,
      freshExtra: { tag: h.extraTag },
      freshBaseHashes: { "index.html": referenceTextHash(h.initialText), "keep.txt": referenceTextHash("k") },
      debounceDelay: COALESCE_DEBOUNCE_MS * h.timescale,
      maxWaitDelay: COALESCE_MAX_WAIT_MS * h.timescale,
      editTxOmittedBases: true,
      compactedToOneRow: true,
      mergedText: h.initialText + h.edit1 + h.edit2,
      sameEpochEmptyDeltaSkipped: true,
      sameEpochNonEmptyDeltaAdded: true,
      deletedBaseRemovedFromHashes: true,
      otherBaseHashesKept: true,
      baseOnlyWriteAddsNoUpdateRow: true,
      idleFlushWritesNothing: true,
      flushWritten: true,
      stoppedKeeperKeepsNothingMore: true,
      stopDefaultSavedText: "c+last",
      claimedAfterBaseDelete: { "a.txt": "1", "c.txt": "3" },
      nothingKeptAfterRefusedWrite: true,
      wholeStateAfterRefusedFirstWrite: "whole+more",
      hiddenImmediateWritten: true,
      pagehideFlushed: true,
      visVisibleDidNotFlush: true,
      visHiddenFlushed: true,
      stopFalseDiscarded: true,
      stopTrueFlushed: true,
      epochChangeClearedOld: true,
      refusedStopsFurtherWrites: true,
      abortedTxDidNotAdvanceOrClaim: true,
      reqErrorReturnsNull: true,
      signedOutReadNull: true,
      midWriteSignOutUndidDb: true,
    },
  }),
  targets: [
    {
      name: "kept-idb-real",
      kind: "real",
      drive: async (h, observe) => {
        const globals = saveGlobals([
          "indexedDB",
          "IDBOpenDBRequest",
          "document",
          "addEventListener",
          "removeEventListener",
          "__ergaTimescale",
        ]);
        const idb = createFakeIndexedDB();
        const winListeners = new Map<string, Set<() => void>>();
        const docListeners = new Map<string, Set<() => void>>();
        const fakeDoc = {
          hidden: false,
          addEventListener(t: string, f: () => void) {
            let s = docListeners.get(t);
            if (!s) docListeners.set(t, (s = new Set()));
            s.add(f);
          },
          removeEventListener(t: string, f: () => void) {
            docListeners.get(t)?.delete(f);
          },
        };
        const emitWin = (t: string) => {
          for (const f of [...(winListeners.get(t) ?? [])]) f();
        };
        const emitDoc = (t: string) => {
          for (const f of [...(docListeners.get(t) ?? [])]) f();
        };

        try {
          globals.set("indexedDB", idb.indexedDB);
          globals.set("IDBOpenDBRequest", FakeIDBOpenReq);
          globals.set("document", fakeDoc);
          globals.set("__ergaTimescale", h.timescale);
          globals.set("addEventListener", (t: string, f: () => void) => {
            let s = winListeners.get(t);
            if (!s) winListeners.set(t, (s = new Set()));
            s.add(f);
          });
          globals.set("removeEventListener", (t: string, f: () => void) => {
            winListeners.get(t)?.delete(f);
          });

          // 1. textHash verification
          const samples = ["", "a", h.initialText, `${h.initialText}${h.edit1}`, "日本語🎉", "abc\0def"];
          const hashesMatch =
            samples.every((s) => textHash(s) === referenceTextHash(s)) &&
            textHash("abc") !== textHash("abd") &&
            textHash("a") !== textHash("aa");

          // 1b. Fresh v0 -> v3 database creation verifies all 4 stores, keyPaths, autoIncrement, and indexes
          const emptyRead = await readKept("none");
          const createdDb = idb.dbs.get(KEPT_DB);
          const freshDbSchemaOk =
            emptyRead === null &&
            createdDb?.stores.get("drafts")?.indexes.get("name") === "name" &&
            createdDb?.stores.get("rooms")?.keyPath === "name" &&
            createdDb?.stores.get("updates")?.autoIncrement === true &&
            createdDb?.stores.get("updates")?.indexes.get("name") === "name" &&
            JSON.stringify(createdDb?.stores.get("bases")?.keyPath) === JSON.stringify(["name", "path"]) &&
            createdDb?.stores.get("bases")?.indexes.get("name") === "name";
          idb.resetKeptConnection();
          idb.dbs.delete(KEPT_DB);

          // 2. v1 -> v3 migration + readKept + claimKept
          const v1Doc = new Y.Doc();
          v1Doc.getText("main").insert(0, "v1-content");
          idb.seedV1(h.room, "other-room", { "index.html": "<p>v1</p>", "a.css": "body{}" }, Y.encodeStateAsUpdate(v1Doc));

          const migRead = await readKept(h.room);
          const rawMig = idb.rawRoom(h.room);
          const otherRoomKept = Boolean(idb.rawRoom("other-room"));
          const roomHasNoInlineBase = Boolean(rawMig) && !("base" in (rawMig ?? {}));
          const wrongEpochClaimNull = (await claimKept(h.room, "wrong-epoch")) === null;
          // Reopen an existing v2 database. Its replica and bases must survive the upgrade,
          // and drafts must work without clearing this person's offline data.
          idb.resetKeptConnection();
          const v2 = idb.dbs.get(KEPT_DB)!;
          v2.stores.delete("drafts");
          v2.version = 2;
          const item = { name: h.room, id: "1", path: "index.html", text: h.edit1 };
          const draft = [await writeDraft(item, "save")];
          const claimedBases = await claimKept(h.room, "e0");
          draft.push(
            (await readDrafts(h.room))?.[0]?.text === h.edit1,
            (await readDrafts(h.room + "/another"))?.length === 0,
            await writeDraft(item, "remove"),
            (await readDrafts(h.room))?.length === 0
          );
          const secondClaimNull = (await claimKept(h.room, "e0")) === null;
          const readAfterClaimNull = (await readKept(h.room)) === null;
          observe("reach", "kept-v1-migrated");
          observe("reach", "kept-claim-exclusive");

          // 3. Full keepReplica lifecycle under deterministic fake timers
          const lifecycle = await withFakeTimers(async (timers) => {
            const doc1 = new DocSet();
            doc1.tree.getText("main").insert(0, h.initialText);
            const k1 = keepReplica(h.room, doc1, "e1", { tag: h.extraTag });
            k1.base({ "index.html": h.initialText });
            k1.base({ "keep.txt": "k" });
            await flushMicrotasks(24);
            const freshRead = await readKept(h.room);

            // Single-edit debounce & multi-edit coalescing without touching BASES store
            const txLogIdx = idb.txStoreLog.length;
            doc1.tree.getText("main").insert(doc1.tree.getText("main").length, h.edit1);
            const pendingAfterEdit1 = timers.pending();
            const debounceDelay = pendingAfterEdit1[0]?.delay ?? -1;
            const maxWaitDelay = pendingAfterEdit1[1]?.delay ?? -1;
            doc1.tree.getText("main").insert(doc1.tree.getText("main").length, h.edit2);
            timers.fireByDelay(debounceDelay);
            await flushMicrotasks(24);
            const editTxStores = idb.txStoreLog.slice(txLogIdx);
            const editTxOmittedBases = editTxStores.some((s) => s.includes("rooms") && s.includes("updates") && !s.includes("bases"));
            observe("reach", "kept-edit-skips-bases-store");

            // Now IDB has 2 update rows (initial + coalesced edit); readKept must compact them to 1!
            const rowsBeforeRead = idb.updateCount(h.room);
            const mergedRead = await readKept(h.room);
            const rowsAfterRead = idb.updateCount(h.room);
            const compactedToOneRow = rowsBeforeRead >= 2 && rowsAfterRead === 1;
            observe("reach", "kept-multi-update-compacted");

            // Base deletion + update via base()
            k1.base({ "keep.txt": null, "extra.txt": "e" });
            await flushMicrotasks(24);
            const baseOnlyWriteAddsNoUpdateRow = idb.updateCount(h.room) === rowsAfterRead;
            const afterDelBase = await readKept(h.room);
            const deletedBaseRemovedFromHashes =
              afterDelBase?.baseHashes?.["keep.txt"] === undefined && afterDelBase?.baseHashes?.["extra.txt"] === referenceTextHash("e");
            const otherBaseHashesKept = afterDelBase?.baseHashes?.["index.html"] === referenceTextHash(h.initialText);

            // Stop k1 cleanly: an edit after that is not kept
            await k1.stop(true);
            doc1.tree.getText("main").insert(doc1.tree.getText("main").length, "+late");
            timers.fireAll();
            await flushMicrotasks(24);
            const stoppedRead = await readKept(h.room);
            const stoppedKeeperKeepsNothingMore = Boolean(stoppedRead && !applyUpdateToText(stoppedRead.update).endsWith("+late"));

            // Reload same epoch with matching initialSv -> empty delta skipped (updateCount stays 1!)
            const beforeReloadRows = idb.updateCount(h.room);
            const docReload = setOf(mergedRead!.update);
            const kReload = keepReplica(h.room, docReload, "e1", { tag: h.extraTag }, mergedRead!.sv);
            await flushMicrotasks(24);
            const sameEpochEmptyDeltaSkipped = idb.updateCount(h.room) === beforeReloadRows;
            observe("reach", "kept-empty-delta-skipped");
            await kReload.stop(false);

            // Reload same epoch with extra unsaved local edit -> delta > 2 bytes IS added!
            const docDelta = setOf(mergedRead!.update);
            docDelta.tree.getText("main").insert(docDelta.tree.getText("main").length, "+d");
            const kDelta = keepReplica(h.room, docDelta, "e1", { tag: h.extraTag }, mergedRead!.sv);
            await flushMicrotasks(24);
            const sameEpochNonEmptyDeltaAdded = idb.updateCount(h.room) === beforeReloadRows + 1;

            // Hidden tab flushes immediately without waiting for debounce timer
            fakeDoc.hidden = true;
            docDelta.tree.getText("main").insert(docDelta.tree.getText("main").length, "+h");
            await flushMicrotasks(24);
            const hiddenRead = await readKept(h.room);
            const hiddenImmediateWritten = Boolean(hiddenRead && applyUpdateToText(hiddenRead.update).endsWith("+h"));
            fakeDoc.hidden = false;

            // pagehide flushes pending update
            docDelta.tree.getText("main").insert(docDelta.tree.getText("main").length, "+p");
            emitWin("pagehide");
            await flushMicrotasks(24);
            const pagehideRead = await readKept(h.room);
            const pagehideFlushed = Boolean(pagehideRead && applyUpdateToText(pagehideRead.update).endsWith("+p"));

            // A flush with nothing new opens no transaction and adds no row
            const rowsBeforeIdleFlush = idb.updateCount(h.room);
            const txBeforeIdleFlush = idb.txStoreLog.length;
            emitWin("pagehide");
            await flushMicrotasks(24);
            const idleFlushWritesNothing = idb.updateCount(h.room) === rowsBeforeIdleFlush && idb.txStoreLog.length === txBeforeIdleFlush;

            // flush() writes what waits now, before the page loads again in this one's place (frame.ts)
            docDelta.tree.getText("main").insert(docDelta.tree.getText("main").length, "+f");
            await kDelta.flush();
            const flushRead = await readKept(h.room);
            const flushWritten = Boolean(flushRead && applyUpdateToText(flushRead.update).endsWith("+f"));

            // visibilitychange: visible does NOT flush, hidden DOES flush
            docDelta.tree.getText("main").insert(docDelta.tree.getText("main").length, "+v");
            fakeDoc.hidden = false;
            emitDoc("visibilitychange");
            await flushMicrotasks(12);
            const visRead1 = await readKept(h.room);
            const visVisibleDidNotFlush = Boolean(visRead1 && !applyUpdateToText(visRead1.update).endsWith("+v"));
            fakeDoc.hidden = true;
            emitDoc("visibilitychange");
            await flushMicrotasks(24);
            const visRead2 = await readKept(h.room);
            const visHiddenFlushed = Boolean(visRead2 && applyUpdateToText(visRead2.update).endsWith("+v"));
            fakeDoc.hidden = false;

            // stop(false) discards pending edits; stop(true) flushes pending edits
            docDelta.tree.getText("main").insert(docDelta.tree.getText("main").length, "+drop");
            await kDelta.stop(false);
            await flushMicrotasks(16);
            const afterDrop = await readKept(h.room);
            const stopFalseDiscarded = Boolean(afterDrop && !applyUpdateToText(afterDrop.update).endsWith("+drop"));

            const docSave = setOf(afterDrop!.update);
            const kSave = keepReplica(h.room, docSave, "e1", undefined, afterDrop!.sv);
            await flushMicrotasks(24);
            docSave.tree.getText("main").insert(docSave.tree.getText("main").length, "+saved");
            await kSave.stop(true);
            const afterSave = await readKept(h.room);
            const stopTrueFlushed = Boolean(afterSave && applyUpdateToText(afterSave.update).endsWith("+saved"));
            observe("reach", "kept-stop-discard-and-save");

            // Epoch replacement clears old updates/bases + refuses older keeper
            const docOld = setOf(afterSave!.update);
            keepReplica(h.room, docOld, "e1", undefined, afterSave!.sv);
            await flushMicrotasks(24);

            // The new history's document has the old one's edits in it, and comes with the old state vector: the
            // replica must hold all of it, not only what is new since that vector.
            const docNew = setOf(afterSave!.update);
            docNew.tree.getText("main").insert(0, "epoch2-");
            const e2Text = docText(docNew);
            const kNew = keepReplica(h.room, docNew, "e2", { tag: "e2" }, afterSave!.sv);
            kNew.base({ "new.html": "<p>e2</p>" });
            await flushMicrotasks(24);
            const e2Read = await readKept(h.room);
            const epochChangeClearedOld =
              e2Read?.epoch === "e2" &&
              applyUpdateToText(e2Read.update) === e2Text &&
              e2Read.baseHashes?.["index.html"] === undefined &&
              e2Read.baseHashes?.["new.html"] === referenceTextHash("<p>e2</p>");

            // Now kOld writes -> refused -> stops keeping -> further edits ignored
            docOld.tree.getText("main").insert(0, "stale-");
            timers.fireAll();
            await flushMicrotasks(24);
            docOld.tree.getText("main").insert(0, "more-stale-");
            timers.fireAll();
            await flushMicrotasks(24);
            const afterRefused = await readKept(h.room);
            const refusedStopsFurtherWrites = afterRefused?.epoch === "e2" && applyUpdateToText(afterRefused.update) === e2Text;
            observe("reach", "kept-epoch-refused-stops");

            await kNew.stop(false);

            // A file that the room deleted has no base text left to come back at a claim; stop() with no argument saves.
            const claimRoom = `${h.room}-claim`;
            const docClaim = new DocSet();
            docClaim.tree.getText("main").insert(0, "c");
            const kClaim = keepReplica(claimRoom, docClaim, "ec");
            kClaim.base({ "a.txt": "1", "b.txt": "2" });
            for (let i = 0; i < 50 && !(await readKept(claimRoom))?.baseHashes?.["b.txt"]; i++) await flushMicrotasks(4);
            kClaim.base({ "b.txt": null, "c.txt": "3" });
            docClaim.tree.getText("main").insert(1, "+last");
            await kClaim.stop();
            const claimRead = await readKept(claimRoom);
            const stopDefaultSavedText = claimRead ? applyUpdateToText(claimRead.update) : "";
            const claimedAfterBaseDelete = await claimKept(claimRoom, "ec");

            // A first write that the browser refuses (storage full) keeps nothing; the next write is the whole state again.
            const retryRoom = `${h.room}-retry`;
            const docRetry = new DocSet();
            docRetry.tree.getText("main").insert(0, "whole");
            idb.setAbortNextTx(true);
            const kRetry = keepReplica(retryRoom, docRetry, "er");
            await flushMicrotasks(24);
            const nothingKeptAfterRefusedWrite = (await readKept(retryRoom)) === null;
            docRetry.tree.getText("main").insert(5, "+more");
            timers.fireAll();
            await flushMicrotasks(24);
            const retryRead = await readKept(retryRoom);
            const wholeStateAfterRefusedFirstWrite = retryRead ? applyUpdateToText(retryRead.update) : "";
            await kRetry.stop(false);

            // Aborted tx does not claim or corrupt room; req error returns null safely
            idb.setAbortNextTx(true);
            const abortedClaim = await claimKept(h.room, "e2");
            const stillPresentAfterAbort = (await readKept(h.room))?.epoch === "e2";
            const abortedTxDidNotAdvanceOrClaim = abortedClaim === null && stillPresentAfterAbort;

            idb.setFailNextReq(true);
            const reqErrorReturnsNull = (await readKept(h.room)) === null;

            // Sign-out blocks reads and mid-write sign-out triggers undo (deleteKept)
            idb.markSignedOut(true);
            const signedOutReadNull = (await readKept(h.room)) === null;
            idb.markSignedOut(false);

            idb.setOnBeforeTxComplete(() => idb.markSignedOut(true));
            const docUndo = new DocSet();
            docUndo.tree.getText("main").insert(0, "undo-me");
            const kUndo = keepReplica("undo-room", docUndo, "eu");
            await flushMicrotasks(32);
            await kUndo.stop(false);
            idb.markSignedOut(false);
            const dbDeletedByUndo = !idb.dbs.has(KEPT_DB);
            const midWriteSignOutUndidDb = dbDeletedByUndo && (await readKept("undo-room")) === null;
            observe("reach", "kept-signout-blocks-and-undoes");

            return {
              freshText: freshRead ? applyUpdateToText(freshRead.update) : "",
              freshExtra: freshRead?.extra,
              freshBaseHashes: freshRead?.baseHashes,
              debounceDelay,
              maxWaitDelay,
              editTxOmittedBases,
              compactedToOneRow,
              mergedText: mergedRead ? applyUpdateToText(mergedRead.update) : "",
              sameEpochEmptyDeltaSkipped,
              sameEpochNonEmptyDeltaAdded,
              deletedBaseRemovedFromHashes,
              otherBaseHashesKept,
              baseOnlyWriteAddsNoUpdateRow,
              idleFlushWritesNothing,
              flushWritten,
              stoppedKeeperKeepsNothingMore,
              stopDefaultSavedText,
              claimedAfterBaseDelete,
              nothingKeptAfterRefusedWrite,
              wholeStateAfterRefusedFirstWrite,
              hiddenImmediateWritten,
              pagehideFlushed,
              visVisibleDidNotFlush,
              visHiddenFlushed,
              stopFalseDiscarded,
              stopTrueFlushed,
              epochChangeClearedOld,
              refusedStopsFurtherWrites,
              abortedTxDidNotAdvanceOrClaim,
              reqErrorReturnsNull,
              signedOutReadNull,
              midWriteSignOutUndidDb,
            };
          });

          observe("out", {
            hashesMatch,
            freshDbSchemaOk,
            migration: {
              roomHasNoInlineBase,
              otherRoomKept,
              readEpoch: migRead?.epoch,
              readText: migRead ? applyUpdateToText(migRead.update) : "",
              baseHashes: migRead?.baseHashes,
              wrongEpochClaimNull,
              claimedBases,
              secondClaimNull,
              readAfterClaimNull,
              draft,
            },
            lifecycle,
          });
        } finally {
          // Reset module-level `opened` handle cleanly via onversionchange before restoring globals
          idb.resetKeptConnection();
          globals.restore();
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("kept-idb-migration-coalesce-claim-and-epoch-safety", "out", obsOf(trace, "out"), exp, "kept idb diverged") ?? pass,
  calibrations: [
    {
      name: "epoch-takeover-write-leak-caught",
      law: "kept-idb-migration-coalesce-claim-and-epoch-safety",
      difference: "diverged",
      history: "standard-doc-a-full-lifecycle",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  lifecycle: { ...(o.value as { lifecycle: Record<string, unknown> }).lifecycle, refusedStopsFurtherWrites: false },
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});
