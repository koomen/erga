// A replica of the room, kept in this browser (IndexedDB), so a tab can open the document with no connection and no
// edit is lost when the tab closes before its edits reach the room (collab.ts, `keep`). Updates while typing are
// coalesced briefly (shared/coalesce.ts, createCoalescer) so each burst becomes one merged write, and flushed at once
// when the tab is hidden or goes; reading the replica merges them into one again. A merge of the same update twice
// changes nothing, so a replica that two tabs keep under one name stays whole.
//
// Beside it, in a separate object store (`bases`, one row per file), the text of each file as the room's files last had
// it (`base`): if the room loses its history (a new epoch), the replica can't merge into it, and its files' text goes
// in as edits instead, against that base (collab.ts, `adopt`). Keeping `bases` apart from `rooms` means per-edit writes
// only read the tiny room record; keeping a compact hash index at `[name, ""]` means normal matching-epoch loads never
// read all `bases` rows (only `claimKept` reads them on an epoch reset).
//
// One database per origin: the viewer's (the app's) keeps the shell's replica, a document's pages origin its page's.
// Sign-out deletes it, and nothing opens it again until the next sign-in (shared/browser/offline.ts, keepWrite).

import { docsUpdate, docsVectors, mergeByKey, mergeDocs, readDocs, writeDocs, type DocSet } from "../../document/model/content";
import { COALESCE_DEBOUNCE_MS, COALESCE_MAX_WAIT_MS, createCoalescer } from "../../shared/coalesce";
import { KEPT_DB } from "../../shared/offline";
import { deleteKept, keepWrite } from "../../shared/browser/offline";
import { ms } from "../../shared/browser/timescale";
import { keepStep, type Keeping } from "./keeper-state";

/** What the browser keeps of a replica: the room's history it is of (its epoch), and everything in it. */
export interface Kept {
  epoch: string;
  /** Each doc's update, by its key (document/model/content.ts, writeDocs). */
  update: Uint8Array;
  /** Each doc's state vector in `update`, so a reload of the same epoch writes only the delta since what is already in IDB. */
  sv: Map<string, Uint8Array>;
  /** What the replica's owner keeps beside it (the shell: the host's hello). */
  extra?: unknown;
  /** Compact hash of each file's stored base text (`textHash`), so matching-epoch reloads skip reading or rewriting `bases`. */
  baseHashes?: Record<string, string>;
}

/** Fast fingerprint (length + two 32-bit FNV-1a passes) used to skip rewriting unchanged base files on reload. */
export function textHash(text: string): string {
  let h1 = 0x811c9dc5,
    h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  return `${text.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

const ROOMS = "rooms",
  UPDATES = "updates",
  BASES = "bases",
  DRAFTS = "drafts",
  HASH_PATH = "";

let opened: Promise<IDBDatabase | null> | null = null;
function db(): Promise<IDBDatabase | null> {
  if (opened) return opened;
  const opening = (opened = new Promise((resolve) => {
    try {
      const r = indexedDB.open(KEPT_DB, 3);
      r.onupgradeneeded = (e) => {
        const d = r.result;
        if (!d.objectStoreNames.contains(DRAFTS)) d.createObjectStore(DRAFTS, { keyPath: ["name", "id"] }).createIndex("name", "name");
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
                const hashes: Record<string, string> = {};
                for (const [path, text] of Object.entries(val.base)) {
                  bases.put({ name: val.name, path, text });
                  hashes[path] = textHash(text);
                }
                bases.put({ name: val.name, path: HASH_PATH, hashes });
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
  }));
  // (A database that didn't open, or a page with none: the next call tries again.)
  void opening.then((d) => {
    if (!d && opened === opening) opened = null;
  });
  return opening;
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
type Row = { name: string; update: Uint8Array; docs?: true };
type BaseRow = { name: string; path: string; text?: string; hashes?: Record<string, string> };

/** `f` on the database, while signed in (else, or if it fails: null). */
async function withDb<T>(f: (d: IDBDatabase) => Promise<T>): Promise<T | null> {
  let got: T | null = null;
  await keepWrite(async () => {
    const d = await db();
    if (d) got = await f(d).catch(() => null);
  }, deleteKept);
  return got;
}

/** The replica kept under `name`, its updates merged into one (and kept so), or null. Reads only the tiny hash index from `bases`, never full file texts. */
export function readKept(name: string): Promise<Kept | null> {
  return withDb(async (d) => {
    const tx = d.transaction([ROOMS, UPDATES, BASES], "readwrite");
    const rooms = tx.objectStore(ROOMS),
      updates = tx.objectStore(UPDATES),
      bases = tx.objectStore(BASES);
    const room = (await result(rooms.get(name))) as Room | undefined;
    const keys = await result(updates.index("name").getAllKeys(name));
    // (A row kept before a set had docs, unmarked, is the tree's update: `docs` marks a row of writeDocs.)
    const rows = (await result(updates.index("name").getAll(name))) as Row[];
    const parts = rows.map((u) => (u.docs ? u.update : writeDocs([["", u.update]])));
    const indexRow = (await result(bases.get([name, HASH_PATH]))) as BaseRow | undefined;
    if (!room || !parts.length) return null;
    const update = mergeDocs(parts);
    if (rows.length > 1) {
      for (const k of keys) updates.delete(k);
      updates.add({ name, update, docs: true } satisfies Row);
    }
    await done(tx);
    return { epoch: room.epoch, update, sv: docsVectors(update), extra: room.extra, baseHashes: indexRow?.hashes };
  });
}

/**
 * Takes the replica kept under `name` of history `epoch` out of the browser, for this tab alone to merge (another tab
 * that asks after gets null): returns each file's stored base text (empty object if none), or null if another tab
 * claimed it or the epoch no longer matches.
 */
export async function claimKept(name: string, epoch: string): Promise<Record<string, string> | null> {
  return withDb(async (d) => {
    const tx = d.transaction([ROOMS, UPDATES, BASES], "readwrite");
    const room = (await result(tx.objectStore(ROOMS).get(name))) as Room | undefined;
    if (room?.epoch != epoch) return (await done(tx), null);
    const baseRows = (await result(tx.objectStore(BASES).index("name").getAll(name))) as BaseRow[];
    tx.objectStore(ROOMS).delete(name);
    for (const k of await result(tx.objectStore(UPDATES).index("name").getAllKeys(name))) tx.objectStore(UPDATES).delete(k);
    for (const k of await result(tx.objectStore(BASES).index("name").getAllKeys(name))) tx.objectStore(BASES).delete(k);
    if (!(await done(tx))) return null;
    const base: Record<string, string> = {};
    for (const b of baseRows) if (b.path != HASH_PATH && b.text != null) base[b.path] = b.text;
    return base;
  });
}

/** What keeps a replica: `base` writes changed files' texts (`null`: deleted) as the room's files hold them; `stop` ends it (`save`: with what waits). */
export interface Keeper {
  base(texts: Record<string, string | null>): void;
  /** Writes what waits now. */
  flush(): Promise<void>;
  stop(save?: boolean): Promise<void>;
}

/**
 * Keeps `doc` under `name` from now on, as a replica of history `epoch`: its whole state (or only the delta since
 * `initialSv` when IDB already holds `epoch`), then coalesced updates as they come. A replica of another history kept
 * there before is replaced; if another replaces this one, it stops (keeper-state.ts).
 */
export function keepReplica(name: string, set: DocSet, epoch: string, extra?: unknown, initialSv?: Map<string, Uint8Array>): Keeper {
  let pending: [key: string, update: Uint8Array][] = [],
    pendingBase: Record<string, string | null> | null = null,
    state: Keeping = "fresh";
  const isHidden = () => typeof document != "undefined" && document.hidden;

  const write = async () => {
    const fresh = state == "fresh";
    const parts = fresh ? null : pending;
    const texts = pendingBase;
    if (!fresh) pending = [];
    pendingBase = null;
    if (!fresh && !parts?.length && !texts) return;
    await withDb(async (d) => {
      const touchBases = fresh || !!texts;
      const tx = d.transaction(touchBases ? [ROOMS, UPDATES, BASES] : [ROOMS, UPDATES], "readwrite");
      const rooms = tx.objectStore(ROOMS),
        updates = tx.objectStore(UPDATES);
      const was = (await result(rooms.get(name))) as Room | undefined;
      const step = keepStep(state, epoch, was?.epoch ?? null, !!texts);
      let cleared = false;
      let toAdd: Uint8Array | null = null;
      if (fresh) {
        // Capture the doc's state synchronously right after checking `was`: any edits during the tx go into `pending`.
        cleared = step.effects.includes("clear");
        pending = [];
        const encoded = docsUpdate(set, cleared ? undefined : initialSv);
        // Skip writing a redundant empty row (no doc in it) when IDB already holds this epoch.
        if (cleared || !initialSv || readDocs(encoded).size) toAdd = encoded;
      } else if (parts?.length) {
        toAdd = writeDocs(mergeByKey(parts));
      }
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
            const idx = cleared ? undefined : ((await result(bases.get([name, HASH_PATH]))) as BaseRow | undefined);
            const hashes: Record<string, string> = idx?.hashes ? { ...idx.hashes } : {};
            for (const [path, text] of Object.entries(texts)) {
              if (text == null) {
                bases.delete([name, path]);
                delete hashes[path];
              } else {
                bases.put({ name, path, text });
                hashes[path] = textHash(text);
              }
            }
            bases.put({ name, path: HASH_PATH, hashes });
          }
        }
        if (effect == "add" && toAdd) updates.add({ name, update: toAdd, docs: true } satisfies Row);
      }
      // (Storage full or off: the replica stays in this tab only.)
      if (await done(tx)) state = step.state;
    });
    if (state == "refused") stopKeeping();
  };

  const coalescer = createCoalescer({
    debounceMs: COALESCE_DEBOUNCE_MS,
    maxWaitMs: COALESCE_MAX_WAIT_MS,
    delay: ms,
    immediate: isHidden,
    write,
  });

  let unwatch = () => {};
  // (The tab going away or hidden: what waits goes now; IndexedDB finishes a transaction it has begun.)
  const away = () => void coalescer.flush();
  const onVis = () => {
    if (isHidden()) void coalescer.flush();
  };
  const detach = () => {
    unwatch();
    removeEventListener("pagehide", away);
    if (typeof document != "undefined") document.removeEventListener("visibilitychange", onVis);
  };
  const stopKeeping = () => {
    detach();
    pending = [];
    pendingBase = null;
    coalescer.discard();
  };
  unwatch = set.onUpdate((key, u) => {
    pending.push([key, u]);
    coalescer.dirty();
  });
  addEventListener("pagehide", away);
  if (typeof document != "undefined") document.addEventListener("visibilitychange", onVis);
  coalescer.dirty(true);
  return {
    base(texts) {
      pendingBase = pendingBase ? { ...pendingBase, ...texts } : { ...texts };
      coalescer.dirty(true);
    },
    flush: () => coalescer.flush(),
    async stop(save = true) {
      detach();
      if (save) {
        await coalescer.flush();
      } else {
        pending = [];
        pendingBase = null;
        coalescer.discard();
      }
    },
  };
}

/** Drafts share the replica's sign-out and deletion rules, but survive an epoch change or a claim by another tab.
 * name includes the account and document. Only the person who kept the text sees it again. */
export interface OfflineDraft {
  name: string;
  id: string;
  path: string;
  text: string;
}
export function readDrafts(name: string) {
  return withDb(async (d) => {
    const tx = d.transaction([DRAFTS], "readonly");
    return (await result(tx.objectStore(DRAFTS).index("name").getAll(name))) as OfflineDraft[];
  });
}
export function writeDraft(draft: OfflineDraft, action: "save" | "remove") {
  return withDb(async (d) => {
    const tx = d.transaction([DRAFTS], "readwrite");
    const store = tx.objectStore(DRAFTS);
    if (action === "save") store.put(draft);
    else store.delete([draft.name, draft.id]);
    return done(tx);
  });
}
