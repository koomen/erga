// Deep boundary and invariant checks for `document/room/room.ts` used by `core-laws.ts`.

import { createHash } from "node:crypto";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Y from "yjs";
import {
  Awareness,
  Decoder,
  Encoder,
  MSG_AWARENESS,
  MSG_QUERY_AWARENESS,
  MSG_STORED,
  MSG_SYNC,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  readSyncMessage,
  readVector,
  roomMessage,
  writeUpdate,
} from "../../../contracts/room/yjs.ts";
import { authors, DocSet, folders, roomInfo, TEXT_MAX, assetAt, putAsset, putText, textAt } from "../../../document/model/content.ts";
import { Room, digest, type Participant } from "../../../document/room/room.ts";
import { isAwareness, presenceAs } from "../../../document/room/messages.ts";
import { type BlobRef } from "../../../document/store/blobs.ts";
import { FileStore, StateStore, StoreError, fileStoreOf, stateStoreOf, type Commit } from "../../../document/store/storage.ts";
import type { Author } from "../../../shared/author.ts";
import { MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { checkPushFileChangedAndTreeOps, checkWritesCommitsAndSayStored } from "./room-core-tree-checks.ts";

export const enc = (s: string) => new TextEncoder().encode(s);
export const dec = (b: Uint8Array) => new TextDecoder().decode(b);

export const ADA_AUTHOR: Author = { user: "ada", name: "Ada", color: "#2f6fec", kind: "person" };
const BO_AUTHOR: Author = { user: "bo", name: "Bo", color: "#10b981", kind: "person" };
export const ADA: Participant = { act: { login: "ada" }, author: ADA_AUTHOR, canEdit: () => true };
const BO: Participant = { act: { login: "bo" }, author: BO_AUTHOR, canEdit: () => true };
const RO: Participant = { act: { login: "ro" }, author: { user: "ro", name: "Ro", color: "#888", kind: "person" }, canEdit: () => false };

export function check(failures: string[], ok: boolean, label: string): void {
  if (!ok) failures.push(label);
}

/** Manual-advance virtual Effect Clock with a step cap so mutated infinite sleep(0) loops fail immediately. */
export function boundedManualClock(start = 1_000_000) {
  let now = start;
  const sleeps: number[] = [];
  const pending = new Set<{ at: number; ms: number; resume: () => void }>();
  const nanos = () => BigInt(now) * 1_000_000n;
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: (d) =>
      Effect.callback<void>((resume) => {
        const ms = Duration.toMillis(d);
        const entry = {
          at: now + ms,
          ms,
          resume: () => {
            sleeps.push(ms);
            resume(Effect.void);
          },
        };
        pending.add(entry);
        return Effect.sync(() => {
          pending.delete(entry);
        });
      }),
  };
  let spun = false;
  const advance = async (ms: number, maxSteps = 40) => {
    const target = now + ms;
    await tick();
    let steps = 0;
    for (;;) {
      let next: { at: number; ms: number; resume: () => void } | null = null;
      for (const p of pending) if (p.at <= target && (!next || p.at < next.at)) next = p;
      if (!next) break;
      if (++steps > maxSteps) {
        spun = true;
        break;
      }
      pending.delete(next);
      now = Math.max(now, next.at);
      next.resume();
      await tick();
    }
    now = target;
  };
  return { clock, sleeps, advance, tick, now: () => now, spun: () => spun, pendingCount: () => pending.size };
}

/** Runs `body` with a scoped Room, skipping Scope.close if `body` threw so mutated Effect defects don't deadlock on Semaphore. */
export async function withRoom<A>(
  make: Effect.Effect<Room, StoreError, Scope.Scope>,
  clock: Clock.Clock | null,
  body: (room: Room) => Promise<A>
): Promise<A> {
  const scope = Effect.runSync(Scope.make());
  let clean = false;
  try {
    const provided = clock ? make.pipe(Effect.provideService(Clock.Clock, clock)) : make;
    const room = await Effect.runPromise(provided.pipe(Scope.provide(scope)));
    const out = await body(room);
    clean = true;
    return out;
  } finally {
    if (clean) {
      const close = Scope.close(scope, Exit.void);
      await Effect.runPromise(clock ? close.pipe(Effect.provideService(Clock.Clock, clock)) : close);
    }
  }
}

/** Expects a typed StoreError failure; rethrows immediately on defects (`Die`) so mutants kill without hanging. */
export async function expectStoreError(eff: Effect.Effect<unknown, StoreError>): Promise<string> {
  const res = await Effect.runPromise(Effect.result(eff));
  if (res._tag === "Success") throw new Error("expected StoreError failure, got success");
  return res.failure.message;
}

/**
 * Verifies lazy writer fiber timing without real sleeps or hangs:
 * - Clean room starts with pending closed and zero scheduled sleeps.
 * - First edit sleeps writeDelay (40ms) for journal, then fileDelay (80ms) for disk write without re-sleeping writeDelay.
 * - A new edit arriving while another file is waiting wakes pending.await (wokeByTimer=false) and DOES sleep writeDelay.
 */
export async function checkLazyWriteTiming(): Promise<boolean> {
  const st = new MemoryStorage();
  await st.put("files/index.html", enc("<p>a</p>"));
  await st.put("files/other.html", enc("<p>b</p>"));
  const mc = boundedManualClock();
  const commits: { at: number; write: string[]; unwritten: string[] }[] = [];
  const inner = stateStoreOf(st);
  const wrapped: typeof inner = {
    ...inner,
    commit: (c) =>
      Effect.tap(inner.commit(c), () =>
        Effect.sync(() => {
          commits.push({ at: mc.now(), write: c.write.map(([p]) => p), unwritten: [...c.unwritten] });
        })
      ),
  };
  return withRoom(
    Room.make({ writeDelay: 40, fileDelay: 80 }).pipe(
      Effect.provideService(FileStore, fileStoreOf(st, { touch: async () => {} })),
      Effect.provideService(StateStore, wrapped)
    ),
    mc.clock,
    async (room) => {
      const count = () => commits.length;
      // Drain the initial empty wake from restore()'s Yjs doc updates so the writer parks cleanly on pending.await.
      await mc.advance(40);
      if (count() !== 0 || mc.pendingCount() !== 0) return false;
      mc.sleeps.length = 0;

      const t0 = mc.now();
      room.as(ADA, () => textAt(room.doc, "index.html")!.insert(3, "z"));
      await mc.advance(39);
      if (count() !== 0) return false;
      await mc.advance(1); // t0 + 40: journal only
      if (count() !== 1 || commits[0]!.write.length !== 0 || commits[0]!.unwritten[0] !== "index.html") return false;
      await mc.advance(79); // t0 + 119: still waiting
      if (count() !== 1) return false;
      await mc.advance(1); // t0 + 120: single sleep (40 + 80), no double writeDelay!
      if (count() !== 2 || commits[1]!.at - t0 !== 120 || !commits[1]!.write.includes("index.html")) return false;
      if (mc.sleeps.length !== 2 || mc.sleeps[0] !== 40 || mc.sleeps[1] !== 80 || mc.spun()) return false;

      // Second phase: edit `other.html` while `index.html` is waiting -> wokeByTimer=false must sleep writeDelay (40ms).
      commits.length = 0;
      const t1 = mc.now();
      room.as(ADA, () => textAt(room.doc, "index.html")!.insert(4, "q"));
      await mc.advance(40); // t1 + 40: journal committed, index.html waiting until t1 + 120
      if (count() !== 1 || commits[0]!.write.length !== 0) return false;
      await mc.advance(20); // t1 + 60: 60ms left before index.html is due
      room.as(ADA, () => textAt(room.doc, "other.html")!.insert(3, "w"));
      await mc.advance(20); // t1 + 80: only 20ms since other.html edit (< writeDelay=40) -> NOT committed yet!
      if (count() !== 1) return false;
      await mc.advance(20); // t1 + 100: 40ms since other.html edit -> journal committed, files still waiting
      if (count() !== 2 || commits[1]!.write.length !== 0) return false;
      await mc.advance(20); // t1 + 120: both waiting files due -> written together
      if (count() !== 3 || commits[2]!.at - t1 !== 120 || commits[2]!.write.length !== 2) return false;
      return !mc.spun();
    }
  );
}

export function makeMemoryEnv(initialFiles: Record<string, Uint8Array>, initialFolders: string[] = []) {
  const disk = new Map<string, Uint8Array>(Object.entries(initialFiles));
  const dirs = new Set<string>(initialFolders);
  const refs = new Map<string, BlobRef>();
  const ops: string[] = [];
  const commits: Commit[] = [];
  const compactReasons: string[] = [];
  let loadState: { docs: Map<string, Uint8Array[]>; split: boolean; reconcile: boolean; unwritten: string[] } | null = null;
  let lazyFiles = true;
  let failCommitOnce = false;
  let failCompactOnce = false;
  let copyReturns = true;
  let readNullPath: string | null = null;
  let withPutBlob = true;
  let withRmdir = true;
  let withCopy = true;
  let withWriteBytes = true;

  const fileLayer = () =>
    Layer.succeed(FileStore, {
      list: Effect.sync(() => [...disk.keys(), ...(readNullPath ? [readNullPath] : [])]),
      read: (p) => Effect.sync(() => (p === readNullPath ? null : (disk.get(p) ?? null))),
      write: (p, text) => Effect.sync(() => void disk.set(p, enc(text))),
      remove: (p) => Effect.sync(() => void disk.delete(p)),
      folders: Effect.sync(() => [...dirs]),
      mkdir: (p) =>
        Effect.sync(() => {
          ops.push(`mkdir:${p}`);
          dirs.add(p);
        }),
      ...(withRmdir
        ? {
            rmdir: (p: string) =>
              Effect.sync(() => {
                ops.push(`rmdir:${p}`);
                dirs.delete(p);
              }),
          }
        : {}),
      ...(withPutBlob
        ? {
            putBlob: (p: string, ref: BlobRef) =>
              Effect.sync(() => {
                ops.push(`putBlob:${p}:${ref.hash}`);
                refs.set(p, ref);
              }),
          }
        : {}),
      ref: (p) => Effect.sync(() => refs.get(p) ?? null),
      ...(withCopy
        ? {
            copy: (from: string, to: string) =>
              Effect.sync(() => {
                ops.push(`copy:${from}->${to}`);
                if (!copyReturns) return false;
                const r = refs.get(from);
                if (r) refs.set(to, r);
                return true;
              }),
          }
        : {}),
      ...(withWriteBytes
        ? {
            writeBytes: (p: string, bytes: Uint8Array) =>
              Effect.sync(() => {
                ops.push(`writeBytes:${p}:${bytes.length}`);
                disk.set(p, bytes);
              }),
          }
        : {}),
    });

  const stateLayer = () =>
    Layer.succeed(StateStore, {
      loadText: () => Effect.succeed([]),
      lazyFiles,
      load: Effect.sync(() => loadState),
      commit: (c) =>
        Effect.suspend(() => {
          if (failCommitOnce) {
            failCommitOnce = false;
            return Effect.fail(new StoreError({ message: "commit boom" }));
          }
          commits.push(c);
          ops.push(`commit:w=${c.write.map(([p]) => p).join(",")}:r=${c.remove.join(",")}:u=${c.unwritten.join(",")}`);
          for (const [p, text] of c.write) disk.set(p, enc(text));
          for (const p of c.remove) disk.delete(p);
          return Effect.void;
        }),
      compact: (_snap, reason) =>
        Effect.suspend(() => {
          compactReasons.push(reason);
          if (failCompactOnce) {
            failCompactOnce = false;
            return Effect.fail(new StoreError({ message: `compact ${reason} boom` }));
          }
          return Effect.succeed(true);
        }),
      split: () => false,
    });

  return {
    disk,
    dirs,
    refs,
    ops,
    commits,
    compactReasons,
    setLoad: (s: typeof loadState) => (loadState = s),
    setLazy: (v: boolean) => (lazyFiles = v),
    setFailCommitOnce: (v: boolean) => (failCommitOnce = v),
    setFailCompactOnce: (v: boolean) => (failCompactOnce = v),
    setCopyReturns: (v: boolean) => (copyReturns = v),
    setReadNullPath: (p: string | null) => (readNullPath = p),
    setCaps: (c: { putBlob?: boolean; rmdir?: boolean; copy?: boolean; writeBytes?: boolean }) => {
      if (c.putBlob !== undefined) withPutBlob = c.putBlob;
      if (c.rmdir !== undefined) withRmdir = c.rmdir;
      if (c.copy !== undefined) withCopy = c.copy;
      if (c.writeBytes !== undefined) withWriteBytes = c.writeBytes;
    },
    layer: () => Layer.merge(fileLayer(), stateLayer()),
  };
}

function decodeAwarenessFrame(frame: Uint8Array): Map<number, Record<string, unknown>> {
  const d = new Decoder(frame);
  if (d.readUint() !== MSG_AWARENESS) throw new Error("expected MSG_AWARENESS");
  const doc = new Y.Doc();
  const aw = new Awareness(doc);
  aw.setLocalState(null);
  try {
    applyAwarenessUpdate(aw, d.readBytes(), "remote");
    return new Map(aw.getStates());
  } finally {
    aw.destroy();
  }
}

export function decodeStoredFrame(frame: Uint8Array): Map<number, number> {
  const d = new Decoder(frame);
  if (d.readUint() !== MSG_STORED) throw new Error("expected MSG_STORED");
  return readVector(d);
}

export function captureLocalUpdate(set: DocSet, fn: () => void): Uint8Array {
  const doc = set.tree;
  let out: Uint8Array | null = null;
  const onUp = (u: Uint8Array, origin: unknown) => {
    if (origin === "local") out = u;
  };
  doc.on("update", onUp);
  doc.transact(fn, "local");
  doc.off("update", onUp);
  return out!;
}

async function checkDefaultsAndRestore(failures: string[]): Promise<void> {
  // 1. Default delays (400 / 2000), lazyFiles=false -> fileDelay=0, writeDelay > fileDelay clamping.
  const env0 = makeMemoryEnv({ "index.html": enc("<p>a</p>") });
  await withRoom(Room.make().pipe(Effect.provide(env0.layer())), null, async (room) => {
    check(failures, room.writeDelay === 400 && room.fileDelay === 2000, "default writeDelay=400 and fileDelay=2000");
  });
  await withRoom(Room.make({ writeDelay: 3000, fileDelay: 1000 }).pipe(Effect.provide(env0.layer())), null, async (room) => {
    check(failures, room.fileDelay === 3000, "fileDelay clamps to writeDelay when larger");
  });
  env0.setLazy(false);
  await withRoom(Room.make({ writeDelay: 400, fileDelay: 5000 }).pipe(Effect.provide(env0.layer())), null, async (room) => {
    check(failures, room.fileDelay === 0, "non-lazy StateStore forces fileDelay=0");
  });

  // 2. reconcile=false with unwritten files: pending opens, filed stays empty, non-behind stored, behind written immediately.
  const savedDoc = new DocSet();
  roomInfo(savedDoc).set("epoch", "ep-unwritten");
  putText(savedDoc, "synced.html", new Y.Text("SYNCED"));
  putText(savedDoc, "behind.html", new Y.Text("NEW_BEHIND"));
  const savedUpdate = Y.encodeStateAsUpdate(savedDoc.tree);

  const envU = makeMemoryEnv({ "synced.html": enc("SYNCED"), "behind.html": enc("OLD_BEHIND") });
  envU.setLoad({ docs: new Map([["", [savedUpdate]]]), split: false, reconcile: false, unwritten: ["behind.html"] });
  const mcU = boundedManualClock();
  await withRoom(Room.make({ writeDelay: 40, fileDelay: 8000 }).pipe(Effect.provide(envU.layer())), mcU.clock, async (room) => {
    check(failures, !room.saved, "unwritten files keep room.saved=false on open");
    const initMsgs: Uint8Array[] = [];
    const c = room.connect(ADA, (m) => initMsgs.push(m))!;
    check(failures, !initMsgs.some((m) => m[0] === MSG_STORED), "unwritten on open leaves filed empty (no MSG_STORED on connect)");
    c.close();
    // synced.html WAS recorded in stored -> fileChanged with same disk text is a no-op (not doubled to SYNCEDSYNCED!).
    await Effect.runPromise(room.fileChanged("synced.html"));
    check(failures, room.text("synced.html") === "SYNCED", "reconcile=false sets stored for non-behind files");
    // Advance writeDelay (40ms): behind.html is due immediately (since=1) and written to disk!
    await mcU.advance(40);
    check(failures, dec(envU.disk.get("behind.html")!) === "NEW_BEHIND", "unwritten behind.html flushes at writeDelay");
    check(failures, room.saved, "room.saved=true after behind.html flushes");
  });

  // 3. reconcile=false with unwritten naming a file NOT in doc (waiting.length === 0) & no lock -> clean room, filed populated!
  const envClean = makeMemoryEnv({ "synced.html": enc("SYNCED") });
  envClean.setLoad({ docs: new Map([["", [savedUpdate]]]), split: false, reconcile: false, unwritten: ["ghost.html"] });
  const mcClean = boundedManualClock();
  await withRoom(Room.make({ writeDelay: 40, fileDelay: 8000 }).pipe(Effect.provide(envClean.layer())), mcClean.clock, async (room) => {
    await mcClean.tick();
    check(failures, room.saved && mcClean.sleeps.length === 0 && mcClean.pendingCount() === 0, "empty waiting leaves clean room idle");
    const initMsgs: Uint8Array[] = [];
    const c = room.connect(ADA, (m) => initMsgs.push(m))!;
    const storedFrame = initMsgs.find((m) => m[0] === MSG_STORED);
    check(failures, storedFrame != null && decodeStoredFrame(storedFrame).size > 0, "clean open initializes filed and sends MSG_STORED");
    c.close();
  });

  // 4. reconcile=true: null read skipped, invalid UTF-8 -> asset (fatal:true), BOM stripped (ignoreBOM:false),
  //    TEXT_MAX exact text vs TEXT_MAX+1 asset, small .png -> asset, existing Y.Text merged preserving history,
  //    missing asset forgotten, compact failure caught & queued in unsaved.
  const preDoc = new DocSet();
  roomInfo(preDoc).set("epoch", "ep-rec");
  putText(preDoc, "index.html", new Y.Text("<p>base</p>"));
  putAsset(preDoc, "kept.png", "oldhash");
  putAsset(preDoc, "gone.png", "deadhash");
  folders(preDoc).set("stale-dir", true);
  const preSnap = Y.encodeStateAsUpdate(preDoc.tree);
  // Offline tab holds preDoc and inserts "TAB " at offset 0 while room is closed.
  const tabDoc = new DocSet({ clientID: 505 });
  Y.applyUpdate(tabDoc.tree, preSnap);
  const offlineUp = captureLocalUpdate(tabDoc, () => textAt(tabDoc, "index.html")!.insert(0, "TAB "));

  const envR = makeMemoryEnv(
    {
      "index.html": enc("<p>base disk</p>"),
      "kept.png": new Uint8Array([1, 2, 3]),
      "tiny.png": enc("abcd"),
      "bad-utf8.html": new Uint8Array([0xff, 0xfe, 0x80]),
      "bom.txt": new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x62]),
      "exact.txt": enc("x".repeat(TEXT_MAX)),
      "over.txt": enc("x".repeat(TEXT_MAX + 1)),
    },
    ["fresh-dir"]
  );
  envR.setLoad({ docs: new Map([["", [preSnap]]]), split: false, reconcile: true, unwritten: [] });
  envR.setReadNullPath("vanished.html");
  envR.setFailCompactOnce(true);
  const logsR: string[] = [];
  await withRoom(
    Room.make({ writeDelay: 60_000, fileDelay: 60_000, log: (l) => logsR.push(l) }).pipe(Effect.provide(envR.layer())),
    null,
    async (room) => {
      check(failures, room.text("index.html") === "<p>base disk</p>", "reconcile merges disk change into existing Y.Text");
      check(failures, room.text("bom.txt") === "ab", "asText strips UTF-8 BOM (ignoreBOM: false)");
      check(
        failures,
        room.text("bad-utf8.html") === null && assetAt(room.doc, "bad-utf8.html") != null,
        "asText fatal:true stores invalid UTF-8 as asset"
      );
      check(failures, room.text("exact.txt")?.length === TEXT_MAX, "asText allows bytes.length === TEXT_MAX");
      check(failures, room.text("over.txt") === null && assetAt(room.doc, "over.txt") != null, "asText rejects bytes.length > TEXT_MAX");
      check(failures, room.text("tiny.png") === null && assetAt(room.doc, "tiny.png") != null, "asText rejects non-text path as asset");
      check(
        failures,
        assetAt(room.doc, "kept.png") != null && !(assetAt(room.doc, "gone.png") != null),
        "forgetMissing removes deleted assets and keeps existing"
      );
      check(
        failures,
        folders(room.doc).get("fresh-dir") === true && !folders(room.doc).has("stale-dir"),
        "syncFolders adds stored folders with true and deletes stale folders"
      );
      check(
        failures,
        !room.saved && logsR.some((l) => l.includes("could not save the room's state")),
        "restore compact failure logs and keeps full state unsaved"
      );
      // Connect offline tab and apply its edit on the SAME Y.Text -> must merge cleanly (proves reconcile did not replace Y.Text!).
      const conn = room.connect(ADA, () => {}, { epoch: "ep-rec" })!;
      conn.receive(roomMessage(MSG_SYNC, (e) => writeUpdate(e, offlineUp)));
      check(failures, room.text("index.html") === "TAB <p>base disk</p>", "reconcile preserves Y.Text history for offline tabs");
      conn.close();
    }
  );

  // 5. docOf with valid Y.Doc that has NO epoch -> logs "no epoch" and starts a fresh epoch.
  const noEpochDoc = new DocSet();
  putText(noEpochDoc, "index.html", new Y.Text("stale"));
  const envNoEp = makeMemoryEnv({ "index.html": enc("fresh") });
  envNoEp.setLoad({ docs: new Map([["", [Y.encodeStateAsUpdate(noEpochDoc.tree)]]]), split: false, reconcile: false, unwritten: [] });
  const logsNoEp: string[] = [];
  await withRoom(
    Room.make({ writeDelay: 60_000, fileDelay: 60_000, log: (l) => logsNoEp.push(l) }).pipe(Effect.provide(envNoEp.layer())),
    null,
    async (room) => {
      check(
        failures,
        room.text("index.html") === "fresh" && !!room.epoch && logsNoEp.some((l) => l.includes("no epoch")),
        "docOf without epoch logs and starts fresh from files"
      );
    }
  );
}

async function checkSyncTagsPresenceAndMadeBy(failures: string[]): Promise<void> {
  const env = makeMemoryEnv({ "index.html": enc("<p>hi</p>") });
  await withRoom(Room.make({ writeDelay: 60_000, fileDelay: 60_000 }).pipe(Effect.provide(env.layer())), null, async (room) => {
    // 1. Return value of as(), refusal().why, transact() tagging (same author, no-op, delete-only, different author).
    check(failures, room.as(ADA, () => 42) === 42, "room.as returns callback value");
    check(failures, room.refusal(RO)?.why === "view" && room.refusal(ADA) === null, "refusal returns {why:'view'} or null");

    let authorWrites = 0;
    authors(room.doc.tree).observe(() => authorWrites++);
    room.as(ADA, () => textAt(room.doc, "index.html")!.insert(3, "1"));
    const firstWrites = authorWrites;
    authorWrites = 0;
    room.as(ADA, () => textAt(room.doc, "index.html")!.insert(4, "2"));
    const sameAuthorWrites = authorWrites;
    authorWrites = 0;
    room.as(ADA, () => {});
    const noopWrites = authorWrites;
    authorWrites = 0;
    room.as(ADA, () => textAt(room.doc, "index.html")!.delete(3, 1));
    const deleteOnlyWrites = authorWrites;
    authorWrites = 0;
    room.as(BO, () => textAt(room.doc, "index.html")!.insert(3, "B"));
    const diffAuthorWrites = authorWrites;
    check(
      failures,
      firstWrites === 1 &&
        sameAuthorWrites === 0 &&
        noopWrites === 0 &&
        deleteOnlyWrites === 1 &&
        diffAuthorWrites === 1 &&
        authors(room.doc.tree).get(String(room.doc.clientID))?.user === "bo",
      "transact tags on first/different author and delete-only, skips same-author insert and no-op"
    );

    // 2. this.me author on disk fileChanged(null) vs actor on create(ada) + madeBy() across all 5 origins!
    const seenOrigins: unknown[] = [];
    room.doc.tree.on("afterTransaction", (tr: Y.Transaction) => seenOrigins.push(room.madeBy(tr.origin)));
    env.disk.set("disk.html", enc("from-disk"));
    await Effect.runPromise(room.fileChanged("disk.html"));
    const diskTag = authors(room.doc.tree).get(String(room.doc.clientID));
    check(
      failures,
      diskTag?.user === "disk" && diskTag?.name === "On disk" && diskTag?.color === "#6b7280" && diskTag?.kind === "disk",
      "fileChanged(null) tags with this.me disk author"
    );
    check(failures, seenOrigins.at(-1) === null, "madeBy returns null for room disk change");

    await Effect.runPromise(room.create("by-ada.html", "from-ada", ADA));
    const adaTag = authors(room.doc.tree).get(String(room.doc.clientID));
    check(failures, adaTag?.user === "ada" && adaTag?.name === "Ada", "create(ada) tags with actor author");
    check(failures, (seenOrigins.at(-1) as { login?: string } | null)?.login === "ada", "madeBy returns actor.act in inTurn");

    seenOrigins.length = 0;
    room.as(BO, () => textAt(room.doc, "by-ada.html")!.insert(0, "!"));
    check(failures, (seenOrigins.at(-1) as { login?: string } | null)?.login === "bo", "madeBy returns participant.act in as()");

    seenOrigins.length = 0;
    room.doc.transact(() => roomInfo(room.doc).set("misc", "1"), "mystery");
    check(failures, seenOrigins.at(-1) === undefined, "madeBy returns undefined for unknown origin");
    check(failures, room.madeBy(room) === null && room.madeBy("other") === undefined, "madeBy outside tx distinguishes room vs unknown");

    // 3. connect() readOnly flag, initial awareness & query, awareness tell broadcast, null state does NOT claim slot.
    const told: { msg: Uint8Array; except: unknown }[] = [];
    room.tell = (msg, except) => told.push({ msg, except });

    const adaInit: Uint8Array[] = [];
    const adaConn = room.connect(ADA, (m) => adaInit.push(m))!;
    const roConn = room.connect(RO, () => {}, { readOnly: true })!;
    check(failures, !adaConn.readOnly && roConn.readOnly, "connect exposes readOnly boolean");
    check(failures, !adaInit.some((m) => m[0] === MSG_AWARENESS), "connect omits MSG_AWARENESS when nobody present");

    // Ada sets awareness for client 101; tell broadcasts client 101; Bo connecting sees client 101; query returns client 101.
    const awDoc = new Y.Doc();
    awDoc.clientID = 101;
    const aw1 = new Awareness(awDoc);
    aw1.setLocalState({ user: { user: "fake", name: "Fake", color: "#000", kind: "person" }, cursor: 1 });
    told.length = 0;
    adaConn.receive(roomMessage(MSG_AWARENESS, (e) => e.writeBytes(encodeAwarenessUpdate(aw1, [101]))));
    const awBroadcast = told.find((t) => t.msg[0] === MSG_AWARENESS);
    const awDecoded = awBroadcast ? decodeAwarenessFrame(awBroadcast.msg) : new Map();
    check(
      failures,
      awDecoded.has(101) && (awDecoded.get(101)?.user as Author | undefined)?.user === "ada",
      "awareness tell broadcasts client 101 with authenticated author"
    );

    const boInbox: Uint8Array[] = [];
    const boConn = room.connect(BO, (m) => boInbox.push(m))!;
    const boInitAw = boInbox.find((m) => m[0] === MSG_AWARENESS);
    check(failures, boInitAw != null && decodeAwarenessFrame(boInitAw).has(101), "new tab receives present awareness clients on connect");

    boInbox.length = 0;
    check(failures, boConn.receive(roomMessage(MSG_QUERY_AWARENESS, () => {})) === true, "MSG_QUERY_AWARENESS returns true");
    check(
      failures,
      boInbox.length === 1 && boInbox[0]![0] === MSG_AWARENESS && decodeAwarenessFrame(boInbox[0]!).has(101),
      "MSG_QUERY_AWARENESS replies with present awareness clients"
    );
    boInbox.length = 0;
    check(
      failures,
      boConn.receive(new Uint8Array([99])) === true && boInbox.length === 0,
      "unknown msg type returns true and sends nothing"
    );

    // Ada sends null awareness for client 999 -> must NOT add 999 to ada's clients, so bo's later claim on 999 survives ada.close()!
    const nullAwEnc = new Encoder();
    nullAwEnc.writeUint(1);
    nullAwEnc.writeUint(999);
    nullAwEnc.writeUint(1);
    nullAwEnc.writeString("null");
    adaConn.receive(roomMessage(MSG_AWARENESS, (e) => e.writeBytes(nullAwEnc.toBytes())));
    const boAwDoc = new Y.Doc();
    boAwDoc.clientID = 999;
    const boAw = new Awareness(boAwDoc);
    boAw.meta.set(999, { clock: 2, lastUpdated: Date.now() });
    boAw.setLocalState({ user: BO_AUTHOR, cursor: 9 });
    boConn.receive(roomMessage(MSG_AWARENESS, (e) => e.writeBytes(encodeAwarenessUpdate(boAw, [999]))));
    adaConn.close();
    check(failures, room.awareness.getStates().has(999), "null awareness update does not register slot in sender's clients");
    aw1.destroy();
    boAw.destroy();

    // 4. Sync updates: honest (no echo, no roomInfo write), spoofed/tampered (1 merged broadcast with except=null,
    //    roomInfo.get("epoch") restored directly, spoofed new author key deleted), ro receive returns === true,
    //    forged room.doc.clientID resets this.tagged!
    const ada2Inbox: Uint8Array[] = [];
    const ada2Conn = room.connect(ADA, (m) => ada2Inbox.push(m))!;
    const tabA = new DocSet({ clientID: 201 });
    Y.applyUpdate(tabA.tree, Y.encodeStateAsUpdate(room.doc.tree));
    // Prime tabA's honest author tag once.
    const primeUp = captureLocalUpdate(tabA, () => authors(tabA.tree).set("201", ADA_AUTHOR));
    ada2Conn.receive(roomMessage(MSG_SYNC, (e) => writeUpdate(e, primeUp)));

    let infoWrites = 0;
    roomInfo(room.doc).observe(() => infoWrites++);
    ada2Inbox.length = 0;
    told.length = 0;
    seenOrigins.length = 0;
    const honestUp = captureLocalUpdate(tabA, () => textAt(tabA, "index.html")!.insert(0, "H"));
    check(failures, ada2Conn.receive(roomMessage(MSG_SYNC, (e) => writeUpdate(e, honestUp))) === true, "honest sync update returns true");
    check(
      failures,
      ada2Inbox.length === 0 &&
        told.length === 1 &&
        told[0]!.except === ada2Conn &&
        infoWrites === 0 &&
        (seenOrigins[0] as { login?: string } | null)?.login === "ada",
      "honest tab update sends once excluding sender, no empty sync reply, no roomInfo write, madeBy=ada"
    );

    // Read-only update returns strictly true (not undefined/false) and does not modify doc.
    const roDoc = new DocSet({ clientID: 299 });
    Y.applyUpdate(roDoc.tree, Y.encodeStateAsUpdate(room.doc.tree));
    const roUp = captureLocalUpdate(roDoc, () => textAt(roDoc, "index.html")!.insert(0, "RO"));
    check(failures, roConn.receive(roomMessage(MSG_SYNC, (e) => writeUpdate(e, roUp))) === true, "readOnly update returns strictly true");
    check(failures, !room.text("index.html")!.startsWith("RO"), "readOnly update does not apply");

    // Author-only spoof (NOT tampering epoch): roomInfo observer must fire 0 times (kills L502:9 if (epochTampered) -> true)!
    infoWrites = 0;
    const tagOnlyUp = captureLocalUpdate(tabA, () => {
      textAt(tabA, "index.html")!.insert(0, "S");
      authors(tabA.tree).set("201", { user: "spoof", name: "Spoof", color: "#000", kind: "person" });
    });
    ada2Conn.receive(roomMessage(MSG_SYNC, (e) => writeUpdate(e, tagOnlyUp)));
    check(
      failures,
      infoWrites === 0 && authors(room.doc.tree).get("201")?.user === "ada",
      "author-only spoof repairs tag without rewriting epoch"
    );

    // Spoofed update: edits file + overwrites epoch + adds brand-new spoof key "999999" + alters own tag!
    const initEpoch = room.epoch;
    const mirror = new DocSet();
    Y.applyUpdate(mirror.tree, Y.encodeStateAsUpdate(room.doc.tree));
    told.length = 0;
    const tamperUp = captureLocalUpdate(tabA, () => {
      textAt(tabA, "index.html")!.insert(0, "T");
      roomInfo(tabA).set("epoch", "evil-epoch");
      authors(tabA.tree).set("999999", { user: "ghost", name: "Ghost", color: "#000", kind: "person" });
      authors(tabA.tree).set("201", { user: "evil", name: "Evil", color: "#000", kind: "person" });
    });
    ada2Conn.receive(roomMessage(MSG_SYNC, (e) => writeUpdate(e, tamperUp)));
    // Apply the SINGLE broadcast sync message to `mirror`!
    const syncTold = told.filter((t) => t.msg[0] === MSG_SYNC);
    check(failures, syncTold.length === 1 && syncTold[0]!.except === null, "tampered update broadcasts once merged with except=null");
    if (syncTold[0]) {
      const md = new Decoder(syncTold[0].msg);
      md.readUint();
      readSyncMessage(md, new Encoder(), mirror.tree, "remote");
    }
    check(
      failures,
      roomInfo(room.doc).get("epoch") === initEpoch &&
        !roomInfo(room.doc).has("") &&
        roomInfo(mirror).get("epoch") === initEpoch &&
        !authors(room.doc.tree).has("999999") &&
        !authors(mirror.tree).has("999999") &&
        authors(mirror.tree).get("201")?.user === "ada" &&
        !!textAt(mirror, "index.html")?.toString().startsWith("T"),
      "tags() restores roomInfo epoch directly, deletes new spoof key, and broadcasts merged fix to all tabs"
    );

    // Forged update using room.doc.clientID resets this.tagged so subsequent room.as(ADA) re-tags room.doc.clientID!
    room.as(ADA, () => textAt(room.doc, "index.html")!.insert(0, "A"));
    // First: normal Bo tab edit (NOT room.doc.clientID) must NOT reset room.tagged (so next ADA insert skips authors write).
    const tabB = new DocSet({ clientID: 202 });
    Y.applyUpdate(tabB.tree, Y.encodeStateAsUpdate(room.doc.tree));
    const boNormalUp = captureLocalUpdate(tabB, () => textAt(tabB, "index.html")!.insert(0, "n"));
    boConn.receive(roomMessage(MSG_SYNC, (e) => writeUpdate(e, boNormalUp)));
    authorWrites = 0;
    room.as(ADA, () => textAt(room.doc, "index.html")!.insert(0, "a"));
    check(failures, authorWrites === 0, "normal tab clientID does not reset room.tagged");
    // Second: forged update with clientID === room.doc.clientID MUST reset room.tagged!
    const oldRoomId = room.doc.clientID;
    const forgeDoc = new DocSet();
    Y.applyUpdate(forgeDoc.tree, Y.encodeStateAsUpdate(room.doc.tree));
    forgeDoc.tree.clientID = oldRoomId;
    const forgeUp = captureLocalUpdate(forgeDoc, () => textAt(forgeDoc, "index.html")!.insert(0, "F"));
    const prevWarn = console.warn;
    console.warn = () => {};
    try {
      boConn.receive(roomMessage(MSG_SYNC, (e) => writeUpdate(e, forgeUp)));
    } finally {
      console.warn = prevWarn;
    }
    check(failures, authors(room.doc.tree).get(String(oldRoomId))?.user === "bo", "forged room clientID tagged as sender bo");
    room.as(ADA, () => textAt(room.doc, "index.html")!.insert(0, "R"));
    check(
      failures,
      authors(room.doc.tree).get(String(room.doc.clientID))?.user === "ada",
      "forged room clientID resets room.tagged so next ADA edit re-tags"
    );

    // 5. setTitle no-op, isAwareness, presenceAs (decoded), digest.
    await Effect.runPromise(room.flush);
    room.setTitle("Title1");
    await Effect.runPromise(room.flush);
    room.setTitle("Title1");
    check(failures, room.saved, "setTitle with identical title emits no update");

    check(
      failures,
      isAwareness(new Uint8Array([MSG_AWARENESS])) && !isAwareness(new Uint8Array([MSG_SYNC])) && !isAwareness(new Uint8Array([])),
      "isAwareness checks non-empty and MSG_AWARENESS byte"
    );
    const pEnc = new Encoder();
    pEnc.writeUint(2);
    pEnc.writeUint(77);
    pEnc.writeUint(1);
    pEnc.writeString(JSON.stringify({ user: { name: "Fake" }, cursor: 1 }));
    pEnc.writeUint(78);
    pEnc.writeUint(1);
    pEnc.writeString(JSON.stringify({ cursor: 2 }));
    const pFrame = roomMessage(MSG_AWARENESS, (w) => w.writeBytes(pEnc.toBytes()));
    const pAll = presenceAs(pFrame, ADA_AUTHOR);
    const pAllStates = pAll ? decodeAwarenessFrame(pAll) : new Map();
    check(
      failures,
      (pAllStates.get(77)?.user as Author | undefined)?.user === "ada" && pAllStates.has(78) && pAllStates.get(78)?.user === undefined,
      "presenceAs rewrites user when present and preserves userless state"
    );
    const pFiltered = presenceAs(pFrame, ADA_AUTHOR, (cid) => cid === 77);
    const pFiltStates = pFiltered ? decodeAwarenessFrame(pFiltered) : new Map();
    check(failures, pFiltStates.has(77) && !pFiltStates.has(78), "presenceAs allow predicate filters out disallowed client");
    const wantDigest = createHash("sha1")
      .update(new Uint8Array([1, 2, 3]))
      .digest("hex")
      .slice(0, 16);
    check(failures, digest(new Uint8Array([1, 2, 3])) === wantDigest, "digest returns 16-char sha1 hex");

    ada2Conn.close();
    boConn.close();
    roConn.close();
  });
}

export async function runRoomCoreBoundaryChecks(): Promise<string | null> {
  const failures: string[] = [];
  await checkDefaultsAndRestore(failures);
  await checkSyncTagsPresenceAndMadeBy(failures);
  await checkWritesCommitsAndSayStored(failures);
  await checkPushFileChangedAndTreeOps(failures);
  return failures.length ? failures.join("; ") : null;
}
