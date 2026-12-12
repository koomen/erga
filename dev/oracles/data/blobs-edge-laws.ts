// Erga Oracles for System 7 (Blobs & Edge Cache): document/store/blobs.ts, worker/kv-cache.ts & worker/blobs.ts.
import { Arbitrary, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import {
  BLOB_HEADER,
  BLOB_SIZE_HEADER,
  blobPointer,
  byteRange,
  isBlobRef,
  isText,
  refOf,
  serveBlob,
  storeBlob,
} from "../../../document/store/blobs.ts";
import type { BlobStore } from "../../../document/store/blobs.ts";
import { MemoryBlobs } from "../../../tests/helpers/memory-store.ts";
import { type EdgeCache, keepFor, type Kv, kvCache } from "../../../worker/kv-cache.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { checkBlobsServingBoundaries, checkWorkerBlobsAndKvBoundaries } from "./blobs-edge-checks.ts";
import { toyServeBlob } from "./toy.ts";

// Loaded dynamically so `tsconfig.json` (Bun) does not pull Cloudflare Workers globals from `worker/env.ts`;
// `tsconfig.workers.json` typechecks `worker/blobs.ts`, and `gaps.ts` instruments it at runtime via `owns`.
const workerMod = (name: string) => `../../../worker/${name}`;
type WorkerBlobsMod = {
  passes: (e: unknown) => boolean;
  patient: <A>(call: () => Promise<A>) => Effect.Effect<A, unknown>;
  blobsOf: (
    env: { FILES?: unknown },
    edge?: { cache: EdgeCache | null; background: (work: Promise<unknown>) => void }
  ) => BlobStore | undefined;
};
let workerBlobsCache: WorkerBlobsMod | null = null;
const loadWorkerBlobs = async (): Promise<WorkerBlobsMod> => (workerBlobsCache ??= (await import(workerMod("blobs.ts"))) as WorkerBlobsMod);

const enc = new TextEncoder();

// ============================================================================
// Oracle 1: Blob Storage, Range Serving (RFC 9110) & ETag Consistency
// ============================================================================

const RangeProbeSchema = Schema.Struct({
  content: Schema.Literals(["", "abcdefghij", "xy", "0123456789"]),
  missing: Schema.Boolean,
  method: Schema.Literals(["GET", "HEAD"]),
  etagMode: Schema.Literals(["none", "match", "weak-match", "list-match", "mismatch"]),
  rangeKind: Schema.Literals(["none", "closed", "open", "suffix", "clamped", "oob", "inverted", "suffix-zero", "malformed", "multi"]),
  a: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 })),
  b: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 12 })),
});

const BlobsHistorySchema = Schema.Struct({
  ranges: Schema.Array(RangeProbeSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});
type BlobsHistory = typeof BlobsHistorySchema.Type;

function makeRangeHeader(p: typeof RangeProbeSchema.Type, size: number): string | null {
  switch (p.rangeKind) {
    case "none":
      return null;
    case "closed": {
      if (size === 0) return `bytes=0-0`;
      const s = Math.min(p.a, size - 1);
      const e = Math.min(s + (p.b % Math.max(1, size - s)), size - 1);
      return `bytes=${s}-${e}`;
    }
    case "open":
      return `bytes=${size === 0 ? 0 : Math.min(p.a, size - 1)}-`;
    case "suffix":
      return `bytes=-${size === 0 ? p.a + 1 : (p.a % size) + 1}`;
    case "clamped":
      return `bytes=${size === 0 ? 0 : Math.min(p.a, size - 1)}-${size + 50}`;
    case "oob":
      return `bytes=${size + p.a}-${size + p.a + 5}`;
    case "inverted": {
      const s = size === 0 ? 1 : Math.min(Math.max(1, p.a), size - 1);
      return `bytes=${s}-${s - 1}`;
    }
    case "suffix-zero":
      return "bytes=-0";
    case "malformed":
      return "bytes=-";
    case "multi":
      return "bytes=0-0, 1-1";
  }
}

function buildIfNoneMatch(mode: (typeof RangeProbeSchema.Type)["etagMode"], hash: string): { header: string | null; matches: boolean } {
  switch (mode) {
    case "none":
      return { header: null, matches: false };
    case "match":
      return { header: `"${hash}"`, matches: true };
    case "weak-match":
      return { header: `W/"${hash}"`, matches: true };
    case "list-match":
      return { header: `"other", W/"${hash}"`, matches: true };
    case "mismatch":
      return { header: `"${"0".repeat(64)}"`, matches: false };
  }
}

interface BlobsExpected {
  rangeResults: { status: number; body: string; contentRange: string | null; contentLength: number | null }[];
  textFlags: { htmlValid: boolean; pngValid: boolean; badUtf8: boolean };
}

function modelBlobs(plan: BlobsHistory): BlobsExpected {
  const rangeResults = plan.ranges.map((p) => {
    const hdr = makeRangeHeader(p, p.content.length);
    const etagMatch = p.etagMode === "match" || p.etagMode === "weak-match" || p.etagMode === "list-match";
    if (p.missing) {
      const r = toyServeBlob(p.content, p.method, etagMatch, hdr);
      if (r.status === 304 || r.status === 416) return r;
      return { status: 404, body: "Not found", contentRange: null, contentLength: null };
    }
    return toyServeBlob(p.content, p.method, etagMatch, hdr);
  });
  return { rangeResults, textFlags: { htmlValid: true, pngValid: false, badUtf8: false } };
}

function blobsReaches(plan: BlobsHistory): Set<string> {
  const r = new Set<string>();
  let saw206 = false;
  let saw416 = false;
  for (const p of plan.ranges) {
    const etagMatch = p.etagMode === "match" || p.etagMode === "weak-match" || p.etagMode === "list-match";
    if (etagMatch) r.add("etag-304");
    const hdr = makeRangeHeader(p, p.content.length);
    const res = toyServeBlob(p.content, p.method, etagMatch, hdr);
    if (res.status === 206 && !p.missing) saw206 = true;
    if (res.status === 416) saw416 = true;
    if (p.content.length === 0 && p.rangeKind === "suffix" && !etagMatch && res.status === 416) r.add("empty-suffix-416");
    if (p.missing && res.status !== 304 && res.status !== 416) r.add("blob-404");
  }
  if (saw206 && saw416) r.add("range-206-and-416");
  return r;
}

defineOracle<BlobsHistory, BlobsHistory, BlobsExpected>({
  id: "data.blobs-serving",
  owns: ["document/store/blobs.ts"],
  law: {
    id: "DATA.BLOB_RANGE_ETAG_RFC9110",
    statement:
      "storeBlob/refOf/blobPointer/byteRange/serveBlob/isText satisfy RFC 9110 200/206/304/416/404 semantics (including 416 for suffix ranges on 0-byte blobs), strip internal pointer headers, deduplicate writes, and enforce UTF-8/TEXT_MAX boundaries.",
    authority: "document/store/blobs.ts & RFC 9110 §14.1.2",
  },
  arbitrary: Arbitrary.schema(BlobsHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "range-etag-404-and-empty-suffix-416",
        enters: ["range-206-and-416", "etag-304", "blob-404", "empty-suffix-416"],
        build: () => ({
          ranges: [
            { content: "0123456789", missing: false, method: "GET", etagMode: "none", rangeKind: "closed", a: 2, b: 3 },
            { content: "0123456789", missing: false, method: "HEAD", etagMode: "none", rangeKind: "suffix", a: 3, b: 0 },
            { content: "0123456789", missing: false, method: "GET", etagMode: "none", rangeKind: "open", a: 7, b: 0 },
            { content: "0123456789", missing: false, method: "GET", etagMode: "none", rangeKind: "clamped", a: 8, b: 0 },
            { content: "0123456789", missing: false, method: "GET", etagMode: "none", rangeKind: "oob", a: 0, b: 0 },
            { content: "0123456789", missing: false, method: "GET", etagMode: "none", rangeKind: "inverted", a: 5, b: 0 },
            { content: "0123456789", missing: false, method: "GET", etagMode: "none", rangeKind: "suffix-zero", a: 0, b: 0 },
            { content: "", missing: false, method: "GET", etagMode: "none", rangeKind: "suffix", a: 5, b: 0 },
            { content: "", missing: false, method: "HEAD", etagMode: "none", rangeKind: "suffix", a: 1, b: 0 },
            { content: "0123456789", missing: false, method: "GET", etagMode: "list-match", rangeKind: "none", a: 0, b: 0 },
            { content: "0123456789", missing: false, method: "GET", etagMode: "mismatch", rangeKind: "malformed", a: 0, b: 0 },
            { content: "0123456789", missing: true, method: "GET", etagMode: "none", rangeKind: "none", a: 0, b: 0 },
          ],
        }),
      },
    ],
  },
  states: ["range-206-and-416", "etag-304", "blob-404", "empty-suffix-416"],
  reached: (plan) => blobsReaches(plan),
  model: (plan) => modelBlobs(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const nonPtr = await Effect.runPromise(serveBlob(new Response("plain"), new Request("https://erga.test/x"), new MemoryBlobs()));
        if (nonPtr !== null) throw new Error("expected serveBlob to return null for non-pointer response");

        for (let i = 0; i < plan.ranges.length; i++) {
          const p = plan.ranges[i]!;
          const serveStore = new MemoryBlobs();
          const bytes = enc.encode(p.content);
          const ref = p.missing
            ? await Effect.runPromise(refOf(bytes, 1_000))
            : await Effect.runPromise(storeBlob(serveStore, bytes, 1_000));
          if (!isBlobRef(ref)) throw new Error("refOf/storeBlob did not return valid BlobRef");
          if (!p.missing) {
            let extraPuts = 0;
            const countingBlobs = {
              head: (h: string) => serveStore.head(h),
              get: (h: string, r?: { start: number; end: number }) => serveStore.get(h, r),
              bytes: (h: string) => serveStore.bytes(h),
              put: async (h: string, d: Uint8Array | ReadableStream<Uint8Array>, sz: number) => {
                extraPuts++;
                return serveStore.put(h, d, sz);
              },
            };
            const ref2 = await Effect.runPromise(storeBlob(countingBlobs, bytes, 2_000));
            if (ref2.hash !== ref.hash || extraPuts !== 0) {
              throw new Error("storeBlob failed to skip redundant put for existing blob");
            }
          }
          const ptr = blobPointer(ref, "application/octet-stream", { "X-Keep": "yes" });
          if (ptr.headers.get(BLOB_HEADER) !== ref.hash || ptr.headers.get(BLOB_SIZE_HEADER) !== String(bytes.length)) {
            throw new Error("blobPointer missing headers");
          }
          const reqHeaders = new Headers();
          const inm = buildIfNoneMatch(p.etagMode, ref.hash);
          if (inm.header) reqHeaders.set("If-None-Match", inm.header);
          const rangeHdr = makeRangeHeader(p, bytes.length);
          if (rangeHdr) reqHeaders.set("Range", rangeHdr);
          const req = new Request("https://erga.test/blob", { method: p.method, headers: reqHeaders });
          const res = await Effect.runPromise(serveBlob(ptr, req, p.missing && i % 2 === 1 ? null : serveStore));
          if (!res) throw new Error("serveBlob unexpectedly returned null");
          if (res.status !== 404 && res.headers.get("X-Keep") !== "yes") throw new Error("serveBlob dropped custom header");
          if (res.headers.has(BLOB_HEADER) || res.headers.has(BLOB_SIZE_HEADER)) throw new Error("serveBlob leaked internal headers");
          if (res.status === 200) {
            const st = res.headers.get("Server-Timing") ?? "";
            if (!st.includes(`bytes 0-${Math.max(0, bytes.length - 1)}/${bytes.length}`)) {
              throw new Error(`unexpected 200 Server-Timing: ${st}`);
            }
          }
          const body = await res.text();
          const cl = res.headers.get("Content-Length");
          observe(`range:${i}`, {
            status: res.status,
            body,
            contentRange: res.headers.get("Content-Range"),
            contentLength: cl !== null ? Number(cl) : null,
          });
        }

        const badUtf8 = new Uint8Array([0xff, 0xfe]);
        observe("textFlags", {
          htmlValid: isText("index.html", enc.encode("<p>ok</p>")),
          pngValid: isText("pic.png", enc.encode("not-text")),
          badUtf8: isText("index.html", badUtf8),
        });
        if (byteRange("items=0-5", 10) !== null) throw new Error("byteRange accepted non-bytes unit");
        if (isBlobRef({ hash: "short", size: 1, at: 1 })) throw new Error("isBlobRef accepted short hash");
        const valid = { hash: "a".repeat(64), size: 0, at: 0 };
        if (!isBlobRef(valid)) throw new Error("empty blob rejected");
        for (const size of [-1, 0.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
          if (isBlobRef({ ...valid, size })) throw new Error("invalid blob size accepted: " + size);
        }
        if (isBlobRef({ ...valid, at: Infinity })) throw new Error("infinite blob timestamp accepted");

        if (plan.ranges.length >= 12) {
          if (!isText("max.html", new Uint8Array(2_000_000)) || isText("over.html", new Uint8Array(2_000_001))) {
            throw new Error("isText TEXT_MAX boundary failed");
          }
          // Verify cached Server-Timing wording when BlobBody.cached is true
          const cachedStore = {
            head: async () => ({ size: 2 }),
            bytes: async () => enc.encode("hi"),
            put: async () => {},
            get: async () => ({ body: enc.encode("hi"), size: 2, cached: true }),
          };
          const ref = await Effect.runPromise(refOf(enc.encode("hi"), 1));
          const res = await Effect.runPromise(serveBlob(blobPointer(ref, "text/plain"), new Request("https://erga.test/c"), cachedStore));
          if (!res?.headers.get("Server-Timing")?.includes("blob from the edge's cache")) {
            throw new Error("serveBlob missing cached Server-Timing label");
          }
          await checkBlobsServingBoundaries();
        }
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const exp = modelBlobs(plan);
        for (let i = 0; i < exp.rangeResults.length; i++) observe(`range:${i}`, exp.rangeResults[i]);
        observe("textFlags", exp.textFlags);
      },
    },
  ],
  check(_plan, trace, expected) {
    const byKey = new Map(trace.map((o) => [o.checkpoint, o.value]));
    for (let i = 0; i < expected.rangeResults.length; i++) {
      const v = differs("DATA.BLOB_RANGE_ETAG_RFC9110", `range:${i}`, byKey.get(`range:${i}`), expected.rangeResults[i]);
      if (v) return v;
    }
    return differs("DATA.BLOB_RANGE_ETAG_RFC9110", "textFlags", byKey.get("textFlags"), expected.textFlags) ?? pass;
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "rejects-corrupted-range-status",
      law: "DATA.BLOB_RANGE_ETAG_RFC9110",
      history: "range-etag-404-and-empty-suffix-416",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "range:7" && typeof o.value === "object" && o.value !== null
            ? { ...o, value: { ...(o.value as Record<string, unknown>), status: 206 } }
            : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Worker Edge KV Cache & R2 Blobs Adapter
// ============================================================================

const CacheCaseSchema = Schema.Struct({
  status: Schema.Literals([200, 206, 304, 404]),
  cc: Schema.Literals([
    "public, max-age=300",
    "PUBLIC, Max-Age=120",
    "public, S-MaxAge=90, max-age=300",
    "max-age=5",
    "max-age=9999999",
    "Private, max-age=300",
    "NO-STORE, max-age=300",
    "private, s-maxage=300",
    "max-age=0",
    "",
  ]),
  payload: Schema.Literals(["", "hello-blob", "0123456789abcdef"]),
});
type CacheCase = typeof CacheCaseSchema.Type;

function expectedKeepFor(status: number, cc: string): number | null {
  if (status !== 200) return null;
  const low = cc.toLowerCase();
  if (/\b(no-store|private)\b/.test(low)) return null;
  const sm = /\bs-maxage=(\d+)/.exec(low)?.[1];
  const ma = /\bmax-age=(\d+)/.exec(low)?.[1];
  const age = Number(sm ?? ma);
  if (!Number.isFinite(age) || age <= 0) return null;
  return Math.min(Math.max(age, 60), 7 * 86_400);
}

function makeMemoryKv() {
  const store = new Map<string, { value: ArrayBuffer; metadata: unknown; ttl: number }>();
  const kv: Kv = {
    async getWithMetadata<M>(key: string) {
      const e = store.get(key);
      return e ? { value: e.value, metadata: e.metadata as M } : { value: null, metadata: null };
    },
    async put(key, value, opts) {
      store.set(key, { value, metadata: opts.metadata, ttl: opts.expirationTtl });
    },
    async delete(key) {
      store.delete(key);
    },
  };
  return { kv, store };
}

defineOracle<CacheCase, CacheCase, { ttl: number | null; cached: boolean; blobSecondCached: boolean; r2Gets: number }>({
  id: "data.worker-edge-cache",
  owns: ["worker/kv-cache.ts", "worker/blobs.ts"],
  law: {
    id: "DATA.EDGE_CACHE_AND_R2_BLOBS",
    statement:
      "keepFor honors RFC 9111 case-insensitive directives and clamps TTL to [60, 604800]; kvCache skips ranges/oversized bodies/headers; blobsOf caches 0-byte and non-empty blobs in edge cache and retries only R2 10001/10043 faults.",
    authority: "worker/kv-cache.ts, worker/blobs.ts & RFC 9111 §5.2",
  },
  arbitrary: Arbitrary.schema(CacheCaseSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "case-insensitive-private-and-zero-byte-blob",
        history: { status: 200, cc: "Private, max-age=300", payload: "" },
      },
      {
        name: "case-insensitive-nostore-and-smaxage",
        history: { status: 200, cc: "NO-STORE, max-age=300", payload: "hello-blob" },
      },
      {
        name: "cacheable-uppercase-max-age-and-zero-byte-blob",
        history: { status: 200, cc: "PUBLIC, Max-Age=120", payload: "" },
      },
      {
        name: "smaxage-wins-over-maxage",
        history: { status: 200, cc: "public, S-MaxAge=90, max-age=300", payload: "hello-blob" },
      },
    ],
  },
  model: (plan) => {
    const ttl = expectedKeepFor(plan.status, plan.cc);
    return { ttl, cached: ttl !== null, blobSecondCached: true, r2Gets: 1 };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const res = new Response(plan.status === 304 ? null : plan.payload, {
          status: plan.status,
          headers: plan.cc ? { "Cache-Control": plan.cc, "Content-Type": "text/plain" } : {},
        });
        const ttl = keepFor(res);

        // kvCache put / match / range-miss / delete
        const { kv, store } = makeMemoryKv();
        const cache = kvCache(kv);
        const url = "https://erga.example/asset/item";
        await cache.put(url, res.clone());
        const hit = await cache.match(url);
        const cached = hit !== undefined;
        if (hit) {
          if ((await hit.text()) !== plan.payload) throw new Error("kvCache corrupted cached body");
          if ((await cache.match(new Request(url, { headers: { Range: "bytes=0-1" } }))) !== undefined) {
            throw new Error("kvCache must miss on Range requests");
          }
          const storedEntry = [...store.values()][0];
          if (storedEntry?.ttl !== ttl) throw new Error("kvCache stored wrong TTL");
          const deleted = await cache.delete(url);
          if (deleted !== true) throw new Error("kvCache.delete must return true");
          if ((await cache.match(url)) !== undefined) throw new Error("kvCache delete failed");
        }

        // blobsOf edge caching (including 0-byte blobs!) + R2 retry classification
        const { blobsOf, passes, patient } = await loadWorkerBlobs();
        const { kv: bKv } = makeMemoryKv();
        const bCache = kvCache(bKv);
        let r2Gets = 0;
        const payloadBytes = enc.encode(plan.payload);
        const bucket = {
          async head() {
            return { size: payloadBytes.length };
          },
          async get(_k: string, opts?: { range?: { offset: number; length: number } }) {
            r2Gets++;
            const slice = opts?.range ? payloadBytes.subarray(opts.range.offset, opts.range.offset + opts.range.length) : payloadBytes;
            return {
              size: payloadBytes.length,
              body: new ReadableStream<Uint8Array>({
                start(c) {
                  if (slice.length) c.enqueue(slice);
                  c.close();
                },
              }),
              arrayBuffer: async () => slice.slice().buffer,
            };
          },
          async put() {},
        };
        const bg: Promise<unknown>[] = [];
        const blobs = blobsOf({ FILES: bucket }, { cache: bCache, background: (p) => bg.push(p) })!;
        const hash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        const first = await blobs.get(hash);
        if (!first || first.size !== payloadBytes.length) throw new Error("blobsOf first get failed");
        const firstBuf = new Uint8Array(await new Response(first.body as BodyInit).arrayBuffer());
        if (firstBuf.length !== payloadBytes.length) throw new Error("blobsOf first body length mismatch");
        await Promise.all(bg.splice(0));

        const second = await blobs.get(hash);
        if (!second || second.size !== payloadBytes.length) throw new Error("blobsOf second get failed");
        const secondBuf = new Uint8Array(await new Response(second.body as BodyInit).arrayBuffer());
        if (secondBuf.length !== payloadBytes.length) throw new Error("blobsOf second body length mismatch");
        const r2GetsAfterSecond = r2Gets;

        // Edge cases on fixed run: oversized kvCache body/metadata, blobsOf(undefined), passes(), patient() retry, range cache hit
        if (plan.cc === "PUBLIC, Max-Age=120") {
          if (blobsOf({ FILES: undefined }) !== undefined) throw new Error("blobsOf must return undefined when FILES unbound");
          // Oversized body > 1 MiB skipped by kvCache
          const bigKv = makeMemoryKv();
          const bigCache = kvCache(bigKv.kv);
          await bigCache.put(
            "https://erga.example/big",
            new Response(new Uint8Array(1024 * 1024 + 1), { headers: { "Cache-Control": "public, max-age=300" } })
          );
          if (bigKv.store.size !== 0) throw new Error("kvCache must skip bodies > 1 MiB");
          // Oversized metadata (> 1024 bytes) skipped
          await bigCache.put(
            "https://erga.example/meta",
            new Response("ok", { headers: { "Cache-Control": "public, max-age=300", "X-Huge": "a".repeat(1100) } })
          );
          if (bigKv.store.size !== 0) throw new Error("kvCache must skip metadata > 1024 bytes");
          // Content-Length header > 1 MiB rejected early
          await bigCache.put(
            "https://erga.example/cl",
            new Response("short", { headers: { "Cache-Control": "public, max-age=300", "Content-Length": String(1024 * 1024 + 5) } })
          );
          if (bigKv.store.size !== 0) throw new Error("kvCache must skip responses declaring Content-Length > 1 MiB");

          // passes() transient vs permanent R2 error classification
          if (!passes(new Error("head: err (10001)")) || !passes(new Error("get: err (10043)"))) {
            throw new Error("passes() failed to classify 10001/10043 as retryable");
          }
          if (passes(new Error("put: checksum (10037)")) || passes("10001")) {
            throw new Error("passes() misclassified permanent error");
          }
          // patient() retry succeeds on 2nd attempt via TestClock
          let tries = 0;
          const resRetry = await Effect.runPromise(
            Effect.gen(function* () {
              const fib = yield* Effect.forkChild(
                Effect.result(
                  patient(async () => {
                    if (++tries === 1) throw new Error("get: busy (10043)");
                    return "ok";
                  })
                )
              );
              for (let exit = fib.pollUnsafe(); !exit; exit = fib.pollUnsafe()) {
                yield* Effect.promise(() => new Promise((r) => setImmediate(r)));
                if (fib.pollUnsafe()) break;
                yield* TestClock.adjust("250 millis");
              }
              return yield* fib.pollUnsafe()!;
            }).pipe(Effect.provide(TestClock.layer()))
          );
          if (resRetry._tag !== "Success" || resRetry.success !== "ok" || tries !== 2) {
            throw new Error("patient() retry invariant failed");
          }
          // Range cache hit vs missing Content-Length miss
          const rangeCache = {
            match: async () =>
              new Response("bc", {
                status: 206,
                headers: { "Content-Range": "bytes 1-2/5" },
              }),
            put: async () => {},
            delete: async () => true,
          };
          const rangeBlobs = blobsOf({ FILES: bucket }, { cache: rangeCache, background: () => {} })!;
          const rHit = await rangeBlobs.get(hash, { start: 1, end: 2 });
          if (!rHit?.cached || rHit.size !== 5) throw new Error("blobsOf range cache hit failed");
          // Cached 200 missing Content-Length must NOT falsely report size 0
          let fallbackGets = 0;
          const noClCache = {
            match: async () => new Response("abc", { status: 200 }),
            put: async (_k: string, r: Response) => void (await r.body?.cancel()),
            delete: async () => true,
          };
          const fallbackBucket = {
            ...bucket,
            async get() {
              fallbackGets++;
              return { size: 3, body: new Response("abc").body!, arrayBuffer: async () => enc.encode("abc").buffer };
            },
          };
          const noClBlobs = blobsOf({ FILES: fallbackBucket }, { cache: noClCache, background: () => {} })!;
          const fb = await noClBlobs.get(hash);
          if (fb?.cached || fallbackGets !== 1 || fb?.size !== 3) {
            throw new Error("blobsOf must fall back to R2 when cached 200 lacks Content-Length");
          }
          if ((await new Response(fb.body as BodyInit).text()) !== "abc") {
            throw new Error("blobsOf fallback body mismatch");
          }
          // head() & bytes() & put() & missing/uncached range paths
          if ((await blobs.head(hash))?.size !== payloadBytes.length) throw new Error("blobsOf.head mismatch");
          if ((await blobs.bytes(hash))?.length !== payloadBytes.length) throw new Error("blobsOf.bytes mismatch");
          await blobs.put(hash, payloadBytes, payloadBytes.length);
          const missingBucket = {
            head: async () => null,
            get: async () => null,
            put: async () => {},
          };
          const missingBlobs = blobsOf({ FILES: missingBucket })!;
          if (
            (await missingBlobs.head(hash)) !== null ||
            (await missingBlobs.get(hash)) !== null ||
            (await missingBlobs.bytes(hash)) !== null
          ) {
            throw new Error("blobsOf must return null on missing R2 object");
          }
          let gotRange: { offset: number; length: number } | undefined;
          const uncachedBucket = {
            head: async () => ({ size: 10 }),
            get: async (_k: string, o?: { range?: { offset: number; length: number } }) => {
              gotRange = o?.range;
              return { size: 10, body: new Response("234").body!, arrayBuffer: async () => enc.encode("234").buffer };
            },
            put: async () => {},
          };
          const uncachedBlobs = blobsOf({ FILES: uncachedBucket })!;
          const ranged = await uncachedBlobs.get(hash, { start: 2, end: 4 });
          if (
            !ranged ||
            ranged.cached ||
            ranged.range?.start !== 2 ||
            ranged.range?.end !== 4 ||
            gotRange?.offset !== 2 ||
            gotRange?.length !== 3
          ) {
            throw new Error("blobsOf uncached range get failed");
          }
          await new Response(ranged.body as BodyInit).arrayBuffer();
          // Exact MAX_BYTES (1 MiB) is accepted by kvCache
          const exactKv = makeMemoryKv();
          await kvCache(exactKv.kv).put(
            "https://erga.example/exact1m",
            new Response(new Uint8Array(1024 * 1024), {
              headers: { "Cache-Control": "public, max-age=300", "Content-Length": String(1024 * 1024) },
            })
          );
          if (exactKv.store.size !== 1) throw new Error("kvCache must accept exact 1 MiB body");
          // Corrupt kv entry with null metadata returns undefined
          const badMetaCache = kvCache({
            getWithMetadata: async () => ({ value: new ArrayBuffer(1), metadata: null }),
            put: async () => {},
            delete: async () => {},
          });
          if ((await badMetaCache.match("https://erga.example/x")) !== undefined) throw new Error("kvCache must miss on null metadata");
          await checkWorkerBlobsAndKvBoundaries({ blobsOf, passes });
        }

        observe("result", { ttl, cached, blobSecondCached: !!second.cached, r2Gets: r2GetsAfterSecond });
      },
    },
  ],
  check(_plan, trace, expected) {
    return differs("DATA.EDGE_CACHE_AND_R2_BLOBS", "result", trace.find((o) => o.checkpoint === "result")?.value, expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-caching-private-response",
      law: "DATA.EDGE_CACHE_AND_R2_BLOBS",
      history: "case-insensitive-private-and-zero-byte-blob",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "result" && typeof o.value === "object" && o.value !== null
            ? { ...o, value: { ...(o.value as Record<string, unknown>), ttl: 300, cached: true } }
            : o
        );
      },
    },
  ],
  determinism: true,
});
