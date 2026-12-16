// Dual-target Erga Oracles for System 7 (Storage): FileStore, Journal, RefIndex, TimeIndex & StateStore.
import { Arbitrary, Effect, Schema } from "effect";
import { isBlobRef, refOf, storeBlob } from "../../../document/store/blobs.ts";
import {
  fileStoreOf,
  FileStore,
  Journal,
  KEYS,
  kvOf,
  RefIndex,
  stateStoreOf,
  StateStore,
  TIME_STEP,
  TimeIndex,
} from "../../../document/store/storage.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { FaultyStorage } from "./faulty-storage.ts";
import { checkStorageBoundaries } from "./storage-checks.ts";
import { makeToyStore, toyFileStep, toyJournalLoad, toyJournalStep, toyJournalWants } from "./toy.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

// ============================================================================
// Oracle 1: FileStore Text/Blob Transitions, Prefix Isolation & Reload
// ============================================================================

const PATHS = ["index.html", "a/x.txt", "a/b/y.png", "ab/z.txt", "notes.md"] as const;
const DIRS = ["a", "a/b", "ab"] as const;
const PAYLOADS = ["hello", "world-data", "0123456789abcdef", "img-bytes-1234", "x"] as const;

const FileOpSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("writeText"), path: Schema.Literals(PATHS), data: Schema.Literals(PAYLOADS) }),
  Schema.Struct({ t: Schema.Literal("writeBytes"), path: Schema.Literals(PATHS), data: Schema.Literals(PAYLOADS) }),
  Schema.Struct({ t: Schema.Literal("copy"), from: Schema.Literals(PATHS), to: Schema.Literals(PATHS) }),
  Schema.Struct({ t: Schema.Literal("remove"), path: Schema.Literals(PATHS) }),
  Schema.Struct({ t: Schema.Literal("mkdir"), dir: Schema.Literals(DIRS) }),
  Schema.Struct({ t: Schema.Literal("rmdir"), dir: Schema.Literals(DIRS) }),
  Schema.Struct({ t: Schema.Literal("reload") }),
]);

const FileStoreHistorySchema = Schema.Struct({
  useBlobs: Schema.Boolean,
  ops: Schema.Array(FileOpSchema).check(Schema.isMaxLength(12)),
});
type FileStoreHistory = typeof FileStoreHistorySchema.Type;

interface FileStoreExpected {
  opSnapshots: {
    list: string[];
    folders: string[];
    files: Record<string, string | null>;
    copyOk?: boolean;
    touches: number;
    blobCount: number;
  }[];
}

function modelFileStore(plan: FileStoreHistory): FileStoreExpected {
  const s = makeToyStore();
  const opSnapshots: FileStoreExpected["opSnapshots"] = [];
  for (const op of plan.ops) {
    let copyOk: boolean | undefined;
    if (op.t === "writeText") toyFileStep(s, { t: "write", path: op.path, data: op.data, asBlob: false });
    else if (op.t === "writeBytes") toyFileStep(s, { t: "write", path: op.path, data: op.data, asBlob: plan.useBlobs });
    else if (op.t === "copy") copyOk = toyFileStep(s, { t: "copy", from: op.from, to: op.to });
    else if (op.t === "remove") toyFileStep(s, { t: "remove", path: op.path });
    else if (op.t === "mkdir") toyFileStep(s, { t: "mkdir", path: op.dir });
    else if (op.t === "rmdir") toyFileStep(s, { t: "rmdir", path: op.dir });
    const files: Record<string, string | null> = {};
    for (const p of PATHS) files[p] = s.files.get(p)?.data ?? null;
    opSnapshots.push({
      list: [...s.files.keys()].sort(),
      folders: [...s.folders].sort(),
      files,
      ...(copyOk !== undefined ? { copyOk } : {}),
      touches: s.touches,
      blobCount: s.blobs.size,
    });
  }
  return { opSnapshots };
}

function fileStoreReaches(plan: FileStoreHistory): Set<string> {
  const r = new Set<string>();
  const s = makeToyStore();
  for (const op of plan.ops) {
    if (op.t === "writeText") {
      if (s.files.get(op.path)?.blob) r.add("text-over-blob");
      toyFileStep(s, { t: "write", path: op.path, data: op.data, asBlob: false });
    } else if (op.t === "writeBytes") {
      if (plan.useBlobs && s.files.has(op.path) && !s.files.get(op.path)!.blob) r.add("blob-over-text");
      toyFileStep(s, { t: "write", path: op.path, data: op.data, asBlob: plan.useBlobs });
    } else if (op.t === "copy") {
      if (!s.files.has(op.from)) r.add("copy-missing");
      toyFileStep(s, { t: "copy", from: op.from, to: op.to });
    } else if (op.t === "remove") {
      toyFileStep(s, { t: "remove", path: op.path });
    } else if (op.t === "mkdir") {
      toyFileStep(s, { t: "mkdir", path: op.dir });
    } else if (op.t === "rmdir") {
      const hadChild = [...s.files.keys()].some((p) => p.startsWith(`${op.dir}/`));
      const hadSibling = [...s.files.keys()].some((p) => p.startsWith(op.dir) && !p.startsWith(`${op.dir}/`));
      if (hadChild && hadSibling) r.add("folder-prefix-isolation");
      toyFileStep(s, { t: "rmdir", path: op.dir });
    } else if (op.t === "reload") {
      if (s.files.size > 0) r.add("reload-durable");
    }
  }
  return r;
}

defineOracle<FileStoreHistory, FileStoreHistory, FileStoreExpected>({
  id: "data.file-store",
  owns: ["document/store/storage.ts"],
  law: {
    id: "DATA.FILE_STORE_CONSISTENCY",
    statement:
      "FileStore text/blob read-write-copy-remove-folder operations, RefIndex reloads, stats, and prefix isolation preserve exact byte consistency.",
    authority: "document/store/storage.ts",
  },
  arbitrary: Arbitrary.schema(FileStoreHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "text-blob-transitions-and-reload",
        enters: ["blob-over-text", "text-over-blob", "copy-missing", "reload-durable"],
        build: () => ({
          useBlobs: true,
          ops: [
            { t: "copy", from: "notes.md", to: "index.html" },
            { t: "writeText", path: "index.html", data: "hello" },
            { t: "writeBytes", path: "index.html", data: "img-bytes-1234" },
            { t: "copy", from: "index.html", to: "a/b/y.png" },
            { t: "writeText", path: "index.html", data: "world-data" },
            { t: "reload" },
            { t: "remove", path: "a/b/y.png" },
            { t: "remove", path: "a/b/y.png" },
          ],
        }),
      },
      {
        name: "folder-prefix-isolation",
        enters: ["folder-prefix-isolation"],
        build: () => ({
          useBlobs: true,
          ops: [
            { t: "mkdir", dir: "a/b" },
            { t: "mkdir", dir: "ab" },
            { t: "writeText", path: "a/x.txt", data: "hello" },
            { t: "writeBytes", path: "a/b/y.png", data: "img-bytes-1234" },
            { t: "writeText", path: "ab/z.txt", data: "world-data" },
            { t: "rmdir", dir: "a" },
            { t: "reload" },
          ],
        }),
      },
    ],
  },
  states: ["text-over-blob", "blob-over-text", "folder-prefix-isolation", "copy-missing", "reload-durable"],
  reached: (plan) => fileStoreReaches(plan),
  model: (plan) => modelFileStore(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const storage = new MemoryStorage();
        const blobs = plan.useBlobs ? new MemoryBlobs() : undefined;
        let touches = 0;
        const makeFs = () => fileStoreOf(storage, { touch: async () => void touches++ }, blobs ? { blobs } : {});
        let fs = makeFs();

        for (let i = 0; i < plan.ops.length; i++) {
          const op = plan.ops[i]!;
          let copyOk: boolean | undefined;
          if (op.t === "writeText") {
            await Effect.runPromise(fs.write(op.path, op.data));
          } else if (op.t === "writeBytes") {
            await Effect.runPromise(fs.writeBytes!(op.path, enc.encode(op.data)));
            if (blobs) {
              const ref = await Effect.runPromise(fs.ref!(op.path));
              if (!ref || !isBlobRef(ref) || ref.size !== enc.encode(op.data).length) {
                throw new Error(`expected valid BlobRef after writeBytes on ${op.path}`);
              }
            }
          } else if (op.t === "copy") {
            copyOk = await Effect.runPromise(fs.copy!(op.from, op.to));
          } else if (op.t === "remove") {
            await Effect.runPromise(fs.remove!(op.path));
          } else if (op.t === "mkdir") {
            await Effect.runPromise(fs.mkdir!(op.dir));
          } else if (op.t === "rmdir") {
            await Effect.runPromise(fs.rmdir!(op.dir));
          } else if (op.t === "reload") {
            fs = makeFs();
          }

          const list = (await Effect.runPromise(fs.list)).sort();
          const folders = (await Effect.runPromise(fs.folders!)).sort();
          const stats = await Effect.runPromise(fs.stats!);
          const files: Record<string, string | null> = {};
          for (const p of PATHS) {
            const bytes = await Effect.runPromise(fs.read(p));
            files[p] = bytes ? dec.decode(bytes) : null;
            if (blobs) {
              const ref = await Effect.runPromise(fs.ref!(p));
              if (ref && stats.get(p)?.hash !== ref.hash) {
                throw new Error(`stats hash mismatch for blob ${p}`);
              }
            }
          }
          observe(`op:${i}`, {
            list,
            folders,
            files,
            ...(copyOk !== undefined ? { copyOk } : {}),
            touches,
            blobCount: blobs ? blobs.data.size : 0,
          });
        }

        // Verify mkdir markers, TimeIndex stats, corrupt BlobRef ignored, putBlob, and remove KEYS.at cleanup
        if (plan.ops.length >= 7) {
          const edgeStorage = new MemoryStorage();
          const edgeBlobs = new MemoryBlobs();
          const edgeTimes = new TimeIndex(edgeStorage);
          const edgeFs = fileStoreOf(edgeStorage, { touch: async () => {} }, { blobs: edgeBlobs, times: edgeTimes });
          await Effect.runPromise(edgeFs.mkdir!("dir/sub"));
          if ((await edgeStorage.get(KEYS.dir + "dir/sub")) !== true) throw new Error("mkdir must store true marker");
          await edgeStorage.put(KEYS.at + "t.txt", 123_456);
          await edgeStorage.put(KEYS.file + "t.txt", enc.encode("hi"));
          await edgeStorage.put(KEYS.ref + "corrupt.bin", { bad: true });
          const refDirect = await Effect.runPromise(storeBlob(edgeBlobs, enc.encode("raw-bin"), 2_000));
          await Effect.runPromise(edgeFs.putBlob!("direct.bin", refDirect));
          if (dec.decode((await Effect.runPromise(edgeFs.read("direct.bin")))!) !== "raw-bin") {
            throw new Error("putBlob failed to store readable blob");
          }
          const edgeStats = await Effect.runPromise(edgeFs.stats!);
          if (edgeStats.has("corrupt.bin")) throw new Error("stats must ignore invalid BlobRef");
          if (edgeStats.get("t.txt")?.at !== 123_456) throw new Error("stats must preserve TimeIndex timestamp");
          await Effect.runPromise(edgeFs.remove!("t.txt"));
          if ((await edgeStorage.get(KEYS.at + "t.txt")) !== undefined) throw new Error("remove must delete KEYS.at entry");
          if (plan.useBlobs && plan.ops.length === 8 && plan.ops[0]?.t === "copy") {
            await checkStorageBoundaries();
          }
        }
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const exp = modelFileStore(plan);
        for (let i = 0; i < exp.opSnapshots.length; i++) observe(`op:${i}`, exp.opSnapshots[i]);
      },
    },
  ],
  check(_plan, trace, expected) {
    const byKey = new Map(trace.map((o) => [o.checkpoint, o.value]));
    for (let i = 0; i < expected.opSnapshots.length; i++) {
      const v = differs("DATA.FILE_STORE_CONSISTENCY", `op:${i}`, byKey.get(`op:${i}`), expected.opSnapshots[i]);
      if (v) return v;
    }
    return pass;
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "rejects-corrupted-read-bytes",
      law: "DATA.FILE_STORE_CONSISTENCY",
      history: "text-blob-transitions-and-reload",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "op:4" && typeof o.value === "object" && o.value !== null
            ? {
                ...o,
                value: {
                  ...(o.value as { files: Record<string, string | null> }),
                  files: { ...(o.value as { files: Record<string, string | null> }).files, "index.html": "CORRUPTED" },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Journal Durability, Crash-Safe Compaction & StateStore Rollback
// ============================================================================

const UPDATES = ["u1", "u2-data", "u3-longer-payload", "u4"] as const;
const UNWRITTEN_SETS = [[], ["a.html"], ["b.css", "a.html"], ["c.js"]] as const;

const JournalOpSchema = Schema.Union([
  Schema.Struct({
    t: Schema.Literal("commit"),
    update: Schema.NullOr(Schema.Literals(UPDATES)),
    unwritten: Schema.Literals([0, 1, 2, 3]),
  }),
  Schema.Struct({ t: Schema.Literal("wants"), when: Schema.Literals(["log", "cut", "always"]) }),
  Schema.Struct({ t: Schema.Literal("compact"), state: Schema.Literals(["snap-a", "snap-bbbbbbbb", "snap-c"]) }),
  Schema.Struct({ t: Schema.Literal("crashCompact") }),
  Schema.Struct({ t: Schema.Literal("reload") }),
  Schema.Struct({ t: Schema.Literal("injectStale") }),
]);

const JournalHistorySchema = Schema.Struct({
  logEntries: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 4 })),
  logBytes: Schema.Int.check(Schema.isBetween({ minimum: 6, maximum: 20 })),
  cutEntries: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
  cutBytes: Schema.Int.check(Schema.isBetween({ minimum: 3, maximum: 12 })),
  reconcile: Schema.Boolean,
  ops: Schema.Array(JournalOpSchema).check(Schema.isMaxLength(10)),
});
type JournalHistory = typeof JournalHistorySchema.Type;

interface JournalExpected {
  results: unknown[];
  stateStoreCheck: {
    lazyFiles: boolean;
    loaded: boolean;
    noneCompact: boolean;
    kvMatch: boolean;
    timeThrottle: [boolean, boolean, boolean];
    rollbackReadBack: string;
  };
}

function modelJournal(plan: JournalHistory): JournalExpected {
  const s = makeToyStore();
  const lim = { logEntries: plan.logEntries, logBytes: plan.logBytes, cutEntries: plan.cutEntries, cutBytes: plan.cutBytes };
  const results: unknown[] = [];
  for (const op of plan.ops) {
    if (op.t === "commit") {
      toyJournalStep(s, "commit", op.update, UNWRITTEN_SETS[op.unwritten]!);
      results.push({ entries: s.log.length, logBytes: s.log.reduce((n, u) => n + u.length, 0), snapshotBytes: s.snap?.length ?? 0 });
    } else if (op.t === "wants") {
      results.push({ wants: toyJournalWants(s, op.when, lim) });
    } else if (op.t === "compact") {
      toyJournalStep(s, "compact", op.state);
      results.push({ entries: 0, logBytes: 0, snapshotBytes: op.state.length });
    } else if (op.t === "crashCompact") {
      // Pre-head compaction crash writes room/s/<gen+1>/0000-0001 without updating room/head; reload marks it stale.
      toyJournalStep(s, "crash", null);
      results.push({ loaded: toyJournalLoad(s) });
    } else if (op.t === "reload") {
      results.push({ loaded: toyJournalLoad(s) });
    } else if (op.t === "injectStale") {
      results.push({ loaded: toyJournalLoad(s) });
    }
  }
  return {
    results,
    stateStoreCheck: {
      lazyFiles: !plan.reconcile,
      loaded: true,
      noneCompact: false,
      kvMatch: true,
      timeThrottle: [true, false, true],
      rollbackReadBack: "NEW TEXT",
    },
  };
}

function journalReaches(plan: JournalHistory): Set<string> {
  const r = new Set<string>();
  const s = makeToyStore();
  const lim = { logEntries: plan.logEntries, logBytes: plan.logBytes, cutEntries: plan.cutEntries, cutBytes: plan.cutBytes };
  let committed = false;
  let compacted = false;
  let hadCrash = false;
  if (!plan.reconcile) r.add("state-store-lazy");
  r.add("state-store-none");
  for (const op of plan.ops) {
    if (op.t === "commit") {
      if (op.update !== null) committed = true;
      toyJournalStep(s, "commit", op.update, UNWRITTEN_SETS[op.unwritten]!);
    } else if (op.t === "wants") {
      const w = toyJournalWants(s, op.when, lim);
      if (op.when === "log" && w) r.add("wants-log");
      if (op.when === "cut" && w) r.add("wants-cut");
    } else if (op.t === "compact") {
      if (hadCrash) r.add("crash-then-compact");
      toyJournalStep(s, "compact", op.state);
      compacted = true;
    } else if (op.t === "crashCompact") {
      toyJournalStep(s, "crash", null);
      hadCrash = true;
    } else if (op.t === "reload") {
      const loaded = toyJournalLoad(s);
      if (loaded === null) r.add("empty-load");
      if (loaded !== null && committed) r.add("commit-and-reload");
      if (loaded !== null && compacted) r.add("compact-and-reload");
    } else if (op.t === "injectStale") {
      r.add("stale-cleanup");
    }
  }
  return r;
}

defineOracle<JournalHistory, JournalHistory, JournalExpected>({
  id: "data.journal-state-store",
  owns: ["document/store/storage.ts"],
  law: {
    id: "DATA.JOURNAL_DURABILITY",
    statement:
      "Journal commit/reload/compaction preserves ordered history across pre-head crash recovery, ignores out-of-range/stale keys, respects log/cut thresholds, and keeps StateStore RefIndex/TimeIndex atomic across commit failures.",
    authority: "document/store/storage.ts",
  },
  arbitrary: Arbitrary.schema(JournalHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "empty-commit-wants-compact-reload",
        enters: ["empty-load", "commit-and-reload", "wants-log", "wants-cut", "compact-and-reload", "state-store-lazy", "state-store-none"],
        build: () => ({
          logEntries: 2,
          logBytes: 10,
          cutEntries: 1,
          cutBytes: 4,
          reconcile: false,
          ops: [
            { t: "reload" },
            { t: "wants", when: "log" },
            { t: "wants", when: "cut" },
            { t: "wants", when: "always" },
            { t: "commit", update: "u1", unwritten: 2 },
            { t: "wants", when: "cut" },
            { t: "reload" },
            { t: "commit", update: "u3-longer-payload", unwritten: 0 },
            { t: "wants", when: "log" },
            { t: "compact", state: "snap-bbbbbbbb" },
            { t: "reload" },
          ],
        }),
      },
      {
        name: "crash-recovery-compact-preserves-snapshot",
        enters: ["crash-then-compact", "stale-cleanup"],
        build: () => ({
          logEntries: 3,
          logBytes: 15,
          cutEntries: 2,
          cutBytes: 8,
          reconcile: true,
          ops: [
            { t: "commit", update: "u1", unwritten: 1 },
            { t: "crashCompact" },
            { t: "compact", state: "snap-a" },
            { t: "reload" },
            { t: "injectStale" },
            { t: "commit", update: "u2-data", unwritten: 0 },
            { t: "reload" },
          ],
        }),
      },
    ],
  },
  states: [
    "empty-load",
    "commit-and-reload",
    "wants-log",
    "wants-cut",
    "compact-and-reload",
    "crash-then-compact",
    "stale-cleanup",
    "state-store-lazy",
    "state-store-none",
  ],
  reached: (plan) => journalReaches(plan),
  model: (plan) => modelJournal(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const storage = new MemoryStorage();
        const lim = { logEntries: plan.logEntries, logBytes: plan.logBytes, cutEntries: plan.cutEntries, cutBytes: plan.cutBytes };
        let j = new Journal(storage, lim);

        for (let i = 0; i < plan.ops.length; i++) {
          const op = plan.ops[i]!;
          if (op.t === "commit") {
            await j.commit({
              update: op.update !== null ? enc.encode(op.update) : null,
              files: {},
              remove: [],
              unwritten: [...UNWRITTEN_SETS[op.unwritten]!],
            });
            observe(`step:${i}`, j.size);
          } else if (op.t === "wants") {
            observe(`step:${i}`, { wants: j.wants(op.when) });
          } else if (op.t === "compact") {
            await j.compact(enc.encode(op.state));
            observe(`step:${i}`, j.size);
          } else if (op.t === "crashCompact") {
            // Simulate a compaction that wrote room/s/<gen+1>/0000-0001 and crashed before writing room/head.
            const head = (await storage.get<{ gen: number }>("room/head")) ?? { gen: 0 };
            const orphanGen = String(head.gen + 1).padStart(12, "0");
            await storage.put(`room/s/${orphanGen}/0000-0001`, enc.encode("orphan-snap"));
            j = new Journal(storage, lim);
            const loaded = await j.load();
            observe(`step:${i}`, {
              loaded: loaded ? { updates: loaded.updates.map((u) => dec.decode(u)), unwritten: [...loaded.unwritten].sort() } : null,
            });
          } else if (op.t === "reload") {
            j = new Journal(storage, lim);
            const loaded = await j.load();
            observe(`step:${i}`, {
              loaded: loaded ? { updates: loaded.updates.map((u) => dec.decode(u)), unwritten: [...loaded.unwritten].sort() } : null,
            });
          } else if (op.t === "injectStale") {
            const hasRoom = (await storage.list({ prefix: KEYS.room })).size > 0;
            if (hasRoom) {
              const head = (await storage.get<{ gen: number; parts: number; through: number }>("room/head")) ?? {
                gen: 0,
                parts: 0,
                through: 0,
              };
              await storage.put("room/u/bad-key", enc.encode("junk"));
              await storage.put("room/u/000000000099/0000-0002", enc.encode("partial"));
              // Out-of-range part indices on both snapshot and log (including exact i === count boundary) must be treated as stale.
              await storage.put("room/u/000000000098/0001-0001", enc.encode("oob-log-part"));
              await storage.put("room/u/000000000097/0000-0000", enc.encode("zero-count"));
              if (head.gen > 0) {
                const g = String(head.gen).padStart(12, "0");
                await storage.put(`room/s/${g}/0000-0002`, enc.encode("wrong-count"));
                await storage.put(`room/s/${g}/0001-0001`, enc.encode("oob-snap-part"));
                await storage.put(`room/s/${String(head.gen - 1).padStart(12, "0")}/0000-0001`, enc.encode("old-gen"));
              }
              if (head.through > 0) {
                await storage.put(`room/u/${String(head.through).padStart(12, "0")}/0000-0001`, enc.encode("already-in-snap"));
              }
            }
            j = new Journal(storage, lim);
            const loaded = await j.load();
            observe(`step:${i}`, {
              loaded: loaded ? { updates: loaded.updates.map((u) => dec.decode(u)), unwritten: [...loaded.unwritten].sort() } : null,
            });
          }
        }

        // Exercise stateStoreOf, RefIndex rollback safety, StateStore.none, kvOf, TimeIndex, multi-part concat & boundaries.
        const stStorage = new MemoryStorage();
        const stBlobs = new MemoryBlobs();
        const refs = new RefIndex(stStorage);
        const times = new TimeIndex(stStorage);
        let editedCalls = 0;
        const st = stateStoreOf(stStorage, {
          reconcile: plan.reconcile,
          edited: async () => void editedCalls++,
          blobs: stBlobs,
          refs,
          times,
        });
        const seedRef = await Effect.runPromise(storeBlob(stBlobs, enc.encode("old-blob"), 1_000));
        await stStorage.put(KEYS.ref + "index.html", seedRef);
        await stStorage.put(KEYS.ref + "dead.bin", seedRef);
        await stStorage.put(KEYS.at + "dead.bin", 500_000);
        await Effect.runPromise(
          st.commit({
            updates: new Map([["", enc.encode("s1")]]),
            write: [["index.html", "<h1>hi</h1>"]],
            remove: ["dead.bin"],
            unwritten: ["index.html"],
          })
        );
        if ((await stStorage.get(KEYS.ref + "index.html")) !== undefined) throw new Error("stateStoreOf must drop overwritten blob ref");
        if ((await stStorage.get(KEYS.ref + "dead.bin")) !== undefined) throw new Error("stateStoreOf must drop removed blob ref");
        if ((await stStorage.get(KEYS.at + "dead.bin")) !== undefined) throw new Error("stateStoreOf must drop removed KEYS.at");
        if ((await stStorage.get(KEYS.at + "index.html")) === undefined) throw new Error("stateStoreOf must write KEYS.at on first write");
        await Effect.runPromise(
          st.commit({ updates: new Map([["", enc.encode("s2")]]), write: [], remove: ["index.html"], unwritten: [] })
        );
        if ((await stStorage.get(KEYS.unwritten)) !== undefined) throw new Error("Journal must delete KEYS.unwritten when emptied");
        if ((await stStorage.get(KEYS.at + "index.html")) !== undefined) throw new Error("stateStoreOf must delete KEYS.at on remove");
        if ((await Effect.runPromise(st.compact(() => enc.encode("nope"), "log", [""]))) !== false) {
          throw new Error("stateStoreOf.compact must return false when wants=false");
        }
        const compacted = await Effect.runPromise(st.compact(() => enc.encode("snap"), "always", [""]));
        const stLoaded = await Effect.runPromise(st.load);
        if (!compacted || !stLoaded || stLoaded.reconcile !== plan.reconcile || editedCalls !== 2) {
          throw new Error("stateStoreOf invariant failed");
        }

        // Rollback safety: failed commit must NOT desync RefIndex so retry drops refs/notes.txt cleanly.
        const rbBase = new MemoryStorage();
        const rbBlobs = new MemoryBlobs();
        let failPutOnce = true;
        const rbStorage: typeof rbBase = Object.assign(Object.create(MemoryStorage.prototype), rbBase, {
          async put(k: string | Record<string, unknown>, v?: unknown) {
            if (failPutOnce) {
              failPutOnce = false;
              throw new Error("injected put failure");
            }
            return typeof k === "string" ? rbBase.put(k, v) : rbBase.put(k);
          },
        });
        const oldBlob = await Effect.runPromise(storeBlob(rbBlobs, enc.encode("OLD BLOB DATA"), 1));
        await rbBase.put(KEYS.ref + "notes.txt", oldBlob);
        const rbRefs = new RefIndex(rbStorage);
        const rbSt = stateStoreOf(rbStorage, { blobs: rbBlobs, refs: rbRefs });
        let rbFailed = false;
        try {
          await Effect.runPromise(
            rbSt.commit({ updates: new Map([["", enc.encode("u")]]), write: [["notes.txt", "NEW TEXT"]], remove: [], unwritten: [] })
          );
        } catch {
          rbFailed = true;
        }
        if (!rbFailed) throw new Error("expected injected put failure");
        await Effect.runPromise(
          rbSt.commit({ updates: new Map([["", enc.encode("u")]]), write: [["notes.txt", "NEW TEXT"]], remove: [], unwritten: [] })
        );
        const freshFs = fileStoreOf(rbBase, { touch: async () => {} }, { blobs: rbBlobs });
        const rollbackReadBack = dec.decode((await Effect.runPromise(freshFs.read("notes.txt")))!);

        // StateStore.none layer
        const noneStorage = new MemoryStorage();
        const fsService = fileStoreOf(noneStorage, { touch: async () => {} });
        await Effect.runPromise(fsService.write("b.txt", "gone"));
        const noneRes = await Effect.runPromise(
          Effect.gen(function* () {
            const ss = yield* StateStore;
            const l = yield* ss.load;
            yield* ss.commit({ updates: new Map(), write: [["a.txt", "ok"]], remove: ["b.txt"], unwritten: [] });
            const c = yield* ss.compact(() => enc.encode("x"), "always", [""]);
            return { l, c, lazy: ss.lazyFiles };
          }).pipe(Effect.provide(StateStore.none), Effect.provideService(FileStore, fsService))
        );
        if (noneRes.l !== null || noneRes.lazy !== false) throw new Error("StateStore.none load/lazyFiles invariant failed");
        if ((await Effect.runPromise(fsService.read("b.txt"))) !== null) throw new Error("StateStore.none failed to remove b.txt");

        // kvOf single & batch get
        const kv = kvOf(noneStorage);
        await kv.put({ "k/1": "v1", "k/2": "v2" });
        const kvOne = await kv.get<string>("k/1");
        const kvMany = await kv.get<string>(["k/1", "k/2"]);
        const kvMatch = kvOne === "v1" && kvMany.get("k/2") === "v2";

        // TimeIndex step throttling + drop return boolean
        const ti = new TimeIndex(new MemoryStorage());
        const t1 = await ti.written("p.html", TIME_STEP * 2);
        const t2 = await ti.written("p.html", TIME_STEP * 2 + 100);
        const t3 = await ti.written("p.html", TIME_STEP * 3);
        if (!(await ti.drop("p.html")) || (await ti.drop("p.html"))) throw new Error("TimeIndex.drop return value failed");

        // Multi-part snapshot concat, missing snapshot part error, ordered multi-entry reload, wants & OBJECT_MAX boundaries
        if (plan.ops.length >= 10) {
          const mp = new MemoryStorage();
          await mp.put("room/head", { gen: 1, parts: 2, through: 1, bytes: 6 });
          await mp.put("room/s/000000000001/0000-0002", enc.encode("abc"));
          await mp.put("room/s/000000000001/0001-0002", enc.encode("def"));
          await mp.put("room/u/000000000003/0000-0002", enc.encode("th"));
          await mp.put("room/u/000000000003/0001-0002", enc.encode("ird"));
          await mp.put("room/u/000000000002/0000-0001", enc.encode("second"));
          const mpLoaded = await new Journal(mp).load();
          if (!mpLoaded || mpLoaded.updates.map((u) => dec.decode(u)).join(",") !== "abcdef,second,third") {
            throw new Error("multi-part snapshot concat or log ordering failed");
          }
          await mp.delete("room/s/000000000001/0001-0002");
          let threwMissing = false;
          try {
            await new Journal(mp).load();
          } catch {
            threwMissing = true;
          }
          if (!threwMissing) throw new Error("expected missing snapshot part to throw");

          const bJ = new Journal(new MemoryStorage(), { logEntries: 2, logBytes: 5, cutEntries: 3, cutBytes: 4 });
          const zeroLimJ = new Journal(new MemoryStorage(), { logEntries: 1, logBytes: 0, cutEntries: 1, cutBytes: 0 });
          if (zeroLimJ.wants("log") || zeroLimJ.wants("cut")) throw new Error("empty journal must never want log/cut compaction");
          await bJ.commit({ update: enc.encode("1234"), files: {}, remove: [], unwritten: [] });
          if (bJ.wants("log") || !bJ.wants("cut")) throw new Error("exact cutBytes boundary failed");
          await bJ.commit({ update: enc.encode("5"), files: {}, remove: [], unwritten: [] });
          if (!bJ.wants("log")) throw new Error("exact logEntries/logBytes boundary failed");
          const bJ2 = new Journal(new MemoryStorage(), { logEntries: 2, logBytes: 100, cutEntries: 5, cutBytes: 100 });
          await bJ2.commit({ update: enc.encode("a"), files: {}, remove: [], unwritten: [] });
          await bJ2.commit({ update: enc.encode("b"), files: {}, remove: [], unwritten: [] });
          if (!bJ2.wants("log")) throw new Error("exact n === logEntries boundary failed");
          const bJ3 = new Journal(new MemoryStorage(), { logEntries: 10, logBytes: 5, cutEntries: 10, cutBytes: 100 });
          await bJ3.commit({ update: enc.encode("12345"), files: {}, remove: [], unwritten: [] });
          if (!bJ3.wants("log")) throw new Error("exact bytes === logBytes boundary failed");

          const bigStorage = new MemoryStorage();
          const bigBlobs = new MemoryBlobs();
          const bigSt = stateStoreOf(bigStorage, { blobs: bigBlobs });
          await Effect.runPromise(
            bigSt.commit({
              updates: new Map(),
              write: [
                ["at-max.txt", "a".repeat(2_000_000)],
                ["over-max.txt", "b".repeat(2_000_001)],
              ],
              remove: [],
              unwritten: [],
            })
          );
          if (
            (await bigStorage.get(KEYS.file + "at-max.txt")) === undefined ||
            (await bigStorage.get(KEYS.ref + "at-max.txt")) !== undefined
          ) {
            throw new Error("OBJECT_MAX text must stay inline in KEYS.file");
          }
          if ((await bigStorage.get(KEYS.ref + "over-max.txt")) === undefined || bigBlobs.data.size !== 1) {
            throw new Error("text > OBJECT_MAX must spill to blob store");
          }
        }

        observe("stateStoreCheck", {
          lazyFiles: st.lazyFiles,
          loaded: stLoaded.docs.get("")?.length === 1 && dec.decode(stLoaded.docs.get("")![0]!) === "snap",
          noneCompact: noneRes.c,
          kvMatch,
          timeThrottle: [t1, t2, t3],
          rollbackReadBack,
        });
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const exp = modelJournal(plan);
        for (let i = 0; i < exp.results.length; i++) observe(`step:${i}`, exp.results[i]);
        observe("stateStoreCheck", exp.stateStoreCheck);
      },
    },
  ],
  check(_plan, trace, expected) {
    const byKey = new Map(trace.map((o) => [o.checkpoint, o.value]));
    for (let i = 0; i < expected.results.length; i++) {
      const v = differs("DATA.JOURNAL_DURABILITY", `step:${i}`, byKey.get(`step:${i}`), expected.results[i]);
      if (v) return v;
    }
    return differs("DATA.JOURNAL_DURABILITY", "stateStoreCheck", byKey.get("stateStoreCheck"), expected.stateStoreCheck) ?? pass;
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "rejects-corrupted-journal-replay",
      law: "DATA.JOURNAL_DURABILITY",
      history: "empty-commit-wants-compact-reload",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "step:6" ? { ...o, value: { loaded: { updates: ["WRONG"], unwritten: [] } } } : o));
      },
    },
    {
      name: "rejects-corrupted-wants-decision",
      law: "DATA.JOURNAL_DURABILITY",
      history: "empty-commit-wants-compact-reload",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "step:5" ? { ...o, value: { wants: false } } : o));
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 3: Journal & FileStore Crash-at-Every-Write Durability
// ============================================================================

const StorageCrashSchema = Schema.Struct({
  updateCount: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 5 })),
  payloadSeed: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999 })),
  fileName: Schema.Literals(["note.txt", "sub/page.html", "data.json"]),
  transitionFailAt: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
});
type StorageCrash = typeof StorageCrashSchema.Type;

function storageCrashStates(plan: StorageCrash): Set<string> {
  return new Set([
    "compact-crash-at-parts",
    "compact-crash-at-head",
    "compact-crash-at-gc",
    "text-to-blob-crash",
    "blob-to-text-crash",
    "remove-no-resurrection",
    `fail-step-${plan.transitionFailAt}`,
  ]);
}

defineOracle<StorageCrash, StorageCrash, Record<string, boolean>>({
  id: "data.storage.journal-and-filestore-faults",
  owns: ["document/store/storage.ts", "document/store/blobs.ts"],
  law: {
    id: "DATA.STORAGE.JOURNAL_FILESTORE_ACID",
    statement:
      "Crashing at any storage put/delete step during Journal.compact or Journal.commit never loses committed updates; crashing at any put/delete step during FileStore text<->blob transitions, copy, or remove never loses previously committed file contents, never diverges in-memory RefIndex from storage (a failed put of a new blob lists no file), and never resurrects deleted files.",
    authority: "document/store/storage.ts; document/store/blobs.ts",
  },
  arbitrary: Arbitrary.schema(StorageCrashSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      {
        name: "crash-step-1-across-compact-and-transitions",
        enters: [
          "compact-crash-at-parts",
          "compact-crash-at-head",
          "compact-crash-at-gc",
          "text-to-blob-crash",
          "blob-to-text-crash",
          "remove-no-resurrection",
          "fail-step-1",
        ],
        build: () => ({ updateCount: 3, payloadSeed: 11, fileName: "note.txt", transitionFailAt: 1 }),
      },
      {
        name: "crash-step-2-across-compact-and-transitions",
        enters: [
          "compact-crash-at-parts",
          "compact-crash-at-head",
          "compact-crash-at-gc",
          "text-to-blob-crash",
          "blob-to-text-crash",
          "remove-no-resurrection",
          "fail-step-2",
        ],
        build: () => ({ updateCount: 4, payloadSeed: 22, fileName: "sub/page.html", transitionFailAt: 2 }),
      },
      {
        name: "crash-step-3-across-compact-and-transitions",
        enters: [
          "compact-crash-at-parts",
          "compact-crash-at-head",
          "compact-crash-at-gc",
          "text-to-blob-crash",
          "blob-to-text-crash",
          "remove-no-resurrection",
          "fail-step-3",
        ],
        build: () => ({ updateCount: 2, payloadSeed: 33, fileName: "data.json", transitionFailAt: 3 }),
      },
    ],
  },
  states: [
    "compact-crash-at-parts",
    "compact-crash-at-head",
    "compact-crash-at-gc",
    "text-to-blob-crash",
    "blob-to-text-crash",
    "remove-no-resurrection",
    "fail-step-1",
    "fail-step-2",
    "fail-step-3",
  ],
  reached: storageCrashStates,
  determinism: true,
  model: () => ({
    compactAllFaultsRecoverCommitted: true,
    textToBlobFaultPreservesCommitted: true,
    blobToTextFaultPreservesCommitted: true,
    copyOverBlobFaultPreservesTarget: true,
    removeNoResurrection: true,
    failedPutListsNothing: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        // 1. Journal.compact crash sweep at EVERY storage write step (1=parts, 2=head, 3=gc)
        const base = new FaultyStorage();
        const jBase = new Journal(base);
        const committedChunks: string[] = [];
        for (let i = 0; i < plan.updateCount; i++) {
          const chunk = `u-${plan.payloadSeed}-${i}`;
          committedChunks.push(chunk);
          await jBase.commit({ update: enc.encode(chunk), files: {}, remove: [], unwritten: [] });
        }
        const merged = committedChunks.join("|");
        let compactAllFaultsRecoverCommitted = true;
        for (const failOp of [1, 2, 3]) {
          const st = base.clone();
          const j = new Journal(st);
          await j.load();
          st.arm(failOp);
          let threw = false;
          try {
            await j.compact(enc.encode(merged));
          } catch {
            threw = true;
          }
          st.arm(null);
          if (!threw) compactAllFaultsRecoverCommitted = false;
          const recovered = new Journal(st);
          const loaded = await recovered.load();
          const recoveredText = loaded ? loaded.updates.map((u) => dec.decode(u)).join("|") : "";
          if (recoveredText !== merged) compactAllFaultsRecoverCommitted = false;
        }

        // Helper: read both live FileStore and a cold-restarted FileStore (fresh RefIndex)
        const readBoth = async (st: FaultyStorage, liveFs: ReturnType<typeof fileStoreOf>, blobs: MemoryBlobs, path: string) => {
          const liveBytes = await Effect.runPromise(liveFs.read(path));
          const coldFs = fileStoreOf(st, { touch: async () => {} }, { blobs });
          const coldBytes = await Effect.runPromise(coldFs.read(path));
          return {
            live: liveBytes ? dec.decode(liveBytes) : null,
            cold: coldBytes ? dec.decode(coldBytes) : null,
          };
        };

        // 2. Text -> Blob crash sweep: previously committed text must NEVER be lost, and live === cold
        const initialText = `committed-text-${plan.payloadSeed}`;
        const newBlobText = `new-blob-${plan.payloadSeed}`;
        let textToBlobFaultPreservesCommitted = true;
        for (const failOp of [1, 2]) {
          const st = new FaultyStorage();
          const blobs = new MemoryBlobs();
          const fs = fileStoreOf(st, { touch: async () => {} }, { blobs });
          await Effect.runPromise(fs.write(plan.fileName, initialText));
          const blobRef = await Effect.runPromise(refOf(enc.encode(newBlobText), 1000));
          await blobs.put(blobRef.hash, enc.encode(newBlobText), enc.encode(newBlobText).length);

          st.arm(failOp);
          try {
            await Effect.runPromise(fs.putBlob!(plan.fileName, blobRef));
          } catch {
            // expected fault
          }
          st.arm(null);

          const { live, cold } = await readBoth(st, fs, blobs, plan.fileName);
          // Must be either the previously committed text OR the newly committed blob (never null, never live !== cold!)
          if (live !== cold || (live !== initialText && live !== newBlobText)) {
            textToBlobFaultPreservesCommitted = false;
          }
        }

        // 3. Blob -> Text crash sweep: previously committed blob must NEVER be lost, and live === cold
        let blobToTextFaultPreservesCommitted = true;
        for (const failOp of [1, 2]) {
          const st = new FaultyStorage();
          const blobs = new MemoryBlobs();
          const fs = fileStoreOf(st, { touch: async () => {} }, { blobs });
          const blobRef = await Effect.runPromise(refOf(enc.encode(newBlobText), 1000));
          await blobs.put(blobRef.hash, enc.encode(newBlobText), enc.encode(newBlobText).length);
          await Effect.runPromise(fs.putBlob!(plan.fileName, blobRef));

          st.arm(failOp);
          try {
            await Effect.runPromise(fs.write(plan.fileName, initialText));
          } catch {
            // expected fault
          }
          st.arm(null);

          const { live, cold } = await readBoth(st, fs, blobs, plan.fileName);
          if (live !== cold || (live !== newBlobText && live !== initialText)) {
            blobToTextFaultPreservesCommitted = false;
          }
        }

        // 4. Copy text over existing blob crash sweep: target blob must NEVER be lost if put fails
        let copyOverBlobFaultPreservesTarget = true;
        for (const failOp of [1, 2]) {
          const st = new FaultyStorage();
          const blobs = new MemoryBlobs();
          const fs = fileStoreOf(st, { touch: async () => {} }, { blobs });
          await Effect.runPromise(fs.write("src.txt", initialText));
          const blobRef = await Effect.runPromise(refOf(enc.encode(newBlobText), 1000));
          await blobs.put(blobRef.hash, enc.encode(newBlobText), enc.encode(newBlobText).length);
          await Effect.runPromise(fs.putBlob!(plan.fileName, blobRef));

          st.arm(failOp);
          try {
            await Effect.runPromise(fs.copy!("src.txt", plan.fileName));
          } catch {
            // expected fault
          }
          st.arm(null);

          const { live, cold } = await readBoth(st, fs, blobs, plan.fileName);
          if (live !== cold || (live !== newBlobText && live !== initialText)) {
            copyOverBlobFaultPreservesTarget = false;
          }
        }

        // 5. Remove no-resurrection: even if both leftover FILE and active REF exist, remove never resurrects old FILE
        let removeNoResurrection = true;
        {
          const st = new FaultyStorage();
          const blobs = new MemoryBlobs();
          const refIndex = new RefIndex(st);
          const timeIndex = new TimeIndex(st);
          const fs = fileStoreOf(st, { touch: async () => {} }, { blobs, refs: refIndex, times: timeIndex });
          const staleText = `stale-old-file-${plan.payloadSeed}`;
          const blobRef = await Effect.runPromise(refOf(enc.encode(newBlobText), 1000));
          await blobs.put(blobRef.hash, enc.encode(newBlobText), enc.encode(newBlobText).length);
          // Simulate leftover FILE key beside active REF key (e.g. from older server or interrupted putBlob)
          await st.put(KEYS.file + plan.fileName, enc.encode(staleText));
          await st.put(KEYS.ref + plan.fileName, blobRef);

          // Fault on step 1 of remove: must NOT resurrect staleText!
          st.arm(1);
          try {
            await Effect.runPromise(fs.remove!(plan.fileName));
          } catch {
            // expected fault
          }
          st.arm(null);
          const afterFault = await readBoth(st, fs, blobs, plan.fileName);
          if (afterFault.live === staleText || afterFault.cold === staleText || afterFault.live !== afterFault.cold) {
            removeNoResurrection = false;
          }

          // Clean remove: must delete completely with zero resurrection on restart
          await Effect.runPromise(fs.remove!(plan.fileName));
          const afterClean = await readBoth(st, fs, blobs, plan.fileName);
          if (afterClean.live !== null || afterClean.cold !== null) removeNoResurrection = false;
        }

        // 6. A blob put at a new path that fails at its first write lists no file there, live as after a restart.
        const stNew = new FaultyStorage();
        const fsNew = fileStoreOf(stNew, { touch: async () => {} }, { blobs: new MemoryBlobs() });
        stNew.arm(1);
        const refNew = await Effect.runPromise(refOf(enc.encode(newBlobText), 1000));
        await Effect.runPromise(fsNew.putBlob!(plan.fileName, refNew)).catch(() => {});
        stNew.arm(null);
        const coldNew = fileStoreOf(stNew, { touch: async () => {} }, { blobs: new MemoryBlobs() });
        const failedPutListsNothing =
          (await Effect.runPromise(fsNew.list)).length === 0 && (await Effect.runPromise(coldNew.list)).length === 0;

        observe("checks", {
          compactAllFaultsRecoverCommitted,
          textToBlobFaultPreservesCommitted,
          blobToTextFaultPreservesCommitted,
          copyOverBlobFaultPreservesTarget,
          removeNoResurrection,
          failedPutListsNothing,
        });
      },
    },
  ],
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "checks")?.value;
    return differs("DATA.STORAGE.JOURNAL_FILESTORE_ACID", "checks", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-lost-committed-text-on-blob-transition-crash",
      law: "DATA.STORAGE.JOURNAL_FILESTORE_ACID",
      history: "crash-step-1-across-compact-and-transitions",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks"
            ? { ...o, value: { ...(o.value as Record<string, boolean>), textToBlobFaultPreservesCommitted: false } }
            : o
        ),
    },
    {
      name: "catches-resurrected-file-after-remove",
      law: "DATA.STORAGE.JOURNAL_FILESTORE_ACID",
      history: "crash-step-2-across-compact-and-transitions",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), removeNoResurrection: false } } : o
        ),
    },
  ],
});
