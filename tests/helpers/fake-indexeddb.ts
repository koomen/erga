// A fake of the browser's IndexedDB, in memory, as much of it as the kept replica uses (page-runtime/room/kept.ts):
// for the tests and the oracles of a page that keeps its replica (dev/oracles/page/room-kept.ts).

import { KEPT_DB, SIGNED_OUT } from "../../shared/offline.ts";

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

export class FakeIDBOpenReq {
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
