// Boundary & protocol verification helpers for `dev/oracles/data/data-blobs-edge.oracle.test.ts`.
// Pure helper module (no defineOracle), covering RFC 9110 blob serving headers/errors,
// KV edge cache metadata/type boundaries, and R2 blob stream/range/cache-poisoning invariants.

import { Effect } from "effect";
import {
  BLOB_HEADER,
  BLOB_SIZE_HEADER,
  BlobStoreError,
  type BlobStore,
  blobPointer,
  refOf,
  serveBlob,
  storeBlob,
} from "../../../document/store/blobs.ts";
import { MemoryBlobs } from "../../../tests/helpers/memory-store.ts";
import { type EdgeCache, type Kv, kvCache } from "../../../worker/kv-cache.ts";

const enc = new TextEncoder();
const CACHE_MAX = 512 * 1024 * 1024;

function check(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`blobs-edge-checks: ${msg}`);
}

export async function checkBlobsServingBoundaries(): Promise<void> {
  // 1. BlobStoreError wrapping for both Error and non-Error throws in storeBlob and serveBlob.
  {
    const errStore: BlobStore = {
      head: async () => {
        throw new Error("r2-head-down");
      },
      get: async () => {
        throw "raw-get-failure";
      },
      bytes: async () => null,
      put: async () => {},
    };
    const e1 = await Effect.runPromise(Effect.flip(storeBlob(errStore, enc.encode("x"), 1)));
    check(e1 instanceof BlobStoreError && e1.message === "r2-head-down", "storeBlob must wrap Error into BlobStoreError with e.message");
    const ref = await Effect.runPromise(refOf(enc.encode("x"), 1));
    const e2 = await Effect.runPromise(
      Effect.flip(serveBlob(blobPointer(ref, "text/plain"), new Request("https://erga.test/b"), errStore))
    );
    check(
      e2 instanceof BlobStoreError && e2.message === "raw-get-failure",
      "serveBlob must wrap non-Error into BlobStoreError via String(e)"
    );
  }

  // 2. Accept-Ranges, Server-Timing (uncached vs 304 vs missing Content-Type vs semicolon Content-Type),
  //    undefined range passed to blobs.get when no Range header, and 404 Content-Type.
  {
    const store = new MemoryBlobs();
    const bytes = enc.encode("hello");
    const ref = await Effect.runPromise(storeBlob(store, bytes, 100));

    let seenRangeArg: unknown = "unset";
    const spyStore: BlobStore = {
      head: (h) => store.head(h),
      bytes: (h) => store.bytes(h),
      put: (h, d, s) => store.put(h, d, s),
      get: (h, r) => {
        seenRangeArg = r;
        return store.get(h, r);
      },
    };

    // Uncached 200 with Content-Type containing parameters (`; charset=utf-8`):
    // - Accept-Ranges === "bytes"
    // - Server-Timing uses uncached `"blob "` prefix and strips `; charset=utf-8` to `type text/plain`
    // - blobs.get receives `undefined` (NOT `null`) when no Range header is sent.
    const ptrSemi = blobPointer(ref, "text/plain; charset=utf-8");
    const res200 = await Effect.runPromise(serveBlob(ptrSemi, new Request("https://erga.test/s"), spyStore));
    check(res200 !== null && res200.status === 200, "expected 200 blob response");
    check(res200!.headers.get("Accept-Ranges") === "bytes", "200 response must set Accept-Ranges: bytes");
    check(seenRangeArg === undefined, "serveBlob must pass undefined (not null) to blobs.get when no Range header");
    const st200 = res200!.headers.get("Server-Timing") ?? "";
    check(st200 === `file;desc="blob bytes 0-4/5 type text/plain"`, `unexpected uncached 200 Server-Timing: ${st200}`);

    // Pointer missing Content-Type header falls back to application/octet-stream in Server-Timing.
    const ptrNoCt = new Response(null, {
      status: 200,
      headers: { [BLOB_HEADER]: ref.hash, [BLOB_SIZE_HEADER]: String(bytes.length) },
    });
    const resNoCt = await Effect.runPromise(serveBlob(ptrNoCt, new Request("https://erga.test/noct"), spyStore));
    check(
      resNoCt?.headers.get("Server-Timing") === `file;desc="blob bytes 0-4/5 type application/octet-stream"`,
      `missing Content-Type fallback failed: ${resNoCt?.headers.get("Server-Timing")}`
    );

    // 304 Not Modified includes `" not modified"` in Server-Timing and Accept-Ranges: bytes.
    const res304 = await Effect.runPromise(
      serveBlob(ptrSemi, new Request("https://erga.test/s", { headers: { "If-None-Match": `"${ref.hash}"` } }), spyStore)
    );
    check(
      res304 !== null &&
        res304.status === 304 &&
        res304.headers.get("Accept-Ranges") === "bytes" &&
        res304.headers.get("Server-Timing") === `file;desc="blob not modified type text/plain"`,
      `unexpected 304 headers: ${res304?.headers.get("Server-Timing")}`
    );

    // 404 Not Found carries exact text/plain; charset=utf-8 Content-Type.
    const res404 = await Effect.runPromise(serveBlob(ptrSemi, new Request("https://erga.test/miss"), null));
    check(
      res404 !== null && res404.status === 404 && res404.headers.get("Content-Type") === "text/plain; charset=utf-8",
      `unexpected 404 Content-Type: ${res404?.headers.get("Content-Type")}`
    );
  }
}

export type WorkerBlobsExports = {
  passes: (e: unknown) => boolean;
  blobsOf: (
    env: { FILES?: unknown },
    edge?: { cache: EdgeCache | null; background: (work: Promise<unknown>) => void }
  ) => BlobStore | undefined;
};

export async function checkWorkerBlobsAndKvBoundaries(mod: WorkerBlobsExports): Promise<void> {
  const { blobsOf, passes } = mod;
  const hash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

  // 1. kvCache: getWithMetadata must pass exact type "arrayBuffer", and metadata length boundary 1024 accepted vs 1025 rejected.
  {
    const seenTypes: string[] = [];
    const store = new Map<string, { value: ArrayBuffer; metadata: unknown; ttl: number }>();
    const spyKv: Kv = {
      async getWithMetadata<M>(key: string, type: "arrayBuffer") {
        seenTypes.push(type);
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
    const cache = kvCache(spyKv);
    await cache.match("https://erga.example/type-probe");
    check(seenTypes.length === 1 && seenTypes[0] === "arrayBuffer", "kvCache.match must request 'arrayBuffer' type from KV");

    // Compute exact header value length so JSON.stringify({ status: 200, headers: [...res.headers] }).length === 1024.
    const probe = new Response("ok", { headers: { "Cache-Control": "public, max-age=300", "X-Pad": "" } });
    const baseLen = JSON.stringify({ status: probe.status, headers: [...probe.headers] }).length;
    const pad1024 = "a".repeat(1024 - baseLen);
    const res1024 = new Response("ok", { headers: { "Cache-Control": "public, max-age=300", "X-Pad": pad1024 } });
    check(JSON.stringify({ status: res1024.status, headers: [...res1024.headers] }).length === 1024, "test setup must hit exact 1024");
    await cache.put("https://erga.example/meta-1024", res1024);
    check(store.size === 1, "kvCache must accept metadata of exact length 1024");

    const res1025 = new Response("ok", { headers: { "Cache-Control": "public, max-age=300", "X-Pad": `${pad1024}b` } });
    check(JSON.stringify({ status: res1025.status, headers: [...res1025.headers] }).length === 1025, "test setup must hit exact 1025");
    await cache.put("https://erga.example/meta-1025", res1025);
    check(store.size === 1, "kvCache must skip metadata of length 1025");
  }

  // 2. passes(): handles plain non-Error string AND Error with custom toString() overriding code.
  {
    check(passes("head: err (10001)") === true, "passes() must classify non-Error string ending in (10001) as transient");
    const customErr = new Error("head: err (10001)");
    customErr.toString = () => "custom-without-code";
    check(passes(customErr) === true, "passes() must read e.message for Error instances rather than String(e)");
  }

  // 3. blobsOf.put with ReadableStream uses FixedLengthStream (kills `if (data instanceof Uint8Array) -> if (true)`).
  {
    const g = globalThis as Record<string, unknown>;
    const prevFls = g.FixedLengthStream;
    let flsExpectedSize = -1;
    let flsReadable: ReadableStream<Uint8Array> | null = null;
    class StubFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
      constructor(size: number) {
        super();
        flsExpectedSize = size;
        flsReadable = this.readable;
      }
    }
    g.FixedLengthStream = StubFixedLengthStream;
    try {
      let putArg: unknown;
      let putSha: string | undefined;
      let putBytes: Uint8Array | null = null;
      const streamBucket = {
        head: async () => null,
        get: async () => null,
        put: async (_k: string, data: unknown, opts?: { sha256?: string }) => {
          putArg = data;
          putSha = opts?.sha256;
          if (data instanceof ReadableStream) {
            putBytes = new Uint8Array(await new Response(data).arrayBuffer());
          }
        },
      };
      const streamBlobs = blobsOf({ FILES: streamBucket })!;
      const payload = enc.encode("stream-payload");
      const src = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(payload);
          c.close();
        },
      });
      await streamBlobs.put(hash, src, payload.length);
      check(
        flsExpectedSize === payload.length &&
          putArg === flsReadable &&
          putSha === hash &&
          putBytes !== null &&
          new TextDecoder().decode(putBytes) === "stream-payload",
        "blobsOf.put(stream) must pipe through FixedLengthStream(size) into R2 with sha256"
      );
    } finally {
      if (prevFls === undefined) delete g.FixedLengthStream;
      else g.FixedLengthStream = prevFls;
    }
  }

  // 4. blobsOf.get cache interactions:
  //    - Range cache match passes Range header on Request, returns `range` property on hit
  //    - Whole cache hit omits `range` property completely
  //    - Negative Content-Length (`-5`) in cached 200 is rejected (kills `Number.isFinite(total) && total >= 0` -> `||`)
  //    - Range miss with cache + background NEVER poisons whole-blob cache (kills `!range && cache` -> `!range || cache`)
  //    - Whole get with cache=null + background NEVER calls background (kills `!range && cache && background` -> `||`)
  //    - Exact CACHE_MAX (512 MiB) IS cached (kills `o.size <= CACHE_MAX` -> `<`), CACHE_MAX + 1 is NOT cached
  //    - Cache-fill Response carries exact Content-Type: application/octet-stream
  //    - Uncached whole get omits `range` property completely
  {
    const baseBucket = {
      head: async () => ({ size: 5 }),
      get: async (_k: string, o?: { range?: { offset: number; length: number } }) => {
        const s = o?.range ? "bc" : "abcde";
        return { size: 5, body: new Response(s).body!, arrayBuffer: async () => enc.encode(s).buffer };
      },
      put: async () => {},
    };

    // 4a. Range cache match sends Range header and returns `range` on BlobBody; whole cache hit has no `range` key.
    let seenRangeHdr: string | null = null;
    const rangeCache: EdgeCache = {
      match: async (req) => {
        if (req instanceof Request) seenRangeHdr = req.headers.get("range");
        if (seenRangeHdr) return new Response("bc", { status: 206, headers: { "Content-Range": "bytes 1-2/5" } });
        return new Response("abcde", { status: 200, headers: { "Content-Length": "5" } });
      },
      put: async () => {},
      delete: async () => true,
    };
    const rcBlobs = blobsOf({ FILES: baseBucket }, { cache: rangeCache, background: () => {} })!;
    const rHit = await rcBlobs.get(hash, { start: 1, end: 2 });
    check(
      seenRangeHdr === "bytes=1-2" && rHit !== null && rHit.cached === true && rHit.range?.start === 1 && rHit.range?.end === 2,
      "blobsOf ranged cache match must send Range header and preserve range on BlobBody"
    );
    await new Response(rHit!.body as BodyInit).arrayBuffer();

    const wHit = await rcBlobs.get(hash);
    check(
      wHit !== null && wHit.cached === true && !Object.hasOwn(wHit, "range"),
      "blobsOf whole-blob cache hit must not include range property"
    );
    await new Response(wHit!.body as BodyInit).arrayBuffer();

    // 4b. Negative Content-Length (`-5`) in cached 200 must miss and fall back to R2.
    let negFallback = 0;
    const negCache: EdgeCache = {
      match: async () => new Response("bad", { status: 200, headers: { "Content-Length": "-5" } }),
      put: async (_k, r) => void (await r.body?.cancel()),
      delete: async () => true,
    };
    const negBlobs = blobsOf(
      {
        FILES: {
          ...baseBucket,
          get: async () => {
            negFallback++;
            return { size: 5, body: new Response("abcde").body!, arrayBuffer: async () => enc.encode("abcde").buffer };
          },
        },
      },
      { cache: negCache, background: () => {} }
    )!;
    const negRes = await negBlobs.get(hash);
    check(
      negRes !== null && !negRes.cached && negRes.size === 5 && negFallback === 1,
      "cached negative Content-Length must fall back to R2"
    );
    await new Response(negRes!.body as BodyInit).arrayBuffer();

    // 4c. Range cache MISS with cache + background must NOT call cache.put or background (no partial-range cache poisoning!).
    let poisonPuts = 0;
    let poisonBg = 0;
    const missCache: EdgeCache = {
      match: async () => undefined,
      put: async (_k, r) => {
        poisonPuts++;
        await r.body?.cancel();
      },
      delete: async () => true,
    };
    const missBlobs = blobsOf(
      { FILES: baseBucket },
      {
        cache: missCache,
        background: (p) => {
          poisonBg++;
          void p;
        },
      }
    )!;
    const rangedMiss = await missBlobs.get(hash, { start: 1, end: 2 });
    check(
      rangedMiss !== null && poisonPuts === 0 && poisonBg === 0 && rangedMiss.range?.start === 1 && rangedMiss.range?.end === 2,
      "ranged R2 fetch must never populate whole-blob edge cache"
    );
    await new Response(rangedMiss!.body as BodyInit).arrayBuffer();

    // 4d. cache=null with background provided must NOT call background or throw, and whole result must omit `range`.
    let nullCacheBg = 0;
    const nullCacheBlobs = blobsOf(
      { FILES: baseBucket },
      {
        cache: null,
        background: (p) => {
          nullCacheBg++;
          void p;
        },
      }
    )!;
    const ncWhole = await nullCacheBlobs.get(hash);
    check(
      ncWhole !== null && nullCacheBg === 0 && !Object.hasOwn(ncWhole, "range"),
      "blobsOf with cache:null must skip background caching and omit range on whole get"
    );
    await new Response(ncWhole!.body as BodyInit).arrayBuffer();

    // 4e. Exact CACHE_MAX (512 MiB) IS cached with exact Content-Type: application/octet-stream; CACHE_MAX + 1 is NOT cached.
    const cachedHeaders: { ct: string | null; cl: string | null; cc: string | null }[] = [];
    const bgWork: Promise<unknown>[] = [];
    const spyCache: EdgeCache = {
      match: async () => undefined,
      put: async (_k, r) => {
        cachedHeaders.push({
          ct: r.headers.get("content-type"),
          cl: r.headers.get("content-length"),
          cc: r.headers.get("cache-control"),
        });
        await r.body?.cancel();
      },
      delete: async () => true,
    };
    let nextReportedSize = CACHE_MAX;
    const sizeBucket = {
      head: async () => ({ size: nextReportedSize }),
      get: async () => ({ size: nextReportedSize, body: new Response("x").body!, arrayBuffer: async () => enc.encode("x").buffer }),
      put: async () => {},
    };
    const sizeBlobs = blobsOf({ FILES: sizeBucket }, { cache: spyCache, background: (p) => bgWork.push(p) })!;

    const atMax = await sizeBlobs.get(hash);
    await new Response(atMax!.body as BodyInit).arrayBuffer();
    await Promise.all(bgWork.splice(0));
    check(
      cachedHeaders.length === 1 &&
        cachedHeaders[0]!.ct === "application/octet-stream" &&
        cachedHeaders[0]!.cl === String(CACHE_MAX) &&
        cachedHeaders[0]!.cc === "public, max-age=31536000, immutable",
      "blobsOf must cache exact CACHE_MAX blob with application/octet-stream header"
    );

    nextReportedSize = CACHE_MAX + 1;
    const overMax = await sizeBlobs.get(hash);
    await new Response(overMax!.body as BodyInit).arrayBuffer();
    await Promise.all(bgWork.splice(0));
    check(cachedHeaders.length === 1, "blobsOf must skip caching blobs larger than CACHE_MAX");
  }
}
