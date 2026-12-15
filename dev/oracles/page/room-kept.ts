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
import { claimKept, keepReplica, readKept, textHash, readDrafts, writeDraft } from "../../../page-runtime/room/kept.ts";
import { COALESCE_DEBOUNCE_MS, COALESCE_MAX_WAIT_MS } from "../../../shared/coalesce.ts";
import { KEPT_DB, SIGNED_OUT } from "../../../shared/offline.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { flushMicrotasks, saveGlobals, withFakeTimers } from "./room-timers.ts";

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

function cloneVal<T>(v: T): T {
  if (v instanceof Uint8Array) return new Uint8Array(v) as unknown as T;
  if (Array.isArray(v)) return v.map(cloneVal) as unknown as T;
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = cloneVal(val);
    return out as T;
  }
  return v;
}

function encodeKey(k: unknown): string {
  return Array.isArray(k) ? JSON.stringify(k) : String(k);
}

class FakeIDBOpenReq {
  result: unknown = undefined;
  error: unknown = null;
  transaction: unknown = null;
  onsuccess: ((e?: unknown) => void) | null = null;
  onerror: ((e?: unknown) => void) | null = null;
  onblocked: ((e?: unknown) => void) | null = null;
  onupgradeneeded: ((e: { oldVersion: number; newVersion: number }) => void) | null = null;
}

interface FakeStoreDef {
  keyPath?: string | string[];
  autoIncrement?: boolean;
  indexes: Map<string, string>;
  rows: Map<string, { rawKey: unknown; value: unknown }>;
  nextAuto: number;
}

interface FakeDbState {
  version: number;
  stores: Map<string, FakeStoreDef>;
  activeDb: { onversionchange: (() => void) | null; close: () => void; closed: boolean } | null;
}

export function createFakeIndexedDB() {
  const dbs = new Map<string, FakeDbState>();
  const txStoreLog: string[][] = [];
  let abortNextTx = false;
  let failNextReq = false;
  let onBeforeTxComplete: (() => void) | null = null;

  function makeReq<T>(run: () => T) {
    const req: { result?: T; error?: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      if (failNextReq) {
        failNextReq = false;
        req.error = new Error("injected idb req error");
        req.onerror?.();
        return;
      }
      try {
        req.result = run();
        req.onsuccess?.();
      } catch (err) {
        req.error = err;
        req.onerror?.();
      }
    });
    return req;
  }

  function extractKey(store: FakeStoreDef, value: Record<string, unknown>): unknown {
    if (store.autoIncrement) return store.nextAuto++;
    if (Array.isArray(store.keyPath)) return store.keyPath.map((k) => value[k]);
    if (typeof store.keyPath === "string") return value[store.keyPath];
    return store.nextAuto++;
  }

  function wrapStore(store: FakeStoreDef, upgradeCounter?: { n: number }) {
    return {
      createIndex(name: string, keyPath: string) {
        store.indexes.set(name, keyPath);
        return { name, keyPath };
      },
      get(key: unknown) {
        return makeReq(() => {
          const hit = store.rows.get(encodeKey(key));
          return hit ? cloneVal(hit.value) : undefined;
        });
      },
      put(value: Record<string, unknown>) {
        const rawKey = extractKey(store, value);
        const cloned = cloneVal(value);
        store.rows.set(encodeKey(rawKey), { rawKey, value: cloned });
        return makeReq(() => rawKey);
      },
      add(value: Record<string, unknown>) {
        const rawKey = extractKey(store, value);
        const cloned = cloneVal(value);
        store.rows.set(encodeKey(rawKey), { rawKey, value: cloned });
        return makeReq(() => rawKey);
      },
      delete(key: unknown) {
        store.rows.delete(encodeKey(key));
        return makeReq(() => undefined);
      },
      index(indexName: string) {
        const keyPath = store.indexes.get(indexName);
        if (!keyPath) throw new Error(`Missing index ${indexName}`);
        const matching = (q: unknown) => [...store.rows.values()].filter((r) => (r.value as Record<string, unknown>)[keyPath] === q);
        return {
          getAll(q: unknown) {
            return makeReq(() => matching(q).map((r) => cloneVal(r.value)));
          },
          getAllKeys(q: unknown) {
            return makeReq(() => matching(q).map((r) => cloneVal(r.rawKey)));
          },
        };
      },
      openCursor() {
        const entries = [...store.rows.entries()];
        let idx = 0;
        const req: { result: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
          result: null,
          onsuccess: null,
          onerror: null,
        };
        if (upgradeCounter) upgradeCounter.n++;
        const step = () => {
          queueMicrotask(() => {
            if (idx >= entries.length) {
              req.result = null;
              req.onsuccess?.();
              if (upgradeCounter) upgradeCounter.n--;
              return;
            }
            const [encKey, entry] = entries[idx++];
            req.result = {
              key: entry.rawKey,
              value: cloneVal(entry.value),
              update(nextVal: unknown) {
                store.rows.set(encKey, { rawKey: entry.rawKey, value: cloneVal(nextVal) });
              },
              continue() {
                step();
              },
            };
            req.onsuccess?.();
          });
        };
        step();
        return req;
      },
    };
  }

  function snapshotStores(state: FakeDbState) {
    const snap = new Map<string, { rows: Map<string, { rawKey: unknown; value: unknown }>; nextAuto: number }>();
    for (const [k, s] of state.stores) {
      const rows = new Map<string, { rawKey: unknown; value: unknown }>();
      for (const [rk, rv] of s.rows) rows.set(rk, { rawKey: cloneVal(rv.rawKey), value: cloneVal(rv.value) });
      snap.set(k, { rows, nextAuto: s.nextAuto });
    }
    return snap;
  }

  function restoreStores(state: FakeDbState, snap: ReturnType<typeof snapshotStores>) {
    for (const [k, s] of snap) {
      const target = state.stores.get(k);
      if (target) {
        target.rows = s.rows;
        target.nextAuto = s.nextAuto;
      }
    }
  }

  function buildDbHandle(state: FakeDbState) {
    const handle = {
      onversionchange: null as (() => void) | null,
      closed: false,
      objectStoreNames: {
        contains: (name: string) => state.stores.has(name),
      },
      createObjectStore(name: string, opts?: { keyPath?: string | string[]; autoIncrement?: boolean }) {
        if (state.stores.has(name)) throw new Error(`Store ${name} already exists`);
        const s: FakeStoreDef = {
          keyPath: opts?.keyPath,
          autoIncrement: opts?.autoIncrement,
          indexes: new Map(),
          rows: new Map(),
          nextAuto: 1,
        };
        state.stores.set(name, s);
        return wrapStore(s);
      },
      close() {
        this.closed = true;
      },
      transaction(names: string[], mode?: string) {
        if (mode !== "readwrite" && mode !== "readonly") throw new Error(`Bad tx mode ${mode}`);
        txStoreLog.push([...names]);
        const allowed = new Set(names);
        const snap = snapshotStores(state);
        let oncompleteCb: (() => void) | null = null;
        let onerrorCb: (() => void) | null = null;
        let onabortCb: (() => void) | null = null;
        let settled = false;
        const scheduleSettle = () => {
          if (settled) return;
          settled = true;
          queueMicrotask(() => {
            if (abortNextTx) {
              abortNextTx = false;
              restoreStores(state, snap);
              (onabortCb ?? onerrorCb)?.();
              return;
            }
            if (onBeforeTxComplete) {
              const hook = onBeforeTxComplete;
              onBeforeTxComplete = null;
              hook();
            }
            oncompleteCb?.();
          });
        };
        return {
          objectStore(name: string) {
            if (!allowed.has(name)) throw new Error(`Store ${name} not in tx scope`);
            const s = state.stores.get(name);
            if (!s) throw new Error(`Missing store ${name}`);
            return wrapStore(s);
          },
          get oncomplete() {
            return oncompleteCb;
          },
          set oncomplete(fn: (() => void) | null) {
            oncompleteCb = fn;
            if (fn) scheduleSettle();
          },
          get onerror() {
            return onerrorCb;
          },
          set onerror(fn: (() => void) | null) {
            onerrorCb = fn;
          },
          get onabort() {
            return onabortCb;
          },
          set onabort(fn: (() => void) | null) {
            onabortCb = fn;
          },
        };
      },
    };
    state.activeDb = handle;
    return handle;
  }

  const indexedDB = {
    open(name: string, version = 1) {
      const req = new FakeIDBOpenReq();
      queueMicrotask(async () => {
        let state = dbs.get(name);
        const oldVersion = state?.version ?? 0;
        if (!state) {
          state = { version: 0, stores: new Map(), activeDb: null };
          dbs.set(name, state);
        }
        const handle = buildDbHandle(state);
        req.result = handle;
        if (version > oldVersion) {
          const upgradeCounter = { n: 0 };
          req.transaction = {
            objectStore(storeName: string) {
              const s = state!.stores.get(storeName);
              if (!s) throw new Error(`Missing store ${storeName}`);
              return wrapStore(s, upgradeCounter);
            },
          };
          state.version = version;
          try {
            req.onupgradeneeded?.({ oldVersion, newVersion: version });
          } catch (err) {
            req.error = err;
            req.onerror?.();
            return;
          }
          for (let i = 0; i < 40 && upgradeCounter.n > 0; i++) await Promise.resolve();
          req.transaction = null;
        }
        req.onsuccess?.();
      });
      return req;
    },
    deleteDatabase(name: string) {
      const req = new FakeIDBOpenReq();
      queueMicrotask(() => {
        const state = dbs.get(name);
        state?.activeDb?.onversionchange?.();
        dbs.delete(name);
        req.onsuccess?.();
      });
      return req;
    },
    async databases() {
      return [...dbs.keys()].map((name) => ({ name }));
    },
  };

  return {
    indexedDB,
    dbs,
    txStoreLog,
    setAbortNextTx(v: boolean) {
      abortNextTx = v;
    },
    setFailNextReq(v: boolean) {
      failNextReq = v;
    },
    setOnBeforeTxComplete(fn: (() => void) | null) {
      onBeforeTxComplete = fn;
    },
    seedV1(roomName: string, extraRoomName: string, base: Record<string, string>, update: Uint8Array) {
      const rooms: FakeStoreDef = { keyPath: "name", indexes: new Map(), rows: new Map(), nextAuto: 1 };
      rooms.rows.set(encodeKey(roomName), {
        rawKey: roomName,
        value: { name: roomName, epoch: "e0", extra: { host: "v1" }, at: 1, base: cloneVal(base) },
      });
      rooms.rows.set(encodeKey(extraRoomName), {
        rawKey: extraRoomName,
        value: { name: extraRoomName, epoch: "other", at: 1 },
      });
      const updates: FakeStoreDef = { autoIncrement: true, indexes: new Map([["name", "name"]]), rows: new Map(), nextAuto: 2 };
      updates.rows.set("1", { rawKey: 1, value: { name: roomName, update: cloneVal(update) } });
      dbs.set(KEPT_DB, {
        version: 1,
        stores: new Map([
          ["rooms", rooms],
          ["updates", updates],
        ]),
        activeDb: null,
      });
    },
    markSignedOut(signedOut: boolean) {
      if (signedOut) dbs.set(SIGNED_OUT, { version: 1, stores: new Map(), activeDb: null });
      else dbs.delete(SIGNED_OUT);
    },
    resetKeptConnection() {
      dbs.get(KEPT_DB)?.activeDb?.onversionchange?.();
    },
    updateCount(roomName: string) {
      const s = dbs.get(KEPT_DB)?.stores.get("updates");
      if (!s) return 0;
      return [...s.rows.values()].filter((r) => (r.value as { name: string }).name === roomName).length;
    },
    rawRoom(roomName: string) {
      return dbs.get(KEPT_DB)?.stores.get("rooms")?.rows.get(encodeKey(roomName))?.value as Record<string, unknown> | undefined;
    },
  };
}

const KeptCaseSchema = Schema.Struct({
  room: Schema.Literals(["doc-a", "doc-b"]),
  initialText: Schema.Literals(["hello", "world"]),
  edit1: Schema.Literals([" foo", " bar"]),
  edit2: Schema.Literals(["!", "?"]),
  timescale: Schema.Literals([1, 0.5]),
  extraTag: Schema.Literals(["shell-v1", "page-v2"]),
});

function docText(doc: Y.Doc): string {
  return doc.getText("main").toString();
}

function applyUpdateToText(update: Uint8Array): string {
  const d = new Y.Doc();
  Y.applyUpdate(d, update);
  return docText(d);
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
            const doc1 = new Y.Doc();
            doc1.getText("main").insert(0, h.initialText);
            const k1 = keepReplica(h.room, doc1, "e1", { tag: h.extraTag });
            k1.base({ "index.html": h.initialText });
            k1.base({ "keep.txt": "k" });
            await flushMicrotasks(24);
            const freshRead = await readKept(h.room);

            // Single-edit debounce & multi-edit coalescing without touching BASES store
            const txLogIdx = idb.txStoreLog.length;
            doc1.getText("main").insert(doc1.getText("main").length, h.edit1);
            const pendingAfterEdit1 = timers.pending();
            const debounceDelay = pendingAfterEdit1[0]?.delay ?? -1;
            const maxWaitDelay = pendingAfterEdit1[1]?.delay ?? -1;
            doc1.getText("main").insert(doc1.getText("main").length, h.edit2);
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
            doc1.getText("main").insert(doc1.getText("main").length, "+late");
            timers.fireAll();
            await flushMicrotasks(24);
            const stoppedRead = await readKept(h.room);
            const stoppedKeeperKeepsNothingMore = Boolean(stoppedRead && !applyUpdateToText(stoppedRead.update).endsWith("+late"));

            // Reload same epoch with matching initialSv -> empty delta skipped (updateCount stays 1!)
            const beforeReloadRows = idb.updateCount(h.room);
            const docReload = new Y.Doc();
            Y.applyUpdate(docReload, mergedRead!.update);
            const kReload = keepReplica(h.room, docReload, "e1", { tag: h.extraTag }, mergedRead!.sv);
            await flushMicrotasks(24);
            const sameEpochEmptyDeltaSkipped = idb.updateCount(h.room) === beforeReloadRows;
            observe("reach", "kept-empty-delta-skipped");
            await kReload.stop(false);

            // Reload same epoch with extra unsaved local edit -> delta > 2 bytes IS added!
            const docDelta = new Y.Doc();
            Y.applyUpdate(docDelta, mergedRead!.update);
            docDelta.getText("main").insert(docDelta.getText("main").length, "+d");
            const kDelta = keepReplica(h.room, docDelta, "e1", { tag: h.extraTag }, mergedRead!.sv);
            await flushMicrotasks(24);
            const sameEpochNonEmptyDeltaAdded = idb.updateCount(h.room) === beforeReloadRows + 1;

            // Hidden tab flushes immediately without waiting for debounce timer
            fakeDoc.hidden = true;
            docDelta.getText("main").insert(docDelta.getText("main").length, "+h");
            await flushMicrotasks(24);
            const hiddenRead = await readKept(h.room);
            const hiddenImmediateWritten = Boolean(hiddenRead && applyUpdateToText(hiddenRead.update).endsWith("+h"));
            fakeDoc.hidden = false;

            // pagehide flushes pending update
            docDelta.getText("main").insert(docDelta.getText("main").length, "+p");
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
            docDelta.getText("main").insert(docDelta.getText("main").length, "+f");
            await kDelta.flush();
            const flushRead = await readKept(h.room);
            const flushWritten = Boolean(flushRead && applyUpdateToText(flushRead.update).endsWith("+f"));

            // visibilitychange: visible does NOT flush, hidden DOES flush
            docDelta.getText("main").insert(docDelta.getText("main").length, "+v");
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
            docDelta.getText("main").insert(docDelta.getText("main").length, "+drop");
            await kDelta.stop(false);
            await flushMicrotasks(16);
            const afterDrop = await readKept(h.room);
            const stopFalseDiscarded = Boolean(afterDrop && !applyUpdateToText(afterDrop.update).endsWith("+drop"));

            const docSave = new Y.Doc();
            Y.applyUpdate(docSave, afterDrop!.update);
            const kSave = keepReplica(h.room, docSave, "e1", undefined, afterDrop!.sv);
            await flushMicrotasks(24);
            docSave.getText("main").insert(docSave.getText("main").length, "+saved");
            await kSave.stop(true);
            const afterSave = await readKept(h.room);
            const stopTrueFlushed = Boolean(afterSave && applyUpdateToText(afterSave.update).endsWith("+saved"));
            observe("reach", "kept-stop-discard-and-save");

            // Epoch replacement clears old updates/bases + refuses older keeper
            const docOld = new Y.Doc();
            Y.applyUpdate(docOld, afterSave!.update);
            keepReplica(h.room, docOld, "e1", undefined, afterSave!.sv);
            await flushMicrotasks(24);

            // The new history's document has the old one's edits in it, and comes with the old state vector: the
            // replica must hold all of it, not only what is new since that vector.
            const docNew = new Y.Doc();
            Y.applyUpdate(docNew, afterSave!.update);
            docNew.getText("main").insert(0, "epoch2-");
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
            docOld.getText("main").insert(0, "stale-");
            timers.fireAll();
            await flushMicrotasks(24);
            docOld.getText("main").insert(0, "more-stale-");
            timers.fireAll();
            await flushMicrotasks(24);
            const afterRefused = await readKept(h.room);
            const refusedStopsFurtherWrites = afterRefused?.epoch === "e2" && applyUpdateToText(afterRefused.update) === e2Text;
            observe("reach", "kept-epoch-refused-stops");

            await kNew.stop(false);

            // A file that the room deleted has no base text left to come back at a claim; stop() with no argument saves.
            const claimRoom = `${h.room}-claim`;
            const docClaim = new Y.Doc();
            docClaim.getText("main").insert(0, "c");
            const kClaim = keepReplica(claimRoom, docClaim, "ec");
            kClaim.base({ "a.txt": "1", "b.txt": "2" });
            for (let i = 0; i < 50 && !(await readKept(claimRoom))?.baseHashes?.["b.txt"]; i++) await flushMicrotasks(4);
            kClaim.base({ "b.txt": null, "c.txt": "3" });
            docClaim.getText("main").insert(1, "+last");
            await kClaim.stop();
            const claimRead = await readKept(claimRoom);
            const stopDefaultSavedText = claimRead ? applyUpdateToText(claimRead.update) : "";
            const claimedAfterBaseDelete = await claimKept(claimRoom, "ec");

            // A first write that the browser refuses (storage full) keeps nothing; the next write is the whole state again.
            const retryRoom = `${h.room}-retry`;
            const docRetry = new Y.Doc();
            docRetry.getText("main").insert(0, "whole");
            idb.setAbortNextTx(true);
            const kRetry = keepReplica(retryRoom, docRetry, "er");
            await flushMicrotasks(24);
            const nothingKeptAfterRefusedWrite = (await readKept(retryRoom)) === null;
            docRetry.getText("main").insert(5, "+more");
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
            const docUndo = new Y.Doc();
            docUndo.getText("main").insert(0, "undo-me");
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
