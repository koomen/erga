// Spec-first adversarial oracle: Crash durability, ACID recovery & multi-tenant isolation.
// Derived independently from crash-consistency laws (no committed data loss, no resurrection of deleted
// data/sites, in-memory/storage agreement across restart) and multi-tenant isolation laws.

import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Arbitrary, Effect, Schema } from "effect";
import { type BlobBody, type BlobStore, refOf } from "../../../document/store/blobs.ts";
import { fileStoreOf, Journal, KEYS, RefIndex, type Storage, TimeIndex } from "../../../document/store/storage.ts";
import { Directory, type DocRow, type Param, type Sql, type Statement } from "../../../server/directory/index.ts";
import { Publishing, type PublishingDeps, type SiteFiles } from "../../../server/sites/publishing.ts";
import type { Answer, Served } from "../../../server/sites/snapshot.ts";
import { defineOracle, differs, pass } from "../index.ts";

const servedOf = (ans: Answer): Served | null => (ans && !ans.same ? (ans.served as Served) : null);

const ROOT = resolve(import.meta.dir, "../../..");
const MIGRATIONS_DIR = resolve(ROOT, "server/migrations");
const MIGRATION_SQL = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => readFileSync(resolve(MIGRATIONS_DIR, f), "utf8"));

/** Independent in-memory Storage with deterministic N-th write fault injection. */
class FaultyStorage implements Storage {
  readonly data = new Map<string, unknown>();
  alarm: number | null = null;
  private failAt: number | null = null;
  writeOps = 0;

  arm(opIndex: number | null): void {
    this.writeOps = 0;
    this.failAt = opIndex;
  }

  clone(): FaultyStorage {
    const copy = new FaultyStorage();
    for (const [k, v] of this.data) {
      copy.data.set(k, v instanceof Uint8Array ? v.slice() : structuredClone(v));
    }
    copy.alarm = this.alarm;
    return copy;
  }

  private tick(label: string): void {
    this.writeOps++;
    if (this.failAt !== null && this.writeOps === this.failAt) {
      throw new Error(`injected storage fault at op ${this.writeOps} (${label})`);
    }
  }

  async get<T = unknown>(key: string): Promise<T | undefined>;
  async get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  async get<T = unknown>(key: string | string[]): Promise<T | undefined | Map<string, T>> {
    if (Array.isArray(key)) {
      const m = new Map<string, T>();
      for (const k of key) if (this.data.has(k)) m.set(k, this.data.get(k) as T);
      return m;
    }
    return this.data.get(key) as T | undefined;
  }

  async put<T>(key: string, value: T): Promise<void>;
  async put<T>(entries: Record<string, T>): Promise<void>;
  async put<T>(a: string | Record<string, T>, b?: T): Promise<void> {
    this.tick("put");
    if (typeof a === "string") {
      this.data.set(a, b instanceof Uint8Array ? b.slice() : structuredClone(b));
      return;
    }
    for (const [k, v] of Object.entries(a)) {
      this.data.set(k, v instanceof Uint8Array ? v.slice() : structuredClone(v));
    }
  }

  async delete(key: string): Promise<boolean>;
  async delete(keys: string[]): Promise<number>;
  async delete(key: string | string[]): Promise<boolean | number> {
    this.tick("delete");
    if (Array.isArray(key)) {
      let n = 0;
      for (const k of key) if (this.data.delete(k)) n++;
      return n;
    }
    return this.data.delete(key);
  }

  async list<T = unknown>(options?: { prefix?: string; startAfter?: string; limit?: number }): Promise<Map<string, T>> {
    const prefix = options?.prefix ?? "";
    const keys = [...this.data.keys()].filter((k) => k.startsWith(prefix) && (!options?.startAfter || k > options.startAfter)).sort();
    const sliced = options?.limit != null ? keys.slice(0, options.limit) : keys;
    const out = new Map<string, T>();
    for (const k of sliced) out.set(k, this.data.get(k) as T);
    return out;
  }

  async deleteAll(): Promise<void> {
    this.tick("deleteAll");
    this.data.clear();
  }

  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }

  async setAlarm(at: number): Promise<void> {
    this.alarm = at;
  }

  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
}

class MemoryBlobs implements BlobStore {
  private map = new Map<string, Uint8Array>();
  async head(hash: string) {
    const b = this.map.get(hash);
    return b ? { size: b.length } : null;
  }
  async get(hash: string, range?: { start: number; end: number }): Promise<BlobBody | null> {
    const b = this.map.get(hash);
    if (!b) return null;
    const body = range ? b.slice(range.start, range.end + 1) : b.slice();
    return { body, size: b.length, ...(range ? { range } : {}) };
  }
  async bytes(hash: string): Promise<Uint8Array | null> {
    return this.map.get(hash)?.slice() ?? null;
  }
  async put(hash: string, data: Uint8Array | ReadableStream<Uint8Array>, _size: number): Promise<void> {
    const bytes = data instanceof Uint8Array ? data.slice() : new Uint8Array(await new Response(data).arrayBuffer());
    this.map.set(hash, bytes);
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder();

// ============================================================================
// Oracle 1: Journal & FileStore Crash-at-Every-Write Durability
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
  id: "spec.durability.journal-and-filestore-faults",
  owns: ["document/store/storage.ts", "document/store/blobs.ts"],
  law: {
    id: "SPEC.DURABILITY.JOURNAL_FILESTORE_ACID",
    statement:
      "Crashing at any storage put/delete step during Journal.compact or Journal.commit never loses committed updates; crashing at any put/delete step during FileStore text<->blob transitions, copy, or remove never loses previously committed file contents, never diverges in-memory RefIndex from storage, and never resurrects deleted files.",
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

        observe("checks", {
          compactAllFaultsRecoverCommitted,
          textToBlobFaultPreservesCommitted,
          blobToTextFaultPreservesCommitted,
          copyOverBlobFaultPreservesTarget,
          removeNoResurrection,
        });
      },
    },
  ],
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "checks")?.value;
    return differs("SPEC.DURABILITY.JOURNAL_FILESTORE_ACID", "checks", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-lost-committed-text-on-blob-transition-crash",
      law: "SPEC.DURABILITY.JOURNAL_FILESTORE_ACID",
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
      law: "SPEC.DURABILITY.JOURNAL_FILESTORE_ACID",
      history: "crash-step-2-across-compact-and-transitions",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), removeNoResurrection: false } } : o
        ),
    },
  ],
});

// ============================================================================
// Oracle 2: Publishing Crash-Safety, Prune Fault Tolerance & Unlink No-Resurrection
// ============================================================================

const PublishCrashSchema = Schema.Struct({
  v1Seed: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
  v2Seed: Schema.Int.check(Schema.isBetween({ minimum: 501, maximum: 999 })),
  bars: Schema.Boolean,
  unlinkByForget: Schema.Boolean,
});
type PublishCrash = typeof PublishCrashSchema.Type;

function publishCrashStates(plan: PublishCrash): Set<string> {
  return new Set([
    "publish-happy",
    "render-crash-preserves-prev",
    "prune-fault-safe",
    "unlink-no-resurrection",
    "replace-epoch-isolated",
    plan.unlinkByForget ? "via-forget" : "via-unlink",
  ]);
}

function makePublishingHarness(st: FaultyStorage, docs: Map<string, { row: DocRow; files: SiteFiles }>) {
  const deps: PublishingDeps = {
    storage: {
      get: <T>(k: string) => st.get<T>(k),
      put: ((a: string | Record<string, unknown>, b?: unknown) =>
        typeof a === "string" ? st.put(a, b) : st.put(a)) as PublishingDeps["storage"]["put"],
      delete: (k) => (Array.isArray(k) ? st.delete(k) : st.delete(k)),
      list: async (prefix) => [...(await st.list({ prefix })).keys()],
    },
    alarm: {
      set: (at) => st.setAlarm(at),
      delete: () => st.deleteAlarm(),
    },
    document: async (id) => docs.get(id)?.row ?? null,
    current: async (id) => docs.get(id)?.files ?? null,
    notify: async () => {},
    mimeOf: (p) => (p.endsWith(".html") ? "text/html; charset=utf-8" : "text/plain"),
    log: () => {},
  };
  return new Publishing(deps);
}

defineOracle<PublishCrash, PublishCrash, Record<string, boolean>>({
  id: "spec.durability.publishing-crash-and-unlink",
  owns: ["server/sites/publishing.ts", "server/sites/state.ts", "server/sites/snapshot.ts"],
  law: {
    id: "SPEC.DURABILITY.PUBLISHING_ATOMICITY",
    statement:
      "A failed render before LIVE commit preserves the previous live snapshot across restarts; a best-effort prune failure after LIVE commit never regresses published state to failed; unlink/forget failures never desync in-memory state to resurrect deleted sites on reload; and successful unlink/forget permanently deletes live snapshots and files.",
    authority: "server/sites/publishing.ts; server/sites/state.ts; server/sites/snapshot.ts",
  },
  arbitrary: Arbitrary.schema(PublishCrashSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 25,
    constructed: [
      {
        name: "publish-crash-prune-and-unlink",
        enters: [
          "publish-happy",
          "render-crash-preserves-prev",
          "prune-fault-safe",
          "unlink-no-resurrection",
          "replace-epoch-isolated",
          "via-unlink",
        ],
        build: () => ({ v1Seed: 10, v2Seed: 610, bars: true, unlinkByForget: false }),
      },
      {
        name: "publish-crash-prune-and-forget",
        enters: [
          "publish-happy",
          "render-crash-preserves-prev",
          "prune-fault-safe",
          "unlink-no-resurrection",
          "replace-epoch-isolated",
          "via-forget",
        ],
        build: () => ({ v1Seed: 20, v2Seed: 720, bars: false, unlinkByForget: true }),
      },
    ],
  },
  states: [
    "publish-happy",
    "render-crash-preserves-prev",
    "prune-fault-safe",
    "unlink-no-resurrection",
    "replace-epoch-isolated",
    "via-unlink",
    "via-forget",
  ],
  reached: publishCrashStates,
  determinism: true,
  model: () => ({
    initialPublishLive: true,
    preLiveCrashPreservesV1: true,
    pruneFailureKeepsPublishedConsistent: true,
    unlinkFaultNeverResurrects: true,
    cleanUnlinkDeletesAll: true,
    replaceKeepsOldLiveUntilNewPublished: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const now = 1_770_000_000_000;
        const docA: DocRow = {
          id: "docaaaaaaaa1",
          owner: "alice",
          slug: "site-a",
          title: "Site A",
          titleSet: true,
          slugSet: true,
          created: now,
          modified: now,
          expires: null,
          pages: 1,
          scratch: false,
        };
        const docB: DocRow = { ...docA, id: "docbbbbbbbb2", slug: "site-b", title: "Site B" };
        const makeFiles = (label: string, version: number): SiteFiles => ({
          index: "index.html",
          files: { "index.html": `<!doctype html><h1>${label}</h1>`, "a.txt": label },
          version,
        });
        const docs = new Map<string, { row: DocRow; files: SiteFiles }>([
          [docA.id, { row: docA, files: makeFiles(`v1-${plan.v1Seed}`, 1) }],
          [docB.id, { row: docB, files: makeFiles(`docB-${plan.v2Seed}`, 1) }],
        ]);

        // 1. Happy initial publish of v1
        const baseSt = new FaultyStorage();
        const p1 = makePublishingHarness(baseSt, docs);
        await p1.load();
        await p1.link({ doc: docA.id, bars: plan.bars, replace: false, by: "alice" });
        await p1.publish(docA.id, "alice");
        await p1.alarm();
        const s1 = servedOf(await p1.served());
        const gen1 = s1?.page.gen ?? null;
        const initialPublishLive = gen1 != null && (await p1.status()).state === "published" && (await p1.status()).live?.version === 1;

        // 2. Update docA to v2; fault at op 1 (during file write before LIVE) -> v1 stays live across restart
        docs.set(docA.id, { row: docA, files: makeFiles(`v2-${plan.v2Seed}`, 2) });
        const stPre = baseSt.clone();
        const pPre = makePublishingHarness(stPre, docs);
        await pPre.load();
        await pPre.publish(docA.id, "alice");
        // Op 1 in alarm() is put(STATE, publishing+running), op 2 is put(files), op 3 is put(LIVE+RETIRED)
        stPre.arm(2);
        await pPre.alarm();
        stPre.arm(null);
        const pPreReload = makePublishingHarness(stPre, docs);
        await pPreReload.load();
        const servedPre = servedOf(await pPreReload.served());
        const preLiveCrashPreservesV1 = servedPre != null && servedPre.page.gen === gen1 && servedPre.page.version === 1;

        // 3. Fault during post-LIVE prune (delete of stale files after LIVE committed) -> must stay published & match LIVE!
        // First create a third retired gen so prune actually invokes storage.delete on old files
        const stPrune = baseSt.clone();
        const pPruneSeed = makePublishingHarness(stPrune, docs);
        await pPruneSeed.load();
        // Inject an old retired file from an ancient gen so prune has a key to delete
        await stPrune.put("f:oldgen000:stale.txt", enc.encode("old"));
        await pPruneSeed.publish(docA.id, "alice");
        // In alarm(): op 1 = put(STATE running), op 2 = put(entries), op 3 = put(LIVE+RETIRED), op 4 = delete(stale files in prune!)
        stPrune.arm(4);
        await pPruneSeed.alarm();
        stPrune.arm(null);
        const stAfterPruneFault = await pPruneSeed.status();
        const servedAfterPruneFault = servedOf(await pPruneSeed.served());
        const pruneFailureKeepsPublishedConsistent =
          stAfterPruneFault.state === "published" &&
          stAfterPruneFault.live?.version === 2 &&
          servedAfterPruneFault != null &&
          servedAfterPruneFault.page.version === 2;

        // 4. Fault on storage.delete([LIVE, RETIRED]) during unlink/forget -> in-memory MUST stay consistent with storage (no silent resurrection!)
        const stUnlinkFault = baseSt.clone();
        const pUnlinkFault = makePublishingHarness(stUnlinkFault, docs);
        await pUnlinkFault.load();
        stUnlinkFault.arm(1); // fails storage.delete([LIVE, RETIRED]) inside drop()
        let unlinkThrew = false;
        try {
          if (plan.unlinkByForget) await pUnlinkFault.forget(docA.id);
          else await pUnlinkFault.unlink(docA.id);
        } catch {
          unlinkThrew = true;
        }
        stUnlinkFault.arm(null);
        const liveMem = servedOf(await pUnlinkFault.served());
        const pUnlinkReload = makePublishingHarness(stUnlinkFault, docs);
        await pUnlinkReload.load();
        const liveReload = servedOf(await pUnlinkReload.served());
        // Both live memory and reloaded storage must agree on what is served (no phantom unpublished state that resurrects on reload!)
        const memGen = liveMem?.page.gen ?? null;
        const reloadGen = liveReload?.page.gen ?? null;
        const unlinkFaultNeverResurrects = unlinkThrew && memGen === reloadGen;

        // 5. Clean unlink/forget permanently deletes LIVE and all snapshot files across restart
        if (plan.unlinkByForget) await pUnlinkReload.forget(docA.id);
        else await pUnlinkReload.unlink(docA.id);
        const pAfterClean = makePublishingHarness(stUnlinkFault, docs);
        await pAfterClean.load();
        const remainingFiles = await stUnlinkFault.list({ prefix: "f:" });
        const cleanUnlinkDeletesAll =
          (await pAfterClean.served()) === null &&
          (await pAfterClean.status()).state === "free" &&
          remainingFiles.size === 0 &&
          (await pAfterClean.file(gen1!, "index.html")) === null;

        // 6. Replace docA with docB: docA stays live until docB publishes, then docB replaces it cleanly
        const stReplace = baseSt.clone();
        const pRep = makePublishingHarness(stReplace, docs);
        await pRep.load();
        await pRep.link({ doc: docB.id, bars: false, replace: true, by: "alice" });
        const midServed = servedOf(await pRep.served());
        await pRep.publish(docB.id, "alice");
        await pRep.alarm();
        const finalServed = servedOf(await pRep.served());
        const replaceKeepsOldLiveUntilNewPublished =
          midServed != null && midServed.page.docId === docA.id && finalServed != null && finalServed.page.docId === docB.id;

        observe("checks", {
          initialPublishLive,
          preLiveCrashPreservesV1,
          pruneFailureKeepsPublishedConsistent,
          unlinkFaultNeverResurrects,
          cleanUnlinkDeletesAll,
          replaceKeepsOldLiveUntilNewPublished,
        });
      },
    },
  ],
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "checks")?.value;
    return differs("SPEC.DURABILITY.PUBLISHING_ATOMICITY", "checks", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-unlink-resurrection-on-reload",
      law: "SPEC.DURABILITY.PUBLISHING_ATOMICITY",
      history: "publish-crash-prune-and-unlink",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), unlinkFaultNeverResurrects: false } } : o
        ),
    },
    {
      name: "catches-prune-fault-corrupting-published-state",
      law: "SPEC.DURABILITY.PUBLISHING_ATOMICITY",
      history: "publish-crash-prune-and-forget",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks"
            ? { ...o, value: { ...(o.value as Record<string, boolean>), pruneFailureKeepsPublishedConsistent: false } }
            : o
        ),
    },
  ],
});

// ============================================================================
// Oracle 3: Multi-Tenant Directory Isolation, Admin Non-Bypass & Batch Rollback
// ============================================================================

const TenantScenarioSchema = Schema.Struct({
  slugA: Schema.Literals(["notes", "roadmap", "q1-plan"]),
  slugA2: Schema.Literals(["notes-v2", "plan-final", "draft"]),
  publicRole: Schema.Literals(["viewer", "commenter", "editor"]),
  failBatchOnRename: Schema.Boolean,
});
type TenantScenario = typeof TenantScenarioSchema.Type;

function tenantStates(plan: TenantScenario): Set<string> {
  return new Set([
    "cross-tenant-denied",
    "admin-non-bypass",
    "slug-history-isolated",
    "public-sharing-gated",
    "delete-no-resurrection",
    "batch-fault-atomic",
    plan.failBatchOnRename ? "fault-injected" : "fault-clean",
  ]);
}

defineOracle<TenantScenario, TenantScenario, Record<string, boolean>>({
  id: "spec.isolation.directory-multi-tenant",
  owns: ["server/directory/directory.ts", "server/directory/access.ts"],
  law: {
    id: "SPEC.ISOLATION.MULTI_TENANT_DIRECTORY",
    statement:
      "Owners are strictly isolated across slugs, slug history, and permissions; server admins gain zero access to private documents by being admins; onlyDoc tokens never cross document boundaries; public '*' shares are ignored when public_sharing is off or anyone_access is none; deleted documents never resurrect; failed SQL batches roll back atomically.",
    authority: "server/directory/directory.ts; server/directory/access.ts",
  },
  arbitrary: Arbitrary.schema(TenantScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 25,
    constructed: [
      {
        name: "tenant-isolation-with-batch-rollback",
        enters: [
          "cross-tenant-denied",
          "admin-non-bypass",
          "slug-history-isolated",
          "public-sharing-gated",
          "delete-no-resurrection",
          "batch-fault-atomic",
          "fault-injected",
        ],
        build: () => ({ slugA: "notes", slugA2: "notes-v2", publicRole: "viewer", failBatchOnRename: true }),
      },
      {
        name: "tenant-isolation-clean-rename-and-delete",
        enters: [
          "cross-tenant-denied",
          "admin-non-bypass",
          "slug-history-isolated",
          "public-sharing-gated",
          "delete-no-resurrection",
          "batch-fault-atomic",
          "fault-clean",
        ],
        build: () => ({ slugA: "roadmap", slugA2: "plan-final", publicRole: "editor", failBatchOnRename: false }),
      },
    ],
  },
  states: [
    "cross-tenant-denied",
    "admin-non-bypass",
    "slug-history-isolated",
    "public-sharing-gated",
    "delete-no-resurrection",
    "batch-fault-atomic",
    "fault-injected",
    "fault-clean",
  ],
  reached: tenantStates,
  determinism: true,
  model: () => ({
    crossTenantDenied: true,
    adminGetsZeroPrivateAccess: true,
    onlyDocIsolated: true,
    slugsIsolatedAcrossTenants: true,
    publicSharingStrictlyGated: true,
    batchFailureRollsBackCleanly: true,
    deleteRemovesAllTraces: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const db = new Database(":memory:");
        for (const sqlText of MIGRATION_SQL) db.exec(sqlText);
        let failNextBatch = false;
        const sql: Sql = {
          async all<T = Record<string, unknown>>(q: string, ...params: Param[]): Promise<T[]> {
            return db.query(q).all(...(params as [never])) as T[];
          },
          async run(q: string, ...params: Param[]): Promise<void> {
            db.query(q).run(...(params as [never]));
          },
          async batch(statements: Statement[]): Promise<void> {
            const tx = db.transaction((stmts: Statement[]) => {
              for (let i = 0; i < stmts.length; i++) {
                const [q, ...params] = stmts[i]!;
                db.query(q).run(...(params as [never]));
                if (failNextBatch && i === 0) {
                  failNextBatch = false;
                  throw new Error("injected mid-batch failure");
                }
              }
            });
            tx(statements);
          },
        };

        const dir = new Directory(sql, { admins: ["ada"] });
        const now = 1_770_000_000_000;
        await dir.users.signedIn("ada", "Ada", { create: true });
        await dir.users.signedIn("alice", "Alice", { create: true });
        await dir.users.signedIn("bob", "Bob", { create: true });

        const { doc: a1 } = await dir.add({ id: "aaaa2222", owner: "alice", title: "A1", slug: plan.slugA, slugSet: true, created: now });
        const { doc: a2 } = await dir.add({ id: "aaaa3333", owner: "alice", title: "A2", slug: "second", slugSet: true, created: now });
        // Bob creates a document with the EXACT SAME slug under bob's namespace — must not collide with alice!
        const { doc: b1 } = await dir.add({ id: "bbbb2222", owner: "bob", title: "B1", slug: plan.slugA, slugSet: true, created: now });

        // 1. Cross-tenant access denied for bob on alice's doc (by id and by /alice/<slug>)
        const bobOpenId = await dir.openAs({ login: "bob" }, "d", a1.id);
        const bobOpenSlug = await dir.openAs({ login: "bob" }, "alice", a1.slug);
        const crossTenantDenied =
          bobOpenId?.role === null && bobOpenSlug?.role === null && (await dir.access({ login: "bob" }, a1)) === null;

        // 2. Server admin `ada` gets ZERO access to alice's private document
        const adaAccess = await dir.access({ login: "ada", admin: true }, a1);
        const adaOpen = await dir.openAs({ login: "ada", admin: true }, "alice", a1.slug);
        const adminGetsZeroPrivateAccess = adaAccess === null && adaOpen?.role === null;

        // 3. onlyDoc token for alice on a1 NEVER accesses a2
        const onlyA1OnA1 = await dir.access({ login: "alice", onlyDoc: a1.id }, a1);
        const onlyA1OnA2 = await dir.access({ login: "alice", onlyDoc: a1.id }, a2);
        const onlyA1OpenA2 = await dir.openAs({ login: "alice", onlyDoc: a1.id }, "alice", a2.slug);
        const onlyDocIsolated = onlyA1OnA1 === "owner" && onlyA1OnA2 === null && onlyA1OpenA2?.role === null;

        // 4. Batch rollback on rename fault preserves original slug + zero orphaned history
        let batchFailureRollsBackCleanly = true;
        if (plan.failBatchOnRename) {
          failNextBatch = true;
          let threw = false;
          try {
            await dir.rename(a1.id, { slug: plan.slugA2 }, null);
          } catch {
            threw = true;
          }
          const afterFail = await dir.get(a1.id);
          const oldStillMaps = (await dir.locate("alice", plan.slugA))?.doc.id === a1.id;
          const newNotMapped = (await dir.locate("alice", plan.slugA2)) === null;
          batchFailureRollsBackCleanly = threw && afterFail?.slug === plan.slugA && oldStillMaps && newNotMapped;
        }

        // Clean rename of alice's a1 -> slugA2; bob's /bob/<slugA> must stay b1 while /alice/<slugA> redirects via history to a1!
        await dir.rename(a1.id, { slug: plan.slugA2 }, null);
        const aliceHistory = await dir.locate("alice", plan.slugA);
        const bobUnchanged = await dir.locate("bob", plan.slugA);
        const slugsIsolatedAcrossTenants =
          aliceHistory?.doc.id === a1.id && aliceHistory.via === "history" && bobUnchanged?.doc.id === b1.id && bobUnchanged.via === "slug";

        // 5. Public '*' share strictly gated by public_sharing AND anyone_access != "none"
        await dir.config.set({ login: "ada", admin: true }, "anyone_access", "public");
        await dir.config.set({ login: "ada", admin: true }, "public_sharing", true);
        await dir.share({ login: "alice" }, a1.id, "*", plan.publicRole);
        const whileOn = await dir.access({ login: "bob" }, a1);
        await dir.config.set({ login: "ada", admin: true }, "public_sharing", false);
        const whileSharingOff = await dir.access({ login: "bob" }, a1);
        await dir.config.set({ login: "ada", admin: true }, "public_sharing", true);
        await dir.config.set({ login: "ada", admin: true }, "anyone_access", "none");
        const whileAnyoneNone = await dir.access({ login: "bob" }, a1);
        const publicSharingStrictlyGated = whileOn === plan.publicRole && whileSharingOff === null && whileAnyoneNone === null;

        // 6. Delete removes document, slug history, and permissions — zero resurrection
        await dir.remove(a1.id);
        const deleteRemovesAllTraces =
          (await dir.get(a1.id)) === null &&
          (await dir.locate("alice", plan.slugA)) === null &&
          (await dir.locate("alice", plan.slugA2)) === null &&
          (await dir.openAs({ login: "alice" }, "d", a1.id)) === null &&
          (await dir.locate("bob", plan.slugA))?.doc.id === b1.id;

        observe("checks", {
          crossTenantDenied,
          adminGetsZeroPrivateAccess,
          onlyDocIsolated,
          slugsIsolatedAcrossTenants,
          publicSharingStrictlyGated,
          batchFailureRollsBackCleanly,
          deleteRemovesAllTraces,
        });
      },
    },
  ],
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "checks")?.value;
    return differs("SPEC.ISOLATION.MULTI_TENANT_DIRECTORY", "checks", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-admin-bypass-on-private-doc",
      law: "SPEC.ISOLATION.MULTI_TENANT_DIRECTORY",
      history: "tenant-isolation-with-batch-rollback",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), adminGetsZeroPrivateAccess: false } } : o
        ),
    },
    {
      name: "catches-public-share-bypass-when-disabled",
      law: "SPEC.ISOLATION.MULTI_TENANT_DIRECTORY",
      history: "tenant-isolation-clean-rename-and-delete",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), publicSharingStrictlyGated: false } } : o
        ),
    },
  ],
});
