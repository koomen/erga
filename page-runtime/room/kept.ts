// A replica of the room, kept in this browser (IndexedDB), so a tab can open the document with no connection and no
// edit is lost when the tab closes before its edits reach the room (collab.ts, `keep`). Updates while typing are
// coalesced briefly (keeper-state.ts, coalesceStep) so each burst becomes one merged write, and flushed at once when
// the tab is hidden or goes; reading the replica merges them into one again. A merge of the same update twice changes
// nothing, so a replica that two tabs keep under one name stays whole.
//
// Beside it, in a separate object store (`bases`, one row per file), the text of each file as the room's files last had
// it (`base`): if the room loses its history (a new epoch), the replica can't merge into it, and its files' text goes
// in as edits instead, against that base (collab.ts, `adopt`). Keeping `bases` apart from `rooms` means per-edit writes
// only read the tiny room record and never deserialize every file in the document.
//
// One database per origin: the viewer's (the app's) keeps the shell's replica, a document's pages origin its page's.
// Sign-out deletes it, and nothing opens it again until the next sign-in (shared/browser/offline.ts, keepWrite).

import * as Y from "yjs";
import { KEPT_DB } from "../../shared/offline";
import { deleteKept, keepWrite } from "../../shared/browser/offline";
import { ms } from "../../shared/browser/timescale";
import { coalesceStep, keepStep, type CoalesceEvent, type CoalesceState, type Keeping } from "./keeper-state";

/** What the browser keeps of a replica: the room's history it is of (its epoch), and everything in it. */
export interface Kept {
  epoch: string;
  update: Uint8Array;
  /** What the replica's owner keeps beside it (the shell: the host's hello). */
  extra?: unknown;
  /** Each file's text as the room's files last had it, if it was ever written. */
  base?: Record<string, string>;
}

/** How long to coalesce typing updates before writing to IndexedDB, and the ceiling during continuous typing. */
export const KEEP_DEBOUNCE_MS = 250;
export const KEEP_MAX_WAIT_MS = 1000;

const ROOMS = "rooms",
  UPDATES = "updates",
  BASES = "bases";

let opened: Promise<IDBDatabase | null> | null = null;
function db(): Promise<IDBDatabase | null> {
  opened ??= new Promise((resolve) => {
    try {
      const r = indexedDB.open(KEPT_DB, 2);
      r.onupgradeneeded = (e) => {
        const d = r.result;
        if (!d.objectStoreNames.contains(ROOMS)) d.createObjectStore(ROOMS, { keyPath: "name" });
        if (!d.objectStoreNames.contains(UPDATES)) d.createObjectStore(UPDATES, { autoIncrement: true }).createIndex("name", "name");
        if (!d.objectStoreNames.contains(BASES)) {
          const bases = d.createObjectStore(BASES, { keyPath: ["name", "path"] });
          bases.createIndex("name", "name");
          // Migrate any v1 room records that stored `base` inline so per-edit reads stay tiny.
          if (e.oldVersion > 0 && r.transaction) {
            const cur = r.transaction.objectStore(ROOMS).openCursor();
            cur.onsuccess = () => {
              const c = cur.result;
              if (!c) return;
              const val = c.value as Room & { base?: Record<string, string> };
              if (val.base) {
                for (const [path, text] of Object.entries(val.base)) bases.put({ name: val.name, path, text });
                const { base: _dropped, ...slim } = val;
                c.update(slim);
              }
              c.continue();
            };
          }
        }
      };
      r.onsuccess = () => {
        // (Sign-out deletes the database: this tab lets go of it.)
        r.result.onversionchange = () => {
          r.result.close();
          opened = null;
        };
        resolve(r.result);
      };
      r.onerror = r.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return opened;
}

const done = (tx: IDBTransaction) =>
  new Promise<boolean>((resolve) => {
    tx.oncomplete = () => resolve(true);
    tx.onerror = tx.onabort = () => resolve(false);
  });
const result = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

type Room = { name: string; epoch: string; extra?: unknown; at: number };
type BaseRow = { name: string; path: string; text: string };

/** `f` on the database, while signed in (else, or if it fails: null). */
async function withDb<T>(f: (d: IDBDatabase) => Promise<T>): Promise<T | null> {
  let got: T | null = null;
  await keepWrite(async () => {
    const d = await db();
    if (d) got = await f(d).catch(() => null);
  }, deleteKept);
  return got;
}

/** The replica kept under `name`, its updates merged into one (and kept so), or null. */
export function readKept(name: string): Promise<Kept | null> {
  return withDb(async (d) => {
    const tx = d.transaction([ROOMS, UPDATES, BASES], "readwrite");
    const rooms = tx.objectStore(ROOMS),
      updates = tx.objectStore(UPDATES),
      bases = tx.objectStore(BASES);
    const room = (await result(rooms.get(name))) as Room | undefined;
    const keys = await result(updates.index("name").getAllKeys(name));
    const parts = ((await result(updates.index("name").getAll(name))) as { update: Uint8Array }[]).map((u) => u.update);
    const baseRows = (await result(bases.index("name").getAll(name))) as BaseRow[];
    if (!room || !parts.length) return null;
    const update = parts.length == 1 ? parts[0] : Y.mergeUpdates(parts);
    if (parts.length > 1) {
      for (const k of keys) updates.delete(k);
      updates.add({ name, update });
    }
    await done(tx);
    const base = baseRows.length ? Object.fromEntries(baseRows.map((b) => [b.path, b.text])) : undefined;
    return { epoch: room.epoch, update, extra: room.extra, base };
  });
}

/**
 * Takes the replica kept under `name` of history `epoch` out of the browser, for this tab alone to merge (another tab
 * that asks after gets false): whether this tab has it.
 */
export async function claimKept(name: string, epoch: string): Promise<boolean> {
  return !!(await withDb(async (d) => {
    const tx = d.transaction([ROOMS, UPDATES, BASES], "readwrite");
    const room = (await result(tx.objectStore(ROOMS).get(name))) as Room | undefined;
    if (room?.epoch != epoch) return (await done(tx)) && false;
    tx.objectStore(ROOMS).delete(name);
    for (const k of await result(tx.objectStore(UPDATES).index("name").getAllKeys(name))) tx.objectStore(UPDATES).delete(k);
    for (const k of await result(tx.objectStore(BASES).index("name").getAllKeys(name))) tx.objectStore(BASES).delete(k);
    return await done(tx);
  }));
}

/** What keeps a replica: `base` writes changed files' texts (`null`: deleted) as the room's files hold them; `stop` ends it (`save`: with what waits). */
export interface Keeper {
  base(texts: Record<string, string | null>): void;
  stop(save?: boolean): Promise<void>;
}

/**
 * Keeps `doc` under `name` from now on, as a replica of history `epoch`: its whole state now, then coalesced updates
 * as they come. A replica of another history kept there before is replaced; if another replaces this one, it stops
 * (keeper-state.ts).
 */
export function keepReplica(name: string, doc: Y.Doc, epoch: string, extra?: unknown): Keeper {
  let pending: Uint8Array[] = [Y.encodeStateAsUpdate(doc)],
    pendingBase: Record<string, string | null> | null = null,
    state: Keeping = "fresh",
    sched: CoalesceState = { at: "idle" },
    debounceTimer: ReturnType<typeof setTimeout> | undefined,
    maxWaitTimer: ReturnType<typeof setTimeout> | undefined;
  const waiters: (() => void)[] = [];
  const isHidden = () => typeof document != "undefined" && document.hidden;
  const clearTimers = () => {
    clearTimeout(debounceTimer);
    clearTimeout(maxWaitTimer);
    debounceTimer = maxWaitTimer = undefined;
  };
  const write = async () => {
    const parts = pending,
      texts = pendingBase;
    pending = [];
    pendingBase = null;
    await withDb(async (d) => {
      const touchBases = state == "fresh" || !!texts;
      const tx = d.transaction(touchBases ? [ROOMS, UPDATES, BASES] : [ROOMS, UPDATES], "readwrite");
      const rooms = tx.objectStore(ROOMS),
        updates = tx.objectStore(UPDATES);
      const was = (await result(rooms.get(name))) as Room | undefined;
      const step = keepStep(state, epoch, was?.epoch ?? null, !!texts);
      for (const effect of step.effects) {
        if (effect == "clear") {
          for (const k of await result(updates.index("name").getAllKeys(name))) updates.delete(k);
          const bases = tx.objectStore(BASES);
          for (const k of await result(bases.index("name").getAllKeys(name))) bases.delete(k);
        }
        if (effect == "record") {
          rooms.put({ name, epoch, extra, at: Date.now() });
          if (texts) {
            const bases = tx.objectStore(BASES);
            for (const [path, text] of Object.entries(texts)) {
              if (text == null) bases.delete([name, path]);
              else bases.put({ name, path, text });
            }
          }
        }
        if (effect == "add" && parts.length) updates.add({ name, update: parts.length == 1 ? parts[0] : Y.mergeUpdates(parts) });
      }
      // (Storage full or off: the replica stays in this tab only.)
      if (await done(tx)) state = step.state;
    });
    if (state == "refused") stopKeeping();
  };
  const runWrite = async () => {
    try {
      if (pending.length || pendingBase) await write();
    } finally {
      send({ type: "done", hidden: isHidden() });
    }
  };
  const send = (event: CoalesceEvent) => {
    const next = coalesceStep(sched, event);
    sched = next.state;
    for (const fx of next.effects) {
      if (fx == "clearTimers") clearTimers();
      else if (fx == "startDebounce") {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => send({ type: "debounce" }), ms(KEEP_DEBOUNCE_MS));
      } else if (fx == "startMaxWait") {
        clearTimeout(maxWaitTimer);
        maxWaitTimer = setTimeout(() => send({ type: "maxWait" }), ms(KEEP_MAX_WAIT_MS));
      } else if (fx == "write") void runWrite();
    }
    if (sched.at == "idle" && waiters.length) for (const r of waiters.splice(0)) r();
  };
  const onUpdate = (u: Uint8Array) => {
    pending.push(u);
    send({ type: "dirty", now: isHidden() });
  };
  // (The tab going away or hidden: what waits goes now; IndexedDB finishes a transaction it has begun.)
  const away = () => send({ type: "flush" });
  const onVis = () => {
    if (isHidden()) send({ type: "flush" });
  };
  const detach = () => {
    doc.off("update", onUpdate);
    removeEventListener("pagehide", away);
    if (typeof document != "undefined") document.removeEventListener("visibilitychange", onVis);
  };
  const stopKeeping = () => {
    detach();
    pending = [];
    pendingBase = null;
    send({ type: "discard" });
  };
  doc.on("update", onUpdate);
  addEventListener("pagehide", away);
  if (typeof document != "undefined") document.addEventListener("visibilitychange", onVis);
  send({ type: "dirty", now: true });
  return {
    base(texts) {
      if (state == "refused") return;
      pendingBase = pendingBase ? { ...pendingBase, ...texts } : { ...texts };
      send({ type: "dirty", now: true });
    },
    async stop(save = true) {
      detach();
      if (save) {
        send({ type: "flush" });
        if (sched.at != "idle") await new Promise<void>((r) => waiters.push(r));
      } else {
        pending = [];
        pendingBase = null;
        send({ type: "discard" });
      }
    },
  };
}
