// Protocol oracle for document/api/uploads.ts:
//   - max_file_mb & max_project_gb exact boundaries (size == limit passes, size == limit + 1 fails), replacement subtracting
//     old sizeOf (text, blob, and raw-storage files, proving +1 over old size fails 413), megabytes formatting (5.5 MB / 10 MB / 1.00 GB).
//   - write() variants: missing doc (NoSuchDocument), exact TEXT_MAX vs TEXT_MAX+1 for Uint8Array & BlobRef,
//     non-UTF8 BlobRef reusing real store size, unknown BlobRef without writer / zero size, remove existing vs missing,
//     immediate flush to storage, clean write omitting problems vs syntax problem with column, disk single-file & no-blobs paths.
//   - Large (>TEXT_MAX) two-step PUT /api/blobs/<hash> streaming arrival (pre-refused 403 before read, wrong hash 400,
//     existing size mismatch 400, existing dedup 200, fresh counted stream 200 omitting refused/partial, index 409, no-wait 404).
//   - PUT /api/files/<path> (0-byte file, exact TEXT_MAX text, valid uppercase x-erga-sha256 large streaming, large dedup & size mismatch,
//     large index 409, over-BUFFER_MAX without hash 400, missing doc 404, negative length 411, viewer 403, bad path 400, syntax problems).
//   - putFile() via /api/operations/write (text <=TEXT_MAX, text >TEXT_MAX as blob, binary replace, index.html binary fail, limit fail, no-blobs).
// Imported by dev/oracles/room/host-uploads-laws.ts.

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { DocumentHost } from "../../../document/api/host.ts";
import type { DocumentDeps, DocumentDirectory } from "../../../document/life/document.ts";
import { TEXT_MAX } from "../../../document/model/content.ts";
import { type BlobRef } from "../../../document/store/blobs.ts";
import { KEYS } from "../../../document/store/storage.ts";
import { sha256Hex } from "../../../shared/bytes.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { defineOracle, pass, violation } from "../index.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const EXACT_MAX_TXT = new Uint8Array(TEXT_MAX).fill(0x61); // 'a' * TEXT_MAX
const EXACT_MAX_HASH = await sha256Hex(EXACT_MAX_TXT);
const LARGE_A = new Uint8Array(TEXT_MAX + 32).fill(0x41);
const LARGE_A_HASH = await sha256Hex(LARGE_A);
const LARGE_B = new Uint8Array(TEXT_MAX + 48).fill(0x42);
const LARGE_B_HASH = await sha256Hex(LARGE_B);

function makeDeps(
  storage: MemoryStorage,
  blobs: MemoryBlobs | undefined,
  opts: {
    maxFileMb?: number;
    maxProjectGb?: number;
    perms?: { login: string; role: "owner" | "editor" | "viewer" }[];
    diskStorage?: MemoryStorage;
  } = {}
): DocumentDeps {
  const row = {
    id: "doc1",
    owner: "ada",
    title: "Doc",
    slug: "doc",
    titleSet: false,
    slugSet: false,
    created: 1,
    modified: null,
    expires: null,
  };
  const perms = opts.perms ?? [
    { login: "ada", role: "owner" },
    { login: "bo", role: "viewer" },
  ];
  const directory: DocumentDirectory = {
    get: async () => row,
    rename: async () => ({ doc: row }),
    add: async () => ({ doc: row }),
    edited: async () => ({ doc: row, renamed: false }),
    setPages: async () => {},
    setExpires: async () => {},
    keep: async () => {},
    remove: async () => {},
    decide: async (who, doc, list) =>
      who ? (list.find((p) => p.login === who.login)?.role ?? (who.login === doc.owner ? "owner" : null)) : null,
    permissions: async () => perms,
    activity: { add: async () => {}, mergeFellBack: async () => {} },
    config: {
      get: async (k) => (k === "max_file_mb" ? (opts.maxFileMb ?? 100) : k === "max_project_gb" ? (opts.maxProjectGb ?? 5) : null),
    },
  };
  return {
    storage,
    reanchor: () => {},
    blobs,
    directory,
    tabs: { count: () => 0, closeAll: () => {} },
    sandbox: async () => ({}),
    ...(opts.diskStorage ? { disk: { storage: () => opts.diskStorage! } } : {}),
    descriptionKey: async () => "",
    sites: { forget: async () => {} },
    timing: { idleMs: 60_000, maxMs: 300_000, writeDelay: 60_000, fileDelay: 60_000 },
    background: () => {},
    log: () => {},
  };
}

type UploadsProtoScenario = "limitsQuotaAndReplacement" | "writeVariantsDiskNoBlobsAndSyntax" | "largeArriveStreamingAndPutFile";

defineOracle<{ scenario: UploadsProtoScenario }, { scenario: UploadsProtoScenario }, null>({
  id: "room.uploads-protocol",
  owns: ["document/api/uploads.ts"],
  law: {
    id: "room.uploads-protocol.law",
    statement:
      "Uploads enforces exact max_file_mb and max_project_gb boundaries (subtracting exact replaced file size), classifies text vs blob at the TEXT_MAX boundary, verifies BlobRef store size, refuses unauthorized/mismatched large streaming arrivals before reading, enforces disk & no-blobs constraints, and validates PUT /api/files and putFile.",
    authority: "document/api/uploads.ts",
  },
  histories: {
    fixed: [
      { name: "limits-quota-and-replacement", history: { scenario: "limitsQuotaAndReplacement" } },
      { name: "write-variants-disk-no-blobs-and-syntax", history: { scenario: "writeVariantsDiskNoBlobsAndSyntax" } },
      { name: "large-arrive-streaming-and-put-file", history: { scenario: "largeArriveStreamingAndPutFile" } },
    ],
  },
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const adaHdrs = {
          [DOC_HEADERS.who]: JSON.stringify({ login: "ada" }),
          [DOC_HEADERS.person]: JSON.stringify({ id: "ada", name: "Ada" }),
        };
        const boHdrs = {
          [DOC_HEADERS.who]: JSON.stringify({ login: "bo" }),
          [DOC_HEADERS.person]: JSON.stringify({ id: "bo", name: "Bo" }),
        };
        const ok = (cond: boolean, detail: string) => observe("check", { ok: cond, detail: cond ? "ok" : detail });

        if (plan.scenario == "limitsQuotaAndReplacement") {
          // maxFileMb = 0.0001 (100 bytes), maxProjectGb = 0.00000018 (180 bytes).
          const storage = new MemoryStorage();
          const blobs = new MemoryBlobs();
          const host = new DocumentHost(makeDeps(storage, blobs, { maxFileMb: 0.0001, maxProjectGb: 0.00000018 }));
          await Effect.runPromise(
            host.create("ada", "doc1", { "index.html": "1234567890", "bin.dat": new Uint8Array(70).fill(7) }, "index.html", {
              expires: null,
            })
          );
          // Existing used = 10 + 70 = 80 bytes; quota = 180 -> 100 bytes free.
          // 1. Exact max_file_mb boundary: 101 fails 413, exact 100 succeeds (fills quota to 180/180)!
          const overFile = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/f1.txt", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": "101" },
                body: "a".repeat(101),
              })
            )
          );
          const overFileJson = (await overFile.json()) as { error: string };
          const exactFileMax = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/f1.txt", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": "100" },
                body: "a".repeat(100),
              })
            )
          );
          const exactFileMaxJson = (await exactFileMax.json()) as { ok: boolean; kind: string; replaced: boolean; hash?: string };

          // 2. Quota full (180/180): +1 new byte fails 413; replacing f1.txt (100B) with 100B passes,
          //    replacing bin.dat (70B) with 70B passes, AND replacing bin.dat (70B) with 71B FAILS 413 (kills sizeOf -> undefined/0)!
          //    Also shrink f1.txt to 80B, fill 20B with f2.txt (180/180), then replacing f1.txt (80B) with 81B FAILS 413 (kills text sizeOf -> undefined)!
          const overProj = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/extra.txt", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": "1" },
                body: "z",
              })
            )
          );
          const overProjJson = (await overProj.json()) as { error: string };
          const replaceBlobOk = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/bin.dat", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": "70" },
                body: new Uint8Array(70).fill(9),
              })
            )
          );
          const replaceBlobJson = (await replaceBlobOk.json()) as { ok: boolean; kind: string; hash?: string; replaced: boolean };
          const replaceBlobOver = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/bin.dat", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": "71" },
                body: new Uint8Array(71).fill(9),
              })
            )
          );
          await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/f1.txt", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": "80" },
                body: "b".repeat(80),
              })
            )
          );
          await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/f2.txt", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": "20" },
                body: "c".repeat(20),
              })
            )
          );
          const replaceTextOk = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/f1.txt", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": "80" },
                body: "d".repeat(80),
              })
            )
          );
          const replaceTextJson = (await replaceTextOk.json()) as { ok: boolean; replaced: boolean };
          const replaceTextOver = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/f1.txt", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": "81" },
                body: "e".repeat(81),
              })
            )
          );
          // 0-byte upload succeeds (kills size < 0 -> size <= 0).
          const zeroBytePut = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/empty.txt", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": "0" },
                body: "",
              })
            )
          );

          // 3. No-blobs raw-storage replacement checks sizeOf fallback to storage.get(FILE + path).
          const rawStorage = new MemoryStorage();
          const rawHost = new DocumentHost(makeDeps(rawStorage, undefined, { maxFileMb: 0.0001, maxProjectGb: 0.00000005 }));
          await Effect.runPromise(
            rawHost.create("ada", "doc1", { "index.html": "1234567890", "raw.bin": new Uint8Array(40).fill(5) }, "index.html", {
              expires: null,
            })
          );
          const rawReplaceOk = await Effect.runPromise(
            rawHost.handle(
              new Request("https://example.com/api/files/raw.bin", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": "40" },
                body: new Uint8Array(40).fill(6),
              })
            )
          );
          const rawReplaceOver = await Effect.runPromise(
            rawHost.handle(
              new Request("https://example.com/api/files/raw.bin", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": "90" },
                body: new Uint8Array(90).fill(6),
              })
            )
          );

          // 4. write() limit metadata + megabytes() boundaries: 5.5 MB (< 10 MB -> 1 decimal), 10 MB (exact 10 MB -> 0 decimals), 1.00 GB (exact GB).
          const waitOverProj = await Effect.runPromise(
            host.write(
              { "new.bin": { hash: "a".repeat(64), size: 10, at: 1 } },
              [],
              { login: "ada" },
              { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
            )
          );
          const fmtHost = new DocumentHost(makeDeps(new MemoryStorage(), new MemoryBlobs(), { maxFileMb: 5, maxProjectGb: 1 }));
          await Effect.runPromise(fmtHost.create("ada", "doc1", { "index.html": "<p>ok</p>" }, "index.html", { expires: null }));
          const fmt55Mb = await Effect.runPromise(
            fmtHost.write(
              { "m5.bin": { hash: "b".repeat(64), size: 5_500_000, at: 1 } },
              [],
              { login: "ada" },
              { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
            )
          );
          const fmt10Mb = await Effect.runPromise(
            fmtHost.write(
              { "m10.bin": { hash: "c".repeat(64), size: 10_000_000, at: 1 } },
              [],
              { login: "ada" },
              { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
            )
          );
          const fmt1Gb = await Effect.runPromise(
            fmtHost.write(
              { "g1.bin": { hash: "d".repeat(64), size: 1_000_000_000, at: 1 } },
              [],
              { login: "ada" },
              { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
            )
          );

          ok(
            overFile.status == 413 &&
              overFileJson.error.includes("max_file_mb") &&
              exactFileMax.status == 200 &&
              exactFileMaxJson.ok === true &&
              exactFileMaxJson.kind == "text" &&
              exactFileMaxJson.replaced === false &&
              !("hash" in exactFileMaxJson) &&
              !("problems" in exactFileMaxJson) &&
              !("partial" in exactFileMaxJson) &&
              overProj.status == 413 &&
              overProjJson.error.includes("max_project_gb") &&
              replaceBlobOk.status == 200 &&
              replaceBlobJson.kind == "file" &&
              typeof replaceBlobJson.hash == "string" &&
              replaceBlobJson.replaced === true &&
              replaceBlobOver.status == 413 &&
              replaceTextOk.status == 200 &&
              replaceTextJson.replaced === true &&
              replaceTextOver.status == 413 &&
              zeroBytePut.status == 200 &&
              rawReplaceOk.status == 200 &&
              rawReplaceOver.status == 413 &&
              waitOverProj.refused[0]?.limit?.setting == "max_project_gb" &&
              waitOverProj.refused[0]?.limit?.used == 180 &&
              fmt55Mb.refused[0]?.why.includes("5.5 MB") === true &&
              fmt10Mb.refused[0]?.why.includes("10 MB") === true &&
              fmt1Gb.refused[0]?.why.includes("1.00 GB") === true,
            `limits failed: of=${overFile.status} ef=${exactFileMax.status} op=${overProj.status} rbo=${replaceBlobOver.status} rto=${replaceTextOver.status} zb=${zeroBytePut.status} raw=${rawReplaceOk.status}/${rawReplaceOver.status}`
          );
        } else if (plan.scenario == "writeVariantsDiskNoBlobsAndSyntax") {
          // 1. write() on missing doc fails with NoSuchDocument.
          const missingHost = new DocumentHost(makeDeps(new MemoryStorage(), new MemoryBlobs()));
          const missExit = await Effect.runPromiseExit(missingHost.write({ "a.txt": "x" }, []));
          const missingFailed = Exit.isFailure(missExit) && String(missExit.cause).includes("NoSuchDocument");

          // 2. Exact TEXT_MAX vs TEXT_MAX+1 classification for both Uint8Array and existing BlobRef,
          //    non-UTF8 BlobRef real store size, remove existing vs missing, flush verification, clean no-problems vs broken with column.
          const storage = new MemoryStorage();
          const blobs = new MemoryBlobs();
          const binBytes = new Uint8Array([0xff, 0xfe, 0x00, 0x01]);
          const binHash = await sha256Hex(binBytes);
          await blobs.put(EXACT_MAX_HASH, EXACT_MAX_TXT, EXACT_MAX_TXT.length);
          await blobs.put(LARGE_A_HASH, LARGE_A, LARGE_A.length);
          await blobs.put(binHash, binBytes, binBytes.length);

          const host = new DocumentHost(makeDeps(storage, blobs));
          await Effect.runPromise(
            host.create("ada", "doc1", { "index.html": "<p>ok</p>", "del.txt": "bye" }, "index.html", { expires: null })
          );
          const cleanRes = await Effect.runPromise(
            host.write({ "clean.js": "export const a = 1;\n" }, ["del.txt", "no-such.txt"], { login: "ada" })
          );
          // Must flush immediately to storage!
          const flushedClean = await storage.get<Uint8Array>(KEYS.file + "clean.js");
          const res = await Effect.runPromise(
            host.write(
              {
                // Exact TEXT_MAX Uint8Array -> promoted to text; TEXT_MAX + 1 Uint8Array -> stored as blob!
                "u-max.txt": EXACT_MAX_TXT,
                "u-over.txt": LARGE_A,
                // Exact TEXT_MAX BlobRef -> promoted to text; TEXT_MAX + 1 BlobRef -> kept as blob!
                "b-max.txt": { hash: EXACT_MAX_HASH, size: 999999, at: 1 },
                "b-over.txt": { hash: LARGE_A_HASH, size: LARGE_A.length, at: 1 },
                // Non-UTF8 BlobRef -> kept as blob with store's real size (4, not 999999).
                "bad-utf8.txt": { hash: binHash, size: 999999, at: 1 },
                // Unknown BlobRef without writer -> refused; index.html binary & remove -> refused.
                "no-writer.bin": { hash: "e".repeat(64), size: 10, at: 1 },
                "index.html": new Uint8Array([0xff, 0x00]),
                "broken.js": "function f( { \n",
              },
              ["index.html"],
              { login: "ada" }
            )
          );
          const badUtf8Ref = await storage.get<BlobRef>(KEYS.ref + "bad-utf8.txt");
          const uOverRef = await storage.get<BlobRef>(KEYS.ref + "u-over.txt");
          const bOverRef = await storage.get<BlobRef>(KEYS.ref + "b-over.txt");
          const zeroSizeWait = await Effect.runPromise(
            host.write(
              { "zero.bin": { hash: "f".repeat(64), size: 0, at: 1 } },
              [],
              { login: "ada" },
              { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
            )
          );
          const blobRefsOk =
            !("problems" in cleanRes) &&
            cleanRes.removed.length == 1 &&
            cleanRes.removed[0] == "del.txt" &&
            flushedClean != null &&
            (await host.roomText("u-max.txt"))?.length == TEXT_MAX &&
            (await host.roomText("u-over.txt")) == null &&
            uOverRef?.hash == LARGE_A_HASH &&
            (await host.roomText("b-max.txt"))?.length == TEXT_MAX &&
            (await host.roomText("b-over.txt")) == null &&
            bOverRef?.hash == LARGE_A_HASH &&
            badUtf8Ref?.size == 4 &&
            res.refused.some((r) => r.path == "no-writer.bin" && r.why.includes("keeps no file")) &&
            res.refused.some((r) => r.path == "index.html" && r.why.includes("document's page")) &&
            (res.problems?.some((p) => p.path == "broken.js" && typeof p.column == "number") ?? false) &&
            zeroSizeWait.refused.some((r) => r.path == "zero.bin" && r.why.includes("give its size"));

          // 3. Disk single-file doc (`only: true`) & folder disk doc.
          const diskFiles = new MemoryStorage();
          await diskFiles.put(KEYS.file + "index.html", enc("<h1>Disk</h1>"));
          const diskHost = new DocumentHost(makeDeps(new MemoryStorage(), undefined, { diskStorage: diskFiles }));
          await Effect.runPromise(diskHost.link("ada", "doc1", "index.html", { path: "/tmp/d", slug: "d", only: true }));
          const diskRes = await Effect.runPromise(
            diskHost.write({ "other.html": "<p>no</p>", "index.html": new Uint8Array([0xff, 0x00]) }, ["other.html"], { login: "ada" })
          );
          const diskFolderFiles = new MemoryStorage();
          await diskFolderFiles.put(KEYS.file + "index.html", enc("<h1>Dir</h1>"));
          const diskDirHost = new DocumentHost(makeDeps(new MemoryStorage(), undefined, { diskStorage: diskFolderFiles }));
          await Effect.runPromise(diskDirHost.link("ada", "doc1", "index.html", { path: "/tmp/dir", slug: "dir" }));
          const diskDirRes = await Effect.runPromise(
            diskDirHost.write({ "img.png": new Uint8Array([1, 2, 3]) }, ["img.png"], { login: "ada" })
          );
          const diskOk =
            diskRes.refused.some((r) => r.path == "other.html" && r.why.includes("single file")) &&
            diskRes.refused.some((r) => r.path == "index.html" && r.why.includes("not UTF-8")) &&
            diskRes.refused.some((r) => r.why.includes("aren't deleted this way")) &&
            diskDirRes.refused.some((r) => r.path == "img.png" && r.why.includes("takes only text files"));

          // 4. Non-disk doc WITHOUT blob store: stores raw Uint8Array in FILE + path, refuses non-UTF8 text path, refuses BlobRef;
          //    and putFile via /api/operations/write works for binary without blobs too.
          const noBlobStorage = new MemoryStorage();
          const noBlobHost = new DocumentHost(makeDeps(noBlobStorage, undefined));
          await Effect.runPromise(noBlobHost.create("ada", "doc1", { "index.html": "<p>ok</p>" }, "index.html", { expires: null }));
          const noBlobRes = await Effect.runPromise(
            noBlobHost.write(
              {
                "pic.png": new Uint8Array([1, 2, 3]),
                "bad.txt": new Uint8Array([0xff, 0xfe]),
                "ref.bin": { hash: "1".repeat(64), size: 5, at: 1 },
              },
              [],
              { login: "ada" }
            )
          );
          const noBlobOp = await Effect.runPromise(
            noBlobHost.handle(
              new Request("https://example.com/api/operations/write", {
                method: "POST",
                headers: { ...adaHdrs, "content-type": "application/json" },
                body: JSON.stringify({ path: "op.png", content_base64: btoa("raw-png") }),
              })
            )
          );
          const storedRaw = await noBlobStorage.get<Uint8Array>(KEYS.file + "pic.png");
          const storedOpRaw = await noBlobStorage.get<Uint8Array>(KEYS.file + "op.png");
          const noBlobsOk =
            noBlobRes.written.includes("pic.png") &&
            storedRaw?.length == 3 &&
            noBlobRes.refused.some((r) => r.path == "bad.txt" && r.why.includes("not UTF-8")) &&
            noBlobRes.refused.some((r) => r.path == "ref.bin") &&
            noBlobOp.status == 200 &&
            storedOpRaw?.length == 7;

          ok(
            missingFailed && blobRefsOk && diskOk && noBlobsOk,
            `write variants failed: miss=${missingFailed} blob=${blobRefsOk} disk=${diskOk} nb=${noBlobsOk}`
          );
        } else {
          // largeArriveStreamingAndPutFile
          const storage = new MemoryStorage();
          const blobs = new MemoryBlobs();
          let perms: { login: string; role: "owner" | "editor" | "viewer" }[] = [
            { login: "ada", role: "owner" },
            { login: "bo", role: "editor" },
          ];
          const deps = makeDeps(storage, blobs, { perms });
          const dir = deps.directory;
          deps.directory = { ...dir, permissions: async () => perms };
          const host = new DocumentHost(deps);
          await Effect.runPromise(host.create("ada", "doc1", { "index.html": "<p>ok</p>" }, "index.html", { expires: null }));

          // 1. Pre-refused arrival (writer demoted BEFORE PUT /api/blobs/<hash>) fails 403 WITHOUT reading body!
          await Effect.runPromise(
            host.write(
              { "bo.bin": { hash: LARGE_A_HASH, size: LARGE_A.length, at: 1 } },
              [],
              { login: "bo" },
              { who: { login: "bo" }, name: "Bo", origin: "https://example.com" }
            )
          );
          perms = [
            { login: "ada", role: "owner" },
            { login: "bo", role: "viewer" },
          ];
          await Effect.runPromise(host.setPermissions(perms));
          let pulled = 0;
          const preRefusedRes = await Effect.runPromise(
            host.handle(
              new Request(`https://example.com/api/blobs/${LARGE_A_HASH}`, {
                method: "PUT",
                headers: { "content-length": String(LARGE_A.length) },
                body: new ReadableStream(
                  {
                    pull(c) {
                      pulled++;
                      c.enqueue(LARGE_A);
                      c.close();
                    },
                  },
                  { highWaterMark: 0 }
                ),
              })
            )
          );
          // Truncated stream of zero bytes MUST be rejected even when sha256 matches zero-padded buffer (kills exactly() n==size -> out)!
          const fourZeros = new Uint8Array(4);
          const fourZerosHash = await sha256Hex(fourZeros);
          await Effect.runPromise(
            host.write(
              { "zeros.bin": { hash: fourZerosHash, size: 4, at: 1 } },
              [],
              { login: "ada" },
              { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
            )
          );
          const truncatedZeros = await Effect.runPromise(
            host.handle(
              new Request(`https://example.com/api/blobs/${fourZerosHash}`, {
                method: "PUT",
                headers: { "content-length": "4" },
                body: new Uint8Array(0),
              })
            )
          );
          const preRefusedNoRead =
            preRefusedRes.status == 403 &&
            pulled == 0 &&
            preRefusedRes.headers.get("cache-control") == "no-store" &&
            truncatedZeros.status == 400;

          // 2. Large (>TEXT_MAX) arrival: wrong bytes 400, fresh streaming 200 (omitting refused/partial),
          //    pre-existing blob mismatch 400 & dedup 200, index.html 409, subsequent no-wait 404.
          await Effect.runPromise(
            host.write(
              { "bigA.bin": { hash: LARGE_A_HASH, size: LARGE_A.length, at: 1 } },
              [],
              { login: "ada" },
              { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
            )
          );
          const wrongLarge = await Effect.runPromise(
            host.handle(
              new Request(`https://example.com/api/blobs/${LARGE_A_HASH}`, {
                method: "PUT",
                headers: { "content-length": String(LARGE_A.length) },
                body: new Uint8Array(LARGE_A.length).fill(0x99),
              })
            )
          );
          const goodLarge = await Effect.runPromise(
            host.handle(
              new Request(`https://example.com/api/blobs/${LARGE_A_HASH}`, {
                method: "PUT",
                headers: { "content-length": String(LARGE_A.length) },
                body: LARGE_A,
              })
            )
          );
          const goodLargeJson = (await goodLarge.json()) as {
            ok: boolean;
            written?: string[];
            refused?: { path: string; why: string }[];
            partial?: unknown;
          };
          const noWait404 = await Effect.runPromise(
            host.handle(
              new Request(`https://example.com/api/blobs/${LARGE_A_HASH}`, {
                method: "PUT",
                headers: { "content-length": String(LARGE_A.length) },
                body: LARGE_A,
              })
            )
          );

          await blobs.put(LARGE_B_HASH, LARGE_B, LARGE_B.length);
          const until = Date.now() + 60_000;
          await storage.put(KEYS.wait + "dedupB.bin", {
            hash: LARGE_B_HASH,
            size: LARGE_B.length,
            who: { login: "ada" },
            name: "Ada",
            origin: "https://example.com",
            until,
          });
          await storage.put(KEYS.wait + "badSizeB.bin", {
            hash: LARGE_B_HASH,
            size: LARGE_B.length + 1,
            who: { login: "ada" },
            name: "Ada",
            origin: "https://example.com",
            until,
          });
          const mismatchExistArrive = await Effect.runPromise(
            host.handle(
              new Request(`https://example.com/api/blobs/${LARGE_B_HASH}`, {
                method: "PUT",
                headers: { "content-length": String(LARGE_B.length + 1) },
                body: new Uint8Array(1),
              })
            )
          );
          const dedupExistArrive = await Effect.runPromise(
            host.handle(
              new Request(`https://example.com/api/blobs/${LARGE_B_HASH}`, {
                method: "PUT",
                headers: { "content-length": String(LARGE_B.length) },
                body: new Uint8Array(1),
              })
            )
          );
          const dedupExistJson = (await dedupExistArrive.json()) as { ok: boolean; written?: string[]; refused?: unknown };
          // Also run a completely clean arrival with no competing refused wait to verify `refused` is omitted when empty.
          const cleanLarge = new Uint8Array(TEXT_MAX + 16).fill(0x44);
          const cleanLargeHash = await sha256Hex(cleanLarge);
          await Effect.runPromise(
            host.write(
              { "cleanLarge.bin": { hash: cleanLargeHash, size: cleanLarge.length, at: 1 } },
              [],
              { login: "ada" },
              { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
            )
          );
          const cleanArrive = await Effect.runPromise(
            host.handle(
              new Request(`https://example.com/api/blobs/${cleanLargeHash}`, {
                method: "PUT",
                headers: { "content-length": String(cleanLarge.length) },
                body: cleanLarge,
              })
            )
          );
          const cleanArriveJson = (await cleanArrive.json()) as { ok: boolean; written?: string[]; refused?: unknown; partial?: unknown };
          await storage.put(KEYS.wait + "index.html", {
            hash: LARGE_B_HASH,
            size: LARGE_B.length,
            who: { login: "ada" },
            name: "Ada",
            origin: "https://example.com",
            until,
          });
          const largeIndexArrive = await Effect.runPromise(
            host.handle(
              new Request(`https://example.com/api/blobs/${LARGE_B_HASH}`, {
                method: "PUT",
                headers: { "content-length": String(LARGE_B.length) },
                body: new Uint8Array(1),
              })
            )
          );

          // 3. PUT /api/files/<path>: viewer 403, bad path 400, missing doc 404, negative length 411, exact TEXT_MAX text,
          //    valid uppercase x-erga-sha256 streaming upload (fresh + dedup + size mismatch + index 409 + hash mismatch),
          //    over BUFFER_MAX without x-erga-sha256 -> 400, syntax problems.
          const viewerPut = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/v.txt", {
                method: "PUT",
                headers: { ...boHdrs, "content-length": "1" },
                body: "a",
              })
            )
          );
          const badPathPut = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/.hidden", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": "1" },
                body: "a",
              })
            )
          );
          const emptyHost = new DocumentHost(makeDeps(new MemoryStorage(), new MemoryBlobs()));
          const missingPut404 = await Effect.runPromise(
            emptyHost.handle(
              new Request("https://example.com/api/files/a.txt", {
                method: "PUT",
                headers: { ...adaHdrs, [DOC_HEADERS.access]: "edit", "content-length": "1" },
                body: "a",
              })
            )
          );
          const negLenPut411 = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/a.txt", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": "-5" },
              })
            )
          );
          const exactMaxPut = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/exact.txt", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": String(TEXT_MAX) },
                body: EXACT_MAX_TXT,
              })
            )
          );
          const exactMaxJson = (await exactMaxPut.json()) as { ok: boolean; kind: string };
          const streamNew = new Uint8Array(TEXT_MAX + 64).fill(0x43);
          const streamNewHash = await sha256Hex(streamNew);
          const streamOkPut = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/streamed.bin", {
                method: "PUT",
                headers: {
                  ...adaHdrs,
                  "content-length": String(streamNew.length),
                  "x-erga-sha256": ` ${streamNewHash.toUpperCase()} `,
                },
                body: streamNew,
              })
            )
          );
          const streamOkJson = (await streamOkPut.json()) as { ok: boolean; kind: string; hash: string; replaced: boolean };
          const streamDedupPut = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/streamed-dup.bin", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": String(streamNew.length), "x-erga-sha256": streamNewHash },
                body: new Uint8Array(1),
              })
            )
          );
          const streamSizeBad = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/streamed-badsize.bin", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": String(streamNew.length + 1), "x-erga-sha256": streamNewHash },
                body: new Uint8Array(1),
              })
            )
          );
          const streamIndex409 = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/index.html", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": String(streamNew.length), "x-erga-sha256": streamNewHash },
                body: new Uint8Array(1),
              })
            )
          );
          const badStreamHash = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/badhash.bin", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": String(LARGE_A.length), "x-erga-sha256": "0".repeat(64) },
                body: LARGE_A,
              })
            )
          );
          const overBufferNoHash = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/huge.bin", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": String(32 * 1_000_000 + 1) },
              })
            )
          );
          const syntaxPut = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/files/bad.js", {
                method: "PUT",
                headers: { ...adaHdrs, "content-length": "14" },
                body: "function f( { ",
              })
            )
          );
          const syntaxPutJson = (await syntaxPut.json()) as { ok: boolean; problems?: { path: string }[] };

          // 4. putFile() via /api/operations/write: bad path refused, UTF-8 text <=TEXT_MAX stored as text,
          //    text >TEXT_MAX stored as blob, binary replace, binary over index.html refused, over max_file_mb refused.
          const badOpWrite = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/operations/write", {
                method: "POST",
                headers: { ...adaHdrs, "content-type": "application/json" },
                body: JSON.stringify({ path: "../escape.bin", content_base64: btoa("x") }),
              })
            )
          );
          const textOpWrite = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/operations/write", {
                method: "POST",
                headers: { ...adaHdrs, "content-type": "application/json" },
                body: JSON.stringify({ path: "from-b64.txt", content_base64: btoa("hello text") }),
              })
            )
          );
          const largeTextB64 = Buffer.from(LARGE_A).toString("base64");
          const largeTxtOpWrite = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/operations/write", {
                method: "POST",
                headers: { ...adaHdrs, "content-type": "application/json" },
                body: JSON.stringify({ path: "over-max.txt", content_base64: largeTextB64 }),
              })
            )
          );
          const idxBinOpWrite = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/operations/write", {
                method: "POST",
                headers: { ...adaHdrs, "content-type": "application/json" },
                body: JSON.stringify({ path: "index.html", content_base64: Buffer.from(new Uint8Array([0xff, 0xfe])).toString("base64") }),
              })
            )
          );
          const repOpWrite = await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/operations/write", {
                method: "POST",
                headers: { ...adaHdrs, "content-type": "application/json" },
                body: JSON.stringify({ path: "bigA.bin", content_base64: btoa("replaced-bin") }),
              })
            )
          );
          const tinyHost = new DocumentHost(makeDeps(new MemoryStorage(), new MemoryBlobs(), { maxFileMb: 0.000005 }));
          await Effect.runPromise(tinyHost.create("ada", "doc1", { "index.html": "<p>a</p>" }, "index.html", { expires: null }));
          const overLimitOp = await Effect.runPromise(
            tinyHost.handle(
              new Request("https://example.com/api/operations/write", {
                method: "POST",
                headers: { ...adaHdrs, "content-type": "application/json" },
                body: JSON.stringify({ path: "too-big.bin", content_base64: btoa("1234567890") }),
              })
            )
          );
          const putFileOk =
            badOpWrite.status == 400 &&
            textOpWrite.status == 200 &&
            (await host.roomText("from-b64.txt"))?.toString() == "hello text" &&
            largeTxtOpWrite.status == 200 &&
            (await host.roomText("over-max.txt")) == null &&
            (await storage.get<BlobRef>(KEYS.ref + "over-max.txt"))?.hash == LARGE_A_HASH &&
            idxBinOpWrite.status == 400 &&
            repOpWrite.status == 200 &&
            (await repOpWrite.text()).includes("bigA.bin") &&
            overLimitOp.status == 400;

          ok(
            preRefusedNoRead &&
              wrongLarge.status == 400 &&
              goodLarge.status == 200 &&
              goodLargeJson.ok === true &&
              goodLargeJson.written?.includes("bigA.bin") === true &&
              goodLargeJson.refused?.some((r) => r.path == "bo.bin") === true &&
              !("partial" in goodLargeJson) &&
              noWait404.status == 404 &&
              mismatchExistArrive.status == 400 &&
              dedupExistArrive.status == 200 &&
              dedupExistJson.written?.includes("dedupB.bin") === true &&
              cleanArrive.status == 200 &&
              cleanArriveJson.ok === true &&
              !("refused" in cleanArriveJson) &&
              !("partial" in cleanArriveJson) &&
              largeIndexArrive.status == 409 &&
              viewerPut.status == 403 &&
              (await viewerPut.text()).includes("only view") &&
              badPathPut.status == 400 &&
              (await badPathPut.text()).includes("PUT /api/files") &&
              missingPut404.status == 404 &&
              negLenPut411.status == 411 &&
              (await negLenPut411.text()).includes("Content-Length") &&
              exactMaxPut.status == 200 &&
              exactMaxJson.kind == "text" &&
              streamOkPut.status == 200 &&
              streamOkJson.ok === true &&
              streamOkJson.kind == "file" &&
              streamOkJson.hash == streamNewHash &&
              streamOkJson.replaced === false &&
              streamDedupPut.status == 200 &&
              streamSizeBad.status == 400 &&
              streamIndex409.status == 409 &&
              badStreamHash.status == 400 &&
              overBufferNoHash.status == 400 &&
              syntaxPut.status == 200 &&
              (syntaxPutJson.problems?.length ?? 0) >= 1 &&
              putFileOk,
            `large/put failed: pre=${preRefusedNoRead} wl=${wrongLarge.status} gl=${goodLarge.status} nw=${noWait404.status} mm=${mismatchExistArrive.status} dd=${dedupExistArrive.status} li=${largeIndexArrive.status} vp=${viewerPut.status} bp=${badPathPut.status} em=${exactMaxPut.status}/${exactMaxJson.kind} sok=${streamOkPut.status} sd=${streamDedupPut.status} ssb=${streamSizeBad.status} si=${streamIndex409.status} bsh=${badStreamHash.status} ob=${overBufferNoHash.status} pf=${putFileOk}`
          );
        }
      },
    },
  ],
  check: (_plan, trace) => {
    const c = trace.find((o) => o.checkpoint == "check")?.value as { ok: boolean; detail: string } | undefined;
    if (!c) return violation("room.uploads-protocol.law", "check", "missing check observation");
    return c.ok ? pass : violation("room.uploads-protocol.law", "check", c.detail, { actual: c, expected: { ok: true } });
  },
  calibrations: [
    {
      name: "catches-quota-bypass-on-upload",
      law: "room.uploads-protocol.law",
      history: "limits-quota-and-replacement",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "check" ? { ...o, value: { ok: false, detail: "quota bypassed" } } : o)),
    },
  ],
  determinism: true,
});
