// Boundary & protocol verification helpers for `dev/oracles/data/storage-laws.ts`.
// Pure helper module (no defineOracle), covering storage.ts error wrapping, FileStore/RefIndex/TimeIndex,
// multi-part Journal encoding/sorting/GC, and StateStore throttling/index-sharing invariants.

import { Effect } from "effect";
import { OBJECT_MAX, refOf } from "../../../document/store/blobs.ts";
import {
  FileStore,
  fileStoreOf,
  io,
  Journal,
  KEYS,
  PART,
  RefIndex,
  StateStore,
  StoreError,
  stateStoreOf,
  TIME_STEP,
  TimeIndex,
  type Storage,
} from "../../../document/store/storage.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function check(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`storage-checks: ${msg}`);
}

class SpyStorage implements Storage {
  readonly inner = new MemoryStorage();
  readonly puts: Record<string, unknown>[] = [];
  readonly deletes: string[][] = [];
  readonly gets: string[] = [];

  get<T = unknown>(key: string): Promise<T | undefined>;
  get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  get<T = unknown>(key: string | string[]): Promise<T | undefined> | Promise<Map<string, T>> {
    if (typeof key === "string") {
      this.gets.push(key);
      return this.inner.get<T>(key);
    }
    for (const k of key) this.gets.push(k);
    return this.inner.get<T>(key);
  }
  put<T>(key: string, value: T): Promise<void>;
  put<T>(entries: Record<string, T>): Promise<void>;
  put<T>(k: string | Record<string, T>, v?: T): Promise<void> {
    if (typeof k === "string") {
      this.puts.push({ [k]: v });
      return this.inner.put(k, v as T);
    }
    this.puts.push({ ...k });
    return this.inner.put(k);
  }
  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  delete(k: string | string[]): Promise<boolean> | Promise<number> {
    if (typeof k === "string") {
      this.deletes.push([k]);
      return this.inner.delete(k);
    }
    this.deletes.push([...k]);
    return this.inner.delete(k);
  }
  list<T = unknown>(options?: { prefix?: string; startAfter?: string; limit?: number }): Promise<Map<string, T>> {
    return this.inner.list<T>(options);
  }
  deleteAll(): Promise<void> {
    return this.inner.deleteAll();
  }
  getAlarm(): Promise<number | null> {
    return this.inner.getAlarm();
  }
  setAlarm(at: number): Promise<void> {
    return this.inner.setAlarm(at);
  }
  deleteAlarm(): Promise<void> {
    return this.inner.deleteAlarm();
  }
  sync(): Promise<void> {
    return this.inner.sync();
  }
  resetLog(): void {
    this.puts.length = 0;
    this.deletes.length = 0;
    this.gets.length = 0;
  }
}

export async function checkStorageBoundaries(): Promise<void> {
  // 1. io() / storeError: preserves existing StoreError instance, extracts Error.message, stringifies non-Error values.
  {
    const existing = new StoreError({ message: "keep-me" });
    const e1 = await Effect.runPromise(Effect.flip(io(() => Promise.reject(existing))));
    check(e1 === existing && e1.message === "keep-me", "io must preserve existing StoreError instance");

    const e2 = await Effect.runPromise(Effect.flip(io(() => Promise.reject(new Error("boom")))));
    check(e2 instanceof StoreError && e2.message === "boom", "io must wrap Error using e.message");

    const e3 = await Effect.runPromise(Effect.flip(io(() => Promise.reject(42))));
    check(e3 instanceof StoreError && e3.message === "42", "io must stringify non-Error failures");
  }

  // 2. StateStore.none with a FileStore that omits optional `remove` must succeed without throwing.
  {
    const written = new Map<string, string>();
    const minimalFs = FileStore.of({
      list: Effect.succeed([]),
      read: () => Effect.succeed(null),
      write: (p, t) => Effect.sync(() => void written.set(p, t)),
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const ss = yield* StateStore;
        yield* ss.commit({ updates: new Map(), write: [["a.txt", "ok"]], remove: ["missing.txt"], unwritten: [] });
      }).pipe(Effect.provide(StateStore.none), Effect.provideService(FileStore, minimalFs))
    );
    check(written.get("a.txt") === "ok", "StateStore.none must skip remove when FileStore has no remove");
  }

  // 3. RefIndex.drop exact boolean return, TimeIndex.written early-time (now < TIME_STEP) & non-numeric storage values.
  {
    const st = new MemoryStorage();
    await st.put(KEYS.ref + "r.bin", { hash: "h", size: 1, at: 1 });
    const refs = new RefIndex(st);
    check((await refs.drop("r.bin")) === true && (await refs.drop("r.bin")) === false, "RefIndex.drop must return exact boolean");

    const tst = new MemoryStorage();
    await tst.put(KEYS.at + "nan.txt", "not-a-number");
    const ti = new TimeIndex(tst);
    check((await ti.load()).get("nan.txt") === 0, "TimeIndex.load must coerce non-numeric values to 0");
    // Exact boundary: now < TIME_STEP on unseen path must return false (kills `times.get(path) ?? 0` -> `times.get(path)`).
    check((await ti.written("early.txt", TIME_STEP - 1)) === false, "TimeIndex.written must return false when now < TIME_STEP");
    check((await ti.written("exact.txt", TIME_STEP)) === true, "TimeIndex.written must return true at exact TIME_STEP");
    check((await ti.written("exact.txt", TIME_STEP * 2 - 1)) === false, "TimeIndex.written must throttle at TIME_STEP - 1");
    check((await ti.written("exact.txt", TIME_STEP * 2)) === true, "TimeIndex.written must allow at exact +TIME_STEP");
  }

  // 4. fileStoreOf without blobs: writeBytes inline + awaits touch (deferred kills `Promise.all([])`), ref/putBlob absent, orphan ref returns null.
  {
    const st = new SpyStorage();
    let releaseTouch!: () => void;
    let touches = 0;
    const fs = fileStoreOf(st, {
      touch: () =>
        new Promise<void>((resolve) => {
          releaseTouch = () => {
            touches++;
            resolve();
          };
        }),
    });
    check(fs.ref === undefined && fs.putBlob === undefined, "fileStoreOf without blobs must omit ref and putBlob");
    let settled = false;
    const wb = Effect.runPromise(fs.writeBytes!("raw.bin", enc.encode("raw-bytes"))).then(() => {
      settled = true;
    });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    check(!settled, "writeBytes without blobs must wait for hooks.touch() to settle");
    releaseTouch();
    await wb;
    check(touches === 1 && settled, "writeBytes without blobs must await touch");
    const rawRead = await Effect.runPromise(fs.read("raw.bin"));
    check(rawRead !== null && dec.decode(rawRead) === "raw-bytes", "writeBytes without blobs must store bytes in KEYS.file");

    // Pre-existing valid BlobRef on a no-blobs FileStore must read as null (never leaking stale KEYS.file).
    const validRef = await Effect.runPromise(refOf(enc.encode("orphan"), 100));
    const st2 = new MemoryStorage();
    await st2.put(KEYS.ref + "orphan.bin", validRef);
    await st2.put(KEYS.file + "orphan.bin", enc.encode("stale-file"));
    const fs2 = fileStoreOf(st2, { touch: async () => {} });
    check((await Effect.runPromise(fs2.read("orphan.bin"))) === null, "read of BlobRef without blobs must return null");
  }

  // 5. fileStoreOf with shared RefIndex & TimeIndex: opts reuse, refs.has fast-path, corrupt ref -> null,
  //    exact delete key sets for remove & rmdir, prefix isolation on times, and exact BATCH=128 rmdir loop bound.
  {
    const st = new SpyStorage();
    const blobs = new MemoryBlobs();
    const refs = new RefIndex(st);
    const times = new TimeIndex(st);
    await st.inner.put(KEYS.ref + "corrupt.bin", { bad: true });
    await st.inner.put(KEYS.at + "timed.txt", 10_000);
    await st.inner.put(KEYS.file + "timed.txt", enc.encode("hi"));
    await st.inner.put(KEYS.file + "plain.txt", enc.encode("plain"));
    // Pre-load shared indices BEFORE calling fileStoreOf so mutating opts.refs/opts.times to new instances diverges.
    await refs.load();
    await times.load();
    let refDrops = 0;
    let timeDrops = 0;
    const origRefDrop = refs.drop.bind(refs);
    const origTimeDrop = times.drop.bind(times);
    refs.drop = async (p: string) => {
      refDrops++;
      return origRefDrop(p);
    };
    times.drop = async (p: string) => {
      timeDrops++;
      return origTimeDrop(p);
    };

    const fs = fileStoreOf(st, { touch: async () => {} }, { blobs, refs, times });

    // Corrupt BlobRef: ref() must return null (not raw invalid object).
    check((await Effect.runPromise(fs.ref!("corrupt.bin"))) === null, "ref() must return null for invalid BlobRef");

    // refs.has(path) === false fast-path: even if storage gets a ref behind RefIndex's back, ref() returns null without reading it.
    const sneakyRef = await Effect.runPromise(refOf(enc.encode("sneaky"), 100));
    await st.inner.put(KEYS.ref + "sneaky.bin", sneakyRef);
    st.resetLog();
    check((await Effect.runPromise(fs.ref!("sneaky.bin"))) === null, "ref() must return null when refs.has(path) is false");
    check(!st.gets.includes(KEYS.ref + "sneaky.bin"), "ref() must not call storage.get when refs.has(path) is false");

    // writeBytes updates the shared RefIndex instance.
    await Effect.runPromise(fs.writeBytes!("shared.bin", enc.encode("blob-data")));
    check(await refs.has("shared.bin"), "fileStoreOf must reuse opts.refs on writeBytes");

    // Writing plain text to a path without a ref must NOT call storage.delete(KEYS.ref + path) (kills dropRef `if (true)`).
    st.resetLog();
    await Effect.runPromise(fs.write("no-ref.txt", "hello"));
    check(!st.deletes.some((d) => d.includes(KEYS.ref + "no-ref.txt")), "dropRef must not delete REF when path has no ref");

    // Remove plain file (no ref, no time): deletes ONLY [KEYS.file + path], does NOT call refs.drop or times.drop.
    st.resetLog();
    refDrops = 0;
    timeDrops = 0;
    await Effect.runPromise(fs.remove!("plain.txt"));
    check(
      st.deletes.length === 1 &&
        st.deletes[0]!.length === 1 &&
        st.deletes[0]![0] === KEYS.file + "plain.txt" &&
        refDrops === 0 &&
        timeDrops === 0,
      "remove of plain file must delete only FILE key and skip ref/time drops"
    );

    // Remove blob file (has ref, no time): deletes FILE + REF, drops from shared refs, skips time drop.
    st.resetLog();
    refDrops = 0;
    timeDrops = 0;
    await Effect.runPromise(fs.remove!("shared.bin"));
    check(
      st.deletes.length === 1 &&
        st.deletes[0]!.includes(KEYS.ref + "shared.bin") &&
        !st.deletes[0]!.includes(KEYS.at + "shared.bin") &&
        refDrops === 1 &&
        timeDrops === 0 &&
        !(await refs.has("shared.bin")) &&
        (await st.inner.get(KEYS.ref + "shared.bin")) === undefined,
      "remove of blob file must delete REF key and drop from shared refs"
    );

    // Remove timed text file (has time, no ref): deletes FILE + AT, drops from shared times, skips ref drop.
    st.resetLog();
    refDrops = 0;
    timeDrops = 0;
    await Effect.runPromise(fs.remove!("timed.txt"));
    check(
      st.deletes.length === 1 &&
        st.deletes[0]!.includes(KEYS.at + "timed.txt") &&
        !st.deletes[0]!.includes(KEYS.ref + "timed.txt") &&
        refDrops === 0 &&
        timeDrops === 1 &&
        !(await times.load()).has("timed.txt") &&
        (await st.inner.get(KEYS.at + "timed.txt")) === undefined,
      "remove of timed file must delete AT key and drop from shared times"
    );

    // rmdir: deletes refs & times under `a/` without touching `ab/`, updates shared indices, and never calls delete([]) at exact BATCH=128.
    const rSt = new SpyStorage();
    const rTimes = new TimeIndex(rSt);
    const rRefs = new RefIndex(rSt);
    const insideRef = await Effect.runPromise(refOf(enc.encode("in"), 100));
    const sibRef = await Effect.runPromise(refOf(enc.encode("sib"), 100));
    await rSt.inner.put(KEYS.ref + "a/inside.bin", insideRef);
    await rSt.inner.put(KEYS.ref + "ab/sibling.bin", sibRef);
    await rSt.inner.put(KEYS.at + "a/inside.txt", 111);
    await rSt.inner.put(KEYS.at + "ab/sibling.txt", 222);
    // Add 125 file keys under `a/` + 1 ref (`a/inside.bin`) + 1 time (`a/inside.txt`) + 1 `folders/a` = 128 keys exact BATCH boundary!
    for (let i = 0; i < 125; i++) await rSt.inner.put(`${KEYS.file}a/f${i}.txt`, enc.encode("x"));
    await rTimes.load();
    await rRefs.load();
    const rFs = fileStoreOf(rSt, { touch: async () => {} }, { blobs, refs: rRefs, times: rTimes });
    rSt.resetLog();
    await Effect.runPromise(rFs.rmdir!("a"));
    check(
      (await rSt.inner.get(KEYS.ref + "a/inside.bin")) === undefined &&
        !(await rRefs.has("a/inside.bin")) &&
        (await rSt.inner.get(KEYS.ref + "ab/sibling.bin")) !== undefined &&
        (await rRefs.has("ab/sibling.bin")) &&
        (await rSt.inner.get(KEYS.at + "a/inside.txt")) === undefined &&
        !(await rTimes.load()).has("a/inside.txt") &&
        (await rSt.inner.get(KEYS.at + "ab/sibling.txt")) === 222 &&
        (await rTimes.load()).has("ab/sibling.txt") &&
        rSt.deletes.length === 1 &&
        rSt.deletes[0]!.length === 128,
      "rmdir must delete child refs & times, preserve sibling prefix refs & times, and respect exact BATCH loop bound"
    );
  }

  // 6. partsOf zero-copy vs subarray slicing vs multi-part (> PART), concat fast-path, writeAll non-empty batching,
  //    Journal.load corrupt-count part rejection, unsorted storage.list() ordering, unwritten unchanged skip, and compact GC.
  {
    const st = new SpyStorage();
    const j = new Journal(st);

    // Case A: full-buffer single-part update -> zero-copy fast path stores exact same Uint8Array reference.
    const exact = new Uint8Array([10, 20, 30]);
    st.resetLog();
    await j.commit({ update: exact, files: {}, remove: [], unwritten: ["a.html"] });
    const storedExact = await st.inner.get<Uint8Array>("room/u/000000000001/0000-0001");
    check(storedExact === exact, "partsOf must keep exact Uint8Array when count==1, byteOffset==0, full buffer");
    check(
      st.deletes.every((d) => d.length > 0) && st.puts.every((p) => Object.keys(p).length > 0),
      "writeAll must never issue empty put or delete batches"
    );

    // Unchanged unwritten list on next commit must NOT re-write KEYS.unwritten.
    st.resetLog();
    await j.commit({ update: null, files: { "files/noop.txt": enc.encode("x") }, remove: [], unwritten: ["a.html"] });
    check(!st.puts.some((p) => KEYS.unwritten in p), "Journal.commit must skip writing KEYS.unwritten when unchanged");

    // Case B: subarray with byteOffset === 0 on larger buffer MUST be sliced to its own buffer.
    const bigBuf = new Uint8Array(16);
    bigBuf.set([1, 2, 3, 4], 0);
    const headSub = bigBuf.subarray(0, 4);
    await j.commit({ update: headSub, files: {}, remove: [], unwritten: ["a.html"] });
    const storedHead = await st.inner.get<Uint8Array>("room/u/000000000002/0000-0001");
    check(
      storedHead !== undefined && storedHead.buffer.byteLength === 4 && storedHead.byteLength === 4,
      "partsOf must slice subarray whose buffer is larger than byteLength"
    );

    // Case C: multi-part (> PART = 1 MiB) update on a full buffer MUST split into 2 parts of PART and 10 bytes.
    const multi = new Uint8Array(PART + 10);
    multi[0] = 77;
    multi[PART] = 88;
    multi[PART + 9] = 99;
    await j.commit({ update: multi, files: {}, remove: [], unwritten: ["a.html"] });
    const p0 = await st.inner.get<Uint8Array>("room/u/000000000003/0000-0002");
    const p1 = await st.inner.get<Uint8Array>("room/u/000000000003/0001-0002");
    check(
      p0 !== undefined &&
        p1 !== undefined &&
        p0.byteLength === PART &&
        p1.byteLength === 10 &&
        p0[0] === 77 &&
        p1[0] === 88 &&
        p1[9] === 99,
      "partsOf must slice multi-part update (> PART) into exact PART-sized chunks"
    );

    // concat fast-path: loading single-part entry returns exact stored Uint8Array reference without copying.
    const reloaded = await new Journal(st).load();
    check(
      reloaded !== null &&
        reloaded.updates.length === 3 &&
        reloaded.updates[0] === storedExact &&
        reloaded.updates[2]!.byteLength === PART + 10 &&
        reloaded.updates[2]![PART + 9] === 99,
      "Journal.load concat fast-path must return single-part Uint8Array directly and concat multi-part accurately"
    );

    // compact() GC: must actually delete replaced log keys, previous snapshot keys, and stale keys from storage,
    // without issuing any empty put or delete batches.
    await st.inner.put("room/u/stale-garbage", enc.encode("junk"));
    const j2 = new Journal(st);
    await j2.load();
    st.resetLog();
    await j2.compact(enc.encode("gen1-snap"));
    check(
      (await st.inner.get("room/u/000000000001/0000-0001")) === undefined &&
        (await st.inner.get("room/u/000000000003/0000-0002")) === undefined &&
        (await st.inner.get("room/u/stale-garbage")) === undefined &&
        (await st.inner.get("room/s/000000000001/0000-0001")) !== undefined &&
        st.puts.every((p) => Object.keys(p).length > 0) &&
        st.deletes.every((d) => d.length > 0),
      "Journal.compact must delete replaced log/stale keys from storage without empty batches"
    );
    await j2.compact(enc.encode("gen2-snap"));
    check(
      (await st.inner.get("room/s/000000000001/0000-0001")) === undefined &&
        (await st.inner.get("room/s/000000000002/0000-0001")) !== undefined,
      "second Journal.compact must delete gen1 snapshot key"
    );

    // Journal.load: mismatched count on an otherwise-unused part index (`e.count != count` true, `e.parts[i]` falsy)
    // must be rejected as stale (kills `if (e.count != count || e.parts[i])` -> `if (false)` and `||` -> `&&`).
    const mismatchSt = new MemoryStorage();
    await mismatchSt.put("room/u/000000000005/0000-0002", enc.encode("A"));
    await mismatchSt.put("room/u/000000000005/0001-0002", enc.encode("B"));
    await mismatchSt.put("room/u/000000000005/0002-0003", enc.encode("BAD"));
    const mj = new Journal(mismatchSt);
    const mLoaded = await mj.load();
    check(
      mLoaded !== null && mLoaded.updates.length === 1 && dec.decode(mLoaded.updates[0]!) === "AB",
      "Journal.load must ignore log part whose count disagrees with entry count"
    );
    await mj.commit({ update: null, files: {}, remove: [], unwritten: [] });
    check(
      (await mismatchSt.get("room/u/000000000005/0002-0003")) === undefined,
      "mismatched-count log part must be recorded as stale and deleted on next commit"
    );

    // Journal.load entry ordering: sort(([a], [b]) => a - b) must sort descending and ascending storage lists identically.
    for (const order of [
      [
        ["room/u/000000000003/0000-0001", enc.encode("third")],
        ["room/u/000000000002/0000-0001", enc.encode("second")],
        ["room/u/000000000001/0000-0001", enc.encode("first")],
      ],
      [
        ["room/u/000000000001/0000-0001", enc.encode("first")],
        ["room/u/000000000002/0000-0001", enc.encode("second")],
        ["room/u/000000000003/0000-0001", enc.encode("third")],
      ],
    ] as const) {
      const unordered = new MemoryStorage();
      const origList = unordered.list.bind(unordered);
      unordered.list = (async <T>(opts?: { prefix?: string; startAfter?: string; limit?: number }) => {
        if (opts?.prefix === KEYS.room) return new Map(order as unknown as [string, T][]);
        return origList<T>(opts);
      }) as Storage["list"];
      const oLoaded = await new Journal(unordered).load();
      check(
        oLoaded !== null && oLoaded.updates.map((u) => dec.decode(u)).join(",") === "first,second,third",
        "Journal.load must sort log entries by ascending sequence number"
      );
    }
  }

  // 7. stateStoreOf: opts.journal/refs/times reuse, exact TIME_STEP throttle boundaries, clean delete lists (no stray ref/at),
  //    and `edited` callback called ONLY when write or remove is non-empty.
  {
    const origNow = Date.now;
    let fakeNow = TIME_STEP - 1;
    Date.now = () => fakeNow;
    try {
      const st = new SpyStorage();
      const blobs = new MemoryBlobs();
      const customJournal = new Journal(st, { logEntries: 50, logBytes: 1_000_000, cutEntries: 1, cutBytes: 1_000_000 });
      const sharedRefs = new RefIndex(st);
      const sharedTimes = new TimeIndex(st);
      await sharedRefs.load();
      await sharedTimes.load();
      let editedCount = 0;
      const ss = stateStoreOf(st, {
        journal: customJournal,
        blobs,
        refs: sharedRefs,
        times: sharedTimes,
        edited: async () => void editedCount++,
      });

      // Empty stateStoreOf.load returns null.
      check((await Effect.runPromise(ss.load)) === null, "stateStoreOf.load must return null when journal is empty");

      // Commit with update + unwritten only (write=[], remove=[]): MUST NOT call edited!
      await Effect.runPromise(ss.commit({ updates: new Map([["", enc.encode("u1")]]), write: [], remove: [], unwritten: ["u.txt"] }));
      check(editedCount === 0, "stateStoreOf must not call edited when write and remove are both empty");

      // Custom journal has cutEntries=1 (default is 100): compact("cut") MUST return true (kills opts.journal ?? new Journal).
      check((await Effect.runPromise(ss.compact(() => enc.encode("s1"), "cut", [""]))) === true, "stateStoreOf must reuse opts.journal");

      // Write at fakeNow = TIME_STEP - 1 (59_999): 59_999 - 0 < TIME_STEP -> must NOT write KEYS.at!
      // Also has no prior ref -> must NOT delete KEYS.ref!
      st.resetLog();
      await Effect.runPromise(ss.commit({ updates: new Map(), write: [["t.txt", "v0"]], remove: [], unwritten: [] }));
      check(
        editedCount === 1 &&
          (await st.inner.get(KEYS.at + "t.txt")) === undefined &&
          !st.deletes.some((d) => d.includes(KEYS.ref + "t.txt")),
        "stateStoreOf must not write KEYS.at before TIME_STEP and must not drop absent REF"
      );

      // Write at fakeNow = TIME_STEP (60_000): exact boundary >= TIME_STEP -> MUST write KEYS.at and update sharedTimes!
      fakeNow = TIME_STEP;
      await Effect.runPromise(ss.commit({ updates: new Map(), write: [["t.txt", "v1"]], remove: [], unwritten: [] }));
      check(
        (await st.inner.get(KEYS.at + "t.txt")) === TIME_STEP && (await sharedTimes.load()).get("t.txt") === TIME_STEP,
        "stateStoreOf must write KEYS.at at exact TIME_STEP and reuse opts.times"
      );

      // Write at fakeNow = TIME_STEP * 2 - 1 (119_999): delta = TIME_STEP - 1 < TIME_STEP -> must NOT update KEYS.at!
      fakeNow = TIME_STEP * 2 - 1;
      await Effect.runPromise(ss.commit({ updates: new Map(), write: [["t.txt", "v2"]], remove: [], unwritten: [] }));
      check(
        (await st.inner.get(KEYS.at + "t.txt")) === TIME_STEP && (await sharedTimes.load()).get("t.txt") === TIME_STEP,
        "stateStoreOf must throttle KEYS.at when now - last < TIME_STEP"
      );

      // Write at fakeNow = TIME_STEP * 2 (120_000): exact +TIME_STEP -> MUST update KEYS.at!
      fakeNow = TIME_STEP * 2;
      await Effect.runPromise(ss.commit({ updates: new Map(), write: [["t.txt", "v3"]], remove: [], unwritten: [] }));
      check(
        (await st.inner.get(KEYS.at + "t.txt")) === TIME_STEP * 2 && (await sharedTimes.load()).get("t.txt") === TIME_STEP * 2,
        "stateStoreOf must update KEYS.at at exact +TIME_STEP boundary"
      );

      // Spill > OBJECT_MAX text updates sharedRefs instance!
      await Effect.runPromise(
        ss.commit({ updates: new Map(), write: [["big.txt", "x".repeat(OBJECT_MAX + 1)]], remove: [], unwritten: [] })
      );
      check(await sharedRefs.has("big.txt"), "stateStoreOf must reuse opts.refs on blob spill");

      // Remove a plain file with NO ref and NO time: deletes ONLY [KEYS.file + "plain.txt"] (no stray REF or AT delete) and calls edited!
      await st.inner.put(KEYS.file + "plain.txt", enc.encode("p"));
      st.resetLog();
      const beforeEdits = editedCount;
      await Effect.runPromise(ss.commit({ updates: new Map(), write: [], remove: ["plain.txt"], unwritten: [] }));
      check(
        editedCount === beforeEdits + 1 &&
          st.deletes.length === 1 &&
          st.deletes[0]!.length === 1 &&
          st.deletes[0]![0] === KEYS.file + "plain.txt",
        "stateStoreOf remove of plain file must call edited and delete only FILE key (no stray REF or AT)"
      );
    } finally {
      Date.now = origNow;
    }
  }
}
